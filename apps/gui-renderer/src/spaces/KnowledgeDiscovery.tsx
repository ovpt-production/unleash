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
import { t, useI18n, createLocalizedMap } from "../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../components/ui/UiDisclosure";

// AUI-0918 : seul `technical_resource` est accepté par `crates/unleash-store/src/discovery/query.rs:350-362`.

const coverageLabels: ReadonlyMap<string, string> = createLocalizedMap([
  ["complete", "ui.spaces.KnowledgeDiscovery.couverture_complete_2b499c"],
  ["partial", "ui.spaces.KnowledgeDiscovery.couverture_partielle_4c16cd"],
  ["stale", "ui.spaces.KnowledgeDiscovery.couverture_obsolete_e5872e"],
  ["unavailable", "ui.spaces.KnowledgeDiscovery.couverture_indisponible_5af6c9"],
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
      message: t("ui.spaces.KnowledgeDiscovery.la_revision_du_catalogue_ret_d3b07d"),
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
  const { t } = useI18n();
  const supportedCategories = [
    {
      value: "technical_resource",
      label: t("ui.spaces.KnowledgeDiscovery.ressource_technique"),
    },
  ];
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
  const [invalidDecisionReceipt, setInvalidDecisionReceipt] = useState(false);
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
                ? t("ui.spaces.KnowledgeDiscovery.impossible_de_lire_le_recu_d_e5c8de", {
                    p0: error.message,
                  })
                : t("ui.spaces.KnowledgeDiscovery.impossible_de_lire_la_revisi_60d732"),
          });
        });
    },
    [transport, t],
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
      setInvalidDecisionReceipt(false);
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
      setInvalidDecisionReceipt(false);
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
      const rawRef = receipt.result_ref;
      if (rawRef === null || rawRef === undefined || rawRef.trim() === "") {
        setRecordedReceiptId(isValidUuid(receipt.aggregate_id) ? receipt.aggregate_id : null);
        setInvalidDecisionReceipt(false);
      } else if (rawRef.startsWith("discovery-receipt:")) {
        const refId = rawRef.slice("discovery-receipt:".length);
        if (isValidUuid(refId)) {
          setRecordedReceiptId(refId);
          setInvalidDecisionReceipt(false);
        } else {
          setRecordedReceiptId(null);
          setInvalidDecisionReceipt(true);
        }
      } else {
        setRecordedReceiptId(null);
        setInvalidDecisionReceipt(true);
      }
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
    if (
      queryInfo !== null ||
      receiptState !== null ||
      recordedReceiptId !== null ||
      invalidDecisionReceipt
    ) {
      activeQueryIdRef.current = null;
      receiptSeqRef.current += 1;
      setQueryInfo(null);
      setReceiptState(null);
      setRecordedReceiptId(null);
      setInvalidDecisionReceipt(false);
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
        <UiDisclosure
          className="catalog-details"
          open={panelOpen}
          onToggle={(event) => {
            setPanelOpen(event.currentTarget.open);
          }}
        >
          <UiDisclosureSummary data-testid="knowledge-discovery-disclosure-decouvrir-une-ressource">
            {t("ui.spaces.KnowledgeDiscovery.decouvrir_une_ressource_cf8ee1")}
          </UiDisclosureSummary>
          <div className="catalog-details-body">
            <CatalogSteps
              label={t("ui.spaces.KnowledgeDiscovery.etapes_de_recherche_de_resso_74d4c4")}
              labels={["Objectif", "Recherche", "Décision"]}
              activeStep={queryInfo && !intentDiverged ? 2 : intent && !intentDiverged ? 1 : 0}
            />
            <p className="catalog-caption" role="note" data-testid="discovery-capability-note">
              {t("ui.spaces.KnowledgeDiscovery.controle_prealable_du_regist_436bda")}{" "}
            </p>
            <div className="catalog-fields">
              <SmartField
                label={t("ui.spaces.KnowledgeDiscovery.categorie_de_ressource_ec02f4")}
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
                testId="knowledge-discovery-field-categorie-de-ressource"
              />
              <label className="space-field">
                <span>{t("ui.components.wizards.WorkflowCreationWizard.objectif_47d1c2")}</span>
                <input
                  className="control-input"
                  placeholder={t(
                    "ui.spaces.KnowledgeDiscovery.ex_trouver_un_modele_de_rapp_a34608",
                  )}
                  value={objective}
                  disabled={locked}
                  onChange={(event) => {
                    const nextVal = event.currentTarget.value;
                    setObjectiveInput(nextVal);
                    invalidateProgressOnInputEdit(nextVal);
                  }}
                  data-testid="knowledge-discovery-input-item-l371"
                />
              </label>
            </div>
            {intent && !intentDiverged ? (
              <p className="catalog-caption" data-testid="discovery-recorded-intent">
                {t("ui.spaces.KnowledgeDiscovery.objectif_enregistre_8aafcb")} {intent.objective}{" "}
                {t("ui.spaces.KnowledgeDiscovery.categorie_ressource_techniqu_51529d")}{" "}
              </p>
            ) : null}
            {intentDiverged ? (
              <p className="catalog-caption" role="status" data-testid="discovery-intent-stale">
                {t("ui.spaces.KnowledgeDiscovery.l_objectif_a_ete_modifie_dep_b6fc2c")}{" "}
              </p>
            ) : null}
            {readOnlySession || !objective.trim() ? (
              <p className="space-muted">
                {readOnlySession
                  ? t("ui.spaces.KnowledgeDiscovery.la_decouverte_et_la_creation_d82faa")
                  : t("ui.spaces.KnowledgeDiscovery.renseignez_un_objectif_pour__a66077")}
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
                data-testid="knowledge-discovery-btn-enregistrer-l-objectif"
              >
                {t("ui.spaces.KnowledgeDiscovery.enregistrer_l_objectif_54634c")}{" "}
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
                  data-testid="knowledge-discovery-btn-lancer-la-recherche"
                >
                  {t("ui.spaces.KnowledgeDiscovery.lancer_la_recherche_f7aac2")}{" "}
                </Button>
              ) : null}
            </div>
            {intent && !intentDiverged && queryInfo ? (
              <div className="catalog-stack">
                {loadingReceipt ? (
                  <p
                    role="status"
                    className="catalog-caption"
                    data-testid="knowledge-discovery-alert-lecture-du-recu-de-recherche"
                  >
                    {t("ui.spaces.KnowledgeDiscovery.lecture_du_recu_de_recherche_5751e0")}{" "}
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
                      data-testid="knowledge-discovery-btn-relire-le-recu-de-recherche"
                    >
                      {t("ui.spaces.KnowledgeDiscovery.relire_le_recu_de_recherche_3b59fd")}{" "}
                    </Button>
                  </div>
                ) : null}
                {readyReceipt ? (
                  <div className="exploration-contract" data-testid="discovery-results-summary">
                    <p className="catalog-caption">
                      {t("ui.spaces.KnowledgeDiscovery.revision_du_catalogue_verifi_ad7c3a")}{" "}
                      {String(readyReceipt.catalogRevision)}
                      {readyReceipt.coverageStatus
                        ? ` · ${coverageLabels.get(readyReceipt.coverageStatus) ?? readyReceipt.coverageStatus}`
                        : ""}
                    </p>
                    {readyReceipt.results.length > 0 ? (
                      <ul
                        className="catalog-list"
                        aria-label={t("ui.spaces.KnowledgeDiscovery.ressources_trouvees_fd390e")}
                      >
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
                        {t("ui.spaces.KnowledgeDiscovery.aucune_ressource_existante_d_301828")}{" "}
                      </p>
                    )}
                    {readyReceipt.limitations.length > 0 ? (
                      <ul
                        aria-label={t(
                          "ui.spaces.KnowledgeDiscovery.limites_de_couverture_de_la__c2bfce",
                        )}
                      >
                        {readyReceipt.limitations.map((limitation, index) => (
                          <li key={index}>{limitation}</li>
                        ))}
                      </ul>
                    ) : null}
                    {readyReceipt.warnings.length > 0 ? (
                      <ul
                        aria-label={t(
                          "ui.spaces.KnowledgeDiscovery.avertissements_de_la_decouve_992201",
                        )}
                      >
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
                      {t("ui.spaces.KnowledgeDiscovery.motif_repris_du_brouillon_pr_a9ac1c")}{" "}
                      {justificationOrigin.objective}{" "}
                      {t("ui.spaces.KnowledgeDiscovery.verifiez_qu_il_correspond_bi_dab4ed")}{" "}
                      {intent.objective} ».
                    </span>
                    <Button
                      className="control-button"
                      onPress={() => {
                        setJustification("");
                        updateJustificationOrigin(null);
                      }}
                      data-testid="knowledge-discovery-btn-effacer-le-motif"
                    >
                      {t("ui.spaces.KnowledgeDiscovery.effacer_le_motif_7e8ef8")}{" "}
                    </Button>
                  </div>
                ) : null}
                <label className="space-field">
                  <span>{t("ui.spaces.KnowledgeDiscovery.motif_de_creation_0c4d41")}</span>
                  <input
                    className="control-input"
                    value={justification}
                    disabled={locked}
                    placeholder={t(
                      "ui.spaces.KnowledgeDiscovery.expliquez_pourquoi_une_nouve_d084b6",
                    )}
                    onChange={(event) => {
                      const nextVal = event.currentTarget.value;
                      setJustification(nextVal);
                      updateJustificationOrigin(
                        nextVal.trim().length > 0
                          ? { intentId: intent.id, objective: intent.objective }
                          : null,
                      );
                    }}
                    data-testid="knowledge-discovery-input-item-l569"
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
                    data-testid="knowledge-discovery-btn-consigner-la-creation-d-une"
                  >
                    {t("ui.spaces.KnowledgeDiscovery.consigner_la_creation_d_une__ed411f")}{" "}
                  </Button>
                </div>
                {!canRecordDecision ? (
                  <p className="space-muted">
                    {readOnlySession
                      ? t("ui.spaces.KnowledgeDiscovery.consignation_desactivee_en_s_eefb3b")
                      : loadingReceipt
                        ? t("ui.spaces.KnowledgeDiscovery.synchronisation_de_la_revisi_83a3d1")
                        : errorReceipt
                          ? t("ui.spaces.KnowledgeDiscovery.relisez_d_abord_le_recu_de_r_130b97")
                          : !justification.trim()
                            ? t("ui.spaces.KnowledgeDiscovery.renseignez_un_motif_de_creat_264371")
                            : "Enregistrement en cours…"}
                  </p>
                ) : null}
              </div>
            ) : null}
            {invalidDecisionReceipt ? (
              <p
                className="space-error-box space-mt-2"
                role="alert"
                data-testid="discovery-decision-receipt-error"
              >
                {t("ui.spaces.KnowledgeDiscovery.recu_decision_invalide")}
              </p>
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
                    {t("ui.spaces.KnowledgeDiscovery.revenir_a_l_atelier_avec_ce__9ecbbb")}{" "}
                  </Button>
                ) : (
                  <Button
                    className="control-button"
                    onPress={() => {
                      returnToStudio(null);
                    }}
                    data-testid="knowledge-discovery-btn-retourner-au-brouillon-dans"
                  >
                    {t("ui.spaces.KnowledgeDiscovery.retourner_au_brouillon_dans__b7d4d9")}{" "}
                  </Button>
                )}
              </div>
            ) : null}
          </div>
        </UiDisclosure>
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
        requireDiagnosticMode
        spaceId="knowledge"
        transport={transport}
        projectId={activeProject}
        defaultAggregateId={intent?.id ?? null}
      />
    </>
  );
}
