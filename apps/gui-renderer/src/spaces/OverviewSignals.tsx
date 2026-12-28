// SPDX-License-Identifier: Apache-2.0

import { Button } from "react-aria-components";
import type {
  DaemonOverviewDraftItem,
  DaemonOverviewProjection,
} from "../ipc/connectedProjections";
import type { Reading } from "../ipc/useIpcRead";
import {
  QueryStateView,
  asOptionalRecord,
  asRecord,
  decodeRecordList,
  formatEnumLabel,
  readOptionalNumber,
  readOptionalString,
  readString,
  type ProjectSummaryItem,
} from "./shared";

export type DaemonStatusSummary = {
  readonly mode: string;
  readonly authorityGeneration: string | null;
  readonly activeSlots: number | null;
  readonly configuredLimit: number | null;
  readonly hardMaxLimit: number | null;
  readonly controlReserve: number | null;
  readonly resyncState: string;
};

export type OverviewAlertItem = {
  readonly id: string;
  readonly severity: string;
  readonly message: string;
  readonly state: string;
  readonly blocking: boolean;
  readonly resolvedAtMs?: number | null;
};

export type OverviewAlertsPage = {
  readonly items: readonly OverviewAlertItem[];
  readonly nextCursor: string | null;
};

export function decodeDaemonStatusSummary(value: unknown): DaemonStatusSummary {
  const record = asRecord(value);
  const mode = readString(record, "mode");
  if (!mode) throw new Error("Mode du service absent de la réponse");
  const pool = asOptionalRecord(record.pool) ?? record;
  return {
    mode,
    authorityGeneration: readOptionalString(record, "authority_generation"),
    activeSlots: readOptionalNumber(pool, "active_slots"),
    configuredLimit: readOptionalNumber(pool, "configured_limit"),
    hardMaxLimit: readOptionalNumber(pool, "hard_max_limit"),
    controlReserve: readOptionalNumber(pool, "control_reserve"),
    resyncState: readOptionalString(record, "resync_state") ?? "non renseigné",
  };
}

// AUI-0805 : conserve l’état (active/resolved/...) et next_cursor de ListAlerts.
export function decodeOverviewAlerts(value: unknown): OverviewAlertsPage {
  const items = decodeRecordList(value, ["alerts", "items"]).map((record, index) => ({
    id: readString(record, "alert_id", `alert-${String(index)}`),
    severity: readString(record, "severity", "info"),
    message: readString(record, "message", readString(record, "title", "Alerte")),
    state: readString(record, "state", "active"),
    blocking: record.blocking === true || readString(record, "severity", "") === "blocking",
    resolvedAtMs: readOptionalNumber(record, "resolved_at_ms"),
  }));
  const rec = asOptionalRecord(value);
  return {
    items,
    nextCursor: rec ? readOptionalString(rec, "next_cursor") : null,
  };
}

// AUI-0808 : mappe les quatre gravités du contrat (info, warning, error, blocking) sans classe orpheline.
export function alertSeverityMeta(
  severity: string,
  blocking = false,
): { readonly className: string; readonly label: string } {
  const normalized = severity.toLowerCase();
  if (blocking || normalized === "blocking") {
    return { className: "badge badge-danger", label: "Bloquant" };
  }
  if (normalized === "error" || normalized === "danger") {
    return { className: "badge badge-danger", label: "Erreur" };
  }
  if (normalized === "warning" || normalized === "attention") {
    return { className: "badge badge-attention", label: "Avertissement" };
  }
  if (normalized === "info") {
    return { className: "badge", label: "Information" };
  }
  return { className: "badge", label: formatEnumLabel(severity) };
}

export function alertStateLabel(state: string): string {
  switch (state) {
    case "active":
      return "Active";
    case "acknowledged":
      return "Acquittée";
    case "resolved":
      return "Résolue";
    case "superseded":
      return "Remplacée";
    default:
      return formatEnumLabel(state);
  }
}

