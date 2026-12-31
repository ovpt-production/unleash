// SPDX-License-Identifier: Apache-2.0

import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Button } from "react-aria-components";
import { useRuntimeContext } from "../../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../../ipc/types";
import { useIpcRead } from "../../ipc/useIpcRead";
import {
  asRecord,
  asOptionalRecord,
  CommandFeedbackBox,
  extractErrorDetails,
  readOptionalNumber,
  readOptionalString,
  readString,
  useSpaceCommand,
} from "../../spaces/shared";
import { WorkflowGraph } from "./WorkflowGraph";
import {
  buildRunObservationGraph,
  buildWorkflowGraph,
  overlayRunObservations,
  parseWorkflowSource,
  type WorkflowGraphNode,
} from "./workflowGraphModel";
import {
  readWorkflowExportRef,
  readWorkflowVersionExport,
  VERSION_DIGEST,
} from "./workflowVersionExport";
import { t, useI18n } from "../../i18n";

type RuntimeProps = {
  runSnapshot?: Record<string, unknown>;
  actionsForNode?: ((node: WorkflowGraphNode) => ReactNode) | undefined;
  onPlannedStepCount?: ((count: number) => void) | undefined;
  onObservationCoverage?: ((truncated: boolean) => void) | undefined;
};

function countPlannedSteps(graph: NonNullable<ReturnType<typeof buildWorkflowGraph>>): number {
  return graph.nodes.filter(
    (node) => node.kind !== "input" && node.kind !== "output" && node.kind !== "run",
  ).length;
}

function observationLimits(
  snapshot: Record<string, unknown> | undefined,
  graph?: NonNullable<ReturnType<typeof buildWorkflowGraph>>,
) {
  if (!snapshot) return "";
  const coverage = asOptionalRecord(snapshot.steps_coverage);
  const warning =
    coverage?.status === "truncated"
      ? t("ui.components.workflows.PublishedWorkflowGraph.les_observations_d_etapes_so_e9b737")
      : "";
  const total = Array.isArray(snapshot.steps) ? snapshot.steps.length : 0;
  const attached =
    graph?.nodes.reduce((sum, node) => sum + (node.observation?.instances ?? 0), 0) ?? 0;
  const missing = total - attached;
  if (missing <= 0) return warning;
  return (
    warning +
    (missing === 1
      ? t("ui.components.workflows.PublishedWorkflowGraph.1_observation_d_etape_non_ra_39a99e")
      : " " +
        String(missing) +
        t("ui.components.workflows.PublishedWorkflowGraph.observations_d_etapes_non_ra_35c26f"))
  );
}

function DefinitionGraph({
  graph,
  title,
  description,
  runSnapshot,
  actionsForNode,
  onPlannedStepCount,
}: RuntimeProps & {
  graph: NonNullable<ReturnType<typeof buildWorkflowGraph>>;
  title: string;
  description: string;
}) {
  useI18n();
  const plannedSteps = countPlannedSteps(graph);
  useEffect(() => {
    if (plannedSteps > 0) {
      onPlannedStepCount?.(plannedSteps);
    }
  }, [onPlannedStepCount, plannedSteps]);
  const visible = runSnapshot ? overlayRunObservations(graph, runSnapshot) : graph;
  return (
    <WorkflowGraph
      title={title}
      description={description + observationLimits(runSnapshot, visible)}
      graph={visible}
      {...(actionsForNode ? { actionsForNode } : {})}
    />
  );
}

function ObservedGraph({ runSnapshot, title, actionsForNode }: RuntimeProps & { title: string }) {
  useI18n();
  return runSnapshot ? (
    <WorkflowGraph
      title={title}
      description={
        t("ui.components.workflows.PublishedWorkflowGraph.activite_observee_affichez_l_592f62") +
        observationLimits(runSnapshot)
      }
      graph={buildRunObservationGraph(runSnapshot)}
      {...(actionsForNode ? { actionsForNode } : {})}
    />
  ) : null;
}

