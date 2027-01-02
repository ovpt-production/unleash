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
import { t, useI18n } from "../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../components/ui/UiDisclosure";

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
      t("ui.spaces.AgentCreationForm.tache_43c842");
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
    } else if (revision !== null && (existing.revision === null || revision > existing.revision)) {
      byId.set(taskId, { ...existing, revision });
    }
  }
  return { tasks: [...byId.values()], nextCursor: page.nextCursor };
}

function distinctShortId(id: string, peers: readonly string[]): string {
  const candidates = [
    id.slice(0, 8),
    id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id,
    id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-8)}` : id,
  ];
  for (const candidate of candidates) {
    const collides = peers.some((other) => {
      if (other === id) return false;
      const otherCandidate =
        candidate.length === 8
          ? other.slice(0, 8)
          : candidate.includes("…") && candidate.length === 13
            ? other.length > 12
              ? `${other.slice(0, 8)}…${other.slice(-4)}`
              : other
            : other.length > 16
              ? `${other.slice(0, 8)}…${other.slice(-8)}`
              : other;
      return otherCandidate === candidate;
    });
    if (!collides) {
      return candidate;
    }
  }
  return id;
}

function formatTaskOption(
  item: TaskOptionItem,
  disambiguatedId?: string,
): {
  label: string;
  description: string;
  keywords: string[];
} {
  const rawTitle = item.title.trim();
  const parenMatch = /^(.+?)\s*\(([^)]+)\)$/.exec(rawTitle);
  const idRef = disambiguatedId ?? item.id.slice(0, 8);
  let baseLabel: string;
  let scopePart: string | null = item.scopeSummary;

  if (parenMatch) {
    const contractRaw = parenMatch[1]?.trim() ?? "";
    scopePart = parenMatch[2]?.trim() || scopePart;
    baseLabel =
      !contractRaw || isValidUuid(contractRaw)
        ? t("ui.spaces.AgentCreationForm.contrat_p0_b9925c", {
            p0: contractRaw
              ? disambiguatedId && contractRaw === item.id
                ? idRef
                : contractRaw.slice(0, 8)
              : idRef,
          })
        : disambiguatedId
          ? `${contractRaw} (${idRef})`
          : contractRaw;
  } else if (!rawTitle || isValidUuid(rawTitle) || rawTitle === "Tâche") {
    baseLabel = t("ui.spaces.AgentCreationForm.tache_p0_3b368f", { p0: idRef });
  } else {
    baseLabel = disambiguatedId ? `${rawTitle} (${idRef})` : rawTitle;
  }

  const scopeLabel = scopePart
    ? isValidUuid(scopePart)
      ? t("ui.spaces.AgentCreationForm.perimetre_p0_e12020", { p0: scopePart.slice(0, 8) })
      : t("ui.spaces.AgentCreationForm.perimetre_p0_bed6c7", { p0: scopePart })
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
  const { t } = useI18n();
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
              error: t("ui.spaces.AgentCreationForm.impossible_de_charger_les_ta_7e5726"),
            };
          });
        },
      );
  }, [
    activeExtra?.loading,
    missionId,
    missionTasksNextCursor,
    pageScopeKey,
    projectId,
    transport,
    t,
  ]);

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
      } else if (
        item.revision !== null &&
        (existing.revision === null || item.revision > existing.revision)
      ) {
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

  const taskOptions = useMemo(() => {
    const initial = tasks.map((item) => ({ item, formatted: formatTaskOption(item) }));
    const groups = new Map<string, string[]>();
    for (const { item, formatted } of initial) {
      const signature = `${formatted.label}\0${formatted.description}`;
      const list = groups.get(signature);
      if (list) {
        list.push(item.id);
      } else {
        groups.set(signature, [item.id]);
      }
    }
    return initial.map(({ item, formatted }) => {
      const peers = groups.get(`${formatted.label}\0${formatted.description}`) ?? [];
      const resolved =
        peers.length > 1 ? formatTaskOption(item, distinctShortId(item.id, peers)) : formatted;
      return {
        value: item.id,
        label: resolved.label,
        description: resolved.description,
        keywords: resolved.keywords,
      };
    });
  }, [tasks]);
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
      aria-label={t("ui.components.HierarchyDiagram.ajouter_un_agent_f503c2")}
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
      data-testid="agent-creation-form-form-catalogue-des-taches-indispo"
    >
      <h3>{t("ui.spaces.AgentCreationForm.choisir_la_tache_de_l_agent_910034")}</h3>
      {tasksError ? (
        <div className="space-error-box" role="alert" data-testid="agent-tasks-source-error">
          <span>
            {overviewError && missionEventsError
              ? t("ui.spaces.AgentCreationForm.catalogue_des_taches_indispo_a6e2ad")
              : missionEventsError
                ? t("ui.spaces.AgentCreationForm.la_recherche_des_taches_de_c_c21e03")
                : t("ui.spaces.AgentCreationForm.le_resume_global_des_taches__afd20d")}
          </span>
          <Button
            className="control-button"
            onPress={() => {
              setLocalRetry((n) => n + 1);
            }}
            data-testid="agent-creation-form-btn-reessayer-le-chargement"
          >
            {t("ui.spaces.AgentCreationForm.reessayer_le_chargement_c7cdd2")}{" "}
          </Button>
        </div>
      ) : null}
      <SmartField
        label={t("ui.spaces.AgentCreationForm.tache_43c842")}
        placeholder={t("ui.spaces.AgentCreationForm.rechercher_par_nom_88b5f2")}
        value={pickedTaskId}
        loading={tasksLoading}
        options={taskOptions}
        onValueChange={(id) => {
          updateDraft({ pickedTaskId: id, technicalTaskId: "", technicalRevision: null });
        }}
        emptyMessage={
          tasksLoading
            ? t("ui.spaces.AgentCreationForm.chargement_des_taches_7fd1d3")
            : tasksError
              ? t("ui.spaces.AgentCreationForm.catalogue_des_taches_incompl_4a5833")
              : t("ui.spaces.AgentCreationForm.aucune_tache_proposee_pour_c_76007a")
        }
        {...(tasksError
          ? {
              emptyAction: {
                label: t("ui.spaces.AgentCreationForm.reessayer_le_chargement_c7cdd2"),
                onPress: () => {
                  setLocalRetry((n) => n + 1);
                },
              },
            }
          : {})}
        testId="agent-creation-form-field-tache"
      />
      {missionTasksNextCursor ? (
        <div className="space-actions">
          <Button
            className="control-button"
            isDisabled={activeExtra?.loading === true}
            onPress={loadMoreMissionTasks}
            data-testid="agent-creation-form-btn-chargement-des-taches-suivan"
          >
            {activeExtra?.loading === true
              ? t("ui.spaces.AgentCreationForm.chargement_des_taches_suivan_9989d8")
              : t("ui.spaces.AgentCreationForm.charger_plus_de_taches_pour__1e40f2")}
          </Button>
          {overviewMayBeTruncated ? (
            <span className="space-muted">
              {t("ui.spaces.AgentCreationForm.des_taches_anterieures_de_ce_c9c8bb")}{" "}
            </span>
          ) : null}
        </div>
      ) : null}
      {activeExtra?.error ? (
        <p className="space-muted" role="alert" data-testid="agent-creation-form-alert-item-l481">
          {activeExtra.error}
        </p>
      ) : null}
      {isResolvingRevision ? (
        <p
          className="space-muted"
          role="status"
          data-testid="agent-creation-form-alert-recuperation-automatique-de"
        >
          {t("ui.spaces.AgentCreationForm.recuperation_automatique_de__7dc709")}{" "}
        </p>
      ) : revisionReadFailed || revisionUnavailableAfterRead ? (
        <div
          className="space-error-box"
          role="alert"
          data-testid="agent-creation-form-alert-item-l490"
        >
          <span>
            {revisionReadFailed
              ? t("ui.spaces.AgentCreationForm.impossible_de_lire_automatiq_8fdcf2")
              : t("ui.spaces.AgentCreationForm.la_revision_de_cette_tache_n_3e3c97")}
          </span>
          <Button
            className="control-button"
            onPress={() => {
              setLocalRetry((n) => n + 1);
              setRevisionRetry((n) => n + 1);
            }}
            data-testid="agent-creation-form-btn-reessayer-la-lecture-de-la-r"
          >
            {t("ui.spaces.AgentCreationForm.reessayer_la_lecture_de_la_r_2375d0")}{" "}
          </Button>
        </div>
      ) : resolvedRevision !== undefined ? (
        <p className="space-muted" data-testid="agent-task-resolved-revision">
          {t("ui.spaces.AgentCreationForm.revision_de_tache_detectee_a_de3390")}{" "}
          <span className="tabular-nums">{String(resolvedRevision)}</span>.
        </p>
      ) : null}
      <UiDisclosure className="ovpt-disclosure space-muted">
        <UiDisclosureSummary data-testid="agent-creation-form-disclosure-details-techniques-de-la-tac">
          {t("ui.spaces.AgentCreationForm.details_techniques_de_la_tac_3168d9")}
        </UiDisclosureSummary>
        <div className="space-form-grid">
          <label className="space-field">
            <span>{t("ui.spaces.AgentCreationForm.tache_associee_identifiant_t_b50f9e")}</span>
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
              data-testid="agent-creation-form-input-item-l517"
            />
          </label>
          {technicalTaskId.trim().length > 0 ? (
            <label className="space-field">
              <span>{t("ui.spaces.AgentCreationForm.revision_technique_optionnel_60d949")}</span>
              <input
                type="number"
                min={1}
                className="control-input mono"
                value={revisionInputValue}
                onChange={(event) => {
                  updateDraft({ technicalRevision: event.currentTarget.value });
                }}
                data-testid="agent-creation-form-input-item-l532"
              />
            </label>
          ) : null}
        </div>
      </UiDisclosure>
      {!canCreate ? (
        <p className="space-muted">
          {!projectId || !mission || mission.projectId !== projectId
            ? t("ui.spaces.AgentCreationForm.selectionnez_un_projet_et_un_6a150d")
            : isMissionTerminal
              ? t("ui.spaces.AgentCreationForm.la_mission_selectionnee_est__172757", {
                  p0: formatEnumLabel(mission.state),
                })
              : !isValidUuid(taskId)
                ? t("ui.spaces.AgentCreationForm.choisissez_une_tache_associe_eadcf7")
                : isResolvingRevision
                  ? t("ui.spaces.AgentCreationForm.attente_de_la_confirmation_d_d2749d")
                  : t("ui.spaces.AgentCreationForm.relancez_la_lecture_du_catal_650b03")}
        </p>
      ) : null}
      <div className="space-actions">
        <Button
          type="submit"
          className="control-button control-button-primary"
          isDisabled={!canCreate || isOrchestrationCommandLocked(command.state)}
          data-testid="agent-creation-form-btn-creer-agent"
        >
          {t("ui.spaces.AgentCreationForm.creer_agent_b6d6fd")}{" "}
        </Button>
      </div>
    </form>
  );
}
