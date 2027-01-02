// SPDX-License-Identifier: Apache-2.0

import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Copy,
  CopyPlus,
  Download,
  PlayCircle,
  Search,
  Upload,
} from "lucide-react";
import { downloadJsonFile, sanitizeFilenameSegment } from "../../utils/markdownExport";
import { formatEnumLabel, readString } from "../../spaces/shared";
import { TechnicalDetails } from "../ui/TechnicalDetails";
import { workflowNodeAt, type WorkflowDocument } from "./visualWorkflowEditorModel";
import {
  duplicateWorkflowStepAtPath,
  flattenWorkflowSteps,
  moveWorkflowStepAtPath,
  parseImportedWorkflowJson,
  summarizeWorkflowScale,
  type FlatWorkflowStep,
  type WorkflowFilterKind,
} from "./workflowTierPresets";
import { t, useI18n } from "../../i18n";

export type DryRunDiagnosticView = {
  readonly code: string;
  readonly severity: string;
  readonly pointer: string;
  readonly message: string;
  readonly suggestion: string | null;
};

export type DryRunValidationView = {
  readonly status: "valid" | "invalid";
  readonly validationReportId: string;
  readonly normalizedDigest: string | null;
  readonly diagnostics: readonly DryRunDiagnosticView[];
};

export type WorkbenchSimulationView = {
  readonly simulationId: string;
  readonly resultStatus: string;
  readonly completionSatisfied: boolean | null;
  readonly failureCode: string | null;
  readonly exploredPathsCount: number;
  readonly maxPaths: number | null;
  readonly fixtureKeys: readonly string[];
  readonly visited: readonly string[];
  readonly unexploredBranches: readonly string[];
  readonly limitations: readonly string[];
};

const STEP_PAGE_SIZE = 25;

const KIND_LABELS: Readonly<Record<string, string>> = {
  action: "Action",
  get task() {
    return t("ui.components.workflows.WorkflowScaleWorkbench.etape_agent_4eef13");
  },
  choice: "Condition",
  get parallel() {
    return t("ui.components.workflows.WorkflowScaleWorkbench.parallele_28ffdf");
  },
  for_each: "Boucle",
  get repeat() {
    return t("ui.components.workflows.WorkflowScaleWorkbench.repetition_e2192b");
  },
  get fail() {
    return t("ui.components.workflows.WorkflowScaleWorkbench.arret_102bcc");
  },
  get sequence() {
    return t("ui.components.workflows.WorkflowScaleWorkbench.sequence_74f70e");
  },
};

const FILTER_OPTIONS: readonly { readonly id: WorkflowFilterKind; readonly label: string }[] = [
  {
    id: "all",
    get label() {
      return t("ui.components.wizards.ProviderSetupWizard.tous_b97ae3");
    },
  },
  { id: "action", label: "Action" },
  { id: "choice", label: "Condition" },
  {
    id: "parallel",
    get label() {
      return t("ui.components.workflows.WorkflowScaleWorkbench.parallele_28ffdf");
    },
  },
  { id: "loop", label: "Boucle" },
];

function pluralizeFr(count: number, singular: string, plural = `${singular}s`): string {
  return `${String(count)} ${count > 1 ? plural : singular}`;
}

