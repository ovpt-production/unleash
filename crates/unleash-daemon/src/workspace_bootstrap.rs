// SPDX-License-Identifier: Apache-2.0
//! Auto-création et auto-adoption idempotente du répertoire persistant `WORKSPACE_DIR`
//! et du répertoire compétences `UNLEASH_SKILLS_DIR` au démarrage d'`unleashd` (`UX-27`).
//!
//! - Défense en profondeur : exécute `std::fs::create_dir_all` sur `WORKSPACE_DIR`
//!   (ou `UNLEASH_WORKSPACE_DIR`) et `UNLEASH_SKILLS_DIR` s'ils sont renseignés.
//! - Auto-adoption idempotente en `SQLite` via les mutations canoniques `CreateProject` et
//!   `ReviseProjectWithWorkspace` : aucun doublon au redémarrage.
//! - Rejette strictement toute traversée `..`, tout lien symbolique terminal et tout chemin
//!   sous `.claude/` (`INV-046`).

use std::path::{Component, Path, PathBuf};

use serde_json::{Map, Value};
use unleash_domain::{ActorId, AuthorityGeneration, CommandId, ProjectId, RequestId, Revision};
use unleash_platform::{assert_not_under_claude, effective_uid};
use unleash_protocol::{CommandEnvelope, ProtocolVersion, ReceiptState};
use unleash_store::knowledge_index::{ListWorkspacesQuery, WorkspaceState};
use unleash_store::projects_settings::ProjectRevisionSpec;
use unleash_store::{
    AggregateKind, CommandMutation, CommitCommandRequest, ProjectRepositorySpec, ProjectSourceSpec,
    UnleashStore,
};
use uuid::Uuid;

use crate::error::DaemonError;

const DEFAULT_PERSISTENT_PROJECT_NAME: &str = "Espace de travail persistant";

/// Résultat structuré de l'amorçage idempotent du workspace persistant au démarrage.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceBootstrapOutcome {
    /// Chemin canonique du répertoire persistant adopté.
    pub workspace_dir: PathBuf,
    /// Identifiant du projet propriétaire.
    pub project_id: ProjectId,
    /// Identifiant de l'espace de travail logique adopté.
    pub workspace_id: String,
    /// `true` si le projet par défaut vient d'être créé lors de ce démarrage.
    pub created_project: bool,
    /// `true` si l'espace de travail vient d'être adopté lors de ce démarrage.
    pub adopted_workspace: bool,
}

/// Résout le chemin de `WORKSPACE_DIR` depuis la configuration explicite ou l'environnement
/// (`WORKSPACE_DIR` puis `UNLEASH_WORKSPACE_DIR`).
#[must_use]
pub fn resolve_auto_workspace_dir(configured: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = configured
        && !path.as_os_str().is_empty()
    {
        return Some(path.to_path_buf());
    }
    read_non_empty_env_path("WORKSPACE_DIR")
        .or_else(|| read_non_empty_env_path("UNLEASH_WORKSPACE_DIR"))
}

/// Résout le chemin de `UNLEASH_SKILLS_DIR` depuis la configuration explicite ou l'environnement.
#[must_use]
pub fn resolve_auto_skills_dir(configured: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = configured
        && !path.as_os_str().is_empty()
    {
        return Some(path.to_path_buf());
    }
    read_non_empty_env_path("UNLEASH_SKILLS_DIR")
}

fn read_non_empty_env_path(name: &str) -> Option<PathBuf> {
    std::env::var(name)
        .ok()
        .map(|raw| raw.trim().to_owned())
        .filter(|raw| !raw.is_empty())
        .map(PathBuf::from)
}

fn read_non_empty_env_str(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|raw| raw.trim().to_owned())
        .filter(|raw| !raw.is_empty() && raw.len() <= 128 && !raw.chars().any(char::is_control))
}

