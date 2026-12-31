// SPDX-License-Identifier: Apache-2.0
//! Élection de leader HA multi-Pod (`HYP-UNL-009` / `active_lease`) et jeton de clôture monotone.
//!
//! - En mode local/standalone (`warm_recovery`, `single_authority` ou absent), le daemon reste
//!   un écrivain `SQLite` local protégé par son verrou OS exclusif et refuse toute variable
//!   `HA-Active` incomplète (`OPUS-105`).
//! - En mode `UNLEASH_HA_MODE=active_lease` (`feature = "mysql"`), le daemon exige une
//!   configuration complète de coordinateur partagé `MySQL` 8.4 `InnoDB` TLS (`MySqlHaCoordinator`),
//!   acquiert/renouvelle un bail atomique `unleash_ha_leases`, vérifie le jeton de clôture avant
//!   chaque effet critique et libère le bail sur `SIGTERM`.

use std::collections::HashMap;
use std::ffi::OsString;
use std::fmt;
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use thiserror::Error;
#[cfg(feature = "mysql")]
use unleash_store::ha_mysql::{HaLeaseSnapshot, MySqlHaConfig, MySqlHaCoordinator};

/// Vérifie le mode demandé avant toute ouverture d’autorité locale mono-écrivain.
///
/// # Errors
/// Refuse `active_lease` (sans coordinateur distribué) et tout mode non reconnu.
pub fn validate_daemon_ha_mode(mode: Option<&std::ffi::OsStr>) -> Result<(), crate::DaemonError> {
    match mode.and_then(std::ffi::OsStr::to_str).map(str::trim) {
        None | Some("" | "warm_recovery" | "single_authority") => Ok(()),
        Some("active_lease") => Err(crate::DaemonError::InvalidConfiguration(
            "Le mode active_lease nécessite un coordinateur partagé MySQL TLS configuré".to_owned(),
        )),
        Some(other) => Err(crate::DaemonError::InvalidConfiguration(format!(
            "Mode UNLEASH_HA_MODE non reconnu '{other}' (attendu absent, 'warm_recovery', 'single_authority' ou 'active_lease')"
        ))),
    }
}

/// Configuration complète validée pour un daemon `unleashd` démarrant en `UNLEASH_HA_MODE=active_lease`.
#[derive(Debug, Clone)]
pub struct HaActiveConfig {
    /// Nom du bail partagé (ex. `unleash-scheduler-leader`).
    pub lease_name: String,
    /// Identité unique du réplica candidat (ex. `metadata.name` du Pod).
    pub holder_identity: String,
    /// URL interne optionnelle de la façade `unleash-web` co-localisée (relais Standby → Leader).
    pub advertise_web_url: Option<String>,
    /// Bornes temporelles validées (`<= 15 s`, `retry < renew < duration`).
    pub timing: LeaseTiming,
    /// Coordonnées TLS strictes du coordinateur `MySQL` 8.4 `InnoDB` partagé.
    #[cfg(feature = "mysql")]
    pub mysql: MySqlHaConfig,
}

/// Mode runtime HA résolu au démarrage de `unleashd`.
#[derive(Debug, Clone)]
pub enum DaemonHaRuntimeConfig {
    /// Autorité locale `SQLite` unique (défaut Open-Source, `warm_recovery`, `single_authority`).
    LocalSingleAuthority,
    /// Mode `HA-Active` multi-Pod coordonné par bail atomique `MySQL` 8.4 TLS (`HYP-UNL-009`).
    ActiveLease(Box<HaActiveConfig>),
}

/// Résout et valide en mode fail-closed l'environnement HA de `unleashd` (`OPUS-105` + `HYP-UNL-009`).
///
/// - En mode local (`UNLEASH_HA_MODE` absent, vide, `warm_recovery` ou `single_authority`),
///   refuse `UNLEASH_STORAGE_BACKEND != sqlite`, `UNLEASH_NATS_URL` et toute variable `UNLEASH_HA_*`.
/// - En mode `UNLEASH_HA_MODE=active_lease`, exige `UNLEASH_STORAGE_BACKEND=mysql`,
///   `UNLEASH_HA_LEASE_NAME`, `UNLEASH_HA_HOLDER_IDENTITY`, des durées de bail valides (`<= 15 s`)
///   et des coordonnées TLS complètes `UNLEASH_MYSQL_*` (ainsi que la feature `mysql` compilée).
/// - `UNLEASH_NATS_URL` reste toujours refusé (`ADR-26` : NATS `JetStream` appartient à AIFM C12).
///
/// # Errors
/// Retourne [`crate::DaemonError::InvalidConfiguration`] sur tout réglage HA incomplet ou non reconnu.
pub fn resolve_daemon_ha_environment(
    vars: impl IntoIterator<Item = (OsString, OsString)>,
) -> Result<DaemonHaRuntimeConfig, crate::DaemonError> {
    let collected: Vec<(OsString, OsString)> = vars.into_iter().collect();
    let (ha_mode, storage_backend) = extract_ha_mode_and_backend(&collected)?;

    match ha_mode.as_deref() {
        None | Some("" | "warm_recovery" | "single_authority") => {
            reject_unsupported_local_ha_vars(&collected)?;
            Ok(DaemonHaRuntimeConfig::LocalSingleAuthority)
        }
        Some("active_lease") => {
            build_active_lease_runtime_config(&collected, storage_backend.as_deref())
        }
        Some(other) => Err(crate::DaemonError::InvalidConfiguration(format!(
            "Mode UNLEASH_HA_MODE non reconnu '{other}' (attendu absent, 'warm_recovery', 'single_authority' ou 'active_lease')"
        ))),
    }
}