// AUI-0807 : accorde singulier/pluriel sans "(s)" et masque les groupes à zéro.
function formatRecoverySummary(blockedCount: number, unknownCount: number): string {
  const parts: string[] = [];
  if (blockedCount > 0) {
    parts.push(
      `${String(blockedCount)} ${blockedCount > 1 ? "exécutions bloquées" : "exécution bloquée"}`,
    );
  }
  if (unknownCount > 0) {
    parts.push(
      `${String(unknownCount)} ${unknownCount > 1 ? "issues inconnues" : "issue inconnue"}`,
    );
  }
  return parts.join(" · ");
}

export function decodeOverviewRecovery(value: unknown) {
  const record = asOptionalRecord(value);
  const blockedRuns = Array.isArray(record?.blocked_runs)
    ? record.blocked_runs.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  const actions = decodeRecordList(value, ["items", "pending_unknown_actions"]).flatMap((row) => {
    const id = readOptionalString(row, "action_id");
    return id
      ? [
          {
            id,
            projectId: readOptionalString(row, "project_id"),
            scope:
              readOptionalString(row, "approval_scope") ?? readOptionalString(row, "scope_key"),
            classification: readString(row, "classification", "external_effect"),
            reason: readOptionalString(row, "reason"),
            state: readString(row, "state"),
          },
        ]
      : [];
  });
  return { actions, blockedRuns };
}

