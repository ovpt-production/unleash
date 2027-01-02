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
import { t, useI18n } from "../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../components/ui/UiDisclosure";
import { UiCheckbox } from "../components/ui/UiCheckbox";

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
  if (!mode) throw new Error(t("ui.spaces.OverviewSignals.mode_du_service_absent_de_la_57b695"));
  const pool = asOptionalRecord(record.pool) ?? record;
  return {
    mode,
    authorityGeneration: readOptionalString(record, "authority_generation"),
    activeSlots: readOptionalNumber(pool, "active_slots"),
    configuredLimit: readOptionalNumber(pool, "configured_limit"),
    hardMaxLimit: readOptionalNumber(pool, "hard_max_limit"),
    controlReserve: readOptionalNumber(pool, "control_reserve"),
    resyncState:
      readOptionalString(record, "resync_state") ??
      t("ui.components.wizards.ProviderSetupWizard.non_renseigne_bc09cb"),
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
    return {
      className: "badge badge-danger",
      label: t("ui.spaces.OverviewSignals.gravite_bloquant"),
    };
  }
  if (normalized === "error" || normalized === "danger") {
    return {
      className: "badge badge-danger",
      label: t("ui.components.DiffAndReportPanel.erreur_ab546c"),
    };
  }
  if (normalized === "warning" || normalized === "attention") {
    return {
      className: "badge badge-attention",
      label: t("ui.spaces.OverviewSignals.gravite_avertissement"),
    };
  }
  if (normalized === "info") {
    return { className: "badge", label: t("ui.components.TimelinePanel.information_0eb5ed") };
  }
  return { className: "badge", label: formatEnumLabel(severity) };
}