fn extract_ha_mode_and_backend(
    collected: &[(OsString, OsString)],
) -> Result<(Option<String>, Option<String>), crate::DaemonError> {
    let mut ha_mode = None;
    let mut storage_backend = None;
    for (k, v) in collected {
        let Some(name) = k.to_str() else { continue };
        let val_str = v.to_str().map(str::trim);
        if name == "UNLEASH_NATS_URL" && !v.is_empty() && !val_str.is_some_and(str::is_empty) {
            return Err(crate::DaemonError::InvalidConfiguration(
                "UNLEASH_NATS_URL n'est pas pris en charge : NATS JetStream appartient à AIFM C12 (ADR-26)"
                    .to_owned(),
            ));
        }
        if name == "UNLEASH_HA_MODE" {
            ha_mode = val_str.map(str::to_owned);
        } else if name == "UNLEASH_STORAGE_BACKEND" && !val_str.is_none_or(str::is_empty) {
            storage_backend = val_str.map(str::to_owned);
        }
    }
    Ok((ha_mode, storage_backend))
}

fn reject_unsupported_local_ha_vars(
    collected: &[(OsString, OsString)],
) -> Result<(), crate::DaemonError> {
    for (k, v) in collected {
        let Some(name) = k.to_str() else { continue };
        if name == "UNLEASH_HA_MODE" {
            continue;
        }
        let is_blank = v.to_str().is_some_and(|s| s.trim().is_empty());
        let unsupported = !v.is_empty()
            && !is_blank
            && match name {
                "UNLEASH_STORAGE_BACKEND" => v.to_str().map(str::trim) != Some("sqlite"),
                "UNLEASH_NATS_URL" => true,
                _ => name.starts_with("UNLEASH_HA_"),
            };
        if unsupported {
            return Err(crate::DaemonError::InvalidConfiguration(format!(
                "{name} n'est pas pris en charge sans UNLEASH_HA_MODE=active_lease : ce daemon reste un écrivain SQLite local"
            )));
        }
    }
    Ok(())
}

#[derive(Default)]
struct RawActiveLeaseVars {
    lease_name: Option<String>,
    holder_identity: Option<String>,
    advertise_web_url: Option<String>,
    lease_duration_ms: Option<u64>,
    renew_deadline_ms: Option<u64>,
    retry_period_ms: Option<u64>,
}

