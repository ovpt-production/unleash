// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { SmartField } from "../components/SmartField";
import { isK8sManagedWorkspace, resolvePersistentWorkspaceInfo } from "../ipc/enterpriseCatalog";
import { useRuntimeContext } from "../ipc/runtimeContext";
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

// AUI-0911 : couvrir l'ensemble des états de ConnectorAccountState et AccountConnectionState.
const states: ReadonlyMap<string, string> = new Map([
  ["connected", "Connecté"],
  ["active", "Actif"],
  ["user_action_required", "Autorisation attendue"],
  ["pending", "En attente"],
  ["auth_required", "Autorisation à renouveler"],
  ["access_unverified", "Accès à vérifier"],
  ["access_revoked", "Accès révoqué"],
  ["identity_mismatch", "Identité divergente"],
  ["disconnected", "Déconnecté"],
  ["cancelled", "Annulé"],
  ["canceled", "Annulé"],
  ["expired", "Expiré"],
  ["failed", "Échec"],
]);

const accountStateGuidance: ReadonlyMap<string, string> = new Map([
  ["auth_required", "Renouvelez l’autorisation de ce compte via « Ajouter un compte »."],
  [
    "access_revoked",
    "L’accès a été révoqué par le fournisseur ou localement : reconnectez le compte pour rétablir la lecture.",
  ],
  [
    "identity_mismatch",
    "L’identité distante ne correspond plus au compte enregistré : vérifiez le compte cible avant de reconnecter.",
  ],
  ["access_unverified", "Lancez « Vérifier la connexion » pour confirmer les droits effectifs."],
  ["disconnected", "Ce compte est déconnecté : lancez une nouvelle connexion pour le réactiver."],
]);

