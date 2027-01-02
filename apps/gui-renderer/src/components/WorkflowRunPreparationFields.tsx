// SPDX-License-Identifier: Apache-2.0

import { type SubmitEvent, useCallback, useMemo, useState } from "react";
import { Button } from "react-aria-components";
import { list, number, record, text } from "../ipc/projections";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiQueryInput, OperationName, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { UUID_PATTERN } from "../ipc/uuid";
import { SmartField, type SmartFieldOption } from "./SmartField";
import { PublishedWorkflowGraph } from "./workflows/PublishedWorkflowGraph";
import { workflowLabel, workflowStateLabel } from "./workflows/workflowGraphModel";
import { t, useI18n } from "../i18n";

const DIGEST_PATTERN = "sha256:[0-9a-f]{64}";
const DIGEST = new RegExp(`^${DIGEST_PATTERN}$`, "u");
const UUID = new RegExp(`^${UUID_PATTERN}$`, "u");
const MAX_VERSION = 4_294_967_295;
const PAGE_SIZE = 100;
const TERMINAL_STATES = ["succeeded", "failed", "cancelled"];

export type AutomationRunSource = {
  id: string;
  version: number;
  digest: string;
  mode: "replay" | "supervised";
  dataRevisionRef: string;
  workflowVersionId: string;
  workflowDigest: string;
  label: string;
};

export type Preparation = {
  workflowId: string;
  version: number;
  digest: string;
  missionId: string;
  scope: string;
  reason: string;
  predecessor: string;
  inputs?: Record<string, unknown>;
  published?: { id: string; label: string; missionRevision: number };
};

function escapeJsonPointerSegment(segment: string): string {
  return segment.replace(/~/gu, "~0").replace(/\//gu, "~1");
}

function findDuplicateJsonKeyPath(raw: string): string | null {
  let pos = 0;
  const len = raw.length;

  function skipWhitespace() {
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        pos += 1;
      } else {
        break;
      }
    }
  }

  function readString(): string {
    const start = pos;
    pos += 1; // opening quote
    while (pos < len) {
      const ch = raw.charAt(pos);
      if (ch === "\\") {
        pos += 2;
      } else if (ch === '"') {
        pos += 1;
        return JSON.parse(raw.slice(start, pos)) as string;
      } else {
        pos += 1;
      }
    }
    return "";
  }

  function scanValue(path: string): string | null {
    skipWhitespace();
    if (pos >= len) return null;
    const ch = raw.charAt(pos);
    if (ch === "{") {
      pos += 1;
      skipWhitespace();
      if (raw.charAt(pos) === "}") {
        pos += 1;
        return null;
      }
      const seen = new Set<string>();
      while (pos < len) {
        skipWhitespace();
        const key = readString();
        const childPath = `${path}/${escapeJsonPointerSegment(key)}`;
        if (seen.has(key)) {
          return childPath;
        }
        seen.add(key);
        skipWhitespace();
        if (raw.charAt(pos) === ":") pos += 1;
        const dup = scanValue(childPath);
        if (dup !== null) return dup;
        skipWhitespace();
        if (raw.charAt(pos) === ",") {
          pos += 1;
        } else if (raw.charAt(pos) === "}") {
          pos += 1;
          return null;
        } else {
          return null;
        }
      }
      return null;
    }
    if (ch === "[") {
      pos += 1;
      skipWhitespace();
      if (raw.charAt(pos) === "]") {
        pos += 1;
        return null;
      }
      let index = 0;
      while (pos < len) {
        const dup = scanValue(`${path}/${String(index)}`);
        if (dup !== null) return dup;
        index += 1;
        skipWhitespace();
        if (raw.charAt(pos) === ",") {
          pos += 1;
        } else if (raw.charAt(pos) === "]") {
          pos += 1;
          return null;
        } else {
          return null;
        }
      }
      return null;
    }
    if (ch === '"') {
      readString();
      return null;
    }
    while (pos < len) {
      const c = raw.charAt(pos);
      if (
        c === "," ||
        c === "}" ||
        c === "]" ||
        c === " " ||
        c === "\t" ||
        c === "\n" ||
        c === "\r"
      ) {
        break;
      }
      pos += 1;
    }
    return null;
  }

  return scanValue("");
}

