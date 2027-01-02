// SPDX-License-Identifier: Apache-2.0

import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Dialog, Heading, Modal, ModalOverlay } from "react-aria-components";
import { SmartField } from "../../components/SmartField";
import { workflowLabel } from "../../components/workflows/workflowGraphModel";
import { list, projectChoices, record, text } from "../../ipc/projections";
import type { GuiQueryInput, TransportAdapter } from "../../ipc/types";
import { useIpcRead } from "../../ipc/useIpcRead";
import { isValidUuid } from "../shared";
import { optionalText, referenceKey, type ChatReference } from "./chatViews";
import { useSearchTerm } from "./useSearchTerm";
import { t, useI18n, createLocalizedMap } from "../../i18n";
import { UiCheckbox } from "../../components/ui/UiCheckbox";

type PagedReferences = {
  items: ChatReference[];
  nextCursor: string | null;
};

type KnowledgePage = PagedReferences & {
  coverageStatus: string | null;
  freshnessStatus: string | null;
  limitations: string[];
};

const FRESHNESS_LABELS: ReadonlyMap<string, string> = createLocalizedMap([
  ["stale", "ui.spaces.chat.ChatReferencePicker.perimee_ad0234"],
  ["unknown", "ui.spaces.chat.ChatReferencePicker.fraicheur_inconnue_eb5014"],
  ["unavailable", "ui.spaces.chat.ChatReferencePicker.index_indisponible_48a325"],
]);

const COVERAGE_LABELS: ReadonlyMap<string, string> = createLocalizedMap([
  ["partial", "ui.spaces.chat.ChatReferencePicker.couverture_partielle_de_l_in_acc85b"],
  ["stale", "ui.spaces.chat.ChatReferencePicker.index_de_connaissances_perim_074946"],
  ["unavailable", "ui.spaces.chat.ChatReferencePicker.index_de_connaissances_indis_385a92"],
]);

const WORKFLOW_STATUS_LABELS: ReadonlyMap<string, string> = createLocalizedMap([
  ["published", "ui.spaces.chat.ChatReferencePicker.publie_bf5040"],
  ["deprecated", "ui.spaces.chat.ChatReferencePicker.obsolete_6037f4"],
  ["revoked", "ui.spaces.chat.ChatReferencePicker.revoque_0f3732"],
  ["draft", "ui.spaces.chat.ChatReferencePicker.brouillon_8ffb91"],
]);

type ExtraPageState = {
  items: ChatReference[];
  nextCursor: string | null;
  consumedCursors: readonly string[];
  stagnant: boolean;
  loaded: boolean;
  loading: boolean;
  error: boolean;
};

type ExtraKnowledgePageState = ExtraPageState & {
  coverageStatuses: string[];
  freshnessStatuses: string[];
  limitations: string[];
};

const INITIAL_EXTRA_PAGE: ExtraPageState = {
  items: [],
  nextCursor: null,
  consumedCursors: [],
  stagnant: false,
  loaded: false,
  loading: false,
  error: false,
};

const INITIAL_EXTRA_KNOWLEDGE_PAGE: ExtraKnowledgePageState = {
  ...INITIAL_EXTRA_PAGE,
  coverageStatuses: [],
  freshnessStatuses: [],
  limitations: [],
};

function projectReferences(value: unknown): ChatReference[] {
  return projectChoices(value).map(({ id, name }) => ({
    label: name,
    description: t("ui.components.WorkflowRunPanel.projet_a9de3a"),
    attachment: { kind: "project", id },
  }));
}

function workflowReferences(value: unknown): PagedReferences {
  const rec = record(value);
  return {
    items: list(rec.items).map((item) => {
      const fields = record(item);
      const workflowId = text(fields.workflow_id);
      const versionId = text(fields.workflow_version_id);
      const explicitName = optionalText(fields.name) ?? optionalText(fields.title);
      const status = optionalText(fields.status);
      const digest = optionalText(fields.digest);
      const shortUuid =
        workflowId.length > 12 ? `${workflowId.slice(0, 8)}…${workflowId.slice(-4)}` : workflowId;
      const baseLabel =
        explicitName ??
        (isValidUuid(workflowId) ? `Workflow #${shortUuid}` : workflowLabel(workflowId));
      const localizedStatus = status ? (WORKFLOW_STATUS_LABELS.get(status) ?? status) : null;
      const label = localizedStatus ? `${baseLabel} (${localizedStatus})` : baseLabel;
      const descParts = [
        `Workflow · version ${String(fields.version)}`,
        digest
          ? digest.slice(0, 14)
          : t("ui.spaces.chat.ChatReferencePicker.ref_p0_8df014", { p0: versionId.slice(0, 8) }),
      ].filter((part): part is string => Boolean(part));
      return {
        label,
        description: descParts.join(" · "),
        keywords: [
          workflowId,
          versionId,
          ...(localizedStatus ? [localizedStatus] : []),
          ...(digest ? [digest] : []),
        ],
        attachment: {
          kind: "workflow_version",
          id: versionId,
          version: String(fields.version),
          ...(digest === null ? {} : { digest }),
        },
      };
    }),
    nextCursor: optionalText(rec.next_cursor),
  };
}

