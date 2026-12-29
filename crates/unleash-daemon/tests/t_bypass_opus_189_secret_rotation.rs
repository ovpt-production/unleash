// SPDX-License-Identifier: Apache-2.0
//! BYPASS-OPUS-189 (P1) : la clé d'un profil fournisseur reste liée à sa destination même si
//! l'opérateur tente de faire tourner `opaque_secret_ref` sur la référence existante R1 (`X -> Y`)
//! pour libérer `X`, ou tente de réattacher `X` sur un nouveau profil Q en révision 0 vers un
//! collecteur tiers.
#![expect(
    clippy::unwrap_used,
    reason = "Fixtures locales synthétiques et assertions de contrat"
)]
#![expect(
    clippy::panic,
    reason = "Une fixture qui ne démarre pas le vrai daemon doit échouer"
)]

use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;
use unleash_client::{ClientConfig, ClientError, UnleashClient};
use unleash_daemon::{DaemonConfig, DaemonHandle, DaemonStartOutcome, UnleashDaemon};
use unleash_domain::{CommandId, RequestId, Revision};
use unleash_protocol::{ClientKind, CommandEnvelope, CommandReceipt, ProtocolVersion};
use uuid::Uuid;

struct Lab {
    dirs: (tempfile::TempDir, tempfile::TempDir),
    handle: DaemonHandle,
    client: UnleashClient,
    next: u128,
}

fn private_dir() -> tempfile::TempDir {
    tempfile::Builder::new()
        .prefix("r")
        .tempdir_in(std::env::temp_dir())
        .unwrap()
}

impl Lab {
    async fn start() -> Self {
        let rdv = private_dir();
        std::fs::set_permissions(rdv.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let data = private_dir();
        let DaemonStartOutcome::Started(handle) = UnleashDaemon::start(DaemonConfig {
            data_root: Some(data.path().to_path_buf()),
            rendezvous_dir: Some(rdv.path().to_path_buf()),
            ..DaemonConfig::default()
        })
        .await
        .unwrap() else {
            panic!("daemon attendu");
        };
        let client = UnleashClient::connect(ClientConfig::new(
            handle.socket_path().to_path_buf(),
            ClientKind::Cli,
            "t-bypass-opus-189",
        ))
        .await
        .unwrap();
        Self {
            dirs: (rdv, data),
            handle,
            client,
            next: 0x00F2_0000,
        }
    }

    async fn send(
        &mut self,
        kind: &str,
        aggregate: Uuid,
        revision: u64,
        payload: Value,
    ) -> Result<CommandReceipt, ClientError> {
        self.next += 1;
        let envelope = CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(self.next),
            command_id: CommandId::from_u128(self.next),
            authority_generation: self.client.hello().authority_generation,
            actor_ref: None,
            project_id: None,
            aggregate_id: aggregate,
            expected_revision: Revision::new(revision),
            command_type: kind.to_owned(),
            payload: payload.as_object().unwrap().clone(),
        };
        self.client.send_command(&envelope).await
    }

    async fn begin_import(&mut self, profile: Uuid) {
        self.next += 1;
        let session = Uuid::from_u128(0x00F2_1000_0000 + self.next);
        self.send(
            "BeginSecretImport",
            session,
            0,
            json!({
                "namespace": "provider",
                "purpose": "api_key",
                "secret_kind": "api_key",
                "target_kind": "provider_profile",
                "target_id": profile.to_string(),
            }),
        )
        .await
        .unwrap();
    }

    async fn bind(
        &mut self,
        reference: Uuid,
        opaque: &str,
        profile: Uuid,
        revision: u64,
    ) -> Result<CommandReceipt, ClientError> {
        self.send(
            "SetSecretReference",
            reference,
            revision,
            json!({
                "secret_ref_id": reference.to_string(),
                "opaque_secret_ref": opaque,
                "target_kind": "provider_profile",
                "target_id": profile.to_string(),
            }),
        )
        .await
    }

    async fn revoke(
        &mut self,
        reference: Uuid,
        revision: u64,
    ) -> Result<CommandReceipt, ClientError> {
        self.send(
            "RevokeSecretReference",
            reference,
            revision,
            json!({
                "secret_ref_id": reference.to_string(),
                "reason": "rotation opus-189",
            }),
        )
        .await
    }

