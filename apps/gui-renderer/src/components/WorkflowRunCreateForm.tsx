// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { record, text } from "../ipc/projections";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { newUuid } from "../ipc/uuid";
import { extractErrorDetails } from "../spaces/shared";
import { TechnicalDetails } from "./ui/TechnicalDetails";
import {
  type Preparation,
  type AutomationRunSource,
  WorkflowRunPreparationFields,
} from "./WorkflowRunPreparationFields";
import "./workflowRunPreparation.css";
import { t, useI18n } from "../i18n";

type RunReference = {
  runId: string;
  missionId: string;
  definitionHash: string;
  scope: string;
  published?: Preparation["published"];
  automation?: AutomationRunSource;
};
type Submission =
  | { state: "refused" | "blocked"; message: string }
  | { state: "sending" | "observing"; target: RunReference };

function refusalMessage(error: unknown) {
  if (typeof error !== "object" || error === null) return null;
  const code = "code" in error ? error.code : null;
  const reason = "reason_code" in error ? error.reason_code : null;
  if (code === "ResourceBusy" && reason === "PREDECESSOR_NOT_TERMINAL") {
    return t("ui.components.WorkflowRunCreateForm.l_execution_precedente_doit__ec2abe");
  }
  if (code === "InvalidArgument" && reason === "SUCCESSOR_EXISTS") {
    return t("ui.components.WorkflowRunCreateForm.cette_execution_precedente_a_b54301");
  }
  if (
    "retry_class" in error &&
    error.retry_class === "never" &&
    (code === "InvalidArgument" ||
      code === "CapabilityDenied" ||
      code === "ScopeDenied" ||
      code === "NotFoundOrHidden")
  ) {
    return t("ui.components.WorkflowRunCreateForm.verifiez_la_mission_la_porte_90ee89");
  }
  if ("retry_class" in error && error.retry_class === "never") {
    const details = extractErrorDetails(error);
    return details.message;
  }
  return null;
}

function readPreparedRun(value: unknown, projectId: string, target: RunReference | null) {
  const fields = record(value);
  if (
    target === null ||
    fields.project_id !== projectId ||
    fields.run_id !== target.runId ||
    fields.mission_id !== target.missionId ||
    fields.definition_hash !== target.definitionHash ||
    fields.purpose !== "operational"
  ) {
    throw new Error(t("ui.components.WorkflowRunCreateForm.le_run_relu_ne_correspond_pa_dea0c7"));
  }
  if (target.automation) {
    const automation = record(fields.automation);
    if (
      automation.automation_version_id !== target.automation.id ||
      automation.data_revision_id !== target.automation.dataRevisionRef ||
      automation.automation_mode !== target.automation.mode
    ) {
      throw new Error(t("ui.components.WorkflowRunCreateForm.les_donnees_relues_ne_corres_6920e7"));
    }
  }
  const versionId = text(fields.workflow_version_id);
  if (target.published) {
    const plan = record(fields.plan);
    if (
      versionId !== target.published.id ||
      plan.mission_id !== target.missionId ||
      plan.mission_revision !== target.published.missionRevision ||
      plan.scope_manifest_hash !== target.scope
    ) {
      throw new Error(t("ui.components.WorkflowRunCreateForm.le_plan_relu_ne_correspond_p_fdbb8c"));
    }
  } else if (fields.plan !== null && fields.plan !== undefined) {
    const plan = record(fields.plan);
    if (
      (plan.mission_id !== undefined && plan.mission_id !== target.missionId) ||
      (plan.scope_manifest_hash !== undefined && plan.scope_manifest_hash !== target.scope) ||
      (plan.workflow_version_id !== undefined && plan.workflow_version_id !== versionId) ||
      (plan.definition_hash !== undefined && plan.definition_hash !== target.definitionHash)
    ) {
      throw new Error(t("ui.components.WorkflowRunCreateForm.le_plan_relu_ne_correspond_p_fdbb8c"));
    }
  }
  return versionId;
}

