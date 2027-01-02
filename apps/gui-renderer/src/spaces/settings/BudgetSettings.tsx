// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { ExternalLink, ShieldCheck } from "lucide-react";
import { AiGuardBlockCta } from "../../components/suite/AiGuardBlockCta";
import { useI18n } from "../../i18n";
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
import { isWorkspaceScopedMultiTenant, useRuntimeContext } from "../../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../../ipc/types";
import { useIpcRead } from "../../ipc/useIpcRead";
import { formatUsdMicros, usdToMicros } from "../../ipc/usdAmount";
import {
  CommandFeedbackBox,
  QueryStateView,
  asOptionalRecord,
  isOutcomeUnknownError,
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

type PersistedBudgetAccountSummary = {
  readonly limitMicros: number;
  readonly spentMicros: number | null;
  readonly reservedMicros: number | null;
  readonly currency: string;
  readonly revision: number | null;
};

type ExecutionPoolPatchSource = {
  readonly controlReserveMode: string;
  readonly controlReservedUnits: number;
  readonly controlBurstLimit: number;
  readonly checkpointEscalationS: number;
  readonly projectWeight: number;
};

function buildExecutionPoolPatch(loaded: ExecutionPoolPatchSource, maxActiveExecutions: number) {
  return {
    max_active_executions: maxActiveExecutions,
    control_reserve_mode: loaded.controlReserveMode,
    control_reserved_units: loaded.controlReservedUnits,
    control_burst_limit: loaded.controlBurstLimit,
    checkpoint_escalation_s: loaded.checkpointEscalationS,
    project_weight: loaded.projectWeight,
  };
}

function readValidBudgetMicros(record: Record<string, unknown>, key: string): number | null {
  const n = readOptionalNumber(record, key);
  return n !== null && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function decodeBudgetAccountCandidate(
  candidate: Record<string, unknown> | null,
): PersistedBudgetAccountSummary | null {
  if (!candidate) return null;
  const limit = readValidBudgetMicros(candidate, "limit_micros");
  if (limit === null) return null;
  return {
    limitMicros: limit,
    spentMicros: readValidBudgetMicros(candidate, "spent_micros"),
    reservedMicros: readValidBudgetMicros(candidate, "reserved_micros"),
    currency:
      typeof candidate.currency === "string" && candidate.currency.trim()
        ? candidate.currency
        : "USD",
    revision: readOptionalNumber(candidate, "revision"),
  };
}

function extractPersistedBudgetProjection(value: unknown): {
  readonly persistedBudgetMicros: number | null;
  readonly budgetAccount: PersistedBudgetAccountSummary | null;
} {
  const rec = asOptionalRecord(value);
  if (!rec) {
    return { persistedBudgetMicros: null, budgetAccount: null };
  }
  const extraTyped = asOptionalRecord(rec.extra_typed);
  // Priorité unique partagée entre plafond, dépenses et réserve :
  // global_budget_account > budget_account > extra_typed.budget_account.
  const orderedAccounts = [
    decodeBudgetAccountCandidate(asOptionalRecord(rec.global_budget_account)),
    decodeBudgetAccountCandidate(asOptionalRecord(rec.budget_account)),
    decodeBudgetAccountCandidate(extraTyped ? asOptionalRecord(extraTyped.budget_account) : null),
  ].filter((item): item is PersistedBudgetAccountSummary => item !== null);

  const direct = readValidBudgetMicros(rec, "global_budget_limit_micros");
  if (direct !== null) {
    const matchingAccount =
      orderedAccounts.find((account) => account.limitMicros === direct) ?? null;
    return {
      persistedBudgetMicros: direct,
      budgetAccount: matchingAccount,
    };
  }
  const primaryAccount = orderedAccounts[0] ?? null;
  return {
    persistedBudgetMicros: primaryAccount?.limitMicros ?? null,
    budgetAccount: primaryAccount,
  };
}

function decodeSettingsWithBudget(value: unknown) {
  const { persistedBudgetMicros, budgetAccount } = extractPersistedBudgetProjection(value);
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
  const { t } = useI18n();
  const capacityHelpId = useId();
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const isEnterpriseMode =
    isEnterprisePolicyLocked(runtime.remoteSession) ||
    isK8sManagedWorkspace(runtime.remoteSession) ||
    runtime.persistentWorkspace !== null;
  const skipUnscopedInstanceReads = isEnterpriseMode || workspaceScoped;
  const aiGuardUrl = resolveAiGuardConsoleUrl(runtime.remoteSession);
  const [attempt, setAttempt] = useState(0);
  const [profilesAttempt, setProfilesAttempt] = useState(0);
  const [poolText, setPoolText] = useState<string | null>(null);
  const [budgetText, setBudgetText] = useState("");
  const [pendingTarget, setPendingTarget] = useState<"capacity" | "budget" | null>(null);
  const [sessionSavedBudgetMicros, setSessionSavedBudgetMicros] = useState<number | null>(null);
  const submittedBudgetMicrosRef = useRef<number | null>(null);
  const pendingBudgetByCommandIdRef = useRef<Map<string, number>>(new Map());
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
    skipUnscopedInstanceReads ? null : SETTINGS_REQUEST,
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
    skipUnscopedInstanceReads ? null : PROFILES_REQUEST,
    decodeProfiles,
    attempt + profilesAttempt,
  );
  const settings =
    !skipUnscopedInstanceReads && settingsRead.state === "ready" ? settingsRead.data : null;
  const userPolicyVersionsCount = workspaceScoped
    ? 0
    : settings
      ? settings.modelPolicyVersionsCount
      : null;
  const projectPolicyVersionsCount =
    projectSettingsReq === null
      ? 0
      : projectSettingsRead.state === "ready"
        ? projectSettingsRead.data.modelPolicyVersionsCount
        : null;
  const policiesReadComplete =
    userPolicyVersionsCount !== null && projectPolicyVersionsCount !== null;
  const policiesReadHasError =
    (!skipUnscopedInstanceReads && settingsRead.state === "error") ||
    (projectSettingsReq !== null && projectSettingsRead.state === "error");
  const totalModelPolicyCount = policiesReadComplete
    ? userPolicyVersionsCount + projectPolicyVersionsCount
    : 0;
  const generation = daemon.state === "ready" ? daemon.data.authorityGeneration : null;
  const authorityReady = generation !== null && isValidUuid(generation);
  const limitText = poolText ?? String(settings?.maxActiveExecutions ?? "");
  const limit = Number(limitText);
  const isBasicLimitValid =
    limitText.trim() !== "" && Number.isInteger(limit) && limit >= 1 && limit <= 50;
  const minCapacityForReserve = settings
    ? Math.max(
        1,
        settings.controlReserveMode === "hard" ? 2 : 1,
        settings.controlReservedUnits > 1 ? settings.controlReservedUnits * 2 : 1,
      )
    : 1;
  const reserveIncompatible =
    settings !== null &&
    isBasicLimitValid &&
    (settings.controlReservedUnits < 1 ||
      settings.controlReservedUnits > Math.max(1, Math.floor(limit / 2)) ||
      (settings.controlReserveMode === "hard" && limit < 2));
  const canSaveLimit = isBasicLimitValid && !reserveIncompatible;
  const budgetMicros = usdToMicros(budgetText);
  const persistedBudgetMicros = settings?.persistedBudgetMicros ?? null;
  const persistedBudgetAccount = settings?.budgetAccount ?? null;
  const effectiveCurrentBudgetMicros = persistedBudgetMicros ?? sessionSavedBudgetMicros;
  const budgetChartSourceCaption =
    budgetMicros !== null
      ? effectiveCurrentBudgetMicros !== null
        ? t("budget.chartSourcePreviewWithCurrent", {
            preview: formatUsdMicros(budgetMicros),
            current: formatUsdMicros(effectiveCurrentBudgetMicros),
          })
        : t("budget.chartSourcePreview", {
            preview: formatUsdMicros(budgetMicros),
          })
      : persistedBudgetMicros !== null
        ? t("ui.spaces.settings.BudgetSettings.source_du_graphique_plafond__e496c0", {
            p0: formatUsdMicros(persistedBudgetMicros),
          })
        : sessionSavedBudgetMicros !== null
          ? t("ui.spaces.settings.BudgetSettings.source_du_graphique_dernier__cbbaca", {
              p0: formatUsdMicros(sessionSavedBudgetMicros),
            })
          : t("ui.spaces.settings.BudgetSettings.source_du_graphique_modele_d_389645");
  const command = useSpaceCommand(
    transport,
    (_op, receipt) => {
      const confirmedMicros =
        pendingBudgetByCommandIdRef.current.get(receipt.command_id) ??
        submittedBudgetMicrosRef.current;
      pendingBudgetByCommandIdRef.current.delete(receipt.command_id);
      if (confirmedMicros !== null) {
        setSessionSavedBudgetMicros(confirmedMicros);
        submittedBudgetMicrosRef.current = null;
      }
      setPendingTarget(null);
      refresh();
    },
    (_op, details) => {
      // Conserver le montant soumis tant que la commande est réessayable ou en réconciliation (OutcomeUnknown).
      const keepPending =
        details.retryClass === "after_backoff" ||
        isOutcomeUnknownError(details) ||
        details.code === null;
      if (!keepPending) {
        submittedBudgetMicrosRef.current = null;
      }
      setPendingTarget(null);
    },
    (_op, receipt) => {
      // Retirer le montant sur refus ou blocage confirmé pour cette commande.
      pendingBudgetByCommandIdRef.current.delete(receipt.command_id);
      submittedBudgetMicrosRef.current = null;
      setPendingTarget(null);
    },
  );
  useEffect(() => {
    const pendingMicros = submittedBudgetMicrosRef.current;
    if (pendingMicros === null) {
      return;
    }
    if (command.state.kind === "submitting") {
      pendingBudgetByCommandIdRef.current.set(command.state.commandId, pendingMicros);
    } else if (command.state.kind === "retryable" || command.state.kind === "outcome_unknown") {
      pendingBudgetByCommandIdRef.current.set(command.state.command.command_id, pendingMicros);
    } else if (command.state.kind === "refused") {
      pendingBudgetByCommandIdRef.current.delete(command.state.command.command_id);
    }
  }, [command.state]);
  const submitting = command.state.kind === "submitting";
  const authorityUnavailableMessage =
    daemon.state === "loading"
      ? t("ui.spaces.settings.BudgetSettings.lecture_de_l_etat_du_service_a99725")
      : daemon.state === "error"
        ? t("ui.spaces.settings.BudgetSettings.autorite_du_service_indispon_c30025")
        : !authorityReady
          ? t("ui.spaces.settings.BudgetSettings.identifiant_d_autorite_du_se_ddc7f6")
          : null;

  if (isEnterpriseMode) {
    return (
      <section
        className="panel-card space-panel space-stack"
        aria-label={t("ui.spaces.settings.BudgetSettings.quotas_et_capacite_gouvernes_9ffc4e")}
        data-testid="enterprise-budget-summary"
      >
        <div className="panel-header">
          <div className="ui-remote-card-head">
            <ShieldCheck size={18} strokeWidth={1.85} aria-hidden="true" />
            <h3 className="panel-title">
              {t("ui.spaces.settings.BudgetSettings.capacite_et_quotas_entrepris_045ed0")}
            </h3>
          </div>
          <span
            className="badge badge-success"
            data-testid="budget-settings-badge-gouverne-par-ai-guard"
          >
            {t("ui.spaces.settings.BudgetSettings.gouverne_par_ai_guard_0271ad")}
          </span>
        </div>
        <p className="space-subtitle">
          {t("ui.spaces.settings.BudgetSettings.les_plafonds_d_execution_bud_a6840e")}{" "}
        </p>
        <div className="space-actions" data-testid="enterprise-quota-actions">
          <AiGuardBlockCta kind="quota" aiGuardBaseOverride={aiGuardUrl} />
          {aiGuardUrl ? (
            <a
              href={`${aiGuardUrl}/usage`}
              target="_blank"
              rel="noopener noreferrer"
              className="control-button"
              data-testid="budget-settings-link-item-l269"
            >
              <span>
                {t("ui.spaces.settings.BudgetSettings.consulter_les_quotas_dans_ai_4d9d29")}
              </span>
              <ExternalLink size={14} strokeWidth={1.85} aria-hidden="true" />
            </a>
          ) : null}
        </div>
      </section>
    );
  }

  if (workspaceScoped) {
    return (
      <section
        className="panel-card space-panel"
        aria-label={t("ui.spaces.settings.BudgetSettings.budget_global_e296df")}
      >
        <div className="panel-header">
          <div>
            <h3 className="panel-title">
              {t("ui.spaces.settings.BudgetSettings.budget_global_des_modeles_b74236")}
            </h3>
          </div>
        </div>
        <div className="ui-wizard-info-box" role="note" data-testid="budget-workspace-scope-notice">
          {t("workspaceScope.instanceAdminUnavailable")}
        </div>
      </section>
    );
  }

  return (
    <>
      <section
        className="panel-card space-panel"
        aria-label={t("ui.spaces.settings.BudgetSettings.capacite_des_executions_a13f22")}
      >
        <div className="panel-header">
          <div>
            <h3 className="panel-title">{t("overview.concurrentRunsTitle")}</h3>
            <p className="space-subtitle">
              {t("ui.spaces.settings.BudgetSettings.admission_globale_partagee_e_98e998")}{" "}
            </p>
          </div>
        </div>
        <QueryStateView
          reading={settingsRead}
          emptyCheck={() => false}
          emptyLabel={t("ui.spaces.settings.BudgetSettings.capacite_inconnue_515d9b")}
          loadingLabel={t("ui.spaces.settings.BudgetSettings.lecture_de_la_capacite_135eaf")}
          errorLabel={t("ui.spaces.settings.BudgetSettings.impossible_de_lire_la_capaci_07f33c")}
          onRetry={refresh}
          testId="budget-settings-query-item-l300"
        >
          {(loaded) => (
            <div className="ui-budget-layout">
              <CapacityGaugeChart
                activeSlots={null}
                configuredLimit={loaded.maxActiveExecutions}
                hardMaxLimit={50}
                controlReservedUnits={loaded.controlReservedUnits}
                controlReserveMode={loaded.controlReserveMode}
                title={t("budget.configuredLimitChartTitle")}
              />
              <div className="ui-budget-controls">
                <p className="space-subtitle">
                  {t("budget.configuredLimitSummary", { limit: loaded.maxActiveExecutions })}
                </p>
                <div className="space-actions space-mb-1" data-testid="budget-concurrency-presets">
                  <span className="space-muted">{t("m321.budgets.quickPresetsConcurrency")}</span>
                  {[5, 10, 25].map((preset) => (
                    <Button
                      key={preset}
                      className="control-button"
                      data-testid={`budget-preset-concurrency-${String(preset)}`}
                      isDisabled={readOnlySession || submitting}
                      onPress={() => {
                        setPoolText(String(preset));
                      }}
                    >
                      {String(preset)}
                    </Button>
                  ))}
                </div>
                <div className="space-inline-form">
                  <label className="space-field">
                    <span>
                      {t("ui.spaces.settings.BudgetSettings.nouveau_maximum_1_a_50_85c314")}
                    </span>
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
                      data-testid="budget-settings-input-item-l343"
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
                            execution_pool: buildExecutionPoolPatch(loaded, limit),
                          },
                        },
                      });
                    }}
                    data-testid="budget-settings-btn-enregistrer-la-capacite"
                  >
                    {t("ui.spaces.settings.BudgetSettings.enregistrer_la_capacite_e3396b")}{" "}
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
                      ? t("ui.spaces.settings.BudgetSettings.champ_requis_entier_compris__b24f9d")
                      : reserveIncompatible
                        ? t("budget.capacityReserveIncompatible", {
                            mode: loaded.controlReserveMode,
                            units: String(loaded.controlReservedUnits),
                            min: String(minCapacityForReserve),
                          })
                        : t("budget.capacityRangeError")}
                  </p>
                ) : (
                  <span id={capacityHelpId} className="sr-only">
                    {t(
                      "ui.spaces.settings.BudgetSettings.champ_requis_entier_compris__b24f9d",
                    )}{" "}
                  </span>
                )}
                {poolText !== null && !canSaveLimit ? null : readOnlySession ? (
                  <p className="space-subtitle">
                    {t(
                      "ui.spaces.settings.BudgetSettings.modification_desactivee_en_s_aec97d",
                    )}{" "}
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
                      <Button
                        className="control-button"
                        onPress={refresh}
                        data-testid="budget-settings-btn-actualiser-l-etat-du-service"
                      >
                        {t(
                          "ui.spaces.settings.BudgetSettings.actualiser_l_etat_du_service_c2a338",
                        )}{" "}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                <TechnicalDetails
                  title={t("topbar.technicalDetails")}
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
                    {
                      label: t("budget.controlReserveLabel"),
                      value:
                        loaded.controlReserveMode === "soft"
                          ? t("budget.controlReserveSoft", { units: loaded.controlReservedUnits })
                          : t("budget.controlReserveHard", { units: loaded.controlReservedUnits }),
                    },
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

      <section
        className="panel-card space-panel"
        aria-label={t("ui.spaces.settings.BudgetSettings.budget_global_e296df")}
      >
        <div className="panel-header">
          <div>
            <h3 className="panel-title">
              {t("ui.spaces.settings.BudgetSettings.budget_global_des_modeles_b74236")}
            </h3>
            <p className="space-subtitle">
              {t("ui.spaces.settings.BudgetSettings.fixez_le_plafond_de_depense__1c0b27")}{" "}
            </p>
          </div>
        </div>
        <div className="space-receipt-card space-mb-2" data-testid="active-budget-summary">
          {persistedBudgetMicros !== null ? (
            <div className="space-stack" data-testid="budget-current-limit">
              <p className="space-subtitle">
                <strong>
                  {t("ui.spaces.settings.BudgetSettings.plafond_actuel_enregistre_su_713f45")}{" "}
                  <span className="tabular-nums">{formatUsdMicros(persistedBudgetMicros)}</span>
                </strong>
                {persistedBudgetAccount &&
                (persistedBudgetAccount.spentMicros !== null ||
                  persistedBudgetAccount.reservedMicros !== null) ? (
                  <>
                    {" · "}
                    <span className="tabular-nums">
                      {t("ui.spaces.settings.BudgetSettings.depense_e64c1c")}{" "}
                      {formatUsdMicros(persistedBudgetAccount.spentMicros ?? 0)}
                    </span>
                    {" · "}
                    <span className="tabular-nums">
                      {t("ui.spaces.settings.BudgetSettings.reserve_d45b62")}{" "}
                      {formatUsdMicros(persistedBudgetAccount.reservedMicros ?? 0)}
                    </span>
                  </>
                ) : null}
              </p>
            </div>
          ) : sessionSavedBudgetMicros !== null ? (
            <p className="space-subtitle" data-testid="budget-current-limit">
              <strong>
                {t("ui.spaces.settings.BudgetSettings.plafond_actuel_enregistre_da_9529ee")}{" "}
                <span className="tabular-nums">{formatUsdMicros(sessionSavedBudgetMicros)}</span>
              </strong>{" "}
              {t("ui.spaces.settings.BudgetSettings.relecture_serveur_en_attente_d1c6df")}{" "}
            </p>
          ) : settingsRead.state === "error" ? (
            <p role="alert" className="space-subtitle" data-testid="budget-current-limit">
              {t("ui.spaces.settings.BudgetSettings.plafond_actuel_indisponible__9dcb15")}{" "}
            </p>
          ) : settingsRead.state === "loading" ? (
            <p role="status" className="space-subtitle" data-testid="budget-current-limit">
              {t("ui.spaces.settings.BudgetSettings.lecture_du_plafond_actuel_en_6343c1")}{" "}
            </p>
          ) : (
            <p className="space-subtitle" data-testid="budget-current-limit">
              {t("ui.spaces.settings.BudgetSettings.plafond_actuel_aucun_plafond_819615")}{" "}
            </p>
          )}
          {budgetMicros !== null ? (
            <p className="space-subtitle space-mt-1" data-testid="budget-preview-limit">
              <strong>
                {t("ui.spaces.settings.BudgetSettings.apercu_de_modification_739fd6")}{" "}
                <span className="tabular-nums">{formatUsdMicros(budgetMicros)}</span>
              </strong>{" "}
              {t("ui.spaces.settings.BudgetSettings.non_encore_enregistre_a121f2")}{" "}
            </p>
          ) : null}
          <div className="space-mt-1" data-testid="model-policy-versions-status">
            {policiesReadHasError ? (
              <div
                role="alert"
                className="space-error-box"
                data-testid="budget-settings-alert-item-l538"
              >
                <span>
                  {t("ui.spaces.settings.BudgetSettings.decompte_des_versions_de_pol_003e2a")}{" "}
                  {userPolicyVersionsCount !== null
                    ? t("budget.policyVersionsCount", { count: String(userPolicyVersionsCount) })
                    : t("budget.policyReadUnavailable")}
                  {projectSettingsReq !== null
                    ? ` · ${t("budget.policyProjectScope", {
                        detail:
                          projectPolicyVersionsCount !== null
                            ? t("budget.policyVersionsCount", {
                                count: String(projectPolicyVersionsCount),
                              })
                            : t("budget.policyReadFailed"),
                      })}`
                    : ""}
                  .
                </span>
                <Button
                  className="control-button"
                  onPress={refresh}
                  data-testid="budget-settings-btn-reessayer-la-lecture-des-pol"
                >
                  {t("ui.spaces.settings.BudgetSettings.reessayer_la_lecture_des_pol_2abd45")}{" "}
                </Button>
              </div>
            ) : policiesReadComplete ? (
              <TechnicalDetails
                title={t("topbar.technicalDetails")}
                entries={[
                  {
                    label: "Versions de politiques modèles lues",
                    value: `${String(totalModelPolicyCount)} (utilisateur : ${String(userPolicyVersionsCount)}${
                      projectSettingsReq !== null
                        ? `, projet : ${String(projectPolicyVersionsCount)}`
                        : ""
                    })`,
                    mono: false,
                  },
                ]}
              />
            ) : (
              <p
                role="status"
                className="space-muted"
                data-testid="budget-settings-alert-lecture-des-versions-de-poli"
              >
                {t("ui.spaces.settings.BudgetSettings.lecture_des_versions_de_poli_6f0ff3")}{" "}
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
            <div className="space-actions space-mb-1" data-testid="budget-usd-presets">
              <span className="space-muted">{t("m321.budgets.quickPresetsUsd")}</span>
              {[25, 100, 250].map((usd) => (
                <Button
                  key={usd}
                  className="control-button"
                  data-testid={`budget-preset-usd-${String(usd)}`}
                  isDisabled={readOnlySession || submitting}
                  onPress={() => {
                    setBudgetText(String(usd));
                  }}
                >
                  ${String(usd)}
                </Button>
              ))}
            </div>
            <div className="space-inline-form">
              <label className="space-field">
                <span>{t("ui.spaces.settings.BudgetSettings.nouveau_plafond_en_usd_01f281")}</span>
                <input
                  className="control-input"
                  inputMode="decimal"
                  placeholder={t("ui.spaces.settings.BudgetSettings.ex_10_00_9a8084")}
                  value={budgetText}
                  onChange={(event) => {
                    setBudgetText(event.currentTarget.value);
                  }}
                  data-testid="budget-settings-input-item-l613"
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
                data-testid="budget-settings-btn-enregistrer-le-budget"
              >
                {t("ui.spaces.settings.BudgetSettings.enregistrer_le_budget_6002b2")}{" "}
              </Button>
              {poolText !== null && budgetMicros !== null ? (
                <Button
                  className="control-button control-button-primary"
                  data-testid="budget-save-all"
                  isDisabled={
                    readOnlySession || submitting || !authorityReady || !settings || !canSaveLimit
                  }
                  onPress={() => {
                    if (
                      readOnlySession ||
                      submitting ||
                      !authorityReady ||
                      !settings ||
                      !canSaveLimit
                    ) {
                      return;
                    }
                    submittedBudgetMicrosRef.current = budgetMicros;
                    setPendingTarget("budget");
                    void command.submit("SetSettings", {
                      aggregateId: generation,
                      expectedRevision: settings.revision,
                      payload: {
                        scope_kind: "user",
                        scope_id: "default",
                        patch: {
                          confirm_retention_shortening: false,
                          execution_pool: buildExecutionPoolPatch(settings, limit),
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
                  {t("m321.budgets.saveAll")}
                </Button>
              ) : null}
            </div>
            {budgetText.trim() && budgetMicros === null ? (
              <p
                role="status"
                className="space-subtitle"
                data-testid="budget-settings-alert-saisissez-un-montant-positif"
              >
                {t("ui.spaces.settings.BudgetSettings.saisissez_un_montant_positif_9279d3")}{" "}
              </p>
            ) : readOnlySession ? (
              <p className="space-subtitle">
                {t("ui.spaces.settings.BudgetSettings.modification_desactivee_en_s_aec97d")}
              </p>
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
                  <Button
                    className="control-button"
                    onPress={refresh}
                    data-testid="budget-settings-btn-actualiser-l-etat-du-service-2"
                  >
                    {t(
                      "ui.spaces.settings.BudgetSettings.actualiser_l_etat_du_service_c2a338",
                    )}{" "}
                  </Button>
                ) : null}
              </div>
            ) : !settings ? (
              <div
                role="status"
                className="space-subtitle space-mt-1"
                data-testid="budget-settings-alert-reessayer-la-lecture"
              >
                <span>
                  {settingsRead.state === "error"
                    ? t("ui.spaces.settings.BudgetSettings.lecture_des_reglages_requise_d56efe")
                    : t("ui.spaces.settings.BudgetSettings.lecture_des_reglages_en_cour_01644c")}
                </span>
                {settingsRead.state === "error" ? (
                  <Button
                    className="control-button"
                    onPress={refresh}
                    data-testid="budget-settings-btn-reessayer-la-lecture"
                  >
                    {t("ui.components.ProviderProfilesPanel.reessayer_la_lecture_709fcc")}{" "}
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
                {t("ui.spaces.settings.BudgetSettings.impossible_de_charger_les_pr_4e556e")}{" "}
              </span>
              <Button
                className="control-button"
                onPress={() => {
                  setProfilesAttempt((n) => n + 1);
                }}
                data-testid="budget-settings-btn-reessayer-les-profils"
              >
                {t("ui.spaces.settings.BudgetSettings.reessayer_les_profils_7769ca")}{" "}
              </Button>
            </div>
          ) : (
            <p role="status" className="space-muted" data-testid="budget-profiles-loading">
              {t("ui.spaces.settings.BudgetSettings.chargement_des_profils_fourn_2e237e")}{" "}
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
