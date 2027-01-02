// SPDX-License-Identifier: Apache-2.0
//! Gestion confinée des fichiers de l'espace de travail persistant (`GET`/`POST /api/v1/workspace/files`).
//!
//! Invariants de sécurité :
//! - `#![forbid(unsafe_code)]` (hérité du crate) et zéro `.unwrap()` / `.expect()` / `panic!`.
//! - Aucune lecture ni écriture sous `.claude/` (`INV-046`).
//! - Noms de fichiers strictement validés : rejet des chaînes vides, séparateurs `/` et `\`,
//!   séquences `..`, octets NUL, caractères de contrôle, fichiers cachés commençant par `.`
//!   et noms dépassant `255` octets UTF-8.
//! - Confinement strict dans le répertoire `workspace_dir` canonique : rejet de tout lien
//!   symbolique (`symlink_metadata` + `O_NOFOLLOW`) ou répertoire existant au même nom.
//! - Écritures atomiques via fichier temporaire `create_new(true)` non lisible par autrui
//!   (`0o600` sous Unix) + `sync_all()` + `fs::rename`, avec nettoyage garanti en cas d'erreur.
//! - Contrôle strict des plafonds par fichier (`8 MiB`), par requête (`12 MiB` décodés,
//!   enveloppe HTTP JSON bornée à `16 MiB + 64 KiB`) et du quota `storage_limit_mib` (`507`).

use std::collections::HashSet;
use std::ffi::OsStr;
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::path::{Component, Path, PathBuf};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use unleash_platform::assert_not_under_claude;

use crate::error::HttpApiError;

/// Longueur maximale autorisée d'un nom de fichier dans `workspace_dir` (en octets UTF-8).
pub const MAX_WORKSPACE_FILE_NAME_BYTES: usize = 255;

/// Nombre maximal de fichiers acceptés dans une seule requête `POST /api/v1/workspace/files`.
pub const MAX_WORKSPACE_IMPORT_FILES: usize = 64;

/// Taille maximale décodée d'un fichier individuel importé (`8 MiB`).
pub const MAX_WORKSPACE_FILE_BYTES: usize = 8 * 1024 * 1024;

/// Taille maximale cumulée décodée pour une requête `POST /api/v1/workspace/files` (`12 MiB`).
pub const MAX_WORKSPACE_IMPORT_TOTAL_BYTES: usize = 12 * 1024 * 1024;

/// Plafond du corps HTTP JSON base64 pour `POST /api/v1/workspace/files` (`16 MiB` base64 + `64 KiB` JSON).
pub const MAX_WORKSPACE_FILES_BODY_BYTES: usize = 16 * 1024 * 1024 + 64 * 1024;

/// Nombre maximal d'entrées parcourues lors du calcul d'usage disque et du listing workspace.
pub(crate) const STORAGE_USAGE_MAX_ENTRIES: usize = 10_000;

/// Profondeur maximale parcourue lors du calcul borné d'usage disque de `workspace_dir`.
pub(crate) const STORAGE_USAGE_MAX_DEPTH: usize = 16;

/// Plafond base64 d'un fichier individuel avant décodage pour rejeter tôt les payloads surdimensionnés.
const MAX_SINGLE_FILE_BASE64_BYTES: usize = MAX_WORKSPACE_FILE_BYTES.div_ceil(3) * 4;

/// Métadonnées d'un fichier régulier non caché présent à la racine de `workspace_dir`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceFileEntry {
    /// Nom du fichier dans `workspace_dir`.
    pub name: String,
    /// Taille réelle du fichier sur disque en octets.
    pub size_bytes: u64,
    /// Horodatage de dernière modification au format RFC 3339 UTC.
    pub modified_at: String,
}