fn parse_active_lease_vars(
    collected: &[(OsString, OsString)],
) -> Result<RawActiveLeaseVars, crate::DaemonError> {
    let mut out = RawActiveLeaseVars::default();
    for (k, v) in collected {
        let Some(name) = k.to_str() else { continue };
        let Some(raw) = v.to_str() else {
            if name.starts_with("UNLEASH_HA_") {
                return Err(crate::DaemonError::InvalidConfiguration(format!(
                    "{name} contient des octets non UTF-8"
                )));
            }
            continue;
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        match name {
            "UNLEASH_HA_MODE" => {}
            "UNLEASH_HA_LEASE_NAME" => out.lease_name = Some(trimmed.to_owned()),
            "UNLEASH_HA_HOLDER_IDENTITY" => out.holder_identity = Some(trimmed.to_owned()),
            "UNLEASH_HA_ADVERTISE_WEB_URL" => out.advertise_web_url = Some(trimmed.to_owned()),
            "UNLEASH_HA_LEASE_DURATION_SECS" => {
                out.lease_duration_ms = Some(parse_positive_secs_to_ms(name, trimmed)?);
            }
            "UNLEASH_HA_LEASE_DURATION_MS" => {
                out.lease_duration_ms = Some(parse_positive_u64(name, trimmed)?);
            }
            "UNLEASH_HA_RENEW_DEADLINE_SECS" => {
                out.renew_deadline_ms = Some(parse_positive_secs_to_ms(name, trimmed)?);
            }
            "UNLEASH_HA_RENEW_DEADLINE_MS" => {
                out.renew_deadline_ms = Some(parse_positive_u64(name, trimmed)?);
            }
            "UNLEASH_HA_RETRY_PERIOD_SECS" => {
                out.retry_period_ms = Some(parse_positive_secs_to_ms(name, trimmed)?);
            }
            "UNLEASH_HA_RETRY_PERIOD_MS" => {
                out.retry_period_ms = Some(parse_positive_u64(name, trimmed)?);
            }
            other if other.starts_with("UNLEASH_HA_") => {
                return Err(crate::DaemonError::InvalidConfiguration(format!(
                    "Variable {other} non reconnue en mode UNLEASH_HA_MODE=active_lease"
                )));
            }
            _ => {}
        }
    }
    Ok(out)
}

fn build_active_lease_runtime_config(
    collected: &[(OsString, OsString)],
    storage_backend: Option<&str>,
) -> Result<DaemonHaRuntimeConfig, crate::DaemonError> {
    if storage_backend != Some("mysql") {
        return Err(crate::DaemonError::InvalidConfiguration(
            "UNLEASH_HA_MODE=active_lease exige UNLEASH_STORAGE_BACKEND=mysql (refus fail-closed d'un écrivain SQLite local)"
                .to_owned(),
        ));
    }
    let raw = parse_active_lease_vars(collected)?;
    let lease_name = raw.lease_name.ok_or_else(|| {
        crate::DaemonError::InvalidConfiguration(
            "UNLEASH_HA_LEASE_NAME requis en mode UNLEASH_HA_MODE=active_lease".to_owned(),
        )
    })?;
    let holder_identity = raw.holder_identity.ok_or_else(|| {
        crate::DaemonError::InvalidConfiguration(
            "UNLEASH_HA_HOLDER_IDENTITY requis en mode UNLEASH_HA_MODE=active_lease".to_owned(),
        )
    })?;
    if let Some(ref url) = raw.advertise_web_url {
        let valid = url.len() <= 512
            && !url.chars().any(|c| c.is_control() || c.is_whitespace())
            && (url.starts_with("http://") || url.starts_with("https://"));
        if !valid {
            return Err(crate::DaemonError::InvalidConfiguration(
                "UNLEASH_HA_ADVERTISE_WEB_URL invalide (http:// ou https:// attendu)".to_owned(),
            ));
        }
    }
    let defaults = LeaseTiming::default();
    let timing = LeaseTiming {
        lease_duration_ms: raw.lease_duration_ms.unwrap_or(defaults.lease_duration_ms),
        renew_deadline_ms: raw.renew_deadline_ms.unwrap_or(defaults.renew_deadline_ms),
        retry_period_ms: raw.retry_period_ms.unwrap_or(defaults.retry_period_ms),
    }
    .validate()
    .map_err(|err| crate::DaemonError::InvalidConfiguration(err.to_string()))?;

    #[cfg(feature = "mysql")]
    {
        let mysql = MySqlHaConfig::from_env_vars(collected.iter().cloned())
            .map_err(|err| crate::DaemonError::InvalidConfiguration(err.to_string()))?;
        Ok(DaemonHaRuntimeConfig::ActiveLease(Box::new(
            HaActiveConfig {
                lease_name,
                holder_identity,
                advertise_web_url: raw.advertise_web_url,
                timing,
                mysql,
            },
        )))
    }
    #[cfg(not(feature = "mysql"))]
    {
        let _ = (lease_name, holder_identity, raw.advertise_web_url, timing);
        Err(crate::DaemonError::InvalidConfiguration(
            "UNLEASH_HA_MODE=active_lease exige un binaire unleashd compilé avec la feature `mysql`"
                .to_owned(),
        ))
    }
}

fn parse_positive_u64(name: &str, raw: &str) -> Result<u64, crate::DaemonError> {
    let parsed = raw.parse::<u64>().map_err(|_| {
        crate::DaemonError::InvalidConfiguration(format!("{name} doit être un entier positif"))
    })?;
    if parsed == 0 {
        return Err(crate::DaemonError::InvalidConfiguration(format!(
            "{name} doit être strictement positif"
        )));
    }
    Ok(parsed)
}

fn parse_positive_secs_to_ms(name: &str, raw: &str) -> Result<u64, crate::DaemonError> {
    let secs = parse_positive_u64(name, raw)?;
    secs.checked_mul(1_000).ok_or_else(|| {
        crate::DaemonError::InvalidConfiguration(format!("{name} dépasse la plage millisecondes"))
    })
}

/// Garde unique de démarrage HA (`49cec924` + `OPUS-105` + `HYP-UNL-009`) : valide
/// l'environnement HA en mode fail-closed.
///
/// # Errors
/// Retourne [`crate::DaemonError::InvalidConfiguration`] sur tout réglage HA incomplet ou non pris en charge.
pub fn validate_daemon_ha_environment(
    vars: impl IntoIterator<Item = (OsString, OsString)>,
) -> Result<(), crate::DaemonError> {
    resolve_daemon_ha_environment(vars).map(|_| ())
}

/// Durée maximale normative d'un bail HA (`ovtp-ops/docs/ha-contract.md` §2.2).
pub const MAX_HA_LEASE_DURATION_MS: u64 = 15_000;

/// Paramètres temporels d'un bail d'élection de leader (`coordination.k8s.io/v1`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LeaseTiming {
    /// Durée d'expiration du bail en millisecondes (`100..=15_000`, défaut `15_000`).
    pub lease_duration_ms: u64,
    /// Délai maximal de renouvellement en millisecondes (`< lease_duration_ms`, défaut `10_000`).
    pub renew_deadline_ms: u64,
    /// Cadence de tentative/renouvellement en millisecondes (`< renew_deadline_ms`, défaut `2_000`).
    pub retry_period_ms: u64,
}

impl Default for LeaseTiming {
    fn default() -> Self {
        Self {
            lease_duration_ms: 15_000,
            renew_deadline_ms: 10_000,
            retry_period_ms: 2_000,
        }
    }
}

impl LeaseTiming {
    /// Valide strictement les bornes temporelles (garantit une bascule `< 15 s`).
    ///
    /// # Errors
    /// Retourne [`LeaseError::InvalidConfig`] si les durées sont nulles, hors borne ou incohérentes.
    pub fn validate(self) -> Result<Self, LeaseError> {
        if !(100..=MAX_HA_LEASE_DURATION_MS).contains(&self.lease_duration_ms) {
            return Err(LeaseError::InvalidConfig(format!(
                "lease_duration_ms={} hors bornes (100..={MAX_HA_LEASE_DURATION_MS})",
                self.lease_duration_ms
            )));
        }
        if self.renew_deadline_ms == 0 || self.renew_deadline_ms >= self.lease_duration_ms {
            return Err(LeaseError::InvalidConfig(format!(
                "renew_deadline_ms={} doit être strictement compris entre 1 et {}",
                self.renew_deadline_ms, self.lease_duration_ms
            )));
        }
        if self.retry_period_ms == 0 || self.retry_period_ms >= self.renew_deadline_ms {
            return Err(LeaseError::InvalidConfig(format!(
                "retry_period_ms={} doit être strictement compris entre 1 et {}",
                self.retry_period_ms, self.renew_deadline_ms
            )));
        }
        Ok(self)
    }

