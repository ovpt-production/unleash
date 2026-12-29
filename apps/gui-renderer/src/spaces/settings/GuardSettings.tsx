// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { ExternalLink, ShieldCheck } from "lucide-react";
import { HumanTime } from "../../components/ui/HumanTime";
import { AiLogicAssistButton } from "../../components/ui/AiLogicAssistModal";
import { StructuredDetailModal } from "../../components/ui/StructuredDetailModal";
import { TechnicalDetails } from "../../components/ui/TechnicalDetails";
import { SmartField } from "../../components/SmartField";
import {
  isEnterprisePolicyLocked,
  isK8sManagedWorkspace,
  resolveAiGuardConsoleUrl,
} from "../../ipc/enterpriseCatalog";
import { useRuntimeContext } from "../../ipc/runtimeContext";
import { formatReadableWorkspaceLabel, formatWorkspaceScopeTooltip } from "../../ipc/webBridge";
import type {
  GuiQueryInput,
  OperationName,
  QueryResponse,
  TransportAdapter,
} from "../../ipc/types";
import { useIpcRead } from "../../ipc/useIpcRead";
import { newUuid } from "../../ipc/uuid";
import {
  CommandFeedbackBox,
  InlineConfirmDialog,
  QueryStateView,
  asOptionalRecord,
  asRecord,
  decodeRecordList,
  decodeSecretRefs,
  formatApprovalReason,
  formatApprovalScope,
  formatEnumLabel,
  isValidUuid,
  readNumber,
  readOptionalNumber,
  readOptionalString,
  readString,
  readUrlSearchParam,
  useProjectDirectory,
  useSpaceCommand,
  useUrlSearchParamSync,
} from "../shared";
import { decodeDaemonMeta } from "./settingsReads";

const LOCAL_FALLBACK_POLICY = "policy.local.fallback.v1";
const DEFAULT_EVALUATE_TIMEOUT_MS = 2000;
const DEFAULT_HEALTH_CHECK_INTERVAL_S = 30;
const DEFAULT_DECISION_CACHE_MAX_AGE_S = 300;
const MAX_GUARD_ENDPOINT_LEN = 1024;
const MAX_SUBJECT_DIRECTORY_PAGES = 10;
const CANONICAL_SUBJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

const UUID_ONLY_SUBJECT_KINDS: ReadonlySet<SubjectKindChoice> = new Set([
  "agent",
  "provider_account",
  "connector_account",
]);

function isValidSubjectIdentifier(kind: SubjectKindChoice, raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return false;
  if (UUID_ONLY_SUBJECT_KINDS.has(kind)) {
    return isValidUuid(trimmed);
  }
  return isValidUuid(trimmed) || CANONICAL_SUBJECT_ID_RE.test(trimmed);
}

function subjectIdPlaceholder(kind: SubjectKindChoice): string {
  if (UUID_ONLY_SUBJECT_KINDS.has(kind)) {
    return "00000000-0000-4000-8000-000000000000";
  }
  switch (kind) {
    case "workflow":
      return "ex. wf.audit-rgpd ou UUID…";
    case "skill":
      return "ex. skill.synthese ou UUID…";
    case "automation":
      return "ex. auto.rapport ou UUID…";
    case "actor":
      return "ex. user:alice ou UUID…";
    case "client":
      return "ex. client-cli ou UUID…";
    default:
      return "Identifiant du sujet…";
  }
}

type SubjectKindChoice =
  | "agent"
  | "actor"
  | "provider_account"
  | "connector_account"
  | "skill"
  | "automation"
  | "client"
  | "workflow";

const SUBJECT_KIND_LABELS: Readonly<Record<SubjectKindChoice, string>> = {
  agent: "Agent",
  actor: "Acteur",
  provider_account: "Compte fournisseur IA",
  connector_account: "Compte connecteur",
  skill: "Compétence",
  automation: "Automatisation",
  client: "Client",
  workflow: "Workflow",
};

type GuardHealthSummary = {
  readonly guardMode: string;
  readonly healthStatus: string;
  readonly mappingProfile: string;
  readonly capabilities: string[];
};

type GuardMappingProfileChoice = "none_accepted" | "unleash.guard_mapping.approval_v1";

type GuardConfigView = {
  readonly guardMode: "broker_only" | "guard_optional" | "guard_required";
  readonly transport: "none" | "https_tls" | "https_mtls" | "http";
  readonly endpoint: string;
  readonly secretRefId: string;
  readonly fallbackPolicyRef: string;
  readonly guardMappingProfile: GuardMappingProfileChoice;
  readonly evaluateTimeoutMs: number;
  readonly healthCheckIntervalS: number;
  readonly decisionCacheMaxAgeS: number;
  readonly revision: number;
};

type PolicySummaryView = {
  readonly effectiveIsolationMode: "standard" | "strict" | null;
  readonly globalPolicyRevision: number | null;
  readonly projectPolicyRevision: number | null;
  readonly activeSuspensionsCount: number;
  readonly activeRevocationsCount: number;
  readonly guardConfig: GuardConfigView | null;
};

type PendingApprovalItem = {
  readonly actionId: string;
  readonly projectId: string | null;
  readonly runId: string | null;
  readonly invocationId: string | null;
  readonly scopeKey: string;
  readonly state: string;
  readonly classification: string;
  readonly approvalScope: string | null;
  readonly payloadHash: string;
  readonly reason: string;
  readonly revision: number;
  readonly requestedAtMs: number | null;
  readonly expiresAtMs: number | null;
  readonly commandSummary: string | null;
  readonly workspaceLabel: string | null;
  readonly workspaceSlug: string | null;
};

type PendingApprovalsPage = {
  readonly items: PendingApprovalItem[];
  readonly truncationWarning: string | null;
};

type ApprovalEventContext = {
  readonly operationSummary: string | null;
  readonly initiator: string | null;
  readonly requestedAtMs: number | null;
  readonly lastActivityAtMs: number | null;
  readonly expiresAtMs: number | null;
};

const GUARD_MODE_FRENCH_LABELS = new Map<string, string>([
  ["broker_only", "Courtier local seul"],
  ["guard_optional", "Garde facultative (AI-Guard avec repli local)"],
  ["guard_required", "Garde obligatoire (AI-Guard)"],
  ["required_fail_closed", "Garde obligatoire (AI-Guard, fermeture par défaut)"],
]);

function formatGuardModeFrench(raw: string): string {
  return GUARD_MODE_FRENCH_LABELS.get(raw) ?? formatEnumLabel(raw);
}

const APPROVAL_REQUEST_EVENT_TYPES = new Set([
  "ApprovalRequested",
  "ActionApprovalRequested",
  "ActionAuthorizationRequested",
]);

type SubjectDirectoryEntry = {
  readonly id: string;
  readonly label: string;
  readonly description: string;
};

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function decodePendingApprovals(value: unknown): PendingApprovalsPage {
  const root = asOptionalRecord(value);
  const truncationWarning = root
    ? (readOptionalString(root, "truncation_warning") ??
      (root.truncated === true
        ? "Rapport de reprise tronqué : seule une tranche a été lue."
        : null))
    : null;
  const items = decodeRecordList(value, ["items", "pending_unknown_actions"]).flatMap((rec) => {
    const actionId = readOptionalString(rec, "action_id");
    const state = readString(rec, "state", "");
    if (!actionId || state !== "approval_required") {
      return [];
    }
    const workspaceSlug =
      readOptionalString(rec, "data_workspace_slug") ?? readOptionalString(rec, "workspace_slug");
    const workspaceLabel =
      readOptionalString(rec, "data_workspace_label") ?? readOptionalString(rec, "workspace_label");
    return [
      {
        actionId,
        projectId: readOptionalString(rec, "project_id"),
        runId: readOptionalString(rec, "run_id"),
        invocationId: readOptionalString(rec, "invocation_id"),
        scopeKey: readString(rec, "scope_key", "external_effect"),
        state,
        classification: readString(rec, "classification", "external_effect"),
        approvalScope: readOptionalString(rec, "approval_scope"),
        payloadHash: readString(rec, "payload_hash", ""),
        reason: readString(rec, "reason", "Approbation humaine requise"),
        revision: readNumber(rec, "revision", 1),
        requestedAtMs:
          readOptionalNumber(rec, "requested_at_ms") ?? readOptionalNumber(rec, "created_at_ms"),
        expiresAtMs: readOptionalNumber(rec, "expires_at_ms"),
        commandSummary:
          readOptionalString(rec, "command_summary") ??
          readOptionalString(rec, "target_summary") ??
          readOptionalString(rec, "operation_summary"),
        workspaceLabel,
        workspaceSlug,
      },
    ];
  });
  return { items, truncationWarning };
}

function decodeApprovalEventContext(value: unknown): ApprovalEventContext {
  let operationSummary: string | null = null;
  let initiator: string | null = null;
  let requestedAtMs: number | null = null;
  let lastActivityAtMs: number | null = null;
  let expiresAtMs: number | null = null;
  for (const rec of decodeRecordList(value, ["items", "events"])) {
    const payload = asOptionalRecord(rec.payload);
    const eventType = readOptionalString(rec, "event_type") ?? "";
    const occurredAtMs = parseTimestampMs(rec.occurred_at);
    if (occurredAtMs !== null && (lastActivityAtMs === null || occurredAtMs > lastActivityAtMs)) {
      lastActivityAtMs = occurredAtMs;
    }
    if (!operationSummary && payload) {
      const candidate =
        readOptionalString(payload, "command_summary") ??
        readOptionalString(payload, "target_summary") ??
        readOptionalString(payload, "operation_summary") ??
        readOptionalString(payload, "command") ??
        readOptionalString(payload, "tool_name") ??
        readOptionalString(payload, "target") ??
        readOptionalString(payload, "url") ??
        readOptionalString(payload, "path") ??
        readOptionalString(payload, "description");
      if (candidate) {
        operationSummary = candidate;
      }
    }
    if (!initiator) {
      initiator =
        (payload ? readOptionalString(payload, "requested_by") : null) ??
        (payload ? readOptionalString(payload, "actor_id") : null) ??
        (payload ? readOptionalString(payload, "agent_id") : null) ??
        readOptionalString(rec, "actor_id");
    }
    if (requestedAtMs === null) {
      const explicitPayloadRequest = payload
        ? parseTimestampMs(payload.requested_at_ms ?? payload.requested_at)
        : null;
      if (explicitPayloadRequest !== null) {
        requestedAtMs = explicitPayloadRequest;
      } else if (APPROVAL_REQUEST_EVENT_TYPES.has(eventType) && occurredAtMs !== null) {
        requestedAtMs = occurredAtMs;
      }
    }
    if (expiresAtMs === null && payload) {
      expiresAtMs = parseTimestampMs(
        payload.expires_at_ms ?? payload.expires_at ?? payload.deadline_at_ms,
      );
    }
  }
  return { operationSummary, initiator, requestedAtMs, lastActivityAtMs, expiresAtMs };
}

