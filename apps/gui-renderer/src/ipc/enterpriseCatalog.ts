// SPDX-License-Identifier: Apache-2.0

import { resolveOvptSuiteContext } from "../components/suite/ovptSuiteContext";
import { t } from "../i18n";
import { formatLocalizedNumber, getDateTimeFormatter } from "../i18n/formatters";
import {
  readWebBasePath,
  sanitizeHttpsUrl,
  sanitizeScribePublicUrl,
  type WebAuthStatus,
} from "./webBridge";

export type DynamicModelEntry = {
  readonly id: string;
  readonly display_name: string;
  readonly provider: string;
  readonly capabilities: readonly string[];
  readonly context_window?: number | null;
  readonly status: string;
  readonly is_default: boolean;
};

export type DynamicModelCatalogResponse = {
  readonly source: string;
  readonly fetched_at: string;
  readonly policy_locked: boolean;
  readonly default_model_id?: string | null;
  readonly models: readonly DynamicModelEntry[];
};

export type SyncedSkillEntry = {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly triggers: readonly string[];
  readonly markdown: string;
  readonly source: string;
  readonly updated_at?: string | null;
};

export type SyncedSkillsSourceKind =
  | "aifm_live"
  | "aifm_central"
  | "pvc_cache"
  | "pvc_cache_offline_fallback"
  | "pvc_write_failed"
  | "pvc_read_failed"
  | "empty"
  | "unknown";

export const MAX_SYNCED_SKILLS_DEFAULT_LIMIT = 256;

const SYNCED_SKILLS_SOURCE_MAP: ReadonlyMap<string, SyncedSkillsSourceKind> = new Map([
  ["aifm_live", "aifm_live"],
  ["aifm_central", "aifm_central"],
  ["pvc_cache", "pvc_cache"],
  ["pvc_cache_offline_fallback", "pvc_cache_offline_fallback"],
  ["pvc_write_failed", "pvc_write_failed"],
  ["pvc_read_failed", "pvc_read_failed"],
  ["read_error", "pvc_read_failed"],
  ["empty", "empty"],
]);

export type SyncedSkillsCatalog = {
  readonly skills: readonly SyncedSkillEntry[];
  readonly synced_at?: string | null;
  readonly checked_at?: string | null;
  readonly content_updated_at?: string | null;
  readonly count: number;
  readonly total_count?: number | null;
  readonly limit?: number | null;
  readonly truncated?: boolean;
  readonly source: string;
  readonly persisted?: boolean | null;
  readonly read_error?: boolean;
  readonly last_sync_status?: string | null;
  readonly warning?: string | null;
  readonly skills_dir?: string | null;
  readonly aifm_skills_url?: string | null;
  readonly enterprise_managed: boolean;
};

export function classifySyncedSkillsSource(
  source: string | null | undefined,
): SyncedSkillsSourceKind {
  if (typeof source !== "string") return "unknown";
  return SYNCED_SKILLS_SOURCE_MAP.get(source.trim()) ?? "unknown";
}

export function isSyncedSkillsWriteFailed(
  catalog: SyncedSkillsCatalog | null | undefined,
): boolean {
  if (!catalog) return false;
  return (
    classifySyncedSkillsSource(catalog.source) === "pvc_write_failed" || catalog.persisted === false
  );
}

export function isSyncedSkillsOfflineFallback(
  catalog: SyncedSkillsCatalog | null | undefined,
): boolean {
  if (!catalog) return false;
  return (
    classifySyncedSkillsSource(catalog.source) === "pvc_cache_offline_fallback" ||
    catalog.last_sync_status === "offline_fallback" ||
    catalog.last_sync_status === "failed"
  );
}

export function isSyncedSkillsReadError(catalog: SyncedSkillsCatalog | null | undefined): boolean {
  if (!catalog) return false;
  return (
    classifySyncedSkillsSource(catalog.source) === "pvc_read_failed" || catalog.read_error === true
  );
}

