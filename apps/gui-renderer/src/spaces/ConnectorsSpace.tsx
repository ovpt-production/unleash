// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { AiGuardBlockCta } from "../components/suite/AiGuardBlockCta";
import { SmartField } from "../components/SmartField";
import { isK8sManagedWorkspace, resolvePersistentWorkspaceInfo } from "../ipc/enterpriseCatalog";
import { isWorkspaceScopedMultiTenant, useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import "./explorationV2.css";
import {
  ConnectorSetup,
  connectorAccountAlias,
  connectorAccountDisplayName,
  connectorProviderLabel,
  scopeLabels as permissionLabels,
  type ConnectorAccount,
} from "./ConnectorSetup";
import {
  CatalogDetails,
  CatalogHeader,
  CatalogMeta,
  CatalogStatus,
  CatalogSteps,
  dateLabel,
} from "./catalogPresentation";
import {
  CommandFeedbackBox,
  ParityOperationDrawer,
  QueryStateView,
  asOptionalRecord,
  asRecord,
  decodeRecordList,
  decodeSecretRefs,
  isValidUuid,
  readNumber,
  readOptionalNumber,
  readOptionalString,
  readString,
  readUrlSearchParam,
  useProjectDirectory,
  useSpaceCommand,
  useUrlSearchParamSync,
} from "./shared";
import { t, useI18n, createLocalizedMap } from "../i18n";

// AUI-0911 : couvrir l'ensemble des états de ConnectorAccountState et AccountConnectionState.
const states: ReadonlyMap<string, string> = createLocalizedMap([
  ["connected", "ui.spaces.ConnectorsSpace.connecte_ce0995"],
  ["active", "ui.components.AgentGovernanceActions.actif_2eb75f"],
  ["user_action_required", "ui.spaces.ConnectorsSpace.autorisation_attendue_763fdb"],
  ["pending", "ui.components.ProviderProfilesPanel.en_attente_523115"],
  ["auth_required", "ui.spaces.ConnectorsSpace.autorisation_a_renouveler_fa6a8a"],
  ["access_unverified", "ui.spaces.ConnectorsSpace.acces_a_verifier_0355dd"],
  ["access_revoked", "ui.components.hierarchyData.acces_revoque_b94d44"],
  ["identity_mismatch", "ui.spaces.ConnectorsSpace.identite_divergente_ec7a25"],
  ["disconnected", "ui.spaces.ConnectorsSpace.deconnecte_3a67fd"],
  ["cancelled", "ui.components.WorkflowRunPanel.annule_34cd87"],
  ["canceled", "ui.components.WorkflowRunPanel.annule_34cd87"],
  ["expired", "ui.spaces.ConnectorsSpace.expire_57dde6"],
  ["failed", "ui.components.WorkflowRunPanel.echec_0ff45f"],
]);

const accountStateGuidance: ReadonlyMap<string, string> = createLocalizedMap([
  ["auth_required", "ui.spaces.ConnectorsSpace.renouvelez_l_autorisation_de_7ebc2e"],
  ["access_revoked", "ui.spaces.ConnectorsSpace.l_acces_a_ete_revoque_par_le_27491f"],
  ["identity_mismatch", "ui.spaces.ConnectorsSpace.l_identite_distante_ne_corre_758594"],
  ["access_unverified", "ui.spaces.ConnectorsSpace.lancez_verifier_la_connexion_9aa4d3"],
  ["disconnected", "ui.spaces.ConnectorsSpace.ce_compte_est_deconnecte_lan_285aea"],
]);

const assignmentStateLabels: ReadonlyMap<string, string> = createLocalizedMap([
  ["active", "ui.components.AgentGovernanceActions.actif_2eb75f"],
  ["removed", "ui.components.InspectorPanel.retire_37523b"],
  ["access_revoked", "ui.components.hierarchyData.acces_revoque_b94d44"],
]);

const permissionLabelsMap: ReadonlyMap<string, string> = new Map(Object.entries(permissionLabels));

const readScopes = new Set([
  "read:metadata",
  "read:content",
  "read_content",
  "https://www.googleapis.com/auth/drive.readonly",
  "drive.readonly",
  "https://www.googleapis.com/auth/drive.metadata.readonly",
  "Files.Read",
  "Files.Read.All",
  "https://www.googleapis.com/auth/drive.file",
  "Files.ReadWrite",
  "Files.ReadWrite.All",
]);
const writeScopes = new Set([
  "write:content",
  "https://www.googleapis.com/auth/drive.file",
  "Files.ReadWrite",
  "Files.ReadWrite.All",
]);

type ConnectorsPage = {
  readonly items: readonly ConnectorAccount[];
  readonly nextCursor: string | null;
};

function decodeConnectors(value: unknown): ConnectorsPage {
  const page = asOptionalRecord(value);
  const items = decodeRecordList(value, ["accounts", "connectors", "items"]).flatMap((record) => {
    const id = readOptionalString(record, "account_id");
    if (!id) return [];
    const rawScopes = Array.isArray(record.consented_scopes)
      ? record.consented_scopes.filter(
          (item): item is string => typeof item === "string" && item.length > 0,
        )
      : [];
    const scope = readOptionalString(record, "scope");
    return [
      {
        id,
        provider: readString(record, "provider", "unknown"),
        status: readString(record, "status", "unknown"),
        clientProfile: readString(record, "client_profile", "unknown"),
        profileRef: readOptionalString(record, "profile_ref"),
        secretRefId: readOptionalString(record, "secret_ref_id"),
        consentedScopes: rawScopes.length > 0 ? rawScopes : scope ? [scope] : [],
        revision: readNumber(record, "revision", 1),
        principalSubjectId: readOptionalString(record, "principal_subject_id"),
        tenantOrWorkspaceId: readOptionalString(record, "tenant_or_workspace_id"),
      },
    ];
  });
  return {
    items,
    nextCursor: page ? readOptionalString(page, "next_cursor") : null,
  };
}

type AssignmentRow = {
  readonly id: string;
  readonly root: string;
  readonly mode: string;
  readonly state: string;
  readonly targetKind: string;
  readonly connectorAccountId: string | null;
  readonly resourceId: string | null;
};

type AssignmentsPage = {
  readonly items: readonly AssignmentRow[];
  readonly nextCursor: string | null;
};

function decodeAssignments(value: unknown): AssignmentsPage {
  const page = asOptionalRecord(value);
  const items = decodeRecordList(value, ["assignments", "items"]).map((record, index) => ({
    id: readString(record, "assignment_id", String(index)),
    root: readString(record, "root", "/"),
    mode: readString(record, "access_mode", "unknown"),
    state: readString(record, "state", "active"),
    targetKind: readString(record, "target_kind", "document_scope"),
    connectorAccountId: readOptionalString(record, "connector_account_id"),
    resourceId: readOptionalString(record, "resource_id"),
  }));
  return {
    items,
    nextCursor: page ? readOptionalString(page, "next_cursor") : null,
  };
}

type AccountResourceItem = {
  readonly id: string;
  readonly title: string;
  readonly path: string;
  readonly resourceKind: string;
  readonly parentRefs: readonly string[];
};

type AccountResourcesPage = {
  readonly items: readonly AccountResourceItem[];
  readonly nextCursor: string | null;
};

// AUI-4511 : conserver le curseur de pagination des ressources du compte.
function decodeAccountResources(value: unknown): AccountResourcesPage {
  const page = asOptionalRecord(value);
  const items = decodeRecordList(value, ["resources", "items"]).flatMap((record) => {
    const id = readOptionalString(record, "resource_id");
    if (!id) return [];
    const parentRefs = Array.isArray(record.parent_refs)
      ? record.parent_refs.filter(
          (item): item is string => typeof item === "string" && item.trim().length > 0,
        )
      : [];
    return [
      {
        id,
        title: readString(record, "title", readString(record, "path", id)),
        path: readString(record, "path", ""),
        resourceKind: readString(record, "resource_kind", "document"),
        parentRefs,
      },
    ];
  });
  return {
    items,
    nextCursor: page ? readOptionalString(page, "next_cursor") : null,
  };
}

function extractRemediationText(value: unknown): string | null {
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  const rec = asOptionalRecord(value);
  if (!rec) return null;
  const parts = [
    readOptionalString(rec, "summary"),
    readOptionalString(rec, "message"),
    readOptionalString(rec, "instruction"),
    readOptionalString(rec, "instructions"),
    readOptionalString(rec, "action"),
    readOptionalString(rec, "next_step"),
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(" — ") : null;
}

function sanitizeOAuthConsentUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.username || parsed.password) return null;
    const isHttps = parsed.protocol === "https:";
    const isLoopbackHttp =
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "[::1]");
    if (!isHttps && !isLoopbackHttp) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function decodeConnection(value: unknown) {
  const record = asRecord(value);
  const rawConsentUrl = readOptionalString(record, "consent_url");
  const consentUrl = rawConsentUrl ? sanitizeOAuthConsentUrl(rawConsentUrl) : null;
  return {
    state: readString(record, "state", "unknown"),
    message: readOptionalString(record, "error_message") ?? readOptionalString(record, "reason"),
    consentUrl,
    remediation: extractRemediationText(record.remediation),
    failureReasonCode: readOptionalString(record, "failure_reason_code"),
    expiresAtMs: readOptionalNumber(record, "expires_at_ms"),
  };
}

