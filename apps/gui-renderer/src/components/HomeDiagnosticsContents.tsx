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
  const snapshot = useIpcRead(
    transport,
    "GetReportSnapshot",
    snapshotRequest,
    reportSnapshotToMarkdownAst,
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
            Impossible de charger la liste des rapports
            {reports.code ? ` (${reports.code})` : ""}.
          </span>
          <Button className="control-button" onPress={onRefresh}>
            Actualiser les rapports
          </Button>
        </div>
      ) : connected && snapshotRequest && snapshot.state === "error" ? (
        <div
          className="space-warning-box"
          role="alert"
          data-testid="diagnostics-report-snapshot-error"
        >
          <span>
            Le rapport complet est indisponible{snapshot.code ? ` (${snapshot.code})` : ""} — seul
            le résumé du rapport est affiché ci-dessous.
          </span>
          <Button className="control-button" onPress={onRefresh}>
            Actualiser les rapports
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
              ? `Diff indisponible tant que le ${serviceLabel} n’est pas connecté.`
              : "Aucun dépôt ou espace de travail Git sélectionné."
        }
        reportEmptyLabel={
          !demo && !connected
            ? `Rapport indisponible tant que le ${serviceLabel} n’est pas connecté.`
            : connected && !initialReportAst && reports.state === "loading"
              ? "Chargement des rapports…"
              : "Aucun rapport généré pour le moment."
        }
      />
      {connected && terminals.state === "error" ? (
        <div className="space-error-box" role="alert" data-testid="diagnostics-terminals-error">
          <span>
            Impossible de charger les processus et terminaux
            {terminals.code ? ` (${terminals.code})` : ""}.
          </span>
          <Button className="control-button" onPress={onRefresh}>
            Actualiser les terminaux
          </Button>
        </div>
      ) : null}
      <TerminalPanel
        terminal={terminal}
        transport={transport}
        showInput={!readOnlySession}
        emptyLabel={
          !demo && !connected
            ? `Terminal indisponible tant que le ${serviceLabel} n’est pas connecté.`
            : connected && terminals.state === "loading"
              ? "Chargement des terminaux…"
              : connected && terminals.state === "error"
                ? `Terminaux indisponibles${terminals.code ? ` (${terminals.code})` : ""}.`
                : "Aucun terminal actif."
        }
      />
    </div>
  );
}

function DemoMissionSummary() {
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
        <span className="badge">Responsable · {ownerLabel}</span>
        <span className="badge badge-danger">{blockedIntegrationNote}</span>
        <span className="badge badge-attention">{staleDocumentNote}</span>
        <span className="badge badge-unknown">
          Coût (USD) : estimé {cost.estimatedUsd} / engagé {cost.committedUsd} / confirmé{" "}
          {cost.confirmedUsd}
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
  const headingId = useId();
  const stats = overview.state === "ready" ? overview.data : (overview.previousData ?? null);
  const countersUnavailable = projects.state === "error" || overview.state === "error";
  const count = stats?.projectsCount ?? (projects.state === "ready" ? projects.data.length : null);
  let title = missionTitle;
  if (!title) {
    if (countersUnavailable && !stats) title = "État des projets indisponible";
    else if (count === 0) title = "Aucun projet ni mission active";
    else if (count !== null)
      title = `Accueil connecté — ${String(count)} ${count > 1 ? "projets" : "projet"}`;
    else title = "Projets et missions";
  }
  const cost = stats?.cost;
  const costSummary = stats?.costSummaryText ?? reportCost;
  const costLabel = cost
    ? `Coût (USD) : estimé ${cost.estimatedUsd} / engagé ${cost.committedUsd} / confirmé ${cost.confirmedUsd}${cost.hasUnknownUsage ? " (+ usage inconnu)" : ""}`
    : costSummary
      ? `Coût : ${costSummary}`
      : "Coût inconnu";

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
            title="Détails techniques"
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
          <span className="badge">
            Projets : {stats.projectsCount} · Objectifs : {stats.activeGoalsCount} · Missions :{" "}
            {stats.activeMissionsCount} · Exécutions : {stats.activeRunsCount}
            {countersUnavailable ? " (périmé)" : ""}
          </span>
        ) : !countersUnavailable ? (
          <span className="badge" role="status">
            Chargement des compteurs…
          </span>
        ) : null}
        {countersUnavailable ? (
          <span className="badge badge-danger" role="alert">
            <span>Compteurs indisponibles · </span>
            <Button className="control-button" onPress={onRefresh}>
              Réessayer
            </Button>
          </span>
        ) : null}
        {pool ? (
          <span className="badge badge-attention">
            Capacité globale : {pool.activeSlots}/{pool.configuredLimit} (max {pool.hardMaxLimit})
          </span>
        ) : (
          <span className="badge">Capacité globale : indisponible</span>
        )}
        {stats ? (
          <span className={stats.alerts.length > 0 ? "badge badge-danger" : "badge"}>
            Alertes : {stats.alerts.length}
          </span>
        ) : countersUnavailable ? (
          <span className="badge">Alertes : indisponibles</span>
        ) : null}
        <span className="badge badge-unknown">{costLabel}</span>
      </div>
    </section>
  );
}
