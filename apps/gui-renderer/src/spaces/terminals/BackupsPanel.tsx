// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { SmartField } from "../../components/SmartField";
import { useRuntimeContext } from "../../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../../ipc/types";
import { useIpcRead } from "../../ipc/useIpcRead";
import { newUuid } from "../../ipc/uuid";
import {
  CommandFeedbackBox,
  asOptionalRecord,
  asRecord,
  decodeRecordList,
  formatEnumLabel,
  isOutcomeUnknownError,
  isValidUuid,
  readOptionalString,
  readString,
  readUrlSearchParam,
  sanitizeDaemonErrorText,
  useSpaceCommand,
  useUrlSearchParamSync,
} from "../shared";

type KnownBackupRow = {
  readonly backupId: string;
  readonly occurredAt: string;
};

type KnownBackupsPage = {
  readonly items: readonly KnownBackupRow[];
  readonly nextCursor: string | null;
};

type BackupManifestView = {
  readonly backupId: string;
  readonly state: string;
  readonly actionState: string;
  readonly lineageStatus: string;
  readonly manifestDigest: string | null;
  readonly blockedReason: string | null;
};

function decodeKnownBackupsPage(value: unknown): KnownBackupsPage {
  const rows = decodeRecordList(value, ["items", "events"]);
  const byId = new Map<string, KnownBackupRow>();
  for (const rec of rows) {
    const evType = readString(rec, "event_type", "");
    if (evType !== "BackupRequested" && evType !== "BackupValidated") {
      continue;
    }
    const payload = asOptionalRecord(rec.payload);
    const candidate =
      (payload ? readOptionalString(payload, "backup_id") : null) ??
      readOptionalString(rec, "aggregate_id");
    if (!candidate || !isValidUuid(candidate)) {
      continue;
    }
    if (!byId.has(candidate)) {
      byId.set(candidate, {
        backupId: candidate,
        occurredAt: readString(rec, "occurred_at", ""),
      });
    }
  }
  const container = asOptionalRecord(value);
  return {
    items: Array.from(byId.values()),
    nextCursor: container ? readOptionalString(container, "next_cursor") : null,
  };
}

function decodeBackupManifest(value: unknown): BackupManifestView {
  const rec = asRecord(value);
  const backupId = readOptionalString(rec, "backup_id");
  if (!backupId) {
    throw new Error("Manifeste de sauvegarde illisible");
  }
  return {
    backupId,
    state: readString(rec, "state", "unknown"),
    actionState: readString(rec, "action_state", "unknown"),
    lineageStatus: readString(rec, "lineage_status", "unknown"),
    manifestDigest: readOptionalString(rec, "manifest_digest"),
    blockedReason: readOptionalString(rec, "blocked_reason"),
  };
}

function sanitizeBackupCheckError(raw: string): string {
  // Éviter de révéler des chemins absolus du système de fichiers (`A04-111`).
  return sanitizeDaemonErrorText(raw).replace(
    /\/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]*/g,
    "[chemin interne]",
  );
}

type InvalidBackupRecord = {
  readonly checkedAt: string;
  readonly reason: string;
  readonly code: string | null;
};

type BackupCheckWarning = {
  readonly kind: "outcome_unknown" | "transient" | "refused";
  readonly checkedAt: string;
  readonly reason: string;
  readonly code: string | null;
};

type PinnedRestoreTarget = {
  readonly backupId: string;
  readonly stateLabel: string;
  readonly manifestDigest: string | null;
};

function classifyBackupFailure(details: {
  code: string | null;
  reasonCode: string | null;
  retryClass: string | null;
  message: string;
}): "invalid" | "outcome_unknown" | "transient" | "refused" {
  if (isOutcomeUnknownError(details)) {
    return "outcome_unknown";
  }
  if (
    details.retryClass === "after_backoff" ||
    details.code === "ServiceUnavailable" ||
    details.code === "DaemonUnavailable" ||
    details.code === "Timeout"
  ) {
    return "transient";
  }
  if (
    details.code === "ContractViolation" ||
    details.code === "InvalidArgument" ||
    details.code === "StorageCorrupt" ||
    details.code === "IntegrityViolation" ||
    details.reasonCode === "BACKUP_INVALID" ||
    details.reasonCode === "CHECKSUM_MISMATCH" ||
    details.reasonCode === "INTEGRITY_FAILURE" ||
    /(?:invalide|corrompu|intégrité|checksum|digest|corrupt)/i.test(details.message)
  ) {
    return "invalid";
  }
  return "refused";
}

