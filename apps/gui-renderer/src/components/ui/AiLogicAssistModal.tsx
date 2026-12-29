// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Dialog, Heading, Modal, ModalOverlay } from "react-aria-components";
import { AlertTriangle, CheckCircle2, ShieldCheck, Sparkles, X } from "lucide-react";
import {
  fetchDynamicModels,
  isEnterprisePolicyLocked,
  isK8sManagedWorkspace,
  type DynamicModelEntry,
} from "../../ipc/enterpriseCatalog";
import {
  isProfileDetailQualified,
  profileDetail,
  profilePage,
  type ProviderProfileRow,
} from "../../ipc/providerProfileViews";
import { useRuntimeContext } from "../../ipc/runtimeContext";
import type { GuiQueryInput, QueryResponse, TransportAdapter } from "../../ipc/types";
import { useIpcRead } from "../../ipc/useIpcRead";
import { newUuid } from "../../ipc/uuid";
import { conversationDetail } from "../../spaces/chat/chatViews";
import { asOptionalRecord } from "../../spaces/shared";
import { redactSecretsForAiPrompt } from "../../utils/secretRedaction";
import { VisualDiffView } from "./StructuredDetailModal";
import { resolveSovereigntyTier } from "./PlacementBadge";

export type AiLogicAssistDomain = "workflow" | "provider" | "guard" | "automation";

export type AiLogicAssistProposal = {
  readonly explanation: string;
  readonly explanationSource: "ai_model" | "local_rule";
  readonly proposedValue: string;
  readonly proposalSource: "ai_model" | "local_rule";
  readonly source: "ai_model" | "local_rule";
};

export type AiLogicAssistProps = {
  readonly transport: TransportAdapter;
  readonly projectId?: string | null | undefined;
  readonly domain: AiLogicAssistDomain;
  readonly errorSummary: string;
  readonly currentValue: string;
  readonly modelPolicy?: string | null | undefined;
  readonly onApplyProposal?: ((nextValue: string) => void) | undefined;
  readonly onConfigureModel?: (() => void) | undefined;
  readonly buttonLabel?: string;
  readonly compact?: boolean;
};

type ScopedProviderProfile = ProviderProfileRow & {
  readonly scopeProjectId: string | null;
};

type QualificationResolution = "loading" | "qualified" | "unqualified" | "unknown" | "revoked";

