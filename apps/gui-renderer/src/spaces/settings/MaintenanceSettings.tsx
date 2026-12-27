// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useState } from "react";
import { Button } from "react-aria-components";
import { isEnterprisePolicyLocked, isK8sManagedWorkspace } from "../../ipc/enterpriseCatalog";
import { useRuntimeContext } from "../../ipc/runtimeContext";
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
  const [attempt, setAttempt] = useState(0);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [confirmPurgeHistory, setConfirmPurgeHistory] = useState(false);
  const [confirmStopDaemon, setConfirmStopDaemon] = useState(false);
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
    k8sManaged ? null : USER_SETTINGS_REQUEST,
    decodeSettings,
    attempt,
  );
  const refresh = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);
  const resetConfirmations = useCallback(() => {
    setConfirmPurgeHistory(false);
    setConfirmStopDaemon(false);
  }, []);
  const cmd = useSpaceCommand(
    transport,
    (op) => {
      if (op === "PurgeHistory") {
        setConfirmPurgeHistory(false);
      }
      if (op === "StopDaemon") {
        setConfirmStopDaemon(false);
        onMutation?.();
      }
      refresh();
    },
    (op) => {
      if (op === "PurgeHistory") {
        setConfirmPurgeHistory(false);
      }
      if (op === "StopDaemon") {
        setConfirmStopDaemon(false);
      }
    },
    (op) => {
      if (op === "PurgeHistory") {
        setConfirmPurgeHistory(false);
      }
      if (op === "StopDaemon") {
        setConfirmStopDaemon(false);
      }
    },
  );

  // Réinitialiser les confirmations sensibles lors d’un changement de projet cible.
  useEffect(() => {
    resetConfirmations();
  }, [projectId, resetConfirmations]);

  const submitting = cmd.state.kind === "submitting";
  const pendingOperation = cmd.state.kind === "submitting" ? cmd.state.operation : null;
  const generation = statusRead.state === "ready" ? statusRead.data.authorityGeneration : null;
  const daemonRev = statusRead.state === "ready" ? statusRead.data.revision : null;
  const retentionReady = settingsRead.state === "ready";
  const activeRetentionPolicy =
    settingsRead.state === "ready"
      ? settingsRead.data.retentionVersion
      : settingsRead.state === "loading"
        ? "Lecture de la politique de rétention en cours…"
        : "Indisponible (échec de lecture de la politique)";
  const canStopDaemon = Boolean(
    !readOnlySession &&
    !submitting &&
    generation &&
    isValidUuid(generation) &&
    daemonRev !== null &&
    confirmStopDaemon,
  );

  return (
    <section
      className="panel-card space-panel"
      aria-label="Maintenance, rétention et état du service"
    >
      <div className="panel-header">
        <div>
          <h3 className="panel-title">Maintenance</h3>
          <p className="space-subtitle">
            {isDemoMode
              ? "Démonstration avec données synthétiques (état du service simulé)"
              : statusRead.state === "ready" && statusRead.data.mode
                ? formatEnumLabel(statusRead.data.mode)
                : statusRead.state === "error"
                  ? "État du service indisponible"
                  : "Lecture de l’état du service…"}
          </p>
        </div>
        <Button className="control-button" onPress={refresh}>
          Actualiser l’état
        </Button>
      </div>

      <div className="space-actions">
        <Button
          className="control-button"
          isPending={pendingOperation === "RebuildIndex"}
          isDisabled={readOnlySession || submitting || !projectId || !isValidUuid(projectId)}
          onPress={() => {
            if (readOnlySession || submitting || !projectId || !isValidUuid(projectId)) {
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
        >
          Reconstruire l’index
        </Button>
      </div>
      {projectId ? (
        <p className="space-muted">
          Portée de la reconstruction d’index : projet actif uniquement.
        </p>
      ) : (
        <p className="space-muted">
          Sélectionnez un projet actif dans la barre supérieure pour reconstruire son index.
        </p>
      )}

      {k8sManaged ? (
        <div
          className="ui-wizard-info-box space-mt-3"
          role="note"
          data-testid="maintenance-k8s-managed-notice"
        >
          <span>
            Le cycle de vie, la rétention et le redémarrage de cet espace confiné sont gérés
            automatiquement par AI-Guard. L’arrêt manuel du service et la purge destructive sont
            désactivés.
          </span>
        </div>
      ) : (
        <details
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
          <summary>Entretien avancé</summary>
          <div className="space-warning-box space-mt-3" data-testid="maintenance-purge-scope-box">
            <p className="space-muted">
              <strong>Portée utilisateur (tous les projets) :</strong> cette purge s’applique à
              l’ensemble de l’historique du compte utilisateur (événements, journaux et instantanés
              expirés de tous les projets) et ne se limite pas au projet actif. Politique de
              rétention :{" "}
              <span className={retentionReady ? "mono" : undefined}>{activeRetentionPolicy}</span>.
            </p>
            {settingsRead.state === "error" ? (
              <div
                className="space-error-box space-mt-1"
                role="alert"
                data-testid="maintenance-retention-error"
              >
                <span>
                  Impossible de lire la politique de rétention active : la purge est verrouillée
                  tant que la politique n’est pas vérifiée.
                </span>
                <Button className="control-button" onPress={refresh}>
                  Relire la politique de rétention
                </Button>
              </div>
            ) : null}
            <label className="space-checkbox">
              <input
                type="checkbox"
                checked={confirmPurgeHistory}
                disabled={readOnlySession || !retentionReady}
                onChange={(e) => {
                  setConfirmPurgeHistory(e.currentTarget.checked);
                }}
              />
              <span>
                Confirmer la purge irréversible de l’historique utilisateur (tous les projets) selon
                la politique de rétention
              </span>
            </label>
            <Button
              className="control-button"
              isPending={pendingOperation === "PurgeHistory"}
              isDisabled={readOnlySession || submitting || !retentionReady || !confirmPurgeHistory}
              onPress={() => {
                if (readOnlySession || submitting || !retentionReady || !confirmPurgeHistory) {
                  return;
                }
                setConfirmPurgeHistory(false);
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
            >
              Purger l’historique
            </Button>
          </div>

          <div className="space-warning-box space-mt-3">
            <p className="space-muted">
              <strong>Portée service local :</strong> l’arrêt contrôlé interrompt le service Unleash
              pour l’ensemble des projets et sessions connectées.
            </p>
            <label className="space-checkbox">
              <input
                type="checkbox"
                checked={confirmStopDaemon}
                onChange={(e) => {
                  setConfirmStopDaemon(e.currentTarget.checked);
                }}
              />
              <span>Confirmer l’arrêt contrôlé du service Unleash</span>
            </label>
            <Button
              className="control-button"
              isPending={pendingOperation === "StopDaemon"}
              isDisabled={!canStopDaemon}
              onPress={() => {
                if (!canStopDaemon || !generation || daemonRev === null) {
                  return;
                }
                setConfirmStopDaemon(false);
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
            >
              Arrêter le service
            </Button>
          </div>

          <details className="local-disclosure space-mt-2">
            <summary>Détails techniques de rétention</summary>
            <p className="space-muted" data-testid="maintenance-retention-details">
              Politique de rétention active :{" "}
              {settingsRead.state === "ready"
                ? `${settingsRead.data.retentionVersion} (portée utilisateur)`
                : settingsRead.state === "loading"
                  ? "lecture en cours (portée utilisateur)"
                  : "indisponible — la lecture de la politique a échoué (portée utilisateur)"}
              .
            </p>
          </details>
        </details>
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
        spaceId="settings"
        transport={transport}
        defaultAggregateId={generation}
      />
    </section>
  );
}
