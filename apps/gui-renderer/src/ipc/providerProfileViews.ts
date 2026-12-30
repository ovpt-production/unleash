// SPDX-License-Identifier: Apache-2.0
import { list, number, record, text } from "./projections";
import { t, createLocalizedMap } from "../i18n";

export type ProviderDataLocality = "local_only" | "approved_remote";

export type ProviderPlacementClass = "local_loopback" | "self_hosted_private" | "external_cloud";

export type ProviderKind =
  | "openai"
  | "anthropic"
  | "google_gemini"
  | "google_vertex"
  | "mistral"
  | "openrouter"
  | "ollama"
  | "lmstudio"
  | "llama_cpp"
  | "mlx"
  | "ramalama"
  | "localai"
  | "jan"
  | "vllm"
  | "sglang"
  | "tgi"
  | "litellm"
  | "openai_compatible"
  | "anthropic_compatible"
  | "aifm_relay";

export type ProviderTlsSummary = {
  caCertFile: string | null;
  clientCertFile: string | null;
  clientKeyFile: string | null;
};

export const PROVIDER_LABELS: ReadonlyMap<string, string> = createLocalizedMap<string>([
  ["openai", "ui.ipc.providerProfileViews.openai_a19ee5"],
  ["anthropic", "ui.ipc.providerProfileViews.anthropic_b780a2"],
  ["google_gemini", "ui.ipc.providerProfileViews.google_gemini_2f9610"],
  ["google_vertex", "ui.ipc.providerProfileViews.google_vertex_ai_a53f6c"],
  ["mistral", "ui.ipc.providerProfileViews.mistral_ai_c879d8"],
  ["openrouter", "ui.ipc.providerProfileViews.openrouter_12ecf7"],
  ["ollama", "ui.ipc.providerProfileViews.ollama_4d75d4"],
  ["lmstudio", "ui.ipc.providerProfileViews.lm_studio_d5b29f"],
  ["llama_cpp", "ui.ipc.providerProfileViews.llama_cpp_5c58ce"],
  ["mlx", "ui.ipc.providerProfileViews.mlx_apple_silicon_bfeed6"],
  ["ramalama", "ui.ipc.providerProfileViews.ramalama_59f15f"],
  ["localai", "ui.ipc.providerProfileViews.localai_c85930"],
  ["jan", "ui.ipc.providerProfileViews.jan_efed36"],
  ["vllm", "ui.ipc.providerProfileViews.vllm_49e2a9"],
  ["sglang", "ui.ipc.providerProfileViews.sglang_90bf7a"],
  ["tgi", "ui.ipc.providerProfileViews.hugging_face_tgi_101d07"],
  ["litellm", "ui.ipc.providerProfileViews.litellm_proxy_b9477b"],
  ["openai_compatible", "ui.ipc.providerProfileViews.passerelle_compatible_openai_2891db"],
  ["anthropic_compatible", "ui.ipc.providerProfileViews.passerelle_compatible_anthro_412587"],
  ["aifm_relay", "ui.ipc.providerProfileViews.relais_d_entreprise_manage_977e82"],
]);

export const PROVIDER_DEFAULT_PLACEMENTS: ReadonlyMap<string, ProviderPlacementClass> = new Map([
  ["openai", "external_cloud"],
  ["anthropic", "external_cloud"],
  ["google_gemini", "external_cloud"],
  ["google_vertex", "external_cloud"],
  ["mistral", "external_cloud"],
  ["openrouter", "external_cloud"],
  ["ollama", "local_loopback"],
  ["lmstudio", "local_loopback"],
  ["llama_cpp", "local_loopback"],
  ["mlx", "local_loopback"],
  ["ramalama", "local_loopback"],
  ["localai", "local_loopback"],
  ["jan", "local_loopback"],
  ["vllm", "self_hosted_private"],
  ["sglang", "self_hosted_private"],
  ["tgi", "self_hosted_private"],
  ["litellm", "self_hosted_private"],
  ["openai_compatible", "self_hosted_private"],
  ["anthropic_compatible", "self_hosted_private"],
  ["aifm_relay", "self_hosted_private"],
]);

export const PROFILE_LABEL_HEADER = "X-Unleash-Profile-Label";

export function sanitizeProfileLabelHeader(raw: string): string {
  return raw
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7e]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

export function profileDisplayName(profile: {
  readonly model: string;
  readonly extraHeaders?: Readonly<Record<string, string>> | undefined;
}): string {
  const custom = profile.extraHeaders?.[PROFILE_LABEL_HEADER]?.trim();
  return custom && custom.length > 0 ? custom : profile.model;
}

export function providerLabel(provider: string): string {
  return PROVIDER_LABELS.get(provider) ?? provider;
}

