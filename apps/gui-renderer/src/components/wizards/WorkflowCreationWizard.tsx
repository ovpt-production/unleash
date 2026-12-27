// SPDX-License-Identifier: Apache-2.0

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button, Dialog, Heading, Modal, ModalOverlay } from "react-aria-components";
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Code2,
  FileText,
  GitBranch,
  Layers,
  Repeat,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { useRuntimeContext } from "../../ipc/runtimeContext";
import type { TransportAdapter } from "../../ipc/types";
import { newUuid } from "../../ipc/uuid";
import {
  extractErrorDetails,
  isOutcomeUnknownError,
  readUrlSearchParam,
  useProjectDirectory,
  useUrlSearchParamSync,
} from "../../spaces/shared";
import { AiLogicAssistButton } from "../ui/AiLogicAssistModal";
import { FilterableSelect } from "../ui/FilterableSelect";
import { parseWorkflowSource } from "../workflows/workflowGraphModel";
import { workflowDraftPlaceholder } from "../workflows/visualWorkflowEditorModel";
import {
  WORKFLOW_TIER_PRESETS,
  buildWorkflowTierSource,
  summarizeWorkflowScale,
  type WorkflowTierId,
} from "../workflows/workflowTierPresets";

export type WorkflowWizardPolicy = "forbidden" | "allowed_bounded";

export type WizardSubmissionEvent =
  | {
      readonly kind: "pending";
      readonly draftId: string;
      readonly name: string;
      readonly projectId: string;
      readonly phase: "create" | "validate";
    }
  | {
      readonly kind: "created";
      readonly draftId: string;
      readonly name: string;
      readonly source: string;
      readonly projectId: string;
      readonly closedDuringRequest: boolean;
      readonly validationWarning?: string | null;
    }
  | {
      readonly kind: "failed";
      readonly draftId: string;
      readonly name: string;
      readonly projectId: string;
      readonly message: string;
      readonly uncertain: boolean;
      readonly closedDuringRequest: boolean;
    };

export type WorkflowTemplateSpec = {
  readonly id:
    WorkflowTierId | "code-review" | "security-audit" | "report-synthesis" | "recurring-automation";
  readonly kind: "ready" | "outline";
  readonly title: string;
  readonly summary: string;
  readonly defaultPolicy: WorkflowWizardPolicy;
  readonly badge: string;
  readonly steps: readonly {
    readonly id: string;
    readonly label: string;
    readonly detail: string;
  }[];
};

type TemplateCustomizationDraft = {
  readonly name: string;
  readonly description: string;
  readonly policy: WorkflowWizardPolicy;
  readonly customSource: string | null;
};

type UncertainWizardSubmission = {
  readonly draftId: string;
  readonly commandId: string;
  readonly projectId: string;
  readonly name: string;
  readonly source: string;
  readonly message: string;
  readonly checking: boolean;
  readonly checkMessage: string | null;
  readonly confirmedAbsent: boolean;
};

const WIZARD_DRAFT_STORAGE_KEY = "unleash:workflow-wizard-draft";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStoredWizardDrafts(): Map<WorkflowTemplateSpec["id"], TemplateCustomizationDraft> {
  const result = new Map<WorkflowTemplateSpec["id"], TemplateCustomizationDraft>();
  if (typeof window === "undefined") return result;
  try {
    const raw = window.sessionStorage.getItem(WIZARD_DRAFT_STORAGE_KEY);
    if (!raw) return result;
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed) || !Array.isArray(parsed.entries)) return result;
    for (const item of parsed.entries) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const id: unknown = item[0];
      const value: unknown = item[1];
      if (typeof id !== "string" || !isPlainRecord(value)) continue;
      const matchedSpec = WORKFLOW_TEMPLATES.find((t) => t.id === id);
      if (!matchedSpec) continue;
      const name = typeof value.name === "string" ? value.name : null;
      const description = typeof value.description === "string" ? value.description : null;
      const policy =
        value.policy === "forbidden" || value.policy === "allowed_bounded" ? value.policy : null;
      const customSource =
        typeof value.customSource === "string"
          ? value.customSource
          : value.customSource === null
            ? null
            : undefined;
      if (name !== null && description !== null && policy !== null && customSource !== undefined) {
        result.set(matchedSpec.id, {
          name,
          description,
          policy,
          customSource,
        });
      }
    }
  } catch {
    // Stockage de session indisponible ou corrompu : repli silencieux sur les valeurs du modèle.
  }
  return result;
}

function writeStoredWizardDrafts(
  byTemplate: ReadonlyMap<WorkflowTemplateSpec["id"], TemplateCustomizationDraft>,
): void {
  if (typeof window === "undefined") return;
  try {
    if (byTemplate.size === 0) {
      window.sessionStorage.removeItem(WIZARD_DRAFT_STORAGE_KEY);
      return;
    }
    window.sessionStorage.setItem(
      WIZARD_DRAFT_STORAGE_KEY,
      JSON.stringify({ entries: Array.from(byTemplate.entries()) }),
    );
  } catch {
    // Stockage de session indisponible : la mémoire locale de l’assistant reste active.
  }
}