function parseRunInputs(
  raw: string,
): { value: Record<string, unknown> | undefined } | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: undefined };
  try {
    const check = { unsafeNumber: false };
    const parsed: unknown = JSON.parse(trimmed, (_key: string, value: unknown) => {
      if (
        typeof value === "number" &&
        (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))
      ) {
        check.unsafeNumber = true;
      }
      return value;
    });
    if (check.unsafeNumber) {
      return {
        error: t("ui.components.WorkflowRunPreparationFields.nombre_json_non_representabl_890f8b"),
      };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {
        error: t("ui.components.WorkflowRunPreparationFields.les_donnees_d_entree_doivent_9d8be2"),
      };
    }
    const duplicatePath = findDuplicateJsonKeyPath(trimmed);
    if (duplicatePath !== null) {
      return {
        error: t("ui.components.WorkflowRunPreparationFields.cle_json_dupliquee", {
          p0: duplicatePath,
        }),
      };
    }
    return { value: parsed as Record<string, unknown> };
  } catch {
    return {
      error: t("ui.components.WorkflowRunPreparationFields.json_des_donnees_d_entree_in_2927b5"),
    };
  }
}

type Choice = SmartFieldOption & { value: string; label: string };
type Workflow = Choice & { workflowId: string; version: number; digest: string };
type Mission = Choice & { revision: number };
type CatalogRow<T> = (value: Record<string, unknown>, index: number) => T | null;

const referenceFields = [
  {
    name: "workflow",
    get label() {
      return t("ui.components.WorkflowRunPreparationFields.identifiant_du_workflow_89ad30");
    },
  },
  {
    name: "version",
    get label() {
      return t("ui.components.WorkflowRunPreparationFields.numero_de_version_43a293");
    },
  },
  {
    name: "definition",
    get label() {
      return t("ui.components.WorkflowRunPanel.empreinte_de_la_definition_261276");
    },
    pattern: DIGEST_PATTERN,
  },
  {
    name: "mission",
    get label() {
      return t("ui.components.WorkflowRunPreparationFields.identifiant_de_la_mission_26de9d");
    },
    pattern: UUID_PATTERN,
  },
  {
    name: "scope",
    get label() {
      return t("ui.components.WorkflowRunPreparationFields.empreinte_du_manifeste_de_po_52b65f");
    },
    pattern: DIGEST_PATTERN,
  },
  {
    name: "predecessor",
    get label() {
      return t("ui.components.WorkflowRunPreparationFields.execution_precedente_faculta_da52fd");
    },
    pattern: UUID_PATTERN,
    optional: true,
  },
];

function workflowRow(item: Record<string, unknown>): Workflow | null {
  if (item.status !== "published") return null;
  const workflowId = text(item.workflow_id);
  const version = number(item.version);
  const digest = text(item.digest);
  const name = UUID.test(workflowId)
    ? t("ui.components.WorkflowRunPreparationFields.workflow_publie_dda47c")
    : workflowLabel(workflowId);
  if (!DIGEST.test(digest) || version < 1 || version > MAX_VERSION) return null;
  return {
    value: text(item.workflow_version_id),
    label: `${name} · v${String(version)}`,
    keywords: [workflowId, text(item.workflow_version_id)],
    workflowId,
    version,
    digest,
  };
}

function missionRow(item: Record<string, unknown>, projectId: string): Mission | null {
  if (
    item.project_id !== projectId ||
    item.owner_kind !== "user" ||
    (item.state !== "active" && item.state !== "ready")
  )
    return null;
  const value = text(item.mission_id);
  const title = text(item.title);
  return {
    value,
    label: UUID.test(title) ? "Mission du projet" : title,
    keywords: [value],
    description: `${item.state === "active" ? "Mission active" : "Mission prête"} · ${value.slice(-8)}`,
    revision: number(item.revision),
  };
}

function disambiguate<T extends Choice>(choices: readonly T[]): T[] {
  const count = new Map<string, number>();
  for (const { label } of choices) count.set(label, (count.get(label) ?? 0) + 1);
  return choices.map((choice, index) =>
    (count.get(choice.label) ?? 0) > 1
      ? { ...choice, label: `${choice.label} · ${String(index + 1)}` }
      : choice,
  );
}

