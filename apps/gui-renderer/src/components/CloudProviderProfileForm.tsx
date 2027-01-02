// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useRef, useState, type SubmitEvent } from "react";
import { Button } from "react-aria-components";
import { ExternalLink, ShieldCheck } from "lucide-react";
import {
  isEnterprisePolicyLocked,
  isK8sManagedWorkspace,
  resolveAiGuardProvidersUrl,
} from "../ipc/enterpriseCatalog";
import type { GuiCommandInput, NativeSecretImportState, TransportAdapter } from "../ipc/types";
import { useRuntimeContext } from "../ipc/runtimeContext";
import { usdToMicros } from "../ipc/usdAmount";
import { newUuid } from "../ipc/uuid";
import { providerLabel } from "../ipc/providerProfileViews";
import { decodeRecordList } from "../spaces/shared";
import { SmartField } from "./SmartField";
import {
  DEFAULT_PROVIDER_LIMITS,
  ProfileCreationFeedback,
  isEndpointWithoutCredentials,
  useProfileCreation,
} from "./profileCreation";
import { t, useI18n } from "../i18n";

type RemotePlacement = "external_cloud" | "self_hosted_private";
type AuthMode = "secret_ref" | "none";
type PricingMode = "user_declared" | "none_local";

type RemoteProviderPreset = {
  readonly kind: string;
  readonly name: string;
  readonly dialect: string;
  readonly endpoint: string;
  readonly defaultPlacement: RemotePlacement;
  readonly supportsSelfHosted: boolean;
  readonly defaultMaxInflight: number;
  readonly suggestedModels: readonly string[];
};

const PROVIDERS: readonly RemoteProviderPreset[] = [
  {
    kind: "openai",
    name: "OpenAI",
    dialect: "openai_responses",
    endpoint: "https://api.openai.com/v1",
    defaultPlacement: "external_cloud",
    supportsSelfHosted: false,
    defaultMaxInflight: 4,
    suggestedModels: ["gpt-6.1-sol", "gpt-6-luna", "gpt-5.4", "gpt-5-mini"],
  },
  {
    kind: "anthropic",
    name: "Anthropic",
    dialect: "anthropic_messages",
    endpoint: "https://api.anthropic.com/v1",
    defaultPlacement: "external_cloud",
    supportsSelfHosted: false,
    defaultMaxInflight: 4,
    suggestedModels: ["claude-fable-5-2", "claude-sonnet-5-0", "claude-haiku-5-5"],
  },
  {
    kind: "google_gemini",
    name: "Google Gemini",
    dialect: "google_gemini_native",
    endpoint: "https://generativelanguage.googleapis.com",
    defaultPlacement: "external_cloud",
    supportsSelfHosted: false,
    defaultMaxInflight: 4,
    suggestedModels: [
      "gemini-neon",
      "gemini-carbon",
      "gemini-3.5-flash-lite",
      "gemini-3-pro-preview",
      "gemini-3-flash-preview",
    ],
  },
  {
    kind: "google_vertex",
    name: "Google Vertex AI",
    dialect: "google_gemini_native",
    endpoint:
      "https://europe-west4-aiplatform.googleapis.com/v1/projects/PROJECT/locations/europe-west4/publishers/google",
    defaultPlacement: "external_cloud",
    supportsSelfHosted: false,
    defaultMaxInflight: 4,
    suggestedModels: ["gemini-neon", "gemini-carbon", "gemini-3.5-flash-lite"],
  },
  {
    kind: "mistral",
    name: "Mistral AI",
    dialect: "openai_chat_completions",
    endpoint: "https://api.mistral.ai/v1",
    defaultPlacement: "external_cloud",
    supportsSelfHosted: false,
    defaultMaxInflight: 4,
    suggestedModels: ["mistral-large-latest", "devstral-medium-latest", "mistral-small-latest"],
  },
  {
    kind: "xai",
    name: "xAI (Grok)",
    dialect: "openai_chat_completions",
    endpoint: "https://api.x.ai/v1",
    defaultPlacement: "external_cloud",
    supportsSelfHosted: false,
    defaultMaxInflight: 4,
    suggestedModels: ["grok-4.20-non-reasoning", "grok-4.3", "grok-4.5", "grok-4.6", "grok-4.7"],
  },
  {
    kind: "openrouter",
    name: "OpenRouter",
    dialect: "openai_chat_completions",
    endpoint: "https://openrouter.ai/api/v1",
    defaultPlacement: "external_cloud",
    supportsSelfHosted: false,
    defaultMaxInflight: 4,
    suggestedModels: [
      "openrouter/free",
      "meta-llama/llama-3.3-70b-instruct:free",
      "google/gemma-3-27b-it:free",
      "qwen/qwen3-coder:free",
    ],
  },
  {
    kind: "vllm",
    name: "vLLM (auto-hébergé)",
    dialect: "openai_chat_completions",
    endpoint: "https://vllm.internal/v1",
    defaultPlacement: "self_hosted_private",
    supportsSelfHosted: true,
    defaultMaxInflight: 4,
    suggestedModels: ["Qwen/Qwen3-32B", "meta-llama/Llama-3.3-70B-Instruct"],
  },
  {
    kind: "sglang",
    name: "SGLang (auto-hébergé)",
    dialect: "openai_chat_completions",
    endpoint: "https://sglang.internal/v1",
    defaultPlacement: "self_hosted_private",
    supportsSelfHosted: true,
    defaultMaxInflight: 4,
    suggestedModels: ["Qwen/Qwen3-32B"],
  },
  {
    kind: "tgi",
    name: "Hugging Face TGI (auto-hébergé)",
    dialect: "openai_chat_completions",
    endpoint: "https://tgi.internal/v1",
    defaultPlacement: "self_hosted_private",
    supportsSelfHosted: true,
    defaultMaxInflight: 4,
    suggestedModels: ["tgi"],
  },
  {
    kind: "litellm",
    name: "LiteLLM Proxy (auto-hébergé)",
    dialect: "openai_chat_completions",
    endpoint: "https://litellm.internal/v1",
    defaultPlacement: "self_hosted_private",
    supportsSelfHosted: true,
    defaultMaxInflight: 4,
    suggestedModels: ["gemini-3.5-flash-lite", "qwen3-32b"],
  },
  {
    kind: "openai_compatible",
    name: "Compatible OpenAI (passerelle / Foundry)",
    dialect: "openai_chat_completions",
    endpoint: "https://llm.internal/v1",
    defaultPlacement: "self_hosted_private",
    supportsSelfHosted: true,
    defaultMaxInflight: 2,
    suggestedModels: ["custom-model"],
  },
  {
    kind: "anthropic_compatible",
    name: "Compatible Anthropic Messages (proxy privé)",
    dialect: "anthropic_messages",
    endpoint: "https://anthropic-proxy.internal/v1",
    defaultPlacement: "self_hosted_private",
    supportsSelfHosted: true,
    defaultMaxInflight: 2,
    suggestedModels: ["claude-sonnet-5-0"],
  },
  {
    kind: "aifm_relay",
    name: "Relais d’entreprise managé",
    dialect: "openai_chat_completions",
    endpoint: "https://relay.internal/v1",
    defaultPlacement: "self_hosted_private",
    supportsSelfHosted: true,
    defaultMaxInflight: 2,
    suggestedModels: ["astra-6.3"],
  },
];

