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

type PagedReferences = {
  items: ChatReference[];
  nextCursor: string | null;
};

type KnowledgePage = PagedReferences & {
  coverageStatus: string | null;
  freshnessStatus: string | null;
  limitations: string[];
};

const FRESHNESS_LABELS: ReadonlyMap<string, string> = new Map([
  ["stale", "périmée"],
  ["unknown", "fraîcheur inconnue"],
  ["unavailable", "index indisponible"],
]);

const COVERAGE_LABELS: ReadonlyMap<string, string> = new Map([
  ["partial", "couverture partielle de l’index"],
  ["stale", "index de connaissances périmé"],
  ["unavailable", "index de connaissances indisponible"],
]);

const WORKFLOW_STATUS_LABELS: ReadonlyMap<string, string> = new Map([
  ["published", "publié"],
  ["deprecated", "obsolète"],
  ["revoked", "révoqué"],
  ["draft", "brouillon"],
]);

type ExtraPageState = {
  items: ChatReference[];
  nextCursor: string | null;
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
    description: "Projet",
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
        digest ? digest.slice(0, 14) : `réf. ${versionId.slice(0, 8)}`,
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
              description: `Compétence · version ${String(fields.version)}`,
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
      const descParts = ["Connaissance"];
      const freshnessLabel = freshness ? FRESHNESS_LABELS.get(freshness) : undefined;
      if (freshnessLabel) {
        descParts.push(freshnessLabel);
      }
      if (confidence === "inferred") {
        descParts.push("inférée");
      } else if (confidence === "unverified") {
        descParts.push("non vérifiée");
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
  onClose,
}: {
  transport: TransportAdapter;
  projectId: string | null;
  onSelect: (reference: ChatReference) => void;
  onClose: () => void;
}) {
  const [input, setInput] = useState("");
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
      ? [{ key: "skills" as const, label: "Compétences", state: skills.state }]
      : [
          { key: "projects" as const, label: "Projets", state: projects.state },
          { key: "workflows" as const, label: "Workflows", state: workflows.state },
          { key: "skills" as const, label: "Compétences", state: skills.state },
          { key: "knowledge" as const, label: "Connaissances", state: knowledge.state },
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
    const gen = workflowsGenRef.current;
    setExtraWorkflows((prev) => ({ ...prev, loading: true, error: false }));
    try {
      const { result } = await transport.executeQuery("ListWorkflows", {
        project_id: projectId,
        payload: { page_size: 100, opaque_cursor: workflowNextCursor },
      });
      if (workflowsGenRef.current !== gen) return;
      const page = workflowReferences(result);
      setExtraWorkflows((prev) => ({
        items: [...prev.items, ...page.items],
        nextCursor: page.nextCursor,
        loaded: true,
        loading: false,
        error: false,
      }));
    } catch {
      if (workflowsGenRef.current !== gen) return;
      setExtraWorkflows((prev) => ({ ...prev, loading: false, error: true }));
    }
  }

  async function loadMoreSkills() {
    if (!skillsNextCursor || extraSkills.loading) return;
    const gen = skillsGenRef.current;
    setExtraSkills((prev) => ({ ...prev, loading: true, error: false }));
    try {
      const { result } = await transport.executeQuery("SearchSkills", {
        project_id: projectId,
        payload: { query: term, page_size: 25, opaque_cursor: skillsNextCursor },
      });
      if (skillsGenRef.current !== gen) return;
      const page = skillReferences(result);
      setExtraSkills((prev) => ({
        items: [...prev.items, ...page.items],
        nextCursor: page.nextCursor,
        loaded: true,
        loading: false,
        error: false,
      }));
    } catch {
      if (skillsGenRef.current !== gen) return;
      setExtraSkills((prev) => ({ ...prev, loading: false, error: true }));
    }
  }

  async function loadMoreKnowledge() {
    if (!projectId || !knowledgeNextCursor || extraKnowledge.loading) return;
    const gen = knowledgeGenRef.current;
    setExtraKnowledge((prev) => ({ ...prev, loading: true, error: false }));
    try {
      const { result } = await transport.executeQuery("SearchKnowledge", {
        project_id: projectId,
        payload: { query: term, page_size: 25, opaque_cursor: knowledgeNextCursor },
      });
      if (knowledgeGenRef.current !== gen) return;
      const page = knowledgeReferences(result);
      setExtraKnowledge((prev) => ({
        items: [...prev.items, ...page.items],
        nextCursor: page.nextCursor,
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
      }));
    } catch {
      if (knowledgeGenRef.current !== gen) return;
      setExtraKnowledge((prev) => ({ ...prev, loading: false, error: true }));
    }
  }

  const allItems: ChatReference[] = [
    ...(projectId !== null && projects.state === "ready" ? projects.data : []),
    ...(projectId !== null && workflows.state === "ready" ? workflows.data.items : []),
    ...extraWorkflows.items,
    ...(skills.state === "ready" ? skills.data.items : []),
    ...extraSkills.items,
    ...(projectId !== null && knowledge.state === "ready" ? knowledge.data.items : []),
    ...extraKnowledge.items,
  ];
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
        <Dialog className="chat-dialog">
          <Heading slot="title">Ajouter une référence</Heading>
          <SmartField
            label="Rechercher une référence"
            options={[...options].map(([value, reference]) => ({
              value,
              label: reference.label,
              description: reference.description,
              keywords: [reference.attachment.id, ...(reference.keywords ?? [])],
            }))}
            value=""
            loading={activeSources.some((src) => src.state === "loading")}
            emptyMessage={
              allFailed
                ? "Impossible de charger les sources de références."
                : projectId === null
                  ? "Aucune compétence disponible."
                  : "Aucune référence lisible pour ce projet."
            }
            placeholder={
              projectId === null
                ? "Rechercher une compétence…"
                : "Projet, workflow, compétence, document…"
            }
            onInputChange={setInput}
            onValueChange={(value) => {
              const reference = options.get(value);
              if (reference) onSelect(reference);
            }}
          />
          {knowledgeWarnings.length > 0 ? (
            <p className="chat-muted" role="status">
              Connaissances — couverture ou fraîcheur limitée : {knowledgeWarnings.join(" · ")}.
            </p>
          ) : null}
          {failedSources.length > 0 ? (
            <div className="chat-inline" role="alert">
              <p className="chat-muted">
                {allFailed
                  ? `Impossible de lire les références (${failedSources.map((s) => s.label).join(", ")}).`
                  : `Sources indisponibles : ${failedSources.map((s) => s.label).join(", ")}.`}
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
              >
                Réessayer les sources en échec
              </Button>
            </div>
          ) : null}
          {workflowNextCursor || skillsNextCursor || knowledgeNextCursor ? (
            <div className="chat-inline">
              {workflowNextCursor ? (
                <Button
                  className="chat-text-button"
                  isDisabled={extraWorkflows.loading}
                  onPress={() => {
                    void loadMoreWorkflows();
                  }}
                >
                  {extraWorkflows.loading ? "Chargement…" : "Charger plus de workflows"}
                </Button>
              ) : null}
              {skillsNextCursor ? (
                <Button
                  className="chat-text-button"
                  isDisabled={extraSkills.loading}
                  onPress={() => {
                    void loadMoreSkills();
                  }}
                >
                  {extraSkills.loading ? "Chargement…" : "Charger plus de compétences"}
                </Button>
              ) : null}
              {knowledgeNextCursor ? (
                <Button
                  className="chat-text-button"
                  isDisabled={extraKnowledge.loading}
                  onPress={() => {
                    void loadMoreKnowledge();
                  }}
                >
                  {extraKnowledge.loading ? "Chargement…" : "Charger plus de connaissances"}
                </Button>
              ) : null}
            </div>
          ) : null}
          {extraWorkflows.error || extraSkills.error || extraKnowledge.error ? (
            <p className="chat-muted" role="alert">
              Impossible de charger la page suivante de certaines références.
            </p>
          ) : null}
          <Button className="control-button" onPress={onClose}>
            Fermer
          </Button>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
