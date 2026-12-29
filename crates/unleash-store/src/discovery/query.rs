// SPDX-License-Identifier: Apache-2.0
//! Engagement et relecture d'une observation du registre technique d'un projet (REQ-KNOW-005).

use chrono::{DateTime, Utc};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Map, Value, json};
use unleash_domain::{
    ActorId, CommandId, ProjectId, ReceiptId, Revision, Sha256Digest, TimestampMs,
};
use unleash_protocol::{
    CommandEnvelope, DiscoverResourcesPayload, DiscoveryResourceKind, EventCausationKind,
    ReasonCode, ReceiptState, RegistryScope, Sensitivity, canonicalize_to_string,
    discovery_query_result_ref,
};
use uuid::Uuid;

use super::CREATED_REVISION;
use crate::commands::{
    AggregateKind, CommandMutation, CommitCommandRequest, DaemonStateRow, EventAppendSpec,
    ensure_creation_rev, read_daemon_state_conn,
};
use crate::error::StoreError;
use crate::policies_secrets::{SubjectKind, ensure_subject_not_blocked_tx};
use crate::{SnapshotProjection, UnleashStore};

const COMMAND: &str = "DiscoverResources";
const ENTRY_KIND: &str = DiscoveryResourceKind::TechnicalResource.as_str();
const SCOPE_KIND: &str = "project";

impl UnleashStore {
    /// Relit la page engagée pour l'acteur, la commande et le projet exacts.
    ///
    /// # Errors
    /// Masque les pages absentes ou hors portée et propage les erreurs de lecture du Store.
    pub fn inspect_discovery_query_result(
        &self,
        actor: &ActorId,
        command: CommandId,
        query_id: Uuid,
        project: ProjectId,
    ) -> Result<SnapshotProjection<Value>, StoreError> {
        self.project_snapshot(|conn| {
            let daemon = read_daemon_state_conn(conn)?;
            let page_json: String = conn
                .query_row(
                    "SELECT q.page_json FROM discovery_queries q
                     JOIN command_receipts r ON r.receipt_id=q.command_receipt_id
                         AND r.command_id=q.command_id AND r.aggregate_id=q.query_id
                         AND r.authority_generation=q.authority_generation
                         AND r.command_type=?7 AND r.state='completed'
                     JOIN work_intents i ON i.intent_id=q.intent_id AND i.project_id=q.project_id
                         AND i.revision=q.intent_revision AND i.owner_principal_id=q.owner_principal_id
                         AND i.authority_generation=q.authority_generation AND i.mission_id IS q.mission_id
                     JOIN principals p ON p.principal_id=q.owner_principal_id
                         AND p.actor_id=r.actor_id AND p.state='active'
                     JOIN events e ON e.sequence=r.last_event_seq AND e.stream_id=?5
                         AND e.project_id=q.project_id AND e.aggregate_type='discovery_query'
                         AND e.aggregate_id=q.query_id AND e.event_type='DiscoveryQueryRecorded'
                         AND e.causation_kind='command' AND e.causation_receipt_id=r.receipt_id
                         AND e.command_id=q.command_id AND e.actor_id=r.actor_id
                     WHERE q.query_id=?1 AND q.project_id=?2 AND q.command_id=?3 AND p.actor_id=?4
                       AND q.authority_generation=?6
                       AND (q.mission_id IS NULL OR EXISTS(SELECT 1 FROM missions m
                           WHERE m.mission_id=q.mission_id AND m.project_id=q.project_id))
                       AND json_extract(q.page_json,'$.result_ref')=?8
                       AND json_extract(q.page_json,'$.query_id')=q.query_id
                       AND json_extract(q.page_json,'$.project_id')=q.project_id
                       AND json_extract(q.page_json,'$.command_id')=q.command_id
                       AND json_extract(q.page_json,'$.intent_id')=q.intent_id
                       AND json_extract(q.page_json,'$.intent_revision')=q.intent_revision",
                    params![
                        query_id.to_string(),
                        project.to_string(),
                        command.to_string(),
                        actor.as_str(),
                        daemon.stream_id.to_string(),
                        daemon.authority_generation.to_string(),
                        COMMAND,
                        discovery_query_result_ref(query_id),
                    ],
                    |row| row.get(0),
                )
                .optional()?
                .ok_or_else(hidden_scope)?;
            serde_json::from_str(&page_json).map_err(StoreError::from)
        })
    }
}

