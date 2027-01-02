// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { ExternalLink, ShieldCheck } from "lucide-react";
import { formatLocalizedLocaleString } from "../../i18n/formatters";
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
import { isWorkspaceScopedMultiTenant, useRuntimeContext } from "../../ipc/runtimeContext";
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
import { t, useI18n, createLocalizedMap } from "../../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../../components/ui/UiDisclosure";
import { UiSelect } from "../../components/ui/UiSelect";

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
      return t("ui.spaces.settings.GuardSettings.identifiant_du_sujet_3ae0a7");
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
  get provider_account() {
    return t("ui.spaces.settings.GuardSettings.compte_fournisseur_ia_c31d3d");
  },
  get connector_account() {
    return t("ui.spaces.KnowledgeSpace.compte_connecteur_2bed56");
  },
  get skill() {
    return t("ui.spaces.ChatSpace.competence_af548e");
  },
  get automation() {
    return t("ui.spaces.reportPresentation.automatisation_598357");
  },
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

const GUARD_MODE_FRENCH_LABELS = createLocalizedMap<string>([
  ["broker_only", "ui.spaces.settings.GuardSettings.courtier_local_seul_55825c"],
  ["guard_optional", "ui.spaces.settings.GuardSettings.garde_facultative_ai_guard_a_a1cf17"],
  ["guard_required", "ui.spaces.settings.GuardSettings.garde_obligatoire_ai_guard_3037bf"],
  ["required_fail_closed", "ui.spaces.settings.GuardSettings.garde_obligatoire_ai_guard_f_02e568"],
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
        ? t("ui.spaces.settings.GuardSettings.rapport_de_reprise_tronque_s_58414f")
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
    scopePart ? t("ui.spaces.settings.GuardSettings.perimetre_p0_8b17c2", { p0: scopePart }) : null,
    item.runId
      ? t("ui.spaces.settings.GuardSettings.execution_p0_0c2d63", { p0: item.runId.slice(-8) })
      : null,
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
    throw new Error(t("ui.spaces.settings.GuardSettings.lecture_du_catalogue_de_suje_75d81a"));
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
  useI18n();
  const runtime = useRuntimeContext();
  const { dataWorkspaceScope, persistentWorkspace, remoteSession } = runtime;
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
  const [suspendReason, setSuspendReason] = useState(
    t("ui.spaces.settings.GuardSettings.suspension_preventive_69f7a7"),
  );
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
    t("ui.spaces.settings.GuardSettings.configuration_ai_guard_depui_524f42"),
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

  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const guardRead = useIpcRead(
    transport,
    "ReadGuardHealth",
    workspaceScoped ? null : emptyReq,
    decodeGuardHealth,
    attempt,
  );
  const policyRead = useIpcRead(
    transport,
    "ReadPolicySummary",
    workspaceScoped ? null : policyReq,
    decodePolicySummary,
    attempt,
  );
  const recoveryApprovalsRead = useIpcRead(
    transport,
    "InspectRecovery",
    workspaceScoped ? null : emptyReq,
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
        if (conflictedId && !workspaceScoped) {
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
      ? t("ui.spaces.settings.GuardSettings.choisissez_un_transport_rese_41dcf1")
      : null;
  const guardEndpointError = !requiresExternalGuard
    ? null
    : guardEndpointTrimmed.length === 0
      ? t("ui.spaces.settings.GuardSettings.l_adresse_ai_guard_est_oblig_69373a")
      : guardEndpointTrimmed.length > MAX_GUARD_ENDPOINT_LEN
        ? t("ui.spaces.settings.GuardSettings.l_adresse_ai_guard_ne_doit_p_c92f2e")
        : (effectiveGuardTransport === "https_tls" || effectiveGuardTransport === "https_mtls") &&
            !guardEndpointTrimmed.startsWith("https://")
          ? t("ui.spaces.settings.GuardSettings.les_transports_https_exigent_c4b477")
          : effectiveGuardTransport === "http" && !guardEndpointTrimmed.startsWith("http://")
            ? t("ui.spaces.settings.GuardSettings.le_transport_http_local_exig_f9a475")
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
      if (workspaceScoped) {
        return activeProject
          ? { project_id: activeProject, payload: { limit: 50, after_profile_id: null } }
          : null;
      }
      return { project_id: null, payload: { limit: 50, after_profile_id: null } };
    }
    if (subjectKind === "connector_account") {
      return workspaceScoped ? null : { project_id: null, payload: {} };
    }
    if (subjectKind === "actor" || subjectKind === "client") {
      return { project_id: null, payload: { page_size: 50 } };
    }
    if (!activeProject) {
      return null;
    }
    return { project_id: activeProject, payload: {} };
  }, [activeProject, isEnterpriseMode, subjectKind, suspendOpen, workspaceScoped]);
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
    if (!projectId) return t("ui.spaces.AgentDelegationForm.portee_globale_5a40c5");
    const match = projectsDir.projects.find((p) => p.id === projectId);
    if (match) return match.name;
    return projectsDir.projectsRead.state === "loading"
      ? t("ui.spaces.settings.GuardSettings.resolution_du_projet_389b11")
      : t("ui.spaces.settings.GuardSettings.nom_du_projet_indisponible_462355");
  };

  const resolveItemWorkspaceBadge = (
    item: PendingApprovalItem,
  ): { readonly label: string; readonly tooltip: string } | null => {
    if (item.workspaceLabel || item.workspaceSlug) {
      const label = formatReadableWorkspaceLabel(item.workspaceLabel, item.workspaceSlug);
      return {
        label,
        tooltip: item.workspaceSlug
          ? t("ui.spaces.settings.GuardSettings.provenance_de_la_demande_p0__35e8ce", {
              p0: label,
              p1: item.workspaceSlug,
            })
          : t("ui.spaces.settings.GuardSettings.provenance_de_la_demande_p0_5fc9fe", { p0: label }),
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
      ? t("ui.spaces.settings.GuardSettings.portee_globale_tous_les_proj_945299")
      : activeProject
        ? t("ui.spaces.settings.GuardSettings.projet_p0_5f6752", {
            p0: resolveProjectTargetLabel(activeProject),
          })
        : t("ui.spaces.settings.GuardSettings.portee_globale_aucun_projet__9187da");
  const examinedWorkspaceBadge = examinedApproval
    ? resolveItemWorkspaceBadge(examinedApproval)
    : null;

  if (workspaceScoped) {
    return (
      <section
        className="panel-card space-panel"
        aria-label={t("ui.spaces.settings.GuardSettings.politiques_ai_guard_et_isola_16bb66")}
      >
        <div className="panel-header">
          <div>
            <h3 className="panel-title">{t("workspaceScope.guardIsolated")}</h3>
          </div>
        </div>
        <div className="ui-wizard-info-box" role="note" data-testid="guard-workspace-scope-notice">
          {t("workspaceScope.instanceAdminUnavailable")}
        </div>
      </section>
    );
  }

  return (
    <section
      className="panel-card space-panel"
      aria-label={t("ui.spaces.settings.GuardSettings.politiques_ai_guard_et_isola_16bb66")}
    >
      <div className="panel-header">
        <div>
          <h3 className="panel-title">Protections</h3>
        </div>
        <Button
          className="control-button"
          onPress={refresh}
          data-testid="guard-settings-btn-actualiser-les-protections"
        >
          {t("ui.spaces.settings.GuardSettings.actualiser_les_protections_1846bd")}{" "}
        </Button>
      </div>

      <section
        className="space-subcard guard-approvals"
        aria-label={t("ui.spaces.settings.GuardSettings.file_d_approbations_874816")}
      >
        <h4>{t("ui.spaces.settings.GuardSettings.file_d_approbations_874816")}</h4>
        {approvalResolutionNotice ? (
          <div
            className="space-warning-box space-mb-2"
            role="status"
            data-testid="approval-concurrent-notice"
          >
            <span>{approvalResolutionNotice}</span>
            <Button
              className="control-button"
              onPress={refresh}
              data-testid="guard-settings-btn-relire-la-file"
            >
              {t("ui.spaces.settings.GuardSettings.relire_la_file_7b86b5")}{" "}
            </Button>
          </div>
        ) : null}
        {projectsDir.projectsRead.state === "error" ? (
          <div
            className="space-warning-box space-mb-2"
            role="status"
            data-testid="guard-settings-alert-item-l1053"
          >
            <span>
              {t("ui.spaces.settings.GuardSettings.catalogue_des_projets_indisp_ce71e8")}{" "}
            </span>
            <Button
              className="control-button"
              onPress={refresh}
              data-testid="guard-settings-btn-reessayer-la-resolution-des"
            >
              {t("ui.spaces.settings.GuardSettings.reessayer_la_resolution_des__eb0734")}{" "}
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
              {t("ui.spaces.settings.GuardSettings.rapport_de_reprise_partiel_92ebf0")}{" "}
              {approvalsTruncationWarning}{" "}
              {t("ui.spaces.settings.GuardSettings.les_compteurs_ci_dessous_cou_2f2969")}{" "}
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
              {t("ui.spaces.settings.GuardSettings.la_demande_ciblee_54884b")}
              <span className="mono">{missingTargetApprovalId}</span>
              {t("ui.spaces.settings.GuardSettings.ne_figure_plus_dans_la_file__e5c29c")}{" "}
            </span>
            <Button
              className="control-button"
              onPress={() => {
                setExaminedApprovalId(null);
                setApprovalReason("");
              }}
              data-testid="guard-settings-btn-revenir-a-la-file"
            >
              {t("ui.spaces.settings.GuardSettings.revenir_a_la_file_1bff09")}{" "}
            </Button>
          </div>
        ) : null}
        <QueryStateView
          reading={recoveryApprovalsRead}
          emptyCheck={(page) => page.items.length === 0}
          emptyLabel={
            approvalsTruncationWarning
              ? t("ui.spaces.settings.GuardSettings.aucune_demande_d_approbation_5b016a")
              : t("ui.spaces.settings.GuardSettings.aucune_action_en_attente_d_a_a07bb3")
          }
          onRetry={refresh}
          testId="guard-settings-query-item-l1097"
        >
          {(page) => (
            <ul className="space-list">
              {page.items.map((item) => {
                const targetLabel = resolveProjectTargetLabel(item.projectId);
                const requestedAtLabel = item.requestedAtMs
                  ? formatLocalizedLocaleString(new Date(item.requestedAtMs))
                  : null;
                const expiresAtLabel = item.expiresAtMs
                  ? formatLocalizedLocaleString(new Date(item.expiresAtMs))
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
                          <span
                            className="badge"
                            data-testid="guard-settings-badge-espace-de-travail"
                          >
                            {t("ui.spaces.settings.GuardSettings.espace_de_travail_7e18c9")}{" "}
                            {workspaceBadge.label}
                          </span>
                        </p>
                      ) : null}
                      {expiresAtLabel ? (
                        <p className="space-subtitle">
                          {t("ui.spaces.settings.GuardSettings.echeance_f9a77f")}{" "}
                          {item.expiresAtMs ? (
                            <HumanTime value={item.expiresAtMs} />
                          ) : (
                            expiresAtLabel
                          )}
                        </p>
                      ) : null}
                      {!isExamined ? (
                        <TechnicalDetails
                          title={t("topbar.technicalDetails")}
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
                      data-testid="guard-settings-btn-hide"
                    >
                      {isExamined ? t("auth.hide") : t("ui.spaces.OverviewSignals.examiner_541a2e")}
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
            aria-label={t("ui.spaces.settings.GuardSettings.examen_de_la_demande_d_appro_743c95")}
            className="space-receipt-card space-mt-2"
            data-testid="approval-examine-panel"
          >
            <div className="panel-header">
              <strong>
                {t("ui.spaces.settings.GuardSettings.examen_detaille_de_l_action_14f93d")}
              </strong>
              <Button
                className="control-button"
                onPress={() => {
                  setExaminedApprovalId(null);
                  setApprovalReason("");
                }}
                data-testid="guard-settings-btn-fermer-l-examen"
              >
                {t("ui.spaces.settings.GuardSettings.fermer_l_examen_cbbe37")}{" "}
              </Button>
            </div>
            <dl className="space-kv-list">
              <div>
                <dt>{t("ui.spaces.ChatSpace.demande_8a42d9")}</dt>
                <dd>
                  {formatApprovalReason(examinedApproval.reason, examinedApproval.commandSummary)}
                </dd>
              </div>
              <div>
                <dt>{t("ui.spaces.settings.GuardSettings.operation_demandee_73c8f8")}</dt>
                <dd className="mono" data-testid="approval-examine-operation">
                  {examinedOperationSummary}
                </dd>
              </div>
              <div>
                <dt>{t("ui.spaces.settings.GuardSettings.perimetre_b5d08e")}</dt>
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
                  <dt>{t("ui.spaces.settings.GuardSettings.demandee_le_c52dbe")}</dt>
                  <dd>
                    <HumanTime value={examinedRequestedAtMs} />
                  </dd>
                </div>
              ) : null}
              {examinedLastActivityAtMs !== null &&
              examinedLastActivityAtMs !== examinedRequestedAtMs ? (
                <div data-testid="approval-examine-last-activity">
                  <dt>{t("ui.spaces.settings.GuardSettings.derniere_activite_8f1369")}</dt>
                  <dd>
                    <HumanTime value={examinedLastActivityAtMs} />
                  </dd>
                </div>
              ) : null}
              <div>
                <dt>{t("ui.spaces.settings.GuardSettings.echeance_f9a77f")}</dt>
                <dd>
                  {examinedExpiresAtMs !== null ? (
                    <HumanTime value={examinedExpiresAtMs} />
                  ) : approvalEventsRead.state === "loading" ? (
                    t("ui.spaces.settings.GuardSettings.lecture_de_l_echeance_45f823")
                  ) : (
                    t("ui.spaces.settings.GuardSettings.echeance_non_renseignee_f6ebcd")
                  )}
                </dd>
              </div>
              {examinedWorkspaceBadge ? (
                <div
                  data-testid="approval-examine-workspace"
                  title={examinedWorkspaceBadge.tooltip}
                >
                  <dt>{t("ui.spaces.KnowledgeSpace.espace_de_travail_24aa02")}</dt>
                  <dd>
                    <span className="badge" data-testid="guard-settings-badge-item-l1292">
                      {examinedWorkspaceBadge.label}
                    </span>
                  </dd>
                </div>
              ) : null}
            </dl>
            <TechnicalDetails
              title={t("topbar.technicalDetails")}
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
              <span>
                {t("ui.spaces.settings.GuardSettings.motif_decision_approbation_o_c6d0c0")}
              </span>
              <input
                className="control-input"
                value={approvalReason}
                placeholder={t(
                  "ui.spaces.settings.GuardSettings.saisissez_le_motif_explicite_59df0c",
                )}
                onChange={(e) => {
                  setApprovalReason(e.currentTarget.value);
                }}
                data-testid="guard-settings-input-item-l1320"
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
                data-testid="guard-settings-btn-approuver"
              >
                {t("ui.spaces.settings.GuardSettings.approuver_3033e7")}{" "}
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
                data-testid="guard-settings-btn-refuser"
              >
                {t("ui.spaces.settings.GuardSettings.refuser_628971")}{" "}
              </Button>
            </div>
          </div>
        ) : null}
      </section>

      <div className="space-grid space-mt-3">
        <section
          className="space-subcard"
          aria-label={t("ui.spaces.settings.GuardSettings.sante_de_la_garde_de_securit_396f89")}
        >
          <div className="panel-header">
            <h4>{t("ui.components.ui.GlobalHealthPill.garde_de_securite_794648")}</h4>
            <Button
              className="control-button"
              data-testid="structured-detail-open-guard"
              onPress={() => {
                setInspectGuardOpen(true);
              }}
            >
              {t("ui.spaces.settings.GuardSettings.inspecter_ed436a")}{" "}
            </Button>
          </div>
          <QueryStateView
            reading={guardRead}
            emptyCheck={() => false}
            emptyLabel={t("ui.spaces.settings.GuardSettings.aucune_configuration_de_gard_966047")}
            onRetry={refresh}
            testId="guard-settings-query-item-l1398"
          >
            {(guard) => (
              <>
                <dl className="space-kv-list">
                  <div>
                    <dt>{t("ui.components.HomeConnectionNotice.mode_a7b93d")}</dt>
                    <dd>{formatGuardModeFrench(guard.guardMode)}</dd>
                  </div>
                  {guard.guardMode !== "broker_only" ? (
                    <div>
                      <dt>{t("ui.spaces.settings.GuardSettings.sante_du_service_742be7")}</dt>
                      <dd>
                        <span
                          className={
                            guard.healthStatus === "healthy"
                              ? "badge badge-success"
                              : "badge badge-attention"
                          }
                          data-testid="guard-settings-badge-item-l1415"
                        >
                          {formatEnumLabel(guard.healthStatus)}
                        </span>
                      </dd>
                    </div>
                  ) : null}
                </dl>
                <UiDisclosure className="local-disclosure">
                  <UiDisclosureSummary data-testid="guard-settings-disclosure-details-techniques-de-la-gar">
                    {t("ui.spaces.settings.GuardSettings.details_techniques_de_la_gar_812afb")}
                  </UiDisclosureSummary>
                  <dl className="space-kv-list">
                    <div>
                      <dt>{t("ui.spaces.settings.GuardSettings.profil_669fe2")}</dt>
                      <dd>{formatEnumLabel(guard.mappingProfile)}</dd>
                    </div>
                    <div>
                      <dt>{t("ui.spaces.settings.GuardSettings.capacites_429c5f")}</dt>
                      <dd className="mono">{guard.capabilities.join(", ") || "Aucune"}</dd>
                    </div>
                  </dl>
                </UiDisclosure>
              </>
            )}
          </QueryStateView>
        </section>

        <section
          className="space-subcard"
          aria-label={t("ui.spaces.settings.GuardSettings.mode_d_isolation_926dab")}
        >
          <h4>{t("ui.spaces.settings.GuardSettings.isolation_616318")}</h4>
          <QueryStateView
            reading={policyRead}
            emptyCheck={() => false}
            emptyLabel={t("ui.spaces.settings.GuardSettings.aucune_politique_332717")}
            onRetry={refresh}
            testId="guard-settings-query-item-l1453"
          >
            {(policy) => (
              <dl className="space-kv-list">
                <div data-testid="guard-isolation-scope">
                  <dt>{t("ui.spaces.settings.GuardSettings.portee_des_indicateurs_f76359")}</dt>
                  <dd>{effectivePolicyScopeLabel}</dd>
                </div>
                <div>
                  <dt>{t("ui.spaces.settings.GuardSettings.mode_d_isolation_actif_c872fb")}</dt>
                  <dd>
                    <span
                      className={`badge ${
                        policy.effectiveIsolationMode === "strict"
                          ? "badge-success"
                          : policy.effectiveIsolationMode === "standard"
                            ? "badge-attention"
                            : "badge-unknown"
                      }`}
                      data-testid="guard-settings-badge-standard-code-execute-sans-c"
                    >
                      {policy.effectiveIsolationMode === "strict"
                        ? "Strict · confinement OS"
                        : policy.effectiveIsolationMode === "standard"
                          ? t(
                              "ui.spaces.settings.GuardSettings.standard_code_execute_sans_c_0c7f73",
                            )
                          : t("ui.components.wizards.ProviderSetupWizard.non_renseigne_bc09cb")}
                    </span>
                  </dd>
                </div>
                <div>
                  <dt>
                    {t("ui.spaces.settings.GuardSettings.suspensions_revocations_acti_9d7c18")}
                  </dt>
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
          aria-label={t("ui.spaces.SettingsSpace.gouvernance_ai_guard_4b5804")}
          data-testid="enterprise-guard-summary"
        >
          <div className="ui-remote-card-head">
            <ShieldCheck size={17} strokeWidth={1.85} aria-hidden="true" />
            <strong>
              {t("ui.spaces.settings.GuardSettings.gouvernance_et_isolation_ger_ce0d1a")}
            </strong>
          </div>
          <p className="space-subtitle">
            {t("ui.spaces.settings.GuardSettings.le_transport_mtls_les_regles_324871")}{" "}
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
                <span>
                  {t("ui.spaces.settings.GuardSettings.ouvrir_la_console_ai_guard_f118dc")}
                </span>
                <ExternalLink size={14} strokeWidth={1.85} aria-hidden="true" />
              </a>
            </div>
          ) : null}
        </section>
      ) : (
        <>
          <div className="space-form-grid guard-policy-selectors">
            <SmartField
              label={t("ui.components.wizards.WorkflowCreationWizard.projet_cible_f3bbc8")}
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
              testId="guard-settings-field-projet-cible"
            />
            <label className="space-field">
              <span>{t("ui.spaces.settings.GuardSettings.portee_de_l_isolation_65e918")}</span>
              <UiSelect
                className="control-input ovpt-select"
                value={policyScopeKind}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  if (value === "project" || value === "global") {
                    setPolicyScopeKind(value);
                    setTargetIsolation(null);
                  }
                }}
                data-testid="guard-settings-select-item-l1552"
              >
                <option value="project">
                  {t("ui.spaces.settings.GuardSettings.projet_selectionne_5d5f5e")}
                </option>
                <option value="global">
                  {t("ui.components.AgentGovernanceActions.tous_les_projets_92b88c")}
                </option>
              </UiSelect>
            </label>
            <label className="space-field">
              <span>{t("ui.spaces.settings.GuardSettings.mode_d_isolation_cible_1485b2")}</span>
              <UiSelect
                className="control-input ovpt-select"
                value={targetIsolation}
                onChange={(e) => {
                  const v = e.currentTarget.value;
                  if (policyTarget && (v === "strict" || v === "standard")) {
                    setTargetIsolation({ scope: policyTarget, mode: v });
                  }
                }}
                data-testid="guard-settings-select-item-l1573"
              >
                <option value="strict">
                  {t("ui.spaces.settings.GuardSettings.strict_confinement_os_3300c0")}
                </option>
                <option value="standard">Standard</option>
              </UiSelect>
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
              data-testid="guard-settings-btn-appliquer-le-mode"
            >
              {t("ui.spaces.settings.GuardSettings.appliquer_le_mode_6f64f1")} {targetIsolation}
            </Button>
          </div>
          {!canSubmitPolicy && !submittingCmd ? (
            <p className="space-muted">
              {readOnlySession
                ? t("ui.spaces.settings.BudgetSettings.modification_desactivee_en_s_aec97d")
                : policyScopeKind === "project" && !activeProject
                  ? t("ui.spaces.settings.GuardSettings.selectionnez_un_projet_cible_1e32a1")
                  : t("ui.spaces.settings.GuardSettings.lecture_de_la_politique_acti_fa36a0")}
            </p>
          ) : null}

          <UiDisclosure className="space-subcard local-disclosure space-mt-3">
            <UiDisclosureSummary data-testid="guard-settings-disclosure-configuration-ai-guard">
              {t("ui.spaces.settings.GuardSettings.configuration_ai_guard_97dcb1")}
            </UiDisclosureSummary>
            <div className="space-form-grid">
              <label className="space-field">
                <span>{t("ui.spaces.settings.GuardSettings.mode_ai_guard_ecee51")}</span>
                <UiSelect
                  aria-label={t("ui.spaces.settings.GuardSettings.mode_ai_guard_ecee51")}
                  className="control-input ovpt-select mono"
                  value={effectiveGuardMode}
                  onChange={(e) => {
                    const nextMode = normalizeGuardMode(e.currentTarget.value);
                    setGuardModeEdit(nextMode);
                    if (nextMode !== "broker_only" && effectiveGuardTransport === "none") {
                      setGuardTransportEdit("https_tls");
                    }
                  }}
                  data-testid="guard-settings-select-mode-ai-guard"
                >
                  <option value="broker_only">
                    {t("ui.spaces.settings.GuardSettings.courtier_local_seul_55825c")}
                  </option>
                  <option value="guard_optional">
                    {t("ui.spaces.settings.GuardSettings.garde_facultative_repli_loca_b57ec0")}
                  </option>
                  <option value="guard_required">
                    {t("ui.spaces.settings.GuardSettings.garde_obligatoire_ai_guard_3037bf")}
                  </option>
                </UiSelect>
              </label>
              <label className="space-field">
                <span>{t("ui.spaces.settings.GuardSettings.transport_ai_guard_51d65f")}</span>
                <UiSelect
                  aria-label={t("ui.spaces.settings.GuardSettings.transport_ai_guard_51d65f")}
                  className="control-input ovpt-select"
                  value={effectiveGuardMode === "broker_only" ? "none" : effectiveGuardTransport}
                  disabled={effectiveGuardMode === "broker_only"}
                  required={requiresExternalGuard}
                  aria-invalid={guardTransportError !== null}
                  onChange={(e) => {
                    setGuardTransportEdit(normalizeGuardTransport(e.currentTarget.value));
                  }}
                  data-testid="guard-settings-select-transport-ai-guard"
                >
                  <option value="none">
                    {t("ui.spaces.settings.GuardSettings.aucun_transport_externe_a8e4d7")}
                  </option>
                  <option value="https_tls">
                    {t("ui.spaces.settings.GuardSettings.https_chiffre_tls_5ebb8b")}
                  </option>
                  <option value="https_mtls">
                    {t("ui.spaces.settings.GuardSettings.https_authentifie_mutuelleme_c277e3")}
                  </option>
                  <option value="http">
                    {t("ui.spaces.settings.GuardSettings.http_local_uniquement_8e70cc")}
                  </option>
                </UiSelect>
                {guardTransportError ? (
                  <span
                    role="alert"
                    className="space-subtitle"
                    data-testid="guard-settings-alert-item-l1697"
                  >
                    {guardTransportError}
                  </span>
                ) : null}
              </label>
              <label className="space-field">
                <span>
                  {t("ui.spaces.settings.GuardSettings.traitement_des_approbations__9ebdfc")}
                </span>
                <UiSelect
                  aria-label={t(
                    "ui.spaces.settings.GuardSettings.traitement_des_approbations__9ebdfc",
                  )}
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
                  data-testid="guard-settings-select-traitement-des-approbations"
                >
                  <option value="none_accepted">
                    {t("ui.spaces.settings.GuardSettings.aucun_profil_externe_1d4617")}
                  </option>
                  <option value="unleash.guard_mapping.approval_v1">
                    {t("ui.spaces.settings.GuardSettings.approbation_humaine_v1_0bbaf4")}
                  </option>
                </UiSelect>
              </label>
              <label className="space-field">
                <span>
                  {t("ui.spaces.settings.GuardSettings.adresse_ai_guard_6f3c3b")}
                  {requiresExternalGuard ? " (obligatoire)" : ""}
                </span>
                <input
                  aria-label={t("ui.spaces.settings.GuardSettings.adresse_ai_guard_6f3c3b")}
                  className="control-input mono"
                  value={effectiveGuardEndpoint}
                  placeholder="https://guard.local:8443 ou http://127.0.0.1:8080"
                  disabled={effectiveGuardMode === "broker_only"}
                  required={requiresExternalGuard}
                  aria-invalid={guardEndpointError !== null}
                  onChange={(e) => {
                    setGuardEndpointEdit(e.currentTarget.value);
                  }}
                  data-testid="guard-settings-input-adresse-ai-guard"
                />
                {guardEndpointError ? (
                  <span role="alert" className="space-subtitle" data-testid="guard-endpoint-error">
                    {guardEndpointError}
                  </span>
                ) : null}
              </label>
              <div className="space-field">
                <SmartField
                  label={t("ui.spaces.settings.GuardSettings.reference_secret_ai_guard_4ae2c2")}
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
                      ? t("ui.spaces.settings.GuardSettings.catalogue_des_references_ind_658693")
                      : t("ui.spaces.settings.GuardSettings.aucune_reference_de_secret_d_a350fc")
                  }
                  disabled={
                    effectiveGuardMode === "broker_only" || secretRefsRead.state !== "ready"
                  }
                  onValueChange={setGuardSecretRefEdit}
                  testId="guard-settings-field-item-l1753"
                />
                {secretRefsRead.state === "loading" ? (
                  <span
                    role="status"
                    className="space-muted"
                    data-testid="guard-secret-refs-loading"
                  >
                    {t("ui.spaces.settings.GuardSettings.chargement_des_references_de_d11a0f")}{" "}
                  </span>
                ) : secretRefsRead.state === "error" ? (
                  <div
                    role="alert"
                    className="space-error-box space-mt-1"
                    data-testid="guard-secret-refs-error"
                  >
                    <span>
                      {t("ui.spaces.settings.GuardSettings.impossible_de_charger_les_re_dc2158")}
                    </span>
                    <Button
                      className="control-button"
                      onPress={() => {
                        setSecretsAttempt((n) => n + 1);
                      }}
                      data-testid="guard-settings-btn-reessayer-les-references"
                    >
                      {t("ui.spaces.settings.GuardSettings.reessayer_les_references_7d9bc2")}{" "}
                    </Button>
                  </div>
                ) : secretRefs.length === 0 ? (
                  <span className="space-muted" data-testid="guard-secret-refs-empty">
                    {t("ui.spaces.settings.GuardSettings.aucune_reference_de_secret_e_845ef3")}{" "}
                  </span>
                ) : null}
              </div>
              {effectiveGuardMode === "guard_optional" ? (
                <SmartField
                  label={t("ui.spaces.settings.GuardSettings.politique_de_repli_ai_guard_9c6a6a")}
                  value={effectiveGuardFallback}
                  options={[
                    {
                      value: LOCAL_FALLBACK_POLICY,
                      label: "Repli local préautorisé",
                      keywords: [LOCAL_FALLBACK_POLICY],
                    },
                  ]}
                  placeholder={t("ui.spaces.settings.GuardSettings.choisir_le_repli_03e443")}
                  onValueChange={setGuardFallbackEdit}
                  testId="guard-settings-field-politique-de-repli-ai-guard"
                />
              ) : null}
              <label className="space-field">
                <span>
                  {t("ui.spaces.settings.GuardSettings.motif_configuration_ai_guard_f4a13a")}
                </span>
                <input
                  aria-label={t(
                    "ui.spaces.settings.GuardSettings.motif_configuration_ai_guard_f4a13a",
                  )}
                  className="control-input"
                  value={guardConfigReason}
                  onChange={(e) => {
                    setGuardConfigReason(e.currentTarget.value);
                  }}
                  data-testid="guard-settings-input-motif-configuration-ai-guard"
                />
              </label>
            </div>
            <UiDisclosure className="local-disclosure space-mt-2">
              <UiDisclosureSummary data-testid="guard-settings-disclosure-delais-et-cache-ai-guard">
                {t("ui.spaces.settings.GuardSettings.delais_et_cache_ai_guard_39a171")}
              </UiDisclosureSummary>
              <div className="space-form-grid space-mt-1">
                <label className="space-field">
                  <span>
                    {t("ui.spaces.settings.GuardSettings.delai_d_evaluation_ms_100_a__28ecc0")}
                  </span>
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
                    data-testid="guard-settings-input-item-l1855"
                  />
                </label>
                <label className="space-field">
                  <span>
                    {t("ui.spaces.settings.GuardSettings.intervalle_de_sante_s_5_a_3__3aa44b")}
                  </span>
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
                    data-testid="guard-settings-input-item-l1871"
                  />
                </label>
                <label className="space-field">
                  <span>
                    {t("ui.spaces.settings.GuardSettings.duree_du_cache_de_decision_s_6c86df")}
                  </span>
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
                    data-testid="guard-settings-input-item-l1887"
                  />
                </label>
              </div>
              {!guardTimeoutsValid ? (
                <p
                  role="alert"
                  className="space-subtitle space-mt-1"
                  data-testid="guard-settings-alert-verifiez-les-bornes-des-dela"
                >
                  {t("ui.spaces.settings.GuardSettings.verifiez_les_bornes_des_dela_cd91ba")}{" "}
                </p>
              ) : null}
            </UiDisclosure>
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
                data-testid="guard-settings-btn-enregistrer-la-configuration"
              >
                {t("ui.spaces.settings.GuardSettings.enregistrer_la_configuration_d8b4d6")}{" "}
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
                  ? t("ui.spaces.settings.GuardSettings.configuration_verrouillee_en_3b04e5")
                  : guardTransportError
                    ? guardTransportError
                    : guardEndpointError
                      ? guardEndpointError
                      : !guardTimeoutsValid
                        ? t("ui.spaces.settings.GuardSettings.corrigez_les_delais_hors_bor_6d5368")
                        : !guardConfigReason.trim()
                          ? "Renseignez un motif pour enregistrer la configuration."
                          : effectiveGuardMode === "guard_optional" &&
                              effectiveGuardFallback !== LOCAL_FALLBACK_POLICY
                            ? t(
                                "ui.spaces.settings.GuardSettings.choisissez_la_politique_de_r_f526d2",
                              )
                            : t(
                                "ui.spaces.settings.GuardSettings.attendez_la_lecture_complete_1e3fe9",
                              )}
              </p>
            ) : null}
          </UiDisclosure>
        </>
      )}

      <StructuredDetailModal
        isOpen={inspectGuardOpen}
        onClose={() => {
          setInspectGuardOpen(false);
        }}
        title={t("ui.spaces.settings.GuardSettings.detail_de_la_garde_de_securi_ec2453")}
        subtitle={t("ui.spaces.settings.GuardSettings.etat_temps_reel_des_protecti_d563a9")}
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
        <UiDisclosure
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
          <UiDisclosureSummary data-testid="guard-settings-disclosure-suspension-d-un-sujet">
            {t("ui.spaces.settings.GuardSettings.suspension_d_un_sujet_ae06fb")}
          </UiDisclosureSummary>
          {readOnlySession ? (
            <p
              className="space-warning-box space-mt-1"
              role="status"
              data-testid="suspend-readonly-notice"
            >
              {t("ui.spaces.settings.GuardSettings.mode_consultation_lecture_se_3b59f2")}{" "}
            </p>
          ) : null}
          <p className="space-muted space-mt-1" data-testid="suspend-global-scope-notice">
            <strong>
              {t("ui.spaces.settings.GuardSettings.portee_globale_tous_les_proj_721051")}
            </strong>{" "}
            {t("ui.spaces.settings.GuardSettings.la_suspension_bloque_le_suje_44951f")}{" "}
          </p>
          <div className="space-form-grid space-mt-2">
            <label className="space-field">
              <span>{t("ui.spaces.settings.GuardSettings.type_de_sujet_6984c3")}</span>
              <UiSelect
                aria-label={t("ui.spaces.settings.GuardSettings.type_de_sujet_a_suspendre_e5785d")}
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
                data-testid="guard-settings-select-type-de-sujet-a-suspendre"
              >
                <option value="agent">Agent</option>
                <option value="actor">Acteur</option>
                <option value="provider_account">
                  {t("ui.spaces.settings.GuardSettings.compte_fournisseur_ia_c31d3d")}
                </option>
                <option value="connector_account">
                  {t("ui.spaces.KnowledgeSpace.compte_connecteur_2bed56")}
                </option>
                <option value="skill">{t("ui.spaces.ChatSpace.competence_af548e")}</option>
                <option value="automation">
                  {t("ui.spaces.reportPresentation.automatisation_598357")}
                </option>
                <option value="client">Client</option>
                <option value="workflow">Workflow</option>
              </UiSelect>
            </label>
            <SmartField
              label={t("ui.spaces.settings.GuardSettings.rechercher_un_sujet_par_nom_b8ca86")}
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
                  ? t("ui.spaces.settings.GuardSettings.catalogue_de_sujets_indispon_afac5a")
                  : t("ui.spaces.settings.GuardSettings.aucun_sujet_p0_trouve_474689", {
                      p0: SUBJECT_KIND_LABELS[subjectKind],
                    })
              }
              placeholder={t("ui.spaces.settings.GuardSettings.rechercher_p0_05ffc0", {
                p0: SUBJECT_KIND_LABELS[subjectKind],
              })}
              disabled={readOnlySession || submittingCmd}
              onValueChange={(nextId) => {
                if (nextId) {
                  setSubjectId(nextId);
                  setConfirmSuspendOpen(false);
                }
              }}
              testId="guard-settings-field-rechercher-un-sujet-par-nom"
            />
            <label className="space-field">
              <span>
                {UUID_ONLY_SUBJECT_KINDS.has(subjectKind)
                  ? t("ui.spaces.settings.GuardSettings.identifiant_uuid_du_sujet_fbe09a")
                  : t("ui.spaces.settings.GuardSettings.identifiant_du_sujet_d5a60d")}
              </span>
              <input
                aria-label={t("ui.spaces.settings.GuardSettings.identifiant_du_sujet_d5a60d")}
                className="control-input mono"
                value={subjectId}
                disabled={readOnlySession || submittingCmd}
                placeholder={subjectIdPlaceholder(subjectKind)}
                onChange={(event) => {
                  setSubjectId(event.currentTarget.value);
                  setConfirmSuspendOpen(false);
                }}
                data-testid="guard-settings-input-identifiant-du-sujet"
              />
            </label>
            <label className="space-field">
              <span>{t("ui.spaces.settings.GuardSettings.motif_de_suspension_e818b4")}</span>
              <input
                aria-label={t("ui.spaces.settings.GuardSettings.motif_de_suspension_e818b4")}
                className="control-input"
                value={suspendReason}
                disabled={readOnlySession || submittingCmd}
                onChange={(event) => {
                  setSuspendReason(event.currentTarget.value);
                }}
                data-testid="guard-settings-input-motif-de-suspension"
              />
            </label>
          </div>
          {resolvedSubject ? (
            <p className="space-subtitle space-mt-1" data-testid="suspend-resolved-target">
              {t("ui.spaces.settings.GuardSettings.cible_identifiee_49cea4")}{" "}
              <strong>{resolvedSubject.label}</strong> ({SUBJECT_KIND_LABELS[subjectKind]})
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
            data-testid="guard-settings-btn-suspendre-le-sujet-portee-gl"
          >
            {t("ui.spaces.settings.GuardSettings.suspendre_le_sujet_portee_gl_09c5da")}{" "}
          </Button>
          <InlineConfirmDialog
            open={confirmSuspendOpen && !readOnlySession && subjectIdValid}
            title={t("ui.spaces.settings.GuardSettings.confirmer_la_suspension_glob_ff89ff")}
            description={`Type : ${SUBJECT_KIND_LABELS[subjectKind]} · Cible : ${
              resolvedSubject
                ? `« ${resolvedSubject.label} » (${subjectId.trim()})`
                : subjectId.trim()
            } · Portée : globale (tous les projets de l’instance) · Motif : ${suspendReason.trim()}.`}
            confirmLabel={t("ui.spaces.settings.GuardSettings.confirmer_la_suspension_glob_b59a0c")}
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
                  ? t("ui.spaces.settings.GuardSettings.saisissez_ou_selectionnez_un_53bd3d")
                  : t("ui.spaces.settings.GuardSettings.saisissez_ou_selectionnez_un_fb5b60")
                : "Renseignez un motif de suspension."}
            </p>
          ) : null}
        </UiDisclosure>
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
