// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { useI18n, t } from "../i18n";
import { SmartField } from "../components/SmartField";
import { TerminalPanel } from "../components/TerminalPanel";
import { M0_TERMINAL_INITIAL } from "../data/m0Fixtures";
import {
  MAX_TERMINAL_INPUT_BYTES,
  buildSendTerminalInputCommand,
  measureTerminalInputBytes,
} from "../ipc/terminalInput";
import { pushUnleashRoute } from "../ipc/router";
import { isWorkspaceScopedMultiTenant, useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiQueryInput, TerminalProjection, TransportAdapter } from "../ipc/types";
import { type Reading, useIpcRead } from "../ipc/useIpcRead";
import {
  CommandFeedbackBox,
  InlineConfirmDialog,
  ParityOperationDrawer,
  QueryStateView,
  asOptionalRecord,
  decodeRecordList,
  formatApprovalReason,
  formatEnumLabel,
  isValidUuid,
  openShellContextSelector,
  readOptionalString,
  readString,
  readUrlSearchParam,
  useProjectDirectory,
  useSpaceCommand,
  useUrlSearchParamSync,
} from "./shared";
import { readCurrentCommandReceipt } from "./useOrchestrationCommand";
import { BackupsPanel } from "./terminals/BackupsPanel";
import {
  decodeProcesses,
  decodeRecovery,
  decodeTerminalLog,
  formatPlainTerminalLog,
  formatProcessObservationTime,
  formatProcessState,
  isActiveProcessState,
  processSessionOptions,
  type HumanDispositionChoice,
  type ProcessRow,
  type ReconcileOutcomeChoice,
} from "./terminals/terminalReads";
import "../styles/settings-terminals.css";
import { UiDisclosure, UiDisclosureSummary } from "../components/ui/UiDisclosure";
import { UiSelect } from "../components/ui/UiSelect";
import { UiCheckbox } from "../components/ui/UiCheckbox";

const EMPTY_TERMINAL_LINES: string[] = [];
const MAX_PROCESS_AUTO_HOPS = 10;
const SHA256_REF_RE = /^sha256:[0-9a-f]{64}$/i;
const DEFAULT_RECONCILE_REASON = "Réconciliation explicite après inspection";
const DEFAULT_RESOLVE_REASON = "Décision humaine enregistrée sans fabriquer de succès";

type ProcessRowWithAction = ProcessRow & {
  readonly actionId: string | null;
  readonly originCursor: string | null;
};

type ProcessesPage = {
  readonly items: readonly ProcessRowWithAction[];
  readonly nextCursor: string | null;
};

type RecoveryReportView = {
  readonly items: ReturnType<typeof decodeRecovery>;
  readonly truncationWarning: string | null;
};

type EvidenceOption = {
  readonly ref: string;
  readonly evidenceId: string | null;
  readonly digest: string | null;
  readonly label: string;
  readonly description: string;
};

type EvidenceOptionsPage = {
  readonly items: readonly EvidenceOption[];
  readonly nextCursor: string | null;
};

type EvidenceCheckView = {
  readonly availability: string;
  readonly evidenceId: string | null;
  readonly actionId: string | null;
  readonly digest: string | null;
};

function decodeProcessesPage(value: unknown, originCursor: string | null = null): ProcessesPage {
  const baseRows = decodeProcesses(value);
  const rawRecords = decodeRecordList(value, ["processes", "items"]);
  const items: ProcessRowWithAction[] = baseRows.map((row, idx) => {
    const raw = rawRecords[idx];
    return {
      ...row,
      actionId: raw ? readOptionalString(raw, "action_id") : null,
      originCursor,
    };
  });
  const container = asOptionalRecord(value);
  return {
    items,
    nextCursor: container ? readOptionalString(container, "next_cursor") : null,
  };
}

function decodeRecoveryReport(value: unknown): RecoveryReportView {
  const container = asOptionalRecord(value);
  return {
    items: decodeRecovery(value),
    truncationWarning: container ? readOptionalString(container, "truncation_warning") : null,
  };
}

/**
 * AUI-4524 & AUI-5213 : worker_evidence.rs enregistre l’agrégat sous `observation_id`, pas `action_id`.
 * Filtre côté client les événements `ObservationRecorded` rattachés à `selectedActionId`
 * via `payload.action_id` et conserve `next_cursor`.
 */
function decodeEvidenceOptionsPage(
  value: unknown,
  selectedActionId: string | null,
): EvidenceOptionsPage {
  const byRef = new Map<string, EvidenceOption>();
  for (const rec of decodeRecordList(value, ["items", "events"])) {
    const payload = asOptionalRecord(rec.payload);
    if (selectedActionId) {
      const payloadActionId =
        (payload ? readOptionalString(payload, "action_id") : null) ??
        (payload ? readOptionalString(payload, "target_action_id") : null);
      if (payloadActionId !== null && payloadActionId !== selectedActionId) continue;
    }
    const evidenceId =
      (payload ? readOptionalString(payload, "evidence_id") : null) ??
      (payload ? readOptionalString(payload, "observation_evidence_id") : null) ??
      readOptionalString(rec, "evidence_id");
    const digest =
      (payload ? readOptionalString(payload, "evidence_ref") : null) ??
      (payload ? readOptionalString(payload, "digest") : null) ??
      (payload ? readOptionalString(payload, "content_hash") : null);
    const ref = evidenceId ?? digest;
    if (!ref || byRef.has(ref)) continue;
    const summary =
      (payload ? readOptionalString(payload, "summary") : null) ??
      (payload ? readOptionalString(payload, "kind") : null) ??
      readString(rec, "event_type", "Observation");
    const occurredAt = readOptionalString(rec, "occurred_at");
    byRef.set(ref, {
      ref,
      evidenceId: evidenceId && isValidUuid(evidenceId) ? evidenceId : null,
      digest: digest ?? null,
      label: `${summary} · ${ref.slice(0, 14)}`,
      description: occurredAt
        ? t("ui.spaces.TerminalsSpace.observee_le_p0_6d8f1b", { p0: occurredAt })
        : t("ui.spaces.TerminalsSpace.preuve_d_observation_enregis_c3c539"),
    });
  }
  const container = asOptionalRecord(value);
  return {
    items: Array.from(byRef.values()),
    nextCursor: container ? readOptionalString(container, "next_cursor") : null,
  };
}

function parseSavedTerminalLogOffset(
  raw: string | null,
): { readonly processRunUuid: string; readonly offset: number } | null {
  if (!raw) return null;
  const sep = raw.lastIndexOf(":");
  if (sep <= 0) return null;
  const processRunUuid = raw.slice(0, sep);
  const offsetRaw = raw.slice(sep + 1);
  if (!/^\d+$/.test(offsetRaw)) return null;
  const offset = Number(offsetRaw);
  if (!Number.isSafeInteger(offset) || offset < 0) return null;
  return { processRunUuid, offset };
}

function decodeEvidenceCheck(value: unknown): EvidenceCheckView {
  const rec = asOptionalRecord(value);
  const meta = rec ? asOptionalRecord(rec.evidence) : null;
  const source = meta ?? rec;
  const availability =
    (source ? readOptionalString(source, "availability") : null) ??
    (rec ? readOptionalString(rec, "availability") : null) ??
    (source && (readOptionalString(source, "evidence_id") || readOptionalString(source, "digest"))
      ? "available"
      : "unavailable");
  return {
    availability,
    evidenceId: source ? readOptionalString(source, "evidence_id") : null,
    actionId:
      (source ? readOptionalString(source, "action_id") : null) ??
      (rec ? readOptionalString(rec, "action_id") : null),
    digest:
      (source ? readOptionalString(source, "digest") : null) ??
      (source ? readOptionalString(source, "evidence_ref") : null) ??
      (source ? readOptionalString(source, "content_hash") : null) ??
      (rec ? readOptionalString(rec, "digest") : null),
  };
}

function evidenceDigestMatches(trimmedRef: string, check: EvidenceCheckView): boolean {
  if (!SHA256_REF_RE.test(trimmedRef) || check.digest === null) {
    return true;
  }
  return check.digest.trim().toLowerCase() === trimmedRef.toLowerCase();
}

function isValidEvidenceRef(ref: string): boolean {
  const trimmed = ref.trim();
  return isValidUuid(trimmed) || SHA256_REF_RE.test(trimmed);
}

function resolveEvidenceQueryUuid(
  trimmedRef: string,
  options: readonly EvidenceOption[],
): string | null {
  if (isValidUuid(trimmedRef)) {
    return trimmedRef;
  }
  if (SHA256_REF_RE.test(trimmedRef)) {
    const normalized = trimmedRef.toLowerCase();
    const match = options.find(
      (opt) => opt.digest?.toLowerCase() === normalized && opt.evidenceId !== null,
    );
    return match?.evidenceId ?? null;
  }
  return null;
}

function parseStrictDimension(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return null;
  }
  return value;
}