function synthesizeApprovalOperationSummary(item: PendingApprovalItem): string {
  const scopePart = item.approvalScope ?? item.scopeKey;
  const parts = [
    formatEnumLabel(item.classification),
    scopePart ? `périmètre ${scopePart}` : null,
    item.runId ? `exécution #${item.runId.slice(-8)}` : null,
    `action #${item.actionId.slice(-8)}`,
  ].filter(Boolean);
  return parts.join(" · ");
}

function decodeGuardHealth(value: unknown): GuardHealthSummary {
  if (value === null) {
    return {
      guardMode: "broker_only",
      healthStatus: "unknown",
      mappingProfile: "none_accepted",
      capabilities: [],
    };
  }
  const rec = asRecord(value);
  const caps = Array.isArray(rec.capabilities)
    ? rec.capabilities.filter((c): c is string => typeof c === "string")
    : [];
  return {
    guardMode: readString(rec, "guard_mode", "broker_only"),
    healthStatus: readString(rec, "health_status", "unknown"),
    mappingProfile: readString(rec, "guard_mapping_profile", "none_accepted"),
    capabilities: caps,
  };
}

function normalizeGuardMode(raw: string | null): GuardConfigView["guardMode"] {
  if (raw === "guard_optional" || raw === "guard_required") {
    return raw;
  }
  return "broker_only";
}

function normalizeGuardTransport(raw: string | null): GuardConfigView["transport"] {
  if (raw === "https_tls" || raw === "https_mtls" || raw === "http") {
    return raw;
  }
  return "none";
}

function normalizeGuardMappingProfile(raw: string | null): GuardMappingProfileChoice {
  if (raw === "unleash.guard_mapping.approval_v1") {
    return raw;
  }
  return "none_accepted";
}

function decodePolicySummary(value: unknown): PolicySummaryView {
  const rec = asRecord(value);
  const rawMode = readOptionalString(rec, "effective_isolation_mode");
  const effectiveIsolationMode = rawMode === "standard" || rawMode === "strict" ? rawMode : null;
  const globalPolicy = asOptionalRecord(rec.global_policy);
  const projectPolicy = asOptionalRecord(rec.project_policy);
  const rawGuard = asOptionalRecord(rec.guard_config);
  const guardConfig: GuardConfigView | null = rawGuard
    ? {
        guardMode: normalizeGuardMode(readOptionalString(rawGuard, "guard_mode")),
        transport: normalizeGuardTransport(readOptionalString(rawGuard, "transport")),
        endpoint: readString(rawGuard, "endpoint", ""),
        secretRefId: readString(rawGuard, "secret_ref_id", ""),
        fallbackPolicyRef: readString(rawGuard, "fallback_policy_ref", ""),
        guardMappingProfile: normalizeGuardMappingProfile(
          readOptionalString(rawGuard, "guard_mapping_profile"),
        ),
        evaluateTimeoutMs: readNumber(rawGuard, "evaluate_timeout_ms", DEFAULT_EVALUATE_TIMEOUT_MS),
        healthCheckIntervalS: readNumber(
          rawGuard,
          "health_check_interval_s",
          DEFAULT_HEALTH_CHECK_INTERVAL_S,
        ),
        decisionCacheMaxAgeS: readNumber(
          rawGuard,
          "decision_cache_max_age_s",
          DEFAULT_DECISION_CACHE_MAX_AGE_S,
        ),
        revision: readNumber(rawGuard, "revision", 0),
      }
    : null;
  return {
    effectiveIsolationMode,
    globalPolicyRevision: globalPolicy ? readOptionalNumber(globalPolicy, "revision") : null,
    projectPolicyRevision: projectPolicy ? readOptionalNumber(projectPolicy, "revision") : null,
    activeSuspensionsCount: readNumber(rec, "active_suspensions_count", 0),
    activeRevocationsCount: readNumber(rec, "active_revocations_count", 0),
    guardConfig,
  };
}

function subjectDirectoryQueryOp(kind: SubjectKindChoice): OperationName {
  switch (kind) {
    case "agent":
      return "ListAgents";
    case "provider_account":
      return "ListProviderProfiles";
    case "connector_account":
      return "ListConnectorAccounts";
    case "skill":
      return "SearchSkills";
    case "automation":
      return "SearchAutomations";
    case "workflow":
      return "ListWorkflows";
    case "actor":
    case "client":
      return "SearchEvents";
  }
}

function decodeSubjectDirectory(kind: SubjectKindChoice, value: unknown): SubjectDirectoryEntry[] {
  const byId = new Map<string, SubjectDirectoryEntry>();
  const rows = decodeRecordList(value, [
    "items",
    "agents",
    "profiles",
    "accounts",
    "connectors",
    "skills",
    "automations",
    "workflows",
    "events",
  ]);
  for (const rec of rows) {
    let id: string | null = null;
    let label: string | null = null;
    let detail: string | null = null;
    if (kind === "agent") {
      id = readOptionalString(rec, "agent_id") ?? readOptionalString(rec, "id");
      label = readOptionalString(rec, "name") ?? readOptionalString(rec, "display_name");
      detail = readOptionalString(rec, "role") ?? readOptionalString(rec, "status");
    } else if (kind === "provider_account") {
      id = readOptionalString(rec, "profile_id") ?? readOptionalString(rec, "account_id");
      label =
        readOptionalString(rec, "display_name") ??
        readOptionalString(rec, "model") ??
        readOptionalString(rec, "name");
      detail = readOptionalString(rec, "provider_kind") ?? readOptionalString(rec, "status");
    } else if (kind === "connector_account") {
      id = readOptionalString(rec, "account_id") ?? readOptionalString(rec, "id");
      label = readOptionalString(rec, "display_name") ?? readOptionalString(rec, "name");
      detail = readOptionalString(rec, "provider") ?? readOptionalString(rec, "status");
    } else if (kind === "skill") {
      id = readOptionalString(rec, "skill_id") ?? readOptionalString(rec, "id");
      label = readOptionalString(rec, "name") ?? readOptionalString(rec, "title");
      detail = readOptionalString(rec, "status");
    } else if (kind === "automation") {
      id = readOptionalString(rec, "automation_id") ?? readOptionalString(rec, "id");
      label = readOptionalString(rec, "name") ?? readOptionalString(rec, "title");
      detail = readOptionalString(rec, "status");
    } else if (kind === "workflow") {
      id = readOptionalString(rec, "workflow_id") ?? readOptionalString(rec, "id");
      label = readOptionalString(rec, "name") ?? readOptionalString(rec, "title");
      detail = readOptionalString(rec, "status");
    } else {
      const payload = asOptionalRecord(rec.payload);
      const idKey = kind === "actor" ? "actor_id" : "client_id";
      const nameKey = kind === "actor" ? "actor_name" : "client_name";
      id = (payload ? readOptionalString(payload, idKey) : null) ?? readOptionalString(rec, idKey);
      label =
        (payload ? readOptionalString(payload, nameKey) : null) ??
        readOptionalString(rec, nameKey) ??
        (id ? `${SUBJECT_KIND_LABELS[kind]} #${id.slice(-8)}` : null);
      detail = readOptionalString(rec, "event_type");
    }
    if (!id || !isValidSubjectIdentifier(kind, id) || byId.has(id)) continue;
    byId.set(id, {
      id,
      label:
        label && label.trim().length > 0 ? label : `${SUBJECT_KIND_LABELS[kind]} #${id.slice(-8)}`,
      description: detail ? formatEnumLabel(detail) : SUBJECT_KIND_LABELS[kind],
    });
  }
  return Array.from(byId.values());
}

const SUBJECT_LIST_KEYS = [
  "items",
  "agents",
  "profiles",
  "accounts",
  "connectors",
  "skills",
  "automations",
  "workflows",
  "events",
] as const;

