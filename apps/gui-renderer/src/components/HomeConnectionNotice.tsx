// SPDX-License-Identifier: Apache-2.0

import { useId } from "react";
import { Button } from "react-aria-components";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import {
  asOptionalRecord,
  decodeRecordList,
  formatEnumLabel,
  readOptionalString,
} from "../spaces/shared";
import { TechnicalDetails, type TechnicalDetailEntry } from "./ui/TechnicalDetails";

export type ConnectionNoticeState = "connected" | "daemon non prêt" | "disconnected" | "connecting";

const recoveryRequest: GuiQueryInput = { project_id: null, payload: {} };

function decodeRecovery(value: unknown) {
  const root = asOptionalRecord(value) ?? {};
  const requests = decodeRecordList(
    Array.isArray(root.restore_requests)
      ? root.restore_requests
      : Array.isArray(root.requests)
        ? root.requests
        : [],
  );
  const latest = requests.at(-1) ?? {};
  const imports = Array.isArray(root.restore_imports) ? decodeRecordList(root.restore_imports) : [];
  const latestImport = imports.at(-1) ?? {};
  const manifest = asOptionalRecord(root.maintenance_manifest) ?? {};
  return {
    restoreId: readOptionalString(latest, "restore_id"),
    backupId: readOptionalString(latest, "backup_id"),
    state: readOptionalString(latest, "state"),
    blockedReason: readOptionalString(latest, "blocked_reason"),
    targetAuthorityGeneration: readOptionalString(latestImport, "target_authority_generation"),
    manifestCommandId: readOptionalString(manifest, "command_id"),
    frozenScopesCount: Array.isArray(root.frozen_scopes)
      ? decodeRecordList(root.frozen_scopes).length
      : 0,
    reason: readOptionalString(root, "reason"),
  };
}

type NoticeProps = {
  status: ConnectionNoticeState;
  mode: string | null;
  disconnectReason?: string | null;
  transport: TransportAdapter;
  refreshSignal: number;
  onRefresh: () => void;
  onOpenActivity: () => void;
};

function describeDisconnectHint(
  reason: string | null | undefined,
  isRemoteOrConfined: boolean,
): string {
  if (isRemoteOrConfined) {
    return "La connexion à votre espace distant Unleash a été interrompue. Les données et actions reprendront dès reconnexion.";
  }
  if (!reason) {
    return "Impossible de joindre le service local. Vérifiez qu’Unleash est démarré sur votre session.";
  }
  if (/no such file or directory|non démarré|client daemon non initialisé/i.test(reason)) {
    return "Le canal local du service est absent : Unleash ne semble pas démarré sur cette session.";
  }
  if (/connection refused|econnrefused|epipe|broken pipe|socket[_ ]closed/i.test(reason)) {
    return "La connexion au service local a été refusée ou interrompue : redémarrez le service puis réessayez.";
  }
  if (/service indisponible/i.test(reason)) {
    return "Le service local Unleash est actuellement indisponible.";
  }
  return "Impossible de joindre le service local. Les données et les actions sont temporairement indisponibles.";
}