/// Lie la recherche préparée à la commande et à la référence qui seront engagées ou rejouées.
pub(crate) fn validate_identity(req: &CommitCommandRequest) -> Result<(), StoreError> {
    let envelope = &req.envelope;
    let CommandMutation::DiscoverResources(payload) = &req.mutation else {
        return if envelope.command_type == COMMAND {
            Err(inconsistent_query())
        } else {
            Ok(())
        };
    };
    let result_ref = discovery_query_result_ref(envelope.aggregate_id);
    if envelope.command_type != COMMAND
        || envelope.project_id != Some(payload.scope.project_id)
        || envelope.aggregate_id.is_nil()
        || envelope.aggregate_id == payload.intent_id
        || req.target_aggregate != AggregateKind::DiscoveryQuery
        || req.receipt_state != ReceiptState::Completed
        || req.operation_id.is_some()
        || req.result_ref.as_deref() != Some(result_ref.as_str())
        || !req.events.is_empty()
        || !req.capacity_reservations.is_empty()
        || !req.budget_reservations.is_empty()
    {
        return Err(inconsistent_query());
    }
    let proposed: DiscoverResourcesPayload =
        serde_json::from_value(Value::Object(envelope.payload.clone()))
            .map_err(|_| inconsistent_query())?;
    if &proposed != payload.as_ref() {
        return Err(inconsistent_query());
    }
    Ok(())
}