function accessModeLabel(mode: string): string {
  if (mode === "read_only") return t("topbar.connectionReadOnly");
  if (mode === "read_snapshot_pinned")
    return t("ui.spaces.ConnectorsSpace.lecture_de_la_version_epingl_385ebc");
  if (mode === "read_write") return t("ui.spaces.ConnectorsSpace.lecture_et_ecriture_1efc37");
  return t("ui.spaces.ConnectorsSpace.acces_non_renseigne_89cfa1");
}

function ConnectionStatus({ status, scopes = [] }: { status: string; scopes?: readonly string[] }) {
  useI18n();
  if (status === "active" || status === "connected") {
    const canRead = scopes.some((scope) => readScopes.has(scope));
    const canWrite = scopes.some((scope) => writeScopes.has(scope));
    const access = canWrite
      ? canRead
        ? t("ui.spaces.ConnectorsSpace.lecture_et_ecriture_94e83d")
        : t("ui.spaces.ConnectorsSpace.ecriture_5fa135")
      : canRead
        ? " · lecture"
        : "";
    return <CatalogStatus label={`${states.get(status) ?? status}${access}`} tone="success" />;
  }
  const tone =
    status === "failed" || status === "access_revoked" || status === "identity_mismatch"
      ? "danger"
      : status === "disconnected" || status === "cancelled" || status === "canceled"
        ? "neutral"
        : "attention";
  return (
    <CatalogStatus
      label={states.get(status) ?? t("ui.spaces.ConnectorsSpace.etat_non_renseigne_8410b1")}
      tone={tone}
    />
  );
}

