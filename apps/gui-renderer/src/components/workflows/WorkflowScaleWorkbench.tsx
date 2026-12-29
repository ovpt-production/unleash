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
  task: "Étape agent",
  choice: "Condition",
  parallel: "Parallèle",
  for_each: "Boucle",
  repeat: "Répétition",
  fail: "Arrêt",
  sequence: "Séquence",
};

const FILTER_OPTIONS: readonly { readonly id: WorkflowFilterKind; readonly label: string }[] = [
  { id: "all", label: "Tous" },
  { id: "action", label: "Action" },
  { id: "choice", label: "Condition" },
  { id: "parallel", label: "Parallèle" },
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
  if (origin.kind === "file") return `fichier « ${origin.fileName} »`;
  return origin.baseFileName
    ? `saisie manuelle (modifiée depuis « ${origin.baseFileName} »)`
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
          <span className="badge wf-workbench-kind-badge">{kindLabel}</span>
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
              <dt>Identifiant</dt>
              <dd className="mono">{step.id}</dd>
            </div>
            <div>
              <dt>Emplacement</dt>
              <dd className="mono">{step.path}</dd>
            </div>
            {step.operationId ? (
              <div>
                <dt>Opération</dt>
                <dd className="mono">{step.operationId}</dd>
              </div>
            ) : null}
            {step.timeoutSeconds !== null ? (
              <div>
                <dt>Délai / tentatives</dt>
                <dd>
                  {String(step.timeoutSeconds)} s · {pluralizeFr(step.maxAttempts ?? 1, "essai")}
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
            >
              Sélectionner sur le graphe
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
      onUpdateDocument(result.document, "Étape dupliquée dans le brouillon.");
      setStepNotice(
        "Étape dupliquée. Enregistrez puis validez ou simulez le brouillon pour le vérifier.",
      );
      const copy = workflowNodeAt(result.document, result.insertedPath);
      const id = readString(copy ?? {}, "id", result.insertedPath);
      setManualExpanded((prev) => new Map(prev).set(id, true));
    },
    [definition, onUpdateDocument],
  );

  const handleMoveStep = useCallback(
    (path: string, direction: -1 | 1) => {
      if (!definition) return;
      const result = moveWorkflowStepAtPath(definition, path, direction);
      if (!result) return;
      onUpdateDocument(result.document, "Ordre des étapes mis à jour.");
      setStepNotice(direction < 0 ? "Étape déplacée vers le haut." : "Étape déplacée vers le bas.");
    },
    [definition, onUpdateDocument],
  );

  const workflowTitle = readString(definition ?? {}, "name", "Workflow");

  function handleExportJson() {
    const slug = sanitizeFilenameSegment(workflowTitle, "workflow");
    const content = definition ? JSON.stringify(definition, null, 2) : sourceText;
    if (!downloadJsonFile(`unleash-workflow-${slug}.json`, content)) {
      setStepNotice("Impossible de télécharger le fichier JSON. Réessayez.");
      return;
    }
    setStepNotice(`Export JSON déclenché pour « ${workflowTitle} ».`);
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
        ? "Confirmation requise avant de remplacer le brouillon local modifié."
        : "JSON chargé dans l’éditeur. Consultez le résultat de la commande.",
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
      aria-label="Synthèse, simulation et explorateur d’étapes"
      data-testid="workflow-scale-workbench"
    >
      <div className="wf-scale-summary" data-testid="workflow-scale-summary">
        <div className="wf-scale-metric">
          <span className="wf-scale-metric-label">Étapes</span>
          <strong>
            {pluralizeFr(summary.actionSteps, "action")} ({pluralizeFr(summary.totalSteps, "nœud")})
          </strong>
        </div>
        <div className="wf-scale-metric">
          <span className="wf-scale-metric-label">Branches parallèles</span>
          <strong>
            {String(summary.parallelBranches)} ({pluralizeFr(summary.parallelGroups, "bloc")})
          </strong>
        </div>
        <div className="wf-scale-metric">
          <span className="wf-scale-metric-label">Conditions / Boucles</span>
          <strong>
            {String(summary.choiceCount)} / {String(summary.loopCount)}
          </strong>
        </div>
        <div className="wf-scale-metric">
          <span className="wf-scale-metric-label">Budget &amp; Politique</span>
          <strong>
            {summary.modelPolicyLabel} · {pluralizeFr(summary.maxLlmCalls, "appel")} /{" "}
            {summary.maxCostUsd}
          </strong>
        </div>
        <div className="wf-scale-metric">
          <span className="wf-scale-metric-label">Validation</span>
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
          <span>Simuler le workflow</span>
        </Button>
        {onValidateSyntax ? (
          <Button
            className="control-button"
            data-testid="workflow-validate-syntax-button"
            isDisabled={disabled || !canEditProject}
            isPending={dryRunPending}
            onPress={onValidateSyntax}
          >
            Valider la syntaxe
          </Button>
        ) : null}
        <Button
          className="control-button"
          data-testid="workflow-clone-button"
          isDisabled={disabled || !canEditProject || !catalogReady}
          onPress={onCloneWorkflow}
        >
          <CopyPlus size={14} strokeWidth={1.85} aria-hidden="true" />
          <span>Cloner ce workflow</span>
        </Button>
        <Button
          className="control-button"
          data-testid="workflow-export-json"
          onPress={handleExportJson}
        >
          <Download size={14} strokeWidth={1.85} aria-hidden="true" />
          <span>Exporter JSON</span>
        </Button>
        <Button
          className="control-button"
          data-testid="workflow-import-json-toggle"
          aria-expanded={importOpen}
          isDisabled={disabled || !canEditProject || !catalogReady}
          onPress={() => {
            importEpoch.current += 1;
            setFileRead("ready");
            setPendingFileName(null);
            setFailedFileName(null);
            setImportOpen((open) => !open);
            setImportError(null);
          }}
        >
          <Upload size={14} strokeWidth={1.85} aria-hidden="true" />
          <span>Importer JSON</span>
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
              ? "Ce brouillon n’est pas encore enregistré ou contient des modifications locales. Aucune sauvegarde automatique n’a été envoyée. Confirmez pour enregistrer la révision puis lancer la validation structurelle uniquement."
              : "Ce brouillon n’est pas encore enregistré ou contient des modifications locales. Aucune sauvegarde automatique n’a été envoyée. Confirmez pour enregistrer la révision puis lancer la validation et la simulation."}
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
                  ? "Enregistrer puis valider"
                  : "Enregistrer puis simuler"}
              </Button>
            ) : null}
            {onDismissSaveConsent ? (
              <Button className="control-button" onPress={onDismissSaveConsent}>
                Annuler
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
          <strong>Simulation bloquée par une donnée de boucle invalide</strong>
          <span>{loopFixtureError}</span>
          {onOpenLoopFixtures ? (
            <div className="space-actions">
              <Button className="control-button" onPress={onOpenLoopFixtures}>
                Corriger les données de boucle
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {importOpen ? (
        <div className="wf-import-panel" data-testid="workflow-import-panel">
          <label className="space-field">
            <span>Importer une définition workflow JSON (unleash.workflow.v1.2)</span>
            <textarea
              className="control-input mono"
              data-testid="workflow-import-textarea"
              rows={5}
              value={importText}
              placeholder='{"schema_version": "unleash.workflow.v1.2", ...}'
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
              <span>Charger un fichier .json</span>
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
              />
            </label>
            <Button
              className="control-button control-button-primary"
              data-testid="workflow-import-submit"
              isDisabled={disabled || !canEditProject || !catalogReady || filePending}
              onPress={handleApplyImport}
            >
              Importer et valider
            </Button>
            <Button
              className="control-button"
              onPress={() => {
                importEpoch.current += 1;
                setFileRead("ready");
                setPendingFileName(null);
                setFailedFileName(null);
                setImportOpen(false);
                setImportError(null);
              }}
            >
              Annuler
            </Button>
          </div>
          {fileRead === "loading" ? <p role="status">Lecture du fichier…</p> : null}
          {/* AUI-2942 : tracer clairement la provenance du fichier lu, en cours ou conservé après erreur */}
          {pendingFileName || failedFileName || importOrigin ? (
            <p className="space-muted" data-testid="workflow-import-origin">
              {fileRead === "loading" && pendingFileName
                ? `Fichier en cours de lecture : « ${pendingFileName} ».`
                : fileRead === "failed" && importText.trim()
                  ? `Texte conservé à l’écran : ${describeImportOrigin(importOrigin)}${failedFileName ? ` (le fichier « ${failedFileName} » n’a pas pu être lu)` : ""}.`
                  : importOrigin
                    ? `Source active : ${describeImportOrigin(importOrigin)}.`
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
            >
              Utiliser le texte affiché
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
          aria-label="Résultat de validation et simulation"
          data-testid="workflow-dry-run-card"
        >
          {dryRunReport ? (
            <>
              <div className="wf-dry-run-header">
                <strong>
                  Validation structurelle :{" "}
                  {dryRunReport.status === "valid"
                    ? "Schéma et contrat valides"
                    : "Correctifs requis avant validation"}
                </strong>
                <span className="badge">
                  {dryRunReport.status === "valid" ? "Valide" : "Invalide"}
                </span>
              </div>
              {!simulationReport ? (
                <p className="space-muted">
                  Validation structurelle seule — aucune simulation de parcours exécutée pour cette
                  révision. La publication et le démarrage d’une exécution restent des étapes
                  distinctes.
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
                Simulation déterministe :{" "}
                {simulationReport.resultStatus === "bounded_partial"
                  ? "Partielle (branches omises)"
                  : formatEnumLabel(simulationReport.resultStatus)}
              </strong>
              <div>
                Condition de succès ·{" "}
                {simulationReport.completionSatisfied === true
                  ? "Satisfaite"
                  : simulationReport.completionSatisfied === false
                    ? "Non satisfaite"
                    : "Non renseignée"}
              </div>
              <div>
                Scénario exploré · {pluralizeFr(simulationReport.exploredPathsCount, "chemin")} ·{" "}
                {pluralizeFr(simulationReport.visited.length, "étape simulée", "étapes simulées")}
                {simulationReport.maxPaths !== null
                  ? ` · Plafond d’étapes · ${String(simulationReport.maxPaths)}`
                  : ""}
              </div>
              {simulationReport.unexploredBranches.length > 0 ? (
                <div>
                  Branches non explorées · {simulationReport.unexploredBranches.join(" · ")}
                </div>
              ) : null}
              <p className="space-muted">
                Aucune exécution réelle consommée ; la préparation et le lancement se font depuis
                l’onglet Exécutions après publication.
              </p>
            </div>
          ) : null}

          <dl className="wf-dry-run-grid">
            <div>
              <dt>Étapes déclarées (définition)</dt>
              <dd>
                {pluralizeFr(summary.actionSteps, "action")} ·{" "}
                {pluralizeFr(summary.parallelBranches, "branche parallèle", "branches parallèles")}{" "}
                · {pluralizeFr(summary.loopCount, "boucle")}
              </dd>
            </div>
            <div>
              <dt>Politique &amp; Plafonds déclarés</dt>
              <dd>
                {summary.modelPolicyLabel} · {pluralizeFr(summary.maxLlmCalls, "appel")} ·{" "}
                {pluralizeFr(summary.maxOutputTokens, "jeton")} · {summary.maxCostUsd} ·{" "}
                {String(summary.maxDurationSeconds)} s
              </dd>
            </div>
            <div>
              <dt>Contraintes déclarées</dt>
              <dd>
                {summary.modelPolicy === "forbidden"
                  ? "Replay sans appel modèle · Plafonds de budget déclarés"
                  : "Appels modèles bornés · Plafonds de budget déclarés"}
              </dd>
            </div>
            <div>
              <dt>Garde de sécurité (état observé)</dt>
              <dd>
                {observedGuardStatus ?? "Non observé dans ce rapport (consulter Sécurité & Garde)"}
              </dd>
            </div>
            <div>
              <dt>Étapes déclarées (tous chemins)</dt>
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
                      title="Référence du diagnostic"
                      entries={[
                        { label: "Emplacement", value: diag.pointer },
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
            <span className="sr-only">Rechercher une étape</span>
            <Search size={15} strokeWidth={1.85} aria-hidden="true" />
            <input
              type="search"
              className="control-input"
              data-testid="workflow-step-search"
              value={searchTerm}
              placeholder="Filtrer par nom, ID ou opération…"
              onChange={(event) => {
                setSearchTerm(event.currentTarget.value);
                setVisibleLimit(STEP_PAGE_SIZE);
              }}
            />
          </label>
          <div className="wf-step-filter-group" role="group" aria-label="Filtrer par type d’étape">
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
              Tout replier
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
              Tout déplier
            </Button>
          </div>
        </div>

        {stepNotice ? (
          <p className="space-muted" role="status" data-testid="workflow-workbench-notice">
            {stepNotice}
          </p>
        ) : null}

        {filteredSteps.length === 0 ? (
          <p className="space-muted">Aucune étape ne correspond à ce filtre.</p>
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
                  Affichage de {String(visibleSteps.length)} sur{" "}
                  {pluralizeFr(filteredSteps.length, "étape")}
                </span>
                <Button
                  className="control-button"
                  onPress={() => {
                    setVisibleLimit((n) => n + STEP_PAGE_SIZE);
                  }}
                >
                  Afficher{" "}
                  {pluralizeFr(
                    Math.min(STEP_PAGE_SIZE, hiddenStepsCount),
                    "étape suivante",
                    "étapes suivantes",
                  )}
                </Button>
                <Button
                  className="control-button"
                  onPress={() => {
                    setVisibleLimit(filteredSteps.length);
                  }}
                >
                  Afficher toutes les étapes ({String(filteredSteps.length)})
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
});
