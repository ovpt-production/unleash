// SPDX-License-Identifier: Apache-2.0

import { useCallback, useId, useMemo } from "react";
import { Button } from "react-aria-components";
import { M0_MISSION_SUMMARY, M0_TERMINAL_INITIAL } from "../data/m0Fixtures";
import {
  decodeConnectedGoals,
  decodeConnectedMissions,
  decodeProcessTerminals,
  decodeReportSummaryList,
  decodeWorkspaceDiffOutcome,
  reportSnapshotToMarkdownAst,
  reportSummaryToMarkdownAst,
  resolveMissionDisplayHeading,
} from "../ipc/connectedProjections";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiQueryInput } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { formatEnumLabel } from "../spaces/shared";
import { AgentTreePanel } from "./AgentTreePanel";
import { DiffAndReportPanel } from "./DiffAndReportPanel";
import { TerminalPanel } from "./TerminalPanel";
import { TimelinePanel } from "./TimelinePanel";
import { TechnicalDetails } from "./ui/TechnicalDetails";
import "../styles/home-diagnostics.css";

import type { DiagnosticsProps } from "./HomeDiagnostics";
import { t, useI18n } from "../i18n";

export function HomeDiagnosticsContents({
  status,
  transport,
  refreshSignal,
  onRefresh,
  projectId,
  project,
  projects,
  workspace,
  overview,
  initialReportAst,
  demo,
  agentTree,
  timeline,
  active = true,
}: DiagnosticsProps) {
  useI18n();
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const isRemoteOrConfined =
    runtime.runtimeMode === "web" ||
    runtime.remoteSession?.remote_mode === true ||
    runtime.persistentWorkspace !== null;
  const serviceLabel = isRemoteOrConfined ? "service Unleash" : "service local";

  const connected = !demo && status === "connected" && active;
  const request = useMemo<GuiQueryInput | null>(
    () => (connected ? { project_id: projectId, payload: {} } : null),
    [connected, projectId],
  );
  const missions = useIpcRead(
    transport,
    "ListMissions",
    request,
    decodeConnectedMissions,
    refreshSignal,
  );
  const goals = useIpcRead(transport, "ListGoals", request, decodeConnectedGoals, refreshSignal);
  const reports = useIpcRead(
    transport,
    "ListReports",
    request,
    decodeReportSummaryList,
    refreshSignal,
  );
  const selectedWorktreeId = workspace?.worktreeId;
  const terminalsRequest = useMemo<GuiQueryInput | null>(() => {
    if (!request || !selectedWorktreeId) return request;
    return { project_id: projectId, payload: { worktree_id: selectedWorktreeId } };
  }, [projectId, request, selectedWorktreeId]);
  const terminals = useIpcRead(
    transport,
    "ListProcesses",
    terminalsRequest,
    decodeProcessTerminals,
    refreshSignal,
  );

  const mission = missions.state === "ready" ? (missions.data[0] ?? null) : null;
  const reportList = reports.state === "ready" ? reports.data : [];
  const firstReport = reportList[0];
  const reportId = firstReport?.reportId;
  const snapshotRequest = useMemo<GuiQueryInput | null>(
    () =>
      connected && !initialReportAst && reportId
        ? { project_id: projectId, payload: { report_id: reportId } }
        : null,
    [connected, initialReportAst, projectId, reportId],
  );
  const decodeSnapshot = useCallback(
    (value: unknown) => {
      if (reportId) {
        const rec =
          value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
        const returnedId = typeof rec?.report_id === "string" ? rec.report_id.trim() : "";
        if (returnedId !== reportId) {
          throw new Error(
            t("ui.components.HomeDiagnosticsContents.rapport_detail_mismatch", {
              p0: returnedId || "?",
              p1: reportId,
            }),
          );
        }
      }
      return reportSnapshotToMarkdownAst(value);
    },
    [reportId],
  );
  const snapshot = useIpcRead(
    transport,
    "GetReportSnapshot",
    snapshotRequest,
    decodeSnapshot,
    refreshSignal,
  );

  const repoId = workspace ? workspace.repoId : (project?.repositories[0]?.repoId ?? null);
  const worktreeId = workspace ? workspace.worktreeId : (mission?.worktreeId ?? null);
  const diffRequest = useMemo<GuiQueryInput | null>(
    () =>
      connected && (repoId || worktreeId)
        ? {
            project_id: projectId,
            payload: {
              ...(repoId ? { repo_id: repoId } : {}),
              ...(worktreeId ? { worktree_id: worktreeId } : {}),
            },
          }
        : null,
    [connected, projectId, repoId, worktreeId],
  );
  const projectName = project?.name ?? null;
  const decodeDiff = useCallback(
    (value: unknown) => decodeWorkspaceDiffOutcome(value, projectName),
    [projectName],
  );
  const diff = useIpcRead(transport, "GetWorkspaceDiff", diffRequest, decodeDiff, refreshSignal);
  const diffOutcome = diff.state === "ready" ? diff.data : (diff.previousData ?? null);
  const reportAst = demo
    ? demo.reportAst
    : (initialReportAst ??
      (snapshot.state === "ready"
        ? snapshot.data
        : firstReport
          ? reportSummaryToMarkdownAst(firstReport)
          : null));
  const terminal = demo
    ? M0_TERMINAL_INITIAL
    : terminals.state === "ready"
      ? (terminals.data[0] ?? null)
      : null;

  return (
    <div className="home-diagnostics-content">
      {demo ? (
        <DemoMissionSummary />
      ) : connected ? (
        <ConnectedMissionSummary
          mission={mission}
          missionTitle={
            mission
              ? resolveMissionDisplayHeading(
                  mission,
                  projectName,
                  goals.state === "ready" ? goals.data : [],
                ).displayTitle
              : null
          }
          projects={projects}
          overview={overview}
          pool={agentTree.pool}
          reportCost={reportList.find((report) => report.costSummary)?.costSummary ?? null}
          onRefresh={onRefresh}
        />
      ) : null}
      <AgentTreePanel {...agentTree} />
      <TimelinePanel
        {...timeline}
        transport={transport}
        demoMode={demo !== null}
        enabled={connected}
        connectionStatus={status}
        projectId={projectId}
        laggingCount={demo ? 0 : null}
        refreshSignal={refreshSignal}
      />
      {connected && reports.state === "error" ? (
        <div className="space-error-box" role="alert" data-testid="diagnostics-reports-error">
          <span>
            {t("ui.components.HomeDiagnosticsContents.impossible_de_charger_la_lis_3be895")}{" "}
            {reports.code ? ` (${reports.code})` : ""}.
          </span>
          <Button
            className="control-button"
            onPress={onRefresh}
            data-testid="home-diagnostics-contents-btn-actualiser-les-rapports"
          >
            {t("ui.components.HomeDiagnosticsContents.actualiser_les_rapports_2c934c")}{" "}
          </Button>
        </div>
      ) : connected && snapshotRequest && snapshot.state === "error" ? (
        <div
          className="space-warning-box"
          role="alert"
          data-testid="diagnostics-report-snapshot-error"
        >
          <span>
            {t("ui.components.HomeDiagnosticsContents.le_rapport_complet_est_indis_f8e0f9")}
            {snapshot.code ? ` (${snapshot.code})` : ""}{" "}
            {t("ui.components.HomeDiagnosticsContents.seul_le_resume_du_rapport_es_5ff33a")}{" "}
          </span>
          <Button
            className="control-button"
            onPress={onRefresh}
            data-testid="home-diagnostics-contents-btn-actualiser-les-rapports-2"
          >
            {t("ui.components.HomeDiagnosticsContents.actualiser_les_rapports_2c934c")}{" "}
          </Button>
        </div>
      ) : null}
      <DiffAndReportPanel
        diff={
          demo ? demo.diff : connected && diffOutcome?.kind === "diff" ? diffOutcome.diff : null
        }
        reportAst={reportAst}
        diffErrorLabel={
          diffRequest && diff.state === "error"
            ? `Diff indisponible${diff.code ? ` (${diff.code})` : ""}`
            : null
        }
        reportErrorLabel={
          connected && !initialReportAst && reports.state === "error"
            ? `Rapports indisponibles${reports.code ? ` (${reports.code})` : ""}`
            : null
        }
        diffBadgeLabel={connected && diffOutcome?.kind === "empty" ? "Aucun changement" : undefined}
        diffSubtitle={
          connected && diffOutcome?.kind === "empty"
            ? "Comparaison Git / espace de travail à jour"
            : undefined
        }
        diffEmptyLabel={
          connected && diffOutcome?.kind === "empty"
            ? diffOutcome.emptyLabel
            : !demo && !connected
              ? t("ui.components.HomeDiagnosticsContents.diff_indisponible_tant_que_l_40e62d", {
                  p0: serviceLabel,
                })
              : t("ui.components.HomeDiagnosticsContents.aucun_depot_ou_espace_de_tra_942f09")
        }
        reportEmptyLabel={
          !demo && !connected
            ? t("ui.components.HomeDiagnosticsContents.rapport_indisponible_tant_qu_302704", {
                p0: serviceLabel,
              })
            : connected && !initialReportAst && reports.state === "loading"
              ? "Chargement des rapports…"
              : t("ui.components.DiffAndReportPanel.aucun_rapport_genere_pour_le_4257cd")
        }
      />
      {connected && terminals.state === "error" ? (
        <div className="space-error-box" role="alert" data-testid="diagnostics-terminals-error">
          <span>
            {t("ui.components.HomeDiagnosticsContents.impossible_de_charger_les_pr_d68d06")}{" "}
            {terminals.code ? ` (${terminals.code})` : ""}.
          </span>
          <Button
            className="control-button"
            onPress={onRefresh}
            data-testid="home-diagnostics-contents-btn-actualiser-les-terminaux"
          >
            {t("ui.components.HomeDiagnosticsContents.actualiser_les_terminaux_8dcb26")}{" "}
          </Button>
        </div>
      ) : null}
      <TerminalPanel
        terminal={terminal}
        transport={transport}
        showInput={!readOnlySession}
        emptyLabel={
          !demo && !connected
            ? t("ui.components.HomeDiagnosticsContents.terminal_indisponible_tant_q_3baf44", {
                p0: serviceLabel,
              })
            : connected && terminals.state === "loading"
              ? "Chargement des terminaux…"
              : connected && terminals.state === "error"
                ? `Terminaux indisponibles${terminals.code ? ` (${terminals.code})` : ""}.`
                : t("ui.components.HomeDiagnosticsContents.aucun_terminal_actif_dfaf32")
        }
      />
    </div>
  );
}

