// SPDX-License-Identifier: Apache-2.0
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { NavigationTargetContext } from "../ipc/navigationTarget";
import {
  fetchDynamicModels,
  formatContextWindow,
  formatDynamicCapabilityLabel,
  formatSyncTimestamp,
  isEnterprisePolicyLocked,
  isK8sManagedWorkspace,
  resolveAiGuardProvidersUrl,
  type DynamicModelCatalogResponse,
  type DynamicModelEntry,
} from "../ipc/enterpriseCatalog";
import { isWorkspaceScopedMultiTenant, useRuntimeContext } from "../ipc/runtimeContext";
import { Button } from "react-aria-components";
import {
  PROFILE_LABEL_HEADER,
  currentProviderInventory,
  isProfileDetailQualified,
  profileDetail,
  profileDisplayName,
  profilePage,
  providerLabel,
  sanitizeProfileLabelHeader,
  tlsBadgeLabel,
  transportProbeMandates,
  type InventoryModel,
  type ProviderDataLocality,
  type ProviderPlacementClass,
  type ProviderProfileRow,
  type TransportProbePhase,
} from "../ipc/providerProfileViews";
import type { GuiCommandInput, GuiQueryInput, TransportAdapter } from "../ipc/types";
import { type Reading, useIpcRead } from "../ipc/useIpcRead";
import { newUuid } from "../ipc/uuid";
import {
  asOptionalRecord,
  asRecord,
  InlineConfirmDialog,
  readOptionalNumber,
  readOptionalString,
  readUrlSearchParam,
  syncUrlSearchParams,
  useProjectDirectory,
  useSpaceCommand,
  useUrlSearchParamSync,
  CommandFeedbackBox,
} from "../spaces/shared";
import { isOrchestrationCommandLocked } from "../spaces/useOrchestrationCommand";
import { decodeDaemonMeta } from "../spaces/settings/settingsReads";
import { CloudProviderProfileForm } from "./CloudProviderProfileForm";
import { LocalProviderProfileForm, clearLocalProviderDraft } from "./LocalProviderProfileForm";
import { SmartField } from "./SmartField";
import { ProviderProbeOutcome } from "./ProviderProbeOutcome";
import { ModelCostComparisonChart } from "./charts/ModelCostComparisonChart";
import { ProviderFleetChart } from "./charts/ProviderFleetChart";
import { ActionOverflowMenu, type ActionOverflowMenuItem } from "./ui/ActionOverflowMenu";
import { EmptyState } from "./ui/EmptyState";
import { HumanTime } from "./ui/HumanTime";
import { PlacementBadge, TlsSecurityBadge } from "./ui/PlacementBadge";
import { StructuredDetailModal } from "./ui/StructuredDetailModal";
import { TechnicalDetails } from "./ui/TechnicalDetails";
import {
  ProviderSetupWizard,
  type ProviderWizardInitialDraft,
} from "./wizards/ProviderSetupWizard";
import { DEFAULT_PROVIDER_LIMITS } from "./profileCreation";
import { findPresetByIdOrKind } from "./ui/modelCatalog";
import {
  AlertCircle,
  Cloud,
  CopyPlus,
  Cpu,
  ExternalLink,
  FileText,
  HardDrive,
  Info,
  PlusCircle,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import "./providerProfilesV2.css";
import { t, useI18n, createLocalizedMap } from "../i18n";

const PHASE_LABELS = createLocalizedMap([
  ["validate_config", "ui.components.ProviderProfilesPanel.configuration_754164"],
  ["connect", "ui.components.ProviderProfilesPanel.connexion_a33c58"],
  ["inventory", "ui.components.ProviderProfilesPanel.inventaire_10ad1a"],
  ["generation_probe", "ui.components.ProviderProfilesPanel.generation_27d4d5"],
]);

function qualificationLabel(value: string) {
  if (value === "required") return "Qualification requise";
  if (value === "qualified" || value === "ready")
    return t("ui.components.ProviderProfilesPanel.pret_c5e3c2");
  return t("ui.components.ProviderProfilesPanel.qualification_non_renseignee_7b0db5");
}

function providerCaption(
  provider: string,
  locality: ProviderDataLocality | null,
  placement?: ProviderPlacementClass | null,
) {
  const name = providerLabel(provider);
  if (placement === "self_hosted_private")
    return name + t("ui.components.ProviderProfilesPanel.auto_heberge_prive_efeb78");
  if (locality === "local_only")
    return name + t("ui.components.ProviderProfilesPanel.local_uniquement_518250");
  if (locality === "approved_remote")
    return name + t("ui.components.ProviderProfilesPanel.distant_autorise_cloud_possi_ec6e0a");
  return name + t("ui.components.ProviderProfilesPanel.localite_non_renseignee_816ced");
}

const OUTCOME_LABELS = createLocalizedMap([
  ["complete", "ui.components.ProviderProfilesPanel.generation_terminee_33eeeb"],
  ["refusal", "ui.components.ProviderProfilesPanel.generation_refusee_8d96f6"],
  ["truncated", "ui.components.ProviderProfilesPanel.generation_tronquee_698b00"],
  ["invalid_contract", "ui.components.ProviderProfilesPanel.sortie_incompatible_avec_le__e5898d"],
  ["connected", "ui.components.ProviderProfilesPanel.connexion_observee_714d83"],
  ["inventory_observed", "ui.components.ProviderProfilesPanel.inventaire_observe_a59682"],
  ["validated", "ui.components.ProviderProfilesPanel.configuration_validee_683b01"],
  ["generation_observed", "ui.components.ProviderProfilesPanel.generation_observee_64563c"],
  ["succeeded", "ui.components.ProviderProfilesPanel.reussie_14860f"],
  ["refused", "ui.components.ProviderProfilesPanel.refusee_ce45da"],
  ["pending", "ui.components.ProviderProfilesPanel.en_attente_523115"],
  ["unknown", "ui.components.ProviderProfilesPanel.inconnue_ca7b3b"],
  ["failed", "ui.components.ProviderProfilesPanel.echouee_bf14ba"],
]);

function observationLabel(phase: string, status: string) {
  return (
    OUTCOME_LABELS.get(status) ??
    (PHASE_LABELS.get(phase) ?? "Sonde") +
      t("ui.components.ProviderProfilesPanel.resultat_enregistre_a1e67f")
  );
}

const MODELS_PER_PAGE = 25;

function InventoryModels({ models }: { models: InventoryModel[] }) {
  useI18n();
  const [page, setPage] = useState(0);
  if (models.length === 0) {
    return (
      <p className="provider-inventory">
        {t("ui.components.ProviderProfilesPanel.aucun_modele_dans_cet_invent_7c7416")}
      </p>
    );
  }

  const start = page * MODELS_PER_PAGE;
  const pageCount = Math.ceil(models.length / MODELS_PER_PAGE);
  return (
    <div className="provider-inventory">
      {pageCount > 1 ? (
        <div className="provider-inventory-pages">
          <Button
            className="control-button"
            isDisabled={page === 0}
            onPress={() => {
              setPage(page - 1);
            }}
            data-testid="provider-profiles-btn-modeles-precedents"
          >
            {t("ui.components.ProviderProfilesPanel.modeles_precedents_033a99")}{" "}
          </Button>
          <Button
            className="control-button"
            isDisabled={page + 1 === pageCount}
            onPress={() => {
              setPage(page + 1);
            }}
            data-testid="provider-profiles-btn-modeles-suivants"
          >
            {t("ui.components.ProviderProfilesPanel.modeles_suivants_03af36")}{" "}
          </Button>
          <span role="status" data-testid="provider-profiles-alert-page-sur">
            {t("ui.components.ProviderProfilesPanel.page_fb0627")} {page + 1} sur {pageCount}
          </span>
        </div>
      ) : null}
      <ul aria-label={t("ui.components.ProviderProfilesPanel.modeles_observes_f9ed3e")}>
        {models
          .slice(start, start + MODELS_PER_PAGE)
          .map(({ name, format, quantization }, index) => (
            <li key={start + index}>
              <span>
                {name.trim() === ""
                  ? t("ui.components.ProviderProfilesPanel.nom_non_renseigne_f11dc4")
                  : name}
              </span>
              {format !== null || quantization !== null ? (
                <small className="provider-model-details">
                  {format === null ? null : (
                    <span>
                      {t("ui.components.ProviderProfilesPanel.format_041a5d")} {format}
                    </span>
                  )}
                  {quantization === null ? null : <span>Quantification {quantization}</span>}
                </small>
              ) : null}
            </li>
          ))}
      </ul>
    </div>
  );
}

type ProfileDetail = ReturnType<typeof profileDetail>;
type ProbePhase = "validate_config" | TransportProbePhase;
const OBSERVED_STATUS: Record<ProbePhase, string> = {
  validate_config: "validated",
  connect: "connected",
  inventory: "inventory_observed",
  generation_probe: "generation_observed",
};
type ProbeState =
  | { state: "submitting" | "refused" }
  | { state: "retryable"; command: GuiCommandInput }
  | { state: "observing"; probeId: string; resultRef: string | null };

const consumedWizardRequests = new WeakMap<TransportAdapter, number>();

function consumeWizardOpenRequest(
  transport: TransportAdapter,
  openWizardRequest: number | undefined,
): boolean {
  if (openWizardRequest === undefined || openWizardRequest <= 0) return false;
  const previous = consumedWizardRequests.get(transport) ?? 0;
  if (openWizardRequest <= previous) return false;
  consumedWizardRequests.set(transport, openWizardRequest);
  return true;
}

function useProfileProbe(
  transport: TransportAdapter,
  phase: ProbePhase,
  read: Reading<ProfileDetail>,
  refresh: () => void,
) {
  const [probe, setProbe] = useState<ProbeState | null>(null);
  const submitting = useRef(false);
  const observed =
    probe?.state === "observing" &&
    read.state === "ready" &&
    read.data.observations.some(
      (item) =>
        item.id === probe.probeId &&
        item.phase === phase &&
        item.status === OBSERVED_STATUS[phase] &&
        (probe.resultRef === null || item.resultRef === probe.resultRef),
    );
  const terminalFailureOutcome =
    probe?.state === "observing" &&
    !observed &&
    read.state === "ready" &&
    read.data.latestProbeOutcome?.probeId === probe.probeId &&
    read.data.latestProbeOutcome.phase === phase &&
    (read.data.latestProbeOutcome.outcome === "failed" ||
      read.data.latestProbeOutcome.outcome === "refused")
      ? read.data.latestProbeOutcome
      : null;
  const terminalUnknownOutcome =
    probe?.state === "observing" &&
    !observed &&
    read.state === "ready" &&
    read.data.latestProbeOutcome?.probeId === probe.probeId &&
    read.data.latestProbeOutcome.phase === phase &&
    read.data.latestProbeOutcome.outcome === "unknown"
      ? read.data.latestProbeOutcome
      : null;
  const needsRead = probe?.state === "observing" && !observed && terminalFailureOutcome === null;
  const checking = probe?.state === "submitting" || (needsRead && read.state === "loading");

  function observe(probeId: string, resultRef: string | null) {
    setProbe({ state: "observing", probeId, resultRef });
    refresh();
  }

  async function run(create: (profile: ProfileDetail) => GuiCommandInput | null) {
    if (checking || submitting.current) return;
    if (needsRead) {
      refresh();
      return;
    }
    if (read.state !== "ready") return;
    const command = probe?.state === "retryable" ? probe.command : create(read.data);
    if (command === null) return;

    submitting.current = true;
    setProbe({ state: "submitting" });
    try {
      const receipt = await transport.submitCommand("TestProviderProfile", command);
      const matches =
        receipt.command_id === command.command_id && receipt.aggregate_id === command.aggregate_id;
      if (matches && (receipt.state === "blocked" || receipt.state === "rejected")) {
        setProbe({ state: "refused" });
      } else {
        observe(
          command.aggregate_id,
          matches && (phase !== "validate_config" || receipt.state === "completed")
            ? (receipt.result_ref ?? null)
            : null,
        );
      }
    } catch (error) {
      const retryClass =
        typeof error === "object" && error !== null && "retry_class" in error
          ? error.retry_class
          : null;
      if (retryClass === "after_backoff") {
        setProbe({ state: "retryable", command });
      } else if (retryClass === "never") {
        setProbe({ state: "refused" });
      } else {
        observe(command.aggregate_id, null);
      }
    } finally {
      submitting.current = false;
    }
  }
  return {
    state: probe?.state,
    needsRead,
    checking,
    observed,
    terminalFailureOutcome,
    terminalUnknownOutcome,
    run,
  };
}

function profileProbeCommand(
  scope: string | null,
  profile: ProfileDetail,
  options: {
    phase: ProbePhase;
    mandateRef: string;
    timeoutMs: number;
    locality: "local_only" | "approved_remote";
    maxCalls?: number;
    maxOutputTokens?: number;
    maxCostUsdMicros?: number;
  },
): GuiCommandInput {
  const isGeneration = options.phase === "generation_probe";
  return {
    project_id: scope,
    aggregate_id: newUuid(),
    command_id: newUuid(),
    expected_revision: 0,
    payload: {
      profile_id: profile.id,
      profile_version: profile.version,
      phase: options.phase,
      capability_set: [],
      limits: {
        timeout_ms: options.timeoutMs,
        max_calls: isGeneration ? Math.min(Math.max(options.maxCalls ?? 1, 1), 3) : 0,
        max_output_tokens: isGeneration
          ? Math.min(Math.max(options.maxOutputTokens ?? 64, 1), 512)
          : 0,
        max_cost_usd_micros: isGeneration
          ? Math.min(Math.max(options.maxCostUsdMicros ?? 0, 0), 100_000)
          : 0,
      },
      locality: options.locality,
      mandate_ref: options.mandateRef,
    },
  };
}

const TRANSPORT_PROBE_LABELS: Record<
  TransportProbePhase,
  {
    mandate: string;
    start: string;
    resume: string;
    readResult: string;
    pending: string;
    unconfirmed: string;
    refused: string;
    missing: string;
    observed: string;
  }
> = {
  connect: {
    mandate: "de connexion",
    get start() {
      return t("ui.components.ProviderProfilesPanel.tester_la_connexion_541b74");
    },
    get resume() {
      return t("ui.components.ProviderProfilesPanel.reprendre_le_test_de_connexi_6ca0b6");
    },
    get readResult() {
      return t("ui.components.ProviderProfilesPanel.relire_le_resultat_du_test_d_71ebb1");
    },
    pending: "Test de connexion en cours…",
    get unconfirmed() {
      return t("ui.components.ProviderProfilesPanel.demande_de_connexion_non_con_92d616");
    },
    get refused() {
      return t("ui.components.ProviderProfilesPanel.connexion_refusee_d34297");
    },
    get missing() {
      return t("ui.components.ProviderProfilesPanel.resultat_de_ce_test_de_conne_fe892b");
    },
    get observed() {
      return t("ui.components.ProviderProfilesPanel.connexion_enregistree_e91ebe");
    },
  },
  inventory: {
    get mandate() {
      return t("ui.components.ProviderProfilesPanel.d_inventaire_8ff934");
    },
    get start() {
      return t("ui.components.ProviderProfilesPanel.lancer_l_inventaire_aec232");
    },
    get resume() {
      return t("ui.components.ProviderProfilesPanel.reprendre_l_inventaire_00de44");
    },
    get readResult() {
      return t("ui.components.ProviderProfilesPanel.relire_le_resultat_de_l_inve_6bb4ec");
    },
    get pending() {
      return t("ui.components.ProviderProfilesPanel.demande_d_inventaire_en_cour_635f87");
    },
    get unconfirmed() {
      return t("ui.components.ProviderProfilesPanel.demande_d_inventaire_non_con_ef7812");
    },
    get refused() {
      return t("ui.components.ProviderProfilesPanel.inventaire_refuse_775254");
    },
    get missing() {
      return t("ui.components.ProviderProfilesPanel.resultat_de_cet_inventaire_i_cb35c7");
    },
    get observed() {
      return t("ui.components.ProviderProfilesPanel.inventaire_enregistre_50b170");
    },
  },
  generation_probe: {
    get mandate() {
      return t("ui.components.ProviderProfilesPanel.de_generation_181da9");
    },
    get start() {
      return t("ui.components.ProviderProfilesPanel.lancer_la_sonde_de_generatio_2b6c61");
    },
    get resume() {
      return t("ui.components.ProviderProfilesPanel.reprendre_la_sonde_de_genera_b11b57");
    },
    get readResult() {
      return t("ui.components.ProviderProfilesPanel.relire_le_resultat_de_la_son_9c8592");
    },
    get pending() {
      return t("ui.components.ProviderProfilesPanel.sonde_de_generation_en_cours_7ead4b");
    },
    get unconfirmed() {
      return t("ui.components.ProviderProfilesPanel.demande_de_sonde_de_generati_6e9946");
    },
    get refused() {
      return t("ui.components.ProviderProfilesPanel.sonde_de_generation_refusee_a9bc58");
    },
    get missing() {
      return t("ui.components.ProviderProfilesPanel.resultat_de_cette_sonde_de_g_6f6859");
    },
    get observed() {
      return t("ui.components.ProviderProfilesPanel.generation_observee_et_enreg_6f6525");
    },
  },
};

function TransportProbeControls({
  phase,
  scope,
  transport,
  read,
  refresh,
  readOnly = false,
  suspended = false,
}: {
  phase: TransportProbePhase;
  scope: string | null;
  transport: TransportAdapter;
  read: Reading<ProfileDetail>;
  refresh: () => void;
  readOnly?: boolean;
  suspended?: boolean;
}) {
  useI18n();
  const runtime = useRuntimeContext();
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const [attempt, setAttempt] = useState(0);
  const [reference, setReference] = useState("");
  const [granting, setGranting] = useState(false);
  const [grantStatus, setGrantStatus] = useState<
    | { readonly kind: "idle" }
    | {
        readonly kind: "pending_verification";
        readonly receiptId: string;
        readonly receiptState: "accepted" | "completed";
      }
    | { readonly kind: "refused"; readonly message: string }
    | { readonly kind: "error"; readonly message: string }
  >({ kind: "idle" });
  const labels = TRANSPORT_PROBE_LABELS[phase];
  const opened = attempt > 0;
  const request = useMemo<GuiQueryInput>(() => ({ project_id: scope, payload: {} }), [scope]);
  const decodeMandates = useCallback(
    (value: unknown) => transportProbeMandates(value, phase),
    [phase],
  );
  const mandates = useIpcRead(
    transport,
    "ReadPolicySummary",
    opened && !workspaceScoped ? request : null,
    decodeMandates,
    attempt,
  );
  const probe = useProfileProbe(transport, phase, read, refresh);
  const profile = read.state === "ready" ? read.data : null;
  const available =
    !workspaceScoped && mandates.state === "ready" && profile !== null
      ? mandates.data.filter(
          (mandate) =>
            mandate.scopeKind === (scope === null ? "global" : "project") &&
            mandate.scopeId === (scope ?? "global") &&
            mandate.profileId === profile.id &&
            mandate.profileVersion === profile.version &&
            mandate.configurationDigest === profile.configurationDigest,
        )
      : [];
  const selected = available.find((mandate) => mandate.reference === reference);
  const canRetry = probe.state === "retryable";
  const actionBlocked = readOnly || suspended || workspaceScoped;
  const grantFeedback = (() => {
    if (grantStatus.kind === "idle") return null;
    if (grantStatus.kind === "refused" || grantStatus.kind === "error") {
      return grantStatus.message;
    }
    if (mandates.state === "loading") {
      return t("ui.components.ProviderProfilesPanel.demande_d_autorisation_enreg_69274f");
    }
    if (mandates.state === "error") {
      return t("ui.components.ProviderProfilesPanel.demande_enregistree_mais_la__12307c");
    }
    const confirmed =
      available.some((mandate) => mandate.reference === grantStatus.receiptId) ||
      selected !== undefined;
    if (confirmed) {
      return t("ui.components.ProviderProfilesPanel.mandat_temporaire_confirme_e_f7262d");
    }
    return grantStatus.receiptState === "accepted"
      ? t("ui.components.ProviderProfilesPanel.demande_d_autorisation_accep_5120b4")
      : t("ui.components.ProviderProfilesPanel.demande_enregistree_mais_auc_9da61b");
  })();

  async function issueShortMandate() {
    if (actionBlocked || granting || !profile) return;
    setGranting(true);
    setGrantStatus({ kind: "idle" });
    try {
      const [statusRes, policyRes] = await Promise.all([
        transport.executeQuery("GetDaemonStatus", { project_id: null, payload: {} }),
        transport.executeQuery("ReadPolicySummary", { project_id: scope, payload: {} }),
      ]);
      const statusRec = asRecord(statusRes.result);
      const ownerUid = readOptionalNumber(statusRec, "owner_uid");
      const actorId = readOptionalString(statusRec, "actor_id");
      const principal = actorId ?? (ownerUid !== null ? `uid:${String(ownerUid)}` : null);
      const authorityGeneration = readOptionalString(statusRec, "authority_generation");
      if (!principal || !authorityGeneration) {
        setGrantStatus({
          kind: "error",
          message: t("ui.components.ProviderProfilesPanel.impossible_d_identifier_la_s_05c0ac"),
        });
        return;
      }
      const policyRec = asRecord(policyRes.result);
      const globalPolicy = asOptionalRecord(policyRec.global_policy);
      const projectPolicy = asOptionalRecord(policyRec.project_policy);
      const effectiveIsolation =
        readOptionalString(policyRec, "effective_isolation_mode") === "strict"
          ? "strict"
          : "standard";
      const locality: "local_only" | "approved_remote" =
        profile.dataLocality === "approved_remote" ? "approved_remote" : "local_only";
      const receipt = await transport.submitCommand("SetPolicy", {
        project_id: scope,
        aggregate_id: scope ?? authorityGeneration,
        command_id: newUuid(),
        expected_revision:
          scope === null
            ? (readOptionalNumber(globalPolicy ?? {}, "revision") ?? 0)
            : (readOptionalNumber(projectPolicy ?? {}, "revision") ?? 0),
        payload: {
          scope_kind: scope === null ? "global" : "project",
          scope_id: scope ?? "global",
          isolation_mode: effectiveIsolation,
          policy_version: `probe-${phase}-${String(Date.now())}`,
          reason: `Autorisation temporaire de test ${labels.mandate} pour cette version`,
          provider_probe_mandate: {
            kind: "issue",
            principal_id: principal,
            profile_id: profile.id,
            profile_version: profile.version,
            phase,
            locality,
            capability_set: [],
            limits: {
              timeout_ms: phase === "generation_probe" ? 15_000 : 5_000,
              max_calls: phase === "generation_probe" ? 1 : 0,
              max_output_tokens: phase === "generation_probe" ? 64 : 0,
              max_cost_usd_micros: 0,
            },
            expires_at_ms: Date.now() + 300_000,
          },
        },
      });
      if (receipt.state === "blocked" || receipt.state === "rejected") {
        setGrantStatus({
          kind: "refused",
          message: t("ui.components.ProviderProfilesPanel.l_emission_du_mandat_a_ete_r_dc4ed4"),
        });
        return;
      }
      setReference(receipt.receipt_id);
      setGrantStatus({
        kind: "pending_verification",
        receiptId: receipt.receipt_id,
        receiptState: receipt.state,
      });
      setAttempt((value) => value + 1);
    } catch {
      setGrantStatus({
        kind: "error",
        message: t("ui.components.ProviderProfilesPanel.impossible_d_accorder_ce_man_8be733"),
      });
    } finally {
      setGranting(false);
    }
  }

  return (
    <div className="provider-validation">
      <Button
        className="control-button"
        isDisabled={
          actionBlocked ||
          profile?.configurationDigest == null ||
          probe.checking ||
          probe.needsRead ||
          canRetry
        }
        isPending={opened && !workspaceScoped && mandates.state === "loading"}
        onPress={() => {
          setReference("");
          setGrantStatus({ kind: "idle" });
          setAttempt((value) => value + 1);
        }}
        data-testid="provider-profiles-btn-actualiser-les-mandats"
      >
        {opened
          ? t("ui.components.ProviderProfilesPanel.actualiser_les_mandats_c5ed6f")
          : t("ui.components.ProviderProfilesPanel.choisir_un_mandat_47886e")}{" "}
        {labels.mandate}
      </Button>
      {opened && !workspaceScoped && mandates.state === "loading" ? (
        <p role="status" data-testid="provider-profiles-alert-lecture-des-mandats">
          {t("ui.components.ProviderProfilesPanel.lecture_des_mandats_477cfd")}
        </p>
      ) : null}
      {opened && !workspaceScoped && mandates.state === "error" ? (
        <p role="alert" data-testid="provider-profiles-alert-impossible-de-lire-les-manda">
          {t("ui.components.ProviderProfilesPanel.impossible_de_lire_les_manda_c9ead5")}{" "}
          {labels.mandate}.
        </p>
      ) : null}
      {mandates.state === "ready" && profile && available.length === 0 ? (
        <div className="space-stack">
          <p className="space-muted">
            {actionBlocked
              ? t("ui.components.ProviderProfilesPanel.aucun_mandat_p0_disponible_p_e3734e", {
                  p0: labels.mandate,
                })
              : t("ui.components.ProviderProfilesPanel.aucun_mandat_p0_actif_pour_c_0ce185", {
                  p0: labels.mandate,
                })}
          </p>
          {!actionBlocked ? (
            <Button
              className="control-button"
              isPending={granting}
              isDisabled={granting}
              onPress={() => {
                void issueShortMandate();
              }}
              data-testid="provider-profiles-btn-item-l685"
            >
              {granting ? "Autorisation en cours…" : `Accorder un mandat ${labels.mandate}`}
            </Button>
          ) : null}
        </div>
      ) : null}
      {grantFeedback ? (
        <p role="status" data-testid="provider-profiles-alert-item-l698">
          {grantFeedback}
        </p>
      ) : null}
      {opened && mandates.state === "ready" ? (
        <SmartField
          className="provider-mandate-choice"
          label={`Mandat ${labels.mandate}`}
          value={selected?.reference ?? ""}
          options={available.map((mandate) => ({
            value: mandate.reference,
            label: mandate.principal,
            description:
              mandate.locality === "local_only"
                ? "Connexion locale"
                : "Connexion distante autorisée",
            keywords: [mandate.reference],
          }))}
          disabled={
            actionBlocked || available.length === 0 || probe.checking || probe.needsRead || canRetry
          }
          onValueChange={setReference}
          testId="provider-profiles-field-mandat-labels-mandate"
        />
      ) : null}
      {opened ? (
        <Button
          className="control-button"
          isDisabled={
            actionBlocked ||
            (!probe.needsRead && !canRetry && selected === undefined && !probe.checking)
          }
          isPending={probe.checking}
          onPress={() => {
            void probe.run((detail) =>
              selected === undefined
                ? null
                : profileProbeCommand(scope, detail, {
                    phase,
                    mandateRef: selected.reference,
                    timeoutMs: Math.min(selected.timeoutMs, 60_000),
                    locality: selected.locality,
                    maxCalls: selected.maxCalls,
                    maxOutputTokens: selected.maxOutputTokens,
                    maxCostUsdMicros: selected.maxCostUsdMicros,
                  }),
            );
          }}
          data-testid="provider-profiles-btn-item-l720"
        >
          {probe.needsRead ? labels.readResult : canRetry ? labels.resume : labels.start}
        </Button>
      ) : null}
      {probe.state === "submitting" ? (
        <p role="status" data-testid="provider-profiles-alert-item-l746">
          {labels.pending}
        </p>
      ) : null}
      {canRetry ? (
        <p role="alert" data-testid="provider-profiles-alert-item-l747">
          {labels.unconfirmed}
        </p>
      ) : null}
      {probe.state === "refused" || probe.terminalFailureOutcome?.outcome === "refused" ? (
        <p role="alert" data-testid="provider-profiles-alert-item-l749">
          {labels.refused}
        </p>
      ) : null}
      {probe.terminalFailureOutcome?.outcome === "failed" ? (
        <p role="alert" data-testid="provider-profiles-alert-sonde-terminee-en-echec-cons">
          {t("ui.components.ProviderProfilesPanel.sonde_terminee_en_echec_cons_e06d58")}
        </p>
      ) : null}
      {probe.terminalUnknownOutcome ? (
        <p role="alert" data-testid="provider-profiles-alert-resultat-de-cette-sonde-inco">
          {t("ui.components.ProviderProfilesPanel.resultat_de_cette_sonde_inco_5f7260")}
        </p>
      ) : null}
      {probe.needsRead && !probe.checking && !probe.terminalUnknownOutcome ? (
        <p role="alert" data-testid="provider-profiles-alert-item-l762">
          {labels.missing}
        </p>
      ) : null}
      {probe.observed ? (
        <p role="status" data-testid="provider-profiles-alert-item-l764">
          {labels.observed}
        </p>
      ) : null}
    </div>
  );
}

function SelectedProfile({
  profile,
  scope,
  transport,
  read,
  refresh,
  readOnly = false,
}: {
  profile: ProviderProfileRow;
  scope: string | null;
  transport: TransportAdapter;
  read: Reading<ProfileDetail>;
  refresh: () => void;
  readOnly?: boolean;
}) {
  useI18n();
  const isSuspended =
    profile.subjectStatus === "suspended" ||
    (read.state === "ready" && read.data.subjectStatus === "suspended");
  const isRevoked =
    profile.subjectStatus === "revoked" ||
    (read.state === "ready" && read.data.subjectStatus === "revoked");
  const statusBlocked = isSuspended || isRevoked;
  const verification = useProfileProbe(transport, "validate_config", read, refresh);
  const { needsRead, checking, observed } = verification;
  const effectiveQualified = read.state === "ready" && isProfileDetailQualified(read.data);
  const effectiveQualification =
    read.state === "ready"
      ? effectiveQualified && read.data.qualification === "required"
        ? "qualified"
        : read.data.qualification
      : profile.qualification;

  const actionLabel = needsRead
    ? t("ui.components.ProviderProfilesPanel.relire_le_resultat_b74536")
    : verification.state === "retryable"
      ? t("ui.components.ProviderProfilesPanel.reprendre_la_verification_b7efe3")
      : t("ui.components.ProviderProfilesPanel.verifier_la_configuration_aa6795");

  return (
    <section className="provider-detail" aria-labelledby="provider-detail-title">
      <h3 id="provider-detail-title">{profile.model}</h3>
      {isRevoked ? (
        <p
          className="space-warning-box"
          role="status"
          data-testid="selected-profile-revoked-notice"
        >
          {t("ui.components.ProviderProfilesPanel.ce_profil_a_ete_retire_la_fi_b2f58e")}{" "}
        </p>
      ) : null}
      {isSuspended && !isRevoked ? (
        <p
          className="space-warning-box"
          role="status"
          data-testid="provider-profiles-alert-ce-profil-est-suspendu-les-t"
        >
          {t("ui.components.ProviderProfilesPanel.ce_profil_est_suspendu_les_t_8cebad")}{" "}
        </p>
      ) : null}
      {readOnly ? (
        <p
          className="space-muted"
          role="status"
          data-testid="provider-profiles-alert-session-en-lecture-seule-con"
        >
          {t("ui.components.ProviderProfilesPanel.session_en_lecture_seule_con_79bfb0")}{" "}
        </p>
      ) : null}
      {read.state === "loading" ? (
        <p role="status" data-testid="provider-profiles-alert-lecture-du-detail">
          {t("ui.components.ProviderProfilesPanel.lecture_du_detail_805c82")}
        </p>
      ) : null}
      {read.state === "error" && !needsRead ? (
        <p role="alert" data-testid="provider-profiles-alert-impossible-de-lire-cette-ver">
          {t("ui.components.ProviderProfilesPanel.impossible_de_lire_cette_ver_100fe4")}
        </p>
      ) : null}
      {read.state === "ready" ? (
        <div className="provider-readiness">
          <span>
            {providerCaption(
              profile.provider,
              read.data.dataLocality,
              read.data.placementClass ?? profile.placementClass,
            )}
          </span>
          <span className="provider-badges">
            {isRevoked ? (
              <span className="badge badge-danger" data-testid="provider-profiles-badge-retire">
                {t("ui.components.InspectorPanel.retire_37523b")}
              </span>
            ) : null}
            {isSuspended && !isRevoked ? (
              <span
                className="badge badge-attention"
                data-testid="provider-profiles-badge-suspendu"
              >
                Suspendu
              </span>
            ) : null}
            <PlacementBadge
              placementClass={read.data.placementClass ?? profile.placementClass}
              dataLocality={read.data.dataLocality}
              testId="provider-profiles-placement-item-l856"
            />
            <TlsSecurityBadge tls={read.data.tls ?? profile.tls} />
            <span className="provider-qualification" data-qualified={effectiveQualified}>
              {qualificationLabel(effectiveQualification)}
            </span>
          </span>
        </div>
      ) : null}
      <div className="provider-validation">
        <Button
          className="control-button"
          isDisabled={readOnly || statusBlocked || (!needsRead && read.state !== "ready")}
          isPending={checking}
          onPress={() => {
            void verification.run((detail) =>
              profileProbeCommand(scope, detail, {
                phase: "validate_config",
                mandateRef: detail.configurationReceiptId,
                timeoutMs: 1000,
                locality: "local_only",
              }),
            );
          }}
          data-testid="provider-profiles-btn-item-l868"
        >
          {actionLabel}
        </Button>
        {verification.state === "submitting" ? (
          <p role="status" data-testid="provider-profiles-alert-verifying">
            {t("auth.verifying")}
          </p>
        ) : null}
        {verification.state === "retryable" ? (
          <p role="alert" data-testid="provider-profiles-alert-verification-non-confirmee">
            {t("ui.components.ProviderProfilesPanel.verification_non_confirmee_ee41fe")}
          </p>
        ) : null}
        {verification.state === "refused" ||
        verification.terminalFailureOutcome?.outcome === "refused" ? (
          <p role="alert" data-testid="provider-profiles-alert-verification-refusee">
            {t("ui.components.ProviderProfilesPanel.verification_refusee_5827eb")}
          </p>
        ) : null}
        {verification.terminalFailureOutcome?.outcome === "failed" ? (
          <p role="alert" data-testid="provider-profiles-alert-verification-terminee-en-ech">
            {t("ui.components.ProviderProfilesPanel.verification_terminee_en_ech_3410df")}
          </p>
        ) : null}
        {needsRead && !checking ? (
          <p role="alert" data-testid="provider-profiles-alert-resultat-de-cette-verificati">
            {t("ui.components.ProviderProfilesPanel.resultat_de_cette_verificati_44f79e")}
          </p>
        ) : null}
        {observed ? (
          <p role="status" data-testid="provider-profiles-alert-verification-enregistree">
            {t("ui.components.ProviderProfilesPanel.verification_enregistree_c54f02")}
          </p>
        ) : null}
      </div>
      <TransportProbeControls
        phase="connect"
        scope={scope}
        transport={transport}
        read={read}
        refresh={refresh}
        readOnly={readOnly}
        suspended={statusBlocked}
      />
      <TransportProbeControls
        phase="inventory"
        scope={scope}
        transport={transport}
        read={read}
        refresh={refresh}
        readOnly={readOnly}
        suspended={statusBlocked}
      />
      <TransportProbeControls
        phase="generation_probe"
        scope={scope}
        transport={transport}
        read={read}
        refresh={refresh}
        readOnly={readOnly}
        suspended={statusBlocked}
      />
      {read.state === "ready" ? <ProfileObservations profile={read.data} /> : null}
    </section>
  );
}

function ProfileObservations({ profile }: { profile: ProfileDetail }) {
  useI18n();
  const currentInventory = currentProviderInventory(profile);
  const observations = [...profile.observations].sort((a, b) =>
    b.observedAt.localeCompare(a.observedAt),
  );
  return (
    <>
      <section aria-label={t("ui.components.ProviderProfilesPanel.derniere_sonde_9c0ab0")}>
        <h4>{t("ui.components.ProviderProfilesPanel.derniere_sonde_9c0ab0")}</h4>
        <ProviderProbeOutcome outcome={profile.latestProbeOutcome} inDetailView />
        {currentInventory === null ? null : (
          <InventoryModels key={profile.latestProbeOutcome?.probeId} models={currentInventory} />
        )}
      </section>
      <h4>{t("ui.components.ProviderProfilesPanel.observations_enregistrees_1a319b")}</h4>
      {observations.length === 0 ? (
        <p>{t("ui.components.ProviderProfilesPanel.aucune_observation_enregistr_e2ece3")}</p>
      ) : (
        <ul className="provider-observations">
          {observations.map(
            ({ id, phase, status, observedAt, models, generationOutcome }, index) => (
              <li key={id}>
                <span>{observationLabel(phase, generationOutcome ?? status)}</span>
                <HumanTime value={observedAt} />
                {index === 0 && !profile.latestProbeOutcome ? (
                  <small>
                    {t("ui.components.ProviderProfilesPanel.derniere_observation_d40b77")}
                  </small>
                ) : null}
                {models === null || models === currentInventory ? null : (
                  <InventoryModels models={models} />
                )}
              </li>
            ),
          )}
        </ul>
      )}
      <TechnicalDetails
        title={t("ui.components.ProviderProfilesPanel.details_du_profil_ffe90c")}
        entries={[
          { label: "Version configurée", value: profile.version, mono: false },
          { label: "Référence de version", value: profile.reference, copyable: true },
          {
            label: "Qualification déclarée",
            value: qualificationLabel(profile.qualification),
            mono: false,
          },
          {
            label: "Génération observée",
            value:
              isProfileDetailQualified(profile) && profile.qualification === "required"
                ? "Oui (observation réussie)"
                : isProfileDetailQualified(profile)
                  ? "Qualifiée"
                  : "Non",
            mono: false,
          },
          { label: "Classe de placement", value: profile.placementClass },
          { label: "Sécurité TLS / mTLS", value: tlsBadgeLabel(profile.tls), mono: false },
          { label: "Exécutions simultanées", value: profile.maxInflight },
          {
            label: "Capacités déclarées",
            value:
              profile.declaredCapabilities.length > 0
                ? profile.declaredCapabilities.join(", ")
                : null,
            mono: false,
          },
          {
            label: "En-têtes non-secrets",
            value:
              Object.keys(profile.extraHeaders).length > 0
                ? Object.keys(profile.extraHeaders).join(", ")
                : null,
          },
          {
            label: "Empreinte de configuration",
            value: profile.configurationDigest,
            copyable: true,
          },
        ]}
      />
    </>
  );
}

const USER_SCOPE = "personal";
type ProfileKind = "local" | "cloud";

function ProfileRow({
  profile,
  scope,
  transport,
  selected,
  sharedRead,
  onRefreshShared,
  onSelect,
  isDefault,
  canSetDefault,
  defaultDisabledReason = null,
  canMutate = true,
  readOnly = false,
  onSetDefault,
  onDuplicate,
  onDelete,
  mutating,
  eagerDetail = true,
  onObservedQualification,
  onEagerDetailLoaded,
}: {
  profile: ProviderProfileRow;
  scope: string | null;
  transport: TransportAdapter;
  selected: boolean;
  sharedRead?: Reading<ProfileDetail> | undefined;
  onRefreshShared?: (() => void) | undefined;
  onSelect: () => void;
  isDefault: boolean;
  canSetDefault: boolean;
  defaultDisabledReason?: string | null;
  canMutate?: boolean;
  readOnly?: boolean;
  onSetDefault: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  mutating: boolean;
  eagerDetail?: boolean;
  onObservedQualification?: (reference: string, qualified: boolean) => void;
  onEagerDetailLoaded?: (reference: string, detail: ProfileDetail) => void;
}) {
  const { t } = useI18n();
  const runtime = useRuntimeContext();
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const defaultReasonId = useId();
  const [attempt, setAttempt] = useState(0);
  const [loadingMandate, setLoadingMandate] = useState(false);
  const [inspectOpen, setInspectOpen] = useState(false);
  const [detailRequested, setDetailRequested] = useState(false);
  const [pendingTestAfterLoad, setPendingTestAfterLoad] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const pending = useRef(false);
  const isSuspended = profile.subjectStatus === "suspended";
  // AUD-P5-UNLEASH-023 + AUI-0720 : partage la lecture GetProviderProfile avec SelectedProfile
  // quand cette ligne est sélectionnée, afin d'éviter toute double requête.
  const useSharedDetail = selected && sharedRead !== undefined;
  const shouldFetchDetail =
    (eagerDetail || selected || inspectOpen || detailRequested) &&
    (!workspaceScoped || scope !== null);
  const request = useMemo(
    () =>
      shouldFetchDetail && !useSharedDetail
        ? {
            project_id: scope,
            payload: { profile_id: profile.id, profile_version: profile.version },
          }
        : null,
    [shouldFetchDetail, useSharedDetail, scope, profile.id, profile.version],
  );
  const localDetail = useIpcRead(transport, "GetProviderProfile", request, profileDetail, attempt);
  useEffect(() => {
    if (
      !useSharedDetail &&
      localDetail.state === "ready" &&
      localDetail.data.id === profile.id &&
      localDetail.data.version === profile.version &&
      localDetail.data.reference === profile.reference
    ) {
      onEagerDetailLoaded?.(profile.reference, localDetail.data);
    }
  }, [
    localDetail,
    onEagerDetailLoaded,
    profile.id,
    profile.reference,
    profile.version,
    useSharedDetail,
  ]);
  const detail = useSharedDetail ? sharedRead : localDetail;
  const read = useMemo<Reading<ProfileDetail>>(
    () =>
      detail.state === "ready" &&
      (detail.data.id !== profile.id ||
        detail.data.version !== profile.version ||
        detail.data.reference !== profile.reference)
        ? { state: "error" }
        : detail,
    [detail, profile.id, profile.reference, profile.version],
  );
  const refreshDetail = useCallback(() => {
    if (useSharedDetail && onRefreshShared) {
      onRefreshShared();
    } else {
      setAttempt((value) => value + 1);
    }
  }, [onRefreshShared, useSharedDetail]);
  const phase = profile.provider === "ollama" ? "inventory" : "connect";
  const probe = useProfileProbe(transport, phase, read, refreshDetail);
  const runTest = useCallback(async () => {
    if (workspaceScoped) {
      setNotice(t("workspaceScope.instanceAdminUnavailable"));
      return;
    }
    if (readOnly || isSuspended) {
      setNotice(
        isSuspended
          ? t("ui.components.ProviderProfilesPanel.ce_profil_est_suspendu_et_ne_3fba7e")
          : t("ui.components.ProviderProfilesPanel.session_en_lecture_seule_les_6a3df2"),
      );
      return;
    }
    if (pending.current || read.state !== "ready") return;
    if (probe.needsRead || probe.state === "retryable") {
      await probe.run(() => null);
      return;
    }
    pending.current = true;
    setLoadingMandate(true);
    setNotice(null);
    try {
      const response = await transport.executeQuery("ReadPolicySummary", {
        project_id: scope,
        payload: {},
      });
      const available = transportProbeMandates(response.result, phase).filter(
        (mandate) =>
          mandate.scopeKind === (scope === null ? "global" : "project") &&
          mandate.scopeId === (scope ?? "global") &&
          mandate.profileId === profile.id &&
          mandate.profileVersion === profile.version &&
          mandate.configurationDigest === read.data.configurationDigest,
      );
      const mandate = available.length === 1 ? available[0] : undefined;
      if (!mandate) {
        setNotice(
          available.length === 0
            ? t("ui.components.ProviderProfilesPanel.accordez_une_autorisation_de_7cb052")
            : t("ui.components.ProviderProfilesPanel.plusieurs_autorisations_sont_df981a"),
        );
        onSelect();
        return;
      }
      await probe.run((current) =>
        profileProbeCommand(scope, current, {
          phase,
          mandateRef: mandate.reference,
          timeoutMs: Math.min(mandate.timeoutMs, 60_000),
          locality: mandate.locality,
        }),
      );
    } catch {
      setNotice(t("ui.components.ProviderProfilesPanel.impossible_de_lire_l_autoris_57aca0"));
    } finally {
      pending.current = false;
      setLoadingMandate(false);
    }
  }, [
    isSuspended,
    onSelect,
    phase,
    probe,
    profile.id,
    profile.version,
    read,
    readOnly,
    scope,
    transport,
    t,
    workspaceScoped,
  ]);

  useEffect(() => {
    if (!pendingTestAfterLoad) return;
    if (read.state === "ready") {
      setPendingTestAfterLoad(false);
      void runTest();
    } else if (read.state === "error") {
      setPendingTestAfterLoad(false);
      setNotice(t("ui.components.ProviderProfilesPanel.impossible_de_lire_cette_ver_3e4b07"));
    }
  }, [pendingTestAfterLoad, read.state, runTest, t]);

  const effectivePlacement =
    (read.state === "ready" ? read.data.placementClass : null) ?? profile.placementClass;
  const effectiveLocality =
    (read.state === "ready" ? read.data.dataLocality : null) ?? profile.dataLocality;
  const effectiveTls = (read.state === "ready" ? read.data.tls : null) ?? profile.tls;
  const hasGenerationObserved = read.state === "ready" && isProfileDetailQualified(read.data);
  useEffect(() => {
    onObservedQualification?.(profile.reference, hasGenerationObserved);
  }, [onObservedQualification, profile.reference, hasGenerationObserved]);
  const isQualified =
    profile.qualification === "qualified" ||
    profile.qualification === "ready" ||
    hasGenerationObserved;
  const effectiveQualification =
    isQualified && profile.qualification === "required" ? "qualified" : profile.qualification;
  const displayName = profileDisplayName(profile);
  const resolvedMaxInflight =
    (read.state === "ready" ? read.data.maxInflight : null) ?? profile.maxInflight;
  return (
    <li className="provider-profile-item">
      <Button
        className="provider-row"
        aria-pressed={selected}
        onPress={onSelect}
        data-testid="provider-profiles-btn-item-l1236"
      >
        <span className="provider-row-name">
          <strong>{displayName}</strong>
          <span>
            {displayName !== profile.model ? `${profile.model} · ` : ""}
            {providerCaption(profile.provider, effectiveLocality, effectivePlacement)}
          </span>
        </span>
        <span className="provider-badges">
          {isSuspended ? (
            <span
              className="badge badge-attention"
              data-testid="provider-profiles-badge-suspendu-2"
            >
              Suspendu
            </span>
          ) : null}
          <PlacementBadge
            placementClass={effectivePlacement}
            dataLocality={effectiveLocality}
            testId="provider-profiles-placement-item-l1246"
          />
          <TlsSecurityBadge tls={effectiveTls} />
          <span className="provider-qualification" data-qualified={isQualified}>
            {qualificationLabel(effectiveQualification)}
          </span>
        </span>
      </Button>
      {isDefault ? (
        <span className="badge" data-testid="provider-profiles-badge-par-defaut-pour-cette-portee">
          {t("ui.components.ProviderProfilesPanel.par_defaut_pour_cette_portee_db71c7")}
        </span>
      ) : null}
      {isSuspended ? (
        <p id={defaultReasonId} className="space-muted">
          {t("ui.components.ProviderProfilesPanel.ce_profil_est_suspendu_et_ne_690f8a")}{" "}
        </p>
      ) : null}
      {read.state === "ready" ? (
        <ProviderProbeOutcome outcome={read.data.latestProbeOutcome} />
      ) : !shouldFetchDetail ? (
        <p className="space-muted">
          {t("ui.components.ProviderProfilesPanel.selectionnez_le_profil_pour__a85464")}
        </p>
      ) : (
        <p className="space-muted">
          {read.state === "loading"
            ? t("ui.components.ProviderProfilesPanel.lecture_de_la_derniere_sonde_0b8e8f")
            : t("ui.components.ProviderProfilesPanel.derniere_sonde_indisponible_c4773c")}
        </p>
      )}
      <div className="provider-row-actions">
        <Button
          className="control-button"
          aria-label={`${probe.needsRead ? "Relire le résultat du test de" : probe.state === "retryable" ? "Reprendre le test de" : "Tester"} ${displayName}`}
          isDisabled={
            readOnly ||
            isSuspended ||
            (shouldFetchDetail && read.state !== "ready") ||
            probe.checking ||
            loadingMandate ||
            pendingTestAfterLoad
          }
          onPress={() => {
            if (!shouldFetchDetail) {
              setDetailRequested(true);
              setPendingTestAfterLoad(true);
              onSelect();
              return;
            }
            void runTest();
          }}
          data-testid="provider-profiles-btn-preparation-du-test"
        >
          {pendingTestAfterLoad
            ? t("ui.components.ProviderProfilesPanel.preparation_du_test_4ebeb6")
            : loadingMandate || probe.checking
              ? "Test en cours…"
              : probe.needsRead
                ? t("ui.components.ProviderProfilesPanel.relire_le_resultat_b74536")
                : probe.state === "retryable"
                  ? t("ui.components.ProviderProfilesPanel.reprendre_le_test_04944f")
                  : t("ui.components.ProviderProfilesPanel.tester_9264a6")}
        </Button>
        {!isDefault ? (
          <Button
            className="control-button"
            aria-label={t("ui.components.ProviderProfilesPanel.definir_p0_par_defaut_f1a873", {
              p0: displayName,
            })}
            {...(isSuspended || (!canSetDefault && defaultDisabledReason !== null)
              ? { "aria-describedby": defaultReasonId }
              : {})}
            isDisabled={!canSetDefault || isSuspended}
            onPress={onSetDefault}
            data-testid="provider-profiles-btn-definir-par-defaut"
          >
            {t("ui.components.ProviderProfilesPanel.definir_par_defaut_a8ce62")}{" "}
          </Button>
        ) : null}
        <ActionOverflowMenu
          label={`Actions pour ${displayName}`}
          testId={`provider-profile-actions-${profile.id}`}
          items={[
            {
              id: "details",
              label: "Détails",
              icon: <Info size={14} strokeWidth={1.85} />,
              onAction: onSelect,
            },
            {
              id: "structured-detail",
              label: "Fiche complète",
              icon: <FileText size={14} strokeWidth={1.85} />,
              testId: `structured-detail-open-provider-${profile.id}`,
              onAction: () => {
                setInspectOpen(true);
              },
            },
            ...(canMutate
              ? [
                  {
                    id: "duplicate",
                    label: "Dupliquer",
                    icon: <CopyPlus size={14} strokeWidth={1.85} />,
                    testId: `provider-profile-duplicate-${profile.id}`,
                    disabled: mutating,
                    onAction: onDuplicate,
                  },
                  {
                    id: "delete",
                    label: "Retirer",
                    icon: <Trash2 size={14} strokeWidth={1.85} />,
                    testId: `provider-profile-delete-${profile.id}`,
                    disabled: mutating,
                    destructive: true,
                    separatorBefore: true,
                    onAction: onDelete,
                  },
                ]
              : []),
          ]}
        />
      </div>
      {!isDefault && !isSuspended && !canSetDefault && defaultDisabledReason ? (
        <p
          id={defaultReasonId}
          className="space-muted provider-default-reason"
          data-testid={`provider-default-reason-${profile.id}`}
        >
          {defaultDisabledReason}
        </p>
      ) : null}
      {notice ? (
        <p role="status" data-testid="provider-profiles-alert-item-l1376">
          {notice}
        </p>
      ) : null}
      {probe.state === "refused" || probe.terminalFailureOutcome?.outcome === "refused" ? (
        <p role="alert" data-testid="provider-profiles-alert-test-refuse-consultez-le-res">
          {t("ui.components.ProviderProfilesPanel.test_refuse_consultez_le_res_cfb4e8")}
        </p>
      ) : null}
      {probe.terminalFailureOutcome?.outcome === "failed" ? (
        <p role="alert" data-testid="provider-profiles-alert-test-termine-en-echec-consul">
          {t("ui.components.ProviderProfilesPanel.test_termine_en_echec_consul_e5a7b7")}
        </p>
      ) : null}
      {probe.observed ? (
        <p role="status" data-testid="provider-profiles-alert-test-observe-et-enregistre">
          {t("ui.components.ProviderProfilesPanel.test_observe_et_enregistre_36f41c")}
        </p>
      ) : null}
      {probe.needsRead && !probe.checking ? (
        <p role="status" data-testid="provider-profiles-alert-resultat-du-test-en-attente">
          {t("ui.components.ProviderProfilesPanel.resultat_du_test_en_attente__743d61")}
        </p>
      ) : null}
      <StructuredDetailModal
        isOpen={inspectOpen}
        onClose={() => {
          setInspectOpen(false);
        }}
        title={displayName}
        subtitle={
          read.state === "error"
            ? t("ui.components.ProviderProfilesPanel.p0_detail_indisponible_erreu_6b5924", {
                p0: providerCaption(profile.provider, effectiveLocality, effectivePlacement),
              })
            : t("ui.components.ProviderProfilesPanel.p0_modele_p1_d26d8f", {
                p0: providerCaption(profile.provider, effectiveLocality, effectivePlacement),
                p1: profile.model,
              })
        }
        badges={[
          ...(isSuspended ? [{ label: "Suspendu", tone: "attention" as const }] : []),
          {
            label: qualificationLabel(effectiveQualification),
            tone: isQualified ? "success" : "attention",
          },
          ...(read.state === "error"
            ? [{ label: "Lecture en échec", tone: "danger" as const }]
            : []),
          ...(tlsBadgeLabel(effectiveTls) ? [{ label: tlsBadgeLabel(effectiveTls) ?? "" }] : []),
        ]}
        fields={[
          { label: "Modèle", value: profile.model },
          { label: "Fournisseur", value: providerLabel(profile.provider) },
          { label: "Version", value: profile.version },
          {
            label: "Exécutions simultanées",
            value: resolvedMaxInflight !== null ? resolvedMaxInflight : "Non renseignée",
          },
          {
            label: "Liaison serveur",
            value:
              read.state === "ready"
                ? (read.data.endpoint ?? "Protégée (gérée côté daemon)")
                : read.state === "error"
                  ? "Indisponible (échec de lecture — relancez l’actualisation)"
                  : "Chargement…",
            mono: read.state === "ready" && read.data.endpoint !== null,
          },
          ...(read.state === "ready" && read.data.configurationDigest
            ? [
                {
                  label: "Empreinte config",
                  value: read.data.configurationDigest,
                  mono: true,
                },
              ]
            : []),
        ]}
        timeline={
          read.state === "ready"
            ? read.data.observations.slice(0, 6).map((obs) => ({
                id: obs.id,
                title: observationLabel(obs.phase, obs.generationOutcome ?? obs.status),
                detail: obs.models
                  ? `${String(obs.models.length)} modèle(s) détecté(s)`
                  : (PHASE_LABELS.get(obs.phase) ?? obs.phase),
                timestamp: obs.observedAt,
                tone:
                  obs.status === "inventory_observed" ||
                  obs.status === "connected" ||
                  obs.status === "validated" ||
                  obs.status === "generation_observed"
                    ? "success"
                    : "default",
              }))
            : undefined
        }
        rawData={read.state === "ready" ? read.data : profile}
      />
    </li>
  );
}

const GATEWAY_CATALOG_LIMIT = 512;
const FALLBACK_PAGE_SIZE = 50;
const MAX_FALLBACK_AUTO_PAGES = 10;

const AVAILABLE_ENTERPRISE_STATUSES = new Set(["available", "active", "ready", "degraded"]);

const ENTERPRISE_MODEL_STATUS_LABELS: ReadonlyMap<
  string,
  { readonly label: string; readonly badgeClass: string }
> = new Map([
  ["available", { label: "Disponible", badgeClass: "badge badge-success" }],
  ["active", { label: "Disponible", badgeClass: "badge badge-success" }],
  ["ready", { label: "Disponible", badgeClass: "badge badge-success" }],
  [
    "degraded",
    {
      get label() {
        return t("ui.components.ProviderProfilesPanel.degrade_f9382d");
      },
      badgeClass: "badge badge-attention",
    },
  ],
  ["suspended", { label: "Suspendu", badgeClass: "badge badge-attention" }],
  [
    "revoked",
    {
      get label() {
        return t("ui.components.AgentGovernanceActions.revoque_4298ba");
      },
      badgeClass: "badge badge-danger",
    },
  ],
  [
    "deprecated",
    {
      get label() {
        return t("ui.components.ProviderProfilesPanel.obsolete_566a37");
      },
      badgeClass: "badge",
    },
  ],
  [
    "unavailable",
    {
      get label() {
        return t("ui.components.DiffAndReportPanel.indisponible_c04980");
      },
      badgeClass: "badge badge-danger",
    },
  ],
  [
    "disabled",
    {
      get label() {
        return t("ui.components.DiffAndReportPanel.indisponible_c04980");
      },
      badgeClass: "badge badge-danger",
    },
  ],
  ["policy_blocked", { label: "Restreint", badgeClass: "badge" }],
]);

function normalizeEnterpriseModelStatus(status: string): string {
  return status.trim().toLowerCase();
}

function isEnterpriseModelAvailable(status: string): boolean {
  return AVAILABLE_ENTERPRISE_STATUSES.has(normalizeEnterpriseModelStatus(status));
}

function formatEnterpriseModelStatus(status: string): {
  readonly label: string;
  readonly badgeClass: string;
} {
  return (
    ENTERPRISE_MODEL_STATUS_LABELS.get(normalizeEnterpriseModelStatus(status)) ?? {
      label: t("ui.components.ProviderProfilesPanel.statut_indetermine_7cd70f"),
      badgeClass: "badge",
    }
  );
}

function readCatalogTruncationMetadata(catalog: DynamicModelCatalogResponse | null): {
  readonly truncated: boolean;
  readonly totalCount: number | null;
} {
  if (!catalog) return { truncated: false, totalCount: null };
  const rec = catalog as unknown as Record<string, unknown>;
  const totalCount =
    typeof rec.total_count === "number" && Number.isFinite(rec.total_count)
      ? rec.total_count
      : null;
  const truncated =
    rec.truncated === true ||
    rec.has_more === true ||
    (totalCount !== null && totalCount > catalog.models.length);
  return { truncated, totalCount };
}

function computeEnterpriseDisplayTitles(
  entries: readonly DynamicModelEntry[],
): ReadonlyMap<string, string> {
  const byDisplayName = new Map<string, DynamicModelEntry[]>();
  for (const entry of entries) {
    const key = entry.display_name.trim().toLowerCase();
    const group = byDisplayName.get(key);
    if (group) {
      group.push(entry);
    } else {
      byDisplayName.set(key, [entry]);
    }
  }
  const titles = new Map<string, string>();
  for (const group of byDisplayName.values()) {
    if (group.length <= 1) {
      const single = group[0];
      if (single) titles.set(single.id, single.display_name);
      continue;
    }
    const qualifiers = new Map<string, string>();
    const seenQualifiers = new Map<string, number>();
    for (const entry of group) {
      const slashIdx = entry.id.lastIndexOf("/");
      const candidate = slashIdx > 0 ? entry.id.slice(0, slashIdx) : entry.id;
      qualifiers.set(entry.id, candidate);
      seenQualifiers.set(candidate, (seenQualifiers.get(candidate) ?? 0) + 1);
    }
    for (const entry of group) {
      const candidate = qualifiers.get(entry.id) ?? entry.id;
      const distinct = (seenQualifiers.get(candidate) ?? 0) === 1 ? candidate : entry.id;
      titles.set(entry.id, `${entry.display_name} (${distinct})`);
    }
  }
  return titles;
}

function EnterpriseManagedModelsView({ transport }: { transport: TransportAdapter }) {
  const { t } = useI18n();
  const runtime = useRuntimeContext();
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const aiGuardProvidersUrl = resolveAiGuardProvidersUrl(runtime.remoteSession);
  const [catalog, setCatalog] = useState<DynamicModelCatalogResponse | null>(null);
  const [extraFallbackModels, setExtraFallbackModels] = useState<readonly DynamicModelEntry[]>([]);
  const [fallbackNextCursor, setFallbackNextCursor] = useState<string | null>(null);
  const [fallbackPartialUnverified, setFallbackPartialUnverified] = useState(false);
  const [loadingMoreFallback, setLoadingMoreFallback] = useState(false);
  const [lastGatewaySuccessAt, setLastGatewaySuccessAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const activeControllerRef = useRef<AbortController | null>(null);

  const collectFallbackPages = useCallback(
    async (
      seq: number,
      seedIds: ReadonlySet<string>,
      startCursor: string | null,
      maxPages: number,
    ): Promise<{
      readonly added: readonly DynamicModelEntry[];
      readonly nextCursor: string | null;
      readonly verified: boolean;
    }> => {
      if (workspaceScoped) {
        return { added: [], nextCursor: null, verified: true };
      }
      const seenIds = new Set<string>(seedIds);
      const seenCursors = new Set<string>();
      if (startCursor !== null) {
        seenCursors.add(startCursor);
      }
      const added: DynamicModelEntry[] = [];
      let currentCursor = startCursor;
      let pagesFetched = 0;
      try {
        while (pagesFetched < maxPages) {
          if (requestSeqRef.current !== seq) {
            return { added: [], nextCursor: null, verified: true };
          }
          const res = await transport.executeQuery("ListProviderProfiles", {
            project_id: null,
            payload: { limit: FALLBACK_PAGE_SIZE, after_profile_id: currentCursor },
          });
          if (requestSeqRef.current !== seq) {
            return { added: [], nextCursor: null, verified: true };
          }
          const page = profilePage(res.result);
          pagesFetched += 1;
          for (const row of page.profiles) {
            if (row.subjectStatus === "revoked" || row.subjectStatus === "suspended") {
              continue;
            }
            const modelId = row.model.trim();
            if (!modelId || seenIds.has(modelId)) {
              continue;
            }
            seenIds.add(modelId);
            added.push({
              id: modelId,
              display_name: profileDisplayName(row),
              provider: providerLabel(row.provider),
              capabilities: row.declaredCapabilities,
              context_window: null,
              status: "active",
              is_default: false,
            });
          }
          const nextCursor = page.next;
          if (nextCursor === null) {
            currentCursor = null;
            break;
          }
          if (nextCursor === currentCursor || seenCursors.has(nextCursor)) {
            return { added, nextCursor: null, verified: false };
          }
          seenCursors.add(nextCursor);
          currentCursor = nextCursor;
        }
        return { added, nextCursor: currentCursor, verified: true };
      } catch {
        return { added, nextCursor: currentCursor, verified: false };
      }
    },
    [transport, workspaceScoped],
  );

  const loadModels = useCallback(
    (forceRefresh: boolean) => {
      activeControllerRef.current?.abort();
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      if (forceRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setErrorMessage(null);
      const controller = new AbortController();
      activeControllerRef.current = controller;
      void fetchDynamicModels({ refresh: forceRefresh, signal: controller.signal })
        .then(async (data) => {
          if (requestSeqRef.current !== seq || controller.signal.aborted) return;
          if (activeControllerRef.current === controller) {
            activeControllerRef.current = null;
          }
          setCatalog(data);
          setExtraFallbackModels([]);
          setFallbackNextCursor(null);
          setFallbackPartialUnverified(false);
          if (
            data.source !== "active_profiles_fallback" &&
            data.source !== "platform_shared_profiles_fallback" &&
            data.source !== "empty_unconfigured" &&
            data.fetched_at
          ) {
            setLastGatewaySuccessAt(data.fetched_at);
          }
          setLoading(false);
          setRefreshing(false);

          if (data.source === "active_profiles_fallback" && !workspaceScoped) {
            const seedIds = new Set(data.models.map((entry) => entry.id));
            const walked = await collectFallbackPages(seq, seedIds, null, MAX_FALLBACK_AUTO_PAGES);
            if (requestSeqRef.current !== seq) return;
            if (walked.added.length > 0) {
              setExtraFallbackModels(walked.added);
            }
            setFallbackNextCursor(walked.nextCursor);
            if (!walked.verified && data.models.length >= FALLBACK_PAGE_SIZE) {
              setFallbackPartialUnverified(true);
            }
          }
        })
        .catch((err: unknown) => {
          if (requestSeqRef.current !== seq || controller.signal.aborted) return;
          if (activeControllerRef.current === controller) {
            activeControllerRef.current = null;
          }
          setErrorMessage(
            err instanceof Error
              ? err.message
              : t("ui.components.ProviderProfilesPanel.impossible_de_lire_le_catalo_0edfcb"),
          );
          setLoading(false);
          setRefreshing(false);
        });
    },
    [collectFallbackPages, t, workspaceScoped],
  );

  useEffect(() => {
    loadModels(false);
    return () => {
      requestSeqRef.current += 1;
      activeControllerRef.current?.abort();
      activeControllerRef.current = null;
    };
  }, [loadModels]);

  async function loadMoreFallbackPages() {
    if (!fallbackNextCursor || loadingMoreFallback || !catalog) return;
    setLoadingMoreFallback(true);
    const seq = requestSeqRef.current;
    const seedIds = new Set([
      ...catalog.models.map((entry) => entry.id),
      ...extraFallbackModels.map((entry) => entry.id),
    ]);
    const walked = await collectFallbackPages(
      seq,
      seedIds,
      fallbackNextCursor,
      MAX_FALLBACK_AUTO_PAGES,
    );
    if (requestSeqRef.current !== seq) return;
    if (walked.added.length > 0) {
      setExtraFallbackModels((prev) => [...prev, ...walked.added]);
    }
    setFallbackNextCursor(walked.nextCursor);
    setLoadingMoreFallback(false);
  }

  const isFallbackSource =
    catalog?.source === "active_profiles_fallback" ||
    catalog?.source === "platform_shared_profiles_fallback";
  const isEmptyUnconfigured = catalog?.source === "empty_unconfigured";

  const mergedModels = useMemo(() => {
    const base = catalog?.models ?? [];
    if (extraFallbackModels.length === 0) return base;
    const seen = new Set(base.map((entry) => entry.id));
    const combined = [...base];
    for (const extra of extraFallbackModels) {
      if (!seen.has(extra.id)) {
        seen.add(extra.id);
        combined.push(extra);
      }
    }
    return combined;
  }, [catalog, extraFallbackModels]);

  const activeModels = useMemo(
    () => mergedModels.filter((entry) => isEnterpriseModelAvailable(entry.status)),
    [mergedModels],
  );
  const inactiveModels = useMemo(
    () => mergedModels.filter((entry) => !isEnterpriseModelAvailable(entry.status)),
    [mergedModels],
  );
  const displayTitles = useMemo(() => computeEnterpriseDisplayTitles(mergedModels), [mergedModels]);
  const fetchedLabel = formatSyncTimestamp(catalog?.fetched_at);
  const lastGatewayLabel = formatSyncTimestamp(lastGatewaySuccessAt);
  const truncationMeta = readCatalogTruncationMetadata(catalog);
  const isGatewayLimitReached =
    catalog !== null &&
    !isFallbackSource &&
    !isEmptyUnconfigured &&
    (truncationMeta.truncated || catalog.models.length >= GATEWAY_CATALOG_LIMIT);
  const defaultModelOutsideList =
    catalog !== null &&
    !isFallbackSource &&
    typeof catalog.default_model_id === "string" &&
    catalog.default_model_id.length > 0 &&
    !mergedModels.some((entry) => entry.id === catalog.default_model_id)
      ? catalog.default_model_id
      : null;

  return (
    <section
      className="provider-settings space-stack"
      aria-labelledby="provider-settings-title"
      data-testid="enterprise-models-panel"
    >
      <div className="provider-settings-header">
        <div>
          <h2 id="provider-settings-title">
            {t("ui.components.ProviderProfilesPanel.modeles_gouvernes_par_votre__f3c019")}
          </h2>
          <p className="space-subtitle">
            {isFallbackSource
              ? t("ui.components.ProviderProfilesPanel.repli_local_actif_liste_reco_b9c968")
              : isEmptyUnconfigured
                ? t("ui.components.ProviderProfilesPanel.aucune_passerelle_de_catalog_ad70ae")
                : t("ui.components.ProviderProfilesPanel.catalogue_decouvert_automati_0b12bf")}
          </p>
        </div>
        <div className="space-actions">
          <Button
            className="control-button"
            data-testid="enterprise-models-refresh"
            isPending={refreshing}
            isDisabled={refreshing}
            onPress={() => {
              loadModels(true);
            }}
          >
            <RefreshCw size={14} strokeWidth={1.85} aria-hidden="true" />
            <span>
              {refreshing ? "Actualisation…" : t("ui.components.HierarchyPanel.actualiser_9d3b2a")}
            </span>
          </Button>
          {aiGuardProvidersUrl ? (
            <a
              href={aiGuardProvidersUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="control-button control-button-primary"
              data-testid="enterprise-models-aiguard-link"
            >
              <span>{t("ui.components.ProviderProfilesPanel.gerer_dans_ai_guard_ce0d2d")}</span>
              <ExternalLink size={14} strokeWidth={1.85} aria-hidden="true" />
            </a>
          ) : null}
        </div>
      </div>

      {isFallbackSource ? (
        <div
          className="space-warning-box"
          role="status"
          data-testid="enterprise-models-fallback-notice"
        >
          <span>
            <strong>
              {t("ui.components.ProviderProfilesPanel.repli_local_sur_les_profils__42f802")}
            </strong>{" "}
            {t("ui.components.ProviderProfilesPanel.la_passerelle_entreprise_est_2a319e")}{" "}
            {lastGatewayLabel
              ? t("ui.components.ProviderProfilesPanel.derniere_decouverte_passerel_3dc4ea", {
                  p0: lastGatewayLabel,
                })
              : t("ui.components.ProviderProfilesPanel.aucune_decouverte_passerelle_77a323")}
            {fetchedLabel
              ? t("ui.components.ProviderProfilesPanel.lecture_du_repli_p0_34473a", {
                  p0: fetchedLabel,
                })
              : ""}
          </span>
        </div>
      ) : (
        <div className="ui-wizard-info-box" role="note" data-testid="managed-models-aifm-notice">
          <ShieldCheck size={16} strokeWidth={1.85} aria-hidden="true" />
          <span>
            <strong>
              {t("ui.components.ProviderProfilesPanel.modeles_geres_par_votre_orga_8e2b6a")}
            </strong>{" "}
            {t("ui.components.ProviderProfilesPanel.les_cles_api_et_fournisseurs_5ae8cd")}{" "}
            {catalog
              ? t("ui.components.ProviderProfilesPanel.source_p0_ce7df8", {
                  p0: isEmptyUnconfigured ? "catalogue non configuré" : "passerelle entreprise",
                })
              : ""}
            {fetchedLabel
              ? t("ui.components.ProviderProfilesPanel.derniere_decouverte_reussie__571b08", {
                  p0: fetchedLabel,
                })
              : ""}
          </span>
        </div>
      )}

      {isGatewayLimitReached ? (
        <div
          className="space-warning-box"
          role="status"
          data-testid="enterprise-models-truncated-notice"
        >
          <span>
            {t("ui.components.ProviderProfilesPanel.limite_du_catalogue_atteinte_1c1943")}
            {String(catalog.models.length)}{" "}
            {t("ui.components.ProviderProfilesPanel.modeles_recus_45dc57")}{" "}
            {truncationMeta.totalCount !== null
              ? ` sur ${String(truncationMeta.totalCount)} au total`
              : ""}
            {t("ui.components.ProviderProfilesPanel.des_modeles_supplementaires__37bf13")}{" "}
          </span>
        </div>
      ) : null}

      {defaultModelOutsideList ? (
        <div
          className="ui-wizard-info-box"
          role="status"
          data-testid="enterprise-models-default-outside-limit"
        >
          <ShieldCheck size={16} strokeWidth={1.85} aria-hidden="true" />
          <span>
            {t("ui.components.ProviderProfilesPanel.modele_par_defaut_de_l_organ_231a8a")}{" "}
            <strong>{defaultModelOutsideList}</strong>
          </span>
        </div>
      ) : null}

      {fallbackNextCursor !== null || fallbackPartialUnverified ? (
        <div
          className="space-warning-box space-stack"
          role="status"
          data-testid="enterprise-models-fallback-partial"
        >
          <span>
            {fallbackNextCursor !== null
              ? t("ui.components.ProviderProfilesPanel.lecture_de_secours_partielle_6f399b")
              : t("ui.components.ProviderProfilesPanel.lecture_de_secours_potentiel_114ce7")}
          </span>
          {fallbackNextCursor !== null ? (
            <div className="space-actions">
              <Button
                className="control-button"
                data-testid="enterprise-models-load-more-fallback"
                isPending={loadingMoreFallback}
                isDisabled={loadingMoreFallback}
                onPress={() => {
                  void loadMoreFallbackPages();
                }}
              >
                {loadingMoreFallback
                  ? "Chargement…"
                  : t("ui.components.ProviderProfilesPanel.charger_la_suite_des_profils_26fd8e")}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {loading && catalog === null ? (
        <p
          role="status"
          className="space-muted"
          data-testid="provider-profiles-alert-decouverte-des-modeles-entre"
        >
          {t("ui.components.ProviderProfilesPanel.decouverte_des_modeles_entre_d1ef60")}{" "}
        </p>
      ) : null}

      {errorMessage ? (
        <div
          className={
            catalog === null
              ? "space-error-box provider-profiles-error-box"
              : "space-warning-box provider-profiles-error-box"
          }
          role="alert"
          data-testid="enterprise-models-error"
        >
          <span>
            {catalog === null
              ? t("ui.components.ProviderProfilesPanel.impossible_de_lire_le_catalo_80c04c", {
                  p0: errorMessage,
                })
              : t("ui.components.ProviderProfilesPanel.actualisation_impossible_aff_6738ba", {
                  p0: errorMessage,
                })}
          </span>
          <div className="space-actions">
            <Button
              className="control-button"
              data-testid="enterprise-models-error-retry"
              onPress={() => {
                loadModels(catalog !== null);
              }}
            >
              {catalog === null
                ? t("ui.components.ProviderProfilesPanel.reessayer_la_lecture_709fcc")
                : t("ui.components.ProviderProfilesPanel.reessayer_l_actualisation_e0cb19")}
            </Button>
          </div>
        </div>
      ) : null}

      {!loading && catalog !== null && activeModels.length === 0 ? (
        <EmptyState
          icon={<Cpu size={20} strokeWidth={1.75} />}
          title={t("ui.components.ProviderProfilesPanel.aucun_modele_entreprise_acti_195dfa")}
          description={t("ui.components.ProviderProfilesPanel.verifiez_les_fournisseurs_ac_8f802a")}
          testId="provider-profiles-empty-aucun-modele-entreprise-acti"
        />
      ) : null}

      {activeModels.length > 0 ? (
        <ul
          className="enterprise-models-list"
          aria-label={t("ui.components.ProviderProfilesPanel.modeles_entreprise_disponibl_d1f0cb")}
          data-testid="enterprise-models-list"
        >
          {activeModels.map((entry) => {
            const isDefault = entry.is_default || entry.id === catalog?.default_model_id;
            const capabilityLabels = [
              ...new Set(
                entry.capabilities
                  .map(formatDynamicCapabilityLabel)
                  .filter((item): item is string => item !== null),
              ),
            ];
            const contextLabel = formatContextWindow(entry.context_window);
            const title = displayTitles.get(entry.id) ?? entry.display_name;
            const statusPresentation = formatEnterpriseModelStatus(entry.status);
            return (
              <li key={entry.id} data-testid={`enterprise-model-item-${entry.id}`}>
                <div className="provider-row-name">
                  <strong>{title}</strong>
                  <span className="space-subtitle">
                    {entry.provider}
                    {contextLabel ? ` · ${contextLabel}` : ""}
                  </span>
                </div>
                <div className="provider-badges">
                  {isDefault ? (
                    isFallbackSource ? (
                      <span
                        className="badge"
                        data-testid={`enterprise-model-fallback-default-${entry.id}`}
                      >
                        {t(
                          "ui.components.ProviderProfilesPanel.proposition_de_secours_88431f",
                        )}{" "}
                      </span>
                    ) : (
                      <span
                        className="badge badge-success"
                        data-testid="provider-profiles-badge-par-defaut"
                      >
                        {t("ui.components.ProviderProfilesPanel.par_defaut_4550c6")}
                      </span>
                    )
                  ) : null}
                  {capabilityLabels.map((label) => (
                    <span
                      key={label}
                      className="badge"
                      data-testid="provider-profiles-badge-item-l2078"
                    >
                      {label}
                    </span>
                  ))}
                  <span className={statusPresentation.badgeClass}>{statusPresentation.label}</span>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}

      {inactiveModels.length > 0 ? (
        <section
          className="space-stack"
          aria-label={t("ui.components.ProviderProfilesPanel.modeles_non_disponibles_09c19a")}
          data-testid="enterprise-inactive-models-section"
        >
          <h3>
            {t("ui.components.ProviderProfilesPanel.modeles_indisponibles_ou_non_30f707")}
            {String(inactiveModels.length)})
          </h3>
          <ul
            className="enterprise-models-list"
            aria-label={t(
              "ui.components.ProviderProfilesPanel.modeles_entreprise_indisponi_eb8cce",
            )}
            data-testid="enterprise-inactive-models-list"
          >
            {inactiveModels.map((entry) => {
              const contextLabel = formatContextWindow(entry.context_window);
              const title = displayTitles.get(entry.id) ?? entry.display_name;
              const statusPresentation = formatEnterpriseModelStatus(entry.status);
              return (
                <li key={entry.id} data-testid={`enterprise-inactive-model-item-${entry.id}`}>
                  <div className="provider-row-name">
                    <strong>{title}</strong>
                    <span className="space-subtitle">
                      {entry.provider}
                      {contextLabel ? ` · ${contextLabel}` : ""}
                    </span>
                  </div>
                  <div className="provider-badges">
                    <span className={statusPresentation.badgeClass}>
                      {statusPresentation.label}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </section>
  );
}

export function ProviderProfilesPanel({
  transport,
  openWizardRequest,
  activeProject: activeProjectId = null,
}: {
  transport: TransportAdapter;
  openWizardRequest?: number;
  activeProject?: string | null;
}) {
  useI18n();
  const runtime = useRuntimeContext();
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const isEnterpriseMode =
    isEnterprisePolicyLocked(runtime.remoteSession) ||
    isK8sManagedWorkspace(runtime.remoteSession) ||
    runtime.persistentWorkspace !== null;
  const target = useContext(NavigationTargetContext);
  const [requestedUrlProjectId, setRequestedUrlProjectId] = useState<string | null>(() => {
    const raw = readUrlSearchParam("modelScope");
    return raw && raw !== USER_SCOPE ? raw : null;
  });
  const [localProjectId, setLocalProjectId] = useState<string | null>(null);
  const [scopeOverride, setScopeOverride] = useState<{
    project: boolean;
    nonce: number | null;
  } | null>(() =>
    requestedUrlProjectId !== null ? { project: true, nonce: target?.nonce ?? null } : null,
  );
  const projectScope = workspaceScoped
    ? true
    : scopeOverride?.nonce === (target?.nonce ?? null)
      ? scopeOverride.project
      : target?.kind === "model" && target.projectId !== null;
  function setProjectScope(project: boolean) {
    setScopeOverride({ project: workspaceScoped ? true : project, nonce: target?.nonce ?? null });
  }
  const [projectAttempt, setProjectAttempt] = useState(0);
  const projects = useProjectDirectory(
    transport,
    requestedUrlProjectId ?? activeProjectId,
    projectAttempt,
    !isEnterpriseMode,
  );

  const urlProjectPending =
    !isEnterpriseMode &&
    requestedUrlProjectId !== null &&
    projects.projectsRead.state === "loading";
  const matchedUrlProject =
    requestedUrlProjectId !== null
      ? (projects.projects.find((p) => p.id === requestedUrlProjectId) ?? null)
      : null;
  const missingUrlProjectId =
    !isEnterpriseMode &&
    requestedUrlProjectId !== null &&
    projects.projectsRead.state === "ready" &&
    matchedUrlProject === null
      ? requestedUrlProjectId
      : null;

  const { selectedProjectId: directorySelectedProjectId, setSelectedProjectId } = projects;
  useEffect(() => {
    if (matchedUrlProject && directorySelectedProjectId !== matchedUrlProject.id) {
      setSelectedProjectId(matchedUrlProject.id);
    }
  }, [directorySelectedProjectId, matchedUrlProject, setSelectedProjectId]);

  const scope =
    requestedUrlProjectId !== null
      ? (matchedUrlProject?.id ?? null)
      : projectScope
        ? (localProjectId ?? activeProjectId ?? projects.selectedProjectId)
        : null;
  const activeProject =
    scope !== null
      ? (projects.projects.find((p) => p.id === scope) ?? projects.selectedProject)
      : null;

  const shouldDeferScopeUrlSync = urlProjectPending || missingUrlProjectId !== null;
  useUrlSearchParamSync(
    shouldDeferScopeUrlSync
      ? {}
      : {
          modelScope: isEnterpriseMode ? null : (scope ?? null),
        },
  );

  if (isEnterpriseMode) {
    return <EnterpriseManagedModelsView transport={transport} />;
  }

  return (
    <section className="provider-settings" aria-labelledby="provider-settings-title">
      <div className="provider-settings-header">
        <h2 id="provider-settings-title">
          {t("ui.components.ProviderProfilesPanel.profils_de_modeles_1f069d")}
        </h2>
        <SmartField
          className="provider-scope"
          label={t("ui.components.ProviderProfilesPanel.portee_f42a1d")}
          description={
            scope === null
              ? workspaceScoped
                ? t("workspaceScope.selectProjectForProfiles")
                : t("ui.components.ProviderProfilesPanel.profils_rattaches_a_votre_co_c54c54")
              : t("ui.components.ProviderProfilesPanel.projet_p0_a8ccd6", {
                  p0: activeProject?.name ?? scope,
                })
          }
          value={scope ?? (workspaceScoped ? "" : USER_SCOPE)}
          options={[
            ...(workspaceScoped ? [] : [{ value: USER_SCOPE, label: "Utilisateur" }]),
            ...projects.projects.map(({ id, name, description }) => ({
              value: id,
              label: name,
              description: description || undefined,
              keywords: [id],
            })),
            ...(scope !== null && activeProject === null
              ? [{ value: scope, label: "Projet sélectionné" }]
              : []),
          ]}
          loading={projects.projectsRead.state === "loading"}
          onValueChange={(value) => {
            setRequestedUrlProjectId(null);
            syncUrlSearchParams({ modelProfile: null, modelCursor: null });
            if (!workspaceScoped && value === USER_SCOPE) {
              setLocalProjectId(null);
              setProjectScope(false);
            } else if (value) {
              setLocalProjectId(value);
              projects.setSelectedProjectId(value);
              setProjectScope(true);
            }
          }}
          testId="provider-profiles-field-portee"
        />
      </div>
      {projects.projectsRead.state === "error" ? (
        <p role="alert" data-testid="provider-profiles-alert-impossible-de-lire-les-proje">
          {t("ui.components.ProviderProfilesPanel.impossible_de_lire_les_proje_70c832")}
        </p>
      ) : null}
      {missingUrlProjectId ? (
        <div
          className="space-warning-box"
          role="alert"
          data-testid="provider-missing-scope-project"
        >
          <span>
            {t("ui.components.ProviderProfilesPanel.le_projet_demande_dans_l_adr_9e2f06")}
            <code>{missingUrlProjectId}</code>
            {t("ui.components.ProviderProfilesPanel.est_introuvable_selectionnez_8339e2")}{" "}
          </span>
        </div>
      ) : null}
      {urlProjectPending ? (
        <p
          role="status"
          className="space-muted"
          data-testid="provider-profiles-alert-resolution-du-projet-demande"
        >
          {t("ui.components.ProviderProfilesPanel.resolution_du_projet_demande_e8ae75")}{" "}
        </p>
      ) : missingUrlProjectId ? null : workspaceScoped && scope === null ? (
        <div
          className="ui-wizard-info-box"
          role="note"
          data-testid="provider-profiles-workspace-scope-notice"
        >
          {t("workspaceScope.selectProjectForProfiles")}
        </div>
      ) : (
        <ScopedProfiles
          key={scope ?? USER_SCOPE}
          transport={transport}
          scope={scope}
          scopeLabel={
            scope === null ? "portée personnelle" : `projet « ${activeProject?.name ?? scope} »`
          }
          {...(openWizardRequest !== undefined ? { openWizardRequest } : {})}
          refreshProjects={() => {
            setProjectAttempt((value) => value + 1);
          }}
        />
      )}
    </section>
  );
}

const DEFAULT_DAEMON_REQUEST = { project_id: null, payload: {} };

function defaultProfileSettings(value: unknown) {
  const record = asRecord(value);
  const revision = readOptionalNumber(record, "revision");
  if (revision === null || !Object.hasOwn(record, "chat_default_profile"))
    throw new Error(t("ui.components.ProviderProfilesPanel.preference_modele_indisponib_6c102e"));
  const profile =
    record.chat_default_profile === null ? null : asRecord(record.chat_default_profile);
  return {
    revision,
    profileId: profile ? readOptionalString(profile, "profile_id") : null,
    profileVersion: profile ? readOptionalNumber(profile, "profile_version") : null,
  };
}

function createModeStorageKey(scope: string | null): string {
  return `unleash:provider-create-mode:${scope ?? USER_SCOPE}`;
}

function readPersistedCreateMode(scope: string | null): ProfileKind | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(createModeStorageKey(scope));
    return raw === "local" || raw === "cloud" ? raw : null;
  } catch {
    return null;
  }
}

function writePersistedCreateMode(scope: string | null, mode: ProfileKind | null): void {
  if (typeof window === "undefined") return;
  try {
    if (mode === null) {
      window.sessionStorage.removeItem(createModeStorageKey(scope));
    } else {
      window.sessionStorage.setItem(createModeStorageKey(scope), mode);
    }
  } catch {
    // Ignore storage restrictions.
  }
}

function matchesCompactViewport(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(max-width: 767px)").matches;
}

function ScopedProfiles({
  transport,
  scope,
  scopeLabel,
  openWizardRequest,
  refreshProjects,
}: {
  transport: TransportAdapter;
  scope: string | null;
  scopeLabel: string;
  openWizardRequest?: number;
  refreshProjects: () => void;
}) {
  useI18n();
  const target = useContext(NavigationTargetContext);
  const runtime = useRuntimeContext();
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const aifmManagedOnly = !runtime.allowLocalApiKeys;
  const managedModelsOnly = aifmManagedOnly || readOnlySession;
  const [targetNonce, setTargetNonce] = useState<number | null>(null);
  const [cursor, setCursor] = useState<string | null>(() => readUrlSearchParam("modelCursor"));
  const [selected, setSelected] = useState<ProviderProfileRow | null>(null);
  const [urlProfileId, setUrlProfileId] = useState<string | null>(() =>
    readUrlSearchParam("modelProfile"),
  );
  const [urlProfileLookup, setUrlProfileLookup] = useState<{
    readonly id: string;
    readonly status: "searching" | "missing";
  } | null>(null);
  const [pendingDeleteProfile, setPendingDeleteProfile] = useState<ProviderProfileRow | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [retryAttempt, setRetryAttempt] = useState<number | null>(null);
  const [selectedDetailAttempt, setSelectedDetailAttempt] = useState(0);
  const [creating, setCreatingState] = useState<ProfileKind | null>(() => {
    if (managedModelsOnly) return null;
    const fromUrl = readUrlSearchParam("modelCreate");
    const candidate: ProfileKind | null =
      fromUrl === "local" || fromUrl === "cloud" ? fromUrl : readPersistedCreateMode(scope);
    if (candidate === "cloud" && runtime.localOnlyEnforced) return null;
    return candidate;
  });
  const setCreating = useCallback(
    (next: ProfileKind | null) => {
      setCreatingState(next);
      writePersistedCreateMode(scope, next);
    },
    [scope],
  );
  const [isCompactViewport, setIsCompactViewport] = useState<boolean>(matchesCompactViewport);
  const [mobileAnalyticsOpen, setMobileAnalyticsOpen] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia("(max-width: 767px)");
    const handleChange = () => {
      setIsCompactViewport(mql.matches);
    };
    setIsCompactViewport(mql.matches);
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", handleChange);
      return () => {
        mql.removeEventListener("change", handleChange);
      };
    }
    return undefined;
  }, []);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardDraft, setWizardDraft] = useState<ProviderWizardInitialDraft | null>(null);
  const [mutatingRow, setMutatingRow] = useState(false);
  const [rowActionMessage, setRowActionMessage] = useState<string | null>(null);
  const [rowActionNeedsReconcile, setRowActionNeedsReconcile] = useState(false);
  const [optimisticRevokedIds, setOptimisticRevokedIds] = useState<Set<string>>(() => new Set());
  const [observedQualifiedRefs, setObservedQualifiedRefs] = useState<Set<string>>(() => new Set());
  const [cachedEagerDetails, setCachedEagerDetails] = useState<
    ReadonlyMap<string, { readonly attempt: number; readonly detail: ProfileDetail }>
  >(() => new Map());
  const handleEagerDetailLoaded = useCallback(
    (reference: string, detail: ProfileDetail) => {
      setCachedEagerDetails((current) => {
        const prev = current.get(reference);
        if (prev && prev.attempt === attempt && prev.detail === detail) return current;
        const next = new Map(current);
        next.set(reference, { attempt, detail });
        return next;
      });
    },
    [attempt],
  );
  const handleObservedQualification = useCallback((reference: string, qualified: boolean) => {
    setObservedQualifiedRefs((current) => {
      const has = current.has(reference);
      if (has === qualified) return current;
      const next = new Set(current);
      if (qualified) next.add(reference);
      else next.delete(reference);
      return next;
    });
  }, []);

  useEffect(() => {
    if (!managedModelsOnly && consumeWizardOpenRequest(transport, openWizardRequest)) {
      setWizardDraft(null);
      setWizardOpen(true);
    }
  }, [managedModelsOnly, openWizardRequest, transport]);
  const listRequest = useMemo<GuiQueryInput | null>(
    () =>
      workspaceScoped && scope === null
        ? null
        : { project_id: scope, payload: { limit: 50, after_profile_id: cursor } },
    [workspaceScoped, scope, cursor],
  );
  const profiles = useIpcRead(transport, "ListProviderProfiles", listRequest, profilePage, attempt);
  useEffect(() => {
    if (profiles.state === "ready" && optimisticRevokedIds.size > 0) {
      setOptimisticRevokedIds(new Set());
    }
  }, [optimisticRevokedIds.size, profiles.state]);
  const knownProfiles =
    profiles.state === "ready" ? profiles.data.profiles : profiles.previousData?.profiles;
  const defaultRequest = useMemo(
    () => ({
      project_id: scope,
      payload: { scope_kind: scope === null ? "user" : "project", scope_id: scope ?? "default" },
    }),
    [scope],
  );
  const defaultRead = useIpcRead(
    transport,
    "ReadSettings",
    knownProfiles?.length && (!workspaceScoped || scope !== null) ? defaultRequest : null,
    defaultProfileSettings,
    attempt,
  );
  const generation = useIpcRead(
    transport,
    "GetDaemonStatus",
    scope === null && defaultRead.state === "ready" ? DEFAULT_DAEMON_REQUEST : null,
    decodeDaemonMeta,
    attempt,
  );
  const defaultCommand = useSpaceCommand(transport, () => {
    setAttempt((value) => value + 1);
  });
  const settings = defaultRead.state === "ready" ? defaultRead.data : null;
  const aggregate =
    scope ?? (generation.state === "ready" ? generation.data.authorityGeneration : null);
  const canSetDefault = Boolean(
    !readOnlySession &&
    settings &&
    aggregate &&
    !isOrchestrationCommandLocked(defaultCommand.state),
  );
  const defaultDisabledReason = readOnlySession
    ? t("ui.components.ProviderProfilesPanel.session_en_lecture_seule_le__837068")
    : isOrchestrationCommandLocked(defaultCommand.state)
      ? t("ui.components.ProviderProfilesPanel.mise_a_jour_du_modele_par_de_49f0a9")
      : defaultRead.state === "loading" ||
          (scope === null && defaultRead.state === "ready" && generation.state === "loading")
        ? t("ui.components.ProviderProfilesPanel.lecture_de_la_preference_de__afb0d7")
        : defaultRead.state === "error" ||
            (scope === null && generation.state === "error") ||
            !settings ||
            !aggregate
          ? t("ui.components.ProviderProfilesPanel.preference_de_modele_indispo_ea9396")
          : null;
  function setDefault(profile: ProviderProfileRow) {
    if (!settings || !aggregate || !canSetDefault || profile.subjectStatus === "suspended") return;
    void defaultCommand.submit("SetSettings", {
      projectId: scope,
      aggregateId: aggregate,
      expectedRevision: settings.revision,
      payload: {
        scope_kind: scope === null ? "user" : "project",
        scope_id: scope ?? "default",
        patch: {
          chat_default_profile: {
            operation: "set",
            profile_id: profile.id,
            profile_version: profile.version,
          },
        },
      },
    });
  }
  const hasPendingModelTarget =
    target?.kind === "model" && target.projectId === scope && target.nonce !== targetNonce;
  const targetMatch = hasPendingModelTarget
    ? (knownProfiles?.find((profile) => profile.id === target.id) ?? null)
    : null;
  const missingTargetId =
    hasPendingModelTarget && profiles.state === "ready" && targetMatch === null ? target.id : null;
  const selectedProfile = hasPendingModelTarget
    ? targetMatch
    : (selected ??
      (urlProfileId
        ? (knownProfiles?.find((profile) => profile.id === urlProfileId) ?? null)
        : null));
  function selectProfile(profile: ProviderProfileRow) {
    setSelected(profile);
    setSelectedDetailAttempt(0);
    setUrlProfileId(profile.id);
    setUrlProfileLookup(null);
    setTargetNonce(target?.nonce ?? null);
  }

  useEffect(() => {
    if (urlProfileId === null || selected !== null || profiles.state !== "ready") {
      return;
    }
    const foundHere = profiles.data.profiles.find((profile) => profile.id === urlProfileId);
    if (foundHere) {
      setUrlProfileLookup(null);
      return;
    }
    let nextCursor = profiles.data.next;
    if (nextCursor === null) {
      setUrlProfileLookup({ id: urlProfileId, status: "missing" });
      setUrlProfileId(null);
      return;
    }
    let cancelled = false;
    const isCancelled = (): boolean => cancelled;
    setUrlProfileLookup({ id: urlProfileId, status: "searching" });
    void (async () => {
      let pagesChecked = 0;
      const seenCursors = new Set<string>();
      while (nextCursor !== null && !seenCursors.has(nextCursor) && pagesChecked < 20) {
        seenCursors.add(nextCursor);
        try {
          const res = await transport.executeQuery("ListProviderProfiles", {
            project_id: scope,
            payload: { limit: 50, after_profile_id: nextCursor },
          });
          if (isCancelled()) return;
          const page = profilePage(res.result);
          pagesChecked += 1;
          const matched = page.profiles.find((profile) => profile.id === urlProfileId);
          if (matched) {
            setCursor(nextCursor);
            setSelected(matched);
            setUrlProfileLookup(null);
            return;
          }
          nextCursor = page.next;
        } catch {
          if (isCancelled()) return;
          setUrlProfileLookup({ id: urlProfileId, status: "missing" });
          setUrlProfileId(null);
          return;
        }
      }
      if (!isCancelled()) {
        setUrlProfileLookup({ id: urlProfileId, status: "missing" });
        setUrlProfileId(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [profiles, scope, selected, transport, urlProfileId]);

  const cachedSelectedDetail =
    selectedProfile && selectedDetailAttempt === 0
      ? cachedEagerDetails.get(selectedProfile.reference)
      : undefined;
  const reusableSelectedDetail =
    cachedSelectedDetail && cachedSelectedDetail.attempt === attempt
      ? cachedSelectedDetail.detail
      : null;
  const selectedDetailRequest = useMemo<GuiQueryInput | null>(
    () =>
      selectedProfile && reusableSelectedDetail === null && (!workspaceScoped || scope !== null)
        ? {
            project_id: scope,
            payload: { profile_id: selectedProfile.id, profile_version: selectedProfile.version },
          }
        : null,
    [reusableSelectedDetail, scope, selectedProfile, workspaceScoped],
  );
  const selectedRawDetail = useIpcRead(
    transport,
    "GetProviderProfile",
    selectedDetailRequest,
    profileDetail,
    attempt + selectedDetailAttempt,
  );
  const selectedDetailRead: Reading<ProfileDetail> =
    reusableSelectedDetail !== null
      ? { state: "ready", data: reusableSelectedDetail }
      : selectedProfile &&
          selectedRawDetail.state === "ready" &&
          (selectedRawDetail.data.id !== selectedProfile.id ||
            selectedRawDetail.data.version !== selectedProfile.version ||
            selectedRawDetail.data.reference !== selectedProfile.reference)
        ? { state: "error" }
        : selectedRawDetail;
  const refreshSelectedDetail = useCallback(() => {
    setSelectedDetailAttempt((value) => value + 1);
  }, []);

  const syncedModelProfile =
    selectedProfile?.id ??
    (urlProfileId !== null &&
    (profiles.state !== "ready" || urlProfileLookup?.status === "searching")
      ? urlProfileId
      : null);

  useUrlSearchParamSync({
    modelProfile: syncedModelProfile,
    modelCursor: cursor,
    modelCreate: managedModelsOnly ? null : creating,
  });

  function moveToPage(after: string | null) {
    setCursor(after);
    setSelected(null);
    setUrlProfileId(null);
    setUrlProfileLookup(null);
  }

  function reload() {
    moveToPage(null);
    refreshProjects();
    setAttempt((value) => value + 1);
  }

  const allProfiles = useMemo(
    () => (profiles.state === "ready" ? profiles.data.profiles : (knownProfiles ?? [])),
    [profiles, knownProfiles],
  );
  const activeProfiles = useMemo(
    () =>
      allProfiles.filter(
        (profile) =>
          profile.subjectStatus !== "revoked" &&
          profile.subjectStatus !== "suspended" &&
          !optimisticRevokedIds.has(profile.id),
      ),
    [allProfiles, optimisticRevokedIds],
  );
  const suspendedProfiles = useMemo(
    () =>
      allProfiles.filter(
        (profile) => profile.subjectStatus === "suspended" && !optimisticRevokedIds.has(profile.id),
      ),
    [allProfiles, optimisticRevokedIds],
  );
  const revokedProfiles = useMemo(
    () =>
      allProfiles.filter(
        (profile) => profile.subjectStatus === "revoked" || optimisticRevokedIds.has(profile.id),
      ),
    [allProfiles, optimisticRevokedIds],
  );
  const isPaginatedView =
    cursor !== null || (profiles.state === "ready" && profiles.data.next !== null);
  const hasProfilesRead = profiles.state === "ready" || profiles.previousData !== undefined;
  const isStaleAnalytics = profiles.state !== "ready" && profiles.previousData !== undefined;
  const isRetryingRead =
    retryAttempt !== null && retryAttempt === attempt && profiles.state === "loading";
  const qualifiedCount = useMemo(
    () =>
      activeProfiles.filter(
        (profile) =>
          profile.qualification === "qualified" ||
          profile.qualification === "ready" ||
          observedQualifiedRefs.has(profile.reference),
      ).length,
    [activeProfiles, observedQualifiedRefs],
  );
  const checkedReferences = useMemo(() => {
    const refs = new Set<string>(cachedEagerDetails.keys());
    if (selectedProfile && selectedDetailRead.state === "ready") {
      refs.add(selectedProfile.reference);
    }
    return refs;
  }, [cachedEagerDetails, selectedDetailRead.state, selectedProfile]);
  const verifiedActiveCount = useMemo(
    () =>
      activeProfiles.filter(
        (profile) =>
          profile.qualification === "not_required" ||
          profile.qualification === "qualified" ||
          profile.qualification === "ready" ||
          observedQualifiedRefs.has(profile.reference) ||
          checkedReferences.has(profile.reference),
      ).length,
    [activeProfiles, checkedReferences, observedQualifiedRefs],
  );
  const qualifiedSummary =
    activeProfiles.length > 0
      ? verifiedActiveCount < activeProfiles.length
        ? qualifiedCount > 1
          ? t("ui.components.ProviderProfilesPanel.readyOutOfVerifiedPlural", {
              ready: String(qualifiedCount),
              verified: String(verifiedActiveCount),
              verifiedLabel:
                verifiedActiveCount > 1
                  ? t("ui.components.ProviderProfilesPanel.verifiedProfilesPlural")
                  : t("ui.components.ProviderProfilesPanel.verifiedProfilesSingular"),
              active: String(activeProfiles.length),
            })
          : t("ui.components.ProviderProfilesPanel.readyOutOfVerifiedSingular", {
              ready: String(qualifiedCount),
              verified: String(verifiedActiveCount),
              verifiedLabel:
                verifiedActiveCount > 1
                  ? t("ui.components.ProviderProfilesPanel.verifiedProfilesPlural")
                  : t("ui.components.ProviderProfilesPanel.verifiedProfilesSingular"),
              active: String(activeProfiles.length),
            })
        : activeProfiles.length > 1
          ? t("ui.components.ProviderProfilesPanel.qualifiedOfActivePlural", {
              ready: String(qualifiedCount),
              active: String(activeProfiles.length),
            })
          : t("ui.components.ProviderProfilesPanel.qualifiedOfActiveSingular", {
              ready: String(qualifiedCount),
              active: String(activeProfiles.length),
            })
      : t("ui.components.ProviderProfilesPanel.aucun_profil_actif_90d8c2");
  const selectedIsRevoked =
    selectedProfile !== null &&
    (selectedProfile.subjectStatus === "revoked" || optimisticRevokedIds.has(selectedProfile.id));
  const selectedIsSuspended =
    selectedProfile !== null &&
    selectedProfile.subjectStatus === "suspended" &&
    !optimisticRevokedIds.has(selectedProfile.id);

  async function duplicateProfile(profile: ProviderProfileRow) {
    if (mutatingRow || readOnlySession || managedModelsOnly) {
      if (readOnlySession) {
        setRowActionMessage(
          t("ui.components.ProviderProfilesPanel.session_en_lecture_seule_la__82f44a"),
        );
      }
      return;
    }
    setMutatingRow(true);
    setRowActionMessage(null);
    setRowActionNeedsReconcile(false);
    try {
      const detailRes = await transport.executeQuery("GetProviderProfile", {
        project_id: scope,
        payload: { profile_id: profile.id, profile_version: profile.version },
      });
      const detail = profileDetail(detailRes.result);
      const effectivePlacement =
        detail.placementClass ??
        profile.placementClass ??
        ((detail.dataLocality ?? profile.dataLocality) === "local_only"
          ? "local_loopback"
          : "self_hosted_private");
      if (runtime.localOnlyEnforced && effectivePlacement === "external_cloud") {
        setRowActionMessage(
          t("ui.components.ProviderProfilesPanel.mode_airgap_actif_impossible_ba05a1"),
        );
        return;
      }
      const rawDetail = asRecord(detailRes.result);
      const rawAuth = asOptionalRecord(rawDetail.auth);
      const rawTls = asOptionalRecord(rawDetail.tls);
      const rawPricing = asOptionalRecord(rawDetail.pricing);
      const requiresSecretAuth =
        effectivePlacement === "external_cloud" || (rawAuth !== null && rawAuth.kind !== "none");
      if (requiresSecretAuth) {
        setRowActionMessage(
          t("ui.components.ProviderProfilesPanel.les_profils_authentifies_par_9f791c"),
        );
        return;
      }
      const preset = findPresetByIdOrKind(profile.provider);
      const resolvedInflight = detail.maxInflight ?? profile.maxInflight;
      // AUI-0729 : ProviderProfileView omet endpoint et limits (données privées de liaison).
      // Ne jamais substituer silencieusement le port 11434 d'Ollama ni des limites inventées :
      // ouvrir l'assistant pré-rempli pour confirmation explicite par l'opérateur.
      if (!detail.endpoint || resolvedInflight === null) {
        setWizardDraft({
          providerKind: profile.provider,
          endpoint: detail.endpoint ?? preset?.defaultEndpoint ?? null,
          model: profile.model,
          placementClass: effectivePlacement,
          maxInflight: resolvedInflight ?? preset?.defaultMaxInflight ?? 2,
          nameHint: `${profileDisplayName(profile)} (copie)`,
        });
        setWizardOpen(true);
        setRowActionMessage(
          t("ui.components.ProviderProfilesPanel.verifiez_l_adresse_et_les_li_5ddd0b"),
        );
        return;
      }
      const baseName = profileDisplayName(profile);
      const copyLabel = sanitizeProfileLabelHeader(`${baseName} (copie)`);
      const nextHeaders: Record<string, string> = { ...detail.extraHeaders };
      if (copyLabel.length > 0) {
        nextHeaders[PROFILE_LABEL_HEADER] = copyLabel;
      }
      const isLocal =
        effectivePlacement === "local_loopback" ||
        (detail.dataLocality ?? profile.dataLocality) === "local_only";
      const payload: Record<string, unknown> = {
        provider_kind: profile.provider,
        dialect: {
          kind:
            preset?.dialect ??
            (profile.provider === "ollama" ? "ollama_chat" : "openai_chat_completions"),
          version: 1,
        },
        endpoint: detail.endpoint,
        model: profile.model,
        locality: isLocal ? "local_only" : "approved_remote",
        placement_class: effectivePlacement,
        server_management: "user_managed",
        auth: { kind: "none" },
        limits: {
          ...DEFAULT_PROVIDER_LIMITS,
          max_inflight: resolvedInflight,
        },
        declared_capabilities: [...detail.declaredCapabilities],
        pricing: rawPricing ?? { kind: "none_local" },
      };
      if (rawTls && Object.keys(rawTls).length > 0) {
        payload.tls = rawTls;
      } else if (detail.tls && Object.keys(detail.tls).length > 0) {
        payload.tls = detail.tls;
      }
      if (Object.keys(nextHeaders).length > 0) {
        payload.extra_headers = nextHeaders;
      }
      const commandId = newUuid();
      try {
        const receipt = await transport.submitCommand("SetProviderProfile", {
          project_id: scope,
          aggregate_id: newUuid(),
          command_id: commandId,
          expected_revision: 0,
          payload,
        });
        if (receipt.state === "blocked" || receipt.state === "rejected") {
          setRowActionMessage(
            t("ui.components.ProviderProfilesPanel.impossible_de_dupliquer_auto_c64b53"),
          );
          return;
        }
        if (receipt.state === "completed") {
          setRowActionMessage(
            t("ui.components.ProviderProfilesPanel.profil_p0_duplique_et_confir_1d8891", {
              p0: copyLabel || profile.model,
            }),
          );
        } else {
          setRowActionMessage(
            t("ui.components.ProviderProfilesPanel.demande_de_duplication_enreg_185c67", {
              p0: receipt.receipt_id,
            }),
          );
        }
        reload();
      } catch {
        setRowActionNeedsReconcile(true);
        setRowActionMessage(
          t("ui.components.ProviderProfilesPanel.resultat_de_la_duplication_i_767b46", {
            p0: commandId,
          }),
        );
      }
    } catch {
      setRowActionMessage(
        t("ui.components.ProviderProfilesPanel.impossible_de_lire_le_profil_1c8bce"),
      );
    } finally {
      setMutatingRow(false);
    }
  }

  async function deleteProfile(profile: ProviderProfileRow) {
    if (mutatingRow || readOnlySession || managedModelsOnly) {
      if (readOnlySession) {
        setRowActionMessage(
          t("ui.components.ProviderProfilesPanel.session_en_lecture_seule_le__426b72"),
        );
      }
      return;
    }
    setMutatingRow(true);
    setRowActionMessage(null);
    setRowActionNeedsReconcile(false);
    const commandId = newUuid();
    try {
      const receipt = await transport.submitCommand("RevokeSubject", {
        project_id: scope,
        aggregate_id: profile.id,
        command_id: commandId,
        expected_revision: 0,
        payload: {
          subject_kind: "provider_profile",
          subject_id: profile.id,
          scope_kind: scope ? "project" : "global",
          scope_id: scope ?? "global",
          reason: "Profil retiré par l’opérateur",
        },
      });
      if (receipt.state === "blocked" || receipt.state === "rejected") {
        setRowActionMessage(
          t("ui.components.ProviderProfilesPanel.le_retrait_du_profil_a_ete_r_e3ef46"),
        );
        return;
      }
      if (selected?.id === profile.id) {
        setSelected(null);
        setUrlProfileId(null);
      }
      if (receipt.state === "completed") {
        setOptimisticRevokedIds((prev) => new Set(prev).add(profile.id));
        setRowActionMessage(
          t("ui.components.ProviderProfilesPanel.profil_p0_retire_et_confirme_63c87e", {
            p0: profileDisplayName(profile),
          }),
        );
      } else {
        setRowActionMessage(
          t("ui.components.ProviderProfilesPanel.demande_de_retrait_enregistr_b286ff", {
            p0: receipt.receipt_id,
          }),
        );
      }
      reload();
    } catch {
      setRowActionNeedsReconcile(true);
      setRowActionMessage(
        t("ui.components.ProviderProfilesPanel.resultat_du_retrait_incertai_8d7a79", {
          p0: commandId,
        }),
      );
    } finally {
      setMutatingRow(false);
    }
  }

  return (
    <>
      {aifmManagedOnly ? (
        <div
          className="ui-wizard-info-box space-mb-2"
          role="note"
          data-testid="managed-models-aifm-notice"
        >
          <Cpu size={16} strokeWidth={1.85} aria-hidden="true" />
          <span>
            <strong>
              {t("ui.components.ProviderProfilesPanel.modeles_geres_par_votre_orga_8e2b6a")}
            </strong>{" "}
            {t("ui.components.ProviderProfilesPanel.les_cles_api_locales_sont_de_6ea061")}{" "}
            {readOnlySession
              ? t("ui.components.ProviderProfilesPanel.session_en_lecture_seule_ea59d4")
              : ""}
          </span>
        </div>
      ) : readOnlySession ? (
        <div
          className="ui-wizard-info-box space-mb-2"
          role="note"
          data-testid="readonly-models-notice"
        >
          <ShieldCheck size={16} strokeWidth={1.85} aria-hidden="true" />
          <span>
            <strong>
              {t("ui.components.ProviderProfilesPanel.session_en_lecture_seule_063dab")}
            </strong>{" "}
            {t("ui.components.ProviderProfilesPanel.la_creation_la_duplication_l_70b638")}{" "}
          </span>
        </div>
      ) : null}
      <div className="provider-settings-actions">
        {!managedModelsOnly ? (
          <>
            <Button
              className="control-button control-button-primary"
              data-testid="provider-wizard-open"
              onPress={() => {
                setWizardDraft(null);
                setWizardOpen(true);
              }}
            >
              <PlusCircle size={15} strokeWidth={1.85} aria-hidden="true" />
              <span>
                {t("ui.components.ProviderProfilesPanel.assistant_d_ajout_de_fournis_728adc")}
              </span>
            </Button>
            {creating !== null ? (
              <Button
                className="control-button"
                onPress={() => {
                  setCreating(null);
                }}
                data-testid="provider-profiles-btn-fermer-l-ajout-cloud"
              >
                {creating === "cloud"
                  ? t("ui.components.ProviderProfilesPanel.fermer_l_ajout_cloud_646d5e")
                  : t("ui.components.ProviderProfilesPanel.fermer_l_ajout_86e47a")}
              </Button>
            ) : null}
            <ActionOverflowMenu
              label={t("ui.components.ProviderProfilesPanel.plus_d_actions_profils_096e14")}
              triggerLabel="Plus"
              testId="provider-settings-overflow"
              items={((): ActionOverflowMenuItem[] => {
                const items: ActionOverflowMenuItem[] = [
                  {
                    id: "manual-local",
                    testId: "provider-manual-local",
                    label:
                      creating === "local" ? "Fermer l’ajout local" : "Ajouter un profil local",
                    icon: <HardDrive size={14} strokeWidth={1.85} />,
                    onAction: () => {
                      setCreating(creating === "local" ? null : "local");
                    },
                  },
                ];
                if (!runtime.localOnlyEnforced) {
                  items.push({
                    id: "manual-cloud",
                    testId: "provider-manual-cloud",
                    label:
                      creating === "cloud" ? "Fermer l’ajout cloud" : "Ajouter un profil cloud",
                    icon: <Cloud size={14} strokeWidth={1.85} />,
                    onAction: () => {
                      setCreating(creating === "cloud" ? null : "cloud");
                    },
                  });
                }
                items.push({
                  id: "refresh-profiles",
                  label: "Actualiser les profils",
                  icon: <RefreshCw size={14} strokeWidth={1.85} />,
                  separatorBefore: true,
                  onAction: reload,
                });
                return items;
              })()}
            />
          </>
        ) : (
          <Button
            className="control-button"
            onPress={reload}
            data-testid="provider-profiles-btn-actualiser-les-profils"
          >
            {t("ui.components.ProviderProfilesPanel.actualiser_les_profils_ae4214")}{" "}
          </Button>
        )}
      </div>
      {rowActionMessage ? (
        <div
          className="space-actions"
          role="status"
          data-testid="provider-profiles-alert-relire-les-profils"
        >
          <p className="space-muted">{rowActionMessage}</p>
          {rowActionNeedsReconcile ? (
            <Button
              className="control-button"
              onPress={() => {
                setRowActionNeedsReconcile(false);
                reload();
              }}
              data-testid="provider-profiles-btn-relire-les-profils"
            >
              {t("ui.components.ProviderProfilesPanel.relire_les_profils_3671a8")}{" "}
            </Button>
          ) : null}
        </div>
      ) : null}
      {!managedModelsOnly ? (
        <>
          <ProviderSetupWizard
            isOpen={wizardOpen}
            onClose={() => {
              setWizardOpen(false);
              setWizardDraft(null);
            }}
            transport={transport}
            scope={scope}
            onSaved={() => {
              setWizardDraft(null);
              reload();
            }}
            existingProfiles={activeProfiles}
            initialDraft={wizardDraft}
          />
          {creating === "local" ? (
            <LocalProviderProfileForm
              transport={transport}
              scope={scope}
              onSaved={() => {
                clearLocalProviderDraft(scope);
                writePersistedCreateMode(scope, null);
                reload();
              }}
              profiles={activeProfiles}
            />
          ) : null}
          {creating === "cloud" ? (
            <CloudProviderProfileForm
              transport={transport}
              scope={scope}
              onSaved={() => {
                writePersistedCreateMode(scope, null);
                reload();
              }}
              suggestedModels={activeProfiles}
            />
          ) : null}
        </>
      ) : null}

      {hasProfilesRead && !isCompactViewport ? (
        <>
          {isPaginatedView && activeProfiles.length > 0 ? (
            <p className="space-muted" role="status" data-testid="provider-fleet-page-scope">
              {t("ui.components.ProviderProfilesPanel.statistiques_calculees_sur_c_9d2cb2")}
              {String(activeProfiles.length)}{" "}
              {t("ui.components.ProviderProfilesPanel.profils_affiches_d_autres_pa_af101e")}{" "}
            </p>
          ) : null}
          {isStaleAnalytics ? (
            <p className="space-muted" role="status" data-testid="provider-analytics-stale-notice">
              {t("ui.components.ProviderProfilesPanel.actualisation_echouee_les_gr_292d54")}{" "}
            </p>
          ) : null}
          <div className="ui-analytics-grid">
            {activeProfiles.length > 0 ? (
              <ProviderFleetChart
                profiles={activeProfiles}
                qualifiedReferences={observedQualifiedRefs}
                checkedReferences={checkedReferences}
                suspendedCount={suspendedProfiles.length}
              />
            ) : null}
            <ModelCostComparisonChart profiles={activeProfiles} />
          </div>
        </>
      ) : null}

      {hasProfilesRead && isCompactViewport ? (
        <p
          className="space-muted provider-qualified-summary"
          data-testid="provider-qualified-summary"
        >
          {t("ui.components.ProviderProfilesPanel.synthese_0b6aae")}{" "}
          <strong>{qualifiedSummary}</strong>
        </p>
      ) : null}

      {missingTargetId ? (
        <div className="space-warning-box" role="alert" data-testid="provider-missing-target">
          <span>
            {t("ui.components.ProviderProfilesPanel.le_modele_cible_9a6df2")}
            <code>{missingTargetId}</code>
            {t("ui.components.ProviderProfilesPanel.est_introuvable_sur_cette_pa_6623d0")}{" "}
          </span>
        </div>
      ) : null}

      {urlProfileLookup?.status === "missing" ? (
        <div className="space-warning-box" role="alert" data-testid="provider-missing-url-profile">
          <span>
            {t("ui.components.ProviderProfilesPanel.le_profil_demande_dans_l_adr_a82eb6")}
            <code>{urlProfileLookup.id}</code>
            {t("ui.components.ProviderProfilesPanel.est_introuvable_dans_cette_p_257e7c")}{" "}
          </span>
        </div>
      ) : null}

      {selectedIsRevoked ? (
        <div
          className="space-warning-box"
          role="status"
          data-testid="provider-revoked-target-notice"
        >
          <span>
            {t("ui.components.ProviderProfilesPanel.le_profil_cible_13b1d5")}{" "}
            {profileDisplayName(selectedProfile)}{" "}
            {t("ui.components.ProviderProfilesPanel.a_ete_retire_consultation_se_06e1e4")}{" "}
          </span>
        </div>
      ) : null}

      {selectedIsSuspended ? (
        <div
          className="space-warning-box"
          role="status"
          data-testid="provider-suspended-target-notice"
        >
          <span>
            {t("ui.components.ProviderProfilesPanel.le_profil_cible_13b1d5")}{" "}
            {profileDisplayName(selectedProfile)}{" "}
            {t("ui.components.ProviderProfilesPanel.est_actuellement_suspendu_et_3492ae")}{" "}
          </span>
        </div>
      ) : null}

      <div className="provider-layout">
        <div className="provider-list-region">
          {listRequest !== null && profiles.state === "loading" ? (
            <p role="status" data-testid="provider-profiles-alert-nouvelle-tentative-de-lectur">
              {isRetryingRead
                ? t("ui.components.ProviderProfilesPanel.nouvelle_tentative_de_lectur_2d1922")
                : t("ui.components.ProviderProfilesPanel.lecture_des_profils_c76ad9")}
            </p>
          ) : null}
          {profiles.state === "error" ? (
            <div
              className="space-error-box provider-profiles-error-box"
              role="alert"
              data-testid="provider-profiles-error"
            >
              <div className="provider-profiles-error-head">
                <AlertCircle size={16} strokeWidth={2} aria-hidden="true" />
                <strong>
                  {t("ui.components.ProviderProfilesPanel.echec_de_lecture_des_profils_c16e2e")}
                </strong>
              </div>
              <span>
                {t("ui.components.ProviderProfilesPanel.impossible_de_lire_les_profi_fc6580")}
              </span>
              <div className="space-actions">
                <Button
                  className="control-button"
                  data-testid="provider-profiles-retry"
                  onPress={() => {
                    setRetryAttempt(attempt + 1);
                    reload();
                  }}
                >
                  {t("ui.components.ProviderProfilesPanel.reessayer_la_lecture_709fcc")}{" "}
                </Button>
              </div>
            </div>
          ) : null}
          {profiles.state === "ready" ? (
            activeProfiles.length === 0 ? (
              <EmptyState
                icon={<Cpu size={20} strokeWidth={1.75} />}
                title={t("ui.components.ProviderProfilesPanel.aucun_profil_dans_cette_port_e0276a")}
                description={
                  aifmManagedOnly
                    ? t("ui.components.ProviderProfilesPanel.aucun_modele_provisionne_dan_45ff20")
                    : readOnlySession
                      ? t("ui.components.ProviderProfilesPanel.aucun_profil_configure_dans__4c22ac")
                      : runtime.localOnlyEnforced
                        ? t(
                            "ui.components.ProviderProfilesPanel.ajoutez_un_modele_local_olla_3bb949",
                          )
                        : t(
                            "ui.components.ProviderProfilesPanel.ajoutez_un_modele_local_olla_063ad4",
                          )
                }
                testId="provider-profiles-empty-aucun-profil-dans-cette-port"
              />
            ) : (
              <ul
                className="provider-list"
                data-testid="provider-profiles-list"
                aria-label={t("ui.components.ProviderProfilesPanel.profils_configures_bba3db")}
              >
                {activeProfiles.map((profile) => {
                  const rowSelected = selectedProfile?.reference === profile.reference;
                  return (
                    <ProfileRow
                      key={profile.reference}
                      profile={profile}
                      scope={scope}
                      transport={transport}
                      eagerDetail={activeProfiles.length <= 3}
                      selected={rowSelected}
                      sharedRead={rowSelected ? selectedDetailRead : undefined}
                      onRefreshShared={rowSelected ? refreshSelectedDetail : undefined}
                      isDefault={
                        settings?.profileId === profile.id &&
                        settings.profileVersion === profile.version
                      }
                      canSetDefault={canSetDefault}
                      defaultDisabledReason={defaultDisabledReason}
                      canMutate={!readOnlySession && !managedModelsOnly}
                      readOnly={readOnlySession}
                      mutating={mutatingRow}
                      onSetDefault={() => {
                        setDefault(profile);
                      }}
                      onSelect={() => {
                        selectProfile(profile);
                      }}
                      onDuplicate={() => {
                        void duplicateProfile(profile);
                      }}
                      onDelete={() => {
                        if (readOnlySession || managedModelsOnly) return;
                        setPendingDeleteProfile(profile);
                      }}
                      onObservedQualification={handleObservedQualification}
                      onEagerDetailLoaded={handleEagerDetailLoaded}
                    />
                  );
                })}
              </ul>
            )
          ) : null}
          {suspendedProfiles.length > 0 ? (
            <details
              className="local-disclosure space-mt-2"
              open
              data-testid="provider-suspended-profiles"
            >
              <summary data-testid="provider-profiles-disclosure-suspendus">
                {t("ui.components.ProviderProfilesPanel.suspendus_fa0fdf")}
                {String(suspendedProfiles.length)})
              </summary>
              <ul
                className="space-list space-mt-1"
                aria-label={t("ui.components.ProviderProfilesPanel.profils_suspendus_e4afb1")}
              >
                {suspendedProfiles.map((p) => (
                  <li key={p.reference} className="space-list-row">
                    <span>
                      {profileDisplayName(p)} · {providerLabel(p.provider)}
                    </span>
                    <span
                      className="badge badge-attention"
                      data-testid="provider-profiles-badge-suspendu-3"
                    >
                      Suspendu
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          {revokedProfiles.length > 0 ? (
            <details className="local-disclosure space-mt-2">
              <summary data-testid="provider-profiles-disclosure-profils-retires">
                {t("ui.components.ProviderProfilesPanel.profils_retires_dc179e")}
                {String(revokedProfiles.length)})
              </summary>
              <ul className="space-list space-mt-1">
                {revokedProfiles.map((p) => (
                  <li key={p.reference} className="space-list-row">
                    <span>
                      {profileDisplayName(p)} · {providerLabel(p.provider)}
                    </span>
                    <span className="badge" data-testid="provider-profiles-badge-retire-2">
                      {t("ui.components.InspectorPanel.retire_37523b")}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          <div className="provider-pagination">
            {cursor !== null ? (
              <Button
                className="control-button"
                onPress={() => {
                  moveToPage(null);
                }}
                data-testid="provider-profiles-btn-premiere-page"
              >
                {t("ui.components.ProviderProfilesPanel.premiere_page_809f48")}{" "}
              </Button>
            ) : null}
            {profiles.state === "ready" &&
            profiles.data.next !== null &&
            profiles.data.next !== cursor ? (
              <Button
                className="control-button"
                onPress={() => {
                  moveToPage(profiles.data.next);
                }}
                data-testid="provider-profiles-btn-profils-suivants"
              >
                {t("ui.components.ProviderProfilesPanel.profils_suivants_8e6e44")}{" "}
              </Button>
            ) : null}
          </div>
        </div>
        {selectedProfile ? (
          <SelectedProfile
            key={selectedProfile.reference}
            profile={selectedProfile}
            scope={scope}
            transport={transport}
            read={selectedDetailRead}
            refresh={refreshSelectedDetail}
            readOnly={readOnlySession}
          />
        ) : null}
      </div>
      {hasProfilesRead && isCompactViewport ? (
        <details
          className="local-disclosure provider-analytics-disclosure"
          data-testid="provider-analytics-disclosure"
          open={mobileAnalyticsOpen}
          onToggle={(event) => {
            setMobileAnalyticsOpen(event.currentTarget.open);
          }}
        >
          <summary data-testid="provider-profiles-disclosure-synthese-flotte-et-couts">
            {t("ui.components.ProviderProfilesPanel.synthese_flotte_et_couts_f37df7")}
            {qualifiedSummary})
          </summary>
          {isPaginatedView && activeProfiles.length > 0 ? (
            <p className="space-muted" role="status" data-testid="provider-fleet-page-scope">
              {t("ui.components.ProviderProfilesPanel.statistiques_calculees_sur_c_9d2cb2")}
              {String(activeProfiles.length)}{" "}
              {t("ui.components.ProviderProfilesPanel.profils_affiches_d_autres_pa_af101e")}{" "}
            </p>
          ) : null}
          {isStaleAnalytics ? (
            <p className="space-muted" role="status" data-testid="provider-analytics-stale-notice">
              {t("ui.components.ProviderProfilesPanel.actualisation_echouee_les_gr_292d54")}{" "}
            </p>
          ) : null}
          <div className="ui-analytics-grid">
            {activeProfiles.length > 0 ? (
              <ProviderFleetChart
                profiles={activeProfiles}
                qualifiedReferences={observedQualifiedRefs}
                checkedReferences={checkedReferences}
                suspendedCount={suspendedProfiles.length}
              />
            ) : null}
            <ModelCostComparisonChart profiles={activeProfiles} />
          </div>
        </details>
      ) : null}
      {defaultRead.state === "error" ? (
        <p className="space-muted">
          {t("ui.components.ProviderProfilesPanel.preference_de_modele_indispo_4ee4fd")}{" "}
        </p>
      ) : null}
      <InlineConfirmDialog
        open={pendingDeleteProfile !== null}
        title={t("ui.components.ProviderProfilesPanel.retirer_ce_profil_de_modele_09762d")}
        description={
          pendingDeleteProfile
            ? `Le profil « ${profileDisplayName(pendingDeleteProfile)} » (modèle ${pendingDeleteProfile.model}, version ${String(pendingDeleteProfile.version)}, ${scopeLabel})${
                settings?.profileId === pendingDeleteProfile.id &&
                settings.profileVersion === pendingDeleteProfile.version
                  ? " — actuellement défini par défaut —"
                  : ""
              } sera révoqué et ne pourra plus être utilisé dans vos conversations.`
            : ""
        }
        confirmLabel={t("ui.components.ProviderProfilesPanel.confirmer_le_retrait_832b24")}
        isPending={mutatingRow}
        testId="provider-delete-confirm-dialog"
        onConfirm={() => {
          const targetProfile = pendingDeleteProfile;
          setPendingDeleteProfile(null);
          if (targetProfile) {
            void deleteProfile(targetProfile);
          }
        }}
        onCancel={() => {
          setPendingDeleteProfile(null);
        }}
      />
      <CommandFeedbackBox
        state={defaultCommand.state}
        testId="provider-default-feedback"
        onRetryPreserved={() => {
          void defaultCommand.retryPreserved();
        }}
        onInspectReceipt={() => {
          void defaultCommand.inspectReceipt();
        }}
      />
    </>
  );
}
