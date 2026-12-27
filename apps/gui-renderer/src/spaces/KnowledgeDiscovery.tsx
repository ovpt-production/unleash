// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { SmartField } from "../components/SmartField";
import { pushUnleashRoute } from "../ipc/router";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { TransportAdapter } from "../ipc/types";
import { CatalogSteps } from "./catalogPresentation";
import {
  CommandFeedbackBox,
  ParityOperationDrawer,
  asOptionalRecord,
  isValidUuid,
  readOptionalNumber,
  readOptionalString,
  readString,
  useSpaceCommand,
} from "./shared";

// AUI-0918 : seul `technical_resource` est accepté par `crates/unleash-store/src/discovery/query.rs:350-362`.
const supportedCategories = [{ value: "technical_resource", label: "Ressource technique" }];

const coverageLabels: ReadonlyMap<string, string> = new Map([
  ["complete", "Couverture complète"],
  ["partial", "Couverture partielle"],
  ["stale", "Couverture obsolète"],
  ["unavailable", "Couverture indisponible"],
]);

type DiscoveryResultItem = {
  readonly id: string;
  readonly title: string;
  readonly summary: string | null;
};

type DiscoveryReceiptState =
  | { readonly queryId: string; readonly status: "loading" }
  | {
      readonly queryId: string;
      readonly status: "ready";
      readonly catalogRevision: number;
      readonly results: readonly DiscoveryResultItem[];
      readonly coverageStatus: string | null;
      readonly limitations: readonly string[];
      readonly warnings: readonly string[];
    }
  | {
      readonly queryId: string;
      readonly status: "error";
      readonly message: string;
    };

function decodeDiscoveryReceiptPage(raw: unknown):
  | {
      readonly ok: true;
      readonly catalogRevision: number;
      readonly results: readonly DiscoveryResultItem[];
      readonly coverageStatus: string | null;
      readonly limitations: readonly string[];
      readonly warnings: readonly string[];
    }
  | { readonly ok: false; readonly message: string } {
  const page = asOptionalRecord(raw);
  const rev = page ? readOptionalNumber(page, "catalog_revision") : null;
  if (!page || rev === null || !Number.isSafeInteger(rev) || rev < 0) {
    return {
      ok: false,
      message:
        "La révision du catalogue retournée par le reçu de recherche est absente ou invalide.",
    };
  }
  const rawResults = Array.isArray(page.results) ? page.results : [];
  const results: DiscoveryResultItem[] = rawResults.flatMap((entry, index) => {
    const rec = asOptionalRecord(entry);
    if (!rec) return [];
    const id =
      readOptionalString(rec, "resource_id") ??
      readOptionalString(rec, "candidate_id") ??
      readOptionalString(rec, "id") ??
      `res-${String(index)}`;
    const title = readString(rec, "title", readString(rec, "name", id));
    const summary = readOptionalString(rec, "summary") ?? readOptionalString(rec, "description");
    return [{ id, title, summary }];
  });
  const coverage = asOptionalRecord(page.coverage);
  const coverageStatus = coverage ? readOptionalString(coverage, "status") : null;
  const limitations =
    coverage && Array.isArray(coverage.limitations)
      ? coverage.limitations.filter((item): item is string => typeof item === "string")
      : [];
  const warnings = Array.isArray(page.warnings)
    ? page.warnings.filter((item): item is string => typeof item === "string")
    : [];
  return {
    ok: true,
    catalogRevision: rev,
    results,
    coverageStatus,
    limitations,
    warnings,
  };
}