/// Réponse JSON canonique de `GET /api/v1/workspace/files`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceFilesListResponse {
    /// Chemin configuré du répertoire de travail.
    pub workspace_dir: String,
    /// Fichiers réguliers non cachés directs de `workspace_dir`, triés par nom.
    pub files: Vec<WorkspaceFileEntry>,
    /// Utilisation réelle totale de `workspace_dir` en octets.
    pub storage_used_bytes: u64,
    /// Quota configuré en MiB (`null` si aucun quota explicite).
    pub storage_limit_mib: Option<u64>,
}

/// Élément de fichier encodé en base64 dans la charge utile `POST /api/v1/workspace/files`.
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceFileUploadItem {
    /// Nom simple du fichier cible dans `workspace_dir`.
    pub name: String,
    /// Contenu binaire du fichier encodé en base64 standard (RFC 4648).
    pub content_base64: String,
}

impl fmt::Debug for WorkspaceFileUploadItem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WorkspaceFileUploadItem")
            .field("name", &self.name)
            .field("content_base64_len", &self.content_base64.len())
            .finish()
    }
}

/// Charge utile JSON de `POST /api/v1/workspace/files`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceFilesUploadRequest {
    /// Lot non vide et borné de fichiers à écrire dans `workspace_dir`.
    pub files: Vec<WorkspaceFileUploadItem>,
}

/// Réponse JSON canonique de `POST /api/v1/workspace/files`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceFilesImportResponse {
    /// Chemin configuré du répertoire de travail.
    pub workspace_dir: String,
    /// Noms des fichiers importés au cours de la requête.
    pub imported: Vec<String>,
    /// Liste à jour et triée des fichiers réguliers non cachés de `workspace_dir`.
    pub files: Vec<WorkspaceFileEntry>,
    /// Utilisation réelle totale de `workspace_dir` en octets après écriture.
    pub storage_used_bytes: u64,
    /// Quota configuré en MiB (`null` si aucun quota explicite).
    pub storage_limit_mib: Option<u64>,
}

/// Fichier validé et décodé en mémoire, prêt pour vérification cible et écriture atomique.
pub(crate) struct DecodedWorkspaceFile {
    name: String,
    bytes: Vec<u8>,
}

/// Valide un nom de fichier simple autorisé dans `workspace_dir`.
pub(crate) fn validate_workspace_file_name(name: &str) -> Result<(), HttpApiError> {
    if name.is_empty() || name.trim().is_empty() {
        return Err(HttpApiError::bad_request(
            "Nom de fichier vide interdit pour l'espace de travail.",
        ));
    }
    if name.len() > MAX_WORKSPACE_FILE_NAME_BYTES {
        return Err(HttpApiError::bad_request(
            "Nom de fichier trop long pour l'espace de travail (maximum 255 octets).",
        ));
    }
    if name == "."
        || name == ".."
        || name.starts_with('.')
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
        || name.contains("..")
        || name.chars().any(char::is_control)
    {
        return Err(HttpApiError::bad_request(
            "Nom de fichier invalide ou interdit pour l'espace de travail.",
        ));
    }
    let mut components = Path::new(name).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(part)), None) if part == OsStr::new(name) => Ok(()),
        _ => Err(HttpApiError::bad_request(
            "Nom de fichier invalide ou interdit pour l'espace de travail.",
        )),
    }
}