export function HomeConnectionNotice({
  status,
  mode,
  disconnectReason = null,
  transport,
  refreshSignal,
  onRefresh,
  onOpenActivity,
}: NoticeProps) {
  const headingId = useId();
  const runtime = useRuntimeContext();
  const isRemoteOrConfined =
    runtime.runtimeMode === "web" ||
    runtime.remoteSession?.remote_mode === true ||
    runtime.persistentWorkspace !== null;
  const isRecovery = status === "daemon non prêt" && mode === "read_only_recovery";
  const recovery = useIpcRead(
    transport,
    "InspectRecovery",
    isRecovery ? recoveryRequest : null,
    decodeRecovery,
    refreshSignal,
  );

  if (status === "connected") {
    return null;
  }

  return (
    <section
      className="mission-header-card home-connection-notice"
      aria-labelledby={headingId}
      data-testid="connected-home-summary"
    >
      {isRecovery ? (
        <RecoveryNotice
          headingId={headingId}
          isRemoteOrConfined={isRemoteOrConfined}
          data={recovery.state === "ready" ? recovery.data : (recovery.previousData ?? null)}
          onOpenActivity={onOpenActivity}
          onRefresh={onRefresh}
        />
      ) : status === "disconnected" ? (
        <div className="space-stack">
          <div role="alert">
            <h2 id={headingId} className="mission-title">
              Service Unleash déconnecté
            </h2>
            <p className="mission-objective">
              {describeDisconnectHint(disconnectReason, isRemoteOrConfined)}
            </p>
          </div>
          <div className="home-connection-guide">
            <p>
              {isRemoteOrConfined
                ? runtime.persistentWorkspace
                  ? "Votre espace confiné AI-Guard est peut-être en veille ou en cours de redémarrage. Cliquez sur « Réessayer la connexion » ou rouvrez-le depuis AI-Guard."
                  : "Le service distant Unleash est momentanément injoignable. Patientez quelques instants puis cliquez sur « Réessayer la connexion »."
                : "Démarrez le service local Unleash sur votre poste puis cliquez sur « Réessayer la connexion »."}
            </p>
            {disconnectReason ? (
              <TechnicalDetails
                title="Cause détaillée"
                entries={[{ label: "Détail technique", value: disconnectReason }]}
              />
            ) : null}
          </div>
          <div className="space-actions">
            <Button className="control-button control-button-primary" onPress={onRefresh}>
              Réessayer la connexion
            </Button>
          </div>
        </div>
      ) : (
        <div role="status">
          <h2 id={headingId} className="mission-title">
            {status === "connecting" ? "Connexion au service Unleash…" : "Service en transition"}
          </h2>
          <p className="mission-objective">
            {status === "connecting"
              ? "Connexion à votre espace de travail en cours."
              : "Les données seront chargées dès que le service sera prêt."}
          </p>
          {status === "daemon non prêt" && mode ? (
            <TechnicalDetails
              title="Détails techniques"
              entries={[{ label: "Mode du service", value: formatEnumLabel(mode), mono: false }]}
            />
          ) : null}
        </div>
      )}
    </section>
  );
}

function RecoveryNotice({
  headingId,
  isRemoteOrConfined,
  data,
  onOpenActivity,
  onRefresh,
}: Pick<NoticeProps, "onOpenActivity" | "onRefresh"> & {
  headingId: string;
  isRemoteOrConfined: boolean;
  data: ReturnType<typeof decodeRecovery> | null;
}) {
  const handedOver = data?.state === "handed_over";
  const restorePath = data?.manifestCommandId ? `data/restored/${data.manifestCommandId}/` : null;

  const recoveryEntries: TechnicalDetailEntry[] = data
    ? [
        {
          label: "Mode",
          value: formatEnumLabel("read_only_recovery"),
          mono: false,
        },
        ...(data.state ? [{ label: "État", value: formatEnumLabel(data.state), mono: false }] : []),
        ...(data.reason ? [{ label: "Motif", value: data.reason, mono: false }] : []),
        ...(data.restoreId
          ? [{ label: "Identifiant de restauration", value: data.restoreId, copyable: true }]
          : []),
        ...(data.backupId
          ? [{ label: "Identifiant de sauvegarde", value: data.backupId, copyable: true }]
          : []),
        ...(data.targetAuthorityGeneration
          ? [
              {
                label: "Génération cible",
                value: data.targetAuthorityGeneration,
                copyable: true,
              },
            ]
          : []),
      ]
    : [];

  return (
    <div data-testid="read-only-recovery-card">
      <div role="status">
        <h2 id={headingId} className="mission-title">
          Reprise en lecture seule
        </h2>
        {handedOver ? (
          <p className="mission-objective">
            La restauration est prête
            {restorePath ? (
              <>
                {" "}
                dans <code>{restorePath}</code>
              </>
            ) : null}
            .{" "}
            {isRemoteOrConfined
              ? "Pour poursuivre, redémarrez votre espace sur la base restaurée."
              : "Pour poursuivre, arrêtez ce service et redémarrez-le sur la base restaurée."}
          </p>
        ) : data?.state === "blocked" ? (
          <p className="mission-objective">
            La restauration est bloquée.{" "}
            {data.blockedReason ?? "Vérifiez les exécuteurs et les périmètres gelés."}
          </p>
        ) : (
          <p className="mission-objective">
            Les modifications restent suspendues jusqu’au redémarrage sur la base restaurée.
          </p>
        )}
        {data && data.frozenScopesCount > 0 ? (
          <p className="badge badge-attention">Périmètres gelés · {data.frozenScopesCount}</p>
        ) : null}
      </div>
      <div className="space-actions">
        <Button className="control-button" onPress={onOpenActivity}>
          Ouvrir Activité et sauvegardes
        </Button>
        <Button className="control-button" onPress={onRefresh}>
          Actualiser l’état
        </Button>
      </div>
      {recoveryEntries.length > 0 ? (
        <TechnicalDetails
          className="space-mt-2"
          title="Détails techniques"
          entries={recoveryEntries}
        />
      ) : null}
    </div>
  );
}
