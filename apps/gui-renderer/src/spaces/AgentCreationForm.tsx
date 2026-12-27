// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo, useState } from "react";
import { Button } from "react-aria-components";
import { SmartField } from "../components/SmartField";
import type { MissionRow } from "../components/hierarchyData";
import { decodeSearchEventsPage } from "../ipc/connectedProjections";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { newUuid } from "../ipc/uuid";
import {
  asRecord,
  decodeRecordList,
  formatEnumLabel,
  isValidUuid,
  readOptionalNumber,
  readOptionalString,
  readString,
  useSpaceCommand,
} from "./shared";
import { isOrchestrationCommandLocked } from "./useOrchestrationCommand";

type TaskOptionItem = {
  id: string;
  missionId: string;
  title: string;
  scopeSummary: string | null;
  state: string;
  revision: number | null;
};

type MissionTaskEventsPage = {
  tasks: TaskOptionItem[];
  nextCursor: string | null;
};

function decodeTaskOptions(value: unknown): TaskOptionItem[] {
  return decodeRecordList(value, ["tasks", "pending_tasks"]).flatMap((record) => {
    const id = readOptionalString(record, "task_id");
    const missionId = readOptionalString(record, "mission_id");
    return id && missionId
      ? [
          {
            id,
            missionId,
            title: readString(record, "title", "Tâche"),
            scopeSummary: readOptionalString(record, "scope_id"),
            state: readString(record, "state", "unknown"),
            revision: readOptionalNumber(record, "revision"),
          },
        ]
      : [];
  });
}

function decodeMissionTaskEventsPage(value: unknown): MissionTaskEventsPage {
  const page = decodeSearchEventsPage(value);
  const byId = new Map<string, TaskOptionItem>();
  for (const { envelope } of page.items) {
    const payload = asRecord(envelope.payload);
    const taskId = readOptionalString(payload, "task_id");
    if (!taskId || !isValidUuid(taskId)) continue;
    const missionId =
      readOptionalString(payload, "mission_id") ??
      (isValidUuid(envelope.aggregate_id) && envelope.aggregate_id !== taskId
        ? envelope.aggregate_id
        : null);
    if (!missionId) continue;
    const contract =
      readOptionalString(payload, "title") ??
      readOptionalString(payload, "contract_version_id") ??
      readOptionalString(payload, "definition_node_id") ??
      "Tâche";
    const scopeId = readOptionalString(payload, "scope_id");
    const state = readString(payload, "state", "ready");
    const revision =
      readOptionalNumber(payload, "task_revision") ??
      readOptionalNumber(payload, "revision") ??
      (envelope.aggregate_id === taskId ? envelope.aggregate_revision : null);
    const existing = byId.get(taskId);
    if (!existing) {
      byId.set(taskId, {
        id: taskId,
        missionId,
        title: scopeId ? `${contract} (${scopeId})` : contract,
        scopeSummary: scopeId,
        state,
        revision,
      });
    } else if (existing.revision === null && revision !== null) {
      byId.set(taskId, { ...existing, revision });
    }
  }
  return { tasks: [...byId.values()], nextCursor: page.nextCursor };
}

function formatTaskOption(item: TaskOptionItem): {
  label: string;
  description: string;
  keywords: string[];
} {
  const rawTitle = item.title.trim();
  const parenMatch = /^(.+?)\s*\(([^)]+)\)$/.exec(rawTitle);
  let baseLabel: string;
  let scopePart: string | null = item.scopeSummary;

  if (parenMatch) {
    const contractRaw = parenMatch[1]?.trim() ?? "";
    scopePart = parenMatch[2]?.trim() || scopePart;
    baseLabel =
      !contractRaw || isValidUuid(contractRaw)
        ? `Contrat ${contractRaw ? contractRaw.slice(0, 8) : item.id.slice(0, 8)}`
        : contractRaw;
  } else if (!rawTitle || isValidUuid(rawTitle) || rawTitle === "Tâche") {
    baseLabel = `Tâche ${item.id.slice(0, 8)}`;
  } else {
    baseLabel = rawTitle;
  }

  const scopeLabel = scopePart
    ? isValidUuid(scopePart)
      ? `Périmètre ${scopePart.slice(0, 8)}`
      : `Périmètre : ${scopePart}`
    : null;
  const description = [formatEnumLabel(item.state), scopeLabel]
    .filter((part): part is string => part !== null)
    .join(" · ");

  return {
    label: baseLabel,
    description,
    keywords: [item.id, rawTitle, ...(scopePart ? [scopePart] : [])],
  };
}