const INITIAL_PROVIDER: RemoteProviderPreset = PROVIDERS[0] as RemoteProviderPreset;

const FORBIDDEN_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-goog-api-key",
  "api-key",
  "x-auth-token",
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
]);

function parseExtraHeadersInput(raw: string): { headers: Record<string, string>; error?: string } {
  const headers: Record<string, string> = {};
  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length > 16) {
    return {
      headers,
      error: t("ui.components.CloudProviderProfileForm.au_plus_16_en_tetes_http_non_5f059e"),
    };
  }
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0) {
      return {
        headers,
        error: t("ui.components.CloudProviderProfileForm.chaque_en_tete_doit_suivre_l_1d346a"),
      };
    }
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    const lower = name.toLowerCase();
    if (
      !/^[A-Za-z0-9_.-]{1,64}$/u.test(name) ||
      FORBIDDEN_HEADER_NAMES.has(lower) ||
      lower.includes("secret") ||
      lower.includes("token") ||
      lower.includes("api-key") ||
      lower.includes("apikey") ||
      lower.includes("password")
    ) {
      return {
        headers,
        error: t("ui.components.CloudProviderProfileForm.en_tete_refuse_p0_les_secret_a382ff", {
          p0: name,
        }),
      };
    }
    if (value.length === 0 || value.length > 512) {
      return {
        headers,
        error: t("ui.components.CloudProviderProfileForm.valeur_invalide_pour_l_en_te_e0397d", {
          p0: name,
        }),
      };
    }
    headers[name] = value;
  }
  return { headers };
}

const IMPORT_ERRORS: Record<Exclude<NativeSecretImportState, "completed">, string> = {
  get cancelled() {
    return t("ui.components.CloudProviderProfileForm.import_de_la_cle_annule_346abd");
  },
  get no_interactive_channel() {
    return t("ui.components.CloudProviderProfileForm.les_cles_api_cloud_ne_sont_p_4e59ef");
  },
  get empty_rejected() {
    return t("ui.components.CloudProviderProfileForm.la_cle_saisie_est_vide_142967");
  },
  get too_long() {
    return t("ui.components.CloudProviderProfileForm.la_cle_saisie_depasse_la_tai_9406a3");
  },
};

async function linkedKey(transport: TransportAdapter, scope: string | null, id: string) {
  try {
    const { result } = await transport.executeQuery("GetSecretReferenceStatus", {
      project_id: scope,
      payload: { secret_ref_id: id },
    });
    return decodeRecordList(result, ["items", "references"]).some(
      (row) =>
        row.secret_ref_id === id &&
        row.target_id === id &&
        row.target_kind === "provider_profile" &&
        row.namespace === "provider" &&
        row.purpose === "api_key" &&
        row.scope_kind === (scope ? "project" : "user") &&
        row.scope_id === (scope ?? "default") &&
        row.status === "active",
    );
  } catch {
    return false;
  }
}