function skillReferences(value: unknown): PagedReferences {
  const rec = record(value);
  return {
    items: list(rec.items).flatMap((item) => {
      const fields = record(item);
      const id = optionalText(fields.version_id);
      return id === null
        ? []
        : [
            {
              label: text(fields.id),
              description: t("ui.spaces.chat.ChatReferencePicker.competence_version_p0_4d2fbf", {
                p0: String(fields.version),
              }),
              attachment: { kind: "skill_version", id, version: String(fields.version) },
            },
          ];
    }),
    nextCursor: optionalText(rec.next_cursor),
  };
}

function knowledgeReferences(value: unknown): KnowledgePage {
  const rec = record(value);
  const rawLimitations = Array.isArray(rec.limitations)
    ? rec.limitations.filter(
        (entry): entry is string => typeof entry === "string" && entry.trim() !== "",
      )
    : [];
  return {
    items: list(rec.items).map((item) => {
      const fields = record(item);
      const freshness = optionalText(fields.freshness);
      const confidence = optionalText(fields.confidence);
      const descParts = [t("ui.spaces.chat.ChatReferencePicker.connaissance_singulier")];
      const freshnessLabel = freshness ? FRESHNESS_LABELS.get(freshness) : undefined;
      if (freshnessLabel) {
        descParts.push(freshnessLabel);
      }
      if (confidence === "inferred") {
        descParts.push(t("ui.spaces.chat.ChatReferencePicker.inferee_5144a4"));
      } else if (confidence === "unverified") {
        descParts.push(t("ui.spaces.chat.ChatReferencePicker.non_verifiee_d7322e"));
      }
      return {
        label: text(fields.title),
        description: descParts.join(" · "),
        attachment: { kind: text(fields.kind), id: text(fields.entry_id) },
      };
    }),
    nextCursor: optionalText(rec.next_cursor),
    coverageStatus: optionalText(rec.coverage_status),
    freshnessStatus: optionalText(rec.freshness_status),
    limitations: rawLimitations,
  };
}

