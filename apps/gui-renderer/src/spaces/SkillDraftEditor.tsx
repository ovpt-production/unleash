// SPDX-License-Identifier: Apache-2.0

import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { SmartField, type SmartFieldOption } from "../components/SmartField";
import {
  isEnterprisePolicyLocked,
  isK8sManagedWorkspace,
  resolveAifmSkillsUrl,
} from "../ipc/enterpriseCatalog";
import { pushUnleashRoute } from "../ipc/router";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { CatalogSteps, dateLabel } from "./catalogPresentation";
import {
  CommandFeedbackBox,
  asOptionalRecord,
  decodeProjectList,
  decodeRecordList,
  isValidUuid,
  readNumber,
  readOptionalNumber,
  readOptionalString,
  readString,
  useSpaceCommand,
} from "./shared";

const STUDIO_DRAFT_HANDOFF_KEY = "unleash.studio.pendingDraft.v1";

export type SavedStudioDraftHandoff = {
  readonly draftId: string;
  readonly projectId: string | null;
  readonly name: string;
  readonly content: string;
  readonly revision: number;
  readonly validatedRevision: number | null;
};

export function saveStudioDraftHandoff(snapshot: SavedStudioDraftHandoff): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(STUDIO_DRAFT_HANDOFF_KEY, JSON.stringify(snapshot));
  } catch {
    // Stockage de session indisponible
  }
}

export function readStudioDraftHandoff(draftId: string): SavedStudioDraftHandoff | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(STUDIO_DRAFT_HANDOFF_KEY);
    if (!raw) return null;
    const parsed = asOptionalRecord(JSON.parse(raw));
    if (!parsed || parsed.draftId !== draftId) return null;
    const name = readOptionalString(parsed, "name");
    const content = readOptionalString(parsed, "content");
    const revision = readOptionalNumber(parsed, "revision");
    const validatedRevision = readOptionalNumber(parsed, "validatedRevision");
    const projectId = readOptionalString(parsed, "projectId");
    if (!name || !content || revision === null) return null;
    return {
      draftId,
      projectId,
      name,
      content,
      revision,
      validatedRevision,
    };
  } catch {
    return null;
  }
}

export type ResumedSkillDraftInput = {
  readonly id: string;
  readonly skillId?: string | null;
  readonly revision?: number;
  readonly status?: string | null;
  readonly nonce: number;
};

const templates = [
  { value: "skill.relecture", label: "Relecture" },
  { value: "skill.synthese", label: "Synthèse" },
  { value: "skill.reconciliation", label: "Réconciliation" },
];
const initialContent =
  "## Objectif\nRelire le document et relever les points à vérifier.\n\n## Sortie attendue\nPrésenter les corrections proposées et citer les passages concernés.";

type DiscoveryPage = {
  readonly items: readonly SmartFieldOption[];
  readonly nextCursor: string | null;
};

function decodeDiscoveries(value: unknown): DiscoveryPage {
  const page = asOptionalRecord(value);
  const items = decodeRecordList(value, ["items", "entries"]).flatMap((record) => {
    const id = readOptionalString(record, "entry_id");
    const provenance = asOptionalRecord(record.provenance);
    if (!id || !isValidUuid(id) || !provenance || provenance.source_kind !== "discovery_receipt")
      return [];
    const timestamp = readOptionalNumber(provenance, "observed_at_ms");
    const description = timestamp === null ? null : dateLabel(timestamp);
    const decision = readString(record, "title", "");
    return [
      {
        value: id,
        label:
          decision === "create"
            ? "Création consignée"
            : decision === "reuse"
              ? "Réutilisation consignée"
              : "Décision de découverte",
        description: description ?? undefined,
        keywords: [id],
      },
    ];
  });
  return {
    items,
    nextCursor: page ? readOptionalString(page, "next_cursor") : null,
  };
}

type DecodedSkillDraft = {
  readonly draftId: string | null;
  readonly skillId: string | null;
  readonly content: string | null;
  readonly revision: number;
  readonly validationReportId: string | null;
};