/// Valide et décode l'ensemble du lot de fichiers avant toute opération disque.
pub(crate) fn validate_and_decode_upload_request(
    req: WorkspaceFilesUploadRequest,
) -> Result<Vec<DecodedWorkspaceFile>, HttpApiError> {
    if req.files.is_empty() {
        return Err(HttpApiError::bad_request(
            "La liste des fichiers à importer ne peut pas être vide.",
        ));
    }
    if req.files.len() > MAX_WORKSPACE_IMPORT_FILES {
        return Err(HttpApiError::bad_request(format!(
            "Trop de fichiers dans une seule requête d'import (maximum {MAX_WORKSPACE_IMPORT_FILES})."
        )));
    }

    let mut seen_names = HashSet::with_capacity(req.files.len());
    let mut decoded_files = Vec::with_capacity(req.files.len());
    let mut total_decoded_bytes: usize = 0;

    for item in req.files {
        validate_workspace_file_name(&item.name)?;
        if !seen_names.insert(item.name.clone()) {
            return Err(HttpApiError::bad_request(
                "Nom de fichier dupliqué dans la même requête d'import.",
            ));
        }
        if item.content_base64.len() > MAX_SINGLE_FILE_BASE64_BYTES {
            return Err(HttpApiError::payload_too_large(MAX_WORKSPACE_FILE_BYTES));
        }
        let decoded = BASE64_STANDARD
            .decode(item.content_base64.as_bytes())
            .map_err(|_| HttpApiError::bad_request("Contenu base64 invalide."))?;
        if decoded.len() > MAX_WORKSPACE_FILE_BYTES {
            return Err(HttpApiError::payload_too_large(MAX_WORKSPACE_FILE_BYTES));
        }
        total_decoded_bytes = total_decoded_bytes.saturating_add(decoded.len());
        if total_decoded_bytes > MAX_WORKSPACE_IMPORT_TOTAL_BYTES {
            return Err(HttpApiError::payload_too_large(
                MAX_WORKSPACE_IMPORT_TOTAL_BYTES,
            ));
        }
        decoded_files.push(DecodedWorkspaceFile {
            name: item.name,
            bytes: decoded,
        });
    }

    Ok(decoded_files)
}

/// Calcule l'utilisation disque bornée d'un répertoire sans suivre les liens symboliques.
pub(crate) fn compute_dir_bytes_bounded(root: &Path) -> Option<u64> {
    let root_meta = fs::symlink_metadata(root).ok()?;
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return None;
    }
    let mut total: u64 = 0;
    let mut visited: usize = 0;
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if visited >= STORAGE_USAGE_MAX_ENTRIES {
                return Some(total);
            }
            visited = visited.saturating_add(1);
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_file() {
                if let Ok(meta) = entry.metadata() {
                    total = total.saturating_add(meta.len());
                }
            } else if ft.is_dir() && depth < STORAGE_USAGE_MAX_DEPTH {
                stack.push((entry.path(), depth + 1));
            }
        }
    }
    Some(total)
}

/// Liste les fichiers réguliers non cachés directs de `workspace_dir` et mesure l'usage réel.
pub(crate) fn list_workspace_files_blocking(
    workspace_dir: &Path,
    storage_limit_mib: Option<u64>,
) -> Result<WorkspaceFilesListResponse, HttpApiError> {
    let canonical_root = resolve_canonical_workspace_dir(workspace_dir)?;
    let (files, storage_used_bytes) = scan_workspace_files_and_usage(&canonical_root)?;
    Ok(WorkspaceFilesListResponse {
        workspace_dir: workspace_dir.display().to_string(),
        files,
        storage_used_bytes,
        storage_limit_mib,
    })
}

