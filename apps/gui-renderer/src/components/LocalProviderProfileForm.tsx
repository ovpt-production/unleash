// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useId, useState, type SubmitEvent } from "react";
import { ExternalLink, ShieldCheck } from "lucide-react";
import {
  isEnterprisePolicyLocked,
  isK8sManagedWorkspace,
  resolveAiGuardProvidersUrl,
} from "../ipc/enterpriseCatalog";
import type { ProviderProfileRow } from "../ipc/providerProfileViews";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiCommandInput, TransportAdapter } from "../ipc/types";
import { SmartField } from "./SmartField";
import {
  DEFAULT_PROVIDER_LIMITS,
  ProfileCreationFeedback,
  isEndpointWithoutCredentials,
  useProfileCreation,
} from "./profileCreation";
import { newUuid } from "../ipc/uuid";
import { t, useI18n } from "../i18n";

type LocalProvider = {
  readonly kind: string;
  readonly name: string;
  readonly dialect: string;
  readonly endpoint: string;
  readonly explicitPlacement: boolean;
  readonly suggestedModels: readonly string[];
};

const providers: readonly LocalProvider[] = [
  {
    kind: "ollama",
    name: "Ollama",
    dialect: "ollama_chat",
    endpoint: "http://127.0.0.1:11434",
    explicitPlacement: false,
    suggestedModels: ["qwen3:8b", "llama3.3:latest", "deepseek-r1:8b"],
  },
  {
    kind: "lmstudio",
    name: "LM Studio",
    dialect: "openai_chat_completions",
    endpoint: "http://127.0.0.1:1234/v1",
    explicitPlacement: false,
    suggestedModels: ["qwen3-8b-instruct", "gemma-3-12b-it"],
  },
  {
    kind: "llama_cpp",
    name: "llama.cpp",
    dialect: "openai_chat_completions",
    endpoint: "http://127.0.0.1:8080/v1",
    explicitPlacement: false,
    suggestedModels: ["qwen3-8b-q4_k_m.gguf"],
  },
  {
    kind: "mlx",
    name: "MLX (Apple Silicon)",
    dialect: "openai_chat_completions",
    endpoint: "http://127.0.0.1:8080/v1",
    explicitPlacement: true,
    suggestedModels: ["mlx-community/Qwen3-8B-4bit", "mlx-community/gemma-3-12b-it-4bit"],
  },
  {
    kind: "vllm",
    name: "vLLM (local)",
    dialect: "openai_chat_completions",
    endpoint: "http://127.0.0.1:8000/v1",
    explicitPlacement: true,
    suggestedModels: ["Qwen/Qwen3-32B"],
  },
  {
    kind: "sglang",
    name: "SGLang (local)",
    dialect: "openai_chat_completions",
    endpoint: "http://127.0.0.1:30000/v1",
    explicitPlacement: true,
    suggestedModels: ["Qwen/Qwen3-32B"],
  },
  {
    kind: "ramalama",
    name: "RamaLama",
    dialect: "openai_chat_completions",
    endpoint: "http://127.0.0.1:8080/v1",
    explicitPlacement: true,
    suggestedModels: ["qwen3:8b"],
  },
  {
    kind: "localai",
    name: "LocalAI",
    dialect: "openai_chat_completions",
    endpoint: "http://127.0.0.1:8080/v1",
    explicitPlacement: true,
    suggestedModels: ["qwen3-8b"],
  },
  {
    kind: "jan",
    name: "Jan",
    dialect: "openai_chat_completions",
    endpoint: "http://127.0.0.1:1337/v1",
    explicitPlacement: true,
    suggestedModels: ["qwen3-8b"],
  },
];

const INITIAL_LOCAL_PROVIDER: LocalProvider = providers[0] as LocalProvider;

type LocalProviderDraft = {
  readonly providerKind: string;
  readonly endpoint: string;
  readonly model: string;
  readonly maxInflightInput: string;
};

function localDraftStorageKey(scope: string | null): string {
  return `unleash:local-provider-draft:${scope ?? "personal"}`;
}

function readLocalProviderDraft(scope: string | null): LocalProviderDraft | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(localDraftStorageKey(scope));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.providerKind !== "string" ||
      typeof rec.endpoint !== "string" ||
      typeof rec.model !== "string" ||
      typeof rec.maxInflightInput !== "string"
    ) {
      return null;
    }
    if (!providers.some((entry) => entry.kind === rec.providerKind)) {
      return null;
    }
    return {
      providerKind: rec.providerKind,
      endpoint: rec.endpoint,
      model: rec.model,
      maxInflightInput: rec.maxInflightInput,
    };
  } catch {
    return null;
  }
}