    /// Retourne la cadence de renouvellement en [`Duration`].
    #[must_use]
    pub const fn retry_period(self) -> Duration {
        Duration::from_millis(self.retry_period_ms)
    }
}

/// Erreurs typées de l'élection de leader HA.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum LeaseError {
    /// Paramétrage ou identité de bail invalide.
    #[error("configuration de bail HA invalide : {0}")]
    InvalidConfig(String),
    /// Le stockage de coordination est temporairement indisponible.
    #[error("magasin de bail HA indisponible : {0}")]
    Unavailable(String),
    /// Jeton de clôture périmé : l'appelant n'est plus le leader courant.
    #[error("jeton de clôture HA périmé (attendu >= {current_fence}, reçu {provided_fence})")]
    StaleFence {
        /// Clôture courante détenue par le leader actif.
        current_fence: u64,
        /// Clôture périmée fournie par l'ancien leader.
        provided_fence: u64,
    },
}

/// Instantané observé d'un bail `coordination.k8s.io/v1` `Lease`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LeaseRecord {
    /// Nom du bail (ex. `unleash-scheduler-leader`).
    pub lease_name: String,
    /// Identité du titulaire courant (`None` si libéré volontairement).
    pub holder_identity: Option<String>,
    /// Compteur monotone de transitions de leadership (jeton de clôture anti-double exécution).
    pub lease_transitions: u64,
    /// Instant Unix (ms) d'acquisition ou de renouvellement.
    pub renew_time_ms: i64,
    /// Instant Unix (ms) d'expiration du bail.
    pub expires_at_ms: i64,
}

impl LeaseRecord {
    /// Indique si le bail est expiré ou explicitement libéré à `now_ms`.
    #[must_use]
    pub const fn is_expired_at(&self, now_ms: i64) -> bool {
        self.holder_identity.is_none() || now_ms >= self.expires_at_ms
    }

    /// Produit le corps JSON canonique compatible `coordination.k8s.io/v1` `Lease`.
    #[must_use]
    pub fn to_k8s_lease_json(
        &self,
        namespace: &str,
        lease_duration_secs: u64,
    ) -> serde_json::Value {
        serde_json::json!({
            "apiVersion": "coordination.k8s.io/v1",
            "kind": "Lease",
            "metadata": {
                "name": self.lease_name,
                "namespace": namespace,
            },
            "spec": {
                "holderIdentity": self.holder_identity,
                "leaseDurationSeconds": lease_duration_secs,
                "leaseTransitions": self.lease_transitions,
            }
        })
    }
}

/// Résultat d'une tentative d'acquisition ou de renouvellement par un candidat.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LeadershipStatus {
    /// Le candidat détient le leadership avec ce jeton de clôture monotone.
    Leader {
        /// Jeton de clôture à vérifier avant toute exécution de workflow ou cron.
        fence: u64,
        /// Instant Unix (ms) d'expiration du bail renouvelé.
        expires_at_ms: i64,
    },
    /// Un autre pair détient actuellement un bail valide.
    Standby {
        /// Identité du leader observé.
        leader_id: String,
        /// Clôture courante du leader observé.
        fence: u64,
        /// Instant Unix (ms) d'expiration du bail courant.
        expires_at_ms: i64,
    },
}

impl LeadershipStatus {
    /// Retourne `true` si cet état correspond au leader actif.
    #[must_use]
    pub const fn is_leader(&self) -> bool {
        matches!(self, Self::Leader { .. })
    }

    /// Retourne le jeton de clôture si l'appelant est leader.
    #[must_use]
    pub const fn leader_fence(&self) -> Option<u64> {
        match self {
            Self::Leader { fence, .. } => Some(*fence),
            Self::Standby { .. } => None,
        }
    }
}

/// Port abstrait de stockage atomique de baux de leadership (`K8s Lease`, `MySQL`, mémoire).
pub trait LeaderLeaseStore: Send + Sync {
    /// Tente atomiquement d'acquérir ou de renouveler le bail `lease_name` pour `holder_id`.
    ///
    /// # Errors
    /// Retourne [`LeaseError::Unavailable`] si le backend de coordination est injoignable.
    fn acquire_or_renew(
        &self,
        lease_name: &str,
        holder_id: &str,
        lease_duration_ms: u64,
        now_ms: i64,
    ) -> Result<LeaseRecord, LeaseError>;

    /// Libère volontairement le bail s'il est encore détenu par `holder_id` (ex. sur `SIGTERM`).
    ///
    /// # Errors
    /// Retourne [`LeaseError::Unavailable`] si le backend de coordination est injoignable.
    fn release(&self, lease_name: &str, holder_id: &str, now_ms: i64) -> Result<bool, LeaseError>;

    /// Vérifie atomiquement qu'un jeton de clôture (`fence`) appartient toujours au leader actif
    /// et non expiré avant de déclencher un effet métier (workflow, cron, reprise).
    ///
    /// # Errors
    /// Retourne [`LeaseError::StaleFence`] si un nouveau leader a pris la main ou si le bail est expiré.
    fn verify_active_fence(
        &self,
        lease_name: &str,
        holder_id: &str,
        fence: u64,
        now_ms: i64,
    ) -> Result<(), LeaseError>;
}

/// Magasin de baux atomique en mémoire (référence déterministe pour tests multi-réplicas & failover).
#[derive(Default)]
pub struct InMemoryLeaseStore {
    leases: Mutex<HashMap<String, LeaseRecord>>,
}

