// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { formatLocalizedTimeString, getDateTimeFormatter } from "../../i18n/formatters";
import { SmartField } from "../../components/SmartField";
import { isWorkspaceScopedMultiTenant, useRuntimeContext } from "../../ipc/runtimeContext";
import type { CommandReceipt, GuiQueryInput, TransportAdapter } from "../../ipc/types";
import { useIpcRead } from "../../ipc/useIpcRead";
import { newUuid } from "../../ipc/uuid";
import {
  CommandFeedbackBox,
  asOptionalRecord,
  asRecord,
  decodeRecordList,
  extractErrorDetails,
  formatEnumLabel,
  isOutcomeUnknownError,
  isSuccessReceiptState,
  isValidUuid,
  readOptionalString,
  readString,
  readUrlSearchParam,
  sanitizeDaemonErrorText,
  useSpaceCommand,
  useUrlSearchParamSync,
} from "../shared";
import { readCurrentCommandReceipt } from "../useOrchestrationCommand";
import { t, useI18n } from "../../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../../components/ui/UiDisclosure";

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

const NON_RESTORABLE_BACKUP_STATES = new Set([
  "invalid",
  "failed",
  "cancelled",
  "blocked",
  "executing",
  "running",
  "claimed",
  "requested",
  "authorizing",
  "dispatching",
]);

function isManifestNotRestorable(manifest: BackupManifestView): boolean {
  return isManifestInvalid(manifest) || NON_RESTORABLE_BACKUP_STATES.has(manifest.state);
}

