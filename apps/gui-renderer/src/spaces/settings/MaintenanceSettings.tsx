// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useState } from "react";
import { Button } from "react-aria-components";
import { isEnterprisePolicyLocked, isK8sManagedWorkspace } from "../../ipc/enterpriseCatalog";
import { isWorkspaceScopedMultiTenant, useRuntimeContext } from "../../ipc/runtimeContext";
import type { TransportAdapter } from "../../ipc/types";
import { useIpcRead } from "../../ipc/useIpcRead";
import { newUuid } from "../../ipc/uuid";
import {
  CommandFeedbackBox,
  ParityOperationDrawer,
  formatEnumLabel,
  isValidUuid,
  useSpaceCommand,
} from "../shared";
import { decodeDaemonMeta, decodeSettings } from "./settingsReads";
import { t, useI18n } from "../../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../../components/ui/UiDisclosure";
import { UiCheckbox } from "../../components/ui/UiCheckbox";

const STATUS_REQUEST = { project_id: null, payload: {} };
const USER_SETTINGS_REQUEST = {
  project_id: null,
  payload: { scope_kind: "user", scope_id: "default" },
};

export function MaintenanceSettings({
  transport,
  projectId = null,
  onMutation,
}: {
  transport: TransportAdapter;
  projectId?: string | null | undefined;
  onMutation?: (() => void) | undefined;
}) {
  useI18n();
  const runtime = useRuntimeContext();
  const isDemoMode =
    runtime.runtimeMode === "demo" ||
    (typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("demo") === "1");
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const k8sManaged =
    isEnterprisePolicyLocked(runtime.remoteSession) ||
    isK8sManagedWorkspace(runtime.remoteSession) ||
    runtime.persistentWorkspace !== null;
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const instanceAdminRestricted = k8sManaged || workspaceScoped;
  const [attempt, setAttempt] = useState(0);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [confirmedPurgeSignature, setConfirmedPurgeSignature] = useState<string | null>(null);
  const [confirmedStopSignature, setConfirmedStopSignature] = useState<string | null>(null);
  const statusRead = useIpcRead(
    transport,
    "GetDaemonStatus",
    STATUS_REQUEST,
    decodeDaemonMeta,
    attempt,
  );
  const settingsRead = useIpcRead(
    transport,
    "ReadSettings",
    instanceAdminRestricted ? null : USER_SETTINGS_REQUEST,
    decodeSettings,
    attempt,
  );
  const refresh = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);
  const resetConfirmations = useCallback(() => {
    setConfirmedPurgeSignature(null);
    setConfirmedStopSignature(null);
  }, []);
  const cmd = useSpaceCommand(
    transport,
    (op) => {
      if (op === "PurgeHistory") {
        setConfirmedPurgeSignature(null);
      }
      if (op === "StopDaemon") {
        setConfirmedStopSignature(null);
        onMutation?.();
      }
      refresh();
    },
    (op) => {
      if (op === "PurgeHistory") {
        setConfirmedPurgeSignature(null);
      }
      if (op === "StopDaemon") {
        setConfirmedStopSignature(null);
      }
    },
    (op) => {
      if (op === "PurgeHistory") {
        setConfirmedPurgeSignature(null);
      }
      if (op === "StopDaemon") {
        setConfirmedStopSignature(null);
      }
    },
  );

  const submitting = cmd.state.kind === "submitting";
  const pendingOperation = cmd.state.kind === "submitting" ? cmd.state.operation : null;
  const outcomeUnknownOperation = cmd.state.kind === "outcome_unknown" ? cmd.state.operation : null;
  const generation = statusRead.state === "ready" ? statusRead.data.authorityGeneration : null;
  const daemonRev = statusRead.state === "ready" ? statusRead.data.revision : null;
  const retentionReady = settingsRead.state === "ready";
  const purgeTargetSignature = retentionReady
    ? `${projectId ?? ""}::${settingsRead.data.retentionVersion}::${String(settingsRead.data.revision)}`
    : null;
  const stopTargetSignature =
    statusRead.state === "ready" && generation && isValidUuid(generation) && daemonRev !== null
      ? `${projectId ?? ""}::${generation}::${String(daemonRev)}`
      : null;

  // Réinitialiser les confirmations sensibles lors d’un changement de projet, génération, révision ou politique.
  useEffect(() => {
    resetConfirmations();
  }, [projectId, resetConfirmations]);

  useEffect(() => {
    setConfirmedPurgeSignature(null);
  }, [purgeTargetSignature]);

  useEffect(() => {
    setConfirmedStopSignature(null);
  }, [stopTargetSignature]);

  const rebuildBlockedByUnknown = outcomeUnknownOperation === "RebuildIndex";
  const purgeBlockedByUnknown = outcomeUnknownOperation === "PurgeHistory";
  const stopBlockedByUnknown = outcomeUnknownOperation === "StopDaemon";
  const confirmPurgeHistory =
    !purgeBlockedByUnknown &&
    purgeTargetSignature !== null &&
    confirmedPurgeSignature === purgeTargetSignature;
  const confirmStopDaemon =
    !stopBlockedByUnknown &&
    stopTargetSignature !== null &&
    confirmedStopSignature === stopTargetSignature;

  const activeRetentionPolicy = instanceAdminRestricted
    ? t("workspaceScope.instanceAdminUnavailable")
    : settingsRead.state === "ready"
      ? settingsRead.data.retentionVersion
      : settingsRead.state === "loading"
        ? t("ui.spaces.settings.MaintenanceSettings.lecture_de_la_politique_de_r_2f3b2f")
        : t("ui.spaces.settings.MaintenanceSettings.indisponible_echec_de_lectur_ad3037");
  const canStopDaemon = Boolean(
    !readOnlySession &&
    !submitting &&
    !stopBlockedByUnknown &&
    generation &&
    isValidUuid(generation) &&
    daemonRev !== null &&
    confirmStopDaemon,
  );

  return (
    <section
      className="panel-card space-panel"
      aria-label={t("ui.spaces.settings.MaintenanceSettings.maintenance_retention_et_eta_23831d")}
    >
      <div className="panel-header">
        <div>
          <h3 className="panel-title">
            {t("ui.spaces.settings.MaintenanceSettings.maintenance_94de30")}
          </h3>
          <p className="space-subtitle">
            {isDemoMode
              ? t("ui.spaces.settings.MaintenanceSettings.demonstration_avec_donnees_s_5d1dc3")
              : statusRead.state === "ready" && statusRead.data.mode
                ? formatEnumLabel(statusRead.data.mode)
                : statusRead.state === "error"
                  ? t("ui.components.ui.GlobalHealthPill.etat_du_service_indisponible_94945e")
                  : t("ui.spaces.settings.MaintenanceSettings.lecture_de_l_etat_du_service_50215d")}
          </p>
        </div>
        <Button
          className="control-button"
          onPress={refresh}
          data-testid="maintenance-settings-btn-actualiser-l-etat"
        >
          {t("ui.components.HomeConnectionNotice.actualiser_l_etat_28244a")}{" "}
        </Button>
      </div>

      <div className="space-actions">
        <Button
          className="control-button"
          isPending={pendingOperation === "RebuildIndex"}
          isDisabled={
            readOnlySession ||
            submitting ||
            rebuildBlockedByUnknown ||
            !projectId ||
            !isValidUuid(projectId)
          }
          onPress={() => {
            if (
              readOnlySession ||
              submitting ||
              rebuildBlockedByUnknown ||
              !projectId ||
              !isValidUuid(projectId)
            ) {
              return;
            }
            void cmd.submit("RebuildIndex", {
              projectId,
              aggregateId: newUuid(),
              expectedRevision: 0,
              payload: {
                scope: "project",
                reason: "Reconstruction demandée depuis Maintenance",
              },
            });
          }}
          data-testid="maintenance-settings-btn-reconstruire-l-index"
        >
          {t("ui.spaces.KnowledgeIndexAction.reconstruire_l_index_7fa85a")}{" "}
        </Button>
      </div>
      {projectId ? (
        <p className="space-muted">
          {t("ui.spaces.settings.MaintenanceSettings.portee_de_la_reconstruction__07b5b6")}{" "}
        </p>
      ) : (
        <p className="space-muted">
          {t("ui.spaces.settings.MaintenanceSettings.selectionnez_un_projet_actif_339412")}{" "}
        </p>
      )}

      {k8sManaged ? (
        <div
          className="ui-wizard-info-box space-mt-3"
          role="note"
          data-testid="maintenance-k8s-managed-notice"
        >
          <span>
            {t("ui.spaces.settings.MaintenanceSettings.le_cycle_de_vie_la_retention_d34c03")}{" "}
          </span>
        </div>
      ) : workspaceScoped ? (
        <div
          className="ui-wizard-info-box space-mt-3"
          role="note"
          data-testid="maintenance-workspace-scope-notice"
        >
          <span>{t("workspaceScope.instanceAdminUnavailable")} </span>
        </div>
      ) : (
        <UiDisclosure
          className="local-disclosure"
          open={advancedOpen}
          onToggle={(event) => {
            const isOpen = event.currentTarget.open;
            setAdvancedOpen(isOpen);
            if (!isOpen) {
              resetConfirmations();
            }
          }}
        >
          <UiDisclosureSummary data-testid="maintenance-settings-disclosure-entretien-avance">
            {t("ui.spaces.settings.MaintenanceSettings.entretien_avance_dc041d")}
          </UiDisclosureSummary>
          <div className="space-warning-box space-mt-3" data-testid="maintenance-purge-scope-box">
            <p className="space-muted">
              <strong>
                {t("ui.spaces.settings.MaintenanceSettings.portee_utilisateur_tous_les__001839")}
              </strong>{" "}
              {t("ui.spaces.settings.MaintenanceSettings.cette_purge_s_applique_a_l_e_42cf4c")}{" "}
              <span className={retentionReady ? "mono" : undefined}>{activeRetentionPolicy}</span>.
            </p>
            {settingsRead.state === "error" ? (
              <div
                className="space-error-box space-mt-1"
                role="alert"
                data-testid="maintenance-retention-error"
              >
                <span>
                  {t(
                    "ui.spaces.settings.MaintenanceSettings.impossible_de_lire_la_politi_7a69d5",
                  )}{" "}
                </span>
                <Button
                  className="control-button"
                  onPress={refresh}
                  data-testid="maintenance-settings-btn-relire-la-politique-de-reten"
                >
                  {t(
                    "ui.spaces.settings.MaintenanceSettings.relire_la_politique_de_reten_ea3c88",
                  )}{" "}
                </Button>
              </div>
            ) : null}
            <label className="space-checkbox">
              <UiCheckbox
                checked={confirmPurgeHistory}
                disabled={readOnlySession || !retentionReady || purgeBlockedByUnknown}
                onChange={(e) => {
                  setConfirmedPurgeSignature(
                    e.currentTarget.checked && !purgeBlockedByUnknown ? purgeTargetSignature : null,
                  );
                }}
                data-testid="maintenance-settings-toggle-item-l234"
              />
              <span>
                {t(
                  "ui.spaces.settings.MaintenanceSettings.confirmer_la_purge_irreversi_55870f",
                )}{" "}
              </span>
            </label>
            <Button
              className="control-button"
              isPending={pendingOperation === "PurgeHistory"}
              isDisabled={
                readOnlySession ||
                submitting ||
                purgeBlockedByUnknown ||
                !retentionReady ||
                !confirmPurgeHistory
              }
              onPress={() => {
                if (
                  readOnlySession ||
                  submitting ||
                  purgeBlockedByUnknown ||
                  !retentionReady ||
                  !confirmPurgeHistory
                ) {
                  return;
                }
                setConfirmedPurgeSignature(null);
                void cmd.submit("PurgeHistory", {
                  projectId: null,
                  aggregateId: newUuid(),
                  expectedRevision: 0,
                  payload: {
                    scope_kind: "user",
                    scope_id: "default",
                    reason: "Purge manuelle selon la politique de rétention standard",
                  },
                });
              }}
              data-testid="maintenance-settings-btn-purger-l-historique"
            >
              {t("ui.spaces.settings.MaintenanceSettings.purger_l_historique_1c92c4")}{" "}
            </Button>
          </div>

          <div className="space-warning-box space-mt-3">
            <p className="space-muted">
              <strong>
                {t("ui.spaces.settings.MaintenanceSettings.portee_service_local_0c7979")}
              </strong>{" "}
              {t("ui.spaces.settings.MaintenanceSettings.l_arret_controle_interrompt__7ff0ac")}{" "}
            </p>
            <label className="space-checkbox">
              <UiCheckbox
                checked={confirmStopDaemon}
                disabled={readOnlySession || stopBlockedByUnknown || stopTargetSignature === null}
                onChange={(e) => {
                  setConfirmedStopSignature(
                    e.currentTarget.checked && !stopBlockedByUnknown ? stopTargetSignature : null,
                  );
                }}
                data-testid="maintenance-settings-toggle-item-l281"
              />
              <span>
                {t("ui.spaces.settings.MaintenanceSettings.confirmer_l_arret_controle_d_1d8679")}
              </span>
            </label>
            <Button
              className="control-button"
              isPending={pendingOperation === "StopDaemon"}
              isDisabled={!canStopDaemon}
              onPress={() => {
                if (!canStopDaemon || !generation || daemonRev === null) {
                  return;
                }
                setConfirmedStopSignature(null);
                void cmd.submit("StopDaemon", {
                  projectId: null,
                  aggregateId: generation,
                  expectedRevision: daemonRev,
                  payload: {
                    reason: "Arrêt explicite demandé depuis Settings",
                    drain_timeout_ms: 5000,
                  },
                });
              }}
              data-testid="maintenance-settings-btn-arreter-le-service"
            >
              {t("ui.spaces.settings.MaintenanceSettings.arreter_le_service_ca533c")}{" "}
            </Button>
          </div>

          <UiDisclosure className="local-disclosure space-mt-2">
            <UiDisclosureSummary data-testid="maintenance-settings-disclosure-details-techniques-de-retent">
              {t("ui.spaces.settings.MaintenanceSettings.details_techniques_de_retent_d200da")}
            </UiDisclosureSummary>
            <p className="space-muted" data-testid="maintenance-retention-details">
              {t("ui.spaces.settings.MaintenanceSettings.politique_de_retention_activ_ba8c0b")}{" "}
              {settingsRead.state === "ready"
                ? t("ui.spaces.settings.MaintenanceSettings.p0_portee_utilisateur_281273", {
                    p0: settingsRead.data.retentionVersion,
                  })
                : settingsRead.state === "loading"
                  ? t("ui.spaces.settings.MaintenanceSettings.lecture_en_cours_portee_util_e3f476")
                  : t("ui.spaces.settings.MaintenanceSettings.indisponible_la_lecture_de_l_30585c")}
              .
            </p>
          </UiDisclosure>
        </UiDisclosure>
      )}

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

      <ParityOperationDrawer
        requireDiagnosticMode
        spaceId="settings"
        transport={transport}
        defaultAggregateId={generation}
      />
    </section>
  );
}