function useCatalog<T extends Choice>({
  operation,
  transport,
  projectId,
  enabled,
  readRow,
  visibility,
  verifyProject,
}: {
  operation: OperationName;
  transport: TransportAdapter;
  projectId: string;
  enabled: boolean;
  automationSource?: AutomationRunSource | undefined;
  readRow: CatalogRow<T>;
  visibility?: "published";
  verifyProject?: boolean;
}) {
  const [cursors, setCursors] = useState<readonly string[]>([]);
  const [attempt, setAttempt] = useState(0);
  const cursor = cursors.at(-1) ?? null;
  const request = useMemo<GuiQueryInput | null>(
    () =>
      enabled
        ? {
            project_id: projectId,
            payload: {
              page_size: PAGE_SIZE,
              ...(visibility ? { visibility } : {}),
              ...(cursor ? { opaque_cursor: cursor } : {}),
            },
          }
        : null,
    [enabled, projectId, visibility, cursor],
  );
  const decode = useCallback(
    (value: unknown) => {
      const page = record(value);
      if (verifyProject && page.project_id !== projectId)
        throw new Error(
          t("ui.components.WorkflowRunPreparationFields.catalogue_hors_projet_fec57d"),
        );
      const options = list(page.items).flatMap((raw, index) => {
        const row = readRow(record(raw), index);
        return row === null ? [] : [row];
      });
      return { options, next: typeof page.next_cursor === "string" ? page.next_cursor : null };
    },
    [projectId, readRow, verifyProject],
  );
  const read = useIpcRead(transport, operation, request, decode, attempt);
  const page = read.state === "ready" ? read.data : null;
  const next = page?.next;
  return {
    state: read.state,
    options: page?.options ?? [],
    complete: cursor === null && page !== null && page.next === null,
    previousPage:
      cursor === null
        ? null
        : () => {
            setCursors(cursors.slice(0, -1));
          },
    nextPage: next
      ? () => {
          setCursors([...cursors, next]);
        }
      : null,
    retry: () => {
      setAttempt((value) => value + 1);
    },
  };
}