/// Vérifie confinement + quota, écrit atomiquement le lot de fichiers puis renvoie l'inventaire à jour.
pub(crate) fn import_workspace_files_blocking(
    workspace_dir: &Path,
    storage_limit_mib: Option<u64>,
    decoded_files: Vec<DecodedWorkspaceFile>,
) -> Result<WorkspaceFilesImportResponse, HttpApiError> {
    let canonical_root = resolve_canonical_workspace_dir(workspace_dir)?;

    // Phase 1 : contrôle fail-closed de toutes les cibles avant toute création de fichier temporaire.
    let mut prepared = Vec::with_capacity(decoded_files.len());
    for file in decoded_files {
        let target = canonical_root.join(&file.name);
        if target.parent() != Some(canonical_root.as_path()) {
            return Err(HttpApiError::forbidden(
                "Écriture refusée hors du répertoire de travail canonique.",
            ));
        }
        let existing_size = inspect_target_before_write(&canonical_root, &target)?;
        prepared.push((file, target, existing_size));
    }

    // Phase 2 : contrôle strict du quota `storage_limit_mib` avant écriture disque.
    let current_used_bytes = compute_dir_bytes_bounded(&canonical_root).ok_or_else(|| {
        HttpApiError::service_unavailable("Mesure d'utilisation de l'espace de travail impossible.")
    })?;
    if let Some(limit_mib) = storage_limit_mib {
        let limit_bytes = u128::from(limit_mib).saturating_mul(1024 * 1024);
        let mut projected_bytes = u128::from(current_used_bytes);
        for (file, _, existing_size) in &prepared {
            let file_len = u64::try_from(file.bytes.len()).unwrap_or(u64::MAX);
            projected_bytes = projected_bytes
                .saturating_sub(u128::from(*existing_size))
                .saturating_add(u128::from(file_len));
        }
        if projected_bytes > limit_bytes {
            return Err(HttpApiError::insufficient_storage(
                "Quota de stockage de l'espace de travail dépassé.",
            ));
        }
    }

    // Phase 3 : écriture exclusive des fichiers temporaires (`create_new`, `0o600`, `O_NOFOLLOW`)
    // avec garde RAII garantissant la suppression de tout fichier temporaire en cas d'échec.
    let mut cleanup = StagedTempCleanup::new();
    let mut staged = Vec::with_capacity(prepared.len());
    for (file, target, _) in prepared {
        let tmp_path = stage_temp_file(&canonical_root, &file.bytes)?;
        let cleanup_idx = cleanup.track(tmp_path.clone());
        staged.push((file.name, tmp_path, target, cleanup_idx));
    }

    // Phase 4 : renommage atomique dans le même répertoire canonique après re-vérification anti-symlink.
    let mut imported = Vec::with_capacity(staged.len());
    for (name, tmp_path, target, cleanup_idx) in staged {
        if tmp_path.parent() != Some(canonical_root.as_path())
            || target.parent() != Some(canonical_root.as_path())
        {
            return Err(HttpApiError::forbidden(
                "Écriture refusée hors du répertoire de travail canonique.",
            ));
        }
        let _ = inspect_target_before_write(&canonical_root, &target)?;
        fs::rename(&tmp_path, &target).map_err(|err| map_write_io_error(&err))?;
        cleanup.disarm(cleanup_idx);
        imported.push(name);
    }

    // Phase 5 : inventaire frais et mesure disque réelle après écriture.
    let (files, storage_used_bytes) = scan_workspace_files_and_usage(&canonical_root)?;
    Ok(WorkspaceFilesImportResponse {
        workspace_dir: workspace_dir.display().to_string(),
        imported,
        files,
        storage_used_bytes,
        storage_limit_mib,
    })
}

fn resolve_canonical_workspace_dir(workspace_dir: &Path) -> Result<PathBuf, HttpApiError> {
    assert_not_under_claude(workspace_dir).map_err(|_| {
        HttpApiError::service_unavailable("Répertoire de travail persistant indisponible.")
    })?;
    let root_meta = fs::symlink_metadata(workspace_dir).map_err(|_| {
        HttpApiError::service_unavailable("Répertoire de travail persistant indisponible.")
    })?;
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return Err(HttpApiError::service_unavailable(
            "Répertoire de travail persistant invalide ou inactif.",
        ));
    }
    let canonical_root = fs::canonicalize(workspace_dir).map_err(|_| {
        HttpApiError::service_unavailable("Répertoire de travail persistant indisponible.")
    })?;
    assert_not_under_claude(&canonical_root).map_err(|_| {
        HttpApiError::service_unavailable("Répertoire de travail persistant indisponible.")
    })?;
    let canon_meta = fs::symlink_metadata(&canonical_root).map_err(|_| {
        HttpApiError::service_unavailable("Répertoire de travail persistant indisponible.")
    })?;
    if canon_meta.file_type().is_symlink() || !canon_meta.is_dir() {
        return Err(HttpApiError::service_unavailable(
            "Répertoire de travail persistant invalide ou inactif.",
        ));
    }
    Ok(canonical_root)
}