export function isSyncedSkillsTruncated(catalog: SyncedSkillsCatalog | null | undefined): boolean {
  if (!catalog) return false;
  if (catalog.truncated === true) return true;
  if (typeof catalog.total_count === "number") {
    return catalog.total_count > catalog.skills.length;
  }
  if (typeof catalog.truncated === "boolean") {
    return catalog.truncated;
  }
  if (typeof catalog.limit === "number" && catalog.limit > 0 && catalog.count >= catalog.limit) {
    return true;
  }
  return catalog.skills.length >= MAX_SYNCED_SKILLS_DEFAULT_LIMIT;
}

export type PersistentWorkspaceDetails = {
  readonly workspaceDir: string;
  readonly storageLimitMib: number | null;
  readonly storageUsedBytes: number | null;
  readonly skillsDir: string | null;
  readonly label: string | null;
  readonly returnUrl: string | null;
};

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function readStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
}

function readFiniteNonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function readOptionalNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * UX-26 : retourne `true` lorsque la politique entreprise verrouille la gestion des
 * fournisseurs et clés API côté utilisateur (ex. Unleash-in-AI-Guard / `enterprise_policy_locked`).
 */
export function isEnterprisePolicyLocked(remoteSession: WebAuthStatus | null | undefined): boolean {
  if (!remoteSession) {
    return false;
  }
  return (
    remoteSession.enterprise_policy_locked === true ||
    remoteSession.auth_mode === "persistent_confined_ui" ||
    (remoteSession.persistent_workspace !== undefined &&
      remoteSession.persistent_workspace !== null &&
      !remoteSession.persistent_workspace.allow_local_api_keys)
  );
}

/**
 * UX-27 : retourne `true` lorsque l'espace de travail est géré et monté automatiquement
 * sur PVC Kubernetes (`WORKSPACE_DIR`, `persistent_confined_ui` ou `k8s_managed_workspace`).
 */
export function isK8sManagedWorkspace(remoteSession: WebAuthStatus | null | undefined): boolean {
  if (!remoteSession) {
    return false;
  }
  const hasWorkspaceDir =
    (typeof remoteSession.workspace_dir === "string" &&
      remoteSession.workspace_dir.trim().length > 0) ||
    (typeof remoteSession.persistent_workspace?.workspace_dir === "string" &&
      remoteSession.persistent_workspace.workspace_dir.trim().length > 0);
  return (
    remoteSession.k8s_managed_workspace === true ||
    remoteSession.auth_mode === "persistent_confined_ui" ||
    hasWorkspaceDir ||
    (remoteSession.persistent_workspace !== undefined &&
      remoteSession.persistent_workspace !== null)
  );
}