function buildDeterministicLocalSuggestion(
  domain: AiLogicAssistDomain,
  errorSummary: string,
  currentValue: string,
): { readonly explanation: string; readonly proposedValue: string } {
  const cleanSummary = errorSummary.trim().replace(/\.+$/, "");
  const safeCurrent = redactSecretsForAiPrompt(currentValue).redacted;
  if (domain === "workflow") {
    try {
      const parsed: unknown = JSON.parse(safeCurrent);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const doc = { ...(parsed as Record<string, unknown>) };
        const fixes: string[] = [];
        if (typeof doc.schema_version !== "string") {
          doc.schema_version = "unleash.workflow.v1.2";
          fixes.push("ajout de la version de définition attendue");
        }
        if (typeof doc.name !== "string" || doc.name.trim() === "") {
          doc.name = "Workflow corrigé";
          fixes.push("renseignement d’un titre lisible");
        }
        if (typeof doc.model_policy !== "string") {
          doc.model_policy = "forbidden";
          fixes.push("définition d’une politique IA explicite sans appel externe");
        }
        if (typeof doc.budget !== "object" || doc.budget === null) {
          doc.budget = {
            max_duration_seconds: 120,
            max_step_activations: 10,
            max_llm_calls: doc.model_policy === "forbidden" ? 0 : 4,
            max_output_tokens: doc.model_policy === "forbidden" ? 0 : 2048,
            max_cost_microusd: 0,
            max_agent_executions: 0,
            max_concurrent_action_executions: 0,
          };
          fixes.push("ajout d’un budget borné obligatoire");
        } else if (doc.model_policy === "forbidden") {
          const budget = { ...(doc.budget as Record<string, unknown>) };
          if (Number(budget.max_llm_calls ?? 0) > 0 || Number(budget.max_output_tokens ?? 0) > 0) {
            budget.max_llm_calls = 0;
            budget.max_output_tokens = 0;
            doc.budget = budget;
            fixes.push("mise à zéro des appels et jetons IA cohérente avec la politique sans IA");
          }
        }
        if (typeof doc.completion !== "object" || doc.completion === null) {
          doc.completion = {
            success_when: { op: "exists", path: "/results/root/status" },
          };
          fixes.push("ajout de la condition de succès");
        } else {
          const completionRec = { ...(doc.completion as Record<string, unknown>) };
          const sw = completionRec.success_when;
          if (sw && typeof sw === "object" && !Array.isArray(sw)) {
            const swRec = { ...(sw as Record<string, unknown>) };
            if (typeof swRec.path === "string" && !swRec.path.trim().startsWith("/")) {
              const trimmed = swRec.path.trim();
              swRec.path = trimmed.includes("/") ? `/${trimmed}` : "/results/root/status";
              completionRec.success_when = swRec;
              doc.completion = completionRec;
              fixes.push("correction du pointeur JSON de complétion (/results/…)");
            }
          }
        }
        const proposed = JSON.stringify(doc, null, 2);
        return {
          explanation:
            fixes.length > 0
              ? `Incohérence détectée : ${cleanSummary}. Proposition de correction structurelle : ${fixes.join(", ")}. La validation serveur vérifiera ensuite l’ensemble.`
              : `Analyse du diagnostic : ${cleanSummary}. Vérifiez la structure des étapes, le budget borné et les références de politique avant nouvelle validation.`,
          proposedValue: proposed,
        };
      }
    } catch {
      return {
        explanation: `La définition contient une erreur de syntaxe (${cleanSummary}). Proposition d’une base valide et bornée que vous pouvez ajuster.`,
        proposedValue: JSON.stringify(
          {
            schema_version: "unleash.workflow.v1.2",
            workflow_id: "wf.corrige",
            version: 1,
            name: "Workflow corrigé",
            description: "Définition restaurée et bornée.",
            model_policy: "forbidden",
            bindings: {},
            budget: {
              max_duration_seconds: 60,
              max_step_activations: 1,
              max_llm_calls: 0,
              max_output_tokens: 0,
              max_cost_microusd: 0,
              max_agent_executions: 0,
              max_concurrent_action_executions: 0,
            },
            body: {
              id: "root",
              kind: "fail",
              code: "DONE",
              message: "Terminaison bornée",
            },
            completion: {
              success_when: { op: "exists", path: "/results/root/status" },
            },
          },
          null,
          2,
        ),
      };
    }
  }

  if (domain === "provider") {
    const trimmed = safeCurrent.trim();
    const cleaned = trimmed
      .replace(/[?#].*$/, "")
      .replace(/\/api\/chat\/?$/i, "")
      .replace(/\/chat\/completions\/?$/i, "");
    // AUI-0736 : ne jamais substituer arbitrairement Ollama (11434) à une adresse déjà normalisée.
    const hasNormalizedChange = cleaned.length > 0 && cleaned !== trimmed;
    const suggested = hasNormalizedChange ? cleaned : trimmed;
    return {
      explanation: hasNormalizedChange
        ? `La vérification du fournisseur a échoué (${cleanSummary}). L’adresse contenait un suffixe de route ou des paramètres : la proposition ci-dessous la ramène à la racine du serveur.`
        : `La vérification du fournisseur a échoué (${cleanSummary}). L’adresse actuelle est déjà normalisée : vérifiez que le service cible est démarré, accessible et compatible avec le fournisseur choisi.`,
      proposedValue: suggested,
    };
  }

  if (domain === "guard") {
    return {
      explanation: `Incohérence dans la règle de protection (${cleanSummary}). En mode garde facultative, un repli local explicite est requis ; en mode strict, une adresse HTTPS vérifiée est attendue.`,
      proposedValue: safeCurrent.includes("guard_optional")
        ? "Repli local préautorisé (policy.local.fallback.v1)"
        : "Courtier local seul",
    };
  }

  return {
    explanation: `Erreur détectée dans l’automatisation (${cleanSummary}). Vérifiez les paramètres et la politique IA autorisée avant de relancer la validation.`,
    proposedValue: safeCurrent,
  };
}

const SUPPORTED_WORKFLOW_SCHEMA_VERSIONS = new Set([
  "unleash.workflow.v1",
  "unleash.workflow.v1.1",
  "unleash.workflow.v1.2",
]);

const SUPPORTED_WORKFLOW_MODEL_POLICIES = new Set(["forbidden", "local_only", "allowed_bounded"]);

const MAX_CONCURRENT_QUALIFICATION_READS = 3;

type ResolvedAiTarget = {
  readonly label: string;
  readonly profileId: string;
  readonly profileVersion: number;
};

function isAdmissibleEnterpriseModel(entry: DynamicModelEntry): boolean {
  const status = entry.status.trim().toLowerCase();
  return (
    status !== "deprecated" &&
    status !== "disabled" &&
    status !== "revoked" &&
    status !== "suspended" &&
    status !== "inactive"
  );
}

function profileMatchesEnterpriseModel(
  profile: ProviderProfileRow,
  entry: DynamicModelEntry,
): boolean {
  const entryId = entry.id.trim().toLowerCase();
  const entryName = entry.display_name.trim().toLowerCase();
  const profileModel = profile.model.trim().toLowerCase();
  return (
    profile.id.trim().toLowerCase() === entryId ||
    profileModel === entryId ||
    profileModel === entryName
  );
}

function extractStructuredWorkflowProposal(
  modelReply: string,
  redactedSource: string,
): string | null {
  const match = /```json\s*([\s\S]*?)```/iu.exec(modelReply);
  if (!match?.[1]) return null;
  const candidate = redactSecretsForAiPrompt(match[1].trim()).redacted;
  try {
    const parsed: unknown = JSON.parse(candidate);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.schema_version !== "string" ||
      !SUPPORTED_WORKFLOW_SCHEMA_VERSIONS.has(rec.schema_version)
    ) {
      return null;
    }
    if (typeof rec.workflow_id !== "string" || rec.workflow_id.trim().length === 0) {
      return null;
    }
    if (typeof rec.name !== "string" || rec.name.trim().length === 0) {
      return null;
    }
    if (
      typeof rec.model_policy !== "string" ||
      !SUPPORTED_WORKFLOW_MODEL_POLICIES.has(rec.model_policy)
    ) {
      return null;
    }
    const budgetRec = asOptionalRecord(rec.budget);
    const bodyRec = asOptionalRecord(rec.body);
    const completionRec = asOptionalRecord(rec.completion);
    if (
      !budgetRec ||
      !bodyRec ||
      typeof bodyRec.kind !== "string" ||
      bodyRec.kind.trim().length === 0 ||
      !completionRec
    ) {
      return null;
    }
    const formatted = JSON.stringify(rec, null, 2);
    return formatted.trim() !== redactedSource.trim() ? formatted : null;
  } catch {
    return null;
  }
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeProfilePageInput(value: unknown): unknown {
  const rec = asOptionalRecord(value);
  if (!rec || !Array.isArray(rec.profiles)) return value;
  return {
    ...rec,
    next_after_profile_id: rec.next_after_profile_id ?? null,
    profiles: rec.profiles.map((entry: unknown) => {
      const item = asOptionalRecord(entry);
      if (!item) return entry;
      if (typeof item.qualification !== "string" && typeof item.qualification_status === "string") {
        return { ...item, qualification: item.qualification_status };
      }
      return item;
    }),
  };
}

function decodeProfiles(value: unknown): readonly ProviderProfileRow[] {
  return profilePage(normalizeProfilePageInput(value)).profiles;
}

async function loadAllProviderProfilePages(
  transport: TransportAdapter,
  request: GuiQueryInput,
  current: () => boolean,
): Promise<QueryResponse> {
  const firstReply = await transport.executeQuery("ListProviderProfiles", request);
  if (!current()) return firstReply;
  const firstRec = asOptionalRecord(firstReply.result);
  let nextCursor =
    typeof firstRec?.next_after_profile_id === "string" &&
    firstRec.next_after_profile_id.trim().length > 0
      ? firstRec.next_after_profile_id
      : null;
  if (!nextCursor) return firstReply;

  const firstProfiles: unknown[] = Array.isArray(firstRec?.profiles)
    ? (firstRec.profiles as unknown[])
    : [];
  const collected: unknown[] = [...firstProfiles];
  const seenIds = new Set<string>(
    collected.flatMap((entry) => {
      const id = asOptionalRecord(entry)?.profile_id;
      return typeof id === "string" ? [id] : [];
    }),
  );
  const seenCursors = new Set<string>();

  while (nextCursor) {
    if (seenCursors.has(nextCursor)) {
      throw new Error("Pagination des profils modèles répétée.");
    }
    seenCursors.add(nextCursor);
    const pageReply = await transport.executeQuery("ListProviderProfiles", {
      ...request,
      payload: { ...request.payload, after_profile_id: nextCursor },
    });
    if (!current()) return firstReply;
    const pageRec = asOptionalRecord(pageReply.result);
    if (Array.isArray(pageRec?.profiles)) {
      for (const entry of pageRec.profiles) {
        const id = asOptionalRecord(entry)?.profile_id;
        if (typeof id === "string" && seenIds.has(id)) continue;
        if (typeof id === "string") seenIds.add(id);
        collected.push(entry);
      }
    }
    nextCursor =
      typeof pageRec?.next_after_profile_id === "string" &&
      pageRec.next_after_profile_id.trim().length > 0
        ? pageRec.next_after_profile_id
        : null;
  }

  return {
    ...firstReply,
    result: {
      profiles: collected,
      next_after_profile_id: null,
    },
  };
}

function isProfileRevokedOrSuspended(status: ProviderProfileRow["subjectStatus"]): boolean {
  return status === "revoked" || status === "suspended";
}

function isListRowDirectlyQualified(qualification: string): boolean {
  return qualification === "qualified" || qualification === "ready";
}

export function AiLogicAssistButton(props: AiLogicAssistProps) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button
        className={
          props.compact ? "control-button ui-ai-assist-btn-sm" : "control-button ui-ai-assist-btn"
        }
        data-testid="ai-logic-assist-trigger"
        onPress={() => {
          setOpen(true);
        }}
      >
        <Sparkles size={14} strokeWidth={1.85} aria-hidden="true" />
        <span>{props.buttonLabel ?? "Expliquer & corriger avec l’IA"}</span>
      </Button>
      {open ? (
        <AiLogicAssistModal
          {...props}
          isOpen={open}
          onClose={() => {
            setOpen(false);
          }}
        />
      ) : null}
    </>
  );
}

