// SPDX-License-Identifier: Apache-2.0

import type { ProviderDataLocality, ProviderPlacementClass } from "../../ipc/providerProfileViews";
import type { SovereigntyTier } from "./PlacementBadge";
import { t } from "../../i18n";

export type ModelCapability = "tools" | "vision" | "reasoning";

export type ProviderFamily = "local" | "self_hosted" | "cloud";

export type ModelPresetEntry = {
  readonly id: string;
  readonly label?: string;
  readonly capabilities: readonly ModelCapability[];
  readonly inputUsdPerMillion?: number;
  readonly outputUsdPerMillion?: number;
};

export type ProviderWizardPreset = {
  readonly presetId: string;
  readonly providerKind: string;
  readonly name: string;
  readonly subtitle: string;
  readonly family: ProviderFamily;
  readonly dialect: string;
  readonly defaultEndpoint: string;
  readonly defaultPlacement: ProviderPlacementClass;
  readonly defaultLocality: ProviderDataLocality;
  readonly defaultAuth: "none" | "secret_ref";
  readonly defaultMaxInflight: number;
  readonly supportsSelfHosted: boolean;
  readonly supportsInventoryProbe: boolean;
  readonly enterpriseOnly?: boolean;
  readonly models: readonly ModelPresetEntry[];
};

