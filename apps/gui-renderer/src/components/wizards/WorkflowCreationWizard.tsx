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
import { parseCsvText } from "../../ipc/csvEditor";
import { useRuntimeContext } from "../../ipc/runtimeContext";
import type { TransportAdapter } from "../../ipc/types";
import { newUuid } from "../../ipc/uuid";
import {
  extractErrorDetails,
  isOutcomeUnknownError,
  isSuccessReceiptState,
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
import { t, useI18n } from "../../i18n";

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

function detectInlineCsvSeparator(raw: string): "," | ";" {
  const cleaned = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  let inQuotes = false;
  let seenNonWhitespace = false;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned.charAt(i);
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') i += 1;
        else inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      seenNonWhitespace = true;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (seenNonWhitespace) break;
      continue;
    }
    if (ch === ";") return ";";
    if (ch !== " " && ch !== "\t") seenNonWhitespace = true;
  }
  return ",";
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
    get summary() {
      return t("ui.components.wizards.WorkflowCreationWizard.canevas_de_depart_pour_analy_7d38a8");
    },
    defaultPolicy: "forbidden",
    get badge() {
      return t("ui.components.wizards.WorkflowCreationWizard.canevas_a_completer_git_bd1c04");
    },
    steps: [
      {
        id: "inspect",
        label: "Collecter les changements",
        get detail() {
          return t(
            "ui.components.wizards.WorkflowCreationWizard.inspecter_la_branche_courant_8fa2a8",
          );
        },
      },
      {
        id: "checks",
        get label() {
          return t("ui.components.wizards.WorkflowCreationWizard.verifier_la_conformite_3f930d");
        },
        get detail() {
          return t(
            "ui.components.wizards.WorkflowCreationWizard.controler_formatage_et_tests_340f43",
          );
        },
      },
      {
        id: "summary",
        get label() {
          return t("ui.components.wizards.WorkflowCreationWizard.produire_la_synthese_b11772");
        },
        get detail() {
          return t(
            "ui.components.wizards.WorkflowCreationWizard.lister_les_recommandations_c_ee46e9",
          );
        },
      },
    ],
  },
  {
    id: "security-audit",
    kind: "outline",
    get title() {
      return t("ui.components.wizards.WorkflowCreationWizard.audit_securite_2ba3fd");
    },
    get summary() {
      return t("ui.components.wizards.WorkflowCreationWizard.canevas_de_depart_pour_contr_d1d708");
    },
    defaultPolicy: "forbidden",
    get badge() {
      return t("ui.components.wizards.WorkflowCreationWizard.canevas_a_completer_sans_ia_3cc725");
    },
    steps: [
      {
        id: "scan_deps",
        get label() {
          return t("ui.components.wizards.WorkflowCreationWizard.verifier_les_dependances_af282e");
        },
        get detail() {
          return t(
            "ui.components.wizards.WorkflowCreationWizard.controle_des_licences_et_fai_8b9497",
          );
        },
      },
      {
        id: "scan_secrets",
        get label() {
          return t("ui.components.wizards.WorkflowCreationWizard.controler_les_secrets_0c90ac");
        },
        get detail() {
          return t("ui.components.wizards.WorkflowCreationWizard.detection_zero_secret_cb067e");
        },
      },
      {
        id: "verdict",
        label: "Consigner le rapport",
        get detail() {
          return t(
            "ui.components.wizards.WorkflowCreationWizard.validation_prete_pour_audit_8ed022",
          );
        },
      },
    ],
  },
  {
    id: "report-synthesis",
    kind: "outline",
    get title() {
      return t("ui.components.wizards.WorkflowCreationWizard.synthese_rapport_0ea4a6");
    },
    get summary() {
      return t("ui.components.wizards.WorkflowCreationWizard.canevas_de_depart_pour_conso_99b2d9");
    },
    defaultPolicy: "forbidden",
    get badge() {
      return t("ui.components.wizards.WorkflowCreationWizard.canevas_a_completer_markdown_5b6f93");
    },
    steps: [
      {
        id: "gather",
        label: "Rassembler les observations",
        get detail() {
          return t(
            "ui.components.wizards.WorkflowCreationWizard.activite_et_preuves_du_proje_be6051",
          );
        },
      },
      { id: "compose", label: "Structurer le rapport", detail: "Points forts, blocages, suite" },
    ],
  },
  {
    id: "recurring-automation",
    kind: "outline",
    get title() {
      return t("ui.components.wizards.WorkflowCreationWizard.automatisation_recurrente_45dcc9");
    },
    get summary() {
      return t("ui.components.wizards.WorkflowCreationWizard.canevas_de_depart_pour_une_p_7abc9a");
    },
    defaultPolicy: "forbidden",
    get badge() {
      return t("ui.components.wizards.WorkflowCreationWizard.canevas_a_completer_aed644");
    },
    steps: [
      {
        id: "prepare",
        get label() {
          return t("ui.components.wizards.WorkflowCreationWizard.preparer_les_entrees_9bfc2e");
        },
        get detail() {
          return t(
            "ui.components.wizards.WorkflowCreationWizard.valider_les_parametres_borne_1bcf9f",
          );
        },
      },
      {
        id: "execute",
        get label() {
          return t("ui.components.wizards.WorkflowCreationWizard.executer_l_action_bornee_d50136");
        },
        get detail() {
          return t("ui.components.wizards.WorkflowCreationWizard.suivi_etape_par_etape_634092");
        },
      },
      {
        id: "archive",
        get label() {
          return t("ui.components.wizards.WorkflowCreationWizard.archiver_le_resultat_62144e");
        },
        get detail() {
          return t("ui.components.wizards.WorkflowCreationWizard.journalisation_complete_bb2209");
        },
      },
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
  useI18n();
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const [wasOpen, setWasOpen] = useState(isOpen);
  const pendingDraft = useRef<string | null>(null);
  const wizardSessionRef = useRef(0);
  const verifySequenceRef = useRef(0);
  const csvReadSequenceRef = useRef(0);
  const lastInlineCsvSuffixRef = useRef<string | null>(null);
  const templateRadioRefs = useRef(new Map<WorkflowTemplateSpec["id"], HTMLButtonElement | null>());
  const initialStoredDrafts = useMemo(() => readStoredWizardDrafts(), []);
  const draftsByTemplateRef = useRef(
    new Map<WorkflowTemplateSpec["id"], TemplateCustomizationDraft>(initialStoredDrafts),
  );
  useLayoutEffect(() => {
    return () => {
      pendingDraft.current = null;
      wizardSessionRef.current += 1;
      verifySequenceRef.current += 1;
      csvReadSequenceRef.current += 1;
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
  const [inlineCsvReport, setInlineCsvReport] = useState<
    | {
        readonly ok: true;
        readonly filename: string;
        readonly rows: number;
        readonly columns: readonly string[];
      }
    | { readonly ok: false; readonly filename: string; readonly error: string }
    | null
  >(null);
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
      setInlineCsvReport(null);
      lastInlineCsvSuffixRef.current = null;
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
      ? (projectsDir.projectsRead.message ??
        t("ui.components.wizards.WorkflowCreationWizard.erreur_de_lecture_du_catalog_879ff6"))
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
    verifySequenceRef.current += 1;
    csvReadSequenceRef.current += 1;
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
    lastInlineCsvSuffixRef.current = null;
    setRestoredNoticeKind(null);
    setSaveError(null);
  }

  function resetCurrentTemplateToDefaults() {
    if (saving) return;
    draftsByTemplateRef.current.delete(template.id);
    writeStoredWizardDrafts(draftsByTemplateRef.current);
    setName(template.title);
    setDescription(template.summary);
    setPolicy(template.defaultPolicy);
    setCustomSource(null);
    setInlineCsvReport(null);
    lastInlineCsvSuffixRef.current = null;
    setRestoredNoticeKind(null);
  }

  async function verifyUncertainOutcome() {
    if (!uncertainOutcome || uncertainOutcome.checking) return;
    const target = uncertainOutcome;
    const session = wizardSessionRef.current;
    const verifySeq = ++verifySequenceRef.current;
    const isStillCurrent = () =>
      wizardSessionRef.current === session && verifySequenceRef.current === verifySeq;
    setUncertainOutcome({ ...target, checking: true, checkMessage: null });
    try {
      const draftResponse = await transport.executeQuery("GetWorkflowDraft", {
        project_id: target.projectId,
        payload: { draft_id: target.draftId },
      });
      const draftRec = isPlainRecord(draftResponse.result) ? draftResponse.result : null;
      if (
        !draftRec ||
        draftRec.draft_id !== target.draftId ||
        draftRec.project_id !== target.projectId
      ) {
        if (isStillCurrent()) {
          setUncertainOutcome({
            ...target,
            checking: false,
            checkMessage: t(
              "ui.components.wizards.WorkflowCreationWizard.brouillon_relu_incoherent",
            ),
            confirmedAbsent: false,
          });
        }
        return;
      }
      if (!isStillCurrent()) {
        onSubmissionStateChange?.({
          kind: "created",
          draftId: target.draftId,
          name: target.name,
          source: target.source,
          projectId: target.projectId,
          closedDuringRequest: true,
        });
        return;
      }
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
      if (!isStillCurrent()) return;
      const draftDetails = extractErrorDetails(draftError);
      if (draftDetails.code !== "NotFound" && draftDetails.code !== "NotFoundOrHidden") {
        setUncertainOutcome({
          ...target,
          checking: false,
          checkMessage: t(
            "ui.components.wizards.WorkflowCreationWizard.impossible_de_confirmer_l_ex_9baa7f",
            { p0: draftDetails.message },
          ),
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
      if (!isStillCurrent()) return;
      const rec = isPlainRecord(receiptResponse.result) ? receiptResponse.result : null;
      const receiptIdMismatch =
        (typeof rec?.command_id === "string" && rec.command_id !== target.commandId) ||
        (typeof rec?.aggregate_id === "string" && rec.aggregate_id !== target.draftId);
      if (receiptIdMismatch) {
        setUncertainOutcome({
          ...target,
          checking: false,
          checkMessage: t("ui.components.wizards.WorkflowCreationWizard.recu_creation_incoherent"),
          confirmedAbsent: false,
        });
        return;
      }
      const state = typeof rec?.state === "string" ? rec.state.toLowerCase() : "";
      if (state === "accepted" || state === "applied" || state === "completed") {
        setUncertainOutcome({
          ...target,
          checking: false,
          checkMessage: t(
            "ui.components.wizards.WorkflowCreationWizard.le_recu_indique_que_la_comma_8aa44d",
          ),
          confirmedAbsent: false,
        });
        return;
      }
      if (state === "rejected" || state === "blocked" || state === "failed") {
        setUncertainOutcome({
          ...target,
          checking: false,
          checkMessage: t(
            "ui.components.wizards.WorkflowCreationWizard.le_recu_confirme_que_la_crea_2a3384",
          ),
          confirmedAbsent: true,
        });
        return;
      }
      setUncertainOutcome({
        ...target,
        checking: false,
        checkMessage: t(
          "ui.components.wizards.WorkflowCreationWizard.aucun_brouillon_trouve_pour__e253fb",
        ),
        confirmedAbsent: false,
      });
    } catch (receiptError) {
      if (!isStillCurrent()) return;
      const receiptDetails = extractErrorDetails(receiptError);
      if (receiptDetails.code === "NotFound" || receiptDetails.code === "NotFoundOrHidden") {
        setUncertainOutcome({
          ...target,
          checking: false,
          checkMessage: t(
            "ui.components.wizards.WorkflowCreationWizard.aucun_brouillon_ni_recu_trou_4575cf",
          ),
          confirmedAbsent: true,
        });
        return;
      }
      setUncertainOutcome({
        ...target,
        checking: false,
        checkMessage: t(
          "ui.components.wizards.WorkflowCreationWizard.verification_du_recu_impossi_51602e",
          { p0: receiptDetails.message },
        ),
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
      setSaveError(
        t("ui.components.wizards.WorkflowCreationWizard.creez_ou_selectionnez_d_abor_7e85e9"),
      );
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
      const receiptMatches = receipt.command_id === commandId && receipt.aggregate_id === draftId;
      if (!receiptMatches) {
        const msg = t("ui.components.wizards.WorkflowCreationWizard.recu_creation_incoherent");
        onSubmissionStateChange?.({
          kind: "failed",
          draftId,
          name: draftTitle,
          projectId: targetProjectId,
          message: msg,
          uncertain: true,
          closedDuringRequest: !stillOpenOnThisDraft,
        });
        if (stillOpenOnThisDraft) {
          setUncertainOutcome({
            draftId,
            commandId,
            projectId: targetProjectId,
            name: draftTitle,
            source: sourceToSave,
            message: msg,
            checking: false,
            checkMessage: null,
            confirmedAbsent: false,
          });
          setSaveError(null);
        }
        return;
      }
      if (receipt.state === "blocked" || receipt.state === "rejected") {
        const msg = t(
          "ui.components.wizards.WorkflowCreationWizard.le_service_a_refuse_ce_broui_88b542",
        );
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
      if (!isSuccessReceiptState(receipt.state)) {
        const msg = t("ui.components.wizards.WorkflowCreationWizard.recu_creation_incoherent");
        onSubmissionStateChange?.({
          kind: "failed",
          draftId,
          name: draftTitle,
          projectId: targetProjectId,
          message: msg,
          uncertain: true,
          closedDuringRequest: !stillOpenOnThisDraft,
        });
        if (stillOpenOnThisDraft) {
          setUncertainOutcome({
            draftId,
            commandId,
            projectId: targetProjectId,
            name: draftTitle,
            source: sourceToSave,
            message: msg,
            checking: false,
            checkMessage: null,
            confirmedAbsent: false,
          });
          setSaveError(null);
        }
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
            const warning = t(
              "ui.components.wizards.WorkflowCreationWizard.brouillon_enregistre_mais_la_7dffe0",
            );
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
          const warning = t(
            "ui.components.wizards.WorkflowCreationWizard.brouillon_enregistre_mais_la_8580df",
            { p0: extractErrorDetails(validationErr).message },
          );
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
          aria-label={t(
            "ui.components.wizards.WorkflowCreationWizard.assistant_de_creation_de_wor_f6ac34",
          )}
          data-testid="workflow-wizard-modal"
        >
          <div className="ui-modal-header">
            <div className="ui-modal-heading">
              <Heading slot="title" className="ui-modal-title">
                {t(
                  "ui.components.wizards.WorkflowCreationWizard.creer_un_workflow_a_partir_d_618a48",
                )}{" "}
              </Heading>
              <p className="ui-modal-subtitle">
                {t(
                  "ui.components.wizards.WorkflowCreationWizard.choisissez_un_modele_pret_a__906551",
                )}{" "}
              </p>
            </div>
            <Button
              className="shell-icon-button ui-modal-close"
              aria-label={t(
                "ui.components.wizards.WorkflowCreationWizard.fermer_l_assistant_workflow_c35627",
              )}
              onPress={handleCloseWizard}
              data-testid="workflow-creation-wizard-btn-fermer-l-assistant-workflow"
            >
              <X size={16} strokeWidth={1.85} aria-hidden="true" />
            </Button>
          </div>

          <nav
            className="ui-wizard-steps"
            aria-label={t(
              "ui.components.wizards.WorkflowCreationWizard.progression_de_creation_8b8238",
            )}
            data-testid="workflow-creation-wizard-nav-progression-de-creation"
          >
            <span
              className="ui-wizard-step-pill"
              aria-current={step === 1 ? "step" : undefined}
              data-testid="workflow-creation-wizard-badge-1-choisir-un-modele-ou-canev"
            >
              {t(
                "ui.components.wizards.WorkflowCreationWizard.1_choisir_un_modele_ou_canev_2b5cbb",
              )}{" "}
            </span>
            <span
              className="ui-wizard-step-pill"
              aria-current={step === 2 ? "step" : undefined}
              data-testid="workflow-creation-wizard-badge-2-personnaliser-enregistrer"
            >
              {t(
                "ui.components.wizards.WorkflowCreationWizard.2_personnaliser_enregistrer_f6b991",
              )}{" "}
            </span>
          </nav>

          <div className="ui-modal-body space-stack">
            {readOnlySession ? (
              <p
                className="space-warning-box"
                role="status"
                data-testid="workflow-creation-wizard-alert-session-lecture-seule-la-cre"
              >
                {t(
                  "ui.components.wizards.WorkflowCreationWizard.session_lecture_seule_la_cre_9e6a11",
                )}{" "}
              </p>
            ) : null}

            {saving ? (
              <p
                className="space-muted"
                role="status"
                data-testid="workflow-creation-wizard-alert-enregistrement-en-cours-ferm"
              >
                {t(
                  "ui.components.wizards.WorkflowCreationWizard.enregistrement_en_cours_ferm_79f6a9",
                )}{" "}
              </p>
            ) : null}

            {savedNotice ? (
              <p
                className="space-error-box"
                role="alert"
                data-testid="workflow-creation-wizard-alert-item-l982"
              >
                {savedNotice}
              </p>
            ) : step === 1 ? (
              <div
                className="ui-wizard-preset-grid"
                role="radiogroup"
                aria-label={t(
                  "ui.components.wizards.WorkflowCreationWizard.modeles_de_workflow_3a1266",
                )}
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
                        <span
                          className="badge"
                          data-testid="workflow-creation-wizard-badge-item-l1031"
                        >
                          {item.badge}
                        </span>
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
                      {t(
                        "ui.components.wizards.WorkflowCreationWizard.vos_modifications_locales_no_d699c2",
                      )}{" "}
                    </span>
                    <div className="space-actions">
                      <Button
                        className="control-button"
                        isDisabled={saving}
                        onPress={resetCurrentTemplateToDefaults}
                        data-testid="workflow-creation-wizard-btn-reinitialiser-aux-valeurs-du"
                      >
                        {t(
                          "ui.components.wizards.WorkflowCreationWizard.reinitialiser_aux_valeurs_du_90f139",
                        )}{" "}
                      </Button>
                    </div>
                  </div>
                ) : restoredNoticeKind === "defaults" ? (
                  <p
                    className="space-warning-box"
                    role="status"
                    data-testid="workflow-wizard-restored-defaults-notice"
                  >
                    {t(
                      "ui.components.wizards.WorkflowCreationWizard.etape_restauree_avec_les_val_c9c0be",
                    )}{" "}
                  </p>
                ) : null}
                <label className="space-field">
                  <span>
                    {t("ui.components.wizards.WorkflowCreationWizard.nom_du_workflow_2d1061")}
                  </span>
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
                    data-testid="workflow-creation-wizard-input-item-l1081"
                  />
                </label>
                <label className="space-field">
                  <span>{t("ui.components.wizards.WorkflowCreationWizard.objectif_47d1c2")}</span>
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
                    data-testid="workflow-creation-wizard-input-item-l1096"
                  />
                </label>
                <div className="space-form-grid">
                  {/* AUI-3074 : n’exposer que les deux politiques réellement encodées dans unleash.workflow.v1.2 */}
                  <FilterableSelect
                    label={t("ui.components.ui.StructuredDetailModal.politique_ia_505950")}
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
                    testIdPrefix="workflow-creation-wizard-fselect-politique-ia"
                  />
                  <div className="space-stack">
                    <FilterableSelect
                      label={t("ui.components.wizards.WorkflowCreationWizard.projet_cible_f3bbc8")}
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
                            ? t(
                                "ui.components.wizards.WorkflowCreationWizard.lecture_des_projets_impossib_f241b4",
                              )
                            : t(
                                "ui.components.wizards.WorkflowCreationWizard.aucun_projet_disponible_cree_3937df",
                              )
                      }
                      testIdPrefix="workflow-creation-wizard-fselect-projet-cible"
                    />
                    {projectLoading ? (
                      <p
                        className="space-muted"
                        role="status"
                        data-testid="workflow-creation-wizard-alert-chargement-de-la-liste-des-p"
                      >
                        {t(
                          "ui.components.wizards.WorkflowCreationWizard.chargement_de_la_liste_des_p_ff60ca",
                        )}{" "}
                      </p>
                    ) : null}
                    {projectReadError ? (
                      <div
                        className="space-error-box space-stack"
                        role="alert"
                        data-testid="workflow-wizard-projects-error"
                      >
                        <span>
                          {t(
                            "ui.components.wizards.WorkflowCreationWizard.impossible_de_lire_la_liste__3d48d8",
                          )}{" "}
                          {projectReadError}
                        </span>
                        <Button
                          className="control-button"
                          onPress={() => {
                            setProjectAttempt((n) => n + 1);
                          }}
                          data-testid="workflow-creation-wizard-btn-reessayer-la-lecture-des-pro"
                        >
                          {t(
                            "ui.components.wizards.WorkflowCreationWizard.reessayer_la_lecture_des_pro_401368",
                          )}{" "}
                        </Button>
                      </div>
                    ) : null}
                    {activeProjectId && initialProjectId && activeProjectId !== initialProjectId ? (
                      <p
                        className="space-muted"
                        role="status"
                        data-testid="workflow-creation-wizard-alert-l-ouverture-du-brouillon-bas"
                      >
                        {t(
                          "ui.components.wizards.WorkflowCreationWizard.l_ouverture_du_brouillon_bas_58395c",
                        )}{" "}
                      </p>
                    ) : null}
                  </div>
                </div>
                <div className="ui-wizard-summary-box">
                  <div className="ui-wizard-summary-head">
                    <CheckCircle2 size={18} strokeWidth={2} aria-hidden="true" />
                    <strong>
                      {template.kind === "outline"
                        ? t(
                            "ui.components.wizards.WorkflowCreationWizard.objectifs_du_canevas_a_compl_e09049",
                          )
                        : t(
                            "ui.components.wizards.WorkflowCreationWizard.objectifs_du_modele_f264e1",
                          )}
                    </strong>
                    <span
                      className="badge"
                      data-testid="workflow-creation-wizard-badge-sans-appel-ia"
                    >
                      {policy === "forbidden"
                        ? t("ui.components.wizards.WorkflowCreationWizard.sans_appel_ia_8d63d3")
                        : runtime.localOnlyEnforced
                          ? t(
                              "ui.components.wizards.WorkflowCreationWizard.ia_locale_encadree_000ea9",
                            )
                          : t("ui.components.wizards.WorkflowCreationWizard.ia_encadree_b61d11")}
                    </span>
                  </div>
                  <p>
                    {actionCount === null ? (
                      t("ui.components.wizards.WorkflowCreationWizard.apercu_indisponible_d0ce70")
                    ) : (
                      <>
                        {t(
                          "ui.components.wizards.WorkflowCreationWizard.actions_et_taches_definies_e0e50c",
                        )}{" "}
                        {String(actionCount)} ·{" "}
                        {actionCount === 0
                          ? t(
                              "ui.components.wizards.WorkflowCreationWizard.brouillon_a_completer_21f8b0",
                            )
                          : t(
                              "ui.components.wizards.WorkflowCreationWizard.tous_chemins_confondus_9773ec",
                            )}
                      </>
                    )}
                  </p>
                  {template.kind === "outline" ? (
                    <p className="space-muted">
                      {t(
                        "ui.components.wizards.WorkflowCreationWizard.ce_canevas_cree_un_point_de__2756e9",
                      )}{" "}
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
                <div className="space-subcard space-stack" data-testid="workflow-inline-csv-import">
                  <label className="space-field">
                    <span>{t("m321.workflows.inlineCsvLabel")}</span>
                    {/* ovpt-front-guard-allow: GUARD-RAW-HTML pre-existing wizard CSV file input targeted by workflow-inline-csv-input tests */}
                    <input
                      type="file"
                      accept=".csv,.tsv,text/csv"
                      className="control-input"
                      data-testid="workflow-inline-csv-input"
                      disabled={saving || readOnlySession}
                      onChange={(event) => {
                        const file = event.currentTarget.files?.[0];
                        if (!file) return;
                        const readSeq = ++csvReadSequenceRef.current;
                        const session = wizardSessionRef.current;
                        const readPromise =
                          typeof file.text === "function"
                            ? file.text()
                            : new Promise<string>((resolve, reject) => {
                                const reader = new FileReader();
                                reader.onload = () => {
                                  resolve(typeof reader.result === "string" ? reader.result : "");
                                };
                                reader.onerror = () => {
                                  reject(reader.error ?? new Error("CSV read failed"));
                                };
                                reader.readAsText(file);
                              });
                        void readPromise
                          .then((raw) => {
                            if (
                              readSeq !== csvReadSequenceRef.current ||
                              session !== wizardSessionRef.current
                            ) {
                              return;
                            }
                            if (!raw.trim()) {
                              setInlineCsvReport({
                                ok: false,
                                filename: file.name,
                                error: t("m321.workflows.inlineCsvTooShort"),
                              });
                              return;
                            }
                            const sep = detectInlineCsvSeparator(raw);
                            let parsedTable;
                            try {
                              parsedTable = parseCsvText(raw, sep);
                            } catch (parseErr) {
                              const details = extractErrorDetails(parseErr);
                              setInlineCsvReport({
                                ok: false,
                                filename: file.name,
                                error: details.message || t("m321.workflows.inlineCsvNoHeaders"),
                              });
                              return;
                            }
                            const headers = parsedTable.headers
                              .map((h) => h.trim())
                              .filter(Boolean);
                            if (headers.length === 0) {
                              setInlineCsvReport({
                                ok: false,
                                filename: file.name,
                                error: t("m321.workflows.inlineCsvNoHeaders"),
                              });
                              return;
                            }
                            if (parsedTable.rows.length < 1) {
                              setInlineCsvReport({
                                ok: false,
                                filename: file.name,
                                error: t("m321.workflows.inlineCsvTooShort"),
                              });
                              return;
                            }
                            setInlineCsvReport({
                              ok: true,
                              filename: file.name,
                              rows: parsedTable.rows.length,
                              columns: headers,
                            });
                            const summarySuffix = ` [CSV: ${file.name} (${String(parsedTable.rows.length)} rows, cols: ${headers.slice(0, 6).join(", ")})]`;
                            const previousSuffix = lastInlineCsvSuffixRef.current;
                            lastInlineCsvSuffixRef.current = summarySuffix;
                            setCustomSource(null);
                            setDescription((prev) => {
                              const base =
                                previousSuffix && prev.includes(previousSuffix)
                                  ? prev.replace(previousSuffix, "").trim()
                                  : prev.replace(/\s*\[CSV:[^\]]+\]\s*$/u, "").trim();
                              return base ? `${base}${summarySuffix}` : summarySuffix.trim();
                            });
                          })
                          .catch((readErr: unknown) => {
                            if (
                              readSeq !== csvReadSequenceRef.current ||
                              session !== wizardSessionRef.current
                            ) {
                              return;
                            }
                            setInlineCsvReport({
                              ok: false,
                              filename: file.name,
                              error: extractErrorDetails(readErr).message,
                            });
                          });
                      }}
                    />
                  </label>
                  {inlineCsvReport ? (
                    inlineCsvReport.ok ? (
                      <p
                        className="space-receipt-card"
                        role="status"
                        data-testid="workflow-inline-csv-valid"
                      >
                        {t("m321.workflows.inlineCsvValid", {
                          file: inlineCsvReport.filename,
                          rows: String(inlineCsvReport.rows),
                          cols: String(inlineCsvReport.columns.length),
                        })}
                      </p>
                    ) : (
                      <p
                        className="space-error-box"
                        role="alert"
                        data-testid="workflow-inline-csv-error"
                      >
                        {inlineCsvReport.error}
                      </p>
                    )
                  ) : null}
                </div>
                {uncertainOutcome ? (
                  <div
                    className="space-warning-box space-stack"
                    role="alert"
                    data-testid="workflow-wizard-uncertain-outcome"
                  >
                    <strong>
                      {t(
                        "ui.components.wizards.WorkflowCreationWizard.resultat_incertain_verifiez__1882f4",
                      )}{" "}
                    </strong>
                    <span>{uncertainOutcome.message}</span>
                    <p className="space-muted">
                      {t(
                        "ui.components.wizards.WorkflowCreationWizard.reference_du_brouillon_7a8632",
                      )}{" "}
                      <code>{uncertainOutcome.draftId}</code>{" "}
                      {t("ui.components.wizards.WorkflowCreationWizard.commande_ed6895")}{" "}
                      <code>{uncertainOutcome.commandId}</code>
                    </p>
                    {uncertainOutcome.checkMessage ? (
                      <p role="status" data-testid="workflow-creation-wizard-alert-item-l1384">
                        {uncertainOutcome.checkMessage}
                      </p>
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
                        {t(
                          "ui.components.wizards.WorkflowCreationWizard.verifier_le_brouillon_exista_ad6413",
                        )}{" "}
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
                          {t(
                            "ui.components.wizards.WorkflowCreationWizard.autoriser_une_nouvelle_tenta_35f461",
                          )}{" "}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : null}
                {saveError ? (
                  <div
                    className="space-error-box space-stack"
                    role="alert"
                    data-testid="workflow-creation-wizard-alert-item-l1427"
                  >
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
              <Button
                className="control-button control-button-primary"
                onPress={handleCloseWizard}
                data-testid="workflow-creation-wizard-btn-ouvrir-le-brouillon-enregist"
              >
                {t(
                  "ui.components.wizards.WorkflowCreationWizard.ouvrir_le_brouillon_enregist_a083c2",
                )}{" "}
              </Button>
            ) : step > 1 ? (
              <Button
                className="control-button"
                isDisabled={saving}
                onPress={() => {
                  persistCurrentCustomization();
                  setStep(1);
                }}
                data-testid="workflow-creation-wizard-btn-item-l1456"
              >
                <ArrowLeft size={14} strokeWidth={1.85} aria-hidden="true" />
                <span>{t("ui.components.wizards.ProviderSetupWizard.retour_e5befb")}</span>
              </Button>
            ) : (
              <Button
                className="control-button"
                onPress={handleCloseWizard}
                data-testid="workflow-creation-wizard-btn-annuler"
              >
                {t("ui.components.ui.AiLogicAssistModal.annuler_49ba32")}{" "}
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
                <span>{t("ui.components.wizards.WorkflowCreationWizard.continuer")}</span>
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
                {saving
                  ? "Enregistrement…"
                  : t("ui.components.wizards.WorkflowCreationWizard.enregistrer_et_ouvrir_1e4b75")}
              </Button>
            )}
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