function writeLocalProviderDraft(scope: string | null, draft: LocalProviderDraft): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(localDraftStorageKey(scope), JSON.stringify(draft));
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export function clearLocalProviderDraft(scope: string | null): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(localDraftStorageKey(scope));
  } catch {
    // Ignore storage restrictions.
  }
}

export function LocalProviderProfileForm(props: {
  transport: TransportAdapter;
  scope: string | null;
  onSaved: () => void;
  profiles?: readonly ProviderProfileRow[];
}) {
  useI18n();
  return <LocalProviderProfileFormSession key={props.scope ?? "personal"} {...props} />;
}

function LocalProviderProfileFormSession({
  transport,
  scope,
  onSaved,
  profiles = [],
}: {
  transport: TransportAdapter;
  scope: string | null;
  onSaved: () => void;
  profiles?: readonly ProviderProfileRow[];
}) {
  useI18n();
  const id = useId();
  const runtime = useRuntimeContext();
  const isRemoteWebSession =
    runtime.runtimeMode === "web" || runtime.remoteSession?.remote_mode === true;
  const k8sOrEnterpriseLocked =
    isEnterprisePolicyLocked(runtime.remoteSession) ||
    isK8sManagedWorkspace(runtime.remoteSession) ||
    runtime.persistentWorkspace !== null;
  const aiGuardProvidersUrl = resolveAiGuardProvidersUrl(runtime.remoteSession);
  const [initialDraft] = useState<LocalProviderDraft | null>(() => readLocalProviderDraft(scope));
  const [provider, setProvider] = useState<LocalProvider>(
    () =>
      (initialDraft
        ? providers.find((entry) => entry.kind === initialDraft.providerKind)
        : undefined) ?? INITIAL_LOCAL_PROVIDER,
  );
  const [endpoint, setEndpoint] = useState<string>(
    () => initialDraft?.endpoint ?? INITIAL_LOCAL_PROVIDER.endpoint,
  );
  const [model, setModel] = useState<string>(() => initialDraft?.model ?? "");
  const [maxInflightInput, setMaxInflightInput] = useState<string>(
    () => initialDraft?.maxInflightInput ?? "1",
  );
  const handleSaved = useCallback(() => {
    clearLocalProviderDraft(scope);
    onSaved();
  }, [onSaved, scope]);
  const creation = useProfileCreation(transport, handleSaved);
  const { submission, setSubmission, perform, send } = creation;

  useEffect(() => {
    if (k8sOrEnterpriseLocked || submission.state === "saved") return;
    writeLocalProviderDraft(scope, {
      providerKind: provider.kind,
      endpoint,
      model,
      maxInflightInput,
    });
  }, [
    endpoint,
    k8sOrEnterpriseLocked,
    maxInflightInput,
    model,
    provider.kind,
    scope,
    submission.state,
  ]);

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submission.state !== "editing") {
      return;
    }
    const maxInflight = Number(maxInflightInput);
    if (!Number.isSafeInteger(maxInflight) || maxInflight < 1 || maxInflight > 50) {
      setSubmission({
        state: "editing",
        error: t("ui.components.CloudProviderProfileForm.le_nombre_d_executions_simul_f6ce49"),
      });
      return;
    }
    if (!model.trim() || !isEndpointWithoutCredentials(endpoint.trim())) {
      setSubmission({
        state: "editing",
        error: t("ui.components.LocalProviderProfileForm.renseignez_un_modele_et_une__18fc8d"),
      });
      return;
    }
    const payload: Record<string, unknown> = {
      provider_kind: provider.kind,
      dialect: { kind: provider.dialect, version: 1 },
      endpoint: endpoint.trim(),
      model: model.trim(),
      locality: "local_only",
      server_management: "user_managed",
      auth: { kind: "none" },
      limits: { ...DEFAULT_PROVIDER_LIMITS, max_inflight: maxInflight },
      declared_capabilities: [],
      pricing: { kind: "none_local" },
    };
    if (provider.explicitPlacement) {
      payload.placement_class = "local_loopback";
    }
    const request: GuiCommandInput = {
      command_id: newUuid(),
      aggregate_id: newUuid(),
      project_id: scope,
      expected_revision: 0,
      payload,
    };
    perform(() => send(request));
  }

  const registeredForProvider = new Set(
    profiles
      .filter((profile) => profile.provider === provider.kind)
      .map((profile) => profile.model),
  );
  const modelOptions = [
    ...[...registeredForProvider].map((name) => ({
      value: name,
      label: name,
      description: t("ui.components.LocalProviderProfileForm.nom_utilise_dans_un_profil_e_e7a94a"),
    })),
    ...provider.suggestedModels
      .filter((name) => !registeredForProvider.has(name))
      .map((name) => ({
        value: name,
        label: name,
        description: t(
          "ui.components.LocalProviderProfileForm.exemple_suggere_identifiant__e2d00e",
        ),
      })),
  ];

  if (k8sOrEnterpriseLocked) {
    return (
      <section
        className="panel-card space-panel space-stack"
        aria-labelledby={`${id}-title`}
        data-testid="local-provider-k8s-blocked"
      >
        <div className="panel-header">
          <div className="ui-remote-card-head">
            <ShieldCheck size={18} strokeWidth={1.85} aria-hidden="true" />
            <h3 id={`${id}-title`} className="panel-title">
              {t("ui.components.CloudProviderProfileForm.fournisseurs_gouvernes_par_v_a108ab")}{" "}
            </h3>
          </div>
          <span
            className="badge badge-success"
            data-testid="local-provider-profile-form-badge-environnement-confine"
          >
            {t("ui.components.LocalProviderProfileForm.environnement_confine_88c7c9")}
          </span>
        </div>
        <p className="space-subtitle">
          {t("ui.components.LocalProviderProfileForm.les_serveurs_locaux_sur_bouc_92598b")}{" "}
        </p>
        {aiGuardProvidersUrl ? (
          <div className="space-actions">
            <a
              href={aiGuardProvidersUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="control-button control-button-primary"
              data-testid="local-provider-profile-form-link-item-l327"
            >
              <span>
                {t("ui.components.LocalProviderProfileForm.ouvrir_ai_guard_fournisseurs_331968")}
              </span>
              <ExternalLink size={14} strokeWidth={1.85} aria-hidden="true" />
            </a>
          </div>
        ) : null}
      </section>
    );
  }

  return (
    <form
      className="provider-create"
      aria-labelledby={`${id}-title`}
      onSubmit={submit}
      data-testid="local-provider-profile-form-form-item-l345"
    >
      <h3 id={`${id}-title`}>
        {t("ui.components.LocalProviderProfileForm.nouveau_profil_local_f774a5")}
      </h3>
      <fieldset className="provider-create-fields" disabled={submission.state !== "editing"}>
        <label>
          {t("ui.components.CloudProviderProfileForm.fournisseur_97d91d")}{" "}
          <select
            className="control-input"
            value={provider.kind}
            onChange={(event) => {
              const next = providers.find(({ kind }) => kind === event.currentTarget.value);
              if (next) {
                setEndpoint((previous) =>
                  previous === provider.endpoint ? next.endpoint : previous,
                );
                setProvider(next);
              }
            }}
            data-testid="local-provider-profile-form-select-item-l352"
          >
            {providers.map(({ kind, name }) => (
              <option key={kind} value={kind}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("ui.components.LocalProviderProfileForm.adresse_du_serveur_de7906")}{" "}
          <input
            className="control-input"
            type="url"
            autoComplete="off"
            aria-describedby={`${id}-hint`}
            value={endpoint}
            required
            onChange={(event) => {
              setEndpoint(event.currentTarget.value);
            }}
            data-testid="local-provider-profile-form-input-adresse-du-serveur"
          />
        </label>
        <SmartField
          label={t("ui.components.CloudProviderProfileForm.modele_985317")}
          value={model}
          placeholder={t("ui.components.LocalProviderProfileForm.nom_du_modele_installe_fbc09f")}
          options={modelOptions}
          allowCustomValue
          required
          disabled={submission.state !== "editing"}
          onValueChange={setModel}
          testId="local-provider-profile-form-field-modele"
        />
        <label>
          {t("overview.concurrentRunsTitle")}{" "}
          <input
            className="control-input"
            type="number"
            min={1}
            max={50}
            step={1}
            value={maxInflightInput}
            onChange={(event) => {
              setMaxInflightInput(event.currentTarget.value);
            }}
            data-testid="local-provider-profile-form-input-concurrent-runs-title"
          />
        </label>
      </fieldset>
      <p className="provider-create-note" id={`${id}-hint`}>
        {isRemoteWebSession
          ? provider.kind === "ollama"
            ? t("ui.components.LocalProviderProfileForm.indiquez_l_adresse_locale_ac_943c8f")
            : t("ui.components.LocalProviderProfileForm.indiquez_l_adresse_locale_ac_bea35e")
          : provider.kind === "ollama"
            ? t("ui.components.LocalProviderProfileForm.indiquez_l_adresse_locale_su_3620e1")
            : t("ui.components.LocalProviderProfileForm.indiquez_l_adresse_locale_su_f13fef")}
      </p>
      <ProfileCreationFeedback creation={creation} />
    </form>
  );
}