type ExportRead = {
  reference: string;
  attempt: number;
  result: { graph: NonNullable<ReturnType<typeof buildWorkflowGraph>> } | { error: string };
};

function WorkflowExportGraph({
  transport,
  projectId,
  versionId,
  digest,
  title,
  visibility,
  runSnapshot,
  actionsForNode,
  onPlannedStepCount,
}: RuntimeProps & {
  transport: TransportAdapter;
  projectId: string;
  versionId: string;
  digest: string;
  title: string;
  visibility: string;
}) {
  useI18n();
  const { remoteSession } = useRuntimeContext();
  const readOnlySession = remoteSession?.read_only === true;
  const command = useSpaceCommand(transport);
  const [verifiedRef, setVerifiedRef] = useState<{ commandId: string; reference: string } | null>(
    null,
  );
  const [receiptCheck, setReceiptCheck] = useState<{
    commandId: string;
    status: "checking" | "still_incomplete" | "error";
    message?: string;
  } | null>(null);
  const rawReference = readWorkflowExportRef(command.state);
  const activeCommandId =
    command.state.kind === "receipt" ? command.state.command.command_id : null;
  const reference =
    rawReference ??
    (verifiedRef !== null && verifiedRef.commandId === activeCommandId
      ? verifiedRef.reference
      : null);
  const [read, setRead] = useState<ExportRead | null>(null);
  const [attempt, setAttempt] = useState(0);
  const current = read && read.reference === reference && read.attempt === attempt ? read : null;
  const currentReceiptCheck =
    receiptCheck !== null && receiptCheck.commandId === activeCommandId ? receiptCheck : null;
  const incompleteCompletedReceipt =
    !reference && command.state.kind === "receipt" && command.state.receipt.state === "completed";

  async function verifyIncompleteReceipt() {
    if (command.state.kind !== "receipt") return;
    const cmdId = command.state.command.command_id;
    setReceiptCheck({ commandId: cmdId, status: "checking" });
    try {
      const response = await transport.executeQuery("GetCommandReceipt", {
        project_id: projectId,
        payload: { command_id: cmdId },
      });
      const result = asOptionalRecord(response.result);
      const inspected = asOptionalRecord(result?.receipt) ?? result;
      const recovered =
        inspected !== null
          ? readWorkflowExportRef({
              kind: "receipt",
              operation: command.state.operation,
              command: command.state.command,
              receipt: inspected as typeof command.state.receipt,
            })
          : null;
      if (recovered) {
        setVerifiedRef({ commandId: cmdId, reference: recovered });
        setReceiptCheck(null);
        return;
      }
      setReceiptCheck({
        commandId: cmdId,
        status: "still_incomplete",
        message: t(
          "ui.components.workflows.PublishedWorkflowGraph.le_recu_verifie_ne_contient__b37f20",
        ),
      });
    } catch (error) {
      setReceiptCheck({
        commandId: cmdId,
        status: "error",
        message: t(
          "ui.components.wizards.WorkflowCreationWizard.verification_du_recu_impossi_51602e",
          { p0: extractErrorDetails(error).message },
        ),
      });
    }
  }

  useEffect(() => {
    if (!reference) return;
    const cancel = new AbortController();
    async function readExport(ref: string) {
      try {
        const document = await readWorkflowVersionExport(
          transport,
          projectId,
          versionId,
          digest,
          ref,
          cancel.signal,
        );
        const graph = buildWorkflowGraph(document, visibility);
        if (!graph)
          throw new Error(
            t("ui.components.workflows.PublishedWorkflowGraph.l_export_ne_contient_pas_d_e_b56a58"),
          );
        if (!cancel.signal.aborted) setRead({ reference: ref, attempt, result: { graph } });
      } catch (error) {
        if (!cancel.signal.aborted) {
          setRead({
            reference: ref,
            attempt,
            result: { error: extractErrorDetails(error).message },
          });
        }
      }
    }
    void readExport(reference);
    return () => {
      cancel.abort();
    };
  }, [attempt, digest, projectId, reference, transport, versionId, visibility]);

  if (current && "graph" in current.result) {
    return (
      <DefinitionGraph
        title={title}
        description={t(
          "ui.components.workflows.PublishedWorkflowGraph.graphe_issu_de_l_export_expu_00ef86",
        )}
        graph={current.result.graph}
        {...(runSnapshot ? { runSnapshot } : {})}
        actionsForNode={actionsForNode}
        onPlannedStepCount={onPlannedStepCount}
      />
    );
  }
  const canCreate =
    command.state.kind === "idle" ||
    command.state.kind === "submitting" ||
    command.state.kind === "refused";
  return (
    <div
      className="space-stack"
      role="group"
      aria-label={t("ui.components.workflows.PublishedWorkflowGraph.export_du_workflow_d4995e")}
    >
      <ObservedGraph
        title={title}
        {...(runSnapshot ? { runSnapshot } : {})}
        actionsForNode={actionsForNode}
      />
      {canCreate ? (
        <>
          <p>
            {readOnlySession
              ? t(
                  "ui.components.workflows.PublishedWorkflowGraph.la_source_de_la_revision_val_8fc57f",
                )
              : t(
                  "ui.components.workflows.PublishedWorkflowGraph.la_source_de_la_revision_val_a48cc3",
                )}
          </p>
          <div className="space-actions">
            <Button
              className="control-button"
              isDisabled={readOnlySession}
              isPending={command.state.kind === "submitting"}
              onPress={() => {
                void command.submit("ExportBundle", {
                  projectId,
                  payload: {
                    target_ref: { kind: "workflow_version", id: versionId, digest },
                    format: "json",
                    include_dependencies: false,
                  },
                });
              }}
              data-testid="published-workflow-graph-btn-creer-un-export-local-et-aff"
            >
              {t(
                "ui.components.workflows.PublishedWorkflowGraph.creer_un_export_local_et_aff_f3ca87",
              )}{" "}
            </Button>
          </div>
        </>
      ) : null}
      {reference ? (
        current && "error" in current.result ? (
          <div className="space-actions">
            <p role="alert" data-testid="published-workflow-graph-alert-item-l313">
              {current.result.error}
            </p>
            <Button
              className="control-button"
              onPress={() => {
                setAttempt((value) => value + 1);
              }}
              data-testid="published-workflow-graph-btn-relire-l-export"
            >
              {t("ui.components.workflows.PublishedWorkflowGraph.relire_l_export_ffa4cd")}{" "}
            </Button>
          </div>
        ) : (
          <p role="status" data-testid="published-workflow-graph-alert-lecture-de-l-export">
            {t("ui.components.workflows.PublishedWorkflowGraph.lecture_de_l_export_328686")}
          </p>
        )
      ) : (
        <CommandFeedbackBox
          state={command.state}
          testId="workflow-export-feedback"
          onInspectReceipt={() => {
            void command.inspectReceipt();
          }}
          onRetryPreserved={() => {
            void command.retryPreserved();
          }}
        />
      )}
      {incompleteCompletedReceipt ? (
        <div className="space-stack">
          <p role="alert" data-testid="published-workflow-graph-alert-le-recu-de-l-export-est-inco">
            {currentReceiptCheck?.message ??
              t(
                "ui.components.workflows.PublishedWorkflowGraph.le_recu_de_l_export_est_inco_3fe30e",
              )}
          </p>
          <div className="space-actions">
            <Button
              className="control-button"
              isPending={currentReceiptCheck?.status === "checking"}
              onPress={() => {
                void verifyIncompleteReceipt();
              }}
              data-testid="published-workflow-graph-btn-verifier-le-recu-existant"
            >
              {t(
                "ui.components.workflows.PublishedWorkflowGraph.verifier_le_recu_existant_fa33e3",
              )}{" "}
            </Button>
            {currentReceiptCheck?.status === "still_incomplete" ? (
              <Button
                className="control-button"
                isDisabled={readOnlySession}
                onPress={() => {
                  setReceiptCheck(null);
                  setVerifiedRef(null);
                  void command.submit("ExportBundle", {
                    projectId,
                    payload: {
                      target_ref: { kind: "workflow_version", id: versionId, digest },
                      format: "json",
                      include_dependencies: false,
                    },
                  });
                }}
                data-testid="published-workflow-graph-btn-demander-un-nouvel-export"
              >
                {t(
                  "ui.components.workflows.PublishedWorkflowGraph.demander_un_nouvel_export_b1451e",
                )}{" "}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function PublishedWorkflowGraph({
  transport,
  projectId,
  versionId,
  digest,
  title = t("ui.components.workflows.PublishedWorkflowGraph.etapes_de_la_version_395e28"),
  runSnapshot,
  actionsForNode,
  onPlannedStepCount,
  onObservationCoverage,
}: RuntimeProps & {
  transport: TransportAdapter;
  projectId: string;
  versionId: string;
  digest?: string;
  title?: string;
}) {
  useI18n();
  const [retryAttempt, setRetryAttempt] = useState(0);
  const stepsCoverageTruncated =
    asOptionalRecord(runSnapshot?.steps_coverage)?.status === "truncated";
  useEffect(() => {
    onObservationCoverage?.(stepsCoverageTruncated);
  }, [onObservationCoverage, stepsCoverageTruncated]);
  const versionRequest = useMemo<GuiQueryInput>(
    () => ({
      project_id: projectId,
      payload: { workflow_version_id: versionId },
    }),
    [projectId, versionId],
  );
  const versionRead = useIpcRead(
    transport,
    "GetWorkflowVersion",
    versionRequest,
    asRecord,
    retryAttempt,
  );
  const version = versionRead.state === "ready" ? versionRead.data : null;
  const versionDigest =
    version && version.workflow_version_id === versionId
      ? readOptionalString(version, "content_hash")
      : null;
  const exactDigest = versionDigest && (!digest || versionDigest === digest) ? versionDigest : null;
  const reportId =
    version && exactDigest ? readOptionalString(version, "validation_report_id") : null;
  const reportRequest = useMemo<GuiQueryInput | null>(
    () =>
      reportId
        ? {
            project_id: projectId,
            payload: { validation_report_id: reportId },
          }
        : null,
    [projectId, reportId],
  );
  const reportRead = useIpcRead(
    transport,
    "GetWorkflowValidation",
    reportRequest,
    asRecord,
    retryAttempt,
  );
  const report = reportRead.state === "ready" ? reportRead.data : null;
  const reportMatches =
    report !== null &&
    reportId !== null &&
    report.project_id === projectId &&
    report.validation_report_id === reportId &&
    report.normalized_digest === versionDigest &&
    report.status === "valid";
  const draftId = reportMatches ? readOptionalString(report, "draft_id") : null;
  const revision = reportMatches ? readOptionalNumber(report, "draft_revision") : null;
  const textHash = reportMatches ? readOptionalString(report, "draft_digest") : null;
  const draftRequest = useMemo<GuiQueryInput | null>(
    () =>
      draftId && revision && textHash
        ? {
            project_id: projectId,
            payload: { draft_id: draftId },
          }
        : null,
    [draftId, projectId, revision, textHash],
  );
  const draftRead = useIpcRead(transport, "GetWorkflowDraft", draftRequest, asRecord, retryAttempt);
  const draft = draftRead.state === "ready" ? draftRead.data : null;
  const draftMatches =
    draft &&
    draftId !== null &&
    draft.project_id === projectId &&
    draft.draft_id === draftId &&
    draft.revision === revision &&
    draft.text_hash === textHash;
  const graph =
    draftMatches && version
      ? buildWorkflowGraph(
          parseWorkflowSource(readString(draft, "text")),
          readString(version, "visibility", "published"),
        )
      : null;

  if (graph) {
    return (
      <DefinitionGraph
        key={versionId}
        title={title}
        description={
          runSnapshot
            ? t(
                "ui.components.workflows.PublishedWorkflowGraph.etats_observes_sur_la_versio_8a3518",
              )
            : t(
                "ui.components.workflows.PublishedWorkflowGraph.le_graphe_represente_la_sour_727ffc",
              )
        }
        graph={graph}
        {...(runSnapshot ? { runSnapshot } : {})}
        actionsForNode={actionsForNode}
        onPlannedStepCount={onPlannedStepCount}
      />
    );
  }
  if (
    versionRead.state === "loading" ||
    (reportId !== null && reportRead.state === "loading") ||
    (draftRequest !== null && draftRead.state === "loading")
  ) {
    return (
      <>
        <ObservedGraph
          title={title}
          {...(runSnapshot ? { runSnapshot } : {})}
          actionsForNode={actionsForNode}
        />
        <p
          className="space-muted"
          role="status"
          data-testid="published-workflow-graph-alert-lecture-de-la-definition"
        >
          {t("ui.components.workflows.PublishedWorkflowGraph.lecture_de_la_definition_1c432f")}{" "}
        </p>
      </>
    );
  }
  const readError =
    versionRead.state === "error"
      ? versionRead
      : reportId !== null && reportRead.state === "error"
        ? reportRead
        : draftRequest !== null && draftRead.state === "error"
          ? draftRead
          : null;
  const isMissingSourceError =
    readError !== null &&
    readError !== versionRead &&
    (readError.code === "NotFoundOrHidden" || readError.code === "ScopeDenied");
  if (readError && !isMissingSourceError) {
    return (
      <>
        <ObservedGraph
          title={title}
          {...(runSnapshot ? { runSnapshot } : {})}
          actionsForNode={actionsForNode}
        />
        <div
          className="space-error-box space-actions"
          role={runSnapshot ? "status" : "alert"}
          data-testid="published-workflow-graph-alert-item-l549"
        >
          <span>
            {t(
              "ui.components.workflows.PublishedWorkflowGraph.incident_temporaire_lors_de__2c8ed1",
            )}
            {readError.message}
            {t(
              "ui.components.workflows.PublishedWorkflowGraph.relancez_la_lecture_avant_de_13daf8",
            )}{" "}
          </span>
          <Button
            className="control-button"
            onPress={() => {
              setRetryAttempt((n) => n + 1);
            }}
            data-testid="published-workflow-graph-btn-retry"
          >
            {t("errorBoundary.retry")}{" "}
          </Button>
        </div>
      </>
    );
  }
  if (exactDigest && VERSION_DIGEST.test(exactDigest) && version) {
    return (
      <WorkflowExportGraph
        key={`${projectId}/${versionId}/${exactDigest}`}
        transport={transport}
        projectId={projectId}
        versionId={versionId}
        digest={exactDigest}
        title={title}
        visibility={readString(version, "visibility", "published")}
        {...(runSnapshot ? { runSnapshot } : {})}
        actionsForNode={actionsForNode}
        onPlannedStepCount={onPlannedStepCount}
      />
    );
  }
  return (
    <>
      <ObservedGraph
        title={title}
        {...(runSnapshot ? { runSnapshot } : {})}
        actionsForNode={actionsForNode}
      />
      <p
        className="space-empty-note"
        role="status"
        data-testid="published-workflow-graph-alert-la-source-de-la-revision-val"
      >
        {t(
          "ui.components.workflows.PublishedWorkflowGraph.la_source_de_la_revision_val_7cd3d5",
        )}{" "}
      </p>
    </>
  );
}