export function OverviewActivity({
  overview,
  alerts,
  recovery,
  projects,
  projectId,
  refresh,
  onReviewApprovals,
  onOpenActivity,
  onResumeDraft,
  showResolvedAlerts = false,
  onToggleResolvedAlerts,
  hasPreviousAlertsPage = false,
  onPreviousAlertsPage,
  onNextAlertsPage,
}: {
  overview: DaemonOverviewProjection | null;
  alerts: Reading<OverviewAlertsPage>;
  recovery: Reading<ReturnType<typeof decodeOverviewRecovery>>;
  projects: readonly ProjectSummaryItem[];
  projectId: string | null;
  refresh: () => void;
  onReviewApprovals: (approvalId?: string) => void;
  onOpenActivity: () => void;
  onResumeDraft: (draft: DaemonOverviewDraftItem) => void;
  showResolvedAlerts?: boolean;
  onToggleResolvedAlerts?: (show: boolean) => void;
  hasPreviousAlertsPage?: boolean;
  onPreviousAlertsPage?: () => void;
  onNextAlertsPage?: (nextCursor: string) => void;
}) {
  const observed = recovery.state === "ready" ? recovery.data : null;
  const approvals = (observed?.actions ?? []).filter(
    (item) =>
      item.state === "approval_required" &&
      (!item.projectId || !projectId || item.projectId === projectId),
  );
  const unknownActions = (observed?.actions ?? []).filter(
    (item) => item.state === "outcome_unknown",
  );
  const appliedConfigurations =
    overview?.guidedSetupDrafts.filter((draft) => draft.state === "applied") ?? [];
  const openDrafts = overview?.guidedSetupDrafts.filter((draft) => draft.state !== "applied") ?? [];
  const blockedRuns = observed?.blockedRuns ?? [];
  const showRecovery = unknownActions.length > 0 || blockedRuns.length > 0;
  const alertsNextCursor = alerts.state === "ready" ? alerts.data.nextCursor : null;

  return (
    <>
      <div className="overview-zones">
        <section className="overview-zone" aria-label="Tâches et approbations en attente">
          <h3>À examiner</h3>
          <QueryStateView
            reading={recovery}
            emptyCheck={() => approvals.length === 0}
            emptyLabel="Aucune approbation en attente."
            loadingLabel="Chargement des approbations…"
            errorLabel="Approbations indisponibles."
            onRetry={refresh}
          >
            {() => (
              <ul className="space-list">
                {approvals.map((item) => {
                  const projectName = projects.find(
                    (project) => project.id === item.projectId,
                  )?.name;
                  return (
                    <li key={item.id} className="space-list-row">
                      <div>
                        <strong>{item.reason ?? "Approbation requise"}</strong>
                        {projectName ? <div className="space-muted">{projectName}</div> : null}
                        <details className="ovpt-disclosure space-muted">
                          <summary>Détails techniques</summary>
                          <div className="mono">
                            {item.classification} · {item.scope ?? "Portée non renseignée"} ·{" "}
                            {item.id}
                          </div>
                        </details>
                      </div>
                      <Button
                        className="control-button control-button-primary"
                        onPress={() => {
                          onReviewApprovals(item.id);
                        }}
                      >
                        Examiner
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </QueryStateView>

          {overview && overview.pendingTasks.length > 0 ? (
            <ul className="space-list space-mt-2" aria-label="Tâches">
              {overview.pendingTasks.map((task) => (
                <li key={task.id} className="space-list-row">
                  <span>{task.title}</span>
                  <span className="badge badge-attention">{formatEnumLabel(task.state)}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {openDrafts.length > 0 ? (
            <ul className="space-list space-mt-2" aria-label="Brouillons">
              {openDrafts.map((draft) => (
                <li key={draft.draftId} className="space-list-row">
                  <div>
                    <strong>{draft.name || "Brouillon d’automatisation"}</strong>
                    <div className="space-muted">{formatEnumLabel(draft.state)}</div>
                    <details className="space-muted">
                      <summary>Détails techniques</summary>
                      <span className="mono">
                        Révision {draft.revision} · {draft.templateVersionId || draft.draftId}
                      </span>
                    </details>
                  </div>
                  <Button
                    className="control-button"
                    onPress={() => {
                      onResumeDraft(draft);
                    }}
                  >
                    Reprendre
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
        <section className="overview-zone" aria-label="Alertes système et métier">
          <div className="panel-header">
            <h3>Alertes</h3>
            {onToggleResolvedAlerts ? (
              <label className="space-checkbox">
                <input
                  type="checkbox"
                  checked={showResolvedAlerts}
                  onChange={(event) => {
                    onToggleResolvedAlerts(event.currentTarget.checked);
                  }}
                />
                <span>Inclure l’historique résolu</span>
              </label>
            ) : null}
          </div>
          {showRecovery ? (
            <div className="space-error-box" role="alert" data-testid="overview-blocked-runs-alert">
              <div>
                <strong>Reprise humaine requise</strong>
                <div>{formatRecoverySummary(blockedRuns.length, unknownActions.length)}</div>
                <details className="ovpt-disclosure space-muted space-mt-1">
                  <summary>Détails techniques</summary>
                  {blockedRuns.length > 0 ? <p className="mono">{blockedRuns.join(", ")}</p> : null}
                  <ul>
                    {unknownActions.map((item) => (
                      <li key={item.id}>
                        {item.reason ?? "Issue inconnue"} <span className="mono">({item.id})</span>
                      </li>
                    ))}
                  </ul>
                </details>
              </div>
              <Button className="control-button" onPress={onOpenActivity}>
                Résoudre dans Activité
              </Button>
            </div>
          ) : null}
          <QueryStateView
            reading={alerts}
            emptyCheck={(page) => page.items.length === 0}
            emptyLabel={
              showRecovery
                ? "Aucune autre alerte."
                : showResolvedAlerts
                  ? "Aucune alerte enregistrée."
                  : "Aucune alerte active."
            }
            loadingLabel="Chargement des alertes…"
            errorLabel="Alertes indisponibles."
            onRetry={refresh}
          >
            {(page) => (
              <>
                <ul className="space-list">
                  {page.items.map((alert) => {
                    const sev = alertSeverityMeta(alert.severity, alert.blocking);
                    return (
                      <li key={alert.id} className="space-list-row">
                        <span>{alert.message}</span>
                        <div className="space-actions">
                          {alert.state !== "active" ? (
                            <span className="badge badge-unknown">
                              {alertStateLabel(alert.state)}
                            </span>
                          ) : null}
                          <span className={sev.className}>{sev.label}</span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {page.nextCursor ? (
                  <p className="space-muted space-mt-1" role="status">
                    D’autres alertes sont disponibles sur la page suivante.
                  </p>
                ) : null}
              </>
            )}
          </QueryStateView>
          {hasPreviousAlertsPage || (alertsNextCursor && onNextAlertsPage) ? (
            <div className="space-actions space-mt-2">
              {onPreviousAlertsPage ? (
                <Button
                  className="control-button"
                  isDisabled={!hasPreviousAlertsPage}
                  onPress={onPreviousAlertsPage}
                >
                  Alertes précédentes
                </Button>
              ) : null}
              {onNextAlertsPage ? (
                <Button
                  className="control-button"
                  isDisabled={!alertsNextCursor}
                  onPress={() => {
                    if (alertsNextCursor) {
                      onNextAlertsPage(alertsNextCursor);
                    }
                  }}
                >
                  Alertes suivantes
                </Button>
              ) : null}
            </div>
          ) : null}
        </section>
      </div>
      {appliedConfigurations.length > 0 ? (
        <details className="ovpt-disclosure orchestration-disclosure">
          <summary>Configurations appliquées</summary>
          <p className="space-muted">
            Ces configurations sont déjà appliquées. Consultez-les pour retrouver leur résultat.
          </p>
          <ul className="space-list" aria-label="Configurations appliquées">
            {appliedConfigurations.map((draft) => (
              <li key={draft.draftId} className="space-list-row">
                <div>
                  <strong>{draft.name || "Configuration d’automatisation"}</strong>
                  <div className="space-muted">Appliquée</div>
                </div>
                <Button
                  className="control-button"
                  onPress={() => {
                    onResumeDraft(draft);
                  }}
                >
                  Consulter
                </Button>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </>
  );
}

// AUI-4625 : distinguer réponse incomplète/illisible, liaison interrompue et indisponibilité avérée.
export function daemonStatusErrorLabel(reading: Reading<DaemonStatusSummary>): string {
  if (reading.state !== "error") {
    return "Lecture de l’état du service impossible.";
  }
  const msg = reading.message ?? "";
  const code = reading.code ?? "";
  if (/mode du service absent|projection ipc illisible|illisible/i.test(msg)) {
    return "Réponse d’état du service incomplète ou illisible (disponibilité réelle non établie).";
  }
  if (
    /déconnecté|disconnected|network|fetch|offline|timeout|econnrefused|unreachable|connexion/i.test(
      `${code} ${msg}`,
    )
  ) {
    return "Liaison interrompue avec le service : reconnectez-vous puis réessayez.";
  }
  if (/unavailable|indisponible|503|down/i.test(`${code} ${msg}`)) {
    return "Service indisponible : réessayez la lecture.";
  }
  return "Lecture de l’état du service impossible.";
}

export function OverviewSystemDetails({
  daemon,
  overview,
  refresh,
}: {
  daemon: Reading<DaemonStatusSummary>;
  overview: DaemonOverviewProjection | null;
  refresh: () => void;
}) {
  const statusErrorLabel = daemonStatusErrorLabel(daemon);
  return (
    <section aria-label="État du service et capacité globale">
      {daemon.state === "error" ? (
        <QueryStateView
          reading={daemon}
          emptyCheck={() => false}
          emptyLabel=""
          errorLabel={statusErrorLabel}
          onRetry={refresh}
        >
          {() => null}
        </QueryStateView>
      ) : (
        <details className="ovpt-disclosure orchestration-disclosure">
          <summary>Détails techniques du service</summary>
          <QueryStateView
            reading={daemon}
            emptyCheck={() => false}
            emptyLabel="Aucune donnée de service."
            errorLabel={statusErrorLabel}
            onRetry={refresh}
          >
            {(status) => {
              const activeSlots = status.activeSlots ?? overview?.activeSlots;
              const configuredLimit = status.configuredLimit ?? overview?.configuredLimit;
              const hardMaxLimit = status.hardMaxLimit ?? overview?.hardMaxLimit;
              return (
                <dl className="space-kv-list space-mt-2">
                  <div>
                    <dt>Service</dt>
                    <dd>{formatEnumLabel(status.mode)}</dd>
                  </div>
                  <div>
                    <dt>Capacité globale</dt>
                    <dd className="mono">
                      {activeSlots ?? "—"} / {configuredLimit ?? "—"} (max {hardMaxLimit ?? "—"},
                      réserve {status.controlReserve ?? "—"})
                    </dd>
                  </div>
                  <div>
                    <dt>Reconnexion</dt>
                    <dd className="mono">{status.resyncState}</dd>
                  </div>
                  <div>
                    <dt>Génération du service</dt>
                    <dd className="mono">{status.authorityGeneration ?? "non renseigné"}</dd>
                  </div>
                </dl>
              );
            }}
          </QueryStateView>
        </details>
      )}
    </section>
  );
}