function clearStoredWizardDrafts(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(WIZARD_DRAFT_STORAGE_KEY);
  } catch {
    // Aucun nettoyage possible hors stockage de session.
  }
}

function isCustomizedFromTemplate(
  spec: WorkflowTemplateSpec,
  draft: TemplateCustomizationDraft,
): boolean {
  return (
    draft.name !== spec.title ||
    draft.description !== spec.summary ||
    draft.policy !== spec.defaultPolicy ||
    draft.customSource !== null
  );
}

function normalizeWizardPolicy(raw: string): WorkflowWizardPolicy {
  return raw === "forbidden" ? "forbidden" : "allowed_bounded";
}

const TIER_TEMPLATES: readonly WorkflowTemplateSpec[] = WORKFLOW_TIER_PRESETS.map((tier) => ({
  id: tier.id,
  kind: "ready",
  title: tier.tierNumber === 4 ? tier.title : `${tier.tierLabel} · ${tier.title}`,
  summary: tier.summary,
  defaultPolicy: normalizeWizardPolicy(tier.defaultPolicy),
  badge: tier.badge,
  steps: tier.highlightPoints.map((point, idx) => ({
    id: `${tier.id}-${String(idx + 1)}`,
    label: point,
    detail: tier.badge,
  })),
}));

const WORKFLOW_TEMPLATES: readonly [WorkflowTemplateSpec, ...WorkflowTemplateSpec[]] = [
  {
    id: "code-review",
    kind: "outline",
    title: "Revue de code",
    summary: "Canevas de départ pour analyser les changements Git, vérifier les tests et résumer.",
    defaultPolicy: "forbidden",
    badge: "Canevas à compléter · Git",
    steps: [
      {
        id: "inspect",
        label: "Collecter les changements",
        detail: "Inspecter la branche courante",
      },
      { id: "checks", label: "Vérifier la conformité", detail: "Contrôler formatage et tests" },
      { id: "summary", label: "Produire la synthèse", detail: "Lister les recommandations clés" },
    ],
  },
  {
    id: "security-audit",
    kind: "outline",
    title: "Audit sécurité",
    summary:
      "Canevas de départ pour contrôler les dépendances, les secrets exposés et les règles de garde.",
    defaultPolicy: "forbidden",
    badge: "Canevas à compléter · Sans IA",
    steps: [
      {
        id: "scan_deps",
        label: "Vérifier les dépendances",
        detail: "Contrôle des licences et failles",
      },
      { id: "scan_secrets", label: "Contrôler les secrets", detail: "Détection zéro-secret" },
      { id: "verdict", label: "Consigner le rapport", detail: "Validation prête pour audit" },
    ],
  },
  {
    id: "report-synthesis",
    kind: "outline",
    title: "Synthèse & rapport",
    summary:
      "Canevas de départ pour consolider les résultats récents d’un projet dans un rapport Markdown.",
    defaultPolicy: "forbidden",
    badge: "Canevas à compléter · Markdown",
    steps: [
      {
        id: "gather",
        label: "Rassembler les observations",
        detail: "Activité et preuves du projet",
      },
      { id: "compose", label: "Structurer le rapport", detail: "Points forts, blocages, suite" },
    ],
  },
  {
    id: "recurring-automation",
    kind: "outline",
    title: "Automatisation récurrente",
    summary:
      "Canevas de départ pour une procédure répétable bornée avec contrôle strict du budget.",
    defaultPolicy: "forbidden",
    badge: "Canevas à compléter",
    steps: [
      { id: "prepare", label: "Préparer les entrées", detail: "Valider les paramètres bornés" },
      { id: "execute", label: "Exécuter l’action bornée", detail: "Suivi étape par étape" },
      { id: "archive", label: "Archiver le résultat", detail: "Journalisation complète" },
    ],
  },
  ...TIER_TEMPLATES,
];

function buildWorkflowJson(
  template: WorkflowTemplateSpec,
  name: string,
  description: string,
  policy: WorkflowWizardPolicy,
): string {
  const tierPreset = WORKFLOW_TIER_PRESETS.find((item) => item.id === template.id);
  if (tierPreset) {
    return buildWorkflowTierSource(tierPreset, { name, description, policy });
  }
  const slug =
    name
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ".")
      .replace(/^\.+|\.+$/g, "")
      .slice(0, 32)
      .replace(/\.+$/u, "") || template.id.replace(/-/g, ".");
  const allowModel = policy === "allowed_bounded";
  return JSON.stringify(
    {
      schema_version: "unleash.workflow.v1.2",
      workflow_id: `wf.${slug}`,
      version: 1,
      name: name.trim() || template.title,
      description: description.trim() || template.summary,
      model_policy: policy,
      bindings: {},
      budget: {
        max_duration_seconds: 120,
        max_step_activations: Math.max(template.steps.length * 2, 4),
        max_llm_calls: allowModel ? 4 : 0,
        max_output_tokens: allowModel ? 2048 : 0,
        max_cost_microusd: 0,
        max_agent_executions: 0,
        max_concurrent_action_executions: 0,
      },
      body: workflowDraftPlaceholder("root", "path"),
      completion: {
        success_when: { op: "exists", path: "/results/root/status" },
      },
    },
    null,
    2,
  );
}