export function WorkflowRunCreateForm({
  projectId,
  transport,
  onConsult,
  onConfirmed,
  onPublishWorkflow,
  onOpenMissions,
  automationSource,
}: {
  projectId: string;
  automationSource?: AutomationRunSource | undefined;
  transport: TransportAdapter;
  onConsult: (runId: string) => void;
  onConfirmed: () => void;
  onPublishWorkflow?: (() => void) | undefined;
  onOpenMissions?: (() => void) | undefined;
}) {
  useI18n();
  const { remoteSession } = useRuntimeContext();
  const readOnlySession = remoteSession?.read_only === true;
  const id = useId();
  const summary = useRef<HTMLElement>(null);
  const feedback = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [draftKey, setDraftKey] = useState(0);
  const [submissions, setSubmissions] = useState<ReadonlyMap<string, Submission>>(() => new Map());
  const sending = useRef(new Set<string>());
  const lastConfirmedRun = useRef(new Map<string, string>());
  const [attempt, setAttempt] = useState(0);

  const submission = submissions.get(projectId);
  const canSubmit =
    !readOnlySession &&
    (submission === undefined || submission.state === "refused" || submission.state === "blocked");
  const target = submission?.state === "observing" ? submission.target : null;
  const request = useMemo<GuiQueryInput | null>(
    () => (target === null ? null : { project_id: projectId, payload: { run_id: target.runId } }),
    [projectId, target],
  );
  const decode = useCallback(
    (value: unknown) => readPreparedRun(value, projectId, target),
    [projectId, target],
  );
  const read = useIpcRead(transport, "GetRun", request, decode, attempt);
  const confirmedRunId = read.state === "ready" ? target?.runId : undefined;

  useEffect(() => {
    if (
      confirmedRunId === undefined ||
      lastConfirmedRun.current.get(projectId) === confirmedRunId
    ) {
      return;
    }
    lastConfirmedRun.current.set(projectId, confirmedRunId);
    onConfirmed();
  }, [confirmedRunId, onConfirmed, projectId]);

  function recordSubmission(next: Submission | null) {
    setSubmissions((previous) => {
      const updated = new Map(previous);
      if (next === null) updated.delete(projectId);
      else updated.set(projectId, next);
      return updated;
    });
  }

  async function prepare(preparation: Preparation) {
    if (readOnlySession || !projectId || !canSubmit || sending.current.has(projectId)) return;
    const {
      workflowId,
      version,
      digest,
      missionId,
      scope,
      reason,
      predecessor,
      inputs,
      published,
    } = preparation;
    if (!workflowId || !reason) {
      recordSubmission({ state: "refused", message: "Renseignez le workflow et le motif." });
      return;
    }
    const proposed: RunReference = {
      runId: newUuid(),
      missionId,
      definitionHash: digest,
      scope,
      published,
      ...(automationSource ? { automation: { ...automationSource } } : {}),
    };
    const commandId = newUuid();
    sending.current.add(projectId);
    feedback.current?.focus();
    recordSubmission({ state: "sending", target: proposed });
    let outcome: Submission | null = null;
    try {
      const receipt = await transport.submitCommand("CreateRun", {
        command_id: commandId,
        project_id: projectId,
        aggregate_id: proposed.runId,
        expected_revision: 0,
        payload: {
          mission_id: missionId,
          source: automationSource
            ? {
                kind: "automation_version",
                id: automationSource.id,
                version: automationSource.version,
                digest: automationSource.digest,
                automation_mode: automationSource.mode,
                data_revision_ref: automationSource.dataRevisionRef,
              }
            : { kind: "workflow_version", id: workflowId, version, digest },
          purpose: "operational",
          selection_reason: reason,
          scope_ref: scope,
          ...(predecessor ? { predecessor_run_id: predecessor } : {}),
          ...(inputs ? { inputs } : {}),
        },
      });
      if (receipt.command_id === commandId && receipt.aggregate_id === proposed.runId) {
        if (receipt.state === "rejected") {
          outcome = {
            state: "refused",
            message: t("ui.components.WorkflowRunCreateForm.verifiez_les_references_sais_1a46d0"),
          };
        } else if (receipt.state === "blocked") {
          outcome = {
            state: "blocked",
            message: t("ui.components.WorkflowRunCreateForm.la_commande_a_ete_bloquee_av_e3b7ee"),
          };
        }
      }
    } catch (error) {
      const message = refusalMessage(error);
      if (message !== null) {
        outcome = { state: "refused", message };
      }
    } finally {
      sending.current.delete(projectId);
    }
    recordSubmission(outcome ?? { state: "observing", target: proposed });
  }

  if (!projectId) return null;

  if (readOnlySession) {
    return (
      <p
        className="space-muted workflow-run-readonly-notice"
        role="status"
        data-testid="workflow-run-create-form-alert-preparation-d-execution-indi"
      >
        {t("ui.components.WorkflowRunCreateForm.preparation_d_execution_indi_046b09")}{" "}
      </p>
    );
  }

  return (
    <details
      className="ovpt-disclosure workflow-run-create"
      onToggle={(event) => {
        if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
      }}
    >
      <summary
        ref={summary}
        data-testid="workflow-run-create-form-disclosure-preparer-une-execution"
      >
        {t("ui.components.WorkflowRunCreateForm.preparer_une_execution_3e9b0b")}
      </summary>
      <div
        ref={feedback}
        tabIndex={-1}
        role="group"
        aria-label={t("ui.components.WorkflowRunCreateForm.suivi_de_la_preparation_830cd5")}
        aria-live="polite"
        data-testid="workflow-run-create-form-alert-preparation-refusee-preparat"
      >
        {submission?.state === "refused" ? (
          <p role="alert" data-testid="workflow-run-create-form-alert-preparation-refusee">
            {t("ui.components.WorkflowRunCreateForm.preparation_refusee_950550")}{" "}
            {submission.message}
          </p>
        ) : null}
        {submission?.state === "blocked" ? (
          <p role="alert" data-testid="workflow-run-create-form-alert-preparation-bloquee">
            {t("ui.components.WorkflowRunCreateForm.preparation_bloquee_43a6a2")}{" "}
            {submission.message}
          </p>
        ) : null}
        {submission?.state === "sending" || (target !== null && read.state === "loading") ? (
          <p>{t("ui.components.WorkflowRunCreateForm.verification_de_la_preparati_11f46a")}</p>
        ) : null}
        {target !== null && read.state === "error" ? (
          <div>
            <p
              role="alert"
              data-testid="workflow-run-create-form-alert-preparation-non-confirmee-re"
            >
              {t("ui.components.WorkflowRunCreateForm.preparation_non_confirmee_re_ec46a6")}{" "}
            </p>
            <div className="workflow-run-create-actions">
              <Button
                className="control-button"
                onPress={() => {
                  feedback.current?.focus();
                  setAttempt((value) => value + 1);
                }}
                data-testid="workflow-run-create-form-btn-relire-l-execution-demandee"
              >
                {t("ui.components.WorkflowRunCreateForm.relire_l_execution_demandee_996156")}{" "}
              </Button>
              {read.code === "NotFoundOrHidden" ? (
                <Button
                  className="control-button"
                  onPress={() => {
                    summary.current?.focus();
                    recordSubmission(null);
                  }}
                  data-testid="workflow-run-create-form-btn-revenir-au-formulaire"
                >
                  {t("ui.components.WorkflowRunCreateForm.revenir_au_formulaire_8a2fd8")}{" "}
                </Button>
              ) : null}
            </div>
            <TechnicalDetails
              title={t("ui.components.WorkflowRunCreateForm.reference_de_l_execution_9df299")}
              entries={[{ label: "Identifiant", value: target.runId, copyable: true }]}
            />
          </div>
        ) : null}
        {target !== null && read.state === "ready" ? (
          <section className="workflow-run-detail" aria-labelledby={id}>
            <h3 id={id}>{t("ui.components.WorkflowRunCreateForm.execution_creee_3e802d")}</h3>
            {target.published ? (
              <p>
                {target.published.label}{" "}
                {t("ui.components.WorkflowRunCreateForm.pret_a_consulter_a639dc")}
              </p>
            ) : null}
            {target.automation ? (
              <p>
                {t("ui.components.WorkflowRunCreateForm.revision_csv_conservee_dc0fb8")}{" "}
                <code>{target.automation.dataRevisionRef}</code>
              </p>
            ) : null}
            <div className="workflow-run-create-actions">
              <Button
                className="control-button control-button-primary"
                onPress={() => {
                  onConsult(target.runId);
                }}
                data-testid="workflow-run-create-form-btn-consulter-l-execution-creee"
              >
                {t("ui.components.WorkflowRunCreateForm.consulter_l_execution_creee_3528ad")}{" "}
              </Button>
              <Button
                className="control-button"
                onPress={() => {
                  setDraftKey((value) => value + 1);
                  summary.current?.focus();
                  recordSubmission(null);
                }}
                data-testid="workflow-run-create-form-btn-preparer-une-autre-execution"
              >
                {t("ui.components.WorkflowRunCreateForm.preparer_une_autre_execution_997794")}{" "}
              </Button>
            </div>
            <TechnicalDetails
              title={t("ui.components.WorkflowRunCreateForm.informations_techniques_de_l_7dfce0")}
              entries={[
                { label: "Identifiant", value: target.runId, copyable: true },
                { label: "Version engagée", value: read.data },
              ]}
            />
          </section>
        ) : null}
      </div>
      <WorkflowRunPreparationFields
        key={`${projectId}/${String(draftKey)}`}
        projectId={projectId}
        transport={transport}
        enabled={open && canSubmit}
        submit={(preparation) => {
          void prepare(preparation);
        }}
        automationSource={automationSource}
        onOpenMissions={onOpenMissions}
        onPublishWorkflow={onPublishWorkflow}
      />
    </details>
  );
}