export const PROVIDER_WIZARD_PRESETS: readonly [ProviderWizardPreset, ...ProviderWizardPreset[]] = [
  // Local (100 % sur votre machine)
  {
    presetId: "ollama",
    providerKind: "ollama",
    name: "Ollama",
    get subtitle() {
      return t("ui.components.ui.modelCatalog.execution_locale_rapide_sur__aa3138");
    },
    family: "local",
    dialect: "ollama_chat",
    defaultEndpoint: "http://127.0.0.1:11434",
    defaultPlacement: "local_loopback",
    defaultLocality: "local_only",
    defaultAuth: "none",
    defaultMaxInflight: 2,
    supportsSelfHosted: false,
    supportsInventoryProbe: true,
    models: [
      { id: "qwen3:8b", capabilities: ["tools", "reasoning"] },
      { id: "llama3.3:latest", capabilities: ["tools"] },
      { id: "deepseek-r1:8b", capabilities: ["reasoning"] },
      { id: "gemma3:12b", capabilities: ["vision"] },
    ],
  },
  {
    presetId: "lmstudio",
    providerKind: "lmstudio",
    name: "LM Studio",
    get subtitle() {
      return t("ui.components.ui.modelCatalog.lmstudio_subtitle");
    },
    family: "local",
    dialect: "openai_chat_completions",
    defaultEndpoint: "http://127.0.0.1:1234/v1",
    defaultPlacement: "local_loopback",
    defaultLocality: "local_only",
    defaultAuth: "none",
    defaultMaxInflight: 2,
    supportsSelfHosted: false,
    supportsInventoryProbe: true,
    models: [
      { id: "qwen3-8b-instruct", capabilities: ["tools"] },
      { id: "gemma-3-12b-it", capabilities: ["vision"] },
      { id: "deepseek-r1-distill-qwen-14b", capabilities: ["reasoning"] },
    ],
  },
  {
    presetId: "llama_cpp",
    providerKind: "llama_cpp",
    name: "llama.cpp",
    get subtitle() {
      return t("ui.components.ui.modelCatalog.serveur_leger_gguf_haute_per_fcdc41");
    },
    family: "local",
    dialect: "openai_chat_completions",
    defaultEndpoint: "http://127.0.0.1:8080/v1",
    defaultPlacement: "local_loopback",
    defaultLocality: "local_only",
    defaultAuth: "none",
    defaultMaxInflight: 2,
    supportsSelfHosted: false,
    supportsInventoryProbe: true,
    models: [
      { id: "qwen3-8b-q4_k_m.gguf", capabilities: ["tools"] },
      { id: "deepseek-r1-8b-q4_k_m.gguf", capabilities: ["reasoning"] },
    ],
  },
  {
    presetId: "mlx",
    providerKind: "mlx",
    name: "MLX (Apple Silicon)",
    get subtitle() {
      return t("ui.components.ui.modelCatalog.inference_optimisee_sur_puce_835155");
    },
    family: "local",
    dialect: "openai_chat_completions",
    defaultEndpoint: "http://127.0.0.1:8080/v1",
    defaultPlacement: "local_loopback",
    defaultLocality: "local_only",
    defaultAuth: "none",
    defaultMaxInflight: 2,
    supportsSelfHosted: false,
    supportsInventoryProbe: true,
    models: [
      { id: "mlx-community/Qwen3-8B-4bit", capabilities: ["tools", "reasoning"] },
      { id: "mlx-community/gemma-3-12b-it-4bit", capabilities: ["vision"] },
    ],
  },
  // Auto-hébergé privé (LAN / VPC / Serveur interne)
  {
    presetId: "vllm",
    providerKind: "vllm",
    name: "vLLM",
    get subtitle() {
      return t("ui.components.ui.modelCatalog.serveur_gpu_d_entreprise_a_h_f7a573");
    },
    family: "self_hosted",
    dialect: "openai_chat_completions",
    defaultEndpoint: "https://vllm.internal/v1",
    defaultPlacement: "self_hosted_private",
    defaultLocality: "approved_remote",
    defaultAuth: "none",
    defaultMaxInflight: 4,
    supportsSelfHosted: true,
    supportsInventoryProbe: true,
    models: [
      { id: "Qwen/Qwen3-32B", capabilities: ["tools", "reasoning"] },
      { id: "meta-llama/Llama-3.3-70B-Instruct", capabilities: ["tools"] },
    ],
  },
  {
    presetId: "sglang",
    providerKind: "sglang",
    name: "SGLang",
    get subtitle() {
      return t("ui.components.ui.modelCatalog.moteur_d_inference_structure_8fe5c1");
    },
    family: "self_hosted",
    dialect: "openai_chat_completions",
    defaultEndpoint: "https://sglang.internal/v1",
    defaultPlacement: "self_hosted_private",
    defaultLocality: "approved_remote",
    defaultAuth: "none",
    defaultMaxInflight: 4,
    supportsSelfHosted: true,
    supportsInventoryProbe: true,
    models: [{ id: "Qwen/Qwen3-32B", capabilities: ["tools", "reasoning"] }],
  },
  {
    presetId: "tgi",
    providerKind: "tgi",
    name: "Hugging Face TGI",
    get subtitle() {
      return t("ui.components.ui.modelCatalog.tgi_subtitle");
    },
    family: "self_hosted",
    dialect: "openai_chat_completions",
    defaultEndpoint: "https://tgi.internal/v1",
    defaultPlacement: "self_hosted_private",
    defaultLocality: "approved_remote",
    defaultAuth: "none",
    defaultMaxInflight: 4,
    supportsSelfHosted: true,
    supportsInventoryProbe: true,
    models: [{ id: "tgi", capabilities: ["tools"] }],
  },
  {
    presetId: "litellm",
    providerKind: "litellm",
    name: "LiteLLM Proxy",
    get subtitle() {
      return t("ui.components.ui.modelCatalog.passerelle_unifiee_interne_m_d22778");
    },
    family: "self_hosted",
    dialect: "openai_chat_completions",
    defaultEndpoint: "https://litellm.internal/v1",
    defaultPlacement: "self_hosted_private",
    defaultLocality: "approved_remote",
    defaultAuth: "none",
    defaultMaxInflight: 4,
    supportsSelfHosted: true,
    supportsInventoryProbe: true,
    models: [
      { id: "gemini-3.5-flash-lite", capabilities: ["tools", "vision"] },
      { id: "qwen3-32b", capabilities: ["tools", "reasoning"] },
    ],
  },
  {
    presetId: "openai_compatible",
    providerKind: "openai_compatible",
    name: "Passerelle compatible OpenAI",
    get subtitle() {
      return t("ui.components.ui.modelCatalog.serveur_interne_ou_proxy_pri_9f7938");
    },
    family: "self_hosted",
    dialect: "openai_chat_completions",
    defaultEndpoint: "https://llm.internal/v1",
    defaultPlacement: "self_hosted_private",
    defaultLocality: "approved_remote",
    defaultAuth: "none",
    defaultMaxInflight: 2,
    supportsSelfHosted: true,
    supportsInventoryProbe: true,
    models: [{ id: "qwen3-32b", capabilities: ["tools"] }],
  },
  {
    presetId: "aifm_relay",
    providerKind: "aifm_relay",
    name: "Relais d’entreprise managé",
    get subtitle() {
      return t("ui.components.ui.modelCatalog.relais_interne_sans_cle_cote_814c9c");
    },
    family: "self_hosted",
    dialect: "openai_chat_completions",
    defaultEndpoint: "https://relay.internal/v1",
    defaultPlacement: "self_hosted_private",
    defaultLocality: "approved_remote",
    defaultAuth: "none",
    defaultMaxInflight: 2,
    supportsSelfHosted: true,
    supportsInventoryProbe: true,
    enterpriseOnly: true,
    // Métadonnées d'enrichissement uniquement — le catalogue actif provient de GET /api/v1/models (UX-26).
    models: [
      { id: "astra-6.3", label: "Astra 6.3", capabilities: ["tools", "reasoning", "vision"] },
    ],
  },
  // Cloud (API externe chiffrée)
  {
    presetId: "gemini",
    providerKind: "google_gemini",
    name: "Google Gemini",
    get subtitle() {
      return t("ui.components.ui.modelCatalog.modeles_neon_carbon_gemini_2_f74ceb");
    },
    family: "cloud",
    dialect: "google_gemini_native",
    defaultEndpoint: "https://generativelanguage.googleapis.com",
    defaultPlacement: "external_cloud",
    defaultLocality: "approved_remote",
    defaultAuth: "secret_ref",
    defaultMaxInflight: 4,
    supportsSelfHosted: false,
    supportsInventoryProbe: true,
    models: [
      {
        id: "gemini-neon",
        capabilities: ["tools", "vision", "reasoning"],
        inputUsdPerMillion: 1.25,
        outputUsdPerMillion: 5.0,
      },
      {
        id: "gemini-carbon",
        capabilities: ["tools", "vision", "reasoning"],
        inputUsdPerMillion: 2.5,
        outputUsdPerMillion: 10.0,
      },
      {
        id: "gemini-3.5-flash-lite",
        capabilities: ["tools", "vision"],
        inputUsdPerMillion: 0.3,
        outputUsdPerMillion: 2.5,
      },
      {
        id: "gemini-3-pro-preview",
        capabilities: ["tools", "vision", "reasoning"],
        inputUsdPerMillion: 2.0,
        outputUsdPerMillion: 12.0,
      },
      {
        id: "gemini-3-flash-preview",
        capabilities: ["tools", "vision"],
        inputUsdPerMillion: 0.3,
        outputUsdPerMillion: 1.2,
      },
    ],
  },
  {
    presetId: "openai",
    providerKind: "openai",
    name: "OpenAI",
    get subtitle() {
      return t("ui.components.ui.modelCatalog.familles_gpt_6_gpt_5_via_api_488b11");
    },
    family: "cloud",
    dialect: "openai_responses",
    defaultEndpoint: "https://api.openai.com/v1",
    defaultPlacement: "external_cloud",
    defaultLocality: "approved_remote",
    defaultAuth: "secret_ref",
    defaultMaxInflight: 4,
    supportsSelfHosted: false,
    supportsInventoryProbe: true,
    models: [
      {
        id: "gpt-6.1-sol",
        capabilities: ["tools", "vision", "reasoning"],
        inputUsdPerMillion: 2.5,
        outputUsdPerMillion: 10.0,
      },
      {
        id: "gpt-6-luna",
        capabilities: ["tools", "vision"],
        inputUsdPerMillion: 0.1,
        outputUsdPerMillion: 0.5,
      },
      {
        id: "gpt-5.4",
        capabilities: ["tools", "vision", "reasoning"],
        inputUsdPerMillion: 2.0,
        outputUsdPerMillion: 8.0,
      },
      {
        id: "gpt-5-mini",
        capabilities: ["tools", "vision"],
        inputUsdPerMillion: 0.25,
        outputUsdPerMillion: 1.0,
      },
    ],
  },
  {
    presetId: "anthropic",
    providerKind: "anthropic",
    name: "Anthropic",
    get subtitle() {
      return t("ui.components.ui.modelCatalog.anthropic_subtitle");
    },
    family: "cloud",
    dialect: "anthropic_messages",
    defaultEndpoint: "https://api.anthropic.com/v1",
    defaultPlacement: "external_cloud",
    defaultLocality: "approved_remote",
    defaultAuth: "secret_ref",
    defaultMaxInflight: 4,
    supportsSelfHosted: false,
    supportsInventoryProbe: false,
    models: [
      {
        id: "claude-fable-5-2",
        capabilities: ["tools", "vision", "reasoning"],
        inputUsdPerMillion: 5.0,
        outputUsdPerMillion: 25.0,
      },
      {
        id: "claude-sonnet-5-0",
        capabilities: ["tools", "vision", "reasoning"],
        inputUsdPerMillion: 3.0,
        outputUsdPerMillion: 15.0,
      },
      {
        id: "claude-haiku-5-5",
        capabilities: ["tools", "vision"],
        inputUsdPerMillion: 0.8,
        outputUsdPerMillion: 4.0,
      },
    ],
  },
  {
    presetId: "openrouter",
    providerKind: "openrouter",
    name: "OpenRouter",
    get subtitle() {
      return t("ui.components.ui.modelCatalog.catalogue_multi_modeles_unif_86c200");
    },
    family: "cloud",
    dialect: "openai_chat_completions",
    defaultEndpoint: "https://openrouter.ai/api/v1",
    defaultPlacement: "external_cloud",
    defaultLocality: "approved_remote",
    defaultAuth: "secret_ref",
    defaultMaxInflight: 4,
    supportsSelfHosted: false,
    supportsInventoryProbe: true,
    models: [
      {
        id: "openrouter/free",
        capabilities: ["tools", "reasoning"],
        inputUsdPerMillion: 0,
        outputUsdPerMillion: 0,
      },
      {
        id: "meta-llama/llama-3.3-70b-instruct:free",
        capabilities: ["tools", "reasoning"],
        inputUsdPerMillion: 0,
        outputUsdPerMillion: 0,
      },
      {
        id: "google/gemma-3-27b-it:free",
        capabilities: ["tools", "vision"],
        inputUsdPerMillion: 0,
        outputUsdPerMillion: 0,
      },
      {
        id: "qwen/qwen3-coder:free",
        capabilities: ["tools", "reasoning"],
        inputUsdPerMillion: 0,
        outputUsdPerMillion: 0,
      },
      {
        id: "google/gemini-3.5-flash-lite",
        capabilities: ["tools", "vision"],
        inputUsdPerMillion: 0.3,
        outputUsdPerMillion: 2.5,
      },
      {
        id: "anthropic/claude-sonnet-5",
        capabilities: ["tools", "vision", "reasoning"],
        inputUsdPerMillion: 3.0,
        outputUsdPerMillion: 15.0,
      },
    ],
  },
  {
    presetId: "mistral",
    providerKind: "mistral",
    name: "Mistral AI",
    get subtitle() {
      return t("ui.components.ui.modelCatalog.modeles_europeens_mistral_de_7f3c35");
    },
    family: "cloud",
    dialect: "openai_chat_completions",
    defaultEndpoint: "https://api.mistral.ai/v1",
    defaultPlacement: "external_cloud",
    defaultLocality: "approved_remote",
    defaultAuth: "secret_ref",
    defaultMaxInflight: 4,
    supportsSelfHosted: false,
    supportsInventoryProbe: true,
    models: [
      {
        id: "mistral-large-latest",
        capabilities: ["tools", "reasoning"],
        inputUsdPerMillion: 2.0,
        outputUsdPerMillion: 6.0,
      },
      {
        id: "devstral-medium-latest",
        capabilities: ["tools"],
        inputUsdPerMillion: 0.4,
        outputUsdPerMillion: 2.0,
      },
      {
        id: "mistral-small-latest",
        capabilities: ["tools", "vision"],
        inputUsdPerMillion: 0.1,
        outputUsdPerMillion: 0.3,
      },
    ],
  },
  {
    presetId: "xai",
    providerKind: "xai",
    name: "xAI (Grok)",
    get subtitle() {
      return t("ui.components.ui.modelCatalog.modeles_xai_grok_a34202");
    },
    family: "cloud",
    dialect: "openai_chat_completions",
    defaultEndpoint: "https://api.x.ai/v1",
    defaultPlacement: "external_cloud",
    defaultLocality: "approved_remote",
    defaultAuth: "secret_ref",
    defaultMaxInflight: 4,
    supportsSelfHosted: false,
    supportsInventoryProbe: true,
    models: [
      {
        id: "grok-4.20-non-reasoning",
        capabilities: ["tools", "vision"],
        inputUsdPerMillion: 1.25,
        outputUsdPerMillion: 2.5,
      },
      {
        id: "grok-4.3",
        capabilities: ["tools", "vision", "reasoning"],
        inputUsdPerMillion: 1.25,
        outputUsdPerMillion: 2.5,
      },
      {
        id: "grok-4.5",
        capabilities: ["tools", "vision", "reasoning"],
        inputUsdPerMillion: 2.0,
        outputUsdPerMillion: 6.0,
      },
      {
        id: "grok-4.6",
        capabilities: ["tools", "vision", "reasoning"],
        inputUsdPerMillion: 2.0,
        outputUsdPerMillion: 6.0,
      },
      {
        id: "grok-4.7",
        capabilities: ["tools", "vision", "reasoning"],
        inputUsdPerMillion: 2.0,
        outputUsdPerMillion: 6.0,
      },
    ],
  },
];