/** Résout de manière sûre l'URL publique AI-Guard `/providers` si configurée. */
export function resolveAiGuardProvidersUrl(
  remoteSession: WebAuthStatus | null | undefined,
): string | null {
  if (!remoteSession) {
    return null;
  }
  if (typeof remoteSession.ai_guard_providers_url === "string") {
    const safe = sanitizeScribePublicUrl(remoteSession.ai_guard_providers_url);
    if (safe !== null) {
      return safe;
    }
  }
  const returnUrl = remoteSession.persistent_workspace?.return_url;
  if (typeof returnUrl === "string") {
    const safeReturn = sanitizeHttpsUrl(returnUrl);
    if (safeReturn !== null) {
      try {
        const parsed = new URL(safeReturn);
        if (parsed.hostname.toLowerCase().includes("ai-guard")) {
          return `${parsed.origin}/providers`;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** Résout de manière sûre l'URL publique de la console AI-Guard (ou retour workspace). */
export function resolveAiGuardConsoleUrl(
  remoteSession: WebAuthStatus | null | undefined,
): string | null {
  if (!remoteSession) {
    return null;
  }
  const providersUrl = resolveAiGuardProvidersUrl(remoteSession);
  if (providersUrl !== null) {
    try {
      return new URL(providersUrl).origin;
    } catch {
      return providersUrl;
    }
  }
  const returnUrl = remoteSession.persistent_workspace?.return_url;
  if (typeof returnUrl === "string") {
    return sanitizeHttpsUrl(returnUrl);
  }
  return null;
}

function isAiGuardHostUrl(rawUrl: string): boolean {
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase();
    const labels = hostname.split(".").filter(Boolean);
    return labels.some(
      (label) =>
        label === "ai-guard" ||
        label === "ws-ai-guard" ||
        label.startsWith("ai-guard-") ||
        label.startsWith("ws-ai-guard-"),
    );
  } catch {
    return true;
  }
}

function normalizeAifmSkillsEndpoint(baseOrSkillsUrl: string): string | null {
  const safe = sanitizeScribePublicUrl(baseOrSkillsUrl);
  if (safe === null || isAiGuardHostUrl(safe)) {
    return null;
  }
  return safe.endsWith("/skills") ? safe : `${safe}/skills`;
}

/**
 * Résout de manière sûre l'URL publique de l'Atelier Compétences AIFM (`/skills`).
 *
 * Priorité stricte (`M322 FB-02`) :
 * 1. Override runtime explicite (`catalog.aifm_skills_url`, `remoteSession.aifm_skills_url`,
 *    `skills_sync_status.aifm_skills_url`), en rejetant toute URL pointant vers `ai-guard` ou
 *    `ws-ai-guard`.
 * 2. Dérivation dynamique depuis la localisation courante via `resolveOvptSuiteContext`
 *    (`ws-ai-guard.<env>` → `https://aifm.<env>/skills`, `ws-ai-guard-airgap.<env>` → `https://aifm-airgap.<env>/skills`).
 * 3. En dernier recours (ex. localhost en test), résolution de suite depuis `return_url` via
 *    `resolveOvptSuiteContext` (uniquement vers `byId.aifm`, jamais `${return_url.origin}/skills`
 *    sur un hôte `ai-guard`).
 */
export function resolveAifmSkillsUrl(
  remoteSession: WebAuthStatus | null | undefined,
  catalog?: SyncedSkillsCatalog | null,
  locationOverride?: Pick<Location, "protocol" | "hostname" | "port">,
): string | null {
  const candidates = [
    catalog?.aifm_skills_url,
    remoteSession?.aifm_skills_url,
    remoteSession?.persistent_workspace?.skills_sync_status?.aifm_skills_url,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const safe = sanitizeScribePublicUrl(candidate);
      if (safe !== null && !isAiGuardHostUrl(safe)) {
        return safe;
      }
    }
  }

  const suiteCtx = resolveOvptSuiteContext({
    currentApp: "unleash",
    ...(locationOverride ? { location: locationOverride } : {}),
  });
  if (suiteCtx.byId.aifm) {
    const derived = normalizeAifmSkillsEndpoint(suiteCtx.byId.aifm);
    if (derived !== null) {
      return derived;
    }
  }

  const rawReturn = remoteSession?.persistent_workspace?.return_url;
  if (typeof rawReturn === "string") {
    const safeReturn = sanitizeHttpsUrl(rawReturn);
    if (safeReturn !== null) {
      try {
        const parsed = new URL(safeReturn);
        const returnSuite = resolveOvptSuiteContext({
          currentApp: "unleash",
          location: {
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port,
          },
        });
        if (returnSuite.byId.aifm) {
          return normalizeAifmSkillsEndpoint(returnSuite.byId.aifm);
        }
      } catch {
        return null;
      }
    }
  }

  return null;
}

/** Extrait les métadonnées normalisées du dossier persistant Kubernetes. */
export function resolvePersistentWorkspaceInfo(
  remoteSession: WebAuthStatus | null | undefined,
): PersistentWorkspaceDetails {
  const pw = remoteSession?.persistent_workspace ?? null;
  const rawDir = remoteSession?.workspace_dir ?? pw?.workspace_dir ?? null;
  const workspaceDir =
    typeof rawDir === "string" && rawDir.trim().length > 0 ? rawDir.trim() : "/workspace/work";
  const storageLimitMib =
    readFiniteNonNegativeNumber(remoteSession?.storage_limit_mib) ??
    readFiniteNonNegativeNumber(pw?.storage_limit_mib);
  const storageUsedBytes =
    readFiniteNonNegativeNumber(remoteSession?.storage_used_bytes) ??
    readFiniteNonNegativeNumber(pw?.storage_used_bytes);
  const rawSkillsDir = remoteSession?.skills_dir ?? pw?.skills_dir ?? null;
  const skillsDir =
    typeof rawSkillsDir === "string" && rawSkillsDir.trim().length > 0 ? rawSkillsDir.trim() : null;
  const label = pw?.label && pw.label.trim().length > 0 ? pw.label.trim() : null;
  const returnUrl = typeof pw?.return_url === "string" ? sanitizeHttpsUrl(pw.return_url) : null;
  return {
    workspaceDir,
    storageLimitMib,
    storageUsedBytes,
    skillsDir,
    label,
    returnUrl,
  };
}

/** Convertit un volume en octets en chaîne lisible `X Mio` / `X MiB` selon la locale active. */
export function formatBytesAsMib(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
    return t("units.mib", { value: 0 });
  }
  const mib = bytes / (1024 * 1024);
  if (mib === 0) {
    return t("units.mib", { value: 0 });
  }
  if (mib < 10) {
    return t("units.mib", { value: formatLocalizedNumber(mib, { maximumFractionDigits: 1 }) });
  }
  return t("units.mib", { value: formatLocalizedNumber(Math.round(mib)) });
}

/** Libellé lisible d'une capacité modèle issue de `GET /api/v1/models`. */
export function formatDynamicCapabilityLabel(capability: string): string | null {
  const normalized = capability.trim().toLowerCase();
  if (normalized === "reasoning" || normalized.includes("think")) return "Raisonnement";
  if (normalized === "vision" || normalized.includes("image") || normalized.includes("multimodal"))
    return "Vision";
  if (normalized === "tools" || normalized.includes("function"))
    return t("ui.components.ui.modelCatalog.outils_e1fe47");
  return null;
}

/** Formate la fenêtre de contexte d'un modèle (ex. `200 k jetons` / `200 k tokens`). */
export function formatContextWindow(contextWindow: number | null | undefined): string | null {
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return null;
  }
  if (contextWindow >= 1_000_000) {
    const millions = contextWindow / 1_000_000;
    return t("units.tokensMillion", {
      value: formatLocalizedNumber(millions, { maximumFractionDigits: 1 }),
    });
  }
  if (contextWindow >= 1_000) {
    const thousands = Math.round(contextWindow / 1_000);
    return t("units.tokensThousand", { value: formatLocalizedNumber(thousands) });
  }
  return t("units.tokens", { value: formatLocalizedNumber(contextWindow) });
}

const SYNC_TIMESTAMP_OPTIONS: Intl.DateTimeFormatOptions = {
  day: "2-digit",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
};

/** Formate un horodatage ISO-8601 de synchronisation de manière lisible selon la locale active. */
export function formatSyncTimestamp(iso: string | null | undefined): string | null {
  if (typeof iso !== "string" || iso.trim().length === 0) {
    return null;
  }
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) {
    return iso.trim();
  }
  return getDateTimeFormatter("sync-timestamp", SYNC_TIMESTAMP_OPTIONS).format(parsed);
}