export function TerminalsSpace({
  transport,
  terminal: providedTerminal,
  showActivityHeading = false,
  syncUrlActivityTab = false,
  demoMode = false,
  daemonReady = true,
  onMutation,
  selectedTerminalId: requestedTerminalId = null,
  selectionRequest = 0,
}: {
  transport: TransportAdapter;
  terminal?: TerminalProjection | null;
  showActivityHeading?: boolean;
  syncUrlActivityTab?: boolean;
  demoMode?: boolean;
  daemonReady?: boolean;
  onMutation?: () => void;
  selectedTerminalId?: string | null;
  selectionRequest?: number;
}) {
  const syncBackupsUrl = showActivityHeading || syncUrlActivityTab;
  const runtime = useRuntimeContext();
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const { t } = useI18n();
  const headingId = useId();
  // Découpler les cycles de lecture : catalogue projets, reprise globale et suivi live terminal.
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [recoveryAttempt, setRecoveryAttempt] = useState(0);
  const [evidenceAttempt, setEvidenceAttempt] = useState(0);
  const [liveAttempt, setLiveAttempt] = useState(0);
  const [manualSelection, setManualSelection] = useState<{
    uuid: string;
    forId: string | null;
    forRequest: number;
  } | null>(() => {
    const fromUrl = readUrlSearchParam("terminal");
    return fromUrl
      ? { uuid: fromUrl, forId: requestedTerminalId, forRequest: selectionRequest }
      : null;
  });
  const clearedExternal =
    manualSelection !== null &&
    manualSelection.forId === requestedTerminalId &&
    manualSelection.forRequest === selectionRequest;
  const externalTarget = clearedExternal ? null : requestedTerminalId;
  const selectedProcessUuid = clearedExternal ? manualSelection.uuid : null;
  const [selectedActionId, setSelectedActionId] = useState<string | null>(() =>
    readUrlSearchParam("action"),
  );
  const [logs, setLogs] = useState<{ key: string; processRunUuid: string; offset: number } | null>(
    () => {
      const saved = parseSavedTerminalLogOffset(readUrlSearchParam("terminalLogOffset"));
      return saved ? { key: "", processRunUuid: saved.processRunUuid, offset: saved.offset } : null;
    },
  );
  const [tail, setTail] = useState<{ key: string; head: number } | null>(null);
  const [drafts, setDrafts] = useState<
    Record<string, { readonly text: string; readonly version: number }>
  >({});
  const [inputSeqs, setInputSeqs] = useState<Record<string, number>>({});
  const [backupsOpened, setBackupsOpened] = useState(
    () => syncBackupsUrl && readUrlSearchParam("activityTab") === "backups",
  );
  const [backupsInitialized, setBackupsInitialized] = useState(
    () => syncBackupsUrl && readUrlSearchParam("activityTab") === "backups",
  );
  const [rowsInput, setRowsInput] = useState("24");
  const [colsInput, setColsInput] = useState("100");
  const [recoveryFilter, setRecoveryFilter] = useState(
    () => readUrlSearchParam("recoveryFilter") ?? "",
  );
  const [processPagination, setProcessPagination] = useState<{
    project: string;
    cursor: string;
    previous: readonly ProcessRowWithAction[];
    autoHops: number;
  } | null>(null);
  const [confirmStopTarget, setConfirmStopTarget] = useState<ProcessRowWithAction | null>(null);
  const [abandonedCommandId, setAbandonedCommandId] = useState<string | null>(null);

  // Synchroniser la sélection de session, le repère d'historique et les filtres sur `popstate`.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handlePopState = () => {
      const fromUrl = readUrlSearchParam("terminal");
      const saved = parseSavedTerminalLogOffset(readUrlSearchParam("terminalLogOffset"));
      setConfirmStopTarget(null);
      setManualSelection(
        fromUrl
          ? { uuid: fromUrl, forId: requestedTerminalId, forRequest: selectionRequest }
          : null,
      );
      setLogs(
        saved ? { key: "", processRunUuid: saved.processRunUuid, offset: saved.offset } : null,
      );
      setSelectedActionId(readUrlSearchParam("action"));
      setRecoveryFilter(readUrlSearchParam("recoveryFilter") ?? "");
      if (syncBackupsUrl) {
        const openTab = readUrlSearchParam("activityTab") === "backups";
        setBackupsOpened(openTab);
        if (openTab) setBackupsInitialized(true);
      }
    };
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, [requestedTerminalId, selectionRequest, syncBackupsUrl]);

  const ptyInputRef = useRef<HTMLInputElement | null>(null);
  const pendingPtyFocusRef = useRef(false);

  // Brouillons de réconciliation et décision liés strictement à `${actionId}@${revision}`.
  const [reconcileDraft, setReconcileDraft] = useState<{
    targetKey: string;
    outcome: ReconcileOutcomeChoice | "";
    reason: string;
    evidenceRef: string;
  } | null>(null);
  const [resolveDraftsByTarget, setResolveDraftsByTarget] = useState<
    Record<
      string,
      {
        disposition: HumanDispositionChoice;
        reason: string;
        confirmed: boolean;
        evidenceRef: string;
      }
    >
  >({});

  const projectsDir = useProjectDirectory(transport, null, catalogAttempt, daemonReady);
  const activeProject = projectsDir.selectedProjectId;
  const projectNames = useMemo(
    () => new Map(projectsDir.projects.map(({ id, name }) => [id, name])),
    [projectsDir.projects],
  );
  const activeProcessPage = processPagination?.project === activeProject ? processPagination : null;
  const activeProcessCursor = activeProcessPage?.cursor ?? null;

  const processReq = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady && activeProject
        ? {
            project_id: activeProject,
            payload: activeProcessPage ? { opaque_cursor: activeProcessPage.cursor } : {},
          }
        : null,
    [activeProcessPage, activeProject, daemonReady],
  );
  const decodeCurrentProcessesPage = useCallback(
    (value: unknown) => decodeProcessesPage(value, activeProcessCursor),
    [activeProcessCursor],
  );
  const recoveryReq = useMemo<GuiQueryInput | null>(
    () => (daemonReady && !workspaceScoped ? { project_id: null, payload: {} } : null),
    [daemonReady, workspaceScoped],
  );
  const processesRead = useIpcRead(
    transport,
    "ListProcesses",
    processReq,
    decodeCurrentProcessesPage,
    liveAttempt,
  );
  const recoveryRead = useIpcRead(
    transport,
    "InspectRecovery",
    recoveryReq,
    decodeRecoveryReport,
    recoveryAttempt,
  );
  const effectiveRecoveryRead = useMemo<Reading<RecoveryReportView>>(
    () =>
      workspaceScoped
        ? { state: "ready", data: { items: [], truncationWarning: null } }
        : recoveryRead,
    [recoveryRead, workspaceScoped],
  );

  const processesPageData =
    processesRead.state === "ready" ? processesRead.data : processesRead.previousData;
  const baseProcesses = useMemo<ProcessRowWithAction[]>(() => {
    const byUuid = new Map<string, ProcessRowWithAction>();
    for (const row of activeProcessPage?.previous ?? []) {
      byUuid.set(row.processRunUuid, row);
    }
    for (const row of processesPageData?.items ?? []) {
      byUuid.set(row.processRunUuid, row);
    }
    return Array.from(byUuid.values());
  }, [activeProcessPage, processesPageData]);

  // AUI-4525 : si la session active provient d’une page antérieure (hors curseur courant),
  // rafraîchir aussi sa page d’origine afin que son statut et ses baux ne restent jamais figés.
  const baseSelectedProcess = useMemo<ProcessRowWithAction | null>(() => {
    if (externalTarget) {
      return baseProcesses.find((process) => process.terminalId === externalTarget) ?? null;
    }
    if (selectedProcessUuid) {
      return baseProcesses.find((p) => p.processRunUuid === selectedProcessUuid) ?? null;
    }
    return (
      baseProcesses.find((process) => process.terminalId && isActiveProcessState(process.state)) ??
      baseProcesses.find((process) => process.terminalId) ??
      baseProcesses[0] ??
      null
    );
  }, [baseProcesses, externalTarget, selectedProcessUuid]);

  const selectedOriginCursor =
    activeProcessPage !== null &&
    baseSelectedProcess !== null &&
    baseSelectedProcess.originCursor !== activeProcessCursor
      ? baseSelectedProcess.originCursor
      : undefined;

  const originProcessReq = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady && activeProject && selectedOriginCursor !== undefined
        ? {
            project_id: activeProject,
            payload: selectedOriginCursor ? { opaque_cursor: selectedOriginCursor } : {},
          }
        : null,
    [activeProject, daemonReady, selectedOriginCursor],
  );
  const decodeOriginProcessesPage = useCallback(
    (value: unknown) => decodeProcessesPage(value, selectedOriginCursor ?? null),
    [selectedOriginCursor],
  );
  const originProcessesRead = useIpcRead(
    transport,
    "ListProcesses",
    originProcessReq,
    decodeOriginProcessesPage,
    liveAttempt,
  );

  const processes = useMemo<ProcessRowWithAction[]>(() => {
    const originItems =
      originProcessesRead.state === "ready"
        ? originProcessesRead.data.items
        : originProcessesRead.previousData?.items;
    if (!originItems || originItems.length === 0) {
      return baseProcesses;
    }
    const freshByUuid = new Map(originItems.map((row) => [row.processRunUuid, row]));
    return baseProcesses.map((row) => freshByUuid.get(row.processRunUuid) ?? row);
  }, [baseProcesses, originProcessesRead]);
  const processesNextCursor = processesPageData?.nextCursor ?? null;

  const selectedProcess = useMemo<ProcessRowWithAction | null>(() => {
    if (externalTarget) {
      return processes.find((process) => process.terminalId === externalTarget) ?? null;
    }
    if (selectedProcessUuid) {
      // Ne jamais substituer silencieusement une session demandée par l’adresse ou la sélection.
      return processes.find((p) => p.processRunUuid === selectedProcessUuid) ?? null;
    }
    return (
      processes.find((process) => process.terminalId && isActiveProcessState(process.state)) ??
      processes.find((process) => process.terminalId) ??
      processes[0] ??
      null
    );
  }, [processes, selectedProcessUuid, externalTarget]);

  // Avancer automatiquement la pagination ListProcesses lorsqu’une cible explicite manque encore.
  useEffect(() => {
    if (
      !activeProject ||
      processesRead.state !== "ready" ||
      selectedProcess !== null ||
      (!externalTarget && !selectedProcessUuid) ||
      !processesNextCursor ||
      processesNextCursor === activeProcessPage?.cursor ||
      (activeProcessPage?.autoHops ?? 0) >= MAX_PROCESS_AUTO_HOPS
    ) {
      return;
    }
    setProcessPagination({
      project: activeProject,
      cursor: processesNextCursor,
      previous: processes,
      autoHops: (activeProcessPage?.autoHops ?? 0) + 1,
    });
  }, [
    activeProcessPage,
    activeProject,
    externalTarget,
    processes,
    processesNextCursor,
    processesRead.state,
    selectedProcess,
    selectedProcessUuid,
  ]);

  // Fermer le dialogue d’arrêt si la cible disparaît, n’est plus active ou change de révision/identité.
  useEffect(() => {
    if (!confirmStopTarget) return;
    const latest = processes.find((p) => p.processRunUuid === confirmStopTarget.processRunUuid);
    if (
      !latest ||
      !isActiveProcessState(latest.state) ||
      latest.terminalId !== confirmStopTarget.terminalId ||
      latest.actionRevision !== confirmStopTarget.actionRevision ||
      latest.fence !== confirmStopTarget.fence
    ) {
      setConfirmStopTarget(null);
    }
  }, [confirmStopTarget, processes]);

  const lastObservation = formatProcessObservationTime(selectedProcess?.lastObservedAtMs ?? null);

  const terminalKey = selectedProcess
    ? `${activeProject ?? ""}:${selectedProcess.processRunUuid}:${String(selectedProcess.fence)}`
    : "";
  // Identité stable de la session (indépendante des renouvellements de barrière `fence`) pour brouillons et séquences.
  const terminalSessionKey = selectedProcess
    ? `${activeProject ?? ""}:${selectedProcess.processRunUuid}:${selectedProcess.terminalId ?? ""}`
    : "";
  const ptyDraft = drafts[terminalSessionKey] ?? { text: "", version: 0 };
  const ptyInput = ptyDraft.text;
  const ptyInputBytes = measureTerminalInputBytes(ptyInput);
  const ptyInputTooLong = ptyInputBytes > MAX_TERMINAL_INPUT_BYTES;
  // AUI-3848 : associer strictement le repère d’historique au terminal (jamais réutilisé pour une autre session).
  const browsingHistory = Boolean(
    logs &&
    selectedProcess &&
    (logs.key === terminalKey ||
      (logs.key === "" && logs.processRunUuid === selectedProcess.processRunUuid)),
  );
  const logOffset =
    browsingHistory && logs
      ? logs.offset
      : Math.max(0, (tail?.key === terminalKey ? tail.head : 0) - 4096);

  useUrlSearchParamSync({
    terminal: selectedProcessUuid,
    terminalLogOffset:
      browsingHistory && selectedProcess && logs
        ? `${selectedProcess.processRunUuid}:${String(logs.offset)}`
        : null,
    action: selectedActionId,
    recoveryFilter: recoveryFilter.trim() || null,
    ...(syncBackupsUrl ? { activityTab: backupsOpened ? "backups" : null } : {}),
  });
  const selectedTerminalId = selectedProcess?.terminalId ?? null;
  const logReq = useMemo<GuiQueryInput | null>(() => {
    if (!activeProject || !selectedTerminalId) return null;
    return {
      project_id: activeProject,
      payload: {
        terminal_id: selectedTerminalId,
        after_offset: logOffset,
        max_bytes: 4096,
      },
    };
  }, [activeProject, logOffset, selectedTerminalId]);
  const logStreamKey = selectedProcess
    ? `${selectedProcess.processRunUuid}:${selectedTerminalId ?? ""}`
    : null;
  const decodeLogPage = useCallback(
    (value: unknown) => ({
      ...decodeTerminalLog(value, logStreamKey),
      requestedTerminalId: selectedTerminalId,
      requestedOffset: logOffset,
    }),
    [logOffset, logStreamKey, selectedTerminalId],
  );
  const logRead = useIpcRead(transport, "ReadTerminalLog", logReq, decodeLogPage, liveAttempt);
  const recentLog = logRead.state === "ready" ? logRead.data : logRead.previousData;
  const logLines =
    recentLog?.requestedTerminalId === selectedTerminalId && recentLog.requestedOffset === logOffset
      ? recentLog.lines
      : EMPTY_TERMINAL_LINES;

  useEffect(() => {
    if (
      !browsingHistory &&
      logRead.state === "ready" &&
      logRead.data.requestedTerminalId === selectedTerminalId &&
      logRead.data.headOffset !== undefined
    ) {
      const head = logRead.data.headOffset;
      setTail((previous) =>
        previous?.key === terminalKey && previous.head === head
          ? previous
          : { key: terminalKey, head },
      );
    }
  }, [browsingHistory, logRead, selectedTerminalId, terminalKey]);

  const refreshLive = useCallback(() => {
    setLiveAttempt((n) => n + 1);
  }, []);
  const refreshAll = useCallback(() => {
    setProcessPagination(null);
    setCatalogAttempt((n) => n + 1);
    setRecoveryAttempt((n) => n + 1);
    setLiveAttempt((n) => n + 1);
  }, []);

  // Le flux d’événements ne publie pas les octets PTY volatils : ne rafraîchir que le suivi live.
  useEffect(() => {
    if (
      !daemonReady ||
      !selectedTerminalId ||
      !selectedProcess ||
      !isActiveProcessState(selectedProcess.state) ||
      processesRead.state !== "ready" ||
      logRead.state === "loading"
    )
      return;
    const timer = window.setTimeout(refreshLive, 1000);
    return () => {
      window.clearTimeout(timer);
    };
  }, [daemonReady, selectedTerminalId, selectedProcess, processesRead.state, logRead, refreshLive]);

  const pendingTerminalInputRef = useRef<{
    readonly sessionKey: string;
    readonly text: string;
    readonly draftVersion: number;
    readonly sentSeq: number;
  } | null>(null);
  const finalizedInputCommandIdsRef = useRef<Set<string>>(new Set());
  const [pendingAutoSend, setPendingAutoSend] = useState<{
    readonly projectId: string;
    readonly terminalId: string;
    readonly processRunUuid: string;
    readonly sessionKey: string;
    readonly text: string;
    readonly draftVersion: number;
    readonly minControlRevision: number;
  } | null>(null);

  const finalizeAcceptedTerminalInput = useCallback((commandId: string) => {
    if (finalizedInputCommandIdsRef.current.has(commandId)) return;
    const pending = pendingTerminalInputRef.current;
    if (!pending) return;
    finalizedInputCommandIdsRef.current.add(commandId);
    pendingTerminalInputRef.current = null;
    setDrafts((previous) => {
      const current = previous[pending.sessionKey];
      if (!current || current.version !== pending.draftVersion || current.text !== pending.text) {
        return previous;
      }
      return {
        ...previous,
        [pending.sessionKey]: { text: "", version: current.version + 1 },
      };
    });
    setInputSeqs((previous) => ({
      ...previous,
      [pending.sessionKey]: Math.max(previous[pending.sessionKey] ?? 1, pending.sentSeq + 1),
    }));
  }, []);

  const queueAutoSendAfterAcquire = useCallback(
    (entry: {
      readonly projectId: string;
      readonly terminalId: string;
      readonly processRunUuid: string;
      readonly sessionKey: string;
      readonly text: string;
      readonly draftVersion: number;
      readonly minControlRevision: number;
    }) => {
      setPendingAutoSend((current) => current ?? entry);
    },
    [],
  );

  const trackTerminalInputSubmission = useCallback(
    (sessionKey: string, text: string, draftVersion: number, sentSeq: number) => {
      pendingTerminalInputRef.current = {
        sessionKey,
        text,
        draftVersion,
        sentSeq,
      };
    },
    [],
  );

  const cmd = useSpaceCommand(transport, (op, receipt) => {
    setAbandonedCommandId(null);
    if (op === "SendTerminalInput") {
      finalizeAcceptedTerminalInput(receipt.command_id);
    }
    if (op === "ReconcileAction" || op === "ResolveActionOutcome" || op === "StopProcess") {
      onMutation?.();
    }
    if (op === "ReconcileAction" || op === "ResolveActionOutcome" || op === "ReconcileProcess") {
      setRecoveryAttempt((n) => n + 1);
    }
    refreshLive();
  });

  const unknownCmdState = cmd.state.kind === "outcome_unknown" ? cmd.state : null;
  const reconciledReceipt = unknownCmdState ? readCurrentCommandReceipt(unknownCmdState) : null;
  const reconciledCommandId = reconciledReceipt?.command_id ?? null;
  const [reconciledRefreshedId, setReconciledRefreshedId] = useState<string | null>(null);
  useEffect(() => {
    if (!reconciledCommandId || reconciledCommandId === reconciledRefreshedId) return;
    setReconciledRefreshedId(reconciledCommandId);
    refreshLive();
    setRecoveryAttempt((n) => n + 1);
  }, [reconciledCommandId, reconciledRefreshedId, refreshLive]);

  const effectiveCmdState =
    unknownCmdState && reconciledReceipt
      ? {
          kind: "receipt" as const,
          operation: unknownCmdState.operation,
          command: unknownCmdState.command,
          receipt: reconciledReceipt,
        }
      : cmd.state;

  const unresolvedCmd =
    (effectiveCmdState.kind === "outcome_unknown" || effectiveCmdState.kind === "retryable") &&
    abandonedCommandId !== effectiveCmdState.command.command_id
      ? effectiveCmdState
      : null;
  const unresolvedCommand = unresolvedCmd !== null;

  const recoveryReport =
    effectiveRecoveryRead.state === "ready"
      ? effectiveRecoveryRead.data
      : effectiveRecoveryRead.previousData;
  const allRecoveryItems = useMemo(() => recoveryReport?.items ?? [], [recoveryReport]);
  const recoveryTruncationWarning = recoveryReport?.truncationWarning ?? null;
  const recoveryItems = useMemo(() => {
    const needle = recoveryFilter.trim().toLowerCase();
    if (!needle) {
      return allRecoveryItems;
    }
    return allRecoveryItems.filter(
      (item) =>
        item.actionId.toLowerCase().includes(needle) ||
        item.reason.toLowerCase().includes(needle) ||
        item.classification.toLowerCase().includes(needle) ||
        (item.projectId
          ? (projectNames.get(item.projectId) ?? "").toLowerCase().includes(needle)
          : false),
    );
  }, [allRecoveryItems, projectNames, recoveryFilter]);

  // Ne jamais basculer silencieusement vers une autre action si la sélection explicite sort du filtre.
  const selectedRecoveryItem = useMemo(() => {
    if (selectedActionId) {
      return recoveryItems.find((item) => item.actionId === selectedActionId) ?? null;
    }
    return recoveryItems[0] ?? null;
  }, [recoveryItems, selectedActionId]);

  const recoveryTargetKey = selectedRecoveryItem
    ? `${selectedRecoveryItem.actionId}@${String(selectedRecoveryItem.revision)}`
    : "";
  const reconcileOutcome: ReconcileOutcomeChoice | "" =
    reconcileDraft?.targetKey === recoveryTargetKey ? reconcileDraft.outcome : "";
  const reconcileReason =
    reconcileDraft?.targetKey === recoveryTargetKey
      ? reconcileDraft.reason
      : DEFAULT_RECONCILE_REASON;
  const reconcileEvidenceRef =
    reconcileDraft?.targetKey === recoveryTargetKey ? reconcileDraft.evidenceRef : "";

  const currentResolveDraft = recoveryTargetKey
    ? resolveDraftsByTarget[recoveryTargetKey]
    : undefined;
  const humanDisposition: HumanDispositionChoice = currentResolveDraft?.disposition ?? "";
  const humanOutcomeReason = currentResolveDraft?.reason ?? DEFAULT_RESOLVE_REASON;
  const confirmResolveOutcome = currentResolveDraft?.confirmed ?? false;
  const resolveEvidenceRef = currentResolveDraft?.evidenceRef ?? "";

  const updateReconcileDraft = (
    patch: Partial<{ outcome: ReconcileOutcomeChoice | ""; reason: string; evidenceRef: string }>,
  ) => {
    if (!recoveryTargetKey) return;
    setReconcileDraft((prev) => ({
      targetKey: recoveryTargetKey,
      outcome: prev?.targetKey === recoveryTargetKey ? prev.outcome : "",
      reason: prev?.targetKey === recoveryTargetKey ? prev.reason : DEFAULT_RECONCILE_REASON,
      evidenceRef: prev?.targetKey === recoveryTargetKey ? prev.evidenceRef : "",
      ...patch,
    }));
  };

  const updateResolveDraft = (
    patch: Partial<{
      disposition: HumanDispositionChoice;
      reason: string;
      confirmed: boolean;
      evidenceRef: string;
    }>,
  ) => {
    if (!recoveryTargetKey) return;
    setResolveDraftsByTarget((prev) => {
      const existing = prev[recoveryTargetKey] ?? {
        disposition: "" as HumanDispositionChoice,
        reason: DEFAULT_RESOLVE_REASON,
        confirmed: false,
        evidenceRef: "",
      };
      const replacingDisposition =
        patch.disposition !== undefined && patch.disposition !== existing.disposition;
      const replacingFilledReason =
        patch.reason !== undefined &&
        patch.reason !== existing.reason &&
        existing.reason.trim().length > 0;
      const replacingFilledEvidence =
        patch.evidenceRef !== undefined &&
        patch.evidenceRef !== existing.evidenceRef &&
        existing.evidenceRef.trim().length > 0;
      const shouldRevokeConfirmation =
        patch.confirmed === undefined &&
        existing.confirmed &&
        (replacingDisposition || replacingFilledReason || replacingFilledEvidence);
      return {
        ...prev,
        [recoveryTargetKey]: {
          ...existing,
          ...patch,
          ...(shouldRevokeConfirmation ? { confirmed: false } : {}),
        },
      };
    });
  };

  // AUI-4526 : effacer réellement la confirmation lorsqu’un filtre ou une mise à jour retire l’action ciblée.
  useEffect(() => {
    if (effectiveRecoveryRead.state !== "ready") return;
    setResolveDraftsByTarget((prev) => {
      let changed = false;
      const next: typeof prev = {};
      for (const [key, entry] of Object.entries(prev)) {
        if (entry.confirmed && key !== recoveryTargetKey) {
          next[key] = { ...entry, confirmed: false };
          changed = true;
        } else {
          next[key] = entry;
        }
      }
      return changed ? next : prev;
    });
  }, [effectiveRecoveryRead.state, recoveryTargetKey]);

  const reconcileNeedsEvidence = reconcileOutcome === "confirmed_success";
  const resolveNeedsEvidence = humanDisposition === "external_effect_confirmed_by_evidence";

  // AUI-4524 & AUI-5213 : worker_evidence.rs enregistre l’agrégat sous observation_id, pas action_id.
  // Interroger SearchEvents par event_type + query (filtré dans payload_json côté daemon), filtrer côté client
  // et conserver next_cursor pour paginer sans perte ni doublon.
  const evidenceActionId = selectedRecoveryItem?.actionId ?? null;
  const evidenceProjectId = selectedRecoveryItem?.projectId ?? null;
  const needsEvidenceCatalog = reconcileNeedsEvidence || resolveNeedsEvidence;
  const evidenceScopeKey = `${evidenceProjectId ?? "global"}:${evidenceActionId ?? "none"}:${String(recoveryAttempt + evidenceAttempt)}`;
  const currentEvidenceScopeKeyRef = useRef(evidenceScopeKey);
  currentEvidenceScopeKeyRef.current = evidenceScopeKey;
  const [extraEvidencePages, setExtraEvidencePages] = useState<{
    key: string;
    items: EvidenceOption[];
    nextCursor: string | null | undefined;
    loading: boolean;
    error: string | null;
  }>({ key: "", items: [], nextCursor: undefined, loading: false, error: null });

  const evidenceCatalogReq = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady && evidenceActionId && needsEvidenceCatalog
        ? {
            project_id: evidenceProjectId,
            payload: {
              event_type: "ObservationRecorded",
              query: evidenceActionId,
              page_size: 50,
            },
          }
        : null,
    [daemonReady, evidenceActionId, evidenceProjectId, needsEvidenceCatalog],
  );
  const decodeEvidenceForAction = useCallback(
    (value: unknown) => decodeEvidenceOptionsPage(value, evidenceActionId),
    [evidenceActionId],
  );
  const evidenceCatalogRead = useIpcRead(
    transport,
    "SearchEvents",
    evidenceCatalogReq,
    decodeEvidenceForAction,
    recoveryAttempt + evidenceAttempt,
  );
  const activeExtraEvidence =
    extraEvidencePages.key === evidenceScopeKey ? extraEvidencePages : null;
  const evidenceNextCursor =
    activeExtraEvidence && activeExtraEvidence.nextCursor !== undefined
      ? activeExtraEvidence.nextCursor
      : evidenceCatalogRead.state === "ready"
        ? evidenceCatalogRead.data.nextCursor
        : null;
  const evidenceOptions = useMemo(() => {
    if (evidenceCatalogRead.state !== "ready") return [];
    const byRef = new Map<string, EvidenceOption>();
    for (const item of [...evidenceCatalogRead.data.items, ...(activeExtraEvidence?.items ?? [])]) {
      if (!byRef.has(item.ref)) {
        byRef.set(item.ref, item);
      }
    }
    return Array.from(byRef.values());
  }, [activeExtraEvidence?.items, evidenceCatalogRead]);
  const loadMoreEvidence = useCallback(() => {
    if (!selectedRecoveryItem || !evidenceNextCursor || activeExtraEvidence?.loading) {
      return;
    }
    const cursorToFetch = evidenceNextCursor;
    const requestScopeKey = evidenceScopeKey;
    const targetActionId = selectedRecoveryItem.actionId;
    setExtraEvidencePages((prev) => ({
      key: requestScopeKey,
      items: prev.key === requestScopeKey ? prev.items : [],
      nextCursor: prev.key === requestScopeKey ? prev.nextCursor : cursorToFetch,
      loading: true,
      error: null,
    }));
    void transport
      .executeQuery("SearchEvents", {
        project_id: selectedRecoveryItem.projectId,
        payload: {
          event_type: "ObservationRecorded",
          query: targetActionId,
          page_size: 50,
          opaque_cursor: cursorToFetch,
        },
      })
      .then(
        ({ result }) => {
          if (currentEvidenceScopeKeyRef.current !== requestScopeKey) return;
          const decoded = decodeEvidenceOptionsPage(result, targetActionId);
          setExtraEvidencePages((prev) => {
            if (currentEvidenceScopeKeyRef.current !== requestScopeKey) return prev;
            const existing = prev.key === requestScopeKey ? prev.items : [];
            const byRef = new Map<string, EvidenceOption>();
            for (const item of [...existing, ...decoded.items]) {
              if (!byRef.has(item.ref)) {
                byRef.set(item.ref, item);
              }
            }
            return {
              key: requestScopeKey,
              items: Array.from(byRef.values()),
              nextCursor: decoded.nextCursor,
              loading: false,
              error: null,
            };
          });
        },
        () => {
          if (currentEvidenceScopeKeyRef.current !== requestScopeKey) return;
          setExtraEvidencePages((prev) => {
            if (currentEvidenceScopeKeyRef.current !== requestScopeKey) return prev;
            return {
              key: requestScopeKey,
              items: prev.key === requestScopeKey ? prev.items : [],
              nextCursor: cursorToFetch,
              loading: false,
              error: t("ui.spaces.TerminalsSpace.impossible_de_charger_les_ob_51d5f8"),
            };
          });
        },
      );
  }, [
    activeExtraEvidence?.loading,
    evidenceNextCursor,
    evidenceScopeKey,
    selectedRecoveryItem,
    transport,
    t,
  ]);
  const evidenceCatalogLoading =
    evidenceCatalogRead.state === "loading" || activeExtraEvidence?.loading === true;
  const evidenceEmptyMessage =
    evidenceCatalogRead.state === "error"
      ? t("ui.spaces.TerminalsSpace.echec_de_lecture_des_observa_003a26")
      : evidenceNextCursor
        ? t("ui.spaces.TerminalsSpace.aucune_observation_correspon_0a2abf")
        : t("ui.spaces.TerminalsSpace.aucune_observation_enregistr_f300ce");

  const reconcileEvidenceTrimmed = reconcileEvidenceRef.trim();
  const reconcileResolvedEvidenceId = useMemo(
    () => resolveEvidenceQueryUuid(reconcileEvidenceTrimmed, evidenceOptions),
    [evidenceOptions, reconcileEvidenceTrimmed],
  );
  const reconcileEvidenceCheckReq = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady &&
      selectedRecoveryItem &&
      reconcileNeedsEvidence &&
      reconcileResolvedEvidenceId !== null
        ? {
            project_id: selectedRecoveryItem.projectId,
            payload: { evidence_id: reconcileResolvedEvidenceId },
          }
        : null,
    [daemonReady, reconcileNeedsEvidence, reconcileResolvedEvidenceId, selectedRecoveryItem],
  );
  const reconcileEvidenceCheck = useIpcRead(
    transport,
    "ReadEvidence",
    reconcileEvidenceCheckReq,
    decodeEvidenceCheck,
    recoveryAttempt,
  );
  const reconcileEvidenceReady =
    !reconcileNeedsEvidence ||
    (reconcileResolvedEvidenceId !== null &&
      selectedRecoveryItem !== null &&
      reconcileEvidenceCheck.state === "ready" &&
      reconcileEvidenceCheck.data.availability === "available" &&
      reconcileEvidenceCheck.data.evidenceId === reconcileResolvedEvidenceId &&
      reconcileEvidenceCheck.data.actionId === selectedRecoveryItem.actionId &&
      evidenceDigestMatches(reconcileEvidenceTrimmed, reconcileEvidenceCheck.data));

  const resolveEvidenceTrimmed = resolveEvidenceRef.trim();
  const resolveResolvedEvidenceId = useMemo(
    () => resolveEvidenceQueryUuid(resolveEvidenceTrimmed, evidenceOptions),
    [evidenceOptions, resolveEvidenceTrimmed],
  );
  const resolveEvidenceCheckReq = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady &&
      selectedRecoveryItem &&
      resolveNeedsEvidence &&
      resolveResolvedEvidenceId !== null
        ? {
            project_id: selectedRecoveryItem.projectId,
            payload: { evidence_id: resolveResolvedEvidenceId },
          }
        : null,
    [daemonReady, resolveNeedsEvidence, resolveResolvedEvidenceId, selectedRecoveryItem],
  );
  const resolveEvidenceCheck = useIpcRead(
    transport,
    "ReadEvidence",
    resolveEvidenceCheckReq,
    decodeEvidenceCheck,
    recoveryAttempt,
  );
  const resolveEvidenceReady =
    !resolveNeedsEvidence ||
    (resolveResolvedEvidenceId !== null &&
      selectedRecoveryItem !== null &&
      resolveEvidenceCheck.state === "ready" &&
      resolveEvidenceCheck.data.availability === "available" &&
      resolveEvidenceCheck.data.evidenceId === resolveResolvedEvidenceId &&
      resolveEvidenceCheck.data.actionId === selectedRecoveryItem.actionId &&
      evidenceDigestMatches(resolveEvidenceTrimmed, resolveEvidenceCheck.data));

  const effectiveInputSeq = Math.max(
    inputSeqs[terminalSessionKey] ?? 1,
    selectedProcess?.nextInputSeq ?? 1,
  );
  const liveTerminal = useMemo<TerminalProjection | null>(() => {
    if (!selectedProcess?.terminalId) return null;
    return {
      processRunUuid: selectedProcess.processRunUuid,
      terminalId: selectedProcess.terminalId,
      projectId: activeProject,
      worktree: selectedProcess.worktree,
      leaseId: selectedProcess.leaseId,
      fence: selectedProcess.fence,
      controlRevision: selectedProcess.controlRevision,
      nextInputSeq: selectedProcess.nextInputSeq,
      attached: isActiveProcessState(selectedProcess.state) && selectedProcess.leaseId !== null,
      initialLines: logLines,
    };
  }, [activeProject, logLines, selectedProcess]);
  const terminal =
    providedTerminal !== undefined
      ? providedTerminal
      : demoMode
        ? M0_TERMINAL_INITIAL
        : liveTerminal;
  const hasTerminalTarget = Boolean(
    activeProject &&
    (processesRead.state === "ready" ||
      (processesRead.state === "loading" && processesRead.previousData !== undefined)) &&
    selectedProcess?.terminalId &&
    isValidUuid(selectedProcess.processRunUuid),
  );
  const submitting = effectiveCmdState.kind === "submitting";
  const pendingOperation =
    effectiveCmdState.kind === "submitting" ? effectiveCmdState.operation : null;
  const commandLocked = submitting || unresolvedCommand;
  const isProcessActive = selectedProcess ? isActiveProcessState(selectedProcess.state) : false;
  const canAcquireControl =
    !readOnlySession &&
    !commandLocked &&
    hasTerminalTarget &&
    (isProcessActive || selectedProcess?.state === "suspect");
  const canAutoAcquireLease =
    !readOnlySession &&
    !commandLocked &&
    hasTerminalTarget &&
    isProcessActive &&
    selectedProcess?.state !== "suspect";
  const actionRevision = selectedProcess?.actionRevision ?? null;
  const hasControlLease = Boolean(selectedProcess?.leaseId);
  const canUseLease =
    !readOnlySession && !commandLocked && hasTerminalTarget && isProcessActive && hasControlLease;

  const hasPendingAutoSendForSelected = Boolean(
    pendingAutoSend &&
    activeProject &&
    selectedProcess &&
    pendingAutoSend.projectId === activeProject &&
    pendingAutoSend.terminalId === selectedProcess.terminalId &&
    pendingAutoSend.processRunUuid === selectedProcess.processRunUuid,
  );

  useEffect(() => {
    if (!pendingAutoSend) return;
    if (
      !canUseLease ||
      !activeProject ||
      !selectedProcess?.terminalId ||
      !selectedProcess.leaseId ||
      activeProject !== pendingAutoSend.projectId ||
      selectedProcess.terminalId !== pendingAutoSend.terminalId ||
      selectedProcess.processRunUuid !== pendingAutoSend.processRunUuid ||
      selectedProcess.controlRevision < pendingAutoSend.minControlRevision
    ) {
      return;
    }
    const queued = pendingAutoSend;
    setPendingAutoSend(null);
    const sentSeq = Math.max(inputSeqs[queued.sessionKey] ?? 1, selectedProcess.nextInputSeq);
    const built = buildSendTerminalInputCommand({
      projectId: activeProject,
      terminalId: selectedProcess.terminalId,
      processRunUuid: selectedProcess.processRunUuid,
      leaseId: selectedProcess.leaseId,
      fence: selectedProcess.fence,
      controlRevision: selectedProcess.controlRevision,
      inputSeq: sentSeq,
      inputText: queued.text,
    });
    if (!built) return;
    pendingTerminalInputRef.current = {
      sessionKey: queued.sessionKey,
      text: queued.text,
      draftVersion: queued.draftVersion,
      sentSeq,
    };
    void cmd.submit("SendTerminalInput", {
      projectId: built.project_id,
      aggregateId: built.aggregate_id,
      expectedRevision: built.expected_revision,
      payload: built.payload,
    });
  }, [activeProject, canUseLease, cmd, inputSeqs, pendingAutoSend, selectedProcess]);

  useEffect(() => {
    if (
      pendingPtyFocusRef.current &&
      canUseLease &&
      ptyInputRef.current &&
      !ptyInputRef.current.disabled
    ) {
      pendingPtyFocusRef.current = false;
      ptyInputRef.current.focus();
    }
  }, [canUseLease, effectiveCmdState.kind]);

  const parsedRows = parseStrictDimension(rowsInput, 1, 500);
  const parsedCols = parseStrictDimension(colsInput, 1, 1000);
  const dimensionsValid = parsedRows !== null && parsedCols !== null;

  // Vérifier la correspondance stricte entre le projet, l’action source du terminal et l’action sélectionnée.
  const processProjectMatchesRecovery = Boolean(
    activeProject &&
    selectedRecoveryItem?.projectId &&
    selectedRecoveryItem.projectId === activeProject,
  );
  const processActionMatchesRecovery = Boolean(
    selectedProcess?.actionId &&
    selectedRecoveryItem &&
    selectedProcess.actionId === selectedRecoveryItem.actionId,
  );
  const canReconcileAction = Boolean(
    !readOnlySession &&
    !commandLocked &&
    selectedRecoveryItem &&
    reconcileOutcome !== "" &&
    reconcileReason.trim().length > 0 &&
    reconcileEvidenceReady,
  );
  const canReconcileProcess = Boolean(
    !readOnlySession &&
    !commandLocked &&
    hasTerminalTarget &&
    selectedRecoveryItem &&
    selectedRecoveryItem.lastDispatchId &&
    isValidUuid(selectedRecoveryItem.lastDispatchId) &&
    processProjectMatchesRecovery &&
    processActionMatchesRecovery,
  );
  const canResolveOutcome = Boolean(
    !readOnlySession &&
    !commandLocked &&
    selectedRecoveryItem &&
    humanDisposition !== "" &&
    humanOutcomeReason.trim().length > 0 &&
    confirmResolveOutcome &&
    resolveEvidenceReady,
  );

  const renderEvidenceStatusMessage = (
    trimmedRef: string,
    resolvedId: string | null,
    checkRead: typeof reconcileEvidenceCheck,
  ): string | null => {
    if (!trimmedRef) {
      return t("ui.spaces.TerminalsSpace.selectionnez_ou_renseignez_u_9a2064");
    }
    if (!isValidEvidenceRef(trimmedRef)) {
      return t("ui.spaces.TerminalsSpace.reference_de_preuve_invalide_fe7e7d");
    }
    if (resolvedId === null) {
      return t("ui.spaces.TerminalsSpace.preuve_uuid_requis");
    }
    if (checkRead.state === "loading") {
      return t("ui.spaces.TerminalsSpace.verification_de_la_disponibi_73836c");
    }
    if (checkRead.state === "error") {
      return t("ui.spaces.TerminalsSpace.preuve_introuvable_ou_illisi_af2565");
    }
    if (checkRead.data.availability !== "available") {
      return t("ui.spaces.TerminalsSpace.preuve_indisponible_p0_impos_7e8e15", {
        p0: formatEnumLabel(checkRead.data.availability),
      });
    }
    if (
      checkRead.data.evidenceId !== resolvedId ||
      (selectedRecoveryItem !== null &&
        checkRead.data.actionId !== selectedRecoveryItem.actionId) ||
      !evidenceDigestMatches(trimmedRef, checkRead.data)
    ) {
      return t("ui.spaces.TerminalsSpace.preuve_non_correspondante");
    }
    return null;
  };

  const reconcileEvidenceError = reconcileNeedsEvidence
    ? renderEvidenceStatusMessage(
        reconcileEvidenceTrimmed,
        reconcileResolvedEvidenceId,
        reconcileEvidenceCheck,
      )
    : null;
  const resolveEvidenceError = resolveNeedsEvidence
    ? renderEvidenceStatusMessage(
        resolveEvidenceTrimmed,
        resolveResolvedEvidenceId,
        resolveEvidenceCheck,
      )
    : null;

  const renderEvidencePagination = (prefix: "reconcile" | "resolve") => (
    <>
      {evidenceNextCursor ? (
        <div className="space-actions space-mt-1" data-testid={`${prefix}-evidence-pagination`}>
          <Button
            className="control-button"
            isDisabled={activeExtraEvidence?.loading === true}
            onPress={loadMoreEvidence}
            data-testid="terminals-btn-charger-plus-d-observations"
          >
            {activeExtraEvidence?.loading === true
              ? "Chargement des observations…"
              : t("ui.spaces.TerminalsSpace.charger_plus_d_observations_5f4406")}
          </Button>
          <span
            className="space-muted"
            role="status"
            aria-live="polite"
            data-testid="terminals-alert-p0-p1-d-autres-pages-sont-di"
          >
            {evidenceOptions.length > 0
              ? t("ui.spaces.AgentsSpace.p0_p1_d_autres_pages_sont_di_f2a604", {
                  p0: String(evidenceOptions.length),
                  p1: evidenceOptions.length > 1 ? "observations chargées" : "observation chargée",
                })
              : t("ui.spaces.TerminalsSpace.aucune_observation_sur_les_p_d13e25")}
          </span>
        </div>
      ) : null}
      {activeExtraEvidence?.error ? (
        <div
          role="alert"
          className="space-error-box space-mt-1"
          data-testid={`${prefix}-evidence-page-error`}
        >
          <span>
            {activeExtraEvidence.error}{" "}
            {t("ui.spaces.TerminalsSpace.reessayez_avec_charger_plus__85bab9")}
          </span>
        </div>
      ) : null}
    </>
  );

  return (
    <section className="space-stack terminals-space" aria-labelledby={headingId}>
      {showActivityHeading ? (
        <div className="local-page-header">
          <h1 id={headingId} className="local-page-heading">
            {t("shell.activityHeading")}{" "}
          </h1>
          <Button
            className="control-button"
            onPress={refreshAll}
            data-testid="terminals-btn-actualiser-les-sessions"
          >
            {t("ui.spaces.TerminalsSpace.actualiser_les_sessions_90d73a")}{" "}
          </Button>
        </div>
      ) : null}
      <div className="local-page-header terminals-section-header">
        <h2
          {...(!showActivityHeading ? { id: headingId } : {})}
          className="terminals-section-heading"
        >
          {t("ui.spaces.TerminalsSpace.terminaux_abc9ce")}{" "}
        </h2>
        {!showActivityHeading ? (
          <Button
            className="control-button"
            onPress={refreshAll}
            data-testid="terminals-btn-actualiser-les-sessions-2"
          >
            {t("ui.spaces.TerminalsSpace.actualiser_les_sessions_90d73a")}{" "}
          </Button>
        ) : null}
      </div>
      {externalTarget && processesRead.state === "ready" && !selectedProcess ? (
        <div role="status" className="space-warning-box" data-testid="terminal-target-missing">
          <span>
            {processesNextCursor
              ? t("ui.spaces.TerminalsSpace.le_terminal_demande_n_a_pas__ba184e")
              : t("ui.spaces.TerminalsSpace.le_terminal_demande_n_est_pa_7692a4")}
          </span>
        </div>
      ) : null}
      {!externalTarget &&
      selectedProcessUuid &&
      processesRead.state === "ready" &&
      !selectedProcess ? (
        <div role="status" className="space-warning-box" data-testid="terminal-url-target-missing">
          <span>
            {processesNextCursor
              ? t("ui.spaces.TerminalsSpace.la_session_demandee_dans_l_a_7ad285")
              : t("ui.spaces.TerminalsSpace.la_session_demandee_dans_l_a_37e274")}
          </span>
          <Button
            className="control-button"
            onPress={() => {
              setManualSelection(null);
            }}
            data-testid="terminals-btn-afficher-les-sessions-dispon"
          >
            {t("ui.spaces.TerminalsSpace.afficher_les_sessions_dispon_485adf")}{" "}
          </Button>
        </div>
      ) : null}
      <section className="panel-card space-panel terminals-workbench">
        <div className="terminal-target">
          {daemonReady &&
          activeProject &&
          (processesRead.state !== "ready" || processes.length > 0) ? (
            <QueryStateView
              reading={processesRead}
              emptyCheck={() => processes.length === 0}
              emptyLabel={t("ui.spaces.TerminalsSpace.les_terminaux_des_executions_eaa458")}
              loadingLabel={t("ui.spaces.TerminalsSpace.lecture_des_sessions_9767cd")}
              errorLabel={t("ui.spaces.TerminalsSpace.impossible_de_lire_les_sessi_48254c")}
              onRetry={refreshAll}
              testId="terminals-query-item-l1142"
            >
              {() => (
                <>
                  <SmartField
                    label={t("ui.spaces.SettingsSpace.session_f7f199")}
                    value={selectedProcess?.processRunUuid ?? ""}
                    options={processSessionOptions(processes)}
                    onValueChange={(id) => {
                      if (id) {
                        setConfirmStopTarget(null);
                        setManualSelection({
                          uuid: id,
                          forId: requestedTerminalId,
                          forRequest: selectionRequest,
                        });
                      }
                    }}
                    testId="terminals-field-session"
                  />
                  {processesNextCursor && processesNextCursor !== activeProcessPage?.cursor ? (
                    <Button
                      className="control-button"
                      isDisabled={processesRead.state === "loading"}
                      onPress={() => {
                        setProcessPagination({
                          project: activeProject,
                          cursor: processesNextCursor,
                          previous: processes,
                          autoHops: activeProcessPage?.autoHops ?? 0,
                        });
                      }}
                      data-testid="terminals-btn-charger-les-sessions-suivant"
                    >
                      {t("ui.spaces.TerminalsSpace.charger_les_sessions_suivant_2d8c0b")}{" "}
                    </Button>
                  ) : null}
                </>
              )}
            </QueryStateView>
          ) : null}
          {selectedProcess ? (
            <div
              className="terminal-path"
              role="status"
              aria-live="polite"
              aria-atomic="true"
              aria-label={t("ui.spaces.TerminalsSpace.etat_de_la_session_5b8141")}
              data-testid="terminals-alert-observe-le-controle-terminal"
            >
              <span className="badge" data-testid="terminals-badge-dernier-etat-observe">
                {t("ui.spaces.TerminalsSpace.dernier_etat_observe_a28539")}{" "}
                {formatProcessState(selectedProcess.state)}
              </span>
              {lastObservation ? (
                <span>
                  {t("ui.spaces.TerminalsSpace.observe_le_85906d")}{" "}
                  <time dateTime={lastObservation.iso}>{lastObservation.label}</time>
                </span>
              ) : (
                <span>{t("ui.spaces.TerminalsSpace.heure_d_observation_inconnue_4d6996")}</span>
              )}
              {isProcessActive ? (
                <span
                  className={
                    readOnlySession
                      ? "badge"
                      : canUseLease
                        ? "badge badge-success"
                        : "badge badge-attention"
                  }
                  data-testid="terminal-control-status-badge"
                >
                  {readOnlySession
                    ? hasControlLease
                      ? t("ui.spaces.TerminalsSpace.controle_terminal_consultati_0cfdc8")
                      : t("ui.spaces.TerminalsSpace.controle_terminal_consultati_a5b904")
                    : canUseLease
                      ? t("ui.spaces.TerminalsSpace.controle_terminal_bail_refer_d168f4")
                      : hasControlLease
                        ? t("ui.spaces.TerminalsSpace.controle_terminal_bail_refer_cf5ad7")
                        : t("ui.spaces.TerminalsSpace.controle_terminal_requis_pou_8b1dec")}
                </span>
              ) : null}
              {browsingHistory ? (
                <>
                  <span className="badge badge-attention" data-testid="terminal-history-mode-badge">
                    {t("ui.spaces.TerminalsSpace.mode_historique_41242c")}{" "}
                  </span>
                  <Button
                    className="control-button"
                    onPress={() => {
                      setLogs(null);
                      refreshLive();
                    }}
                    data-testid="terminals-btn-revenir-au-direct"
                  >
                    {t("ui.spaces.TerminalsSpace.revenir_au_direct_082952")}{" "}
                  </Button>
                </>
              ) : null}
            </div>
          ) : null}
        </div>

        <TerminalPanel
          historyKey={browsingHistory ? `page:${String(logOffset)}` : "live"}
          terminal={terminal}
          transport={transport}
          showInput={false}
          demoNotice={
            demoMode && providedTerminal === undefined
              ? t("ui.spaces.TerminalsSpace.exemple_de_demonstration_ind_6c11f1")
              : null
          }
          emptyLabel={
            activeProject
              ? t("ui.spaces.TerminalsSpace.les_sessions_apparaitront_ic_6a2057")
              : t("empty.terminalsNoProject")
          }
          {...(!activeProject
            ? {
                emptyTitle: t("empty.noProjectTitle"),
                emptyAction: (
                  <Button
                    className="control-button control-button-primary"
                    data-testid="terminals-empty-choose-project"
                    onPress={() => {
                      openShellContextSelector();
                    }}
                  >
                    {t("empty.chooseProjectCta")}
                  </Button>
                ),
              }
            : {})}
          onInputSent={refreshLive}
        />
        {selectedProcess ? (
          <div className="terminal-controls">
            <div className="space-actions space-mt-2">
              <Button
                className="control-button control-button-primary"
                isPending={pendingOperation === "AcquireTerminal"}
                isDisabled={!canAcquireControl}
                onPress={() => {
                  if (!canAcquireControl || !activeProject || !selectedProcess.terminalId) {
                    return;
                  }
                  void cmd.submit("AcquireTerminal", {
                    projectId: activeProject,
                    aggregateId: selectedProcess.terminalId,
                    expectedRevision: selectedProcess.controlRevision,
                    payload: {
                      terminal_id: selectedProcess.terminalId,
                      process_run_uuid: selectedProcess.processRunUuid,
                      scope_revision: projectsDir.selectedProject?.revision ?? 1,
                      control_mode: "exclusive",
                    },
                  });
                }}
                data-testid="terminals-btn-prendre-le-controle"
              >
                {t("ui.spaces.TerminalsSpace.prendre_le_controle_1a389d")}{" "}
              </Button>
              <Button
                className="control-button"
                isPending={pendingOperation === "ReleaseTerminal"}
                isDisabled={!canUseLease}
                onPress={() => {
                  if (
                    !canUseLease ||
                    !activeProject ||
                    !selectedProcess.terminalId ||
                    !selectedProcess.leaseId
                  ) {
                    return;
                  }
                  void cmd.submit("ReleaseTerminal", {
                    projectId: activeProject,
                    aggregateId: selectedProcess.terminalId,
                    expectedRevision: selectedProcess.controlRevision,
                    payload: {
                      terminal_id: selectedProcess.terminalId,
                      process_run_uuid: selectedProcess.processRunUuid,
                      lease_id: selectedProcess.leaseId,
                      fence: selectedProcess.fence,
                    },
                  });
                }}
                data-testid="terminals-btn-liberer-le-controle"
              >
                {t("ui.spaces.TerminalsSpace.liberer_le_controle_f5f72e")}{" "}
              </Button>
              <Button
                className="control-button"
                isPending={pendingOperation === "StopProcess"}
                isDisabled={
                  readOnlySession ||
                  commandLocked ||
                  !hasTerminalTarget ||
                  !isProcessActive ||
                  actionRevision === null
                }
                onPress={() => {
                  if (
                    readOnlySession ||
                    commandLocked ||
                    !isProcessActive ||
                    !activeProject ||
                    !selectedProcess.terminalId ||
                    actionRevision === null
                  ) {
                    return;
                  }
                  setConfirmStopTarget(selectedProcess);
                }}
                data-testid="terminals-btn-arreter-le-processus"
              >
                {t("ui.spaces.TerminalsSpace.arreter_le_processus_7646e9")}{" "}
              </Button>
            </div>
            <InlineConfirmDialog
              open={confirmStopTarget !== null && !readOnlySession && !commandLocked}
              title={t("ui.spaces.TerminalsSpace.arreter_ce_processus_6672a0")}
              description={
                confirmStopTarget
                  ? t("ui.spaces.TerminalsSpace.session_cible_p0_p1_conseque_79816c", {
                      p0: confirmStopTarget.label ?? confirmStopTarget.worktree,
                      p1: confirmStopTarget.processRunUuid,
                    })
                  : ""
              }
              confirmLabel={t("ui.spaces.TerminalsSpace.confirmer_l_arret_du_process_3aea7a")}
              isPending={pendingOperation === "StopProcess"}
              testId="stop-process-confirm-dialog"
              onConfirm={() => {
                const target = confirmStopTarget;
                setConfirmStopTarget(null);
                const latest = target
                  ? processes.find((p) => p.processRunUuid === target.processRunUuid)
                  : undefined;
                if (
                  !target ||
                  !latest ||
                  readOnlySession ||
                  commandLocked ||
                  !activeProject ||
                  !target.terminalId ||
                  target.actionRevision === null ||
                  !isActiveProcessState(target.state) ||
                  !isActiveProcessState(latest.state) ||
                  latest.terminalId !== target.terminalId ||
                  latest.actionRevision !== target.actionRevision ||
                  latest.fence !== target.fence
                ) {
                  return;
                }
                void cmd.submit("StopProcess", {
                  projectId: activeProject,
                  aggregateId: target.terminalId,
                  expectedRevision: target.actionRevision,
                  payload: {
                    terminal_id: target.terminalId,
                    process_run_uuid: target.processRunUuid,
                    reason: "Arrêt explicite depuis Activity",
                  },
                });
              }}
              onCancel={() => {
                setConfirmStopTarget(null);
              }}
            />
            {readOnlySession ||
            unresolvedCommand ||
            !hasTerminalTarget ||
            !isProcessActive ||
            actionRevision === null ? (
              <p className="space-muted space-mt-1">
                {readOnlySession
                  ? t("ui.spaces.TerminalsSpace.les_actions_de_controle_term_98a12e")
                  : unresolvedCommand
                    ? t("ui.spaces.TerminalsSpace.commandes_verrouillees_tant__78f710")
                    : !hasTerminalTarget
                      ? t("ui.spaces.TerminalsSpace.selectionnez_un_terminal_act_c0636c")
                      : !isProcessActive
                        ? t("ui.spaces.TerminalsSpace.le_processus_selectionne_n_e_b3c5f5")
                        : t("ui.spaces.TerminalsSpace.revision_de_controle_non_con_59ae63")}
              </p>
            ) : null}
            {canAutoAcquireLease && !hasControlLease ? (
              <p className="space-muted" data-testid="terminals-auto-lease-hint">
                {t("m321.terminals.autoLeaseHint")}
              </p>
            ) : null}

            <UiDisclosure className="local-disclosure">
              <UiDisclosureSummary data-testid="terminals-disclosure-dimensions-du-terminal">
                {t("ui.spaces.TerminalsSpace.dimensions_du_terminal_01bb4e")}
              </UiDisclosureSummary>
              <div className="space-inline-form space-mt-2">
                <label className="space-field">
                  <span>{t("ui.components.workflows.AutomationDataTools.lignes_41c702")}</span>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    step={1}
                    className="control-input mono"
                    value={rowsInput}
                    aria-invalid={parsedRows === null}
                    onChange={(e) => {
                      setRowsInput(e.currentTarget.value);
                    }}
                    data-testid="terminals-input-item-l1434"
                  />
                </label>
                <label className="space-field">
                  <span>{t("ui.spaces.TerminalsSpace.colonnes")}</span>
                  <input
                    type="number"
                    min={1}
                    max={1000}
                    step={1}
                    className="control-input mono"
                    value={colsInput}
                    aria-invalid={parsedCols === null}
                    onChange={(e) => {
                      setColsInput(e.currentTarget.value);
                    }}
                    data-testid="terminals-input-item-l1449"
                  />
                </label>
                <Button
                  className="control-button"
                  isPending={pendingOperation === "ResizeTerminal"}
                  isDisabled={!canUseLease || !dimensionsValid}
                  onPress={() => {
                    if (
                      !canUseLease ||
                      parsedRows === null ||
                      parsedCols === null ||
                      !activeProject ||
                      !selectedProcess.terminalId ||
                      !selectedProcess.leaseId
                    ) {
                      return;
                    }
                    void cmd.submit("ResizeTerminal", {
                      projectId: activeProject,
                      aggregateId: selectedProcess.terminalId,
                      expectedRevision: selectedProcess.controlRevision,
                      payload: {
                        terminal_id: selectedProcess.terminalId,
                        process_run_uuid: selectedProcess.processRunUuid,
                        lease_id: selectedProcess.leaseId,
                        fence: selectedProcess.fence,
                        rows: parsedRows,
                        cols: parsedCols,
                      },
                    });
                  }}
                  data-testid="terminals-btn-item-l1462"
                >
                  {dimensionsValid
                    ? t("ui.spaces.TerminalsSpace.redimensionner_dimensions", {
                        p0: String(parsedRows),
                        p1: String(parsedCols),
                      })
                    : t("ui.spaces.TerminalsSpace.redimensionner")}
                </Button>
              </div>
              {!dimensionsValid ? (
                <p
                  role="status"
                  className="space-subtitle space-mt-1"
                  data-testid="terminal-dimensions-error"
                >
                  {t("ui.spaces.TerminalsSpace.saisissez_des_entiers_valide_a70bbc")}{" "}
                </p>
              ) : null}
            </UiDisclosure>
          </div>
        ) : null}

        {selectedProcess?.terminalId ? (
          <div className="terminal-entry">
            <form
              className="space-inline-form space-mt-2"
              onSubmit={(event) => {
                event.preventDefault();
                const autoSendPending =
                  typeof hasPendingAutoSendForSelected !== "undefined" &&
                  hasPendingAutoSendForSelected;
                const inputTooLong = typeof ptyInputTooLong !== "undefined" && ptyInputTooLong;
                const inputEmpty =
                  typeof ptyInputBytes !== "undefined" ? ptyInputBytes === 0 : !ptyInput.trim();
                if (autoSendPending || inputTooLong || inputEmpty) {
                  return;
                }
                const canAutoAcquire =
                  !canUseLease &&
                  canAcquireControl &&
                  Boolean(activeProject) &&
                  Boolean(selectedProcess.terminalId);
                if (!canUseLease && !canAutoAcquire) return;
                const sentSeq = effectiveInputSeq;
                const submittedSessionKey =
                  typeof terminalSessionKey !== "undefined"
                    ? terminalSessionKey
                    : (selectedProcess.terminalId ?? "");
                const submittedText = ptyInput;
                const submittedDraftVersion =
                  typeof ptyDraft !== "undefined" ? ptyDraft.version : 0;
                void (async () => {
                  if (
                    !canUseLease &&
                    canAutoAcquire &&
                    activeProject &&
                    selectedProcess.terminalId
                  ) {
                    const acqReceipt = await cmd.submitReceipt("AcquireTerminal", {
                      projectId: activeProject,
                      aggregateId: selectedProcess.terminalId,
                      expectedRevision: selectedProcess.controlRevision,
                      payload: {
                        terminal_id: selectedProcess.terminalId,
                        process_run_uuid: selectedProcess.processRunUuid,
                        scope_revision: projectsDir.selectedProject?.revision ?? 1,
                        control_mode: "exclusive",
                      },
                    });
                    if (!acqReceipt) return;
                    if (typeof queueAutoSendAfterAcquire === "function") {
                      queueAutoSendAfterAcquire({
                        projectId: activeProject,
                        terminalId: selectedProcess.terminalId,
                        processRunUuid: selectedProcess.processRunUuid,
                        sessionKey: submittedSessionKey,
                        text: submittedText,
                        draftVersion: submittedDraftVersion,
                        minControlRevision: acqReceipt.new_revision,
                      });
                    }
                    return;
                  }
                  const built = buildSendTerminalInputCommand({
                    projectId: activeProject,
                    terminalId: selectedProcess.terminalId,
                    processRunUuid: selectedProcess.processRunUuid,
                    leaseId: selectedProcess.leaseId,
                    fence: selectedProcess.fence,
                    controlRevision: selectedProcess.controlRevision,
                    inputSeq: sentSeq,
                    inputText: submittedText,
                  });
                  if (!built) {
                    return;
                  }
                  if (typeof trackTerminalInputSubmission === "function") {
                    trackTerminalInputSubmission(
                      submittedSessionKey,
                      submittedText,
                      submittedDraftVersion,
                      sentSeq,
                    );
                  }
                  const ok = await cmd.submit("SendTerminalInput", {
                    projectId: built.project_id,
                    aggregateId: built.aggregate_id,
                    expectedRevision: built.expected_revision,
                    payload: built.payload,
                  });
                  if (!ok) {
                    pendingPtyFocusRef.current = true;
                    if (ptyInputRef.current && !ptyInputRef.current.disabled) {
                      pendingPtyFocusRef.current = false;
                      ptyInputRef.current.focus();
                    }
                  }
                })();
              }}
              data-testid="terminals-form-item-l1512"
            >
              <label className="space-field">
                <span>{t("ui.components.TerminalPanel.commande_478443")}</span>
                <input
                  ref={ptyInputRef}
                  className="control-input mono"
                  data-testid="terminals-pty-input"
                  value={ptyInput}
                  aria-invalid={ptyInputTooLong || undefined}
                  placeholder={
                    canUseLease
                      ? t("ui.spaces.TerminalsSpace.saisir_une_commande")
                      : canAutoAcquireLease
                        ? t("m321.terminals.autoLeasePlaceholder")
                        : undefined
                  }
                  disabled={!canUseLease && !canAutoAcquireLease}
                  onChange={(e) => {
                    const value = e.currentTarget.value;
                    setDrafts((previous) => ({
                      ...previous,
                      [terminalSessionKey]: {
                        text: value,
                        version: (previous[terminalSessionKey]?.version ?? 0) + 1,
                      },
                    }));
                  }}
                />
              </label>
              <Button
                type="submit"
                className="control-button control-button-primary"
                isDisabled={
                  (!canUseLease && !canAutoAcquireLease) ||
                  !ptyInput.trim() ||
                  ptyInputTooLong ||
                  hasPendingAutoSendForSelected
                }
                isPending={
                  pendingOperation === "SendTerminalInput" ||
                  pendingOperation === "AcquireTerminal" ||
                  hasPendingAutoSendForSelected
                }
                data-testid="terminals-btn-envoyer-au-terminal"
              >
                {t("ui.components.TerminalPanel.envoyer_au_terminal_ca5742")}{" "}
              </Button>
            </form>
            {ptyInputTooLong ? (
              <p
                role="alert"
                className="space-error-box space-mt-1"
                data-testid="terminals-pty-input-size-error"
              >
                {t("ui.spaces.TerminalsSpace.saisie_trop_longue_octets", {
                  p0: String(ptyInputBytes),
                  p1: String(MAX_TERMINAL_INPUT_BYTES),
                })}
              </p>
            ) : null}
            <UiDisclosure className="local-disclosure">
              <UiDisclosureSummary data-testid="terminals-disclosure-historique-du-terminal">
                {t("ui.spaces.TerminalsSpace.historique_du_terminal_b71f64")}
              </UiDisclosureSummary>
              <QueryStateView
                reading={logRead}
                emptyCheck={(page) => page.lines.length === 0 && page.nextOffset === null}
                emptyLabel={t("ui.spaces.TerminalsSpace.aucune_sortie_sur_cette_page_48bbd9")}
                loadingLabel={t("ui.spaces.TerminalsSpace.lecture_du_journal_f772d7")}
                errorLabel={t("ui.spaces.TerminalsSpace.impossible_de_lire_le_journa_a6f696")}
                onRetry={refreshLive}
                testId="terminals-query-item-l1622"
              >
                {(page) => (
                  <>
                    <pre
                      className="mono space-code-preview"
                      data-testid="terminal-continuous-log"
                      onScroll={(event) => {
                        const el = event.currentTarget;
                        if (
                          page.nextOffset !== null &&
                          el.scrollTop + el.clientHeight >= el.scrollHeight - 24
                        ) {
                          setLogs({
                            key: terminalKey,
                            processRunUuid: selectedProcess.processRunUuid,
                            offset: page.nextOffset,
                          });
                        }
                      }}
                    >
                      {formatPlainTerminalLog(page.lines)}
                    </pre>
                    <div className="space-actions space-mt-2">
                      {logOffset > 0 ? (
                        <Button
                          className="control-button control-button-primary"
                          data-testid="terminal-log-back-live"
                          onPress={() => {
                            setLogs(null);
                            refreshLive();
                          }}
                        >
                          {t("m321.terminals.backToLive")}
                        </Button>
                      ) : null}
                      <Button
                        className="control-button"
                        isDisabled={logOffset === 0}
                        onPress={() => {
                          setLogs({
                            key: terminalKey,
                            processRunUuid: selectedProcess.processRunUuid,
                            offset: Math.max(0, logOffset - 4096),
                          });
                        }}
                        data-testid="terminals-btn-page-precedente"
                      >
                        {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
                      </Button>
                      <Button
                        className="control-button"
                        isDisabled={page.nextOffset === null || page.nextOffset === logOffset}
                        onPress={() => {
                          if (page.nextOffset !== null)
                            setLogs({
                              key: terminalKey,
                              processRunUuid: selectedProcess.processRunUuid,
                              offset: page.nextOffset,
                            });
                        }}
                        data-testid="terminals-btn-page-suivante"
                      >
                        {t("ui.components.TimelinePanel.page_suivante_86b1be")}{" "}
                      </Button>
                      {browsingHistory ? (
                        <Button
                          className="control-button control-button-primary"
                          onPress={() => {
                            setLogs(null);
                            refreshLive();
                          }}
                          data-testid="terminals-btn-revenir-au-direct-2"
                        >
                          {t("ui.spaces.TerminalsSpace.revenir_au_direct_082952")}{" "}
                        </Button>
                      ) : null}
                    </div>
                    <p className="mono space-muted">
                      {t("ui.spaces.TerminalsSpace.position_du_journal_3dfe31")}{" "}
                      {String(page.offset)} {t("ui.spaces.TerminalsSpace.entree_e7e48b")}{" "}
                      {String(effectiveInputSeq)}
                      {browsingHistory
                        ? t("ui.spaces.TerminalsSpace.consultation_d_historique_fi_df3de4")
                        : " · suivi en direct"}
                    </p>
                  </>
                )}
              </QueryStateView>
            </UiDisclosure>
          </div>
        ) : null}

        {unresolvedCmd ? (
          <div
            className="space-warning-box space-mt-2"
            role="status"
            data-testid="terminal-command-lock-banner"
          >
            <span>
              {t("ui.spaces.TerminalsSpace.suivi_de_la_commande_31f81f")} {unresolvedCmd.operation}{" "}
              {t("ui.spaces.TerminalsSpace.en_cours_7038f4")}{" "}
              {unresolvedCmd.kind === "outcome_unknown"
                ? t("ui.spaces.TerminalsSpace.issue_inconnue_verifiez_le_r_d0f679")
                : t("ui.spaces.TerminalsSpace.nouvelle_tentative_possible__368423")}
              {t("ui.spaces.TerminalsSpace.les_autres_commandes_de_ce_p_1baf3a")}{" "}
            </span>
            <Button
              className="control-button"
              onPress={() => {
                setAbandonedCommandId(unresolvedCmd.command.command_id);
              }}
              data-testid="terminals-btn-abandonner-le-suivi-et-dever"
            >
              {t("ui.spaces.TerminalsSpace.abandonner_le_suivi_et_dever_0f010f")}{" "}
            </Button>
          </div>
        ) : null}

        <CommandFeedbackBox
          state={effectiveCmdState}
          testId="terminals-command-feedback"
          onRetryPreserved={() => {
            void cmd.retryPreserved();
          }}
          onInspectReceipt={() => {
            void cmd.inspectReceipt();
          }}
        />
      </section>

      <UiDisclosure className="ovpt-disclosure panel-card space-panel local-disclosure terminal-support">
        <UiDisclosureSummary data-testid="terminals-disclosure-actions-a-reconcilier-p0-en">
          {t("ui.spaces.TerminalsSpace.actions_a_reconcilier_87d8f3")}{" "}
          {recoveryItems.length > 0
            ? t("ui.spaces.TerminalsSpace.p0_en_attente_de_verificatio_b2ceb0", {
                p0: String(recoveryItems.length),
              })
            : " (aucune en attente)"}
        </UiDisclosureSummary>
        <section
          className="terminal-recovery"
          aria-label={t("ui.spaces.TerminalsSpace.reconciliation_des_actions_e_19ebea")}
        >
          <div className="panel-header">
            <label className="space-field">
              <span className="sr-only">
                {t("ui.spaces.TerminalsSpace.filtrer_les_actions_en_issue_cafa46")}
              </span>
              <input
                type="search"
                className="control-input"
                placeholder={t("ui.spaces.TerminalsSpace.filtrer_par_action_ou_motif_d50ff9")}
                value={recoveryFilter}
                onChange={(e) => {
                  setRecoveryFilter(e.currentTarget.value);
                }}
                data-testid="terminals-input-item-l1777"
              />
            </label>
          </div>
          {recoveryTruncationWarning ? (
            <div
              className="space-warning-box space-mb-2"
              role="status"
              data-testid="recovery-truncation-warning"
            >
              <span>
                {t("ui.spaces.TerminalsSpace.couverture_partielle_du_rapp_e9f9cb")}
                {recoveryTruncationWarning}
                {t("ui.spaces.TerminalsSpace.le_filtre_ci_dessus_porte_un_ebf775")}{" "}
              </span>
            </div>
          ) : null}
          {selectedActionId &&
          !selectedRecoveryItem &&
          !workspaceScoped &&
          effectiveRecoveryRead.state === "ready" ? (
            <div
              className="space-warning-box space-mb-2"
              role="status"
              data-testid="terminals-alert-item-l1802"
            >
              <span>{t("ui.spaces.TerminalsSpace.l_action_precedemment_select_7ee3dc")} </span>
              <Button
                className="control-button"
                onPress={() => {
                  setSelectedActionId(null);
                }}
                data-testid="terminals-btn-reinitialiser-la-selection"
              >
                {t("ui.spaces.TerminalsSpace.reinitialiser_la_selection_039db1")}{" "}
              </Button>
            </div>
          ) : null}
          {workspaceScoped ? (
            <p
              className="space-muted"
              role="note"
              data-testid="terminals-recovery-workspace-scope-notice"
            >
              {t("workspaceScope.recoveryUnavailable")}
            </p>
          ) : null}
          <QueryStateView
            reading={effectiveRecoveryRead}
            emptyCheck={(report) => !workspaceScoped && report.items.length === 0}
            emptyLabel={
              recoveryTruncationWarning
                ? t("ui.spaces.TerminalsSpace.aucune_action_en_issue_incon_0307fd")
                : t("ui.spaces.TerminalsSpace.aucune_action_en_issue_incon_533d22")
            }
            onRetry={() => {
              setRecoveryAttempt((n) => n + 1);
            }}
            testId="terminals-query-item-l1814"
          >
            {() =>
              recoveryItems.length === 0 ? (
                workspaceScoped ? null : (
                  <p
                    className="space-empty-note"
                    data-testid="terminals-view-aucune-action-visible-ne-cor"
                  >
                    {recoveryTruncationWarning
                      ? t("ui.spaces.TerminalsSpace.aucune_action_visible_ne_cor_a1a4ad")
                      : t("ui.spaces.TerminalsSpace.aucune_action_en_issue_incon_3ceabe")}
                  </p>
                )
              ) : (
                <ul className="space-list">
                  {recoveryItems.map((item) => {
                    const recoveryProjectLabel = item.projectId
                      ? (projectNames.get(item.projectId) ??
                        t("ui.components.ProviderProfilesPanel.projet_p0_a8ccd6", {
                          p0: item.projectId.slice(0, 8),
                        }))
                      : t("ui.spaces.AgentDelegationForm.portee_globale_5a40c5");
                    return (
                      <li
                        key={item.actionId}
                        className="space-list-row"
                        data-selected={selectedRecoveryItem?.actionId === item.actionId}
                      >
                        <div>
                          <strong>{formatApprovalReason(item.reason)}</strong>
                          <p className="space-subtitle">
                            {recoveryProjectLabel} · {formatEnumLabel(item.classification)}
                          </p>
                          <UiDisclosure className="ovpt-disclosure local-disclosure">
                            <UiDisclosureSummary data-testid="terminals-disclosure-technical-details">
                              {t("topbar.technicalDetails")}
                            </UiDisclosureSummary>
                            <p className="mono">
                              {item.actionId} · {formatEnumLabel(item.reconcileStrategy)}{" "}
                              {t("ui.spaces.TerminalsSpace.rev_814cd2")} {String(item.revision)}
                            </p>
                            {item.projectId ? (
                              <p className="mono">
                                {t("ui.components.WorkflowRunPanel.projet_a9de3a")} {item.projectId}
                              </p>
                            ) : null}
                            {item.lastDispatchId ? (
                              <p className="mono">
                                {t("ui.spaces.TerminalsSpace.envoi_label")} {item.lastDispatchId}
                              </p>
                            ) : null}
                          </UiDisclosure>
                        </div>
                        <div className="header-meta">
                          <span
                            className="badge badge-unknown"
                            data-testid="terminals-badge-item-l1870"
                          >
                            {formatEnumLabel(item.state)}
                          </span>
                          <Button
                            className="control-button"
                            aria-pressed={selectedRecoveryItem?.actionId === item.actionId}
                            onPress={() => {
                              setSelectedActionId(item.actionId);
                            }}
                            data-testid="terminals-btn-selectionner"
                          >
                            {t("ui.spaces.TerminalsSpace.selectionner_ab31a3")}{" "}
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )
            }
          </QueryStateView>

          <div className="space-form-grid">
            <label className="space-field">
              <span>{t("ui.spaces.TerminalsSpace.issue_constatee_8f7dde")}</span>
              <UiSelect
                className="control-input"
                value={reconcileOutcome}
                onChange={(e) => {
                  updateReconcileDraft({
                    outcome: e.currentTarget.value as ReconcileOutcomeChoice | "",
                  });
                }}
                data-testid="terminals-select-item-l1892"
              >
                <option value="">{t("ui.spaces.TerminalsSpace.choisir_un_constat_e5182f")}</option>
                <option value="confirmed_failure_no_effect">
                  {formatEnumLabel("confirmed_failure_no_effect")}
                </option>
                <option value="still_running">{formatEnumLabel("still_running")}</option>
                <option value="conflict">{formatEnumLabel("conflict")}</option>
                <option value="unknown">{formatEnumLabel("unknown")}</option>
                <option value="confirmed_success">
                  {formatEnumLabel("confirmed_success")}{" "}
                  {t("ui.spaces.TerminalsSpace.avec_preuve_6b7b7b")}{" "}
                </option>
              </UiSelect>
            </label>
            <label className="space-field">
              <span>{t("ui.spaces.TerminalsSpace.motif_de_reconciliation_43cf29")}</span>
              <input
                className="control-input"
                value={reconcileReason}
                onChange={(e) => {
                  updateReconcileDraft({ reason: e.currentTarget.value });
                }}
                data-testid="terminals-input-item-l1916"
              />
            </label>
          </div>

          {reconcileNeedsEvidence ? (
            <div className="space-mt-2" data-testid="reconcile-evidence-picker">
              <SmartField
                label={t("ui.spaces.TerminalsSpace.preuve_d_observation_reconci_6471f4")}
                allowCustomValue
                loading={evidenceCatalogLoading}
                value={reconcileEvidenceRef}
                placeholder={t("ui.spaces.TerminalsSpace.choisir_une_preuve_ou_saisir_07b0da")}
                options={evidenceOptions.map((ev) => ({
                  value: ev.ref,
                  label: ev.label,
                  description: ev.description,
                  keywords: [ev.ref],
                }))}
                emptyMessage={evidenceEmptyMessage}
                onValueChange={(value) => {
                  updateReconcileDraft({ evidenceRef: value });
                }}
                testId="terminals-field-preuve-d-observation-reconci"
              />
              {renderEvidencePagination("reconcile")}
              {evidenceCatalogRead.state === "error" ? (
                <div
                  role="alert"
                  className="space-error-box space-mt-1"
                  data-testid="reconcile-evidence-catalog-error"
                >
                  <span>{t("ui.spaces.TerminalsSpace.impossible_de_lire_les_obser_e74759")}</span>
                  <Button
                    className="control-button"
                    onPress={() => {
                      setEvidenceAttempt((n) => n + 1);
                    }}
                    data-testid="terminals-btn-reessayer-les-observations"
                  >
                    {t("ui.spaces.TerminalsSpace.reessayer_les_observations_929b1b")}{" "}
                  </Button>
                </div>
              ) : null}
              {reconcileEvidenceError ? (
                <p
                  role="alert"
                  className="space-subtitle space-mt-1"
                  data-testid="terminals-alert-item-l1964"
                >
                  {reconcileEvidenceError}
                </p>
              ) : (
                <p
                  role="status"
                  className="space-subtitle space-mt-1"
                  data-testid="terminals-alert-preuve-verifiee-disponible"
                >
                  {t("ui.spaces.TerminalsSpace.preuve_verifiee_disponible_ae379e")}
                  {reconcileEvidenceTrimmed}).
                </p>
              )}
            </div>
          ) : null}

          <div className="space-actions space-mt-2">
            <Button
              className="control-button control-button-primary"
              isPending={pendingOperation === "ReconcileAction"}
              isDisabled={!canReconcileAction}
              onPress={() => {
                if (!canReconcileAction || !selectedRecoveryItem || !reconcileOutcome) {
                  return;
                }
                const evidencePayload =
                  reconcileNeedsEvidence && reconcileResolvedEvidenceId
                    ? { observation_evidence_id: reconcileResolvedEvidenceId }
                    : {};
                void cmd.submit("ReconcileAction", {
                  projectId: selectedRecoveryItem.projectId,
                  aggregateId: selectedRecoveryItem.actionId,
                  expectedRevision: selectedRecoveryItem.revision,
                  payload: {
                    action_id: selectedRecoveryItem.actionId,
                    outcome: reconcileOutcome,
                    reason: reconcileReason.trim(),
                    ...evidencePayload,
                  },
                });
              }}
              data-testid="terminals-btn-enregistrer-le-constat"
            >
              {t("ui.spaces.TerminalsSpace.enregistrer_le_constat_bcb05d")}{" "}
            </Button>
            <Button
              className="control-button"
              isPending={pendingOperation === "ReconcileProcess"}
              isDisabled={!canReconcileProcess}
              onPress={() => {
                if (
                  !canReconcileProcess ||
                  !activeProject ||
                  !selectedProcess?.terminalId ||
                  !selectedRecoveryItem?.lastDispatchId
                ) {
                  return;
                }
                void cmd.submit("ReconcileProcess", {
                  projectId: activeProject,
                  aggregateId: selectedProcess.terminalId,
                  expectedRevision: selectedProcess.controlRevision,
                  payload: {
                    kind: "attest_terminal_release",
                    terminal_id: selectedProcess.terminalId,
                    process_run_uuid: selectedProcess.processRunUuid,
                    source_action_id: selectedRecoveryItem.actionId,
                    source_dispatch_id: selectedRecoveryItem.lastDispatchId,
                  },
                });
              }}
              data-testid="terminals-btn-reconcilier-processus"
            >
              {t("ui.spaces.TerminalsSpace.reconcilier_processus_cc1960")}{" "}
            </Button>
          </div>
          {!canReconcileAction ? (
            <p className="space-muted space-mt-1">
              {readOnlySession
                ? t("ui.spaces.TerminalsSpace.la_reconciliation_est_desact_0c889c")
                : submitting
                  ? "Traitement de la commande en cours…"
                  : unresolvedCommand
                    ? t("ui.spaces.TerminalsSpace.verifiez_ou_abandonnez_la_co_0806b0")
                    : !selectedRecoveryItem
                      ? t("ui.spaces.TerminalsSpace.selectionnez_une_action_en_i_346b3c")
                      : reconcileNeedsEvidence && reconcileEvidenceError
                        ? reconcileEvidenceError
                        : t("ui.spaces.TerminalsSpace.choisissez_une_issue_constat_d811cb")}
            </p>
          ) : null}
          {!readOnlySession && !commandLocked && selectedRecoveryItem && !canReconcileProcess ? (
            <p className="space-muted space-mt-1" data-testid="reconcile-process-mismatch">
              {!hasTerminalTarget || !selectedRecoveryItem.lastDispatchId
                ? t("ui.spaces.TerminalsSpace.la_reconciliation_de_process_41863f")
                : !processProjectMatchesRecovery
                  ? t("ui.spaces.TerminalsSpace.la_reconciliation_de_process_429134")
                  : !selectedProcess?.actionId
                    ? t("ui.spaces.TerminalsSpace.la_reconciliation_de_process_f69ead")
                    : t("ui.spaces.TerminalsSpace.la_reconciliation_de_process_69a953")}
            </p>
          ) : null}

          <div className="space-form-grid">
            <label className="space-field">
              <span>{t("ui.spaces.TerminalsSpace.decision_humaine_5086e8")}</span>
              <UiSelect
                aria-label={t("ui.spaces.TerminalsSpace.decision_humaine_5086e8")}
                className="control-input mono"
                value={humanDisposition}
                onChange={(e) => {
                  updateResolveDraft({
                    disposition: e.currentTarget.value as HumanDispositionChoice,
                    confirmed: false,
                  });
                }}
                data-testid="terminals-select-decision-humaine"
              >
                <option value="">
                  {t("ui.spaces.TerminalsSpace.choisir_une_decision_f1c882")}
                </option>
                <option value="abandon_effect">
                  {t("ui.spaces.TerminalsSpace.abandonner_l_effet_incertain_64c9ff")}
                </option>
                <option value="accept_risk_retry">
                  {t("ui.spaces.TerminalsSpace.autoriser_une_nouvelle_actio_feb8b3")}
                </option>
                <option value="external_effect_confirmed_by_evidence">
                  {t("ui.spaces.TerminalsSpace.confirmer_par_une_preuve_ext_afa57a")}{" "}
                </option>
              </UiSelect>
            </label>
            <label className="space-field">
              <span>{t("ui.spaces.TerminalsSpace.motif_decision_humaine_9eca88")}</span>
              <input
                className="control-input"
                value={humanOutcomeReason}
                onChange={(e) => {
                  updateResolveDraft({ reason: e.currentTarget.value });
                }}
                data-testid="terminals-input-item-l2092"
              />
            </label>
          </div>

          {resolveNeedsEvidence ? (
            <div className="space-mt-2" data-testid="resolve-evidence-picker">
              <SmartField
                label={t("ui.spaces.TerminalsSpace.preuve_externe_decision_huma_e99a8d")}
                allowCustomValue
                loading={evidenceCatalogLoading}
                value={resolveEvidenceRef}
                placeholder={t("ui.spaces.TerminalsSpace.choisir_une_preuve_ou_saisir_07b0da")}
                options={evidenceOptions.map((ev) => ({
                  value: ev.ref,
                  label: ev.label,
                  description: ev.description,
                  keywords: [ev.ref],
                }))}
                emptyMessage={evidenceEmptyMessage}
                onValueChange={(value) => {
                  updateResolveDraft({ evidenceRef: value });
                }}
                testId="terminals-field-preuve-externe-decision-huma"
              />
              {renderEvidencePagination("resolve")}
              {evidenceCatalogRead.state === "error" ? (
                <div
                  role="alert"
                  className="space-error-box space-mt-1"
                  data-testid="resolve-evidence-catalog-error"
                >
                  <span>{t("ui.spaces.TerminalsSpace.impossible_de_lire_les_obser_e74759")}</span>
                  <Button
                    className="control-button"
                    onPress={() => {
                      setEvidenceAttempt((n) => n + 1);
                    }}
                    data-testid="terminals-btn-reessayer-les-observations-2"
                  >
                    {t("ui.spaces.TerminalsSpace.reessayer_les_observations_929b1b")}{" "}
                  </Button>
                </div>
              ) : null}
              {resolveEvidenceError ? (
                <p
                  role="alert"
                  className="space-subtitle space-mt-1"
                  data-testid="terminals-alert-item-l2140"
                >
                  {resolveEvidenceError}
                </p>
              ) : (
                <p
                  role="status"
                  className="space-subtitle space-mt-1"
                  data-testid="terminals-alert-preuve-externe-verifiee-disp"
                >
                  {t("ui.spaces.TerminalsSpace.preuve_externe_verifiee_disp_b13bac")}
                  {resolveEvidenceTrimmed}).
                </p>
              )}
            </div>
          ) : null}

          <div className="space-actions space-mt-2">
            <label className="space-checkbox">
              <UiCheckbox
                checked={confirmResolveOutcome}
                onChange={(e) => {
                  updateResolveDraft({ confirmed: e.currentTarget.checked });
                }}
                data-testid="terminals-toggle-item-l2154"
              />
              <span>{t("ui.spaces.TerminalsSpace.confirmer_la_decision_l_issu_aad067")}</span>
            </label>
            <Button
              className="control-button"
              isPending={pendingOperation === "ResolveActionOutcome"}
              isDisabled={!canResolveOutcome}
              onPress={() => {
                if (!canResolveOutcome || !selectedRecoveryItem || humanDisposition === "") {
                  return;
                }
                const submittedTargetKey = recoveryTargetKey;
                const evidencePayload =
                  resolveNeedsEvidence && resolveResolvedEvidenceId
                    ? { evidence_ids: [resolveResolvedEvidenceId] }
                    : {};
                void cmd
                  .submit("ResolveActionOutcome", {
                    projectId: selectedRecoveryItem.projectId,
                    aggregateId: selectedRecoveryItem.actionId,
                    expectedRevision: selectedRecoveryItem.revision,
                    payload: {
                      action_id: selectedRecoveryItem.actionId,
                      disposition: humanDisposition,
                      reason: humanOutcomeReason.trim(),
                      ...evidencePayload,
                    },
                  })
                  .then((ok) => {
                    if (ok && submittedTargetKey) {
                      setResolveDraftsByTarget((prev) => {
                        const entry = prev[submittedTargetKey];
                        if (!entry || !entry.confirmed) return prev;
                        return {
                          ...prev,
                          [submittedTargetKey]: { ...entry, confirmed: false },
                        };
                      });
                    }
                  });
              }}
              data-testid="terminals-btn-enregistrer-la-decision"
            >
              {t("ui.spaces.TerminalsSpace.enregistrer_la_decision_033600")}{" "}
            </Button>
          </div>
          {!canResolveOutcome ? (
            <p className="space-muted space-mt-1" data-testid="resolve-outcome-helper">
              {readOnlySession
                ? t("ui.spaces.ConnectorSetup.action_desactivee_en_session_be752b")
                : submitting
                  ? t("ui.spaces.TerminalsSpace.enregistrement_de_la_decisio_d1080c")
                  : unresolvedCommand
                    ? t("ui.spaces.TerminalsSpace.verifiez_ou_abandonnez_la_co_17a88d")
                    : !selectedRecoveryItem
                      ? t("ui.spaces.TerminalsSpace.selectionnez_d_abord_une_act_4b72b2")
                      : humanDisposition === ""
                        ? t("ui.spaces.TerminalsSpace.choisissez_une_decision_huma_0cb18a")
                        : resolveNeedsEvidence && resolveEvidenceError
                          ? resolveEvidenceError
                          : !confirmResolveOutcome
                            ? t("ui.spaces.TerminalsSpace.cochez_la_confirmation_expli_591de0")
                            : t("ui.spaces.TerminalsSpace.renseignez_un_motif_pour_enr_1498c7")}
            </p>
          ) : null}
        </section>
      </UiDisclosure>

      <UiDisclosure
        className="ovpt-disclosure panel-card space-panel local-disclosure terminal-support"
        open={backupsOpened}
        onToggle={(event) => {
          const isOpen = event.currentTarget.open;
          setBackupsOpened(isOpen);
          if (isOpen) {
            setBackupsInitialized(true);
          }
        }}
      >
        <UiDisclosureSummary data-testid="terminals-disclosure-sauvegardes-et-restauration">
          {t("ui.spaces.TerminalsSpace.sauvegardes_et_restauration_3a551b")}
        </UiDisclosureSummary>
        <div className="space-actions space-mb-2">
          <span className="space-muted">{t("m321.backups.unifiedHint")}</span>
          <Button
            className="control-button"
            data-testid="terminals-open-settings-backups"
            onPress={() => {
              if (typeof window !== "undefined") {
                pushUnleashRoute({ destination: "settings", subView: "system/backups" });
                window.dispatchEvent(new PopStateEvent("popstate"));
              }
            }}
          >
            {t("m321.backups.openSettingsBackups")}
          </Button>
        </div>
        {backupsInitialized ? (
          <BackupsPanel
            transport={transport}
            daemonReady={daemonReady}
            active={backupsOpened}
            showHeading={false}
            onMutation={onMutation}
          />
        ) : null}
      </UiDisclosure>

      <ParityOperationDrawer
        requireDiagnosticMode
        spaceId="activity"
        transport={transport}
        projectId={activeProject}
        defaultAggregateId={selectedProcess?.terminalId ?? selectedRecoveryItem?.actionId ?? null}
      />
    </section>
  );
}