function DemoMissionSummary() {
  useI18n();
  const headingId = useId();
  const { title, objective, ownerLabel, blockedIntegrationNote, staleDocumentNote, cost } =
    M0_MISSION_SUMMARY;
  return (
    <section className="mission-header-card" aria-labelledby={headingId}>
      <h2 id={headingId} className="mission-title">
        {title}
      </h2>
      <p className="mission-objective">{objective}</p>
      <div className="status-strip">
        <span className="badge" data-testid="home-diagnostics-contents-badge-responsable">
          {t("ui.components.HomeDiagnosticsContents.responsable_362554")} {ownerLabel}
        </span>
        <span
          className="badge badge-danger"
          data-testid="home-diagnostics-contents-badge-item-l289"
        >
          {blockedIntegrationNote}
        </span>
        <span
          className="badge badge-attention"
          data-testid="home-diagnostics-contents-badge-item-l290"
        >
          {staleDocumentNote}
        </span>
        <span
          className="badge badge-unknown"
          data-testid="home-diagnostics-contents-badge-cout-usd-estime-engage-confi"
        >
          {t("ui.components.HomeDiagnosticsContents.cout_usd_estime_e3fb96")} {cost.estimatedUsd} /
          engagé {cost.committedUsd} / confirmé {cost.confirmedUsd}
          {cost.hasUnknownUsage ? " (+ usage inconnu)" : ""}
        </span>
      </div>
    </section>
  );
}