export function alertStateLabel(state: string): string {
  switch (state) {
    case "active":
      return t("ui.spaces.OverviewSignals.etat_active");
    case "acknowledged":
      return t("ui.spaces.OverviewSignals.etat_acquittee");
    case "resolved":
      return t("ui.spaces.OverviewSignals.etat_resolue");
    case "superseded":
      return t("ui.spaces.OverviewSignals.etat_remplacee");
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
  useI18n();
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
        <section
          className="overview-zone"
          aria-label={t("ui.spaces.OverviewSignals.taches_et_approbations_en_at_faf38e")}
        >
          <h3>{t("ui.spaces.OverviewSignals.a_examiner_1a73fb")}</h3>
          <QueryStateView
            reading={recovery}
            emptyCheck={() => approvals.length === 0}
            emptyLabel={t("ui.spaces.OverviewSignals.aucune_approbation_en_attent_d27c3a")}
            loadingLabel={t("ui.spaces.OverviewSignals.chargement_des_approbations_00c60d")}
            errorLabel={t("ui.spaces.OverviewSignals.approbations_indisponibles_8d611e")}
            onRetry={refresh}
            testId="overview-signals-query-item-l216"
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
                        <UiDisclosure className="ovpt-disclosure space-muted">
                          <UiDisclosureSummary data-testid="overview-signals-disclosure-technical-details">
                            {t("topbar.technicalDetails")}
                          </UiDisclosureSummary>
                          <div className="mono">
                            {item.classification} ·{" "}
                            {item.scope ??
                              t("ui.spaces.OverviewSignals.portee_non_renseignee_b0d369")}{" "}
                            · {item.id}
                          </div>
                        </UiDisclosure>
                      </div>
                      <Button
                        className="control-button control-button-primary"
                        onPress={() => {
                          onReviewApprovals(item.id);
                        }}
                        data-testid="overview-signals-btn-examiner"
                      >
                        {t("ui.spaces.OverviewSignals.examiner_541a2e")}{" "}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </QueryStateView>

          {overview && overview.pendingTasks.length > 0 ? (
            <ul
              className="space-list space-mt-2"
              aria-label={t("ui.spaces.OverviewSignals.taches_1b018f")}
            >
              {overview.pendingTasks.map((task) => (
                <li key={task.id} className="space-list-row">
                  <span>{task.title}</span>
                  <span
                    className="badge badge-attention"
                    data-testid="overview-signals-badge-item-l268"
                  >
                    {formatEnumLabel(task.state)}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          {openDrafts.length > 0 ? (
            <ul
              className="space-list space-mt-2"
              aria-label={t("ui.spaces.OverviewSignals.brouillons_a55f3c")}
            >
              {openDrafts.map((draft) => (
                <li key={draft.draftId} className="space-list-row">
                  <div>
                    <strong>
                      {draft.name ||
                        t("ui.spaces.OverviewSignals.brouillon_d_automatisation_fdbcd6")}
                    </strong>
                    <div className="space-muted">{formatEnumLabel(draft.state)}</div>
                    <UiDisclosure className="space-muted">
                      <UiDisclosureSummary data-testid="overview-signals-disclosure-technical-details-2">
                        {t("topbar.technicalDetails")}
                      </UiDisclosureSummary>
                      <span className="mono">
                        {t("ui.components.VersionBadge.revision_d6cbfa")} {draft.revision} ·{" "}
                        {draft.templateVersionId || draft.draftId}
                      </span>
                    </UiDisclosure>
                  </div>
                  <Button
                    className="control-button"
                    onPress={() => {
                      onResumeDraft(draft);
                    }}
                    data-testid="overview-signals-btn-reprendre"
                  >
                    {t("ui.spaces.OverviewResume.reprendre_1c5671")}{" "}
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
        <section
          className="overview-zone"
          aria-label={t("ui.spaces.OverviewSignals.alertes_systeme_et_metier_031585")}
        >
          <div className="panel-header">
            <h3>{t("ui.spaces.OverviewSignals.alertes")}</h3>
            {onToggleResolvedAlerts ? (
              <label className="space-checkbox">
                <UiCheckbox
                  checked={showResolvedAlerts}
                  onChange={(event) => {
                    onToggleResolvedAlerts(event.currentTarget.checked);
                  }}
                  data-testid="overview-signals-toggle-item-l315"
                />
                <span>{t("ui.spaces.OverviewSignals.inclure_l_historique_resolu_6e2529")}</span>
              </label>
            ) : null}
          </div>
          {showRecovery ? (
            <div className="space-error-box" role="alert" data-testid="overview-blocked-runs-alert">
              <div>
                <strong>{t("ui.spaces.OverviewSignals.reprise_humaine_requise_fbdd40")}</strong>
                <div>{formatRecoverySummary(blockedRuns.length, unknownActions.length)}</div>
                <UiDisclosure className="ovpt-disclosure space-muted space-mt-1">
                  <UiDisclosureSummary data-testid="overview-signals-disclosure-technical-details-3">
                    {t("topbar.technicalDetails")}
                  </UiDisclosureSummary>
                  {blockedRuns.length > 0 ? <p className="mono">{blockedRuns.join(", ")}</p> : null}
                  <ul>
                    {unknownActions.map((item) => (
                      <li key={item.id}>
                        {item.reason ?? "Issue inconnue"} <span className="mono">({item.id})</span>
                      </li>
                    ))}
                  </ul>
                </UiDisclosure>
              </div>
              <Button
                className="control-button"
                onPress={onOpenActivity}
                data-testid="overview-signals-btn-resoudre-dans-activite"
              >
                {t("ui.spaces.OverviewSignals.resoudre_dans_activite_34637a")}{" "}
              </Button>
            </div>
          ) : null}
          <QueryStateView
            reading={alerts}
            emptyCheck={(page) => page.items.length === 0}
            emptyLabel={
              showRecovery
                ? t("ui.spaces.OverviewSignals.aucune_autre_alerte_d36a74")
                : showResolvedAlerts
                  ? t("ui.spaces.MissionsSpace.aucune_alerte_enregistree_e8f8dc")
                  : t("ui.spaces.MissionsSpace.aucune_alerte_active_51f506")
            }
            loadingLabel={t("ui.spaces.OverviewSignals.chargement_des_alertes_e2fea5")}
            errorLabel={t("ui.spaces.OverviewSignals.alertes_indisponibles_e5ffdc")}
            onRetry={refresh}
            testId="overview-signals-query-item-l348"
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
                            <span
                              className="badge badge-unknown"
                              data-testid="overview-signals-badge-item-l372"
                            >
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
                  <p
                    className="space-muted space-mt-1"
                    role="status"
                    data-testid="overview-signals-alert-d-autres-alertes-sont-dispon"
                  >
                    {t("ui.spaces.MissionsSpace.d_autres_alertes_sont_dispon_1ffb69")}{" "}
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
                  data-testid="overview-signals-btn-alertes-precedentes"
                >
                  {t("ui.spaces.MissionsSpace.alertes_precedentes_9d5ea8")}{" "}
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
                  data-testid="overview-signals-btn-alertes-suivantes"
                >
                  {t("ui.spaces.MissionsSpace.alertes_suivantes_59f08d")}{" "}
                </Button>
              ) : null}
            </div>
          ) : null}
        </section>
      </div>
      {appliedConfigurations.length > 0 ? (
        <UiDisclosure className="ovpt-disclosure orchestration-disclosure">
          <UiDisclosureSummary data-testid="overview-signals-disclosure-configurations-appliquees">
            {t("ui.spaces.OverviewSignals.configurations_appliquees_b9c8be")}
          </UiDisclosureSummary>
          <p className="space-muted">
            {t("ui.spaces.OverviewSignals.ces_configurations_sont_deja_cb4bda")}{" "}
          </p>
          <ul
            className="space-list"
            aria-label={t("ui.spaces.OverviewSignals.configurations_appliquees_b9c8be")}
          >
            {appliedConfigurations.map((draft) => (
              <li key={draft.draftId} className="space-list-row">
                <div>
                  <strong>
                    {draft.name ||
                      t("ui.spaces.OverviewSignals.configuration_d_automatisati_f13349")}
                  </strong>
                  <div className="space-muted">
                    {t("ui.spaces.OverviewSignals.appliquee_fc130d")}
                  </div>
                </div>
                <Button
                  className="control-button"
                  onPress={() => {
                    onResumeDraft(draft);
                  }}
                  data-testid="overview-signals-btn-consulter"
                >
                  {t("ui.components.ui.GlobalHealthPill.consulter_48eb49")}{" "}
                </Button>
              </li>
            ))}
          </ul>
        </UiDisclosure>
      ) : null}
    </>
  );
}

// AUI-4625 : distinguer réponse incomplète/illisible, liaison interrompue et indisponibilité avérée.
export function daemonStatusErrorLabel(reading: Reading<DaemonStatusSummary>): string {
  if (reading.state !== "error") {
    return t("ui.spaces.OverviewSignals.lecture_de_l_etat_du_service_74053b");
  }
  const msg = reading.message ?? "";
  const code = reading.code ?? "";
  if (/mode du service absent|projection ipc illisible|illisible/i.test(msg)) {
    return t("ui.spaces.OverviewSignals.reponse_d_etat_du_service_in_62ff9e");
  }
  if (
    /déconnecté|disconnected|network|fetch|offline|timeout|econnrefused|unreachable|connexion/i.test(
      `${code} ${msg}`,
    )
  ) {
    return t("ui.spaces.OverviewSignals.liaison_interrompue_avec_le__82f570");
  }
  if (/unavailable|indisponible|503|down/i.test(`${code} ${msg}`)) {
    return t("ui.spaces.OverviewSignals.service_indisponible_reessay_2b17bd");
  }
  return t("ui.spaces.OverviewSignals.lecture_de_l_etat_du_service_74053b");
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
  useI18n();
  const statusErrorLabel = daemonStatusErrorLabel(daemon);
  return (
    <section aria-label={t("ui.spaces.OverviewSignals.etat_du_service_et_capacite__84c06e")}>
      {daemon.state === "error" ? (
        <QueryStateView
          reading={daemon}
          emptyCheck={() => false}
          emptyLabel=""
          errorLabel={statusErrorLabel}
          onRetry={refresh}
          testId="overview-signals-query-item-l493"
        >
          {() => null}
        </QueryStateView>
      ) : (
        <UiDisclosure className="ovpt-disclosure orchestration-disclosure">
          <UiDisclosureSummary data-testid="overview-signals-disclosure-details-techniques-du-servic">
            {t("ui.spaces.OverviewSignals.details_techniques_du_servic_2591ab")}
          </UiDisclosureSummary>
          <QueryStateView
            reading={daemon}
            emptyCheck={() => false}
            emptyLabel={t("ui.spaces.OverviewSignals.aucune_donnee_de_service_9c76d6")}
            errorLabel={statusErrorLabel}
            onRetry={refresh}
            testId="overview-signals-query-item-l505"
          >
            {(status) => {
              const activeSlots = status.activeSlots ?? overview?.activeSlots;
              const configuredLimit = status.configuredLimit ?? overview?.configuredLimit;
              const hardMaxLimit = status.hardMaxLimit ?? overview?.hardMaxLimit;
              return (
                <dl className="space-kv-list space-mt-2">
                  <div>
                    <dt>{t("ui.spaces.OverviewSignals.service_329cb8")}</dt>
                    <dd>{formatEnumLabel(status.mode)}</dd>
                  </div>
                  <div>
                    <dt>{t("ui.spaces.OverviewSignals.capacite_globale_007f9e")}</dt>
                    <dd className="mono">
                      {activeSlots ?? "—"} / {configuredLimit ?? "—"} (max {hardMaxLimit ?? "—"}
                      {t("ui.components.AgentTreePanel.reserve_f56bb8")}{" "}
                      {status.controlReserve ?? "—"})
                    </dd>
                  </div>
                  <div>
                    <dt>Reconnexion</dt>
                    <dd className="mono">{status.resyncState}</dd>
                  </div>
                  <div>
                    <dt>{t("ui.spaces.OverviewSignals.generation_du_service_7b8642")}</dt>
                    <dd className="mono">
                      {status.authorityGeneration ??
                        t("ui.components.wizards.ProviderSetupWizard.non_renseigne_bc09cb")}
                    </dd>
                  </div>
                </dl>
              );
            }}
          </QueryStateView>
        </UiDisclosure>
      )}
    </section>
  );
}