export function KnowledgeDiscovery({
  transport,
  activeProject,
  searchQuery,
  initialOpen = false,
  returnDraftId = null,
  onChange,
}: {
  transport: TransportAdapter;
  activeProject: string | null;
  activeRepoId?: string | null;
  searchQuery: string;
  initialOpen?: boolean;
  returnDraftId?: string | null;
  onChange: () => void;
}) {
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const [panelOpen, setPanelOpen] = useState(initialOpen || returnDraftId !== null);
  const [category, setCategory] = useState("technical_resource");
  const [objectiveInput, setObjectiveInput] = useState<string | null>(null);
  const [justification, setJustification] = useState("");
  const [justificationOrigin, setJustificationOrigin] = useState<{
    readonly intentId: string | null;
    readonly objective: string;
  } | null>(null);
  const [intent, setIntent] = useState<{
    id: string;
    revision: number;
    category: string;
    objective: string;
  } | null>(null);
  const [queryInfo, setQueryInfo] = useState<{
    readonly queryId: string;
    readonly commandId: string;
    readonly resultRef: string;
  } | null>(null);
  const [receiptState, setReceiptState] = useState<DiscoveryReceiptState | null>(null);
  const [recordedReceiptId, setRecordedReceiptId] = useState<string | null>(null);
  const submittedIntent = useRef<{ category: string; objective: string } | null>(null);
  const justificationOriginRef = useRef<{
    readonly intentId: string | null;
    readonly objective: string;
  } | null>(null);
  const activeQueryIdRef = useRef<string | null>(null);
  const receiptSeqRef = useRef(0);
  const objective = objectiveInput ?? searchQuery;

  function updateJustificationOrigin(
    next: { readonly intentId: string | null; readonly objective: string } | null,
  ) {
    justificationOriginRef.current = next;
    setJustificationOrigin(next);
  }

  useEffect(() => {
    if (initialOpen || returnDraftId !== null) {
      setPanelOpen(true);
    }
  }, [initialOpen, returnDraftId]);

  const loadDiscoveryReceipt = useCallback(
    (targetProject: string, targetQueryId: string, commandId: string, resultRef: string) => {
      activeQueryIdRef.current = targetQueryId;
      const seq = receiptSeqRef.current + 1;
      receiptSeqRef.current = seq;
      setReceiptState({ queryId: targetQueryId, status: "loading" });
      void transport
        .executeQuery("GetCommandReceipt", {
          project_id: targetProject,
          payload: { command_id: commandId, result_ref: resultRef },
        })
        .then((resp) => {
          // AUI-0919 : ignorer toute réponse dépassée d'une recherche antérieure.
          if (activeQueryIdRef.current !== targetQueryId || receiptSeqRef.current !== seq) return;
          const decoded = decodeDiscoveryReceiptPage(resp.result);
          if (!decoded.ok) {
            setReceiptState({
              queryId: targetQueryId,
              status: "error",
              message: decoded.message,
            });
            return;
          }
          setReceiptState({
            queryId: targetQueryId,
            status: "ready",
            catalogRevision: decoded.catalogRevision,
            results: decoded.results,
            coverageStatus: decoded.coverageStatus,
            limitations: decoded.limitations,
            warnings: decoded.warnings,
          });
        })
        .catch((error: unknown) => {
          // AUI-0920 : ne jamais retomber silencieusement sur la révision 0 après un échec de lecture.
          if (activeQueryIdRef.current !== targetQueryId || receiptSeqRef.current !== seq) return;
          setReceiptState({
            queryId: targetQueryId,
            status: "error",
            message:
              error instanceof Error && error.message.trim().length > 0
                ? `Impossible de lire le reçu de recherche : ${error.message}`
                : "Impossible de lire la révision du catalogue pour cette recherche.",
          });
        });
    },
    [transport],
  );

  const command = useSpaceCommand(transport, (operation, receipt) => {
    if (operation === "DeclareWorkIntent" && submittedIntent.current) {
      activeQueryIdRef.current = null;
      receiptSeqRef.current += 1;
      const nextObjective = submittedIntent.current.objective;
      const prevOrigin = justificationOriginRef.current;
      // AUI-4515 : réinitialiser le motif lorsqu'un nouvel objectif distinct est déclaré.
      if (
        prevOrigin !== null &&
        (prevOrigin.objective.length === 0 || !nextObjective.startsWith(prevOrigin.objective))
      ) {
        setJustification("");
        updateJustificationOrigin(null);
      }
      setIntent({
        id: receipt.aggregate_id,
        revision: receipt.new_revision,
        ...submittedIntent.current,
      });
      setQueryInfo(null);
      setReceiptState(null);
      setRecordedReceiptId(null);
    }
    if (operation === "DiscoverResources") {
      const nextQueryId = receipt.aggregate_id;
      const resultRef = receipt.result_ref ?? `discovery-query:${nextQueryId}`;
      setQueryInfo({
        queryId: nextQueryId,
        commandId: receipt.command_id,
        resultRef,
      });
      setRecordedReceiptId(null);
      if (activeProject) {
        loadDiscoveryReceipt(activeProject, nextQueryId, receipt.command_id, resultRef);
      } else {
        setReceiptState({
          queryId: nextQueryId,
          status: "error",
          message: "Aucun projet actif pour relire la révision du catalogue.",
        });
      }
    }
    if (operation === "RecordDiscoveryDecision") {
      const refId = receipt.result_ref?.startsWith("discovery-receipt:")
        ? receipt.result_ref.slice("discovery-receipt:".length)
        : receipt.aggregate_id;
      setRecordedReceiptId(isValidUuid(refId) ? refId : receipt.aggregate_id);
      // AUI-4515 : une fois la décision consignée, consommer et vider le motif pour toute découverte ultérieure.
      setJustification("");
      updateJustificationOrigin(null);
    }
    onChange();
  });

  const busy = command.state.kind === "submitting";
  const commandBlocked =
    command.state.kind === "outcome_unknown" ||
    command.state.kind === "retryable" ||
    command.state.kind === "stale_lineage";
  const currentReceipt =
    queryInfo && receiptState?.queryId === queryInfo.queryId ? receiptState : null;
  const loadingReceipt = currentReceipt?.status === "loading";
  const readyReceipt = currentReceipt?.status === "ready" ? currentReceipt : null;
  const errorReceipt = currentReceipt?.status === "error" ? currentReceipt : null;
  const locked = readOnlySession || busy || commandBlocked || loadingReceipt;

  // AUI-0921 : détecter toute divergence entre les champs édités et l'objectif enregistré.
  const intentDiverged =
    intent !== null && (intent.category !== category || intent.objective !== objective.trim());
  const canDiscover = Boolean(intent && !intentDiverged && !locked);
  const canRecordDecision = Boolean(
    intent &&
    !intentDiverged &&
    queryInfo &&
    readyReceipt &&
    !locked &&
    justification.trim().length > 0,
  );

  function invalidateProgressOnInputEdit(nextObjective?: string) {
    if (recordedReceiptId !== null) {
      setJustification("");
      updateJustificationOrigin(null);
    } else if (justificationOriginRef.current !== null && typeof nextObjective === "string") {
      const prevObj = justificationOriginRef.current.objective;
      const trimmedNext = nextObjective.trim();
      if (
        prevObj.length > 0 &&
        trimmedNext.length > 0 &&
        !trimmedNext.startsWith(prevObj) &&
        !prevObj.startsWith(trimmedNext)
      ) {
        setJustification("");
        updateJustificationOrigin(null);
      }
    }
    if (queryInfo !== null || receiptState !== null || recordedReceiptId !== null) {
      activeQueryIdRef.current = null;
      receiptSeqRef.current += 1;
      setQueryInfo(null);
      setReceiptState(null);
      setRecordedReceiptId(null);
    }
  }

  function returnToStudio(receiptId: string | null) {
    if (!returnDraftId || typeof window === "undefined") return;
    pushUnleashRoute({
      destination: "skills",
      query: {
        draft: returnDraftId,
        ...(receiptId && isValidUuid(receiptId) ? { receipt: receiptId } : {}),
      },
    });
    window.dispatchEvent(new PopStateEvent("popstate"));
  }

  return (
    <>
      {activeProject ? (
        <details
          className="catalog-details"
          open={panelOpen}
          onToggle={(event) => {
            setPanelOpen(event.currentTarget.open);
          }}
        >
          <summary>Découvrir une ressource</summary>
          <div className="catalog-details-body">
            <CatalogSteps
              label="Étapes de recherche de ressources"
              labels={["Objectif", "Recherche", "Décision"]}
              activeStep={queryInfo && !intentDiverged ? 2 : intent && !intentDiverged ? 1 : 0}
            />
            <p className="catalog-caption" role="note" data-testid="discovery-capability-note">
              Contrôle préalable du registre technique du projet : seule la catégorie « Ressource
              technique » est prise en charge (les autres catégories — compétence, rôle,
              automatisation, fonction, API, contrat — ne sont pas disponibles dans ce parcours). La
              vérification confirme actuellement la vacuité d’un registre technique vide ; un
              registre technique déjà peuplé retourne une indisponibilité de capacité.
            </p>
            <div className="catalog-fields">
              <SmartField
                label="Catégorie de ressource"
                options={supportedCategories}
                value={category}
                onValueChange={(value) => {
                  const next = value === "technical_resource" ? value : "technical_resource";
                  if (next !== category) {
                    setCategory(next);
                    invalidateProgressOnInputEdit();
                  }
                }}
                disabled={locked}
              />
              <label className="space-field">
                <span>Objectif</span>
                <input
                  className="control-input"
                  placeholder="Ex. trouver un modèle de rapport"
                  value={objective}
                  disabled={locked}
                  onChange={(event) => {
                    const nextVal = event.currentTarget.value;
                    setObjectiveInput(nextVal);
                    invalidateProgressOnInputEdit(nextVal);
                  }}
                />
              </label>
            </div>
            {intent && !intentDiverged ? (
              <p className="catalog-caption" data-testid="discovery-recorded-intent">
                Objectif enregistré : « {intent.objective} » · Catégorie : Ressource technique
              </p>
            ) : null}
            {intentDiverged ? (
              <p className="catalog-caption" role="status" data-testid="discovery-intent-stale">
                L’objectif a été modifié depuis son enregistrement : enregistrez à nouveau
                l’objectif avant de relancer la recherche.
              </p>
            ) : null}
            {readOnlySession || !objective.trim() ? (
              <p className="space-muted">
                {readOnlySession
                  ? "La découverte et la création de ressources sont désactivées en session lecture seule."
                  : "Renseignez un objectif pour enregistrer votre demande de découverte."}
              </p>
            ) : null}
            <div className="space-actions">
              <Button
                className={
                  intent && !intentDiverged
                    ? "control-button"
                    : "control-button control-button-primary"
                }
                isDisabled={locked || !objective.trim()}
                onPress={() => {
                  if (locked) return;
                  const requested = { category: "technical_resource", objective: objective.trim() };
                  submittedIntent.current = requested;
                  void command.submit("DeclareWorkIntent", {
                    projectId: activeProject,
                    payload: {
                      ...requested,
                      mission_id: null,
                      constraints: [],
                      deadline_at: null,
                    },
                  });
                }}
              >
                Enregistrer l’objectif
              </Button>
              {intent ? (
                <Button
                  className="control-button control-button-primary"
                  isDisabled={!canDiscover}
                  onPress={() => {
                    if (!canDiscover) return;
                    void command.submit("DiscoverResources", {
                      projectId: activeProject,
                      payload: {
                        intent_id: intent.id,
                        intent_revision: intent.revision,
                        resource_kinds: [intent.category],
                        query: intent.objective,
                        scope: {
                          project_id: activeProject,
                          repo_ids: [],
                          source_binding_ids: [],
                          registry_scopes: ["project"],
                        },
                        consumer_context_ref: null,
                        include_unmerged: false,
                        required_freshness: "current_or_explicitly_partial",
                        limit: 25,
                      },
                    });
                  }}
                >
                  Lancer la recherche
                </Button>
              ) : null}
            </div>
            {intent && !intentDiverged && queryInfo ? (
              <div className="catalog-stack">
                {loadingReceipt ? (
                  <p role="status" className="catalog-caption">
                    Lecture du reçu de recherche et de la révision du catalogue…
                  </p>
                ) : null}
                {errorReceipt ? (
                  <div
                    className="space-error-box"
                    role="alert"
                    data-testid="discovery-receipt-error"
                  >
                    <p>{errorReceipt.message}</p>
                    <Button
                      className="control-button"
                      isDisabled={busy || loadingReceipt}
                      onPress={() => {
                        loadDiscoveryReceipt(
                          activeProject,
                          queryInfo.queryId,
                          queryInfo.commandId,
                          queryInfo.resultRef,
                        );
                      }}
                    >
                      Relire le reçu de recherche
                    </Button>
                  </div>
                ) : null}
                {readyReceipt ? (
                  <div className="exploration-contract" data-testid="discovery-results-summary">
                    <p className="catalog-caption">
                      Révision du catalogue vérifiée : {String(readyReceipt.catalogRevision)}
                      {readyReceipt.coverageStatus
                        ? ` · ${coverageLabels.get(readyReceipt.coverageStatus) ?? readyReceipt.coverageStatus}`
                        : ""}
                    </p>
                    {readyReceipt.results.length > 0 ? (
                      <ul className="catalog-list" aria-label="Ressources trouvées">
                        {readyReceipt.results.map((item) => (
                          <li key={item.id} className="catalog-row">
                            <strong>{item.title}</strong>
                            {item.summary ? (
                              <span className="catalog-caption">{item.summary}</span>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="catalog-caption">
                        Aucune ressource existante dans le registre technique exploré (registre vide
                        confirmé).
                      </p>
                    )}
                    {readyReceipt.limitations.length > 0 ? (
                      <ul aria-label="Limites de couverture de la découverte">
                        {readyReceipt.limitations.map((limitation, index) => (
                          <li key={index}>{limitation}</li>
                        ))}
                      </ul>
                    ) : null}
                    {readyReceipt.warnings.length > 0 ? (
                      <ul aria-label="Avertissements de la découverte">
                        {readyReceipt.warnings.map((warning, index) => (
                          <li key={index}>{warning}</li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ) : null}
                {justification.trim().length > 0 &&
                justificationOrigin !== null &&
                justificationOrigin.objective !== intent.objective ? (
                  <div
                    className="space-actions"
                    role="note"
                    data-testid="discovery-justification-origin-notice"
                  >
                    <span className="catalog-caption">
                      Motif repris du brouillon précédent (« {justificationOrigin.objective} ») :
                      vérifiez qu’il correspond bien à « {intent.objective} ».
                    </span>
                    <Button
                      className="control-button"
                      onPress={() => {
                        setJustification("");
                        updateJustificationOrigin(null);
                      }}
                    >
                      Effacer le motif
                    </Button>
                  </div>
                ) : null}
                <label className="space-field">
                  <span>Motif de création</span>
                  <input
                    className="control-input"
                    value={justification}
                    disabled={locked}
                    placeholder="Expliquez pourquoi une nouvelle ressource est nécessaire"
                    onChange={(event) => {
                      const nextVal = event.currentTarget.value;
                      setJustification(nextVal);
                      updateJustificationOrigin(
                        nextVal.trim().length > 0
                          ? { intentId: intent.id, objective: intent.objective }
                          : null,
                      );
                    }}
                  />
                </label>
                <div className="space-actions">
                  <Button
                    className="control-button"
                    isDisabled={!canRecordDecision}
                    onPress={() => {
                      if (!canRecordDecision || !readyReceipt) return;
                      void command.submit("RecordDiscoveryDecision", {
                        projectId: activeProject,
                        payload: {
                          intent_id: intent.id,
                          intent_revision: intent.revision,
                          query_ids: [queryInfo.queryId],
                          purpose: "pre_creation",
                          decision: "create",
                          strategy: "new",
                          candidate_ids: [],
                          justification: justification.trim(),
                          target_resource_id: null,
                          target_version_ref: null,
                          supersedes_receipt_id: null,
                          creation_use_id: null,
                          expected_catalog_revision: readyReceipt.catalogRevision,
                        },
                      });
                    }}
                  >
                    Consigner la création d’une ressource
                  </Button>
                </div>
                {!canRecordDecision ? (
                  <p className="space-muted">
                    {readOnlySession
                      ? "Consignation désactivée en session lecture seule."
                      : loadingReceipt
                        ? "Synchronisation de la révision du catalogue en cours…"
                        : errorReceipt
                          ? "Relisez d’abord le reçu de recherche pour confirmer la révision du catalogue."
                          : !justification.trim()
                            ? "Renseignez un motif de création pour consigner cette décision."
                            : "Enregistrement en cours…"}
                  </p>
                ) : null}
              </div>
            ) : null}
            {returnDraftId ? (
              <div className="space-actions space-mt-2">
                {recordedReceiptId ? (
                  <Button
                    className="control-button control-button-primary"
                    data-testid="discovery-return-to-studio"
                    onPress={() => {
                      returnToStudio(recordedReceiptId);
                    }}
                  >
                    Revenir à l’Atelier avec ce reçu
                  </Button>
                ) : (
                  <Button
                    className="control-button"
                    onPress={() => {
                      returnToStudio(null);
                    }}
                  >
                    Retourner au brouillon dans l’Atelier
                  </Button>
                )}
              </div>
            ) : null}
          </div>
        </details>
      ) : null}
      <CommandFeedbackBox
        state={command.state}
        testId="knowledge-command-feedback"
        onRetryPreserved={() => {
          void command.retryPreserved();
        }}
        onInspectReceipt={() => {
          void command.inspectReceipt();
        }}
      />
      <ParityOperationDrawer
        spaceId="knowledge"
        transport={transport}
        projectId={activeProject}
        defaultAggregateId={intent?.id ?? null}
      />
    </>
  );
}