impl fmt::Debug for InMemoryLeaseStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let count = self.leases.lock().map(|g| g.len()).unwrap_or(0);
        f.debug_struct("InMemoryLeaseStore")
            .field("leases_count", &count)
            .finish()
    }
}

impl InMemoryLeaseStore {
    /// Crée un magasin de baux vide.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Retourne l'instantané courant d'un bail s'il existe.
    #[must_use]
    pub fn inspect(&self, lease_name: &str) -> Option<LeaseRecord> {
        self.leases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(lease_name)
            .cloned()
    }
}

impl LeaderLeaseStore for InMemoryLeaseStore {
    fn acquire_or_renew(
        &self,
        lease_name: &str,
        holder_id: &str,
        lease_duration_ms: u64,
        now_ms: i64,
    ) -> Result<LeaseRecord, LeaseError> {
        let dur_i64 = i64::try_from(lease_duration_ms)
            .map_err(|_| LeaseError::InvalidConfig(String::from("lease_duration_ms overflow")))?;
        let expires_at_ms = now_ms.saturating_add(dur_i64);
        let mut guard = self
            .leases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let entry = if let Some(existing) = guard.get_mut(lease_name) {
            let held_by_self = existing.holder_identity.as_deref() == Some(holder_id);
            if held_by_self && now_ms < existing.expires_at_ms {
                // Renouvellement du leader courant : conserve le même jeton de clôture.
                existing.renew_time_ms = now_ms;
                existing.expires_at_ms = expires_at_ms;
            } else if existing.is_expired_at(now_ms) {
                // Prise de relais après expiration ou libération volontaire : incrémente la clôture.
                existing.holder_identity = Some(holder_id.to_owned());
                existing.lease_transitions = existing.lease_transitions.saturating_add(1);
                existing.renew_time_ms = now_ms;
                existing.expires_at_ms = expires_at_ms;
            }
            existing.clone()
        } else {
            let rec = LeaseRecord {
                lease_name: lease_name.to_owned(),
                holder_identity: Some(holder_id.to_owned()),
                lease_transitions: 1,
                renew_time_ms: now_ms,
                expires_at_ms,
            };
            guard.insert(lease_name.to_owned(), rec.clone());
            rec
        };
        Ok(entry)
    }

    fn release(&self, lease_name: &str, holder_id: &str, now_ms: i64) -> Result<bool, LeaseError> {
        let mut guard = self
            .leases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(existing) = guard.get_mut(lease_name)
            && existing.holder_identity.as_deref() == Some(holder_id)
        {
            existing.holder_identity = None;
            existing.expires_at_ms = now_ms;
            return Ok(true);
        }
        Ok(false)
    }

    fn verify_active_fence(
        &self,
        lease_name: &str,
        holder_id: &str,
        fence: u64,
        now_ms: i64,
    ) -> Result<(), LeaseError> {
        let guard = self
            .leases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(rec) = guard.get(lease_name) else {
            return Err(LeaseError::StaleFence {
                current_fence: 0,
                provided_fence: fence,
            });
        };
        if rec.holder_identity.as_deref() == Some(holder_id)
            && rec.lease_transitions == fence
            && now_ms < rec.expires_at_ms
        {
            return Ok(());
        }
        Err(LeaseError::StaleFence {
            current_fence: rec.lease_transitions,
            provided_fence: fence,
        })
    }
}

/// Électeur de leader actif-passif pour un réplica `unleash-daemon` (`HA-Active`).
pub struct LeaderElector<S: LeaderLeaseStore> {
    lease_name: String,
    holder_id: String,
    timing: LeaseTiming,
    store: Arc<S>,
    last_status: LeadershipStatus,
}

impl<S: LeaderLeaseStore> fmt::Debug for LeaderElector<S> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LeaderElector")
            .field("lease_name", &self.lease_name)
            .field("holder_id", &self.holder_id)
            .field("timing", &self.timing)
            .field("last_status", &self.last_status)
            .finish_non_exhaustive()
    }
}

impl<S: LeaderLeaseStore> LeaderElector<S> {
    /// Initialise un électeur de leader pour le bail `lease_name` et l'identité de Pod `holder_id`.
    ///
    /// # Errors
    /// Retourne [`LeaseError::InvalidConfig`] si `lease_name`, `holder_id` ou `timing` est invalide.
    pub fn new(
        lease_name: impl Into<String>,
        holder_id: impl Into<String>,
        timing: LeaseTiming,
        store: Arc<S>,
    ) -> Result<Self, LeaseError> {
        let lease_name = lease_name.into();
        let holder_id = holder_id.into();
        if lease_name.trim().is_empty() || holder_id.trim().is_empty() {
            return Err(LeaseError::InvalidConfig(String::from(
                "lease_name et holder_id doivent être non vides",
            )));
        }
        let timing = timing.validate()?;
        Ok(Self {
            lease_name,
            holder_id,
            timing,
            store,
            last_status: LeadershipStatus::Standby {
                leader_id: String::new(),
                fence: 0,
                expires_at_ms: 0,
            },
        })
    }

    /// Retourne les paramètres temporels validés.
    #[must_use]
    pub const fn timing(&self) -> LeaseTiming {
        self.timing
    }

    /// Retourne l'identité du candidat.
    #[must_use]
    pub fn holder_id(&self) -> &str {
        &self.holder_id
    }

    /// Retourne le dernier état observé (sans appel réseau).
    #[must_use]
    pub const fn status(&self) -> &LeadershipStatus {
        &self.last_status
    }

