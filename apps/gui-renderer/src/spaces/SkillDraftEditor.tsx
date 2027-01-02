// SPDX-License-Identifier: Apache-2.0

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { SmartField, type SmartFieldOption } from "../components/SmartField";
import {
  buildUnleashToAifmPromoteSkillLink,
  resolveOvptSuiteContext,
} from "../components/suite/ovptSuiteContext";
import {
  isEnterprisePolicyLocked,
  isK8sManagedWorkspace,
  resolveAifmSkillsUrl,
} from "../ipc/enterpriseCatalog";
import { pushUnleashRoute } from "../ipc/router";
import { useRuntimeContext } from "../ipc/runtimeContext";
import { promoteSkillToAifm, SuiteBridgeConflictError } from "../ipc/suiteApi";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { newUuid } from "../ipc/uuid";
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
import { t, useI18n } from "../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../components/ui/UiDisclosure";

const STUDIO_DRAFT_HANDOFF_KEY = "unleash.studio.pendingDraft.v1";

export type SavedStudioDraftHandoff = {
  readonly draftId: string;
  readonly projectId: string | null;
  readonly name: string;
  readonly content: string;
  readonly revision: number;
  readonly validatedRevision: number | null;
  readonly savedName?: string | null;
  readonly savedContent?: string | null;
  readonly hasUnsavedChanges?: boolean;
  readonly registryEntryId?: string | null;
};

export function clearStudioDraftHandoff(draftId?: string): void {
  if (typeof window === "undefined") return;
  try {
    if (!draftId) {
      window.sessionStorage.removeItem(STUDIO_DRAFT_HANDOFF_KEY);
      return;
    }
    const raw = window.sessionStorage.getItem(STUDIO_DRAFT_HANDOFF_KEY);
    if (!raw) return;
    const parsed = asOptionalRecord(JSON.parse(raw));
    if (parsed && parsed.draftId === draftId) {
      window.sessionStorage.removeItem(STUDIO_DRAFT_HANDOFF_KEY);
    }
  } catch {
    // Stockage de session indisponible
  }
}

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
    const savedName = readOptionalString(parsed, "savedName");
    const savedContent = readOptionalString(parsed, "savedContent");
    const registryEntryId = readOptionalString(parsed, "registryEntryId");
    const hasUnsavedChanges = parsed.hasUnsavedChanges === true;
    if (!name || !content || revision === null) return null;
    return {
      draftId,
      projectId,
      name,
      content,
      revision,
      validatedRevision,
      savedName,
      savedContent,
      hasUnsavedChanges,
      registryEntryId,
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
  {
    value: "skill.relecture",
    get label() {
      return t("ui.spaces.SkillDraftEditor.relecture");
    },
  },
  {
    value: "skill.synthese",
    get label() {
      return t("ui.spaces.SkillDraftEditor.synthese_ab761b");
    },
  },
  {
    value: "skill.reconciliation",
    get label() {
      return t("ui.spaces.SkillDraftEditor.reconciliation_cbf70a");
    },
  },
];
const initialContent =
  "## Objectif\nRelire le document et relever les points à vérifier.\n\n## Sortie attendue\nPrésenter les corrections proposées et citer les passages concernés.";

type DiscoveryPage = {
  readonly items: readonly SmartFieldOption[];
  readonly nextCursor: string | null;
};

function normalizeFrenchSearchText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

/**
 * AUI-4490 : traduit les libellés français des décisions de découverte vers le code
 * indexé par le magasin (`create`, `reuse`, ou requête vide pour un filtrage local).
 */
export function translateReceiptSearchQuery(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return "";
  const normalized = normalizeFrenchSearchText(trimmed);
  if (
    ("creation consignee".includes(normalized) &&
      (normalized.startsWith("crea") || normalized.includes("creation"))) ||
    ("recorded creation".includes(normalized) && normalized.includes("creat"))
  ) {
    return "create";
  }
  if (
    ("reutilisation consignee".includes(normalized) &&
      (normalized.startsWith("reut") || normalized.includes("reutilisation"))) ||
    ("recorded reuse".includes(normalized) && normalized.includes("reus"))
  ) {
    return "reuse";
  }
  if (
    normalized === "consignee" ||
    normalized === "consigne" ||
    normalized === "recorded" ||
    "decision de decouverte".includes(normalized) ||
    "discovery decision".includes(normalized)
  ) {
    return "";
  }
  return trimmed;
}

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
    const label =
      decision === "create"
        ? t("ui.spaces.SkillDraftEditor.creation_consignee_977b7d")
        : decision === "reuse"
          ? t("ui.spaces.SkillDraftEditor.reutilisation_consignee_64071e")
          : t("ui.spaces.SkillDraftEditor.decision_de_decouverte_d8a990");
    return [
      {
        value: id,
        label,
        description: description ?? undefined,
        keywords: [id, ...(decision ? [decision] : []), label],
      },
    ];
  });
  return {
    items,
    nextCursor: page ? readOptionalString(page, "next_cursor") : null,
  };
}

type StructuredSkillBundleBase = {
  readonly contract: Record<string, unknown>;
  readonly permissions: readonly string[];
  readonly dependencies: readonly string[];
  readonly metadata: Record<string, unknown>;
};

type DecodedSkillDraft = {
  readonly draftId: string | null;
  readonly entryId: string | null;
  readonly title: string | null;
  readonly content: string | null;
  readonly revision: number;
  readonly validationReportId: string | null;
  readonly embeddedReceiptId: string | null;
  readonly structuredBase: StructuredSkillBundleBase | null;
};

function extractEvaluationReportIdFromRef(ref: string | null | undefined): string | null {
  if (!ref) return null;
  const trimmed = ref.trim();
  const raw = trimmed.startsWith("evaluation-report:")
    ? trimmed.slice("evaluation-report:".length).trim()
    : trimmed;
  return isValidUuid(raw) ? raw : null;
}

function decodeEvaluationVerdict(value: unknown): "passed" | "failed" | "unknown" {
  const rec = asOptionalRecord(value);
  if (!rec) return "unknown";
  const result = readOptionalString(rec, "result")?.trim().toLowerCase();
  if (result === "passed") return "passed";
  if (result === "failed") return "failed";
  const judgment = asOptionalRecord(rec.judgment);
  const verdict = judgment ? readOptionalString(judgment, "verdict")?.trim().toLowerCase() : null;
  if (verdict === "passed") return "passed";
  if (verdict === "failed") return "failed";
  const structural = asOptionalRecord(rec.structural_validation);
  if (structural && typeof structural.passed === "boolean") {
    return structural.passed ? "passed" : "failed";
  }
  return "unknown";
}

function readValidReceiptUuid(value: unknown): string | null {
  return typeof value === "string" && isValidUuid(value) ? value.trim() : null;
}

export function extractEmbeddedReceiptIdFromContent(rawContent: string | null): string | null {
  if (!rawContent) return null;
  const trimmed = rawContent.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = asOptionalRecord(JSON.parse(trimmed));
    if (!parsed) return null;
    const metadata = asOptionalRecord(parsed.metadata);
    return (
      readValidReceiptUuid(metadata?.discovery_receipt_id) ??
      readValidReceiptUuid(parsed.discovery_receipt_id)
    );
  } catch {
    return null;
  }
}