export function placementBadgeLabel(
  placement: ProviderPlacementClass | null,
  locality: ProviderDataLocality | null,
): string | null {
  if (placement === "local_loopback") return t("ui.components.ui.modelCatalog.local_dc99d5");
  if (placement === "self_hosted_private")
    return t("ui.components.ui.modelCatalog.auto_heberge_868c44");
  if (placement === "external_cloud") return "Cloud";
  if (locality === "local_only") return t("ui.components.ui.modelCatalog.local_dc99d5");
  return null;
}

export function tlsBadgeLabel(tls: ProviderTlsSummary | null): string | null {
  if (!tls) return null;
  const hasCa = tls.caCertFile !== null;
  const hasMtls = tls.clientCertFile !== null && tls.clientKeyFile !== null;
  if (hasCa && hasMtls) return t("ui.ipc.providerProfileViews.ca_privee_mtls_eb12b1");
  if (hasCa) return t("ui.ipc.providerProfileViews.ca_privee_ef17a7");
  if (hasMtls) return "mTLS";
  return null;
}

function dataLocality(value: unknown): ProviderDataLocality | null {
  return value === "local_only" || value === "approved_remote" ? value : null;
}

function placementClass(value: unknown): ProviderPlacementClass | null {
  return value === "local_loopback" || value === "self_hosted_private" || value === "external_cloud"
    ? value
    : null;
}

function optionalPositiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function parseTlsSummary(value: unknown): ProviderTlsSummary | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const fields = value as Record<string, unknown>;
  const caCertFile = optionalString(fields.ca_cert_file);
  const clientCertFile = optionalString(fields.client_cert_file);
  const clientKeyFile = optionalString(fields.client_key_file);
  if (caCertFile === null && clientCertFile === null && clientKeyFile === null) {
    return null;
  }
  return { caCertFile, clientCertFile, clientKeyFile };
}

function parseExtraHeaders(value: unknown): Readonly<Record<string, string>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const entries: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === "string" && key.trim() !== "") {
      entries[key] = raw;
    }
  }
  return entries;
}

function parseDeclaredCapabilities(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
}

function parseMaxInflight(fields: Record<string, unknown>): number | null {
  if (
    typeof fields.limits === "object" &&
    fields.limits !== null &&
    !Array.isArray(fields.limits)
  ) {
    const fromLimits = optionalPositiveInteger(
      (fields.limits as Record<string, unknown>).max_inflight,
    );
    if (fromLimits !== null) return fromLimits;
  }
  return optionalPositiveInteger(fields.max_inflight);
}

function parseSubjectStatus(value: unknown): "revoked" | "suspended" | null {
  return value === "revoked" || value === "suspended" ? value : null;
}

function profileIdentity(fields: Record<string, unknown>) {
  const version = number(fields.profile_version);
  if (version === 0) {
    throw new Error(t("ui.ipc.providerProfileViews.version_de_profil_illisible_056e24"));
  }
  return {
    id: text(fields.profile_id),
    version,
    reference: text(fields.profile_version_ref),
  };
}

export function profilePage(value: unknown) {
  const fields = record(value);
  return {
    profiles: list(fields.profiles).map((item) => {
      const profile = record(item);
      return {
        ...profileIdentity(profile),
        model: text(profile.model),
        provider: text(profile.provider_kind),
        dataLocality: dataLocality(profile.data_locality),
        placementClass: placementClass(profile.placement_class ?? profile.placement),
        tls: parseTlsSummary(profile.tls),
        maxInflight: parseMaxInflight(profile),
        extraHeaders: parseExtraHeaders(profile.extra_headers),
        declaredCapabilities: parseDeclaredCapabilities(profile.declared_capabilities),
        qualification: text(profile.qualification),
        subjectStatus: parseSubjectStatus(profile.subject_status),
      };
    }),
    next: fields.next_after_profile_id === null ? null : text(fields.next_after_profile_id),
  };
}

export type ProviderProfileRow = ReturnType<typeof profilePage>["profiles"][number];

export type TransportProbePhase = "connect" | "inventory" | "generation_probe";

export function transportProbeMandates(value: unknown, phase: TransportProbePhase) {
  return list(record(value).provider_probe_mandates).flatMap((item) => {
    const fields = record(item);
    if (fields.phase !== phase || fields.status !== "active") return [];

    const locality = fields.locality;
    const limits = record(fields.limits);
    const timeoutMs = number(limits.timeout_ms);
    if ((locality !== "local_only" && locality !== "approved_remote") || timeoutMs === 0) {
      throw new Error("Mandat de transport IPC illisible");
    }

    const maxCalls =
      typeof limits.max_calls === "number" && Number.isSafeInteger(limits.max_calls)
        ? limits.max_calls
        : 0;
    const maxOutputTokens =
      typeof limits.max_output_tokens === "number" && Number.isSafeInteger(limits.max_output_tokens)
        ? limits.max_output_tokens
        : 0;
    const maxCostUsdMicros =
      typeof limits.max_cost_usd_micros === "number" &&
      Number.isSafeInteger(limits.max_cost_usd_micros)
        ? limits.max_cost_usd_micros
        : 0;

    return [
      {
        reference: text(fields.mandate_ref),
        principal: text(fields.principal_id),
        scopeKind: text(fields.scope_kind),
        scopeId: text(fields.scope_id),
        profileId: text(fields.profile_id),
        profileVersion: number(fields.profile_version),
        configurationDigest: text(fields.configuration_digest),
        locality,
        timeoutMs,
        maxCalls,
        maxOutputTokens,
        maxCostUsdMicros,
      } as const,
    ];
  });
}