    /// Exécute une étape d'acquisition ou de renouvellement à l'instant `now_ms`.
    ///
    /// # Errors
    /// Retourne [`LeaseError`] si le magasin de baux échoue (fail-closed : rétrograde en standby).
    pub fn step(&mut self, now_ms: i64) -> Result<LeadershipStatus, LeaseError> {
        let res = self.store.acquire_or_renew(
            &self.lease_name,
            &self.holder_id,
            self.timing.lease_duration_ms,
            now_ms,
        );
        match res {
            Ok(rec) => {
                let status = if rec.holder_identity.as_deref() == Some(self.holder_id.as_str())
                    && now_ms < rec.expires_at_ms
                {
                    LeadershipStatus::Leader {
                        fence: rec.lease_transitions,
                        expires_at_ms: rec.expires_at_ms,
                    }
                } else {
                    LeadershipStatus::Standby {
                        leader_id: rec.holder_identity.unwrap_or_default(),
                        fence: rec.lease_transitions,
                        expires_at_ms: rec.expires_at_ms,
                    }
                };
                self.last_status = status.clone();
                Ok(status)
            }
            Err(err) => {
                self.last_status = LeadershipStatus::Standby {
                    leader_id: String::new(),
                    fence: 0,
                    expires_at_ms: 0,
                };
                Err(err)
            }
        }
    }

    /// Vérifie que ce réplica détient encore la clôture active avant d'exécuter un déclenchement
    /// (workflow/cron) et retourne cette clôture.
    ///
    /// # Errors
    /// Retourne [`LeaseError::StaleFence`] si le bail a expiré ou a changé de titulaire.
    pub fn guard_dispatch(&self, now_ms: i64) -> Result<u64, LeaseError> {
        let fence = self
            .last_status
            .leader_fence()
            .ok_or(LeaseError::StaleFence {
                current_fence: 0,
                provided_fence: 0,
            })?;
        self.store
            .verify_active_fence(&self.lease_name, &self.holder_id, fence, now_ms)?;
        Ok(fence)
    }

    /// Libère volontairement le bail sur arrêt gracieux (`SIGTERM`) afin d'offrir une bascule
    /// quasi-instantanée au réplica standby.
    ///
    /// # Errors
    /// Retourne [`LeaseError`] si la libération échoue dans le backend.
    pub fn release_on_shutdown(&mut self, now_ms: i64) -> Result<bool, LeaseError> {
        let released = self
            .store
            .release(&self.lease_name, &self.holder_id, now_ms)?;
        self.last_status = LeadershipStatus::Standby {
            leader_id: String::new(),
            fence: 0,
            expires_at_ms: 0,
        };
        Ok(released)
    }
}

/// Adaptateur distribué [`LeaderLeaseStore`] adossé à `MySQL` 8.4 `InnoDB` TLS (`HYP-UNL-009`).
#[cfg(feature = "mysql")]
#[derive(Debug, Clone)]
pub struct MySqlLeaderLeaseStore {
    coordinator: MySqlHaCoordinator,
    runtime: tokio::runtime::Handle,
    leader_web_url: Option<String>,
}

#[cfg(feature = "mysql")]
impl MySqlLeaderLeaseStore {
    /// Crée un adaptateur [`LeaderLeaseStore`] sur un coordinateur `MySQL` qualifié.
    #[must_use]
    pub const fn new(
        coordinator: MySqlHaCoordinator,
        runtime: tokio::runtime::Handle,
        leader_web_url: Option<String>,
    ) -> Self {
        Self {
            coordinator,
            runtime,
            leader_web_url,
        }
    }

    fn map_store_error(err: &unleash_store::StoreError, provided_fence: u64) -> LeaseError {
        match err {
            unleash_store::StoreError::StaleFence { .. } => LeaseError::StaleFence {
                current_fence: provided_fence.saturating_add(1),
                provided_fence,
            },
            unleash_store::StoreError::InvalidArgument { message, .. } => {
                LeaseError::InvalidConfig(message.clone())
            }
            other => LeaseError::Unavailable(other.to_string()),
        }
    }
}

#[cfg(feature = "mysql")]
impl LeaderLeaseStore for MySqlLeaderLeaseStore {
    fn acquire_or_renew(
        &self,
        lease_name: &str,
        holder_id: &str,
        lease_duration_ms: u64,
        now_ms: i64,
    ) -> Result<LeaseRecord, LeaseError> {
        let coord = self.coordinator.clone();
        let lease_name = lease_name.to_owned();
        let holder_id = holder_id.to_owned();
        let web_url = self.leader_web_url.clone();
        let handle = self.runtime.clone();
        let snap = tokio::task::block_in_place(move || {
            handle.block_on(coord.acquire_or_renew(
                &lease_name,
                &holder_id,
                web_url.as_deref(),
                lease_duration_ms,
                Some(now_ms),
            ))
        })
        .map_err(|err| Self::map_store_error(&err, 0))?;
        Ok(LeaseRecord {
            lease_name: snap.lease_name,
            holder_identity: snap.holder_identity,
            lease_transitions: snap.lease_transitions,
            renew_time_ms: snap.renew_time_ms,
            expires_at_ms: snap.expires_at_ms,
        })
    }

    fn release(&self, lease_name: &str, holder_id: &str, now_ms: i64) -> Result<bool, LeaseError> {
        let coord = self.coordinator.clone();
        let lease_name = lease_name.to_owned();
        let holder_id = holder_id.to_owned();
        let handle = self.runtime.clone();
        tokio::task::block_in_place(move || {
            handle.block_on(coord.release(&lease_name, &holder_id, Some(now_ms)))
        })
        .map_err(|err| Self::map_store_error(&err, 0))
    }