export function CloudProviderProfileForm({
  transport,
  scope,
  onSaved,
  suggestedModels,
}: {
  transport: TransportAdapter;
  scope: string | null;
  onSaved: () => void;
  suggestedModels: ReadonlyArray<{ provider: string; model: string }>;
}) {
  useI18n();
  const titleId = useId();
  const runtime = useRuntimeContext();
  const enterpriseLocked =
    isEnterprisePolicyLocked(runtime.remoteSession) ||
    isK8sManagedWorkspace(runtime.remoteSession) ||
    runtime.persistentWorkspace !== null ||
    !runtime.allowLocalApiKeys;
  const aiGuardProvidersUrl = resolveAiGuardProvidersUrl(runtime.remoteSession);
  const isRemoteWebSession =
    runtime.remoteSession?.remote_mode === true || isK8sManagedWorkspace(runtime.remoteSession);
  const isWebMode = runtime.runtimeMode === "web" || isRemoteWebSession;
  const hasNativeSecretChannel = transport.completeNativeSecretImport !== undefined;
  const hideCloudWithoutNativeChannel = isWebMode && !hasNativeSecretChannel;
  const visibleProviders = PROVIDERS.filter((item) => {
    if (!runtime.hasAifmConfigured && item.kind === "aifm_relay") {
      return false;
    }
    if (runtime.localOnlyEnforced && item.defaultPlacement === "external_cloud") {
      return false;
    }
    if (hideCloudWithoutNativeChannel && !item.supportsSelfHosted) {
      return false;
    }
    return true;
  });
  const firstVisibleProvider = visibleProviders[0] ?? INITIAL_PROVIDER;
  const [profileId] = useState(newUuid);
  const [provider, setProvider] = useState<RemoteProviderPreset>(firstVisibleProvider);
  const [vertexProjectId, setVertexProjectId] = useState("");
  const [vertexRegion, setVertexRegion] = useState("europe-west4");
  const [endpoint, setEndpoint] = useState<string>(firstVisibleProvider.endpoint);
  const [placementClass, setPlacementClass] = useState<RemotePlacement>(
    firstVisibleProvider.defaultPlacement,
  );
  const [authMode, setAuthMode] = useState<AuthMode>(
    firstVisibleProvider.defaultPlacement === "self_hosted_private" ? "none" : "secret_ref",
  );
  const [pricingMode, setPricingMode] = useState<PricingMode>(
    firstVisibleProvider.defaultPlacement === "self_hosted_private"
      ? "none_local"
      : "user_declared",
  );
  const [maxInflightInput, setMaxInflightInput] = useState<string>(
    String(firstVisibleProvider.defaultMaxInflight),
  );
  const activeProvider =
    visibleProviders.find((item) => item.kind === provider.kind) ?? firstVisibleProvider;
  const [caCertFile, setCaCertFile] = useState("");
  const [clientCertFile, setClientCertFile] = useState("");
  const [clientKeyFile, setClientKeyFile] = useState("");
  const [extraHeadersText, setExtraHeadersText] = useState("");
  const [model, setModel] = useState("");
  const [inputPrice, setInputPrice] = useState("");
  const [outputPrice, setOutputPrice] = useState("");
  const [validUntil, setValidUntil] = useState("");
  const [fieldErrors, setFieldErrors] = useState<
    Partial<
      Record<
        | "endpoint"
        | "vertexProject"
        | "model"
        | "inputPrice"
        | "outputPrice"
        | "validUntil"
        | "maxInflight",
        string
      >
    >
  >({});
  const endpointInputRef = useRef<HTMLInputElement>(null);
  const vertexProjectInputRef = useRef<HTMLInputElement>(null);
  const inputPriceRef = useRef<HTMLInputElement>(null);
  const outputPriceRef = useRef<HTMLInputElement>(null);
  const validUntilRef = useRef<HTMLInputElement>(null);
  const maxInflightRef = useRef<HTMLInputElement>(null);
  const creation = useProfileCreation(transport, onSaved);
  const { submission, setSubmission, perform, send } = creation;
  const capture = useRef<"not_started" | "unconfirmed" | "captured">("not_started");
  const pendingImport = useRef<GuiCommandInput | null>(null);

  function buildVertexEndpoint(project: string, region: string): string {
    const safeRegion = region.trim() || "europe-west4";
    const safeProject = project.trim();
    return safeProject
      ? `https://${safeRegion}-aiplatform.googleapis.com/v1/projects/${safeProject}/locations/${safeRegion}/publishers/google`
      : `https://${safeRegion}-aiplatform.googleapis.com/v1/projects/PROJECT/locations/${safeRegion}/publishers/google`;
  }

  const selectProvider = useCallback(
    (next: RemoteProviderPreset) => {
      setProvider(next);
      setVertexProjectId("");
      setVertexRegion("europe-west4");
      setEndpoint(next.endpoint);
      setPlacementClass(next.defaultPlacement);
      setMaxInflightInput(String(next.defaultMaxInflight));
      setModel("");
      setInputPrice("");
      setOutputPrice("");
      setValidUntil("");
      setCaCertFile("");
      setClientCertFile("");
      setClientKeyFile("");
      setExtraHeadersText("");
      setFieldErrors({});
      setSubmission((prev) =>
        prev.state === "editing" && prev.error ? { state: "editing" } : prev,
      );
      if (next.defaultPlacement === "self_hosted_private") {
        setAuthMode("none");
        setPricingMode("none_local");
      } else {
        setAuthMode("secret_ref");
        setPricingMode("user_declared");
      }
    },
    [setSubmission],
  );

  useEffect(() => {
    if (activeProvider.kind !== provider.kind) {
      selectProvider(activeProvider);
    }
  }, [activeProvider, provider.kind, selectProvider]);

  function changePlacement(next: RemotePlacement) {
    setPlacementClass(next);
    if (next === "external_cloud") {
      setAuthMode("secret_ref");
      setPricingMode("user_declared");
    }
  }

  async function prepareKey(): Promise<string | null> {
    if (capture.current !== "not_started") {
      return (await linkedKey(transport, scope, profileId))
        ? null
        : t("ui.components.CloudProviderProfileForm.l_association_de_la_cle_rest_80ffef");
    }
    if (!transport.completeNativeSecretImport) return IMPORT_ERRORS.no_interactive_channel;

    const begin: GuiCommandInput = pendingImport.current ?? {
      project_id: scope,
      aggregate_id: newUuid(),
      command_id: newUuid(),
      expected_revision: 0,
      payload: {
        namespace: "provider",
        purpose: "api_key",
        secret_kind: "api_key",
        target_kind: "provider_profile",
        target_id: profileId,
      },
    };
    pendingImport.current = begin;
    const begun = await transport.submitCommand("BeginSecretImport", begin);
    if (
      begun.command_id !== begin.command_id ||
      begun.aggregate_id !== begin.aggregate_id ||
      (begun.state !== "accepted" && begun.state !== "completed")
    )
      return t("ui.components.CloudProviderProfileForm.le_service_local_n_a_pas_con_f1b816");
    pendingImport.current = null;

    capture.current = "unconfirmed";
    const outcome = await transport.completeNativeSecretImport({
      import_session_id: begin.aggregate_id,
      secret_ref_id: profileId,
      prompt_label: t("ui.components.CloudProviderProfileForm.cle_api_p0_1cc9de", {
        p0: provider.name,
      }),
      purpose: "api_key",
      max_bytes: null,
    });
    if (outcome.import_session_id !== begin.aggregate_id || outcome.secret_ref_id !== profileId) {
      return t("ui.components.CloudProviderProfileForm.la_reference_retournee_ne_co_4c79f6");
    }
    if (outcome.state !== "completed") {
      capture.current = "not_started";
      return IMPORT_ERRORS[outcome.state];
    }
    if (outcome.byte_length_accepted <= 0)
      return t("ui.components.CloudProviderProfileForm.l_enregistrement_de_la_cle_r_35b4ec");
    capture.current = "captured";

    const bind: GuiCommandInput = {
      project_id: scope,
      aggregate_id: profileId,
      command_id: newUuid(),
      expected_revision: 0,
      payload: {
        secret_ref_id: profileId,
        opaque_secret_ref: outcome.secret_ref_id,
        target_kind: "provider_profile",
        target_id: profileId,
        reason: t("ui.components.CloudProviderProfileForm.cle_fournisseur_importee_dan_9f32e7"),
      },
    };
    try {
      const bound = await transport.submitCommand("SetSecretReference", bind);
      if (
        bound.command_id === bind.command_id &&
        bound.aggregate_id === profileId &&
        bound.state === "completed"
      ) {
        return null;
      }
    } catch {
      // Inspect a possibly committed binding before deciding whether configuration can proceed.
    }
    return (await linkedKey(transport, scope, profileId))
      ? null
      : t("ui.components.CloudProviderProfileForm.l_association_de_la_cle_rest_3bfbca");
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submission.state !== "editing") return;
    const requiresSecret = authMode === "secret_ref" || placementClass === "external_cloud";
    if (requiresSecret && !transport.completeNativeSecretImport) return;

    setFieldErrors({});
    const trimmedEndpoint = endpoint.trim();
    if (!trimmedEndpoint.startsWith("https://") || !isEndpointWithoutCredentials(trimmedEndpoint)) {
      const msg = t("ui.components.CloudProviderProfileForm.renseignez_une_adresse_https_5ddca0");
      setFieldErrors({ endpoint: msg });
      setSubmission({ state: "editing", error: msg });
      endpointInputRef.current?.focus();
      return;
    }

    if (
      activeProvider.kind === "google_vertex" &&
      /(?:^|\/)projects\/PROJECT(?:\/|$)/iu.test(trimmedEndpoint)
    ) {
      const msg = t("ui.components.CloudProviderProfileForm.remplacez_le_projet_gcp_d_ex_7bd073");
      setFieldErrors({ vertexProject: msg, endpoint: msg });
      setSubmission({ state: "editing", error: msg });
      (vertexProjectInputRef.current ?? endpointInputRef.current)?.focus();
      return;
    }

    const maxInflight = Number(maxInflightInput);
    if (!Number.isSafeInteger(maxInflight) || maxInflight < 1 || maxInflight > 50) {
      const msg = t("ui.components.CloudProviderProfileForm.le_nombre_d_executions_simul_f6ce49");
      setFieldErrors({ maxInflight: msg });
      setSubmission({ state: "editing", error: msg });
      maxInflightRef.current?.focus();
      return;
    }

    const ca = caCertFile.trim();
    const cert = clientCertFile.trim();
    const key = clientKeyFile.trim();
    if (cert.length > 0 !== key.length > 0) {
      setSubmission({
        state: "editing",
        error: t("ui.components.CloudProviderProfileForm.mtls_requiert_a_la_fois_le_c_cfd03b"),
      });
      return;
    }

    const parsedHeaders = parseExtraHeadersInput(extraHeadersText);
    if (parsedHeaders.error) {
      setSubmission({ state: "editing", error: parsedHeaders.error });
      return;
    }

    // AUD-P5-UNLEASH-001 : refus fail-closed côté client en mode Airgap / local_only.
    if (runtime.localOnlyEnforced && placementClass === "external_cloud") {
      setSubmission({
        state: "editing",
        error: t("ui.components.CloudProviderProfileForm.mode_airgap_local_only_actif_424512"),
      });
      return;
    }

    // AUD-P5-UNLEASH-003 : refus fail-closed OpenRouter payant sous politique modèles gratuits.
    if (openrouterFreeEnforced && model.trim().length > 0 && !isFreeOpenRouterModel(model)) {
      const msg = t("ui.components.CloudProviderProfileForm.politique_modeles_gratuits_a_449fc4");
      setFieldErrors({ model: msg });
      setSubmission({ state: "editing", error: msg });
      return;
    }

    const useNoneLocalPricing =
      pricingMode === "none_local" && placementClass === "self_hosted_private";
    const inputMicros = useNoneLocalPricing ? null : usdToMicros(inputPrice);
    const outputMicros = useNoneLocalPricing ? null : usdToMicros(outputPrice);
    const noticedAt = Date.now();
    const endOfDay = useNoneLocalPricing ? noticedAt : Date.parse(`${validUntil}T23:59:59.999Z`);
    const nextFieldErrors: Partial<
      Record<"model" | "inputPrice" | "outputPrice" | "validUntil", string>
    > = {};
    if (!model.trim()) {
      nextFieldErrors.model = t(
        "ui.components.CloudProviderProfileForm.renseignez_un_identifiant_de_be0b57",
      );
    }
    if (!useNoneLocalPricing) {
      if (inputMicros === null) {
        nextFieldErrors.inputPrice = t(
          "ui.components.CloudProviderProfileForm.tarif_d_entree_invalide_indi_50247b",
        );
      }
      if (outputMicros === null) {
        nextFieldErrors.outputPrice = t(
          "ui.components.CloudProviderProfileForm.tarif_de_sortie_invalide_ind_6fa9d0",
        );
      }
      if (!validUntil.trim() || !Number.isSafeInteger(endOfDay) || endOfDay < noticedAt) {
        nextFieldErrors.validUntil = t(
          "ui.components.CloudProviderProfileForm.date_de_validite_invalide_in_557cfc",
        );
      }
    }
    const firstPricingOrModelError =
      nextFieldErrors.model ??
      nextFieldErrors.inputPrice ??
      nextFieldErrors.outputPrice ??
      nextFieldErrors.validUntil;
    if (firstPricingOrModelError) {
      setFieldErrors(nextFieldErrors);
      setSubmission({ state: "editing", error: firstPricingOrModelError });
      if (!nextFieldErrors.model) {
        if (nextFieldErrors.inputPrice) inputPriceRef.current?.focus();
        else if (nextFieldErrors.outputPrice) outputPriceRef.current?.focus();
        else if (nextFieldErrors.validUntil) validUntilRef.current?.focus();
      }
      return;
    }

    const tlsPayload: Record<string, string> = {};
    if (ca.length > 0) tlsPayload.ca_cert_file = ca;
    if (cert.length > 0 && key.length > 0) {
      tlsPayload.client_cert_file = cert;
      tlsPayload.client_key_file = key;
    }

    const pricingPayload = useNoneLocalPricing
      ? { kind: "none_local" }
      : {
          kind: "user_declared",
          stale_policy: "block",
          entry: {
            currency: "USD",
            input_micros_per_million: inputMicros,
            output_micros_per_million: outputMicros,
            cached_input_micros_per_million: null,
            cache_write_micros_per_million: null,
            observed_at_ms: noticedAt,
            valid_until_ms: endOfDay,
            source_url: null,
          },
        };

    perform(async () => {
      if (requiresSecret) {
        let error: string | null;
        try {
          error = await prepareKey();
        } catch {
          error = t("ui.components.CloudProviderProfileForm.le_resultat_de_l_import_est__2d53b7");
        }
        if (error !== null) {
          setSubmission({ state: "editing", error });
          return;
        }
      }

      const payload: Record<string, unknown> = {
        provider_kind: activeProvider.kind,
        dialect: { kind: activeProvider.dialect, version: 1 },
        endpoint: trimmedEndpoint,
        model: model.trim(),
        locality: "approved_remote",
        placement_class: placementClass,
        server_management: "user_managed",
        auth: requiresSecret ? { kind: "secret_ref", secret_ref: profileId } : { kind: "none" },
        limits: { ...DEFAULT_PROVIDER_LIMITS, max_inflight: maxInflight },
        declared_capabilities: [],
        pricing: pricingPayload,
      };
      if (Object.keys(tlsPayload).length > 0) {
        payload.tls = tlsPayload;
      }
      if (Object.keys(parsedHeaders.headers).length > 0) {
        payload.extra_headers = parsedHeaders.headers;
      }

      await send({
        project_id: scope,
        aggregate_id: profileId,
        command_id: newUuid(),
        expected_revision: 0,
        payload,
      });
    });
  }

  const isFreeOpenRouterModel = (id: string): boolean => {
    const trimmed = id.trim();
    return trimmed.endsWith(":free") || trimmed.toLowerCase() === "openrouter/free";
  };
  const openrouterFreeEnforced =
    runtime.openrouterFreeOnly === true && activeProvider.kind === "openrouter";

  const baseSuggestedModels = openrouterFreeEnforced
    ? activeProvider.suggestedModels.filter(isFreeOpenRouterModel)
    : activeProvider.suggestedModels;
  const mergedModelOptions = [
    ...new Set([
      ...baseSuggestedModels,
      ...suggestedModels
        .filter(
          (item) =>
            item.provider === activeProvider.kind &&
            (!openrouterFreeEnforced || isFreeOpenRouterModel(item.model)),
        )
        .map((item) => item.model),
    ]),
  ].map((name) => ({ value: name, label: name }));

  if (enterpriseLocked) {
    return (
      <section
        className="panel-card space-panel space-stack"
        aria-labelledby={titleId}
        data-testid="cloud-provider-enterprise-locked"
      >
        <div className="panel-header">
          <div className="ui-remote-card-head">
            <ShieldCheck size={18} strokeWidth={1.85} aria-hidden="true" />
            <h3 id={titleId} className="panel-title">
              {t("ui.components.CloudProviderProfileForm.fournisseurs_gouvernes_par_v_a108ab")}{" "}
            </h3>
          </div>
          <span
            className="badge badge-success"
            data-testid="cloud-provider-profile-form-badge-politique-entreprise-active"
          >
            {t("ui.components.CloudProviderProfileForm.politique_entreprise_active_418128")}
          </span>
        </div>
        <p className="space-subtitle">
          {t("ui.components.CloudProviderProfileForm.les_modeles_et_cles_api_de_v_a52703")}{" "}
        </p>
        {aiGuardProvidersUrl ? (
          <div className="space-actions">
            <a
              href={aiGuardProvidersUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="control-button control-button-primary"
              data-testid="cloud-provider-aiguard-link"
            >
              <span>
                {t("ui.components.CloudProviderProfileForm.gerer_les_fournisseurs_dans__0d47fc")}
              </span>
              <ExternalLink size={14} strokeWidth={1.85} aria-hidden="true" />
            </a>
          </div>
        ) : null}
      </section>
    );
  }

  const requiresSecret = authMode === "secret_ref" || placementClass === "external_cloud";
  const submitLabel = requiresSecret
    ? capture.current === "not_started"
      ? t("ui.components.CloudProviderProfileForm.importer_la_cle_et_enregistr_2f6eaf")
      : t("ui.components.CloudProviderProfileForm.verifier_la_cle_et_terminer_3797be")
    : t("ui.components.CloudProviderProfileForm.enregistrer_le_profil_f563d0");

  return (
    <form
      className="provider-create"
      aria-labelledby={titleId}
      onSubmit={submit}
      noValidate
      data-testid="cloud-provider-profile-form-form-mode-web-sans-canal-de-cle-n"
    >
      <h3 id={titleId}>
        {hideCloudWithoutNativeChannel
          ? t("ui.components.CloudProviderProfileForm.nouveau_profil_auto_heberge__21a2ec")
          : t("ui.components.CloudProviderProfileForm.nouveau_profil_cloud_ou_auto_be9b32")}
      </h3>
      <p className="provider-create-note">
        {openrouterFreeEnforced
          ? t("ui.components.CloudProviderProfileForm.politique_de_selection_activ_b899a4")
          : t("ui.components.CloudProviderProfileForm.saisissez_librement_l_identi_4d20b8")}
      </p>
      {hideCloudWithoutNativeChannel ? (
        <div className="ui-wizard-info-box space-mb-2" role="note">
          <ShieldCheck size={16} strokeWidth={1.85} aria-hidden="true" />
          <span>
            {t("ui.components.CloudProviderProfileForm.mode_web_sans_canal_de_cle_n_a13e27")}{" "}
          </span>
          {aiGuardProvidersUrl ? (
            <a
              href={aiGuardProvidersUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="control-button"
              data-testid="cloud-provider-profile-form-link-ouvrir-ai-guard"
            >
              {t("ui.components.CloudProviderProfileForm.ouvrir_ai_guard_69a169")}{" "}
            </a>
          ) : null}
        </div>
      ) : null}
      <fieldset className="provider-create-fields" disabled={submission.state !== "editing"}>
        <label>
          {t("ui.components.CloudProviderProfileForm.fournisseur_97d91d")}{" "}
          <select
            className="control-input"
            disabled={capture.current !== "not_started"}
            value={activeProvider.kind}
            onChange={(event) => {
              const next = visibleProviders.find(({ kind }) => kind === event.currentTarget.value);
              if (next) selectProvider(next);
            }}
            data-testid="cloud-provider-profile-form-select-item-l806"
          >
            {visibleProviders.map(({ kind }) => (
              <option key={kind} value={kind}>
                {providerLabel(kind)}
              </option>
            ))}
          </select>
        </label>
        {activeProvider.kind === "google_vertex" ? (
          <>
            <div className="space-field">
              <label htmlFor={`${titleId}-vertex-project`}>
                {t("ui.components.CloudProviderProfileForm.identifiant_de_projet_gcp_7b59a9")}
              </label>
              <input
                id={`${titleId}-vertex-project`}
                ref={vertexProjectInputRef}
                className="control-input mono"
                type="text"
                autoComplete="off"
                placeholder={t(
                  "ui.components.CloudProviderProfileForm.ex_mon_projet_gcp_123_f1e0ad",
                )}
                value={vertexProjectId}
                aria-invalid={fieldErrors.vertexProject ? true : undefined}
                aria-describedby={fieldErrors.vertexProject ? `${titleId}-vertex-err` : undefined}
                onChange={(event) => {
                  const nextProject = event.currentTarget.value;
                  setVertexProjectId(nextProject);
                  setEndpoint(buildVertexEndpoint(nextProject, vertexRegion));
                }}
                data-testid="cloud-provider-profile-form-input-item-l828"
              />
              {fieldErrors.vertexProject ? (
                <small
                  id={`${titleId}-vertex-err`}
                  role="alert"
                  data-testid="cloud-provider-profile-form-alert-item-l847"
                >
                  {fieldErrors.vertexProject}
                </small>
              ) : null}
            </div>
            <label>
              {t("ui.components.CloudProviderProfileForm.region_vertex_ai_b27f4b")}{" "}
              <input
                className="control-input mono"
                type="text"
                autoComplete="off"
                placeholder="europe-west4"
                value={vertexRegion}
                onChange={(event) => {
                  const nextRegion = event.currentTarget.value;
                  setVertexRegion(nextRegion);
                  setEndpoint(buildVertexEndpoint(vertexProjectId, nextRegion));
                }}
                data-testid="cloud-provider-profile-form-input-region-vertex-ai"
              />
            </label>
          </>
        ) : null}
        <div className="space-field">
          <label htmlFor={`${titleId}-endpoint`}>
            {t("ui.components.CloudProviderProfileForm.adresse_du_serveur_https_70bb24")}
          </label>
          <input
            id={`${titleId}-endpoint`}
            ref={endpointInputRef}
            className="control-input"
            type="url"
            autoComplete="off"
            value={endpoint}
            aria-invalid={fieldErrors.endpoint ? true : undefined}
            aria-describedby={fieldErrors.endpoint ? `${titleId}-endpoint-err` : undefined}
            required
            onChange={(event) => {
              setEndpoint(event.currentTarget.value);
            }}
            data-testid="cloud-provider-profile-form-input-item-l873"
          />
          {fieldErrors.endpoint ? (
            <small
              id={`${titleId}-endpoint-err`}
              role="alert"
              data-testid="cloud-provider-profile-form-alert-item-l888"
            >
              {fieldErrors.endpoint}
            </small>
          ) : null}
        </div>
        <SmartField
          label={t("ui.components.CloudProviderProfileForm.modele_985317")}
          value={model}
          options={mergedModelOptions}
          allowCustomValue
          required
          disabled={submission.state !== "editing"}
          onValueChange={setModel}
          testId="cloud-provider-profile-form-field-modele"
        />
        {baseSuggestedModels.length > 0 ? (
          <div
            className="provider-model-chips"
            role="group"
            aria-label={t("ui.components.CloudProviderProfileForm.modeles_suggeres_2e69f7")}
          >
            {baseSuggestedModels.map((suggested) => (
              <Button
                key={suggested}
                className="control-button provider-chip"
                isDisabled={submission.state !== "editing"}
                onPress={() => {
                  setModel(suggested);
                }}
                data-testid="cloud-provider-profile-form-btn-item-l909"
              >
                {suggested}
              </Button>
            ))}
          </div>
        ) : null}
        {pricingMode === "user_declared" ? (
          <>
            <div className="space-field">
              <label htmlFor={`${titleId}-input-price`}>
                {t("ui.components.CloudProviderProfileForm.tarif_d_entree_a889a1")}
              </label>
              <input
                id={`${titleId}-input-price`}
                ref={inputPriceRef}
                className="control-input"
                inputMode="decimal"
                placeholder={t("ui.components.CloudProviderProfileForm.ex_1_50_17d5d2")}
                value={inputPrice}
                aria-invalid={fieldErrors.inputPrice ? true : undefined}
                aria-describedby={`${titleId}-input-price-hint${fieldErrors.inputPrice ? ` ${titleId}-input-price-err` : ""}`}
                onChange={(event) => {
                  setInputPrice(event.currentTarget.value);
                }}
                required
                data-testid="cloud-provider-profile-form-input-item-l928"
              />
              <small id={`${titleId}-input-price-hint`} className="space-muted">
                {t(
                  "ui.components.CloudProviderProfileForm.usd_1m_jetons_jusqu_a_6_deci_c02764",
                )}{" "}
              </small>
              {fieldErrors.inputPrice ? (
                <small
                  id={`${titleId}-input-price-err`}
                  role="alert"
                  data-testid="cloud-provider-profile-form-alert-item-l948"
                >
                  {fieldErrors.inputPrice}
                </small>
              ) : null}
            </div>
            <div className="space-field">
              <label htmlFor={`${titleId}-output-price`}>
                {t("ui.components.CloudProviderProfileForm.tarif_de_sortie_b287af")}
              </label>
              <input
                id={`${titleId}-output-price`}
                ref={outputPriceRef}
                className="control-input"
                inputMode="decimal"
                placeholder={t("ui.components.CloudProviderProfileForm.ex_5_00_8191b6")}
                value={outputPrice}
                aria-invalid={fieldErrors.outputPrice ? true : undefined}
                aria-describedby={`${titleId}-output-price-hint${fieldErrors.outputPrice ? ` ${titleId}-output-price-err` : ""}`}
                onChange={(event) => {
                  setOutputPrice(event.currentTarget.value);
                }}
                required
                data-testid="cloud-provider-profile-form-input-item-l957"
              />
              <small id={`${titleId}-output-price-hint`} className="space-muted">
                {t(
                  "ui.components.CloudProviderProfileForm.usd_1m_jetons_jusqu_a_6_deci_c02764",
                )}{" "}
              </small>
              {fieldErrors.outputPrice ? (
                <small
                  id={`${titleId}-output-price-err`}
                  role="alert"
                  data-testid="cloud-provider-profile-form-alert-item-l977"
                >
                  {fieldErrors.outputPrice}
                </small>
              ) : null}
            </div>
            <div className="space-field">
              <label htmlFor={`${titleId}-valid-until`}>
                {t("ui.components.CloudProviderProfileForm.valables_jusqu_au_260bef")}
              </label>
              <input
                id={`${titleId}-valid-until`}
                ref={validUntilRef}
                className="control-input"
                type="date"
                value={validUntil}
                aria-invalid={fieldErrors.validUntil ? true : undefined}
                aria-describedby={fieldErrors.validUntil ? `${titleId}-valid-until-err` : undefined}
                onChange={(event) => {
                  setValidUntil(event.currentTarget.value);
                }}
                required
                data-testid="cloud-provider-profile-form-input-item-l986"
              />
              {fieldErrors.validUntil ? (
                <small
                  id={`${titleId}-valid-until-err`}
                  role="alert"
                  data-testid="cloud-provider-profile-form-alert-item-l1000"
                >
                  {fieldErrors.validUntil}
                </small>
              ) : null}
            </div>
          </>
        ) : null}
      </fieldset>
      <details className="local-disclosure provider-tls-section">
        <summary data-testid="cloud-provider-profile-form-disclosure-securite-reseau-tls-prive-ca">
          {t("ui.components.CloudProviderProfileForm.securite_reseau_tls_prive_ca_92c03c")}
        </summary>
        <fieldset className="provider-create-fields" disabled={submission.state !== "editing"}>
          <label>
            {t("ui.components.CloudProviderProfileForm.classe_de_placement_4e4f85")}{" "}
            <select
              className="control-input"
              value={placementClass}
              onChange={(event) => {
                const value = event.currentTarget.value;
                if (value === "external_cloud" || value === "self_hosted_private") {
                  changePlacement(value);
                }
              }}
              data-testid="cloud-provider-profile-form-select-item-l1015"
            >
              <option value="external_cloud" disabled={!hasNativeSecretChannel}>
                {t("ui.components.CloudProviderProfileForm.cloud_externe_public_https_57d65b")}{" "}
              </option>
              <option value="self_hosted_private" disabled={!activeProvider.supportsSelfHosted}>
                {t(
                  "ui.components.CloudProviderProfileForm.auto_heberge_prive_lan_vpc_k_2bd310",
                )}{" "}
              </option>
            </select>
          </label>
          <label>
            Authentification
            <select
              className="control-input"
              value={authMode}
              onChange={(event) => {
                const value = event.currentTarget.value;
                if (value === "secret_ref" || value === "none") {
                  setAuthMode(value);
                }
              }}
              data-testid="cloud-provider-profile-form-select-item-l1037"
            >
              <option value="secret_ref" disabled={!hasNativeSecretChannel}>
                {t("ui.components.CloudProviderProfileForm.cle_api_coffre_securise_a64f22")}{" "}
              </option>
              <option value="none" disabled={placementClass !== "self_hosted_private"}>
                {t(
                  "ui.components.CloudProviderProfileForm.aucune_reseau_prive_mtls_uni_7476cb",
                )}{" "}
              </option>
            </select>
          </label>
          <label>
            Tarification
            <select
              className="control-input"
              value={pricingMode}
              onChange={(event) => {
                const value = event.currentTarget.value;
                if (value === "user_declared" || value === "none_local") {
                  setPricingMode(value);
                }
              }}
              data-testid="cloud-provider-profile-form-select-item-l1059"
            >
              <option value="user_declared">
                {t("ui.components.CloudProviderProfileForm.tarifs_declares_usd_1m_jeton_9c45fb")}
              </option>
              <option value="none_local" disabled={placementClass !== "self_hosted_private"}>
                {t(
                  "ui.components.CloudProviderProfileForm.sans_tarif_fournisseur_auto__b5925a",
                )}{" "}
              </option>
            </select>
          </label>
          <label>
            {t("overview.concurrentRunsTitle")}{" "}
            <input
              ref={maxInflightRef}
              className="control-input"
              type="number"
              min={1}
              max={50}
              step={1}
              value={maxInflightInput}
              aria-invalid={fieldErrors.maxInflight ? true : undefined}
              onChange={(event) => {
                setMaxInflightInput(event.currentTarget.value);
              }}
              data-testid="cloud-provider-profile-form-input-concurrent-runs-title"
            />
          </label>
          {!isRemoteWebSession ? (
            <>
              <label>
                {t("ui.components.CloudProviderProfileForm.certificat_d_autorite_privee_cacb88")}{" "}
                <input
                  className="control-input mono"
                  type="text"
                  autoComplete="off"
                  placeholder="/etc/ssl/certs/internal-ca.pem"
                  value={caCertFile}
                  onChange={(event) => {
                    setCaCertFile(event.currentTarget.value);
                  }}
                  data-testid="cloud-provider-profile-form-input-certificat-d-autorite-privee"
                />
              </label>
              <label>
                {t("ui.components.CloudProviderProfileForm.certificat_client_tls_mutuel_0c29c2")}{" "}
                <input
                  className="control-input mono"
                  type="text"
                  autoComplete="off"
                  placeholder="/etc/ssl/certs/client.pem"
                  value={clientCertFile}
                  onChange={(event) => {
                    setClientCertFile(event.currentTarget.value);
                  }}
                  data-testid="cloud-provider-profile-form-input-certificat-client-tls-mutuel"
                />
              </label>
              <label>
                {t("ui.components.CloudProviderProfileForm.cle_privee_client_tls_mutuel_79c9b5")}{" "}
                <input
                  className="control-input mono"
                  type="text"
                  autoComplete="off"
                  placeholder="/etc/ssl/private/client.key"
                  value={clientKeyFile}
                  onChange={(event) => {
                    setClientKeyFile(event.currentTarget.value);
                  }}
                  data-testid="cloud-provider-profile-form-input-cle-privee-client-tls-mutuel"
                />
              </label>
            </>
          ) : null}
          <label>
            {t("ui.components.CloudProviderProfileForm.en_tetes_http_personnalises__5cf5ac")}{" "}
            <textarea
              className="control-input mono"
              rows={2}
              placeholder={"HTTP-Referer: https://app.example\nX-Title: Unleash"}
              value={extraHeadersText}
              onChange={(event) => {
                setExtraHeadersText(event.currentTarget.value);
              }}
              data-testid="cloud-provider-profile-form-input-en-tetes-http-personnalises"
            />
          </label>
        </fieldset>
      </details>
      <p className="provider-create-note">
        {requiresSecret
          ? transport.completeNativeSecretImport
            ? t("ui.components.CloudProviderProfileForm.votre_cle_api_sera_demandee__22b5a9")
            : t("ui.components.CloudProviderProfileForm.en_mode_web_securise_les_cle_5dd781")
          : t("ui.components.CloudProviderProfileForm.profil_auto_heberge_prive_sa_b429df")}
      </p>
      <ProfileCreationFeedback
        creation={creation}
        submitLabel={submitLabel}
        disabled={requiresSecret && transport.completeNativeSecretImport === undefined}
      />
    </form>
  );
}
