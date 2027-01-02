// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import { Button, Dialog, Heading, Modal, ModalOverlay } from "react-aria-components";
import { useWorkflowCommand } from "../components/workflows/useWorkflowCommand";
import { SmartField } from "../components/SmartField";
import { StructuredDataView } from "../components/ui/StructuredDetailModal";
import { WorkflowGraph } from "../components/workflows/WorkflowGraph";
import { WorkflowStartChoices } from "../components/workflows/WorkflowStartChoices";
import { setupWorkflowGraph } from "../components/workflows/workflowGraphModel";
import { profilePage } from "../ipc/providerProfileViews";
import { AutomationDataTools } from "../components/workflows/AutomationDataTools";
import { modeBadge } from "../components/workflows/automationLabels";
import { GuidedTemplatePicker } from "../components/workflows/GuidedTemplatePicker";
import {
  decodeGuidedValidationResult,
  decodeSourceOptions,
  decodeTemplates,
  defaultFieldsForTemplate,
  extractPreviewRevision,
  extractValidationIdFromReceipt,
  mapModeToModelPolicy,
  normalizePolicyChoice,
  parseOptionalMicros,
  parseParametersObject,
  readStringArray,
  splitNonEmptyLines,
  stringListField,
  type GuidedResumeTarget,
  type ValidationReportSummary,
} from "../components/workflows/guidedSetupViews";
import {
  clearLastGuidedDraftId,
  getLastGuidedDraftId,
  loadGuidedDraftSnapshot,
  saveGuidedDraftSnapshot,
  stripTemplateVersion,
  updateGuidedDraftProofs,
  type GuidedDraftFormSnapshot,
  type GuidedPolicyModeChoice,
} from "../ipc/guidedSetupSession";
import { isWorkspaceScopedMultiTenant, useRuntimeContext } from "../ipc/runtimeContext";
import type { CommandReceipt, GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { newUuid } from "../ipc/uuid";
import {
  CommandFeedbackBox,
  InlineConfirmDialog,
  ParityOperationDrawer,
  asOptionalRecord,
  asRecord,
  extractErrorDetails,
  formatEnumLabel,
  isSuccessReceiptState,
  isValidUuid,
  readOptionalNumber,
  readOptionalString,
  readString,
  readUrlSearchParam,
  useUrlSearchParamSync,
} from "./shared";
import { t, translate, useI18n } from "../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../components/ui/UiDisclosure";
import { UiSelect } from "../components/ui/UiSelect";
import { UiFileInput } from "../components/ui/UiFileInput";

export type { GuidedResumeTarget };

type SetupPreviewState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly data: Record<string, unknown> }
  | { readonly status: "error"; readonly message: string };

type GuidedDraftLifecycleState = "uncreated" | "draft" | "applied";

type StaleRecoveryError = {
  readonly code: string | null;
  readonly reasonCode: string | null;
  readonly message: string;
};

type GuidedReceiptRejection = {
  readonly operation: string;
  readonly state: CommandReceipt["state"];
  readonly receiptId: string;
  readonly resultRef: string | null;
};

type ProviderProfileRow = ReturnType<typeof profilePage>["profiles"][number];

type PaginatedProfilesState = {
  readonly state: "idle" | "loading" | "ready" | "error";
  readonly profiles: readonly ProviderProfileRow[];
  readonly truncated: boolean;
  readonly nextCursor: string | null;
  readonly loadingMore: boolean;
  readonly message: string | null;
};

const MAX_PROFILE_PAGES = 20;

// AUI-3843, AUI-3844 & AUI-4584 : lecture paginée par portée avec statut explicite (erreur, couverture partielle, vide confirmé).
function usePaginatedProviderProfiles(
  transport: TransportAdapter,
  scopeProjectId: string | null,
  enabled: boolean,
  attempt: number,
): PaginatedProfilesState & { readonly loadMore: () => void } {
  const [state, setState] = useState<PaginatedProfilesState>({
    state: "idle",
    profiles: [],
    truncated: false,
    nextCursor: null,
    loadingMore: false,
    message: null,
  });
  const epochRef = useRef(0);

  useEffect(() => {
    const epoch = ++epochRef.current;
    if (!enabled) {
      setState({
        state: "idle",
        profiles: [],
        truncated: false,
        nextCursor: null,
        loadingMore: false,
        message: null,
      });
      return;
    }
    let active = true;
    const isActive = (): boolean => active;
    setState((prev) => ({
      ...prev,
      state: "loading",
      loadingMore: false,
      message: null,
    }));
    void (async () => {
      const merged = new Map<string, ProviderProfileRow>();
      let cursor: string | null = null;
      let pages = 0;
      let repeatedCursor = false;
      const seenCursors = new Set<string>();
      try {
        while (pages < MAX_PROFILE_PAGES) {
          const payload: Record<string, unknown> = cursor
            ? { limit: 50, after_profile_id: cursor }
            : { limit: 50 };
          const response = await transport.executeQuery("ListProviderProfiles", {
            project_id: scopeProjectId,
            payload,
          });
          if (!isActive() || epochRef.current !== epoch) return;
          const decoded = profilePage(response.result);
          for (const item of decoded.profiles) {
            merged.set(item.reference, item);
          }
          pages += 1;
          if (!decoded.next) {
            cursor = null;
            break;
          }
          if (seenCursors.has(decoded.next)) {
            repeatedCursor = true;
            cursor = null;
            break;
          }
          seenCursors.add(decoded.next);
          cursor = decoded.next;
        }
        if (!isActive() || epochRef.current !== epoch) return;
        setState({
          state: "ready",
          profiles: Array.from(merged.values()),
          truncated: cursor !== null || repeatedCursor,
          nextCursor: cursor,
          loadingMore: false,
          message: null,
        });
      } catch (err: unknown) {
        if (!isActive() || epochRef.current !== epoch) return;
        setState({
          state: "error",
          profiles: Array.from(merged.values()),
          truncated: false,
          nextCursor: null,
          loadingMore: false,
          message: extractErrorDetails(err).message,
        });
      }
    })();
    return () => {
      active = false;
    };
  }, [attempt, enabled, scopeProjectId, transport]);

  const loadMore = useCallback(() => {
    if (!enabled || !state.nextCursor || state.loadingMore) return;
    const epoch = epochRef.current;
    const startCursor = state.nextCursor;
    setState((prev) => ({ ...prev, loadingMore: true, message: null }));
    void (async () => {
      const merged = new Map<string, ProviderProfileRow>(
        state.profiles.map((p) => [p.reference, p]),
      );
      let cursor: string | null = startCursor;
      let pages = 0;
      const seenCursors = new Set<string>();
      try {
        while (cursor && pages < MAX_PROFILE_PAGES) {
          const response = await transport.executeQuery("ListProviderProfiles", {
            project_id: scopeProjectId,
            payload: { limit: 50, after_profile_id: cursor },
          });
          if (epochRef.current !== epoch) return;
          const decoded = profilePage(response.result);
          for (const item of decoded.profiles) {
            merged.set(item.reference, item);
          }
          pages += 1;
          if (!decoded.next || seenCursors.has(decoded.next)) {
            cursor = null;
            break;
          }
          seenCursors.add(decoded.next);
          cursor = decoded.next;
        }
        if (epochRef.current !== epoch) return;
        setState({
          state: "ready",
          profiles: Array.from(merged.values()),
          truncated: cursor !== null,
          nextCursor: cursor,
          loadingMore: false,
          message: null,
        });
      } catch (err: unknown) {
        if (epochRef.current !== epoch) return;
        setState((prev) => ({
          ...prev,
          loadingMore: false,
          message: extractErrorDetails(err).message,
        }));
      }
    })();
  }, [enabled, scopeProjectId, state.loadingMore, state.nextCursor, state.profiles, transport]);

  return { ...state, loadMore };
}

type HydrationStatus =
  | { readonly kind: "idle" }
  | { readonly kind: "loading"; readonly draftId: string }
  | {
      readonly kind: "error";
      readonly draftId: string;
      readonly message: string;
      readonly fallbackMeta: GuidedResumeTarget | null;
      readonly usingLocalCache: boolean;
      readonly preserveLocalOnError?: boolean;
    };

type LocalFormValues = {
  readonly templateChoice: string | null;
  readonly draftName: string;
  readonly goalText: string;
  readonly completionCriteriaText: string;
  readonly sourcesText: string;
  readonly parametersJson: string;
  readonly policyMode: GuidedPolicyModeChoice;
  readonly providerProfileRef: string;
  readonly budgetMicrosText: string;
  readonly policyRefsText: string;
};

type SavedProjectDraftState = LocalFormValues & {
  readonly draftId: string;
  readonly setupDraftRevision: number;
  readonly draftState: GuidedDraftLifecycleState;
  readonly hasUnsavedEdits: boolean;
  readonly draftContentHash: string | null;
  readonly validationId: string | null;
  readonly validationReport: ValidationReportSummary | null;
  readonly previewDigest: string | null;
  readonly lastSavedSnapshot: GuidedDraftFormSnapshot | null;
  readonly step: StepNumber;
};

type StepNumber = 1 | 2 | 3 | 4 | 5;

function parseStepParam(raw: string | null): StepNumber {
  const num = Number(raw);
  return num === 2 || num === 3 || num === 4 || num === 5 ? num : 1;
}

type InlineCsvParseResult =
  | { readonly ok: true; readonly rows: number; readonly cols: number }
  | {
      readonly ok: false;
      readonly reason: "too_short" | "invalid_header" | "unclosed_quote" | "column_mismatch";
    };

function detectInlineCsvDelimiter(text: string, fileName: string): string {
  if (fileName.toLowerCase().endsWith(".tsv")) {
    return "\t";
  }
  let inQuotes = false;
  let commas = 0;
  let semicolons = 0;
  let tabs = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (!inQuotes) {
      if (ch === "\n" || ch === "\r") break;
      if (ch === ",") commas += 1;
      else if (ch === ";") semicolons += 1;
      else if (ch === "\t") tabs += 1;
    }
  }
  if (tabs > commas && tabs > semicolons) return "\t";
  if (semicolons > commas) return ";";
  return ",";
}

function parseInlineCsvDocument(raw: string, fileName: string): InlineCsvParseResult {
  const text = raw.replace(/^\uFEFF/, "");
  const delimiter = detectInlineCsvDelimiter(text, fileName);
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") {
        i += 1;
      }
      row.push(field);
      records.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (inQuotes) {
    return { ok: false, reason: "unclosed_quote" };
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    records.push(row);
  }
  const nonEmpty = records.filter((r) => !(r.length === 1 && (r[0] ?? "").trim().length === 0));
  if (nonEmpty.length < 2) {
    return { ok: false, reason: "too_short" };
  }
  const header = nonEmpty[0] ?? [];
  if (header.length === 0 || header.some((cell) => cell.trim().length === 0)) {
    return { ok: false, reason: "invalid_header" };
  }
  for (let i = 1; i < nonEmpty.length; i += 1) {
    if ((nonEmpty[i]?.length ?? 0) !== header.length) {
      return { ok: false, reason: "column_mismatch" };
    }
  }
  return { ok: true, rows: nonEmpty.length - 1, cols: header.length };
}

function fingerprintInlineCsv(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function formatBudgetMicrosUsd(micros: number): string {
  if (micros === 0) {
    return "0,00 $ USD";
  }
  const dollars = micros / 1_000_000;
  if (micros < 10_000) {
    const exact = dollars.toFixed(6).replace(/0+$/u, "").replace(/\.$/u, "").replace(".", ",");
    return `${exact} $ USD (< 0,01 $)`;
  }
  const formatted = dollars
    .toFixed(6)
    .replace(/(\.\d{2}\d*?)0+$/u, "$1")
    .replace(".", ",");
  return `${formatted} $ USD`;
}

function formatValidationStatusFr(status: ValidationReportSummary["status"]): string {
  if (status === "valid") return "Valide";
  if (status === "invalid")
    return t("ui.components.workflows.WorkflowScaleWorkbench.invalide_1a7c6c");
  if (status === "needs_prerequisites")
    return t("ui.spaces.AutomationsSpace.prerequis_manquants_48d368");
  return t("ui.spaces.AutomationsSpace.statut_inconnu_4797b4");
}

function formatSeverityFr(severity: string): string {
  if (severity === "error") return "Bloquant";
  if (severity === "warning") return "Avertissement";
  if (severity === "info") return t("ui.components.TimelinePanel.information_0eb5ed");
  return formatEnumLabel(severity);
}

function formatGuidedOperationFr(operation: string): string {
  switch (operation) {
    case "CreateGuidedSetupDraft":
      return "Création du brouillon";
    case "SaveGuidedSetupDraft":
      return "Enregistrement du brouillon";
    case "ValidateGuidedSetup":
      return "Validation de la préparation";
    case "ApplyGuidedSetup":
      return "Application de la préparation";
    default:
      return operation;
  }
}

function formatPrerequisiteFr(prereq: string): string {
  const map: Readonly<Record<string, string>> = {
    provider_profile: t("ui.spaces.AutomationsSpace.profil_fournisseur_actif_eta_d4a703"),
    active_provider_profile: t("ui.spaces.AutomationsSpace.profil_fournisseur_actif_eta_d4a703"),
    registered_repository: t(
      "ui.components.workflows.GuidedTemplatePicker.depot_git_enregistre_a8d04b",
    ),
    browser_runtime: t("ui.spaces.AutomationsSpace.runtime_navigateur_configure_a447f2"),
    published_workflow: t("ui.components.WorkflowRunPreparationFields.workflow_publie_dda47c"),
    sources: t("ui.spaces.AutomationsSpace.sources_de_donnees_etape_2_be8485"),
    goal: t("ui.spaces.AutomationsSpace.objectif_de_la_preparation_e_f39334"),
  };
  return map[prereq] ?? formatEnumLabel(prereq);
}

function isGuidedStaleError(details: {
  code: string | null;
  reasonCode: string | null;
  retryClass: string | null;
  message: string;
}): boolean {
  const reasonUpper = details.reasonCode?.toUpperCase() ?? "";
  if (
    details.code === "OutcomeUnknown" ||
    details.retryClass === "after_reconciliation" ||
    reasonUpper === "APPLIED_DRAFT_IMMUTABLE"
  ) {
    return false;
  }
  if (
    details.code === "RevisionConflict" ||
    reasonUpper === "VALIDATION_MISSING" ||
    details.reasonCode === "ValidationMissing" ||
    reasonUpper === "APPLIED_DRAFT_CONFLICT" ||
    details.reasonCode === "AppliedDraftConflict" ||
    reasonUpper === "CONTRACT_REJECTED" ||
    details.code === "ContractViolation"
  ) {
    return true;
  }
  const msgLower = details.message.toLowerCase();
  return (
    msgLower.includes("validation") ||
    msgLower.includes("preview_digest") ||
    msgLower.includes("aperçu") ||
    msgLower.includes("revision") ||
    msgLower.includes("révision")
  );
}

function normalizeTemplateSearch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLocaleLowerCase("fr");
}