export const CAPABILITY_LABELS: Readonly<Record<ModelCapability, string>> = {
  get tools() {
    return t("ui.components.ui.modelCatalog.outils_e1fe47");
  },
  vision: "Vision",
  get reasoning() {
    return t("ui.components.ui.modelCatalog.raisonnement");
  },
};

export const SOVEREIGNTY_LABELS: Readonly<Record<SovereigntyTier, string>> = {
  get local() {
    return t("ui.components.ui.modelCatalog.local_dc99d5");
  },
  get self_hosted() {
    return t("ui.components.ui.modelCatalog.auto_heberge_868c44");
  },
  cloud: "Cloud",
};

const STRICT_KEBAB_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HASHED_SLUG_SUFFIX_RE = /-h[0-9a-f]{8}$/;

function fnv1aHex32(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function modelOptionSlug(id: string): string {
  const trimmed = id.trim();
  if (STRICT_KEBAB_SLUG_RE.test(trimmed) && !HASHED_SLUG_SUFFIX_RE.test(trimmed)) {
    return trimmed;
  }
  const base = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const digest = fnv1aHex32(trimmed);
  return base.length > 0 ? `${base}-h${digest}` : `model-h${digest}`;
}

export function inferModelCapabilities(
  modelId: string,
  declaredCapabilities?: readonly string[],
): readonly ModelCapability[] {
  const found = new Set<ModelCapability>();
  const lower = modelId.toLowerCase();

  for (const preset of PROVIDER_WIZARD_PRESETS) {
    const match = preset.models.find((m) => m.id.toLowerCase() === lower);
    if (match) {
      for (const cap of match.capabilities) found.add(cap);
    }
  }

  for (const raw of declaredCapabilities ?? []) {
    const c = raw.toLowerCase();
    if (c.includes("tool") || c.includes("function")) found.add("tools");
    if (c.includes("vision") || c.includes("image") || c.includes("multimodal"))
      found.add("vision");
    if (c.includes("reason") || c.includes("think")) found.add("reasoning");
  }

  if (found.size === 0) {
    if (/(?:astra|r1|o1|o3|o4|reason|think|pro|sol|fable|sonnet|neon|carbon|qwen3)/i.test(lower)) {
      found.add("reasoning");
    }
    if (/(?:astra|vision|vl\b|gemma|gemini|claude|gpt-5|gpt-6|pixtral|llava)/i.test(lower)) {
      found.add("vision");
    }
    if (
      /(?:astra|qwen|llama|mistral|devstral|gpt|claude|gemini|grok|coder|instruct)/i.test(lower)
    ) {
      found.add("tools");
    }
    if (/grok-4\.(?:3|5|6|7)/i.test(lower)) {
      found.add("reasoning");
    }
    if (/grok-/i.test(lower)) {
      found.add("vision");
    }
  }

  return [...found];
}

export function estimateModelUsdPerMillion(
  modelId: string,
  tier: SovereigntyTier,
): { readonly input: number; readonly output: number; readonly estimated: boolean } {
  if (tier === "local" || tier === "self_hosted") {
    return { input: 0, output: 0, estimated: false };
  }
  const lower = modelId.toLowerCase();
  for (const preset of PROVIDER_WIZARD_PRESETS) {
    const match = preset.models.find((m) => m.id.toLowerCase() === lower);
    if (
      match &&
      match.inputUsdPerMillion !== undefined &&
      match.outputUsdPerMillion !== undefined
    ) {
      return {
        input: match.inputUsdPerMillion,
        output: match.outputUsdPerMillion,
        estimated: true,
      };
    }
  }
  if (/gpt-6-luna/i.test(lower)) {
    return { input: 0.1, output: 0.5, estimated: true };
  }
  if (/claude-haiku/i.test(lower)) {
    return { input: 0.8, output: 4.0, estimated: true };
  }
  if (/mini|lite|flash|haiku|small/i.test(lower)) {
    return { input: 0.3, output: 1.2, estimated: true };
  }
  return { input: 2.0, output: 8.0, estimated: true };
}

export function findPresetByIdOrKind(idOrKind: string): ProviderWizardPreset | undefined {
  return PROVIDER_WIZARD_PRESETS.find(
    (p) => p.presetId === idOrKind || p.providerKind === idOrKind,
  );
}