async function loadPaginatedSubjectDirectory(
  op: OperationName,
  transport: TransportAdapter,
  request: GuiQueryInput,
  isCurrent: () => boolean,
): Promise<QueryResponse> {
  const collected: unknown[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let lastResponse: QueryResponse | null = null;
  const usesProfileCursor = op === "ListProviderProfiles";

  for (let page = 0; page < MAX_SUBJECT_DIRECTORY_PAGES; page += 1) {
    const pagePayload: Record<string, unknown> = {
      ...request.payload,
      ...(usesProfileCursor
        ? { after_profile_id: cursor }
        : cursor !== null
          ? { opaque_cursor: cursor }
          : {}),
    };
    const response = await transport.executeQuery(op, {
      project_id: request.project_id,
      payload: pagePayload,
    });
    lastResponse = response;
    if (!isCurrent()) {
      return response;
    }
    const rows = decodeRecordList(response.result, [...SUBJECT_LIST_KEYS]);
    for (const row of rows) {
      collected.push(row);
    }
    const root = asOptionalRecord(response.result);
    const nextCursor = usesProfileCursor
      ? root
        ? readOptionalString(root, "next_after_profile_id")
        : null
      : root
        ? (readOptionalString(root, "next_cursor") ?? readOptionalString(root, "opaque_cursor"))
        : null;
    if (!nextCursor || seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  if (!lastResponse) {
    throw new Error("Lecture du catalogue de sujets incomplète");
  }
  return {
    ...lastResponse,
    result: { items: collected },
  };
}

function parseBoundedInt(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) && num >= min && num <= max ? num : null;
}

export function GuardSettings({ transport }: { transport: TransportAdapter }) {
  const { dataWorkspaceScope, persistentWorkspace, remoteSession } = useRuntimeContext();
  const readOnlySession = remoteSession?.read_only === true;
  const isEnterpriseMode =
    isEnterprisePolicyLocked(remoteSession) ||
    isK8sManagedWorkspace(remoteSession) ||
    persistentWorkspace !== null;
  const aiGuardConsoleUrl = resolveAiGuardConsoleUrl(remoteSession);
  const activeWorkspaceLabel = dataWorkspaceScope
    ? formatReadableWorkspaceLabel(dataWorkspaceScope.label, dataWorkspaceScope.slug)
    : null;
  const activeWorkspaceTooltip = dataWorkspaceScope
    ? formatWorkspaceScopeTooltip(dataWorkspaceScope)
    : null;
  const workspaceContextKey = dataWorkspaceScope
    ? `${dataWorkspaceScope.slug}:${dataWorkspaceScope.label}`
    : "";
  const examinePanelId = useId();
  const examinePanelRef = useRef<HTMLDivElement | null>(null);
  const examineButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const prevExaminedIdRef = useRef<string | null>(null);
  const prevWorkspaceKeyRef = useRef(workspaceContextKey);

  const [attempt, setAttempt] = useState(0);
  const [secretsAttempt, setSecretsAttempt] = useState(0);
  const [policyScopeKind, setPolicyScopeKind] = useState<"project" | "global">(() =>
    readUrlSearchParam("guardScope") === "global" ? "global" : "project",
  );
  const [targetIsolationEdit, setTargetIsolation] = useState<{
    scope: string;
    mode: "strict" | "standard";
  } | null>(null);
  const [subjectId, setSubjectId] = useState("");
  const [subjectKind, setSubjectKind] = useState<SubjectKindChoice>("agent");
  const [suspendReason, setSuspendReason] = useState("Suspension préventive");
  const [suspendOpen, setSuspendOpen] = useState(false);
  const [confirmSuspendOpen, setConfirmSuspendOpen] = useState(false);
  const [examinedApprovalId, setExaminedApprovalId] = useState<string | null>(() =>
    readUrlSearchParam("approval"),
  );
  const [inspectGuardOpen, setInspectGuardOpen] = useState(false);
  const lastSubmittedApprovalIdRef = useRef<string | null>(null);
  const [approvalReason, setApprovalReason] = useState("");
  const [approvalResolutionNotice, setApprovalResolutionNotice] = useState<string | null>(null);
  const [guardModeEdit, setGuardModeEdit] = useState<GuardConfigView["guardMode"] | null>(null);
  const [guardTransportEdit, setGuardTransportEdit] = useState<GuardConfigView["transport"] | null>(
    null,
  );
  const [guardEndpointEdit, setGuardEndpointEdit] = useState<string | null>(null);
  const [guardSecretRefEdit, setGuardSecretRefEdit] = useState<string | null>(null);
  const [guardFallbackEdit, setGuardFallbackEdit] = useState<string | null>(null);
  const [guardMappingEdit, setGuardMappingEdit] = useState<GuardMappingProfileChoice | null>(null);
  const [guardEvaluateTimeoutEdit, setGuardEvaluateTimeoutEdit] = useState<string | null>(null);
  const [guardHealthIntervalEdit, setGuardHealthIntervalEdit] = useState<string | null>(null);
  const [guardCacheMaxAgeEdit, setGuardCacheMaxAgeEdit] = useState<string | null>(null);
  const [guardConfigReason, setGuardConfigReason] = useState(
    "Configuration AI-Guard depuis Settings",
  );
  const emptyReq = useMemo<GuiQueryInput>(() => ({ project_id: null, payload: {} }), []);
  const daemonRead = useIpcRead(transport, "GetDaemonStatus", emptyReq, decodeDaemonMeta, attempt);
  const projectsDir = useProjectDirectory(transport, null, attempt);
  const activeProject = projectsDir.selectedProjectId;
  const effectivePolicyScopeKind: "project" | "global" = isEnterpriseMode
    ? activeProject
      ? "project"
      : "global"
    : policyScopeKind;
  const policyTarget = effectivePolicyScopeKind === "project" ? activeProject : "global";

  const policyReq = useMemo<GuiQueryInput>(
    () => ({
      project_id: effectivePolicyScopeKind === "project" ? activeProject : null,
      payload: {},
    }),
    [activeProject, effectivePolicyScopeKind],
  );

  const guardRead = useIpcRead(transport, "ReadGuardHealth", emptyReq, decodeGuardHealth, attempt);
  const policyRead = useIpcRead(
    transport,
    "ReadPolicySummary",
    policyReq,
    decodePolicySummary,
    attempt,
  );
  const recoveryApprovalsRead = useIpcRead(
    transport,
    "InspectRecovery",
    emptyReq,
    decodePendingApprovals,
    attempt,
  );
  const guardSecretsReq = useMemo<GuiQueryInput>(
    () => ({ project_id: null, payload: { scope_kind: "user" } }),
    [],
  );
  const secretRefsRead = useIpcRead(
    transport,
    "GetSecretReferenceStatus",
    isEnterpriseMode ? null : guardSecretsReq,
    decodeSecretRefs,
    attempt + secretsAttempt,
  );

  useUrlSearchParamSync({
    guardScope: !isEnterpriseMode && effectivePolicyScopeKind === "global" ? "global" : null,
    approval: examinedApprovalId,
  });

  const refresh = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);

  // Réinitialiser les vues contextuelles et recharger lors d’un changement d’espace de données (A → B).
  useEffect(() => {
    if (prevWorkspaceKeyRef.current === workspaceContextKey) {
      return;
    }
    prevWorkspaceKeyRef.current = workspaceContextKey;
    setExaminedApprovalId(null);
    setApprovalReason("");
    setApprovalResolutionNotice(null);
    setTargetIsolation(null);
    setConfirmSuspendOpen(false);
    refresh();
  }, [refresh, workspaceContextKey]);

  const cmd = useSpaceCommand(
    transport,
    (op) => {
      if (op === "ResolveActionApproval") {
        setExaminedApprovalId(null);
        setApprovalReason("");
        setApprovalResolutionNotice(null);
      }
      if (op === "ConfigureGuard") {
        setGuardEvaluateTimeoutEdit(null);
        setGuardHealthIntervalEdit(null);
        setGuardCacheMaxAgeEdit(null);
      }
      refresh();
    },
    (op, details) => {
      if (
        op === "ResolveActionApproval" &&
        (details.code === "RevisionConflict" ||
          details.reasonCode === "TERMINAL_IMMUTABLE" ||
          details.reasonCode === "TerminalImmutable")
      ) {
        const conflictedId = lastSubmittedApprovalIdRef.current ?? examinedApprovalId;
        setExaminedApprovalId(null);
        setApprovalReason("");
        refresh();
        if (conflictedId) {
          void transport
            .executeQuery("InspectRecovery", { project_id: null, payload: {} })
            .then((resp) => {
              const found = decodeRecordList(resp.result, [
                "items",
                "pending_unknown_actions",
              ]).find((rec) => readOptionalString(rec, "action_id") === conflictedId);
              if (found) {
                const rawState = readString(found, "state", "");
                if (rawState === "approval_required") {
                  setApprovalResolutionNotice(
                    "Conflit de révision détecté : la demande apparaît toujours en attente avec une révision plus récente. Relisez la file avant de décider.",
                  );
                } else {
                  const stateLabel = formatEnumLabel(rawState || "résolue");
                  const disp = readOptionalString(found, "disposition");
                  const dispReason = readOptionalString(found, "disposition_reason");
                  const actorId =
                    readOptionalString(found, "resolved_by_actor_id") ??
                    readOptionalString(found, "actor_id");
                  // R2-V1-AUI-0960 : ne jamais présumer « un autre opérateur » sans actor_id backend.
                  setApprovalResolutionNotice(
                    actorId
                      ? `Cette demande a déjà été tranchée par ${actorId} (état : ${stateLabel}${
                          disp ? ` · ${formatEnumLabel(disp)}` : ""
                        })${dispReason ? ` · motif : ${dispReason}` : ""}.`
                      : `Cette demande a déjà été tranchée (état : ${stateLabel}${
                          disp ? ` · ${formatEnumLabel(disp)}` : ""
                        })${dispReason ? ` · motif : ${dispReason}` : ""}.`,
                  );
                }
              } else {
                setApprovalResolutionNotice(
                  "Conflit de révision détecté : la demande ne figure plus dans la file en attente (elle peut avoir été traitée ou expirée). Relisez la file pour confirmer son état.",
                );
              }
            })
            .catch(() => {
              setApprovalResolutionNotice(
                "Conflit de révision détecté, mais la relecture de vérification a échoué : l’état final de la demande reste incertain. Utilisez « Relire la file » avant toute nouvelle action.",
              );
            });
        }
      }
    },
  );

  const authorityGeneration =
    daemonRead.state === "ready" ? daemonRead.data.authorityGeneration : null;
  const policySummary = policyRead.state === "ready" ? policyRead.data : null;
  const loadedGuardCfg = policySummary?.guardConfig ?? null;
  const targetIsolation =
    targetIsolationEdit?.scope === policyTarget
      ? targetIsolationEdit.mode
      : (policySummary?.effectiveIsolationMode ?? "standard");
  const effectiveGuardMode = guardModeEdit ?? loadedGuardCfg?.guardMode ?? "broker_only";
  const effectiveGuardTransport = guardTransportEdit ?? loadedGuardCfg?.transport ?? "none";
  const effectiveGuardEndpoint = guardEndpointEdit ?? loadedGuardCfg?.endpoint ?? "";
  const effectiveGuardSecretRef = guardSecretRefEdit ?? loadedGuardCfg?.secretRefId ?? "";
  const effectiveGuardFallback = guardFallbackEdit ?? loadedGuardCfg?.fallbackPolicyRef ?? "";
  const effectiveGuardMappingProfile: GuardMappingProfileChoice =
    guardMappingEdit ?? loadedGuardCfg?.guardMappingProfile ?? "none_accepted";
  const effectiveEvaluateTimeoutText =
    guardEvaluateTimeoutEdit ??
    String(loadedGuardCfg?.evaluateTimeoutMs ?? DEFAULT_EVALUATE_TIMEOUT_MS);
  const effectiveHealthIntervalText =
    guardHealthIntervalEdit ??
    String(loadedGuardCfg?.healthCheckIntervalS ?? DEFAULT_HEALTH_CHECK_INTERVAL_S);
  const effectiveCacheMaxAgeText =
    guardCacheMaxAgeEdit ??
    String(loadedGuardCfg?.decisionCacheMaxAgeS ?? DEFAULT_DECISION_CACHE_MAX_AGE_S);

  const parsedEvaluateTimeoutMs = parseBoundedInt(effectiveEvaluateTimeoutText, 100, 60_000);
  const parsedHealthCheckIntervalS = parseBoundedInt(effectiveHealthIntervalText, 5, 3600);
  const parsedDecisionCacheMaxAgeS = parseBoundedInt(effectiveCacheMaxAgeText, 0, 3600);
  const guardTimeoutsValid =
    parsedEvaluateTimeoutMs !== null &&
    parsedHealthCheckIntervalS !== null &&
    parsedDecisionCacheMaxAgeS !== null;

  const requiresExternalGuard = effectiveGuardMode !== "broker_only";
  const guardEndpointTrimmed = effectiveGuardEndpoint.trim();
  const guardTransportError =
    requiresExternalGuard && effectiveGuardTransport === "none"
      ? "Choisissez un transport réseau (HTTPS TLS/mTLS ou HTTP local) pour ce mode."
      : null;
  const guardEndpointError = !requiresExternalGuard
    ? null
    : guardEndpointTrimmed.length === 0
      ? "L’adresse AI-Guard est obligatoire pour les modes externes."
      : guardEndpointTrimmed.length > MAX_GUARD_ENDPOINT_LEN
        ? "L’adresse AI-Guard ne doit pas dépasser 1 024 caractères."
        : (effectiveGuardTransport === "https_tls" || effectiveGuardTransport === "https_mtls") &&
            !guardEndpointTrimmed.startsWith("https://")
          ? "Les transports HTTPS exigent une adresse commençant par https://."
          : effectiveGuardTransport === "http" && !guardEndpointTrimmed.startsWith("http://")
            ? "Le transport HTTP local exige une adresse commençant par http://."
            : null;

  const secretRefs = useMemo(
    () => (secretRefsRead.state === "ready" ? secretRefsRead.data : []),
    [secretRefsRead],
  );
  const approvals = useMemo(
    () => (recoveryApprovalsRead.state === "ready" ? recoveryApprovalsRead.data.items : []),
    [recoveryApprovalsRead],
  );
  const approvalsTruncationWarning =
    recoveryApprovalsRead.state === "ready" ? recoveryApprovalsRead.data.truncationWarning : null;
  const examinedApproval = useMemo(
    () => approvals.find((a) => a.actionId === examinedApprovalId) ?? null,
    [approvals, examinedApprovalId],
  );
  const missingTargetApprovalId =
    examinedApprovalId && recoveryApprovalsRead.state === "ready" && !examinedApproval
      ? examinedApprovalId
      : null;

  // Consulter les événements de l’action examinée pour enrichir résumé d’opération, initiateur et échéance.
  const approvalEventsReq = useMemo<GuiQueryInput | null>(
    () =>
      examinedApproval
        ? {
            project_id: examinedApproval.projectId,
            payload: { aggregate_id: examinedApproval.actionId, page_size: 20 },
          }
        : null,
    [examinedApproval],
  );
  const approvalEventsRead = useIpcRead(
    transport,
    "SearchEvents",
    approvalEventsReq,
    decodeApprovalEventContext,
    attempt,
  );
  const examinedEventCtx = approvalEventsRead.state === "ready" ? approvalEventsRead.data : null;

  // Déplacer le focus vers le panneau d’examen à l’ouverture et le rendre au bouton déclencheur à la fermeture.
  useEffect(() => {
    const prevId = prevExaminedIdRef.current;
    const currentId = examinedApproval?.actionId ?? null;
    prevExaminedIdRef.current = currentId;
    if (currentId && currentId !== prevId) {
      examinePanelRef.current?.focus();
    } else if (!currentId && prevId) {
      examineButtonRefs.current.get(prevId)?.focus();
    }
  }, [examinedApproval]);

  useEffect(() => {
    if (!examinedApproval) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const panel = examinePanelRef.current;
      if (panel && panel.contains(document.activeElement)) {
        event.stopPropagation();
        setExaminedApprovalId(null);
        setApprovalReason("");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [examinedApproval]);

  // Catalogue de sujets pour la suspension par nom adapté au type choisi.
  const subjectDirectoryOp = subjectDirectoryQueryOp(subjectKind);
  const subjectDirectoryReq = useMemo<GuiQueryInput | null>(() => {
    if (isEnterpriseMode || !suspendOpen) {
      return null;
    }
    if (subjectKind === "provider_account") {
      return { project_id: null, payload: { limit: 50, after_profile_id: null } };
    }
    if (subjectKind === "connector_account") {
      return { project_id: null, payload: {} };
    }
    if (subjectKind === "actor" || subjectKind === "client") {
      return { project_id: null, payload: { page_size: 50 } };
    }
    if (!activeProject) {
      return null;
    }
    return { project_id: activeProject, payload: {} };
  }, [activeProject, isEnterpriseMode, subjectKind, suspendOpen]);
  const decodeSubjectsForKind = useCallback(
    (value: unknown) => decodeSubjectDirectory(subjectKind, value),
    [subjectKind],
  );
  const loadSubjectsForOp = useCallback(
    (ipcTransport: TransportAdapter, req: GuiQueryInput, isCurrent: () => boolean) =>
      loadPaginatedSubjectDirectory(subjectDirectoryOp, ipcTransport, req, isCurrent),
    [subjectDirectoryOp],
  );
  const subjectDirectoryRead = useIpcRead(
    transport,
    subjectDirectoryOp,
    subjectDirectoryReq,
    decodeSubjectsForKind,
    attempt,
    loadSubjectsForOp,
  );
  const subjectOptions = useMemo(
    () => (subjectDirectoryRead.state === "ready" ? subjectDirectoryRead.data : []),
    [subjectDirectoryRead],
  );
  const resolvedSubject = useMemo(
    () => subjectOptions.find((entry) => entry.id === subjectId.trim()) ?? null,
    [subjectId, subjectOptions],
  );
  const subjectIdValid = isValidSubjectIdentifier(subjectKind, subjectId);

  const submittingCmd = cmd.state.kind === "submitting";
  const pendingOperation = cmd.state.kind === "submitting" ? cmd.state.operation : null;
  const canSubmitPolicy =
    !readOnlySession &&
    !submittingCmd &&
    policyRead.state === "ready" &&
    (policyScopeKind === "global"
      ? Boolean(authorityGeneration && isValidUuid(authorityGeneration))
      : Boolean(activeProject && isValidUuid(activeProject)));
  const canSubmitGuardConfig = Boolean(
    !readOnlySession &&
    !submittingCmd &&
    policyRead.state === "ready" &&
    authorityGeneration &&
    isValidUuid(authorityGeneration) &&
    guardConfigReason.trim().length > 0 &&
    guardTransportError === null &&
    guardEndpointError === null &&
    guardTimeoutsValid &&
    (effectiveGuardMode !== "guard_optional" || effectiveGuardFallback === LOCAL_FALLBACK_POLICY),
  );

  const resolveProjectTargetLabel = (projectId: string | null): string => {
    if (!projectId) return "Portée globale";
    const match = projectsDir.projects.find((p) => p.id === projectId);
    if (match) return match.name;
    return projectsDir.projectsRead.state === "loading"
      ? "Résolution du projet…"
      : "Nom du projet indisponible";
  };

  const resolveItemWorkspaceBadge = (
    item: PendingApprovalItem,
  ): { readonly label: string; readonly tooltip: string } | null => {
    if (item.workspaceLabel || item.workspaceSlug) {
      const label = formatReadableWorkspaceLabel(item.workspaceLabel, item.workspaceSlug);
      return {
        label,
        tooltip: item.workspaceSlug
          ? `Provenance de la demande : ${label} (${item.workspaceSlug})`
          : `Provenance de la demande : ${label}`,
      };
    }
    if (activeWorkspaceLabel && activeWorkspaceTooltip) {
      return { label: activeWorkspaceLabel, tooltip: activeWorkspaceTooltip };
    }
    return null;
  };

  const examinedOperationSummary = examinedApproval
    ? (examinedApproval.commandSummary ??
      examinedEventCtx?.operationSummary ??
      synthesizeApprovalOperationSummary(examinedApproval))
    : null;
  const examinedRequestedAtMs =
    examinedApproval?.requestedAtMs ?? examinedEventCtx?.requestedAtMs ?? null;
  const examinedLastActivityAtMs = examinedEventCtx?.lastActivityAtMs ?? null;
  const examinedExpiresAtMs =
    examinedApproval?.expiresAtMs ?? examinedEventCtx?.expiresAtMs ?? null;
  const effectivePolicyScopeLabel =
    effectivePolicyScopeKind === "global"
      ? "Portée globale (tous les projets)"
      : activeProject
        ? `Projet · ${resolveProjectTargetLabel(activeProject)}`
        : "Portée globale (aucun projet actif)";
  const examinedWorkspaceBadge = examinedApproval
    ? resolveItemWorkspaceBadge(examinedApproval)
    : null;

  return (
    <section className="panel-card space-panel" aria-label="Politiques, AI-Guard et Isolation">
      <div className="panel-header">
        <div>
          <h3 className="panel-title">Protections</h3>
        </div>
        <Button className="control-button" onPress={refresh}>
          Actualiser les protections
        </Button>
      </div>

      <section className="space-subcard guard-approvals" aria-label="File d'approbations">
        <h4>File d&apos;approbations</h4>
        {approvalResolutionNotice ? (
          <div
            className="space-warning-box space-mb-2"
            role="status"
            data-testid="approval-concurrent-notice"
          >
            <span>{approvalResolutionNotice}</span>
            <Button className="control-button" onPress={refresh}>
              Relire la file
            </Button>
          </div>
        ) : null}
        {projectsDir.projectsRead.state === "error" ? (
          <div className="space-warning-box space-mb-2" role="status">
            <span>
              Catalogue des projets indisponible : les noms de projets ne peuvent pas être résolus.
            </span>
            <Button className="control-button" onPress={refresh}>
              Réessayer la résolution des projets
            </Button>
          </div>
        ) : null}
        {approvalsTruncationWarning ? (
          <div
            className="space-warning-box space-mb-2"
            role="status"
            data-testid="approvals-truncation-warning"
          >
            <span>
              Rapport de reprise partiel : {approvalsTruncationWarning} Les compteurs ci-dessous
              couvrent uniquement la tranche consultée.
            </span>
          </div>
        ) : null}
        {missingTargetApprovalId ? (
          <div
            className="space-warning-box space-mb-2"
            role="status"
            data-testid="approval-target-missing-notice"
          >
            <span>
              La demande ciblée (<span className="mono">{missingTargetApprovalId}</span>) ne figure
              plus dans la file en attente (elle a peut-être déjà été approuvée, refusée ou
              expirée).
            </span>
            <Button
              className="control-button"
              onPress={() => {
                setExaminedApprovalId(null);
                setApprovalReason("");
              }}
            >
              Revenir à la file
            </Button>
          </div>
        ) : null}
        <QueryStateView
          reading={recoveryApprovalsRead}
          emptyCheck={(page) => page.items.length === 0}
          emptyLabel={
            approvalsTruncationWarning
              ? "Aucune demande d’approbation dans la tranche consultée (rapport tronqué)."
              : "Aucune action en attente d'approbation humaine."
          }
          onRetry={refresh}
        >
          {(page) => (
            <ul className="space-list">
              {page.items.map((item) => {
                const targetLabel = resolveProjectTargetLabel(item.projectId);
                const requestedAtLabel = item.requestedAtMs
                  ? new Date(item.requestedAtMs).toLocaleString("fr-FR")
                  : null;
                const expiresAtLabel = item.expiresAtMs
                  ? new Date(item.expiresAtMs).toLocaleString("fr-FR")
                  : null;
                const humanReason = formatApprovalReason(item.reason, item.commandSummary);
                const distinctSummary =
                  item.commandSummary ?? synthesizeApprovalOperationSummary(item);
                const workspaceBadge = resolveItemWorkspaceBadge(item);
                const isExamined = examinedApproval?.actionId === item.actionId;
                return (
                  <li key={item.actionId} className="space-list-row" data-selected={isExamined}>
                    <div>
                      <strong>{humanReason}</strong>
                      <p className="space-subtitle">
                        {targetLabel} · {formatEnumLabel(item.classification)}
                      </p>
                      <p className="space-subtitle" data-testid="guard-approval-operation-summary">
                        {distinctSummary}
                      </p>
                      {workspaceBadge ? (
                        <p
                          className="space-subtitle"
                          data-testid="guard-approval-workspace-badge"
                          title={workspaceBadge.tooltip}
                        >
                          <span className="badge">Espace de travail : {workspaceBadge.label}</span>
                        </p>
                      ) : null}
                      {expiresAtLabel ? (
                        <p className="space-subtitle">
                          Échéance{" "}
                          {item.expiresAtMs ? (
                            <HumanTime value={item.expiresAtMs} />
                          ) : (
                            expiresAtLabel
                          )}
                        </p>
                      ) : null}
                      {!isExamined ? (
                        <TechnicalDetails
                          title="Détails techniques"
                          entries={[
                            {
                              label: "Identifiant d’action",
                              value: item.actionId,
                              copyable: true,
                            },
                            {
                              label: "Projet",
                              value: item.projectId ? `Projet ${item.projectId}` : null,
                              copyable: Boolean(item.projectId),
                            },
                            { label: "Demandée le", value: requestedAtLabel, mono: false },
                            { label: "État", value: formatEnumLabel(item.state), mono: false },
                          ]}
                        />
                      ) : null}
                    </div>
                    <Button
                      ref={(el) => {
                        if (el) {
                          examineButtonRefs.current.set(item.actionId, el);
                        } else {
                          examineButtonRefs.current.delete(item.actionId);
                        }
                      }}
                      className="control-button"
                      aria-expanded={isExamined}
                      {...(isExamined ? { "aria-controls": examinePanelId } : {})}
                      aria-label={`${isExamined ? "Masquer" : "Examiner"} — ${humanReason} (${targetLabel}, #${item.actionId.slice(-8)})`}
                      onPress={() => {
                        setExaminedApprovalId((prev) =>
                          prev === item.actionId ? null : item.actionId,
                        );
                        setApprovalReason("");
                      }}
                    >
                      {isExamined ? "Masquer" : "Examiner"}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </QueryStateView>

        {examinedApproval ? (
          <div
            id={examinePanelId}
            ref={examinePanelRef}
            tabIndex={-1}
            role="region"
            aria-label="Examen de la demande d’approbation sélectionnée"
            className="space-receipt-card space-mt-2"
            data-testid="approval-examine-panel"
          >
            <div className="panel-header">
              <strong>Examen détaillé de l’action</strong>
              <Button
                className="control-button"
                onPress={() => {
                  setExaminedApprovalId(null);
                  setApprovalReason("");
                }}
              >
                Fermer l’examen
              </Button>
            </div>
            <dl className="space-kv-list">
              <div>
                <dt>Demande</dt>
                <dd>
                  {formatApprovalReason(examinedApproval.reason, examinedApproval.commandSummary)}
                </dd>
              </div>
              <div>
                <dt>Opération demandée</dt>
                <dd className="mono" data-testid="approval-examine-operation">
                  {examinedOperationSummary}
                </dd>
              </div>
              <div>
                <dt>Périmètre</dt>
                <dd>
                  {formatApprovalScope(
                    examinedApproval.approvalScope ?? examinedApproval.scopeKey,
                    examinedApproval.projectId
                      ? projectsDir.projects.find((p) => p.id === examinedApproval.projectId)?.name
                      : null,
                  )}
                </dd>
              </div>
              {examinedEventCtx?.initiator ? (
                <div>
                  <dt>Initiateur</dt>
                  <dd className="mono">{examinedEventCtx.initiator}</dd>
                </div>
              ) : null}
              {examinedRequestedAtMs !== null ? (
                <div data-testid="approval-examine-requested-at">
                  <dt>Demandée le</dt>
                  <dd>
                    <HumanTime value={examinedRequestedAtMs} />
                  </dd>
                </div>
              ) : null}
              {examinedLastActivityAtMs !== null &&
              examinedLastActivityAtMs !== examinedRequestedAtMs ? (
                <div data-testid="approval-examine-last-activity">
                  <dt>Dernière activité</dt>
                  <dd>
                    <HumanTime value={examinedLastActivityAtMs} />
                  </dd>
                </div>
              ) : null}
              <div>
                <dt>Échéance</dt>
                <dd>
                  {examinedExpiresAtMs !== null ? (
                    <HumanTime value={examinedExpiresAtMs} />
                  ) : approvalEventsRead.state === "loading" ? (
                    "Lecture de l’échéance…"
                  ) : (
                    "Échéance non renseignée"
                  )}
                </dd>
              </div>
              {examinedWorkspaceBadge ? (
                <div
                  data-testid="approval-examine-workspace"
                  title={examinedWorkspaceBadge.tooltip}
                >
                  <dt>Espace de travail</dt>
                  <dd>
                    <span className="badge">{examinedWorkspaceBadge.label}</span>
                  </dd>
                </div>
              ) : null}
            </dl>
            <TechnicalDetails
              title="Détails techniques"
              className="space-mt-2"
              entries={[
                { label: "Action", value: examinedApproval.actionId, copyable: true },
                { label: "Exécution", value: examinedApproval.runId, copyable: true },
                {
                  label: "Périmètre technique",
                  value: examinedApproval.approvalScope ?? examinedApproval.scopeKey,
                  copyable: true,
                },
                {
                  label: "Empreinte de vérification",
                  value: examinedApproval.payloadHash,
                  copyable: true,
                },
                { label: "Révision", value: examinedApproval.revision },
              ]}
            />
            <label className="space-field space-mt-2">
              <span>Motif décision approbation (obligatoire)</span>
              <input
                className="control-input"
                value={approvalReason}
                placeholder="Saisissez le motif explicite de votre approbation ou refus…"
                onChange={(e) => {
                  setApprovalReason(e.currentTarget.value);
                }}
              />
            </label>
            <div className="space-actions space-mt-2">
              <Button
                className="control-button control-button-primary"
                isDisabled={readOnlySession || submittingCmd || !approvalReason.trim()}
                isPending={submittingCmd}
                onPress={() => {
                  lastSubmittedApprovalIdRef.current = examinedApproval.actionId;
                  void cmd.submit("ResolveActionApproval", {
                    projectId: examinedApproval.projectId,
                    aggregateId: examinedApproval.actionId,
                    expectedRevision: examinedApproval.revision,
                    payload: {
                      action_id: examinedApproval.actionId,
                      approval_scope: examinedApproval.approvalScope ?? examinedApproval.scopeKey,
                      payload_digest: examinedApproval.payloadHash,
                      decision: "approve",
                      reason: approvalReason.trim(),
                    },
                  });
                }}
              >
                Approuver
              </Button>
              <Button
                className="control-button"
                isDisabled={readOnlySession || submittingCmd || !approvalReason.trim()}
                isPending={submittingCmd}
                onPress={() => {
                  lastSubmittedApprovalIdRef.current = examinedApproval.actionId;
                  void cmd.submit("ResolveActionApproval", {
                    projectId: examinedApproval.projectId,
                    aggregateId: examinedApproval.actionId,
                    expectedRevision: examinedApproval.revision,
                    payload: {
                      action_id: examinedApproval.actionId,
                      approval_scope: examinedApproval.approvalScope ?? examinedApproval.scopeKey,
                      payload_digest: examinedApproval.payloadHash,
                      decision: "deny",
                      reason: approvalReason.trim(),
                    },
                  });
                }}
              >
                Refuser
              </Button>
            </div>
          </div>
        ) : null}
      </section>

      <div className="space-grid space-mt-3">
        <section className="space-subcard" aria-label="Santé de la garde de sécurité">
          <div className="panel-header">
            <h4>Garde de sécurité</h4>
            <Button
              className="control-button"
              data-testid="structured-detail-open-guard"
              onPress={() => {
                setInspectGuardOpen(true);
              }}
            >
              Inspecter
            </Button>
          </div>
          <QueryStateView
            reading={guardRead}
            emptyCheck={() => false}
            emptyLabel="Aucune configuration de garde."
            onRetry={refresh}
          >
            {(guard) => (
              <>
                <dl className="space-kv-list">
                  <div>
                    <dt>Mode</dt>
                    <dd>{formatGuardModeFrench(guard.guardMode)}</dd>
                  </div>
                  {guard.guardMode !== "broker_only" ? (
                    <div>
                      <dt>Santé du service</dt>
                      <dd>
                        <span
                          className={
                            guard.healthStatus === "healthy"
                              ? "badge badge-success"
                              : "badge badge-attention"
                          }
                        >
                          {formatEnumLabel(guard.healthStatus)}
                        </span>
                      </dd>
                    </div>
                  ) : null}
                </dl>
                <details className="local-disclosure">
                  <summary>Détails techniques de la garde</summary>
                  <dl className="space-kv-list">
                    <div>
                      <dt>Profil</dt>
                      <dd>{formatEnumLabel(guard.mappingProfile)}</dd>
                    </div>
                    <div>
                      <dt>Capacités</dt>
                      <dd className="mono">{guard.capabilities.join(", ") || "Aucune"}</dd>
                    </div>
                  </dl>
                </details>
              </>
            )}
          </QueryStateView>
        </section>

        <section className="space-subcard" aria-label="Mode d’isolation">
          <h4>Isolation</h4>
          <QueryStateView
            reading={policyRead}
            emptyCheck={() => false}
            emptyLabel="Aucune politique."
            onRetry={refresh}
          >
            {(policy) => (
              <dl className="space-kv-list">
                <div data-testid="guard-isolation-scope">
                  <dt>Portée des indicateurs</dt>
                  <dd>{effectivePolicyScopeLabel}</dd>
                </div>
                <div>
                  <dt>Mode d&apos;isolation actif</dt>
                  <dd>
                    <span
                      className={`badge ${
                        policy.effectiveIsolationMode === "strict"
                          ? "badge-success"
                          : policy.effectiveIsolationMode === "standard"
                            ? "badge-attention"
                            : "badge-unknown"
                      }`}
                    >
                      {policy.effectiveIsolationMode === "strict"
                        ? "Strict · confinement OS"
                        : policy.effectiveIsolationMode === "standard"
                          ? "Standard · code exécuté sans confinement sous le même compte OS"
                          : "non renseigné"}
                    </span>
                  </dd>
                </div>
                <div>
                  <dt>Suspensions / Révocations actives</dt>
                  <dd className="mono">
                    {String(policy.activeSuspensionsCount)} /{" "}
                    {String(policy.activeRevocationsCount)}
                  </dd>
                </div>
              </dl>
            )}
          </QueryStateView>
        </section>
      </div>

      {isEnterpriseMode ? (
        <section
          className="space-subcard space-mt-3 space-stack"
          aria-label="Gouvernance AI-Guard"
          data-testid="enterprise-guard-summary"
        >
          <div className="ui-remote-card-head">
            <ShieldCheck size={17} strokeWidth={1.85} aria-hidden="true" />
            <strong>Gouvernance et isolation gérées par AI-Guard</strong>
          </div>
          <p className="space-subtitle">
            Le transport mTLS, les règles d’isolation et la révocation de sujets sont verrouillés
            par votre organisation dans cet espace confiné. Consultez la console AI-Guard pour
            administrer les politiques.
          </p>
          {aiGuardConsoleUrl ? (
            <div className="space-actions">
              <a
                href={aiGuardConsoleUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="control-button control-button-primary"
                data-testid="enterprise-guard-aiguard-link"
              >
                <span>Ouvrir la console AI-Guard</span>
                <ExternalLink size={14} strokeWidth={1.85} aria-hidden="true" />
              </a>
            </div>
          ) : null}
        </section>
      ) : (
        <>
          <div className="space-form-grid guard-policy-selectors">
            <SmartField
              label="Projet cible"
              value={activeProject ?? ""}
              options={projectsDir.projects.map((project) => ({
                value: project.id,
                label: project.name,
                keywords: [project.id],
              }))}
              disabled={policyScopeKind === "global"}
              onValueChange={(id) => {
                projectsDir.setSelectedProjectId(id || null);
              }}
            />
            <label className="space-field">
              <span>Portée de l’isolation</span>
              <select
                className="control-input ovpt-select"
                value={policyScopeKind}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  if (value === "project" || value === "global") {
                    setPolicyScopeKind(value);
                    setTargetIsolation(null);
                  }
                }}
              >
                <option value="project">Projet sélectionné</option>
                <option value="global">Tous les projets</option>
              </select>
            </label>
            <label className="space-field">
              <span>Mode d&apos;isolation cible</span>
              <select
                className="control-input ovpt-select"
                value={targetIsolation}
                onChange={(e) => {
                  const v = e.currentTarget.value;
                  if (policyTarget && (v === "strict" || v === "standard")) {
                    setTargetIsolation({ scope: policyTarget, mode: v });
                  }
                }}
              >
                <option value="strict">Strict · confinement OS</option>
                <option value="standard">Standard</option>
              </select>
            </label>
          </div>

          <div className="space-actions space-mt-2">
            <Button
              className="control-button control-button-primary"
              isDisabled={!canSubmitPolicy}
              onPress={() => {
                if (!canSubmitPolicy) {
                  return;
                }
                const policyState = policyRead.data;
                if (policyScopeKind === "global" && authorityGeneration) {
                  void cmd.submit("SetPolicy", {
                    projectId: null,
                    aggregateId: authorityGeneration,
                    expectedRevision: policyState.globalPolicyRevision ?? 0,
                    payload: {
                      scope_kind: "global",
                      scope_id: "global",
                      isolation_mode: targetIsolation,
                      policy_version: "v1",
                      reason: `Application isolation ${targetIsolation}`,
                    },
                  });
                } else if (activeProject) {
                  void cmd.submit("SetPolicy", {
                    projectId: activeProject,
                    aggregateId: activeProject,
                    expectedRevision: policyState.projectPolicyRevision ?? 0,
                    payload: {
                      scope_kind: "project",
                      scope_id: activeProject,
                      isolation_mode: targetIsolation,
                      policy_version: "v1",
                      reason: `Application isolation ${targetIsolation}`,
                    },
                  });
                }
              }}
            >
              Appliquer le mode {targetIsolation}
            </Button>
          </div>
          {!canSubmitPolicy && !submittingCmd ? (
            <p className="space-muted">
              {readOnlySession
                ? "Modification désactivée en session lecture seule."
                : policyScopeKind === "project" && !activeProject
                  ? "Sélectionnez un projet cible ou passez sur la portée globale pour appliquer ce mode."
                  : "Lecture de la politique active requise avant application."}
            </p>
          ) : null}

          <details className="space-subcard local-disclosure space-mt-3">
            <summary>Configuration AI-Guard</summary>
            <div className="space-form-grid">
              <label className="space-field">
                <span>Mode AI-Guard</span>
                <select
                  aria-label="Mode AI-Guard"
                  className="control-input ovpt-select mono"
                  value={effectiveGuardMode}
                  onChange={(e) => {
                    const nextMode = normalizeGuardMode(e.currentTarget.value);
                    setGuardModeEdit(nextMode);
                    if (nextMode !== "broker_only" && effectiveGuardTransport === "none") {
                      setGuardTransportEdit("https_tls");
                    }
                  }}
                >
                  <option value="broker_only">Courtier local seul</option>
                  <option value="guard_optional">Garde facultative · repli local (AI-Guard)</option>
                  <option value="guard_required">Garde obligatoire (AI-Guard)</option>
                </select>
              </label>
              <label className="space-field">
                <span>Transport AI-Guard</span>
                <select
                  aria-label="Transport AI-Guard"
                  className="control-input ovpt-select"
                  value={effectiveGuardMode === "broker_only" ? "none" : effectiveGuardTransport}
                  disabled={effectiveGuardMode === "broker_only"}
                  required={requiresExternalGuard}
                  aria-invalid={guardTransportError !== null}
                  onChange={(e) => {
                    setGuardTransportEdit(normalizeGuardTransport(e.currentTarget.value));
                  }}
                >
                  <option value="none">Aucun transport externe</option>
                  <option value="https_tls">HTTPS chiffré (TLS)</option>
                  <option value="https_mtls">HTTPS authentifié mutuellement (mTLS)</option>
                  <option value="http">HTTP local uniquement</option>
                </select>
                {guardTransportError ? (
                  <span role="alert" className="space-subtitle">
                    {guardTransportError}
                  </span>
                ) : null}
              </label>
              <label className="space-field">
                <span>Traitement des approbations AI-Guard</span>
                <select
                  aria-label="Traitement des approbations AI-Guard"
                  className="control-input ovpt-select mono"
                  value={
                    effectiveGuardMode === "broker_only"
                      ? "none_accepted"
                      : effectiveGuardMappingProfile
                  }
                  disabled={effectiveGuardMode === "broker_only"}
                  onChange={(e) => {
                    setGuardMappingEdit(normalizeGuardMappingProfile(e.currentTarget.value));
                  }}
                >
                  <option value="none_accepted">Aucun profil externe</option>
                  <option value="unleash.guard_mapping.approval_v1">Approbation humaine v1</option>
                </select>
              </label>
              <label className="space-field">
                <span>Adresse AI-Guard{requiresExternalGuard ? " (obligatoire)" : ""}</span>
                <input
                  aria-label="Adresse AI-Guard"
                  className="control-input mono"
                  value={effectiveGuardEndpoint}
                  placeholder="https://guard.local:8443 ou http://127.0.0.1:8080"
                  disabled={effectiveGuardMode === "broker_only"}
                  required={requiresExternalGuard}
                  aria-invalid={guardEndpointError !== null}
                  onChange={(e) => {
                    setGuardEndpointEdit(e.currentTarget.value);
                  }}
                />
                {guardEndpointError ? (
                  <span role="alert" className="space-subtitle" data-testid="guard-endpoint-error">
                    {guardEndpointError}
                  </span>
                ) : null}
              </label>
              <div className="space-field">
                <SmartField
                  label="Référence secret AI-Guard"
                  loading={secretRefsRead.state === "loading"}
                  value={effectiveGuardSecretRef}
                  options={
                    secretRefsRead.state === "ready"
                      ? [
                          { value: "", label: "Aucune référence" },
                          ...secretRefs.map((ref) => ({
                            value: ref.refId,
                            label: ref.purpose || ref.namespace,
                            description:
                              ref.status === "active"
                                ? "Actif · utilisable"
                                : `${formatEnumLabel(ref.status)} · indisponible`,
                            keywords: [ref.refId, ref.namespace],
                          })),
                        ]
                      : []
                  }
                  emptyMessage={
                    secretRefsRead.state === "error"
                      ? "Catalogue des références indisponible."
                      : "Aucune référence de secret disponible."
                  }
                  disabled={
                    effectiveGuardMode === "broker_only" || secretRefsRead.state !== "ready"
                  }
                  onValueChange={setGuardSecretRefEdit}
                />
                {secretRefsRead.state === "loading" ? (
                  <span
                    role="status"
                    className="space-muted"
                    data-testid="guard-secret-refs-loading"
                  >
                    Chargement des références de secrets…
                  </span>
                ) : secretRefsRead.state === "error" ? (
                  <div
                    role="alert"
                    className="space-error-box space-mt-1"
                    data-testid="guard-secret-refs-error"
                  >
                    <span>Impossible de charger les références de secrets.</span>
                    <Button
                      className="control-button"
                      onPress={() => {
                        setSecretsAttempt((n) => n + 1);
                      }}
                    >
                      Réessayer les références
                    </Button>
                  </div>
                ) : secretRefs.length === 0 ? (
                  <span className="space-muted" data-testid="guard-secret-refs-empty">
                    Aucune référence de secret enregistrée pour cet utilisateur.
                  </span>
                ) : null}
              </div>
              {effectiveGuardMode === "guard_optional" ? (
                <SmartField
                  label="Politique de repli AI-Guard"
                  value={effectiveGuardFallback}
                  options={[
                    {
                      value: LOCAL_FALLBACK_POLICY,
                      label: "Repli local préautorisé",
                      keywords: [LOCAL_FALLBACK_POLICY],
                    },
                  ]}
                  placeholder="Choisir le repli"
                  onValueChange={setGuardFallbackEdit}
                />
              ) : null}
              <label className="space-field">
                <span>Motif configuration AI-Guard</span>
                <input
                  aria-label="Motif configuration AI-Guard"
                  className="control-input"
                  value={guardConfigReason}
                  onChange={(e) => {
                    setGuardConfigReason(e.currentTarget.value);
                  }}
                />
              </label>
            </div>
            <details className="local-disclosure space-mt-2">
              <summary>Délais et cache AI-Guard</summary>
              <div className="space-form-grid space-mt-1">
                <label className="space-field">
                  <span>Délai d’évaluation (ms, 100 à 60 000)</span>
                  <input
                    type="number"
                    min={100}
                    max={60000}
                    className="control-input mono"
                    value={effectiveEvaluateTimeoutText}
                    aria-invalid={parsedEvaluateTimeoutMs === null}
                    onChange={(e) => {
                      setGuardEvaluateTimeoutEdit(e.currentTarget.value);
                    }}
                  />
                </label>
                <label className="space-field">
                  <span>Intervalle de santé (s, 5 à 3 600)</span>
                  <input
                    type="number"
                    min={5}
                    max={3600}
                    className="control-input mono"
                    value={effectiveHealthIntervalText}
                    aria-invalid={parsedHealthCheckIntervalS === null}
                    onChange={(e) => {
                      setGuardHealthIntervalEdit(e.currentTarget.value);
                    }}
                  />
                </label>
                <label className="space-field">
                  <span>Durée du cache de décision (s, 0 à 3 600)</span>
                  <input
                    type="number"
                    min={0}
                    max={3600}
                    className="control-input mono"
                    value={effectiveCacheMaxAgeText}
                    aria-invalid={parsedDecisionCacheMaxAgeS === null}
                    onChange={(e) => {
                      setGuardCacheMaxAgeEdit(e.currentTarget.value);
                    }}
                  />
                </label>
              </div>
              {!guardTimeoutsValid ? (
                <p role="alert" className="space-subtitle space-mt-1">
                  Vérifiez les bornes des délais (évaluation : 100–60 000 ms, santé : 5–3 600 s,
                  cache : 0–3 600 s).
                </p>
              ) : null}
            </details>
            <div className="space-actions space-mt-2">
              <Button
                className="control-button"
                isDisabled={!canSubmitGuardConfig}
                onPress={() => {
                  if (
                    !canSubmitGuardConfig ||
                    !authorityGeneration ||
                    !isValidUuid(authorityGeneration) ||
                    parsedEvaluateTimeoutMs === null ||
                    parsedHealthCheckIntervalS === null ||
                    parsedDecisionCacheMaxAgeS === null
                  ) {
                    return;
                  }
                  const isBrokerOnly = effectiveGuardMode === "broker_only";
                  void cmd.submit("ConfigureGuard", {
                    projectId: null,
                    aggregateId: authorityGeneration,
                    expectedRevision: loadedGuardCfg?.revision ?? 0,
                    payload: {
                      config: {
                        config_id: "default",
                        guard_mode: effectiveGuardMode,
                        endpoint:
                          isBrokerOnly || guardEndpointTrimmed.length === 0
                            ? null
                            : guardEndpointTrimmed,
                        transport: isBrokerOnly ? "none" : effectiveGuardTransport,
                        secret_ref_id:
                          isBrokerOnly || effectiveGuardSecretRef.trim().length === 0
                            ? null
                            : effectiveGuardSecretRef.trim(),
                        evaluate_timeout_ms: parsedEvaluateTimeoutMs,
                        health_check_interval_s: parsedHealthCheckIntervalS,
                        decision_cache_max_age_s: parsedDecisionCacheMaxAgeS,
                        fallback_policy_ref:
                          effectiveGuardMode === "guard_optional" &&
                          effectiveGuardFallback.trim().length > 0
                            ? effectiveGuardFallback.trim()
                            : null,
                        guard_mapping_profile: isBrokerOnly
                          ? "none_accepted"
                          : effectiveGuardMappingProfile,
                        reason: guardConfigReason.trim(),
                      },
                    },
                  });
                }}
              >
                Enregistrer la configuration de garde
              </Button>
              {effectiveGuardMode === "guard_optional" &&
              effectiveGuardFallback !== LOCAL_FALLBACK_POLICY ? (
                <AiLogicAssistButton
                  transport={transport}
                  projectId={activeProject}
                  domain="guard"
                  errorSummary="Le mode garde facultative nécessite une politique de repli local préautorisée."
                  currentValue={`mode=${effectiveGuardMode}, fallback=${effectiveGuardFallback || "aucun"}`}
                  compact
                  onApplyProposal={() => {
                    setGuardFallbackEdit(LOCAL_FALLBACK_POLICY);
                  }}
                />
              ) : null}
            </div>
            {!canSubmitGuardConfig && !submittingCmd ? (
              <p className="space-muted">
                {readOnlySession
                  ? "Configuration verrouillée en session lecture seule."
                  : guardTransportError
                    ? guardTransportError
                    : guardEndpointError
                      ? guardEndpointError
                      : !guardTimeoutsValid
                        ? "Corrigez les délais hors bornes avant d’enregistrer."
                        : !guardConfigReason.trim()
                          ? "Renseignez un motif pour enregistrer la configuration."
                          : effectiveGuardMode === "guard_optional" &&
                              effectiveGuardFallback !== LOCAL_FALLBACK_POLICY
                            ? "Choisissez la politique de repli local préautorisée pour ce mode."
                            : "Attendez la lecture complète de la politique active."}
              </p>
            ) : null}
          </details>
        </>
      )}

      <StructuredDetailModal
        isOpen={inspectGuardOpen}
        onClose={() => {
          setInspectGuardOpen(false);
        }}
        title="Détail de la garde de sécurité"
        subtitle="État temps réel des protections, de l’isolation et des validations humaines."
        badges={[
          {
            label:
              guardRead.state === "ready"
                ? formatGuardModeFrench(guardRead.data.guardMode)
                : guardRead.state === "error"
                  ? "Garde indisponible"
                  : "Lecture en cours",
            tone:
              guardRead.state === "ready"
                ? "info"
                : guardRead.state === "error"
                  ? "danger"
                  : "default",
          },
          {
            label:
              recoveryApprovalsRead.state === "ready"
                ? approvalsTruncationWarning
                  ? approvals.length > 0
                    ? `${String(approvals.length)} validations dans la tranche consultée (rapport tronqué)`
                    : "Aucune validation dans la tranche consultée (rapport tronqué)"
                  : approvals.length > 0
                    ? `${String(approvals.length)} validations en attente`
                    : "Aucune validation en attente"
                : recoveryApprovalsRead.state === "error"
                  ? "File d’approbations indisponible"
                  : "Lecture des validations…",
            tone:
              recoveryApprovalsRead.state === "ready"
                ? approvals.length > 0 || approvalsTruncationWarning
                  ? "attention"
                  : "success"
                : recoveryApprovalsRead.state === "error"
                  ? "danger"
                  : "default",
          },
        ]}
        fields={[
          {
            label: "Mode de garde",
            value:
              guardRead.state === "ready"
                ? formatGuardModeFrench(guardRead.data.guardMode)
                : guardRead.state === "error"
                  ? "Lecture en échec"
                  : "Lecture en cours…",
          },
          {
            label: "Santé",
            value:
              guardRead.state === "ready"
                ? formatEnumLabel(guardRead.data.healthStatus)
                : guardRead.state === "error"
                  ? "Lecture en échec"
                  : "Lecture en cours…",
          },
          {
            label: "Isolation active",
            value:
              policyRead.state === "ready"
                ? policySummary?.effectiveIsolationMode === "strict"
                  ? "Strict · confinement système"
                  : policySummary?.effectiveIsolationMode === "standard"
                    ? "Standard"
                    : "Non renseigné"
                : policyRead.state === "error"
                  ? "Lecture en échec"
                  : "Lecture en cours…",
          },
          {
            label: "Suspensions actives",
            value:
              policyRead.state === "ready" && policySummary
                ? policySummary.activeSuspensionsCount
                : policyRead.state === "error"
                  ? "Lecture en échec"
                  : "Lecture en cours…",
          },
          {
            label: "Révocations actives",
            value:
              policyRead.state === "ready" && policySummary
                ? policySummary.activeRevocationsCount
                : policyRead.state === "error"
                  ? "Lecture en échec"
                  : "Lecture en cours…",
          },
        ]}
        rawData={{
          guard: guardRead.state === "ready" ? guardRead.data : { read_state: guardRead.state },
          policy: policyRead.state === "ready" ? policySummary : { read_state: policyRead.state },
          pendingApprovalsCount: recoveryApprovalsRead.state === "ready" ? approvals.length : null,
          pendingApprovalsReadState: recoveryApprovalsRead.state,
        }}
      />

      {!isEnterpriseMode ? (
        <details
          className="space-subcard local-disclosure space-mt-3"
          open={suspendOpen}
          onToggle={(event) => {
            const isOpen = event.currentTarget.open;
            setSuspendOpen(isOpen);
            if (!isOpen) {
              setConfirmSuspendOpen(false);
            }
          }}
        >
          <summary>Suspension d’un sujet</summary>
          {readOnlySession ? (
            <p
              className="space-warning-box space-mt-1"
              role="status"
              data-testid="suspend-readonly-notice"
            >
              Mode consultation (lecture seule) : la suspension de sujets est désactivée pour cette
              session.
            </p>
          ) : null}
          <p className="space-muted space-mt-1" data-testid="suspend-global-scope-notice">
            <strong>Portée globale (tous les projets) :</strong> la suspension bloque le sujet dans
            l’ensemble des projets de cette instance, indépendamment du projet sélectionné.
          </p>
          <div className="space-form-grid space-mt-2">
            <label className="space-field">
              <span>Type de sujet</span>
              <select
                aria-label="Type de sujet à suspendre"
                className="control-input ovpt-select"
                value={subjectKind}
                disabled={readOnlySession || submittingCmd}
                onChange={(event) => {
                  const v = event.currentTarget.value;
                  if (
                    v === "agent" ||
                    v === "actor" ||
                    v === "provider_account" ||
                    v === "connector_account" ||
                    v === "skill" ||
                    v === "automation" ||
                    v === "client" ||
                    v === "workflow"
                  ) {
                    setSubjectKind(v);
                    setSubjectId("");
                    setConfirmSuspendOpen(false);
                  }
                }}
              >
                <option value="agent">Agent</option>
                <option value="actor">Acteur</option>
                <option value="provider_account">Compte fournisseur IA</option>
                <option value="connector_account">Compte connecteur</option>
                <option value="skill">Compétence</option>
                <option value="automation">Automatisation</option>
                <option value="client">Client</option>
                <option value="workflow">Workflow</option>
              </select>
            </label>
            <SmartField
              label="Rechercher un sujet par nom"
              loading={subjectDirectoryRead.state === "loading"}
              value={resolvedSubject ? resolvedSubject.id : ""}
              options={subjectOptions.map((entry) => ({
                value: entry.id,
                label: entry.label,
                description: entry.description,
                keywords: [entry.id, entry.label],
              }))}
              emptyMessage={
                subjectDirectoryRead.state === "error"
                  ? "Catalogue de sujets indisponible : saisissez l’UUID ci-dessous."
                  : `Aucun sujet « ${SUBJECT_KIND_LABELS[subjectKind]} » trouvé.`
              }
              placeholder={`Rechercher (${SUBJECT_KIND_LABELS[subjectKind]})…`}
              disabled={readOnlySession || submittingCmd}
              onValueChange={(nextId) => {
                if (nextId) {
                  setSubjectId(nextId);
                  setConfirmSuspendOpen(false);
                }
              }}
            />
            <label className="space-field">
              <span>
                {UUID_ONLY_SUBJECT_KINDS.has(subjectKind)
                  ? "Identifiant UUID du sujet"
                  : "Identifiant du sujet"}
              </span>
              <input
                aria-label="Identifiant du sujet"
                className="control-input mono"
                value={subjectId}
                disabled={readOnlySession || submittingCmd}
                placeholder={subjectIdPlaceholder(subjectKind)}
                onChange={(event) => {
                  setSubjectId(event.currentTarget.value);
                  setConfirmSuspendOpen(false);
                }}
              />
            </label>
            <label className="space-field">
              <span>Motif de suspension</span>
              <input
                aria-label="Motif de suspension"
                className="control-input"
                value={suspendReason}
                disabled={readOnlySession || submittingCmd}
                onChange={(event) => {
                  setSuspendReason(event.currentTarget.value);
                }}
              />
            </label>
          </div>
          {resolvedSubject ? (
            <p className="space-subtitle space-mt-1" data-testid="suspend-resolved-target">
              Cible identifiée : <strong>{resolvedSubject.label}</strong> (
              {SUBJECT_KIND_LABELS[subjectKind]})
            </p>
          ) : null}
          <Button
            className="control-button space-mt-2"
            isPending={pendingOperation === "SuspendSubject"}
            isDisabled={
              readOnlySession || submittingCmd || !subjectIdValid || !suspendReason.trim()
            }
            onPress={() => {
              if (readOnlySession || submittingCmd || !subjectIdValid || !suspendReason.trim()) {
                return;
              }
              setConfirmSuspendOpen(true);
            }}
          >
            Suspendre le sujet (portée globale)
          </Button>
          <InlineConfirmDialog
            open={confirmSuspendOpen && !readOnlySession && subjectIdValid}
            title="Confirmer la suspension globale ?"
            description={`Type : ${SUBJECT_KIND_LABELS[subjectKind]} · Cible : ${
              resolvedSubject
                ? `« ${resolvedSubject.label} » (${subjectId.trim()})`
                : subjectId.trim()
            } · Portée : globale (tous les projets de l’instance) · Motif : ${suspendReason.trim()}.`}
            confirmLabel="Confirmer la suspension globale"
            isPending={pendingOperation === "SuspendSubject"}
            testId="guard-suspend-confirm-dialog"
            onConfirm={() => {
              setConfirmSuspendOpen(false);
              const trimmedSubjectId = subjectId.trim();
              if (readOnlySession || submittingCmd || !subjectIdValid || !suspendReason.trim()) {
                return;
              }
              // AUD-P5-UNLEASH-009 + R2-V1-AUI-0968 : transmettre `subject_kind` obligatoire + `expectedRevision: 0`
              // et un aggregateId UUID même lorsque `subject_id` est un identifiant canonique non-UUID.
              void cmd.submit("SuspendSubject", {
                projectId: null,
                aggregateId: isValidUuid(trimmedSubjectId) ? trimmedSubjectId : newUuid(),
                expectedRevision: 0,
                payload: {
                  subject_kind: subjectKind,
                  subject_id: trimmedSubjectId,
                  scope_kind: "global",
                  scope_id: "global",
                  reason: suspendReason.trim(),
                },
              });
            }}
            onCancel={() => {
              setConfirmSuspendOpen(false);
            }}
          />
          {!readOnlySession && (!subjectIdValid || !suspendReason.trim()) ? (
            <p className="space-muted">
              {!subjectIdValid
                ? UUID_ONLY_SUBJECT_KINDS.has(subjectKind)
                  ? "Saisissez ou sélectionnez un identifiant UUID valide pour activer la suspension."
                  : "Saisissez ou sélectionnez un identifiant valide pour activer la suspension."
                : "Renseignez un motif de suspension."}
            </p>
          ) : null}
        </details>
      ) : null}

      <CommandFeedbackBox
        state={cmd.state}
        testId="settings-command-feedback"
        onRetryPreserved={() => {
          void cmd.retryPreserved();
        }}
        onInspectReceipt={() => {
          void cmd.inspectReceipt();
        }}
      />
    </section>
  );
}
