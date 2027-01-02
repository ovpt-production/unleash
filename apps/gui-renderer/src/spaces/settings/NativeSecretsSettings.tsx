// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo, useState } from "react";
import { Button } from "react-aria-components";
import { ExternalLink, Lock } from "lucide-react";
import { SmartField } from "../../components/SmartField";
import { FilterableSelect } from "../../components/ui/FilterableSelect";
import { isEnterprisePolicyLocked, resolveAiGuardProvidersUrl } from "../../ipc/enterpriseCatalog";
import { isWorkspaceScopedMultiTenant, useRuntimeContext } from "../../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../../ipc/types";
import { useIpcRead } from "../../ipc/useIpcRead";
import { newUuid } from "../../ipc/uuid";
import {
  CommandFeedbackBox,
  InlineConfirmDialog,
  QueryStateView,
  asOptionalRecord,
  decodeSecretRefs,
  decodeRecordList,
  extractErrorDetails,
  formatEnumLabel,
  isValidUuid,
  readOptionalString,
  readString,
  useProjectDirectory,
  useSpaceCommand,
} from "../shared";
import { t, useI18n } from "../../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../../components/ui/UiDisclosure";

type SecretRefItem = ReturnType<typeof decodeSecretRefs>[number];

type SecretRefsPage = {
  readonly items: SecretRefItem[];
  readonly nextCursor: string | null;
};

function decodeSecretRefsPage(value: unknown): SecretRefsPage {
  const rec = asOptionalRecord(value);
  const nextCursor = rec
    ? (readOptionalString(rec, "next_cursor") ?? readOptionalString(rec, "opaque_cursor"))
    : null;
  return {
    items: decodeSecretRefs(value),
    nextCursor,
  };
}

function isRevokedStatus(status: string): boolean {
  return status === "revoked_local" || status === "revoked_remote";
}

function decodeConnectorTargets(value: unknown) {
  return decodeRecordList(value, ["accounts", "connectors", "items"]).flatMap((record) => {
    const id = readOptionalString(record, "account_id");
    return id && record.provider === "notion"
      ? [
          {
            id,
            label: readString(record, "display_name", "Compte Notion"),
            status: readString(record, "status", ""),
          },
        ]
      : [];
  });
}