export function AutomationsSpace({
  transport,
  projectId = null,
  showParityDrawer = true,
  embeddedInOverview = false,
  autoFocusHeading = false,
  headingRef: externalHeadingRef,
  resumeDraft = null,
  onApplied,
  onDraftChanged,
  onNavigateWorkflows,
  onDescribeWorkflow,
}: {
  transport: TransportAdapter;
  projectId?: string | null;
  showParityDrawer?: boolean;
  embeddedInOverview?: boolean;
  autoFocusHeading?: boolean;
  headingRef?: RefObject<HTMLHeadingElement | null>;
  resumeDraft?: GuidedResumeTarget | null;
  onApplied?: (receipt: CommandReceipt) => void;
  onDraftChanged?: () => void;
  onNavigateWorkflows?: () => void;
  onDescribeWorkflow?: () => void;
}) {
  const { t } = useI18n();
  const runtime = useRuntimeContext();
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const headingId = useId();
  const internalHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const headingElRef = externalHeadingRef ?? internalHeadingRef;
  const templateStepRef = useRef<HTMLFieldSetElement>(null);
  const stepHeadingRef = useRef<HTMLHeadingElement | null>(null);

  const initialUrlTemplate = useMemo(() => readUrlSearchParam("autoTemplate"), []);
  const initialUrlDraftId = useMemo(() => {
    const raw = readUrlSearchParam("autoDraft");
    return raw && isValidUuid(raw) ? raw.trim() : null;
  }, []);
  const initialUrlStep = useMemo(() => parseStepParam(readUrlSearchParam("autoStep")), []);
  const initialDefaults = useMemo(
    () => defaultFieldsForTemplate(initialUrlTemplate ?? "template.reconcile-csv"),
    [initialUrlTemplate],
  );

  const [attempt, setAttempt] = useState(0);
  const [profilesAttempt, setProfilesAttempt] = useState(0);
  const [sourcesAttempt, setSourcesAttempt] = useState(0);
  const proofVersion = useRef(0);
  const scopeRef = useRef(projectId);
  scopeRef.current = projectId;
  const [step, setStep] = useState<StepNumber>(initialUrlStep);
  const [templateChoice, setSelectedTemplate] = useState<string | null>(initialUrlTemplate);
  const [showDataTools, setShowDataTools] = useState(
    () => readUrlSearchParam("autoTools") === "csv",
  );
  // AUI-3104 & AUI-1170 : charge à la première ouverture puis préserve l'instance après repli
  const [hasOpenedDataTools, setHasOpenedDataTools] = useState(
    () => readUrlSearchParam("autoTools") === "csv",
  );
  const [draftName, setDraftName] = useState("");
  // AUI-3106 : initialise à partir du gabarit réellement résolu (pas en dur sur CSV)
  const [goalText, setGoalText] = useState(initialDefaults.goalText);
  const [completionCriteriaText, setCompletionCriteriaText] = useState(
    initialDefaults.completionCriteriaText,
  );
  const [sourcesText, setSourcesText] = useState(initialDefaults.sourcesText);
  const [pickedSource, setPickedSource] = useState("");
  const [inlineCsvStatus, setInlineCsvStatus] = useState<string | null>(null);
  const [inlineCsvWarning, setInlineCsvWarning] = useState<string | null>(null);
  const inlineCsvReadSeqRef = useRef(0);
  const inlineCsvContentByNameRef = useRef<Map<string, string>>(new Map());
  const validationPreviewDigestRef = useRef<string | null>(null);
  const pendingReloadBackupRef = useRef<LocalFormValues | null>(null);
  const [templateSearch, setTemplateSearch] = useState(
    () => readUrlSearchParam("autoSearch") ?? "",
  );
  const [parametersJson, setParametersJson] = useState(initialDefaults.parametersJson);
  const [policyMode, setPolicyMode] = useState<GuidedPolicyModeChoice>(initialDefaults.policyMode);
  const [providerProfileRef, setProviderProfileRef] = useState(initialDefaults.providerProfileRef);
  const [profileClearedNotice, setProfileClearedNotice] = useState<string | null>(null);
  const [budgetMicrosText, setBudgetMicrosText] = useState(initialDefaults.budgetMicrosText);
  const [policyRefsText, setPolicyRefsText] = useState(initialDefaults.policyRefsText);

  const [draftId, setDraftId] = useState(() => initialUrlDraftId ?? newUuid());
  const activeDraftIdRef = useRef(draftId);
  activeDraftIdRef.current = draftId;
  const hydrationSeqRef = useRef(0);
  const activeHydrationTargetRef = useRef<string | null>(null);
  const [setupDraftRevision, setSetupDraftRevision] = useState<number>(0);
  const setupDraftRevisionRef = useRef(setupDraftRevision);
  setupDraftRevisionRef.current = setupDraftRevision;
  const [draftState, setDraftState] = useState<GuidedDraftLifecycleState>("uncreated");
  const [hasUnsavedEdits, setHasUnsavedEdits] = useState(false);
  const [draftContentHash, setDraftContentHash] = useState<string | null>(null);
  const draftContentHashRef = useRef(draftContentHash);
  draftContentHashRef.current = draftContentHash;
  const [validationId, setValidationId] = useState<string | null>(null);
  const [validationReport, setValidationReport] = useState<ValidationReportSummary | null>(null);
  const [validationQueryError, setValidationQueryError] = useState<string | null>(null);
  const [previewDigest, setPreviewDigest] = useState<string | null>(null);
  const [setupPreview, setSetupPreview] = useState<SetupPreviewState>({ status: "idle" });
  const [appliedReceipt, setAppliedReceipt] = useState<CommandReceipt | null>(null);
  const [receiptRejection, setReceiptRejection] = useState<GuidedReceiptRejection | null>(null);
  const [staleRecoveryError, setStaleRecoveryError] = useState<StaleRecoveryError | null>(null);
  const [resumeNotice, setResumeNotice] = useState<string | null>(null);
  const [hydrationStatus, setHydrationStatus] = useState<HydrationStatus>({ kind: "idle" });
  const [confirmReloadOpen, setConfirmReloadOpen] = useState(false);
  const [confirmNewDraftOpen, setConfirmNewDraftOpen] = useState(false);
  const [discardedLocalEdits, setDiscardedLocalEdits] = useState<LocalFormValues | null>(null);
  const [projectSwitchNotice, setProjectSwitchNotice] = useState<string | null>(null);
  const [lastSavedSnapshot, setLastSavedSnapshot] = useState<GuidedDraftFormSnapshot | null>(null);
  const [recovering, setRecovering] = useState(false);
  const [automationId, setAutomationId] = useState<string | null>(null);
  const [technicalDetailsOpen, setTechnicalDetailsOpen] = useState(false);

  const isValidationPassing = validationReport?.status === "valid" && validationQueryError === null;
  const hydrationBlocking = hydrationStatus.kind !== "idle";

  const queryRequest = useMemo<GuiQueryInput>(
    () => ({ project_id: projectId, payload: {} }),
    [projectId],
  );
  const templatesRead = useIpcRead(
    transport,
    "ListGuidedTemplates",
    queryRequest,
    decodeTemplates,
    attempt,
  );
  const availableTemplates =
    templatesRead.state === "ready" ? templatesRead.data : templatesRead.previousData;
  const defaultTemplate =
    availableTemplates?.find((tpl) => tpl.recommended) ?? availableTemplates?.[0];
  const selectedTemplate = templateChoice ?? defaultTemplate?.id ?? "template.reconcile-csv";
  const selectedTemplateRow = availableTemplates?.find((tpl) => tpl.id === selectedTemplate);
  const normalizedTemplateQuery = useMemo(
    () => normalizeTemplateSearch(templateSearch),
    [templateSearch],
  );
  const selectedTemplateHiddenByFilter = useMemo(() => {
    if (!normalizedTemplateQuery || !availableTemplates || !selectedTemplateRow) {
      return false;
    }
    return !availableTemplates.some(
      (tpl) =>
        tpl.id === selectedTemplateRow.id &&
        normalizeTemplateSearch(`${tpl.label} ${tpl.summary}`).includes(normalizedTemplateQuery),
    );
  }, [availableTemplates, normalizedTemplateQuery, selectedTemplateRow]);
  const refresh = useCallback(() => {
    setAttempt((n) => n + 1);
    setProfilesAttempt((n) => n + 1);
  }, []);
  const templateCatalogStatus: "ready" | "loading" | "error" | "empty" =
    templatesRead.state === "loading" && !availableTemplates?.length
      ? "loading"
      : templatesRead.state === "error" && !availableTemplates?.length
        ? "error"
        : (availableTemplates?.length ?? 0) === 0
          ? "empty"
          : "ready";

  const parsedParameters = parseParametersObject(parametersJson);
  const parsedBudget = parseOptionalMicros(budgetMicrosText);
  const formValidationError = !parsedParameters.ok
    ? parsedParameters.error
    : !parsedBudget.ok
      ? parsedBudget.error
      : null;

  // AUI-1156 & AUI-3105 : détermine les étapes réellement atteignables
  const canReachStep = useCallback(
    (target: StepNumber): boolean => {
      if (target === 1) return true;
      if (draftState === "uncreated") return false;
      if (target === 4) {
        return (
          draftState === "applied" ||
          (setupDraftRevision > 0 &&
            !hasUnsavedEdits &&
            validationId !== null &&
            isValidationPassing)
        );
      }
      if (target === 5) {
        return (
          draftState === "applied" ||
          (setupDraftRevision > 0 &&
            !hasUnsavedEdits &&
            validationId !== null &&
            isValidationPassing &&
            previewDigest !== null)
        );
      }
      return true;
    },
    [
      draftState,
      hasUnsavedEdits,
      isValidationPassing,
      previewDigest,
      setupDraftRevision,
      validationId,
    ],
  );

  const effectiveStep: StepNumber = draftState === "uncreated" ? 1 : step;

  // AUI-1167 : synchronise autoDraft + étape effective dans l'URL
  useUrlSearchParamSync({
    autoStep: effectiveStep === 1 ? null : String(effectiveStep),
    autoDraft: draftState !== "uncreated" ? draftId : null,
    autoTemplate: templateChoice,
    autoSearch: templateSearch.trim() || null,
    autoTools: showDataTools ? "csv" : null,
  });

  const navigateToStep = useCallback(
    (nextStep: StepNumber, pushHistory = true) => {
      setStep(nextStep);
      if (pushHistory && typeof window !== "undefined") {
        try {
          const params = new URLSearchParams(window.location.search);
          if (nextStep === 1) {
            params.delete("autoStep");
          } else {
            params.set("autoStep", String(nextStep));
          }
          if (draftState !== "uncreated" && activeDraftIdRef.current) {
            params.set("autoDraft", activeDraftIdRef.current);
          }
          const search = params.toString();
          const url = `${window.location.pathname}${search ? `?${search}` : ""}`;
          window.history.pushState(window.history.state, "", url);
        } catch {
          // Ignore environments without History API
        }
      }
    },
    [draftState],
  );

  useEffect(() => {
    if (!autoFocusHeading) {
      return;
    }
    const el = headingElRef.current;
    if (el) {
      el.focus();
      if (typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "start" });
      }
    }
  }, [autoFocusHeading, headingElRef, resumeDraft?.nonce]);

  // AUI-1168 : déplace le focus vers le titre de la nouvelle étape lors d'un changement d'étape
  const previousEffectiveStepRef = useRef<StepNumber>(effectiveStep);
  useEffect(() => {
    if (previousEffectiveStepRef.current === effectiveStep) {
      return;
    }
    previousEffectiveStepRef.current = effectiveStep;
    const target = stepHeadingRef.current ?? templateStepRef.current;
    target?.focus();
  }, [effectiveStep]);

  const applySnapshotToForm = useCallback(
    (snap: GuidedDraftFormSnapshot, verifiedValidation: ValidationReportSummary | null) => {
      const proofsVerified = verifiedValidation?.status === "valid" && snap.validationId !== null;
      const retainedValidationId = proofsVerified ? snap.validationId : null;
      const retainedPreviewDigest = proofsVerified ? snap.previewDigest : null;
      ++proofVersion.current;
      activeDraftIdRef.current = snap.draftId;
      setDraftId(snap.draftId);
      setSelectedTemplate(snap.templateId);
      setDraftName(snap.name);
      setGoalText(snap.goalText);
      setCompletionCriteriaText(snap.completionCriteriaText);
      setSourcesText(snap.sourcesText);
      setParametersJson(snap.parametersJson);
      setPolicyMode(snap.policyMode);
      setProviderProfileRef(snap.providerProfileRef);
      setProfileClearedNotice(null);
      setBudgetMicrosText(snap.budgetMicrosText);
      setPolicyRefsText(snap.policyRefsText);
      setupDraftRevisionRef.current = snap.revision;
      setSetupDraftRevision(snap.revision);
      setDraftState(snap.state);
      draftContentHashRef.current = snap.contentHash;
      setDraftContentHash(snap.contentHash);
      setValidationId(retainedValidationId);
      setValidationReport(verifiedValidation);
      setValidationQueryError(null);
      setPreviewDigest(retainedPreviewDigest);
      setHasUnsavedEdits(false);
      setLastSavedSnapshot({
        ...snap,
        validationId: retainedValidationId,
        previewDigest: retainedPreviewDigest,
      });
    },
    [],
  );

  const hydrateDraftFromDaemon = useCallback(
    async (
      targetDraftId: string,
      fallbackMeta?: GuidedResumeTarget | null,
      options?: {
        readonly explicitRequest?: boolean;
        readonly preserveLocalOnError?: boolean;
      },
    ) => {
      const requestSeq = ++hydrationSeqRef.current;
      const isCurrentRequest = (): boolean => hydrationSeqRef.current === requestSeq;
      const switchingDraft = activeDraftIdRef.current !== targetDraftId;
      activeHydrationTargetRef.current = targetDraftId;
      const cached = loadGuidedDraftSnapshot(transport, targetDraftId);
      setHydrationStatus({ kind: "loading", draftId: targetDraftId });
      if (switchingDraft) {
        ++proofVersion.current;
        setValidationId(null);
        setValidationReport(null);
        setValidationQueryError(null);
        setPreviewDigest(null);
        setSetupPreview({ status: "idle" });
        setAppliedReceipt(null);
        setReceiptRejection(null);
        setStaleRecoveryError(null);
        setResumeNotice(null);
        setHasUnsavedEdits(false);
        if (cached && fallbackMeta) {
          applySnapshotToForm({ ...cached, validationId: null, previewDigest: null }, null);
        } else if (fallbackMeta) {
          const fallbackTpl = fallbackMeta.templateVersionId
            ? stripTemplateVersion(fallbackMeta.templateVersionId)
            : "template.reconcile-csv";
          const defaults = defaultFieldsForTemplate(fallbackTpl);
          setDraftId(fallbackMeta.draftId);
          setSelectedTemplate(fallbackTpl);
          setDraftName(
            fallbackMeta.name && fallbackMeta.name !== fallbackMeta.draftId
              ? fallbackMeta.name
              : "",
          );
          setGoalText(defaults.goalText);
          setCompletionCriteriaText(defaults.completionCriteriaText);
          setSourcesText(defaults.sourcesText);
          setParametersJson(defaults.parametersJson);
          setPolicyMode(defaults.policyMode);
          setProviderProfileRef(defaults.providerProfileRef);
          setBudgetMicrosText(defaults.budgetMicrosText);
          setPolicyRefsText(defaults.policyRefsText);
          setDraftContentHash(null);
          // AUI-1161 : ne pas confirmer une révision de secours tant que la lecture distante n'a pas réussi
          setSetupDraftRevision(0);
          setDraftState(fallbackMeta.state === "applied" ? "applied" : "draft");
          setLastSavedSnapshot(null);
        }
      }

      try {
        const resp = await transport.executeQuery("GetGuidedSetupDraft", {
          project_id: projectId,
          payload: { draft_id: targetDraftId },
        });
        if (!isCurrentRequest()) {
          return;
        }
        const rec = asRecord(resp.result);
        const rawServerRev = readOptionalNumber(rec, "revision");
        if (!fallbackMeta && (rawServerRev === null || rawServerRev <= 0)) {
          activeHydrationTargetRef.current = null;
          setHydrationStatus({ kind: "idle" });
          return;
        }
        const rev = rawServerRev ?? cached?.revision ?? 1;
        const stateRaw = readString(rec, "state", cached?.state ?? "draft");
        const nextState: "draft" | "applied" = stateRaw === "applied" ? "applied" : "draft";
        // AUI-4588 : distinguer ouverture explicite (?autoDraft=) d’une reprise automatique d’un brouillon déjà appliqué.
        if (!fallbackMeta && nextState === "applied" && !options?.explicitRequest) {
          clearLastGuidedDraftId(transport, projectId);
          const freshId = newUuid();
          activeHydrationTargetRef.current = null;
          activeDraftIdRef.current = freshId;
          setDraftId(freshId);
          setDraftState("uncreated");
          setSetupDraftRevision(0);
          setHydrationStatus({ kind: "idle" });
          return;
        }
        const serverHash = readOptionalString(rec, "content_hash") ?? cached?.contentHash ?? null;
        const hasName = "name" in rec;
        const serverName = readOptionalString(rec, "name");
        const resolvedName = hasName
          ? serverName && serverName !== targetDraftId
            ? serverName
            : ""
          : (cached?.name ?? "");
        const rawTplVer =
          readOptionalString(rec, "template_version_id") ?? readOptionalString(rec, "template_id");
        const fallbackTpl = fallbackMeta?.templateVersionId
          ? stripTemplateVersion(fallbackMeta.templateVersionId)
          : selectedTemplate;
        const resolvedTemplate = rawTplVer
          ? stripTemplateVersion(rawTplVer)
          : (cached?.templateId ?? fallbackTpl);
        const defaults = defaultFieldsForTemplate(resolvedTemplate);

        // `GUI-002` : lorsque la projection `GetGuidedSetupDraft` provient du daemon (`draft_id` +
        // `revision`), l'absence de `provider_profile_ref` ou `budget_micros` (omis par
        // `skip_serializing_if = "Option::is_none"`) traduit un effacement réel et ne doit jamais
        // retomber sur `cached` ni sur les valeurs par défaut du template.
        const hasDaemonDraftRecord = typeof rec.draft_id === "string" && rawServerRev !== null;
        const serverGoal =
          "goal" in rec
            ? typeof rec.goal === "string"
              ? rec.goal
              : ""
            : (cached?.goalText ?? defaults.goalText);
        const serverCriteria =
          "completion_criteria" in rec
            ? (stringListField(rec, "completion_criteria") ?? "")
            : (cached?.completionCriteriaText ?? defaults.completionCriteriaText);
        const serverSources =
          "sources" in rec
            ? (stringListField(rec, "sources") ?? "")
            : (cached?.sourcesText ?? defaults.sourcesText);
        const serverParams =
          "parameters" in rec
            ? asOptionalRecord(rec.parameters)
              ? JSON.stringify(rec.parameters, null, 2)
              : "{}"
            : (cached?.parametersJson ?? defaults.parametersJson);
        const serverPolicyMode =
          "model_policy" in rec
            ? normalizePolicyChoice(readOptionalString(rec, "model_policy"))
            : (cached?.policyMode ?? defaults.policyMode);
        const serverProvider =
          "provider_profile_ref" in rec
            ? (readOptionalString(rec, "provider_profile_ref") ?? "")
            : hasDaemonDraftRecord
              ? ""
              : (cached?.providerProfileRef ?? defaults.providerProfileRef);
        const serverBudget = readOptionalNumber(rec, "budget_micros");
        const resolvedBudget =
          "budget_micros" in rec
            ? serverBudget !== null
              ? String(serverBudget)
              : ""
            : hasDaemonDraftRecord
              ? ""
              : (cached?.budgetMicrosText ?? defaults.budgetMicrosText);
        const serverPolicyRefs =
          "policy_refs" in rec
            ? (stringListField(rec, "policy_refs") ?? "")
            : (cached?.policyRefsText ?? defaults.policyRefsText);

        const sameRevision = cached === null ? true : cached.revision === rev;
        const sameHash =
          cached === null
            ? true
            : !serverHash || !cached.contentHash || cached.contentHash === serverHash;
        const proofsStillValid = sameRevision && sameHash;

        // S-01 : jamais rec.validation_receipt_id comme validation_id ; vérifier GetGuidedSetupValidation
        let resolvedValidationId: string | null = null;
        let resolvedValidationReport: ValidationReportSummary | null = null;
        let resolvedPreviewDigest: string | null = null;
        let validationMismatch = false;

        if (proofsStillValid && rev > 0) {
          try {
            const valResp = await transport.executeQuery("GetGuidedSetupValidation", {
              project_id: projectId,
              payload: {
                draft_id: targetDraftId,
                draft_revision: rev,
              },
            });
            if (!isCurrentRequest()) {
              return;
            }
            const decodedVal = decodeGuidedValidationResult(valResp.result);
            const valRevMatches =
              decodedVal.draftRevision === null || decodedVal.draftRevision === rev;
            const valHashMatches =
              !serverHash ||
              (decodedVal.contentHash !== null && decodedVal.contentHash === serverHash);
            if (
              decodedVal.report.status === "valid" &&
              decodedVal.validationId !== null &&
              valRevMatches &&
              valHashMatches
            ) {
              resolvedValidationId = decodedVal.validationId;
              resolvedValidationReport = decodedVal.report;
              const candidateDigest =
                readOptionalString(rec, "preview_hash") ?? cached?.previewDigest ?? null;
              if (
                candidateDigest !== null &&
                (!decodedVal.previewDigest || candidateDigest === decodedVal.previewDigest)
              ) {
                resolvedPreviewDigest = candidateDigest;
              }
            } else {
              validationMismatch = true;
              if (decodedVal.report.status !== "valid" && valRevMatches && valHashMatches) {
                resolvedValidationReport = decodedVal.report;
              }
            }
          } catch {
            validationMismatch = true;
          }
        }

        const nextSnapshot: GuidedDraftFormSnapshot = {
          draftId: targetDraftId,
          projectId,
          templateId: resolvedTemplate,
          name: resolvedName,
          goalText: serverGoal,
          completionCriteriaText: serverCriteria,
          sourcesText: serverSources,
          parametersJson: serverParams,
          policyMode: serverPolicyMode,
          providerProfileRef: serverProvider,
          budgetMicrosText: resolvedBudget,
          policyRefsText: serverPolicyRefs,
          revision: rev,
          state: nextState,
          contentHash: serverHash,
          validationId: resolvedValidationId,
          previewDigest: resolvedPreviewDigest,
        };
        saveGuidedDraftSnapshot(transport, nextSnapshot);
        applySnapshotToForm(nextSnapshot, resolvedValidationReport);
        activeHydrationTargetRef.current = null;
        setHydrationStatus({ kind: "idle" });
        if (options?.preserveLocalOnError && pendingReloadBackupRef.current) {
          setDiscardedLocalEdits(pendingReloadBackupRef.current);
          pendingReloadBackupRef.current = null;
        }
        if (nextState === "applied" && options?.explicitRequest) {
          setStep(5);
          setResumeNotice(t("ui.spaces.AutomationsSpace.cette_preparation_a_deja_ete_a0d4db"));
        } else if (
          (cached !== null && (!sameRevision || !sameHash)) ||
          (validationMismatch && cached?.validationId)
        ) {
          setResumeNotice(
            t("ui.spaces.AutomationsSpace.version_distante_relue_rev_p_6de2f6", {
              p0: String(rev),
            }),
          );
        } else {
          setResumeNotice(null);
        }
        return rev;
      } catch (error) {
        if (isCurrentRequest()) {
          activeHydrationTargetRef.current = null;
          const details = extractErrorDetails(error);
          if (cached && fallbackMeta && !options?.preserveLocalOnError) {
            applySnapshotToForm({ ...cached, validationId: null, previewDigest: null }, null);
          }
          // AUI-1161 & AUI-4581 : signale explicitement l'échec, préserve les modifications locales si demandé et suspend les sauvegardes.
          setHydrationStatus({
            kind: "error",
            draftId: targetDraftId,
            message: details.message,
            fallbackMeta: fallbackMeta ?? null,
            usingLocalCache: Boolean(cached),
            ...(options?.preserveLocalOnError ? { preserveLocalOnError: true } : {}),
          });
        }
      }
    },
    [applySnapshotToForm, projectId, selectedTemplate, transport, t],
  );

  // AUI-1167 : réconcilie autoDraft et autoStep sur popstate et hydrate les métadonnées manquantes
  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handlePopState = () => {
      const targetStep = parseStepParam(readUrlSearchParam("autoStep"));
      const rawDraft = readUrlSearchParam("autoDraft");
      const urlDraftId = rawDraft && isValidUuid(rawDraft) ? rawDraft.trim() : null;
      setStep(targetStep);
      if (urlDraftId && urlDraftId !== activeDraftIdRef.current) {
        if (activeHydrationTargetRef.current !== urlDraftId) {
          void hydrateDraftFromDaemon(urlDraftId, null, { explicitRequest: true });
        }
      } else if (
        activeHydrationTargetRef.current !== null &&
        (!urlDraftId || urlDraftId === activeDraftIdRef.current)
      ) {
        hydrationSeqRef.current += 1;
        activeHydrationTargetRef.current = null;
        setHydrationStatus({ kind: "idle" });
      }
    };
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, [hydrateDraftFromDaemon]);

  // AUI-1162 : isole l'état du formulaire par projet sans fuite lors d'une bascule A -> B sans démontage
  const savedProjectStatesRef = useRef<Map<string, SavedProjectDraftState>>(new Map());
  const previousProjectIdRef = useRef<string | null>(projectId);
  const currentProjectSnapshotRef = useRef<SavedProjectDraftState>({
    draftId,
    setupDraftRevision,
    draftState,
    hasUnsavedEdits,
    draftContentHash,
    validationId,
    validationReport,
    previewDigest,
    lastSavedSnapshot,
    step,
    templateChoice,
    draftName,
    goalText,
    completionCriteriaText,
    sourcesText,
    parametersJson,
    policyMode,
    providerProfileRef,
    budgetMicrosText,
    policyRefsText,
  });
  currentProjectSnapshotRef.current = {
    draftId,
    setupDraftRevision,
    draftState,
    hasUnsavedEdits,
    draftContentHash,
    validationId,
    validationReport,
    previewDigest,
    lastSavedSnapshot,
    step,
    templateChoice,
    draftName,
    goalText,
    completionCriteriaText,
    sourcesText,
    parametersJson,
    policyMode,
    providerProfileRef,
    budgetMicrosText,
    policyRefsText,
  };

  const hydratedNonceRef = useRef<number | null>(null);
  const urlDraftHydratedRef = useRef(false);

  useEffect(() => {
    if (previousProjectIdRef.current === projectId) {
      return;
    }
    const prevKey = previousProjectIdRef.current ?? "__global__";
    const nextKey = projectId ?? "__global__";
    const prevState = currentProjectSnapshotRef.current;
    const prevDefaults = defaultFieldsForTemplate(
      prevState.templateChoice ?? "template.reconcile-csv",
    );
    const hadLocalProgress =
      prevState.draftState !== "uncreated" ||
      prevState.hasUnsavedEdits ||
      prevState.draftName.trim().length > 0 ||
      prevState.goalText !== prevDefaults.goalText ||
      prevState.sourcesText.trim().length > 0;

    if (hadLocalProgress) {
      savedProjectStatesRef.current.set(prevKey, prevState);
      setProjectSwitchNotice(
        translate("ui.spaces.AutomationsSpace.contexte_de_projet_change_le_44398b"),
      );
    } else {
      savedProjectStatesRef.current.delete(prevKey);
      setProjectSwitchNotice(null);
    }

    previousProjectIdRef.current = projectId;
    hydratedNonceRef.current = null;
    hydrationSeqRef.current += 1;
    activeHydrationTargetRef.current = null;
    ++proofVersion.current;
    setSetupPreview({ status: "idle" });
    setAppliedReceipt(null);
    setReceiptRejection(null);
    setStaleRecoveryError(null);
    setResumeNotice(null);
    setHydrationStatus({ kind: "idle" });
    setConfirmReloadOpen(false);
    setConfirmNewDraftOpen(false);
    setDiscardedLocalEdits(null);
    pendingReloadBackupRef.current = null;
    validationPreviewDigestRef.current = null;
    inlineCsvReadSeqRef.current += 1;
    inlineCsvContentByNameRef.current.clear();
    setInlineCsvStatus(null);
    setInlineCsvWarning(null);
    setAutomationId(null);

    const restored = savedProjectStatesRef.current.get(nextKey);
    if (restored) {
      activeDraftIdRef.current = restored.draftId;
      setDraftId(restored.draftId);
      setSetupDraftRevision(restored.setupDraftRevision);
      setDraftState(restored.draftState);
      setHasUnsavedEdits(restored.hasUnsavedEdits);
      setDraftContentHash(restored.draftContentHash);
      setValidationId(restored.validationId);
      setValidationReport(restored.validationReport);
      setValidationQueryError(null);
      setPreviewDigest(restored.previewDigest);
      setLastSavedSnapshot(restored.lastSavedSnapshot);
      setSelectedTemplate(restored.templateChoice);
      setDraftName(restored.draftName);
      setGoalText(restored.goalText);
      setCompletionCriteriaText(restored.completionCriteriaText);
      setSourcesText(restored.sourcesText);
      setParametersJson(restored.parametersJson);
      setPolicyMode(restored.policyMode);
      setProviderProfileRef(restored.providerProfileRef);
      setBudgetMicrosText(restored.budgetMicrosText);
      setPolicyRefsText(restored.policyRefsText);
      setStep(restored.step);
      return;
    }

    const freshId = newUuid();
    const freshDefaults = defaultFieldsForTemplate("template.reconcile-csv");
    activeDraftIdRef.current = freshId;
    setDraftId(freshId);
    setSetupDraftRevision(0);
    setDraftState("uncreated");
    setHasUnsavedEdits(false);
    setDraftContentHash(null);
    setValidationId(null);
    setValidationReport(null);
    setValidationQueryError(null);
    setPreviewDigest(null);
    setLastSavedSnapshot(null);
    setSelectedTemplate(null);
    setDraftName("");
    setGoalText(freshDefaults.goalText);
    setCompletionCriteriaText(freshDefaults.completionCriteriaText);
    setSourcesText(freshDefaults.sourcesText);
    setPickedSource("");
    setParametersJson(freshDefaults.parametersJson);
    setPolicyMode(freshDefaults.policyMode);
    setProviderProfileRef(freshDefaults.providerProfileRef);
    setProfileClearedNotice(null);
    setBudgetMicrosText(freshDefaults.budgetMicrosText);
    setPolicyRefsText(freshDefaults.policyRefsText);
    setStep(1);
  }, [projectId]);

  useEffect(() => {
    if (resumeDraft && hydratedNonceRef.current !== resumeDraft.nonce) {
      hydratedNonceRef.current = resumeDraft.nonce;
      void hydrateDraftFromDaemon(resumeDraft.draftId, resumeDraft, { explicitRequest: true });
      return;
    }
    if (!resumeDraft && initialUrlDraftId && !urlDraftHydratedRef.current) {
      urlDraftHydratedRef.current = true;
      hydratedNonceRef.current = -2;
      void hydrateDraftFromDaemon(initialUrlDraftId, null, { explicitRequest: true });
      return;
    }
    if (!resumeDraft && embeddedInOverview && hydratedNonceRef.current === null) {
      hydratedNonceRef.current = -1;
      const lastId = getLastGuidedDraftId(transport, projectId);
      if (lastId) {
        void hydrateDraftFromDaemon(lastId, null, { explicitRequest: false });
      }
    }
  }, [
    embeddedInOverview,
    hydrateDraftFromDaemon,
    initialUrlDraftId,
    projectId,
    resumeDraft,
    transport,
  ]);

  const buildLocalDraftSnapshot = useCallback(
    (
      targetDraftId: string,
      revision: number,
      state: "draft" | "applied",
      contentHash: string | null,
    ): GuidedDraftFormSnapshot => ({
      draftId: targetDraftId,
      projectId,
      templateId: selectedTemplate,
      name: draftName.trim(),
      goalText,
      completionCriteriaText,
      sourcesText,
      parametersJson,
      policyMode,
      providerProfileRef,
      budgetMicrosText,
      policyRefsText,
      revision,
      state,
      contentHash,
      validationId: null,
      previewDigest: null,
    }),
    [
      budgetMicrosText,
      completionCriteriaText,
      draftName,
      goalText,
      parametersJson,
      policyMode,
      policyRefsText,
      projectId,
      providerProfileRef,
      selectedTemplate,
      sourcesText,
    ],
  );

  const cmd = useWorkflowCommand(
    projectId,
    transport,
    (operation, receipt) => {
      if (!isSuccessReceiptState(receipt.state)) {
        return;
      }
      if (operation === "CreateGuidedSetupDraft") {
        ++proofVersion.current;
        const nextRev = receipt.new_revision > 0 ? receipt.new_revision : 1;
        const targetId = receipt.aggregate_id || draftId;
        setDraftId(targetId);
        setSetupDraftRevision(nextRev);
        setDraftState("draft");
        setHasUnsavedEdits(false);
        setDiscardedLocalEdits(null);
        setValidationId(null);
        setValidationReport(null);
        setValidationQueryError(null);
        setPreviewDigest(null);
        setSetupPreview({ status: "idle" });
        setAppliedReceipt(null);
        setReceiptRejection(null);
        setStaleRecoveryError(null);
        const snap = buildLocalDraftSnapshot(targetId, nextRev, "draft", draftContentHash);
        saveGuidedDraftSnapshot(transport, snap);
        setLastSavedSnapshot(snap);
        onDraftChanged?.();
      } else if (operation === "SaveGuidedSetupDraft") {
        ++proofVersion.current;
        const nextRev = receipt.new_revision > 0 ? receipt.new_revision : setupDraftRevision + 1;
        setSetupDraftRevision(nextRev);
        setHasUnsavedEdits(false);
        setDiscardedLocalEdits(null);
        setDraftContentHash(null);
        setValidationId(null);
        setValidationReport(null);
        setValidationQueryError(null);
        setPreviewDigest(null);
        setSetupPreview({ status: "idle" });
        setReceiptRejection(null);
        setStaleRecoveryError(null);
        const snap = buildLocalDraftSnapshot(draftId, nextRev, "draft", null);
        saveGuidedDraftSnapshot(transport, snap);
        setLastSavedSnapshot(snap);
        onDraftChanged?.();
      } else if (operation === "ValidateGuidedSetup") {
        if (receipt.new_revision > 0) {
          setSetupDraftRevision(receipt.new_revision);
        }
        setReceiptRejection(null);
        setStaleRecoveryError(null);
        onDraftChanged?.();
      } else if (operation === "ApplyGuidedSetup") {
        ++proofVersion.current;
        const nextRev = receipt.new_revision > 0 ? receipt.new_revision : setupDraftRevision;
        if (receipt.new_revision > 0) {
          setSetupDraftRevision(receipt.new_revision);
        }
        setDraftState("applied");
        setAppliedReceipt(receipt);
        setReceiptRejection(null);
        setStaleRecoveryError(null);
        updateGuidedDraftProofs(transport, draftId, { revision: nextRev, state: "applied" });
        onApplied?.(receipt);
        onDraftChanged?.();
      }
      refresh();
    },
    (operation, details) => {
      if (
        (operation === "ApplyGuidedSetup" ||
          operation === "ValidateGuidedSetup" ||
          operation === "SaveGuidedSetupDraft") &&
        isGuidedStaleError(details)
      ) {
        setValidationId(null);
        setValidationReport(null);
        setValidationQueryError(null);
        setPreviewDigest(null);
        setReceiptRejection(null);
        setStaleRecoveryError({
          code: details.code,
          reasonCode: details.reasonCode,
          message: details.message,
        });
      }
    },
    (operation, receipt) => {
      if (
        operation === "CreateGuidedSetupDraft" ||
        operation === "SaveGuidedSetupDraft" ||
        operation === "ValidateGuidedSetup" ||
        operation === "ApplyGuidedSetup"
      ) {
        if (operation === "ApplyGuidedSetup") {
          setAppliedReceipt(null);
        }
        setReceiptRejection({
          operation,
          state: receipt.state,
          receiptId: receipt.receipt_id,
          resultRef: receipt.result_ref ?? null,
        });
      }
      refresh();
    },
  );

  const sourcesRequest = useMemo<GuiQueryInput | null>(
    () => (effectiveStep === 2 && projectId ? { project_id: projectId, payload: {} } : null),
    [effectiveStep, projectId],
  );
  const projectSources = useIpcRead(
    transport,
    "GetProject",
    sourcesRequest,
    decodeSourceOptions,
    sourcesAttempt,
  );
  const knownSources = projectSources.state === "ready" ? projectSources.data : [];
  const effectiveMode = policyMode || selectedTemplateRow?.mode || null;
  const effectiveModelPolicy = mapModeToModelPolicy(effectiveMode);
  const profilesEnabled = effectiveStep === 3 && effectiveModelPolicy === "allowed_bounded";
  const personalProfiles = usePaginatedProviderProfiles(
    transport,
    null,
    profilesEnabled && !workspaceScoped,
    profilesAttempt,
  );
  const projectProfiles = usePaginatedProviderProfiles(
    transport,
    projectId,
    profilesEnabled && Boolean(projectId),
    profilesAttempt,
  );
  const personalProfilesError =
    profilesEnabled && !workspaceScoped && personalProfiles.state === "error"
      ? (personalProfiles.message ?? t("ui.spaces.AutomationsSpace.erreur_de_lecture_5dcc9f"))
      : null;
  const projectProfilesError =
    profilesEnabled && Boolean(projectId) && projectProfiles.state === "error"
      ? (projectProfiles.message ?? t("ui.spaces.AutomationsSpace.erreur_de_lecture_5dcc9f"))
      : null;
  const allProfilesFailed = Boolean(
    (personalProfilesError && (!projectId || projectProfilesError)) ||
    (workspaceScoped && Boolean(projectId) && projectProfilesError),
  );
  const anyProfilesError = Boolean(personalProfilesError || projectProfilesError);
  const anyProfilesTruncated =
    (!workspaceScoped && personalProfiles.truncated) || projectProfiles.truncated;
  const rawProfiles = [
    ...projectProfiles.profiles,
    ...(workspaceScoped ? [] : personalProfiles.profiles),
  ];
  // AUI-1165 : exclut les profils révoqués ou suspendus du sélecteur de supervision
  const eligibleProfiles = rawProfiles.filter(
    (profile) => profile.subjectStatus !== "revoked" && profile.subjectStatus !== "suspended",
  );
  const selectedProfileIneligible =
    providerProfileRef.trim().length > 0 &&
    rawProfiles.some(
      (profile) =>
        profile.reference === providerProfileRef.trim() &&
        (profile.subjectStatus === "revoked" || profile.subjectStatus === "suspended"),
    );
  const profileOptions = Array.from(
    new Map(
      eligibleProfiles.map((profile) => [
        profile.reference,
        {
          value: profile.reference,
          label: profile.model,
          description: `${formatEnumLabel(profile.provider)} · ${formatEnumLabel(profile.qualification)} · v${String(profile.version)}`,
          keywords: [profile.id, profile.reference],
        },
      ]),
    ).values(),
  );
  // AUI-1164 : n'inclut que les requêtes réellement demandées dans l'état de chargement
  const profilesLoading =
    (profilesEnabled && !workspaceScoped && personalProfiles.state === "loading") ||
    (profilesEnabled && Boolean(projectId) && projectProfiles.state === "loading");

  const invalidateValidationAndPreview = useCallback(
    (markUnsaved: boolean) => {
      // AUI-2890 : en lecture seule, aucune interaction locale ne doit détruire les preuves vérifiées
      if (readOnlySession) {
        return;
      }
      ++proofVersion.current;
      setValidationId(null);
      setValidationReport(null);
      setValidationQueryError(null);
      setPreviewDigest(null);
      setSetupPreview({ status: "idle" });
      setReceiptRejection(null);
      setStaleRecoveryError(null);
      setDiscardedLocalEdits(null);
      if (markUnsaved && draftState === "draft") {
        setHasUnsavedEdits(true);
      }
    },
    [draftState, readOnlySession],
  );

  const handleSelectTemplate = useCallback(
    (nextTemplateId: string) => {
      if (readOnlySession || nextTemplateId === selectedTemplate) return;
      ++proofVersion.current;
      const previousDefaults = defaultFieldsForTemplate(selectedTemplate);
      const nextDefaults = defaultFieldsForTemplate(nextTemplateId);
      const nextTemplate =
        templatesRead.state === "ready"
          ? templatesRead.data.find((tpl) => tpl.id === nextTemplateId)
          : undefined;
      setGoalText((value) =>
        value === previousDefaults.goalText || !value.trim()
          ? nextDefaults.goalText || nextTemplate?.label || ""
          : value,
      );
      setCompletionCriteriaText((value) =>
        value === previousDefaults.completionCriteriaText
          ? nextDefaults.completionCriteriaText
          : value,
      );
      setSelectedTemplate(nextTemplateId);
      const nextPolicy = mapModeToModelPolicy(policyMode || nextTemplate?.mode || null);
      if (nextPolicy !== "allowed_bounded" && providerProfileRef.trim()) {
        setProviderProfileRef("");
        setProfileClearedNotice(
          t("ui.spaces.AutomationsSpace.profil_fournisseur_retire_ca_9f1051"),
        );
      }
      if (draftState !== "uncreated" || setupDraftRevision > 0) {
        setDraftId(newUuid());
        setSetupDraftRevision(0);
        setDraftState("uncreated");
        setDraftContentHash(null);
        setAppliedReceipt(null);
        setLastSavedSnapshot(null);
      }
      setHasUnsavedEdits(false);
      setValidationId(null);
      setValidationReport(null);
      setValidationQueryError(null);
      setPreviewDigest(null);
      setSetupPreview({ status: "idle" });
      setReceiptRejection(null);
      setStaleRecoveryError(null);
    },
    [
      draftState,
      policyMode,
      providerProfileRef,
      readOnlySession,
      selectedTemplate,
      setupDraftRevision,
      templatesRead,
      t,
    ],
  );

  const buildDraftPayload = useCallback(
    (includeTemplate: boolean): Record<string, unknown> => {
      const payload: Record<string, unknown> = {};
      if (includeTemplate) {
        payload.template_id = selectedTemplate;
      }
      if (draftName.trim().length > 0 || !includeTemplate) {
        payload.name = draftName.trim();
      }
      payload.goal = goalText;
      payload.completion_criteria = splitNonEmptyLines(completionCriteriaText);
      const sources = splitNonEmptyLines(sourcesText);
      if (sources.length > 0 || !includeTemplate) {
        payload.sources = sources;
      }
      if (
        parsedParameters.ok &&
        (Object.keys(parsedParameters.value).length > 0 || !includeTemplate)
      ) {
        payload.parameters = parsedParameters.value;
      }
      if (effectiveMode) {
        payload.mode = effectiveMode;
      }
      if (effectiveModelPolicy) {
        payload.model_policy = effectiveModelPolicy;
      }
      // AUI-1163 : ne transmet provider_profile_ref que pour une politique allowed_bounded
      const applicableProvider =
        effectiveModelPolicy === "allowed_bounded" ? providerProfileRef.trim() : "";
      if (applicableProvider.length > 0 || !includeTemplate) {
        payload.provider_profile_ref = applicableProvider.length > 0 ? applicableProvider : null;
      }
      if (parsedBudget.ok && (parsedBudget.value !== null || !includeTemplate)) {
        payload.budget_micros = parsedBudget.value;
      }
      const policyRefs = splitNonEmptyLines(policyRefsText);
      if (policyRefs.length > 0 || !includeTemplate) {
        payload.policy_refs = policyRefs;
      }
      return payload;
    },
    [
      completionCriteriaText,
      draftName,
      effectiveMode,
      effectiveModelPolicy,
      goalText,
      parsedBudget,
      parsedParameters,
      policyRefsText,
      providerProfileRef,
      selectedTemplate,
      sourcesText,
    ],
  );

  const syncDraftProjection = useCallback(
    async (
      targetDraftId: string,
      adopt = true,
    ): Promise<{ revision: number; state: string } | null> => {
      const reqProjectId = projectId;
      try {
        const resp = await transport.executeQuery("GetGuidedSetupDraft", {
          project_id: reqProjectId,
          payload: { draft_id: targetDraftId },
        });
        if (scopeRef.current !== reqProjectId || activeDraftIdRef.current !== targetDraftId) {
          return null;
        }
        const rec = asRecord(resp.result);
        const returnedDraftId = readOptionalString(rec, "draft_id");
        const returnedProjectId = readOptionalString(rec, "project_id");
        if (
          (returnedDraftId !== null && returnedDraftId !== targetDraftId) ||
          (returnedProjectId !== null && returnedProjectId !== reqProjectId)
        ) {
          return null;
        }
        const rev = readOptionalNumber(rec, "revision");
        const state = readString(rec, "state", "draft");
        const hash = readOptionalString(rec, "content_hash");
        if (rev === null || rev <= 0) {
          return null;
        }
        if (adopt && rev < setupDraftRevisionRef.current) {
          return null;
        }
        if (adopt && hash) {
          draftContentHashRef.current = hash;
          setDraftContentHash(hash);
          updateGuidedDraftProofs(transport, targetDraftId, { contentHash: hash });
        }
        if (adopt) {
          setupDraftRevisionRef.current = rev;
          setSetupDraftRevision(rev);
          if (state === "applied") {
            setDraftState("applied");
          }
          updateGuidedDraftProofs(transport, targetDraftId, {
            revision: rev,
            state: state === "applied" ? "applied" : "draft",
          });
        }
        return { revision: rev, state };
      } catch {
        return null;
      }
    },
    [projectId, transport],
  );

  const runValidateStep = useCallback(
    async (
      targetDraftId: string,
      expectedRevision: number,
    ): Promise<{ validationId: string; effectiveRevision: number } | null> => {
      const proofRequest = ++proofVersion.current;
      const current = () =>
        proofRequest === proofVersion.current &&
        scopeRef.current === projectId &&
        activeDraftIdRef.current === targetDraftId;
      validationPreviewDigestRef.current = null;
      setValidationQueryError(null);
      setReceiptRejection(null);
      const receipt = await cmd.submitReceipt("ValidateGuidedSetup", {
        projectId,
        aggregateId: targetDraftId,
        expectedRevision,
        payload: {
          draft_id: targetDraftId,
          template_id: selectedTemplate,
        },
      });
      if (!receipt || !current()) {
        return null;
      }
      const effectiveRev = receipt.new_revision > 0 ? receipt.new_revision : expectedRevision;
      const receiptValId = extractValidationIdFromReceipt(receipt);

      try {
        const valQueryPayload: Record<string, unknown> = {
          draft_id: targetDraftId,
          draft_revision: effectiveRev,
        };
        if (receiptValId) {
          valQueryPayload.validation_id = receiptValId;
        }
        const valResponse = await transport.executeQuery("GetGuidedSetupValidation", {
          project_id: projectId,
          payload: valQueryPayload,
        });
        if (!current()) return null;
        const result = asRecord(valResponse.result);
        const decoded = decodeGuidedValidationResult(result, receiptValId);
        const returnedDraftId = readOptionalString(result, "draft_id");
        const returnedValId = readOptionalString(result, "validation_id");
        const returnedReceiptId = readOptionalString(result, "command_receipt_id");
        const returnedTemplateVer = readOptionalString(result, "template_version_id");
        const draftIdentityMismatch =
          returnedDraftId !== targetDraftId ||
          decoded.draftRevision === null ||
          decoded.draftRevision !== effectiveRev;
        const proofIdentityMismatch =
          (receiptValId !== null && returnedValId !== null && returnedValId !== receiptValId) ||
          (returnedReceiptId !== null && returnedReceiptId !== receipt.receipt_id) ||
          (returnedTemplateVer !== null &&
            stripTemplateVersion(returnedTemplateVer) !== selectedTemplate) ||
          (draftContentHashRef.current !== null &&
            decoded.contentHash !== null &&
            decoded.contentHash !== draftContentHashRef.current);
        if (draftIdentityMismatch || proofIdentityMismatch) {
          throw new Error(t("ui.spaces.AutomationsSpace.la_validation_relue_ne_corre_6e1cb6"));
        }
        if (decoded.contentHash) {
          draftContentHashRef.current = decoded.contentHash;
          setDraftContentHash(decoded.contentHash);
        }
        const resolvedValidationId =
          decoded.report.status === "valid" ? decoded.validationId : null;
        validationPreviewDigestRef.current =
          decoded.report.status === "valid" ? decoded.previewDigest : null;
        setValidationId(resolvedValidationId);
        setValidationReport(decoded.report);
        setValidationQueryError(null);
        if (decoded.report.status === "valid" && resolvedValidationId !== null) {
          updateGuidedDraftProofs(transport, targetDraftId, {
            revision: effectiveRev,
            ...(decoded.contentHash ? { contentHash: decoded.contentHash } : {}),
            validationId: resolvedValidationId,
          });
          return { validationId: resolvedValidationId, effectiveRevision: effectiveRev };
        }
        updateGuidedDraftProofs(transport, targetDraftId, { validationId: null });
        return null;
      } catch (error) {
        if (!current()) return null;
        const details = extractErrorDetails(error);
        validationPreviewDigestRef.current = null;
        setValidationId(null);
        setValidationReport(null);
        setValidationQueryError(
          t("ui.spaces.AutomationsSpace.lecture_de_validation_imposs_86ee65", {
            p0: details.message,
          }),
        );
        updateGuidedDraftProofs(transport, targetDraftId, { validationId: null });
        return null;
      }
    },
    [cmd, projectId, selectedTemplate, transport, t],
  );

  const inspectSetupPreview = useCallback(
    async (
      overrideDraftId?: string,
      overrideDraftRevision?: number,
      allowStoreDigest = true,
      assumeSaved = false,
    ): Promise<string | null> => {
      const targetDraftId = overrideDraftId ?? draftId;
      const targetRevision = overrideDraftRevision ?? setupDraftRevision;
      if (targetRevision <= 0 && !overrideDraftId) {
        return null;
      }
      const proofRequest = ++proofVersion.current;
      const current = () =>
        proofRequest === proofVersion.current &&
        scopeRef.current === projectId &&
        activeDraftIdRef.current === targetDraftId;
      setSetupPreview({ status: "loading" });
      try {
        const queryPayload: Record<string, unknown> = {
          draft_id: targetDraftId,
          template_id: selectedTemplate,
        };
        if (targetRevision > 0) {
          queryPayload.draft_revision = targetRevision;
        }
        const response = await transport.executeQuery("GetSetupPreview", {
          project_id: projectId,
          payload: queryPayload,
        });
        if (!current()) return null;
        const data = asRecord(response.result);
        const previewDraftId = readOptionalString(data, "draft_id");
        const previewTemplateId = readOptionalString(data, "template_id");
        const revFromPreview = extractPreviewRevision(data);
        const digest = readOptionalString(data, "preview_digest");
        const inputRefs = Array.isArray(data.input_refs) ? data.input_refs : [];
        const hasInvalidDraftInputRef = inputRefs.some((entry) => {
          const rec = asOptionalRecord(entry);
          if (!rec || readOptionalString(rec, "kind") !== "guided_setup_draft") return false;
          const refId = readOptionalString(rec, "id");
          const refVer = readOptionalString(rec, "version");
          const refDigest = readOptionalString(rec, "digest");
          return (
            (refId !== null && refId !== targetDraftId) ||
            (targetRevision > 0 && refVer !== null && Number(refVer) !== targetRevision) ||
            (draftContentHashRef.current !== null &&
              refDigest !== null &&
              refDigest !== draftContentHashRef.current)
          );
        });
        const expectedDigest = validationPreviewDigestRef.current;
        if (
          previewDraftId !== targetDraftId ||
          previewTemplateId === null ||
          stripTemplateVersion(previewTemplateId) !== selectedTemplate ||
          (targetRevision > 0 && (revFromPreview === null || revFromPreview !== targetRevision)) ||
          hasInvalidDraftInputRef ||
          (expectedDigest !== null && digest !== null && digest !== expectedDigest)
        ) {
          throw new Error(t("ui.spaces.AutomationsSpace.l_apercu_relu_ne_correspond__657780"));
        }
        setSetupPreview({ status: "ready", data });
        if (
          allowStoreDigest &&
          targetRevision > 0 &&
          (assumeSaved || !hasUnsavedEdits) &&
          digest !== null
        ) {
          setPreviewDigest(digest);
          setStaleRecoveryError(null);
          updateGuidedDraftProofs(transport, targetDraftId, {
            previewDigest: digest,
            revision: revFromPreview ?? targetRevision,
          });
        } else {
          setPreviewDigest(null);
        }
        return digest;
      } catch (error) {
        if (!current()) return null;
        const details = extractErrorDetails(error);
        setPreviewDigest(null);
        setSetupPreview({
          status: "error",
          message: t("ui.spaces.AutomationsSpace.apercu_indisponible_p0_f4e3c6", {
            p0: details.message,
          }),
        });
        return null;
      }
    },
    [draftId, hasUnsavedEdits, projectId, selectedTemplate, setupDraftRevision, transport, t],
  );

  const handleCreateDraft = useCallback(async (): Promise<boolean> => {
    if (formValidationError || hydrationBlocking || readOnlySession) {
      return false;
    }
    const targetId = draftState === "applied" ? newUuid() : draftId;
    if (draftState === "applied") {
      setDraftId(targetId);
    }
    const ok = await cmd.submit("CreateGuidedSetupDraft", {
      projectId,
      aggregateId: targetId,
      expectedRevision: 0,
      payload: buildDraftPayload(true),
    });
    if (ok) {
      await syncDraftProjection(targetId);
    }
    return ok;
  }, [
    buildDraftPayload,
    cmd,
    draftId,
    draftState,
    formValidationError,
    hydrationBlocking,
    projectId,
    readOnlySession,
    syncDraftProjection,
  ]);

  const handleSaveDraft = useCallback(async (): Promise<boolean> => {
    if (
      draftState !== "draft" ||
      setupDraftRevision <= 0 ||
      formValidationError ||
      hydrationBlocking ||
      readOnlySession
    ) {
      return false;
    }
    const ok = await cmd.submit("SaveGuidedSetupDraft", {
      projectId,
      aggregateId: draftId,
      expectedRevision: setupDraftRevision,
      payload: buildDraftPayload(false),
    });
    if (ok) {
      await syncDraftProjection(draftId);
    }
    return ok;
  }, [
    buildDraftPayload,
    cmd,
    draftId,
    draftState,
    formValidationError,
    hydrationBlocking,
    projectId,
    readOnlySession,
    setupDraftRevision,
    syncDraftProjection,
  ]);

  const handleStepSaveAndContinue = useCallback(
    async (nextStep: StepNumber) => {
      if (
        formValidationError ||
        hydrationBlocking ||
        readOnlySession ||
        (effectiveStep === 1 && selectedTemplateHiddenByFilter)
      ) {
        return;
      }
      if (draftState === "uncreated") {
        const created = await handleCreateDraft();
        if (created) {
          navigateToStep(nextStep);
        }
        return;
      }
      if (hasUnsavedEdits) {
        const saved = await handleSaveDraft();
        if (saved) {
          navigateToStep(nextStep);
        }
        return;
      }
      navigateToStep(nextStep);
    },
    [
      draftState,
      effectiveStep,
      formValidationError,
      handleCreateDraft,
      handleSaveDraft,
      hasUnsavedEdits,
      hydrationBlocking,
      navigateToStep,
      readOnlySession,
      selectedTemplateHiddenByFilter,
    ],
  );

  const handleRecoverStaleSetup = useCallback(async () => {
    if (recovering || draftState === "uncreated" || hydrationBlocking) {
      return;
    }
    setRecovering(true);
    setValidationId(null);
    setValidationReport(null);
    setValidationQueryError(null);
    setPreviewDigest(null);
    setReceiptRejection(null);
    let assumeCleanSave = !hasUnsavedEdits;
    try {
      let currentRev = setupDraftRevision;
      const synced = await syncDraftProjection(draftId, false);
      if (!synced) {
        setStaleRecoveryError({
          code: null,
          reasonCode: null,
          message: t("ui.spaces.AutomationsSpace.lecture_de_la_revision_dista_32c58c"),
        });
        return;
      }
      if (synced.state === "applied") {
        setStaleRecoveryError(null);
        setDraftState("applied");
        return;
      }
      if (synced.revision !== setupDraftRevision) {
        if (hasUnsavedEdits) {
          setStaleRecoveryError({
            code: "RevisionConflict",
            reasonCode: null,
            message: t("ui.spaces.AutomationsSpace.le_brouillon_a_change_ailleu_20d827"),
          });
          return;
        }
        const loadedRevision = await hydrateDraftFromDaemon(draftId);
        if (loadedRevision !== synced.revision) {
          setStaleRecoveryError({
            code: "RevisionConflict",
            reasonCode: null,
            message: t("ui.spaces.AutomationsSpace.la_version_distante_a_change_57012b"),
          });
          return;
        }
      }
      currentRev = synced.revision;
      if (hasUnsavedEdits) {
        if (formValidationError) {
          setStaleRecoveryError({
            code: null,
            reasonCode: null,
            message: formValidationError,
          });
          return;
        }
        const saveReceipt = await cmd.submitReceipt("SaveGuidedSetupDraft", {
          projectId,
          aggregateId: draftId,
          expectedRevision: currentRev,
          payload: buildDraftPayload(false),
        });
        if (!saveReceipt) {
          return;
        }
        currentRev = saveReceipt.new_revision > 0 ? saveReceipt.new_revision : currentRev + 1;
        setupDraftRevisionRef.current = currentRev;
        setSetupDraftRevision(currentRev);
        setHasUnsavedEdits(false);
        draftContentHashRef.current = null;
        setDraftContentHash(null);
        const savedSnap = buildLocalDraftSnapshot(draftId, currentRev, "draft", null);
        saveGuidedDraftSnapshot(transport, savedSnap);
        setLastSavedSnapshot(savedSnap);
        assumeCleanSave = true;
      }
      const valResult = await runValidateStep(draftId, currentRev);
      if (!valResult) {
        return;
      }
      await inspectSetupPreview(draftId, valResult.effectiveRevision, true, assumeCleanSave);
    } finally {
      setRecovering(false);
    }
  }, [
    buildDraftPayload,
    buildLocalDraftSnapshot,
    cmd,
    draftId,
    draftState,
    formValidationError,
    hasUnsavedEdits,
    hydrateDraftFromDaemon,
    hydrationBlocking,
    inspectSetupPreview,
    projectId,
    recovering,
    runValidateStep,
    setupDraftRevision,
    syncDraftProjection,
    transport,
    t,
  ]);

  // AUI-1159 : Nouvelle préparation réinitialise TOUS les champs (objectif, sources, budget, politique, options)
  const handleResetNewDraft = useCallback(() => {
    hydrationSeqRef.current += 1;
    activeHydrationTargetRef.current = null;
    ++proofVersion.current;
    clearLastGuidedDraftId(transport, projectId);
    const defaultTplId = defaultTemplate?.id ?? "template.reconcile-csv";
    const defaults = defaultFieldsForTemplate(defaultTplId);
    const freshId = newUuid();
    activeDraftIdRef.current = freshId;
    setDraftId(freshId);
    setSelectedTemplate(null);
    setSetupDraftRevision(0);
    setDraftState("uncreated");
    setDraftName("");
    setGoalText(defaults.goalText);
    setCompletionCriteriaText(defaults.completionCriteriaText);
    setSourcesText(defaults.sourcesText);
    setPickedSource("");
    inlineCsvReadSeqRef.current += 1;
    inlineCsvContentByNameRef.current.clear();
    setInlineCsvStatus(null);
    setInlineCsvWarning(null);
    validationPreviewDigestRef.current = null;
    pendingReloadBackupRef.current = null;
    setParametersJson(defaults.parametersJson);
    setPolicyMode(defaults.policyMode);
    setProviderProfileRef(defaults.providerProfileRef);
    setProfileClearedNotice(null);
    setBudgetMicrosText(defaults.budgetMicrosText);
    setPolicyRefsText(defaults.policyRefsText);
    setHasUnsavedEdits(false);
    setDiscardedLocalEdits(null);
    setConfirmReloadOpen(false);
    setConfirmNewDraftOpen(false);
    setHydrationStatus({ kind: "idle" });
    setDraftContentHash(null);
    setValidationId(null);
    setValidationReport(null);
    setValidationQueryError(null);
    setPreviewDigest(null);
    setSetupPreview({ status: "idle" });
    setAppliedReceipt(null);
    setReceiptRejection(null);
    setStaleRecoveryError(null);
    setResumeNotice(null);
    setLastSavedSnapshot(null);
    setAutomationId(null);
    navigateToStep(1);
  }, [defaultTemplate?.id, navigateToStep, projectId, transport]);

  // AUI-1159 : action distincte et explicite de duplication d'une préparation
  const handleDuplicateDraft = useCallback(() => {
    hydrationSeqRef.current += 1;
    activeHydrationTargetRef.current = null;
    ++proofVersion.current;
    const freshId = newUuid();
    activeDraftIdRef.current = freshId;
    setDraftId(freshId);
    setSetupDraftRevision(0);
    setDraftState("uncreated");
    setDraftName((prev) => (prev.trim() ? `${prev.trim()} (copie)` : ""));
    setHasUnsavedEdits(false);
    setDiscardedLocalEdits(null);
    pendingReloadBackupRef.current = null;
    validationPreviewDigestRef.current = null;
    inlineCsvReadSeqRef.current += 1;
    inlineCsvContentByNameRef.current.clear();
    setInlineCsvStatus(null);
    setInlineCsvWarning(null);
    setConfirmReloadOpen(false);
    setConfirmNewDraftOpen(false);
    setHydrationStatus({ kind: "idle" });
    setDraftContentHash(null);
    setValidationId(null);
    setValidationReport(null);
    setValidationQueryError(null);
    setPreviewDigest(null);
    setSetupPreview({ status: "idle" });
    setAppliedReceipt(null);
    setReceiptRejection(null);
    setStaleRecoveryError(null);
    setResumeNotice(t("ui.spaces.AutomationsSpace.preparation_dupliquee_dans_u_cff067"));
    setLastSavedSnapshot(null);
    navigateToStep(1);
  }, [navigateToStep, t]);

  const handleConfirmReloadSaved = useCallback(() => {
    if (!lastSavedSnapshot) {
      setConfirmReloadOpen(false);
      return;
    }
    // AUI-1160 & AUI-4581 : conserver une copie locale de secours et n’annoncer la réussite qu’après confirmation distante.
    const backupLocalEdits: LocalFormValues = {
      templateChoice,
      draftName,
      goalText,
      completionCriteriaText,
      sourcesText,
      parametersJson,
      policyMode,
      providerProfileRef,
      budgetMicrosText,
      policyRefsText,
    };
    pendingReloadBackupRef.current = backupLocalEdits;
    setConfirmReloadOpen(false);
    void hydrateDraftFromDaemon(
      lastSavedSnapshot.draftId,
      {
        draftId: lastSavedSnapshot.draftId,
        name: lastSavedSnapshot.name,
        revision: lastSavedSnapshot.revision,
        state: lastSavedSnapshot.state,
        nonce: Date.now(),
      },
      { preserveLocalOnError: true },
    );
  }, [
    budgetMicrosText,
    completionCriteriaText,
    draftName,
    goalText,
    hydrateDraftFromDaemon,
    lastSavedSnapshot,
    parametersJson,
    policyMode,
    policyRefsText,
    providerProfileRef,
    sourcesText,
    templateChoice,
  ]);

  const handleRestoreLocalEdits = useCallback(() => {
    if (!discardedLocalEdits || readOnlySession) {
      return;
    }
    setSelectedTemplate(discardedLocalEdits.templateChoice);
    setDraftName(discardedLocalEdits.draftName);
    setGoalText(discardedLocalEdits.goalText);
    setCompletionCriteriaText(discardedLocalEdits.completionCriteriaText);
    setSourcesText(discardedLocalEdits.sourcesText);
    setParametersJson(discardedLocalEdits.parametersJson);
    setPolicyMode(discardedLocalEdits.policyMode);
    setProviderProfileRef(discardedLocalEdits.providerProfileRef);
    setBudgetMicrosText(discardedLocalEdits.budgetMicrosText);
    setPolicyRefsText(discardedLocalEdits.policyRefsText);
    setDiscardedLocalEdits(null);
    invalidateValidationAndPreview(true);
  }, [discardedLocalEdits, invalidateValidationAndPreview, readOnlySession]);

  const commandBusy =
    cmd.state.kind === "submitting" ||
    cmd.state.kind === "outcome_unknown" ||
    cmd.state.kind === "stale_lineage" ||
    cmd.state.kind === "retryable";
  const ineligibleProfileBlocks =
    effectiveModelPolicy === "allowed_bounded" && selectedProfileIneligible;
  const canSaveDraft =
    !readOnlySession &&
    !hydrationBlocking &&
    draftState === "draft" &&
    setupDraftRevision > 0 &&
    !formValidationError &&
    !commandBusy;
  const canValidate =
    !readOnlySession &&
    !hydrationBlocking &&
    draftState === "draft" &&
    setupDraftRevision > 0 &&
    !hasUnsavedEdits &&
    !ineligibleProfileBlocks &&
    !formValidationError &&
    !commandBusy;
  const canApply =
    !readOnlySession &&
    !hydrationBlocking &&
    draftState === "draft" &&
    setupDraftRevision > 0 &&
    !hasUnsavedEdits &&
    !ineligibleProfileBlocks &&
    !commandBusy &&
    !formValidationError &&
    validationId !== null &&
    isValidationPassing &&
    previewDigest !== null;

  const previewData = setupPreview.status === "ready" ? setupPreview.data : null;
  const plannedEffects = previewData
    ? [
        ...readStringArray(previewData, "potential_effects"),
        ...readStringArray(previewData, "planned_effects"),
      ]
    : [];
  const previewUncertainties = previewData
    ? [
        ...readStringArray(previewData, "unknown_or_stale_items"),
        ...readStringArray(previewData, "missing_permissions"),
        ...readStringArray(previewData, "uncertainties"),
      ]
    : [];
  // AUI-4586 : ne jamais mélanger l’objectif local modifié avec un aperçu issu d’une révision enregistrée.
  const graphGoalText = previewData
    ? (readOptionalString(previewData, "goal") ?? lastSavedSnapshot?.goalText ?? "")
    : goalText;
  const guidedGraph = selectedTemplateRow ? (
    <WorkflowGraph
      title={
        previewData
          ? t("ui.spaces.AutomationsSpace.etapes_de_la_preparation_ea7f5d")
          : t("ui.spaces.AutomationsSpace.sources_et_modele_choisis_526821")
      }
      description={
        previewData
          ? t("ui.spaces.AutomationsSpace.etapes_annoncees_par_unleash_f015c0")
          : t("ui.spaces.AutomationsSpace.suivez_la_selection_des_donn_055694")
      }
      graph={setupWorkflowGraph(
        selectedTemplateRow.label,
        graphGoalText,
        previewData && Array.isArray(previewData.selected_sources)
          ? readStringArray(previewData, "selected_sources")
          : splitNonEmptyLines(sourcesText),
        previewData ? readStringArray(previewData, "steps") : [],
      )}
    />
  ) : null;

  const visiblePreviewPanel =
    setupPreview.status !== "idle" || effectiveStep >= 4 ? (
      <div className="space-mt-3" data-testid="setup-preview-panel" aria-live="polite">
        {setupPreview.status === "loading" ? (
          <p
            role="status"
            className="badge"
            data-testid="automations-alert-lecture-de-l-apercu-avant-ap"
          >
            {t("ui.spaces.AutomationsSpace.lecture_de_l_apercu_avant_ap_79f89e")}{" "}
          </p>
        ) : null}
        {setupPreview.status === "error" ? (
          <p className="badge badge-danger" role="alert" data-testid="automations-alert-item-l2125">
            {setupPreview.message}
          </p>
        ) : null}
        {setupPreview.status === "ready" ? (
          <div className="space-receipt-card">
            <strong>
              {t("ui.spaces.AutomationsSpace.apercu_de_la_preparation_rev_587118")}{" "}
              {String(setupDraftRevision)})
            </strong>
            {hasUnsavedEdits ? (
              <p
                className="space-warning-box space-mt-1"
                role="status"
                data-testid="guided-preview-saved-revision-note"
              >
                {t("ui.spaces.AutomationsSpace.cet_apercu_decrit_la_dernier_a62ff7")}{" "}
              </p>
            ) : null}
            {plannedEffects.length > 0 ? (
              <ul className="space-list space-mt-1">
                {plannedEffects.map((effect, idx) => (
                  <li key={idx} className="space-list-row">
                    <span>{effect}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="space-muted space-mt-1">
                {t("ui.spaces.AutomationsSpace.aucun_effet_externe_declench_da78dd")}{" "}
              </p>
            )}
            {previewUncertainties.length > 0 ? (
              <p className="space-muted space-mt-1">
                {t("ui.spaces.AutomationsSpace.incertitudes_58aa18")}{" "}
                {previewUncertainties.join(" · ")}
              </p>
            ) : null}
            {guidedGraph}
          </div>
        ) : null}
      </div>
    ) : null;

  const technicalDetailsBlock = (
    <UiDisclosure
      className="q20-tech-details"
      data-testid="guided-technical-details"
      onToggle={(event) => {
        setTechnicalDetailsOpen(event.currentTarget.open);
      }}
    >
      <UiDisclosureSummary data-testid="automations-disclosure-technical-details">
        {t("topbar.technicalDetails")}
      </UiDisclosureSummary>

      <div className="header-meta space-mt-2" data-testid="guided-draft-status-strip">
        <span className="badge mono" data-testid="automations-badge-brouillon-rev">
          {t("ui.spaces.AutomationsSpace.brouillon_e9ca93")} {draftId}{" "}
          {t("ui.spaces.AutomationsSpace.rev_f933de")} {String(setupDraftRevision)} (
          {formatEnumLabel(draftState)})
        </span>
        {hasUnsavedEdits ? (
          <span
            className="badge badge-attention"
            data-testid="automations-badge-modifications-non-enregistre"
          >
            {t("ui.spaces.AutomationsSpace.modifications_non_enregistre_ca4fbc")}
          </span>
        ) : null}
        {validationQueryError ? (
          <span className="badge badge-danger" data-testid="automations-badge-validation-en-echec">
            {t("ui.spaces.AutomationsSpace.validation_en_echec_b1fd42")}
          </span>
        ) : validationId ? (
          <span
            className={`badge mono ${isValidationPassing ? "badge-success" : "badge-danger"}`}
            data-testid="automations-badge-validation-id"
          >
            validation_id={validationId} ({validationReport?.status ?? "unknown"})
          </span>
        ) : (
          <span className="badge" data-testid="automations-badge-validation-requise">
            {t("ui.spaces.AutomationsSpace.validation_requise_230773")}
          </span>
        )}
        {previewDigest ? (
          <span className="badge badge-success mono" data-testid="automations-badge-preview-digest">
            preview_digest={previewDigest}
          </span>
        ) : (
          <span className="badge" data-testid="automations-badge-apercu-requis">
            {t("ui.spaces.AutomationsSpace.apercu_requis_a7b22b")}
          </span>
        )}
      </div>

      <div className="space-form-grid space-mt-2">
        <label className="space-field">
          <span>{t("ui.spaces.AutomationsSpace.parametres_structures_2d849b")}</span>
          <textarea
            className="control-input mono"
            rows={2}
            readOnly={readOnlySession}
            value={parametersJson}
            onChange={(e) => {
              if (readOnlySession) return;
              setParametersJson(e.currentTarget.value);
              invalidateValidationAndPreview(true);
            }}
            data-testid="automations-input-item-l2211"
          />
        </label>
        <label className="space-field">
          <span>{t("ui.spaces.AutomationsSpace.references_de_politique_une__a305a9")}</span>
          <textarea
            className="control-input mono"
            rows={2}
            readOnly={readOnlySession}
            value={policyRefsText}
            onChange={(e) => {
              if (readOnlySession) return;
              setPolicyRefsText(e.currentTarget.value);
              invalidateValidationAndPreview(true);
            }}
            data-testid="automations-input-item-l2225"
          />
        </label>
        <label className="space-field">
          <span>{t("ui.spaces.AutomationsSpace.budget_maximal_optionnel_en__660558")}</span>
          <input
            className="control-input mono"
            readOnly={readOnlySession}
            value={budgetMicrosText}
            placeholder={t("ui.spaces.AutomationsSpace.ex_1000000_1_00_16af45")}
            onChange={(e) => {
              if (readOnlySession) return;
              setBudgetMicrosText(e.currentTarget.value);
              invalidateValidationAndPreview(true);
            }}
            data-testid="automations-input-equivalent"
          />
          {budgetMicrosText.trim() && parsedBudget.ok && parsedBudget.value !== null ? (
            <span className="space-muted" data-testid="budget-usd-equivalent">
              {t("ui.spaces.AutomationsSpace.equivalent_37a41d")}{" "}
              {formatBudgetMicrosUsd(parsedBudget.value)}
            </span>
          ) : null}
        </label>
      </div>

      {technicalDetailsOpen && setupPreview.status === "ready" ? (
        <div className="space-receipt-card space-mt-2">
          <StructuredDataView
            title={t("ui.spaces.AutomationsSpace.apercu_detaille_de_la_prepar_2d2764")}
            data={setupPreview.data}
          />
        </div>
      ) : null}
    </UiDisclosure>
  );

  return (
    <section className="panel-card space-panel q20-guide-section" aria-labelledby={headingId}>
      <div className="panel-header">
        <div>
          <h2
            id={headingId}
            ref={headingElRef}
            tabIndex={-1}
            data-testid="q20-guide-heading"
            className="panel-title"
          >
            {t("ui.spaces.AutomationsSpace.preparer_une_automatisation_51238a")}{" "}
          </h2>
          <p
            className="space-subtitle"
            aria-live="polite"
            data-testid="automations-alert-preparation-appliquee"
          >
            {draftName.trim() ? `${draftName.trim()} · ` : ""}
            {draftState === "applied"
              ? t("ui.components.hierarchyData.preparation_appliquee_0fa7b5")
              : canApply
                ? t("ui.spaces.AutomationsSpace.pret_a_appliquer_6d6eb7")
                : t("ui.spaces.AutomationsSpace.etape_p0_sur_5_c1c473", {
                    p0: String(effectiveStep),
                  })}
          </p>
        </div>
        <div className="header-meta">
          {hasUnsavedEdits && lastSavedSnapshot !== null && !readOnlySession ? (
            <Button
              className="control-button"
              isDisabled={recovering || commandBusy || hydrationBlocking}
              onPress={() => {
                setConfirmReloadOpen(true);
              }}
              data-testid="automations-btn-recharger-la-version-enregis"
            >
              {t("ui.spaces.AutomationsSpace.recharger_la_version_enregis_d496af")}{" "}
            </Button>
          ) : null}
          {draftState !== "uncreated" ? (
            <>
              <Button
                className="control-button"
                isDisabled={readOnlySession || recovering || commandBusy}
                onPress={handleDuplicateDraft}
                data-testid="automations-btn-dupliquer-cette-preparation"
              >
                {t("ui.spaces.AutomationsSpace.dupliquer_cette_preparation_22dd5a")}{" "}
              </Button>
              <Button
                className="control-button"
                isDisabled={readOnlySession || recovering || commandBusy}
                onPress={() => {
                  // AUI-4583 : confirmer avant d’effacer des modifications locales non enregistrées.
                  if (hasUnsavedEdits) {
                    setConfirmNewDraftOpen(true);
                    return;
                  }
                  handleResetNewDraft();
                }}
                data-testid="automations-btn-nouvelle-preparation"
              >
                {t("ui.spaces.AutomationsSpace.nouvelle_preparation_ae928e")}{" "}
              </Button>
            </>
          ) : null}
          <Button
            className="control-button"
            onPress={refresh}
            data-testid="automations-btn-actualiser-les-gabarits"
          >
            {t("ui.spaces.AutomationsSpace.actualiser_les_gabarits_269e12")}{" "}
          </Button>
        </div>
      </div>

      <InlineConfirmDialog
        open={confirmReloadOpen}
        title={t("ui.spaces.AutomationsSpace.recharger_la_version_enregis_8b0e42")}
        description={t("ui.spaces.AutomationsSpace.vos_modifications_locales_no_afcc06")}
        confirmLabel={t("ui.spaces.AutomationsSpace.confirmer_le_rechargement_70d87a")}
        tone="warning"
        testId="guided-reload-confirm-dialog"
        onConfirm={handleConfirmReloadSaved}
        onCancel={() => {
          setConfirmReloadOpen(false);
        }}
      />

      {/* AUI-4583 : dialogue modal 3 issues avant Nouvelle préparation sur brouillon modifié */}
      {confirmNewDraftOpen ? (
        <ModalOverlay
          className="ui-modal-backdrop"
          isOpen={confirmNewDraftOpen}
          isDismissable
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setConfirmNewDraftOpen(false);
          }}
        >
          <Modal className="ui-modal-shell ui-modal-sm">
            <Dialog
              role="alertdialog"
              className="ui-modal-dialog space-stack"
              aria-label={t("ui.spaces.AutomationsSpace.confirmer_la_creation_d_une__b30e46")}
              data-testid="guided-new-draft-confirm-dialog"
            >
              <div className="ui-modal-header">
                <div className="ui-modal-heading">
                  <Heading slot="title" className="ui-modal-title">
                    {t("ui.spaces.AutomationsSpace.modifications_locales_non_en_160147")}{" "}
                  </Heading>
                </div>
              </div>
              <div className="ui-modal-body space-stack">
                <p className="space-muted">
                  {t("ui.spaces.AutomationsSpace.demarrer_une_nouvelle_prepar_bcdf88")}{" "}
                </p>
              </div>
              <div className="ui-modal-footer space-actions">
                {canSaveDraft ? (
                  <Button
                    className="control-button control-button-primary"
                    onPress={() => {
                      setConfirmNewDraftOpen(false);
                      void handleSaveDraft().then((saved) => {
                        if (saved) handleResetNewDraft();
                      });
                    }}
                    data-testid="automations-btn-enregistrer-puis-nouvelle-pr"
                  >
                    {t("ui.spaces.AutomationsSpace.enregistrer_puis_nouvelle_pr_11ec06")}{" "}
                  </Button>
                ) : null}
                <Button
                  className="control-button control-button-danger"
                  onPress={() => {
                    setConfirmNewDraftOpen(false);
                    handleResetNewDraft();
                  }}
                  data-testid="automations-btn-abandonner-et-creer-une-nouv"
                >
                  {t("ui.spaces.AutomationsSpace.abandonner_et_creer_une_nouv_98588d")}{" "}
                </Button>
                <Button
                  className="control-button"
                  onPress={() => {
                    setConfirmNewDraftOpen(false);
                  }}
                  data-testid="automations-btn-annuler"
                >
                  {t("ui.components.ui.AiLogicAssistModal.annuler_49ba32")}{" "}
                </Button>
              </div>
            </Dialog>
          </Modal>
        </ModalOverlay>
      ) : null}

      {discardedLocalEdits ? (
        <div
          className="space-receipt-card space-actions space-mt-2"
          role="status"
          data-testid="guided-local-edits-undo"
        >
          <span>{t("ui.spaces.AutomationsSpace.version_enregistree_recharge_54dd2b")} </span>
          <Button
            className="control-button"
            onPress={handleRestoreLocalEdits}
            data-testid="automations-btn-retablir-mes-modifications-l"
          >
            {t("ui.spaces.AutomationsSpace.retablir_mes_modifications_l_1b8cb2")}{" "}
          </Button>
        </div>
      ) : null}

      {readOnlySession ? (
        <p
          className="badge badge-attention space-mt-2"
          role="status"
          data-testid="guided-readonly-banner"
        >
          {t("ui.spaces.AutomationsSpace.session_en_lecture_seule_con_e562d2")}{" "}
        </p>
      ) : null}

      {projectSwitchNotice ? (
        <p className="badge space-mt-2" role="status" data-testid="guided-project-switch-notice">
          {projectSwitchNotice}
        </p>
      ) : null}

      {hydrationStatus.kind === "loading" ? (
        <p className="badge space-mt-2" role="status" data-testid="guided-resume-loading">
          {t("ui.spaces.AutomationsSpace.lecture_de_la_version_enregi_4fd49b")}{" "}
        </p>
      ) : null}

      {hydrationStatus.kind === "error" ? (
        <div
          className="space-error-box space-actions space-mt-2"
          role="alert"
          data-testid="guided-resume-error"
        >
          <span>
            {t("ui.spaces.AutomationsSpace.reprise_distante_impossible_9e9404")}
            {hydrationStatus.message}).{" "}
            {hydrationStatus.preserveLocalOnError
              ? t("ui.spaces.AutomationsSpace.vos_modifications_locales_re_13e7db")
              : hydrationStatus.usingLocalCache
                ? t("ui.spaces.AutomationsSpace.une_copie_locale_en_cache_es_f2d39c")
                : t("ui.spaces.AutomationsSpace.les_valeurs_affichees_sont_d_6585e5")}{" "}
            {t("ui.spaces.AutomationsSpace.les_sauvegardes_restent_bloq_7ca800")}{" "}
          </span>
          <Button
            className="control-button"
            onPress={() => {
              void hydrateDraftFromDaemon(
                hydrationStatus.draftId,
                hydrationStatus.fallbackMeta,
                hydrationStatus.preserveLocalOnError
                  ? { preserveLocalOnError: true }
                  : { explicitRequest: true },
              );
            }}
            data-testid="automations-btn-reessayer-la-lecture"
          >
            {t("ui.components.ProviderProfilesPanel.reessayer_la_lecture_709fcc")}{" "}
          </Button>
        </div>
      ) : null}

      {resumeNotice ? (
        <p
          className="badge badge-attention space-mt-2"
          role="status"
          data-testid="automations-alert-item-l2485"
        >
          {resumeNotice}
        </p>
      ) : null}

      {onDescribeWorkflow && effectiveStep === 1 && draftState === "uncreated" ? (
        <WorkflowStartChoices
          activeMode="template"
          templateStatus={templateCatalogStatus}
          onRetryTemplates={refresh}
          onIntent={onDescribeWorkflow}
          onTemplate={() => {
            templateStepRef.current?.focus();
            templateStepRef.current?.scrollIntoView({ block: "nearest" });
          }}
        />
      ) : null}

      <div
        className="q20-step-nav"
        role="group"
        aria-label={t("ui.spaces.AutomationsSpace.etapes_de_preparation_d5c138")}
      >
        {(
          [
            [1, t("ui.spaces.AutomationsSpace.etape_1_modele_et_objectif_6df0db")],
            [2, t("ui.spaces.AutomationsSpace.etape_2_sources_et_criteres_d0365c")],
            [3, t("ui.spaces.AutomationsSpace.etape_3_verifier_5f7ac4")],
            [4, t("ui.spaces.AutomationsSpace.etape_4_apercu_410f48")],
            [5, t("ui.spaces.AutomationsSpace.etape_5_appliquer_f16cb6")],
          ] as const
        ).map(([stepNum, stepLabel]) => {
          const reachable = canReachStep(stepNum);
          return (
            <button
              key={stepNum}
              type="button"
              className="q20-step-pill"
              disabled={!reachable}
              aria-disabled={!reachable ? "true" : undefined}
              aria-current={effectiveStep === stepNum ? "step" : undefined}
              onClick={() => {
                if (reachable) {
                  navigateToStep(stepNum);
                }
              }}
              data-testid="automations-btn-item-l2519"
            >
              {stepLabel}
            </button>
          );
        })}
      </div>
      {draftState === "uncreated" ? (
        <p className="space-muted space-mt-1">
          {t("ui.spaces.AutomationsSpace.enregistrez_l_etape_1_pour_d_c22ae5")}{" "}
        </p>
      ) : null}

      <fieldset
        className="space-subcard q20-recovery-fieldset"
        ref={templateStepRef}
        tabIndex={-1}
        aria-label={t("ui.spaces.AutomationsSpace.preparation_guidee_etape_p0_15cb3d", {
          p0: String(effectiveStep),
        })}
        disabled={recovering || commandBusy || hydrationStatus.kind === "loading"}
      >
        {effectiveStep === 1 ? (
          <>
            <h3 ref={stepHeadingRef} tabIndex={-1}>
              {t("ui.spaces.AutomationsSpace.choisir_un_gabarit_et_l_obje_e9e217")}{" "}
            </h3>
            <GuidedTemplatePicker
              reading={templatesRead}
              selectedId={selectedTemplate}
              templateSearch={templateSearch}
              onSearch={setTemplateSearch}
              onSelect={handleSelectTemplate}
              onRetry={refresh}
              readOnly={readOnlySession}
            />

            <div className="space-form-grid">
              <label className="space-field">
                <span>{t("ui.spaces.AutomationsSpace.nom_du_brouillon_optionnel_6e15fe")}</span>
                <input
                  className="control-input"
                  readOnly={readOnlySession}
                  value={draftName}
                  placeholder={t("ui.spaces.AutomationsSpace.ex_rapprochement_factures_q4_0b41d7")}
                  onChange={(e) => {
                    if (readOnlySession) return;
                    setDraftName(e.currentTarget.value);
                    invalidateValidationAndPreview(true);
                  }}
                  data-testid="automations-input-item-l2570"
                />
              </label>
              <label className="space-field">
                <span>{t("ui.spaces.AutomationsSpace.objectif_de_l_automatisation_37c3d8")}</span>
                <textarea
                  className="control-input"
                  rows={2}
                  readOnly={readOnlySession}
                  value={goalText}
                  onChange={(e) => {
                    if (readOnlySession) return;
                    setGoalText(e.currentTarget.value);
                    invalidateValidationAndPreview(true);
                  }}
                  data-testid="automations-input-item-l2584"
                />
              </label>
            </div>

            <div className="space-actions space-mt-3">
              <Button
                className="control-button control-button-primary"
                isDisabled={
                  readOnlySession ||
                  hydrationBlocking ||
                  Boolean(formValidationError) ||
                  !selectedTemplateRow ||
                  selectedTemplateHiddenByFilter
                }
                onPress={() => {
                  void handleStepSaveAndContinue(2);
                }}
                data-testid="automations-btn-enregistrer-et-continuer"
              >
                {t("ui.spaces.AutomationsSpace.enregistrer_et_continuer_652c6b")}{" "}
              </Button>
            </div>
            {selectedTemplateHiddenByFilter ? (
              <p
                className="space-muted space-mt-1"
                role="status"
                data-testid="guided-save-hidden-template-blocked"
              >
                {t("ui.spaces.AutomationsSpace.enregistrement_bloque_le_gab_396231")}{" "}
              </p>
            ) : null}
          </>
        ) : null}

        {effectiveStep === 2 ? (
          <>
            <h3 ref={stepHeadingRef} tabIndex={-1}>
              {t("ui.spaces.AutomationsSpace.preparer_les_donnees_et_le_r_0598ea")}{" "}
            </h3>
            {selectedTemplateRow?.requiredSources.length ? (
              <p className="space-muted">
                {t("ui.spaces.AutomationsSpace.sources_attendues_896a41")}{" "}
                {selectedTemplateRow.requiredSources.map(formatEnumLabel).join(", ")}
              </p>
            ) : null}
            {sourcesRequest !== null && projectSources.state === "loading" ? (
              <p
                className="space-muted"
                role="status"
                data-testid="automations-alert-chargement-des-sources-du-pr"
              >
                {t("ui.spaces.AutomationsSpace.chargement_des_sources_du_pr_925dff")}{" "}
              </p>
            ) : null}
            {sourcesRequest !== null && projectSources.state === "error" ? (
              <div
                className="space-error-box space-actions space-mb-2"
                role="alert"
                data-testid="project-sources-error"
              >
                <span>
                  {t("ui.spaces.AutomationsSpace.impossible_de_lire_les_sourc_f0d10d")}
                  {projectSources.message}
                  {t("ui.spaces.AutomationsSpace.vous_pouvez_reessayer_ou_sai_52f99a")}{" "}
                </span>
                <Button
                  className="control-button"
                  onPress={() => {
                    setSourcesAttempt((n) => n + 1);
                  }}
                  data-testid="automations-btn-retry"
                >
                  {t("errorBoundary.retry")}{" "}
                </Button>
              </div>
            ) : null}
            {knownSources.length > 0 ? (
              <div className="space-actions space-mb-2">
                <SmartField
                  label={t("ui.spaces.AutomationsSpace.source_enregistree_46f9b1")}
                  value={pickedSource}
                  options={knownSources}
                  disabled={readOnlySession}
                  onValueChange={setPickedSource}
                  clearable
                  testId="automations-field-source-enregistree"
                />
                <Button
                  className="control-button"
                  isDisabled={
                    readOnlySession ||
                    !pickedSource ||
                    splitNonEmptyLines(sourcesText).includes(pickedSource)
                  }
                  onPress={() => {
                    if (readOnlySession) return;
                    setSourcesText((previous) =>
                      [...splitNonEmptyLines(previous), pickedSource].join("\n"),
                    );
                    setPickedSource("");
                    invalidateValidationAndPreview(true);
                  }}
                  data-testid="automations-btn-ajouter-cette-source"
                >
                  {t("ui.spaces.AutomationsSpace.ajouter_cette_source_15cd7c")}{" "}
                </Button>
              </div>
            ) : null}
            <div
              className="space-subcard space-stack space-mb-2"
              data-testid="automation-inline-csv-import"
            >
              <label className="space-field">
                <span>{t("m321.workflows.inlineCsvLabel")}</span>
                <UiFileInput
                  accept=".csv,.tsv,text/csv"
                  className="control-input"
                  data-testid="automation-inline-csv-input"
                  disabled={readOnlySession}
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    if (!file) return;
                    const readSeq = ++inlineCsvReadSeqRef.current;
                    const originProjectId = scopeRef.current;
                    const originDraftId = activeDraftIdRef.current;
                    const readPromise =
                      typeof file.text === "function"
                        ? file.text()
                        : new Promise<string>((resolve, reject) => {
                            const reader = new FileReader();
                            reader.onload = () => {
                              resolve(typeof reader.result === "string" ? reader.result : "");
                            };
                            reader.onerror = () => {
                              reject(reader.error ?? new Error("CSV read failed"));
                            };
                            reader.readAsText(file);
                          });
                    void readPromise.then((raw) => {
                      if (
                        readSeq !== inlineCsvReadSeqRef.current ||
                        scopeRef.current !== originProjectId ||
                        activeDraftIdRef.current !== originDraftId
                      ) {
                        return;
                      }
                      const parsed = parseInlineCsvDocument(raw, file.name);
                      if (!parsed.ok) {
                        setInlineCsvWarning(null);
                        const errKey =
                          parsed.reason === "too_short"
                            ? "m321.workflows.inlineCsvTooShort"
                            : parsed.reason === "invalid_header"
                              ? "m321.workflows.inlineCsvNoHeaders"
                              : parsed.reason === "unclosed_quote"
                                ? "m321.workflows.inlineCsvUnclosedQuote"
                                : "m321.workflows.inlineCsvColumnMismatch";
                        setInlineCsvStatus(t(errKey));
                        return;
                      }
                      const prevContent = inlineCsvContentByNameRef.current.get(file.name);
                      let ref = `csv://${file.name}`;
                      if (prevContent !== undefined && prevContent !== raw) {
                        ref = `csv://${file.name}#${fingerprintInlineCsv(raw)}`;
                        setInlineCsvWarning(
                          t("m321.workflows.inlineCsvDuplicateNameWarning", {
                            file: file.name,
                            ref,
                          }),
                        );
                      } else {
                        inlineCsvContentByNameRef.current.set(file.name, raw);
                        setInlineCsvWarning(null);
                      }
                      setSourcesText((prev) => {
                        const existing = splitNonEmptyLines(prev);
                        return existing.includes(ref) ? prev : [...existing, ref].join("\n");
                      });
                      invalidateValidationAndPreview(true);
                      setInlineCsvStatus(
                        t("m321.workflows.inlineCsvValid", {
                          file: file.name,
                          rows: String(parsed.rows),
                          cols: String(parsed.cols),
                        }),
                      );
                    });
                  }}
                />
              </label>
              {inlineCsvStatus ? (
                <p className="space-muted" role="status" data-testid="automation-inline-csv-status">
                  {inlineCsvStatus}
                </p>
              ) : null}
              {inlineCsvWarning ? (
                <p
                  className="space-warning-box"
                  role="alert"
                  data-testid="automation-inline-csv-warning"
                >
                  {inlineCsvWarning}
                </p>
              ) : null}
            </div>
            <div className="space-form-grid">
              <label className="space-field">
                <span>{t("ui.spaces.AutomationsSpace.sources_une_par_ligne_e4d4de")}</span>
                <textarea
                  className="control-input mono"
                  rows={3}
                  readOnly={readOnlySession}
                  value={sourcesText}
                  placeholder="ventes.csv"
                  onChange={(e) => {
                    if (readOnlySession) return;
                    setSourcesText(e.currentTarget.value);
                    invalidateValidationAndPreview(true);
                  }}
                  data-testid="automations-input-item-l2763"
                />
              </label>
              <label className="space-field">
                <span>{t("ui.spaces.AutomationsSpace.criteres_de_fin_un_par_ligne_7d2da2")}</span>
                <textarea
                  className="control-input"
                  rows={3}
                  readOnly={readOnlySession}
                  value={completionCriteriaText}
                  onChange={(e) => {
                    if (readOnlySession) return;
                    setCompletionCriteriaText(e.currentTarget.value);
                    invalidateValidationAndPreview(true);
                  }}
                  data-testid="automations-input-item-l2778"
                />
              </label>
            </div>

            {guidedGraph}

            <div className="space-actions space-mt-3">
              <Button
                className="control-button"
                onPress={() => {
                  navigateToStep(1);
                }}
                data-testid="automations-btn-retour"
              >
                {t("ui.components.wizards.ProviderSetupWizard.retour_e5befb")}{" "}
              </Button>
              <Button
                className="control-button control-button-primary"
                isDisabled={readOnlySession || hydrationBlocking || Boolean(formValidationError)}
                onPress={() => {
                  void handleStepSaveAndContinue(3);
                }}
                data-testid="automations-btn-enregistrer-et-continuer-2"
              >
                {t("ui.spaces.AutomationsSpace.enregistrer_et_continuer_652c6b")}{" "}
              </Button>
            </div>
          </>
        ) : null}

        {effectiveStep === 3 ? (
          <>
            <h3 ref={stepHeadingRef} tabIndex={-1}>
              {t("ui.spaces.AutomationsSpace.controle_de_la_procedure_et__70f79c")}{" "}
            </h3>
            <div className="space-form-grid">
              <label className="space-field">
                <span>{t("ui.spaces.AutomationsSpace.mode_politique_modele_d52757")}</span>
                <UiSelect
                  className="control-input"
                  disabled={readOnlySession}
                  value={policyMode}
                  onChange={(e) => {
                    if (readOnlySession) return;
                    const val = e.currentTarget.value;
                    if (
                      val === "" ||
                      val === "forbidden" ||
                      val === "supervised" ||
                      val === "dev_workflow"
                    ) {
                      setPolicyMode(val);
                      const nextEffectivePolicy = mapModeToModelPolicy(
                        val || selectedTemplateRow?.mode || null,
                      );
                      // AUI-1163 : retire le profil fournisseur lors du passage au mode sans modèle
                      if (nextEffectivePolicy !== "allowed_bounded" && providerProfileRef.trim()) {
                        setProviderProfileRef("");
                        setProfileClearedNotice(
                          "Profil fournisseur retiré en mode sans modèle (non transmis).",
                        );
                      } else {
                        setProfileClearedNotice(null);
                      }
                      invalidateValidationAndPreview(true);
                    }
                  }}
                  data-testid="automations-select-item-l2824"
                >
                  <option value="">
                    {t("ui.spaces.AutomationsSpace.defaut_du_modele_choisi_12e17b")}{" "}
                    {selectedTemplateRow?.mode === "forbidden"
                      ? t("ui.spaces.AutomationsSpace.sans_modele_edad00")
                      : (selectedTemplateRow?.mode ??
                        t("ui.components.wizards.ProviderSetupWizard.non_renseigne_bc09cb"))}
                    )
                  </option>
                  <option value="forbidden">
                    {t("ui.spaces.AutomationsSpace.sans_modele_replay_determini_b8459c")}
                  </option>
                  <option value="supervised">
                    {t("ui.spaces.AutomationsSpace.supervision_par_blocs_modele_144cf5")}
                  </option>
                  <option value="dev_workflow">
                    {t("ui.spaces.AutomationsSpace.workflow_de_developpement_3935f3")}
                  </option>
                </UiSelect>
              </label>
              {effectiveModelPolicy === "allowed_bounded" ? (
                <div className="space-stack">
                  <SmartField
                    label={t("ui.spaces.AutomationsSpace.profil_fournisseur_52a518")}
                    value={providerProfileRef}
                    options={profileOptions}
                    allowCustomValue
                    clearable
                    disabled={readOnlySession}
                    loading={profilesLoading}
                    emptyMessage={
                      allProfilesFailed
                        ? t("ui.spaces.AutomationsSpace.lecture_des_profils_impossib_6b1f43")
                        : anyProfilesError
                          ? t("ui.spaces.AutomationsSpace.couverture_partielle_des_pro_ec6a88")
                          : t("ui.spaces.AutomationsSpace.aucun_profil_fournisseur_dan_f44f51")
                    }
                    onValueChange={(value) => {
                      if (readOnlySession) return;
                      setProviderProfileRef(value);
                      setProfileClearedNotice(null);
                      invalidateValidationAndPreview(true);
                    }}
                    testId="automations-field-profil-fournisseur"
                  />
                  {anyProfilesError ? (
                    <div
                      className="space-error-box space-actions"
                      role="alert"
                      data-testid="guided-profiles-error"
                    >
                      <span>
                        {allProfilesFailed
                          ? t("ui.spaces.AutomationsSpace.impossible_de_lire_les_profi_41501c", {
                              p0:
                                projectProfilesError ??
                                personalProfilesError ??
                                "erreur de lecture",
                            })
                          : projectProfilesError
                            ? `Couverture partielle : lecture des profils du projet impossible (${projectProfilesError}).`
                            : `Couverture partielle : lecture des profils personnels impossible (${personalProfilesError ?? "erreur de lecture"}).`}
                      </span>
                      <Button
                        className="control-button"
                        onPress={() => {
                          setProfilesAttempt((n) => n + 1);
                        }}
                        data-testid="automations-btn-reessayer-la-lecture-des-pro"
                      >
                        {t("ui.spaces.AutomationsSpace.reessayer_la_lecture_des_pro_44e95f")}{" "}
                      </Button>
                    </div>
                  ) : null}
                  {anyProfilesTruncated ? (
                    <div
                      className="space-warning-box space-actions"
                      role="status"
                      data-testid="guided-profiles-truncated-note"
                    >
                      <span>
                        {t("ui.spaces.AutomationsSpace.liste_des_profils_incomplete_29b589")}
                        {String(profileOptions.length)}{" "}
                        {t("ui.spaces.AutomationsSpace.affiches_d_autres_pages_sont_0ba380")}{" "}
                      </span>
                      <Button
                        className="control-button"
                        isPending={personalProfiles.loadingMore || projectProfiles.loadingMore}
                        onPress={() => {
                          if (projectProfiles.truncated) projectProfiles.loadMore();
                          if (personalProfiles.truncated) personalProfiles.loadMore();
                        }}
                        data-testid="automations-btn-charger-plus-de-profils"
                      >
                        {t("ui.spaces.AutomationsSpace.charger_plus_de_profils_031cf5")}{" "}
                      </Button>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
            {profileClearedNotice ? (
              <p
                className="space-muted space-mt-1"
                role="status"
                data-testid="automations-alert-item-l2952"
              >
                {profileClearedNotice}
              </p>
            ) : null}
            {selectedProfileIneligible ? (
              <p
                className="space-warning-box space-mt-2"
                role="alert"
                data-testid="automations-alert-le-profil-fournisseur-actuel"
              >
                {t("ui.spaces.AutomationsSpace.le_profil_fournisseur_actuel_f289fd")}{" "}
              </p>
            ) : null}

            <div className="space-actions space-mt-3">
              <Button
                className="control-button"
                onPress={() => {
                  navigateToStep(2);
                }}
                data-testid="automations-btn-retour-2"
              >
                {t("ui.components.wizards.ProviderSetupWizard.retour_e5befb")}{" "}
              </Button>
              {hasUnsavedEdits && canSaveDraft ? (
                <Button
                  className="control-button"
                  onPress={() => {
                    void handleSaveDraft();
                  }}
                  data-testid="automations-btn-sauvegarder-le-brouillon"
                >
                  {t("ui.spaces.AutomationsSpace.sauvegarder_le_brouillon_debe78")}{" "}
                </Button>
              ) : null}
              <Button
                className="control-button control-button-primary"
                isDisabled={!canValidate}
                onPress={() => {
                  void runValidateStep(draftId, setupDraftRevision).then((res) => {
                    if (res) {
                      navigateToStep(4);
                    }
                  });
                }}
                data-testid="automations-btn-valider"
              >
                {t("ui.spaces.AutomationsSpace.valider_be4220")}{" "}
              </Button>
            </div>
            {!canValidate ? (
              <p className="space-muted space-mt-1">
                {readOnlySession
                  ? t("ui.spaces.AutomationsSpace.validation_desactivee_en_ses_1e3438")
                  : hydrationBlocking
                    ? "En attente de confirmation de la version distante du brouillon."
                    : hasUnsavedEdits
                      ? t("ui.spaces.AutomationsSpace.enregistrez_d_abord_vos_modi_3efd33")
                      : ineligibleProfileBlocks
                        ? t("ui.spaces.AutomationsSpace.remplacez_le_profil_fourniss_e116c4")
                        : t("ui.spaces.AutomationsSpace.completez_les_champs_obligat_93629d")}
              </p>
            ) : null}
          </>
        ) : null}

        {effectiveStep === 4 ? (
          <>
            <h3 ref={stepHeadingRef} tabIndex={-1}>
              {t("ui.spaces.AutomationsSpace.apercu_avant_application_360fa5")}{" "}
            </h3>
            {!canReachStep(4) ? (
              <div
                className="space-warning-box space-stack space-mt-2"
                role="status"
                data-testid="guided-preview-validation-required"
              >
                <span>{t("ui.spaces.AutomationsSpace.validez_d_abord_le_brouillon_1efefc")} </span>
                <div className="space-actions">
                  <Button
                    className="control-button"
                    onPress={() => {
                      navigateToStep(3);
                    }}
                    data-testid="automations-btn-aller-a-l-etape-3-verifier"
                  >
                    {t("ui.spaces.AutomationsSpace.aller_a_l_etape_3_verifier_9b4c10")}{" "}
                  </Button>
                </div>
              </div>
            ) : null}
            {hasUnsavedEdits ? (
              <div
                className="space-warning-box space-stack space-mt-2"
                role="status"
                data-testid="guided-preview-unsaved-warning"
              >
                <span>{t("ui.spaces.AutomationsSpace.vous_avez_des_modifications__c02a9e")} </span>
                {canSaveDraft ? (
                  <div className="space-actions">
                    <Button
                      className="control-button"
                      onPress={() => {
                        void handleSaveDraft();
                      }}
                      data-testid="automations-btn-sauvegarder-le-brouillon-2"
                    >
                      {t("ui.spaces.AutomationsSpace.sauvegarder_le_brouillon_debe78")}{" "}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
            {/* AUI-4587 : afficher un seul résumé détaillé (visiblePreviewPanel) à l’étape 4 pour éviter la double liste d’effets/incertitudes */}
            {!previewData ? (
              <p
                className="space-empty-note"
                data-testid="automations-view-verifiez-les-effets-prevus-a"
              >
                {t("ui.spaces.AutomationsSpace.verifiez_les_effets_prevus_a_47c5f9")}{" "}
              </p>
            ) : null}

            <div className="space-actions space-mt-3">
              <Button
                className="control-button"
                onPress={() => {
                  navigateToStep(3);
                }}
                data-testid="automations-btn-retour-3"
              >
                {t("ui.components.wizards.ProviderSetupWizard.retour_e5befb")}{" "}
              </Button>
              <Button
                className="control-button control-button-primary"
                isDisabled={
                  draftState === "uncreated" ||
                  setupDraftRevision <= 0 ||
                  hasUnsavedEdits ||
                  hydrationBlocking ||
                  recovering ||
                  commandBusy
                }
                onPress={() => {
                  void inspectSetupPreview().then((digest) => {
                    if (digest && isValidationPassing && !hasUnsavedEdits) {
                      navigateToStep(5);
                    }
                  });
                }}
                data-testid="automations-btn-previsualiser"
              >
                {t("ui.spaces.AutomationsSpace.previsualiser_537697")}{" "}
              </Button>
            </div>
          </>
        ) : null}

        {effectiveStep === 5 ? (
          <>
            <h3 ref={stepHeadingRef} tabIndex={-1}>
              {draftState === "applied"
                ? t("ui.spaces.AutomationsSpace.recapitulatif_de_la_preparat_91d270")
                : t("ui.spaces.AutomationsSpace.appliquer_la_preparation_d8d516")}
            </h3>
            <dl className="space-kv-list">
              <div>
                <dt>{t("ui.spaces.AutomationsSpace.modele_choisi_95f661")}</dt>
                <dd>{selectedTemplateRow?.label ?? selectedTemplate}</dd>
              </div>
              <div>
                <dt>{t("ui.spaces.AutomationsSpace.nom_7ff203")}</dt>
                <dd>{draftName.trim() || t("ui.spaces.AutomationsSpace.sans_nom_645da9")}</dd>
              </div>
              <div>
                <dt>{t("ui.spaces.AutomationsSpace.sources_2eb56b")}</dt>
                <dd className="mono">{splitNonEmptyLines(sourcesText).join(" · ") || "aucune"}</dd>
              </div>
              <div>
                <dt>{t("ui.components.ui.StructuredDetailModal.procedure_21a628")}</dt>
                <dd>{modeBadge(effectiveMode).label}</dd>
              </div>
              <div>
                <dt>{t("ui.spaces.AutomationsSpace.profil_fournisseur_52a518")}</dt>
                <dd>
                  {effectiveModelPolicy === "allowed_bounded"
                    ? providerProfileRef.trim() ||
                      t("ui.spaces.AutomationsSpace.defaut_du_projet_19c9aa")
                    : t("ui.spaces.AutomationsSpace.aucun_mode_sans_modele_86526f")}
                </dd>
              </div>
            </dl>
            <p className="q20-helper-text">
              {t("ui.spaces.AutomationsSpace.le_run_restera_a_demarrer_ap_9824e7")}{" "}
            </p>
            <div className="space-actions space-mt-3">
              <Button
                className="control-button"
                onPress={() => {
                  navigateToStep(4);
                }}
                data-testid="automations-btn-retour-4"
              >
                {t("ui.components.wizards.ProviderSetupWizard.retour_e5befb")}{" "}
              </Button>
              <Button
                className="control-button control-button-primary"
                isDisabled={!canApply}
                onPress={() => {
                  if (!canApply || !validationId || !previewDigest) {
                    return;
                  }
                  void cmd.submit("ApplyGuidedSetup", {
                    projectId,
                    aggregateId: draftId,
                    expectedRevision: setupDraftRevision,
                    payload: {
                      draft_id: draftId,
                      template_id: selectedTemplate,
                      draft_revision: setupDraftRevision,
                      validation_id: validationId,
                      preview_digest: previewDigest,
                      ...(draftContentHash ? { content_hash: draftContentHash } : {}),
                      ...(effectiveModelPolicy ? { model_policy: effectiveModelPolicy } : {}),
                    },
                  });
                }}
                data-testid="automations-btn-appliquer-la-preparation"
              >
                {t("ui.spaces.AutomationsSpace.appliquer_la_preparation_d8d516")}{" "}
              </Button>
            </div>
            {!canApply ? (
              <p className="space-muted space-mt-1">
                {readOnlySession
                  ? t("ui.spaces.AutomationsSpace.application_desactivee_en_se_6bf237")
                  : !validationId
                    ? t("ui.spaces.AutomationsSpace.une_validation_reussie_est_r_728d44")
                    : !previewDigest
                      ? t("ui.spaces.AutomationsSpace.actualisez_l_apercu_avant_d__0854ba")
                      : t("ui.spaces.AutomationsSpace.verifiez_qu_aucune_modificat_7c40e8")}
              </p>
            ) : null}
          </>
        ) : null}

        {formValidationError ? (
          <p
            className="badge badge-danger space-mt-2"
            role="alert"
            data-testid="automations-alert-item-l3183"
          >
            {formValidationError}
          </p>
        ) : null}

        {validationQueryError ? (
          <div
            className="space-error-box space-mt-3"
            role="alert"
            data-testid="guided-validation-error"
          >
            <span>{validationQueryError}</span>
          </div>
        ) : null}

        {validationReport &&
        (validationReport.diagnostics.length > 0 ||
          validationReport.missingPrerequisites.length > 0 ||
          !isValidationPassing) ? (
          <div
            className="space-warning-box space-mt-3"
            role="alert"
            data-testid="guided-validation-diagnostics"
          >
            <div>
              <strong>
                {t("ui.components.workflows.AutomationDataTools.validation_fd75eb")}{" "}
                {formatValidationStatusFr(validationReport.status)}
              </strong>
              {validationReport.missingPrerequisites.length > 0 ? (
                <p className="space-mt-1">
                  {t("ui.spaces.AutomationsSpace.prerequis_a_completer_add0bc")}{" "}
                  {validationReport.missingPrerequisites.map(formatPrerequisiteFr).join(", ")}
                </p>
              ) : null}
              {validationReport.diagnostics.length > 0 ? (
                <ul className="space-list space-mt-1">
                  {validationReport.diagnostics.map((diag, idx) => (
                    <li key={`${diag.code}-${String(idx)}`}>
                      <strong>{formatSeverityFr(diag.severity)}</strong> : {diag.message}
                    </li>
                  ))}
                </ul>
              ) : null}
              <UiDisclosure className="ovpt-disclosure q20-tech-details space-mt-1">
                <UiDisclosureSummary data-testid="automations-disclosure-references-techniques-de-val">
                  {t("ui.spaces.AutomationsSpace.references_techniques_de_val_d6c634")}
                </UiDisclosureSummary>
                <div className="mono space-muted">
                  statut={validationReport.status}
                  {validationReport.missingPrerequisites.length > 0
                    ? t("ui.spaces.AutomationsSpace.prerequis_p0_996af5", {
                        p0: validationReport.missingPrerequisites.join(","),
                      })
                    : ""}
                  {validationReport.diagnostics.length > 0
                    ? ` · codes=${validationReport.diagnostics.map((d) => `[${d.severity}] ${d.code}`).join("; ")}`
                    : ""}
                </div>
              </UiDisclosure>
            </div>
          </div>
        ) : null}

        {staleRecoveryError ? (
          <div
            className="space-error-box space-mt-3"
            role="alert"
            data-testid="guided-setup-recovery-alert"
          >
            <div>
              <strong>{t("ui.spaces.AutomationsSpace.apercu_ou_validation_obsolet_b5532d")}</strong>{" "}
              : {staleRecoveryError.message}
              {staleRecoveryError.code || staleRecoveryError.reasonCode ? (
                <UiDisclosure className="ovpt-disclosure q20-tech-details space-mt-1">
                  <UiDisclosureSummary data-testid="automations-disclosure-references-techniques">
                    {t("ui.spaces.AutomationsSpace.references_techniques_b71cc5")}
                  </UiDisclosureSummary>
                  <code className="mono">
                    {staleRecoveryError.code ?? "Refus"}
                    {staleRecoveryError.reasonCode ? `/${staleRecoveryError.reasonCode}` : ""}
                  </code>
                </UiDisclosure>
              ) : null}
            </div>
            <Button
              className="control-button control-button-primary"
              isDisabled={readOnlySession || recovering || draftState === "uncreated"}
              onPress={() => {
                void handleRecoverStaleSetup();
              }}
              data-testid="automations-btn-revalider-et-previsualiser"
            >
              {recovering
                ? "Revalidation en cours…"
                : t("ui.spaces.AutomationsSpace.revalider_et_previsualiser_b3862c")}
            </Button>
          </div>
        ) : null}

        {receiptRejection ? (
          <div
            className="space-error-box space-mt-3"
            role="alert"
            data-testid="guided-receipt-rejected-alert"
          >
            <div>
              <strong>
                {formatGuidedOperationFr(receiptRejection.operation)}{" "}
                {t("ui.spaces.AutomationsSpace.non_appliquee_9a79b2")}{" "}
                {formatEnumLabel(receiptRejection.state)})
              </strong>
              <UiDisclosure className="ovpt-disclosure q20-tech-details space-mt-1">
                <UiDisclosureSummary data-testid="automations-disclosure-references-techniques-du-rec">
                  {t("ui.spaces.AutomationsSpace.references_techniques_du_rec_7d6bb7")}
                </UiDisclosureSummary>
                <code className="mono">
                  {receiptRejection.operation} · {receiptRejection.state} ·{" "}
                  {receiptRejection.resultRef ?? receiptRejection.receiptId}
                </code>
              </UiDisclosure>
            </div>
          </div>
        ) : null}

        {appliedReceipt && isSuccessReceiptState(appliedReceipt.state) ? (
          <div
            className="space-receipt-card space-mt-3"
            role="status"
            data-testid="guided-applied-banner"
          >
            <div>
              <strong>{t("ui.spaces.AutomationsSpace.preparation_appliquee_le_run_2a08e3")}</strong>
              <UiDisclosure className="ovpt-disclosure q20-tech-details">
                <UiDisclosureSummary data-testid="automations-disclosure-recu-d-application">
                  {t("ui.spaces.AutomationsSpace.recu_d_application_9e6d5a")}
                </UiDisclosureSummary>
                <code>
                  draft={draftId} {t("ui.spaces.AutomationsSpace.rev_d903c3")}
                  {String(appliedReceipt.new_revision)} ·{" "}
                  {appliedReceipt.result_ref ?? appliedReceipt.receipt_id}
                </code>
              </UiDisclosure>
            </div>
            {onNavigateWorkflows ? (
              <Button
                className="control-button control-button-primary space-mt-2"
                onPress={onNavigateWorkflows}
                data-testid="automations-btn-aller-aux-executions"
              >
                {t("ui.spaces.AutomationsSpace.aller_aux_executions_b23fc3")}{" "}
              </Button>
            ) : null}
          </div>
        ) : null}

        {visiblePreviewPanel}

        {technicalDetailsBlock}
      </fieldset>

      <section className="workflow-data-section space-mt-3">
        <div>
          <Button
            className="control-button"
            aria-expanded={showDataTools}
            onPress={() => {
              setHasOpenedDataTools(true);
              setShowDataTools((open) => !open);
            }}
            data-testid="automations-btn-preparer-les-donnees-csv-et"
          >
            {t("ui.spaces.AutomationsSpace.preparer_les_donnees_csv_et__09cd13")}{" "}
          </Button>
        </div>
        {hasOpenedDataTools ? (
          <div className="space-mt-2" hidden={!showDataTools}>
            <AutomationDataTools
              transport={transport}
              projectId={projectId}
              setAutomationId={setAutomationId}
              template={selectedTemplate}
              goal={goalText}
              parameters={parsedParameters.ok ? parsedParameters.value : {}}
              modelPolicy={effectiveModelPolicy}
              active={showDataTools}
            />
          </div>
        ) : null}
      </section>

      <CommandFeedbackBox
        state={cmd.state}
        testId="automations-command-feedback"
        onRetryPreserved={() => {
          void cmd.retryPreserved();
        }}
        onInspectReceipt={() => {
          void cmd.inspectReceipt();
        }}
      />

      {showParityDrawer ? (
        <ParityOperationDrawer
          requireDiagnosticMode
          spaceId="workflows"
          transport={transport}
          projectId={projectId}
          defaultAggregateId={automationId ?? draftId}
        />
      ) : null}
    </section>
  );
}