export function ConnectorsSpace({
  transport,
  projectId,
  projectName: explicitProjectName = null,
  draftClearNonce = 0,
}: {
  transport: TransportAdapter;
  projectId?: string | null;
  projectName?: string | null;
  draftClearNonce?: number;
}) {
  const { t } = useI18n();
  const runtime = useRuntimeContext();
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const remoteOauthAllowed =
    runtime.runtimeMode !== "web" || runtime.remoteSession?.capabilities.remote_oauth !== false;
  const k8sManaged =
    isK8sManagedWorkspace(runtime.remoteSession) || runtime.persistentWorkspace !== null;
  const persistentInfo = k8sManaged ? resolvePersistentWorkspaceInfo(runtime.remoteSession) : null;
  const headingId = useId();
  // AUI-4673 : séparer les compteurs de relance par panneau pour ne pas recharger les voisins.
  const [accountsAttempt, setAccountsAttempt] = useState(0);
  const [refsAttempt, setRefsAttempt] = useState(0);
  const [assignmentsAttempt, setAssignmentsAttempt] = useState(0);
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const [resourcesAttempt, setResourcesAttempt] = useState(0);
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(() =>
    readUrlSearchParam("account"),
  );
  const [rememberedAccounts, setRememberedAccounts] = useState<
    ReadonlyMap<string, ConnectorAccount>
  >(() => new Map());
  const accountsScanRef = useRef<{
    startedFromFirstPage: boolean;
    attempt: number;
    seenIds: Set<string>;
  }>({ startedFromFirstPage: false, attempt: -1, seenIds: new Set() });
  const [accountsPagination, setAccountsPagination] = useState<{
    readonly cursor: string | null;
    readonly history: readonly (string | null)[];
  }>({ cursor: null, history: [] });
  const [assignmentsPagination, setAssignmentsPagination] = useState<{
    readonly projectId: string | null;
    readonly cursor: string | null;
    readonly history: readonly (string | null)[];
  }>({ projectId: null, cursor: null, history: [] });
  const [resourcesPagination, setResourcesPagination] = useState<{
    readonly scopeKey: string;
    readonly cursor: string | null;
    readonly consumedCursors: readonly string[];
  }>({ scopeKey: "", cursor: null, consumedCursors: [] });
  const [accumulatedResources, setAccumulatedResources] = useState<{
    readonly scopeKey: string;
    readonly items: readonly AccountResourceItem[];
  }>({ scopeKey: "", items: [] });
  const [selectedResourceId, setSelectedResourceId] = useState<string>("");
  const [allowedRoot, setAllowedRoot] = useState("");
  const prevDraftClearNonceRef = useRef(draftClearNonce);
  const [connectionId, setConnectionId] = useState<string | null>(null);

  useEffect(() => {
    if (draftClearNonce !== prevDraftClearNonceRef.current) {
      prevDraftClearNonceRef.current = draftClearNonce;
      setAllowedRoot("");
    }
  }, [draftClearNonce]);
  const projectsDir = useProjectDirectory(transport, projectId, 0, projectId === undefined);
  const activeProject = projectId ?? projectsDir.selectedProjectId;
  const projectName = explicitProjectName ?? projectsDir.selectedProject?.name ?? null;

  const assignmentsPaginationMatches = assignmentsPagination.projectId === activeProject;
  const effectiveAssignmentsCursor = assignmentsPaginationMatches
    ? assignmentsPagination.cursor
    : null;
  const effectiveAssignmentsHistory = assignmentsPaginationMatches
    ? assignmentsPagination.history
    : [];

  useEffect(() => {
    setAssignmentsPagination((prev) =>
      prev.projectId === activeProject && prev.cursor === null && prev.history.length === 0
        ? prev
        : { projectId: activeProject, cursor: null, history: [] },
    );
    setSelectedResourceId("");
    setResourcesPagination((prev) =>
      prev.cursor === null && prev.consumedCursors.length === 0
        ? prev
        : { scopeKey: "", cursor: null, consumedCursors: [] },
    );
    setAllowedRoot("");
  }, [activeProject]);

  const accountsReq = useMemo<GuiQueryInput | null>(
    () =>
      workspaceScoped
        ? null
        : {
            project_id: null,
            payload: accountsPagination.cursor ? { opaque_cursor: accountsPagination.cursor } : {},
          },
    [accountsPagination.cursor, workspaceScoped],
  );
  const emptyReq = useMemo<GuiQueryInput>(() => ({ project_id: null, payload: {} }), []);
  const assignReq = useMemo<GuiQueryInput | null>(
    () =>
      activeProject
        ? {
            project_id: activeProject,
            payload: effectiveAssignmentsCursor
              ? { opaque_cursor: effectiveAssignmentsCursor }
              : {},
          }
        : null,
    [activeProject, effectiveAssignmentsCursor],
  );
  const connectionReq = useMemo<GuiQueryInput | null>(
    () =>
      !workspaceScoped && connectionId
        ? { project_id: null, payload: { connection_id: connectionId } }
        : null,
    [connectionId, workspaceScoped],
  );

  const accountsRead = useIpcRead(
    transport,
    "ListConnectorAccounts",
    accountsReq,
    decodeConnectors,
    accountsAttempt,
  );
  const refsRead = useIpcRead(
    transport,
    "GetSecretReferenceStatus",
    emptyReq,
    decodeSecretRefs,
    refsAttempt,
  );
  const assignmentsRead = useIpcRead(
    transport,
    "ListAssignments",
    assignReq,
    decodeAssignments,
    assignmentsAttempt,
  );
  const connection = useIpcRead(
    transport,
    "GetAccountConnection",
    connectionReq,
    decodeConnection,
    connectionAttempt,
  );

  const accountsPage =
    accountsRead.state === "ready" ? accountsRead.data : accountsRead.previousData;
  const accounts = useMemo(() => accountsPage?.items ?? [], [accountsPage]);

  useEffect(() => {
    if (accountsRead.state !== "ready") return;
    const pageItems = accountsRead.data.items;
    const isCompleteSinglePage =
      accountsPagination.cursor === null && accountsRead.data.nextCursor === null;
    if (accountsPagination.cursor === null) {
      accountsScanRef.current = {
        startedFromFirstPage: true,
        attempt: accountsAttempt,
        seenIds: new Set(pageItems.map((account) => account.id)),
      };
    } else {
      if (accountsScanRef.current.attempt !== accountsAttempt) {
        accountsScanRef.current = {
          startedFromFirstPage: false,
          attempt: accountsAttempt,
          seenIds: new Set(),
        };
      }
      for (const account of pageItems) {
        accountsScanRef.current.seenIds.add(account.id);
      }
    }
    const isCompleteFullScan =
      isCompleteSinglePage ||
      (accountsRead.data.nextCursor === null && accountsScanRef.current.startedFromFirstPage);

    setRememberedAccounts((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const account of pageItems) {
        if (next.get(account.id) !== account) {
          next.set(account.id, account);
          changed = true;
        }
      }
      if (isCompleteFullScan) {
        const seenIds = accountsScanRef.current.seenIds;
        for (const knownId of [...next.keys()]) {
          if (!seenIds.has(knownId)) {
            next.delete(knownId);
            changed = true;
          }
        }
      }
      return changed ? next : prev;
    });
  }, [accountsAttempt, accountsPagination.cursor, accountsRead]);

  const allKnownAccounts = useMemo(() => {
    const merged = new Map<string, ConnectorAccount>();
    for (const acc of rememberedAccounts.values()) merged.set(acc.id, acc);
    for (const acc of accounts) merged.set(acc.id, acc);
    return [...merged.values()];
  }, [accounts, rememberedAccounts]);

  // AUI-3442 : distinguer absence de choix (account absent) et référence explicite introuvable.
  // Ne jamais retomber silencieusement sur accounts[0] quand une référence explicite n'est pas résolue.
  const explicitAccountId =
    selectedAccountId !== null && selectedAccountId.trim().length > 0
      ? selectedAccountId.trim()
      : null;
  const resolvedExplicitAccount = explicitAccountId
    ? (accounts.find((account) => account.id === explicitAccountId) ??
      rememberedAccounts.get(explicitAccountId) ??
      null)
    : null;
  const unresolvedExplicitAccount = explicitAccountId !== null && resolvedExplicitAccount === null;
  const selectedAccount =
    explicitAccountId !== null ? resolvedExplicitAccount : (accounts[0] ?? null);

  const selectedActiveAccount =
    selectedAccount &&
    (selectedAccount.status === "active" || selectedAccount.status === "connected")
      ? selectedAccount
      : null;

  const resourceScopeKey = `${activeProject ?? ""}|${selectedActiveAccount?.id ?? ""}`;
  const prevActiveAccountIdRef = useRef<string | null>(null);
  const resourcesPaginationMatches = resourcesPagination.scopeKey === resourceScopeKey;
  const effectiveResourcesCursor = resourcesPaginationMatches ? resourcesPagination.cursor : null;
  const effectiveResourcesConsumed = useMemo(
    () => (resourcesPaginationMatches ? resourcesPagination.consumedCursors : []),
    [resourcesPagination.consumedCursors, resourcesPaginationMatches],
  );

  // AUI-4511, AUI-4514 & CLDB-453 : réinitialiser la pagination de ressources au changement de source ;
  // ne vider le dossier préparé que si l'on quitte un compte actif déjà sélectionné (AUI-4514),
  // afin de préserver un chemin saisi avant la sélection d'un compte actif (CLDB-453).
  useEffect(() => {
    setResourcesPagination((prev) =>
      prev.scopeKey === resourceScopeKey &&
      prev.cursor === null &&
      prev.consumedCursors.length === 0
        ? prev
        : { scopeKey: resourceScopeKey, cursor: null, consumedCursors: [] },
    );
    setSelectedResourceId("");
    const nextActiveId = selectedActiveAccount?.id ?? null;
    if (
      prevActiveAccountIdRef.current !== null &&
      prevActiveAccountIdRef.current !== nextActiveId
    ) {
      setAllowedRoot("");
    }
    prevActiveAccountIdRef.current = nextActiveId;
    setAccumulatedResources({ scopeKey: resourceScopeKey, items: [] });
  }, [resourceScopeKey, selectedActiveAccount?.id]);

  const accountResourcesReq = useMemo<GuiQueryInput | null>(
    () =>
      activeProject && selectedActiveAccount
        ? {
            project_id: activeProject,
            payload: {
              connector_account_id: selectedActiveAccount.id,
              ...(effectiveResourcesCursor ? { opaque_cursor: effectiveResourcesCursor } : {}),
            },
          }
        : null,
    [activeProject, effectiveResourcesCursor, selectedActiveAccount],
  );
  const accountResourcesRead = useIpcRead(
    transport,
    "BrowseResources",
    accountResourcesReq,
    decodeAccountResources,
    resourcesAttempt,
  );

  useEffect(() => {
    if (accountResourcesRead.state !== "ready") return;
    setAccumulatedResources((prev) => {
      const base = prev.scopeKey === resourceScopeKey ? prev.items : [];
      const merged = new Map<string, AccountResourceItem>();
      for (const item of base) merged.set(item.id, item);
      for (const item of accountResourcesRead.data.items) merged.set(item.id, item);
      return { scopeKey: resourceScopeKey, items: [...merged.values()] };
    });
  }, [accountResourcesRead, resourceScopeKey]);

  const accountResources = useMemo(() => {
    if (
      accumulatedResources.scopeKey === resourceScopeKey &&
      accumulatedResources.items.length > 0
    ) {
      return accumulatedResources.items;
    }
    return accountResourcesRead.state === "ready" ? accountResourcesRead.data.items : [];
  }, [accountResourcesRead, accumulatedResources, resourceScopeKey]);

  const rawNextAccountResourcesCursor =
    accountResourcesRead.state === "ready" ? accountResourcesRead.data.nextCursor : null;
  const stagnantAccountResourcesCursor =
    rawNextAccountResourcesCursor !== null &&
    (rawNextAccountResourcesCursor === effectiveResourcesCursor ||
      effectiveResourcesConsumed.includes(rawNextAccountResourcesCursor));
  const nextAccountResourcesCursor = stagnantAccountResourcesCursor
    ? null
    : rawNextAccountResourcesCursor;
  const selectedResource =
    accountResources.find((item) => item.id === selectedResourceId) ?? accountResources[0] ?? null;

  const refreshAccounts = useCallback(() => {
    setAccountsAttempt((number) => number + 1);
  }, []);
  const refreshRefs = useCallback(() => {
    setRefsAttempt((number) => number + 1);
  }, []);
  const refreshAssignments = useCallback(() => {
    setAssignmentsAttempt((number) => number + 1);
  }, []);
  const refreshConnection = useCallback(() => {
    setConnectionAttempt((number) => number + 1);
  }, []);
  const refreshResources = useCallback(() => {
    setResourcesAttempt((number) => number + 1);
  }, []);

  const command = useSpaceCommand(transport, (operation, receipt) => {
    if (operation === "ConnectAccount") {
      setConnectionId(`conn-${receipt.aggregate_id}`);
      refreshAccounts();
      refreshRefs();
      refreshConnection();
      return;
    }
    if (operation === "CancelAccountConnection") {
      setConnectionId(null);
      refreshAccounts();
      return;
    }
    if (operation === "DisconnectAccount" || operation === "TestConnectorAccount") {
      refreshAccounts();
      return;
    }
    if (operation === "AssignDocumentScope" || operation === "RefreshResource") {
      refreshAssignments();
      refreshResources();
      return;
    }
    refreshAccounts();
    refreshAssignments();
  });
  const busy = command.state.kind === "submitting";
  const commandBlocked =
    command.state.kind === "outcome_unknown" ||
    command.state.kind === "retryable" ||
    command.state.kind === "stale_lineage";

  const refs = refsRead.state === "ready" ? refsRead.data : [];
  const assignmentsPage =
    assignmentsRead.state === "ready" ? assignmentsRead.data : assignmentsRead.previousData;
  const assignments = useMemo(() => assignmentsPage?.items ?? [], [assignmentsPage]);
  const activeAssignments = useMemo(
    () => assignments.filter((item) => item.state === "active"),
    [assignments],
  );
  const inactiveAssignments = useMemo(
    () => assignments.filter((item) => item.state !== "active"),
    [assignments],
  );

  const selectedActiveAccountId = selectedActiveAccount?.id ?? null;

  // AUI-0916 & AUI-4513 : combiner les racines découvertes du compte et uniquement les dossiers actifs de ce compte.
  const folderSuggestions = useMemo(() => {
    const activeRoots = new Set(
      activeAssignments
        .filter(
          (item) =>
            item.targetKind !== "resource" &&
            selectedActiveAccountId !== null &&
            item.connectorAccountId === selectedActiveAccountId,
        )
        .map((item) => item.root),
    );
    const optionsMap = new Map<
      string,
      { readonly value: string; readonly label: string; readonly description: string }
    >();
    for (const resource of accountResources) {
      for (const parentRef of resource.parentRefs) {
        if (!optionsMap.has(parentRef)) {
          optionsMap.set(parentRef, {
            value: parentRef,
            label: parentRef,
            description: activeRoots.has(parentRef)
              ? t("ui.spaces.ConnectorsSpace.deja_autorise_ab28b0")
              : t("ui.spaces.ConnectorsSpace.dossier_du_compte_b97317"),
          });
        }
      }
      if (
        resource.path &&
        (resource.resourceKind === "folder" ||
          resource.resourceKind === "container" ||
          resource.resourceKind === "database")
      ) {
        if (!optionsMap.has(resource.path)) {
          optionsMap.set(resource.path, {
            value: resource.path,
            label: resource.path,
            description: activeRoots.has(resource.path)
              ? t("ui.spaces.ConnectorsSpace.deja_autorise_ab28b0")
              : t("ui.spaces.ConnectorsSpace.dossier_du_compte_b97317"),
          });
        }
      }
    }
    for (const root of activeRoots) {
      if (!optionsMap.has(root)) {
        optionsMap.set(root, {
          value: root,
          label: root,
          description: t("ui.spaces.ConnectorsSpace.deja_autorise_ab28b0"),
        });
      }
    }
    return [...optionsMap.values()];
  }, [accountResources, activeAssignments, selectedActiveAccountId, t]);

  const validAccountTarget = Boolean(
    selectedAccount &&
    !unresolvedExplicitAccount &&
    accountsRead.state === "ready" &&
    !busy &&
    !commandBlocked,
  );
  const canSyncSelectedAccount = Boolean(
    !readOnlySession && validAccountTarget && selectedActiveAccount && activeProject,
  );
  const hasAnyActiveAccount = allKnownAccounts.some(
    (account) => account.status === "active" || account.status === "connected",
  );
  const selectedName = selectedAccount
    ? connectorAccountDisplayName(selectedAccount, allKnownAccounts)
    : t("ui.spaces.ConnectorSetup.compte_documentaire_3be53b");

  const canAssignScope = Boolean(
    !readOnlySession &&
    !busy &&
    !commandBlocked &&
    accountsRead.state === "ready" &&
    selectedActiveAccount &&
    allowedRoot.trim().length > 0,
  );

  useUrlSearchParamSync({ account: selectedAccountId });

  return (
    <section className="catalog-page exploration-page connectors-page" aria-labelledby={headingId}>
      <CatalogHeader
        id={headingId}
        title={t("nav.dest.connectors")}
        description={t("ui.spaces.ConnectorsSpace.reliez_vos_documents_a_unlea_1305fa")}
        actions={
          <Button
            className="control-button"
            onPress={() => {
              refreshAccounts();
              refreshConnection();
            }}
            data-testid="connectors-btn-actualiser-les-comptes"
          >
            {t("ui.spaces.ConnectorsSpace.actualiser_les_comptes_5776a6")}{" "}
          </Button>
        }
      />
      <div className="catalog-layout">
        <section
          className="catalog-pane"
          aria-label={t("ui.spaces.ConnectorsSpace.comptes_documentaires_connec_9cdae6")}
        >
          <h3>{t("ui.spaces.ConnectorsSpace.comptes_connectes_09ca56")}</h3>
          {workspaceScoped ? (
            <div
              className="ui-wizard-info-box"
              role="note"
              data-testid="connectors-workspace-scope-notice"
            >
              {t("workspaceScope.connectorsUnavailable")}
            </div>
          ) : (
            <>
              <ConnectorSetup
                accounts={allKnownAccounts}
                selectedAccount={selectedAccount}
                refs={refs}
                refsState={refsRead.state}
                onRetryRefs={refreshRefs}
                command={command}
              />
              {explicitAccountId !== null &&
              resolvedExplicitAccount === null &&
              accountsRead.state === "ready" ? (
                <div
                  className="space-warning-box"
                  role="alert"
                  data-testid="connector-account-unresolved"
                >
                  <span>
                    {accountsPage?.nextCursor
                      ? t("ui.spaces.ConnectorsSpace.le_compte_demande_p0_n_a_pas_ef263a", {
                          p0: explicitAccountId,
                        })
                      : t("ui.spaces.ConnectorsSpace.le_compte_demande_p0_est_int_76ac54", {
                          p0: explicitAccountId,
                        })}
                  </span>
                  <Button
                    className="control-button"
                    data-testid="connector-clear-unresolved-account"
                    onPress={() => {
                      setSelectedAccountId(null);
                      setSelectedResourceId("");
                      setAllowedRoot("");
                    }}
                  >
                    {t("ui.spaces.AgentsSpace.effacer_la_selection_d8753c")}{" "}
                  </Button>
                </div>
              ) : null}
              <QueryStateView
                reading={accountsRead}
                emptyCheck={(page) => page.items.length === 0}
                emptyLabel={t("ui.spaces.ConnectorsSpace.aucun_compte_connecte_ajoute_8ea9c6")}
                loadingLabel={t("ui.spaces.ConnectorsSpace.chargement_des_comptes_a3bdb6")}
                errorLabel={t("ui.spaces.ConnectorsSpace.impossible_de_charger_les_co_d597d8")}
                onRetry={refreshAccounts}
                testId="connectors-query-item-l728"
              >
                {(page) => (
                  <>
                    <ul className="exploration-cards">
                      {page.items.map((account) => {
                        const alias = connectorAccountAlias(account, allKnownAccounts);
                        const guidance = accountStateGuidance.get(account.status) ?? null;
                        return (
                          <li key={account.id} className="exploration-card">
                            <Button
                              className="catalog-row"
                              aria-pressed={selectedAccount?.id === account.id}
                              onPress={() => {
                                setSelectedAccountId(account.id);
                                setSelectedResourceId("");
                                if (
                                  selectedActiveAccount &&
                                  selectedActiveAccount.id !== account.id
                                ) {
                                  setAllowedRoot("");
                                }
                                setResourcesPagination({
                                  scopeKey: `${activeProject ?? ""}|${account.id}`,
                                  cursor: null,
                                  consumedCursors: [],
                                });
                              }}
                              data-testid="connectors-btn-item-l744"
                            >
                              <div className="catalog-row-name">
                                <strong>{connectorProviderLabel(account.provider)}</strong>
                                {alias ? <span className="catalog-caption">{alias}</span> : null}
                              </div>
                              <ConnectionStatus
                                status={account.status}
                                scopes={account.consentedScopes}
                              />
                            </Button>
                            {guidance ? <p className="catalog-caption">{guidance}</p> : null}
                            {account.consentedScopes.length > 0 ? (
                              <ul
                                className="exploration-permissions"
                                aria-label={t(
                                  "ui.spaces.ConnectorsSpace.autorisations_accordees_349c82",
                                )}
                              >
                                {[
                                  ...new Set(
                                    account.consentedScopes.map(
                                      (scope) =>
                                        permissionLabelsMap.get(scope) ??
                                        "Autorisation spécifique au fournisseur",
                                    ),
                                  ),
                                ].map((label) => (
                                  <li key={label}>{label}</li>
                                ))}
                              </ul>
                            ) : (
                              <p className="catalog-caption">
                                {t(
                                  "ui.spaces.ConnectorsSpace.autorisations_accordees_non__573fc6",
                                )}{" "}
                              </p>
                            )}
                            <div className="space-actions space-mt-1">
                              <AiGuardBlockCta
                                kind="simulate"
                                workspaceId={activeProject}
                                domain={account.provider}
                                compact
                                testId={`connector-aiguard-simulate-${account.id}`}
                              />
                              <AiGuardBlockCta
                                kind="secret"
                                workspaceId={activeProject}
                                query={account.secretRefId ?? account.id}
                                compact
                                testId={`connector-aiguard-secret-${account.id}`}
                              />
                            </div>
                            <CatalogDetails
                              title={t(
                                "ui.spaces.ConnectorsSpace.details_techniques_du_compte_20f9c5",
                              )}
                            >
                              <CatalogMeta
                                rows={[
                                  ["Identifiant", account.id],
                                  ["État", account.status],
                                  ["Profil client", account.clientProfile],
                                  ["Référence du profil", account.profileRef],
                                  ["Sujet distant", account.principalSubjectId ?? null],
                                  ["Espace fournisseur", account.tenantOrWorkspaceId ?? null],
                                  ["Référence de secret", account.secretRefId],
                                  [
                                    "Autorisations consenties",
                                    account.consentedScopes.join(", ") || "Aucune",
                                  ],
                                  ["Révision", account.revision],
                                ]}
                              />
                            </CatalogDetails>
                          </li>
                        );
                      })}
                    </ul>
                    {page.nextCursor || accountsPagination.cursor ? (
                      <div
                        className="space-actions"
                        aria-label={t("ui.spaces.ConnectorsSpace.pagination_des_comptes_cbfe71")}
                      >
                        {accountsPagination.history.length > 0 ? (
                          <Button
                            className="control-button"
                            onPress={() => {
                              setAccountsPagination((prev) => ({
                                cursor: prev.history.at(-1) ?? null,
                                history: prev.history.slice(0, -1),
                              }));
                            }}
                            data-testid="connectors-btn-page-precedente"
                          >
                            {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
                          </Button>
                        ) : null}
                        {accountsPagination.cursor ? (
                          <Button
                            className="control-button"
                            onPress={() => {
                              setAccountsPagination({ cursor: null, history: [] });
                            }}
                            data-testid="connectors-btn-premiere-page"
                          >
                            {t("ui.components.ProviderProfilesPanel.premiere_page_809f48")}{" "}
                          </Button>
                        ) : null}
                        {page.nextCursor ? (
                          <Button
                            className="control-button"
                            onPress={() => {
                              const next = page.nextCursor;
                              setAccountsPagination((prev) => ({
                                cursor: next,
                                history: [...prev.history, prev.cursor],
                              }));
                            }}
                            data-testid="connectors-btn-page-suivante"
                          >
                            {t("ui.components.TimelinePanel.page_suivante_86b1be")}{" "}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </>
                )}
              </QueryStateView>
              {accountsRead.state === "error" && accountsPagination.cursor ? (
                <div className="space-actions">
                  <Button
                    className="control-button"
                    onPress={() => {
                      setAccountsPagination({ cursor: null, history: [] });
                    }}
                    data-testid="connectors-btn-revenir-a-la-premiere-page-d"
                  >
                    {t("ui.spaces.ConnectorsSpace.revenir_a_la_premiere_page_d_43f9b5")}{" "}
                  </Button>
                </div>
              ) : null}
            </>
          )}
          {!workspaceScoped && connectionId ? (
            <section
              className="catalog-stack"
              aria-label={t("ui.components.ui.GlobalHealthPill.connexion_en_cours_b21b2f")}
              data-testid="connector-connection-tracker"
            >
              <h4>{t("ui.spaces.ConnectorsSpace.suivi_de_la_connexion_2a4795")}</h4>
              <QueryStateView
                reading={connection}
                emptyCheck={() => false}
                emptyLabel=""
                loadingLabel={t("ui.spaces.ConnectorsSpace.lecture_de_l_etat_de_la_conn_0a8345")}
                errorLabel={t("ui.spaces.ConnectorsSpace.statut_de_la_connexion_indis_811f15")}
                onRetry={refreshConnection}
                testId="connectors-query-item-l898"
              >
                {(data) => {
                  const isTerminal =
                    data.state === "connected" ||
                    data.state === "cancelled" ||
                    data.state === "canceled" ||
                    data.state === "expired" ||
                    data.state === "failed";
                  const expiresLabel =
                    data.expiresAtMs !== null ? dateLabel(data.expiresAtMs) : null;
                  return (
                    <div className="catalog-stack">
                      <ConnectionStatus status={data.state} />
                      {data.message ? <p>{data.message}</p> : null}
                      {data.remediation ? (
                        <p
                          className="catalog-caption"
                          data-testid="connector-connection-remediation"
                        >
                          {data.remediation}
                        </p>
                      ) : null}
                      {data.state === "user_action_required" ? (
                        data.consentUrl && remoteOauthAllowed ? (
                          <div className="catalog-stack">
                            <div className="space-actions">
                              {transport.openOAuthConsentUrl ? (
                                <Button
                                  className="control-button control-button-primary"
                                  onPress={() => {
                                    if (data.consentUrl && transport.openOAuthConsentUrl) {
                                      void transport.openOAuthConsentUrl(data.consentUrl);
                                    }
                                  }}
                                  data-testid="connectors-btn-ouvrir-la-page-d-autorisatio"
                                >
                                  {t(
                                    "ui.spaces.ConnectorsSpace.ouvrir_la_page_d_autorisatio_3db88d",
                                  )}{" "}
                                </Button>
                              ) : null}
                              <a
                                href={data.consentUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="control-button control-button-primary"
                                data-testid="connector-consent-link"
                              >
                                {t(
                                  "ui.spaces.ConnectorsSpace.poursuivre_l_autorisation_da_abfd1e",
                                )}{" "}
                              </a>
                              <Button
                                className="control-button"
                                onPress={refreshConnection}
                                data-testid="connectors-btn-verifier-l-avancement"
                              >
                                {t("ui.spaces.ConnectorsSpace.verifier_l_avancement_2aa30f")}{" "}
                              </Button>
                            </div>
                            <input
                              aria-label={t(
                                "ui.spaces.ConnectorsSpace.adresse_d_autorisation_oauth_7a960a",
                              )}
                              className="control-input mono"
                              readOnly
                              value={data.consentUrl}
                              data-testid="connectors-input-adresse-d-autorisation-oauth"
                            />
                          </div>
                        ) : (
                          <p
                            className="catalog-caption"
                            role="note"
                            data-testid="connector-consent-instructions"
                          >
                            {!remoteOauthAllowed
                              ? t("ui.spaces.ConnectorsSpace.l_autorisation_oauth_interac_72d83e")
                              : t("ui.spaces.ConnectorsSpace.aucune_adresse_de_consenteme_a227d7")}
                          </p>
                        )
                      ) : null}
                      {data.state === "user_action_required" && expiresLabel ? (
                        <p className="catalog-caption">
                          {t("ui.spaces.ConnectorsSpace.expire_le_3efe13")} {expiresLabel}.
                        </p>
                      ) : null}
                      {data.state === "expired" ? (
                        <p className="catalog-caption">
                          {t("ui.spaces.ConnectorsSpace.la_tentative_a_expire_relanc_071555")}{" "}
                        </p>
                      ) : null}
                      {data.failureReasonCode ? (
                        <p
                          className="catalog-caption mono"
                          data-testid="connector-failure-reason-code"
                        >
                          {t("ui.spaces.ConnectorsSpace.code_d_echec_82e5b4")}{" "}
                          {data.failureReasonCode}
                        </p>
                      ) : null}
                      {isTerminal ? (
                        <div className="space-actions">
                          <Button
                            className="control-button"
                            onPress={() => {
                              setConnectionId(null);
                            }}
                            data-testid="connectors-btn-fermer-ce-suivi"
                          >
                            {t("ui.spaces.ConnectorsSpace.fermer_ce_suivi_c030a1")}{" "}
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  );
                }}
              </QueryStateView>
              {connection.state !== "ready" ||
              !["connected", "cancelled", "canceled", "expired", "failed"].includes(
                connection.data.state,
              ) ? (
                <div className="space-actions">
                  <Button
                    className="control-button"
                    isDisabled={readOnlySession || busy || commandBlocked}
                    onPress={() => {
                      if (readOnlySession || commandBlocked) return;
                      const aggregateId = connectionId.replace(/^conn-/, "");
                      if (!isValidUuid(aggregateId)) return;
                      void command.submit("CancelAccountConnection", {
                        projectId: null,
                        aggregateId,
                        payload: {
                          connection_id: connectionId,
                          reason: "Annulation depuis les connecteurs",
                        },
                      });
                    }}
                    data-testid="connectors-btn-annuler-la-tentative"
                  >
                    {t("ui.spaces.ConnectorsSpace.annuler_la_tentative_69f53e")}{" "}
                  </Button>
                </div>
              ) : null}
            </section>
          ) : null}
          {selectedAccount ? (
            <section className="catalog-stack" aria-label={`Actions pour ${selectedName}`}>
              {accountResources.length > 0 ? (
                <>
                  <SmartField
                    label={t("ui.spaces.ConnectorsSpace.document_a_synchroniser_a36c9d")}
                    options={accountResources.map((resource) => ({
                      value: resource.id,
                      label: resource.title,
                      description: resource.path || undefined,
                      keywords: [resource.id, resource.path],
                    }))}
                    value={selectedResource?.id ?? ""}
                    onValueChange={setSelectedResourceId}
                    loading={accountResourcesRead.state === "loading"}
                    disabled={readOnlySession || !validAccountTarget || !selectedActiveAccount}
                    testId="connectors-field-document-a-synchroniser"
                  />
                  {nextAccountResourcesCursor ? (
                    <div className="space-actions">
                      <Button
                        className="control-button"
                        data-testid="connector-resources-load-more"
                        isDisabled={accountResourcesRead.state === "loading"}
                        onPress={() => {
                          if (
                            nextAccountResourcesCursor === effectiveResourcesCursor ||
                            effectiveResourcesConsumed.includes(nextAccountResourcesCursor)
                          ) {
                            return;
                          }
                          setResourcesPagination((prev) => {
                            const baseConsumed =
                              prev.scopeKey === resourceScopeKey ? prev.consumedCursors : [];
                            return {
                              scopeKey: resourceScopeKey,
                              cursor: nextAccountResourcesCursor,
                              consumedCursors: baseConsumed.includes(nextAccountResourcesCursor)
                                ? baseConsumed
                                : [...baseConsumed, nextAccountResourcesCursor],
                            };
                          });
                        }}
                      >
                        {t("ui.spaces.ConnectorsSpace.charger_plus_de_documents_555f9a")}{" "}
                      </Button>
                    </div>
                  ) : stagnantAccountResourcesCursor && effectiveResourcesCursor ? (
                    <div className="space-actions">
                      <Button
                        className="control-button"
                        onPress={() => {
                          setResourcesPagination({
                            scopeKey: resourceScopeKey,
                            cursor: null,
                            consumedCursors: [],
                          });
                        }}
                        data-testid="connectors-btn-revenir-a-la-premiere-page-stagnant"
                      >
                        {t("ui.spaces.ConnectorsSpace.revenir_a_la_premiere_page_d_7cf170")}{" "}
                      </Button>
                    </div>
                  ) : null}
                </>
              ) : null}
              {accountResourcesRead.state === "error" && selectedActiveAccount ? (
                <div
                  className="space-error-box"
                  role="alert"
                  data-testid="connector-resources-error"
                >
                  <span>{t("ui.spaces.ConnectorsSpace.impossible_de_charger_la_lis_498d91")}</span>
                  <div className="space-actions">
                    <Button
                      className="control-button"
                      onPress={refreshResources}
                      data-testid="connectors-btn-reessayer-la-lecture-des-doc"
                    >
                      {t("ui.spaces.ConnectorsSpace.reessayer_la_lecture_des_doc_34c378")}{" "}
                    </Button>
                    {effectiveResourcesCursor ? (
                      <Button
                        className="control-button"
                        onPress={() => {
                          setResourcesPagination({
                            scopeKey: resourceScopeKey,
                            cursor: null,
                            consumedCursors: [],
                          });
                        }}
                        data-testid="connectors-btn-revenir-a-la-premiere-page-d-2"
                      >
                        {t("ui.spaces.ConnectorsSpace.revenir_a_la_premiere_page_d_7cf170")}{" "}
                      </Button>
                    ) : null}
                  </div>
                </div>
              ) : null}
              <div className="space-actions">
                <Button
                  className="control-button"
                  isDisabled={readOnlySession || !validAccountTarget}
                  onPress={() => {
                    if (readOnlySession || commandBlocked || !validAccountTarget) return;
                    void command.submit("TestConnectorAccount", {
                      projectId: null,
                      aggregateId: selectedAccount.id,
                      expectedRevision: selectedAccount.revision,
                      payload: { bounded_check: true },
                    });
                  }}
                  data-testid="connectors-btn-verifier-la-connexion"
                >
                  {t("ui.spaces.ConnectorsSpace.verifier_la_connexion_c1364e")}{" "}
                </Button>
                <Button
                  className="control-button"
                  isDisabled={!canSyncSelectedAccount}
                  onPress={() => {
                    if (!canSyncSelectedAccount || !selectedActiveAccount || !activeProject) return;
                    void command.submit("RefreshResource", {
                      projectId: activeProject,
                      aggregateId: selectedActiveAccount.id,
                      expectedRevision: selectedActiveAccount.revision,
                      payload: {
                        connector_account_id: selectedActiveAccount.id,
                        ...(selectedResource ? { resource_id: selectedResource.id } : {}),
                        mode: "delta_sync",
                      },
                    });
                  }}
                  data-testid="connectors-btn-synchroniser-p0"
                >
                  {selectedResource
                    ? t("ui.spaces.ConnectorsSpace.synchroniser_p0_d0b8ba", {
                        p0: selectedResource.title,
                      })
                    : t("ui.spaces.ConnectorsSpace.actualiser_le_premier_docume_ff1fa1")}
                </Button>
              </div>
              {!selectedActiveAccount ? (
                <p
                  className="catalog-caption"
                  role="note"
                  data-testid="connector-sync-inactive-notice"
                >
                  {accountStateGuidance.get(selectedAccount.status) ??
                    t("ui.spaces.ConnectorsSpace.le_compte_p0_n_est_pas_actif_4f6b14", {
                      p0: selectedName,
                    })}
                </p>
              ) : !activeProject ? (
                <p className="catalog-caption">
                  {t("ui.spaces.ConnectorsSpace.selectionnez_un_projet_actif_65860a")}{" "}
                  {selectedName}.
                </p>
              ) : !selectedResource ? (
                <p className="catalog-caption">
                  {t("ui.spaces.ConnectorsSpace.sans_document_specifique_lis_3a46c2")}{" "}
                  {selectedName}.
                </p>
              ) : null}
              <CatalogDetails
                title={t("ui.spaces.ConnectorsSpace.deconnecter_p0_500397", { p0: selectedName })}
              >
                <p className="catalog-caption">
                  {t("ui.spaces.ConnectorsSpace.retirer_le_compte_256f4e")} {selectedName}{" "}
                  {t("ui.spaces.ConnectorsSpace.de_cette_installation_d_unle_84dcfd")}{" "}
                </p>
                <div className="space-actions">
                  <Button
                    className="control-button"
                    isDisabled={readOnlySession || !validAccountTarget}
                    onPress={() => {
                      if (readOnlySession || commandBlocked) return;
                      void command.submit("DisconnectAccount", {
                        projectId: null,
                        aggregateId: selectedAccount.id,
                        expectedRevision: selectedAccount.revision,
                        payload: { revocation: "local_only" },
                      });
                    }}
                    data-testid="connectors-btn-deconnecter-localement"
                  >
                    {t("ui.spaces.ConnectorsSpace.deconnecter_localement_0244f7")}{" "}
                  </Button>
                </div>
              </CatalogDetails>
            </section>
          ) : null}
        </section>

        <section
          className="catalog-pane"
          aria-label={t("ui.spaces.ConnectorsSpace.dossiers_autorises_51d663")}
        >
          <h3>{t("ui.spaces.ConnectorsSpace.dossiers_du_projet_d80a68")}</h3>
          {!projectsDir.isGlobal && projectId === undefined && projectsDir.projects.length > 1 ? (
            <SmartField
              label={t("ui.spaces.ConnectorsSpace.projet_cible_des_portees_d88157")}
              options={projectsDir.projects.map((project) => ({
                value: project.id,
                label: project.name,
                keywords: [project.id],
              }))}
              value={activeProject ?? ""}
              onValueChange={(id) => {
                setAllowedRoot("");
                projectsDir.setSelectedProjectId(id || null);
              }}
              testId="connectors-field-projet-cible-des-portees"
            />
          ) : null}
          {activeProject ? (
            <>
              <CatalogSteps
                label={t("ui.spaces.ConnectorsSpace.source_et_perimetre_de_synch_dbdd76")}
                labels={[
                  selectedAccount ? selectedName : "Compte",
                  projectName ?? "Projet actif",
                  "Dossiers autorisés",
                ]}
              />
              <QueryStateView
                reading={assignmentsRead}
                emptyCheck={() =>
                  activeAssignments.length === 0 && inactiveAssignments.length === 0
                }
                emptyLabel={t("ui.spaces.ConnectorsSpace.aucun_dossier_autorise_pour__50a7d4")}
                loadingLabel={t("ui.spaces.ConnectorsSpace.chargement_des_dossiers_8d5a11")}
                errorLabel={t("ui.spaces.ConnectorsSpace.impossible_de_lire_les_dossi_42b218")}
                onRetry={refreshAssignments}
                testId="connectors-query-item-l1222"
              >
                {(page) => (
                  <>
                    {activeAssignments.length > 0 ? (
                      <ul
                        className="catalog-list"
                        aria-label={t("ui.spaces.ConnectorsSpace.affectations_actives_06e2af")}
                      >
                        {activeAssignments.map((item) => {
                          const linkedAccount = item.connectorAccountId
                            ? allKnownAccounts.find((acc) => acc.id === item.connectorAccountId)
                            : undefined;
                          const accountCaption = linkedAccount
                            ? connectorAccountDisplayName(linkedAccount, allKnownAccounts)
                            : item.connectorAccountId;
                          return (
                            <li key={item.id} className="catalog-row">
                              <div className="catalog-row-name">
                                <strong>{item.root}</strong>
                                <span className="catalog-caption">
                                  {item.targetKind === "resource"
                                    ? "Ressource individuelle"
                                    : t("ui.spaces.ConnectorsSpace.dossier_autorise_8ca63f")}
                                  {accountCaption ? ` · ${accountCaption}` : ""}
                                </span>
                              </div>
                              <CatalogStatus label={accessModeLabel(item.mode)} tone="success" />
                            </li>
                          );
                        })}
                      </ul>
                    ) : (
                      <p
                        className="space-empty-note"
                        data-testid="connectors-view-aucun-dossier-actif-pour-ce"
                      >
                        {t("ui.spaces.ConnectorsSpace.aucun_dossier_actif_pour_ce__aceae5")}
                      </p>
                    )}
                    {inactiveAssignments.length > 0 ? (
                      <CatalogDetails
                        title={t("ui.spaces.ConnectorsSpace.affectations_retirees_ou_rev_7aa73b")}
                      >
                        <ul
                          className="catalog-list"
                          aria-label={t(
                            "ui.spaces.ConnectorsSpace.historique_des_affectations_dff476",
                          )}
                        >
                          {inactiveAssignments.map((item) => (
                            <li key={item.id} className="catalog-row">
                              <div className="catalog-row-name">
                                <strong>{item.root}</strong>
                                <span className="catalog-caption">
                                  {item.targetKind === "resource"
                                    ? "Ressource individuelle"
                                    : t("nav.enterprise.workspaces")}
                                  {" · "}
                                  {accessModeLabel(item.mode)}
                                </span>
                              </div>
                              <CatalogStatus
                                label={assignmentStateLabels.get(item.state) ?? item.state}
                                tone={item.state === "access_revoked" ? "danger" : "neutral"}
                              />
                            </li>
                          ))}
                        </ul>
                      </CatalogDetails>
                    ) : null}
                    {page.nextCursor || effectiveAssignmentsCursor ? (
                      <div
                        className="space-actions"
                        aria-label={t(
                          "ui.spaces.ConnectorsSpace.pagination_des_affectations_30fedc",
                        )}
                      >
                        {effectiveAssignmentsHistory.length > 0 ? (
                          <Button
                            className="control-button"
                            onPress={() => {
                              setAssignmentsPagination((prev) => ({
                                projectId: activeProject,
                                cursor: prev.history.at(-1) ?? null,
                                history: prev.history.slice(0, -1),
                              }));
                            }}
                            data-testid="connectors-btn-page-precedente-2"
                          >
                            {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
                          </Button>
                        ) : null}
                        {effectiveAssignmentsCursor ? (
                          <Button
                            className="control-button"
                            onPress={() => {
                              setAssignmentsPagination({
                                projectId: activeProject,
                                cursor: null,
                                history: [],
                              });
                            }}
                            data-testid="connectors-btn-premiere-page-2"
                          >
                            {t("ui.components.ProviderProfilesPanel.premiere_page_809f48")}{" "}
                          </Button>
                        ) : null}
                        {page.nextCursor &&
                        page.nextCursor !== effectiveAssignmentsCursor &&
                        !effectiveAssignmentsHistory.includes(page.nextCursor) ? (
                          <Button
                            className="control-button"
                            onPress={() => {
                              const next = page.nextCursor;
                              setAssignmentsPagination((prev) => {
                                const baseHistory =
                                  prev.projectId === activeProject ? prev.history : [];
                                const baseCursor =
                                  prev.projectId === activeProject ? prev.cursor : null;
                                if (!next || next === baseCursor || baseHistory.includes(next)) {
                                  return prev;
                                }
                                return {
                                  projectId: activeProject,
                                  cursor: next,
                                  history: [...baseHistory, baseCursor],
                                };
                              });
                            }}
                            data-testid="connectors-btn-page-suivante-2"
                          >
                            {t("ui.components.TimelinePanel.page_suivante_86b1be")}{" "}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </>
                )}
              </QueryStateView>
              {assignmentsRead.state === "error" && effectiveAssignmentsCursor ? (
                <div className="space-actions">
                  <Button
                    className="control-button"
                    onPress={() => {
                      setAssignmentsPagination({
                        projectId: activeProject,
                        cursor: null,
                        history: [],
                      });
                    }}
                    data-testid="connectors-btn-revenir-a-la-premiere-page-d-3"
                  >
                    {t("ui.spaces.ConnectorsSpace.revenir_a_la_premiere_page_d_c94f12")}{" "}
                  </Button>
                </div>
              ) : null}
              {k8sManaged && persistentInfo ? (
                <div
                  className="ui-wizard-info-box space-mt-2"
                  role="note"
                  data-testid="connectors-k8s-workspace-note"
                >
                  <span>
                    {t("ui.spaces.ConnectorsSpace.dans_cet_espace_confine_kube_979e87")}{" "}
                    <code className="mono">{persistentInfo.workspaceDir}</code>{" "}
                    {t("ui.spaces.ConnectorsSpace.ou_utilisez_un_connecteur_au_55b9d5")}{" "}
                  </span>
                </div>
              ) : (
                <>
                  {/* AUI-4674 : rappeler visiblement le préalable d'un compte actif dès le panneau Dossiers */}
                  {accountsRead.state === "loading" && accountsPage === undefined ? (
                    <p
                      className="catalog-caption"
                      role="status"
                      data-testid="connectors-folder-accounts-loading"
                    >
                      {t("ui.spaces.ConnectorsSpace.verification_des_comptes_con_f6a745")}{" "}
                    </p>
                  ) : accountsRead.state === "error" ? (
                    <p
                      className="catalog-caption"
                      role="alert"
                      data-testid="connectors-folder-accounts-error"
                    >
                      {t("ui.spaces.ConnectorsSpace.impossible_de_verifier_les_c_dcc723")}{" "}
                    </p>
                  ) : !hasAnyActiveAccount ? (
                    <p
                      className="catalog-caption"
                      role="note"
                      data-testid="connectors-folder-requires-account"
                    >
                      {t("ui.spaces.ConnectorsSpace.prealable_requis_connectez_d_4d9117")}{" "}
                    </p>
                  ) : unresolvedExplicitAccount ? (
                    <p
                      className="catalog-caption"
                      role="note"
                      data-testid="connectors-folder-unresolved-account"
                    >
                      {t("ui.spaces.ConnectorsSpace.le_compte_cible_dans_l_adres_e5ce4c")}{" "}
                    </p>
                  ) : null}
                  <CatalogDetails
                    title={t("ui.spaces.ConnectorsSpace.autoriser_un_dossier_en_lect_dcd665")}
                  >
                    <p className="catalog-caption">
                      {t("ui.spaces.ConnectorsSpace.indiquez_une_racine_document_bde286")}{" "}
                      <code className="mono">/Specs</code>{" "}
                      {t("ui.spaces.ConnectorsSpace.ou_un_dossier_de_votre_espac_2f7acf")}{" "}
                      {selectedActiveAccount
                        ? t("ui.spaces.ConnectorsSpace.compte_cible_p0_82ffec", {
                            p0: selectedName,
                          })
                        : ""}
                    </p>
                    <SmartField
                      label={t("ui.spaces.ConnectorsSpace.dossier_a_autoriser_a8fdd3")}
                      placeholder={t(
                        "ui.spaces.ConnectorsSpace.ex_specs_ou_racine_documenta_a22001",
                      )}
                      options={folderSuggestions}
                      value={allowedRoot}
                      onValueChange={setAllowedRoot}
                      allowCustomValue
                      disabled={busy || commandBlocked}
                      testId="connectors-field-dossier-a-autoriser"
                    />
                    {!selectedActiveAccount ? (
                      <p
                        className="catalog-caption"
                        role="note"
                        data-testid="assign-scope-no-account"
                      >
                        {accountsRead.state === "loading" && accountsPage === undefined
                          ? "Chargement des comptes connecteurs en cours…"
                          : accountsRead.state === "error"
                            ? t("ui.spaces.ConnectorsSpace.lecture_des_comptes_en_echec_1a8931")
                            : !hasAnyActiveAccount
                              ? t("ui.spaces.ConnectorsSpace.aucun_compte_connecteur_acti_ab4e8a")
                              : t("ui.spaces.ConnectorsSpace.selectionnez_un_compte_conne_b81d7b")}
                      </p>
                    ) : null}
                    <div className="space-actions">
                      <Button
                        className="control-button"
                        isDisabled={!canAssignScope}
                        onPress={() => {
                          if (!canAssignScope || !selectedActiveAccount) return;
                          void command.submit("AssignDocumentScope", {
                            projectId: activeProject,
                            payload: {
                              connector_account_id: selectedActiveAccount.id,
                              root: allowedRoot.trim(),
                              access_mode: "read_only",
                            },
                          });
                        }}
                        data-testid="connectors-btn-autoriser-ce-dossier"
                      >
                        {t("ui.spaces.ConnectorsSpace.autoriser_ce_dossier_65395f")}{" "}
                      </Button>
                    </div>
                  </CatalogDetails>
                </>
              )}
            </>
          ) : (
            <p className="catalog-empty" data-testid="connectors-view-selectionnez-un-projet-pour">
              {t("ui.spaces.ConnectorsSpace.selectionnez_un_projet_pour__d9ea44")}{" "}
            </p>
          )}
        </section>
      </div>
      <CommandFeedbackBox
        state={command.state}
        testId="connectors-command-feedback"
        onRetryPreserved={() => {
          void command.retryPreserved();
        }}
        onInspectReceipt={() => {
          void command.inspectReceipt();
        }}
      />
      <ParityOperationDrawer
        requireDiagnosticMode
        spaceId="settings"
        groupFilter={["PAR-SETTINGS-02"]}
        transport={transport}
        projectId={activeProject}
        defaultAggregateId={selectedAccount?.id ?? null}
      />
    </section>
  );
}