fn validate_and_create_dir(path: &Path, label: &str) -> Result<PathBuf, DaemonError> {
    if path.as_os_str().is_empty() {
        return Err(DaemonError::InvalidConfiguration(format!(
            "{label} ne peut pas être vide"
        )));
    }
    for comp in path.components() {
        if matches!(comp, Component::ParentDir) {
            return Err(DaemonError::InvalidConfiguration(format!(
                "traversée de répertoire interdite dans {label} : {}",
                path.display()
            )));
        }
    }
    assert_not_under_claude(path)?;
    if let Ok(meta) = std::fs::symlink_metadata(path)
        && meta.file_type().is_symlink()
    {
        return Err(DaemonError::InvalidConfiguration(format!(
            "lien symbolique interdit pour {label} : {}",
            path.display()
        )));
    }
    std::fs::create_dir_all(path).map_err(|err| {
        DaemonError::InvalidConfiguration(format!(
            "impossible de créer {label} ({}) : {err}",
            path.display()
        ))
    })?;
    let meta = std::fs::symlink_metadata(path).map_err(|err| {
        DaemonError::InvalidConfiguration(format!(
            "impossible de lire les métadonnées de {label} ({}) : {err}",
            path.display()
        ))
    })?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(DaemonError::InvalidConfiguration(format!(
            "{label} doit être un répertoire réel : {}",
            path.display()
        )));
    }
    let canonical = std::fs::canonicalize(path).map_err(|err| {
        DaemonError::InvalidConfiguration(format!(
            "impossible de canonicaliser {label} ({}) : {err}",
            path.display()
        ))
    })?;
    assert_not_under_claude(&canonical)?;
    Ok(canonical)
}

/// Crée de manière idempotente `UNLEASH_SKILLS_DIR` s'il est configuré (`UX-27`).
///
/// # Errors
/// Retourne [`DaemonError`] si le chemin est invalide, sous `.claude/` ou non créable.
pub fn ensure_skills_dir_exists(skills_dir: &Path) -> Result<PathBuf, DaemonError> {
    validate_and_create_dir(skills_dir, "UNLEASH_SKILLS_DIR")
}

struct ProjectAdoptionTarget {
    project_id: ProjectId,
    name: String,
    description: String,
    weight: i64,
    expected_revision: Revision,
    created_project: bool,
    sources: Vec<ProjectSourceSpec>,
    repositories: Vec<ProjectRepositorySpec>,
    settings_json: Value,
}

fn bootstrap_actor_id() -> Result<ActorId, DaemonError> {
    ActorId::new(format!("uid:{}", effective_uid())).map_err(|err| {
        DaemonError::InvalidConfiguration(format!("identifiant acteur bootstrap invalide : {err}"))
    })
}

fn create_default_persistent_project(
    store: &UnleashStore,
    actor_id: &ActorId,
    authority_generation: AuthorityGeneration,
    project_label_override: Option<&str>,
    workspace_slug_override: Option<&str>,
) -> Result<ProjectAdoptionTarget, DaemonError> {
    let project_id = ProjectId::from_uuid(Uuid::new_v4());
    let name = project_label_override
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
        .map(str::to_owned)
        .or_else(|| read_non_empty_env_str("AIGUARD_WORKSPACE_LABEL"))
        .or_else(|| read_non_empty_env_str("UNLEASH_WORKSPACE_LABEL"))
        .unwrap_or_else(|| String::from(DEFAULT_PERSISTENT_PROJECT_NAME));

    let mut create_payload = Map::new();
    create_payload.insert(String::from("name"), Value::String(name.clone()));
    create_payload.insert(String::from("weight"), Value::from(5_i64));
    let mut settings_map = Map::new();
    let resolved_slug = workspace_slug_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| read_non_empty_env_str("AIGUARD_DATA_WORKSPACE_SLUG"))
        .or_else(|| read_non_empty_env_str("AIFM_DATA_WORKSPACE_SLUG"));
    if let Some(slug) = resolved_slug {
        let norm = slug.to_ascii_lowercase();
        if !norm.contains("..")
            && norm.len() <= 128
            && norm.bytes().all(|b| {
                b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.')
            })
        {
            create_payload.insert(String::from("workspace_slug"), Value::String(norm.clone()));
            settings_map.insert(String::from("workspace_slug"), Value::String(norm));
        }
    }

    let create_req = CommitCommandRequest {
        actor_id: actor_id.clone(),
        envelope: CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_uuid(Uuid::new_v4()),
            command_id: CommandId::from_uuid(Uuid::new_v4()),
            authority_generation,
            actor_ref: None,
            project_id: Some(project_id),
            aggregate_id: project_id.as_uuid(),
            expected_revision: Revision::INITIAL,
            command_type: String::from("CreateProject"),
            payload: create_payload,
        },
        target_aggregate: AggregateKind::Project,
        operation_id: None,
        receipt_state: ReceiptState::Completed,
        result_ref: None,
        retention_days_override: None,
        fence_assertion: None,
        mutation: CommandMutation::CreateProject {
            project_id,
            name: name.clone(),
            weight: 5,
        },
        events: Vec::new(),
        capacity_reservations: Vec::new(),
        budget_reservations: Vec::new(),
    };
    store.commit_command(create_req)?;
    Ok(ProjectAdoptionTarget {
        project_id,
        name,
        description: String::from(
            "Espace de travail persistant provisionné automatiquement (WORKSPACE_DIR).",
        ),
        weight: 5_i64,
        expected_revision: Revision::new(1),
        created_project: true,
        sources: Vec::new(),
        repositories: Vec::new(),
        settings_json: Value::Object(settings_map),
    })
}