/** Parse et normalise le payload JSON de `GET /api/v1/models`. */
export function parseDynamicModelCatalog(value: unknown): DynamicModelCatalogResponse {
  const rec = asPlainObject(value);
  if (!rec) {
    throw new Error(t("ui.ipc.enterpriseCatalog.catalogue_de_modeles_invalid_4852ea"));
  }
  const rawModels = Array.isArray(rec.models) ? rec.models : [];
  const models: DynamicModelEntry[] = rawModels.flatMap((entry) => {
    const item = asPlainObject(entry);
    if (!item || typeof item.id !== "string" || item.id.trim().length === 0) {
      return [];
    }
    const id = item.id.trim();
    const displayName =
      typeof item.display_name === "string" && item.display_name.trim().length > 0
        ? item.display_name.trim()
        : id;
    const provider =
      typeof item.provider === "string" && item.provider.trim().length > 0
        ? item.provider.trim()
        : t("ui.ipc.enterpriseCatalog.passerelle_entreprise_d348df");
    const status =
      typeof item.status === "string" && item.status.trim().length > 0
        ? item.status.trim()
        : "active";
    const contextWindow = readFiniteNonNegativeNumber(item.context_window);
    return [
      {
        id,
        display_name: displayName,
        provider,
        capabilities: readStringArray(item.capabilities),
        ...(contextWindow !== null ? { context_window: contextWindow } : { context_window: null }),
        status,
        is_default: item.is_default === true,
      },
    ];
  });
  const defaultModelId =
    typeof rec.default_model_id === "string" && rec.default_model_id.trim().length > 0
      ? rec.default_model_id.trim()
      : null;
  return {
    source:
      typeof rec.source === "string" && rec.source.trim().length > 0
        ? rec.source.trim()
        : "unknown",
    fetched_at: typeof rec.fetched_at === "string" ? rec.fetched_at : "",
    policy_locked: rec.policy_locked === true,
    default_model_id: defaultModelId,
    models,
  };
}