export function AgentCreationForm({
  transport,
  projectId,
  mission,
  command,
  attempt,
}: {
  transport: TransportAdapter;
  projectId: string | null;
  mission: MissionRow | null;
  command: ReturnType<typeof useSpaceCommand>;
  attempt: number;
}) {
  const [pickedTaskId, setPickedTaskId] = useState("");
  const [technicalTaskId, setTechnicalTaskId] = useState("");
  const [technicalRevision, setTechnicalRevision] = useState<string | null>(null);
  const [localRetry, setLocalRetry] = useState(0);
  const [revisionRetry, setRevisionRetry] = useState(0);
  const effectiveAttempt = attempt + localRetry;
  const missionId = mission?.id ?? null;
  const pageScopeKey = `${projectId ?? "none"}:${missionId ?? "none"}:${String(effectiveAttempt)}`;
  const [extraMissionTasks, setExtraMissionTasks] = useState<{
    key: string;
    tasks: TaskOptionItem[];
    nextCursor: string | null | undefined;
    loading: boolean;
    error: string | null;
  }>({ key: "", tasks: [], nextCursor: undefined, loading: false, error: null });

  const request = useMemo<GuiQueryInput | null>(
    () => (projectId ? { project_id: projectId, payload: {} } : null),
    [projectId],
  );
  const overview = useIpcRead(
    transport,
    "GetOverview",
    request,
    decodeTaskOptions,
    effectiveAttempt,
  );

  const missionTasksEventReq = useMemo<GuiQueryInput | null>(
    () =>
      projectId && missionId
        ? { project_id: projectId, payload: { query: missionId, page_size: 50 } }
        : null,
    [missionId, projectId],
  );
  const missionTaskEvents = useIpcRead(
    transport,
    "SearchEvents",
    missionTasksEventReq,
    decodeMissionTaskEventsPage,
    effectiveAttempt,
  );

  const activeExtra = extraMissionTasks.key === pageScopeKey ? extraMissionTasks : null;
  const missionTasksNextCursor =
    activeExtra && activeExtra.nextCursor !== undefined
      ? activeExtra.nextCursor
      : missionTaskEvents.state === "ready"
        ? missionTaskEvents.data.nextCursor
        : null;

  const loadMoreMissionTasks = useCallback(() => {
    if (!projectId || !missionId || !missionTasksNextCursor || activeExtra?.loading) return;
    const cursorToFetch = missionTasksNextCursor;
    setExtraMissionTasks((prev) => ({
      key: pageScopeKey,
      tasks: prev.key === pageScopeKey ? prev.tasks : [],
      nextCursor: prev.key === pageScopeKey ? prev.nextCursor : cursorToFetch,
      loading: true,
      error: null,
    }));
    void transport
      .executeQuery("SearchEvents", {
        project_id: projectId,
        payload: { query: missionId, page_size: 50, opaque_cursor: cursorToFetch },
      })
      .then(
        ({ result }) => {
          const decoded = decodeMissionTaskEventsPage(result);
          setExtraMissionTasks((prev) => ({
            key: pageScopeKey,
            tasks: [...(prev.key === pageScopeKey ? prev.tasks : []), ...decoded.tasks],
            nextCursor: decoded.nextCursor,
            loading: false,
            error: null,
          }));
        },
        () => {
          setExtraMissionTasks((prev) => ({
            key: pageScopeKey,
            tasks: prev.key === pageScopeKey ? prev.tasks : [],
            nextCursor: cursorToFetch,
            loading: false,
            error: "Impossible de charger les tâches suivantes de cette mission.",
          }));
        },
      );
  }, [activeExtra?.loading, missionId, missionTasksNextCursor, pageScopeKey, projectId, transport]);

  const tasks = useMemo(() => {
    const byId = new Map<string, TaskOptionItem>();
    const overviewTasks =
      overview.state === "ready"
        ? overview.data.filter((item) => item.missionId === missionId)
        : [];
    for (const item of overviewTasks) {
      byId.set(item.id, item);
    }
    const eventTasks = [
      ...(missionTaskEvents.state === "ready" ? missionTaskEvents.data.tasks : []),
      ...(activeExtra?.tasks ?? []),
    ].filter((item) => item.missionId === missionId);
    for (const item of eventTasks) {
      const existing = byId.get(item.id);
      if (!existing) {
        byId.set(item.id, item);
      } else if (existing.revision === null && item.revision !== null) {
        byId.set(item.id, { ...existing, revision: item.revision });
      }
    }
    return [...byId.values()];
  }, [activeExtra?.tasks, missionId, missionTaskEvents, overview]);

  const tasksLoading =
    overview.state === "loading" ||
    (missionTaskEvents.state === "loading" && tasks.length === 0) ||
    activeExtra?.loading === true;
  const tasksError =
    overview.state === "error" && (missionTaskEvents.state === "error" || !missionId);
  const overviewMayBeTruncated = overview.state === "ready" && overview.data.length >= 50;

  const task = tasks.find((item) => item.id === pickedTaskId) ?? null;
  const taskId = technicalTaskId.trim() || task?.id || "";
  const eventRequest = useMemo<GuiQueryInput | null>(
    () =>
      projectId && isValidUuid(taskId) && task?.revision == null
        ? { project_id: projectId, payload: { aggregate_id: taskId, page_size: 1 } }
        : null,
    [projectId, task?.revision, taskId],
  );
  const taskEvents = useIpcRead(
    transport,
    "SearchEvents",
    eventRequest,
    decodeSearchEventsPage,
    effectiveAttempt + revisionRetry,
  );
  const observedRevision =
    taskEvents.state === "ready"
      ? taskEvents.data.items.find(({ envelope }) => envelope.aggregate_id === taskId)?.envelope
          .aggregate_revision
      : undefined;
  const resolvedRevision = task?.revision ?? observedRevision;
  const taskRevision =
    technicalRevision !== null
      ? technicalRevision.trim() !== ""
        ? Number(technicalRevision)
        : undefined
      : resolvedRevision;
  const revisionInputValue =
    technicalRevision !== null
      ? technicalRevision
      : resolvedRevision !== undefined
        ? String(resolvedRevision)
        : "";
  const isResolvingRevision = Boolean(eventRequest && taskEvents.state === "loading");
  const revisionReadFailed = Boolean(eventRequest && taskEvents.state === "error");

  const canCreate = Boolean(
    projectId &&
    mission?.projectId === projectId &&
    isValidUuid(taskId) &&
    taskRevision !== undefined &&
    Number.isSafeInteger(taskRevision) &&
    taskRevision > 0,
  );

  return (
    <form
      className="space-subcard space-form-stack"
      aria-label="Ajouter un agent"
      onSubmit={(event) => {
        event.preventDefault();
        if (
          !canCreate ||
          !projectId ||
          !mission ||
          taskRevision === undefined ||
          isOrchestrationCommandLocked(command.state)
        )
          return;
        void command.submit("CreateAgent", {
          projectId,
          aggregateId: newUuid(),
          expectedRevision: 0,
          payload: {
            mission_id: mission.id,
            mission_revision: mission.revision,
            task_id: taskId,
            task_revision: taskRevision,
          },
        });
      }}
    >
      <h3>Choisir la tâche de l’agent</h3>
      <SmartField
        label="Tâche"
        placeholder="Rechercher par nom"
        value={pickedTaskId}
        loading={tasksLoading}
        options={tasks.map((item) => {
          const formatted = formatTaskOption(item);
          return {
            value: item.id,
            label: formatted.label,
            description: formatted.description,
            keywords: formatted.keywords,
          };
        })}
        onValueChange={(id) => {
          setPickedTaskId(id);
          setTechnicalTaskId("");
          setTechnicalRevision(null);
        }}
        emptyMessage={
          tasksLoading
            ? "Chargement des tâches…"
            : tasksError
              ? "Catalogue des tâches indisponible."
              : "Aucune tâche proposée pour cette mission."
        }
        {...(tasksError
          ? {
              emptyAction: {
                label: "Réessayer le chargement",
                onPress: () => {
                  setLocalRetry((n) => n + 1);
                },
              },
            }
          : {})}
      />
      {missionTasksNextCursor ? (
        <div className="space-actions">
          <Button
            className="control-button"
            isDisabled={activeExtra?.loading === true}
            onPress={loadMoreMissionTasks}
          >
            {activeExtra?.loading === true
              ? "Chargement des tâches suivantes…"
              : "Charger plus de tâches pour cette mission"}
          </Button>
          {overviewMayBeTruncated ? (
            <span className="space-muted">
              Des tâches antérieures de cette mission peuvent se trouver sur les pages suivantes.
            </span>
          ) : null}
        </div>
      ) : null}
      {activeExtra?.error ? (
        <p className="space-muted" role="alert">
          {activeExtra.error}
        </p>
      ) : null}
      {isResolvingRevision ? (
        <p className="space-muted" role="status">
          Récupération automatique de la révision de la tâche…
        </p>
      ) : revisionReadFailed ? (
        <div className="space-error-box" role="alert">
          <span>Impossible de lire automatiquement la révision de cette tâche.</span>
          <Button
            className="control-button"
            onPress={() => {
              setRevisionRetry((n) => n + 1);
            }}
          >
            Réessayer la lecture de la révision
          </Button>
        </div>
      ) : resolvedRevision !== undefined && technicalRevision === null ? (
        <p className="space-muted">
          Révision de tâche détectée automatiquement : {String(resolvedRevision)}.
        </p>
      ) : null}
      <label className="space-field">
        <span>Révision de tâche *</span>
        <input
          type="number"
          min={1}
          required
          className="control-input mono"
          value={revisionInputValue}
          onChange={(event) => {
            setTechnicalRevision(event.currentTarget.value);
          }}
        />
      </label>
      <details className="ovpt-disclosure space-muted">
        <summary>Détails techniques de la tâche</summary>
        <div className="space-form-grid">
          <label className="space-field">
            <span>Tâche associée (identifiant technique)</span>
            <input
              className="control-input mono"
              value={technicalTaskId || task?.id || ""}
              onChange={(event) => {
                setTechnicalTaskId(event.currentTarget.value);
                setPickedTaskId("");
                setTechnicalRevision(null);
              }}
            />
          </label>
        </div>
      </details>
      {!canCreate ? (
        <p className="space-muted">
          {!projectId || mission?.projectId !== projectId
            ? "Sélectionnez un projet et une mission active avant de créer un agent."
            : !isValidUuid(taskId)
              ? "Choisissez une tâche associée pour activer la création."
              : isResolvingRevision
                ? "Attente de la confirmation de révision de la tâche…"
                : revisionReadFailed
                  ? "Relancez la lecture de la révision ou ajustez-la si elle est connue."
                  : "Renseignez une révision de tâche valide (>= 1) ou relancez la lecture pour activer la création."}
        </p>
      ) : null}
      <div className="space-actions">
        <Button
          type="submit"
          className="control-button control-button-primary"
          isDisabled={!canCreate || isOrchestrationCommandLocked(command.state)}
        >
          Créer agent
        </Button>
      </div>
    </form>
  );
}