/// Crée `workspace_dir` si nécessaire puis auto-provisionne et auto-adopte idempotemment un projet
/// et un espace de travail logique pointant sur ce chemin dans `SQLite` (`UX-27`).
///
/// Ne crée aucun doublon lors des redémarrages suivants : si un espace actif pointe déjà vers le
/// chemin canonique de `workspace_dir`, retourne directement le couple `(project_id, workspace_id)`
/// existant.
///
/// # Errors
/// Retourne [`DaemonError`] si le chemin est invalide, sous `.claude/`, non créable ou si le
/// commit `SQLite` échoue.
pub fn ensure_default_workspace_adopted(
    store: &UnleashStore,
    authority_generation: AuthorityGeneration,
    workspace_dir: &Path,
    project_label_override: Option<&str>,
    workspace_slug_override: Option<&str>,
) -> Result<WorkspaceBootstrapOutcome, DaemonError> {
    let canonical = validate_and_create_dir(workspace_dir, "WORKSPACE_DIR")?;
    let canonical_str = canonical.to_str().ok_or_else(|| {
        DaemonError::InvalidConfiguration(String::from(
            "WORKSPACE_DIR canonique non représentable en UTF-8",
        ))
    })?;
    let canonical_owned = canonical_str.to_owned();

    let projects = store.list_projects()?;
    let mut matching_project = None;
    for project in &projects {
        if project.state == "archived" {
            continue;
        }
        let page = store.list_workspaces(ListWorkspacesQuery {
            project_id: project.project_id,
            kind: None,
            state: None,
            limit: Some(100),
            opaque_cursor: None,
        })?;
        if let Some(existing_ws) = page
            .items
            .into_iter()
            .find(|ws| ws.state != WorkspaceState::Retired && ws.root_path == canonical_owned)
        {
            return Ok(WorkspaceBootstrapOutcome {
                workspace_dir: canonical,
                project_id: project.project_id,
                workspace_id: existing_ws.workspace_id,
                created_project: false,
                adopted_workspace: false,
            });
        }
        if matching_project.is_none()
            && (project.primary_root_path.as_deref() == Some(canonical_str)
                || project
                    .sources
                    .iter()
                    .any(|s| s.path_or_uri == canonical_owned))
        {
            matching_project = Some(project.clone());
        }
    }

    let actor_id = bootstrap_actor_id()?;
    let target = if let Some(existing) = matching_project {
        ProjectAdoptionTarget {
            project_id: existing.project_id,
            name: existing.name,
            description: existing.description,
            weight: existing.weight,
            expected_revision: existing.revision,
            created_project: false,
            sources: existing.sources,
            repositories: existing.repositories,
            settings_json: existing.settings_json,
        }
    } else {
        create_default_persistent_project(
            store,
            &actor_id,
            authority_generation,
            project_label_override,
            workspace_slug_override,
        )?
    };

    adopt_workspace_on_project(
        store,
        actor_id,
        authority_generation,
        target,
        canonical,
        &canonical_owned,
    )
}