    fn verify_active_fence(
        &self,
        lease_name: &str,
        holder_id: &str,
        fence: u64,
        now_ms: i64,
    ) -> Result<(), LeaseError> {
        let coord = self.coordinator.clone();
        let lease_name = lease_name.to_owned();
        let holder_id = holder_id.to_owned();
        let handle = self.runtime.clone();
        tokio::task::block_in_place(move || {
            handle.block_on(coord.verify_active_fence(&lease_name, &holder_id, fence, Some(now_ms)))
        })
        .map_err(|err| Self::map_store_error(&err, fence))
    }
}

#[derive(Debug, Clone)]
struct HaObservedState {
    status: LeadershipStatus,
    leader_web_url: Option<String>,
    leader_healthy: bool,
    valid_until: Instant,
}

/// Garde d'exécution HA active partagée entre le superviseur `active_lease`, la boucle IPC,
/// l'ordonnanceur et les tâches périodiques (`HYP-UNL-009`).
///
/// Utilise une échéance locale monotone (`Instant`) dérivée de la marge serveur `MySQL` afin de
/// rester insensible à toute dérive d'horloge murale entre nœuds Kubernetes.
pub struct HaLeaseGuard {
    lease_name: String,
    holder_id: String,
    state: RwLock<HaObservedState>,
    #[cfg(feature = "mysql")]
    coordinator: Option<MySqlHaCoordinator>,
}

impl fmt::Debug for HaLeaseGuard {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let snap = self.state.read().unwrap_or_else(PoisonError::into_inner);
        f.debug_struct("HaLeaseGuard")
            .field("lease_name", &self.lease_name)
            .field("holder_id", &self.holder_id)
            .field("status", &snap.status)
            .field("leader_healthy", &snap.leader_healthy)
            .finish_non_exhaustive()
    }
}

impl HaLeaseGuard {
    /// Crée une garde HA en mémoire (tests ou mode sans coordinateur distant).
    #[must_use]
    pub fn new_local_leader(
        lease_name: impl Into<String>,
        holder_id: impl Into<String>,
        leader_web_url: Option<String>,
        fence: u64,
        ttl: Duration,
    ) -> Self {
        let now_ms = chrono::Utc::now().timestamp_millis();
        let ttl_i64 = i64::try_from(ttl.as_millis()).unwrap_or(15_000);
        Self {
            lease_name: lease_name.into(),
            holder_id: holder_id.into(),
            state: RwLock::new(HaObservedState {
                status: LeadershipStatus::Leader {
                    fence,
                    expires_at_ms: now_ms.saturating_add(ttl_i64),
                },
                leader_web_url,
                leader_healthy: true,
                valid_until: Instant::now() + ttl,
            }),
            #[cfg(feature = "mysql")]
            coordinator: None,
        }
    }

    /// Crée une garde HA adossée au coordinateur `MySQL` 8.4 TLS.
    #[cfg(feature = "mysql")]
    #[must_use]
    pub fn from_mysql(
        lease_name: impl Into<String>,
        holder_id: impl Into<String>,
        coordinator: MySqlHaCoordinator,
        initial: &HaLeaseSnapshot,
    ) -> Self {
        let holder = holder_id.into();
        let observed = Self::build_observed(&holder, initial);
        Self {
            lease_name: lease_name.into(),
            holder_id: holder,
            state: RwLock::new(observed),
            coordinator: Some(coordinator),
        }
    }

    #[cfg(feature = "mysql")]
    fn build_observed(holder_id: &str, snap: &HaLeaseSnapshot) -> HaObservedState {
        let rem_ms = snap
            .expires_at_ms
            .saturating_sub(snap.observed_now_ms)
            .max(0);
        let rem_dur = Duration::from_millis(u64::try_from(rem_ms).unwrap_or(0));
        let valid_until = Instant::now() + rem_dur;
        if snap.is_held_by(holder_id) {
            HaObservedState {
                status: LeadershipStatus::Leader {
                    fence: snap.lease_transitions,
                    expires_at_ms: snap.expires_at_ms,
                },
                leader_web_url: snap.leader_web_url.clone(),
                leader_healthy: true,
                valid_until,
            }
        } else {
            let leader_healthy = !snap.is_expired();
            HaObservedState {
                status: LeadershipStatus::Standby {
                    leader_id: snap.holder_identity.clone().unwrap_or_default(),
                    fence: snap.lease_transitions,
                    expires_at_ms: snap.expires_at_ms,
                },
                leader_web_url: if leader_healthy {
                    snap.leader_web_url.clone()
                } else {
                    None
                },
                leader_healthy,
                valid_until,
            }
        }
    }

    /// Met à jour l'état observé à partir d'un nouvel instantané `MySQL`.
    #[cfg(feature = "mysql")]
    pub fn update_from_mysql_snapshot(&self, snap: &HaLeaseSnapshot) {
        let next = Self::build_observed(&self.holder_id, snap);
        let mut guard = self.state.write().unwrap_or_else(PoisonError::into_inner);
        *guard = next;
    }

    /// Rétrograde immédiatement la garde en état Standby dégradé (ex. perte de bail ou panne `MySQL`).
    pub fn mark_demoted(
        &self,
        leader_id: String,
        leader_web_url: Option<String>,
        fence: u64,
        healthy: bool,
    ) {
        let mut guard = self.state.write().unwrap_or_else(PoisonError::into_inner);
        guard.status = LeadershipStatus::Standby {
            leader_id,
            fence,
            expires_at_ms: 0,
        };
        guard.leader_web_url = if healthy { leader_web_url } else { None };
        guard.leader_healthy = healthy;
        guard.valid_until = Instant::now();
    }

