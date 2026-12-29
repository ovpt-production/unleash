// SPDX-License-Identifier: Apache-2.0

import { useCallback, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { ExternalLink, ShieldCheck } from "lucide-react";
import { BudgetAllocationChart } from "../../components/charts/BudgetAllocationChart";
import { CapacityGaugeChart } from "../../components/charts/CapacityGaugeChart";
import { ModelCostComparisonChart } from "../../components/charts/ModelCostComparisonChart";
import { TechnicalDetails } from "../../components/ui/TechnicalDetails";
import {
  isEnterprisePolicyLocked,
  isK8sManagedWorkspace,
  resolveAiGuardConsoleUrl,
} from "../../ipc/enterpriseCatalog";
import { profilePage } from "../../ipc/providerProfileViews";
import { useRuntimeContext } from "../../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../../ipc/types";
import { useIpcRead } from "../../ipc/useIpcRead";
import { formatUsdMicros, usdToMicros } from "../../ipc/usdAmount";
import {
  CommandFeedbackBox,
  QueryStateView,
  asOptionalRecord,
  isValidUuid,
  readOptionalNumber,
  useSpaceCommand,
} from "../shared";
import { decodeDaemonMeta, decodeSettings } from "./settingsReads";

const STATUS_REQUEST = { project_id: null, payload: {} };
const SETTINGS_REQUEST = { project_id: null, payload: { scope_kind: "user", scope_id: "default" } };
const PROFILES_REQUEST = { project_id: null, payload: { limit: 50, after_profile_id: null } };

function decodeProfiles(value: unknown) {
  return profilePage(value).profiles;
}

function extractPersistedGlobalBudgetMicros(value: unknown): number | null {
  const rec = asOptionalRecord(value);
  if (!rec) return null;
  const direct = readOptionalNumber(rec, "global_budget_limit_micros");
  if (direct !== null && Number.isSafeInteger(direct) && direct >= 0) {
    return direct;
  }
  const extraTyped = asOptionalRecord(rec.extra_typed);
  const candidates = [
    asOptionalRecord(rec.global_budget_account),
    asOptionalRecord(rec.budget_account),
    extraTyped ? asOptionalRecord(extraTyped.budget_account) : null,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const limit = readOptionalNumber(candidate, "limit_micros");
    if (limit !== null && Number.isSafeInteger(limit) && limit >= 0) {
      return limit;
    }
  }
  return null;
}

type PersistedBudgetAccountSummary = {
  readonly limitMicros: number;
  readonly spentMicros: number | null;
  readonly reservedMicros: number | null;
  readonly currency: string;
  readonly revision: number | null;
};

function extractPersistedBudgetAccount(value: unknown): PersistedBudgetAccountSummary | null {
  const rec = asOptionalRecord(value);
  if (!rec) return null;
  const extraTyped = asOptionalRecord(rec.extra_typed);
  const candidates = [
    asOptionalRecord(rec.budget_account),
    asOptionalRecord(rec.global_budget_account),
    extraTyped ? asOptionalRecord(extraTyped.budget_account) : null,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const limit = readOptionalNumber(candidate, "limit_micros");
    if (limit !== null && Number.isSafeInteger(limit) && limit >= 0) {
      return {
        limitMicros: limit,
        spentMicros: readOptionalNumber(candidate, "spent_micros"),
        reservedMicros: readOptionalNumber(candidate, "reserved_micros"),
        currency:
          typeof candidate.currency === "string" && candidate.currency.trim()
            ? candidate.currency
            : "USD",
        revision: readOptionalNumber(candidate, "revision"),
      };
    }
  }
  return null;
}

function decodeSettingsWithBudget(value: unknown) {
  const budgetAccount = extractPersistedBudgetAccount(value);
  const persistedBudgetMicros =
    extractPersistedGlobalBudgetMicros(value) ?? budgetAccount?.limitMicros ?? null;
  return {
    ...decodeSettings(value),
    persistedBudgetMicros,
    budgetAccount,
  };
}

export function BudgetSettings({
  transport,
  projectId = null,
}: {
  transport: TransportAdapter;
  projectId?: string | null;
}) {
  const capacityHelpId = useId();
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const isEnterpriseMode =
    isEnterprisePolicyLocked(runtime.remoteSession) ||
    isK8sManagedWorkspace(runtime.remoteSession) ||
    runtime.persistentWorkspace !== null;
  const aiGuardUrl = resolveAiGuardConsoleUrl(runtime.remoteSession);
  const [attempt, setAttempt] = useState(0);
  const [profilesAttempt, setProfilesAttempt] = useState(0);
  const [poolText, setPoolText] = useState<string | null>(null);
  const [budgetText, setBudgetText] = useState("");
  const [pendingTarget, setPendingTarget] = useState<"capacity" | "budget" | null>(null);
  const [sessionSavedBudgetMicros, setSessionSavedBudgetMicros] = useState<number | null>(null);
  const submittedBudgetMicrosRef = useRef<number | null>(null);
  const refresh = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);
  const daemon = useIpcRead(
    transport,
    "GetDaemonStatus",
    isEnterpriseMode ? null : STATUS_REQUEST,
    decodeDaemonMeta,
    attempt,
  );
  const settingsRead = useIpcRead(
    transport,
    "ReadSettings",
    isEnterpriseMode ? null : SETTINGS_REQUEST,
    decodeSettingsWithBudget,
    attempt,
  );
  const projectSettingsReq = useMemo<GuiQueryInput | null>(
    () =>
      !isEnterpriseMode && projectId && projectId.trim().length > 0
        ? { project_id: projectId, payload: { scope_kind: "project", scope_id: projectId } }
        : null,
    [isEnterpriseMode, projectId],
  );
  const projectSettingsRead = useIpcRead(
    transport,
    "ReadSettings",
    projectSettingsReq,
    decodeSettings,
    attempt,
  );
  const profilesRead = useIpcRead(
    transport,
    "ListProviderProfiles",
    isEnterpriseMode ? null : PROFILES_REQUEST,
    decodeProfiles,
    attempt + profilesAttempt,
  );
  const settings = settingsRead.state === "ready" ? settingsRead.data : null;
  const userPolicyVersionsCount = settings ? settings.modelPolicyVersionsCount : null;
  const projectPolicyVersionsCount =
    projectSettingsReq === null
      ? 0
      : projectSettingsRead.state === "ready"
        ? projectSettingsRead.data.modelPolicyVersionsCount
        : null;
  const policiesReadComplete =
    userPolicyVersionsCount !== null && projectPolicyVersionsCount !== null;
  const policiesReadHasError =
    settingsRead.state === "error" ||
    (projectSettingsReq !== null && projectSettingsRead.state === "error");
  const totalModelPolicyCount = policiesReadComplete
    ? userPolicyVersionsCount + projectPolicyVersionsCount
    : 0;
  const generation = daemon.state === "ready" ? daemon.data.authorityGeneration : null;
  const authorityReady = generation !== null && isValidUuid(generation);
  const limitText = poolText ?? String(settings?.maxActiveExecutions ?? "");
  const limit = Number(limitText);
  const canSaveLimit =
    limitText.trim() !== "" && Number.isInteger(limit) && limit >= 1 && limit <= 50;
  const budgetMicros = usdToMicros(budgetText);
  const persistedBudgetMicros = settings?.persistedBudgetMicros ?? null;
  const persistedBudgetAccount = settings?.budgetAccount ?? null;
  const effectiveCurrentBudgetMicros = persistedBudgetMicros ?? sessionSavedBudgetMicros;
  const budgetChartSourceCaption =
    budgetMicros !== null
      ? `Source du graphique : aperçu de modification (${formatUsdMicros(budgetMicros)})${
          effectiveCurrentBudgetMicros !== null
            ? ` · plafond actuel : ${formatUsdMicros(effectiveCurrentBudgetMicros)}`
            : ""
        }.`
      : persistedBudgetMicros !== null
        ? `Source du graphique : plafond actuel enregistré sur le service (${formatUsdMicros(persistedBudgetMicros)}).`
        : sessionSavedBudgetMicros !== null
          ? `Source du graphique : dernier plafond enregistré en session (${formatUsdMicros(sessionSavedBudgetMicros)}).`
          : "Source du graphique : modèle de référence indicative (10,00 $US) en l’absence de plafond enregistré.";
  const command = useSpaceCommand(
    transport,
    () => {
      if (submittedBudgetMicrosRef.current !== null) {
        setSessionSavedBudgetMicros(submittedBudgetMicrosRef.current);
        submittedBudgetMicrosRef.current = null;
      }
      setPendingTarget(null);
      refresh();
    },
    (_op, details) => {
      // AUI-4542 : conserver le montant soumis tant que la commande est réessayable.
      if (details.retryClass !== "after_backoff") {
        submittedBudgetMicrosRef.current = null;
      }
      setPendingTarget(null);
    },
    () => {
      // Conserver la référence tant que l'issue inconnue peut encore être confirmée.
      setPendingTarget(null);
    },
  );
  const submitting = command.state.kind === "submitting";
  const authorityUnavailableMessage =
    daemon.state === "loading"
      ? "Lecture de l’état du service en cours : enregistrement temporairement indisponible."
      : daemon.state === "error"
        ? "Autorité du service indisponible : impossible de vérifier le service avant enregistrement."
        : !authorityReady
          ? "Identifiant d’autorité du service indisponible : enregistrement temporairement indisponible."
          : null;

  if (isEnterpriseMode) {
    return (
      <section
        className="panel-card space-panel space-stack"
        aria-label="Quotas et capacité gouvernés par AI-Guard"
        data-testid="enterprise-budget-summary"
      >
        <div className="panel-header">
          <div className="ui-remote-card-head">
            <ShieldCheck size={18} strokeWidth={1.85} aria-hidden="true" />
            <h3 className="panel-title">Capacité et quotas entreprise</h3>
          </div>
          <span className="badge badge-success">Gouverné par AI-Guard</span>
        </div>
        <p className="space-subtitle">
          Les plafonds d’exécution, budgets modèles et quotas de cet espace confiné sont gérés de
          manière centralisée par votre organisation dans AI-Guard.
        </p>
        {aiGuardUrl ? (
          <div className="space-actions">
            <a
              href={`${aiGuardUrl}/usage`}
              target="_blank"
              rel="noopener noreferrer"
              className="control-button control-button-primary"
            >
              <span>Consulter les quotas dans AI-Guard</span>
              <ExternalLink size={14} strokeWidth={1.85} aria-hidden="true" />
            </a>
          </div>
        ) : null}
      </section>
    );
  }

  return (
    <>
      <section className="panel-card space-panel" aria-label="Capacité des exécutions">
        <div className="panel-header">
          <div>
            <h3 className="panel-title">Exécutions simultanées</h3>
            <p className="space-subtitle">
              Admission globale partagée entre agents, workflows et sondes (plafond 50).
            </p>
          </div>
        </div>
        <QueryStateView
          reading={settingsRead}
          emptyCheck={() => false}
          emptyLabel="Capacité inconnue."
          loadingLabel="Lecture de la capacité…"
          errorLabel="Impossible de lire la capacité."
          onRetry={refresh}
        >
          {(loaded) => (
            <div className="ui-budget-layout">
              <CapacityGaugeChart
                activeSlots={null}
                configuredLimit={loaded.maxActiveExecutions}
                hardMaxLimit={50}
                controlReservedUnits={loaded.controlReservedUnits}
                controlReserveMode={loaded.controlReserveMode}
                title="Limite d’admission configurée"
              />
              <div className="ui-budget-controls">
                <p className="space-subtitle">
                  Limite configurée : {loaded.maxActiveExecutions} places sur 50 · Réserve de
                  contrôle {String(loaded.controlReservedUnits)}{" "}
                  {loaded.controlReserveMode === "soft" ? "(souple)" : "(dure)"}
                </p>
                <div className="space-inline-form">
                  <label className="space-field">
                    <span>Nouveau maximum (1 à 50)</span>
                    <input
                      type="number"
                      min={1}
                      max={50}
                      required
                      aria-invalid={poolText !== null && !canSaveLimit}
                      aria-describedby={capacityHelpId}
                      className="control-input"
                      value={limitText}
                      onChange={(event) => {
                        setPoolText(event.currentTarget.value);
                      }}
                    />
                  </label>
                  <Button
                    className="control-button control-button-primary"
                    isDisabled={readOnlySession || submitting || !authorityReady || !canSaveLimit}
                    isPending={submitting && pendingTarget === "capacity"}
                    onPress={() => {
                      if (readOnlySession || submitting || !authorityReady || !canSaveLimit) return;
                      submittedBudgetMicrosRef.current = null;
                      setPendingTarget("capacity");
                      void command.submit("SetSettings", {
                        aggregateId: generation,
                        expectedRevision: loaded.revision,
                        payload: {
                          scope_kind: "user",
                          scope_id: "default",
                          patch: {
                            confirm_retention_shortening: false,
                            execution_pool: {
                              max_active_executions: limit,
                              control_reserve_mode: loaded.controlReserveMode,
                              control_reserved_units: loaded.controlReservedUnits,
                              control_burst_limit: loaded.controlBurstLimit,
                              checkpoint_escalation_s: loaded.checkpointEscalationS,
                              project_weight: loaded.projectWeight,
                            },
                          },
                        },
                      });
                    }}
                  >
                    Enregistrer la capacité
                  </Button>
                </div>
                {poolText !== null && !canSaveLimit ? (
                  <p
                    id={capacityHelpId}
                    role="status"
                    className="space-subtitle"
                    data-testid="capacity-limit-error"
                  >
                    {limitText.trim() === ""
                      ? "Champ requis : saisissez un entier compris entre 1 et 50."
                      : "Saisissez un entier compris entre 1 et 50."}
                  </p>
                ) : (
                  <span id={capacityHelpId} className="sr-only">
                    Champ requis : entier compris entre 1 et 50.
                  </span>
                )}
                {poolText !== null && !canSaveLimit ? null : readOnlySession ? (
                  <p className="space-subtitle">
                    Modification désactivée en session lecture seule.
                  </p>
                ) : authorityUnavailableMessage ? (
                  <div
                    role={daemon.state === "error" ? "alert" : "status"}
                    className={
                      daemon.state === "error" ? "space-error-box space-mt-1" : "space-subtitle"
                    }
                    data-testid="capacity-authority-status"
                  >
                    <span>{authorityUnavailableMessage}</span>
                    {daemon.state !== "loading" ? (
                      <Button className="control-button" onPress={refresh}>
                        Actualiser l’état du service
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                <TechnicalDetails
                  title="Détails techniques"
                  entries={[
                    { label: "Rétention", value: loaded.retentionVersion },
                    {
                      label: "Versions de politiques modèles",
                      value: policiesReadComplete
                        ? totalModelPolicyCount
                        : policiesReadHasError
                          ? "Lecture incomplète (erreur sur une portée)"
                          : "Lecture en cours…",
                    },
                    { label: "Révision", value: loaded.revision },
                    { label: "Mode de réserve", value: loaded.controlReserveMode },
                    { label: "Rafale de contrôle", value: loaded.controlBurstLimit },
                    {
                      label: "Escalade de checkpoint",
                      value: `${String(loaded.checkpointEscalationS)} s`,
                    },
                    { label: "Poids des projets", value: loaded.projectWeight },
                  ]}
                />
              </div>
            </div>
          )}
        </QueryStateView>
      </section>

      <section className="panel-card space-panel" aria-label="Budget global">
        <div className="panel-header">
          <div>
            <h3 className="panel-title">Budget global des modèles</h3>
            <p className="space-subtitle">
              Fixez le plafond de dépense en dollars américains, tous projets confondus.
            </p>
          </div>
        </div>
        <div className="space-receipt-card space-mb-2" data-testid="active-budget-summary">
          {persistedBudgetMicros !== null ? (
            <div className="space-stack" data-testid="budget-current-limit">
              <p className="space-subtitle">
                <strong>
                  Plafond actuel (enregistré sur le service) :{" "}
                  <span className="tabular-nums">{formatUsdMicros(persistedBudgetMicros)}</span>
                </strong>
                {persistedBudgetAccount &&
                (persistedBudgetAccount.spentMicros !== null ||
                  persistedBudgetAccount.reservedMicros !== null) ? (
                  <>
                    {" · "}
                    <span className="tabular-nums">
                      Dépensé : {formatUsdMicros(persistedBudgetAccount.spentMicros ?? 0)}
                    </span>
                    {" · "}
                    <span className="tabular-nums">
                      Réservé : {formatUsdMicros(persistedBudgetAccount.reservedMicros ?? 0)}
                    </span>
                  </>
                ) : null}
              </p>
            </div>
          ) : sessionSavedBudgetMicros !== null ? (
            <p className="space-subtitle" data-testid="budget-current-limit">
              <strong>
                Plafond actuel (enregistré dans cette session) :{" "}
                <span className="tabular-nums">{formatUsdMicros(sessionSavedBudgetMicros)}</span>
              </strong>{" "}
              (relecture serveur en attente).
            </p>
          ) : settingsRead.state === "error" ? (
            <p role="alert" className="space-subtitle" data-testid="budget-current-limit">
              Plafond actuel indisponible : la lecture des réglages a échoué.
            </p>
          ) : settingsRead.state === "loading" ? (
            <p role="status" className="space-subtitle" data-testid="budget-current-limit">
              Lecture du plafond actuel en cours…
            </p>
          ) : (
            <p className="space-subtitle" data-testid="budget-current-limit">
              Plafond actuel : aucun plafond global enregistré sur le service (le modèle de
              référence 10,00 $US est affiché à titre indicatif).
            </p>
          )}
          {budgetMicros !== null ? (
            <p className="space-subtitle space-mt-1" data-testid="budget-preview-limit">
              <strong>
                Aperçu de modification :{" "}
                <span className="tabular-nums">{formatUsdMicros(budgetMicros)}</span>
              </strong>{" "}
              (non encore enregistré).
            </p>
          ) : null}
          <div className="space-mt-1" data-testid="model-policy-versions-status">
            {policiesReadHasError ? (
              <div role="alert" className="space-error-box">
                <span>
                  Décompte des versions de politiques modèles incomplet : utilisateur{" "}
                  {userPolicyVersionsCount !== null
                    ? `${String(userPolicyVersionsCount)} version(s)`
                    : "indisponible"}
                  {projectSettingsReq !== null
                    ? ` · projet ${
                        projectPolicyVersionsCount !== null
                          ? `${String(projectPolicyVersionsCount)} version(s)`
                          : "lecture en échec"
                      }`
                    : ""}
                  .
                </span>
                <Button className="control-button" onPress={refresh}>
                  Réessayer la lecture des politiques
                </Button>
              </div>
            ) : policiesReadComplete ? (
              <p className="space-muted">
                Versions de politiques modèles lues : {String(totalModelPolicyCount)} (utilisateur :{" "}
                {String(userPolicyVersionsCount)}
                {projectSettingsReq !== null
                  ? `, projet : ${String(projectPolicyVersionsCount)}`
                  : ""}
                ).
              </p>
            ) : (
              <p role="status" className="space-muted">
                Lecture des versions de politiques modèles en cours…
              </p>
            )}
          </div>
        </div>
        <div className="ui-budget-layout">
          <div className="space-stack">
            <BudgetAllocationChart
              previewLimitMicros={budgetMicros}
              currentLimitMicros={effectiveCurrentBudgetMicros}
              modelPolicyCount={policiesReadComplete ? totalModelPolicyCount : null}
              policyReadState={
                policiesReadHasError ? "error" : policiesReadComplete ? "complete" : "loading"
              }
            />
            <p className="space-muted" data-testid="budget-chart-source-caption">
              {budgetChartSourceCaption}
            </p>
          </div>
          <div className="ui-budget-controls">
            <div className="space-inline-form">
              <label className="space-field">
                <span>Nouveau plafond en USD</span>
                <input
                  className="control-input"
                  inputMode="decimal"
                  placeholder="Ex. 10,00"
                  value={budgetText}
                  onChange={(event) => {
                    setBudgetText(event.currentTarget.value);
                  }}
                />
              </label>
              <Button
                className="control-button control-button-primary"
                isDisabled={
                  readOnlySession ||
                  submitting ||
                  !authorityReady ||
                  !settings ||
                  budgetMicros === null
                }
                isPending={submitting && pendingTarget === "budget"}
                onPress={() => {
                  if (
                    readOnlySession ||
                    submitting ||
                    !authorityReady ||
                    !settings ||
                    budgetMicros === null
                  )
                    return;
                  submittedBudgetMicrosRef.current = budgetMicros;
                  setPendingTarget("budget");
                  void command.submit("SetSettings", {
                    aggregateId: generation,
                    expectedRevision: settings.revision,
                    payload: {
                      scope_kind: "user",
                      scope_id: "default",
                      patch: {
                        budget_account: {
                          scope_type: "global",
                          scope_id: "global",
                          currency: "USD",
                          limit_micros: budgetMicros,
                        },
                      },
                    },
                  });
                }}
              >
                Enregistrer le budget
              </Button>
            </div>
            {budgetText.trim() && budgetMicros === null ? (
              <p role="status" className="space-subtitle">
                Saisissez un montant positif ou nul, avec six décimales au maximum.
              </p>
            ) : readOnlySession ? (
              <p className="space-subtitle">Modification désactivée en session lecture seule.</p>
            ) : authorityUnavailableMessage ? (
              <div
                role={daemon.state === "error" ? "alert" : "status"}
                className={
                  daemon.state === "error" ? "space-error-box space-mt-1" : "space-subtitle"
                }
                data-testid="budget-authority-status"
              >
                <span>{authorityUnavailableMessage}</span>
                {daemon.state !== "loading" ? (
                  <Button className="control-button" onPress={refresh}>
                    Actualiser l’état du service
                  </Button>
                ) : null}
              </div>
            ) : !settings ? (
              <div role="status" className="space-subtitle space-mt-1">
                <span>
                  {settingsRead.state === "error"
                    ? "Lecture des réglages requise avant enregistrement du budget."
                    : "Lecture des réglages en cours…"}
                </span>
                {settingsRead.state === "error" ? (
                  <Button className="control-button" onPress={refresh}>
                    Réessayer la lecture
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
        <div className="space-mt-3">
          {profilesRead.state === "ready" ? (
            <ModelCostComparisonChart profiles={profilesRead.data} />
          ) : profilesRead.state === "error" ? (
            <div role="alert" className="space-error-box" data-testid="budget-profiles-error">
              <span>
                Impossible de charger les profils fournisseurs pour le comparatif de coûts.
              </span>
              <Button
                className="control-button"
                onPress={() => {
                  setProfilesAttempt((n) => n + 1);
                }}
              >
                Réessayer les profils
              </Button>
            </div>
          ) : (
            <p role="status" className="space-muted" data-testid="budget-profiles-loading">
              Chargement des profils fournisseurs pour le comparatif de coûts…
            </p>
          )}
        </div>
      </section>

      <CommandFeedbackBox
        state={command.state}
        testId="settings-budget-feedback"
        onRetryPreserved={() => {
          void command.retryPreserved();
        }}
        onInspectReceipt={() => {
          void command.inspectReceipt();
        }}
      />
    </>
  );
}