fn adopt_workspace_on_project(
    store: &UnleashStore,
    actor_id: ActorId,
    authority_generation: AuthorityGeneration,
    mut target: ProjectAdoptionTarget,
    canonical: PathBuf,
    canonical_owned: &str,
) -> Result<WorkspaceBootstrapOutcome, DaemonError> {
    if !target
        .sources
        .iter()
        .any(|s| s.path_or_uri == canonical_owned)
    {
        target.sources.push(ProjectSourceSpec {
            kind: String::from("directory"),
            path_or_uri: canonical_owned.to_owned(),
            label: String::from("Dossier de travail persistant"),
            read_only: false,
        });
    }

    let project_id = target.project_id;
    let created_project = target.created_project;
    let revise_req = CommitCommandRequest {
        actor_id,
        envelope: CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_uuid(Uuid::new_v4()),
            command_id: CommandId::from_uuid(Uuid::new_v4()),
            authority_generation,
            actor_ref: None,
            project_id: Some(project_id),
            aggregate_id: project_id.as_uuid(),
            expected_revision: target.expected_revision,
            command_type: String::from("ReviseProject"),
            payload: Map::new(),
        },
        target_aggregate: AggregateKind::Project,
        operation_id: None,
        receipt_state: ReceiptState::Completed,
        result_ref: None,
        retention_days_override: None,
        fence_assertion: None,
        mutation: CommandMutation::ReviseProjectWithWorkspace {
            project: ProjectRevisionSpec {
                project_id,
                name: target.name,
                description: target.description,
                weight: target.weight,
                primary_root_path: Some(canonical_owned.to_owned()),
                sources: target.sources,
                repositories: target.repositories,
                settings_json: target.settings_json,
            },
            root_path: canonical_owned.to_owned(),
        },
        events: Vec::new(),
        capacity_reservations: Vec::new(),
        budget_reservations: Vec::new(),
    };
    store.commit_command(revise_req)?;

    let page = store.list_workspaces(ListWorkspacesQuery {
        project_id,
        kind: None,
        state: None,
        limit: Some(100),
        opaque_cursor: None,
    })?;
    let workspace_id = page
        .items
        .into_iter()
        .find(|ws| ws.state != WorkspaceState::Retired && ws.root_path == canonical_owned)
        .map(|ws| ws.workspace_id)
        .ok_or_else(|| {
            DaemonError::InvalidConfiguration(String::from(
                "auto-adoption WORKSPACE_DIR terminée sans enregistrement workspace lisible",
            ))
        })?;

    Ok(WorkspaceBootstrapOutcome {
        workspace_dir: canonical,
        project_id,
        workspace_id,
        created_project,
        adopted_workspace: true,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use unleash_testkit::local_test_dir;

    #[test]
    fn ux27_auto_creates_and_idempotently_adopts_workspace_dir_across_restarts() {
        let tmp = local_test_dir("daemon-workspace-bootstrap").expect("tmp dir");
        let data_root = tmp.path().join("data");
        let workspace_dir = tmp.path().join("persistent/work");
        let skills_dir = tmp.path().join("persistent/.unleash/skills");
        assert!(!workspace_dir.exists());
        assert!(!skills_dir.exists());

        let store = UnleashStore::open(unleash_store::StoreConfig::new(&data_root))
            .expect("open sqlite store");
        let authority_gen = store.active_authority_generation().expect("gen");

        // 1. Auto-création `UNLEASH_SKILLS_DIR` + `WORKSPACE_DIR` + adoption initiale.
        let created_skills = ensure_skills_dir_exists(&skills_dir).expect("skills dir");
        assert!(created_skills.is_dir());

        let first = ensure_default_workspace_adopted(
            &store,
            authority_gen,
            &workspace_dir,
            Some("Atelier Comptable Michel"),
            Some("ws-compta"),
        )
        .expect("first bootstrap");
        assert!(workspace_dir.is_dir());
        assert!(first.created_project);
        assert!(first.adopted_workspace);
        assert_eq!(store.list_projects().expect("projects").len(), 1);
        let proj = store.get_project(first.project_id).expect("project");
        assert_eq!(proj.name, "Atelier Comptable Michel");
        assert_eq!(
            proj.settings_json
                .get("workspace_slug")
                .and_then(Value::as_str),
            Some("ws-compta")
        );

        // 2. Redémarrage / second appel : strictement idempotent (aucun doublon !).
        let second = ensure_default_workspace_adopted(
            &store,
            authority_gen,
            &workspace_dir,
            Some("Atelier Comptable Michel"),
            Some("ws-compta"),
        )
        .expect("second bootstrap");
        assert!(!second.created_project);
        assert!(!second.adopted_workspace);
        assert_eq!(second.project_id, first.project_id);
        assert_eq!(second.workspace_id, first.workspace_id);
        assert_eq!(store.list_projects().expect("projects 2").len(), 1);
        let workspaces = store
            .list_workspaces(ListWorkspacesQuery {
                project_id: first.project_id,
                kind: None,
                state: None,
                limit: Some(50),
                opaque_cursor: None,
            })
            .expect("workspaces");
        assert_eq!(workspaces.items.len(), 1);

        // 3. Rejet fail-closed de traversée `..` et `.claude/`.
        assert!(
            ensure_default_workspace_adopted(
                &store,
                authority_gen,
                Path::new("/tmp/foo/../bar"),
                None,
                None
            )
            .is_err()
        );
        assert!(
            ensure_skills_dir_exists(&tmp.path().join(".claude/skills")).is_err(),
            "INV-046 interdit toute écriture sous .claude/"
        );
    }

    #[tokio::test]
    async fn ux27_daemon_start_and_restart_idempotently_adopt_workspace_dir() {
        let tmp = local_test_dir("daemon-ux27-boot").expect("tmp");
        let data_root = tmp.path().join("data");
        let rdv_dir = tmp.path().join("rdv");
        let workspace_dir = tmp.path().join("workspace/work");
        let skills_dir = tmp.path().join("workspace/.unleash/skills");

        let cfg = crate::DaemonConfig {
            data_root: Some(data_root.clone()),
            rendezvous_dir: Some(rdv_dir.clone()),
            auto_workspace_dir: Some(workspace_dir.clone()),
            auto_skills_dir: Some(skills_dir.clone()),
            ..crate::DaemonConfig::default()
        };

        // 1er démarrage : crée WORKSPACE_DIR + UNLEASH_SKILLS_DIR et adopte un unique projet/workspace.
        let crate::DaemonStartOutcome::Started(handle1) = crate::UnleashDaemon::start(cfg.clone())
            .await
            .expect("first start")
        else {
            panic!("expected Started");
        };
        assert!(workspace_dir.is_dir());
        assert!(skills_dir.is_dir());
        handle1
            .shutdown_graceful("test_restart")
            .await
            .expect("stop 1");

        // 2e démarrage sur la même base : aucun doublon créé.
        let crate::DaemonStartOutcome::Started(handle2) = crate::UnleashDaemon::start(cfg)
            .await
            .expect("second start")
        else {
            panic!("expected Started 2");
        };
        handle2
            .shutdown_graceful("test_done")
            .await
            .expect("stop 2");

        let expected_canonical = std::fs::canonicalize(&workspace_dir).expect("canonical");
        tokio::task::spawn_blocking(move || {
            let store = UnleashStore::open(unleash_store::StoreConfig::new(&data_root))
                .expect("reopen store");
            let projects = store.list_projects().expect("list projects");
            assert_eq!(
                projects.len(),
                1,
                "idempotent auto-adoption must not duplicate project"
            );
            let first_project = projects.first().expect("one project");
            let workspaces = store
                .list_workspaces(ListWorkspacesQuery {
                    project_id: first_project.project_id,
                    kind: None,
                    state: None,
                    limit: Some(50),
                    opaque_cursor: None,
                })
                .expect("list workspaces");
            assert_eq!(
                workspaces.items.len(),
                1,
                "idempotent auto-adoption must not duplicate workspace"
            );
            let first_ws = workspaces.items.first().expect("one workspace");
            assert_eq!(first_ws.root_path, expected_canonical.to_string_lossy());
        })
        .await
        .expect("join store check");
    }
}