export function WorkflowCreationWizard({
  isOpen,
  onClose,
  transport,
  initialProjectId,
  onCreated,
  onSubmissionStateChange,
}: {
  readonly isOpen: boolean;
  readonly onClose: () => void;
  readonly transport: TransportAdapter;
  readonly initialProjectId: string | null;
  readonly onCreated: (draftId: string, source: string, projectId: string) => void;
  readonly onSubmissionStateChange?: ((event: WizardSubmissionEvent) => void) | undefined;
}) {
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const [wasOpen, setWasOpen] = useState(isOpen);
  const pendingDraft = useRef<string | null>(null);
  const templateRadioRefs = useRef(new Map<WorkflowTemplateSpec["id"], HTMLButtonElement | null>());
  const initialStoredDrafts = useMemo(() => readStoredWizardDrafts(), []);
  const draftsByTemplateRef = useRef(
    new Map<WorkflowTemplateSpec["id"], TemplateCustomizationDraft>(initialStoredDrafts),
  );
  useLayoutEffect(() => {
    return () => {
      pendingDraft.current = null;
    };
  }, [isOpen]);
  const [step, setStep] = useState<1 | 2>(() => (readUrlSearchParam("wizardStep") === "2" ? 2 : 1));
  const [selectedTemplateId, setSelectedTemplateId] = useState<WorkflowTemplateSpec["id"]>(() => {
    const fromUrl = readUrlSearchParam("wizardTemplate");
    const matched = WORKFLOW_TEMPLATES.find((item) => item.id === fromUrl);
    return matched ? matched.id : "code-review";
  });
  const template =
    WORKFLOW_TEMPLATES.find((t) => t.id === selectedTemplateId) ?? WORKFLOW_TEMPLATES[0];
  const initialRestoredDraft = initialStoredDrafts.get(template.id);
  const [name, setName] = useState<string>(() => initialRestoredDraft?.name ?? template.title);
  const [description, setDescription] = useState<string>(
    () => initialRestoredDraft?.description ?? template.summary,
  );
  const [policy, setPolicy] = useState<WorkflowWizardPolicy>(
    () => initialRestoredDraft?.policy ?? template.defaultPolicy,
  );
  const [customSource, setCustomSource] = useState<string | null>(
    () => initialRestoredDraft?.customSource ?? null,
  );
  const [restoredNoticeKind, setRestoredNoticeKind] = useState<"session" | "defaults" | null>(
    () => {
      if (readUrlSearchParam("wizardStep") !== "2") return null;
      if (initialRestoredDraft && isCustomizedFromTemplate(template, initialRestoredDraft)) {
        return "session";
      }
      return "defaults";
    },
  );
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [uncertainOutcome, setUncertainOutcome] = useState<UncertainWizardSubmission | null>(null);
  const [chosenProjectId, setChosenProjectId] = useState<string | null>(initialProjectId);
  const [projectAttempt, setProjectAttempt] = useState(0);

  if (isOpen !== wasOpen) {
    setWasOpen(isOpen);
    if (isOpen) {
      const initialTemplate = WORKFLOW_TEMPLATES[0];
      draftsByTemplateRef.current = new Map();
      clearStoredWizardDrafts();
      setChosenProjectId(initialProjectId);
      setStep(1);
      setSelectedTemplateId(initialTemplate.id);
      setName(initialTemplate.title);
      setDescription(initialTemplate.summary);
      setPolicy(initialTemplate.defaultPolicy);
      setCustomSource(null);
      setRestoredNoticeKind(null);
      setSaveError(null);
      setSavedNotice(null);
      setUncertainOutcome(null);
      setSaving(false);
    }
  }

  // UX-30 / UNLEASH-UX-59 : conserver l'étape et le modèle choisis dans l'URL tant que l'assistant est ouvert.
  useUrlSearchParamSync(
    isOpen
      ? {
          wizardTemplate: selectedTemplateId === "code-review" ? null : selectedTemplateId,
          wizardStep: step === 2 ? "2" : null,
        }
      : { wizardTemplate: null, wizardStep: null },
  );

  const projectsDir = useProjectDirectory(transport, initialProjectId, projectAttempt, isOpen);
  const activeProjectId = chosenProjectId ?? projectsDir.selectedProjectId;
  const projectLoading =
    projectsDir.projectsRead.state === "loading" && projectsDir.projects.length === 0;
  const projectReadError =
    projectsDir.projectsRead.state === "error"
      ? (projectsDir.projectsRead.message ?? "Erreur de lecture du catalogue de projets.")
      : null;

  const generatedSource = useMemo(
    () => customSource ?? buildWorkflowJson(template, name, description, policy),
    [customSource, description, name, policy, template],
  );

  const actionCount = useMemo(() => {
    const draft = parseWorkflowSource(generatedSource);
    return draft ? summarizeWorkflowScale(draft).actionSteps : null;
  }, [generatedSource]);

  if (!isOpen) return null;

  function handleCloseWizard() {
    clearStoredWizardDrafts();
    onClose();
  }

  function persistCurrentCustomization(nextOverrides?: Partial<TemplateCustomizationDraft>) {
    draftsByTemplateRef.current.set(selectedTemplateId, {
      name: nextOverrides?.name ?? name,
      description: nextOverrides?.description ?? description,
      policy: nextOverrides?.policy ?? policy,
      customSource:
        nextOverrides && "customSource" in nextOverrides
          ? (nextOverrides.customSource ?? null)
          : customSource,
    });
    writeStoredWizardDrafts(draftsByTemplateRef.current);
  }

  // AUI-2886 : préserver les personnalisations par modèle lors de la navigation au clavier ou après Retour.
  function pickTemplate(next: WorkflowTemplateSpec) {
    if (saving) return;
    persistCurrentCustomization();
    const preserved = draftsByTemplateRef.current.get(next.id);
    setSelectedTemplateId(next.id);
    setName(preserved ? preserved.name : next.title);
    setDescription(preserved ? preserved.description : next.summary);
    setPolicy(preserved ? preserved.policy : next.defaultPolicy);
    setCustomSource(preserved ? preserved.customSource : null);
    setRestoredNoticeKind(null);
    setSaveError(null);
    setUncertainOutcome(null);
  }

  function resetCurrentTemplateToDefaults() {
    if (saving) return;
    draftsByTemplateRef.current.delete(template.id);
    writeStoredWizardDrafts(draftsByTemplateRef.current);
    setName(template.title);
    setDescription(template.summary);
    setPolicy(template.defaultPolicy);
    setCustomSource(null);
    setRestoredNoticeKind(null);
  }

  async function verifyUncertainOutcome() {
    if (!uncertainOutcome || uncertainOutcome.checking) return;
    const target = uncertainOutcome;
    setUncertainOutcome({ ...target, checking: true, checkMessage: null });
    try {
      await transport.executeQuery("GetWorkflowDraft", {
        project_id: target.projectId,
        payload: { draft_id: target.draftId },
      });
      clearStoredWizardDrafts();
      onSubmissionStateChange?.({
        kind: "created",
        draftId: target.draftId,
        name: target.name,
        source: target.source,
        projectId: target.projectId,
        closedDuringRequest: false,
      });
      onCreated(target.draftId, target.source, target.projectId);
      setUncertainOutcome(null);
      onClose();
      return;
    } catch (draftError) {
      const draftDetails = extractErrorDetails(draftError);
      if (draftDetails.code !== "NotFound" && draftDetails.code !== "NotFoundOrHidden") {
        setUncertainOutcome({
          ...target,
          checking: false,
          checkMessage: `Impossible de confirmer l’existence du brouillon (${draftDetails.message}). Réessayez avant de créer un doublon.`,
          confirmedAbsent: false,
        });
        return;
      }
    }
    try {
      const receiptResponse = await transport.executeQuery("GetCommandReceipt", {
        project_id: target.projectId,
        payload: { command_id: target.commandId },
      });
      const rec = isPlainRecord(receiptResponse.result) ? receiptResponse.result : null;
      const state = typeof rec?.state === "string" ? rec.state.toLowerCase() : "";
      if (state === "accepted" || state === "applied" || state === "completed") {
        setUncertainOutcome({
          ...target,
          checking: false,
          checkMessage:
            "Le reçu indique que la commande a été acceptée. Relisez le brouillon ou actualisez l’onglet Brouillons avant de recommencer.",
          confirmedAbsent: false,
        });
        return;
      }
      if (state === "rejected" || state === "blocked" || state === "failed") {
        setUncertainOutcome({
          ...target,
          checking: false,
          checkMessage:
            "Le reçu confirme que la création précédente n’a pas abouti. Vous pouvez relancer un nouvel enregistrement.",
          confirmedAbsent: true,
        });
        return;
      }
      setUncertainOutcome({
        ...target,
        checking: false,
        checkMessage:
          "Aucun brouillon trouvé pour cette référence, mais le reçu reste non concluant. Vérifiez l’onglet Brouillons ou relancez explicitement.",
        confirmedAbsent: false,
      });
    } catch (receiptError) {
      const receiptDetails = extractErrorDetails(receiptError);
      if (receiptDetails.code === "NotFound" || receiptDetails.code === "NotFoundOrHidden") {
        setUncertainOutcome({
          ...target,
          checking: false,
          checkMessage:
            "Aucun brouillon ni reçu trouvé pour cette référence. Vous pouvez relancer l’enregistrement.",
          confirmedAbsent: true,
        });
        return;
      }
      setUncertainOutcome({
        ...target,
        checking: false,
        checkMessage: `Vérification du reçu impossible (${receiptDetails.message}).`,
        confirmedAbsent: false,
      });
    }
  }

  async function saveDraft() {
    if (
      readOnlySession ||
      saving ||
      savedNotice ||
      (uncertainOutcome !== null && !uncertainOutcome.confirmedAbsent)
    ) {
      return;
    }
    if (!activeProjectId) {
      setSaveError("Créez ou sélectionnez d’abord un projet pour enregistrer ce workflow.");
      return;
    }
    setSaving(true);
    setSaveError(null);
    setUncertainOutcome(null);
    const draftId = newUuid();
    const commandId = newUuid();
    const draftTitle = name.trim() || template.title;
    const targetProjectId = activeProjectId;
    const sourceToSave = generatedSource;
    const policyToSave = policy;
    pendingDraft.current = draftId;
    const current = () => pendingDraft.current === draftId;

    onSubmissionStateChange?.({
      kind: "pending",
      draftId,
      name: draftTitle,
      projectId: targetProjectId,
      phase: "create",
    });

    try {
      const receipt = await transport.submitCommand("CreateWorkflowDraft", {
        project_id: targetProjectId,
        aggregate_id: draftId,
        command_id: commandId,
        expected_revision: 0,
        payload: { source: { kind: "text", text: sourceToSave } },
      });
      const stillOpenOnThisDraft = current();
      if (receipt.state === "blocked" || receipt.state === "rejected") {
        const msg = "Le service a refusé ce brouillon de workflow. Vérifiez les paramètres.";
        onSubmissionStateChange?.({
          kind: "failed",
          draftId,
          name: draftTitle,
          projectId: targetProjectId,
          message: msg,
          uncertain: false,
          closedDuringRequest: !stillOpenOnThisDraft,
        });
        if (stillOpenOnThisDraft) setSaveError(msg);
        return;
      }

      if (!stillOpenOnThisDraft) {
        // AUI-0886 : si la fenêtre a été fermée pendant CreateWorkflowDraft, remonter le résultat au suivi parent
        // sans perturber une éventuelle seconde ouverture du dialogue.
        onSubmissionStateChange?.({
          kind: "created",
          draftId,
          name: draftTitle,
          source: sourceToSave,
          projectId: targetProjectId,
          closedDuringRequest: true,
        });
        return;
      }

      onCreated(draftId, sourceToSave, targetProjectId);
      // Validation locale immédiate uniquement quand le brouillon sans bindings est éligible (sans appel modèle)
      if (policyToSave === "forbidden") {
        onSubmissionStateChange?.({
          kind: "pending",
          draftId,
          name: draftTitle,
          projectId: targetProjectId,
          phase: "validate",
        });
        try {
          const verification = await transport.submitCommand("ValidateWorkflowDraft", {
            project_id: targetProjectId,
            aggregate_id: newUuid(),
            command_id: newUuid(),
            expected_revision: 0,
            payload: {
              draft_id: draftId,
              draft_revision: receipt.new_revision > 0 ? receipt.new_revision : 1,
              catalogue_snapshot_ref: null,
            },
          });
          const stillCurrentAfterValidate = current();
          if (verification.state === "blocked" || verification.state === "rejected") {
            const warning =
              "Brouillon enregistré, mais la vérification automatique n’a pas abouti. Relancez-la dans le brouillon.";
            onSubmissionStateChange?.({
              kind: "created",
              draftId,
              name: draftTitle,
              source: sourceToSave,
              projectId: targetProjectId,
              closedDuringRequest: !stillCurrentAfterValidate,
              validationWarning: warning,
            });
            if (stillCurrentAfterValidate) setSavedNotice(warning);
            return;
          }
          onSubmissionStateChange?.({
            kind: "created",
            draftId,
            name: draftTitle,
            source: sourceToSave,
            projectId: targetProjectId,
            closedDuringRequest: !stillCurrentAfterValidate,
          });
          if (!stillCurrentAfterValidate) return;
        } catch (validationErr) {
          const stillCurrentAfterErr = current();
          const warning = `Brouillon enregistré, mais la vérification automatique a échoué : ${extractErrorDetails(validationErr).message}`;
          onSubmissionStateChange?.({
            kind: "created",
            draftId,
            name: draftTitle,
            source: sourceToSave,
            projectId: targetProjectId,
            closedDuringRequest: !stillCurrentAfterErr,
            validationWarning: warning,
          });
          if (stillCurrentAfterErr) setSavedNotice(warning);
          return;
        }
      } else {
        onSubmissionStateChange?.({
          kind: "created",
          draftId,
          name: draftTitle,
          source: sourceToSave,
          projectId: targetProjectId,
          closedDuringRequest: false,
        });
      }
      clearStoredWizardDrafts();
      onClose();
    } catch (error) {
      const details = extractErrorDetails(error);
      const stillOpen = current();
      const uncertain = isOutcomeUnknownError(details);
      onSubmissionStateChange?.({
        kind: "failed",
        draftId,
        name: draftTitle,
        projectId: targetProjectId,
        message: details.message,
        uncertain,
        closedDuringRequest: !stillOpen,
      });
      if (stillOpen) {
        if (uncertain) {
          setUncertainOutcome({
            draftId,
            commandId,
            projectId: targetProjectId,
            name: draftTitle,
            source: sourceToSave,
            message: details.message,
            checking: false,
            checkMessage: null,
            confirmedAbsent: false,
          });
          setSaveError(null);
        } else {
          setUncertainOutcome(null);
          setSaveError(details.message);
        }
      }
    } finally {
      if (current()) {
        pendingDraft.current = null;
        setSaving(false);
      }
    }
  }

  function templateIcon(id: WorkflowTemplateSpec["id"]) {
    switch (id) {
      case "code-review":
        return <Code2 size={18} strokeWidth={1.85} aria-hidden="true" />;
      case "security-audit":
        return <ShieldAlert size={18} strokeWidth={1.85} aria-hidden="true" />;
      case "report-synthesis":
        return <FileText size={18} strokeWidth={1.85} aria-hidden="true" />;
      case "recurring-automation":
        return <Repeat size={18} strokeWidth={1.85} aria-hidden="true" />;
      case "tier-1-debutant":
        return <Sparkles size={18} strokeWidth={1.85} aria-hidden="true" />;
      case "tier-2-pro":
        return <GitBranch size={18} strokeWidth={1.85} aria-hidden="true" />;
      case "tier-3-avance":
        return <Layers size={18} strokeWidth={1.85} aria-hidden="true" />;
      case "tier-4-audit-26":
        return <ShieldCheck size={18} strokeWidth={1.85} aria-hidden="true" />;
    }
  }

  return (
    <ModalOverlay
      className="ui-modal-backdrop"
      isOpen={isOpen}
      isDismissable
      onOpenChange={(open) => {
        if (!open) handleCloseWizard();
      }}
    >
      <Modal className="ui-modal-shell ui-modal-lg">
        <Dialog
          className="ui-modal-dialog"
          aria-label="Assistant de création de workflow"
          data-testid="workflow-wizard-modal"
        >
          <div className="ui-modal-header">
            <div className="ui-modal-heading">
              <Heading slot="title" className="ui-modal-title">
                Créer un workflow à partir d’un modèle
              </Heading>
              <p className="ui-modal-subtitle">
                Choisissez un modèle prêt à l’emploi (4 paliers) ou un canevas à compléter, ajustez
                sa politique et enregistrez votre brouillon.
              </p>
            </div>
            <Button
              className="shell-icon-button ui-modal-close"
              aria-label="Fermer l’assistant workflow"
              onPress={handleCloseWizard}
            >
              <X size={16} strokeWidth={1.85} aria-hidden="true" />
            </Button>
          </div>

          <nav className="ui-wizard-steps" aria-label="Progression de création">
            <span className="ui-wizard-step-pill" aria-current={step === 1 ? "step" : undefined}>
              1. Choisir un modèle ou canevas
            </span>
            <span className="ui-wizard-step-pill" aria-current={step === 2 ? "step" : undefined}>
              2. Personnaliser &amp; enregistrer
            </span>
          </nav>

          <div className="ui-modal-body space-stack">
            {readOnlySession ? (
              <p className="space-warning-box" role="status">
                Session lecture seule : la création d’un brouillon de workflow est désactivée.
              </p>
            ) : null}

            {saving ? (
              <p className="space-muted" role="status">
                Enregistrement en cours : fermer cette fenêtre n’annule pas la requête déjà
                transmise ; son suivi restera affiché dans Workflows.
              </p>
            ) : null}

            {savedNotice ? (
              <p className="space-error-box" role="alert">
                {savedNotice}
              </p>
            ) : step === 1 ? (
              <div
                className="ui-wizard-preset-grid"
                role="radiogroup"
                aria-label="Modèles de workflow"
              >
                {WORKFLOW_TEMPLATES.map((item, index) => {
                  const active = item.id === template.id;
                  return (
                    <button
                      key={item.id}
                      ref={(el) => {
                        templateRadioRefs.current.set(item.id, el);
                      }}
                      type="button"
                      role="radio"
                      disabled={saving}
                      aria-checked={active}
                      tabIndex={active ? 0 : -1}
                      className={active ? "ui-preset-card ui-preset-card-active" : "ui-preset-card"}
                      data-testid={`workflow-template-${item.id}`}
                      onClick={() => {
                        pickTemplate(item);
                      }}
                      onKeyDown={(event) => {
                        if (saving) return;
                        const delta =
                          event.key === "ArrowRight" || event.key === "ArrowDown"
                            ? 1
                            : event.key === "ArrowLeft" || event.key === "ArrowUp"
                              ? -1
                              : 0;
                        if (delta === 0) return;
                        event.preventDefault();
                        const nextIndex =
                          (index + delta + WORKFLOW_TEMPLATES.length) % WORKFLOW_TEMPLATES.length;
                        const nextTemplate = WORKFLOW_TEMPLATES[nextIndex];
                        if (!nextTemplate) return;
                        pickTemplate(nextTemplate);
                        templateRadioRefs.current.get(nextTemplate.id)?.focus();
                      }}
                    >
                      <div className="ui-preset-card-top">
                        <span className="ui-preset-icon">{templateIcon(item.id)}</span>
                        <span className="badge">{item.badge}</span>
                      </div>
                      <strong>{item.title}</strong>
                      <p>{item.summary}</p>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {!savedNotice && step === 2 ? (
              <div className="space-stack">
                {restoredNoticeKind === "session" ? (
                  <div
                    className="space-warning-box space-stack"
                    role="status"
                    data-testid="workflow-wizard-restored-session-notice"
                  >
                    <span>
                      Vos modifications locales non enregistrées ont été restaurées depuis cette
                      session de navigateur.
                    </span>
                    <div className="space-actions">
                      <Button
                        className="control-button"
                        isDisabled={saving}
                        onPress={resetCurrentTemplateToDefaults}
                      >
                        Réinitialiser aux valeurs du modèle
                      </Button>
                    </div>
                  </div>
                ) : restoredNoticeKind === "defaults" ? (
                  <p
                    className="space-warning-box"
                    role="status"
                    data-testid="workflow-wizard-restored-defaults-notice"
                  >
                    Étape restaurée avec les valeurs par défaut du modèle : les modifications non
                    enregistrées avant rechargement n’ont pas été conservées.
                  </p>
                ) : null}
                <label className="space-field">
                  <span>Nom du workflow</span>
                  <input
                    className="control-input"
                    value={name}
                    disabled={saving || readOnlySession}
                    onChange={(event) => {
                      const nextName = event.currentTarget.value;
                      setName(nextName);
                      setCustomSource(null);
                      setRestoredNoticeKind(null);
                      persistCurrentCustomization({ name: nextName, customSource: null });
                    }}
                  />
                </label>
                <label className="space-field">
                  <span>Objectif</span>
                  <textarea
                    className="control-input"
                    rows={2}
                    value={description}
                    disabled={saving || readOnlySession}
                    onChange={(event) => {
                      const nextDescription = event.currentTarget.value;
                      setDescription(nextDescription);
                      setCustomSource(null);
                      setRestoredNoticeKind(null);
                      persistCurrentCustomization({
                        description: nextDescription,
                        customSource: null,
                      });
                    }}
                  />
                </label>
                <div className="space-form-grid">
                  {/* AUI-3074 : n’exposer que les deux politiques réellement encodées dans unleash.workflow.v1.2 */}
                  <FilterableSelect
                    label="Politique IA"
                    value={policy}
                    disabled={saving || readOnlySession}
                    onChange={(next) => {
                      if (next === "forbidden" || next === "allowed_bounded") {
                        setPolicy(next);
                        setCustomSource(null);
                        setRestoredNoticeKind(null);
                        persistCurrentCustomization({ policy: next, customSource: null });
                      }
                    }}
                    options={[
                      {
                        value: "forbidden",
                        label: "Aucun appel IA (déterministe)",
                        description: "Reproductible à 100 %, zéro coût modèle",
                        badge: "Souverain",
                        badgeTone: "local",
                      },
                      {
                        value: "allowed_bounded",
                        label: runtime.localOnlyEnforced
                          ? "Modèle souverain autorisé sous budget borné"
                          : "Modèle autorisé sous budget borné",
                        description: runtime.localOnlyEnforced
                          ? "Mode Airgap actif : seuls les modèles locaux/souverains sont autorisés par la politique active"
                          : "Respecte les plafonds déclarés ; la localité (local vs cloud) est appliquée par les profils de modèles",
                        badge: runtime.localOnlyEnforced ? "Local" : "Encadré",
                        badgeTone: runtime.localOnlyEnforced ? "local" : "cloud",
                      },
                    ]}
                  />
                  <div className="space-stack">
                    <FilterableSelect
                      label="Projet cible"
                      value={activeProjectId ?? ""}
                      disabled={saving || readOnlySession}
                      onChange={(next) => {
                        setChosenProjectId(next || null);
                      }}
                      options={projectsDir.projects.map((p) => ({
                        value: p.id,
                        label: p.name,
                        description: p.description || "Projet actif",
                      }))}
                      emptyMessage={
                        projectLoading
                          ? "Chargement des projets en cours…"
                          : projectReadError
                            ? "Lecture des projets impossible."
                            : "Aucun projet disponible — créez-en un depuis la Vue d’ensemble."
                      }
                    />
                    {projectLoading ? (
                      <p className="space-muted" role="status">
                        Chargement de la liste des projets…
                      </p>
                    ) : null}
                    {projectReadError ? (
                      <div
                        className="space-error-box space-stack"
                        role="alert"
                        data-testid="workflow-wizard-projects-error"
                      >
                        <span>Impossible de lire la liste des projets : {projectReadError}</span>
                        <Button
                          className="control-button"
                          onPress={() => {
                            setProjectAttempt((n) => n + 1);
                          }}
                        >
                          Réessayer la lecture des projets
                        </Button>
                      </div>
                    ) : null}
                    {activeProjectId && initialProjectId && activeProjectId !== initialProjectId ? (
                      <p className="space-muted" role="status">
                        L’ouverture du brouillon basculera la vue vers le projet cible sélectionné.
                      </p>
                    ) : null}
                  </div>
                </div>
                <div className="ui-wizard-summary-box">
                  <div className="ui-wizard-summary-head">
                    <CheckCircle2 size={18} strokeWidth={2} aria-hidden="true" />
                    <strong>
                      {template.kind === "outline"
                        ? "Objectifs du canevas à compléter"
                        : "Objectifs du modèle"}
                    </strong>
                    <span className="badge">
                      {policy === "forbidden"
                        ? "Sans appel IA"
                        : runtime.localOnlyEnforced
                          ? "IA locale encadrée"
                          : "IA encadrée"}
                    </span>
                  </div>
                  <p>
                    {actionCount === null ? (
                      "Aperçu indisponible"
                    ) : (
                      <>
                        Actions et tâches définies · {String(actionCount)} ·{" "}
                        {actionCount === 0 ? "Brouillon à compléter" : "Tous chemins confondus"}
                      </>
                    )}
                  </p>
                  {template.kind === "outline" ? (
                    <p className="space-muted">
                      Ce canevas crée un point de départ provisoire à compléter dans l’éditeur
                      visuel avec vos propres étapes.
                    </p>
                  ) : null}
                  <ol className="ui-struct-timeline">
                    {template.steps.map((s) => (
                      <li key={s.id} className="ui-struct-timeline-item" data-tone="success">
                        <span className="ui-struct-timeline-dot" aria-hidden="true" />
                        <div className="ui-struct-timeline-body">
                          <strong>{s.label}</strong>
                          <p>{s.detail}</p>
                        </div>
                      </li>
                    ))}
                  </ol>
                </div>
                {uncertainOutcome ? (
                  <div
                    className="space-warning-box space-stack"
                    role="alert"
                    data-testid="workflow-wizard-uncertain-outcome"
                  >
                    <strong>
                      Résultat incertain : vérifiez avant de créer un nouveau brouillon
                    </strong>
                    <span>{uncertainOutcome.message}</span>
                    <p className="space-muted">
                      Référence du brouillon : <code>{uncertainOutcome.draftId}</code> · Commande :{" "}
                      <code>{uncertainOutcome.commandId}</code>
                    </p>
                    {uncertainOutcome.checkMessage ? (
                      <p role="status">{uncertainOutcome.checkMessage}</p>
                    ) : null}
                    <div className="space-actions">
                      <Button
                        className="control-button control-button-primary"
                        data-testid="workflow-wizard-verify-uncertain"
                        isPending={uncertainOutcome.checking}
                        isDisabled={uncertainOutcome.checking}
                        onPress={() => {
                          void verifyUncertainOutcome();
                        }}
                      >
                        Vérifier le brouillon existant
                      </Button>
                      {!uncertainOutcome.confirmedAbsent ? (
                        <Button
                          className="control-button"
                          data-testid="workflow-wizard-unlock-uncertain"
                          isDisabled={uncertainOutcome.checking}
                          onPress={() => {
                            setUncertainOutcome((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    confirmedAbsent: true,
                                    checkMessage:
                                      "Nouvelle création déverrouillée manuellement. Vérifiez vos brouillons en cas de doublon.",
                                  }
                                : null,
                            );
                          }}
                        >
                          Autoriser une nouvelle tentative
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : null}
                {saveError ? (
                  <div className="space-error-box space-stack" role="alert">
                    <span>{saveError}</span>
                    <AiLogicAssistButton
                      transport={transport}
                      projectId={activeProjectId}
                      domain="workflow"
                      errorSummary={saveError}
                      currentValue={generatedSource}
                      modelPolicy={policy}
                      onApplyProposal={(nextValue) => {
                        setCustomSource(nextValue);
                        persistCurrentCustomization({ customSource: nextValue });
                        setSaveError(null);
                      }}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="ui-modal-footer">
            {savedNotice ? (
              <Button className="control-button control-button-primary" onPress={handleCloseWizard}>
                Ouvrir le brouillon enregistré
              </Button>
            ) : step > 1 ? (
              <Button
                className="control-button"
                isDisabled={saving}
                onPress={() => {
                  persistCurrentCustomization();
                  setStep(1);
                }}
              >
                <ArrowLeft size={14} strokeWidth={1.85} aria-hidden="true" />
                <span>Retour</span>
              </Button>
            ) : (
              <Button className="control-button" onPress={handleCloseWizard}>
                Annuler
              </Button>
            )}
            {savedNotice ? null : step < 2 ? (
              <Button
                className="control-button control-button-primary"
                data-testid="workflow-wizard-next"
                isDisabled={saving}
                onPress={() => {
                  setStep(2);
                }}
              >
                <span>Continuer</span>
                <ArrowRight size={14} strokeWidth={1.85} aria-hidden="true" />
              </Button>
            ) : (
              <Button
                className="control-button control-button-primary"
                data-testid="workflow-wizard-save"
                isPending={saving}
                isDisabled={
                  saving ||
                  readOnlySession ||
                  (uncertainOutcome !== null && !uncertainOutcome.confirmedAbsent)
                }
                onPress={() => {
                  void saveDraft();
                }}
              >
                {saving ? "Enregistrement…" : "Enregistrer et ouvrir"}
              </Button>
            )}
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