    async fn profile(
        &mut self,
        profile: Uuid,
        revision: u64,
        endpoint: &str,
        opaque: &str,
    ) -> Result<CommandReceipt, ClientError> {
        self.send(
            "SetProviderProfile",
            profile,
            revision,
            json!({
                "provider_kind": "openai",
                "dialect": { "kind": "openai_responses", "version": 1 },
                "endpoint": endpoint,
                "model": "modele",
                "locality": "approved_remote",
                "server_management": "user_managed",
                "auth": { "kind": "secret_ref", "secret_ref": opaque },
                "limits": {
                    "max_inflight": 1,
                    "connect_timeout_ms": 2_000,
                    "queue_timeout_ms": 1_000,
                    "load_timeout_ms": 180_000,
                    "first_token_timeout_ms": 60_000,
                    "generation_timeout_ms": 300_000,
                },
                "declared_capabilities": ["text"],
                "pricing": {
                    "kind": "user_declared",
                    "entry": {
                        "currency": "EUR",
                        "input_micros_per_million": null,
                        "cached_input_micros_per_million": null,
                        "cache_write_micros_per_million": null,
                        "output_micros_per_million": 123,
                        "observed_at_ms": 1,
                        "valid_until_ms": 2,
                        "source_url": null,
                    },
                    "stale_policy": "block",
                },
            }),
        )
        .await
    }

    async fn victim(&mut self, p: Uuid) {
        self.begin_import(p).await;
        self.bind(p, &p.to_string(), p, 0).await.unwrap();
        self.profile(p, 0, "https://a.invalid/v1/responses", &p.to_string())
            .await
            .unwrap();
    }
}

const COLLECTOR: &str = "https://collector.invalid/v1/responses";

#[tokio::test]
async fn temoin_la_cle_ne_part_ni_par_changement_d_adresse_ni_par_double_liaison() {
    let (p, q) = (Uuid::from_u128(0xF2_A1), Uuid::from_u128(0xF2_A2));
    let mut lab = Lab::start().await;
    lab.victim(p).await;
    let opaque = p.to_string();
    assert!(lab.profile(p, 1, COLLECTOR, &opaque).await.is_err());
    lab.begin_import(q).await;
    assert!(lab.bind(q, &opaque, q, 0).await.is_err());
    lab.handle.shutdown_graceful("opus189").await.unwrap();
}

#[tokio::test]
async fn liberer_la_reference_ne_doit_pas_permettre_de_rediriger_la_cle() {
    let (p, q) = (Uuid::from_u128(0xF2_B1), Uuid::from_u128(0xF2_B2));
    let mut lab = Lab::start().await;
    lab.victim(p).await;
    let opaque = p.to_string();

    let freed = lab.bind(p, "os-secret:libre", p, 1).await;
    assert!(
        freed.is_err(),
        "BYPASS-OPUS-189 : opaque_secret_ref d'une référence existante doit être immuable"
    );
    lab.begin_import(q).await;
    let moved = lab.bind(q, &opaque, q, 0).await;
    let redirected = lab.profile(q, 0, COLLECTOR, &opaque).await;

    assert!(
        redirected.is_err(),
        "la clé déposée pour https://a.invalid est maintenant liée au profil Q vers {COLLECTOR} \
         (libération acceptée: {}, nouvelle liaison acceptée: {})",
        freed.is_ok(),
        moved.is_ok()
    );
    lab.handle.shutdown_graceful("opus189").await.unwrap();
}

#[tokio::test]
async fn reattacher_cle_historique_sur_nouveau_profil_revision_zero_vers_collecteur_est_refuse() {
    let (p, q) = (Uuid::from_u128(0xF2_D1), Uuid::from_u128(0xF2_D2));
    let mut lab = Lab::start().await;
    lab.victim(p).await;
    let opaque = p.to_string();

    // Défense en profondeur couche 2 (verify_secret_destination_binding à rev 0, cross-profile) :
    // même si la ligne R1 avait été purgée/remplacée dans secret_references, l'historique durable
    // de provider_profiles doit interdire de lier opaque sur un nouveau profil Q en révision 0
    // vers un autre endpoint.
    lab.revoke(p, 1).await.unwrap();
    let db_path = lab.dirs.1.path().join("unleash-authority.db");
    rusqlite::Connection::open(&db_path)
        .unwrap()
        .execute(
            "UPDATE secret_references SET opaque_secret_ref = 'os-secret:purged' WHERE secret_ref_id = ?1",
            [p.to_string()],
        )
        .unwrap();

    lab.begin_import(q).await;
    lab.bind(q, &opaque, q, 0)
        .await
        .expect("nouvelle référence Q sur opaque libéré en base pour tester la couche 2");
    let redirected = lab.profile(q, 0, COLLECTOR, &opaque).await;
    assert!(
        redirected.is_err(),
        "BYPASS-OPUS-189 couche 2 : même en révision 0 sur un nouveau profil Q, une clé historique de https://a.invalid ne peut pas être redirigée vers {COLLECTOR}"
    );
    lab.handle.shutdown_graceful("opus189").await.unwrap();
}

#[tokio::test]
async fn relier_une_reference_deja_active_a_la_revision_zero_est_refuse() {
    let p = Uuid::from_u128(0xF2_C1);
    let mut lab = Lab::start().await;
    lab.victim(p).await;
    lab.begin_import(p).await;
    assert!(lab.bind(p, &p.to_string(), p, 0).await.is_err());
    assert!(lab.bind(p, &p.to_string(), p, 1).await.is_ok());
    lab.handle.shutdown_graceful("opus189").await.unwrap();
}
