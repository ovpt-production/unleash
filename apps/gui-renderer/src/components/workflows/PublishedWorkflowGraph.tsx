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
      ? " Les observations d’étapes sont partielles, la limite de lecture est atteinte."
      : "";
  const total = Array.isArray(snapshot.steps) ? snapshot.steps.length : 0;
  const attached =
    graph?.nodes.reduce((sum, node) => sum + (node.observation?.instances ?? 0), 0) ?? 0;
  const missing = total - attached;
  if (missing <= 0) return warning;
  return (
    warning +
    (missing === 1
      ? " 1 observation d’étape non rattachée au graphe."
      : " " + String(missing) + " observations d’étapes non rattachées au graphe.")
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
  return runSnapshot ? (
    <WorkflowGraph
      title={title}
      description={
        "Activité observée. Affichez la version engagée pour la replacer sur ses étapes." +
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
        message:
          "Le reçu vérifié ne contient toujours aucune référence d’export exploitable. Vous pouvez demander un nouvel export.",
      });
    } catch (error) {
      setReceiptCheck({
        commandId: cmdId,
        status: "error",
        message: `Vérification du reçu impossible (${extractErrorDetails(error).message}).`,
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
        if (!graph) throw new Error("L’export ne contient pas d’étapes affichables.");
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
        description="Graphe issu de l’export expurgé de la version publiée."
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
    <div className="space-stack" role="group" aria-label="Export du workflow">
      <ObservedGraph
        title={title}
        {...(runSnapshot ? { runSnapshot } : {})}
        actionsForNode={actionsForNode}
      />
      {canCreate ? (
        <>
          <p>
            {readOnlySession
              ? "La source de la révision validée est indisponible. L’export est désactivé en session lecture seule."
              : "La source de la révision validée est indisponible. Le service peut enregistrer un export expurgé de cette version pour en afficher les étapes."}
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
            >
              Créer un export local et afficher les étapes
            </Button>
          </div>
        </>
      ) : null}
      {reference ? (
        current && "error" in current.result ? (
          <div className="space-actions">
            <p role="alert">{current.result.error}</p>
            <Button
              className="control-button"
              onPress={() => {
                setAttempt((value) => value + 1);
              }}
            >
              Relire l’export
            </Button>
          </div>
        ) : (
          <p role="status">Lecture de l’export…</p>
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
          <p role="alert">
            {currentReceiptCheck?.message ??
              "Le reçu de l’export est incomplet. Vérifiez le reçu existant avant de demander un nouvel export."}
          </p>
          <div className="space-actions">
            <Button
              className="control-button"
              isPending={currentReceiptCheck?.status === "checking"}
              onPress={() => {
                void verifyIncompleteReceipt();
              }}
            >
              Vérifier le reçu existant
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
              >
                Demander un nouvel export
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
  title = "Étapes de la version",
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
            ? "États observés sur la version engagée. Les étapes sans observation gardent leur type."
            : "Le graphe représente la source conservée à la révision validée."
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
        <p className="space-muted" role="status">
          Lecture de la définition…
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
        <div className="space-error-box space-actions" role={runSnapshot ? "status" : "alert"}>
          <span>
            Incident temporaire lors de la lecture de la définition ({readError.message}). Relancez
            la lecture avant de demander un export.
          </span>
          <Button
            className="control-button"
            onPress={() => {
              setRetryAttempt((n) => n + 1);
            }}
          >
            Réessayer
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
      <p className="space-empty-note" role="status">
        La source de la révision validée est indisponible pour cette version.
      </p>
    </>
  );
}
