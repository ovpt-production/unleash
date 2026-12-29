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
import { useRuntimeContext } from "../ipc/runtimeContext";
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

const PHASE_LABELS = new Map([
  ["validate_config", "Configuration"],
  ["connect", "Connexion"],
  ["inventory", "Inventaire"],
  ["generation_probe", "Génération"],
]);

function qualificationLabel(value: string) {
  if (value === "required") return "Qualification requise";
  if (value === "qualified" || value === "ready") return "Prêt";
  return "Qualification non renseignée";
}

function providerCaption(
  provider: string,
  locality: ProviderDataLocality | null,
  placement?: ProviderPlacementClass | null,
) {
  const name = providerLabel(provider);
  if (placement === "self_hosted_private") return name + " · Auto-hébergé privé";
  if (locality === "local_only") return name + " · Local uniquement";
  if (locality === "approved_remote") return name + " · Distant autorisé (cloud possible)";
  return name + " · Localité non renseignée";
}

const OUTCOME_LABELS = new Map([
  ["complete", "Génération terminée"],
  ["refusal", "Génération refusée"],
  ["truncated", "Génération tronquée"],
  ["invalid_contract", "Sortie incompatible avec le contrat"],
  ["connected", "Connexion observée"],
  ["inventory_observed", "Inventaire observé"],
  ["validated", "Configuration validée"],
  ["generation_observed", "Génération observée"],
  ["succeeded", "Réussie"],
  ["refused", "Refusée"],
  ["pending", "En attente"],
  ["unknown", "Inconnue"],
  ["failed", "Échouée"],
]);

function observationLabel(phase: string, status: string) {
  return (
    OUTCOME_LABELS.get(status) ?? (PHASE_LABELS.get(phase) ?? "Sonde") + " · Résultat enregistré"
  );
}

const MODELS_PER_PAGE = 25;