/// Engage la visite et l'observation des droits avec le reçu et l'événement.
pub(crate) fn commit_tx(
    tx: &Transaction<'_>,
    daemon: &DaemonStateRow,
    now_ms: TimestampMs,
    receipt: ReceiptId,
    envelope: &CommandEnvelope,
    actor: &ActorId,
    payload: &DiscoverResourcesPayload,
) -> Result<EventAppendSpec, StoreError> {
    ensure_creation_rev(envelope.expected_revision, envelope.command_id)?;
    let project = payload.scope.project_id;
    let project_key = project.to_string();
    let authority = daemon.authority_generation.to_string();
    let visit = read_visit_scope(tx, envelope, payload, &authority, actor)?;
    require_supported_scope(payload)?;
    require_new_query(tx, envelope, &project_key, &visit.principal_id, &authority)?;
    ensure_subject_not_blocked_tx(tx, SubjectKind::Actor, actor.as_str(), Some(project))?;
    let observed = observe_project_technical_registry(tx, &project_key)?;
    let catalog_revision = observed.catalog_revision;
    let observed_at = DateTime::<Utc>::from_timestamp_millis(now_ms.as_i64())
        .ok_or_else(|| StoreError::InvariantViolation("Date de visite invalide".to_owned()))?;
    let query_id = envelope.aggregate_id;
    let coverage_ref = format!("coverage:{query_id}");
    let page = build_discovery_page(
        envelope,
        payload,
        &project_key,
        visit.project_revision,
        &observed,
        observed_at,
    );
    tx.execute(
        "INSERT INTO discovery_queries
         (query_id, project_id, project_revision, intent_id, intent_revision, mission_id,
          mission_revision, command_id, owner_principal_id, authority_generation,
          command_receipt_id, request_json, page_json, coverage_ref, catalog_revision,
          observed_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
        params![
            query_id.to_string(),
            project_key,
            visit.project_revision,
            payload.intent_id.to_string(),
            visit.intent_revision,
            visit.mission_id,
            visit.mission_revision,
            envelope.command_id.to_string(),
            visit.principal_id,
            authority,
            receipt.to_string(),
            serde_json::to_string(&envelope.payload)?,
            serde_json::to_string(&page)?,
            coverage_ref,
            catalog_revision,
            now_ms.as_i64(),
        ],
    )?;
    retain_actor_access_observation(tx, query_id, actor, &project_key)?;
    Ok(EventAppendSpec {
        event_type: "DiscoveryQueryRecorded".to_owned(),
        aggregate_type: AggregateKind::DiscoveryQuery,
        aggregate_id: query_id,
        aggregate_revision: CREATED_REVISION,
        project_id: Some(project),
        correlation_id: envelope.request_id.as_uuid(),
        causation_kind: EventCausationKind::Command,
        causation_id: None,
        payload: Map::from_iter([
            ("intent_id".to_owned(), json!(payload.intent_id)),
            ("intent_revision".to_owned(), json!(payload.intent_revision)),
            ("resource_kinds".to_owned(), json!(payload.resource_kinds)),
            ("catalog_revision".to_owned(), json!(catalog_revision)),
            ("coverage_ref".to_owned(), json!(coverage_ref)),
        ]),
        sensitivity: Sensitivity::Project,
        outbox_destinations: Vec::new(),
    })
}

fn build_discovery_page(
    envelope: &CommandEnvelope,
    payload: &DiscoverResourcesPayload,
    project_key: &str,
    project_revision: i64,
    observed: &ObservedProjectRegistry,
    observed_at: DateTime<Utc>,
) -> Value {
    let query_id = envelope.aggregate_id;
    let result_ref = discovery_query_result_ref(query_id);
    let coverage_ref = format!("coverage:{query_id}");
    let selected = select_technical_candidates(&observed.entries, &payload.query);
    let page_limit = usize::try_from(payload.limit).unwrap_or(100).min(100);
    let truncated = selected.len() > page_limit;
    let results: Vec<Value> = selected
        .iter()
        .take(page_limit)
        .map(|entry| project_technical_candidate(entry, project_key, project_revision, observed_at))
        .collect();
    let coverage_status = if truncated { "partial" } else { "complete" };
    let limitations: Vec<String> = if truncated {
        vec![format!(
            "Catalogue technique borné à {page_limit} entrée(s) sur {} dans la portée du projet",
            selected.len()
        )]
    } else {
        Vec::new()
    };
    let warnings: Vec<String> = if truncated {
        vec![String::from(
            "Augmentez la limite de page (jusqu'à 100) ou affinez la requête pour consulter le reste du registre technique.",
        )]
    } else {
        Vec::new()
    };
    json!({
        "project_id": payload.scope.project_id,
        "command_id": envelope.command_id,
        "result_ref": result_ref,
        "query_id": query_id,
        "intent_id": payload.intent_id,
        "intent_revision": payload.intent_revision,
        "catalog_revision": observed.catalog_revision,
        "coverage_ref": coverage_ref,
        "coverage": {
            "status": coverage_status,
            "scope": payload.scope,
            "registry_observations": [{
                "entry_kind": ENTRY_KIND,
                "scope_kind": SCOPE_KIND,
                "scope_owner_key": project_key,
                "observed_at": observed_at,
            }],
            "limitations": limitations,
        },
        "results": results,
        "warnings": warnings,
        "next_cursor": null,
    })
}

fn retain_actor_access_observation(
    tx: &Transaction<'_>,
    query_id: Uuid,
    actor: &ActorId,
    project_key: &str,
) -> Result<(), StoreError> {
    tx.execute(
        "INSERT INTO discovery_query_access_observations (query_id, actor_suspensions_json)
         VALUES (?1, ?2)",
        params![
            query_id.to_string(),
            read_actor_access_observation(tx, actor, project_key)?
        ],
    )?;
    Ok(())
}

pub(super) fn read_actor_access_observation(
    conn: &Connection,
    actor: &ActorId,
    project_key: &str,
) -> Result<String, StoreError> {
    // Les portées sont celles de la garde d'acteur.
    let mut statement = conn.prepare(
        "SELECT scope_kind, scope_id, revision FROM subject_suspensions
         WHERE subject_kind=?1 AND subject_id=?2
           AND (scope_kind='global' OR (scope_kind='project' AND scope_id=?3))
         ORDER BY scope_kind, scope_id",
    )?;
    let revisions = statement
        .query_map(
            params![SubjectKind::Actor.as_str(), actor.as_str(), project_key],
            |row| {
                Ok(json!({
                    "scope_kind": row.get::<_, String>(0)?,
                    "scope_id": row.get::<_, String>(1)?,
                    "revision": row.get::<_, i64>(2)?,
                }))
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(canonicalize_to_string(&revisions)?)
}

struct VisitScope {
    principal_id: String,
    project_revision: i64,
    intent_revision: i64,
    mission_id: Option<String>,
    mission_revision: Option<i64>,
}

fn read_visit_scope(
    tx: &Transaction<'_>,
    envelope: &CommandEnvelope,
    payload: &DiscoverResourcesPayload,
    authority: &str,
    actor: &ActorId,
) -> Result<VisitScope, StoreError> {
    let visit = tx
        .query_row(
            "SELECT p.principal_id, project.revision, i.revision, m.mission_id, m.revision
             FROM work_intents i
             JOIN principals p ON p.principal_id=i.owner_principal_id
             JOIN projects project ON project.project_id=i.project_id
             LEFT JOIN missions m ON m.mission_id=i.mission_id AND m.project_id=i.project_id
             WHERE i.intent_id=?1 AND i.project_id=?2 AND i.authority_generation=?3
               AND p.actor_id=?4 AND p.state='active'
               AND (i.mission_id IS NULL OR m.mission_id IS NOT NULL)",
            params![
                payload.intent_id.to_string(),
                payload.scope.project_id.to_string(),
                authority,
                actor.as_str(),
            ],
            |row| {
                Ok(VisitScope {
                    principal_id: row.get(0)?,
                    project_revision: row.get(1)?,
                    intent_revision: row.get(2)?,
                    mission_id: row.get(3)?,
                    mission_revision: row.get(4)?,
                })
            },
        )
        .optional()?
        .ok_or_else(hidden_scope)?;
    let revision = u64::try_from(visit.intent_revision)
        .map_err(|_| StoreError::InvariantViolation("Révision d'intention invalide".to_owned()))?;
    if revision != payload.intent_revision {
        return Err(StoreError::RevisionConflict {
            current_revision: Revision::new(revision),
            expected_revision: Revision::new(payload.intent_revision),
            command_id: Some(envelope.command_id),
        });
    }
    Ok(visit)
}

fn require_new_query(
    tx: &Transaction<'_>,
    envelope: &CommandEnvelope,
    project_key: &str,
    principal: &str,
    authority: &str,
) -> Result<(), StoreError> {
    let same_scope = tx
        .query_row(
            "SELECT project_id=?2 AND owner_principal_id=?3 AND authority_generation=?4
             FROM discovery_queries WHERE query_id=?1",
            params![
                envelope.aggregate_id.to_string(),
                project_key,
                principal,
                authority
            ],
            |row| row.get::<_, bool>(0),
        )
        .optional()?;
    match same_scope {
        None => Ok(()),
        Some(true) => Err(StoreError::RevisionConflict {
            current_revision: CREATED_REVISION,
            expected_revision: envelope.expected_revision,
            command_id: Some(envelope.command_id),
        }),
        Some(false) => Err(hidden_scope()),
    }
}

fn require_supported_scope(payload: &DiscoverResourcesPayload) -> Result<(), StoreError> {
    if payload.scope.registry_scopes.as_slice() != [RegistryScope::Project]
        || payload.resource_kinds.as_slice() != [DiscoveryResourceKind::TechnicalResource]
        || !payload.scope.repo_ids.is_empty()
        || !payload.scope.source_binding_ids.is_empty()
        || payload.consumer_context_ref.is_some()
        || payload.include_unmerged
        || payload.opaque_cursor.is_some()
    {
        return Err(unavailable(
            "Portée ou option de recherche non prise en charge",
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RegistryTechnicalEntry {
    entry_id: String,
    state: String,
    revision: i64,
    latest_version_id: Option<String>,
    latest_version: Option<i64>,
    latest_content_hash: Option<String>,
    latest_publication_state: Option<String>,
}

struct ObservedProjectRegistry {
    catalog_revision: i64,
    entries: Vec<RegistryTechnicalEntry>,
}

fn observe_project_technical_registry(
    conn: &Connection,
    project_key: &str,
) -> Result<ObservedProjectRegistry, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT
            e.entry_id,
            e.state,
            e.revision,
            (SELECT v.registry_version_id FROM registry_versions v
              WHERE v.entry_kind = e.entry_kind AND v.scope_kind = e.scope_kind
                AND v.scope_owner_key = e.scope_owner_key AND v.entry_id = e.entry_id
              ORDER BY v.version DESC, v.registry_version_id ASC LIMIT 1),
            (SELECT v.version FROM registry_versions v
              WHERE v.entry_kind = e.entry_kind AND v.scope_kind = e.scope_kind
                AND v.scope_owner_key = e.scope_owner_key AND v.entry_id = e.entry_id
              ORDER BY v.version DESC, v.registry_version_id ASC LIMIT 1),
            (SELECT v.content_hash FROM registry_versions v
              WHERE v.entry_kind = e.entry_kind AND v.scope_kind = e.scope_kind
                AND v.scope_owner_key = e.scope_owner_key AND v.entry_id = e.entry_id
              ORDER BY v.version DESC, v.registry_version_id ASC LIMIT 1),
            (SELECT v.publication_state FROM registry_versions v
              WHERE v.entry_kind = e.entry_kind AND v.scope_kind = e.scope_kind
                AND v.scope_owner_key = e.scope_owner_key AND v.entry_id = e.entry_id
              ORDER BY v.version DESC, v.registry_version_id ASC LIMIT 1)
         FROM registry_entries e
         WHERE e.entry_kind = ?1 AND e.scope_kind = ?2 AND e.scope_owner_key = ?3
         ORDER BY e.entry_id ASC",
    )?;
    let entries = stmt
        .query_map(params![ENTRY_KIND, SCOPE_KIND, project_key], |row| {
            Ok(RegistryTechnicalEntry {
                entry_id: row.get(0)?,
                state: row.get(1)?,
                revision: row.get(2)?,
                latest_version_id: row.get(3)?,
                latest_version: row.get(4)?,
                latest_content_hash: row.get(5)?,
                latest_publication_state: row.get(6)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let catalog_revision = compute_catalog_revision(project_key, &entries)?;
    Ok(ObservedProjectRegistry {
        catalog_revision,
        entries,
    })
}

pub(super) fn current_project_catalog_revision(
    conn: &Connection,
    project_key: &str,
) -> Result<i64, StoreError> {
    Ok(observe_project_technical_registry(conn, project_key)?.catalog_revision)
}

fn compute_catalog_revision(
    project_key: &str,
    entries: &[RegistryTechnicalEntry],
) -> Result<i64, StoreError> {
    // Identité déterministe de l'état du registre technique du projet :
    // - registre vide : conserve la préimage exacte `.../empty` ;
    // - registre peuplé : évolue de façon déterministe dès qu'une entrée ou version change.
    let state = if entries.is_empty() {
        format!("catalog.v1/{ENTRY_KIND}/{SCOPE_KIND}/{project_key}/empty")
    } else {
        let canonical_entries: Vec<Value> = entries
            .iter()
            .map(|entry| {
                json!({
                    "entry_id": entry.entry_id,
                    "state": entry.state,
                    "revision": entry.revision,
                    "version_id": entry.latest_version_id,
                    "version": entry.latest_version,
                    "content_hash": entry.latest_content_hash,
                    "publication_state": entry.latest_publication_state,
                })
            })
            .collect();
        let canonical = canonicalize_to_string(&canonical_entries)?;
        format!("catalog.v1/{ENTRY_KIND}/{SCOPE_KIND}/{project_key}/entries/{canonical}")
    };
    let digest = Sha256Digest::from_bytes(state.as_bytes());
    let mut revision_bytes = [0; 8];
    revision_bytes[1..].copy_from_slice(&digest.as_raw_bytes()[..7]);
    let wire_integer_mask = (1_i64 << 53) - 1;
    Ok(i64::from_be_bytes(revision_bytes) & wire_integer_mask)
}

fn query_tokens(query: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    for ch in query.chars() {
        if ch.is_alphanumeric() {
            for lower in ch.to_lowercase() {
                current.push(lower);
            }
        } else if !current.is_empty() {
            if current.chars().count() >= 2 {
                tokens.push(std::mem::take(&mut current));
            } else {
                current.clear();
            }
        }
    }
    if current.chars().count() >= 2 {
        tokens.push(current);
    }
    tokens
}

fn score_technical_entry(
    entry: &RegistryTechnicalEntry,
    trimmed_query_lower: &str,
    tokens: &[String],
) -> u32 {
    if trimmed_query_lower == "*" {
        return 0;
    }
    let entry_id_lower = entry.entry_id.to_lowercase();
    let version_id_lower = entry
        .latest_version_id
        .as_deref()
        .map(str::to_lowercase)
        .unwrap_or_default();
    if entry_id_lower == trimmed_query_lower {
        return 100;
    }
    let mut score = 0_u32;
    if !trimmed_query_lower.is_empty()
        && (entry_id_lower.contains(trimmed_query_lower)
            || (!version_id_lower.is_empty() && version_id_lower.contains(trimmed_query_lower)))
    {
        score = score.saturating_add(50);
    }
    for token in tokens {
        if entry_id_lower.contains(token.as_str())
            || (!version_id_lower.is_empty() && version_id_lower.contains(token.as_str()))
        {
            score = score.saturating_add(10);
        }
    }
    score
}

fn select_technical_candidates<'a>(
    entries: &'a [RegistryTechnicalEntry],
    raw_query: &str,
) -> Vec<&'a RegistryTechnicalEntry> {
    let trimmed_lower = raw_query.trim().to_lowercase();
    let tokens = query_tokens(&trimmed_lower);
    let mut scored: Vec<(u32, &'a RegistryTechnicalEntry)> = entries
        .iter()
        .map(|entry| (score_technical_entry(entry, &trimmed_lower, &tokens), entry))
        .collect();
    if scored.iter().any(|(score, _)| *score > 0) {
        scored.retain(|(score, _)| *score > 0);
        scored.sort_by(|(score_a, entry_a), (score_b, entry_b)| {
            score_b
                .cmp(score_a)
                .then_with(|| entry_a.entry_id.cmp(&entry_b.entry_id))
        });
        scored.into_iter().map(|(_, entry)| entry).collect()
    } else {
        // Aucun jeton lexical ne correspond directement (ex. objectif en langage naturel) :
        // exposer le registre technique complet du projet trié de façon déterministe pour
        // éviter tout faux état vide (R2-V1-AUI-0922).
        entries.iter().collect()
    }
}

fn extract_sha256_hex(raw: Option<&str>, fallback_preimage: &str) -> String {
    if let Some(value) = raw {
        let candidate = value.trim().strip_prefix("sha256:").unwrap_or(value.trim());
        let lower = candidate.to_ascii_lowercase();
        if lower.len() == 64 && lower.bytes().all(|b| b.is_ascii_hexdigit()) {
            return lower;
        }
    }
    let digest = Sha256Digest::from_bytes(fallback_preimage.as_bytes());
    digest
        .as_prefixed_str()
        .trim_start_matches("sha256:")
        .to_owned()
}

fn project_technical_candidate(
    entry: &RegistryTechnicalEntry,
    project_key: &str,
    project_revision: i64,
    observed_at: DateTime<Utc>,
) -> Value {
    let version_id = entry
        .latest_version_id
        .clone()
        .unwrap_or_else(|| format!("entry:{}:rev:{}", entry.entry_id, entry.revision));
    let generation = entry.latest_version.unwrap_or(entry.revision).max(0);
    let fallback_preimage = format!(
        "registry-entry.v1/{ENTRY_KIND}/{SCOPE_KIND}/{project_key}/{}/{}/{}",
        entry.entry_id, entry.state, entry.revision
    );
    let digest_hex = extract_sha256_hex(entry.latest_content_hash.as_deref(), &fallback_preimage);
    let is_removed = matches!(entry.state.as_str(), "deleted" | "revoked")
        || entry.latest_publication_state.as_deref() == Some("revoked");
    let source_state = if is_removed { "deleted" } else { "present" };
    let availability = if is_removed {
        "unavailable"
    } else {
        "locally_available"
    };
    json!({
        "resource_id": entry.entry_id,
        "kind": ENTRY_KIND,
        "source_ref": {
            "source_kind": "registry_version",
            "capture_consistency": "immutable_version_coherent",
            "registry_kind": ENTRY_KIND,
            "resource_id": entry.entry_id,
            "namespace": SCOPE_KIND,
            "namespace_ref": project_key,
            "source_id": format!("registry:{ENTRY_KIND}:{SCOPE_KIND}:{project_key}:{}", entry.entry_id),
            "version_id": version_id,
            "content_digest": {
                "algorithm": "sha256",
                "hex": digest_hex,
            },
            "generation": generation,
            "access_policy_ref": format!("project-scope:{project_key}"),
            "acl_revision": project_revision.max(0),
            "observed_at": observed_at,
        },
        "consumer_context_ref": format!("project:{project_key}"),
        "annotations_observed_at": observed_at,
        "method": "registry_scan",
        "profile_ref": Value::Null,
        "confidence": "declared",
        "source_state": source_state,
        "code_state": "not_applicable",
        "work_state": "not_applicable",
        "work_state_provenance": "not_applicable",
        "integration_state": "not_applicable",
        "integration_target": Value::Null,
        "freshness": "current",
        "availability": availability,
    })
}

fn inconsistent_query() -> StoreError {
    StoreError::InvalidArgument {
        reason: None,
        message: "Recherche incohérente avec la commande".to_owned(),
    }
}

fn hidden_scope() -> StoreError {
    StoreError::NotFound("Périmètre de découverte introuvable ou masqué".to_owned())
}

fn unavailable(message: &str) -> StoreError {
    StoreError::InvalidArgument {
        reason: Some(ReasonCode::CapabilityUnavailable),
        message: message.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CommitCommandRequest, StoreConfig, WriteCriticality};
    use unleash_domain::RequestId;
    use unleash_testkit::local_test_dir;

    #[test]
    #[allow(clippy::too_many_lines)]
    fn test_r2_v1_aui_0922_discover_resources_returns_populated_technical_registry()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = local_test_dir("r2-v1-aui-0922-discovery")?;
        let store = UnleashStore::open(StoreConfig::new(dir.path()))?;
        let actor = ActorId::new("fixture:aui-0922")?;
        store.register_principal("p-aui-0922", "user", actor.as_str())?;
        let auth = store.active_authority_generation()?;
        let project = ProjectId::from_u128(0x0922_0001);
        let other_project = ProjectId::from_u128(0x0922_0002);

        store.execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let ts = now.as_i64();
            tx.execute(
                "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms)
                 VALUES(?1, 'Projet AUI-0922', 1, 'active', 1, ?3),
                       (?2, 'Autre Projet AUI-0922', 1, 'active', 1, ?3)",
                params![project.to_string(), other_project.to_string(), ts],
            )?;
            Ok(())
        })?;

        let intent_id = Uuid::from_u128(0x0922_0101);
        let intent_payload = json!({
            "category": "technical_resource",
            "objective": "Catalogue technique peuplé du projet",
            "mission_id": null,
            "constraints": [],
            "deadline_at": null,
        });
        let intent_env = CommandEnvelope {
            protocol_version: unleash_protocol::ProtocolVersion,
            request_id: RequestId::from_u128(0x0922_0100),
            command_id: CommandId::from_u128(0x0922_0100),
            authority_generation: auth,
            actor_ref: None,
            project_id: Some(project),
            aggregate_id: intent_id,
            expected_revision: Revision::INITIAL,
            command_type: "DeclareWorkIntent".to_owned(),
            payload: serde_json::from_value(intent_payload.clone())?,
        };
        let intent_res = store.commit_command(CommitCommandRequest {
            actor_id: actor.clone(),
            envelope: intent_env,
            target_aggregate: AggregateKind::DiscoveryIntent,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::DeclareWorkIntent(Box::new(serde_json::from_value(
                intent_payload,
            )?)),
            events: Vec::new(),
            capacity_reservations: Vec::new(),
            budget_reservations: Vec::new(),
        })?;
        let declared_revision = intent_res.receipt().new_revision;

        // 1) Empty registry baseline: deterministic catalog_revision and empty results.
        let empty_query_id = Uuid::from_u128(0x0922_0201);
        let empty_payload = json!({
            "intent_id": intent_id,
            "intent_revision": declared_revision,
            "resource_kinds": ["technical_resource"],
            "query": "connecteur facturation",
            "scope": {
                "project_id": project,
                "repo_ids": [],
                "source_binding_ids": [],
                "registry_scopes": ["project"],
            },
            "consumer_context_ref": null,
            "include_unmerged": false,
            "required_freshness": "current",
            "limit": 20,
        });
        let empty_cmd_id = CommandId::from_u128(0x0922_0200);
        let empty_env = CommandEnvelope {
            protocol_version: unleash_protocol::ProtocolVersion,
            request_id: RequestId::from_u128(0x0922_0200),
            command_id: empty_cmd_id,
            authority_generation: auth,
            actor_ref: None,
            project_id: Some(project),
            aggregate_id: empty_query_id,
            expected_revision: Revision::INITIAL,
            command_type: COMMAND.to_owned(),
            payload: serde_json::from_value(empty_payload.clone())?,
        };
        store.commit_command(CommitCommandRequest {
            actor_id: actor.clone(),
            envelope: empty_env,
            target_aggregate: AggregateKind::DiscoveryQuery,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: Some(discovery_query_result_ref(empty_query_id)),
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::DiscoverResources(Box::new(serde_json::from_value(
                empty_payload,
            )?)),
            events: Vec::new(),
            capacity_reservations: Vec::new(),
            budget_reservations: Vec::new(),
        })?;
        let empty_page = store
            .inspect_discovery_query_result(&actor, empty_cmd_id, empty_query_id, project)?
            .value;
        assert_eq!(empty_page.get("results"), Some(&json!([])));
        let empty_catalog_rev = empty_page
            .get("catalog_revision")
            .and_then(Value::as_i64)
            .ok_or("empty catalog_revision missing")?;

        // 2) Populate project technical registry (2 entries in project + 1 in another project).
        let version_hash = Sha256Digest::from_bytes(b"tech-res-billing-v2");
        store.execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let ts = now.as_i64();
            tx.execute(
                "INSERT INTO registry_entries(entry_kind, scope_kind, scope_owner_key, entry_id, state, revision)
                 VALUES
                    ('technical_resource', 'project', ?1, 'tech.billing.connector', 'active', 2),
                    ('technical_resource', 'project', ?1, 'tech.alpha.cache', 'active', 1),
                    ('technical_resource', 'project', ?2, 'tech.foreign.secret', 'active', 1)",
                params![project.to_string(), other_project.to_string()],
            )?;
            let disc_hash = Sha256Digest::from_bytes(b"disc-aui-0922");
            tx.execute(
                "INSERT INTO discovery_receipts(discovery_receipt_id, authority_generation, decision, content_hash, created_at_ms)
                 VALUES('disc-aui-0922', ?1, 'create', ?2, ?3)",
                params![auth.to_string(), disc_hash.as_prefixed_str(), ts],
            )?;
            tx.execute(
                "INSERT INTO evaluation_reports(
                    evaluation_report_id, subject_kind, subject_id, required_checks,
                    judge_policy, result, content_hash, created_at_ms
                 ) VALUES('eval-aui-0922', 'technical_resource', 'tech.billing.connector', '[]', 'deterministic.v1', 'pass', ?1, ?2)",
                params![disc_hash.as_prefixed_str(), ts],
            )?;
            tx.execute(
                "INSERT INTO registry_versions(
                    registry_version_id, entry_kind, scope_kind, scope_owner_key, entry_id,
                    version, schema_version, content_hash, publication_state,
                    author_principal_id, discovery_receipt_id, evaluation_report_id, published_at_ms
                 ) VALUES(
                    'rv-billing-2', 'technical_resource', 'project', ?1, 'tech.billing.connector',
                    2, 1, ?2, 'published', 'p-aui-0922', 'disc-aui-0922', 'eval-aui-0922', ?3
                 )",
                params![project.to_string(), version_hash.as_prefixed_str(), ts],
            )?;
            Ok(())
        })?;

        // 3) DiscoverResources on the populated project registry MUST succeed and project real candidates.
        let pop_query_id = Uuid::from_u128(0x0922_0301);
        let pop_cmd_id = CommandId::from_u128(0x0922_0300);
        let pop_payload = json!({
            "intent_id": intent_id,
            "intent_revision": declared_revision,
            "resource_kinds": ["technical_resource"],
            "query": "procédure locale documentée",
            "scope": {
                "project_id": project,
                "repo_ids": [],
                "source_binding_ids": [],
                "registry_scopes": ["project"],
            },
            "consumer_context_ref": null,
            "include_unmerged": false,
            "required_freshness": "current",
            "limit": 20,
        });
        let pop_env = CommandEnvelope {
            protocol_version: unleash_protocol::ProtocolVersion,
            request_id: RequestId::from_u128(0x0922_0300),
            command_id: pop_cmd_id,
            authority_generation: auth,
            actor_ref: None,
            project_id: Some(project),
            aggregate_id: pop_query_id,
            expected_revision: Revision::INITIAL,
            command_type: COMMAND.to_owned(),
            payload: serde_json::from_value(pop_payload.clone())?,
        };
        store.commit_command(CommitCommandRequest {
            actor_id: actor.clone(),
            envelope: pop_env,
            target_aggregate: AggregateKind::DiscoveryQuery,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: Some(discovery_query_result_ref(pop_query_id)),
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::DiscoverResources(Box::new(serde_json::from_value(
                pop_payload,
            )?)),
            events: Vec::new(),
            capacity_reservations: Vec::new(),
            budget_reservations: Vec::new(),
        })?;
        let pop_page = store
            .inspect_discovery_query_result(&actor, pop_cmd_id, pop_query_id, project)?
            .value;
        let pop_catalog_rev = pop_page
            .get("catalog_revision")
            .and_then(Value::as_i64)
            .ok_or("populated catalog_revision missing")?;
        assert_ne!(
            pop_catalog_rev, empty_catalog_rev,
            "catalog_revision must advance when entries are added"
        );
        let results = pop_page
            .get("results")
            .and_then(Value::as_array)
            .ok_or("results array missing")?;
        let ids: Vec<&str> = results
            .iter()
            .filter_map(|item| item.get("resource_id").and_then(Value::as_str))
            .collect();
        assert_eq!(
            ids,
            vec!["tech.alpha.cache", "tech.billing.connector"],
            "populated project technical registry must return deterministic project-scoped results without foreign leaks"
        );
        let billing = results.get(1).ok_or("billing candidate missing")?;
        assert_eq!(billing.get("kind"), Some(&json!("technical_resource")));
        assert_eq!(
            billing.pointer("/source_ref/source_kind"),
            Some(&json!("registry_version"))
        );
        assert_eq!(
            billing.pointer("/source_ref/version_id"),
            Some(&json!("rv-billing-2"))
        );
        assert_eq!(
            billing.pointer("/source_ref/namespace"),
            Some(&json!("project"))
        );
        assert_eq!(
            billing.pointer("/source_ref/namespace_ref"),
            Some(&json!(project))
        );
        assert_eq!(billing.get("code_state"), Some(&json!("not_applicable")));
        assert_eq!(
            billing.get("integration_state"),
            Some(&json!("not_applicable"))
        );
        assert_eq!(billing.get("integration_target"), Some(&Value::Null));
        assert_eq!(
            pop_page.pointer("/coverage/status"),
            Some(&json!("complete"))
        );

        // 4) Validation stricte contre `.claude/schemas/ipc-query-response.schema.json#/$defs/discovery_query_response`.
        let schemas_dir =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.claude/schemas");
        let mut registry = jsonschema::Registry::new();
        for entry in std::fs::read_dir(&schemas_dir)? {
            let path = entry?.path();
            if path.extension().and_then(|s| s.to_str()) == Some("json") {
                let doc: Value = serde_json::from_str(&std::fs::read_to_string(&path)?)?;
                if let Some(id) = doc.get("$id").and_then(Value::as_str) {
                    registry = registry.add(id, doc.clone())?;
                }
            }
        }
        let registry = registry.prepare()?;
        let response_schema: Value = serde_json::from_str(&std::fs::read_to_string(
            schemas_dir.join("ipc-query-response.schema.json"),
        )?)?;
        let response_id = response_schema
            .get("$id")
            .and_then(Value::as_str)
            .ok_or("response schema $id")?;
        let validator = jsonschema::options()
            .should_validate_formats(true)
            .with_registry(&registry)
            .build(&json!({
                "$schema": "https://json-schema.org/draft/2020-12/schema",
                "$ref": format!("{response_id}#/$defs/discovery_query_response"),
            }))?;
        let wrapped = json!({
            "request_id": RequestId::from_u128(0x0922_0399),
            "watermark": {
                "stream_id": Uuid::from_u128(0x0922_0398),
                "sequence": 1,
            },
            "result": pop_page,
        });
        assert!(
            validator.is_valid(&wrapped),
            "populated discovery page violates ipc-query-response.schema.json: {:?}",
            validator
                .iter_errors(&wrapped)
                .map(|e| e.to_string())
                .collect::<Vec<_>>()
        );

        // 5) Troncature bornée par `limit: 1` -> `coverage.status == "partial"` + limitations non vides.
        let lim_query_id = Uuid::from_u128(0x0922_0401);
        let lim_cmd_id = CommandId::from_u128(0x0922_0400);
        let lim_payload = json!({
            "intent_id": intent_id,
            "intent_revision": declared_revision,
            "resource_kinds": ["technical_resource"],
            "query": "procédure locale documentée",
            "scope": {
                "project_id": project,
                "repo_ids": [],
                "source_binding_ids": [],
                "registry_scopes": ["project"],
            },
            "consumer_context_ref": null,
            "include_unmerged": false,
            "required_freshness": "current_or_explicitly_partial",
            "limit": 1,
        });
        let lim_env = CommandEnvelope {
            protocol_version: unleash_protocol::ProtocolVersion,
            request_id: RequestId::from_u128(0x0922_0400),
            command_id: lim_cmd_id,
            authority_generation: auth,
            actor_ref: None,
            project_id: Some(project),
            aggregate_id: lim_query_id,
            expected_revision: Revision::INITIAL,
            command_type: COMMAND.to_owned(),
            payload: serde_json::from_value(lim_payload.clone())?,
        };
        store.commit_command(CommitCommandRequest {
            actor_id: actor.clone(),
            envelope: lim_env,
            target_aggregate: AggregateKind::DiscoveryQuery,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: Some(discovery_query_result_ref(lim_query_id)),
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::DiscoverResources(Box::new(serde_json::from_value(
                lim_payload,
            )?)),
            events: Vec::new(),
            capacity_reservations: Vec::new(),
            budget_reservations: Vec::new(),
        })?;
        let lim_page = store
            .inspect_discovery_query_result(&actor, lim_cmd_id, lim_query_id, project)?
            .value;
        assert_eq!(
            lim_page
                .get("results")
                .and_then(Value::as_array)
                .map(Vec::len),
            Some(1)
        );
        assert_eq!(
            lim_page.pointer("/coverage/status"),
            Some(&json!("partial"))
        );
        assert!(
            lim_page
                .pointer("/coverage/limitations")
                .and_then(Value::as_array)
                .is_some_and(|l| !l.is_empty())
        );

        store.shutdown()?;
        Ok(())
    }
}