function extractDraftContentAndName(
  rawContent: string | null,
  entryId: string | null,
  recordTitle: string | null,
): {
  readonly title: string | null;
  readonly content: string | null;
  readonly embeddedReceiptId: string | null;
  readonly structuredBase: StructuredSkillBundleBase | null;
} {
  if (!rawContent) {
    return {
      title: recordTitle ?? entryId,
      content: null,
      embeddedReceiptId: null,
      structuredBase: null,
    };
  }
  try {
    const parsed = asOptionalRecord(JSON.parse(rawContent));
    if (parsed) {
      const markdown =
        readOptionalString(parsed, "instructions_markdown") ??
        readOptionalString(parsed, "instructions");
      const docTitle = readOptionalString(parsed, "title") ?? readOptionalString(parsed, "name");
      const metadata = asOptionalRecord(parsed.metadata);
      const embeddedReceiptId =
        readValidReceiptUuid(metadata?.discovery_receipt_id) ??
        readValidReceiptUuid(parsed.discovery_receipt_id);
      if (markdown !== null) {
        const contract = asOptionalRecord(parsed.contract) ?? {};
        const permissions = Array.isArray(parsed.permissions)
          ? parsed.permissions.filter((item): item is string => typeof item === "string")
          : [];
        const dependencies = Array.isArray(parsed.dependencies)
          ? parsed.dependencies.filter((item): item is string => typeof item === "string")
          : [];
        const cleanMetadataEntries = metadata
          ? Object.entries(metadata).filter(
              ([key]) =>
                key !== "raw_content_mode" &&
                key !== "__proto__" &&
                key !== "constructor" &&
                key !== "prototype",
            )
          : [];
        const cleanMetadata = Object.fromEntries(cleanMetadataEntries);
        return {
          // AUI-4489 : préférer le titre modifiable du document à l'identifiant fixe du registre.
          title: docTitle ?? recordTitle ?? entryId,
          content: markdown,
          embeddedReceiptId,
          structuredBase: {
            contract,
            permissions,
            dependencies,
            metadata: cleanMetadata,
          },
        };
      }
    }
  } catch {
    // Contenu Markdown brut
  }
  return {
    title: recordTitle ?? entryId,
    content: rawContent,
    embeddedReceiptId: null,
    structuredBase: null,
  };
}

function decodeSkillDraftDetail(value: unknown): DecodedSkillDraft {
  const record = asOptionalRecord(value);
  if (!record) {
    return {
      draftId: null,
      entryId: null,
      title: null,
      content: null,
      revision: 0,
      validationReportId: null,
      embeddedReceiptId: null,
      structuredBase: null,
    };
  }
  const rawContent = readOptionalString(record, "content");
  const entryId = readOptionalString(record, "entry_id") ?? readOptionalString(record, "skill_id");
  const recordTitle = readOptionalString(record, "title");
  const extracted = extractDraftContentAndName(rawContent, entryId, recordTitle);
  const topReceiptId = readValidReceiptUuid(record.discovery_receipt_id);
  return {
    draftId: readOptionalString(record, "draft_id"),
    entryId,
    title: extracted.title,
    content: extracted.content,
    revision: readNumber(record, "revision", 0),
    validationReportId: readOptionalString(record, "validation_report_id"),
    embeddedReceiptId: extracted.embeddedReceiptId ?? topReceiptId,
    structuredBase: extracted.structuredBase,
  };
}