export function NativeSecretsSettings({ transport }: { transport: TransportAdapter }) {
  useI18n();
  const runtime = useRuntimeContext();
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const managedModelsOnly =
    !runtime.allowLocalApiKeys ||
    isEnterprisePolicyLocked(runtime.remoteSession) ||
    runtime.persistentWorkspace !== null;
  const aiGuardProvidersUrl = resolveAiGuardProvidersUrl(runtime.remoteSession);
  const isRemoteWebWithoutNativeVault =
    managedModelsOnly || (runtime.runtimeMode === "web" && !transport.completeNativeSecretImport);
  const [attempt, setAttempt] = useState(0);
  const [connectorsAttempt, setConnectorsAttempt] = useState(0);
  const [cursor, setCursor] = useState<string | null>(null);
  const [cursorHistory, setCursorHistory] = useState<Array<string | null>>([]);
  const [confirmRevokeTarget, setConfirmRevokeTarget] = useState<SecretRefItem | null>(null);
  const [targetPreset, setTargetPreset] = useState<"native_os_prompt" | "connector">(
    "native_os_prompt",
  );
  const [namespace, setNamespace] = useState("providers.openai");
  const [purpose, setPurpose] = useState("api_key");
  const [newConnectorId, setNewConnectorId] = useState(() => newUuid());
  const [selectedConnectorId, setConnectorTargetId] = useState<string | null>(null);
  const connectorTargetId = selectedConnectorId ?? newConnectorId;
  const [selectedRefId, setSelectedRefId] = useState<string | null>(null);
  const [nativeImportInFlight, setNativeImportInFlight] = useState(false);
  const [nativeSecretStatus, setNativeSecretStatus] = useState<{
    readonly kind: "pending" | "completed" | "error";
    readonly message: string;
  } | null>(null);
  const emptyReq = useMemo<GuiQueryInput>(() => ({ project_id: null, payload: {} }), []);
  const secretRefsReq = useMemo<GuiQueryInput>(
    () => ({
      project_id: null,
      payload: cursor ? { opaque_cursor: cursor } : {},
    }),
    [cursor],
  );
  const { projects } = useProjectDirectory(transport, null, attempt);
  const projectNames = useMemo(
    () => new Map(projects.map(({ id, name }) => [id, name])),
    [projects],
  );
  const connectors = useIpcRead(
    transport,
    "ListConnectorAccounts",
    targetPreset === "connector" && !workspaceScoped ? emptyReq : null,
    decodeConnectorTargets,
    attempt + connectorsAttempt,
  );
  const connectorOptions = !workspaceScoped && connectors.state === "ready" ? connectors.data : [];
  const secretRefsRead = useIpcRead(
    transport,
    "GetSecretReferenceStatus",
    secretRefsReq,
    decodeSecretRefsPage,
    attempt,
  );
  const refresh = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);
  const cmd = useSpaceCommand(transport, () => {
    refresh();
  });

  const refs = useMemo(
    () => (secretRefsRead.state === "ready" ? secretRefsRead.data.items : []),
    [secretRefsRead],
  );
  // Exiger un choix explicite avant toute révocation (aucune présélection silencieuse).
  const selectedRef = selectedRefId
    ? (refs.find((reference) => reference.refId === selectedRefId) ?? null)
    : null;
  const pinnedRevokeRef =
    confirmRevokeTarget &&
    selectedRef &&
    confirmRevokeTarget.refId === selectedRef.refId &&
    confirmRevokeTarget.revision === selectedRef.revision &&
    confirmRevokeTarget.scopeKind === selectedRef.scopeKind &&
    confirmRevokeTarget.scopeId === selectedRef.scopeId &&
    !isRevokedStatus(selectedRef.status)
      ? selectedRef
      : null;
  const selectedAlreadyRevoked = selectedRef ? isRevokedStatus(selectedRef.status) : false;
  const revocableUuid = selectedRef?.aggregateId ?? null;
  const revocationProjectId = selectedRef?.scopeKind === "project" ? selectedRef.scopeId : null;
  const knownRevocationScope =
    selectedRef?.scopeKind === "user"
      ? Boolean(selectedRef.scopeId)
      : isValidUuid(revocationProjectId ?? "");
  const describeScope = (item: SecretRefItem): string =>
    item.scopeKind === "user"
      ? t("ui.spaces.settings.NativeSecretsSettings.utilisateur_0b20cd")
      : item.scopeKind === "project" && item.scopeId
        ? t("ui.spaces.settings.GuardSettings.projet_p0_5f6752", {
            p0: projectNames.get(item.scopeId) ?? "Nom indisponible",
          })
        : t("ui.spaces.settings.NativeSecretsSettings.portee_indisponible_f4e659");
  const describeDestination = (item: SecretRefItem): string => {
    if (item.targetKind && item.targetId) {
      return `${formatEnumLabel(item.targetKind)} (${item.targetId})`;
    }
    if (item.targetKind) return formatEnumLabel(item.targetKind);
    if (item.targetId) return item.targetId;
    return t("ui.spaces.settings.NativeSecretsSettings.non_precisee_d47b06");
  };

  const submitting = cmd.state.kind === "submitting";
  const pendingOperation = cmd.state.kind === "submitting" ? cmd.state.operation : null;
  const connectorTargetValid =
    targetPreset !== "connector" || isValidUuid(connectorTargetId.trim());
  const importControlsLocked = readOnlySession || nativeImportInFlight;

  return (
    <section
      className="panel-card space-panel"
      aria-label={t("ui.spaces.settings.NativeSecretsSettings.import_natif_de_secrets_os_6b7df6")}
    >
      <div className="panel-header">
        <div>
          <h3 className="panel-title">
            {t("ui.spaces.settings.NativeSecretsSettings.coffre_de_secrets_2dda68")}
          </h3>
          <p className="space-subtitle">
            {managedModelsOnly
              ? t("ui.spaces.settings.NativeSecretsSettings.modeles_geres_par_votre_orga_2baf77")
              : isRemoteWebWithoutNativeVault
                ? t("ui.spaces.settings.NativeSecretsSettings.mode_web_securise_vos_cles_a_2e4c4b")
                : t("ui.spaces.settings.NativeSecretsSettings.les_imports_utilisateur_pass_acfa26")}
          </p>
        </div>
        <Button
          className="control-button"
          onPress={refresh}
          data-testid="native-secrets-settings-btn-actualiser-les-references"
        >
          {t("ui.spaces.settings.NativeSecretsSettings.actualiser_les_references_12f0c5")}{" "}
        </Button>
      </div>

      <QueryStateView
        reading={secretRefsRead}
        emptyCheck={(page) => page.items.length === 0}
        emptyLabel={
          cursor !== null
            ? t("ui.spaces.settings.NativeSecretsSettings.aucune_reference_de_secret_s_d0f8c6")
            : t("ui.spaces.settings.NativeSecretsSettings.aucune_reference_de_secret_e_acaf25")
        }
        onRetry={refresh}
        testId="native-secrets-settings-query-item-l203"
      >
        {(page) => (
          <>
            {page.nextCursor !== null ? (
              <p
                className="space-muted space-mb-1"
                role="status"
                data-testid="secrets-partial-note"
              >
                {t("ui.components.ProviderProfilesPanel.page_fb0627")}{" "}
                {String(cursorHistory.length + 1)}{" "}
                {t(
                  "ui.spaces.settings.NativeSecretsSettings.d_autres_references_sont_dis_b014b2",
                )}{" "}
              </p>
            ) : cursorHistory.length > 0 ? (
              <p
                className="space-muted space-mb-1"
                role="status"
                data-testid="secrets-partial-note"
              >
                {t("ui.components.ProviderProfilesPanel.page_fb0627")}{" "}
                {String(cursorHistory.length + 1)}{" "}
                {t("ui.spaces.settings.NativeSecretsSettings.derniere_page_b0d2c3")}{" "}
              </p>
            ) : null}
            <ul className="space-list">
              {page.items.map((item) => (
                <li
                  key={item.refId}
                  className="space-list-row"
                  data-selected={selectedRef?.refId === item.refId}
                >
                  <div>
                    <strong>{item.namespace}</strong>
                    {item.purpose ? (
                      <p className="space-subtitle">{formatEnumLabel(item.purpose)}</p>
                    ) : null}
                    <p className="space-subtitle">{describeScope(item)}</p>
                    {item.targetKind || item.targetId ? (
                      <p className="space-subtitle">
                        {t("ui.spaces.settings.NativeSecretsSettings.destination_60e66b")}{" "}
                        {describeDestination(item)}
                      </p>
                    ) : null}
                    <UiDisclosure className="local-disclosure">
                      <UiDisclosureSummary data-testid="native-secrets-settings-disclosure-technical-details">
                        {t("topbar.technicalDetails")}
                      </UiDisclosureSummary>
                      <p className="mono">{item.refId}</p>
                      {item.scopeKind === "project" && item.scopeId ? (
                        <p className="mono">
                          {t("ui.components.WorkflowRunPanel.projet_a9de3a")} {item.scopeId}
                        </p>
                      ) : null}
                      {item.targetKind ? <p>{formatEnumLabel(item.targetKind)}</p> : null}
                      {item.targetId ? <p className="mono">{item.targetId}</p> : null}
                    </UiDisclosure>
                  </div>
                  <div className="header-meta">
                    <span
                      className={item.status === "active" ? "badge badge-success" : "badge"}
                      data-testid="native-secrets-settings-badge-item-l270"
                    >
                      {formatEnumLabel(item.status)}
                    </span>
                    <Button
                      className="control-button"
                      aria-pressed={selectedRef?.refId === item.refId}
                      onPress={() => {
                        setSelectedRefId(item.refId);
                        setConfirmRevokeTarget(null);
                      }}
                      data-testid="native-secrets-settings-btn-selectionner"
                    >
                      {t("ui.spaces.TerminalsSpace.selectionner_ab31a3")}{" "}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
            {cursorHistory.length > 0 || page.nextCursor !== null ? (
              <div className="space-actions space-mt-2" data-testid="secrets-pagination">
                <Button
                  className="control-button"
                  isDisabled={cursorHistory.length === 0}
                  onPress={() => {
                    const prev = cursorHistory[cursorHistory.length - 1] ?? null;
                    setCursorHistory((hist) => hist.slice(0, -1));
                    setCursor(prev);
                    setSelectedRefId(null);
                    setConfirmRevokeTarget(null);
                  }}
                  data-testid="native-secrets-settings-btn-page-precedente"
                >
                  {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
                </Button>
                <Button
                  className="control-button"
                  isDisabled={page.nextCursor === null}
                  onPress={() => {
                    if (!page.nextCursor) return;
                    setCursorHistory((hist) => [...hist, cursor]);
                    setCursor(page.nextCursor);
                    setSelectedRefId(null);
                    setConfirmRevokeTarget(null);
                  }}
                  data-testid="native-secrets-settings-btn-page-suivante"
                >
                  {t("ui.components.TimelinePanel.page_suivante_86b1be")}{" "}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </QueryStateView>

      {secretRefsRead.state === "error" && (cursor !== null || cursorHistory.length > 0) ? (
        <div
          className="space-actions space-mt-2"
          role="status"
          data-testid="secrets-error-pagination"
        >
          <Button
            className="control-button"
            onPress={() => {
              const prev = cursorHistory[cursorHistory.length - 1] ?? null;
              setCursorHistory((hist) => hist.slice(0, -1));
              setCursor(prev);
            }}
            data-testid="native-secrets-settings-btn-page-precedente-2"
          >
            {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
          </Button>
          <Button
            className="control-button"
            onPress={() => {
              setCursorHistory([]);
              setCursor(null);
            }}
            data-testid="native-secrets-settings-btn-premiere-page"
          >
            {t("ui.components.ProviderProfilesPanel.premiere_page_809f48")}{" "}
          </Button>
        </div>
      ) : null}

      {isRemoteWebWithoutNativeVault ? (
        <div
          className="ui-wizard-info-box space-mt-2"
          role="note"
          data-testid={
            managedModelsOnly ? "managed-secrets-aifm-notice" : "web-secrets-isolation-notice"
          }
        >
          <Lock size={15} strokeWidth={2} aria-hidden="true" />
          <span>
            {managedModelsOnly
              ? t("ui.spaces.settings.NativeSecretsSettings.modeles_geres_par_votre_orga_490490")
              : readOnlySession
                ? t("ui.spaces.settings.NativeSecretsSettings.mode_consultation_lecture_se_839a80")
                : t("ui.spaces.settings.NativeSecretsSettings.l_import_interactif_de_nouve_006c9f")}
          </span>
          {managedModelsOnly && aiGuardProvidersUrl ? (
            <a
              href={aiGuardProvidersUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="control-button control-button-primary"
              data-testid="secrets-aiguard-providers-link"
            >
              <span>
                {t("ui.spaces.settings.NativeSecretsSettings.gerer_les_cles_dans_ai_guard_2bb17a")}
              </span>
              <ExternalLink size={14} strokeWidth={1.85} aria-hidden="true" />
            </a>
          ) : null}
        </div>
      ) : (
        <>
          <div className="space-inline-form">
            <FilterableSelect
              label={t("ui.spaces.settings.NativeSecretsSettings.type_de_secret_b1a8d2")}
              value={targetPreset}
              disabled={importControlsLocked}
              options={[
                { value: "native_os_prompt", label: "Clé API générale" },
                { value: "connector", label: "Jeton de connecteur Notion" },
              ]}
              onChange={(next) => {
                if (importControlsLocked) return;
                if (next === "connector") {
                  setTargetPreset("connector");
                  setNamespace("connectors");
                  setPurpose("connector_auth");
                } else {
                  setTargetPreset("native_os_prompt");
                  setNamespace("providers.openai");
                  setPurpose("api_key");
                }
              }}
              testIdPrefix="native-secrets-settings-fselect-item-l383"
            />
            {targetPreset === "connector" && !workspaceScoped ? (
              <SmartField
                label={t("ui.spaces.settings.NativeSecretsSettings.compte_notion_5f12f8")}
                value={connectors.state === "ready" ? connectorTargetId : ""}
                loading={connectors.state === "loading"}
                options={
                  connectors.state === "ready"
                    ? [
                        ...connectorOptions.map(({ id, label, status }) => ({
                          value: id,
                          label,
                          description: formatEnumLabel(status),
                          keywords: [id],
                        })),
                        { value: newConnectorId, label: "Nouveau compte Notion" },
                      ]
                    : []
                }
                emptyMessage={
                  connectors.state === "error"
                    ? t(
                        "ui.spaces.settings.NativeSecretsSettings.catalogue_des_comptes_notion_4b6b6f",
                      )
                    : t(
                        "ui.spaces.settings.NativeSecretsSettings.aucun_compte_notion_trouve_7c1ff5",
                      )
                }
                disabled={importControlsLocked || connectors.state !== "ready"}
                onValueChange={(id) => {
                  if (importControlsLocked) return;
                  setConnectorTargetId(id || null);
                }}
                testId="native-secrets-settings-field-compte-notion"
              />
            ) : null}
          </div>
          {targetPreset === "connector" && workspaceScoped ? (
            <p
              role="note"
              className="space-muted space-mt-1"
              data-testid="notion-connectors-workspace-scope-notice"
            >
              {t("workspaceScope.connectorsUnavailable")}
            </p>
          ) : targetPreset === "connector" && connectors.state === "loading" ? (
            <p
              role="status"
              className="space-muted space-mt-1"
              data-testid="notion-connectors-loading"
            >
              {t(
                "ui.spaces.settings.NativeSecretsSettings.chargement_des_comptes_notio_3533cf",
              )}{" "}
            </p>
          ) : targetPreset === "connector" && connectors.state === "error" ? (
            <div
              role="alert"
              className="space-error-box space-mt-1"
              data-testid="notion-connectors-error"
            >
              <span>
                {t(
                  "ui.spaces.settings.NativeSecretsSettings.impossible_de_charger_la_lis_4810eb",
                )}{" "}
              </span>
              <Button
                className="control-button"
                isDisabled={importControlsLocked}
                onPress={() => {
                  setConnectorsAttempt((n) => n + 1);
                }}
                data-testid="native-secrets-settings-btn-reessayer-le-catalogue-notio"
              >
                {t(
                  "ui.spaces.settings.NativeSecretsSettings.reessayer_le_catalogue_notio_ed1a6c",
                )}{" "}
              </Button>
            </div>
          ) : null}
          <UiDisclosure className="local-disclosure">
            <UiDisclosureSummary data-testid="native-secrets-settings-disclosure-parametres-avances-de-l-impo">
              {t("ui.spaces.settings.NativeSecretsSettings.parametres_avances_de_l_impo_aa8b0b")}
            </UiDisclosureSummary>
            <div className="space-form-grid">
              <label className="space-field">
                <span>{t("ui.spaces.settings.NativeSecretsSettings.espace_de_noms_4d5087")}</span>
                <input
                  aria-label={t("ui.spaces.settings.NativeSecretsSettings.espace_de_noms_4d5087")}
                  className="control-input mono"
                  value={namespace}
                  disabled={importControlsLocked}
                  onChange={(e) => {
                    setNamespace(e.currentTarget.value);
                  }}
                  data-testid="native-secrets-settings-input-espace-de-noms"
                />
              </label>
              <label className="space-field">
                <span>Usage</span>
                <input
                  aria-label="Usage"
                  className="control-input mono"
                  value={purpose}
                  disabled={importControlsLocked}
                  onChange={(e) => {
                    setPurpose(e.currentTarget.value);
                  }}
                  data-testid="native-secrets-settings-input-usage"
                />
              </label>
              {targetPreset === "connector" ? (
                <label className="space-field">
                  <span>{t("topbar.accountId")}</span>
                  <input
                    aria-label={t("topbar.accountId")}
                    className="control-input mono"
                    value={connectorTargetId}
                    disabled={importControlsLocked}
                    onChange={(e) => {
                      setConnectorTargetId(e.currentTarget.value);
                    }}
                    data-testid="native-secrets-settings-input-account-id"
                  />
                </label>
              ) : null}
            </div>
            {targetPreset === "connector" ? (
              <Button
                className="control-button space-mt-2"
                isDisabled={importControlsLocked || connectors.state !== "ready"}
                onPress={() => {
                  if (importControlsLocked) return;
                  setNewConnectorId(newUuid());
                  setConnectorTargetId(null);
                }}
                data-testid="native-secrets-settings-btn-preparer-un-nouveau-compte"
              >
                {t(
                  "ui.spaces.settings.NativeSecretsSettings.preparer_un_nouveau_compte_99557a",
                )}{" "}
              </Button>
            ) : null}
          </UiDisclosure>
        </>
      )}

      <div className="space-actions space-mt-2">
        {!isRemoteWebWithoutNativeVault ? (
          <Button
            className="control-button control-button-primary"
            isPending={
              nativeImportInFlight ||
              (pendingOperation !== null && pendingOperation !== "RevokeSecretReference")
            }
            isDisabled={
              readOnlySession ||
              submitting ||
              !connectorTargetValid ||
              nativeImportInFlight ||
              (targetPreset === "connector" && connectors.state !== "ready")
            }
            onPress={() => {
              if (
                readOnlySession ||
                submitting ||
                !connectorTargetValid ||
                nativeImportInFlight ||
                (targetPreset === "connector" && connectors.state !== "ready")
              ) {
                return;
              }
              const cleanTargetId = connectorTargetId.trim();
              const isConnector = targetPreset === "connector";
              const importSessionId = newUuid();
              const cleanNamespace =
                namespace.trim() || (isConnector ? "connectors" : "providers.openai");
              const cleanPurpose = purpose.trim() || (isConnector ? "connector_auth" : "api_key");
              const resolvedTargetKind = isConnector ? "connector" : "native_os_prompt";
              const resolvedTargetId = isConnector ? cleanTargetId : importSessionId;
              const boundSecretRefId = importSessionId;
              const matchedConnector = isConnector
                ? connectorOptions.find((account) => account.id === cleanTargetId)
                : undefined;
              const targetSummary = isConnector
                ? `${matchedConnector?.label ?? "Nouveau compte Notion"} (${cleanNamespace} · ${cleanPurpose})`
                : `Clé API ${cleanNamespace} (${cleanPurpose})`;

              setNativeImportInFlight(true);
              setNativeSecretStatus({
                kind: "pending",
                message: `Ouverture de la fenêtre sécurisée pour « ${targetSummary} »…`,
              });

              void (async () => {
                try {
                  const beginReceipt = await cmd.submitReceipt("BeginSecretImport", {
                    projectId: null,
                    aggregateId: importSessionId,
                    expectedRevision: 0,
                    payload: isConnector
                      ? {
                          namespace: cleanNamespace,
                          purpose: cleanPurpose,
                          secret_kind: "bearer_token",
                          target_kind: "connector",
                          target_id: cleanTargetId,
                        }
                      : {
                          namespace: cleanNamespace,
                          purpose: cleanPurpose,
                          target_kind: "native_os_prompt",
                        },
                  });
                  if (!beginReceipt) {
                    setNativeSecretStatus({
                      kind: "error",
                      message: `La session d’import pour « ${targetSummary} » n’a pas pu être initialisée auprès du service local.`,
                    });
                    return;
                  }

                  if (!transport.completeNativeSecretImport) {
                    setNativeSecretStatus({
                      kind: "pending",
                      message: `Session d’import ouverte pour « ${targetSummary} » en attente de capture sécurisée côté système.`,
                    });
                    return;
                  }

                  setNativeSecretStatus({
                    kind: "pending",
                    message: `Session ouverte pour « ${targetSummary} » — attente de saisie masquée dans la fenêtre système…`,
                  });

                  const outcome = await transport.completeNativeSecretImport({
                    import_session_id: importSessionId,
                    secret_ref_id: boundSecretRefId,
                    prompt_label: `${cleanNamespace} (${cleanPurpose})`,
                    purpose: cleanPurpose,
                    max_bytes: null,
                  });

                  if (outcome.state !== "completed") {
                    const stateMessage =
                      outcome.state === "cancelled"
                        ? `Import annulé par l’opérateur pour « ${targetSummary} » : aucun secret enregistré.`
                        : outcome.state === "no_interactive_channel"
                          ? `Aucun canal interactif système disponible pour « ${targetSummary} ». Ouvrez l’application bureau Unleash ou gérez vos fournisseurs dans AI-Guard.`
                          : outcome.state === "empty_rejected"
                            ? `Entrée vide rejetée pour « ${targetSummary} » : aucun secret enregistré.`
                            : `Secret trop volumineux (> 64 Kio) pour « ${targetSummary} » : rejeté et effacé.`;
                    setNativeSecretStatus({
                      kind: "error",
                      message: stateMessage,
                    });
                    return;
                  }

                  const opaqueRef = outcome.secret_ref_id;
                  const bindReceipt = await cmd.submitReceipt("SetSecretReference", {
                    projectId: null,
                    aggregateId: boundSecretRefId,
                    expectedRevision: 0,
                    payload: {
                      secret_ref_id: boundSecretRefId,
                      opaque_secret_ref: opaqueRef,
                      target_kind: resolvedTargetKind,
                      target_id: resolvedTargetId,
                      reason: "Capture sécurisée système confirmée",
                    },
                  });
                  if (bindReceipt) {
                    setNativeSecretStatus({
                      kind: "completed",
                      message: `Référence enregistrée dans le coffre pour « ${targetSummary} ».`,
                    });
                  } else {
                    setNativeSecretStatus({
                      kind: "error",
                      message: `Secret capturé côté système pour « ${targetSummary} », mais échec d’enregistrement de la référence côté service local.`,
                    });
                  }
                } catch (err) {
                  setNativeSecretStatus({
                    kind: "error",
                    message: `Import sécurisé interrompu pour « ${targetSummary} » : ${extractErrorDetails(err).message}`,
                  });
                } finally {
                  setNativeImportInFlight(false);
                }
              })();
            }}
            data-testid="native-secrets-settings-btn-item-l538"
          >
            {t("ui.spaces.settings.NativeSecretsSettings.importer_un_secret_a19b59")}{" "}
          </Button>
        ) : null}
        {!managedModelsOnly ? (
          <Button
            className="control-button"
            isPending={pendingOperation === "RevokeSecretReference"}
            isDisabled={
              readOnlySession ||
              submitting ||
              !revocableUuid ||
              !selectedRef ||
              selectedAlreadyRevoked ||
              !knownRevocationScope
            }
            onPress={() => {
              if (
                readOnlySession ||
                submitting ||
                !revocableUuid ||
                !selectedRef ||
                selectedAlreadyRevoked ||
                !knownRevocationScope
              ) {
                return;
              }
              setConfirmRevokeTarget(selectedRef);
            }}
            data-testid="native-secrets-settings-btn-revoquer-la-reference"
          >
            {t("ui.spaces.settings.NativeSecretsSettings.revoquer_la_reference_44fda8")}{" "}
          </Button>
        ) : null}
      </div>

      {!managedModelsOnly && !readOnlySession ? (
        !selectedRef && refs.length > 0 ? (
          <p className="space-muted space-mt-1">
            {t("ui.spaces.settings.NativeSecretsSettings.selectionnez_explicitement_u_05cf35")}{" "}
          </p>
        ) : selectedRef && selectedAlreadyRevoked ? (
          <p className="space-muted space-mt-1" data-testid="secret-already-revoked-note">
            {t("ui.spaces.settings.NativeSecretsSettings.la_reference_a71f61")}{" "}
            {selectedRef.namespace}{" "}
            {t("ui.spaces.settings.NativeSecretsSettings.est_deja_revoquee_3a9b59")}{" "}
            {formatEnumLabel(selectedRef.status)}).
          </p>
        ) : selectedRef && !knownRevocationScope ? (
          <p className="space-muted space-mt-1">
            {t("ui.spaces.settings.NativeSecretsSettings.la_portee_de_cette_reference_b15cee")}{" "}
          </p>
        ) : null
      ) : null}

      <InlineConfirmDialog
        open={pinnedRevokeRef !== null && !managedModelsOnly}
        title={t("ui.spaces.settings.NativeSecretsSettings.revoquer_cette_reference_de__4609fa")}
        description={
          pinnedRevokeRef
            ? `Cible : « ${pinnedRevokeRef.namespace} »${
                pinnedRevokeRef.purpose ? ` (${formatEnumLabel(pinnedRevokeRef.purpose)})` : ""
              } · Portée : ${describeScope(pinnedRevokeRef)} · Destination : ${describeDestination(
                pinnedRevokeRef,
              )} · Révision ${String(pinnedRevokeRef.revision)} · Réf. ${
                pinnedRevokeRef.refId
              }. Effet local uniquement : la référence ne pourra plus être utilisée par les profils ou connecteurs locaux, sans révoquer la clé chez le fournisseur distant.`
            : ""
        }
        confirmLabel={t("ui.spaces.StudioSpace.confirmer_la_revocation_c21887")}
        isPending={pendingOperation === "RevokeSecretReference"}
        testId="secret-revoke-confirm-dialog"
        onConfirm={() => {
          const target = pinnedRevokeRef;
          setConfirmRevokeTarget(null);
          if (
            readOnlySession ||
            managedModelsOnly ||
            submitting ||
            !target ||
            !target.aggregateId ||
            isRevokedStatus(target.status)
          ) {
            return;
          }
          const targetProjectId = target.scopeKind === "project" ? target.scopeId : null;
          const targetScopeKnown =
            target.scopeKind === "user"
              ? Boolean(target.scopeId)
              : isValidUuid(targetProjectId ?? "");
          if (!targetScopeKnown) {
            return;
          }
          void cmd.submit("RevokeSecretReference", {
            projectId: targetProjectId,
            aggregateId: target.aggregateId,
            expectedRevision: target.revision,
            payload: { secret_ref_id: target.refId, revocation: "local_only" },
          });
        }}
        onCancel={() => {
          setConfirmRevokeTarget(null);
        }}
      />

      {nativeSecretStatus ? (
        <div
          className={
            nativeSecretStatus.kind === "error"
              ? "space-error-box space-mt-2"
              : nativeSecretStatus.kind === "completed"
                ? "space-receipt-card space-mt-2"
                : "space-warning-box space-mt-2"
          }
          role={nativeSecretStatus.kind === "error" ? "alert" : "status"}
          data-testid="native-secret-status"
        >
          <span>{nativeSecretStatus.message}</span>
        </div>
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