function isManifestInvalid(manifest: BackupManifestView): boolean {
  return (
    manifest.state === "invalid" ||
    manifest.blockedReason !== null ||
    manifest.actionState === "observed_failure"
  );
}

const BACKUP_DATE = new Intl.DateTimeFormat("fr-FR", { dateStyle: "medium", timeStyle: "short" });

function backupLabel(item: KnownBackupRow, index: number) {
  const date = new Date(item.occurredAt);
  return Number.isNaN(date.valueOf())
    ? item.occurredAt === "session"
      ? "Créée pendant cette session"
      : `Sauvegarde ${String(index + 1)}`
    : BACKUP_DATE.format(date);
}

export function BackupsPanel({
  transport,
  daemonReady = true,
  active = true,
  showHeading = true,
  onMutation,
}: {
  transport: TransportAdapter;
  daemonReady?: boolean;
  active?: boolean;
  showHeading?: boolean;
  onMutation?: (() => void) | undefined;
}) {
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const [attempt, setAttempt] = useState(0);
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [backupId, setBackupId] = useState<string | null>(() => readUrlSearchParam("backup"));
  const [sessionBackupIds, setSessionBackupIds] = useState<string[]>([]);
  const [manualBackupInput, setManualBackupInput] = useState("");
  const [pagination, setPagination] = useState<{
    cursor: string;
    previous: readonly KnownBackupRow[];
  } | null>(null);
  const [restoreConfirmTarget, setRestoreConfirmTarget] = useState<PinnedRestoreTarget | null>(
    null,
  );
  const [restoreCancelNotice, setRestoreCancelNotice] = useState<string | null>(null);
  const [invalidBackupsById, setInvalidBackupsById] = useState<
    ReadonlyMap<string, InvalidBackupRecord>
  >(() => new Map());
  const [checkWarningsById, setCheckWarningsById] = useState<
    ReadonlyMap<string, BackupCheckWarning>
  >(() => new Map());
  const [validatedBackupsById, setValidatedBackupsById] = useState<
    ReadonlyMap<string, { readonly checkedAt: string; readonly ref: string | null }>
  >(() => new Map());
  const [manifestById, setManifestById] = useState<ReadonlyMap<string, BackupManifestView>>(
    () => new Map(),
  );
  const lastBackupTargetRef = useRef<string | null>(null);

  const backupEventsReq = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady
        ? {
            project_id: null,
            payload: {
              event_type: "BackupRequested",
              page_size: 20,
              ...(pagination ? { opaque_cursor: pagination.cursor } : {}),
            },
          }
        : null,
    [daemonReady, pagination],
  );

  const knownBackupsRead = useIpcRead(
    transport,
    "SearchEvents",
    backupEventsReq,
    decodeKnownBackupsPage,
    attempt + catalogAttempt,
  );

  const knownBackupsPage =
    knownBackupsRead.state === "ready" ? knownBackupsRead.data : knownBackupsRead.previousData;

  const knownBackups = useMemo<KnownBackupRow[]>(() => {
    const byId = new Map<string, KnownBackupRow>();
    for (const id of sessionBackupIds) {
      byId.set(id, { backupId: id, occurredAt: "session" });
    }
    for (const row of pagination?.previous ?? []) {
      if (!byId.has(row.backupId)) {
        byId.set(row.backupId, row);
      }
    }
    for (const row of knownBackupsPage?.items ?? []) {
      if (!byId.has(row.backupId)) {
        byId.set(row.backupId, row);
      }
    }
    return Array.from(byId.values());
  }, [knownBackupsPage, pagination, sessionBackupIds]);

  const effectiveBackupId = useMemo(() => {
    if (restoreConfirmTarget) {
      return restoreConfirmTarget.backupId;
    }
    const manual = manualBackupInput.trim();
    if (manual) {
      return isValidUuid(manual) ? manual : null;
    }
    if (backupId && isValidUuid(backupId)) {
      return backupId;
    }
    return knownBackups[0]?.backupId ?? null;
  }, [backupId, knownBackups, manualBackupInput, restoreConfirmTarget]);

  // Synchroniser la cible réellement consultée (liste ou saisie manuelle validée) dans l’URL.
  useUrlSearchParamSync({ backup: effectiveBackupId });

  const backupManifestReq = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady && effectiveBackupId && isValidUuid(effectiveBackupId)
        ? { project_id: null, payload: { backup_id: effectiveBackupId } }
        : null,
    [daemonReady, effectiveBackupId],
  );
  const backupManifestRead = useIpcRead(
    transport,
    "GetBackupManifest",
    backupManifestReq,
    decodeBackupManifest,
    attempt,
  );

  useEffect(() => {
    if (backupManifestRead.state === "ready") {
      const manifest = backupManifestRead.data;
      setManifestById((prev) => {
        const next = new Map(prev);
        next.set(manifest.backupId, manifest);
        return next;
      });
    }
  }, [backupManifestRead]);

  // Réinitialiser la confirmation de restauration lors du repli du panneau sans perdre la sélection.
  useEffect(() => {
    if (!active) {
      setRestoreConfirmTarget(null);
    }
  }, [active]);

  // Annuler explicitement la confirmation si la cible épinglée devient invalide ou indisponible.
  useEffect(() => {
    if (!restoreConfirmTarget) {
      return;
    }
    const pinnedId = restoreConfirmTarget.backupId;
    const pinnedManifest = manifestById.get(pinnedId);
    if (invalidBackupsById.has(pinnedId) || (pinnedManifest && isManifestInvalid(pinnedManifest))) {
      setRestoreConfirmTarget(null);
      setRestoreCancelNotice(
        "Confirmation de restauration annulée : la sauvegarde sélectionnée a été marquée invalide.",
      );
      return;
    }
    if (backupManifestRead.state === "error" && effectiveBackupId === pinnedId) {
      setRestoreConfirmTarget(null);
      setRestoreCancelNotice(
        "Confirmation de restauration annulée : le manifeste de la sauvegarde cible est devenu indisponible.",
      );
    }
  }, [
    backupManifestRead.state,
    effectiveBackupId,
    invalidBackupsById,
    manifestById,
    restoreConfirmTarget,
  ]);

  const refresh = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);
  const currentManifest =
    backupManifestRead.state === "ready" && backupManifestRead.data.backupId === effectiveBackupId
      ? backupManifestRead.data
      : effectiveBackupId
        ? (manifestById.get(effectiveBackupId) ?? null)
        : null;
  const backupState = currentManifest?.state ?? null;
  const backupActionState = currentManifest?.actionState ?? null;
  const isTerminalBackupState =
    backupState === "completed" ||
    backupState === "validated" ||
    backupState === "invalid" ||
    backupState === "failed" ||
    backupState === "blocked" ||
    backupState === "cancelled";

  // Suspendre le suivi périodique lorsque le volet est replié (`active=false`).
  useEffect(() => {
    if (
      !active ||
      !daemonReady ||
      !backupState ||
      isTerminalBackupState ||
      (backupState !== "claimed" &&
        backupState !== "requested" &&
        backupState !== "authorizing" &&
        backupState !== "dispatching" &&
        backupState !== "executing" &&
        backupState !== "running" &&
        backupState !== "pending" &&
        backupActionState !== "dispatching" &&
        backupActionState !== "authorizing")
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      refresh();
    }, 900);
    return () => {
      window.clearInterval(timer);
    };
  }, [active, backupActionState, backupState, daemonReady, isTerminalBackupState, refresh]);

  const cmd = useSpaceCommand(
    transport,
    (op, receipt) => {
      if (op === "RequestBackup" && receipt.aggregate_id) {
        setManualBackupInput("");
        setBackupId(receipt.aggregate_id);
        setSessionBackupIds((prev) =>
          prev.includes(receipt.aggregate_id) ? prev : [receipt.aggregate_id, ...prev],
        );
        setRestoreConfirmTarget(null);
        setRestoreCancelNotice(null);
      } else if (op === "ValidateBackup") {
        const targetBackup = lastBackupTargetRef.current ?? effectiveBackupId;
        if (targetBackup) {
          setInvalidBackupsById((prev) => {
            if (!prev.has(targetBackup)) return prev;
            const next = new Map(prev);
            next.delete(targetBackup);
            return next;
          });
          setCheckWarningsById((prev) => {
            if (!prev.has(targetBackup)) return prev;
            const next = new Map(prev);
            next.delete(targetBackup);
            return next;
          });
          setValidatedBackupsById((prev) => {
            const next = new Map(prev);
            next.set(targetBackup, {
              checkedAt: new Date().toLocaleTimeString("fr-FR"),
              ref: receipt.result_ref ?? null,
            });
            return next;
          });
        }
      } else if (op === "RestoreBackup") {
        setRestoreConfirmTarget(null);
        setRestoreCancelNotice(null);
        onMutation?.();
      }
      refresh();
    },
    (op, details) => {
      if (op === "ValidateBackup" || op === "RestoreBackup") {
        const targetBackup = lastBackupTargetRef.current ?? effectiveBackupId;
        if (targetBackup) {
          setRestoreConfirmTarget(null);
          const failureKind = classifyBackupFailure(details);
          const checkedAt = new Date().toLocaleTimeString("fr-FR");
          const safeMessage = sanitizeBackupCheckError(details.message);
          if (failureKind === "invalid") {
            setInvalidBackupsById((prev) => {
              const next = new Map(prev);
              next.set(targetBackup, {
                checkedAt,
                reason: safeMessage,
                code: details.code,
              });
              return next;
            });
            setCheckWarningsById((prev) => {
              if (!prev.has(targetBackup)) return prev;
              const next = new Map(prev);
              next.delete(targetBackup);
              return next;
            });
            setValidatedBackupsById((prev) => {
              if (!prev.has(targetBackup)) return prev;
              const next = new Map(prev);
              next.delete(targetBackup);
              return next;
            });
          } else {
            // Ne jamais qualifier les données d’invalides sur panne réseau, issue inconnue ou refus.
            setCheckWarningsById((prev) => {
              const next = new Map(prev);
              next.set(targetBackup, {
                kind: failureKind,
                checkedAt,
                reason: safeMessage,
                code: details.code,
              });
              return next;
            });
          }
        }
      }
      refresh();
    },
    (op, receipt) => {
      if (op === "ValidateBackup" || op === "RestoreBackup") {
        const targetBackup = lastBackupTargetRef.current ?? effectiveBackupId;
        if (targetBackup && (receipt.state === "rejected" || receipt.state === "blocked")) {
          setRestoreConfirmTarget(null);
          setCheckWarningsById((prev) => {
            const next = new Map(prev);
            next.set(targetBackup, {
              kind: "refused",
              checkedAt: new Date().toLocaleTimeString("fr-FR"),
              reason: `Contrôle refusé (${formatEnumLabel(receipt.state)})`,
              code: null,
            });
            return next;
          });
        }
      }
      refresh();
    },
  );

  const describeBackupStatus = useCallback(
    (id: string): { readonly label: string; readonly invalid: boolean } => {
      const manifest = manifestById.get(id);
      if (invalidBackupsById.has(id) || (manifest && isManifestInvalid(manifest))) {
        return { label: "Invalide", invalid: true };
      }
      const warning = checkWarningsById.get(id);
      if (warning) {
        return {
          label:
            warning.kind === "outcome_unknown"
              ? "Issue inconnue"
              : warning.kind === "transient"
                ? "Vérification interrompue"
                : "Contrôle refusé",
          invalid: false,
        };
      }
      if (validatedBackupsById.has(id) || manifest?.state === "validated") {
        return { label: "Manifeste validé", invalid: false };
      }
      if (manifest) {
        return {
          label:
            manifest.state === "executing"
              ? "En cours d’exécution"
              : manifest.state === "authorizing"
                ? "Autorisation en cours"
                : formatEnumLabel(manifest.state),
          invalid: false,
        };
      }
      return { label: "Statut non vérifié", invalid: false };
    },
    [checkWarningsById, invalidBackupsById, manifestById, validatedBackupsById],
  );

  const isSelectedBackupInvalid = Boolean(
    effectiveBackupId && describeBackupStatus(effectiveBackupId).invalid,
  );
  const selectedBackupInvalidReason =
    (effectiveBackupId ? invalidBackupsById.get(effectiveBackupId) : undefined) ??
    (currentManifest?.blockedReason
      ? {
          checkedAt: "manifeste",
          reason: sanitizeBackupCheckError(currentManifest.blockedReason),
          code: null,
        }
      : null);
  const selectedBackupWarning = effectiveBackupId
    ? (checkWarningsById.get(effectiveBackupId) ?? null)
    : null;
  const submitting = cmd.state.kind === "submitting";
  const pendingOperation = cmd.state.kind === "submitting" ? cmd.state.operation : null;
  const selectedBackupValidated = effectiveBackupId
    ? (validatedBackupsById.get(effectiveBackupId) ?? null)
    : null;
  const nextBackupsCursor = knownBackupsPage?.nextCursor ?? null;

  const pinnedManifest = restoreConfirmTarget
    ? (manifestById.get(restoreConfirmTarget.backupId) ?? null)
    : null;
  const pinnedStateLabel = pinnedManifest
    ? formatEnumLabel(pinnedManifest.state)
    : (restoreConfirmTarget?.stateLabel ?? "validation recommandée avant restauration");
  const pinnedDigest =
    pinnedManifest?.manifestDigest ?? restoreConfirmTarget?.manifestDigest ?? null;

  return (
    <section className="panel-card space-panel" aria-label="Sauvegardes et restauration">
      {showHeading ? <h3 className="panel-title">Sauvegardes et restauration</h3> : null}
      <p className="space-muted">
        Conservez une copie des données du service. Vérifiez la sauvegarde avant de la restaurer.
      </p>
      <div className="space-form-grid">
        <SmartField
          label="Sauvegarde"
          loading={knownBackupsRead.state === "loading"}
          value={
            knownBackups.some((item) => item.backupId === effectiveBackupId)
              ? (effectiveBackupId ?? "")
              : ""
          }
          options={knownBackups.map((item, index) => ({
            value: item.backupId,
            label: backupLabel(item, index),
            description: describeBackupStatus(item.backupId).label,
            keywords: [item.backupId],
          }))}
          emptyMessage={
            knownBackupsRead.state === "error"
              ? "Catalogue des sauvegardes indisponible."
              : "Aucune sauvegarde disponible."
          }
          placeholder="Rechercher par date"
          onValueChange={(nextId) => {
            setManualBackupInput("");
            setBackupId(nextId || null);
            setRestoreConfirmTarget(null);
            setRestoreCancelNotice(null);
          }}
        />
      </div>
      {knownBackupsRead.state === "error" ? (
        <div
          role="alert"
          className="space-error-box space-mt-1"
          data-testid="backups-catalog-error"
        >
          <span>
            Impossible de lire la liste des sauvegardes.
            {knownBackups.length > 0 ? " Dernière liste connue affichée (non actualisée)." : ""}
          </span>
          <Button
            className="control-button"
            onPress={() => {
              setCatalogAttempt((n) => n + 1);
            }}
          >
            Réessayer la lecture
          </Button>
        </div>
      ) : null}
      {nextBackupsCursor && nextBackupsCursor !== pagination?.cursor ? (
        <div className="space-actions space-mt-1">
          <Button
            className="control-button"
            isDisabled={knownBackupsRead.state === "loading"}
            onPress={() => {
              setPagination({
                cursor: nextBackupsCursor,
                previous: knownBackups,
              });
            }}
          >
            Charger les sauvegardes suivantes
          </Button>
        </div>
      ) : null}
      <details className="ovpt-disclosure local-disclosure">
        <summary>Choisir une sauvegarde par identifiant</summary>
        <label className="space-field space-mt-2">
          <span>Identifiant de sauvegarde</span>
          <input
            className="control-input mono"
            value={manualBackupInput}
            onChange={(event) => {
              setManualBackupInput(event.currentTarget.value);
              setRestoreConfirmTarget(null);
              setRestoreCancelNotice(null);
            }}
          />
        </label>
        {manualBackupInput.trim() && !isValidUuid(manualBackupInput.trim()) ? (
          <p role="status" className="space-subtitle">
            Vérifiez l’identifiant de sauvegarde.
          </p>
        ) : null}
      </details>

      {restoreCancelNotice ? (
        <div
          className="space-warning-box space-mt-2"
          role="status"
          data-testid="restore-confirm-cancelled-notice"
        >
          <span>{restoreCancelNotice}</span>
        </div>
      ) : null}

      <div className="space-receipt-card space-mt-2" data-testid="selected-backup-summary">
        {effectiveBackupId ? (
          <>
            <div className="header-meta">
              <strong>Sauvegarde sélectionnée</strong>
              {isSelectedBackupInvalid ? (
                <span className="badge badge-danger">Invalide</span>
              ) : selectedBackupWarning ? (
                <span className="badge badge-attention">
                  {selectedBackupWarning.kind === "outcome_unknown"
                    ? "Issue inconnue"
                    : selectedBackupWarning.kind === "transient"
                      ? "Vérification interrompue"
                      : "Contrôle refusé"}
                </span>
              ) : selectedBackupValidated ? (
                <span className="badge badge-success">
                  Manifeste validé ({selectedBackupValidated.checkedAt})
                </span>
              ) : null}
              {backupManifestRead.state === "ready" &&
              backupManifestRead.data.backupId === effectiveBackupId ? (
                <>
                  <span
                    className={`badge ${
                      isSelectedBackupInvalid
                        ? "badge-danger"
                        : backupManifestRead.data.state === "validated" ||
                            backupManifestRead.data.state === "completed"
                          ? "badge-success"
                          : "badge-attention"
                    }`}
                  >
                    {backupManifestRead.data.state === "executing"
                      ? "En cours d’exécution"
                      : backupManifestRead.data.state === "authorizing"
                        ? "Autorisation en cours"
                        : formatEnumLabel(backupManifestRead.data.state)}
                  </span>
                  {backupManifestRead.data.actionState === "approval_required" ? (
                    <span className="badge badge-attention">Approbation requise</span>
                  ) : null}
                </>
              ) : backupManifestRead.state === "error" ? (
                <span className="badge badge-danger">Manifeste indisponible</span>
              ) : (
                <span className="badge">Lecture manifeste…</span>
              )}
            </div>
            {backupManifestRead.state === "ready" &&
            backupManifestRead.data.actionState === "approval_required" ? (
              <div className="space-muted space-mt-1" role="status">
                Approbation humaine sécurisée requise — examinez la demande dans Paramètres →
                Sécurité &amp; Garde.
              </div>
            ) : null}
            {selectedBackupInvalidReason ? (
              <div className="space-error-box space-mt-1" role="alert">
                <span>
                  Dernier contrôle ({selectedBackupInvalidReason.checkedAt}) :{" "}
                  {selectedBackupInvalidReason.reason} — restauration bloquée tant qu&apos;une
                  nouvelle validation ne confirme pas l&apos;intégrité.
                </span>
              </div>
            ) : selectedBackupWarning ? (
              <div
                className="space-warning-box space-mt-1"
                role="status"
                data-testid="backup-check-warning"
              >
                <span>
                  {selectedBackupWarning.kind === "outcome_unknown"
                    ? `Issue inconnue (${selectedBackupWarning.checkedAt}) : ${selectedBackupWarning.reason}. Vérifiez le reçu avant toute nouvelle tentative ; l’intégrité de la sauvegarde n’est pas remise en cause.`
                    : selectedBackupWarning.kind === "transient"
                      ? `Erreur transitoire de communication (${selectedBackupWarning.checkedAt}) : ${selectedBackupWarning.reason}. La sauvegarde n’est pas marquée invalide ; relancez la validation lorsque le service répond.`
                      : `Contrôle refusé (${selectedBackupWarning.checkedAt}) : ${selectedBackupWarning.reason}. La sauvegarde n’est pas marquée corrompue.`}
                </span>
              </div>
            ) : null}
            <details className="ovpt-disclosure local-disclosure">
              <summary>Détails techniques de la sauvegarde</summary>
              <div className="mono">Identifiant {effectiveBackupId}</div>
              {currentManifest ? (
                <dl className="space-kv-list space-mt-2">
                  <div>
                    <dt>État de reprise</dt>
                    <dd>{formatEnumLabel(currentManifest.lineageStatus)}</dd>
                  </div>
                  <div>
                    <dt>Approbation sécurisée</dt>
                    <dd>{formatEnumLabel(currentManifest.actionState)}</dd>
                  </div>
                  <div>
                    <dt>Empreinte</dt>
                    <dd className="mono">{currentManifest.manifestDigest ?? "Indisponible"}</dd>
                  </div>
                </dl>
              ) : null}
            </details>
            {currentManifest?.blockedReason ? (
              <div className="badge badge-danger space-mt-1">
                blocage : {sanitizeBackupCheckError(currentManifest.blockedReason)}
              </div>
            ) : null}
          </>
        ) : knownBackupsRead.state === "loading" ? (
          <span className="space-muted" role="status">
            Chargement de la liste des sauvegardes…
          </span>
        ) : knownBackupsRead.state === "error" ? (
          <span className="space-muted" role="alert">
            Liste des sauvegardes indisponible — réessayez la lecture ou saisissez un identifiant.
          </span>
        ) : (
          <span className="space-muted">
            Aucune sauvegarde sélectionnée — créez ou choisissez une sauvegarde existante.
          </span>
        )}
      </div>

      <div className="space-actions space-mt-2">
        <Button
          className="control-button control-button-primary"
          isPending={pendingOperation === "RequestBackup"}
          isDisabled={readOnlySession || submitting || !daemonReady}
          onPress={() => {
            if (readOnlySession || submitting) return;
            void cmd.submit("RequestBackup", {
              projectId: null,
              aggregateId: newUuid(),
              expectedRevision: 0,
              payload: {},
            });
          }}
        >
          Créer une sauvegarde
        </Button>
        <Button
          className="control-button"
          isPending={pendingOperation === "ValidateBackup"}
          isDisabled={readOnlySession || submitting || !daemonReady || !effectiveBackupId}
          onPress={() => {
            if (readOnlySession || submitting || !effectiveBackupId) {
              return;
            }
            lastBackupTargetRef.current = effectiveBackupId;
            void cmd.submit("ValidateBackup", {
              projectId: null,
              aggregateId: effectiveBackupId,
              expectedRevision: 0,
              payload: { backup_id: effectiveBackupId },
            });
          }}
        >
          Valider la sauvegarde
        </Button>
        <Button
          className="control-button"
          isDisabled={
            readOnlySession ||
            submitting ||
            !daemonReady ||
            !effectiveBackupId ||
            isSelectedBackupInvalid
          }
          onPress={() => {
            if (readOnlySession || submitting || !effectiveBackupId || isSelectedBackupInvalid) {
              return;
            }
            // Figer explicitement la sélection cible pour qu’une actualisation ne puisse la déplacer.
            setBackupId(effectiveBackupId);
            setRestoreCancelNotice(null);
            setRestoreConfirmTarget({
              backupId: effectiveBackupId,
              stateLabel: currentManifest
                ? formatEnumLabel(currentManifest.state)
                : "validation recommandée avant restauration",
              manifestDigest: currentManifest?.manifestDigest ?? null,
            });
          }}
        >
          Restaurer la sauvegarde
        </Button>
      </div>

      {restoreConfirmTarget ? (
        <div
          className="space-warning-box space-mt-2"
          role="region"
          aria-label="Confirmation de restauration de sauvegarde"
          data-testid="restore-backup-confirmation"
        >
          <div>
            <strong>Confirmation requise — restauration de la sauvegarde sélectionnée</strong>
            <p className="space-muted backup-confirm-note">
              État : {pinnedStateLabel} · Impact : passage exclusif en mode reprise en lecture seule
              puis bascule manuelle requise vers la lignée restaurée.
            </p>
            <details className="ovpt-disclosure local-disclosure space-mt-1">
              <summary>Détails techniques</summary>
              <p className="mono">Sauvegarde : {restoreConfirmTarget.backupId}</p>
              {pinnedDigest ? <p className="mono">Empreinte : {pinnedDigest}</p> : null}
            </details>
          </div>
          <div className="header-meta">
            <Button
              className="control-button"
              onPress={() => {
                setRestoreConfirmTarget(null);
              }}
            >
              Annuler
            </Button>
            <Button
              className="control-button control-button-primary"
              isPending={pendingOperation === "RestoreBackup"}
              isDisabled={
                readOnlySession ||
                submitting ||
                !daemonReady ||
                invalidBackupsById.has(restoreConfirmTarget.backupId) ||
                Boolean(pinnedManifest && isManifestInvalid(pinnedManifest))
              }
              onPress={() => {
                if (readOnlySession || submitting) return;
                const pinnedId = restoreConfirmTarget.backupId;
                lastBackupTargetRef.current = pinnedId;
                void cmd.submit("RestoreBackup", {
                  projectId: null,
                  aggregateId: pinnedId,
                  expectedRevision: 0,
                  payload: {
                    backup_id: pinnedId,
                    confirm_exclusive_recovery: true,
                    ...(pinnedDigest ? { expected_manifest_digest: pinnedDigest } : {}),
                  },
                });
              }}
            >
              Confirmer la restauration
            </Button>
          </div>
        </div>
      ) : null}
      <CommandFeedbackBox
        state={cmd.state}
        testId="backups-command-feedback"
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