function ConnectedMissionSummary({
  mission,
  missionTitle,
  projects,
  overview,
  pool,
  reportCost,
  onRefresh,
}: Pick<DiagnosticsProps, "projects" | "overview" | "onRefresh"> & {
  mission: ReturnType<typeof decodeConnectedMissions>[number] | null;
  missionTitle: string | null;
  pool: DiagnosticsProps["agentTree"]["pool"];
  reportCost: string | null;
}) {
  useI18n();
  const headingId = useId();
  const stats = overview.state === "ready" ? overview.data : (overview.previousData ?? null);
  const countersUnavailable = projects.state === "error" || overview.state === "error";
  const count = stats?.projectsCount ?? (projects.state === "ready" ? projects.data.length : null);
  let title = missionTitle;
  if (!title) {
    if (countersUnavailable && !stats)
      title = t("ui.components.HomeDiagnosticsContents.etat_des_projets_indisponibl_75ae93");
    else if (count === 0)
      title = t("ui.components.HomeDiagnosticsContents.aucun_projet_ni_mission_acti_20876d");
    else if (count !== null)
      title = t("ui.components.HomeDiagnosticsContents.accueil_connecte_p0_p1_626ca4", {
        p0: String(count),
        p1: count > 1 ? "projets" : "projet",
      });
    else title = t("ui.components.HomeDiagnosticsContents.projets_et_missions_443719");
  }
  const cost = stats?.cost;
  const costSummary = stats?.costSummaryText ?? reportCost;
  const costLabel = cost
    ? t("ui.components.HomeDiagnosticsContents.cout_usd_estime_p0_engage_p1_e95d19", {
        p0: cost.estimatedUsd,
        p1: cost.committedUsd,
        p2: cost.confirmedUsd,
        p3: cost.hasUnknownUsage ? " (+ usage inconnu)" : "",
      })
    : costSummary
      ? t("ui.components.HomeDiagnosticsContents.cout_p0_0de782", { p0: costSummary })
      : t("ui.components.HomeDiagnosticsContents.cout_inconnu_738fd1");

  return (
    <section
      className="mission-header-card"
      aria-labelledby={headingId}
      data-testid="connected-home-summary"
    >
      <h2 id={headingId} className="mission-title">
        {title}
      </h2>
      {mission ? (
        <>
          <p className="mission-objective">
            {formatEnumLabel(mission.state)} · {formatEnumLabel(mission.completionPolicy)}
          </p>
          <TechnicalDetails
            className="space-mt-2"
            title={t("topbar.technicalDetails")}
            entries={[
              { label: "Identifiant de mission", value: mission.missionId, copyable: true },
              { label: "État", value: formatEnumLabel(mission.state), mono: false },
              {
                label: "Type de responsable",
                value: formatEnumLabel(mission.ownerKind),
                mono: false,
              },
              { label: "Responsable", value: mission.ownerRef },
              {
                label: "Règle de clôture",
                value: formatEnumLabel(mission.completionPolicy),
                mono: false,
              },
              { label: "Révision", value: mission.revision },
            ]}
          />
        </>
      ) : null}
      <div className="status-strip">
        {stats ? (
          <span
            className="badge"
            data-testid="home-diagnostics-contents-badge-projets-objectifs-missions-e"
          >
            {t("ui.components.HomeDiagnosticsContents.projets_db603a")} {stats.projectsCount}{" "}
            {t("ui.components.HomeDiagnosticsContents.objectifs_d48434")} {stats.activeGoalsCount}{" "}
            {t("ui.components.HomeDiagnosticsContents.missions_8ff3a9")} {stats.activeMissionsCount}{" "}
            {t("ui.components.HomeDiagnosticsContents.executions_74d213")} {stats.activeRunsCount}
            {countersUnavailable ? t("ui.components.HomeDiagnosticsContents.perime_bb9274") : ""}
          </span>
        ) : !countersUnavailable ? (
          <span
            className="badge"
            role="status"
            data-testid="home-diagnostics-contents-alert-chargement-des-compteurs"
          >
            {t("ui.components.HomeDiagnosticsContents.chargement_des_compteurs_618107")}{" "}
          </span>
        ) : null}
        {countersUnavailable ? (
          <span
            className="badge badge-danger"
            role="alert"
            data-testid="home-diagnostics-contents-alert-item-l397"
          >
            <span>
              {t("ui.components.HomeDiagnosticsContents.compteurs_indisponibles_7af961")}{" "}
            </span>
            <Button
              className="control-button"
              onPress={onRefresh}
              data-testid="home-diagnostics-contents-btn-retry"
            >
              {t("errorBoundary.retry")}{" "}
            </Button>
          </span>
        ) : null}
        {pool ? (
          <span
            className="badge badge-attention"
            data-testid="home-diagnostics-contents-badge-capacite-globale-max"
          >
            {t("ui.components.HomeDiagnosticsContents.capacite_globale_ec1e60")} {pool.activeSlots}/
            {pool.configuredLimit} (max {pool.hardMaxLimit})
          </span>
        ) : (
          <span
            className="badge"
            data-testid="home-diagnostics-contents-badge-capacite-globale-indisponibl"
          >
            {t("ui.components.HomeDiagnosticsContents.capacite_globale_indisponibl_d971bd")}
          </span>
        )}
        {stats ? (
          <span
            className={stats.alerts.length > 0 ? "badge badge-danger" : "badge"}
            data-testid="home-diagnostics-contents-badge-alertes"
          >
            {t("ui.components.HomeDiagnosticsContents.alertes_15e29f")} {stats.alerts.length}
          </span>
        ) : countersUnavailable ? (
          <span
            className="badge"
            data-testid="home-diagnostics-contents-badge-alertes-indisponibles"
          >
            {t("ui.components.HomeDiagnosticsContents.alertes_indisponibles_0d5ecf")}
          </span>
        ) : null}
        <span
          className="badge badge-unknown"
          data-testid="home-diagnostics-contents-badge-item-l425"
        >
          {costLabel}
        </span>
      </div>
    </section>
  );
}
