// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo, useRef, useState } from "react";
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

const TERMINAL_MISSION_STATES = new Set(["succeeded", "failed", "cancelled"]);

export type AgentCreationDraft = {
  readonly pickedTaskId: string;
  readonly technicalTaskId: string;
  readonly technicalRevision: string | null;
};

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
  draft,
  onDraftChange,
}: {
  transport: TransportAdapter;
  projectId: string | null;
  mission: MissionRow | null;
  command: ReturnType<typeof useSpaceCommand>;
  attempt: number;
  draft?: AgentCreationDraft | undefined;
  onDraftChange?: ((next: AgentCreationDraft) => void) | undefined;
}) {
  const [pickedTaskId, setPickedTaskId] = useState(draft?.pickedTaskId ?? "");
  const [technicalTaskId, setTechnicalTaskId] = useState(draft?.technicalTaskId ?? "");
  const [technicalRevision, setTechnicalRevision] = useState<string | null>(
    draft?.technicalRevision ?? null,
  );
  const updateDraft = useCallback(
    (patch: Partial<AgentCreationDraft>) => {
      const nextPicked = patch.pickedTaskId !== undefined ? patch.pickedTaskId : pickedTaskId;
      const nextTechId =
        patch.technicalTaskId !== undefined ? patch.technicalTaskId : technicalTaskId;
      const nextTechRev =
        patch.technicalRevision !== undefined ? patch.technicalRevision : technicalRevision;
      if (patch.pickedTaskId !== undefined) setPickedTaskId(patch.pickedTaskId);
      if (patch.technicalTaskId !== undefined) setTechnicalTaskId(patch.technicalTaskId);
      if (patch.technicalRevision !== undefined) setTechnicalRevision(patch.technicalRevision);
      onDraftChange?.({
        pickedTaskId: nextPicked,
        technicalTaskId: nextTechId,
        technicalRevision: nextTechRev,
      });
    },
    [onDraftChange, pickedTaskId, technicalRevision, technicalTaskId],
  );
  const [localRetry, setLocalRetry] = useState(0);
  const [revisionRetry, setRevisionRetry] = useState(0);
  const effectiveAttempt = attempt + localRetry;
  const missionId = mission?.id ?? null;
  const pageScopeKey = `${projectId ?? "none"}:${missionId ?? "none"}:${String(effectiveAttempt)}`;
  const currentScopeKeyRef = useRef(pageScopeKey);
  currentScopeKeyRef.current = pageScopeKey;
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
    const requestScopeKey = pageScopeKey;
    setExtraMissionTasks((prev) => ({
      key: requestScopeKey,
      tasks: prev.key === requestScopeKey ? prev.tasks : [],
      nextCursor: prev.key === requestScopeKey ? prev.nextCursor : cursorToFetch,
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
          // AUI-4505 : ignorer toute réponse d’une génération révolue.
          if (currentScopeKeyRef.current !== requestScopeKey) return;
          const decoded = decodeMissionTaskEventsPage(result);
          setExtraMissionTasks((prev) => {
            if (currentScopeKeyRef.current !== requestScopeKey) return prev;
            return {
              key: requestScopeKey,
              tasks: [...(prev.key === requestScopeKey ? prev.tasks : []), ...decoded.tasks],
              nextCursor: decoded.nextCursor,
              loading: false,
              error: null,
            };
          });
        },
        () => {
          if (currentScopeKeyRef.current !== requestScopeKey) return;
          setExtraMissionTasks((prev) => {
            if (currentScopeKeyRef.current !== requestScopeKey) return prev;
            return {
              key: requestScopeKey,
              tasks: prev.key === requestScopeKey ? prev.tasks : [],
              nextCursor: cursorToFetch,
              loading: false,
              error: "Impossible de charger les tâches suivantes de cette mission.",
            };
          });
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
  // AUI-4551 : signaler également un échec partiel (une seule source en erreur).
  const overviewError = overview.state === "error";
  const missionEventsError = Boolean(missionId && missionTaskEvents.state === "error");
  const tasksError = overviewError || missionEventsError;
  const overviewMayBeTruncated = overview.state === "ready" && overview.data.length >= 50;
  const isMissionTerminal = mission ? TERMINAL_MISSION_STATES.has(mission.state) : false;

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
    technicalTaskId.trim().length > 0 && technicalRevision !== null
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
  const revisionUnavailableAfterRead = Boolean(
    eventRequest && taskEvents.state === "ready" && resolvedRevision === undefined,
  );

  // AUI-4552 : rejeter également les missions terminées (cohérent avec AgentDelegationForm).
  const canCreate = Boolean(
    projectId &&
    mission?.projectId === projectId &&
    !isMissionTerminal &&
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
      {tasksError ? (
        <div className="space-error-box" role="alert" data-testid="agent-tasks-source-error">
          <span>
            {overviewError && missionEventsError
              ? "Catalogue des tâches indisponible (résumé et recherche d’événements en échec)."
              : missionEventsError
                ? "La recherche des tâches de cette mission a échoué : la liste peut être incomplète."
                : "Le résumé global des tâches du projet est indisponible : la liste peut être incomplète."}
          </span>
          <Button
            className="control-button"
            onPress={() => {
              setLocalRetry((n) => n + 1);
            }}
          >
            Réessayer le chargement
          </Button>
        </div>
      ) : null}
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
          updateDraft({ pickedTaskId: id, technicalTaskId: "", technicalRevision: null });
        }}
        emptyMessage={
          tasksLoading
            ? "Chargement des tâches…"
            : tasksError
              ? "Catalogue des tâches incomplet ou indisponible."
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
      ) : revisionReadFailed || revisionUnavailableAfterRead ? (
        <div className="space-error-box" role="alert">
          <span>
            {revisionReadFailed
              ? "Impossible de lire automatiquement la révision de cette tâche."
              : "La révision de cette tâche n’a pas encore été renvoyée par le service."}
          </span>
          <Button
            className="control-button"
            onPress={() => {
              setLocalRetry((n) => n + 1);
              setRevisionRetry((n) => n + 1);
            }}
          >
            Réessayer la lecture de la révision
          </Button>
        </div>
      ) : resolvedRevision !== undefined ? (
        <p className="space-muted" data-testid="agent-task-resolved-revision">
          Révision de tâche détectée automatiquement :{" "}
          <span className="tabular-nums">{String(resolvedRevision)}</span>.
        </p>
      ) : null}
      <details className="ovpt-disclosure space-muted">
        <summary>Détails techniques de la tâche</summary>
        <div className="space-form-grid">
          <label className="space-field">
            <span>Tâche associée (identifiant technique)</span>
            <input
              className="control-input mono"
              value={technicalTaskId || task?.id || ""}
              onChange={(event) => {
                updateDraft({
                  technicalTaskId: event.currentTarget.value,
                  pickedTaskId: "",
                  technicalRevision: null,
                });
              }}
            />
          </label>
          {technicalTaskId.trim().length > 0 ? (
            <label className="space-field">
              <span>Révision technique (optionnel)</span>
              <input
                type="number"
                min={1}
                className="control-input mono"
                value={revisionInputValue}
                onChange={(event) => {
                  updateDraft({ technicalRevision: event.currentTarget.value });
                }}
              />
            </label>
          ) : null}
        </div>
      </details>
      {!canCreate ? (
        <p className="space-muted">
          {!projectId || !mission || mission.projectId !== projectId
            ? "Sélectionnez un projet et une mission non terminée avant de créer un agent."
            : isMissionTerminal
              ? `La mission sélectionnée est terminée (${formatEnumLabel(mission.state)}) : choisissez une mission non terminée pour créer un agent.`
              : !isValidUuid(taskId)
                ? "Choisissez une tâche associée pour activer la création."
                : isResolvingRevision
                  ? "Attente de la confirmation de révision de la tâche…"
                  : "Relancez la lecture du catalogue pour synchroniser la révision de cette tâche."}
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