function observedText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new Error(t("ui.ipc.providerProfileViews.metadonnee_de_modele_ipc_ill_6317de"));
  }
  return value.trim() === "" ? null : value;
}

function inventoryModels(value: unknown) {
  return list(record(value).models).map((model) => {
    const { name, details } = record(model);
    if (typeof name !== "string") {
      throw new Error(t("ui.ipc.providerProfileViews.nom_de_modele_ipc_illisible_3d9625"));
    }
    const metadata = details === null || details === undefined ? null : record(details);
    return {
      name,
      format: observedText(metadata?.format),
      quantization: observedText(metadata?.quantization_level),
    };
  });
}

export type InventoryModel = ReturnType<typeof inventoryModels>[number];

export type LatestProbeOutcome = {
  probeId: string;
  phase: string;
  state: string;
  outcome: string;
  reason: string | null;
  observedAt: string | null;
};

function latestProbeOutcome(value: unknown): LatestProbeOutcome | null {
  if (value === null || value === undefined) return null;
  const fields = record(value);
  const rawTimestamp = fields.observed_at_ms;
  const observedAt =
    rawTimestamp === null || rawTimestamp === undefined
      ? null
      : new Date(number(rawTimestamp)).toISOString();
  return {
    probeId: text(fields.probe_id),
    phase: text(fields.phase),
    state: text(fields.state),
    outcome: text(fields.outcome),
    reason: observedText(fields.reason),
    observedAt,
  };
}

function outcomeLabel(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value !== "object" || value === null) return null;
  const outcome = record(value);
  const status = outcome.terminal_kind ?? outcome.status;
  return typeof status === "string" ? status.trim() || null : null;
}

export function profileDetail(value: unknown) {
  const fields = record(value);
  return {
    ...profileIdentity(fields),
    provider: optionalString(fields.provider_kind),
    endpoint: optionalString(fields.endpoint),
    configurationDigest: observedText(fields.configuration_digest),
    configurationReceiptId: text(fields.configuration_receipt_id),
    dataLocality: dataLocality(fields.data_locality),
    placementClass: placementClass(fields.placement_class ?? fields.placement),
    tls: parseTlsSummary(fields.tls),
    maxInflight: parseMaxInflight(fields),
    extraHeaders: parseExtraHeaders(fields.extra_headers),
    declaredCapabilities: parseDeclaredCapabilities(fields.declared_capabilities),
    qualification: text(fields.qualification),
    subjectStatus: parseSubjectStatus(fields.subject_status),
    observations: list(fields.observations).map((item) => {
      const observation = record(item);
      const phase = text(observation.phase);
      const status = text(observation.status);
      return {
        id: text(observation.probe_id),
        phase,
        status,
        resultRef: text(observation.result_ref),
        generationOutcome: outcomeLabel(observation.generation),
        observedAt: new Date(number(observation.observed_at_ms)).toISOString(),
        models:
          phase === "inventory" && status === "inventory_observed"
            ? inventoryModels(observation.inventory)
            : null,
      };
    }),
    latestProbeOutcome: latestProbeOutcome(fields.latest_probe_outcome),
  };
}

export function currentProviderInventory(
  profile: ReturnType<typeof profileDetail> | null,
): InventoryModel[] | null {
  const probe = profile?.latestProbeOutcome;
  if (
    !profile ||
    probe?.phase !== "inventory" ||
    probe.state !== "ended" ||
    probe.outcome !== "succeeded"
  ) {
    return null;
  }
  return (
    profile.observations.find(
      (item) =>
        item.id === probe.probeId && item.observedAt === probe.observedAt && item.models !== null,
    )?.models ?? null
  );
}

export function isProfileDetailQualified(
  detail: ReturnType<typeof profileDetail> | null | undefined,
): boolean {
  if (!detail) return false;
  if (detail.qualification === "qualified" || detail.qualification === "ready") {
    return true;
  }
  return (
    detail.observations.some(
      (obs) =>
        obs.status === "generation_observed" &&
        obs.generationOutcome !== "refusal" &&
        obs.generationOutcome !== "invalid_contract",
    ) ||
    (detail.latestProbeOutcome?.phase === "generation_probe" &&
      detail.latestProbeOutcome.state === "ended" &&
      detail.latestProbeOutcome.outcome === "succeeded")
  );
}