/** Parse et normalise le payload JSON de `GET /api/v1/skills/synced` et `POST /api/v1/skills/sync`. */
export function parseSyncedSkillsCatalog(value: unknown): SyncedSkillsCatalog {
  const rec = asPlainObject(value);
  if (!rec) {
    throw new Error(t("ui.ipc.enterpriseCatalog.catalogue_de_competences_syn_77a27f"));
  }
  const rawSkills = Array.isArray(rec.skills) ? rec.skills : [];
  const skills: SyncedSkillEntry[] = rawSkills.flatMap((entry) => {
    const item = asPlainObject(entry);
    if (!item || typeof item.id !== "string" || item.id.trim().length === 0) {
      return [];
    }
    const id = item.id.trim();
    const name =
      typeof item.name === "string" && item.name.trim().length > 0 ? item.name.trim() : id;
    const description = typeof item.description === "string" ? item.description.trim() : "";
    const version =
      typeof item.version === "string" && item.version.trim().length > 0
        ? item.version.trim()
        : "1.0.0";
    const markdown = typeof item.markdown === "string" ? item.markdown : "";
    const source =
      typeof item.source === "string" && item.source.trim().length > 0
        ? item.source.trim()
        : "aifm_synced";
    const updatedAt =
      typeof item.updated_at === "string" && item.updated_at.trim().length > 0
        ? item.updated_at.trim()
        : null;
    return [
      {
        id,
        name,
        description,
        version,
        triggers: readStringArray(item.triggers),
        markdown,
        source,
        updated_at: updatedAt,
      },
    ];
  });
  const syncedAt = readOptionalNonEmptyString(rec.synced_at);
  const checkedAt =
    readOptionalNonEmptyString(rec.checked_at) ??
    readOptionalNonEmptyString(rec.last_checked_at) ??
    readOptionalNonEmptyString(rec.verified_at);
  const contentUpdatedAt =
    readOptionalNonEmptyString(rec.content_updated_at) ??
    readOptionalNonEmptyString(rec.updated_at);
  const skillsDir = readOptionalNonEmptyString(rec.skills_dir);
  const aifmSkillsUrl =
    typeof rec.aifm_skills_url === "string" ? sanitizeScribePublicUrl(rec.aifm_skills_url) : null;
  const count = readFiniteNonNegativeNumber(rec.count) ?? skills.length;
  const totalCount =
    readFiniteNonNegativeNumber(rec.total_count) ?? readFiniteNonNegativeNumber(rec.upstream_total);
  const limit =
    readFiniteNonNegativeNumber(rec.limit) ?? readFiniteNonNegativeNumber(rec.max_skills);
  const source = readOptionalNonEmptyString(rec.source) ?? "empty";
  const persisted =
    typeof rec.persisted === "boolean"
      ? rec.persisted
      : source === "pvc_write_failed"
        ? false
        : null;
  const readError =
    rec.read_error === true || source === "pvc_read_failed" || source === "read_error";
  const lastSyncStatus = readOptionalNonEmptyString(rec.last_sync_status);
  const warning =
    readOptionalNonEmptyString(rec.warning) ??
    readOptionalNonEmptyString(rec.last_sync_error) ??
    readOptionalNonEmptyString(rec.error);
  const truncated =
    rec.truncated === true ||
    (totalCount !== null
      ? totalCount > skills.length
      : typeof rec.truncated === "boolean"
        ? rec.truncated
        : limit !== null && limit > 0 && count >= limit);
  return {
    skills,
    synced_at: syncedAt,
    checked_at: checkedAt,
    content_updated_at: contentUpdatedAt,
    count,
    total_count: totalCount,
    limit,
    truncated,
    source,
    persisted,
    read_error: readError,
    last_sync_status: lastSyncStatus,
    warning,
    skills_dir: skillsDir,
    aifm_skills_url: aifmSkillsUrl,
    enterprise_managed: rec.enterprise_managed === true,
  };
}