export function ChatReferencePicker({
  transport,
  projectId,
  onSelect,
  onSelectMany,
  onClose,
}: {
  transport: TransportAdapter;
  projectId: string | null;
  onSelect: (reference: ChatReference) => void;
  onSelectMany?: (references: readonly ChatReference[]) => void;
  onClose: () => void;
}) {
  useI18n();
  const [input, setInput] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<
    "all" | "skills" | "workflows" | "knowledge" | "projects"
  >("all");
  const [selectedRefs, setSelectedRefs] = useState<ReadonlyMap<string, ChatReference>>(
    () => new Map(),
  );
  const term = useSearchTerm(input);
  const [attempts, setAttempts] = useState({
    projects: 0,
    workflows: 0,
    skills: 0,
    knowledge: 0,
  });
  const [extraWorkflows, setExtraWorkflows] = useState<ExtraPageState>(INITIAL_EXTRA_PAGE);
  const [extraSkills, setExtraSkills] = useState<ExtraPageState>(INITIAL_EXTRA_PAGE);
  const [extraKnowledge, setExtraKnowledge] = useState<ExtraKnowledgePageState>(
    INITIAL_EXTRA_KNOWLEDGE_PAGE,
  );

  const workflowsGenRef = useRef(0);
  const skillsGenRef = useRef(0);
  const knowledgeGenRef = useRef(0);

  useEffect(() => {
    workflowsGenRef.current += 1;
    setExtraWorkflows(INITIAL_EXTRA_PAGE);
  }, [projectId, attempts.workflows]);

  useEffect(() => {
    setSelectedRefs(new Map());
  }, [projectId]);

  useEffect(() => {
    skillsGenRef.current += 1;
    setExtraSkills(INITIAL_EXTRA_PAGE);
  }, [projectId, term, attempts.skills]);

  useEffect(() => {
    knowledgeGenRef.current += 1;
    setExtraKnowledge(INITIAL_EXTRA_KNOWLEDGE_PAGE);
  }, [projectId, term, attempts.knowledge]);

  useEffect(() => {
    return () => {
      workflowsGenRef.current += 1;
      skillsGenRef.current += 1;
      knowledgeGenRef.current += 1;
    };
  }, []);

  const projectRequest = useMemo<GuiQueryInput | null>(
    () => (projectId === null ? null : { project_id: projectId, payload: {} }),
    [projectId],
  );
  const workflowRequest = useMemo<GuiQueryInput | null>(
    () => (projectId === null ? null : { project_id: projectId, payload: { page_size: 100 } }),
    [projectId],
  );
  const searchRequest = useMemo<GuiQueryInput>(
    () => ({ project_id: projectId, payload: { query: term, page_size: 25 } }),
    [projectId, term],
  );

  const projects = useIpcRead(
    transport,
    "ListProjects",
    projectRequest,
    projectReferences,
    attempts.projects,
  );
  const workflows = useIpcRead(
    transport,
    "ListWorkflows",
    workflowRequest,
    workflowReferences,
    attempts.workflows,
  );
  const skills = useIpcRead(
    transport,
    "SearchSkills",
    searchRequest,
    skillReferences,
    attempts.skills,
  );
  const knowledge = useIpcRead(
    transport,
    "SearchKnowledge",
    projectId === null ? null : searchRequest,
    knowledgeReferences,
    attempts.knowledge,
  );

  const activeSources =
    projectId === null
      ? [{ key: "skills" as const, label: t("nav.enterprise.skills"), state: skills.state }]
      : [
          {
            key: "projects" as const,
            label: t("ui.spaces.OverviewSpace.projets_b1e8cd"),
            state: projects.state,
          },
          { key: "workflows" as const, label: "Workflows", state: workflows.state },
          { key: "skills" as const, label: t("nav.enterprise.skills"), state: skills.state },
          {
            key: "knowledge" as const,
            label: t("ui.ipc.router.connaissances_ca209b"),
            state: knowledge.state,
          },
        ];
  const failedSources = activeSources.filter((src) => src.state === "error");
  const allFailed = failedSources.length > 0 && failedSources.length === activeSources.length;

  const workflowNextCursor = extraWorkflows.loaded
    ? extraWorkflows.nextCursor
    : workflows.state === "ready"
      ? workflows.data.nextCursor
      : null;
  const skillsNextCursor = extraSkills.loaded
    ? extraSkills.nextCursor
    : skills.state === "ready"
      ? skills.data.nextCursor
      : null;
  const knowledgeNextCursor = extraKnowledge.loaded
    ? extraKnowledge.nextCursor
    : knowledge.state === "ready"
      ? knowledge.data.nextCursor
      : null;

  async function loadMoreWorkflows() {
    if (!projectId || !workflowNextCursor || extraWorkflows.loading) return;
    if (extraWorkflows.consumedCursors.includes(workflowNextCursor)) {
      setExtraWorkflows((prev) => ({ ...prev, nextCursor: null, stagnant: true }));
      return;
    }
    const usedCursor = workflowNextCursor;
    const gen = workflowsGenRef.current;
    setExtraWorkflows((prev) => ({ ...prev, loading: true, error: false }));
    try {
      const { result } = await transport.executeQuery("ListWorkflows", {
        project_id: projectId,
        payload: { page_size: 100, opaque_cursor: usedCursor },
      });
      if (workflowsGenRef.current !== gen) return;
      const page = workflowReferences(result);
      setExtraWorkflows((prev) => {
        const consumedCursors = prev.consumedCursors.includes(usedCursor)
          ? prev.consumedCursors
          : [...prev.consumedCursors, usedCursor];
        const stagnant = page.nextCursor !== null && consumedCursors.includes(page.nextCursor);
        return {
          items: [...prev.items, ...page.items],
          nextCursor: stagnant ? null : page.nextCursor,
          consumedCursors,
          stagnant,
          loaded: true,
          loading: false,
          error: false,
        };
      });
    } catch {
      if (workflowsGenRef.current !== gen) return;
      setExtraWorkflows((prev) => ({ ...prev, loading: false, error: true }));
    }
  }

  async function loadMoreSkills() {
    if (!skillsNextCursor || extraSkills.loading) return;
    if (extraSkills.consumedCursors.includes(skillsNextCursor)) {
      setExtraSkills((prev) => ({ ...prev, nextCursor: null, stagnant: true }));
      return;
    }
    const usedCursor = skillsNextCursor;
    const gen = skillsGenRef.current;
    setExtraSkills((prev) => ({ ...prev, loading: true, error: false }));
    try {
      const { result } = await transport.executeQuery("SearchSkills", {
        project_id: projectId,
        payload: { query: term, page_size: 25, opaque_cursor: usedCursor },
      });
      if (skillsGenRef.current !== gen) return;
      const page = skillReferences(result);
      setExtraSkills((prev) => {
        const consumedCursors = prev.consumedCursors.includes(usedCursor)
          ? prev.consumedCursors
          : [...prev.consumedCursors, usedCursor];
        const stagnant = page.nextCursor !== null && consumedCursors.includes(page.nextCursor);
        return {
          items: [...prev.items, ...page.items],
          nextCursor: stagnant ? null : page.nextCursor,
          consumedCursors,
          stagnant,
          loaded: true,
          loading: false,
          error: false,
        };
      });
    } catch {
      if (skillsGenRef.current !== gen) return;
      setExtraSkills((prev) => ({ ...prev, loading: false, error: true }));
    }
  }

  async function loadMoreKnowledge() {
    if (!projectId || !knowledgeNextCursor || extraKnowledge.loading) return;
    if (extraKnowledge.consumedCursors.includes(knowledgeNextCursor)) {
      setExtraKnowledge((prev) => ({ ...prev, nextCursor: null, stagnant: true }));
      return;
    }
    const usedCursor = knowledgeNextCursor;
    const gen = knowledgeGenRef.current;
    setExtraKnowledge((prev) => ({ ...prev, loading: true, error: false }));
    try {
      const { result } = await transport.executeQuery("SearchKnowledge", {
        project_id: projectId,
        payload: { query: term, page_size: 25, opaque_cursor: usedCursor },
      });
      if (knowledgeGenRef.current !== gen) return;
      const page = knowledgeReferences(result);
      setExtraKnowledge((prev) => {
        const consumedCursors = prev.consumedCursors.includes(usedCursor)
          ? prev.consumedCursors
          : [...prev.consumedCursors, usedCursor];
        const stagnant = page.nextCursor !== null && consumedCursors.includes(page.nextCursor);
        return {
          items: [...prev.items, ...page.items],
          nextCursor: stagnant ? null : page.nextCursor,
          consumedCursors,
          stagnant,
          coverageStatuses:
            page.coverageStatus && !prev.coverageStatuses.includes(page.coverageStatus)
              ? [...prev.coverageStatuses, page.coverageStatus]
              : prev.coverageStatuses,
          freshnessStatuses:
            page.freshnessStatus && !prev.freshnessStatuses.includes(page.freshnessStatus)
              ? [...prev.freshnessStatuses, page.freshnessStatus]
              : prev.freshnessStatuses,
          limitations: [
            ...prev.limitations,
            ...page.limitations.filter((lim) => !prev.limitations.includes(lim)),
          ],
          loaded: true,
          loading: false,
          error: false,
        };
      });
    } catch {
      if (knowledgeGenRef.current !== gen) return;
      setExtraKnowledge((prev) => ({ ...prev, loading: false, error: true }));
    }
  }

  const allItems = useMemo<ChatReference[]>(
    () => [
      ...(projectId !== null && projects.state === "ready" ? projects.data : []),
      ...(projectId !== null && workflows.state === "ready" ? workflows.data.items : []),
      ...extraWorkflows.items,
      ...(skills.state === "ready" ? skills.data.items : []),
      ...extraSkills.items,
      ...(projectId !== null && knowledge.state === "ready" ? knowledge.data.items : []),
      ...extraKnowledge.items,
    ],
    [
      extraKnowledge.items,
      extraSkills.items,
      extraWorkflows.items,
      knowledge,
      projectId,
      projects,
      skills,
      workflows,
    ],
  );
  const options = new Map(
    allItems.map((reference) => [referenceKey(reference.attachment), reference]),
  );

  const knowledgeWarnings: string[] = [];
  const pushUniqueWarning = (warning: string) => {
    if (!knowledgeWarnings.includes(warning)) {
      knowledgeWarnings.push(warning);
    }
  };
  if (projectId !== null && knowledge.state === "ready") {
    const allCoverageStatuses = [
      ...(knowledge.data.coverageStatus ? [knowledge.data.coverageStatus] : []),
      ...extraKnowledge.coverageStatuses,
    ];
    for (const status of allCoverageStatuses) {
      const covLabel = COVERAGE_LABELS.get(status);
      if (covLabel) pushUniqueWarning(covLabel);
    }
    const allFreshnessStatuses = [
      ...(knowledge.data.freshnessStatus ? [knowledge.data.freshnessStatus] : []),
      ...extraKnowledge.freshnessStatuses,
    ];
    for (const status of allFreshnessStatuses) {
      const freshLabel = FRESHNESS_LABELS.get(status);
      if (freshLabel && !knowledgeWarnings.some((w) => w.includes(freshLabel))) {
        pushUniqueWarning(`connaissances : ${freshLabel}`);
      }
    }
    for (const lim of [...knowledge.data.limitations, ...extraKnowledge.limitations]) {
      pushUniqueWarning(lim);
    }
  }

  const filteredItems = useMemo(() => {
    const projectItems = projectId !== null && projects.state === "ready" ? projects.data : [];
    const workflowItems = [
      ...(projectId !== null && workflows.state === "ready" ? workflows.data.items : []),
      ...extraWorkflows.items,
    ];
    const skillItems = [
      ...(skills.state === "ready" ? skills.data.items : []),
      ...extraSkills.items,
    ];
    const knowledgeItems = [
      ...(projectId !== null && knowledge.state === "ready" ? knowledge.data.items : []),
      ...extraKnowledge.items,
    ];
    let listByCategory: ChatReference[];
    switch (categoryFilter) {
      case "projects":
        listByCategory = projectItems;
        break;
      case "workflows":
        listByCategory = workflowItems;
        break;
      case "skills":
        listByCategory = skillItems;
        break;
      case "knowledge":
        listByCategory = knowledgeItems;
        break;
      default:
        listByCategory = allItems;
    }
    const q = term.trim().toLowerCase();
    if (!q) return listByCategory;
    return listByCategory.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.attachment.id.toLowerCase().includes(q) ||
        (item.keywords?.some((kw) => kw.toLowerCase().includes(q)) ?? false),
    );
  }, [
    allItems,
    categoryFilter,
    extraKnowledge.items,
    extraSkills.items,
    extraWorkflows.items,
    knowledge,
    projectId,
    projects,
    skills,
    term,
    workflows,
  ]);

  const toggleMultiSelection = (key: string, reference: ChatReference) => {
    setSelectedRefs((prev) => {
      const next = new Map(prev);
      if (next.has(key)) next.delete(key);
      else next.set(key, reference);
      return next;
    });
  };

  const confirmMultiSelection = () => {
    const chosen: ChatReference[] = [];
    for (const [key, savedRef] of selectedRefs) {
      chosen.push(options.get(key) ?? savedRef);
    }
    if (chosen.length === 0) return;
    if (onSelectMany) {
      onSelectMany(chosen);
    } else {
      for (const ref of chosen) {
        onSelect(ref);
      }
    }
  };

  const showWorkflowMore =
    (categoryFilter === "all" || categoryFilter === "workflows") && Boolean(workflowNextCursor);
  const showSkillsMore =
    (categoryFilter === "all" || categoryFilter === "skills") && Boolean(skillsNextCursor);
  const showKnowledgeMore =
    (categoryFilter === "all" || categoryFilter === "knowledge") && Boolean(knowledgeNextCursor);
  const hasVisibleStagnantPagination =
    ((categoryFilter === "all" || categoryFilter === "workflows") && extraWorkflows.stagnant) ||
    ((categoryFilter === "all" || categoryFilter === "skills") && extraSkills.stagnant) ||
    ((categoryFilter === "all" || categoryFilter === "knowledge") && extraKnowledge.stagnant);

  return (
    <ModalOverlay
      className="chat-overlay"
      isOpen
      isDismissable
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal className="chat-dialog-shell">
        <Dialog
          className="chat-dialog"
          data-testid="chat-reference-picker-dialog-connaissances-couverture-ou"
        >
          <Heading slot="title">{t("ui.spaces.ChatSpace.ajouter_une_reference_ccaa72")}</Heading>
          <div
            className="space-actions"
            role="group"
            aria-label={t("ui.spaces.chat.ChatReferencePicker.rechercher_une_reference_def5a7")}
            data-testid="chat-ref-category-filters"
          >
            {(
              [
                ["all", t("m321.chat.refFilterAll")],
                ["skills", t("m321.chat.refFilterSkills")],
                ...(projectId !== null
                  ? ([
                      ["workflows", t("m321.chat.refFilterWorkflows")],
                      ["knowledge", t("m321.chat.refFilterKnowledge")],
                      ["projects", t("m321.chat.refFilterProjects")],
                    ] as const)
                  : []),
              ] as const
            ).map(([cat, label]) => (
              <button
                key={cat}
                type="button"
                className={
                  categoryFilter === cat
                    ? "control-button control-button-primary"
                    : "control-button"
                }
                data-testid={`chat-ref-filter-${cat}`}
                aria-pressed={categoryFilter === cat}
                onClick={() => {
                  setCategoryFilter(cat);
                }}
              >
                {label}
              </button>
            ))}
          </div>
          <SmartField
            label={t("ui.spaces.chat.ChatReferencePicker.rechercher_une_reference_def5a7")}
            options={filteredItems.map((reference) => ({
              value: referenceKey(reference.attachment),
              label: reference.label,
              description: reference.description,
              keywords: [reference.attachment.id, ...(reference.keywords ?? [])],
            }))}
            value=""
            loading={activeSources.some((src) => src.state === "loading")}
            emptyMessage={
              allFailed
                ? t("ui.spaces.chat.ChatReferencePicker.impossible_de_charger_les_so_474dff")
                : projectId === null
                  ? t("ui.spaces.chat.ChatReferencePicker.aucune_competence_disponible_00796c")
                  : t("ui.spaces.chat.ChatReferencePicker.aucune_reference_lisible_pou_8cd31e")
            }
            placeholder={
              projectId === null
                ? t("ui.spaces.chat.ChatReferencePicker.rechercher_une_competence_e7d4ea")
                : t("ui.spaces.chat.ChatReferencePicker.projet_workflow_competence_d_e5d1ca")
            }
            onInputChange={setInput}
            onValueChange={(value) => {
              const reference = options.get(value);
              if (reference) onSelect(reference);
            }}
            testId="chat-reference-picker-field-rechercher-une-reference"
          />
          {filteredItems.length > 0 ? (
            <ul
              className="space-list chat-ref-multi-list"
              data-testid="chat-ref-multi-list"
              onScroll={(event) => {
                const el = event.currentTarget;
                if (el.scrollTop + el.clientHeight < el.scrollHeight - 24) return;
                if (
                  (categoryFilter === "all" || categoryFilter === "workflows") &&
                  workflowNextCursor &&
                  !extraWorkflows.loading
                ) {
                  void loadMoreWorkflows();
                }
                if (
                  (categoryFilter === "all" || categoryFilter === "skills") &&
                  skillsNextCursor &&
                  !extraSkills.loading
                ) {
                  void loadMoreSkills();
                }
                if (
                  (categoryFilter === "all" || categoryFilter === "knowledge") &&
                  knowledgeNextCursor &&
                  !extraKnowledge.loading
                ) {
                  void loadMoreKnowledge();
                }
              }}
            >
              {filteredItems.map((reference) => {
                const key = referenceKey(reference.attachment);
                const checked = selectedRefs.has(key);
                const checkboxId = `chat-ref-item-${reference.attachment.kind}-${reference.attachment.id}`;
                return (
                  <li key={key} className="space-list-row">
                    <label className="space-checkbox" htmlFor={checkboxId}>
                      <UiCheckbox
                        id={checkboxId}
                        aria-label={reference.label}
                        data-testid={`chat-ref-checkbox-${reference.attachment.id}`}
                        checked={checked}
                        onChange={() => {
                          toggleMultiSelection(key, reference);
                        }}
                      />
                      <span>
                        <strong>{reference.label}</strong>
                        <span className="chat-muted"> · {reference.description}</span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          ) : null}
          {knowledgeWarnings.length > 0 ? (
            <p
              className="chat-muted"
              role="status"
              data-testid="chat-reference-picker-alert-connaissances-couverture-ou"
            >
              {t("ui.spaces.chat.ChatReferencePicker.connaissances_couverture_ou__45b0fb")}{" "}
              {knowledgeWarnings.join(" · ")}.
            </p>
          ) : null}
          {failedSources.length > 0 ? (
            <div
              className="chat-inline"
              role="alert"
              data-testid="chat-reference-picker-alert-item-l678"
            >
              <p className="chat-muted">
                {allFailed
                  ? t("ui.spaces.chat.ChatReferencePicker.impossible_de_lire_les_refer_f55719", {
                      p0: failedSources.map((s) => s.label).join(", "),
                    })
                  : t("ui.spaces.chat.ChatReferencePicker.sources_indisponibles_p0_119475", {
                      p0: failedSources.map((s) => s.label).join(", "),
                    })}
              </p>
              <Button
                className="chat-text-button"
                onPress={() => {
                  setAttempts((prev) => ({
                    projects: failedSources.some((s) => s.key === "projects")
                      ? prev.projects + 1
                      : prev.projects,
                    workflows: failedSources.some((s) => s.key === "workflows")
                      ? prev.workflows + 1
                      : prev.workflows,
                    skills: failedSources.some((s) => s.key === "skills")
                      ? prev.skills + 1
                      : prev.skills,
                    knowledge: failedSources.some((s) => s.key === "knowledge")
                      ? prev.knowledge + 1
                      : prev.knowledge,
                  }));
                }}
                data-testid="chat-reference-picker-btn-reessayer-les-sources-en-ech"
              >
                {t("ui.spaces.chat.ChatReferencePicker.reessayer_les_sources_en_ech_9a37ce")}{" "}
              </Button>
            </div>
          ) : null}
          {showWorkflowMore || showSkillsMore || showKnowledgeMore ? (
            <div className="chat-inline">
              {showWorkflowMore ? (
                <Button
                  className="chat-text-button"
                  isDisabled={extraWorkflows.loading}
                  onPress={() => {
                    void loadMoreWorkflows();
                  }}
                  data-testid="chat-reference-picker-btn-charger-plus-de-workflows"
                >
                  {extraWorkflows.loading
                    ? t("m321.chat.refScrollLoading")
                    : t("ui.spaces.chat.ChatReferencePicker.charger_plus_de_workflows_4020f0")}
                </Button>
              ) : null}
              {showSkillsMore ? (
                <Button
                  className="chat-text-button"
                  isDisabled={extraSkills.loading}
                  onPress={() => {
                    void loadMoreSkills();
                  }}
                  data-testid="chat-reference-picker-btn-charger-plus-de-competences"
                >
                  {extraSkills.loading
                    ? t("m321.chat.refScrollLoading")
                    : t("ui.spaces.chat.ChatReferencePicker.charger_plus_de_competences_fb3cc8")}
                </Button>
              ) : null}
              {showKnowledgeMore ? (
                <Button
                  className="chat-text-button"
                  isDisabled={extraKnowledge.loading}
                  onPress={() => {
                    void loadMoreKnowledge();
                  }}
                  data-testid="chat-reference-picker-btn-charger-plus-de-connaissance"
                >
                  {extraKnowledge.loading
                    ? t("m321.chat.refScrollLoading")
                    : t("ui.spaces.chat.ChatReferencePicker.charger_plus_de_connaissance_891e83")}
                </Button>
              ) : null}
            </div>
          ) : null}
          {hasVisibleStagnantPagination ? (
            <p
              className="chat-muted"
              role="status"
              data-testid="chat-reference-picker-alert-pagination-stagnante"
            >
              {t("ui.spaces.chat.ChatReferencePicker.pagination_stagnante")}
            </p>
          ) : null}
          {extraWorkflows.error || extraSkills.error || extraKnowledge.error ? (
            <p
              className="chat-muted"
              role="alert"
              data-testid="chat-reference-picker-alert-impossible-de-charger-la-pag"
            >
              {t("ui.spaces.chat.ChatReferencePicker.impossible_de_charger_la_pag_85f3f9")}{" "}
            </p>
          ) : null}
          <div className="space-actions">
            {selectedRefs.size > 0 ? (
              <Button
                className="control-button control-button-primary"
                data-testid="chat-ref-confirm-multi"
                onPress={confirmMultiSelection}
              >
                {t("m321.chat.refAttachCount", { count: String(selectedRefs.size) })}
              </Button>
            ) : null}
            <Button
              className="control-button"
              onPress={onClose}
              data-testid="chat-reference-picker-btn-close"
            >
              {t("shell.close")}{" "}
            </Button>
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