function extractDraftContentAndName(
  rawContent: string | null,
  fallbackSkillId: string | null,
): { readonly skillId: string | null; readonly content: string | null } {
  if (!rawContent) {
    return { skillId: fallbackSkillId, content: null };
  }
  try {
    const parsed = asOptionalRecord(JSON.parse(rawContent));
    if (parsed) {
      const markdown =
        readOptionalString(parsed, "instructions_markdown") ??
        readOptionalString(parsed, "instructions");
      const title = readOptionalString(parsed, "title") ?? readOptionalString(parsed, "name");
      if (markdown !== null) {
        return { skillId: fallbackSkillId ?? title, content: markdown };
      }
    }
  } catch {
    // Contenu Markdown brut
  }
  return { skillId: fallbackSkillId, content: rawContent };
}

function decodeSkillDraftDetail(value: unknown): DecodedSkillDraft {
  const record = asOptionalRecord(value);
  if (!record) {
    return {
      draftId: null,
      skillId: null,
      content: null,
      revision: 0,
      validationReportId: null,
    };
  }
  const rawContent = readOptionalString(record, "content");
  const entryId = readOptionalString(record, "entry_id") ?? readOptionalString(record, "skill_id");
  const extracted = extractDraftContentAndName(rawContent, entryId);
  return {
    draftId: readOptionalString(record, "draft_id"),
    skillId: extracted.skillId,
    content: extracted.content,
    revision: readNumber(record, "revision", 0),
    validationReportId: readOptionalString(record, "validation_report_id"),
  };
}

const EMPTY_PROJECTS_REQ: GuiQueryInput = { project_id: null, payload: {} };

