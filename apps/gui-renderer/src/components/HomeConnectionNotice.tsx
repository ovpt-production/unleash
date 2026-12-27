// SPDX-License-Identifier: Apache-2.0

import { useEffect, useId, useState } from "react";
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
import { HumanTime } from "./ui/HumanTime";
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

type ConnectionLocality = "local" | "remote" | "confined" | "web_unknown";

function resolveConnectionLocality(
  runtime: ReturnType<typeof useRuntimeContext>,
): ConnectionLocality {
  if (
    runtime.persistentWorkspace !== null ||
    runtime.remoteSession?.auth_mode === "persistent_confined_ui"
  ) {
    return "confined";
  }
  if (runtime.remoteSession?.remote_mode === true) {
    return "remote";
  }
  if (runtime.runtimeMode === "web") {
    // AUI-3454 : distinguer explicitement Web local (`remote_mode === false`) d’un mode Web
    // dont la localisation n’a pas encore été déterminée (`remoteSession === null`).
    if (runtime.remoteSession !== null) {
      return "local";
    }
    return "web_unknown";
  }
  return "local";
}

function hasDistinctDisconnectDetail(reason: string | null | undefined): boolean {
  if (!reason) {
    return false;
  }
  const trimmed = reason.trim();
  if (trimmed.length === 0) {
    return false;
  }
  return !/^service(?:\s+unleash)?\s+(?:local\s+|distant\s+)?(?:est\s+)?(?:actuellement\s+)?(?:indisponible|déconnecté)\.?$/i.test(
    trimmed,
  );
}

function describeDisconnectHint(
  reason: string | null | undefined,
  locality: ConnectionLocality,
): string {
  if (locality === "confined" || locality === "remote") {
    return "La connexion à votre espace distant Unleash a été interrompue. Les données et actions reprendront dès reconnexion.";
  }
  if (locality === "web_unknown") {
    return "La connexion au service Unleash a été interrompue. Les données et actions reprendront dès reconnexion.";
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
  const locality = resolveConnectionLocality(runtime);
  const isRemoteOrConfined = locality !== "local";
  const showDistinctDetail = hasDistinctDisconnectDetail(disconnectReason);
  const isRecovery = status === "daemon non prêt" && mode === "read_only_recovery";
  const recovery = useIpcRead(
    transport,
    "InspectRecovery",
    isRecovery ? recoveryRequest : null,
    decodeRecovery,
    refreshSignal,
  );
  const [lastRecoveryCheckedAt, setLastRecoveryCheckedAt] = useState<string | null>(null);
  const recoveryReadyData = recovery.state === "ready" ? recovery.data : null;
  useEffect(() => {
    if (isRecovery && recoveryReadyData !== null) {
      setLastRecoveryCheckedAt(new Date().toISOString());
    }
  }, [isRecovery, recoveryReadyData]);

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
          readingState={recovery.state}
          errorMessage={
            recovery.state === "error"
              ? (recovery.message ?? "Impossible de relire l’état de reprise auprès du service.")
              : null
          }
          lastUpdatedAt={lastRecoveryCheckedAt}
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
              {describeDisconnectHint(disconnectReason, locality)}
            </p>
          </div>
          <div className="home-connection-guide">
            <p>
              {locality === "confined"
                ? "Votre espace confiné AI-Guard est peut-être en veille ou en cours de redémarrage. Cliquez sur « Réessayer la connexion » ou rouvrez-le depuis AI-Guard."
                : locality === "remote"
                  ? "Le service distant Unleash est momentanément injoignable. Patientez quelques instants, cliquez sur « Réessayer la connexion » ou vérifiez votre accès auprès de votre administrateur."
                  : locality === "web_unknown"
                    ? "Le service Unleash est momentanément injoignable. Patientez quelques instants, cliquez sur « Réessayer la connexion » ou vérifiez votre accès auprès de votre administrateur."
                    : "Démarrez le service local Unleash sur votre poste puis cliquez sur « Réessayer la connexion »."}
            </p>
            {showDistinctDetail && disconnectReason ? (
              <TechnicalDetails
                title="Cause détaillée"
                entries={[{ label: "Détail technique", value: disconnectReason }]}
              />
            ) : (
              <p className="space-muted" data-testid="disconnect-no-extra-detail">
                Aucun détail technique supplémentaire n’a été transmis par le service.
              </p>
            )}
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
  readingState,
  errorMessage,
  lastUpdatedAt,
  data,
  onOpenActivity,
  onRefresh,
}: Pick<NoticeProps, "onOpenActivity" | "onRefresh"> & {
  headingId: string;
  isRemoteOrConfined: boolean;
  readingState: "loading" | "error" | "ready";
  errorMessage: string | null;
  lastUpdatedAt: string | null;
  data: ReturnType<typeof decodeRecovery> | null;
}) {
  const handedOver = data?.state === "handed_over";
  const isStale = readingState === "error" && data !== null;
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
        {readingState === "loading" && !data ? (
          <p className="mission-objective">Vérification de l’état de reprise en cours…</p>
        ) : handedOver ? (
          <p className="mission-objective">
            {isStale ? "Dernier état connu (périmé — non confirmé) : " : ""}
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
            {isStale ? "Dernier état connu (périmé — non confirmé) : " : ""}
            La restauration est bloquée.{" "}
            {data.blockedReason ?? "Vérifiez les exécuteurs et les périmètres gelés."}
          </p>
        ) : (
          <p className="mission-objective">
            Les sauvegardes et leur manifeste restent consultables en lecture seule ; les
            modifications restent suspendues jusqu’au redémarrage sur la base restaurée.
          </p>
        )}
        {readingState === "loading" && data ? (
          <p className="space-muted">Actualisation de l’état de reprise…</p>
        ) : null}
        {lastUpdatedAt ? (
          <p className="space-muted" data-testid="recovery-last-checked">
            Dernier état confirmé : <HumanTime value={lastUpdatedAt} />
          </p>
        ) : null}
        {data && data.frozenScopesCount > 0 ? (
          <p className="badge badge-attention">Périmètres gelés · {data.frozenScopesCount}</p>
        ) : null}
      </div>
      {readingState === "error" ? (
        <div className="space-error-box space-mt-2" role="alert" data-testid="recovery-read-error">
          <span>
            Impossible d’actualiser l’état de reprise ({errorMessage ?? "erreur de lecture"}).
            {data
              ? " Les informations affichées ci-dessus sont périmées et ne doivent pas être considérées comme confirmées avant une nouvelle lecture."
              : " Cliquez sur « Actualiser l’état » avant toute démarche opérateur."}
          </span>
        </div>
      ) : null}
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