/** Interroge `GET ${basePath}/api/v1/models` (optionnellement `?refresh=1`). */
export async function fetchDynamicModels(options?: {
  readonly refresh?: boolean;
  readonly basePath?: string;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}): Promise<DynamicModelCatalogResponse> {
  const basePath = options?.basePath ?? readWebBasePath();
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    throw new Error("Client HTTP indisponible.");
  }
  const url = `${basePath}/api/v1/models${options?.refresh ? "?refresh=1" : ""}`;
  const response = await fetchFn(url, {
    method: "GET",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) {
    throw new Error(
      t("ui.ipc.enterpriseCatalog.impossible_de_charger_les_mo_3a487c", {
        p0: String(response.status),
      }),
    );
  }
  const body: unknown = await response.json();
  return parseDynamicModelCatalog(body);
}

/** Interroge `GET ${basePath}/api/v1/skills/synced`. */
export async function fetchSyncedSkills(options?: {
  readonly basePath?: string;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}): Promise<SyncedSkillsCatalog> {
  const basePath = options?.basePath ?? readWebBasePath();
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    throw new Error("Client HTTP indisponible.");
  }
  const url = `${basePath}/api/v1/skills/synced`;
  const response = await fetchFn(url, {
    method: "GET",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) {
    throw new Error(
      t("ui.ipc.enterpriseCatalog.impossible_de_charger_les_co_ded8f3", {
        p0: String(response.status),
      }),
    );
  }
  const body: unknown = await response.json();
  return parseSyncedSkillsCatalog(body);
}

/** Déclenche `POST ${basePath}/api/v1/skills/sync` (avec `X-Unleash-CSRF` si fourni). */
export async function syncAifmSkills(options?: {
  readonly csrfToken?: string | null;
  readonly basePath?: string;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}): Promise<SyncedSkillsCatalog> {
  const basePath = options?.basePath ?? readWebBasePath();
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    throw new Error("Client HTTP indisponible.");
  }
  const headers: Record<string, string> = { Accept: "application/json" };
  if (typeof options?.csrfToken === "string" && options.csrfToken.trim().length > 0) {
    headers["X-Unleash-CSRF"] = options.csrfToken.trim();
  }
  const url = `${basePath}/api/v1/skills/sync`;
  const response = await fetchFn(url, {
    method: "POST",
    credentials: "same-origin",
    headers,
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) {
    throw new Error(
      t("ui.ipc.enterpriseCatalog.impossible_de_synchroniser_l_08f0d5", {
        p0: String(response.status),
      }),
    );
  }
  const body: unknown = await response.json();
  return parseSyncedSkillsCatalog(body);
}