function InventoryModels({ models }: { models: InventoryModel[] }) {
  const [page, setPage] = useState(0);
  if (models.length === 0) {
    return <p className="provider-inventory">Aucun modèle dans cet inventaire.</p>;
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
          >
            Modèles précédents
          </Button>
          <Button
            className="control-button"
            isDisabled={page + 1 === pageCount}
            onPress={() => {
              setPage(page + 1);
            }}
          >
            Modèles suivants
          </Button>
          <span role="status">
            Page {page + 1} sur {pageCount}
          </span>
        </div>
      ) : null}
      <ul aria-label="Modèles observés">
        {models
          .slice(start, start + MODELS_PER_PAGE)
          .map(({ name, format, quantization }, index) => (
            <li key={start + index}>
              <span>{name.trim() === "" ? "Nom non renseigné" : name}</span>
              {format !== null || quantization !== null ? (
                <small className="provider-model-details">
                  {format === null ? null : <span>Format {format}</span>}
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
    start: "Tester la connexion",
    resume: "Reprendre le test de connexion",
    readResult: "Relire le résultat du test de connexion",
    pending: "Test de connexion en cours…",
    unconfirmed: "Demande de connexion non confirmée.",
    refused: "Connexion refusée.",
    missing: "Résultat de ce test de connexion indisponible.",
    observed: "Connexion enregistrée.",
  },
  inventory: {
    mandate: "d’inventaire",
    start: "Lancer l’inventaire",
    resume: "Reprendre l’inventaire",
    readResult: "Relire le résultat de l’inventaire",
    pending: "Demande d’inventaire en cours…",
    unconfirmed: "Demande d’inventaire non confirmée.",
    refused: "Inventaire refusé.",
    missing: "Résultat de cet inventaire indisponible.",
    observed: "Inventaire enregistré.",
  },
  generation_probe: {
    mandate: "de génération",
    start: "Lancer la sonde de génération",
    resume: "Reprendre la sonde de génération",
    readResult: "Relire le résultat de la sonde de génération",
    pending: "Sonde de génération en cours…",
    unconfirmed: "Demande de sonde de génération non confirmée.",
    refused: "Sonde de génération refusée.",
    missing: "Résultat de cette sonde de génération indisponible.",
    observed: "Génération observée et enregistrée.",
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
    opened ? request : null,
    decodeMandates,
    attempt,
  );
  const probe = useProfileProbe(transport, phase, read, refresh);
  const profile = read.state === "ready" ? read.data : null;
  const available =
    mandates.state === "ready" && profile !== null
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
  const actionBlocked = readOnly || suspended;
  const grantFeedback = (() => {
    if (grantStatus.kind === "idle") return null;
    if (grantStatus.kind === "refused" || grantStatus.kind === "error") {
      return grantStatus.message;
    }
    if (mandates.state === "loading") {
      return "Demande d’autorisation enregistrée — vérification du mandat actif en cours…";
    }
    if (mandates.state === "error") {
      return "Demande enregistrée, mais la relecture des mandats actifs a échoué. Actualisez les mandats avant de lancer le test.";
    }
    const confirmed =
      available.some((mandate) => mandate.reference === grantStatus.receiptId) ||
      selected !== undefined;
    if (confirmed) {
      return "Mandat temporaire confirmé et actif. Vous pouvez lancer le test.";
    }
    return grantStatus.receiptState === "accepted"
      ? "Demande d’autorisation acceptée, en attente de confirmation dans les mandats actifs. Actualisez les mandats."
      : "Demande enregistrée, mais aucun mandat actif correspondant n’a été retrouvé. Actualisez les mandats ou demandez à un administrateur.";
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
          message: "Impossible d’identifier la session opérateur pour émettre ce mandat.",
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
          message:
            "L’émission du mandat a été refusée par la politique active. Demandez à un administrateur sécurité.",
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
        message:
          "Impossible d’accorder ce mandat automatiquement. Demandez à un administrateur habilité.",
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
        isPending={opened && mandates.state === "loading"}
        onPress={() => {
          setReference("");
          setGrantStatus({ kind: "idle" });
          setAttempt((value) => value + 1);
        }}
      >
        {opened ? "Actualiser les mandats" : "Choisir un mandat"} {labels.mandate}
      </Button>
      {opened && mandates.state === "loading" ? <p role="status">Lecture des mandats…</p> : null}
      {opened && mandates.state === "error" ? (
        <p role="alert">Impossible de lire les mandats {labels.mandate}.</p>
      ) : null}
      {mandates.state === "ready" && profile && available.length === 0 ? (
        <div className="space-stack">
          <p className="space-muted">
            {actionBlocked
              ? `Aucun mandat ${labels.mandate} disponible pour cette version. Seul un administrateur ou opérateur en écriture peut accorder une autorisation de test.`
              : `Aucun mandat ${labels.mandate} actif pour cette version. Accordez une autorisation temporaire ci-dessous (ou demandez à un administrateur sécurité).`}
          </p>
          {!actionBlocked ? (
            <Button
              className="control-button"
              isPending={granting}
              isDisabled={granting}
              onPress={() => {
                void issueShortMandate();
              }}
            >
              {granting ? "Autorisation en cours…" : `Accorder un mandat ${labels.mandate}`}
            </Button>
          ) : null}
        </div>
      ) : null}
      {grantFeedback ? <p role="status">{grantFeedback}</p> : null}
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
        >
          {probe.needsRead ? labels.readResult : canRetry ? labels.resume : labels.start}
        </Button>
      ) : null}
      {probe.state === "submitting" ? <p role="status">{labels.pending}</p> : null}
      {canRetry ? <p role="alert">{labels.unconfirmed}</p> : null}
      {probe.state === "refused" || probe.terminalFailureOutcome?.outcome === "refused" ? (
        <p role="alert">{labels.refused}</p>
      ) : null}
      {probe.terminalFailureOutcome?.outcome === "failed" ? (
        <p role="alert">Sonde terminée en échec. Consultez le résultat ci-dessous.</p>
      ) : null}
      {probe.terminalUnknownOutcome ? (
        <p role="alert">Résultat de cette sonde inconnu. Relisez avant de relancer.</p>
      ) : null}
      {probe.needsRead && !probe.checking && !probe.terminalUnknownOutcome ? (
        <p role="alert">{labels.missing}</p>
      ) : null}
      {probe.observed ? <p role="status">{labels.observed}</p> : null}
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
    ? "Relire le résultat"
    : verification.state === "retryable"
      ? "Reprendre la vérification"
      : "Vérifier la configuration";

  return (
    <section className="provider-detail" aria-labelledby="provider-detail-title">
      <h3 id="provider-detail-title">{profile.model}</h3>
      {isRevoked ? (
        <p
          className="space-warning-box"
          role="status"
          data-testid="selected-profile-revoked-notice"
        >
          Ce profil a été retiré : la fiche est limitée à la consultation et les commandes de test
          sont désactivées.
        </p>
      ) : null}
      {isSuspended && !isRevoked ? (
        <p className="space-warning-box" role="status">
          Ce profil est suspendu : les tests de configuration et de connexion sont désactivés.
        </p>
      ) : null}
      {readOnly ? (
        <p className="space-muted" role="status">
          Session en lecture seule : consultation des observations autorisée, lancement de tests
          réservé aux opérateurs en écriture.
        </p>
      ) : null}
      {read.state === "loading" ? <p role="status">Lecture du détail…</p> : null}
      {read.state === "error" && !needsRead ? (
        <p role="alert">Impossible de lire cette version.</p>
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
            {isRevoked ? <span className="badge badge-danger">Retiré</span> : null}
            {isSuspended && !isRevoked ? (
              <span className="badge badge-attention">Suspendu</span>
            ) : null}
            <PlacementBadge
              placementClass={read.data.placementClass ?? profile.placementClass}
              dataLocality={read.data.dataLocality}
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
        >
          {actionLabel}
        </Button>
        {verification.state === "submitting" ? <p role="status">Vérification en cours…</p> : null}
        {verification.state === "retryable" ? (
          <p role="alert">Vérification non confirmée.</p>
        ) : null}
        {verification.state === "refused" ||
        verification.terminalFailureOutcome?.outcome === "refused" ? (
          <p role="alert">Vérification refusée.</p>
        ) : null}
        {verification.terminalFailureOutcome?.outcome === "failed" ? (
          <p role="alert">Vérification terminée en échec.</p>
        ) : null}
        {needsRead && !checking ? (
          <p role="alert">Résultat de cette vérification indisponible.</p>
        ) : null}
        {observed ? <p role="status">Vérification enregistrée.</p> : null}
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
  const currentInventory = currentProviderInventory(profile);
  const observations = [...profile.observations].sort((a, b) =>
    b.observedAt.localeCompare(a.observedAt),
  );
  return (
    <>
      <section aria-label="Dernière sonde">
        <h4>Dernière sonde</h4>
        <ProviderProbeOutcome outcome={profile.latestProbeOutcome} inDetailView />
        {currentInventory === null ? null : (
          <InventoryModels key={profile.latestProbeOutcome?.probeId} models={currentInventory} />
        )}
      </section>
      <h4>Observations enregistrées</h4>
      {observations.length === 0 ? (
        <p>Aucune observation enregistrée pour cette version.</p>
      ) : (
        <ul className="provider-observations">
          {observations.map(
            ({ id, phase, status, observedAt, models, generationOutcome }, index) => (
              <li key={id}>
                <span>{observationLabel(phase, generationOutcome ?? status)}</span>
                <HumanTime value={observedAt} />
                {index === 0 && !profile.latestProbeOutcome ? (
                  <small>Dernière observation</small>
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
        title="Détails du profil"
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
  const shouldFetchDetail = eagerDetail || selected || inspectOpen || detailRequested;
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
    if (readOnly || isSuspended) {
      setNotice(
        isSuspended
          ? "Ce profil est suspendu et ne peut pas être testé."
          : "Session en lecture seule : les tests sont réservés aux opérateurs en écriture.",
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
            ? "Accordez une autorisation de test dans Détails (ou demandez à un administrateur habilité) pour cette version."
            : "Plusieurs autorisations sont disponibles. Choisissez-en une dans Détails.",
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
      setNotice("Impossible de lire l’autorisation de test. Réessayez.");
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
  ]);

  useEffect(() => {
    if (!pendingTestAfterLoad) return;
    if (read.state === "ready") {
      setPendingTestAfterLoad(false);
      void runTest();
    } else if (read.state === "error") {
      setPendingTestAfterLoad(false);
      setNotice("Impossible de lire cette version pour lancer le test.");
    }
  }, [pendingTestAfterLoad, read.state, runTest]);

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
      <Button className="provider-row" aria-pressed={selected} onPress={onSelect}>
        <span className="provider-row-name">
          <strong>{displayName}</strong>
          <span>
            {displayName !== profile.model ? `${profile.model} · ` : ""}
            {providerCaption(profile.provider, effectiveLocality, effectivePlacement)}
          </span>
        </span>
        <span className="provider-badges">
          {isSuspended ? <span className="badge badge-attention">Suspendu</span> : null}
          <PlacementBadge placementClass={effectivePlacement} dataLocality={effectiveLocality} />
          <TlsSecurityBadge tls={effectiveTls} />
          <span className="provider-qualification" data-qualified={isQualified}>
            {qualificationLabel(effectiveQualification)}
          </span>
        </span>
      </Button>
      {isDefault ? <span className="badge">Par défaut pour cette portée</span> : null}
      {isSuspended ? (
        <p id={defaultReasonId} className="space-muted">
          Ce profil est suspendu et ne peut pas être testé ni défini par défaut.
        </p>
      ) : null}
      {read.state === "ready" ? (
        <ProviderProbeOutcome outcome={read.data.latestProbeOutcome} />
      ) : !shouldFetchDetail ? (
        <p className="space-muted">Sélectionnez le profil pour consulter sa dernière sonde.</p>
      ) : (
        <p className="space-muted">
          {read.state === "loading"
            ? "Lecture de la dernière sonde…"
            : "Dernière sonde indisponible."}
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
        >
          {pendingTestAfterLoad
            ? "Préparation du test…"
            : loadingMandate || probe.checking
              ? "Test en cours…"
              : probe.needsRead
                ? "Relire le résultat"
                : probe.state === "retryable"
                  ? "Reprendre le test"
                  : "Tester"}
        </Button>
        {!isDefault ? (
          <Button
            className="control-button"
            aria-label={`Définir ${displayName} par défaut`}
            {...(isSuspended || (!canSetDefault && defaultDisabledReason !== null)
              ? { "aria-describedby": defaultReasonId }
              : {})}
            isDisabled={!canSetDefault || isSuspended}
            onPress={onSetDefault}
          >
            Définir par défaut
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
      {notice ? <p role="status">{notice}</p> : null}
      {probe.state === "refused" || probe.terminalFailureOutcome?.outcome === "refused" ? (
        <p role="alert">Test refusé. Consultez le résultat de la sonde.</p>
      ) : null}
      {probe.terminalFailureOutcome?.outcome === "failed" ? (
        <p role="alert">Test terminé en échec. Consultez le résultat de la sonde.</p>
      ) : null}
      {probe.observed ? <p role="status">Test observé et enregistré.</p> : null}
      {probe.needsRead && !probe.checking ? (
        <p role="status">Résultat du test en attente de confirmation.</p>
      ) : null}
      <StructuredDetailModal
        isOpen={inspectOpen}
        onClose={() => {
          setInspectOpen(false);
        }}
        title={displayName}
        subtitle={
          read.state === "error"
            ? `${providerCaption(profile.provider, effectiveLocality, effectivePlacement)} · Détail indisponible (erreur de lecture)`
            : `${providerCaption(profile.provider, effectiveLocality, effectivePlacement)} · Modèle ${profile.model}`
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
  ["degraded", { label: "Dégradé", badgeClass: "badge badge-attention" }],
  ["suspended", { label: "Suspendu", badgeClass: "badge badge-attention" }],
  ["revoked", { label: "Révoqué", badgeClass: "badge badge-danger" }],
  ["deprecated", { label: "Obsolète", badgeClass: "badge" }],
  ["unavailable", { label: "Indisponible", badgeClass: "badge badge-danger" }],
  ["disabled", { label: "Indisponible", badgeClass: "badge badge-danger" }],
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
      label: "Statut indéterminé",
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
  const runtime = useRuntimeContext();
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
      const seenIds = new Set<string>(seedIds);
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
          currentCursor = page.next;
          if (currentCursor === null) {
            break;
          }
        }
        return { added, nextCursor: currentCursor, verified: true };
      } catch {
        return { added, nextCursor: currentCursor, verified: false };
      }
    },
    [transport],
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
            data.source !== "empty_unconfigured" &&
            data.fetched_at
          ) {
            setLastGatewaySuccessAt(data.fetched_at);
          }
          setLoading(false);
          setRefreshing(false);

          if (data.source === "active_profiles_fallback") {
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
            err instanceof Error ? err.message : "Impossible de lire le catalogue de modèles.",
          );
          setLoading(false);
          setRefreshing(false);
        });
    },
    [collectFallbackPages],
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

  const isFallbackSource = catalog?.source === "active_profiles_fallback";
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
          <h2 id="provider-settings-title">Modèles gouvernés par votre entreprise (AI-Guard)</h2>
          <p className="space-subtitle">
            {isFallbackSource
              ? "Repli local actif : liste reconstruite à partir des profils du service en l’absence de réponse de la passerelle entreprise."
              : isEmptyUnconfigured
                ? "Aucune passerelle de catalogue n’est configurée pour cet environnement."
                : "Catalogue découvert automatiquement depuis la passerelle entreprise — prêt à l’emploi sans clé API locale."}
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
            <span>{refreshing ? "Actualisation…" : "Actualiser"}</span>
          </Button>
          {aiGuardProvidersUrl ? (
            <a
              href={aiGuardProvidersUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="control-button control-button-primary"
              data-testid="enterprise-models-aiguard-link"
            >
              <span>Gérer dans AI-Guard</span>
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
            <strong>Repli local sur les profils du service</strong> — la passerelle entreprise est
            indisponible ; cette liste provient des profils locaux actifs et peut différer du
            catalogue de l’organisation.
            {lastGatewayLabel
              ? ` Dernière découverte passerelle réussie : ${lastGatewayLabel}.`
              : " Aucune découverte passerelle réussie dans cette session."}
            {fetchedLabel ? ` Lecture du repli : ${fetchedLabel}.` : ""}
          </span>
        </div>
      ) : (
        <div className="ui-wizard-info-box" role="note" data-testid="managed-models-aifm-notice">
          <ShieldCheck size={16} strokeWidth={1.85} aria-hidden="true" />
          <span>
            <strong>Modèles gérés par votre organisation via AIFM</strong> — les clés API et
            fournisseurs sont gouvernés de manière centralisée dans AI-Guard pour cet espace de
            travail confiné.
            {catalog
              ? ` Source : ${isEmptyUnconfigured ? "catalogue non configuré" : "passerelle entreprise"}.`
              : ""}
            {fetchedLabel ? ` Dernière découverte réussie : ${fetchedLabel}.` : ""}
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
            Limite du catalogue atteinte ({String(catalog.models.length)} modèles reçus
            {truncationMeta.totalCount !== null
              ? ` sur ${String(truncationMeta.totalCount)} au total`
              : ""}
            ) : des modèles supplémentaires de la passerelle peuvent ne pas être affichés.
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
            Modèle par défaut de l’organisation (hors fenêtre affichée) :{" "}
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
              ? "Lecture de secours partielle : d’autres pages de profils locaux existent au-delà de cette tranche."
              : "Lecture de secours potentiellement partielle : la limite d’une page de 50 profils locaux est atteinte."}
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
                {loadingMoreFallback ? "Chargement…" : "Charger la suite des profils"}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {loading && catalog === null ? (
        <p role="status" className="space-muted">
          Découverte des modèles entreprise en cours…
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
              ? `Impossible de lire le catalogue de modèles : ${errorMessage}`
              : `Actualisation impossible (affichage des données précédentes) : ${errorMessage}`}
          </span>
          <div className="space-actions">
            <Button
              className="control-button"
              data-testid="enterprise-models-error-retry"
              onPress={() => {
                loadModels(catalog !== null);
              }}
            >
              {catalog === null ? "Réessayer la lecture" : "Réessayer l’actualisation"}
            </Button>
          </div>
        </div>
      ) : null}

      {!loading && catalog !== null && activeModels.length === 0 ? (
        <EmptyState
          icon={<Cpu size={20} strokeWidth={1.75} />}
          title="Aucun modèle entreprise actif détecté."
          description="Vérifiez les fournisseurs activés pour votre organisation dans AI-Guard puis actualisez la liste."
        />
      ) : null}

      {activeModels.length > 0 ? (
        <ul
          className="enterprise-models-list"
          aria-label="Modèles entreprise disponibles"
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
                        Proposition de secours
                      </span>
                    ) : (
                      <span className="badge badge-success">Par défaut</span>
                    )
                  ) : null}
                  {capabilityLabels.map((label) => (
                    <span key={label} className="badge">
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
          aria-label="Modèles non disponibles"
          data-testid="enterprise-inactive-models-section"
        >
          <h3>Modèles indisponibles ou non actifs ({String(inactiveModels.length)})</h3>
          <ul
            className="enterprise-models-list"
            aria-label="Modèles entreprise indisponibles ou non actifs"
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
}: {
  transport: TransportAdapter;
  openWizardRequest?: number;
}) {
  const runtime = useRuntimeContext();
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
  const projectScope =
    scopeOverride?.nonce === (target?.nonce ?? null)
      ? scopeOverride.project
      : target?.kind === "model" && target.projectId !== null;
  function setProjectScope(project: boolean) {
    setScopeOverride({ project, nonce: target?.nonce ?? null });
  }
  const [projectAttempt, setProjectAttempt] = useState(0);
  const projects = useProjectDirectory(
    transport,
    requestedUrlProjectId,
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
        ? (localProjectId ?? projects.selectedProjectId)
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
        <h2 id="provider-settings-title">Profils de modèles</h2>
        <SmartField
          className="provider-scope"
          label="Portée"
          description={
            scope === null
              ? "Profils rattachés à votre compte."
              : `Projet ${activeProject?.name ?? scope}`
          }
          value={scope ?? USER_SCOPE}
          options={[
            { value: USER_SCOPE, label: "Utilisateur" },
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
            if (value === USER_SCOPE) {
              setLocalProjectId(null);
              setProjectScope(false);
            } else {
              setLocalProjectId(value);
              projects.setSelectedProjectId(value);
              setProjectScope(true);
            }
          }}
        />
      </div>
      {projects.projectsRead.state === "error" ? (
        <p role="alert">Impossible de lire les projets.</p>
      ) : null}
      {missingUrlProjectId ? (
        <div
          className="space-warning-box"
          role="alert"
          data-testid="provider-missing-scope-project"
        >
          <span>
            Le projet demandé dans l’adresse (<code>{missingUrlProjectId}</code>) est introuvable.
            Sélectionnez une portée disponible ci-dessus.
          </span>
        </div>
      ) : null}
      {urlProjectPending ? (
        <p role="status" className="space-muted">
          Résolution du projet demandé…
        </p>
      ) : missingUrlProjectId ? null : (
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
    throw new Error("Préférence modèle indisponible");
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
  const target = useContext(NavigationTargetContext);
  const runtime = useRuntimeContext();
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
  const listRequest = useMemo(
    () => ({ project_id: scope, payload: { limit: 50, after_profile_id: cursor } }),
    [scope, cursor],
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
    knownProfiles?.length ? defaultRequest : null,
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
    ? "Session en lecture seule : le choix par défaut est réservé aux opérateurs en écriture."
    : isOrchestrationCommandLocked(defaultCommand.state)
      ? "Mise à jour du modèle par défaut en cours…"
      : defaultRead.state === "loading" ||
          (scope === null && defaultRead.state === "ready" && generation.state === "loading")
        ? "Lecture de la préférence de modèle en cours…"
        : defaultRead.state === "error" ||
            (scope === null && generation.state === "error") ||
            !settings ||
            !aggregate
          ? "Préférence de modèle indisponible : impossible de modifier le choix par défaut."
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
      while (nextCursor !== null && pagesChecked < 20) {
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
      selectedProfile && reusableSelectedDetail === null
        ? {
            project_id: scope,
            payload: { profile_id: selectedProfile.id, profile_version: selectedProfile.version },
          }
        : null,
    [reusableSelectedDetail, scope, selectedProfile],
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
        ? `${String(qualifiedCount)} prêt${qualifiedCount > 1 ? "s" : ""} sur ${String(verifiedActiveCount)} ${verifiedActiveCount > 1 ? "profils vérifiés" : "profil vérifié"} (${String(activeProfiles.length)} actifs)`
        : `${String(qualifiedCount)} / ${String(activeProfiles.length)} ${activeProfiles.length > 1 ? "profils qualifiés" : "profil qualifié"}`
      : "Aucun profil actif";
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
        setRowActionMessage("Session en lecture seule : la duplication est désactivée.");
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
          "Mode Airgap actif : impossible de dupliquer un fournisseur Cloud externe.",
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
          "Les profils authentifiés par clé API exigent leur propre secret : ouvrez « Ajouter un fournisseur IA » pour créer un doublon sécurisé.",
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
          "Vérifiez l’adresse et les limites du doublon dans l’assistant avant d’enregistrer.",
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
          setRowActionMessage("Impossible de dupliquer automatiquement ce profil.");
          return;
        }
        if (receipt.state === "completed") {
          setRowActionMessage(`Profil « ${copyLabel || profile.model} » dupliqué et confirmé.`);
        } else {
          setRowActionMessage(
            `Demande de duplication enregistrée (${receipt.receipt_id}) — relecture des profils en cours pour confirmation.`,
          );
        }
        reload();
      } catch {
        setRowActionNeedsReconcile(true);
        setRowActionMessage(
          `Résultat de la duplication incertain (référence ${commandId}). Relisez la liste des profils avant de relancer.`,
        );
      }
    } catch {
      setRowActionMessage("Impossible de lire le profil à dupliquer.");
    } finally {
      setMutatingRow(false);
    }
  }

  async function deleteProfile(profile: ProviderProfileRow) {
    if (mutatingRow || readOnlySession || managedModelsOnly) {
      if (readOnlySession) {
        setRowActionMessage("Session en lecture seule : le retrait de profil est désactivé.");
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
        setRowActionMessage("Le retrait du profil a été refusé par la politique active.");
        return;
      }
      if (selected?.id === profile.id) {
        setSelected(null);
        setUrlProfileId(null);
      }
      if (receipt.state === "completed") {
        setOptimisticRevokedIds((prev) => new Set(prev).add(profile.id));
        setRowActionMessage(`Profil « ${profileDisplayName(profile)} » retiré et confirmé.`);
      } else {
        setRowActionMessage(
          `Demande de retrait enregistrée (${receipt.receipt_id}) — relecture des profils en cours pour confirmation.`,
        );
      }
      reload();
    } catch {
      setRowActionNeedsReconcile(true);
      setRowActionMessage(
        `Résultat du retrait incertain (référence ${commandId}). Relisez la liste des profils avant de réessayer.`,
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
            <strong>Modèles gérés par votre organisation via AIFM</strong> — les clés API locales
            sont désactivées dans cet espace géré ; sélectionnez directement un modèle autorisé par
            votre organisation.
            {readOnlySession ? " (Session en lecture seule.)" : ""}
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
            <strong>Session en lecture seule</strong> — la création, la duplication, le test et le
            retrait de profils sont réservés aux opérateurs disposant des droits d’écriture.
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
              <span>Assistant d’ajout de fournisseur</span>
            </Button>
            {creating !== null ? (
              <Button
                className="control-button"
                onPress={() => {
                  setCreating(null);
                }}
              >
                {creating === "cloud" ? "Fermer l’ajout cloud" : "Fermer l’ajout"}
              </Button>
            ) : null}
            <ActionOverflowMenu
              label="Plus d’actions profils"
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
          <Button className="control-button" onPress={reload}>
            Actualiser les profils
          </Button>
        )}
      </div>
      {rowActionMessage ? (
        <div className="space-actions" role="status">
          <p className="space-muted">{rowActionMessage}</p>
          {rowActionNeedsReconcile ? (
            <Button
              className="control-button"
              onPress={() => {
                setRowActionNeedsReconcile(false);
                reload();
              }}
            >
              Relire les profils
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
              Statistiques calculées sur cette page ({String(activeProfiles.length)} profils
              affichés ; d’autres pages existent).
            </p>
          ) : null}
          {isStaleAnalytics ? (
            <p className="space-muted" role="status" data-testid="provider-analytics-stale-notice">
              Actualisation échouée : les graphiques affichent les dernières données lues
              précédemment.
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
          Synthèse : <strong>{qualifiedSummary}</strong>
        </p>
      ) : null}

      {missingTargetId ? (
        <div className="space-warning-box" role="alert" data-testid="provider-missing-target">
          <span>
            Le modèle ciblé (<code>{missingTargetId}</code>) est introuvable sur cette page ou
            indisponible dans cette portée.
          </span>
        </div>
      ) : null}

      {urlProfileLookup?.status === "missing" ? (
        <div className="space-warning-box" role="alert" data-testid="provider-missing-url-profile">
          <span>
            Le profil demandé dans l’adresse (<code>{urlProfileLookup.id}</code>) est introuvable
            dans cette portée.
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
            Le profil ciblé (« {profileDisplayName(selectedProfile)} ») a été retiré : consultation
            seule disponible.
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
            Le profil ciblé (« {profileDisplayName(selectedProfile)} ») est actuellement suspendu et
            exclu de la flotte active.
          </span>
        </div>
      ) : null}

      <div className="provider-layout">
        <div className="provider-list-region">
          {profiles.state === "loading" ? (
            <p role="status">
              {isRetryingRead
                ? "Nouvelle tentative de lecture des profils en cours…"
                : "Lecture des profils…"}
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
                <strong>Échec de lecture des profils</strong>
              </div>
              <span>Impossible de lire les profils.</span>
              <div className="space-actions">
                <Button
                  className="control-button"
                  data-testid="provider-profiles-retry"
                  onPress={() => {
                    setRetryAttempt(attempt + 1);
                    reload();
                  }}
                >
                  Réessayer la lecture
                </Button>
              </div>
            </div>
          ) : null}
          {profiles.state === "ready" ? (
            activeProfiles.length === 0 ? (
              <EmptyState
                icon={<Cpu size={20} strokeWidth={1.75} />}
                title="Aucun profil dans cette portée."
                description={
                  aifmManagedOnly
                    ? "Aucun modèle provisionné dans cette portée. Demandez à votre administrateur d’activer un modèle pour votre organisation."
                    : readOnlySession
                      ? "Aucun profil configuré dans cette portée. Contactez un opérateur habilité pour ajouter un modèle."
                      : runtime.localOnlyEnforced
                        ? "Ajoutez un modèle local (Ollama, LM Studio, llama.cpp, MLX) ou auto-hébergé privé (vLLM, LiteLLM, Nemotron)."
                        : "Ajoutez un modèle local (Ollama, LM Studio, llama.cpp, MLX), auto-hébergé privé (vLLM, LiteLLM) ou cloud chiffré (Google Gemini, OpenAI, Anthropic, Mistral)."
                }
              />
            ) : (
              <ul className="provider-list" aria-label="Profils configurés">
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
              <summary>Suspendus ({String(suspendedProfiles.length)})</summary>
              <ul className="space-list space-mt-1" aria-label="Profils suspendus">
                {suspendedProfiles.map((p) => (
                  <li key={p.reference} className="space-list-row">
                    <span>
                      {profileDisplayName(p)} · {providerLabel(p.provider)}
                    </span>
                    <span className="badge badge-attention">Suspendu</span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          {revokedProfiles.length > 0 ? (
            <details className="local-disclosure space-mt-2">
              <summary>Profils retirés ({String(revokedProfiles.length)})</summary>
              <ul className="space-list space-mt-1">
                {revokedProfiles.map((p) => (
                  <li key={p.reference} className="space-list-row">
                    <span>
                      {profileDisplayName(p)} · {providerLabel(p.provider)}
                    </span>
                    <span className="badge">Retiré</span>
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
              >
                Première page
              </Button>
            ) : null}
            {profiles.state === "ready" && profiles.data.next !== null ? (
              <Button
                className="control-button"
                onPress={() => {
                  moveToPage(profiles.data.next);
                }}
              >
                Profils suivants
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
          <summary>Synthèse flotte et coûts ({qualifiedSummary})</summary>
          {isPaginatedView && activeProfiles.length > 0 ? (
            <p className="space-muted" role="status" data-testid="provider-fleet-page-scope">
              Statistiques calculées sur cette page ({String(activeProfiles.length)} profils
              affichés ; d’autres pages existent).
            </p>
          ) : null}
          {isStaleAnalytics ? (
            <p className="space-muted" role="status" data-testid="provider-analytics-stale-notice">
              Actualisation échouée : les graphiques affichent les dernières données lues
              précédemment.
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
          Préférence de modèle indisponible. Actualisez les profils pour réessayer.
        </p>
      ) : null}
      <InlineConfirmDialog
        open={pendingDeleteProfile !== null}
        title="Retirer ce profil de modèle ?"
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
        confirmLabel="Confirmer le retrait"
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
