// SPDX-License-Identifier: Apache-2.0

import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { SmartField } from "../components/SmartField";
import { decodeConnectedGoals, type ConnectedGoalSummary } from "../ipc/connectedProjections";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { newUuid } from "../ipc/uuid";
import { NavigationTargetContext } from "../ipc/navigationTarget";
import {
  CommandFeedbackBox,
  asOptionalRecord,
  formatEnumLabel,
  readNumber,
  readOptionalString,
  readString,
  readUrlSearchParam,
  type useProjectDirectory,
  useSpaceCommand,
  useUrlSearchParamSync,
} from "./shared";

export type OverviewFocusRequest = { readonly target: "create_project"; readonly nonce: number };

type GoalPolicy = "mechanical" | "human" | "owner_agent";

type GoalDirtyFlags = {
  readonly definitionRef: false | symbol;
  readonly completionPolicy: false | symbol;
};

type GoalDraftEntry = {
  readonly definitionRef: string;
  readonly completionPolicy: GoalPolicy;
  readonly dirty: GoalDirtyFlags;
};

type GoalsPage = {
  readonly items: readonly ConnectedGoalSummary[];
  readonly nextCursor: string | null;
};

function normalizeGoalPolicy(raw: string): GoalPolicy {
  return raw === "mechanical" || raw === "owner_agent" ? raw : "human";
}

// AUI-0798 : conserve next_cursor pour la pagination des objectifs.
function decodeGoalsPage(value: unknown): GoalsPage {
  const rec = asOptionalRecord(value);
  return {
    items: decodeConnectedGoals(value),
    nextCursor: rec ? readOptionalString(rec, "next_cursor") : null,
  };
}

function decodeSingleGoal(value: unknown): ConnectedGoalSummary | null {
  const rec = asOptionalRecord(value);
  if (!rec) {
    return null;
  }
  const goalId = readOptionalString(rec, "goal_id");
  if (!goalId) {
    return null;
  }
  return {
    goalId,
    projectId: readString(rec, "project_id", ""),
    title: readString(rec, "title", goalId),
    completionPolicy: readString(rec, "completion_policy", "human"),
    state: readString(rec, "state", "active"),
    definitionRef: readString(rec, "definition_ref", ""),
    revision: readNumber(rec, "revision", 1),
  };
}

// AUI-0802 : valide strictement un entier compris entre 1 et 10 (compatible i64 côté service).
function parseProjectWeight(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 10 ? parsed : null;
}