export function AiLogicAssistModal({
  isOpen,
  onClose,
  transport,
  projectId = null,
  domain,
  errorSummary,
  currentValue,
  modelPolicy = null,
  onApplyProposal,
  onConfigureModel,
}: AiLogicAssistProps & {
  readonly isOpen: boolean;
  readonly onClose: () => void;
}) {
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const isEnterpriseLocked =
    isEnterprisePolicyLocked(runtime.remoteSession) ||
    isK8sManagedWorkspace(runtime.remoteSession) ||
    runtime.persistentWorkspace !== null ||
    !runtime.allowLocalApiKeys;
  const [analyzing, setAnalyzing] = useState(false);
  const [proposal, setProposal] = useState<AiLogicAssistProposal | null>(null);
  const [invokeNotice, setInvokeNotice] = useState<string | null>(null);
  const [profileAttempt, setProfileAttempt] = useState(0);
  const [enterpriseCatalogAttempt, setEnterpriseCatalogAttempt] = useState(0);
  const [enterpriseCatalog, setEnterpriseCatalog] = useState<{
    readonly state: "idle" | "loading" | "ready" | "error";
    readonly models: readonly DynamicModelEntry[];
    readonly defaultModelId: string | null;
    readonly errorMessage: string | null;
  }>({ state: "idle", models: [], defaultModelId: null, errorMessage: null });
  const [qualificationById, setQualificationById] = useState<
    ReadonlyMap<string, QualificationResolution>
  >(() => new Map());
  const pollAbortRef = useRef<AbortController | null>(null);
  const analysisSeqRef = useRef(0);

  const handleClose = useCallback(() => {
    analysisSeqRef.current += 1;
    pollAbortRef.current?.abort();
    pollAbortRef.current = null;
    setAnalyzing(false);
    onClose();
  }, [onClose]);

  const isForbiddenByPolicy = modelPolicy === "forbidden";
  const isLocalOnlyPolicy = modelPolicy === "local_only" || runtime.localOnlyEnforced;

  useEffect(() => {
    if (!isOpen || !isEnterpriseLocked || isForbiddenByPolicy || isLocalOnlyPolicy) {
      setEnterpriseCatalog((prev) =>
        prev.state === "idle" &&
        prev.models.length === 0 &&
        prev.defaultModelId === null &&
        prev.errorMessage === null
          ? prev
          : { state: "idle", models: [], defaultModelId: null, errorMessage: null },
      );
      return;
    }
    const controller = new AbortController();
    setEnterpriseCatalog({
      state: "loading",
      models: [],
      defaultModelId: null,
      errorMessage: null,
    });
    void fetchDynamicModels({ signal: controller.signal })
      .then((catalog) => {
        if (!controller.signal.aborted) {
          setEnterpriseCatalog({
            state: "ready",
            models: catalog.models.filter(isAdmissibleEnterpriseModel),
            defaultModelId: catalog.default_model_id ?? null,
            errorMessage: null,
          });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setEnterpriseCatalog({
            state: "error",
            models: [],
            defaultModelId: null,
            errorMessage: "Impossible de lire le catalogue de modèles entreprise.",
          });
        }
      });
    return () => {
      controller.abort();
    };
  }, [
    enterpriseCatalogAttempt,
    isEnterpriseLocked,
    isForbiddenByPolicy,
    isLocalOnlyPolicy,
    isOpen,
  ]);

  // AUI-0740 & AUI-5207 : annule toute surveillance en cours au démontage, à la fermeture ou au changement de cible.
  useEffect(() => {
    analysisSeqRef.current += 1;
    pollAbortRef.current?.abort();
    pollAbortRef.current = null;
    setAnalyzing(false);
    setProposal(null);
    setInvokeNotice(null);
    return () => {
      analysisSeqRef.current += 1;
      pollAbortRef.current?.abort();
      pollAbortRef.current = null;
    };
  }, [isOpen, transport, projectId, domain, currentValue, errorSummary]);

  const profileReq = useMemo<GuiQueryInput | null>(
    () =>
      isOpen ? { project_id: projectId, payload: { limit: 50, after_profile_id: null } } : null,
    [isOpen, projectId],
  );
  const personalProfileReq = useMemo<GuiQueryInput | null>(
    () =>
      isOpen && projectId !== null
        ? { project_id: null, payload: { limit: 50, after_profile_id: null } }
        : null,
    [isOpen, projectId],
  );
  const profilesRead = useIpcRead(
    transport,
    "ListProviderProfiles",
    profileReq,
    decodeProfiles,
    profileAttempt,
    loadAllProviderProfilePages,
  );
  const personalProfilesRead = useIpcRead(
    transport,
    "ListProviderProfiles",
    personalProfileReq,
    decodeProfiles,
    profileAttempt,
    loadAllProviderProfilePages,
  );

  const redactedError = useMemo(() => redactSecretsForAiPrompt(errorSummary), [errorSummary]);
  const redactedSource = useMemo(() => redactSecretsForAiPrompt(currentValue), [currentValue]);
  const totalRedactions = redactedError.redactionCount + redactedSource.redactionCount;

  const projectProfilesData = profilesRead.state === "ready" ? profilesRead.data : null;
  const personalProfilesData =
    personalProfilesRead.state === "ready" ? personalProfilesRead.data : null;

  const combinedLocalityProfiles = useMemo<readonly ScopedProviderProfile[]>(() => {
    if (isForbiddenByPolicy) return [];
    const projRows: ScopedProviderProfile[] = projectProfilesData
      ? projectProfilesData.map((row) => ({ ...row, scopeProjectId: projectId }))
      : [];
    const userRows: ScopedProviderProfile[] = personalProfilesData
      ? personalProfilesData.map((row) => ({ ...row, scopeProjectId: null }))
      : [];
    const combinedById = new Map<string, ScopedProviderProfile>();
    for (const row of [...projRows, ...userRows]) {
      if (!combinedById.has(row.id)) {
        combinedById.set(row.id, row);
      }
    }
    return [...combinedById.values()].filter((profile) => {
      if (isLocalOnlyPolicy) {
        const tier = resolveSovereigntyTier(profile.placementClass, profile.dataLocality);
        return tier === "local";
      }
      return true;
    });
  }, [
    isForbiddenByPolicy,
    isLocalOnlyPolicy,
    personalProfilesData,
    projectId,
    projectProfilesData,
  ]);

  const activeNonRevokedProfiles = useMemo(
    () =>
      combinedLocalityProfiles.filter(
        (profile) => !isProfileRevokedOrSuspended(profile.subjectStatus),
      ),
    [combinedLocalityProfiles],
  );

  const profilesNeedingObservation = useMemo(
    () =>
      activeNonRevokedProfiles.filter(
        (profile) => !isListRowDirectlyQualified(profile.qualification),
      ),
    [activeNonRevokedProfiles],
  );

  const observationSignature = useMemo(
    () =>
      profilesNeedingObservation
        .map((p) => `${p.scopeProjectId ?? "user"}:${p.id}:${String(p.version)}`)
        .join("|"),
    [profilesNeedingObservation],
  );

  // AUI-0739 & AUI-4477 : qualifie progressivement les profils « required » avec concurrence bornée et annulation à la fermeture.
  useEffect(() => {
    if (!isOpen || isForbiddenByPolicy || !observationSignature) {
      setQualificationById((prev) => (prev.size === 0 ? prev : new Map()));
      return;
    }
    let cancelled = false;
    const isCancelled = (): boolean => cancelled;
    const targets = profilesNeedingObservation;
    const initial = new Map<string, QualificationResolution>();
    for (const profile of targets) {
      initial.set(profile.id, "loading");
    }
    setQualificationById(initial);

    let nextIndex = 0;
    const workerCount = Math.min(MAX_CONCURRENT_QUALIFICATION_READS, targets.length);
    const runWorker = async () => {
      while (!isCancelled()) {
        const currentIdx = nextIndex;
        nextIndex += 1;
        const profile = targets[currentIdx];
        if (!profile) break;
        let status: QualificationResolution;
        try {
          const resp = await transport.executeQuery("GetProviderProfile", {
            project_id: profile.scopeProjectId,
            payload: { profile_id: profile.id, profile_version: profile.version },
          });
          if (isCancelled()) return;
          const detail = profileDetail(resp.result);
          if (isProfileRevokedOrSuspended(detail.subjectStatus)) {
            status = "revoked";
          } else {
            status = isProfileDetailQualified(detail) ? "qualified" : "unqualified";
          }
        } catch {
          if (isCancelled()) return;
          status = "unknown";
        }
        if (isCancelled()) return;
        setQualificationById((prev) => {
          const updated = new Map(prev);
          updated.set(profile.id, status);
          return updated;
        });
      }
    };

    for (let i = 0; i < workerCount; i += 1) {
      void runWorker();
    }

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- observationSignature capture exactement la liste des profils à qualifier
  }, [isForbiddenByPolicy, isOpen, observationSignature, transport]);

  const eligibleModels = useMemo(() => {
    if (isForbiddenByPolicy) return [];
    const qualified = activeNonRevokedProfiles.filter(
      (profile) =>
        isListRowDirectlyQualified(profile.qualification) ||
        qualificationById.get(profile.id) === "qualified",
    );
    const priority = (profile: ProviderProfileRow): number => {
      if (profile.provider === "openai") return 0;
      if (profile.provider === "anthropic") return 1;
      if (profile.provider === "google_gemini") return 2;
      if (profile.provider === "ollama") return 3;
      return 4;
    };
    return [...qualified].sort((a, b) => priority(a) - priority(b));
  }, [activeNonRevokedProfiles, isForbiddenByPolicy, qualificationById]);

  const hasLoadingQualification = useMemo(() => {
    for (const status of qualificationById.values()) {
      if (status === "loading") return true;
    }
    return false;
  }, [qualificationById]);

  const enterpriseCatalogExpected =
    isOpen && isEnterpriseLocked && !isForbiddenByPolicy && !isLocalOnlyPolicy;
  const enterpriseCatalogLoading =
    enterpriseCatalogExpected &&
    (enterpriseCatalog.state === "loading" || enterpriseCatalog.state === "idle");

  const inventoryLoading =
    !isForbiddenByPolicy &&
    ((profileReq !== null && profilesRead.state === "loading") ||
      (personalProfileReq !== null && personalProfilesRead.state === "loading") ||
      enterpriseCatalogLoading ||
      hasLoadingQualification);

  const scopeErrors = useMemo(() => {
    const errors: { readonly scope: string; readonly message: string }[] = [];
    if (profileReq !== null && profilesRead.state === "error") {
      errors.push({
        scope: projectId !== null ? "Portée projet" : "Portée personnelle",
        message: profilesRead.message ?? "Erreur de lecture de l’inventaire des modèles.",
      });
    }
    if (personalProfileReq !== null && personalProfilesRead.state === "error") {
      errors.push({
        scope: "Portée personnelle",
        message: personalProfilesRead.message ?? "Erreur de lecture des profils personnels.",
      });
    }
    if (enterpriseCatalogExpected && enterpriseCatalog.state === "error") {
      errors.push({
        scope: "Catalogue entreprise",
        message:
          enterpriseCatalog.errorMessage ?? "Erreur de lecture du catalogue de modèles entreprise.",
      });
    }
    return errors;
  }, [
    enterpriseCatalog.errorMessage,
    enterpriseCatalog.state,
    enterpriseCatalogExpected,
    personalProfileReq,
    personalProfilesRead,
    profileReq,
    profilesRead,
    projectId,
  ]);

  const excludedRevokedCount = useMemo(() => {
    let count = 0;
    for (const profile of combinedLocalityProfiles) {
      if (
        isProfileRevokedOrSuspended(profile.subjectStatus) ||
        qualificationById.get(profile.id) === "revoked"
      ) {
        count += 1;
      }
    }
    return count;
  }, [combinedLocalityProfiles, qualificationById]);

  const unqualifiedCount = useMemo(
    () =>
      activeNonRevokedProfiles.filter(
        (profile) => qualificationById.get(profile.id) === "unqualified",
      ).length,
    [activeNonRevokedProfiles, qualificationById],
  );

  const unknownQualificationCount = useMemo(
    () =>
      activeNonRevokedProfiles.filter((profile) => qualificationById.get(profile.id) === "unknown")
        .length,
    [activeNonRevokedProfiles, qualificationById],
  );

  // AUI-3405, AUI-3406, AUI-3407, AUI-3408 : résoudre une seule cible cohérente (nom, profil, version)
  // respectant local_only (aucun catalogue entreprise sans attestation de localité) et écartant les modèles désactivés.
  const activeEnterpriseModel = useMemo<DynamicModelEntry | null>(() => {
    if (isForbiddenByPolicy || isLocalOnlyPolicy || !isEnterpriseLocked) {
      return null;
    }
    const admissible = enterpriseCatalog.models;
    if (admissible.length === 0) {
      return null;
    }
    if (enterpriseCatalog.defaultModelId) {
      const byDefaultId = admissible.find((m) => m.id === enterpriseCatalog.defaultModelId);
      if (byDefaultId) return byDefaultId;
    }
    return admissible.find((m) => m.is_default) ?? admissible[0] ?? null;
  }, [enterpriseCatalog, isEnterpriseLocked, isForbiddenByPolicy, isLocalOnlyPolicy]);

  const resolvedTarget = useMemo<ResolvedAiTarget | null>(() => {
    if (isForbiddenByPolicy) {
      return null;
    }
    const activeModel = eligibleModels[0] ?? null;
    if (isLocalOnlyPolicy) {
      return activeModel
        ? {
            label: activeModel.model,
            profileId: activeModel.id,
            profileVersion: activeModel.version,
          }
        : null;
    }
    if (activeEnterpriseModel) {
      const matchedPreferred = eligibleModels.find((profile) =>
        profileMatchesEnterpriseModel(profile, activeEnterpriseModel),
      );
      if (matchedPreferred) {
        return {
          label: activeEnterpriseModel.display_name,
          profileId: matchedPreferred.id,
          profileVersion: matchedPreferred.version,
        };
      }
      const wsProfileId = runtime.persistentWorkspace?.model_profile_id?.trim() ?? null;
      if (
        wsProfileId &&
        wsProfileId.toLowerCase() === activeEnterpriseModel.id.trim().toLowerCase()
      ) {
        return {
          label: activeEnterpriseModel.display_name,
          profileId: wsProfileId,
          profileVersion: 1,
        };
      }
      for (const entry of enterpriseCatalog.models) {
        const matched = eligibleModels.find((profile) =>
          profileMatchesEnterpriseModel(profile, entry),
        );
        if (matched) {
          return {
            label: entry.display_name,
            profileId: matched.id,
            profileVersion: matched.version,
          };
        }
      }
      if (activeModel) {
        return {
          label: activeModel.model,
          profileId: activeModel.id,
          profileVersion: activeModel.version,
        };
      }
      return {
        label: activeEnterpriseModel.display_name,
        profileId: activeEnterpriseModel.id,
        profileVersion: 1,
      };
    }
    if (activeModel) {
      return {
        label: activeModel.model,
        profileId: activeModel.id,
        profileVersion: activeModel.version,
      };
    }
    return null;
  }, [
    activeEnterpriseModel,
    eligibleModels,
    enterpriseCatalog.models,
    isForbiddenByPolicy,
    isLocalOnlyPolicy,
    runtime.persistentWorkspace?.model_profile_id,
  ]);

  const effectiveModelLabel = resolvedTarget?.label ?? null;
  const effectiveProfileId = resolvedTarget?.profileId ?? null;
  const effectiveProfileVersion = resolvedTarget?.profileVersion ?? 1;
  const requestedModelPolicy = isLocalOnlyPolicy ? "local_only" : "allowed_bounded";
  const hasReadyModel = !isForbiddenByPolicy && resolvedTarget !== null;

  const localFallback = useMemo(
    () =>
      buildDeterministicLocalSuggestion(domain, redactedError.redacted, redactedSource.redacted),
    [domain, redactedError.redacted, redactedSource.redacted],
  );

  const runOptInAiAnalysis = useCallback(async () => {
    if (
      readOnlySession ||
      isForbiddenByPolicy ||
      !hasReadyModel ||
      !effectiveProfileId ||
      !effectiveModelLabel ||
      analyzing
    ) {
      return;
    }
    analysisSeqRef.current += 1;
    const analysisSeq = analysisSeqRef.current;
    pollAbortRef.current?.abort();
    const controller = new AbortController();
    pollAbortRef.current = controller;
    const isStale = (): boolean =>
      controller.signal.aborted || analysisSeqRef.current !== analysisSeq;
    setAnalyzing(true);
    setInvokeNotice(null);
    try {
      const safePrompt = [
        `Contexte (${domain}) : explique en français simple cette erreur de logique (en 2 ou 3 phrases courtes) et propose une correction minimale.`,
        `Erreur : ${redactedError.redacted}`,
        `Extrait expurgé :\n${redactedSource.redacted.slice(0, 2000)}`,
      ].join("\n\n");

      const convId = newUuid();
      const receipt = await transport.submitCommand("SendHumanMessage", {
        project_id: projectId,
        aggregate_id: convId,
        command_id: newUuid(),
        expected_revision: 0,
        payload: {
          body: safePrompt,
          attachments: [],
          assistant_request: {
            profile_id: effectiveProfileId,
            profile_version: effectiveProfileVersion,
            model_policy: requestedModelPolicy,
            max_output_tokens: 512,
          },
        },
      });
      if (isStale()) return;
      if (receipt.state === "blocked" || receipt.state === "rejected") {
        setInvokeNotice(
          "La politique de sécurité a bloqué l’appel au modèle. Un diagnostic local sans IA vous est proposé ci-dessous.",
        );
        setProposal({
          ...localFallback,
          explanationSource: "local_rule",
          proposalSource: "local_rule",
          source: "local_rule",
        });
        return;
      }

      let modelExplanation: string | null = null;
      let pollOutcome: "received" | "read_error" | "turn_failed" | "timeout" = "timeout";
      for (let attempt = 0; attempt < 45; attempt += 1) {
        if (isStale()) return;
        let queryResult: unknown = null;
        try {
          const resp = await transport.executeQuery("GetConversation", {
            project_id: projectId,
            payload: { conversation_id: convId, page_size: 20 },
          });
          queryResult = resp.result;
        } catch {
          pollOutcome = "read_error";
          break;
        }
        if (isStale()) return;
        if (queryResult !== null && queryResult !== undefined) {
          const detail = conversationDetail(queryResult);
          const turn = detail.turns[0] ?? null;
          if (turn && (turn.state === "failed" || turn.state === "blocked")) {
            pollOutcome = "turn_failed";
            setInvokeNotice(
              `Le modèle « ${effectiveModelLabel} » n’a pas pu finaliser la réponse (${turn.reason ?? turn.state}). Diagnostic local conservé ci-dessous.`,
            );
            break;
          }
          const replyMsg =
            (turn?.responseMessageId
              ? detail.messages.find(
                  (m) => m.id === turn.responseMessageId && m.author === "assistant",
                )
              : undefined) ??
            (!turn || turn.state === "completed"
              ? detail.messages.find((m) => m.author === "assistant")
              : undefined);
          if (replyMsg && replyMsg.body.trim().length > 0) {
            modelExplanation = replyMsg.body.trim();
            pollOutcome = "received";
            break;
          }
        }
        if (attempt < 44) {
          const continued = await waitAbortable(400, controller.signal);
          if (!continued || isStale()) return;
        }
      }

      if (isStale()) return;
      // AUI-0742 : n’attribuer « ai_model » QUE lorsqu’un message assistant non vide est effectivement reçu.
      if (pollOutcome === "received" && modelExplanation !== null) {
        const structuredAiPatch =
          domain === "workflow"
            ? extractStructuredWorkflowProposal(modelExplanation, redactedSource.redacted)
            : null;
        setProposal({
          explanation: modelExplanation,
          explanationSource: "ai_model",
          proposedValue: structuredAiPatch ?? localFallback.proposedValue,
          proposalSource: structuredAiPatch ? "ai_model" : "local_rule",
          source: "ai_model",
        });
        return;
      }

      if (pollOutcome === "read_error") {
        setInvokeNotice(
          `Impossible de lire la réponse du modèle « ${effectiveModelLabel} ». Le diagnostic hors-ligne est conservé ci-dessous.`,
        );
      } else if (pollOutcome === "timeout") {
        setInvokeNotice(
          `Le modèle « ${effectiveModelLabel} » n’a renvoyé aucune réponse dans le délai imparti. Le diagnostic hors-ligne est conservé ci-dessous.`,
        );
      }
      setProposal({
        ...localFallback,
        explanationSource: "local_rule",
        proposalSource: "local_rule",
        source: "local_rule",
      });
    } catch {
      if (isStale()) return;
      setInvokeNotice(
        "Le modèle n’est pas joignable pour l’instant. Une explication et correction hors-ligne restent disponibles.",
      );
      setProposal({
        ...localFallback,
        explanationSource: "local_rule",
        proposalSource: "local_rule",
        source: "local_rule",
      });
    } finally {
      if (pollAbortRef.current === controller) {
        pollAbortRef.current = null;
      }
      if (!isStale()) {
        setAnalyzing(false);
      }
    }
  }, [
    analyzing,
    domain,
    effectiveModelLabel,
    effectiveProfileId,
    effectiveProfileVersion,
    hasReadyModel,
    isForbiddenByPolicy,
    localFallback,
    projectId,
    readOnlySession,
    redactedError.redacted,
    redactedSource.redacted,
    requestedModelPolicy,
    transport,
  ]);

  if (!isOpen) return null;

  const displayedProposal: AiLogicAssistProposal = proposal ?? {
    ...localFallback,
    explanationSource: "local_rule",
    proposalSource: "local_rule",
    source: "local_rule",
  };
  const hasRealDiff =
    displayedProposal.proposedValue.trim() !== redactedSource.redacted.trim() &&
    displayedProposal.proposedValue.trim().length > 0;

  return (
    <ModalOverlay
      className="ui-modal-backdrop"
      isOpen={isOpen}
      isDismissable
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
    >
      <Modal className="ui-modal-shell ui-modal-lg">
        <Dialog
          className="ui-modal-dialog"
          aria-label="Assistance IA pour expliquer et corriger"
          data-testid="ai-logic-assist-modal"
        >
          <div className="ui-modal-header">
            <div className="ui-modal-heading">
              <Heading slot="title" className="ui-modal-title">
                Expliquer &amp; corriger l’erreur
              </Heading>
              <p className="ui-modal-subtitle">
                Assistance opt-in sécurisée : aucune modification n’est appliquée sans votre clic.
              </p>
            </div>
            <Button
              className="shell-icon-button ui-modal-close"
              aria-label="Fermer l’assistant"
              onPress={handleClose}
            >
              <X size={16} strokeWidth={1.85} aria-hidden="true" />
            </Button>
          </div>

          <div className="ui-modal-body space-stack">
            <div className="ui-ai-shield-bar" role="status">
              <ShieldCheck size={15} strokeWidth={2} aria-hidden="true" />
              <span>
                Protection Zéro-Secret active :{" "}
                {totalRedactions > 0
                  ? `${String(totalRedactions)} ${totalRedactions > 1 ? "éléments sensibles masqués" : "élément sensible masqué"} avant analyse.`
                  : "aucun secret détecté dans le contexte."}
              </span>
            </div>

            <div className="ui-ai-error-summary">
              <strong>Problème observé</strong>
              <p>{redactedError.redacted}</p>
            </div>

            {readOnlySession ? (
              <div
                className="ui-ai-fallback-card"
                data-testid="ai-logic-assist-readonly"
                role="status"
              >
                <AlertTriangle size={16} strokeWidth={2} aria-hidden="true" />
                <div>
                  <strong>Analyse IA distante indisponible en session lecture seule</strong>
                  <p>
                    Votre session est en mode consultation : aucune requête modèle ni modification
                    ne peut être soumise. Le diagnostic local hors-ligne reste consultable
                    ci-dessous.
                  </p>
                </div>
              </div>
            ) : !hasReadyModel ? (
              <div
                className="ui-ai-fallback-card"
                data-testid="ai-logic-assist-fallback"
                role="status"
              >
                <AlertTriangle size={16} strokeWidth={2} aria-hidden="true" />
                <div>
                  <strong>
                    {isForbiddenByPolicy
                      ? "Assistance IA externe désactivée par la politique active"
                      : inventoryLoading
                        ? "Vérification des modèles disponibles en cours…"
                        : scopeErrors.length > 0
                          ? "Impossible de lire l’inventaire des modèles"
                          : unqualifiedCount > 0 ||
                              unknownQualificationCount > 0 ||
                              excludedRevokedCount > 0
                            ? "Aucun modèle qualifié et actif disponible"
                            : "Aucun modèle IA disponible pour cette politique"}
                  </strong>
                  <p>
                    {isForbiddenByPolicy
                      ? "Cette procédure interdit tout appel de modèle. Aucun modèle n’a été contacté ; un diagnostic local déterministe est affiché ci-dessous."
                      : inventoryLoading
                        ? "Lecture des profils configurés et vérification de leur qualification en cours."
                        : scopeErrors.length > 0
                          ? scopeErrors.map((err) => `${err.scope} : ${err.message}`).join(" · ")
                          : unqualifiedCount > 0
                            ? "Un ou plusieurs profils configurés ne sont pas encore qualifiés. Qualifiez un profil avant de lancer une analyse IA ; le diagnostic hors-ligne reste disponible."
                            : unknownQualificationCount > 0
                              ? "L’état de qualification des profils configurés est inconnu (vérification indisponible). Le diagnostic hors-ligne reste disponible."
                              : excludedRevokedCount > 0
                                ? "Les profils détectés pour cette portée sont retirés ou suspendus et ne peuvent pas être utilisés."
                                : isLocalOnlyPolicy
                                  ? "Votre politique limite l’exécution aux modèles locaux. Aucun profil local qualifié et attesté n’est disponible pour le moment ; le diagnostic hors-ligne reste consultable."
                                  : isEnterpriseLocked
                                    ? "Aucun modèle entreprise actif n’a été renvoyé pour le moment. Vous pouvez vérifier la correction structurelle proposée hors-ligne."
                                    : "Aucun modèle prêt n’est configuré pour le moment. Vous pouvez tout de même vérifier la correction structurelle proposée hors-ligne."}
                  </p>
                  {!isForbiddenByPolicy && scopeErrors.length > 0 ? (
                    <Button
                      className="control-button space-mt-2"
                      onPress={() => {
                        setProfileAttempt((n) => n + 1);
                        setEnterpriseCatalogAttempt((n) => n + 1);
                      }}
                    >
                      Réessayer la lecture
                    </Button>
                  ) : null}
                  {!isForbiddenByPolicy &&
                  !inventoryLoading &&
                  scopeErrors.length === 0 &&
                  !isEnterpriseLocked &&
                  onConfigureModel ? (
                    <Button
                      className="control-button space-mt-2"
                      onPress={() => {
                        handleClose();
                        onConfigureModel();
                      }}
                    >
                      Configurer un modèle IA
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : (
              <div className="ui-ai-optin-bar">
                <div>
                  <strong>Modèle autorisé prêt : {effectiveModelLabel}</strong>
                  <p className="space-muted">
                    {isLocalOnlyPolicy
                      ? "L’appel reste strictement opt-in, borné en jetons et limité aux modèles locaux attestés (local_only)."
                      : "L’appel reste strictement opt-in, borné en jetons et soumis à la politique active."}
                  </p>
                </div>
                <Button
                  className="control-button control-button-primary"
                  isPending={analyzing}
                  isDisabled={analyzing}
                  onPress={() => {
                    void runOptInAiAnalysis();
                  }}
                >
                  <Sparkles size={14} strokeWidth={1.85} aria-hidden="true" />
                  <span>{analyzing ? "Analyse en cours…" : "Analyser avec l’IA"}</span>
                </Button>
              </div>
            )}

            {analyzing ? (
              <p
                className="space-muted"
                role="status"
                aria-live="polite"
                data-testid="ai-logic-assist-recalculating"
              >
                {proposal
                  ? "Recalcul de la proposition en cours… L’application est temporairement désactivée jusqu’à la réception du nouveau résultat."
                  : "Analyse IA en cours… L’application est temporairement désactivée jusqu’à la fin de l’analyse."}
              </p>
            ) : null}

            {invokeNotice ? (
              <p className="space-muted" role="status" aria-live="polite">
                {invokeNotice}
              </p>
            ) : null}

            <div className="ui-ai-explanation">
              <div className="ui-ai-explanation-head">
                <CheckCircle2 size={15} strokeWidth={2} aria-hidden="true" />
                <strong>Explication en langage clair</strong>
                <span className="badge" data-testid="ai-logic-assist-explanation-badge">
                  {displayedProposal.explanationSource === "ai_model"
                    ? "Explication IA"
                    : "Diagnostic hors-ligne"}
                </span>
              </div>
              <p>{displayedProposal.explanation}</p>
            </div>

            <div data-testid="ai-logic-assist-diff" className="space-stack">
              <div className="ui-ai-explanation-head">
                <strong>Correctif proposé à l’application</strong>
                <span className="badge" data-testid="ai-logic-assist-patch-source">
                  {displayedProposal.proposalSource === "ai_model"
                    ? "Proposition structurée du modèle (forme JSON contrôlée — validation serveur requise)"
                    : "Correction locale déterministe (règles hors-ligne)"}
                </span>
              </div>
              {displayedProposal.explanationSource === "ai_model" &&
              displayedProposal.proposalSource === "local_rule" ? (
                <p className="space-muted">
                  L’explication ci-dessus provient du modèle ; le correctif ci-dessous reste généré
                  par les règles locales déterministes.
                </p>
              ) : null}
              <VisualDiffView
                diff={{
                  before: redactedSource.redacted,
                  after: displayedProposal.proposedValue,
                  beforeLabel: "Configuration actuelle",
                  afterLabel:
                    displayedProposal.proposalSource === "ai_model"
                      ? "Proposition IA (forme JSON contrôlée, à valider)"
                      : "Correction locale proposée",
                }}
              />
            </div>
          </div>

          <div className="ui-modal-footer">
            <Button
              className="control-button"
              data-testid="ai-logic-assist-cancel"
              onPress={handleClose}
            >
              Annuler
            </Button>
            {onApplyProposal && !readOnlySession ? (
              <Button
                className="control-button control-button-primary"
                data-testid="ai-logic-assist-apply"
                isDisabled={analyzing || !hasRealDiff}
                onPress={() => {
                  if (analyzing || !hasRealDiff) return;
                  onApplyProposal(displayedProposal.proposedValue);
                  handleClose();
                }}
              >
                {analyzing
                  ? "Recalcul en cours…"
                  : displayedProposal.proposalSource === "ai_model"
                    ? "Appliquer la proposition IA"
                    : "Appliquer la correction locale"}
              </Button>
            ) : null}
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
