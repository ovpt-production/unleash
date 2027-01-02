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
import { isWorkspaceScopedMultiTenant, useRuntimeContext } from "../../ipc/runtimeContext";
import type { GuiQueryInput, QueryResponse, TransportAdapter } from "../../ipc/types";
import { useIpcRead } from "../../ipc/useIpcRead";
import { newUuid } from "../../ipc/uuid";
import { conversationDetail } from "../../spaces/chat/chatViews";
import { asOptionalRecord } from "../../spaces/shared";
import { redactSecretsForAiPrompt } from "../../utils/secretRedaction";
import { VisualDiffView } from "./StructuredDetailModal";
import { resolveSovereigntyTier } from "./PlacementBadge";
import { t, translate, useI18n } from "../../i18n";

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
          fixes.push(t("ui.components.ui.AiLogicAssistModal.ajout_de_la_version_de_defin_570697"));
        }
        if (typeof doc.name !== "string" || doc.name.trim() === "") {
          doc.name = t("ui.components.ui.AiLogicAssistModal.workflow_corrige_20c8bb");
          fixes.push(t("ui.components.ui.AiLogicAssistModal.renseignement_d_un_titre_lis_99bce3"));
        }
        if (typeof doc.model_policy !== "string") {
          doc.model_policy = "forbidden";
          fixes.push(t("ui.components.ui.AiLogicAssistModal.definition_d_une_politique_i_31345e"));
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
          fixes.push(t("ui.components.ui.AiLogicAssistModal.ajout_d_un_budget_borne_obli_535d9b"));
        } else if (doc.model_policy === "forbidden") {
          const budget = { ...(doc.budget as Record<string, unknown>) };
          if (Number(budget.max_llm_calls ?? 0) > 0 || Number(budget.max_output_tokens ?? 0) > 0) {
            budget.max_llm_calls = 0;
            budget.max_output_tokens = 0;
            doc.budget = budget;
            fixes.push(
              t("ui.components.ui.AiLogicAssistModal.mise_a_zero_des_appels_et_je_f0aa96"),
            );
          }
        }
        if (typeof doc.completion !== "object" || doc.completion === null) {
          doc.completion = {
            success_when: { op: "exists", path: "/results/root/status" },
          };
          fixes.push(t("ui.components.ui.AiLogicAssistModal.ajout_de_la_condition_de_suc_355824"));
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
              fixes.push(
                t("ui.components.ui.AiLogicAssistModal.correction_du_pointeur_json__ebb435"),
              );
            }
          }
        }
        const proposed = JSON.stringify(doc, null, 2);
        return {
          explanation:
            fixes.length > 0
              ? t("ui.components.ui.AiLogicAssistModal.incoherence_detectee_p0_prop_e36c60", {
                  p0: cleanSummary,
                  p1: fixes.join(", "),
                })
              : t("ui.components.ui.AiLogicAssistModal.analyse_du_diagnostic_p0_ver_36e437", {
                  p0: cleanSummary,
                }),
          proposedValue: proposed,
        };
      }
    } catch {
      return {
        explanation: t("ui.components.ui.AiLogicAssistModal.la_definition_contient_une_e_0abdb8", {
          p0: cleanSummary,
        }),
        proposedValue: JSON.stringify(
          {
            schema_version: "unleash.workflow.v1.2",
            workflow_id: "wf.corrige",
            version: 1,
            name: "Workflow corrigé",
            description: t(
              "ui.components.ui.AiLogicAssistModal.definition_restauree_et_born_678dea",
            ),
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
              message: t("ui.components.ui.AiLogicAssistModal.terminaison_bornee_92f71c"),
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
        ? t("ui.components.ui.AiLogicAssistModal.la_verification_du_fournisse_76dde0", {
            p0: cleanSummary,
          })
        : t("ui.components.ui.AiLogicAssistModal.la_verification_du_fournisse_52fc5b", {
            p0: cleanSummary,
          }),
      proposedValue: suggested,
    };
  }

  if (domain === "guard") {
    return {
      explanation: t("ui.components.ui.AiLogicAssistModal.incoherence_dans_la_regle_de_8fb302", {
        p0: cleanSummary,
      }),
      proposedValue: safeCurrent.includes("guard_optional")
        ? t("ui.components.ui.AiLogicAssistModal.repli_local_preautorise_poli_6e35b8")
        : "Courtier local seul",
    };
  }

  return {
    explanation: t("ui.components.ui.AiLogicAssistModal.erreur_detectee_dans_l_autom_f5dcbb", {
      p0: cleanSummary,
    }),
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
      throw new Error(t("ui.components.ui.AiLogicAssistModal.pagination_des_profils_model_107fb2"));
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
  useI18n();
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
        <span>
          {props.buttonLabel ??
            t("ui.components.ui.AiLogicAssistModal.expliquer_corriger_avec_l_ia_795979")}
        </span>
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
  const { t } = useI18n();
  const runtime = useRuntimeContext();
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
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
            errorMessage: translate(
              "ui.components.ui.AiLogicAssistModal.impossible_de_lire_le_catalo_8f7277",
            ),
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
      isOpen && (!workspaceScoped || projectId !== null)
        ? { project_id: projectId, payload: { limit: 50, after_profile_id: null } }
        : null,
    [isOpen, projectId, workspaceScoped],
  );
  const personalProfileReq = useMemo<GuiQueryInput | null>(
    () =>
      isOpen && !workspaceScoped && projectId !== null
        ? { project_id: null, payload: { limit: 50, after_profile_id: null } }
        : null,
    [isOpen, projectId, workspaceScoped],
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
        scope:
          projectId !== null
            ? t("ui.components.ui.AiLogicAssistModal.portee_projet_4004ab")
            : t("ui.components.ui.AiLogicAssistModal.portee_personnelle_7bb091"),
        message:
          profilesRead.message ??
          t("ui.components.ui.AiLogicAssistModal.erreur_de_lecture_de_l_inven_db61b9"),
      });
    }
    if (personalProfileReq !== null && personalProfilesRead.state === "error") {
      errors.push({
        scope: t("ui.components.ui.AiLogicAssistModal.portee_personnelle_7bb091"),
        message:
          personalProfilesRead.message ??
          t("ui.components.ui.AiLogicAssistModal.erreur_de_lecture_des_profil_0486a7"),
      });
    }
    if (enterpriseCatalogExpected && enterpriseCatalog.state === "error") {
      errors.push({
        scope: t("ui.components.ui.AiLogicAssistModal.catalogue_entreprise_69daf0"),
        message:
          enterpriseCatalog.errorMessage ??
          t("ui.components.ui.AiLogicAssistModal.erreur_de_lecture_du_catalog_759038"),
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
    t,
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
        t("ui.components.ui.AiLogicAssistModal.prompt_instruction", { p0: domain }),
        t("ui.components.ui.AiLogicAssistModal.prompt_error_line", { p0: redactedError.redacted }),
        t("ui.components.ui.AiLogicAssistModal.prompt_snippet_line", {
          p0: redactedSource.redacted.slice(0, 2000),
        }),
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
          t("ui.components.ui.AiLogicAssistModal.la_politique_de_securite_a_b_c594c7"),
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
      let allowStructuredProposal = false;
      let pollOutcome: "received" | "read_error" | "turn_failed" | "mismatch" | "timeout" =
        "timeout";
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
          const conversationMatches = detail.conversation.id === convId;
          const turn = detail.turns[0] ?? null;
          if (turn && (turn.state === "failed" || turn.state === "blocked")) {
            pollOutcome = "turn_failed";
            setInvokeNotice(
              t("ui.components.ui.AiLogicAssistModal.le_modele_p0_n_a_pas_pu_fina_9561d0", {
                p0: effectiveModelLabel,
                p1: turn.reason ?? turn.state,
              }),
            );
            break;
          }
          let replyMsg: (typeof detail.messages)[number] | undefined;
          if (turn?.responseMessageId) {
            replyMsg = detail.messages.find(
              (m) => m.id === turn.responseMessageId && m.author === "assistant",
            );
            if (!replyMsg && turn.state === "completed") {
              pollOutcome = "mismatch";
              setInvokeNotice(
                t("ui.components.ui.AiLogicAssistModal.reponse_conversation_discordante"),
              );
              break;
            }
          } else if (!turn || turn.state === "completed") {
            replyMsg = detail.messages.find((m) => m.author === "assistant");
          }
          if (replyMsg && replyMsg.body.trim().length > 0) {
            const turnVerified =
              turn !== null &&
              turn.state === "completed" &&
              (!turn.responseMessageId || replyMsg.id === turn.responseMessageId) &&
              (!turn.profileId || turn.profileId === effectiveProfileId);
            allowStructuredProposal = conversationMatches && turnVerified;
            if (!conversationMatches) {
              setInvokeNotice(
                t("ui.components.ui.AiLogicAssistModal.reponse_conversation_discordante"),
              );
            }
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
          domain === "workflow" && allowStructuredProposal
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
          t("ui.components.ui.AiLogicAssistModal.impossible_de_lire_la_repons_dc352d", {
            p0: effectiveModelLabel,
          }),
        );
      } else if (pollOutcome === "timeout") {
        setInvokeNotice(
          t("ui.components.ui.AiLogicAssistModal.le_modele_p0_n_a_renvoye_auc_dccf8f", {
            p0: effectiveModelLabel,
          }),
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
      setInvokeNotice(t("ui.components.ui.AiLogicAssistModal.le_modele_n_est_pas_joignabl_ff88be"));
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
    t,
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
          aria-label={t("ui.components.ui.AiLogicAssistModal.assistance_ia_pour_expliquer_9a74dd")}
          data-testid="ai-logic-assist-modal"
        >
          <div className="ui-modal-header">
            <div className="ui-modal-heading">
              <Heading slot="title" className="ui-modal-title">
                {t("ui.components.ui.AiLogicAssistModal.expliquer_corriger_l_erreur_9e2f34")}{" "}
              </Heading>
              <p className="ui-modal-subtitle">
                {t("ui.components.ui.AiLogicAssistModal.assistance_opt_in_securisee__1c6e77")}{" "}
              </p>
            </div>
            <Button
              className="shell-icon-button ui-modal-close"
              aria-label={t("ui.components.ui.AiLogicAssistModal.fermer_l_assistant_8e113f")}
              onPress={handleClose}
              data-testid="ai-logic-assist-btn-fermer-l-assistant"
            >
              <X size={16} strokeWidth={1.85} aria-hidden="true" />
            </Button>
          </div>

          <div className="ui-modal-body space-stack">
            <div
              className="ui-ai-shield-bar"
              role="status"
              data-testid="ai-logic-assist-alert-item-l1160"
            >
              <ShieldCheck size={15} strokeWidth={2} aria-hidden="true" />
              <span>
                {t("ui.components.ui.AiLogicAssistModal.protection_zero_secret_activ_9eb096")}{" "}
                {totalRedactions > 0
                  ? `${String(totalRedactions)} ${totalRedactions > 1 ? "éléments sensibles masqués" : "élément sensible masqué"} avant analyse.`
                  : t("ui.components.ui.AiLogicAssistModal.aucun_secret_detecte_dans_le_9dc952")}
              </span>
            </div>

            <div className="ui-ai-error-summary">
              <strong>{t("ui.components.ui.AiLogicAssistModal.probleme_observe_07ae4c")}</strong>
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
                  <strong>
                    {t("ui.components.ui.AiLogicAssistModal.analyse_ia_distante_indispon_7626fd")}
                  </strong>
                  <p>
                    {t(
                      "ui.components.ui.AiLogicAssistModal.votre_session_est_en_mode_co_9c8189",
                    )}{" "}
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
                      ? t("ui.components.ui.AiLogicAssistModal.assistance_ia_externe_desact_01a825")
                      : inventoryLoading
                        ? t(
                            "ui.components.ui.AiLogicAssistModal.verification_des_modeles_dis_7a5e1d",
                          )
                        : scopeErrors.length > 0
                          ? t(
                              "ui.components.ui.AiLogicAssistModal.impossible_de_lire_l_inventa_c7a404",
                            )
                          : unqualifiedCount > 0 ||
                              unknownQualificationCount > 0 ||
                              excludedRevokedCount > 0
                            ? t(
                                "ui.components.ui.AiLogicAssistModal.aucun_modele_qualifie_et_act_07b144",
                              )
                            : t(
                                "ui.components.ui.AiLogicAssistModal.aucun_modele_ia_disponible_p_a9b87e",
                              )}
                  </strong>
                  <p>
                    {isForbiddenByPolicy
                      ? t("ui.components.ui.AiLogicAssistModal.cette_procedure_interdit_tou_7e8b05")
                      : inventoryLoading
                        ? t(
                            "ui.components.ui.AiLogicAssistModal.lecture_des_profils_configur_194e84",
                          )
                        : scopeErrors.length > 0
                          ? scopeErrors.map((err) => `${err.scope} : ${err.message}`).join(" · ")
                          : unqualifiedCount > 0
                            ? t(
                                "ui.components.ui.AiLogicAssistModal.un_ou_plusieurs_profils_conf_49156f",
                              )
                            : unknownQualificationCount > 0
                              ? t(
                                  "ui.components.ui.AiLogicAssistModal.l_etat_de_qualification_des__712c89",
                                )
                              : excludedRevokedCount > 0
                                ? t(
                                    "ui.components.ui.AiLogicAssistModal.les_profils_detectes_pour_ce_746419",
                                  )
                                : isLocalOnlyPolicy
                                  ? t(
                                      "ui.components.ui.AiLogicAssistModal.votre_politique_limite_l_exe_6d175a",
                                    )
                                  : isEnterpriseLocked
                                    ? t(
                                        "ui.components.ui.AiLogicAssistModal.aucun_modele_entreprise_acti_556dcf",
                                      )
                                    : t(
                                        "ui.components.ui.AiLogicAssistModal.aucun_modele_pret_n_est_conf_2ce29b",
                                      )}
                  </p>
                  {!isForbiddenByPolicy && scopeErrors.length > 0 ? (
                    <Button
                      className="control-button space-mt-2"
                      onPress={() => {
                        setProfileAttempt((n) => n + 1);
                        setEnterpriseCatalogAttempt((n) => n + 1);
                      }}
                      data-testid="ai-logic-assist-btn-reessayer-la-lecture"
                    >
                      {t("ui.components.ProviderProfilesPanel.reessayer_la_lecture_709fcc")}{" "}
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
                      data-testid="ai-logic-assist-btn-configurer-un-modele-ia"
                    >
                      {t("ui.components.ui.AiLogicAssistModal.configurer_un_modele_ia_8092bf")}{" "}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : (
              <div className="ui-ai-optin-bar">
                <div>
                  <strong>
                    {t("ui.components.ui.AiLogicAssistModal.modele_autorise_pret_ef0d1f")}{" "}
                    {effectiveModelLabel}
                  </strong>
                  <p className="space-muted">
                    {isLocalOnlyPolicy
                      ? t("ui.components.ui.AiLogicAssistModal.l_appel_reste_strictement_op_fcf133")
                      : t(
                          "ui.components.ui.AiLogicAssistModal.l_appel_reste_strictement_op_829c18",
                        )}
                  </p>
                </div>
                <Button
                  className="control-button control-button-primary"
                  isPending={analyzing}
                  isDisabled={analyzing}
                  onPress={() => {
                    void runOptInAiAnalysis();
                  }}
                  data-testid="ai-logic-assist-btn-item-l1298"
                >
                  <Sparkles size={14} strokeWidth={1.85} aria-hidden="true" />
                  <span>
                    {analyzing
                      ? "Analyse en cours…"
                      : t("ui.components.ui.AiLogicAssistModal.analyser_avec_l_ia_f928a3")}
                  </span>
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
                  ? t("ui.components.ui.AiLogicAssistModal.recalcul_de_la_proposition_e_399be1")
                  : t("ui.components.ui.AiLogicAssistModal.analyse_ia_en_cours_l_applic_bab820")}
              </p>
            ) : null}

            {invokeNotice ? (
              <p
                className="space-muted"
                role="status"
                aria-live="polite"
                data-testid="ai-logic-assist-alert-item-l1330"
              >
                {invokeNotice}
              </p>
            ) : null}

            <div className="ui-ai-explanation">
              <div className="ui-ai-explanation-head">
                <CheckCircle2 size={15} strokeWidth={2} aria-hidden="true" />
                <strong>
                  {t("ui.components.ui.AiLogicAssistModal.explication_en_langage_clair_330717")}
                </strong>
                <span className="badge" data-testid="ai-logic-assist-explanation-badge">
                  {displayedProposal.explanationSource === "ai_model"
                    ? "Explication IA"
                    : t("ui.components.ui.AiLogicAssistModal.diagnostic_hors_ligne_6c203b")}
                </span>
              </div>
              <p>{displayedProposal.explanation}</p>
            </div>

            <div data-testid="ai-logic-assist-diff" className="space-stack">
              <div className="ui-ai-explanation-head">
                <strong>
                  {t("ui.components.ui.AiLogicAssistModal.correctif_propose_a_l_applic_58f272")}
                </strong>
                <span className="badge" data-testid="ai-logic-assist-patch-source">
                  {displayedProposal.proposalSource === "ai_model"
                    ? t("ui.components.ui.AiLogicAssistModal.proposition_structuree_du_mo_8f6077")
                    : t("ui.components.ui.AiLogicAssistModal.correction_locale_determinis_bf71ef")}
                </span>
              </div>
              {displayedProposal.explanationSource === "ai_model" &&
              displayedProposal.proposalSource === "local_rule" ? (
                <p className="space-muted">
                  {t(
                    "ui.components.ui.AiLogicAssistModal.l_explication_ci_dessus_prov_353919",
                  )}{" "}
                </p>
              ) : null}
              <VisualDiffView
                diff={{
                  before: redactedSource.redacted,
                  after: displayedProposal.proposedValue,
                  beforeLabel: "Configuration actuelle",
                  afterLabel:
                    displayedProposal.proposalSource === "ai_model"
                      ? t("ui.components.ui.AiLogicAssistModal.proposition_ia_diff_label")
                      : t("ui.components.ui.AiLogicAssistModal.correction_locale_diff_label"),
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
              {t("ui.components.ui.AiLogicAssistModal.annuler_49ba32")}{" "}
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
                  ? t("ui.components.ui.AiLogicAssistModal.recalcul_en_cours")
                  : displayedProposal.proposalSource === "ai_model"
                    ? t("ui.components.ui.AiLogicAssistModal.appliquer_la_proposition_ia")
                    : t("ui.components.ui.AiLogicAssistModal.appliquer_la_correction_locale")}
              </Button>
            ) : null}
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