export function SkillDraftEditor({
  draftId,
  transport,
  projectId,
  readOnlySession,
  resumedDraft = null,
  initialReceiptId = null,
  availableProjects,
  onResetNewDraft,
  onChange,
}: {
  draftId: string;
  transport: TransportAdapter;
  projectId: string | null;
  readOnlySession?: boolean;
  resumedDraft?: ResumedSkillDraftInput | null;
  initialReceiptId?: string | null;
  availableProjects?: readonly { readonly id: string; readonly name: string }[];
  onResetNewDraft?: () => void;
  onChange: () => void;
}) {
  const { remoteSession, persistentWorkspace } = useRuntimeContext();
  const enterpriseLocked =
    isEnterprisePolicyLocked(remoteSession) ||
    isK8sManagedWorkspace(remoteSession) ||
    persistentWorkspace !== null;
  const aifmSkillsUrl = resolveAifmSkillsUrl(remoteSession);
  const isReadOnly = readOnlySession ?? remoteSession?.read_only === true;

  const initialHandoff = useMemo(
    () => (resumedDraft ? readStudioDraftHandoff(resumedDraft.id) : null),
    [resumedDraft],
  );
  const [editorOpen, setEditorOpen] = useState(
    () => resumedDraft !== null || Boolean(initialReceiptId),
  );
  const [name, setName] = useState(
    () => resumedDraft?.skillId ?? initialHandoff?.name ?? "skill.relecture",
  );
  const [content, setContent] = useState(() => initialHandoff?.content ?? initialContent);
  const [revision, setRevision] = useState(
    () => resumedDraft?.revision ?? initialHandoff?.revision ?? 0,
  );
  const [validatedRevision, setValidatedRevision] = useState<number | null>(() => {
    if (resumedDraft?.status === "validated" && typeof resumedDraft.revision === "number") {
      return resumedDraft.revision;
    }
    return initialHandoff?.validatedRevision ?? null;
  });
  const [discoveryId, setDiscoveryId] = useState(() =>
    initialReceiptId && isValidUuid(initialReceiptId) ? initialReceiptId : "",
  );
  const [selectedReceiptProjectId, setSelectedReceiptProjectId] = useState<string>("");
  const [receiptSearch, setReceiptSearch] = useState("");
  const [debouncedReceiptSearch, setDebouncedReceiptSearch] = useState("");
  const [receiptCursor, setReceiptCursor] = useState<string | null>(null);
  const [receiptAttempt, setReceiptAttempt] = useState(0);
  const [accumulatedChoices, setAccumulatedChoices] = useState<{
    readonly scopeKey: string;
    readonly items: readonly SmartFieldOption[];
  }>({ scopeKey: "", items: [] });
  const [saved, setSaved] = useState<{ name: string; content: string } | null>(() => {
    if (initialHandoff) {
      return { name: initialHandoff.name, content: initialHandoff.content };
    }
    if (resumedDraft && resumedDraft.skillId) {
      return { name: resumedDraft.skillId, content: initialContent };
    }
    return null;
  });
  const saving = useRef<{ name: string; content: string } | null>(null);
  const appliedDraftKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const trimmed = receiptSearch.trim();
    if (trimmed === "") {
      setDebouncedReceiptSearch("");
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedReceiptSearch(trimmed);
    }, 150);
    return () => {
      window.clearTimeout(timer);
    };
  }, [receiptSearch]);

  const draftReadReq = useMemo<GuiQueryInput | null>(
    () => (resumedDraft ? { project_id: projectId, payload: { draft_id: resumedDraft.id } } : null),
    [projectId, resumedDraft],
  );
  const draftRead = useIpcRead(transport, "GetSkillDraft", draftReadReq, decodeSkillDraftDetail);

  useEffect(() => {
    if (!resumedDraft) return;
    setEditorOpen(true);
    const handoff = readStudioDraftHandoff(resumedDraft.id);
    if (draftRead.state === "ready" && draftRead.data.draftId === resumedDraft.id) {
      const key = `${resumedDraft.id}:${String(resumedDraft.nonce)}:${String(draftRead.data.revision)}`;
      if (appliedDraftKeyRef.current === key) return;
      appliedDraftKeyRef.current = key;
      const nextName = draftRead.data.skillId ?? resumedDraft.skillId ?? handoff?.name ?? name;
      const nextContent = draftRead.data.content ?? handoff?.content ?? content;
      const nextRev = Math.max(draftRead.data.revision, resumedDraft.revision ?? 0);
      setName(nextName);
      setContent(nextContent);
      setRevision(nextRev);
      setSaved({ name: nextName, content: nextContent });
      setValidatedRevision(
        draftRead.data.validationReportId !== null || resumedDraft.status === "validated"
          ? nextRev
          : null,
      );
      return;
    }
    if (handoff) {
      const key = `${resumedDraft.id}:${String(resumedDraft.nonce)}:handoff`;
      if (appliedDraftKeyRef.current === key) return;
      appliedDraftKeyRef.current = key;
      setName(handoff.name);
      setContent(handoff.content);
      setRevision(handoff.revision);
      setSaved({ name: handoff.name, content: handoff.content });
      setValidatedRevision(handoff.validatedRevision);
    }
  }, [content, draftRead, name, resumedDraft]);

  useEffect(() => {
    if (initialReceiptId && isValidUuid(initialReceiptId)) {
      setDiscoveryId(initialReceiptId);
      setEditorOpen(true);
    }
  }, [initialReceiptId]);

  const dirty = saved !== null && (name !== saved.name || content !== saved.content);
  const command = useSpaceCommand(transport, (operation, receipt) => {
    if (operation === "CreateSkillDraft" || operation === "SaveSkillDraft") {
      setRevision(receipt.new_revision);
      setSaved(saving.current);
      setValidatedRevision(null);
    } else if (operation === "ValidateSkill") {
      setRevision(receipt.new_revision);
      setValidatedRevision(receipt.state === "completed" ? receipt.new_revision : null);
    }
    onChange();
  });
  const busy = command.state.kind === "submitting";
  const commandBlocked =
    command.state.kind === "outcome_unknown" ||
    command.state.kind === "retryable" ||
    command.state.kind === "stale_lineage";

  // AUI-0813 : en portée globale (projectId === null), `SearchKnowledge` côté daemon exige un
  // `project_id` explicite (`queries_knowledge.rs:548`). On propose donc la sélection d'un projet
  // admissible pour charger les reçus sans jamais émettre une requête incompatible `project_id: null`.
  const shouldLoadProjects = projectId === null && revision > 0 && availableProjects === undefined;
  const projectsFallbackRead = useIpcRead(
    transport,
    "ListProjects",
    shouldLoadProjects ? EMPTY_PROJECTS_REQ : null,
    decodeProjectList,
  );
  const eligibleProjects = useMemo(() => {
    if (availableProjects) return availableProjects;
    const rows =
      projectsFallbackRead.state === "ready"
        ? projectsFallbackRead.data
        : (projectsFallbackRead.previousData ?? []);
    return rows.map((p) => ({ id: p.id, name: p.name }));
  }, [availableProjects, projectsFallbackRead]);

  const effectiveReceiptProjectId = useMemo(() => {
    if (projectId !== null) return projectId;
    if (
      selectedReceiptProjectId &&
      eligibleProjects.some((p) => p.id === selectedReceiptProjectId)
    ) {
      return selectedReceiptProjectId;
    }
    return eligibleProjects.length === 1 ? (eligibleProjects[0]?.id ?? null) : null;
  }, [eligibleProjects, projectId, selectedReceiptProjectId]);

  const receiptScopeKey = `${effectiveReceiptProjectId ?? "none"}|${debouncedReceiptSearch}`;

  useEffect(() => {
    setReceiptCursor(null);
    setAccumulatedChoices({ scopeKey: receiptScopeKey, items: [] });
  }, [receiptScopeKey]);

  const discoveryReq = useMemo<GuiQueryInput | null>(
    () =>
      revision > 0 && effectiveReceiptProjectId !== null
        ? {
            project_id: effectiveReceiptProjectId,
            payload: {
              kinds: ["discovery_receipt"],
              ...(debouncedReceiptSearch ? { query: debouncedReceiptSearch } : {}),
              ...(receiptCursor ? { opaque_cursor: receiptCursor } : {}),
            },
          }
        : null,
    [debouncedReceiptSearch, effectiveReceiptProjectId, receiptCursor, revision],
  );
  const discoveries = useIpcRead(
    transport,
    "SearchKnowledge",
    discoveryReq,
    decodeDiscoveries,
    receiptAttempt,
  );

  useEffect(() => {
    if (discoveries.state !== "ready") return;
    setAccumulatedChoices((prev) => {
      const base = prev.scopeKey === receiptScopeKey ? prev.items : [];
      const merged = new Map<string, SmartFieldOption>();
      for (const item of base) merged.set(item.value, item);
      for (const item of discoveries.data.items) merged.set(item.value, item);
      return { scopeKey: receiptScopeKey, items: [...merged.values()] };
    });
  }, [discoveries, receiptScopeKey]);

  const choices = useMemo(() => {
    const base =
      accumulatedChoices.scopeKey === receiptScopeKey
        ? accumulatedChoices.items
        : discoveries.state === "ready"
          ? discoveries.data.items
          : (discoveries.previousData?.items ?? []);
    if (
      initialReceiptId &&
      isValidUuid(initialReceiptId) &&
      !base.some((item) => item.value === initialReceiptId)
    ) {
      return [
        {
          value: initialReceiptId,
          label: "Reçu consigné depuis Connaissances",
          keywords: [initialReceiptId],
        },
        ...base,
      ];
    }
    return base;
  }, [accumulatedChoices, discoveries, initialReceiptId, receiptScopeKey]);

  const nextReceiptCursor = discoveries.state === "ready" ? discoveries.data.nextCursor : null;
  const selectedDiscovery = choices.find((choice) => choice.value === discoveryId);
  const isValidated = revision > 0 && !dirty && validatedRevision === revision;
  const published =
    command.state.kind === "receipt" &&
    command.state.operation === "PublishSkillVersion" &&
    command.state.receipt.state === "completed";

  function openKnowledgeDiscovery() {
    saveStudioDraftHandoff({
      draftId,
      projectId: effectiveReceiptProjectId ?? projectId,
      name,
      content,
      revision,
      validatedRevision,
    });
    if (typeof window !== "undefined") {
      pushUnleashRoute({
        destination: "knowledge",
        query: {
          openDiscovery: "1",
          returnDraft: draftId,
        },
      });
      window.dispatchEvent(new PopStateEvent("popstate"));
    }
  }

  if (enterpriseLocked) {
    return (
      <div
        className="ui-wizard-info-box space-mt-2"
        role="note"
        data-testid="skill-draft-enterprise-notice"
      >
        <span>
          Les compétences de cet espace sont publiées dans l’Atelier Compétences AIFM puis
          synchronisées automatiquement.
          {aifmSkillsUrl ? (
            <>
              {" "}
              <a href={aifmSkillsUrl} target="_blank" rel="noopener noreferrer">
                Ouvrir l’Atelier Compétences AIFM
              </a>
            </>
          ) : null}
        </span>
      </div>
    );
  }

  const summaryTitle = resumedDraft
    ? `Brouillon repris : ${name || resumedDraft.id.slice(0, 8)}`
    : "Nouvelle compétence";

  return (
    <details
      className="catalog-details catalog-action"
      open={editorOpen}
      onToggle={(event) => {
        setEditorOpen(event.currentTarget.open);
      }}
    >
      <summary>{summaryTitle}</summary>
      <div className="catalog-details-body">
        {resumedDraft ? (
          <div className="space-actions">
            <span className="catalog-caption">
              Reprise du brouillon (révision {String(revision)})
              {draftRead.state === "loading" ? " · chargement du contenu…" : ""}
            </span>
            {onResetNewDraft ? (
              <Button
                className="control-button"
                isDisabled={busy || commandBlocked}
                onPress={onResetNewDraft}
              >
                Nouveau brouillon
              </Button>
            ) : null}
          </div>
        ) : null}
        {resumedDraft && draftRead.state === "error" ? (
          <p role="alert" className="catalog-caption">
            Impossible de relire le contenu complet de ce brouillon depuis le service.
          </p>
        ) : null}
        <CatalogSteps
          label="Étapes de création d’une compétence"
          labels={["Consignes", "Vérification", "Publication"]}
          activeStep={published ? 2 : isValidated ? 2 : revision > 0 ? 1 : 0}
        />
        {isReadOnly ? (
          <p className="catalog-caption" role="note">
            Mode consultation : la création, la vérification et la publication sont désactivées en
            session lecture seule.
          </p>
        ) : null}
        <SmartField
          label="Nom de la compétence"
          options={templates}
          allowCustomValue
          value={name}
          onValueChange={setName}
          disabled={isReadOnly || busy || commandBlocked}
        />
        <label className="space-field">
          <span>Consignes</span>
          <textarea
            className="control-input"
            rows={6}
            value={content}
            disabled={isReadOnly || busy || commandBlocked}
            onChange={(event) => {
              setContent(event.currentTarget.value);
            }}
          />
        </label>
        <div className="space-actions">
          <Button
            className="control-button control-button-primary"
            isDisabled={isReadOnly || busy || commandBlocked || !name.trim() || !content.trim()}
            onPress={() => {
              saving.current = { name, content };
              void command.submit(revision > 0 ? "SaveSkillDraft" : "CreateSkillDraft", {
                projectId,
                aggregateId: draftId,
                expectedRevision: revision,
                payload: { skill_id: name.trim(), content },
              });
            }}
          >
            {revision > 0 ? "Enregistrer les modifications" : "Créer le brouillon"}
          </Button>
          {revision > 0 ? (
            <Button
              className="control-button"
              isDisabled={isReadOnly || busy || commandBlocked || dirty}
              onPress={() => {
                void command.submit("ValidateSkill", {
                  projectId,
                  aggregateId: draftId,
                  expectedRevision: revision,
                  payload: {},
                });
              }}
            >
              Vérifier le brouillon
            </Button>
          ) : null}
        </div>
        {revision > 0 ? (
          <div className="catalog-stack">
            {dirty ? (
              <p className="catalog-caption">
                Enregistrez vos modifications avant de vérifier ou de publier.
              </p>
            ) : !isValidated ? (
              <p className="catalog-caption" data-testid="skill-validation-required-notice">
                Vérifiez cette révision du brouillon avant de pouvoir la publier.
              </p>
            ) : null}
            {projectId === null ? (
              eligibleProjects.length > 0 ? (
                <SmartField
                  label="Projet source des reçus de découverte"
                  placeholder="Choisir un projet pour charger ses reçus"
                  options={eligibleProjects.map((project) => ({
                    value: project.id,
                    label: project.name,
                    keywords: [project.id],
                  }))}
                  value={effectiveReceiptProjectId ?? ""}
                  onValueChange={setSelectedReceiptProjectId}
                  description="Les reçus de découverte sont enregistrés par projet : choisissez le projet admissible à consulter."
                />
              ) : (
                <p
                  className="catalog-caption"
                  role="note"
                  data-testid="skill-global-receipt-notice"
                >
                  Aucun projet sélectionné : les reçus de découverte ne peuvent être recherchés
                  qu’au sein d’un projet. Créez ou sélectionnez un projet pour consigner un reçu.
                </p>
              )
            ) : null}
            <SmartField
              label="Reçu de découverte"
              options={choices}
              placeholder="Optionnel : associer un reçu de découverte existant"
              clearable
              value={selectedDiscovery?.value ?? ""}
              onValueChange={setDiscoveryId}
              onInputChange={setReceiptSearch}
              loading={discoveries.state === "loading"}
              disabled={effectiveReceiptProjectId === null}
              emptyMessage={
                effectiveReceiptProjectId === null
                  ? "Sélectionnez d’abord un projet pour consulter ses reçus."
                  : discoveries.state === "error"
                    ? "Impossible de charger les reçus de découverte."
                    : "Aucun reçu de découverte dans le projet."
              }
              {...(!isReadOnly && effectiveReceiptProjectId !== null
                ? {
                    emptyAction: {
                      label: "Consigner un reçu dans Connaissances",
                      onPress: openKnowledgeDiscovery,
                    },
                  }
                : {})}
            />
            {discoveries.state === "error" && effectiveReceiptProjectId !== null ? (
              <div className="space-actions" role="alert">
                <span className="catalog-caption">
                  Erreur lors du chargement des reçus de découverte.
                </span>
                <Button
                  className="control-button"
                  onPress={() => {
                    setReceiptCursor(null);
                    setReceiptAttempt((value) => value + 1);
                  }}
                >
                  Réessayer la lecture des reçus
                </Button>
              </div>
            ) : null}
            <div className="space-actions">
              {nextReceiptCursor ? (
                <Button
                  className="control-button"
                  isDisabled={discoveries.state === "loading"}
                  onPress={() => {
                    setReceiptCursor(nextReceiptCursor);
                  }}
                >
                  Charger plus de reçus
                </Button>
              ) : null}
              {!isReadOnly && effectiveReceiptProjectId !== null ? (
                <Button
                  className="control-button"
                  data-testid="skill-open-discovery-btn"
                  onPress={openKnowledgeDiscovery}
                >
                  Consigner un reçu dans Connaissances
                </Button>
              ) : null}
            </div>
            <p className="catalog-caption">
              {selectedDiscovery
                ? isValidated
                  ? "Reçu de découverte sélectionné et brouillon vérifié — prêt à publier."
                  : "Reçu de découverte sélectionné — vérifiez le brouillon avant publication."
                : isValidated
                  ? "Brouillon vérifié. Vous pouvez consigner un reçu préalable dans Connaissances si votre politique locale l’exige, ou lancer la publication."
                  : "Astuce : vérifiez d’abord le brouillon ; vous pouvez également consigner un reçu préalable dans Connaissances sans perdre ce brouillon."}
            </p>
            <div className="space-actions">
              <Button
                className="control-button"
                isDisabled={isReadOnly || busy || commandBlocked || dirty || !isValidated}
                onPress={() => {
                  if (!isValidated || commandBlocked) return;
                  void command.submit("PublishSkillVersion", {
                    projectId,
                    aggregateId: draftId,
                    expectedRevision: revision,
                    payload: selectedDiscovery
                      ? { discovery_receipt_id: selectedDiscovery.value }
                      : {},
                  });
                }}
              >
                Publier la compétence
              </Button>
            </div>
          </div>
        ) : null}
        <CommandFeedbackBox
          state={command.state}
          testId="studio-draft-feedback"
          onRetryPreserved={() => {
            void command.retryPreserved();
          }}
          onInspectReceipt={() => {
            void command.inspectReceipt();
          }}
        />
      </div>
    </details>
  );
}