    /// Retourne `true` si ce réplica détient un leadership actif et non expiré localement.
    #[must_use]
    pub fn is_active_leader(&self) -> bool {
        self.guard_local_write().is_ok()
    }

    /// Vérifie localement (sans I/O) que ce réplica est leader actif avec un bail non expiré.
    ///
    /// # Errors
    /// Retourne [`LeaseError::StaleFence`] si le réplica est standby ou si l'échéance locale est dépassée.
    pub fn guard_local_write(&self) -> Result<u64, LeaseError> {
        let guard = self.state.read().unwrap_or_else(PoisonError::into_inner);
        match guard.status {
            LeadershipStatus::Leader { fence, .. } if Instant::now() < guard.valid_until => {
                Ok(fence)
            }
            LeadershipStatus::Leader { fence, .. } => Err(LeaseError::StaleFence {
                current_fence: fence,
                provided_fence: fence,
            }),
            LeadershipStatus::Standby { fence, .. } => Err(LeaseError::StaleFence {
                current_fence: fence,
                provided_fence: 0,
            }),
        }
    }

    /// Vérifie atomiquement la clôture active localement **et** contre le coordinateur distribué
    /// `MySQL` avant d'engager un effet planifié (ordonnanceur, sauvegarde, surveillance).
    ///
    /// En cas de `StaleFence`, rétrograde immédiatement l'état local en standby.
    ///
    /// # Errors
    /// Retourne [`LeaseError::StaleFence`] ou [`LeaseError::Unavailable`] en fail-closed.
    #[cfg_attr(
        not(feature = "mysql"),
        expect(
            clippy::unused_async,
            reason = "signature async partagée avec le chemin MySQL verify_active_fence"
        )
    )]
    pub async fn verify_distributed_fence(&self) -> Result<u64, LeaseError> {
        let fence = self.guard_local_write()?;
        #[cfg(feature = "mysql")]
        if let Some(ref coord) = self.coordinator
            && let Err(err) = coord
                .verify_active_fence(&self.lease_name, &self.holder_id, fence, None)
                .await
        {
            if matches!(err, unleash_store::StoreError::StaleFence { .. }) {
                self.mark_demoted(String::new(), None, fence.saturating_add(1), false);
                return Err(LeaseError::StaleFence {
                    current_fence: fence.saturating_add(1),
                    provided_fence: fence,
                });
            }
            return Err(LeaseError::Unavailable(err.to_string()));
        }
        Ok(fence)
    }

    /// Produit le bloc JSON normatif HA exposé par `GetDaemonStatus`.
    #[must_use]
    pub fn status_json(&self) -> serde_json::Value {
        let guard = self.state.read().unwrap_or_else(PoisonError::into_inner);
        let now = Instant::now();
        let (role, leader_id, fence, leader_healthy) = match &guard.status {
            LeadershipStatus::Leader { fence, .. } if now < guard.valid_until => {
                ("leader", self.holder_id.clone(), *fence, true)
            }
            LeadershipStatus::Leader { fence, .. } => ("standby", String::new(), *fence, false),
            LeadershipStatus::Standby {
                leader_id, fence, ..
            } => (
                "standby",
                leader_id.clone(),
                *fence,
                guard.leader_healthy && now < guard.valid_until,
            ),
        };
        serde_json::json!({
            "ha_mode": "active_lease",
            "ha_role": role,
            "ha_lease_name": self.lease_name,
            "ha_holder_id": self.holder_id,
            "ha_leader_id": leader_id,
            "ha_leader_web_url": if leader_healthy { guard.leader_web_url.clone() } else { None },
            "ha_fence": fence,
            "ha_leader_healthy": leader_healthy,
        })
    }
}

static HA_LEASE_REGISTRY: std::sync::OnceLock<
    RwLock<HashMap<unleash_domain::DaemonInstanceId, Arc<HaLeaseGuard>>>,
> = std::sync::OnceLock::new();

fn ha_lease_registry()
-> &'static RwLock<HashMap<unleash_domain::DaemonInstanceId, Arc<HaLeaseGuard>>> {
    HA_LEASE_REGISTRY.get_or_init(|| RwLock::new(HashMap::new()))
}

/// Enregistre la garde HA associée à une incarnation de daemon (`HYP-UNL-009`).
pub fn register_ha_lease(instance_id: unleash_domain::DaemonInstanceId, guard: Arc<HaLeaseGuard>) {
    let mut map = ha_lease_registry()
        .write()
        .unwrap_or_else(PoisonError::into_inner);
    let _ = map.insert(instance_id, guard);
}

/// Consulte la garde HA active d'une incarnation de daemon (`None` en mode `SQLite` local).
#[must_use]
pub fn lookup_ha_lease(instance_id: unleash_domain::DaemonInstanceId) -> Option<Arc<HaLeaseGuard>> {
    let map = ha_lease_registry()
        .read()
        .unwrap_or_else(PoisonError::into_inner);
    map.get(&instance_id).cloned()
}

/// Retire la garde HA lors de l'arrêt ou de l'échec de démarrage d'une incarnation.
pub fn cleanup_ha_lease(instance_id: unleash_domain::DaemonInstanceId) {
    let mut map = ha_lease_registry()
        .write()
        .unwrap_or_else(PoisonError::into_inner);
    let _ = map.remove(&instance_id);
}
