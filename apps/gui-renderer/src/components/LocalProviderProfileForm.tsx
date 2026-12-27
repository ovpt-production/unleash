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
        error: "Le nombre d’exécutions simultanées doit être un entier entre 1 et 50.",
      });
      return;
    }
    if (!model.trim() || !isEndpointWithoutCredentials(endpoint.trim())) {
      setSubmission({
        state: "editing",
        error: "Renseignez un modèle et une adresse HTTP ou HTTPS sans identifiants ni paramètres.",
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
      description: "Nom utilisé dans un profil enregistré",
    })),
    ...provider.suggestedModels
      .filter((name) => !registeredForProvider.has(name))
      .map((name) => ({
        value: name,
        label: name,
        description: "Exemple suggéré (identifiant libre)",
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
              Fournisseurs gouvernés par votre entreprise (AI-Guard)
            </h3>
          </div>
          <span className="badge badge-success">Environnement confiné</span>
        </div>
        <p className="space-subtitle">
          Les serveurs locaux sur boucle poste ne sont pas applicables dans un espace de travail
          confiné Kubernetes. Vos modèles autorisés sont découverts automatiquement via votre
          passerelle entreprise.
        </p>
        {aiGuardProvidersUrl ? (
          <div className="space-actions">
            <a
              href={aiGuardProvidersUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="control-button control-button-primary"
            >
              <span>Ouvrir AI-Guard · Fournisseurs</span>
              <ExternalLink size={14} strokeWidth={1.85} aria-hidden="true" />
            </a>
          </div>
        ) : null}
      </section>
    );
  }

  return (
    <form className="provider-create" aria-labelledby={`${id}-title`} onSubmit={submit}>
      <h3 id={`${id}-title`}>Nouveau profil local</h3>
      <fieldset className="provider-create-fields" disabled={submission.state !== "editing"}>
        <label>
          Fournisseur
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
          >
            {providers.map(({ kind, name }) => (
              <option key={kind} value={kind}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Adresse du serveur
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
          />
        </label>
        <SmartField
          label="Modèle"
          value={model}
          placeholder="Nom du modèle installé"
          options={modelOptions}
          allowCustomValue
          required
          disabled={submission.state !== "editing"}
          onValueChange={setModel}
        />
        <label>
          Exécutions simultanées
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
          />
        </label>
      </fieldset>
      <p className="provider-create-note" id={`${id}-hint`}>
        {isRemoteWebSession
          ? provider.kind === "ollama"
            ? "Indiquez l’adresse locale accessible depuis la machine hôte qui exécute le service Unleash (et non votre poste navigateur, ex. http://127.0.0.1:11434 sans /api/chat). Exécution locale à l’hôte, sans envoi externe."
            : "Indiquez l’adresse locale accessible depuis la machine hôte qui exécute le service Unleash (et non votre poste navigateur) avec le chemin /v1. Exécution locale à l’hôte, sans envoi externe."
          : provider.kind === "ollama"
            ? "Indiquez l’adresse locale sur votre poste (ex. http://127.0.0.1:11434, sans /api/chat). Exécution strictement locale, sans aucun envoi externe."
            : "Indiquez l’adresse locale sur votre poste avec le chemin /v1. Exécution strictement locale, sans aucun envoi externe."}
      </p>
      <ProfileCreationFeedback creation={creation} />
    </form>
  );
}
