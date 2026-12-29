// SPDX-License-Identifier: Apache-2.0

import { useEffect, useId, useMemo, useRef, useState } from "react";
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
    "creation consignee".includes(normalized) &&
    (normalized.startsWith("crea") || normalized.includes("creation"))
  ) {
    return "create";
  }
  if (
    "reutilisation consignee".includes(normalized) &&
    (normalized.startsWith("reut") || normalized.includes("reutilisation"))
  ) {
    return "reuse";
  }
  if (
    normalized === "consignee" ||
    normalized === "consigne" ||
    "decision de decouverte".includes(normalized)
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
        ? "Création consignée"
        : decision === "reuse"
          ? "Réutilisation consignée"
          : "Décision de découverte";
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
  const discoveryNoticeId = useId();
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
  const [receiptCursor, setReceiptCursor] = useState<string | null>(null);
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
      const nextRev = Math.max(
        draftRead.data.revision,
        resumedDraft.revision ?? 0,
        handoff?.revision ?? 0,
      );
      setRegistryEntryId(
        draftRead.data.entryId ?? handoff?.registryEntryId ?? resumedDraft.skillId ?? null,
      );
      setStructuredBase(draftRead.data.structuredBase);
      setDraftEmbeddedReceiptId(draftRead.data.embeddedReceiptId);
      setRevision(nextRev);
      setSaved({ name: serverName, content: serverContent });

      const editedSinceHydration = editedSessionRef.current === draftSessionKey;
      const serverValidatedRev =
        draftRead.data.validationReportId !== null || resumedDraft.status === "validated"
          ? nextRev
          : (handoff?.validatedRevision ?? null);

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

  const verifyValidationReportVerdict = (reportId: string | null, validatedRev: number) => {
    validationCheckSeqRef.current += 1;
    const seq = validationCheckSeqRef.current;
    if (!reportId) {
      setValidatedRevision(null);
      setValidationVerdictState({
        kind: "error",
        revision: validatedRev,
        reportId: null,
        message:
          "Aucun identifiant de rapport de validation renvoyé par le service : impossible de confirmer le verdict « passed » avant publication.",
      });
      return;
    }
    setValidatedRevision(null);
    setValidationVerdictState({ kind: "checking", revision: validatedRev });
    void transport
      .executeQuery("GetEvaluationReport", {
        project_id: projectId,
        payload: { evaluation_report_id: reportId },
      })
      .then(
        (response) => {
          if (validationCheckSeqRef.current !== seq) return;
          const verdict = decodeEvaluationVerdict(response.result);
          if (verdict === "passed") {
            setValidatedRevision(validatedRev);
            setValidationVerdictState({ kind: "idle" });
          } else if (verdict === "failed") {
            setValidatedRevision(null);
            setValidationVerdictState({
              kind: "failed",
              revision: validatedRev,
              message:
                "La vérification du brouillon a échoué (verdict : failed). Corrigez les consignes puis relancez la vérification avant de publier.",
            });
          } else {
            setValidatedRevision(null);
            setValidationVerdictState({
              kind: "error",
              revision: validatedRev,
              reportId,
              message:
                "Le verdict du rapport de validation est indisponible ou non confirmé : la publication reste bloquée.",
            });
          }
        },
        () => {
          if (validationCheckSeqRef.current !== seq) return;
          setValidatedRevision(null);
          setValidationVerdictState({
            kind: "error",
            revision: validatedRev,
            reportId,
            message:
              "Impossible de lire le rapport de validation pour confirmer le verdict « passed ».",
          });
        },
      );
  };

  const command = useSpaceCommand(transport, (operation, receipt) => {
    if (operation === "CreateSkillDraft" || operation === "SaveSkillDraft") {
      validationCheckSeqRef.current += 1;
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
      } else {
        // AUI-0816 : inspecter le verdict métier du rapport (passed vs failed) avant d'autoriser la publication.
        const reportId = extractEvaluationReportIdFromRef(receipt.result_ref);
        verifyValidationReportVerdict(reportId, receipt.new_revision);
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
              ...(translatedReceiptSearch ? { query: translatedReceiptSearch } : {}),
              ...(receiptCursor ? { opaque_cursor: receiptCursor } : {}),
            },
          }
        : null,
    [effectiveReceiptProjectId, receiptCursor, revision, translatedReceiptSearch],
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
  const liveEmbeddedReceiptId = useMemo(
    () => extractEmbeddedReceiptIdFromContent(content),
    [content],
  );
  const effectiveEmbeddedReceiptId = liveEmbeddedReceiptId ?? draftEmbeddedReceiptId;
  const hasReusableReceipt = Boolean(selectedDiscovery || effectiveEmbeddedReceiptId);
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
        {resumedDraft && draftRead.state === "loading" && draftBlockedByRead ? (
          <p role="status" className="catalog-caption" data-testid="skill-draft-read-loading">
            Chargement du contenu complet du brouillon… L’enregistrement est temporairement bloqué
            pour préserver les consignes existantes.
          </p>
        ) : null}
        {resumedDraft && draftRead.state === "error" ? (
          <div className="space-error-box" role="alert" data-testid="skill-draft-read-error">
            <span>
              Impossible de relire le contenu complet de ce brouillon depuis le service.
              {draftBlockedByRead
                ? " L’enregistrement est bloqué afin d’éviter d’écraser les consignes existantes."
                : ""}
            </span>
            <Button
              className="control-button"
              data-testid="skill-draft-retry-read"
              onPress={() => {
                setDraftReadAttempt((value) => value + 1);
              }}
            >
              Relire le brouillon
            </Button>
          </div>
        ) : null}
        {resumedDraft && draftReadMismatch ? (
          <div className="space-error-box" role="alert" data-testid="skill-draft-read-mismatch">
            <span>
              La réponse du service ne correspond pas au brouillon demandé. L’enregistrement reste
              bloqué pour éviter toute confusion de cible.
            </span>
            <Button
              className="control-button"
              data-testid="skill-draft-retry-read"
              onPress={() => {
                setDraftReadAttempt((value) => value + 1);
              }}
            >
              Relire le brouillon
            </Button>
          </div>
        ) : null}
        {restoredHandoffBaseline ? (
          <div
            className="space-warning-box"
            role="status"
            data-testid="skill-draft-handoff-restored"
          >
            <span>
              Vos modifications locales saisies avant la découverte ont été restaurées sans être
              écrasées par la version enregistrée. Enregistrez-les avant de vérifier ou publier.
            </span>
            <Button
              className="control-button"
              data-testid="skill-draft-revert-server"
              onPress={() => {
                editedSessionRef.current = null;
                setName(restoredHandoffBaseline.name);
                setContent(restoredHandoffBaseline.content);
                setRestoredHandoffBaseline(null);
                clearStudioDraftHandoff(draftId);
              }}
            >
              Rétablir la version enregistrée
            </Button>
          </div>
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
        {revision > 0 && registryEntryId ? (
          <p className="catalog-caption" data-testid="skill-registry-entry-id">
            Identifiant fixe du registre : <code className="mono">{registryEntryId}</code>
            {name.trim() && name.trim() !== registryEntryId
              ? ` · Titre modifié du brouillon : « ${name.trim()} »`
              : ""}
          </p>
        ) : null}
        <SmartField
          label="Nom de la compétence"
          options={templates}
          allowCustomValue
          value={name}
          onValueChange={(nextName) => {
            if (nextName !== name) {
              editedSessionRef.current = draftSessionKey;
              setName(nextName);
            }
          }}
          disabled={isReadOnly || busy || commandBlocked || draftBlockedByRead}
        />
        <label className="space-field">
          <span>Consignes</span>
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
              }
            }}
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
          >
            {revision > 0 ? "Enregistrer les modifications" : "Créer le brouillon"}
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
            ) : validationVerdictState.kind === "checking" ? (
              <p
                className="catalog-caption"
                role="status"
                data-testid="skill-validation-checking-notice"
              >
                Vérification du verdict du rapport de validation…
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
                      verifyValidationReportVerdict(
                        validationVerdictState.reportId,
                        validationVerdictState.revision,
                      );
                    }}
                  >
                    Relire le rapport de validation
                  </Button>
                ) : null}
              </div>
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
              placeholder={
                effectiveEmbeddedReceiptId
                  ? "Optionnel : remplacer le reçu déjà présent dans le brouillon"
                  : "Requis avant publication : sélectionner un reçu de découverte"
              }
              clearable
              value={selectedDiscovery?.value ?? ""}
              onValueChange={setDiscoveryId}
              onInputChange={setReceiptSearch}
              loading={discoveries.state === "loading"}
              disabled={effectiveReceiptProjectId === null || draftBlockedByRead}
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
                  className={
                    isValidated && !hasReusableReceipt
                      ? "control-button control-button-primary"
                      : "control-button"
                  }
                  data-testid="skill-open-discovery-btn"
                  isDisabled={draftBlockedByRead}
                  onPress={openKnowledgeDiscovery}
                >
                  Consigner un reçu dans Connaissances
                </Button>
              ) : null}
            </div>
            <p
              id={discoveryNoticeId}
              className="catalog-caption"
              role={isValidated && !hasReusableReceipt ? "note" : undefined}
              data-testid="skill-discovery-requirement-notice"
            >
              {selectedDiscovery
                ? isValidated
                  ? "Reçu de découverte sélectionné et brouillon vérifié — prêt à publier."
                  : "Reçu de découverte sélectionné — vérifiez le brouillon avant publication."
                : effectiveEmbeddedReceiptId
                  ? isValidated
                    ? "Un reçu de découverte réutilisable est déjà présent dans les métadonnées du brouillon (sélection facultative) et le brouillon est vérifié — prêt à publier."
                    : "Un reçu de découverte réutilisable est déjà présent dans les métadonnées du brouillon (sélection facultative) — vérifiez le brouillon avant publication."
                  : isValidated
                    ? "Reçu de découverte requis par le service avant publication : aucun reçu n’est présent dans ce brouillon. Sélectionnez un reçu existant ou consignez-en un dans Connaissances (votre brouillon sera conservé et repris automatiquement)."
                    : "Vérifiez le brouillon puis associez un reçu de découverte préalable (requis par le service) ; vous pouvez le consigner dans Connaissances sans perdre ce brouillon."}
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