function CatalogControls({
  state,
  previousPage,
  nextPage,
  retry,
  label,
}: {
  state: "loading" | "ready" | "error";
  previousPage: (() => void) | null;
  nextPage: (() => void) | null;
  retry: () => void;
  label: string;
}) {
  useI18n();
  return (
    <>
      {state === "loading" ? (
        <p
          className="space-muted"
          role="status"
          data-testid="workflow-run-preparation-fields-alert-recherche"
        >
          {t("ui.components.WorkflowRunPreparationFields.recherche_91f340")} {label}…
        </p>
      ) : null}
      {state === "error" ? (
        <p
          className="space-empty-note"
          role="alert"
          data-testid="workflow-run-preparation-fields-alert-lecture-impossible"
        >
          {t("ui.components.WorkflowRunPreparationFields.lecture_impossible_a48765")} {label}.
        </p>
      ) : null}
      {state === "error" || previousPage || nextPage ? (
        <div className="space-actions">
          {state === "error" ? (
            <Button
              className="control-button"
              onPress={retry}
              data-testid="workflow-run-preparation-fields-btn-relire"
            >
              {t("ui.components.WorkflowRunPreparationFields.relire_40676d")} {label}
            </Button>
          ) : null}
          {previousPage ? (
            <Button
              className="control-button"
              onPress={previousPage}
              data-testid="workflow-run-preparation-fields-btn-page-precedente"
            >
              {t("ui.components.WorkflowRunPreparationFields.page_precedente_1a8273")} {label}
            </Button>
          ) : null}
          {nextPage ? (
            <Button
              className="control-button"
              onPress={nextPage}
              data-testid="workflow-run-preparation-fields-btn-page-suivante"
            >
              {t("ui.components.WorkflowRunPreparationFields.page_suivante_a0a564")} {label}
            </Button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function withSelection<T extends Choice>(options: readonly T[], selection: T | null): T[] {
  return disambiguate(
    selection && !options.some((row) => row.value === selection.value)
      ? [selection, ...options]
      : options,
  );
}

function useMissionScope(transport: TransportAdapter, projectId: string, mission: Mission | null) {
  const [attempt, setAttempt] = useState(0);
  const request = useMemo<GuiQueryInput | null>(
    () =>
      mission
        ? {
            project_id: projectId,
            payload: { aggregate_id: mission.value, event_type: "MissionAssigned", page_size: 5 },
          }
        : null,
    [projectId, mission],
  );
  const decode = useCallback(
    (value: unknown) => {
      // The daemon records the exact retained scope on a scoped assignment.
      // Match the present mission revision, since an older reference cannot prepare a new run.
      const assignment = list(record(value).items)
        .map(record)
        .find(
          (event) =>
            event.event_type === "MissionAssigned" &&
            event.project_id === projectId &&
            event.aggregate_id === mission?.value &&
            event.aggregate_revision === mission?.revision,
        );
      if (!assignment) return null;
      const scope = record(assignment.payload).scope_ref;
      return typeof scope === "string" && DIGEST.test(scope) ? scope : null;
    },
    [projectId, mission],
  );
  const read = useIpcRead(transport, "SearchEvents", request, decode, attempt);
  return {
    read,
    retry: () => {
      setAttempt((value) => value + 1);
    },
  };
}

function ExpertFields({
  values,
  onFieldChange,
  reason,
  onReasonChange,
  inputsDraft,
  onInputsChange,
  readOnly,
  submit,
}: {
  values: Readonly<Record<string, string>>;
  onFieldChange: (name: string, value: string) => void;
  reason: string;
  onReasonChange: (value: string) => void;
  inputsDraft: string;
  onInputsChange: (text: string) => void;
  readOnly: boolean;
  submit: (preparation: Preparation) => void;
}) {
  useI18n();
  function prepare(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (readOnly) return;
    const inputs = parseRunInputs(inputsDraft);
    if ("error" in inputs) return;
    const field = (name: string) => (values[name] ?? "").trim();
    submit({
      workflowId: field("workflow"),
      version: Number(field("version")),
      digest: field("definition"),
      missionId: field("mission").toLowerCase(),
      scope: field("scope"),
      reason: reason.trim(),
      predecessor: field("predecessor").toLowerCase(),
      ...(inputs.value ? { inputs: inputs.value } : {}),
    });
  }

  const parsed = parseRunInputs(inputsDraft);
  return (
    <form onSubmit={prepare} data-testid="workflow-run-preparation-fields-form-item-l386">
      <fieldset className="workflow-run-form workflow-run-create-fields" disabled={readOnly}>
        <legend>
          {t("ui.components.WorkflowRunPreparationFields.references_de_l_execution_a6a651")}
        </legend>
        {referenceFields.map(({ name, label, pattern, optional }) => (
          <label className="workflow-run-field" key={name}>
            {label}
            <input
              className="control-input"
              name={name}
              value={values[name] ?? ""}
              onChange={(event) => {
                onFieldChange(name, event.currentTarget.value);
              }}
              {...(name === "version"
                ? { type: "number", min: 1, max: MAX_VERSION, step: 1 }
                : { pattern, autoComplete: "off", autoCapitalize: "none", spellCheck: false })}
              required={!optional}
              data-testid="workflow-run-preparation-fields-input-item-l394"
            />
          </label>
        ))}
        <label className="workflow-run-field">
          {t("ui.components.WorkflowRunPreparationFields.motif_de_selection_cbdddb")}{" "}
          <textarea
            className="control-input"
            name="reason"
            rows={2}
            required
            value={reason}
            onChange={(event) => {
              onReasonChange(event.currentTarget.value);
            }}
            data-testid="workflow-run-preparation-fields-input-reason"
          />
        </label>
        <label className="workflow-run-field">
          {t("ui.components.WorkflowRunPreparationFields.donnees_d_entree_json_39f6c4")}{" "}
          <textarea
            className="control-input"
            value={inputsDraft}
            onChange={(event) => {
              onInputsChange(event.currentTarget.value);
            }}
            data-testid="workflow-run-preparation-fields-input-donnees-d-entree-json"
          />
        </label>
        {"error" in parsed ? (
          <p role="alert" data-testid="workflow-run-preparation-fields-alert-item-l431">
            {parsed.error}
          </p>
        ) : null}
        <Button
          className="control-button control-button-primary"
          type="submit"
          isDisabled={readOnly || "error" in parsed}
          data-testid="workflow-run-preparation-fields-btn-preparer-l-execution"
        >
          {t("ui.components.WorkflowRunPreparationFields.preparer_l_execution_cbf565")}{" "}
        </Button>
      </fieldset>
    </form>
  );
}

export function WorkflowRunPreparationFields({
  projectId,
  transport,
  enabled,
  submit,
  onPublishWorkflow,
  onOpenMissions,
  automationSource,
}: {
  projectId: string;
  transport: TransportAdapter;
  enabled: boolean;
  automationSource?: AutomationRunSource | undefined;
  submit: (preparation: Preparation) => void;
  onPublishWorkflow?: (() => void) | undefined;
  onOpenMissions?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const { remoteSession } = useRuntimeContext();
  const readOnlySession = remoteSession?.read_only === true;
  const [expert, setExpert] = useState(false);
  const [selectedWorkflow, setSelectedWorkflow] = useState<Workflow | null>(null);
  const [selectedMission, setSelectedMission] = useState<Mission | null>(null);
  const [reasonDraft, setReasonDraft] = useState<string | null>(null);
  const [predecessor, setPredecessor] = useState<{ run: Choice; mission: string } | null>(null);
  const [choosePredecessor, setChoosePredecessor] = useState(false);
  const [showInputs, setShowInputs] = useState(false);
  const [inputsDraft, setInputsDraft] = useState("");
  const [showGraph, setShowGraph] = useState(false);
  const [expertValues, setExpertValues] = useState<Record<string, string>>({});
  const [expertEditedFields, setExpertEditedFields] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const active = enabled && !expert;
  const readMission = useCallback(
    (item: Record<string, unknown>) => missionRow(item, projectId),
    [projectId],
  );
  const workflows = useCatalog({
    operation: "ListWorkflows",
    transport,
    projectId,
    enabled: active && !automationSource,
    readRow: workflowRow,
    visibility: "published",
  });
  const missions = useCatalog({
    operation: "ListMissions",
    transport,
    projectId,
    enabled: active,
    readRow: readMission,
  });
  const workflow = automationSource
    ? {
        value: automationSource.workflowVersionId,
        workflowId: automationSource.id,
        version: automationSource.version,
        digest: automationSource.workflowDigest,
        label: automationSource.label,
      }
    : (selectedWorkflow ??
      (workflows.complete && workflows.options.length === 1
        ? (workflows.options[0] ?? null)
        : null));
  const mission =
    selectedMission ??
    (missions.complete && missions.options.length === 1 ? (missions.options[0] ?? null) : null);
  const { read: scopeRead, retry: retryScope } = useMissionScope(
    transport,
    projectId,
    active ? mission : null,
  );
  const scope = scopeRead.state === "ready" ? scopeRead.data : null;
  const workflowLabelsByVersion = useMemo(
    () => new Map(workflows.options.map((entry) => [entry.value, entry.label])),
    [workflows.options],
  );
  const readRun = useCallback(
    (item: Record<string, unknown>): Choice | null => {
      if (item.mission_id !== mission?.value || !TERMINAL_STATES.includes(text(item.state)))
        return null;
      const runId = text(item.run_id);
      const versionId =
        typeof item.workflow_version_id === "string" ? item.workflow_version_id : "";
      const stateLabel = workflowStateLabel(text(item.state));
      const shortRef = runId.slice(-8);
      const wfName = versionId
        ? (workflowLabelsByVersion.get(versionId) ??
          (UUID.test(versionId)
            ? t("ui.components.WorkflowRunPanel.execution_9b1e0b")
            : workflowLabel(versionId)))
        : t("ui.components.WorkflowRunPanel.execution_9b1e0b");
      return {
        value: runId,
        label: `${wfName} · ${stateLabel} · #${shortRef}`,
        description: t("ui.components.WorkflowRunPreparationFields.reference_p0_428264", {
          p0: runId,
        }),
        keywords: [runId, shortRef, ...(versionId ? [versionId] : []), wfName, stateLabel],
      };
    },
    [mission?.value, workflowLabelsByVersion, t],
  );
  const runs = useCatalog({
    operation: "ListRuns",
    transport,
    projectId,
    enabled: active && choosePredecessor && mission !== null,
    readRow: readRun,
    verifyProject: true,
  });
  const linkedRun = predecessor?.mission === mission?.value ? (predecessor?.run ?? null) : null;
  const reason =
    reasonDraft ??
    (workflow && mission
      ? t("ui.components.WorkflowRunPreparationFields.executer_p0_pour_p1_3c7a71", {
          p0: workflow.label,
          p1: mission.label,
        })
      : "");
  const ready = workflow !== null && mission !== null && scope !== null;
  const catalogsReady =
    (Boolean(automationSource) || workflows.state === "ready") && missions.state === "ready";

  const parsedInputs = useMemo(() => parseRunInputs(inputsDraft), [inputsDraft]);
  const inputsError = "error" in parsedInputs ? parsedInputs.error : null;

  function prepare(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      readOnlySession ||
      !active ||
      !ready ||
      !catalogsReady ||
      !reason.trim() ||
      "error" in parsedInputs
    )
      return;
    submit({
      workflowId: workflow.workflowId,
      version: workflow.version,
      digest: workflow.digest,
      missionId: mission.value,
      scope,
      reason: reason.trim(),
      predecessor: linkedRun?.value ?? "",
      ...(parsedInputs.value ? { inputs: parsedInputs.value } : {}),
      published: { id: workflow.value, label: workflow.label, missionRevision: mission.revision },
    });
  }

  const hasPreservedExpertDraft = !expert && expertEditedFields.size > 0;

  return (
    <div className="workflow-run-preparation" hidden={!enabled}>
      {expert ? (
        <ExpertFields
          key={projectId}
          values={expertValues}
          onFieldChange={(name, nextValue) => {
            setExpertValues((prev) => ({ ...prev, [name]: nextValue }));
            setExpertEditedFields((prev) => {
              const next = new Set(prev);
              next.add(name);
              return next;
            });
          }}
          reason={reasonDraft ?? expertValues.reason ?? ""}
          onReasonChange={setReasonDraft}
          inputsDraft={inputsDraft}
          onInputsChange={setInputsDraft}
          readOnly={readOnlySession}
          submit={submit}
        />
      ) : (
        <form
          className="space-form-stack"
          onSubmit={prepare}
          data-testid="workflow-run-preparation-fields-form-des-references-saisies-en-mo"
        >
          {hasPreservedExpertDraft ? (
            <p
              className="space-muted"
              role="status"
              data-testid="workflow-run-preparation-fields-alert-des-references-saisies-en-mo"
            >
              {t(
                "ui.components.WorkflowRunPreparationFields.des_references_saisies_en_mo_a21e75",
              )}{" "}
            </p>
          ) : null}
          {!selectedWorkflow && !selectedMission && workflow && mission ? (
            <p className="space-receipt-card" role="status" data-testid="workflow-auto-bound-badge">
              {t("m321.workflows.autoBoundSummary", {
                workflow: workflow.label,
                mission: mission.label,
              })}
            </p>
          ) : null}
          <div className="space-form-grid">
            <div className="space-form-stack">
              {automationSource ? (
                <p>
                  <strong>{automationSource.label}</strong>
                  <br />
                  {t(
                    "ui.components.WorkflowRunPreparationFields.donnees_corrigees_epinglees__da3d8e",
                  )}{" "}
                </p>
              ) : (
                <>
                  <SmartField
                    label={t("ui.components.WorkflowRunPreparationFields.version_publiee_c8fa1e")}
                    placeholder={t(
                      "ui.components.WorkflowRunPreparationFields.rechercher_un_workflow_40a73c",
                    )}
                    options={withSelection(workflows.options, workflow)}
                    value={workflow?.value ?? ""}
                    onValueChange={(value) => {
                      setSelectedWorkflow(
                        withSelection(workflows.options, workflow).find(
                          (item) => item.value === value,
                        ) ?? null,
                      );
                    }}
                    loading={workflows.state === "loading"}
                    required
                    testId="workflow-run-preparation-fields-field-version-publiee"
                  />
                  <CatalogControls
                    {...workflows}
                    label={t("ui.components.WorkflowRunPreparationFields.versions_publiees_5d065d")}
                  />
                  {workflows.complete && workflows.options.length === 0 ? (
                    <div>
                      <p
                        className="space-empty-note"
                        data-testid="workflow-run-preparation-fields-view-publiez-une-version-du-workf"
                      >
                        {t(
                          "ui.components.WorkflowRunPreparationFields.publiez_une_version_du_workf_8e54ab",
                        )}{" "}
                      </p>
                      {onPublishWorkflow ? (
                        <Button
                          className="control-button"
                          onPress={onPublishWorkflow}
                          data-testid="workflow-run-preparation-fields-btn-ouvrir-les-brouillons"
                        >
                          {t(
                            "ui.components.WorkflowRunPreparationFields.ouvrir_les_brouillons_24b3d4",
                          )}{" "}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </>
              )}
            </div>
            <div className="space-form-stack">
              <SmartField
                label="Mission"
                placeholder={t(
                  "ui.components.WorkflowRunPreparationFields.rechercher_une_mission_du_pr_87a570",
                )}
                options={withSelection(missions.options, mission)}
                value={mission?.value ?? ""}
                onValueChange={(value) => {
                  setSelectedMission(
                    withSelection(missions.options, mission).find((item) => item.value === value) ??
                      null,
                  );
                  setPredecessor(null);
                  setChoosePredecessor(false);
                }}
                loading={missions.state === "loading"}
                required
                testId="workflow-run-preparation-fields-field-mission"
              />
              <CatalogControls {...missions} label="missions" />
            </div>
          </div>
          {missions.complete && missions.options.length === 0 ? (
            <p
              className="space-empty-note"
              data-testid="workflow-run-preparation-fields-view-affectez-une-mission-avec-un"
            >
              {t(
                "ui.components.WorkflowRunPreparationFields.affectez_une_mission_avec_un_506a08",
              )}{" "}
            </p>
          ) : null}
          {mission ? (
            <div className="workflow-run-preparation-scope">
              {scopeRead.state === "loading" ? (
                <p
                  role="status"
                  data-testid="workflow-run-preparation-fields-alert-lecture-du-perimetre-de-la-m"
                >
                  {t(
                    "ui.components.WorkflowRunPreparationFields.lecture_du_perimetre_de_la_m_48c47b",
                  )}
                </p>
              ) : null}
              {scopeRead.state === "error" ? (
                <div>
                  <p
                    role="alert"
                    data-testid="workflow-run-preparation-fields-alert-le-perimetre-de-la-mission-e"
                  >
                    {t(
                      "ui.components.WorkflowRunPreparationFields.le_perimetre_de_la_mission_e_64f211",
                    )}
                  </p>
                  <Button
                    className="control-button"
                    onPress={retryScope}
                    data-testid="workflow-run-preparation-fields-btn-relire-le-perimetre"
                  >
                    {t(
                      "ui.components.WorkflowRunPreparationFields.relire_le_perimetre_607ebb",
                    )}{" "}
                  </Button>
                </div>
              ) : null}
              {scopeRead.state === "ready" && scope === null ? (
                <p
                  className="space-empty-note"
                  data-testid="workflow-run-preparation-fields-view-affectez-une-mission-avec-un-2"
                >
                  {t(
                    "ui.components.WorkflowRunPreparationFields.affectez_une_mission_avec_un_87ee7e",
                  )}{" "}
                </p>
              ) : null}
              {scope !== null ? (
                <p role="status" data-testid="workflow-run-preparation-fields-alert-item-l748">
                  <strong>
                    {t(
                      "ui.components.WorkflowRunPreparationFields.perimetre_de_la_mission_repr_1df0b6",
                    )}
                  </strong>
                  <span className="space-muted">
                    {" "}
                    {t("ui.components.WorkflowRunPreparationFields.revision_959a23")}{" "}
                    {mission.revision}
                  </span>
                </p>
              ) : null}
            </div>
          ) : null}
          {onOpenMissions &&
          ((missions.complete && missions.options.length === 0) ||
            (mission !== null && scopeRead.state === "ready" && scope === null)) ? (
            <div>
              <Button
                className="control-button"
                onPress={onOpenMissions}
                data-testid="workflow-run-preparation-fields-btn-ouvrir-les-missions"
              >
                {t("ui.components.WorkflowRunPreparationFields.ouvrir_les_missions_56212b")}{" "}
              </Button>
            </div>
          ) : null}
          <label className="workflow-run-field">
            {t("ui.components.WorkflowRunPreparationFields.motif_de_selection_cbdddb")}{" "}
            <textarea
              className="control-input"
              rows={2}
              value={reason}
              onChange={(event) => {
                setReasonDraft(event.target.value);
              }}
              required
              data-testid="workflow-run-preparation-fields-input-motif-de-selection"
            />
          </label>
          {workflow ? (
            <details
              className="ovpt-disclosure"
              onToggle={(event) => {
                setShowGraph(event.currentTarget.open);
              }}
            >
              <summary data-testid="workflow-run-preparation-fields-disclosure-voir-les-etapes-et-leurs-ent">
                {t(
                  "ui.components.WorkflowRunPreparationFields.voir_les_etapes_et_leurs_ent_abfba3",
                )}
              </summary>
              {showGraph ? (
                <PublishedWorkflowGraph
                  transport={transport}
                  projectId={projectId}
                  versionId={workflow.value}
                  digest={workflow.digest}
                />
              ) : null}
            </details>
          ) : null}
          {mission && scope ? (
            <details
              key={mission.value}
              className="ovpt-disclosure"
              onToggle={(event) => {
                setChoosePredecessor(event.currentTarget.open);
              }}
            >
              <summary data-testid="workflow-run-preparation-fields-disclosure-execution-precedente-p0">
                {linkedRun
                  ? t("ui.components.WorkflowRunPreparationFields.execution_precedente_p0_2a9113", {
                      p0: linkedRun.label,
                    })
                  : t(
                      "ui.components.WorkflowRunPreparationFields.execution_precedente_faculta_da52fd",
                    )}
              </summary>
              {choosePredecessor ? (
                <>
                  <SmartField
                    label={t(
                      "ui.components.WorkflowRunPreparationFields.execution_precedente_f751b5",
                    )}
                    options={withSelection(runs.options, linkedRun)}
                    value={linkedRun?.value ?? ""}
                    onValueChange={(value) => {
                      const option = withSelection(runs.options, linkedRun).find(
                        (row) => row.value === value,
                      );
                      setPredecessor(option ? { run: option, mission: mission.value } : null);
                    }}
                    loading={runs.state === "loading"}
                    emptyMessage={t(
                      "ui.components.WorkflowRunPreparationFields.aucune_execution_terminee_su_ead1ea",
                    )}
                    clearable
                    testId="workflow-run-preparation-fields-field-execution-precedente"
                  />
                  <CatalogControls
                    {...runs}
                    label={t(
                      "ui.components.WorkflowRunPreparationFields.executions_precedentes_edfacf",
                    )}
                  />
                </>
              ) : null}
            </details>
          ) : null}
          {!automationSource ? (
            <details
              className="ovpt-disclosure"
              data-testid="workflow-run-inputs-disclosure"
              open={showInputs}
              onToggle={(event) => {
                setShowInputs(event.currentTarget.open);
              }}
            >
              <summary data-testid="workflow-run-preparation-fields-disclosure-donnees-d-entree-facultatif">
                {t("ui.components.WorkflowRunPreparationFields.donnees_d_entree_facultatif_354a34")}
              </summary>
              <label className="workflow-run-field">
                {t("ui.components.WorkflowRunPreparationFields.donnees_d_entree_json_39f6c4")}{" "}
                <textarea
                  className="control-input"
                  data-testid="workflow-run-inputs-json"
                  rows={3}
                  spellCheck={false}
                  placeholder='{"items": ["lot-1", "lot-2"]}'
                  value={inputsDraft}
                  onChange={(event) => {
                    setInputsDraft(event.currentTarget.value);
                  }}
                />
              </label>
              {inputsError ? (
                <p role="alert" data-testid="workflow-run-preparation-fields-alert-item-l879">
                  {inputsError}
                </p>
              ) : null}
            </details>
          ) : null}
          {inputsError && !showInputs ? (
            <p
              className="space-error-box"
              role="alert"
              data-testid="workflow-run-preparation-fields-alert-item-l883"
            >
              {inputsError}
            </p>
          ) : null}
          {!ready || !catalogsReady || !reason.trim() ? (
            <p className="space-muted">
              {!catalogsReady
                ? t(
                    "ui.components.WorkflowRunPreparationFields.chargement_des_workflows_et__997abf",
                  )
                : !ready
                  ? t(
                      "ui.components.WorkflowRunPreparationFields.selectionnez_une_version_pub_d764dd",
                    )
                  : t(
                      "ui.components.WorkflowRunPreparationFields.renseignez_le_motif_de_selec_b53db2",
                    )}
            </p>
          ) : null}
          <div className="space-actions">
            <Button
              className="control-button control-button-primary"
              type="submit"
              isDisabled={
                readOnlySession ||
                !ready ||
                !catalogsReady ||
                !reason.trim() ||
                inputsError !== null
              }
              data-testid="workflow-run-preparation-fields-btn-preparer-l-execution-2"
            >
              {t("ui.components.WorkflowRunPreparationFields.preparer_l_execution_cbf565")}{" "}
            </Button>
          </div>
        </form>
      )}
      {!automationSource ? (
        <Button
          className="control-button"
          onPress={() => {
            if (!expert) {
              const canSyncWorkflow =
                Boolean(automationSource) || workflow !== null || workflows.state === "ready";
              const canSyncMission = mission !== null || missions.state === "ready";
              const canSyncScope =
                scope !== null ||
                (canSyncMission && (mission === null || scopeRead.state === "ready"));
              const canSyncPredecessor =
                linkedRun !== null ||
                (canSyncMission &&
                  (mission === null || !choosePredecessor || runs.state === "ready"));
              const canSyncReason = reasonDraft !== null || (canSyncWorkflow && canSyncMission);

              setExpertValues((prev) => {
                const merged: Record<string, string> = { ...prev };
                if (canSyncWorkflow) {
                  merged.workflow = workflow?.workflowId ?? "";
                  merged.version = workflow ? String(workflow.version) : "";
                  merged.definition = workflow?.digest ?? "";
                }
                if (canSyncMission) {
                  merged.mission = mission?.value ?? "";
                }
                if (canSyncScope) {
                  merged.scope = scope ?? "";
                }
                if (canSyncPredecessor) {
                  merged.predecessor = linkedRun?.value ?? "";
                }
                if (canSyncReason) {
                  merged.reason = reason;
                }
                for (const key of expertEditedFields) {
                  if (Object.hasOwn(prev, key)) {
                    merged[key] = prev[key] ?? "";
                  }
                }
                return merged;
              });
            }
            setExpert((value) => !value);
          }}
          data-testid="workflow-run-preparation-fields-btn-retour-a-la-preparation-guid"
        >
          {expert
            ? t("ui.components.WorkflowRunPreparationFields.retour_a_la_preparation_guid_914715")
            : t("ui.components.WorkflowRunPreparationFields.mode_avance_f0a7a0")}
        </Button>
      ) : null}
    </div>
  );
}