// AUI-2882 : rend les noms de champs entre accents graves dans des éléments <code> sans afficher de backticks bruts.
function renderInlineCodeMessage(message: string) {
  const parts = message.split(/`([^`]+)`/g);
  return parts.map((segment, idx) =>
    idx % 2 === 1 ? (
      <code key={`code-${String(idx)}-${segment}`}>{segment}</code>
    ) : (
      <span key={`txt-${String(idx)}`}>{segment}</span>
    ),
  );
}

type ImportSourceOrigin =
  | { readonly kind: "file"; readonly fileName: string }
  | { readonly kind: "manual"; readonly baseFileName: string | null };

function describeImportOrigin(origin: ImportSourceOrigin | null): string {
  if (!origin) return "saisie manuelle";
  if (origin.kind === "file")
    return t("ui.components.workflows.WorkflowScaleWorkbench.fichier_p0_11985b", {
      p0: origin.fileName,
    });
  return origin.baseFileName
    ? t("ui.components.workflows.WorkflowScaleWorkbench.saisie_manuelle_modifiee_dep_213338", {
        p0: origin.baseFileName,
      })
    : "saisie manuelle";
}

const StepWorkbenchRow = memo(function StepWorkbenchRow({
  step,
  index,
  expanded,
  disabled,
  onToggle,
  onDuplicate,
  onMove,
  onSelectOnGraph,
}: {
  readonly step: FlatWorkflowStep;
  readonly index: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
  readonly onToggle: (path: string) => void;
  readonly onDuplicate: (path: string) => void;
  readonly onMove: (path: string, direction: -1 | 1) => void;
  readonly onSelectOnGraph?: ((path: string) => void) | undefined;
}) {
  useI18n();
  const bodyId = useId();
  const kindLabel = KIND_LABELS[step.kind] ?? step.kind;

  return (
    <li
      className="wf-workbench-step-card"
      data-testid={`workbench-step-row-${step.id}`}
      data-expanded={expanded ? "true" : "false"}
    >
      <div className="wf-workbench-step-head">
        <button
          type="button"
          className="wf-workbench-step-toggle"
          data-testid={`step-toggle-${step.id}`}
          aria-expanded={expanded}
          aria-controls={expanded ? bodyId : undefined}
          onClick={() => {
            onToggle(step.path);
          }}
        >
          <ChevronRight
            size={15}
            strokeWidth={2}
            className="wf-workbench-chevron"
            aria-hidden="true"
          />
          <span className="wf-workbench-step-index">{String(index + 1)}</span>
          <span className="wf-workbench-step-title">
            <strong>{step.label}</strong>
            <small>{step.summary}</small>
          </span>
          <span
            className="badge wf-workbench-kind-badge"
            data-testid="workflow-scale-workbench-badge-item-l184"
          >
            {kindLabel}
          </span>
        </button>
        <div
          className="wf-workbench-step-actions"
          role="group"
          aria-label={`Actions ${step.label}`}
        >
          <Button
            className="control-button wf-step-action-btn"
            data-testid={`step-duplicate-${step.id}`}
            aria-label={`Dupliquer ${step.label}`}
            isDisabled={disabled || !step.canDuplicate}
            onPress={() => {
              onDuplicate(step.path);
            }}
          >
            <Copy size={13} strokeWidth={1.85} aria-hidden="true" />
            <span>Dupliquer</span>
          </Button>
          <Button
            className="control-button wf-step-action-btn"
            data-testid={`step-move-up-${step.id}`}
            aria-label={`Monter ${step.label}`}
            isDisabled={disabled || !step.canMoveUp}
            onPress={() => {
              onMove(step.path, -1);
            }}
          >
            <ArrowUp size={13} strokeWidth={1.85} aria-hidden="true" />
            <span>Monter</span>
          </Button>
          <Button
            className="control-button wf-step-action-btn"
            data-testid={`step-move-down-${step.id}`}
            aria-label={`Descendre ${step.label}`}
            isDisabled={disabled || !step.canMoveDown}
            onPress={() => {
              onMove(step.path, 1);
            }}
          >
            <ArrowDown size={13} strokeWidth={1.85} aria-hidden="true" />
            <span>Descendre</span>
          </Button>
        </div>
      </div>
      {/* AUI-0776 : monter le bloc de détails uniquement lorsque la ligne est dépliée */}
      {expanded ? (
        <div id={bodyId} className="wf-workbench-step-body">
          <dl className="wf-workbench-step-meta">
            <div>
              <dt>{t("auth.username")}</dt>
              <dd className="mono">{step.id}</dd>
            </div>
            <div>
              <dt>{t("ui.components.workflows.WorkflowScaleWorkbench.emplacement")}</dt>
              <dd className="mono">{step.path}</dd>
            </div>
            {step.operationId ? (
              <div>
                <dt>{t("ui.components.workflows.WorkflowScaleWorkbench.operation_a1fa7e")}</dt>
                <dd className="mono">{step.operationId}</dd>
              </div>
            ) : null}
            {step.timeoutSeconds !== null ? (
              <div>
                <dt>
                  {t("ui.components.workflows.WorkflowScaleWorkbench.delai_tentatives_ecc5b0")}
                </dt>
                <dd>
                  {String(step.timeoutSeconds)}{" "}
                  {t("ui.components.workflows.WorkflowScaleWorkbench.s_23c9b0")}{" "}
                  {pluralizeFr(step.maxAttempts ?? 1, "essai")}
                </dd>
              </div>
            ) : null}
          </dl>
          {onSelectOnGraph ? (
            <Button
              className="control-button"
              onPress={() => {
                onSelectOnGraph(step.path);
              }}
              data-testid="workflow-scale-workbench-btn-selectionner-sur-le-graphe"
            >
              {t(
                "ui.components.workflows.WorkflowScaleWorkbench.selectionner_sur_le_graphe_fc0491",
              )}{" "}
            </Button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
});

export const WorkflowScaleWorkbench = memo(function WorkflowScaleWorkbench({
  definition,
  sourceText,
  onUpdateDocument,
  onCloneWorkflow,
  onImportWorkflowJson,
  onDryRun,
  onValidateSyntax,
  onSelectStepOnGraph,
  dryRunReport,
  simulationReport = null,
  observedGuardStatus = null,
  saveConsentRequired = false,
  saveConsentIntent = null,
  onConsentSaveAndSimulate,
  onDismissSaveConsent,
  loopFixtureError = null,
  onOpenLoopFixtures,
  dryRunPending = false,
  dryRunVisible = false,
  validationStatusLabel,
  disabled = false,
  canEditProject = true,
  catalogReady = true,
  hasUnsavedChanges = false,
}: {
  readonly definition: WorkflowDocument | null;
  readonly sourceText: string;
  readonly onUpdateDocument: (nextDoc: WorkflowDocument, notice?: string) => void;
  readonly onCloneWorkflow: () => void;
  readonly onImportWorkflowJson: (formattedJson: string) => void;
  readonly onDryRun: () => void;
  readonly onValidateSyntax?: (() => void) | undefined;
  readonly onSelectStepOnGraph?: (path: string) => void;
  readonly dryRunReport: DryRunValidationView | null;
  readonly simulationReport?: WorkbenchSimulationView | null | undefined;
  readonly observedGuardStatus?: string | null | undefined;
  readonly saveConsentRequired?: boolean;
  readonly saveConsentIntent?: "validate" | "simulate" | null | undefined;
  readonly onConsentSaveAndSimulate?: (() => void) | undefined;
  readonly onDismissSaveConsent?: (() => void) | undefined;
  readonly loopFixtureError?: string | null | undefined;
  readonly onOpenLoopFixtures?: (() => void) | undefined;
  readonly dryRunPending?: boolean;
  readonly dryRunVisible?: boolean;
  readonly validationStatusLabel: string;
  readonly disabled?: boolean;
  readonly canEditProject?: boolean;
  readonly catalogReady?: boolean;
  readonly hasUnsavedChanges?: boolean;
}) {
  const { t } = useI18n();
  const [searchTerm, setSearchTerm] = useState("");
  const [filterKind, setFilterKind] = useState<WorkflowFilterKind>("all");
  const [visibleLimit, setVisibleLimit] = useState(STEP_PAGE_SIZE);
  const [defaultExpanded, setDefaultExpanded] = useState(false);
  const [manualExpanded, setManualExpanded] = useState<ReadonlyMap<string, boolean>>(new Map());
  const importEpoch = useRef(0);
  useEffect(() => {
    return () => {
      importEpoch.current += 1;
    };
  }, []);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [fileRead, setFileRead] = useState<"ready" | "loading" | "failed">("ready");
  const [importOrigin, setImportOrigin] = useState<ImportSourceOrigin | null>(null);
  const [pendingFileName, setPendingFileName] = useState<string | null>(null);
  const [failedFileName, setFailedFileName] = useState<string | null>(null);
  const filePending = fileRead !== "ready";
  const [importError, setImportError] = useState<string | null>(null);
  const [stepNotice, setStepNotice] = useState<string | null>(null);

  const summary = useMemo(() => summarizeWorkflowScale(definition), [definition]);
  const allSteps = useMemo(() => flattenWorkflowSteps(definition), [definition]);

  // L’emplacement change au déplacement. Un brouillon à identifiants ambigus garde ses clés de position.
  const keyByPath = useMemo(() => {
    const seen = new Set<string>();
    const repeated = new Set<string>();
    for (const entry of allSteps) {
      if (seen.has(entry.id)) repeated.add(entry.id);
      seen.add(entry.id);
    }
    return new Map(
      allSteps.map((step) => [step.path, repeated.has(step.id) ? step.path : step.id]),
    );
  }, [allSteps]);

  const categoryCounts = useMemo(() => {
    const counts: Record<WorkflowFilterKind, number> = {
      all: allSteps.length,
      action: 0,
      choice: 0,
      parallel: 0,
      loop: 0,
    };
    for (const step of allSteps) {
      if (step.filterCategory !== "other") {
        counts[step.filterCategory] += 1;
      }
    }
    return counts;
  }, [allSteps]);

  const filteredSteps = useMemo(() => {
    const needle = searchTerm.trim().toLocaleLowerCase();
    return allSteps.filter((step) => {
      if (filterKind !== "all" && step.filterCategory !== filterKind) {
        return false;
      }
      if (!needle) return true;
      return (
        step.label.toLocaleLowerCase().includes(needle) ||
        step.id.toLocaleLowerCase().includes(needle) ||
        (step.operationId?.toLocaleLowerCase().includes(needle) ?? false) ||
        step.summary.toLocaleLowerCase().includes(needle)
      );
    });
  }, [allSteps, filterKind, searchTerm]);

  const visibleSteps = useMemo(
    () => filteredSteps.slice(0, visibleLimit),
    [filteredSteps, visibleLimit],
  );
  const hiddenStepsCount = Math.max(0, filteredSteps.length - visibleSteps.length);

  const allVisibleExpanded = useMemo(
    () =>
      visibleSteps.length > 0 &&
      visibleSteps.every(
        (step) => manualExpanded.get(keyByPath.get(step.path) ?? step.path) ?? defaultExpanded,
      ),
    [defaultExpanded, visibleSteps, manualExpanded, keyByPath],
  );

  const handleToggleStep = useCallback(
    (path: string) => {
      const id = keyByPath.get(path) ?? path;
      setManualExpanded((prev) => new Map(prev).set(id, !(prev.get(id) ?? defaultExpanded)));
    },
    [defaultExpanded, keyByPath],
  );

  const handleDuplicateStep = useCallback(
    (path: string) => {
      if (!definition) return;
      const result = duplicateWorkflowStepAtPath(definition, path);
      if (!result) return;
      onUpdateDocument(
        result.document,
        t("ui.components.workflows.WorkflowScaleWorkbench.etape_dupliquee_dans_le_brou_271841"),
      );
      setStepNotice(
        t("ui.components.workflows.WorkflowScaleWorkbench.etape_dupliquee_enregistrez__ead97d"),
      );
      const copy = workflowNodeAt(result.document, result.insertedPath);
      const id = readString(copy ?? {}, "id", result.insertedPath);
      setManualExpanded((prev) => new Map(prev).set(id, true));
    },
    [definition, onUpdateDocument, t],
  );

  const handleMoveStep = useCallback(
    (path: string, direction: -1 | 1) => {
      if (!definition) return;
      const result = moveWorkflowStepAtPath(definition, path, direction);
      if (!result) return;
      onUpdateDocument(
        result.document,
        t("ui.components.workflows.WorkflowScaleWorkbench.ordre_des_etapes_mis_a_jour_a49db8"),
      );
      setStepNotice(
        direction < 0
          ? t("ui.components.workflows.WorkflowScaleWorkbench.etape_deplacee_vers_le_haut_665f4a")
          : t("ui.components.workflows.WorkflowScaleWorkbench.etape_deplacee_vers_le_bas_e2b9f4"),
      );
    },
    [definition, onUpdateDocument, t],
  );

  const workflowTitle = readString(definition ?? {}, "name", "Workflow");

  function handleExportJson() {
    const slug = sanitizeFilenameSegment(workflowTitle, "workflow");
    const content = definition ? JSON.stringify(definition, null, 2) : sourceText;
    if (!downloadJsonFile(`unleash-workflow-${slug}.json`, content)) {
      setStepNotice(
        t("ui.components.workflows.WorkflowScaleWorkbench.impossible_de_telecharger_le_c9418f"),
      );
      return;
    }
    setStepNotice(
      t("ui.components.workflows.WorkflowScaleWorkbench.export_json_declenche_pour_p_d087d1", {
        p0: workflowTitle,
      }),
    );
  }

  function handleApplyImport() {
    if (disabled || !canEditProject || !catalogReady || filePending) return;
    const parsed = parseImportedWorkflowJson(importText);
    if (!parsed.ok) {
      setImportError(parsed.error);
      return;
    }
    importEpoch.current += 1;
    setImportError(null);
    setImportOpen(false);
    setImportText("");
    setImportOrigin(null);
    setPendingFileName(null);
    setFailedFileName(null);
    onImportWorkflowJson(parsed.formattedJson);
    setStepNotice(
      hasUnsavedChanges
        ? t("ui.components.workflows.WorkflowScaleWorkbench.confirmation_requise_avant_d_e7c78d")
        : t("ui.components.workflows.WorkflowScaleWorkbench.json_charge_dans_l_editeur_c_cf7c02"),
    );
  }

  const showResultCard = dryRunVisible && (dryRunReport !== null || simulationReport !== null);
  const effectiveConsentIntent: "validate" | "simulate" = saveConsentIntent ?? "simulate";
  const resultTone: "invalid" | "warning" | "valid" =
    dryRunReport?.status === "invalid" || simulationReport?.resultStatus === "failed"
      ? "invalid"
      : simulationReport?.completionSatisfied === false ||
          simulationReport?.resultStatus === "bounded_partial"
        ? "warning"
        : "valid";
  const simulationTone: "invalid" | "warning" | "valid" =
    simulationReport?.resultStatus === "failed"
      ? "invalid"
      : simulationReport?.completionSatisfied === false ||
          simulationReport?.resultStatus === "bounded_partial"
        ? "warning"
        : "valid";

  return (
    <section
      className="wf-scale-workbench"
      aria-label={t(
        "ui.components.workflows.WorkflowScaleWorkbench.synthese_simulation_et_explo_934190",
      )}
      data-testid="workflow-scale-workbench"
    >
      <div className="wf-scale-summary" data-testid="workflow-scale-summary">
        <div className="wf-scale-metric">
          <span className="wf-scale-metric-label">
            {t("ui.components.ui.StructuredDetailModal.etapes_adabc0")}
          </span>
          <strong>
            {pluralizeFr(summary.actionSteps, "action")} (
            {pluralizeFr(
              summary.totalSteps,
              t("ui.components.workflows.WorkflowScaleWorkbench.n_ud_c3b4fd"),
            )}
            )
          </strong>
        </div>
        <div className="wf-scale-metric">
          <span className="wf-scale-metric-label">
            {t("ui.components.workflows.WorkflowScaleWorkbench.branches_paralleles_55ffb6")}
          </span>
          <strong>
            {String(summary.parallelBranches)} ({pluralizeFr(summary.parallelGroups, "bloc")})
          </strong>
        </div>
        <div className="wf-scale-metric">
          <span className="wf-scale-metric-label">
            {t("ui.components.workflows.WorkflowScaleWorkbench.conditions_boucles_86bf6b")}
          </span>
          <strong>
            {String(summary.choiceCount)} / {String(summary.loopCount)}
          </strong>
        </div>
        <div className="wf-scale-metric">
          <span className="wf-scale-metric-label">
            {t("ui.components.workflows.WorkflowScaleWorkbench.budget_politique_bc69ff")}
          </span>
          <strong>
            {summary.modelPolicyLabel} · {pluralizeFr(summary.maxLlmCalls, "appel")} /{" "}
            {summary.maxCostUsd}
          </strong>
        </div>
        <div className="wf-scale-metric">
          <span className="wf-scale-metric-label">
            {t("ui.components.workflows.WorkflowScaleWorkbench.validation_dd74d1")}
          </span>
          <strong data-testid="workflow-scale-validation-status">{validationStatusLabel}</strong>
        </div>
      </div>

      <div className="wf-scale-toolbar">
        <Button
          className="control-button control-button-primary"
          data-testid="workflow-dry-run-button"
          isDisabled={disabled || !canEditProject}
          isPending={dryRunPending}
          onPress={onDryRun}
        >
          <PlayCircle size={15} strokeWidth={1.85} aria-hidden="true" />
          <span>
            {t("ui.components.workflows.WorkflowScaleWorkbench.simuler_le_workflow_0fdd6a")}
          </span>
        </Button>
        {onValidateSyntax ? (
          <Button
            className="control-button"
            data-testid="workflow-validate-syntax-button"
            isDisabled={disabled || !canEditProject}
            isPending={dryRunPending}
            onPress={onValidateSyntax}
          >
            {t("ui.components.workflows.WorkflowScaleWorkbench.valider_la_syntaxe_f65431")}{" "}
          </Button>
        ) : null}
        <Button
          className="control-button"
          data-testid="workflow-clone-button"
          isDisabled={disabled || !canEditProject || !catalogReady}
          onPress={onCloneWorkflow}
        >
          <CopyPlus size={14} strokeWidth={1.85} aria-hidden="true" />
          <span>
            {t("ui.components.workflows.WorkflowScaleWorkbench.cloner_ce_workflow_59ed9d")}
          </span>
        </Button>
        <Button
          className="control-button"
          data-testid="workflow-export-json"
          onPress={handleExportJson}
        >
          <Download size={14} strokeWidth={1.85} aria-hidden="true" />
          <span>{t("ui.components.workflows.WorkflowScaleWorkbench.exporter_json_c44485")}</span>
        </Button>
        <Button
          className="control-button"
          data-testid="workflow-import-json-toggle"
          aria-expanded={importOpen}
          isDisabled={disabled || !canEditProject || !catalogReady}
          onPress={() => {
            importEpoch.current += 1;
            if (fileRead === "loading") {
              setFileRead("ready");
              setPendingFileName(null);
            }
            setImportOpen((open) => !open);
            if (fileRead !== "failed") {
              setImportError(null);
            }
          }}
        >
          <Upload size={14} strokeWidth={1.85} aria-hidden="true" />
          <span>{t("ui.components.workflows.WorkflowScaleWorkbench.importer_json_ccc165")}</span>
        </Button>
      </div>

      {/* AUI-0770 & AUI-4479 : demande de consentement explicite alignée sur l’action demandée (valider vs simuler) */}
      {saveConsentRequired ? (
        <div
          className="space-warning-box space-stack"
          role="alertdialog"
          aria-label={
            effectiveConsentIntent === "validate"
              ? "Enregistrement requis avant validation"
              : "Enregistrement requis avant simulation"
          }
          data-testid="workflow-simulation-save-required"
        >
          <strong>
            {effectiveConsentIntent === "validate"
              ? "Enregistrement requis avant validation"
              : "Enregistrement requis avant validation et simulation"}
          </strong>
          <p className="space-muted">
            {effectiveConsentIntent === "validate"
              ? t(
                  "ui.components.workflows.WorkflowScaleWorkbench.ce_brouillon_n_est_pas_encor_dc0c9d",
                )
              : t(
                  "ui.components.workflows.WorkflowScaleWorkbench.ce_brouillon_n_est_pas_encor_990aeb",
                )}
          </p>
          <div className="space-actions">
            {onConsentSaveAndSimulate ? (
              <Button
                className="control-button control-button-primary"
                data-testid="workflow-simulation-consent-save"
                isDisabled={disabled || !canEditProject || dryRunPending}
                onPress={onConsentSaveAndSimulate}
              >
                {effectiveConsentIntent === "validate"
                  ? t(
                      "ui.components.workflows.WorkflowScaleWorkbench.enregistrer_puis_valider_6bd3ef",
                    )
                  : t(
                      "ui.components.workflows.WorkflowScaleWorkbench.enregistrer_puis_simuler_67e93f",
                    )}
              </Button>
            ) : null}
            {onDismissSaveConsent ? (
              <Button
                className="control-button"
                onPress={onDismissSaveConsent}
                data-testid="workflow-scale-workbench-btn-annuler"
              >
                {t("ui.components.ui.AiLogicAssistModal.annuler_49ba32")}{" "}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* AUI-4480 : signaler directement toute donnée de boucle invalide bloquant la simulation */}
      {loopFixtureError ? (
        <div
          className="space-error-box space-stack"
          role="alert"
          data-testid="workflow-workbench-loop-fixture-error"
        >
          <strong>
            {t(
              "ui.components.workflows.WorkflowScaleWorkbench.simulation_bloquee_par_une_d_76fa51",
            )}
          </strong>
          <span>{loopFixtureError}</span>
          {onOpenLoopFixtures ? (
            <div className="space-actions">
              <Button
                className="control-button"
                onPress={onOpenLoopFixtures}
                data-testid="workflow-scale-workbench-btn-corriger-les-donnees-de-bouc"
              >
                {t(
                  "ui.components.workflows.WorkflowScaleWorkbench.corriger_les_donnees_de_bouc_a6e2aa",
                )}{" "}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {importOpen ? (
        <div className="wf-import-panel" data-testid="workflow-import-panel">
          <label className="space-field">
            <span>
              {t(
                "ui.components.workflows.WorkflowScaleWorkbench.importer_une_definition_work_cfd9bf",
              )}
            </span>
            <textarea
              className="control-input mono"
              data-testid="workflow-import-textarea"
              rows={5}
              value={importText}
              placeholder='{"schema_version": "unleash.workflow.v1.2", …}'
              onChange={(event) => {
                importEpoch.current += 1;
                setFileRead("ready");
                setPendingFileName(null);
                setFailedFileName(null);
                setImportOrigin((prev) => ({
                  kind: "manual",
                  baseFileName:
                    prev?.kind === "file" ? prev.fileName : (prev?.baseFileName ?? null),
                }));
                setImportText(event.currentTarget.value);
                setImportError(null);
              }}
            />
          </label>
          <div className="space-actions">
            <label className="control-button wf-file-upload-label">
              <span>
                {t("ui.components.workflows.WorkflowScaleWorkbench.charger_un_fichier_json_8b4294")}
              </span>
              <input
                type="file"
                accept=".json,application/json"
                className="sr-only"
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  if (!file) return;
                  const chosenName =
                    typeof file.name === "string" && file.name.trim().length > 0
                      ? file.name.trim()
                      : null;
                  const epoch = ++importEpoch.current;
                  event.currentTarget.value = "";
                  setFileRead("loading");
                  setPendingFileName(chosenName);
                  setFailedFileName(null);
                  setImportError(null);
                  void file.text().then(
                    (content) => {
                      if (epoch !== importEpoch.current) return;
                      setFileRead("ready");
                      setPendingFileName(null);
                      setFailedFileName(null);
                      setImportOrigin({
                        kind: "file",
                        fileName: chosenName ?? "fichier sélectionné",
                      });
                      setImportText(content);
                      setImportError(null);
                    },
                    () => {
                      if (epoch === importEpoch.current) {
                        setFileRead("failed");
                        setPendingFileName(null);
                        setFailedFileName(chosenName);
                        setImportError(
                          chosenName
                            ? `Lecture du fichier impossible (« ${chosenName} »).`
                            : "Lecture du fichier impossible.",
                        );
                      }
                    },
                  );
                }}
                data-testid="workflow-scale-workbench-input-item-l744"
              />
            </label>
            <Button
              className="control-button control-button-primary"
              data-testid="workflow-import-submit"
              isDisabled={disabled || !canEditProject || !catalogReady || filePending}
              onPress={handleApplyImport}
            >
              {t("ui.components.workflows.WorkflowScaleWorkbench.importer_et_valider_adb6cb")}{" "}
            </Button>
            <Button
              className="control-button"
              onPress={() => {
                importEpoch.current += 1;
                setFileRead("ready");
                setImportText("");
                setImportOrigin(null);
                setPendingFileName(null);
                setFailedFileName(null);
                setImportOpen(false);
                setImportError(null);
              }}
              data-testid="workflow-scale-workbench-btn-annuler-2"
            >
              {t("ui.components.ui.AiLogicAssistModal.annuler_49ba32")}{" "}
            </Button>
          </div>
          {fileRead === "loading" ? (
            <p role="status" data-testid="workflow-scale-workbench-alert-lecture-du-fichier">
              {t("ui.components.workflows.WorkflowScaleWorkbench.lecture_du_fichier_5e8482")}
            </p>
          ) : null}
          {/* AUI-2942 : tracer clairement la provenance du fichier lu, en cours ou conservé après erreur */}
          {pendingFileName || failedFileName || importOrigin ? (
            <p className="space-muted" data-testid="workflow-import-origin">
              {fileRead === "loading" && pendingFileName
                ? t(
                    "ui.components.workflows.WorkflowScaleWorkbench.fichier_en_cours_de_lecture__4500d6",
                    { p0: pendingFileName },
                  )
                : fileRead === "failed" && importText.trim()
                  ? `Texte conservé à l’écran : ${describeImportOrigin(importOrigin)}${failedFileName ? ` (le fichier « ${failedFileName} » n’a pas pu être lu)` : ""}.`
                  : importOrigin
                    ? t("ui.components.workflows.WorkflowScaleWorkbench.source_active_p0_d12aa6", {
                        p0: describeImportOrigin(importOrigin),
                      })
                    : null}
            </p>
          ) : null}
          {fileRead === "failed" && importText.trim() ? (
            <Button
              className="control-button"
              onPress={() => {
                setFileRead("ready");
                setFailedFileName(null);
                setImportError(null);
              }}
              data-testid="workflow-scale-workbench-btn-utiliser-le-texte-affiche"
            >
              {t(
                "ui.components.workflows.WorkflowScaleWorkbench.utiliser_le_texte_affiche_8a7a0f",
              )}{" "}
            </Button>
          ) : null}
          {importError ? (
            <p className="space-error-box" role="alert" data-testid="workflow-import-error">
              {renderInlineCodeMessage(importError)}
            </p>
          ) : null}
        </div>
      ) : null}

      {/* AUI-0773, AUI-0774 & AUI-4481 : séparer validation structurelle, simulation déterministe et garde observée */}
      {showResultCard ? (
        <section
          className={
            resultTone === "invalid"
              ? "wf-dry-run-card wf-dry-run-invalid"
              : resultTone === "warning"
                ? "wf-dry-run-card wf-dry-run-warning"
                : "wf-dry-run-card wf-dry-run-valid"
          }
          data-tone={resultTone}
          aria-label={t(
            "ui.components.workflows.WorkflowScaleWorkbench.resultat_de_validation_et_si_4840d4",
          )}
          data-testid="workflow-dry-run-card"
        >
          {dryRunReport ? (
            <>
              <div className="wf-dry-run-header">
                <strong>
                  {t(
                    "ui.components.workflows.WorkflowScaleWorkbench.validation_structurelle_ba57fd",
                  )}{" "}
                  {dryRunReport.status === "valid"
                    ? t(
                        "ui.components.workflows.WorkflowScaleWorkbench.schema_et_contrat_valides_b8d7c1",
                      )
                    : "Correctifs requis avant validation"}
                </strong>
                <span className="badge" data-testid="workflow-scale-workbench-badge-invalide">
                  {dryRunReport.status === "valid"
                    ? "Valide"
                    : t("ui.components.workflows.WorkflowScaleWorkbench.invalide_1a7c6c")}
                </span>
              </div>
              {!simulationReport ? (
                <p className="space-muted">
                  {t(
                    "ui.components.workflows.WorkflowScaleWorkbench.validation_structurelle_seul_2841b8",
                  )}{" "}
                </p>
              ) : null}
            </>
          ) : null}

          {simulationReport ? (
            <div
              className={
                simulationTone === "invalid"
                  ? "space-error-box space-mt-1"
                  : simulationTone === "warning"
                    ? "space-warning-box space-mt-1"
                    : "space-receipt-card space-mt-1"
              }
              data-tone={simulationTone}
              data-testid="workflow-workbench-simulation-result"
            >
              <strong>
                {t("ui.components.workflows.WorkflowScaleWorkbench.simulation_deterministe_ff5d59")}{" "}
                {simulationReport.resultStatus === "bounded_partial"
                  ? t(
                      "ui.components.workflows.WorkflowScaleWorkbench.partielle_branches_omises_b963c2",
                    )
                  : formatEnumLabel(simulationReport.resultStatus)}
              </strong>
              <div>
                {t("ui.components.workflows.WorkflowScaleWorkbench.condition_de_succes_be9cc4")}{" "}
                {simulationReport.completionSatisfied === true
                  ? "Satisfaite"
                  : simulationReport.completionSatisfied === false
                    ? t("ui.components.workflows.WorkflowScaleWorkbench.non_satisfaite_bf9377")
                    : t("ui.components.workflows.WorkflowScaleWorkbench.non_renseignee_d6a3c5")}
              </div>
              <div>
                {t("ui.components.workflows.WorkflowScaleWorkbench.scenario_explore_39dec9")}{" "}
                {pluralizeFr(simulationReport.exploredPathsCount, "chemin")} ·{" "}
                {pluralizeFr(
                  simulationReport.visited.length,
                  t("ui.components.workflows.WorkflowScaleWorkbench.etape_simulee_553a73"),
                  t("ui.components.workflows.WorkflowScaleWorkbench.etapes_simulees_035c23"),
                )}
                {simulationReport.maxPaths !== null
                  ? t("ui.components.workflows.WorkflowScaleWorkbench.plafond_d_etapes_p0_d6531b", {
                      p0: String(simulationReport.maxPaths),
                    })
                  : ""}
              </div>
              {simulationReport.unexploredBranches.length > 0 ? (
                <div>
                  {t(
                    "ui.components.workflows.WorkflowScaleWorkbench.branches_non_explorees_a52611",
                  )}{" "}
                  {simulationReport.unexploredBranches.join(" · ")}
                </div>
              ) : null}
              <p className="space-muted">
                {t(
                  "ui.components.workflows.WorkflowScaleWorkbench.aucune_execution_reelle_cons_b7e9dd",
                )}{" "}
              </p>
            </div>
          ) : null}

          <dl className="wf-dry-run-grid">
            <div>
              <dt>
                {t(
                  "ui.components.workflows.WorkflowScaleWorkbench.etapes_declarees_definition_a8a206",
                )}
              </dt>
              <dd>
                {pluralizeFr(summary.actionSteps, "action")} ·{" "}
                {pluralizeFr(
                  summary.parallelBranches,
                  t("ui.components.workflows.WorkflowScaleWorkbench.branche_parallele_c9f01a"),
                  t("ui.components.workflows.WorkflowScaleWorkbench.branches_paralleles_4faad6"),
                )}{" "}
                · {pluralizeFr(summary.loopCount, "boucle")}
              </dd>
            </div>
            <div>
              <dt>
                {t(
                  "ui.components.workflows.WorkflowScaleWorkbench.politique_plafonds_declares_ed5eb4",
                )}
              </dt>
              <dd>
                {summary.modelPolicyLabel} · {pluralizeFr(summary.maxLlmCalls, "appel")} ·{" "}
                {pluralizeFr(summary.maxOutputTokens, "jeton")} · {summary.maxCostUsd} ·{" "}
                {String(summary.maxDurationSeconds)} s
              </dd>
            </div>
            <div>
              <dt>
                {t("ui.components.workflows.WorkflowScaleWorkbench.contraintes_declarees_16393e")}
              </dt>
              <dd>
                {summary.modelPolicy === "forbidden"
                  ? t(
                      "ui.components.workflows.WorkflowScaleWorkbench.replay_sans_appel_modele_pla_2b2e1f",
                    )
                  : t(
                      "ui.components.workflows.WorkflowScaleWorkbench.appels_modeles_bornes_plafon_26ec73",
                    )}
              </dd>
            </div>
            <div>
              <dt>
                {t(
                  "ui.components.workflows.WorkflowScaleWorkbench.garde_de_securite_etat_obser_4301ad",
                )}
              </dt>
              <dd>
                {observedGuardStatus ??
                  t(
                    "ui.components.workflows.WorkflowScaleWorkbench.non_observe_dans_ce_rapport__6ee719",
                  )}
              </dd>
            </div>
            <div>
              <dt>
                {t(
                  "ui.components.workflows.WorkflowScaleWorkbench.etapes_declarees_tous_chemin_16d45b",
                )}
              </dt>
              <dd>
                {summary.criticalPathLabels.slice(0, 5).join(" · ")}
                {summary.criticalPathLabels.length > 5
                  ? ` · … · ${summary.criticalPathLabels[summary.criticalPathLabels.length - 1] ?? ""}`
                  : ""}
              </dd>
            </div>
          </dl>
          {dryRunReport && dryRunReport.diagnostics.length > 0 ? (
            <ul className="space-list space-mt-1">
              {dryRunReport.diagnostics.map((diag, idx) => (
                <li key={`${diag.code}-${String(idx)}`}>
                  <strong>{diag.message}</strong>
                  {diag.pointer ? (
                    <TechnicalDetails
                      testId={`workflow-scale-diagnostic-details-${String(idx)}`}
                      title={t(
                        "ui.components.workflows.WorkflowScaleWorkbench.reference_du_diagnostic_d71c62",
                      )}
                      entries={[
                        {
                          label: t("ui.components.workflows.WorkflowScaleWorkbench.emplacement"),
                          value: diag.pointer,
                        },
                        { label: "Code", value: diag.code },
                      ]}
                    />
                  ) : null}
                  {diag.suggestion ? <p className="space-muted">{diag.suggestion}</p> : null}
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}

      <div className="wf-step-explorer" data-testid="workflow-step-explorer">
        <div className="wf-step-explorer-controls">
          <label className="wf-step-search-field">
            <span className="sr-only">
              {t("ui.components.workflows.WorkflowScaleWorkbench.rechercher_une_etape_3883cf")}
            </span>
            <Search size={15} strokeWidth={1.85} aria-hidden="true" />
            <input
              type="search"
              className="control-input"
              data-testid="workflow-step-search"
              value={searchTerm}
              placeholder={t(
                "ui.components.workflows.WorkflowScaleWorkbench.filtrer_par_nom_id_ou_operat_bff16b",
              )}
              onChange={(event) => {
                setSearchTerm(event.currentTarget.value);
                setVisibleLimit(STEP_PAGE_SIZE);
              }}
            />
          </label>
          <div
            className="wf-step-filter-group"
            role="group"
            aria-label={t(
              "ui.components.workflows.WorkflowScaleWorkbench.filtrer_par_type_d_etape_cad50e",
            )}
          >
            {FILTER_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={
                  filterKind === opt.id ? "wf-filter-chip wf-filter-chip-active" : "wf-filter-chip"
                }
                aria-pressed={filterKind === opt.id}
                data-testid={`workflow-filter-${opt.id}`}
                onClick={() => {
                  setFilterKind(opt.id);
                  setVisibleLimit(STEP_PAGE_SIZE);
                }}
              >
                {opt.label} ({String(categoryCounts[opt.id])})
              </button>
            ))}
          </div>
          <div className="wf-step-collapse-group">
            <Button
              className="control-button"
              data-testid="workflow-collapse-all"
              isDisabled={visibleSteps.length === 0}
              onPress={() => {
                setDefaultExpanded(false);
                setManualExpanded(new Map());
              }}
            >
              {t("ui.components.workflows.WorkflowScaleWorkbench.tout_replier_cc5dc2")}{" "}
            </Button>
            <Button
              className="control-button"
              data-testid="workflow-expand-all"
              aria-expanded={allVisibleExpanded}
              isDisabled={visibleSteps.length === 0}
              onPress={() => {
                setDefaultExpanded(true);
                setManualExpanded(new Map());
              }}
            >
              {t("ui.components.workflows.WorkflowScaleWorkbench.tout_deplier_dcb00c")}{" "}
            </Button>
          </div>
        </div>

        {stepNotice ? (
          <p className="space-muted" role="status" data-testid="workflow-workbench-notice">
            {stepNotice}
          </p>
        ) : null}

        {filteredSteps.length === 0 ? (
          <p className="space-muted">
            {t(
              "ui.components.workflows.WorkflowScaleWorkbench.aucune_etape_ne_correspond_a_6be040",
            )}
          </p>
        ) : (
          <>
            <ul className="wf-workbench-step-list" data-testid="workflow-step-list">
              {visibleSteps.map((step, idx) => (
                <StepWorkbenchRow
                  key={keyByPath.get(step.path) ?? step.path}
                  step={step}
                  index={idx}
                  expanded={
                    manualExpanded.get(keyByPath.get(step.path) ?? step.path) ?? defaultExpanded
                  }
                  disabled={disabled}
                  onToggle={handleToggleStep}
                  onDuplicate={handleDuplicateStep}
                  onMove={handleMoveStep}
                  onSelectOnGraph={onSelectStepOnGraph}
                />
              ))}
            </ul>
            {hiddenStepsCount > 0 ? (
              <div className="space-actions space-mt-2" data-testid="workflow-step-pagination">
                <span className="space-muted">
                  {t("ui.components.workflows.WorkflowScaleWorkbench.affichage_de_a5fede")}{" "}
                  {String(visibleSteps.length)} sur{" "}
                  {pluralizeFr(
                    filteredSteps.length,
                    t("ui.components.WorkflowRunPanel.etape_4605a3"),
                  )}
                </span>
                <Button
                  className="control-button"
                  onPress={() => {
                    setVisibleLimit((n) => n + STEP_PAGE_SIZE);
                  }}
                  data-testid="workflow-scale-workbench-btn-show-etape-suivante"
                >
                  {t("auth.show")}{" "}
                  {pluralizeFr(
                    Math.min(STEP_PAGE_SIZE, hiddenStepsCount),
                    t("ui.components.workflows.WorkflowScaleWorkbench.etape_suivante_5f7de6"),
                    t("ui.components.workflows.WorkflowScaleWorkbench.etapes_suivantes_ac8684"),
                  )}
                </Button>
                <Button
                  className="control-button"
                  onPress={() => {
                    setVisibleLimit(filteredSteps.length);
                  }}
                  data-testid="workflow-scale-workbench-btn-afficher-toutes-les-etapes"
                >
                  {t(
                    "ui.components.workflows.WorkflowScaleWorkbench.afficher_toutes_les_etapes_2888de",
                  )}
                  {String(filteredSteps.length)})
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
});