export function OverviewProjectControls({
  transport,
  projectsDir,
  effectiveAttempt,
  isLoaded,
  focusRequest,
  refresh,
  onMutation,
}: {
  transport: TransportAdapter;
  projectsDir: ReturnType<typeof useProjectDirectory>;
  effectiveAttempt: number;
  isLoaded: boolean;
  focusRequest: OverviewFocusRequest | null;
  refresh: () => void;
  onMutation: (() => void) | undefined;
}) {
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const { selectedProject } = projectsDir;
  const target = useContext(NavigationTargetContext);
  const scopeMatches =
    target?.projectId === null || target?.projectId === projectsDir.selectedProjectId;
  const requestedKind = scopeMatches ? target.kind : null;
  const catalogRef = useRef<HTMLElement>(null);
  const [activeGoalsOnly, setActiveGoalsOnly] = useState(false);
  const [allProjectsGoalsOverride, setAllProjectsGoalsOverride] = useState<{
    readonly all: boolean;
    readonly nonce: number | null;
  } | null>(null);
  const [extraGoals, setExtraGoals] = useState<{
    readonly scopeKey: string;
    readonly items: readonly ConnectedGoalSummary[];
    readonly nextCursor: string | null;
    readonly loading: boolean;
    readonly error: boolean;
  } | null>(null);

  const [createOpened, setCreateOpened] = useState(false);
  const [goalOpened, setGoalOpened] = useState(false);
  const showProjectForm = createOpened || !projectsDir.isGlobal || !selectedProject;
  const showGoalForm = goalOpened || !projectsDir.isGlobal;
  const createProjectInputRef = useRef<HTMLInputElement | null>(null);
  const [projectName, setProjectName] = useState("");
  const creationEdits = useRef({ project: 0, goal: 0 });
  const [goalTitle, setGoalTitle] = useState("");
  const [showInlineRevise, setShowInlineRevise] = useState(
    () => readUrlSearchParam("revise") === "1",
  );
  const [selectedGoalId, setSelectedGoalId] = useState<string | null>(() =>
    readUrlSearchParam("goal"),
  );
  useUrlSearchParamSync({
    revise: showInlineRevise ? "1" : null,
    goal: selectedGoalId,
  });

  const [editProjectName, setEditProjectName] = useState("");
  const [editProjectDesc, setEditProjectDesc] = useState("");
  // AUI-0802 : conserve la saisie textuelle exacte du poids avant validation entière 1..10.
  const [editProjectWeightText, setEditProjectWeightText] = useState("1");
  const [dirtyProjectFields, setDirtyProjectFields] = useState<{
    name: false | symbol;
    description: false | symbol;
    weight: false | symbol;
  }>({ name: false, description: false, weight: false });
  const [editGoalDefRef, setEditGoalDefRef] = useState("");
  const [editGoalPolicy, setEditGoalPolicy] = useState<GoalPolicy>("human");
  const [dirtyGoalFields, setDirtyGoalFields] = useState<GoalDirtyFlags>({
    definitionRef: false,
    completionPolicy: false,
  });
  // AUI-0804 : conserve les brouillons locaux par objectif lors d’un changement de sélection.
  const goalDraftsRef = useRef<Map<string, GoalDraftEntry>>(new Map());
  const saveCurrentGoalDraftRef = useRef<() => void>(() => {});
  const selectGoalPreservingDraft = useCallback((nextGoalId: string | null) => {
    if (syncedGoalRef.current?.goalId !== nextGoalId) {
      saveCurrentGoalDraftRef.current();
    }
    setSelectedGoalId(nextGoalId);
  }, []);
  const [reasons, setReasons] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [directGoalRetry, setDirectGoalRetry] = useState(0);
  const [conflictTarget, setConflictTarget] = useState<"project" | "goal" | null>(null);
  const [remoteProjectNotice, setRemoteProjectNotice] = useState<string | null>(null);
  const [remoteGoalNotice, setRemoteGoalNotice] = useState<string | null>(null);

  const syncedProjectRef = useRef<{
    id: string;
    revision: number;
    name: string;
    description: string;
    weight: number;
  } | null>(null);
  const syncedGoalRef = useRef<{
    goalId: string;
    revision: number;
    definitionRef: string;
    completionPolicy: string;
  } | null>(null);
  const submittedProjectDirtyRef = useRef<{
    name: false | symbol;
    description: false | symbol;
    weight: false | symbol;
  }>({ name: false, description: false, weight: false });
  const submittedGoalDirtyRef = useRef<GoalDirtyFlags>({
    definitionRef: false,
    completionPolicy: false,
  });
  const submittedGoalIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (focusRequest?.target === "create_project") setCreateOpened(true);
  }, [focusRequest]);

  useEffect(() => {
    if (focusRequest?.target !== "create_project" || !showProjectForm) return;
    createProjectInputRef.current?.focus();
    createProjectInputRef.current?.scrollIntoView({ block: "center" });
  }, [focusRequest, showProjectForm]);

  // AUI-1067 : si ouvert depuis le compteur global Objectifs actifs avec plusieurs projets,
  // interroge tous les projets afin de ne pas afficher une vue vide pour un autre projet.
  const canBrowseAllProjectsGoals = requestedKind === "goal" && projectsDir.projects.length > 1;
  const allProjectsGoals =
    canBrowseAllProjectsGoals &&
    (allProjectsGoalsOverride?.nonce === (target?.nonce ?? null)
      ? allProjectsGoalsOverride.all
      : target?.projectId === null);

  const goalsScopeKey = `${allProjectsGoals ? "all" : (projectsDir.selectedProjectId ?? "")}|${String(activeGoalsOnly)}|${String(effectiveAttempt)}`;

  // AUI-0798 : applique le filtre d’état côté service et conserve la pagination.
  const goalsReq = useMemo<GuiQueryInput | null>(
    () =>
      isLoaded && (allProjectsGoals || projectsDir.selectedProjectId)
        ? {
            project_id: allProjectsGoals ? null : projectsDir.selectedProjectId,
            payload: activeGoalsOnly ? { state: "active" } : {},
          }
        : null,
    [activeGoalsOnly, allProjectsGoals, isLoaded, projectsDir.selectedProjectId],
  );
  const goalsRead = useIpcRead(transport, "ListGoals", goalsReq, decodeGoalsPage, effectiveAttempt);
  const pageOneGoals = useMemo<readonly ConnectedGoalSummary[]>(
    () =>
      goalsRead.state === "ready" ? goalsRead.data.items : (goalsRead.previousData?.items ?? []),
    [goalsRead],
  );
  const scopedExtraGoals = extraGoals?.scopeKey === goalsScopeKey ? extraGoals : null;
  const goalsNextCursor =
    scopedExtraGoals !== null
      ? scopedExtraGoals.nextCursor
      : goalsRead.state === "ready"
        ? goalsRead.data.nextCursor
        : null;

  const baseGoals = useMemo<readonly ConnectedGoalSummary[]>(() => {
    const merged = new Map<string, ConnectedGoalSummary>();
    for (const goal of pageOneGoals) {
      merged.set(goal.goalId, goal);
    }
    for (const goal of scopedExtraGoals?.items ?? []) {
      merged.set(goal.goalId, goal);
    }
    const all = [...merged.values()];
    if (allProjectsGoals || !projectsDir.selectedProjectId) {
      return all;
    }
    return all.filter((g) => !g.projectId || g.projectId === projectsDir.selectedProjectId);
  }, [allProjectsGoals, pageOneGoals, projectsDir.selectedProjectId, scopedExtraGoals]);

  // AUI-0799 : distingue absence de choix et cible explicite ; tente GetGoal avant de conclure introuvable.
  const hasExplicitGoalTarget = selectedGoalId !== null && selectedGoalId.length > 0;
  const needsDirectGoalLookup = Boolean(
    isLoaded &&
    (allProjectsGoals || projectsDir.selectedProjectId) &&
    hasExplicitGoalTarget &&
    goalsRead.state === "ready" &&
    !baseGoals.some((g) => g.goalId === selectedGoalId),
  );
  const directGoalReq = useMemo<GuiQueryInput | null>(
    () =>
      needsDirectGoalLookup && selectedGoalId
        ? {
            project_id: allProjectsGoals ? null : projectsDir.selectedProjectId,
            payload: { goal_id: selectedGoalId },
          }
        : null,
    [allProjectsGoals, needsDirectGoalLookup, projectsDir.selectedProjectId, selectedGoalId],
  );
  const directGoalRead = useIpcRead(
    transport,
    "GetGoal",
    directGoalReq,
    decodeSingleGoal,
    effectiveAttempt + directGoalRetry,
  );
  const directMatchedGoal =
    needsDirectGoalLookup &&
    directGoalRead.state === "ready" &&
    directGoalRead.data &&
    (allProjectsGoals ||
      !projectsDir.selectedProjectId ||
      !directGoalRead.data.projectId ||
      directGoalRead.data.projectId === projectsDir.selectedProjectId)
      ? directGoalRead.data
      : null;

  const goals = useMemo<readonly ConnectedGoalSummary[]>(() => {
    if (directMatchedGoal && !baseGoals.some((g) => g.goalId === directMatchedGoal.goalId)) {
      return [directMatchedGoal, ...baseGoals];
    }
    return baseGoals;
  }, [baseGoals, directMatchedGoal]);

  const selectedGoal = useMemo(
    () =>
      hasExplicitGoalTarget
        ? (goals.find((g) => g.goalId === selectedGoalId) ?? null)
        : (goals[0] ?? null),
    [goals, hasExplicitGoalTarget, selectedGoalId],
  );
  // AUI-4486 : distinguer erreur transitoire de lecture directe, absence confirmée et autre projet.
  const directGoalError = needsDirectGoalLookup && directGoalRead.state === "error";
  const directGoalErrorLooksMissing =
    directGoalRead.state === "error" &&
    (directGoalRead.code === "NotFound" ||
      /not.?found|absent|introuvable/i.test(directGoalRead.message ?? ""));
  const directGoalReadFailed = directGoalError && !directGoalErrorLooksMissing;
  const directGoalWrongProject =
    needsDirectGoalLookup &&
    directGoalRead.state === "ready" &&
    directGoalRead.data !== null &&
    !directMatchedGoal;
  const missingRequestedGoal =
    needsDirectGoalLookup &&
    selectedGoal === null &&
    ((directGoalRead.state === "ready" && directGoalRead.data === null) ||
      directGoalErrorLooksMissing);

  useEffect(() => {
    if (requestedKind !== "goal" && requestedKind !== "project") return;
    setActiveGoalsOnly(target?.filter === "active");
    if (requestedKind === "goal" && target?.id) selectGoalPreservingDraft(target.id);
    catalogRef.current?.focus({ preventScroll: true });
    catalogRef.current?.scrollIntoView({ block: "start" });
  }, [requestedKind, selectGoalPreservingDraft, target?.nonce, target?.id, target?.filter]);

  const editGoalReason = selectedGoal
    ? (reasons.get(selectedGoal.goalId) ?? "Révision depuis Vue d'ensemble")
    : "";

  const cmd = useSpaceCommand(
    transport,
    (operation) => {
      if (operation === "ReviseProject") {
        setConflictTarget(null);
        const submitted = submittedProjectDirtyRef.current;
        setDirtyProjectFields((current) => ({
          name: current.name === submitted.name ? false : current.name,
          description: current.description === submitted.description ? false : current.description,
          weight: current.weight === submitted.weight ? false : current.weight,
        }));
        setRemoteProjectNotice(null);
      } else if (operation === "ReviseGoal") {
        setConflictTarget(null);
        const submitted = submittedGoalDirtyRef.current;
        const submittedId = submittedGoalIdRef.current;
        if (submittedId) {
          goalDraftsRef.current.delete(submittedId);
        }
        setDirtyGoalFields((current) => ({
          definitionRef:
            current.definitionRef === submitted.definitionRef ? false : current.definitionRef,
          completionPolicy:
            current.completionPolicy === submitted.completionPolicy
              ? false
              : current.completionPolicy,
        }));
        setRemoteGoalNotice(null);
      }
      refresh();
      onMutation?.();
    },
    (operation, details) => {
      if (operation === "ReviseProject" && details.code === "RevisionConflict") {
        if (syncedProjectRef.current?.id === selectedProject?.id) setConflictTarget("project");
        refresh();
      } else if (operation === "ReviseGoal" && details.code === "RevisionConflict") {
        if (syncedGoalRef.current?.goalId === selectedGoal?.goalId) setConflictTarget("goal");
        refresh();
      }
    },
  );

  const syncProjectFormFields = useCallback((proj: typeof selectedProject) => {
    const normalizedWeight = proj ? proj.weight || 1 : 1;
    syncedProjectRef.current = proj
      ? {
          id: proj.id,
          revision: proj.revision,
          name: proj.name,
          description: proj.description,
          weight: normalizedWeight,
        }
      : null;
    setEditProjectName(proj?.name ?? "");
    setEditProjectDesc(proj?.description ?? "");
    setEditProjectWeightText(String(normalizedWeight));
    setDirtyProjectFields({ name: false, description: false, weight: false });
    setRemoteProjectNotice(null);
  }, []);

  const syncGoalFormFields = useCallback(
    (goal: ConnectedGoalSummary | null, options?: { discardDraft?: boolean }) => {
      if (goal && options?.discardDraft) {
        goalDraftsRef.current.delete(goal.goalId);
      }
      const policy = goal ? normalizeGoalPolicy(goal.completionPolicy) : "human";
      syncedGoalRef.current = goal
        ? {
            goalId: goal.goalId,
            revision: goal.revision,
            definitionRef: goal.definitionRef,
            completionPolicy: policy,
          }
        : null;
      const savedDraft =
        goal && !options?.discardDraft ? goalDraftsRef.current.get(goal.goalId) : undefined;
      if (savedDraft) {
        setEditGoalDefRef(savedDraft.definitionRef);
        setEditGoalPolicy(savedDraft.completionPolicy);
        setDirtyGoalFields(savedDraft.dirty);
      } else {
        setEditGoalDefRef(goal?.definitionRef ?? "");
        setEditGoalPolicy(policy);
        setDirtyGoalFields({ definitionRef: false, completionPolicy: false });
      }
      setRemoteGoalNotice(null);
    },
    [],
  );

  const saveCurrentGoalDraftIfDirty = useCallback(() => {
    const currentId = syncedGoalRef.current?.goalId;
    if (!currentId) {
      return;
    }
    if (dirtyGoalFields.definitionRef || dirtyGoalFields.completionPolicy) {
      goalDraftsRef.current.set(currentId, {
        definitionRef: editGoalDefRef,
        completionPolicy: editGoalPolicy,
        dirty: { ...dirtyGoalFields },
      });
    } else {
      goalDraftsRef.current.delete(currentId);
    }
  }, [dirtyGoalFields, editGoalDefRef, editGoalPolicy]);
  saveCurrentGoalDraftRef.current = saveCurrentGoalDraftIfDirty;

  const hasDirtyProject = Boolean(
    dirtyProjectFields.name || dirtyProjectFields.description || dirtyProjectFields.weight,
  );
  const hasDirtyGoal = Boolean(dirtyGoalFields.definitionRef || dirtyGoalFields.completionPolicy);

  // AUI-4485 : conserver les saisies en cours au repli/réouverture du même projet ou objectif.
  const openInlineRevise = useCallback(() => {
    const sameProject = syncedProjectRef.current?.id === (selectedProject?.id ?? null);
    if (!sameProject || !hasDirtyProject) {
      syncProjectFormFields(selectedProject);
    }
    const sameGoal = syncedGoalRef.current?.goalId === (selectedGoal?.goalId ?? null);
    if (!sameGoal || !hasDirtyGoal) {
      syncGoalFormFields(selectedGoal);
    }
    setConflictTarget(null);
    setShowInlineRevise(true);
  }, [
    hasDirtyGoal,
    hasDirtyProject,
    selectedGoal,
    selectedProject,
    syncGoalFormFields,
    syncProjectFormFields,
  ]);

  const loadMoreGoals = useCallback(async () => {
    if (!goalsNextCursor || !isLoaded || (!allProjectsGoals && !projectsDir.selectedProjectId)) {
      return;
    }
    const existing = extraGoals?.scopeKey === goalsScopeKey ? extraGoals.items : [];
    setExtraGoals({
      scopeKey: goalsScopeKey,
      items: existing,
      nextCursor: goalsNextCursor,
      loading: true,
      error: false,
    });
    try {
      const response = await transport.executeQuery("ListGoals", {
        project_id: allProjectsGoals ? null : projectsDir.selectedProjectId,
        payload: {
          ...(activeGoalsOnly ? { state: "active" } : {}),
          opaque_cursor: goalsNextCursor,
        },
      });
      const page = decodeGoalsPage(response.result);
      setExtraGoals((prev) => {
        if (prev && prev.scopeKey !== goalsScopeKey) {
          return prev;
        }
        return {
          scopeKey: goalsScopeKey,
          items: [...existing, ...page.items],
          nextCursor: page.nextCursor,
          loading: false,
          error: false,
        };
      });
    } catch {
      setExtraGoals({
        scopeKey: goalsScopeKey,
        items: existing,
        nextCursor: goalsNextCursor,
        loading: false,
        error: true,
      });
    }
  }, [
    activeGoalsOnly,
    allProjectsGoals,
    extraGoals,
    goalsNextCursor,
    goalsScopeKey,
    isLoaded,
    projectsDir.selectedProjectId,
    transport,
  ]);

  const activeProjectId = selectedProject?.id ?? null;
  useEffect(() => {
    if (!showInlineRevise || !isLoaded || !activeProjectId) {
      return;
    }
    let active = true;
    let sub: { close: () => void } | null = null;
    void transport
      .subscribeEvents(
        { project_id: activeProjectId, aggregate_id: null, batch_limit: 10 },
        (notif) => {
          if (active && notif.kind === "events") {
            refresh();
          }
        },
      )
      .then((created) => {
        if (active) {
          sub = created;
        } else {
          created.close();
        }
      })
      .catch(() => {
        // Pas d'abonnement si déconnecté
      });
    return () => {
      active = false;
      sub?.close();
    };
  }, [activeProjectId, isLoaded, refresh, showInlineRevise, transport]);

  useEffect(() => {
    if (!showInlineRevise) {
      return;
    }
    const prevProj = syncedProjectRef.current;
    const nextProjectId = selectedProject?.id ?? null;
    if (nextProjectId !== (prevProj?.id ?? null)) {
      syncProjectFormFields(selectedProject);
      setConflictTarget((prev) => (prev === "project" ? null : prev));
    } else if (
      selectedProject &&
      prevProj &&
      (selectedProject.revision !== prevProj.revision ||
        selectedProject.name !== prevProj.name ||
        selectedProject.description !== prevProj.description ||
        (selectedProject.weight || 1) !== prevProj.weight)
    ) {
      if (!dirtyProjectFields.name) {
        setEditProjectName(selectedProject.name);
      }
      if (!dirtyProjectFields.description) {
        setEditProjectDesc(selectedProject.description);
      }
      if (!dirtyProjectFields.weight) {
        setEditProjectWeightText(String(selectedProject.weight || 1));
      }
      syncedProjectRef.current = {
        id: selectedProject.id,
        revision: selectedProject.revision,
        name: selectedProject.name,
        description: selectedProject.description,
        weight: selectedProject.weight || 1,
      };
      if (dirtyProjectFields.name || dirtyProjectFields.description || dirtyProjectFields.weight) {
        setRemoteProjectNotice(
          `Révision distante ${String(selectedProject.revision)} relue : les champs non modifiés localement ont été mis à jour.`,
        );
      }
    }

    const prevGoal = syncedGoalRef.current;
    const nextGoalId = selectedGoal?.goalId ?? null;
    if (nextGoalId !== (prevGoal?.goalId ?? null)) {
      syncGoalFormFields(selectedGoal);
      setConflictTarget((prev) => (prev === "goal" ? null : prev));
    } else if (
      selectedGoal &&
      prevGoal &&
      (selectedGoal.revision !== prevGoal.revision ||
        selectedGoal.definitionRef !== prevGoal.definitionRef ||
        selectedGoal.completionPolicy !== prevGoal.completionPolicy)
    ) {
      if (!dirtyGoalFields.definitionRef) {
        setEditGoalDefRef(selectedGoal.definitionRef);
      }
      if (!dirtyGoalFields.completionPolicy) {
        setEditGoalPolicy(normalizeGoalPolicy(selectedGoal.completionPolicy));
      }
      syncedGoalRef.current = {
        goalId: selectedGoal.goalId,
        revision: selectedGoal.revision,
        definitionRef: selectedGoal.definitionRef,
        completionPolicy: selectedGoal.completionPolicy,
      };
      if (dirtyGoalFields.definitionRef || dirtyGoalFields.completionPolicy) {
        setRemoteGoalNotice(
          `Révision ${String(selectedGoal.revision)} de l’objectif relue. Les champs non modifiés ont été actualisés.`,
        );
      }
    }
  }, [
    dirtyGoalFields.completionPolicy,
    dirtyGoalFields.definitionRef,
    dirtyProjectFields.description,
    dirtyProjectFields.name,
    dirtyProjectFields.weight,
    selectedGoal,
    selectedProject,
    showInlineRevise,
    syncGoalFormFields,
    syncProjectFormFields,
  ]);

  const parsedProjectWeight = parseProjectWeight(editProjectWeightText);
  const projectWeightInvalid = parsedProjectWeight === null;

  // AUI-3064 : interdit d’effacer une référence de mandat existante (refusée ou ignorée par le service).
  const goalDefRefClearedError = Boolean(
    selectedGoal &&
    selectedGoal.definitionRef.trim().length > 0 &&
    editGoalDefRef.trim().length === 0,
  );

  const projectNamesById = useMemo(
    () => new Map(projectsDir.projects.map((p) => [p.id, p.name])),
    [projectsDir.projects],
  );

  const handleCreateProject = async (): Promise<void> => {
    const trimmed = projectName.trim();
    if (!trimmed) {
      return;
    }
    const projectId = newUuid();
    const version = creationEdits.current.project;
    const ok = await cmd.submit("CreateProject", {
      projectId,
      aggregateId: projectId,
      expectedRevision: 0,
      payload: { name: trimmed, weight: 1 },
    });
    if (ok && version === creationEdits.current.project) {
      setProjectName("");
    }
  };

  const handleCreateGoal = async (): Promise<void> => {
    const trimmed = goalTitle.trim();
    const targetProject = projectsDir.selectedProjectId;
    if (!trimmed || !targetProject) {
      return;
    }
    const version = creationEdits.current.goal;
    const ok = await cmd.submit("CreateGoal", {
      projectId: targetProject,
      aggregateId: newUuid(),
      expectedRevision: 0,
      payload: {
        title: trimmed,
        completion_policy: "human",
        definition_ref: `goal:${trimmed}`,
      },
    });
    if (ok && version === creationEdits.current.goal) {
      setGoalTitle("");
    }
  };

  const displayedDirectoryGoals = goals.filter(
    (goal) => !activeGoalsOnly || goal.state === "active",
  );

  return (
    <section
      ref={catalogRef}
      tabIndex={-1}
      className="space-stack"
      aria-label="Projet et objectifs"
    >
      {requestedKind === "project" ? (
        <section className="overview-directory" aria-label="Tous les projets">
          <h3>Vos projets</h3>
          <ul className="catalog-list">
            {projectsDir.projects.map((project) => (
              <li key={project.id}>
                <Button
                  className="catalog-row"
                  aria-pressed={project.id === projectsDir.selectedProjectId}
                  onPress={() => {
                    projectsDir.setSelectedProjectId(project.id);
                  }}
                >
                  <strong>{project.name}</strong>
                  {project.description ? (
                    <span className="catalog-caption">{project.description}</span>
                  ) : null}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {requestedKind === "goal" ? (
        <section className="overview-directory" aria-label="Objectifs du projet">
          <h3>
            Objectifs ·{" "}
            {allProjectsGoals ? "Tous les projets" : (selectedProject?.name ?? "Choisir un projet")}
          </h3>
          <div className="space-actions">
            <label className="space-checkbox-row">
              <input
                type="checkbox"
                checked={activeGoalsOnly}
                onChange={(event) => {
                  setActiveGoalsOnly(event.currentTarget.checked);
                }}
              />
              Objectifs actifs uniquement
            </label>
            {canBrowseAllProjectsGoals ? (
              <label className="space-checkbox-row">
                <input
                  type="checkbox"
                  checked={allProjectsGoals}
                  onChange={(event) => {
                    setAllProjectsGoalsOverride({
                      all: event.currentTarget.checked,
                      nonce: target?.nonce ?? null,
                    });
                  }}
                />
                Tous les projets
              </label>
            ) : null}
          </div>
          {goalsRead.state === "loading" ? (
            <p role="status">Chargement des objectifs…</p>
          ) : goalsRead.state === "error" ? (
            <div className="space-error-box" role="alert">
              <span>Impossible de charger les objectifs.</span>
              <Button className="control-button" onPress={refresh}>
                Réessayer
              </Button>
            </div>
          ) : displayedDirectoryGoals.length === 0 ? (
            <p className="space-empty-note">
              Aucun objectif {activeGoalsOnly ? "actif " : ""}
              {allProjectsGoals ? "dans vos projets." : "dans ce projet."}
            </p>
          ) : (
            <ul className="catalog-list">
              {displayedDirectoryGoals.map((goal) => {
                const projLabel = allProjectsGoals
                  ? projectNamesById.get(goal.projectId)
                  : undefined;
                return (
                  <li key={goal.goalId}>
                    <Button
                      className="catalog-row"
                      aria-pressed={selectedGoal?.goalId === goal.goalId}
                      onPress={() => {
                        if (goal.projectId && goal.projectId !== projectsDir.selectedProjectId) {
                          projectsDir.setSelectedProjectId(goal.projectId);
                        }
                        selectGoalPreservingDraft(goal.goalId);
                        setShowInlineRevise(true);
                      }}
                    >
                      <strong>{goal.title}</strong>
                      {projLabel ? <span className="catalog-caption">{projLabel}</span> : null}
                      <span className="badge">{formatEnumLabel(goal.state)}</span>
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
          {goalsNextCursor ? (
            <div className="space-actions space-mt-2">
              <Button
                className="control-button"
                isPending={scopedExtraGoals?.loading === true}
                isDisabled={scopedExtraGoals?.loading === true}
                onPress={() => {
                  void loadMoreGoals();
                }}
              >
                Charger plus d’objectifs
              </Button>
              {scopedExtraGoals?.error ? (
                <span role="alert" className="space-muted">
                  Impossible de charger les objectifs suivants.
                </span>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}
      {projectsDir.isGlobal && selectedProject && !readOnlySession ? (
        <div className="space-actions">
          <Button
            className="control-button"
            aria-expanded={showProjectForm}
            onPress={() => {
              setCreateOpened((open) => !open);
            }}
          >
            {showProjectForm ? "Fermer la création de projet" : "Nouveau projet"}
          </Button>
          <Button
            className="control-button"
            aria-expanded={showGoalForm}
            onPress={() => {
              setGoalOpened((open) => !open);
            }}
          >
            {showGoalForm ? "Fermer la création d’objectif" : "Ajouter un objectif"}
          </Button>
        </div>
      ) : null}
      <div className="overview-forms">
        {showProjectForm ? (
          <form
            className="space-inline-form space-subcard"
            aria-label="Création de projet"
            onSubmit={(event) => {
              event.preventDefault();
              void handleCreateProject();
            }}
          >
            <label className="space-field">
              <span>Nom du projet</span>
              <input
                ref={createProjectInputRef}
                className="control-input"
                value={projectName}
                placeholder="Ex : Atlas"
                onChange={(e) => {
                  creationEdits.current.project++;
                  setProjectName(e.currentTarget.value);
                }}
              />
            </label>
            <Button
              type="submit"
              className="control-button control-button-primary"
              isPending={cmd.state.kind === "submitting"}
              isDisabled={readOnlySession || cmd.state.kind === "submitting" || !projectName.trim()}
            >
              Créer le projet
            </Button>
          </form>
        ) : null}

        {showGoalForm ? (
          <form
            className="space-inline-form space-subcard"
            aria-label="Création d’un objectif"
            onSubmit={(event) => {
              event.preventDefault();
              void handleCreateGoal();
            }}
          >
            {!projectsDir.isGlobal ? (
              <SmartField
                label="Projet de l’objectif"
                options={projectsDir.projects.map((project) => ({
                  value: project.id,
                  label: project.name,
                }))}
                value={projectsDir.selectedProjectId ?? ""}
                onValueChange={(id) => {
                  projectsDir.setSelectedProjectId(id || null);
                }}
              />
            ) : null}
            <label className="space-field">
              <span>Titre de l’objectif</span>
              <input
                className="control-input"
                value={goalTitle}
                placeholder="Ex : Livrer lot M5"
                onChange={(e) => {
                  creationEdits.current.goal++;
                  setGoalTitle(e.currentTarget.value);
                }}
              />
            </label>
            <Button
              type="submit"
              className="control-button"
              isPending={cmd.state.kind === "submitting"}
              isDisabled={
                readOnlySession ||
                cmd.state.kind === "submitting" ||
                !projectsDir.selectedProjectId ||
                !goalTitle.trim()
              }
            >
              Créer l’objectif
            </Button>
          </form>
        ) : null}
      </div>

      {selectedProject ? (
        <section
          className="space-subcard space-mt-3"
          aria-label="Détail et révision du projet ou de l’objectif"
        >
          <div className="panel-header">
            <div>
              <strong>{selectedProject.name}</strong>
              {/* AUI-0801 : distingue chargement, erreur, cible introuvable et absence réelle d’objectif. */}
              <div className="space-muted">
                {goalsRead.state === "loading" && goals.length === 0 ? (
                  <span role="status">Chargement des objectifs…</span>
                ) : goalsRead.state === "error" && goals.length === 0 ? (
                  <span role="alert">
                    Impossible de charger les objectifs.{" "}
                    <Button className="control-button" onPress={refresh}>
                      Réessayer
                    </Button>
                  </span>
                ) : needsDirectGoalLookup && directGoalRead.state === "loading" ? (
                  <span role="status">Recherche de l’objectif demandé…</span>
                ) : directGoalReadFailed ? (
                  <span>Vérification de l’objectif demandé en échec</span>
                ) : directGoalWrongProject ? (
                  <span>Objectif demandé rattaché à un autre projet</span>
                ) : missingRequestedGoal ? (
                  <span>Objectif demandé introuvable</span>
                ) : selectedGoal ? (
                  selectedGoal.title
                ) : (
                  "Aucun objectif sur ce projet"
                )}
              </div>
            </div>
            {/* AUI-0800 / AUI-3845 / AUI-4695 : nommer l’objectif de façon constante et réserver sa mention à la présence d’un objectif modifiable. */}
            <Button
              className="control-button"
              aria-expanded={showInlineRevise}
              onPress={() => {
                if (showInlineRevise) {
                  saveCurrentGoalDraftIfDirty();
                  setShowInlineRevise(false);
                } else {
                  openInlineRevise();
                }
              }}
            >
              {readOnlySession
                ? showInlineRevise
                  ? "Fermer l’aperçu"
                  : selectedGoal
                    ? "Consulter le projet et l’objectif"
                    : "Consulter le projet"
                : showInlineRevise
                  ? "Fermer la modification"
                  : selectedGoal
                    ? "Modifier le projet ou l’objectif"
                    : "Modifier le projet"}
            </Button>
          </div>

          {directGoalReadFailed ? (
            <div
              className="space-error-box space-mt-2"
              role="alert"
              data-testid="direct-goal-read-error"
            >
              <span>
                Impossible de relire l’objectif demandé (
                <code className="mono">{selectedGoalId}</code>) : la vérification a échoué.
              </span>
              <div className="space-actions">
                <Button
                  className="control-button"
                  onPress={() => {
                    setDirectGoalRetry((n) => n + 1);
                  }}
                >
                  Réessayer la lecture
                </Button>
                {goals.length > 0 ? (
                  <Button
                    className="control-button"
                    onPress={() => {
                      setSelectedGoalId(null);
                    }}
                  >
                    Sélectionner un objectif disponible
                  </Button>
                ) : null}
              </div>
            </div>
          ) : directGoalWrongProject ? (
            <div
              className="space-warning-box space-mt-2"
              role="alert"
              data-testid="direct-goal-wrong-project"
            >
              <span>
                L’objectif demandé (<code className="mono">{selectedGoalId}</code>) appartient à un
                autre projet.
              </span>
              {goals.length > 0 ? (
                <Button
                  className="control-button"
                  onPress={() => {
                    setSelectedGoalId(null);
                  }}
                >
                  Sélectionner un objectif disponible
                </Button>
              ) : null}
            </div>
          ) : missingRequestedGoal ? (
            <div className="space-error-box space-mt-2" role="alert">
              <span>
                L’objectif demandé (<code className="mono">{selectedGoalId}</code>) est introuvable
                dans ce projet.
              </span>
              <div className="space-actions">
                <Button
                  className="control-button"
                  onPress={() => {
                    setDirectGoalRetry((n) => n + 1);
                  }}
                >
                  Réessayer la lecture
                </Button>
                {goals.length > 0 ? (
                  <Button
                    className="control-button"
                    onPress={() => {
                      setSelectedGoalId(null);
                    }}
                  >
                    Sélectionner un objectif disponible
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}

          {showInlineRevise && readOnlySession ? (
            <div className="space-mt-2 space-stack" data-testid="inline-revise-readonly-preview">
              <p className="space-muted">
                Consultation seule : les modifications sont désactivées pour cette session.
              </p>
              <dl className="space-kv-list">
                <div>
                  <dt>Projet</dt>
                  <dd>{selectedProject.name}</dd>
                </div>
                <div>
                  <dt>Description</dt>
                  <dd>{selectedProject.description || "—"}</dd>
                </div>
                <div>
                  <dt>Poids</dt>
                  <dd className="mono">{String(selectedProject.weight || 1)}</dd>
                </div>
                {selectedGoal ? (
                  <>
                    <div>
                      <dt>Objectif</dt>
                      <dd>{selectedGoal.title}</dd>
                    </div>
                    <div>
                      <dt>Politique de clôture</dt>
                      <dd>{formatEnumLabel(selectedGoal.completionPolicy)}</dd>
                    </div>
                    <div>
                      <dt>Référence technique de l’objectif</dt>
                      <dd className="mono">{selectedGoal.definitionRef || "—"}</dd>
                    </div>
                  </>
                ) : null}
              </dl>
            </div>
          ) : null}

          {showInlineRevise && !readOnlySession ? (
            <div className="space-mt-2" data-testid="inline-revise-panel">
              {remoteProjectNotice ? (
                <p className="badge badge-attention space-mb-2" role="status">
                  {remoteProjectNotice}
                </p>
              ) : null}
              <div className="space-form-grid">
                <label className="space-field">
                  <span>Nom mis à jour du projet</span>
                  <input
                    className="control-input"
                    value={editProjectName}
                    onChange={(e) => {
                      setDirtyProjectFields((prev) => ({ ...prev, name: Symbol() }));
                      setEditProjectName(e.currentTarget.value);
                    }}
                  />
                </label>
                <label className="space-field">
                  <span>Description du projet</span>
                  <input
                    className="control-input"
                    value={editProjectDesc}
                    onChange={(e) => {
                      setDirtyProjectFields((prev) => ({ ...prev, description: Symbol() }));
                      setEditProjectDesc(e.currentTarget.value);
                    }}
                  />
                </label>
                <label className="space-field">
                  <span>Poids (1..10)</span>
                  <input
                    type="number"
                    min={1}
                    max={10}
                    step={1}
                    className="control-input mono"
                    value={editProjectWeightText}
                    aria-invalid={projectWeightInvalid || undefined}
                    onChange={(e) => {
                      setDirtyProjectFields((prev) => ({ ...prev, weight: Symbol() }));
                      setEditProjectWeightText(e.currentTarget.value);
                    }}
                  />
                </label>
              </div>
              {projectWeightInvalid ? (
                <p className="space-error-box space-mt-1" role="alert">
                  Le poids doit être un entier compris entre 1 et 10.
                </p>
              ) : null}
              <div className="space-actions space-mt-2">
                <Button
                  className="control-button control-button-primary"
                  isPending={cmd.state.kind === "submitting"}
                  isDisabled={
                    cmd.state.kind === "submitting" ||
                    !editProjectName.trim() ||
                    projectWeightInvalid
                  }
                  onPress={() => {
                    if (cmd.state.kind === "submitting" || parsedProjectWeight === null) return;
                    submittedProjectDirtyRef.current = { ...dirtyProjectFields };
                    void cmd.submit("ReviseProject", {
                      projectId: selectedProject.id,
                      aggregateId: selectedProject.id,
                      expectedRevision: selectedProject.revision,
                      payload: {
                        name: editProjectName.trim(),
                        description: editProjectDesc.trim(),
                        weight: parsedProjectWeight,
                        primary_root_path: selectedProject.primaryRootPath,
                        sources: selectedProject.sources.map((s) => ({
                          kind: s.kind,
                          path_or_uri: s.pathOrUri,
                          label: s.label,
                          read_only: s.readOnly,
                        })),
                        repositories: selectedProject.repositories.map((r) => ({
                          repo_id: r.repoId,
                          root_path: r.rootPath,
                          default_branch: r.defaultBranch,
                        })),
                        settings_json: {},
                      },
                    });
                  }}
                >
                  Enregistrer projet
                </Button>
                {hasDirtyProject || hasDirtyGoal ? (
                  <Button
                    className="control-button"
                    onPress={() => {
                      syncProjectFormFields(selectedProject);
                      syncGoalFormFields(selectedGoal, { discardDraft: true });
                      setConflictTarget(null);
                    }}
                  >
                    Abandonner les modifications
                  </Button>
                ) : null}
                {conflictTarget === "project" ? (
                  <>
                    <Button
                      className="control-button"
                      onPress={() => {
                        refresh();
                      }}
                    >
                      Comparer à la révision relue
                    </Button>
                    <Button
                      className="control-button"
                      onPress={() => {
                        syncProjectFormFields(selectedProject);
                        setConflictTarget(null);
                      }}
                    >
                      Adopter la révision serveur
                    </Button>
                  </>
                ) : null}
              </div>

              {/* AUI-0803 : le comparatif de conflit projet inclut aussi le poids local et serveur. */}
              {conflictTarget === "project" ? (
                <div
                  className="space-warning-box space-mt-2"
                  role="status"
                  data-testid="revise-conflict-compare"
                >
                  <span>
                    Votre saisie projet : « {editProjectName} » (description : «{" "}
                    {editProjectDesc || "—"} », poids : {editProjectWeightText || "—"}) · Valeur
                    serveur actuelle (rév {String(selectedProject.revision)}) : «{" "}
                    {selectedProject.name} » (description : « {selectedProject.description || "—"}{" "}
                    », poids : {String(selectedProject.weight || 1)})
                  </span>
                </div>
              ) : null}

              {remoteGoalNotice ? (
                <p className="badge badge-attention space-mt-2" role="status">
                  {remoteGoalNotice}
                </p>
              ) : null}

              {goals.length > 0 && selectedGoal ? (
                <div className="space-form-grid space-mt-3">
                  <div className="space-stack">
                    <SmartField
                      label="Objectif sélectionné"
                      options={goals.map((goal) => ({ value: goal.goalId, label: goal.title }))}
                      value={selectedGoal.goalId}
                      onValueChange={(id) => {
                        selectGoalPreservingDraft(id);
                        syncGoalFormFields(goals.find((goal) => goal.goalId === id) ?? null);
                        setConflictTarget((previous) => (previous === "goal" ? null : previous));
                      }}
                    />
                    {goalsNextCursor ? (
                      <div className="space-actions">
                        <Button
                          className="control-button"
                          data-testid="project-detail-load-more-goals"
                          isPending={scopedExtraGoals?.loading === true}
                          isDisabled={scopedExtraGoals?.loading === true}
                          onPress={() => {
                            void loadMoreGoals();
                          }}
                        >
                          Charger plus d’objectifs
                        </Button>
                        {scopedExtraGoals?.error ? (
                          <span role="alert" className="space-muted">
                            Impossible de charger les objectifs suivants.
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <details className="ovpt-disclosure space-muted">
                    <summary>Référence technique de l’objectif</summary>
                    <label className="space-field">
                      <span>Référence de définition de l’objectif</span>
                      <input
                        className="control-input mono"
                        value={editGoalDefRef}
                        aria-invalid={goalDefRefClearedError || undefined}
                        onChange={(e) => {
                          setDirtyGoalFields((prev) => ({ ...prev, definitionRef: Symbol() }));
                          setEditGoalDefRef(e.currentTarget.value);
                        }}
                      />
                    </label>
                  </details>
                  <label className="space-field">
                    <span>Politique de clôture</span>
                    <select
                      className="control-input ovpt-select"
                      value={editGoalPolicy}
                      onChange={(e) => {
                        const val = e.currentTarget.value;
                        if (val === "mechanical" || val === "human" || val === "owner_agent") {
                          setDirtyGoalFields((prev) => ({ ...prev, completionPolicy: Symbol() }));
                          setEditGoalPolicy(val);
                        }
                      }}
                    >
                      <option value="human">Validation humaine</option>
                      <option value="mechanical">Clôture automatique</option>
                      <option value="owner_agent">Agent responsable</option>
                    </select>
                  </label>
                  <label className="space-field">
                    <span>Motif de la révision</span>
                    <input
                      className="control-input"
                      value={editGoalReason}
                      onChange={(e) => {
                        const value = e.currentTarget.value;
                        setReasons((prev) => {
                          const next = new Map(prev);
                          next.set(selectedGoal.goalId, value);
                          return next;
                        });
                      }}
                    />
                  </label>
                </div>
              ) : goalsNextCursor ? (
                <div className="space-actions space-mt-3">
                  <Button
                    className="control-button"
                    data-testid="project-detail-load-more-goals"
                    isPending={scopedExtraGoals?.loading === true}
                    isDisabled={scopedExtraGoals?.loading === true}
                    onPress={() => {
                      void loadMoreGoals();
                    }}
                  >
                    Charger plus d’objectifs
                  </Button>
                  {scopedExtraGoals?.error ? (
                    <span role="alert" className="space-muted">
                      Impossible de charger les objectifs suivants.
                    </span>
                  ) : null}
                </div>
              ) : null}

              {goalDefRefClearedError ? (
                <p className="space-error-box space-mt-2" role="alert">
                  La référence de l’objectif ne peut pas être vide : conservez ou remplacez sa
                  valeur.
                </p>
              ) : null}

              {selectedGoal ? (
                <div className="space-actions space-mt-2">
                  <Button
                    className="control-button"
                    isPending={cmd.state.kind === "submitting"}
                    isDisabled={
                      cmd.state.kind === "submitting" ||
                      goalDefRefClearedError ||
                      (!editGoalReason.trim() && !editGoalDefRef.trim())
                    }
                    onPress={() => {
                      if (cmd.state.kind === "submitting" || goalDefRefClearedError) return;
                      submittedGoalDirtyRef.current = { ...dirtyGoalFields };
                      submittedGoalIdRef.current = selectedGoal.goalId;
                      const defTrim = editGoalDefRef.trim();
                      const reasonTrim = editGoalReason.trim() || "Révision de l’objectif";
                      void cmd.submit("ReviseGoal", {
                        projectId: selectedGoal.projectId,
                        aggregateId: selectedGoal.goalId,
                        expectedRevision: selectedGoal.revision,
                        payload: {
                          ...(defTrim ? { definition_ref: defTrim } : {}),
                          completion_policy: editGoalPolicy,
                          reason: reasonTrim,
                        },
                      });
                    }}
                  >
                    Enregistrer l’objectif
                  </Button>
                  {!editGoalReason.trim() && !editGoalDefRef.trim() && !goalDefRefClearedError ? (
                    <span className="space-muted">
                      Renseignez un motif de révision pour enregistrer l’objectif.
                    </span>
                  ) : null}
                  {conflictTarget === "goal" ? (
                    <>
                      <Button
                        className="control-button"
                        onPress={() => {
                          refresh();
                        }}
                      >
                        Comparer à la révision relue
                      </Button>
                      <Button
                        className="control-button"
                        onPress={() => {
                          syncGoalFormFields(selectedGoal, { discardDraft: true });
                          setConflictTarget(null);
                        }}
                      >
                        Adopter la révision serveur
                      </Button>
                    </>
                  ) : null}
                </div>
              ) : null}

              {conflictTarget === "goal" && selectedGoal ? (
                <div
                  className="space-warning-box space-mt-2"
                  role="status"
                  data-testid="revise-conflict-compare"
                >
                  <span>
                    Votre saisie pour cet objectif « {editGoalDefRef} » (
                    {formatEnumLabel(editGoalPolicy)}) · Valeur serveur actuelle (rév{" "}
                    {String(selectedGoal.revision)}) : « {selectedGoal.definitionRef} » (
                    {formatEnumLabel(selectedGoal.completionPolicy)})
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      <CommandFeedbackBox
        state={cmd.state}
        testId="overview-command-feedback"
        onRetryPreserved={() => {
          void cmd.retryPreserved();
        }}
        onInspectReceipt={() => {
          void cmd.inspectReceipt();
        }}
      />
    </section>
  );
}