function buildSaveSkillContent(
  trimmedName: string,
  markdownContent: string,
  registryEntryId: string | null,
  structuredBase: StructuredSkillBundleBase | null,
  embeddedReceiptId: string | null,
): string {
  const renamedExistingDraft = registryEntryId !== null && trimmedName !== registryEntryId;
  if (!structuredBase && !renamedExistingDraft) {
    return markdownContent;
  }
  const metadata: Record<string, unknown> = structuredBase ? { ...structuredBase.metadata } : {};
  if (embeddedReceiptId && !readValidReceiptUuid(metadata.discovery_receipt_id)) {
    metadata.discovery_receipt_id = embeddedReceiptId;
  }
  return JSON.stringify({
    title: trimmedName,
    instructions_markdown: markdownContent,
    contract: structuredBase?.contract ?? {},
    permissions: structuredBase?.permissions ?? [],
    dependencies: structuredBase?.dependencies ?? [],
    metadata,
  });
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
  onDirtyChange,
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
  onDirtyChange?: (dirty: boolean) => void;
  onChange: () => void;
}) {
  const { t, locale } = useI18n();
  const discoveryNoticeId = useId();
  const { remoteSession, persistentWorkspace } = useRuntimeContext();
  const [inlineDiscoveryBusy, setInlineDiscoveryBusy] = useState(false);
  const [inlineDiscoveryNotice, setInlineDiscoveryNotice] = useState<string | null>(null);
  const [verifyAndPublishBusy, setVerifyAndPublishBusy] = useState(false);
  const [promoteAifmBusy, setPromoteAifmBusy] = useState(false);
  const [promoteAifmStatus, setPromoteAifmStatus] = useState<{
    readonly text: string;
    readonly link: string | null;
  } | null>(null);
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
    () => initialHandoff?.name ?? resumedDraft?.skillId ?? "skill.relecture",
  );
  // AUI-4487 : ne jamais injecter le texte Markdown d'exemple dans un brouillon repris avant GetSkillDraft.
  const [content, setContent] = useState(() =>
    initialHandoff ? initialHandoff.content : resumedDraft ? "" : initialContent,
  );
  const [registryEntryId, setRegistryEntryId] = useState<string | null>(
    () => initialHandoff?.registryEntryId ?? resumedDraft?.skillId ?? null,
  );
  const [structuredBase, setStructuredBase] = useState<StructuredSkillBundleBase | null>(null);
  const [draftEmbeddedReceiptId, setDraftEmbeddedReceiptId] = useState<string | null>(null);
  const [restoredHandoffBaseline, setRestoredHandoffBaseline] = useState<{
    readonly name: string;
    readonly content: string;
  } | null>(null);
  const [draftReadAttempt, setDraftReadAttempt] = useState(0);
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
  const [receiptPagination, setReceiptPagination] = useState<{
    readonly scopeKey: string;
    readonly cursor: string | null;
    readonly seenCursors: readonly string[];
  }>({ scopeKey: "", cursor: null, seenCursors: [] });
  const [receiptAttempt, setReceiptAttempt] = useState(0);
  const [accumulatedChoices, setAccumulatedChoices] = useState<{
    readonly scopeKey: string;
    readonly items: readonly SmartFieldOption[];
  }>({ scopeKey: "", items: [] });
  const [saved, setSaved] = useState<{ name: string; content: string } | null>(() => {
    if (initialHandoff) {
      if (initialHandoff.savedName && initialHandoff.savedContent) {
        return { name: initialHandoff.savedName, content: initialHandoff.savedContent };
      }
      if (initialHandoff.hasUnsavedChanges) {
        return null;
      }
      return { name: initialHandoff.name, content: initialHandoff.content };
    }
    return null;
  });
  const saving = useRef<{ name: string; content: string; entryId: string | null } | null>(null);
  const appliedDraftKeyRef = useRef<string | null>(null);
  const draftSessionKey = resumedDraft
    ? `${resumedDraft.id}:${String(resumedDraft.nonce)}`
    : draftId;
  // AUI-5212 : suivre toute saisie postérieure au montage pour éviter qu'un GetSkillDraft tardif ne l'écrase.
  const editedSessionRef = useRef<string | null>(null);
  const latestNameRef = useRef(name);
  latestNameRef.current = name;
  const latestContentRef = useRef(content);
  latestContentRef.current = content;
  const latestRevisionRef = useRef(revision);
  latestRevisionRef.current = revision;
  const latestDraftIdRef = useRef(draftId);
  latestDraftIdRef.current = draftId;
  const mountedRef = useRef(true);
  const inlineDiscoveryInFlightRef = useRef(false);
  const verifyAndPublishInFlightRef = useRef(false);
  const promoteSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    promoteSeqRef.current += 1;
    setPromoteAifmStatus(null);
  }, [draftSessionKey]);

  const localizedTemplates = useMemo<readonly SmartFieldOption[]>(
    () =>
      templates.map((item) => ({
        value: item.value,
        label: item.label,
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- recalculer les libellés quand la langue change
    [locale],
  );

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
  const draftRead = useIpcRead(
    transport,
    "GetSkillDraft",
    draftReadReq,
    decodeSkillDraftDetail,
    draftReadAttempt,
  );

  const draftReadMatched =
    resumedDraft !== null &&
    draftRead.state === "ready" &&
    draftRead.data.draftId === resumedDraft.id;
  const draftReadMismatch =
    resumedDraft !== null &&
    draftRead.state === "ready" &&
    draftRead.data.draftId !== resumedDraft.id;
  const expectedResumedRevision = Math.max(
    resumedDraft?.revision ?? 0,
    initialHandoff?.revision ?? 0,
  );
  const draftReadStale =
    draftReadMatched &&
    expectedResumedRevision > 0 &&
    draftRead.data.revision < expectedResumedRevision &&
    revision < expectedResumedRevision;
  // AUI-4487 : bloquer l'enregistrement d'un brouillon repris sans handoff tant que GetSkillDraft
  // n'a pas renvoyé la cible exacte.
  const draftBlockedByRead =
    resumedDraft !== null && ((initialHandoff === null && !draftReadMatched) || draftReadMismatch);

  useEffect(() => {
    if (!resumedDraft) return;
    setEditorOpen(true);
    const handoff = readStudioDraftHandoff(resumedDraft.id);
    if (draftRead.state === "ready" && draftRead.data.draftId === resumedDraft.id) {
      const key = [
        resumedDraft.id,
        String(resumedDraft.nonce),
        String(draftRead.data.revision),
        String(draftReadAttempt),
      ].join(":");
      if (appliedDraftKeyRef.current === key) return;
      appliedDraftKeyRef.current = key;
      const serverName =
        draftRead.data.title ??
        draftRead.data.entryId ??
        resumedDraft.skillId ??
        handoff?.name ??
        latestNameRef.current;
      const serverContent =
        draftRead.data.content ?? handoff?.savedContent ?? handoff?.content ?? "";
      const serverRev = draftRead.data.revision;
      const expectedRev = Math.max(resumedDraft.revision ?? 0, handoff?.revision ?? 0);
      const isStaleRevision = expectedRev > 0 && serverRev < expectedRev;
      setRegistryEntryId(
        draftRead.data.entryId ?? handoff?.registryEntryId ?? resumedDraft.skillId ?? null,
      );
      setStructuredBase(draftRead.data.structuredBase);
      setDraftEmbeddedReceiptId(draftRead.data.embeddedReceiptId);
      setRevision(serverRev);
      setSaved({ name: serverName, content: serverContent });

      const editedSinceHydration = editedSessionRef.current === draftSessionKey;
      const serverValidatedRev = isStaleRevision
        ? null
        : draftRead.data.validationReportId !== null
          ? serverRev
          : resumedDraft.status === "validated" && resumedDraft.revision === serverRev
            ? serverRev
            : handoff?.validatedRevision === serverRev
              ? serverRev
              : null;

      // AUI-5212 : si l'utilisateur a déjà saisi pendant l'attente de GetSkillDraft,
      // mettre à jour uniquement la référence enregistrée sans écraser les champs courants.
      if (editedSinceHydration) {
        const stillDiffersFromServer =
          latestNameRef.current !== serverName || latestContentRef.current !== serverContent;
        if (stillDiffersFromServer) {
          setValidatedRevision(null);
          setRestoredHandoffBaseline(
            handoff?.hasUnsavedChanges === true
              ? { name: serverName, content: serverContent }
              : null,
          );
        } else {
          setRestoredHandoffBaseline(null);
          setValidatedRevision(serverValidatedRev);
        }
        return;
      }

      // AUI-4488 : si le retour de découverte porte des modifications locales non enregistrées,
      // préserver ces saisies comme brouillon modifié plutôt que de les écraser par le serveur.
      if (
        handoff !== null &&
        handoff.hasUnsavedChanges === true &&
        (handoff.content !== serverContent || handoff.name !== serverName)
      ) {
        setName(handoff.name);
        setContent(handoff.content);
        setRestoredHandoffBaseline({ name: serverName, content: serverContent });
        setValidatedRevision(null);
      } else {
        setName(serverName);
        setContent(serverContent);
        setRestoredHandoffBaseline(null);
        setValidatedRevision(serverValidatedRev);
      }
      return;
    }
    if (handoff) {
      const key = `${resumedDraft.id}:${String(resumedDraft.nonce)}:handoff`;
      if (appliedDraftKeyRef.current === key) return;
      appliedDraftKeyRef.current = key;
      const editedSinceHydration = editedSessionRef.current === draftSessionKey;
      if (!editedSinceHydration) {
        setName(handoff.name);
        setContent(handoff.content);
      }
      setRevision(handoff.revision);
      setRegistryEntryId(handoff.registryEntryId ?? resumedDraft.skillId ?? null);
      if (handoff.savedName && handoff.savedContent) {
        setSaved({ name: handoff.savedName, content: handoff.savedContent });
      } else if (!handoff.hasUnsavedChanges) {
        setSaved({ name: handoff.name, content: handoff.content });
      }
      setValidatedRevision(
        handoff.hasUnsavedChanges === true || editedSinceHydration
          ? null
          : handoff.validatedRevision,
      );
    }
  }, [draftRead, draftReadAttempt, draftSessionKey, resumedDraft]);

  useEffect(() => {
    if (initialReceiptId && isValidUuid(initialReceiptId)) {
      setDiscoveryId(initialReceiptId);
      setEditorOpen(true);
    }
  }, [initialReceiptId]);

  const dirty = saved !== null && (name !== saved.name || content !== saved.content);
  const hasUnsavedChanges =
    dirty ||
    (revision === 0 &&
      resumedDraft === null &&
      (name !== "skill.relecture" || content !== initialContent));

  useEffect(() => {
    onDirtyChange?.(hasUnsavedChanges);
  }, [hasUnsavedChanges, onDirtyChange]);

  const [validationVerdictState, setValidationVerdictState] = useState<
    | { readonly kind: "idle" }
    | { readonly kind: "checking"; readonly revision: number }
    | { readonly kind: "failed"; readonly revision: number; readonly message: string }
    | {
        readonly kind: "error";
        readonly revision: number;
        readonly reportId: string | null;
        readonly message: string;
      }
  >({ kind: "idle" });
  const validationCheckSeqRef = useRef(0);
  const validationCheckPromiseRef = useRef<Promise<boolean> | null>(null);
  const isMounted = (): boolean => mountedRef.current;
  const clearValidationCheckPromise = (): void => {
    validationCheckPromiseRef.current = null;
  };
  const readValidationCheckPromise = (): Promise<boolean> | null =>
    validationCheckPromiseRef.current;

  const verifyValidationReportVerdict = (
    reportId: string | null,
    validatedRev: number,
  ): Promise<boolean> => {
    validationCheckSeqRef.current += 1;
    const seq = validationCheckSeqRef.current;
    if (!reportId) {
      setValidatedRevision(null);
      setValidationVerdictState({
        kind: "error",
        revision: validatedRev,
        reportId: null,
        message: t("ui.spaces.SkillDraftEditor.aucun_identifiant_de_rapport_e9afe7"),
      });
      const failedPromise = Promise.resolve(false);
      validationCheckPromiseRef.current = failedPromise;
      return failedPromise;
    }
    setValidatedRevision(null);
    setValidationVerdictState({ kind: "checking", revision: validatedRev });
    const checkPromise = transport
      .executeQuery("GetEvaluationReport", {
        project_id: projectId,
        payload: { evaluation_report_id: reportId },
      })
      .then(
        (response) => {
          if (!mountedRef.current || validationCheckSeqRef.current !== seq) return false;
          const verdict = decodeEvaluationVerdict(response.result);
          if (verdict === "passed") {
            setValidatedRevision(validatedRev);
            setValidationVerdictState({ kind: "idle" });
            return true;
          }
          if (verdict === "failed") {
            setValidatedRevision(null);
            setValidationVerdictState({
              kind: "failed",
              revision: validatedRev,
              message: t("ui.spaces.SkillDraftEditor.la_verification_du_brouillon_41ac9e"),
            });
            return false;
          }
          setValidatedRevision(null);
          setValidationVerdictState({
            kind: "error",
            revision: validatedRev,
            reportId,
            message: t("ui.spaces.SkillDraftEditor.le_verdict_du_rapport_de_val_8c932a"),
          });
          return false;
        },
        () => {
          if (!mountedRef.current || validationCheckSeqRef.current !== seq) return false;
          setValidatedRevision(null);
          setValidationVerdictState({
            kind: "error",
            revision: validatedRev,
            reportId,
            message: t("ui.spaces.SkillDraftEditor.impossible_de_lire_le_rappor_f65259"),
          });
          return false;
        },
      );
    validationCheckPromiseRef.current = checkPromise;
    return checkPromise;
  };

  const runInlineDiscovery = async (targetProjectId: string): Promise<string | null> => {
    const queryText = latestNameRef.current.trim() || draftId;
    const discoverCmdId = newUuid();
    const receiptId = newUuid();
    const decisionCmdId = newUuid();
    try {
      const discoverRec = await transport.submitCommand("DiscoverResources", {
        command_id: discoverCmdId,
        project_id: targetProjectId,
        aggregate_id: draftId,
        expected_revision: 0,
        payload: {
          query: queryText,
          resource_kind: "skill",
        },
      });
      if (
        discoverRec.state !== "completed" ||
        discoverRec.command_id !== discoverCmdId ||
        discoverRec.aggregate_id !== draftId
      ) {
        return null;
      }
      const rec = await transport.submitCommand("RecordDiscoveryDecision", {
        command_id: decisionCmdId,
        project_id: targetProjectId,
        aggregate_id: receiptId,
        expected_revision: 0,
        payload: {
          kind: "skill",
          candidate: queryText,
          decision: "create_new",
          source: "studio_inline",
        },
      });
      if (
        rec.state !== "completed" ||
        rec.command_id !== decisionCmdId ||
        rec.aggregate_id !== receiptId ||
        !isValidUuid(rec.aggregate_id)
      ) {
        return null;
      }
      const refPrefix = "discovery-receipt:";
      if (rec.result_ref?.startsWith(refPrefix)) {
        const refId = rec.result_ref.slice(refPrefix.length).trim();
        if (refId !== rec.aggregate_id) {
          return null;
        }
      }
      return rec.aggregate_id;
    } catch {
      return null;
    }
  };

  const command = useSpaceCommand(transport, (operation, receipt) => {
    if (operation === "CreateSkillDraft" || operation === "SaveSkillDraft") {
      validationCheckSeqRef.current += 1;
      validationCheckPromiseRef.current = null;
      setValidationVerdictState({ kind: "idle" });
      setRevision(receipt.new_revision);
      if (saving.current) {
        setSaved({ name: saving.current.name, content: saving.current.content });
        if (operation === "CreateSkillDraft") {
          setRegistryEntryId(saving.current.entryId ?? saving.current.name.trim());
        }
      }
      setRestoredHandoffBaseline(null);
      clearStudioDraftHandoff(draftId);
      setValidatedRevision(null);
    } else if (operation === "ValidateSkill") {
      setRevision(receipt.new_revision);
      if (receipt.state !== "completed") {
        setValidatedRevision(null);
        setValidationVerdictState({ kind: "idle" });
        validationCheckPromiseRef.current = Promise.resolve(false);
      } else {
        // AUI-0816 : inspecter le verdict métier du rapport (passed vs failed) avant d'autoriser la publication.
        const reportId = extractEvaluationReportIdFromRef(receipt.result_ref);
        void verifyValidationReportVerdict(reportId, receipt.new_revision);
      }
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

  const translatedReceiptSearch = useMemo(
    () => translateReceiptSearchQuery(debouncedReceiptSearch),
    [debouncedReceiptSearch],
  );
  const receiptScopeKey = `${effectiveReceiptProjectId ?? "none"}|${translatedReceiptSearch}`;
  const activeReceiptCursor =
    receiptPagination.scopeKey === receiptScopeKey ? receiptPagination.cursor : null;
  const seenReceiptCursors = useMemo(
    () => (receiptPagination.scopeKey === receiptScopeKey ? receiptPagination.seenCursors : []),
    [receiptPagination, receiptScopeKey],
  );

  useEffect(() => {
    setReceiptPagination((prev) =>
      prev.scopeKey === receiptScopeKey && prev.cursor === null && prev.seenCursors.length === 0
        ? prev
        : { scopeKey: receiptScopeKey, cursor: null, seenCursors: [] },
    );
    setAccumulatedChoices({ scopeKey: receiptScopeKey, items: [] });
  }, [receiptScopeKey]);

  const discoveryReq = useMemo<GuiQueryInput | null>(
    () =>
      revision > 0 && effectiveReceiptProjectId !== null
        ? {
            project_id: effectiveReceiptProjectId,
            payload: {
              kinds: ["discovery_receipt"],
              ...(translatedReceiptSearch ? { query: translatedReceiptSearch } : {}),
              ...(activeReceiptCursor ? { opaque_cursor: activeReceiptCursor } : {}),
            },
          }
        : null,
    [activeReceiptCursor, effectiveReceiptProjectId, revision, translatedReceiptSearch],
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
          label: t("ui.spaces.SkillDraftEditor.recu_consigne_depuis_connais_f3f964"),
          keywords: [initialReceiptId],
        },
        ...base,
      ];
    }
    return base;
  }, [accumulatedChoices, discoveries, initialReceiptId, receiptScopeKey, t]);

  const rawNextReceiptCursor = discoveries.state === "ready" ? discoveries.data.nextCursor : null;
  const receiptCursorRepeated =
    rawNextReceiptCursor !== null &&
    (rawNextReceiptCursor === activeReceiptCursor ||
      seenReceiptCursors.includes(rawNextReceiptCursor));
  const nextReceiptCursor = receiptCursorRepeated ? null : rawNextReceiptCursor;
  const selectedDiscovery = choices.find((choice) => choice.value === discoveryId);
  const liveEmbeddedReceiptId = useMemo(
    () => extractEmbeddedReceiptIdFromContent(content),
    [content],
  );
  const effectiveEmbeddedReceiptId = liveEmbeddedReceiptId ?? draftEmbeddedReceiptId;
  const hasReusableReceipt = Boolean(selectedDiscovery || effectiveEmbeddedReceiptId);
  const isValidated = revision > 0 && !dirty && !draftReadStale && validatedRevision === revision;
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
      savedName: saved?.name ?? null,
      savedContent: saved?.content ?? null,
      hasUnsavedChanges: dirty,
      registryEntryId,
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
          {t("ui.spaces.SkillDraftEditor.les_competences_de_cet_espac_af1924")}{" "}
          {aifmSkillsUrl ? (
            <>
              {" "}
              <a
                href={aifmSkillsUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="skill-draft-editor-link-ouvrir-l-atelier-competences"
              >
                {t("ui.spaces.SkillDraftEditor.ouvrir_l_atelier_competences_79bdf2")}{" "}
              </a>
            </>
          ) : null}
        </span>
      </div>
    );
  }

  const summaryTitle = resumedDraft
    ? t("ui.spaces.SkillDraftEditor.brouillon_repris_p0_6188b7", {
        p0: name || resumedDraft.id.slice(0, 8),
      })
    : t("ui.spaces.SkillDraftEditor.nouvelle_competence_14bdb6");

  return (
    <UiDisclosure
      className="catalog-details catalog-action"
      open={editorOpen}
      onToggle={(event) => {
        setEditorOpen(event.currentTarget.open);
      }}
    >
      <UiDisclosureSummary data-testid="skill-draft-editor-disclosure-item-l956">
        {summaryTitle}
      </UiDisclosureSummary>
      <div className="catalog-details-body">
        {resumedDraft ? (
          <div className="space-actions">
            <span className="catalog-caption">
              {t("ui.spaces.SkillDraftEditor.reprise_du_brouillon_revisio_a025b8")}{" "}
              {String(revision)}){draftRead.state === "loading" ? " · chargement du contenu…" : ""}
            </span>
            {onResetNewDraft ? (
              <Button
                className="control-button"
                isDisabled={busy || commandBlocked}
                onPress={onResetNewDraft}
                data-testid="skill-draft-editor-btn-nouveau-brouillon"
              >
                {t("ui.spaces.SkillDraftEditor.nouveau_brouillon_e5cde1")}{" "}
              </Button>
            ) : null}
          </div>
        ) : null}
        {resumedDraft && draftRead.state === "loading" && draftBlockedByRead ? (
          <p role="status" className="catalog-caption" data-testid="skill-draft-read-loading">
            {t("ui.spaces.SkillDraftEditor.chargement_du_contenu_comple_0d3f51")}{" "}
          </p>
        ) : null}
        {resumedDraft && draftRead.state === "error" ? (
          <div className="space-error-box" role="alert" data-testid="skill-draft-read-error">
            <span>
              {t("ui.spaces.SkillDraftEditor.impossible_de_relire_le_cont_74d330")}{" "}
              {draftBlockedByRead
                ? t("ui.spaces.SkillDraftEditor.l_enregistrement_est_bloque__cd977d")
                : ""}
            </span>
            <Button
              className="control-button"
              data-testid="skill-draft-retry-read"
              onPress={() => {
                setDraftReadAttempt((value) => value + 1);
              }}
            >
              {t("ui.spaces.SkillDraftEditor.relire_le_brouillon_5724eb")}{" "}
            </Button>
          </div>
        ) : null}
        {resumedDraft && draftReadMismatch ? (
          <div className="space-error-box" role="alert" data-testid="skill-draft-read-mismatch">
            <span>{t("ui.spaces.SkillDraftEditor.la_reponse_du_service_ne_cor_7c392a")} </span>
            <Button
              className="control-button"
              data-testid="skill-draft-retry-read"
              onPress={() => {
                setDraftReadAttempt((value) => value + 1);
              }}
            >
              {t("ui.spaces.SkillDraftEditor.relire_le_brouillon_5724eb")}{" "}
            </Button>
          </div>
        ) : null}
        {resumedDraft && draftReadStale ? (
          <div className="space-error-box" role="alert" data-testid="skill-draft-read-stale">
            <span>
              {t("ui.spaces.SkillDraftEditor.revision_anterieure_bloquee", {
                actual: String(draftRead.data.revision),
                expected: String(expectedResumedRevision),
              })}
            </span>
            <Button
              className="control-button"
              data-testid="skill-draft-retry-stale-read"
              onPress={() => {
                setDraftReadAttempt((value) => value + 1);
              }}
            >
              {t("ui.spaces.SkillDraftEditor.relire_le_brouillon_5724eb")}{" "}
            </Button>
          </div>
        ) : null}
        {restoredHandoffBaseline ? (
          <div
            className="space-warning-box"
            role="status"
            data-testid="skill-draft-handoff-restored"
          >
            <span>{t("ui.spaces.SkillDraftEditor.vos_modifications_locales_sa_418b1d")} </span>
            <Button
              className="control-button"
              data-testid="skill-draft-revert-server"
              onPress={() => {
                editedSessionRef.current = null;
                setName(restoredHandoffBaseline.name);
                setContent(restoredHandoffBaseline.content);
                setPromoteAifmStatus(null);
                setRestoredHandoffBaseline(null);
                clearStudioDraftHandoff(draftId);
              }}
            >
              {t("ui.spaces.SkillDraftEditor.retablir_la_version_enregist_4c937b")}{" "}
            </Button>
          </div>
        ) : null}
        <CatalogSteps
          label={t("ui.spaces.SkillDraftEditor.etapes_de_creation_d_une_com_0db4e3")}
          labels={["Consignes", "Vérification", "Publication"]}
          activeStep={published ? 2 : isValidated ? 2 : revision > 0 ? 1 : 0}
        />
        {isReadOnly ? (
          <p className="catalog-caption" role="note">
            {t("ui.spaces.SkillDraftEditor.mode_consultation_la_creatio_903714")}{" "}
          </p>
        ) : null}
        {revision > 0 && registryEntryId ? (
          <p className="catalog-caption" data-testid="skill-registry-entry-id">
            {t("ui.spaces.SkillDraftEditor.identifiant_fixe_du_registre_f3a9e6")}{" "}
            <code className="mono">{registryEntryId}</code>
            {name.trim() && name.trim() !== registryEntryId
              ? t("ui.spaces.SkillDraftEditor.titre_modifie_du_brouillon_p_3db2cd", {
                  p0: name.trim(),
                })
              : ""}
          </p>
        ) : null}
        <SmartField
          label={t("ui.spaces.SkillDraftEditor.nom_de_la_competence_5fcf7d")}
          options={localizedTemplates}
          allowCustomValue
          value={name}
          onValueChange={(nextName) => {
            if (nextName !== name) {
              editedSessionRef.current = draftSessionKey;
              setName(nextName);
              setPromoteAifmStatus(null);
            }
          }}
          disabled={isReadOnly || busy || commandBlocked || draftBlockedByRead}
          testId="skill-draft-editor-field-nom-de-la-competence"
        />
        <label className="space-field">
          <span>{t("ui.spaces.RegistryPreview.consignes")}</span>
          <textarea
            className="control-input"
            rows={6}
            value={content}
            disabled={isReadOnly || busy || commandBlocked || draftBlockedByRead}
            onChange={(event) => {
              const nextContent = event.currentTarget.value;
              if (nextContent !== content) {
                editedSessionRef.current = draftSessionKey;
                setContent(nextContent);
                setPromoteAifmStatus(null);
              }
            }}
            data-testid="skill-draft-editor-input-item-l1071"
          />
        </label>
        <div className="space-actions">
          <Button
            className="control-button control-button-primary"
            isDisabled={
              isReadOnly ||
              busy ||
              commandBlocked ||
              draftBlockedByRead ||
              !name.trim() ||
              !content.trim()
            }
            onPress={() => {
              if (draftBlockedByRead) return;
              const trimmedName = name.trim();
              const isExisting = revision > 0;
              const payloadContent = isExisting
                ? buildSaveSkillContent(
                    trimmedName,
                    content,
                    registryEntryId,
                    structuredBase,
                    effectiveEmbeddedReceiptId,
                  )
                : content;
              saving.current = {
                name,
                content,
                entryId: registryEntryId ?? trimmedName,
              };
              void command.submit(isExisting ? "SaveSkillDraft" : "CreateSkillDraft", {
                projectId,
                aggregateId: draftId,
                expectedRevision: revision,
                payload: { skill_id: trimmedName, content: payloadContent },
              });
            }}
            data-testid="skill-draft-editor-btn-enregistrer-les-modification"
          >
            {revision > 0
              ? t("ui.spaces.SkillDraftEditor.enregistrer_les_modification_2a9459")
              : t("ui.spaces.SkillDraftEditor.creer_le_brouillon_7e5d27")}
          </Button>
          {revision > 0 ? (
            <Button
              className="control-button"
              isDisabled={isReadOnly || busy || commandBlocked || draftBlockedByRead || dirty}
              onPress={() => {
                if (draftBlockedByRead) return;
                void command.submit("ValidateSkill", {
                  projectId,
                  aggregateId: draftId,
                  expectedRevision: revision,
                  payload: {},
                });
              }}
              data-testid="skill-draft-editor-btn-verifier-le-brouillon"
            >
              {t("ui.spaces.SkillDraftEditor.verifier_le_brouillon_6b3c95")}{" "}
            </Button>
          ) : null}
        </div>
        {revision > 0 ? (
          <div className="catalog-stack">
            {dirty ? (
              <p className="catalog-caption">
                {t("ui.spaces.SkillDraftEditor.enregistrez_vos_modification_9c3051")}{" "}
              </p>
            ) : validationVerdictState.kind === "checking" ? (
              <p
                className="catalog-caption"
                role="status"
                data-testid="skill-validation-checking-notice"
              >
                {t("ui.spaces.SkillDraftEditor.verification_du_verdict_du_r_832e37")}{" "}
              </p>
            ) : validationVerdictState.kind === "failed" ? (
              <div
                className="space-error-box"
                role="alert"
                data-testid="skill-validation-failed-alert"
              >
                <span>{validationVerdictState.message}</span>
              </div>
            ) : validationVerdictState.kind === "error" ? (
              <div
                className="space-error-box"
                role="alert"
                data-testid="skill-validation-verdict-error"
              >
                <span>{validationVerdictState.message}</span>
                {validationVerdictState.reportId ? (
                  <Button
                    className="control-button"
                    onPress={() => {
                      void verifyValidationReportVerdict(
                        validationVerdictState.reportId,
                        validationVerdictState.revision,
                      );
                    }}
                    data-testid="skill-draft-editor-btn-relire-le-rapport-de-validat"
                  >
                    {t("ui.spaces.SkillDraftEditor.relire_le_rapport_de_validat_ca1f23")}{" "}
                  </Button>
                ) : null}
              </div>
            ) : !isValidated ? (
              <p className="catalog-caption" data-testid="skill-validation-required-notice">
                {t("ui.spaces.SkillDraftEditor.verifiez_cette_revision_du_b_424812")}{" "}
              </p>
            ) : null}
            {projectId === null ? (
              eligibleProjects.length > 0 ? (
                <SmartField
                  label={t("ui.spaces.SkillDraftEditor.projet_source_des_recus_de_d_49e214")}
                  placeholder={t("ui.spaces.SkillDraftEditor.choisir_un_projet_pour_charg_fc72e7")}
                  options={eligibleProjects.map((project) => ({
                    value: project.id,
                    label: project.name,
                    keywords: [project.id],
                  }))}
                  value={effectiveReceiptProjectId ?? ""}
                  onValueChange={setSelectedReceiptProjectId}
                  description={t("ui.spaces.SkillDraftEditor.les_recus_de_decouverte_sont_0c8062")}
                  testId="skill-draft-editor-field-projet-source-des-recus-de-d"
                />
              ) : (
                <p
                  className="catalog-caption"
                  role="note"
                  data-testid="skill-global-receipt-notice"
                >
                  {t("ui.spaces.SkillDraftEditor.aucun_projet_selectionne_les_81104f")}{" "}
                </p>
              )
            ) : null}
            <SmartField
              label={t("ui.spaces.KnowledgeSpace.recu_de_decouverte_452c6b")}
              options={choices}
              placeholder={
                effectiveEmbeddedReceiptId
                  ? t("ui.spaces.SkillDraftEditor.optionnel_remplacer_le_recu__f3e606")
                  : t("ui.spaces.SkillDraftEditor.requis_avant_publication_sel_b11cd8")
              }
              clearable
              value={selectedDiscovery?.value ?? ""}
              onValueChange={setDiscoveryId}
              onInputChange={setReceiptSearch}
              loading={discoveries.state === "loading"}
              disabled={effectiveReceiptProjectId === null || draftBlockedByRead}
              emptyMessage={
                effectiveReceiptProjectId === null
                  ? t("ui.spaces.SkillDraftEditor.selectionnez_d_abord_un_proj_14ee82")
                  : discoveries.state === "error"
                    ? t("ui.spaces.SkillDraftEditor.impossible_de_charger_les_re_296057")
                    : t("ui.spaces.SkillDraftEditor.aucun_recu_de_decouverte_dan_641922")
              }
              {...(!isReadOnly && effectiveReceiptProjectId !== null
                ? {
                    emptyAction: {
                      label: t("ui.spaces.SkillDraftEditor.consigner_un_recu_dans_conna_626cb1"),
                      onPress: openKnowledgeDiscovery,
                    },
                  }
                : {})}
              testId="skill-draft-editor-field-recu-de-decouverte"
            />
            {discoveries.state === "error" && effectiveReceiptProjectId !== null ? (
              <div
                className="space-actions"
                role="alert"
                data-testid="skill-draft-editor-alert-item-l1247"
              >
                <span className="catalog-caption">
                  {t("ui.spaces.SkillDraftEditor.erreur_lors_du_chargement_de_5ecb0e")}{" "}
                </span>
                <Button
                  className="control-button"
                  onPress={() => {
                    setReceiptPagination({
                      scopeKey: receiptScopeKey,
                      cursor: null,
                      seenCursors: [],
                    });
                    setReceiptAttempt((value) => value + 1);
                  }}
                  data-testid="skill-draft-editor-btn-reessayer-la-lecture-des-rec"
                >
                  {t("ui.spaces.SkillDraftEditor.reessayer_la_lecture_des_rec_8c6ddd")}{" "}
                </Button>
              </div>
            ) : null}
            {receiptCursorRepeated ? (
              <div
                className="space-actions"
                role="status"
                data-testid="skill-receipt-cursor-repeated-notice"
              >
                <span className="catalog-caption">
                  {t("ui.spaces.StudioSpace.curseur_pagination_inchange")}
                </span>
                <Button
                  className="control-button"
                  onPress={() => {
                    setReceiptPagination({
                      scopeKey: receiptScopeKey,
                      cursor: null,
                      seenCursors: [],
                    });
                    setAccumulatedChoices({ scopeKey: receiptScopeKey, items: [] });
                    setReceiptAttempt((value) => value + 1);
                  }}
                  data-testid="skill-receipt-reload-first-page"
                >
                  {t("ui.components.ProviderProfilesPanel.premiere_page_809f48")}{" "}
                </Button>
              </div>
            ) : null}
            <div className="space-actions">
              {nextReceiptCursor ? (
                <Button
                  className="control-button"
                  isDisabled={discoveries.state === "loading"}
                  onPress={() => {
                    setReceiptPagination((prev) => {
                      const priorSeen = prev.scopeKey === receiptScopeKey ? prev.seenCursors : [];
                      return {
                        scopeKey: receiptScopeKey,
                        cursor: nextReceiptCursor,
                        seenCursors: priorSeen.includes(nextReceiptCursor)
                          ? priorSeen
                          : [...priorSeen, nextReceiptCursor],
                      };
                    });
                  }}
                  data-testid="skill-draft-editor-btn-charger-plus-de-recus"
                >
                  {t("ui.spaces.SkillDraftEditor.charger_plus_de_recus_f9ca3d")}{" "}
                </Button>
              ) : null}
              {!isReadOnly && effectiveReceiptProjectId !== null ? (
                <>
                  <Button
                    className={
                      !hasReusableReceipt
                        ? "control-button control-button-primary"
                        : "control-button"
                    }
                    data-testid="skill-inline-discovery-btn"
                    isPending={inlineDiscoveryBusy}
                    isDisabled={
                      draftBlockedByRead ||
                      inlineDiscoveryBusy ||
                      verifyAndPublishBusy ||
                      busy ||
                      commandBlocked
                    }
                    onPress={() => {
                      if (
                        !effectiveReceiptProjectId ||
                        draftBlockedByRead ||
                        inlineDiscoveryInFlightRef.current ||
                        verifyAndPublishInFlightRef.current
                      ) {
                        return;
                      }
                      inlineDiscoveryInFlightRef.current = true;
                      setInlineDiscoveryBusy(true);
                      setInlineDiscoveryNotice(null);
                      const targetProject = effectiveReceiptProjectId;
                      void (async () => {
                        try {
                          const createdId = await runInlineDiscovery(targetProject);
                          if (!mountedRef.current) return;
                          if (!createdId) {
                            setInlineDiscoveryNotice(t("m321.studio.inlineDiscoveryError"));
                            return;
                          }
                          setDiscoveryId(createdId);
                          setReceiptAttempt((value) => value + 1);
                          setInlineDiscoveryNotice(
                            t("m321.studio.inlineDiscoveryCreated", {
                              id: createdId.slice(0, 8),
                            }),
                          );
                        } finally {
                          inlineDiscoveryInFlightRef.current = false;
                          if (mountedRef.current) {
                            setInlineDiscoveryBusy(false);
                          }
                        }
                      })();
                    }}
                  >
                    {inlineDiscoveryBusy
                      ? t("m321.studio.inlineDiscoveryRunning")
                      : t("m321.studio.inlineDiscoveryBtn")}
                  </Button>
                  <Button
                    className={
                      isValidated && !hasReusableReceipt
                        ? "control-button control-button-primary"
                        : "control-button"
                    }
                    data-testid="skill-open-discovery-btn"
                    isDisabled={draftBlockedByRead}
                    onPress={openKnowledgeDiscovery}
                  >
                    {t("ui.spaces.SkillDraftEditor.consigner_un_recu_dans_conna_626cb1")}{" "}
                  </Button>
                </>
              ) : null}
            </div>
            {inlineDiscoveryNotice ? (
              <p
                className="catalog-caption"
                role="status"
                data-testid="skill-inline-discovery-status"
              >
                {inlineDiscoveryNotice}
              </p>
            ) : null}
            <p
              id={discoveryNoticeId}
              className="catalog-caption"
              role={isValidated && !hasReusableReceipt ? "note" : undefined}
              data-testid="skill-discovery-requirement-notice"
            >
              {selectedDiscovery
                ? isValidated
                  ? t("ui.spaces.SkillDraftEditor.recu_de_decouverte_selection_728f7b")
                  : t("ui.spaces.SkillDraftEditor.recu_de_decouverte_selection_952659")
                : effectiveEmbeddedReceiptId
                  ? isValidated
                    ? t("ui.spaces.SkillDraftEditor.un_recu_de_decouverte_reutil_c284b0")
                    : t("ui.spaces.SkillDraftEditor.un_recu_de_decouverte_reutil_8b9862")
                  : isValidated
                    ? t("ui.spaces.SkillDraftEditor.recu_de_decouverte_requis_pa_6d7efa")
                    : t("ui.spaces.SkillDraftEditor.verifiez_le_brouillon_puis_a_649979")}
            </p>
            <div className="space-actions">
              <Button
                className={
                  isValidated && hasReusableReceipt
                    ? "control-button control-button-primary"
                    : "control-button"
                }
                aria-describedby={discoveryNoticeId}
                isDisabled={
                  isReadOnly ||
                  busy ||
                  commandBlocked ||
                  draftBlockedByRead ||
                  dirty ||
                  !isValidated
                }
                onPress={() => {
                  if (!isValidated || commandBlocked || draftBlockedByRead) return;
                  void command.submit("PublishSkillVersion", {
                    projectId,
                    aggregateId: draftId,
                    expectedRevision: revision,
                    payload: selectedDiscovery
                      ? { discovery_receipt_id: selectedDiscovery.value }
                      : {},
                  });
                }}
                data-testid="skill-draft-editor-btn-publier-la-competence"
              >
                {t("ui.spaces.SkillDraftEditor.publier_la_competence_d29ee3")}{" "}
              </Button>
              {!isReadOnly ? (
                <Button
                  className="control-button control-button-primary"
                  data-testid="skill-verify-and-publish"
                  isPending={verifyAndPublishBusy}
                  isDisabled={
                    verifyAndPublishBusy ||
                    inlineDiscoveryBusy ||
                    busy ||
                    commandBlocked ||
                    draftBlockedByRead ||
                    draftReadStale ||
                    dirty
                  }
                  onPress={() => {
                    if (
                      draftBlockedByRead ||
                      draftReadStale ||
                      dirty ||
                      commandBlocked ||
                      verifyAndPublishInFlightRef.current ||
                      inlineDiscoveryInFlightRef.current
                    ) {
                      return;
                    }
                    verifyAndPublishInFlightRef.current = true;
                    setVerifyAndPublishBusy(true);
                    setInlineDiscoveryNotice(null);
                    const submittedName = name;
                    const submittedContent = content;
                    const submittedRevision = revision;
                    void (async () => {
                      try {
                        let receiptToUse =
                          selectedDiscovery?.value ?? effectiveEmbeddedReceiptId ?? null;
                        if (!receiptToUse && effectiveReceiptProjectId) {
                          const createdId = await runInlineDiscovery(effectiveReceiptProjectId);
                          if (!isMounted()) return;
                          if (!createdId) {
                            setInlineDiscoveryNotice(t("m321.studio.inlineDiscoveryError"));
                            return;
                          }
                          receiptToUse = createdId;
                          setDiscoveryId(createdId);
                          setReceiptAttempt((v) => v + 1);
                        }
                        let publishRevision = submittedRevision;
                        if (!isValidated) {
                          clearValidationCheckPromise();
                          const valReceipt = await command.submitReceipt("ValidateSkill", {
                            projectId,
                            aggregateId: draftId,
                            expectedRevision: submittedRevision,
                            payload: {},
                          });
                          if (!isMounted() || !valReceipt || valReceipt.state !== "completed") {
                            return;
                          }
                          const pendingVerdict = readValidationCheckPromise();
                          const verdictPassed = pendingVerdict ? await pendingVerdict : false;
                          if (!isMounted() || !verdictPassed) {
                            return;
                          }
                          publishRevision = valReceipt.new_revision;
                        }
                        if (
                          latestNameRef.current !== submittedName ||
                          latestContentRef.current !== submittedContent
                        ) {
                          return;
                        }
                        await command.submit("PublishSkillVersion", {
                          projectId,
                          aggregateId: draftId,
                          expectedRevision: publishRevision,
                          payload: receiptToUse ? { discovery_receipt_id: receiptToUse } : {},
                        });
                      } finally {
                        verifyAndPublishInFlightRef.current = false;
                        if (isMounted()) {
                          setVerifyAndPublishBusy(false);
                        }
                      }
                    })();
                  }}
                >
                  {verifyAndPublishBusy
                    ? t("m321.studio.verifyAndPublishRunning")
                    : t("m321.studio.verifyAndPublish")}
                </Button>
              ) : null}
              <Button
                className="control-button"
                data-testid="skill-promote-aifm-btn"
                isPending={promoteAifmBusy}
                isDisabled={promoteAifmBusy || !name.trim() || !content.trim()}
                onPress={() => {
                  const slug =
                    (registryEntryId ?? name)
                      .trim()
                      .toLowerCase()
                      .replace(/[^a-z0-9._-]+/g, "-")
                      .replace(/^-+|-+$/g, "") || "skill-draft";
                  const version = `0.${String(Math.max(1, revision))}.0`;
                  const submittedDraftId = draftId;
                  const submittedRevision = revision;
                  const submittedName = name.trim();
                  const submittedContent = content;
                  const reqSeq = promoteSeqRef.current + 1;
                  promoteSeqRef.current = reqSeq;
                  setPromoteAifmBusy(true);
                  setPromoteAifmStatus(null);
                  const suite = resolveOvptSuiteContext({ currentApp: "unleash" });
                  const buildCatalogLink = (targetSlug: string, targetVersion: string) =>
                    buildUnleashToAifmPromoteSkillLink(suite, {
                      aifmBaseOverride: aifmSkillsUrl,
                      skillSlug: targetSlug,
                      version: targetVersion,
                      lang: locale,
                    });
                  void promoteSkillToAifm({
                    skill_slug: slug,
                    version,
                    source_app: "unleash",
                    manifest: {
                      draft_id: submittedDraftId,
                      name: submittedName,
                      revision: submittedRevision,
                      content: submittedContent,
                    },
                  })
                    .then((res) => {
                      if (!mountedRef.current || promoteSeqRef.current !== reqSeq) return;
                      if (latestDraftIdRef.current !== submittedDraftId) return;
                      if (res.status === "promoted") {
                        const resContract = asOptionalRecord(res.contract);
                        const resManifest = resContract
                          ? asOptionalRecord(resContract.manifest)
                          : null;
                        const returnedSlug = resContract
                          ? readOptionalString(resContract, "skill_slug")
                          : null;
                        const returnedVersion = resContract
                          ? readOptionalString(resContract, "version")
                          : null;
                        const returnedDraftId = resManifest
                          ? readOptionalString(resManifest, "draft_id")
                          : null;
                        const contractMatches =
                          returnedSlug === slug &&
                          returnedVersion === version &&
                          (returnedDraftId === null || returnedDraftId === submittedDraftId);
                        if (!contractMatches) {
                          setPromoteAifmStatus({
                            text: t("m321.aifm.promotedMismatch", {
                              expectedSlug: slug,
                              expectedVersion: version,
                              receivedSlug: returnedSlug ?? "?",
                              receivedVersion: returnedVersion ?? "?",
                            }),
                            link: null,
                          });
                          return;
                        }
                        const modifiedAfterSubmit =
                          latestContentRef.current !== submittedContent ||
                          latestNameRef.current.trim() !== submittedName ||
                          latestRevisionRef.current !== submittedRevision;
                        if (modifiedAfterSubmit) {
                          setPromoteAifmStatus({
                            text: t("m321.aifm.promotedOutdated", {
                              revision: String(submittedRevision),
                              version,
                            }),
                            link: null,
                          });
                          return;
                        }
                        setPromoteAifmStatus({
                          text: t("m321.aifm.promotedOk", {
                            slug,
                            version,
                          }),
                          link: buildCatalogLink(slug, version),
                        });
                        return;
                      }
                      setPromoteAifmStatus({
                        text: t("m321.aifm.promotedFallback"),
                        link: buildCatalogLink(slug, version),
                      });
                    })
                    .catch((err: unknown) => {
                      if (!mountedRef.current || promoteSeqRef.current !== reqSeq) return;
                      if (err instanceof SuiteBridgeConflictError) {
                        setPromoteAifmStatus({
                          text: t("m321.aifm.conflictError", { detail: err.detail }),
                          link: null,
                        });
                        return;
                      }
                      setPromoteAifmStatus({
                        text: t("m321.aifm.promotedFallback"),
                        link: buildCatalogLink(slug, version),
                      });
                    })
                    .finally(() => {
                      if (mountedRef.current && promoteSeqRef.current === reqSeq) {
                        setPromoteAifmBusy(false);
                      }
                    });
                }}
              >
                {promoteAifmBusy ? t("m321.aifm.promoting") : t("m321.aifm.promoteBtn")}
              </Button>
            </div>
            {promoteAifmStatus ? (
              <div
                className="space-receipt-card space-actions"
                role="status"
                data-testid="skill-promote-aifm-status"
              >
                <span>{promoteAifmStatus.text}</span>
                {promoteAifmStatus.link ? (
                  <a
                    href={promoteAifmStatus.link}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="control-button control-button-primary"
                    data-testid="skill-promote-aifm-link"
                  >
                    {t("m321.aifm.openCatalog")}
                  </a>
                ) : null}
              </div>
            ) : null}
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
    </UiDisclosure>
  );
}