const assignmentStateLabels: ReadonlyMap<string, string> = new Map([
  ["active", "Actif"],
  ["removed", "Retiré"],
  ["access_revoked", "Accès révoqué"],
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
  if (mode === "read_only") return "Lecture seule";
  if (mode === "read_snapshot_pinned") return "Lecture de la version épinglée";
  if (mode === "read_write") return "Lecture et écriture";
  return "Accès non renseigné";
}

function ConnectionStatus({ status, scopes = [] }: { status: string; scopes?: readonly string[] }) {
  if (status === "active" || status === "connected") {
    const canRead = scopes.some((scope) => readScopes.has(scope));
    const canWrite = scopes.some((scope) => writeScopes.has(scope));
    const access = canWrite
      ? canRead
        ? " · lecture et écriture"
        : " · écriture"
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
  return <CatalogStatus label={states.get(status) ?? "État non renseigné"} tone={tone} />;
}

export function ConnectorsSpace({
  transport,
  projectId,
  projectName: explicitProjectName = null,
}: {
  transport: TransportAdapter;
  projectId?: string | null;
  projectName?: string | null;
}) {
  const runtime = useRuntimeContext();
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
  const [accountsPagination, setAccountsPagination] = useState<{
    readonly cursor: string | null;
    readonly history: readonly (string | null)[];
  }>({ cursor: null, history: [] });
  const [assignmentsPagination, setAssignmentsPagination] = useState<{
    readonly cursor: string | null;
    readonly history: readonly (string | null)[];
  }>({ cursor: null, history: [] });
  const [resourcesCursor, setResourcesCursor] = useState<string | null>(null);
  const [accumulatedResources, setAccumulatedResources] = useState<{
    readonly scopeKey: string;
    readonly items: readonly AccountResourceItem[];
  }>({ scopeKey: "", items: [] });
  const [selectedResourceId, setSelectedResourceId] = useState<string>("");
  const [allowedRoot, setAllowedRoot] = useState("");
  const [connectionId, setConnectionId] = useState<string | null>(null);
  const projectsDir = useProjectDirectory(transport, projectId, 0, projectId === undefined);
  const activeProject = projectId ?? projectsDir.selectedProjectId;
  const projectName = explicitProjectName ?? projectsDir.selectedProject?.name ?? null;

  useEffect(() => {
    setAssignmentsPagination({ cursor: null, history: [] });
    setSelectedResourceId("");
    setResourcesCursor(null);
    setAllowedRoot("");
  }, [activeProject]);

  const accountsReq = useMemo<GuiQueryInput>(
    () => ({
      project_id: null,
      payload: accountsPagination.cursor ? { opaque_cursor: accountsPagination.cursor } : {},
    }),
    [accountsPagination.cursor],
  );
  const emptyReq = useMemo<GuiQueryInput>(() => ({ project_id: null, payload: {} }), []);
  const assignReq = useMemo<GuiQueryInput | null>(
    () =>
      activeProject
        ? {
            project_id: activeProject,
            payload: assignmentsPagination.cursor
              ? { opaque_cursor: assignmentsPagination.cursor }
              : {},
          }
        : null,
    [activeProject, assignmentsPagination.cursor],
  );
  const connectionReq = useMemo<GuiQueryInput | null>(
    () => (connectionId ? { project_id: null, payload: { connection_id: connectionId } } : null),
    [connectionId],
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
    if (accountsRead.state !== "ready" || accountsRead.data.items.length === 0) return;
    setRememberedAccounts((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const account of accountsRead.data.items) {
        if (next.get(account.id) !== account) {
          next.set(account.id, account);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [accountsRead]);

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

  // AUI-4511, AUI-4514 & CLDB-453 : réinitialiser la pagination de ressources au changement de source ;
  // ne vider le dossier préparé que si l'on quitte un compte actif déjà sélectionné (AUI-4514),
  // afin de préserver un chemin saisi avant la sélection d'un compte actif (CLDB-453).
  useEffect(() => {
    setResourcesCursor(null);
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
              ...(resourcesCursor ? { opaque_cursor: resourcesCursor } : {}),
            },
          }
        : null,
    [activeProject, resourcesCursor, selectedActiveAccount],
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

  const nextAccountResourcesCursor =
    accountResourcesRead.state === "ready" ? accountResourcesRead.data.nextCursor : null;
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
            description: activeRoots.has(parentRef) ? "Déjà autorisé" : "Dossier du compte",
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
            description: activeRoots.has(resource.path) ? "Déjà autorisé" : "Dossier du compte",
          });
        }
      }
    }
    for (const root of activeRoots) {
      if (!optionsMap.has(root)) {
        optionsMap.set(root, { value: root, label: root, description: "Déjà autorisé" });
      }
    }
    return [...optionsMap.values()];
  }, [accountResources, activeAssignments, selectedActiveAccountId]);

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
    : "Compte documentaire";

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
        title="Connecteurs"
        description="Reliez vos documents à Unleash et choisissez les dossiers du projet."
        actions={
          <Button
            className="control-button"
            onPress={() => {
              refreshAccounts();
              refreshConnection();
            }}
          >
            Actualiser les comptes
          </Button>
        }
      />
      <div className="catalog-layout">
        <section className="catalog-pane" aria-label="Comptes documentaires connectés">
          <h3>Comptes connectés</h3>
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
                  ? `Le compte demandé (${explicitAccountId}) n’a pas encore été trouvé sur les pages chargées. Parcourez les pages suivantes ou effacez la sélection avant d’agir.`
                  : `Le compte demandé (${explicitAccountId}) est introuvable dans les comptes connectés. Les actions restent désactivées jusqu’à une sélection explicite.`}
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
                Effacer la sélection
              </Button>
            </div>
          ) : null}
          <QueryStateView
            reading={accountsRead}
            emptyCheck={(page) => page.items.length === 0}
            emptyLabel="Aucun compte connecté. Ajoutez Google Drive, OneDrive ou Notion."
            loadingLabel="Chargement des comptes…"
            errorLabel="Impossible de charger les comptes."
            onRetry={refreshAccounts}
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
                            if (selectedActiveAccount && selectedActiveAccount.id !== account.id) {
                              setAllowedRoot("");
                            }
                            setResourcesCursor(null);
                          }}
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
                            aria-label="Autorisations accordées"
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
                            Autorisations accordées non renseignées.
                          </p>
                        )}
                        <CatalogDetails title="Détails techniques du compte">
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
                  <div className="space-actions" aria-label="Pagination des comptes">
                    {accountsPagination.history.length > 0 ? (
                      <Button
                        className="control-button"
                        onPress={() => {
                          setAccountsPagination((prev) => ({
                            cursor: prev.history.at(-1) ?? null,
                            history: prev.history.slice(0, -1),
                          }));
                        }}
                      >
                        Page précédente
                      </Button>
                    ) : null}
                    {accountsPagination.cursor ? (
                      <Button
                        className="control-button"
                        onPress={() => {
                          setAccountsPagination({ cursor: null, history: [] });
                        }}
                      >
                        Première page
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
                      >
                        Page suivante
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
              >
                Revenir à la première page des comptes
              </Button>
            </div>
          ) : null}
          {connectionId ? (
            <section
              className="catalog-stack"
              aria-label="Connexion en cours"
              data-testid="connector-connection-tracker"
            >
              <h4>Suivi de la connexion</h4>
              <QueryStateView
                reading={connection}
                emptyCheck={() => false}
                emptyLabel=""
                loadingLabel="Lecture de l’état de la connexion…"
                errorLabel="Statut de la connexion indisponible."
                onRetry={refreshConnection}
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
                                >
                                  Ouvrir la page d’autorisation
                                </Button>
                              ) : null}
                              <a
                                href={data.consentUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="control-button control-button-primary"
                                data-testid="connector-consent-link"
                              >
                                Poursuivre l’autorisation dans le navigateur
                              </a>
                              <Button className="control-button" onPress={refreshConnection}>
                                Vérifier l’avancement
                              </Button>
                            </div>
                            <input
                              aria-label="Adresse d’autorisation OAuth"
                              className="control-input mono"
                              readOnly
                              value={data.consentUrl}
                            />
                          </div>
                        ) : (
                          <p
                            className="catalog-caption"
                            role="note"
                            data-testid="connector-consent-instructions"
                          >
                            {!remoteOauthAllowed
                              ? "L’autorisation OAuth interactive depuis ce navigateur distant est désactivée : finalisez la connexion depuis le poste hôte local ou demandez à l’administrateur de configurer la référence de secret."
                              : "Aucune adresse de consentement externe n’a été fournie par le service : actualisez l’état ou vérifiez la configuration du fournisseur."}
                          </p>
                        )
                      ) : null}
                      {data.state === "user_action_required" && expiresLabel ? (
                        <p className="catalog-caption">Expire le {expiresLabel}.</p>
                      ) : null}
                      {data.state === "expired" ? (
                        <p className="catalog-caption">
                          La tentative a expiré : relancez une connexion dans « Ajouter un compte ».
                        </p>
                      ) : null}
                      {data.failureReasonCode ? (
                        <p
                          className="catalog-caption mono"
                          data-testid="connector-failure-reason-code"
                        >
                          Code d’échec : {data.failureReasonCode}
                        </p>
                      ) : null}
                      {isTerminal ? (
                        <div className="space-actions">
                          <Button
                            className="control-button"
                            onPress={() => {
                              setConnectionId(null);
                            }}
                          >
                            Fermer ce suivi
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
                  >
                    Annuler la tentative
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
                    label="Document à synchroniser"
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
                  />
                  {nextAccountResourcesCursor ? (
                    <div className="space-actions">
                      <Button
                        className="control-button"
                        data-testid="connector-resources-load-more"
                        isDisabled={accountResourcesRead.state === "loading"}
                        onPress={() => {
                          setResourcesCursor(nextAccountResourcesCursor);
                        }}
                      >
                        Charger plus de documents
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
                  <span>Impossible de charger la liste des documents de ce compte.</span>
                  <div className="space-actions">
                    <Button className="control-button" onPress={refreshResources}>
                      Réessayer la lecture des documents
                    </Button>
                    {resourcesCursor ? (
                      <Button
                        className="control-button"
                        onPress={() => {
                          setResourcesCursor(null);
                        }}
                      >
                        Revenir à la première page des documents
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
                >
                  Vérifier la connexion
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
                >
                  {selectedResource
                    ? `Synchroniser « ${selectedResource.title} »`
                    : "Actualiser le premier document admissible"}
                </Button>
              </div>
              {!selectedActiveAccount ? (
                <p
                  className="catalog-caption"
                  role="note"
                  data-testid="connector-sync-inactive-notice"
                >
                  {accountStateGuidance.get(selectedAccount.status) ??
                    `Le compte ${selectedName} n’est pas actif : reconnectez-le via « Ajouter un compte » avant de lancer une synchronisation.`}
                </p>
              ) : !activeProject ? (
                <p className="catalog-caption">
                  Sélectionnez un projet actif pour synchroniser un document de {selectedName}.
                </p>
              ) : !selectedResource ? (
                <p className="catalog-caption">
                  Sans document spécifique listé, la synchronisation cible le premier document
                  accessible pour {selectedName}.
                </p>
              ) : null}
              <CatalogDetails title={`Déconnecter ${selectedName}`}>
                <p className="catalog-caption">
                  Retirer le compte « {selectedName} » de cette installation d’Unleash.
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
                  >
                    Déconnecter localement
                  </Button>
                </div>
              </CatalogDetails>
            </section>
          ) : null}
        </section>

        <section className="catalog-pane" aria-label="Dossiers autorisés">
          <h3>Dossiers du projet</h3>
          {!projectsDir.isGlobal && projectId === undefined && projectsDir.projects.length > 1 ? (
            <SmartField
              label="Projet cible des portées"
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
            />
          ) : null}
          {activeProject ? (
            <>
              <CatalogSteps
                label="Source et périmètre de synchronisation"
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
                emptyLabel="Aucun dossier autorisé pour ce projet."
                loadingLabel="Chargement des dossiers…"
                errorLabel="Impossible de lire les dossiers autorisés."
                onRetry={refreshAssignments}
              >
                {(page) => (
                  <>
                    {activeAssignments.length > 0 ? (
                      <ul className="catalog-list" aria-label="Affectations actives">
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
                                    : "Dossier autorisé"}
                                  {accountCaption ? ` · ${accountCaption}` : ""}
                                </span>
                              </div>
                              <CatalogStatus label={accessModeLabel(item.mode)} tone="success" />
                            </li>
                          );
                        })}
                      </ul>
                    ) : (
                      <p className="space-empty-note">Aucun dossier actif pour ce projet.</p>
                    )}
                    {inactiveAssignments.length > 0 ? (
                      <CatalogDetails title="Affectations retirées ou révoquées">
                        <ul className="catalog-list" aria-label="Historique des affectations">
                          {inactiveAssignments.map((item) => (
                            <li key={item.id} className="catalog-row">
                              <div className="catalog-row-name">
                                <strong>{item.root}</strong>
                                <span className="catalog-caption">
                                  {item.targetKind === "resource"
                                    ? "Ressource individuelle"
                                    : "Dossier"}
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
                    {page.nextCursor || assignmentsPagination.cursor ? (
                      <div className="space-actions" aria-label="Pagination des affectations">
                        {assignmentsPagination.history.length > 0 ? (
                          <Button
                            className="control-button"
                            onPress={() => {
                              setAssignmentsPagination((prev) => ({
                                cursor: prev.history.at(-1) ?? null,
                                history: prev.history.slice(0, -1),
                              }));
                            }}
                          >
                            Page précédente
                          </Button>
                        ) : null}
                        {assignmentsPagination.cursor ? (
                          <Button
                            className="control-button"
                            onPress={() => {
                              setAssignmentsPagination({ cursor: null, history: [] });
                            }}
                          >
                            Première page
                          </Button>
                        ) : null}
                        {page.nextCursor ? (
                          <Button
                            className="control-button"
                            onPress={() => {
                              const next = page.nextCursor;
                              setAssignmentsPagination((prev) => ({
                                cursor: next,
                                history: [...prev.history, prev.cursor],
                              }));
                            }}
                          >
                            Page suivante
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </>
                )}
              </QueryStateView>
              {assignmentsRead.state === "error" && assignmentsPagination.cursor ? (
                <div className="space-actions">
                  <Button
                    className="control-button"
                    onPress={() => {
                      setAssignmentsPagination({ cursor: null, history: [] });
                    }}
                  >
                    Revenir à la première page des dossiers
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
                    Dans cet espace confiné Kubernetes, l’accès par chemin disque local est
                    désactivé. Déposez vos documents directement dans votre dossier persistant{" "}
                    <code className="mono">{persistentInfo.workspaceDir}</code> ou utilisez un
                    connecteur autorisé.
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
                      Vérification des comptes connectés en cours…
                    </p>
                  ) : accountsRead.state === "error" ? (
                    <p
                      className="catalog-caption"
                      role="alert"
                      data-testid="connectors-folder-accounts-error"
                    >
                      Impossible de vérifier les comptes connectés : réessayez la lecture dans «
                      Comptes connectés » avant d’autoriser un dossier.
                    </p>
                  ) : !hasAnyActiveAccount ? (
                    <p
                      className="catalog-caption"
                      role="note"
                      data-testid="connectors-folder-requires-account"
                    >
                      Préalable requis : connectez d’abord un compte actif dans « Comptes connectés
                      » avant d’autoriser un dossier pour ce projet.
                    </p>
                  ) : unresolvedExplicitAccount ? (
                    <p
                      className="catalog-caption"
                      role="note"
                      data-testid="connectors-folder-unresolved-account"
                    >
                      Le compte ciblé dans l’adresse est introuvable : sélectionnez un compte actif
                      ou effacez la sélection avant d’autoriser un dossier.
                    </p>
                  ) : null}
                  <CatalogDetails title="Autoriser un dossier en lecture">
                    <p className="catalog-caption">
                      Indiquez une racine documentaire du fournisseur (ex.{" "}
                      <code className="mono">/Specs</code> ou un dossier de votre espace distant,
                      distinct d’un chemin local sur votre poste).
                      {selectedActiveAccount ? ` Compte cible : ${selectedName}.` : ""}
                    </p>
                    <SmartField
                      label="Dossier à autoriser"
                      placeholder="Ex. /Specs ou racine documentaire du fournisseur"
                      options={folderSuggestions}
                      value={allowedRoot}
                      onValueChange={setAllowedRoot}
                      allowCustomValue
                      disabled={busy || commandBlocked}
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
                            ? "Lecture des comptes en échec : réessayez avant d’autoriser un dossier."
                            : !hasAnyActiveAccount
                              ? "Aucun compte connecteur actif : ajoutez d’abord un compte dans « Comptes connectés »."
                              : "Sélectionnez un compte connecteur actif avant d’autoriser un dossier."}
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
                      >
                        Autoriser ce dossier
                      </Button>
                    </div>
                  </CatalogDetails>
                </>
              )}
            </>
          ) : (
            <p className="catalog-empty">
              Sélectionnez un projet pour consulter ses dossiers autorisés.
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
        spaceId="settings"
        groupFilter={["PAR-SETTINGS-02"]}
        transport={transport}
        projectId={activeProject}
        defaultAggregateId={selectedAccount?.id ?? null}
      />
    </section>
  );
}