const BACKUP_DATE = {
  format(value: Date | number): string {
    return getDateTimeFormatter("backup-date", {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(value);
  },
};
const BACKUP_TIME_PRECISE = {
  format(value: Date | number): string {
    return getDateTimeFormatter("backup-time-precise", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(value);
  },
};

type SessionBackupEntry = {
  readonly id: string;
  readonly createdAtIso: string;
  readonly order: number;
};

function backupLabel(
  item: KnownBackupRow,
  index: number,
  sessionEntry?: SessionBackupEntry,
  duplicateBaseLabel = false,
): string {
  const shortRef = `#${item.backupId.slice(-8)}`;
  const date = new Date(item.occurredAt);
  if (!Number.isNaN(date.valueOf())) {
    const base = BACKUP_DATE.format(date);
    return duplicateBaseLabel
      ? `${base} (${BACKUP_TIME_PRECISE.format(date)} · ${shortRef})`
      : base;
  }
  if (sessionEntry) {
    const createdDate = new Date(sessionEntry.createdAtIso);
    const timePart = Number.isNaN(createdDate.valueOf())
      ? ""
      : ` · ${BACKUP_TIME_PRECISE.format(createdDate)}`;
    return t("ui.spaces.terminals.BackupsPanel.creee_pendant_cette_session__6cdd7c", {
      p0: String(sessionEntry.order),
      p1: timePart,
      p2: shortRef,
    });
  }
  return item.occurredAt === "session"
    ? t("ui.spaces.terminals.BackupsPanel.creee_pendant_cette_session__60d27d", { p0: shortRef })
    : t("ui.spaces.terminals.BackupsPanel.sauvegarde_p0_p1_5cfbf8", {
        p0: String(index + 1),
        p1: shortRef,
      });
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
  const { t } = useI18n();
  const runtime = useRuntimeContext();
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const [attempt, setAttempt] = useState(0);
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [backupId, setBackupId] = useState<string | null>(() => readUrlSearchParam("backup"));
  const [sessionBackups, setSessionBackups] = useState<readonly SessionBackupEntry[]>([]);
  const sessionBackupCounterRef = useRef(0);
  const [manualBackupInput, setManualBackupInput] = useState("");
  const [abandonedCommandId, setAbandonedCommandId] = useState<string | null>(null);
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
  const [pendingValidationById, setPendingValidationById] = useState<
    ReadonlyMap<string, { readonly requestedAt: string }>
  >(() => new Map());
  const [validatedBackupsById, setValidatedBackupsById] = useState<
    ReadonlyMap<string, { readonly checkedAt: string; readonly ref: string | null }>
  >(() => new Map());
  const [manifestById, setManifestById] = useState<ReadonlyMap<string, BackupManifestView>>(
    () => new Map(),
  );
  const lastBackupTargetRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Synchroniser la cible sur navigation navigateur (`popstate`) et annuler toute confirmation obsolète.
  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handlePopState = () => {
      setManualBackupInput("");
      setBackupId(readUrlSearchParam("backup"));
      setRestoreConfirmTarget(null);
      setRestoreCancelNotice(null);
    };
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, []);

  const backupEventsReq = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady && !workspaceScoped
        ? {
            project_id: null,
            payload: {
              event_type: "BackupRequested",
              page_size: 20,
              ...(pagination ? { opaque_cursor: pagination.cursor } : {}),
            },
          }
        : null,
    [daemonReady, pagination, workspaceScoped],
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

  const sessionBackupById = useMemo(
    () => new Map(sessionBackups.map((entry) => [entry.id, entry])),
    [sessionBackups],
  );

  // AUI-4570 : rapprocher les sauvegardes créées en session de leurs dates confirmées par le service.
  const knownBackups = useMemo<KnownBackupRow[]>(() => {
    const serverById = new Map<string, KnownBackupRow>();
    for (const row of pagination?.previous ?? []) {
      if (!serverById.has(row.backupId)) {
        serverById.set(row.backupId, row);
      }
    }
    for (const row of knownBackupsPage?.items ?? []) {
      if (!serverById.has(row.backupId)) {
        serverById.set(row.backupId, row);
      }
    }
    const byId = new Map<string, KnownBackupRow>();
    for (const entry of sessionBackups) {
      const confirmed = serverById.get(entry.id);
      byId.set(entry.id, {
        backupId: entry.id,
        occurredAt: confirmed?.occurredAt ? confirmed.occurredAt : "session",
      });
    }
    for (const [id, row] of serverById) {
      if (!byId.has(id)) {
        byId.set(id, row);
      }
    }
    return Array.from(byId.values());
  }, [knownBackupsPage, pagination, sessionBackups]);

  const duplicateBackupDateLabels = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of knownBackups) {
      const parsed = new Date(row.occurredAt);
      if (!Number.isNaN(parsed.valueOf())) {
        const formatted = BACKUP_DATE.format(parsed);
        counts.set(formatted, (counts.get(formatted) ?? 0) + 1);
      }
    }
    const dupes = new Set<string>();
    for (const [label, count] of counts) {
      if (count > 1) dupes.add(label);
    }
    return dupes;
  }, [knownBackups]);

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
      daemonReady && !workspaceScoped && effectiveBackupId && isValidUuid(effectiveBackupId)
        ? { project_id: null, payload: { backup_id: effectiveBackupId } }
        : null,
    [daemonReady, effectiveBackupId, workspaceScoped],
  );
  const decodeBackupManifestForTarget = useCallback(
    (value: unknown): BackupManifestView => {
      const manifest = decodeBackupManifest(value);
      if (effectiveBackupId && manifest.backupId !== effectiveBackupId) {
        throw new Error(t("ui.spaces.shared.recu_incoherent_avec_la_cible"));
      }
      return manifest;
    },
    [effectiveBackupId, t],
  );
  const backupManifestRead = useIpcRead(
    transport,
    "GetBackupManifest",
    backupManifestReq,
    decodeBackupManifestForTarget,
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
      if (isManifestInvalid(manifest)) {
        setValidatedBackupsById((prev) => {
          if (!prev.has(manifest.backupId)) return prev;
          const next = new Map(prev);
          next.delete(manifest.backupId);
          return next;
        });
        setPendingValidationById((prev) => {
          if (!prev.has(manifest.backupId)) return prev;
          const next = new Map(prev);
          next.delete(manifest.backupId);
          return next;
        });
      }
    }
  }, [backupManifestRead]);

  // Réinitialiser la confirmation de restauration lors du repli ou changement de portée sans perdre la sélection.
  useEffect(() => {
    if (!active || workspaceScoped) {
      setRestoreConfirmTarget(null);
    }
  }, [active, workspaceScoped]);

  // Annuler explicitement la confirmation si la cible épinglée devient invalide, indisponible ou change d'empreinte.
  useEffect(() => {
    if (!restoreConfirmTarget) {
      return;
    }
    const pinnedId = restoreConfirmTarget.backupId;
    const pinnedManifest = manifestById.get(pinnedId);
    if (
      invalidBackupsById.has(pinnedId) ||
      (pinnedManifest && isManifestNotRestorable(pinnedManifest))
    ) {
      setRestoreConfirmTarget(null);
      setRestoreCancelNotice(
        t("ui.spaces.terminals.BackupsPanel.confirmation_de_restauration_62ec3c"),
      );
      return;
    }
    if (pinnedManifest && pinnedManifest.manifestDigest !== restoreConfirmTarget.manifestDigest) {
      setRestoreConfirmTarget(null);
      setRestoreCancelNotice(
        t("ui.spaces.terminals.BackupsPanel.confirmation_de_restauration_manifeste_modifie"),
      );
      return;
    }
    if (backupManifestRead.state === "error" && effectiveBackupId === pinnedId) {
      setRestoreConfirmTarget(null);
      setRestoreCancelNotice(
        t("ui.spaces.terminals.BackupsPanel.confirmation_de_restauration_e36624"),
      );
    }
  }, [
    backupManifestRead.state,
    effectiveBackupId,
    invalidBackupsById,
    manifestById,
    restoreConfirmTarget,
    t,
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

  const applyValidationSuccess = useCallback((targetBackup: string, receipt: CommandReceipt) => {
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
    if (receipt.state === "completed") {
      setPendingValidationById((prev) => {
        if (!prev.has(targetBackup)) return prev;
        const next = new Map(prev);
        next.delete(targetBackup);
        return next;
      });
      setValidatedBackupsById((prev) => {
        const next = new Map(prev);
        next.set(targetBackup, {
          checkedAt: formatLocalizedTimeString(new Date()),
          ref: receipt.result_ref ?? null,
        });
        return next;
      });
    } else {
      // Une validation simplement acceptée remplace toute validation terminée antérieure tant qu'elle reste en attente.
      setValidatedBackupsById((prev) => {
        if (!prev.has(targetBackup)) return prev;
        const next = new Map(prev);
        next.delete(targetBackup);
        return next;
      });
      setPendingValidationById((prev) => {
        const next = new Map(prev);
        next.set(targetBackup, {
          requestedAt: formatLocalizedTimeString(new Date()),
        });
        return next;
      });
    }
  }, []);

  const applyValidationRefused = useCallback(
    (targetBackup: string, receipt: CommandReceipt) => {
      if (receipt.state !== "rejected" && receipt.state !== "blocked") {
        return;
      }
      setRestoreConfirmTarget(null);
      setPendingValidationById((prev) => {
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
      setCheckWarningsById((prev) => {
        const next = new Map(prev);
        next.set(targetBackup, {
          kind: "refused",
          checkedAt: formatLocalizedTimeString(new Date()),
          reason: `${t("ui.spaces.terminals.BackupsPanel.controle_refuse_f6b4b6")} (${formatEnumLabel(receipt.state)})`,
          code: null,
        });
        return next;
      });
    },
    [t],
  );

  const applyValidationFailure = useCallback(
    (targetBackup: string, details: ReturnType<typeof extractErrorDetails>) => {
      setRestoreConfirmTarget(null);
      setPendingValidationById((prev) => {
        if (!prev.has(targetBackup)) return prev;
        const next = new Map(prev);
        next.delete(targetBackup);
        return next;
      });
      const failureKind = classifyBackupFailure(details);
      const checkedAt = formatLocalizedTimeString(new Date());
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
    },
    [],
  );

  const cmd = useSpaceCommand(
    transport,
    (op, receipt) => {
      setAbandonedCommandId(null);
      if (op === "RequestBackup" && receipt.aggregate_id) {
        setManualBackupInput("");
        setBackupId(receipt.aggregate_id);
        setSessionBackups((prev) => {
          if (prev.some((entry) => entry.id === receipt.aggregate_id)) return prev;
          sessionBackupCounterRef.current += 1;
          return [
            {
              id: receipt.aggregate_id,
              createdAtIso: receipt.accepted_at || new Date().toISOString(),
              order: sessionBackupCounterRef.current,
            },
            ...prev,
          ];
        });
        setRestoreConfirmTarget(null);
        setRestoreCancelNotice(null);
        if (receipt.state === "completed") {
          const createdId = receipt.aggregate_id;
          const autoCommandId = newUuid();
          lastBackupTargetRef.current = createdId;
          void transport
            .submitCommand("ValidateBackup", {
              command_id: autoCommandId,
              project_id: null,
              aggregate_id: createdId,
              expected_revision: receipt.new_revision,
              payload: { backup_id: createdId },
            })
            .then((valReceipt) => {
              if (!mountedRef.current) return;
              if (
                valReceipt.command_id !== autoCommandId ||
                valReceipt.aggregate_id !== createdId
              ) {
                setCheckWarningsById((prev) => {
                  const next = new Map(prev);
                  next.set(createdId, {
                    kind: "outcome_unknown",
                    checkedAt: formatLocalizedTimeString(new Date()),
                    reason: t("ui.spaces.shared.recu_incoherent_avec_la_cible"),
                    code: null,
                  });
                  return next;
                });
                return;
              }
              if (isSuccessReceiptState(valReceipt.state)) {
                applyValidationSuccess(createdId, valReceipt);
              } else {
                applyValidationRefused(createdId, valReceipt);
              }
            })
            .catch((error: unknown) => {
              if (!mountedRef.current) return;
              applyValidationFailure(createdId, extractErrorDetails(error));
            });
        }
      } else if (op === "ValidateBackup") {
        const targetBackup =
          receipt.aggregate_id || lastBackupTargetRef.current || effectiveBackupId;
        if (targetBackup) {
          applyValidationSuccess(targetBackup, receipt);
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
          applyValidationFailure(targetBackup, details);
        }
      }
      refresh();
    },
    (op, receipt) => {
      if (op === "ValidateBackup" || op === "RestoreBackup") {
        const targetBackup =
          receipt.aggregate_id || lastBackupTargetRef.current || effectiveBackupId;
        if (targetBackup) {
          applyValidationRefused(targetBackup, receipt);
        }
      }
      refresh();
    },
  );

  const describeBackupStatus = useCallback(
    (id: string): { readonly label: string; readonly invalid: boolean } => {
      const manifest = manifestById.get(id);
      if (invalidBackupsById.has(id) || (manifest && isManifestInvalid(manifest))) {
        return {
          label: t("ui.components.workflows.WorkflowScaleWorkbench.invalide_1a7c6c"),
          invalid: true,
        };
      }
      const warning = checkWarningsById.get(id);
      if (warning) {
        return {
          label:
            warning.kind === "outcome_unknown"
              ? t("ui.components.TimelinePanel.issue_inconnue_e189f4")
              : warning.kind === "transient"
                ? t("ui.spaces.terminals.BackupsPanel.verification_interrompue_afaddb")
                : t("ui.spaces.terminals.BackupsPanel.controle_refuse_f6b4b6"),
          invalid: false,
        };
      }
      if (pendingValidationById.has(id)) {
        return {
          label: t("ui.spaces.terminals.BackupsPanel.validation_en_attente_ed10c9"),
          invalid: false,
        };
      }
      if (validatedBackupsById.has(id) || manifest?.state === "validated") {
        return {
          label: t("ui.spaces.terminals.BackupsPanel.manifeste_valide_0b36b0"),
          invalid: false,
        };
      }
      if (manifest) {
        return {
          label:
            manifest.state === "executing"
              ? t("ui.spaces.terminals.BackupsPanel.en_cours_d_execution_09619a")
              : manifest.state === "authorizing"
                ? t("ui.components.workflows.workflowGraphModel.autorisation_en_cours_c00ca8")
                : formatEnumLabel(manifest.state),
          invalid: false,
        };
      }
      return {
        label: t("ui.spaces.terminals.BackupsPanel.statut_non_verifie_f8bb30"),
        invalid: false,
      };
    },
    [
      checkWarningsById,
      invalidBackupsById,
      manifestById,
      pendingValidationById,
      validatedBackupsById,
      t,
    ],
  );

  // AUI-4569 : suspendre tout nouvel envoi de sauvegarde tant qu’une opération précédente reste incertaine (`outcome_unknown`).
  const unknownCmdState = cmd.state.kind === "outcome_unknown" ? cmd.state : null;
  const reconciledReceipt = unknownCmdState ? readCurrentCommandReceipt(unknownCmdState) : null;
  const effectiveCmdState =
    unknownCmdState && reconciledReceipt
      ? {
          kind: "receipt" as const,
          operation: unknownCmdState.operation,
          command: unknownCmdState.command,
          receipt: reconciledReceipt,
        }
      : cmd.state;
  const unresolvedUnknownCmd =
    effectiveCmdState.kind === "outcome_unknown" &&
    abandonedCommandId !== effectiveCmdState.command.command_id
      ? effectiveCmdState
      : null;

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
  const submitting = effectiveCmdState.kind === "submitting";
  const commandLocked = submitting || unresolvedUnknownCmd !== null;
  const pendingOperation =
    effectiveCmdState.kind === "submitting" ? effectiveCmdState.operation : null;
  const selectedBackupValidated = effectiveBackupId
    ? (validatedBackupsById.get(effectiveBackupId) ?? null)
    : null;
  const selectedBackupValidationPending = effectiveBackupId
    ? (pendingValidationById.get(effectiveBackupId) ?? null)
    : null;
  const nextBackupsCursor = knownBackupsPage?.nextCursor ?? null;

  const isSelectedManifestNotRestorable = Boolean(
    currentManifest && isManifestNotRestorable(currentManifest),
  );
  const isManifestLoadingWithoutData =
    backupManifestRead.state === "loading" && currentManifest === null;
  const restoreDisabled =
    readOnlySession ||
    commandLocked ||
    !daemonReady ||
    !effectiveBackupId ||
    isSelectedBackupInvalid ||
    isSelectedManifestNotRestorable ||
    isManifestLoadingWithoutData;
  const pinnedManifest = restoreConfirmTarget
    ? (manifestById.get(restoreConfirmTarget.backupId) ?? null)
    : null;
  const pinnedStateLabel = pinnedManifest
    ? formatEnumLabel(pinnedManifest.state)
    : (restoreConfirmTarget?.stateLabel ??
      t("ui.spaces.terminals.BackupsPanel.validation_recommandee_avant_ea1e4e"));
  const pinnedDigest = restoreConfirmTarget?.manifestDigest ?? null;

  if (workspaceScoped) {
    return (
      <section
        className="panel-card space-panel"
        aria-label={t("ui.spaces.TerminalsSpace.sauvegardes_et_restauration_3a551b")}
      >
        {showHeading ? (
          <h3 className="panel-title">
            {t("ui.spaces.TerminalsSpace.sauvegardes_et_restauration_3a551b")}
          </h3>
        ) : null}
        <div
          className="ui-wizard-info-box"
          role="note"
          data-testid="backups-workspace-scope-notice"
        >
          {t("workspaceScope.backupsUnavailable")}
        </div>
      </section>
    );
  }

  return (
    <section
      className="panel-card space-panel"
      aria-label={t("ui.spaces.TerminalsSpace.sauvegardes_et_restauration_3a551b")}
    >
      {showHeading ? (
        <h3 className="panel-title">
          {t("ui.spaces.TerminalsSpace.sauvegardes_et_restauration_3a551b")}
        </h3>
      ) : null}
      <p className="space-muted">
        {t("ui.spaces.terminals.BackupsPanel.conservez_une_copie_des_donn_54cc69")}{" "}
      </p>
      <div className="space-form-grid">
        <SmartField
          label={t("ui.spaces.terminals.BackupsPanel.sauvegarde_2306f5")}
          loading={knownBackupsRead.state === "loading"}
          value={
            knownBackups.some((item) => item.backupId === effectiveBackupId)
              ? (effectiveBackupId ?? "")
              : ""
          }
          options={knownBackups.map((item, index) => {
            const parsedDate = new Date(item.occurredAt);
            const isDupe =
              !Number.isNaN(parsedDate.valueOf()) &&
              duplicateBackupDateLabels.has(BACKUP_DATE.format(parsedDate));
            return {
              value: item.backupId,
              label: backupLabel(item, index, sessionBackupById.get(item.backupId), isDupe),
              description: describeBackupStatus(item.backupId).label,
              keywords: [item.backupId],
            };
          })}
          emptyMessage={
            knownBackupsRead.state === "error"
              ? t("ui.spaces.terminals.BackupsPanel.catalogue_des_sauvegardes_in_c2488f")
              : t("ui.spaces.terminals.BackupsPanel.aucune_sauvegarde_disponible_18365d")
          }
          placeholder={t("ui.spaces.terminals.BackupsPanel.rechercher_par_date_eee811")}
          onValueChange={(nextId) => {
            setManualBackupInput("");
            setBackupId(nextId || null);
            setRestoreConfirmTarget(null);
            setRestoreCancelNotice(null);
          }}
          testId="backups-field-sauvegarde"
        />
      </div>
      {knownBackupsRead.state === "error" ? (
        <div
          role="alert"
          className="space-error-box space-mt-1"
          data-testid="backups-catalog-error"
        >
          <span>
            {t("ui.spaces.terminals.BackupsPanel.impossible_de_lire_la_liste__933e21")}{" "}
            {knownBackups.length > 0
              ? t("ui.spaces.terminals.BackupsPanel.derniere_liste_connue_affich_0cbfaf")
              : ""}
          </span>
          <Button
            className="control-button"
            onPress={() => {
              setCatalogAttempt((n) => n + 1);
            }}
            data-testid="backups-btn-reessayer-la-lecture"
          >
            {t("ui.components.ProviderProfilesPanel.reessayer_la_lecture_709fcc")}{" "}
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
            data-testid="backups-btn-charger-les-sauvegardes-suiv"
          >
            {t("ui.spaces.terminals.BackupsPanel.charger_les_sauvegardes_suiv_3eee04")}{" "}
          </Button>
        </div>
      ) : null}
      <UiDisclosure className="ovpt-disclosure local-disclosure">
        <UiDisclosureSummary data-testid="backups-disclosure-choisir-une-sauvegarde-par-i">
          {t("ui.spaces.terminals.BackupsPanel.choisir_une_sauvegarde_par_i_3d7304")}
        </UiDisclosureSummary>
        <label className="space-field space-mt-2">
          <span>{t("ui.components.HomeConnectionNotice.identifiant_de_sauvegarde_8e9383")}</span>
          <input
            className="control-input mono"
            value={manualBackupInput}
            onChange={(event) => {
              setManualBackupInput(event.currentTarget.value);
              setRestoreConfirmTarget(null);
              setRestoreCancelNotice(null);
            }}
            data-testid="backups-input-item-l836"
          />
        </label>
        {manualBackupInput.trim() && !isValidUuid(manualBackupInput.trim()) ? (
          <p
            role="status"
            className="space-subtitle"
            data-testid="backups-alert-verifiez-l-identifiant-de-sa"
          >
            {t("ui.spaces.terminals.BackupsPanel.verifiez_l_identifiant_de_sa_cd1a95")}{" "}
          </p>
        ) : null}
      </UiDisclosure>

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
              <strong>
                {t("ui.spaces.terminals.BackupsPanel.sauvegarde_selectionnee_629f5a")}
              </strong>
              {isSelectedBackupInvalid ? (
                <span className="badge badge-danger" data-testid="backups-badge-invalide">
                  {t("ui.components.workflows.WorkflowScaleWorkbench.invalide_1a7c6c")}
                </span>
              ) : selectedBackupWarning ? (
                <span
                  className="badge badge-attention"
                  data-testid="backups-badge-verification-interrompue"
                >
                  {selectedBackupWarning.kind === "outcome_unknown"
                    ? t("ui.components.TimelinePanel.issue_inconnue_e189f4")
                    : selectedBackupWarning.kind === "transient"
                      ? t("ui.spaces.terminals.BackupsPanel.verification_interrompue_afaddb")
                      : t("ui.spaces.terminals.BackupsPanel.controle_refuse_f6b4b6")}
                </span>
              ) : selectedBackupValidationPending ? (
                <span
                  className="badge badge-attention"
                  data-testid="backup-validation-pending-badge"
                >
                  {t("ui.spaces.terminals.BackupsPanel.validation_en_attente_f238db")}
                  {selectedBackupValidationPending.requestedAt})
                </span>
              ) : selectedBackupValidated && backupManifestRead.state !== "error" ? (
                <span className="badge badge-success" data-testid="backups-badge-manifeste-valide">
                  {t("ui.spaces.terminals.BackupsPanel.manifeste_valide_d55da9")}
                  {selectedBackupValidated.checkedAt})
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
                    data-testid="backups-badge-en-cours-d-execution"
                  >
                    {backupManifestRead.data.state === "executing"
                      ? t("ui.spaces.terminals.BackupsPanel.en_cours_d_execution_09619a")
                      : backupManifestRead.data.state === "authorizing"
                        ? t(
                            "ui.components.workflows.workflowGraphModel.autorisation_en_cours_c00ca8",
                          )
                        : formatEnumLabel(backupManifestRead.data.state)}
                  </span>
                  {backupManifestRead.data.actionState === "approval_required" ? (
                    <span
                      className="badge badge-attention"
                      data-testid="backups-badge-approbation-requise"
                    >
                      {t("ui.components.workflows.workflowGraphModel.approbation_requise_0ce085")}
                    </span>
                  ) : null}
                </>
              ) : backupManifestRead.state === "error" ? (
                <span
                  className="badge badge-danger"
                  data-testid="backups-badge-manifeste-indisponible"
                >
                  {t("ui.spaces.terminals.BackupsPanel.manifeste_indisponible_e2ace0")}
                </span>
              ) : (
                <span className="badge" data-testid="backups-badge-lecture-manifeste">
                  {t("ui.spaces.terminals.BackupsPanel.lecture_manifeste_42514d")}
                </span>
              )}
            </div>
            {backupManifestRead.state === "ready" &&
            backupManifestRead.data.actionState === "approval_required" ? (
              <div
                className="space-muted space-mt-1"
                role="status"
                data-testid="backups-alert-approbation-humaine-securise"
              >
                {t("ui.spaces.terminals.BackupsPanel.approbation_humaine_securise_4e6bf9")}{" "}
              </div>
            ) : null}
            {selectedBackupInvalidReason ? (
              <div
                className="space-error-box space-mt-1"
                role="alert"
                data-testid="backups-alert-item-l938"
              >
                <span>
                  {t("ui.spaces.terminals.BackupsPanel.dernier_controle_37c0cf")}
                  {selectedBackupInvalidReason.checkedAt}) : {selectedBackupInvalidReason.reason}{" "}
                  {t("ui.spaces.terminals.BackupsPanel.restauration_bloquee_tant_qu_3a37c3")}{" "}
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
                    ? t("ui.spaces.terminals.BackupsPanel.issue_inconnue_p0_p1_verifie_544d2e", {
                        p0: selectedBackupWarning.checkedAt,
                        p1: selectedBackupWarning.reason,
                      })
                    : selectedBackupWarning.kind === "transient"
                      ? t("ui.spaces.terminals.BackupsPanel.erreur_transitoire_de_commun_48d547", {
                          p0: selectedBackupWarning.checkedAt,
                          p1: selectedBackupWarning.reason,
                        })
                      : t("ui.spaces.terminals.BackupsPanel.controle_refuse_p0_p1_la_sau_ff98b5", {
                          p0: selectedBackupWarning.checkedAt,
                          p1: selectedBackupWarning.reason,
                        })}
                </span>
              </div>
            ) : null}
            {effectiveBackupId &&
            validatedBackupsById.has(effectiveBackupId) &&
            !isSelectedBackupInvalid &&
            !selectedBackupWarning &&
            !selectedBackupValidationPending &&
            backupManifestRead.state !== "error" ? (
              <span
                className="badge badge-success space-mb-1"
                data-testid="backup-integrity-verified"
              >
                {t("m321.backups.integrityVerified")}
              </span>
            ) : null}
            <UiDisclosure className="ovpt-disclosure local-disclosure">
              <UiDisclosureSummary data-testid="backups-disclosure-details-techniques-de-la-sau">
                {t("ui.spaces.terminals.BackupsPanel.details_techniques_de_la_sau_bffa79")}
              </UiDisclosureSummary>
              <div className="mono">
                {t("auth.username")} {effectiveBackupId}
              </div>
              {currentManifest ? (
                <dl className="space-kv-list space-mt-2">
                  <div>
                    <dt>{t("ui.spaces.terminals.BackupsPanel.etat_de_reprise_cc85db")}</dt>
                    <dd>{formatEnumLabel(currentManifest.lineageStatus)}</dd>
                  </div>
                  <div>
                    <dt>{t("ui.spaces.terminals.BackupsPanel.approbation_securisee_b57ad3")}</dt>
                    <dd>{formatEnumLabel(currentManifest.actionState)}</dd>
                  </div>
                  <div>
                    <dt>{t("ui.spaces.terminals.BackupsPanel.empreinte_label")}</dt>
                    <dd className="mono">
                      {currentManifest.manifestDigest ??
                        t("ui.components.DiffAndReportPanel.indisponible_c04980")}
                    </dd>
                  </div>
                </dl>
              ) : null}
            </UiDisclosure>
            {currentManifest?.blockedReason ? (
              <div className="badge badge-danger space-mt-1" data-testid="backups-badge-blocage">
                {t("ui.spaces.terminals.BackupsPanel.blocage_261a7a")}{" "}
                {sanitizeBackupCheckError(currentManifest.blockedReason)}
              </div>
            ) : null}
          </>
        ) : knownBackupsRead.state === "loading" ? (
          <span
            className="space-muted"
            role="status"
            data-testid="backups-alert-chargement-de-la-liste-des-s"
          >
            {t("ui.spaces.terminals.BackupsPanel.chargement_de_la_liste_des_s_f410d8")}{" "}
          </span>
        ) : knownBackupsRead.state === "error" ? (
          <span
            className="space-muted"
            role="alert"
            data-testid="backups-alert-liste-des-sauvegardes-indisp"
          >
            {t("ui.spaces.terminals.BackupsPanel.liste_des_sauvegardes_indisp_ab6fe1")}{" "}
          </span>
        ) : (
          <span className="space-muted">
            {t("ui.spaces.terminals.BackupsPanel.aucune_sauvegarde_selectionn_5e7f48")}{" "}
          </span>
        )}
      </div>

      <div className="space-actions space-mt-2">
        <Button
          className="control-button control-button-primary"
          isPending={pendingOperation === "RequestBackup"}
          isDisabled={readOnlySession || commandLocked || !daemonReady}
          onPress={() => {
            if (readOnlySession || commandLocked || !daemonReady) return;
            void cmd.submit("RequestBackup", {
              projectId: null,
              aggregateId: newUuid(),
              expectedRevision: 0,
              payload: {},
            });
          }}
          data-testid="backups-btn-creer-une-sauvegarde"
        >
          {t("ui.spaces.terminals.BackupsPanel.creer_une_sauvegarde_541102")}{" "}
        </Button>
        <Button
          className="control-button"
          isPending={pendingOperation === "ValidateBackup"}
          isDisabled={readOnlySession || commandLocked || !daemonReady || !effectiveBackupId}
          onPress={() => {
            if (readOnlySession || commandLocked || !daemonReady || !effectiveBackupId) {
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
          data-testid="backups-btn-valider-la-sauvegarde"
        >
          {t("ui.spaces.terminals.BackupsPanel.valider_la_sauvegarde_a54d0b")}{" "}
        </Button>
        <Button
          className="control-button"
          isDisabled={restoreDisabled}
          onPress={() => {
            if (restoreDisabled || !effectiveBackupId) {
              return;
            }
            if (backupManifestRead.state === "error") {
              setRestoreConfirmTarget(null);
              setRestoreCancelNotice(
                t("ui.spaces.terminals.BackupsPanel.confirmation_de_restauration_e36624"),
              );
              return;
            }
            if (!currentManifest || isManifestNotRestorable(currentManifest)) {
              return;
            }
            // Figer explicitement la sélection cible et son empreinte pour qu’une actualisation ne puisse les substituer.
            setBackupId(effectiveBackupId);
            setRestoreCancelNotice(null);
            setRestoreConfirmTarget({
              backupId: effectiveBackupId,
              stateLabel: formatEnumLabel(currentManifest.state),
              manifestDigest: currentManifest.manifestDigest,
            });
          }}
          data-testid="backups-btn-restaurer-la-sauvegarde"
        >
          {t("ui.spaces.terminals.BackupsPanel.restaurer_la_sauvegarde_2aeab3")}{" "}
        </Button>
      </div>
      {isSelectedManifestNotRestorable && !isSelectedBackupInvalid && currentManifest ? (
        <p
          className="space-muted space-mt-1"
          role="status"
          data-testid="backups-restore-unavailable-state"
        >
          {t("ui.spaces.terminals.BackupsPanel.restauration_indisponible_etat", {
            p0: formatEnumLabel(currentManifest.state),
          })}
        </p>
      ) : null}
      {!daemonReady ? (
        <p className="space-muted space-mt-1" role="status" data-testid="backups-disconnected-hint">
          {t("ui.spaces.terminals.BackupsPanel.les_operations_de_sauvegarde_482a1f")}{" "}
        </p>
      ) : null}
      {unresolvedUnknownCmd ? (
        <div
          className="space-warning-box space-mt-2"
          role="status"
          data-testid="backup-command-lock-banner"
        >
          <span>
            {t("ui.components.workflows.WorkflowScaleWorkbench.operation_a1fa7e")}{" "}
            {unresolvedUnknownCmd.operation}{" "}
            {t("ui.spaces.terminals.BackupsPanel.a_issue_incertaine_verifiez__aeee51")}{" "}
          </span>
          <Button
            className="control-button"
            onPress={() => {
              setAbandonedCommandId(unresolvedUnknownCmd.command.command_id);
            }}
            data-testid="backups-btn-abandonner-le-suivi-et-dever"
          >
            {t("ui.spaces.TerminalsSpace.abandonner_le_suivi_et_dever_0f010f")}{" "}
          </Button>
        </div>
      ) : null}

      {restoreConfirmTarget ? (
        <div
          className="space-warning-box space-mt-2"
          role="region"
          aria-label={t("ui.spaces.terminals.BackupsPanel.confirmation_de_restauration_ed17e4")}
          data-testid="restore-backup-confirmation"
        >
          <div>
            <strong>
              {t("ui.spaces.terminals.BackupsPanel.confirmation_requise_restaur_98e0a7")}
            </strong>
            <p className="space-muted backup-confirm-note">
              {t("ui.spaces.terminals.BackupsPanel.etat_724ddf")} {pinnedStateLabel}{" "}
              {t("ui.spaces.terminals.BackupsPanel.impact_le_service_passe_en_m_a31b91")}{" "}
            </p>
            <UiDisclosure className="ovpt-disclosure local-disclosure space-mt-1">
              <UiDisclosureSummary data-testid="backups-disclosure-technical-details">
                {t("topbar.technicalDetails")}
              </UiDisclosureSummary>
              <p className="mono">
                {t("ui.spaces.terminals.BackupsPanel.sauvegarde_68de92")}{" "}
                {restoreConfirmTarget.backupId}
              </p>
              <p className="space-muted">
                {t("ui.spaces.terminals.BackupsPanel.cible_de_bascule_lignee_rest_8529f8")}
                {restoreConfirmTarget.backupId}).
              </p>
              {pinnedDigest ? (
                <p className="mono">
                  {t("ui.spaces.terminals.BackupsPanel.empreinte_82d723")} {pinnedDigest}
                </p>
              ) : null}
            </UiDisclosure>
          </div>
          <div className="header-meta">
            <Button
              className="control-button"
              onPress={() => {
                setRestoreConfirmTarget(null);
              }}
              data-testid="backups-btn-annuler"
            >
              {t("ui.components.ui.AiLogicAssistModal.annuler_49ba32")}{" "}
            </Button>
            <Button
              className="control-button control-button-primary"
              isPending={pendingOperation === "RestoreBackup"}
              isDisabled={
                readOnlySession ||
                commandLocked ||
                !daemonReady ||
                backupManifestRead.state === "error" ||
                !pinnedManifest ||
                invalidBackupsById.has(restoreConfirmTarget.backupId) ||
                isManifestNotRestorable(pinnedManifest) ||
                pinnedManifest.manifestDigest !== restoreConfirmTarget.manifestDigest
              }
              onPress={() => {
                if (readOnlySession || commandLocked || !daemonReady) return;
                if (
                  backupManifestRead.state === "error" ||
                  !pinnedManifest ||
                  isManifestNotRestorable(pinnedManifest)
                ) {
                  setRestoreConfirmTarget(null);
                  setRestoreCancelNotice(
                    t("ui.spaces.terminals.BackupsPanel.confirmation_de_restauration_e36624"),
                  );
                  return;
                }
                if (pinnedManifest.manifestDigest !== restoreConfirmTarget.manifestDigest) {
                  setRestoreConfirmTarget(null);
                  setRestoreCancelNotice(
                    t(
                      "ui.spaces.terminals.BackupsPanel.confirmation_de_restauration_manifeste_modifie",
                    ),
                  );
                  return;
                }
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
              data-testid="backups-btn-confirmer-la-restauration"
            >
              {t("ui.spaces.terminals.BackupsPanel.confirmer_la_restauration_10e56f")}{" "}
            </Button>
          </div>
        </div>
      ) : null}
      <CommandFeedbackBox
        state={effectiveCmdState}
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