fn inspect_target_before_write(canonical_root: &Path, target: &Path) -> Result<u64, HttpApiError> {
    match fs::symlink_metadata(target) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(HttpApiError::forbidden(
                    "Écriture refusée : cible lien symbolique interdite.",
                ));
            }
            if !meta.is_file() {
                return Err(HttpApiError::bad_request(
                    "Écriture refusée : une entrée non régulière porte déjà ce nom.",
                ));
            }
            let canon_target = fs::canonicalize(target).map_err(|_| {
                HttpApiError::forbidden("Écriture refusée : cible hors périmètre canonique.")
            })?;
            if canon_target.parent() != Some(canonical_root) {
                return Err(HttpApiError::forbidden(
                    "Écriture refusée hors du répertoire de travail canonique.",
                ));
            }
            Ok(meta.len())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(0),
        Err(_) => Err(HttpApiError::internal(
            "Impossible de vérifier la cible dans l'espace de travail.",
        )),
    }
}

fn stage_temp_file(canonical_root: &Path, bytes: &[u8]) -> Result<PathBuf, HttpApiError> {
    let tmp_name = format!(
        ".unleash-upload-tmp-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    );
    let tmp_path = canonical_root.join(&tmp_name);
    if tmp_path.parent() != Some(canonical_root) {
        return Err(HttpApiError::forbidden(
            "Écriture refusée hors du répertoire de travail canonique.",
        ));
    }

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.mode(0o600);
        if let Ok(nofollow) = i32::try_from(rustix::fs::OFlags::NOFOLLOW.bits()) {
            opts.custom_flags(nofollow);
        }
    }

    let write_res = (|| -> std::io::Result<()> {
        let mut file = opts.open(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(map_write_io_error(&err));
    }
    Ok(tmp_path)
}

fn map_write_io_error(err: &std::io::Error) -> HttpApiError {
    if err.kind() == std::io::ErrorKind::StorageFull {
        return HttpApiError::insufficient_storage(
            "Espace disque insuffisant dans le répertoire de travail.",
        );
    }
    if err.kind() == std::io::ErrorKind::PermissionDenied {
        return HttpApiError::forbidden("Écriture refusée dans le répertoire de travail.");
    }
    HttpApiError::internal("Impossible d'écrire le fichier dans l'espace de travail.")
}

fn scan_workspace_files_and_usage(
    canonical_root: &Path,
) -> Result<(Vec<WorkspaceFileEntry>, u64), HttpApiError> {
    let storage_used_bytes = compute_dir_bytes_bounded(canonical_root).ok_or_else(|| {
        HttpApiError::service_unavailable("Mesure d'utilisation de l'espace de travail impossible.")
    })?;

    let read_dir = fs::read_dir(canonical_root).map_err(|_| {
        HttpApiError::service_unavailable("Lecture du répertoire de travail impossible.")
    })?;

    let mut files = Vec::new();
    for entry in read_dir.flatten().take(STORAGE_USAGE_MAX_ENTRIES) {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let os_name = entry.file_name();
        let Some(name) = os_name.to_str() else {
            continue;
        };
        if name.starts_with('.') || validate_workspace_file_name(name).is_err() {
            continue;
        }
        files.push(WorkspaceFileEntry {
            name: name.to_owned(),
            size_bytes: meta.len(),
            modified_at: format_modified_at(&meta),
        });
    }

    files.sort_by(|a, b| a.name.cmp(&b.name));
    Ok((files, storage_used_bytes))
}

fn format_modified_at(meta: &fs::Metadata) -> String {
    let dt: DateTime<Utc> = meta
        .modified()
        .map_or_else(|_| Utc::now(), DateTime::<Utc>::from);
    dt.to_rfc3339_opts(SecondsFormat::Secs, true)
}

struct StagedTempCleanup {
    paths: Vec<Option<PathBuf>>,
}

impl StagedTempCleanup {
    fn new() -> Self {
        Self { paths: Vec::new() }
    }

    fn track(&mut self, path: PathBuf) -> usize {
        let idx = self.paths.len();
        self.paths.push(Some(path));
        idx
    }

    fn disarm(&mut self, idx: usize) {
        if let Some(slot) = self.paths.get_mut(idx) {
            *slot = None;
        }
    }
}

impl Drop for StagedTempCleanup {
    fn drop(&mut self) {
        for path in self.paths.iter_mut().filter_map(Option::take) {
            let _ = fs::remove_file(path);
        }
    }
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]
mod tests {
    use super::*;

    #[test]
    fn validate_file_name_accepts_regular_names_and_rejects_traversal_hidden_and_controls() {
        for ok_name in [
            "notes.txt",
            "Rapport 2027-01.pdf",
            "archive.tar.gz",
            "résumé_final.md",
            "a",
        ] {
            assert!(
                validate_workspace_file_name(ok_name).is_ok(),
                "nom valide refusé : {ok_name}"
            );
        }

        let too_long = "a".repeat(MAX_WORKSPACE_FILE_NAME_BYTES + 1);
        for bad_name in [
            "",
            "   ",
            ".",
            "..",
            ".env",
            ".git",
            ".unleash",
            ".ssh",
            ".hidden.txt",
            "../evil.txt",
            "a/b.txt",
            "a\\b.txt",
            "foo..bar.txt",
            "bad\0name.txt",
            "bad\nname.txt",
            "bad\rname.txt",
            "bad\x1bname.txt",
            too_long.as_str(),
        ] {
            assert!(
                validate_workspace_file_name(bad_name).is_err(),
                "nom dangereux accepté : {bad_name:?}"
            );
        }
    }

    #[test]
    fn validate_and_decode_rejects_empty_duplicates_invalid_base64_and_over_count() {
        let empty = WorkspaceFilesUploadRequest { files: Vec::new() };
        assert_eq!(
            validate_and_decode_upload_request(empty)
                .err()
                .map(|e| e.status.as_u16()),
            Some(400)
        );

        let dup = WorkspaceFilesUploadRequest {
            files: vec![
                WorkspaceFileUploadItem {
                    name: String::from("dup.txt"),
                    content_base64: BASE64_STANDARD.encode(b"a"),
                },
                WorkspaceFileUploadItem {
                    name: String::from("dup.txt"),
                    content_base64: BASE64_STANDARD.encode(b"b"),
                },
            ],
        };
        assert_eq!(
            validate_and_decode_upload_request(dup)
                .err()
                .map(|e| e.status.as_u16()),
            Some(400)
        );

        let bad_b64 = WorkspaceFilesUploadRequest {
            files: vec![WorkspaceFileUploadItem {
                name: String::from("bad.txt"),
                content_base64: String::from("@@@not-base64@@@"),
            }],
        };
        assert_eq!(
            validate_and_decode_upload_request(bad_b64)
                .err()
                .map(|e| e.status.as_u16()),
            Some(400)
        );

        let too_many = WorkspaceFilesUploadRequest {
            files: (0..=MAX_WORKSPACE_IMPORT_FILES)
                .map(|i| WorkspaceFileUploadItem {
                    name: format!("file-{i}.txt"),
                    content_base64: String::new(),
                })
                .collect(),
        };
        assert_eq!(
            validate_and_decode_upload_request(too_many)
                .err()
                .map(|e| e.status.as_u16()),
            Some(400)
        );
    }

    #[test]
    fn debug_redacts_base64_payload_content() {
        let item = WorkspaceFileUploadItem {
            name: String::from("secret.txt"),
            content_base64: BASE64_STANDARD.encode(b"CANARY_SECRET_BODY"),
        };
        let rendered = format!("{item:?}");
        assert!(rendered.contains("secret.txt"));
        assert!(!rendered.contains("Q0FOQVJZX1NFQ1JFVF9CT0RZ"));
    }
}
