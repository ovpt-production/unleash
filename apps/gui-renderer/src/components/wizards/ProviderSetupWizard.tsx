// SPDX-License-Identifier: Apache-2.0

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Button, Dialog, Heading, Modal, ModalOverlay } from "react-aria-components";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Cloud,
  ExternalLink,
  HardDrive,
  Lock,
  Radar,
  Server,
  ShieldCheck,
  X,
} from "lucide-react";
import {
  isEnterprisePolicyLocked,
  isK8sManagedWorkspace,
  resolveAiGuardProvidersUrl,
} from "../../ipc/enterpriseCatalog";
import {
  PROFILE_LABEL_HEADER,
  currentProviderInventory,
  profileDetail,
  sanitizeProfileLabelHeader,
  transportProbeMandates,
  type InventoryModel,
  type ProviderPlacementClass,
  type ProviderProfileRow,
} from "../../ipc/providerProfileViews";
import { probeReasonLabel } from "../../ipc/providerProbePresentation";
import { isWorkspaceScopedMultiTenant, useRuntimeContext } from "../../ipc/runtimeContext";
import type { CommandReceipt, GuiCommandInput, TransportAdapter } from "../../ipc/types";
import { usdToMicros } from "../../ipc/usdAmount";
import { newUuid } from "../../ipc/uuid";
import {
  asOptionalRecord,
  asRecord,
  decodeRecordList,
  extractErrorDetails,
  readOptionalNumber,
  readOptionalString,
  readUrlSearchParam,
  syncUrlSearchParams,
} from "../../spaces/shared";
import { DEFAULT_PROVIDER_LIMITS, isEndpointWithoutCredentials } from "../profileCreation";
import { AiLogicAssistButton } from "../ui/AiLogicAssistModal";
import { FilterableSelect } from "../ui/FilterableSelect";
import { ModelCombobox, type ModelComboboxOption } from "../ui/ModelCombobox";
import {
  PROVIDER_WIZARD_PRESETS,
  findPresetByIdOrKind,
  type ModelCapability,
  type ProviderFamily,
  type ProviderWizardPreset,
} from "../ui/modelCatalog";
import "../providerProfilesV2.css";
import { t, useI18n } from "../../i18n";

type AuthChoice = "none" | "secret_ref";

type PresetDraft = {
  readonly profileName: string;
  readonly endpoint: string;
  readonly placement: ProviderPlacementClass;
  readonly authChoice: AuthChoice;
  readonly maxInflightInput: string;
  readonly caCertFile: string;
  readonly clientCertFile: string;
  readonly clientKeyFile: string;
  readonly extraHeadersText: string;
  readonly selectedModel: string;
  readonly inputPrice: string;
  readonly outputPrice: string;
  readonly validUntil: string;
};

type PersistedWizardDraft = {
  readonly presetId: string;
  readonly profileName: string;
  readonly endpoint: string;
  readonly placement: ProviderPlacementClass;
  readonly authChoice: AuthChoice;
  readonly maxInflightInput: string;
  readonly selectedModel: string;
  readonly inputPrice: string;
  readonly outputPrice: string;
  readonly validUntil: string;
};

type WizardInitialBoot = {
  readonly step: 1 | 2 | 3;
  readonly preset: ProviderWizardPreset;
  readonly profileName: string;
  readonly endpoint: string;
  readonly placement: ProviderPlacementClass;
  readonly authChoice: AuthChoice;
  readonly maxInflightInput: string;
  readonly selectedModel: string;
  readonly inputPrice: string;
  readonly outputPrice: string;
  readonly validUntil: string;
  readonly stepResetNotice: string | null;
};

function wizardDraftStorageKey(scope: string | null): string {
  return `unleash:provider-wizard-draft:${scope ?? "personal"}`;
}

function readWizardDraft(scope: string | null): PersistedWizardDraft | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(wizardDraftStorageKey(scope));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const placement = rec.placement;
    const authChoice = rec.authChoice;
    if (
      typeof rec.presetId !== "string" ||
      typeof rec.profileName !== "string" ||
      typeof rec.endpoint !== "string" ||
      (placement !== "local_loopback" &&
        placement !== "self_hosted_private" &&
        placement !== "external_cloud") ||
      (authChoice !== "none" && authChoice !== "secret_ref") ||
      typeof rec.maxInflightInput !== "string" ||
      typeof rec.selectedModel !== "string" ||
      typeof rec.inputPrice !== "string" ||
      typeof rec.outputPrice !== "string" ||
      typeof rec.validUntil !== "string"
    ) {
      return null;
    }
    return {
      presetId: rec.presetId,
      profileName: rec.profileName,
      endpoint: rec.endpoint,
      placement,
      authChoice,
      maxInflightInput: rec.maxInflightInput,
      selectedModel: rec.selectedModel,
      inputPrice: rec.inputPrice,
      outputPrice: rec.outputPrice,
      validUntil: rec.validUntil,
    };
  } catch {
    return null;
  }
}

function writeWizardDraft(scope: string | null, draft: PersistedWizardDraft): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(wizardDraftStorageKey(scope), JSON.stringify(draft));
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

function clearWizardDraft(scope: string | null): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(wizardDraftStorageKey(scope));
  } catch {
    // Ignore storage restrictions.
  }
}

function resolveKnownDeclaredCapabilities(
  preset: ProviderWizardPreset,
  modelId: string,
): readonly ModelCapability[] {
  const lower = modelId.trim().toLowerCase();
  if (!lower) return [];
  const presetMatch = preset.models.find((m) => m.id.toLowerCase() === lower);
  if (presetMatch) return [...presetMatch.capabilities];
  for (const candidate of PROVIDER_WIZARD_PRESETS) {
    const match = candidate.models.find((m) => m.id.toLowerCase() === lower);
    if (match) return [...match.capabilities];
  }
  return [];
}

function parseDeclaredCapabilitiesOnly(declared: readonly string[]): readonly ModelCapability[] {
  const found = new Set<ModelCapability>();
  for (const raw of declared) {
    const c = raw.toLowerCase();
    if (c.includes("tool") || c.includes("function")) found.add("tools");
    if (c.includes("vision") || c.includes("image") || c.includes("multimodal"))
      found.add("vision");
    if (c.includes("reason") || c.includes("think")) found.add("reasoning");
  }
  return [...found];
}

async function isSecretReferenceLinked(
  transport: TransportAdapter,
  scope: string | null,
  profileId: string,
): Promise<boolean> {
  try {
    const { result } = await transport.executeQuery("GetSecretReferenceStatus", {
      project_id: scope,
      payload: { secret_ref_id: profileId },
    });
    return decodeRecordList(result, ["items", "references"]).some(
      (row) =>
        row.secret_ref_id === profileId &&
        row.target_id === profileId &&
        row.target_kind === "provider_profile" &&
        row.namespace === "provider" &&
        row.purpose === "api_key" &&
        row.scope_kind === (scope ? "project" : "user") &&
        row.scope_id === (scope ?? "default") &&
        row.status === "active",
    );
  } catch {
    return false;
  }
}

type ProbeFeedback =
  | { readonly kind: "idle" }
  | { readonly kind: "probing"; readonly stage: string }
  | { readonly kind: "success"; readonly count: number; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

export type ProviderWizardInitialDraft = {
  readonly providerKind: string;
  readonly endpoint?: string | null | undefined;
  readonly model?: string | undefined;
  readonly placementClass?: ProviderPlacementClass | null | undefined;
  readonly maxInflight?: number | null | undefined;
  readonly nameHint?: string | undefined;
};

const FORBIDDEN_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-goog-api-key",
  "api-key",
  "x-auth-token",
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
]);

function parseHeadersSafe(raw: string): { headers: Record<string, string>; error?: string } {
  const headerMap = new Map<string, string>();
  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length > 16) {
    return {
      headers: {},
      error: t("ui.components.wizards.ProviderSetupWizard.au_plus_16_en_tetes_personna_3d38be"),
    };
  }
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0) {
      return {
        headers: {},
        error: t("ui.components.wizards.ProviderSetupWizard.chaque_en_tete_doit_suivre_l_c3f85f"),
      };
    }
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    const lower = name.toLowerCase();
    if (
      !/^[A-Za-z0-9_.-]{1,64}$/u.test(name) ||
      lower === "__proto__" ||
      lower === "constructor" ||
      lower === "prototype" ||
      FORBIDDEN_HEADER_NAMES.has(lower) ||
      /(?:secret|token|api-key|apikey|password)/i.test(lower)
    ) {
      return {
        headers: {},
        error: t("ui.components.wizards.ProviderSetupWizard.en_tete_refuse_p0_les_secret_624703", {
          p0: name,
        }),
      };
    }
    if (value.length === 0 || value.length > 512) {
      return {
        headers: {},
        error: t("ui.components.CloudProviderProfileForm.valeur_invalide_pour_l_en_te_e0397d", {
          p0: name,
        }),
      };
    }
    headerMap.set(name, value);
  }
  return { headers: Object.fromEntries(headerMap) };
}

function defaultValidUntilDate(): string {
  const nextYear = new Date();
  nextYear.setFullYear(nextYear.getFullYear() + 1);
  return nextYear.toISOString().slice(0, 10);
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

export function ProviderSetupWizard(props: {
  readonly isOpen: boolean;
  readonly onClose: () => void;
  readonly transport: TransportAdapter;
  readonly scope: string | null;
  readonly onSaved: () => void;
  readonly existingProfiles?: readonly ProviderProfileRow[];
  readonly initialDraft?: ProviderWizardInitialDraft | null;
}) {
  useI18n();
  const openCountRef = useRef(0);
  const wasOpenRef = useRef(false);
  if (props.isOpen && !wasOpenRef.current) {
    openCountRef.current += 1;
  }
  wasOpenRef.current = props.isOpen;

  if (!props.isOpen) return null;
  return <ProviderSetupWizardSession key={openCountRef.current} {...props} />;
}

function ProviderSetupWizardSession({
  isOpen,
  onClose,
  transport,
  scope,
  onSaved,
  existingProfiles = [],
  initialDraft = null,
}: {
  readonly isOpen: boolean;
  readonly onClose: () => void;
  readonly transport: TransportAdapter;
  readonly scope: string | null;
  readonly onSaved: () => void;
  readonly existingProfiles?: readonly ProviderProfileRow[];
  readonly initialDraft?: ProviderWizardInitialDraft | null;
}) {
  const { t } = useI18n();
  const runtime = useRuntimeContext();
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const step2ErrorId = useId();
  const isEnterpriseLocked =
    isEnterprisePolicyLocked(runtime.remoteSession) ||
    isK8sManagedWorkspace(runtime.remoteSession) ||
    runtime.persistentWorkspace !== null;
  const aiGuardProvidersUrl = resolveAiGuardProvidersUrl(runtime.remoteSession);
  const hideLocalHostPresets =
    runtime.remoteSession?.remote_mode === true || isK8sManagedWorkspace(runtime.remoteSession);
  const isWebLocalHost = runtime.runtimeMode === "web" && !hideLocalHostPresets;
  const hasNativeSecretChannel = transport.completeNativeSecretImport !== undefined;
  const isWebWithoutNativeChannel =
    (runtime.runtimeMode === "web" || runtime.remoteSession?.remote_mode === true) &&
    !hasNativeSecretChannel;
  const hideCloudPresets = runtime.localOnlyEnforced || isWebWithoutNativeChannel;
  const allowedPresets = PROVIDER_WIZARD_PRESETS.filter((item) => {
    if (item.enterpriseOnly && !runtime.hasAifmConfigured) return false;
    if (hideCloudPresets && item.family === "cloud") return false;
    if (hideLocalHostPresets && item.family === "local") return false;
    return true;
  });
  const defaultPreset = allowedPresets[0] ?? PROVIDER_WIZARD_PRESETS[0];

  const [initialBoot] = useState<WizardInitialBoot>(() => {
    if (initialDraft) {
      const draftPreset = findPresetByIdOrKind(initialDraft.providerKind) ?? defaultPreset;
      const rawPlacement = initialDraft.placementClass ?? draftPreset.defaultPlacement;
      const safePlacement: ProviderPlacementClass =
        hideLocalHostPresets && rawPlacement === "local_loopback"
          ? "self_hosted_private"
          : rawPlacement;
      return {
        step: 2,
        preset: draftPreset,
        profileName: initialDraft.nameHint ?? draftPreset.name,
        endpoint: initialDraft.endpoint ?? draftPreset.defaultEndpoint,
        placement: safePlacement,
        authChoice:
          safePlacement === "external_cloud"
            ? "secret_ref"
            : !hasNativeSecretChannel && draftPreset.defaultAuth === "secret_ref"
              ? "none"
              : draftPreset.defaultAuth,
        maxInflightInput: String(initialDraft.maxInflight ?? draftPreset.defaultMaxInflight),
        selectedModel: initialDraft.model ?? draftPreset.models[0]?.id ?? "",
        inputPrice:
          draftPreset.models[0]?.inputUsdPerMillion !== undefined
            ? String(draftPreset.models[0].inputUsdPerMillion)
            : "",
        outputPrice:
          draftPreset.models[0]?.outputUsdPerMillion !== undefined
            ? String(draftPreset.models[0].outputUsdPerMillion)
            : "",
        validUntil: defaultValidUntilDate(),
        stepResetNotice: null,
      };
    }

    const savedStep = readUrlSearchParam("providerWizardStep");
    const savedPresetId = readUrlSearchParam("providerWizardPreset");
    if (savedStep === "2" || savedStep === "3") {
      const restored = readWizardDraft(scope);
      const matchedPreset = restored
        ? allowedPresets.find(
            (candidate) =>
              candidate.presetId === restored.presetId &&
              (savedPresetId === null || candidate.presetId === savedPresetId),
          )
        : undefined;
      const placementAllowed =
        restored !== null &&
        !(hideLocalHostPresets && restored.placement === "local_loopback") &&
        !(hideCloudPresets && restored.placement === "external_cloud");
      const endpointValidForStep3 =
        savedStep !== "3" ||
        (restored !== null &&
          isEndpointWithoutCredentials(restored.endpoint.trim()) &&
          (restored.placement === "local_loopback" ||
            restored.endpoint.trim().startsWith("https://")) &&
          Number.isSafeInteger(Number(restored.maxInflightInput)) &&
          Number(restored.maxInflightInput) >= 1 &&
          Number(restored.maxInflightInput) <= 50 &&
          !(
            (restored.authChoice === "secret_ref" || restored.placement === "external_cloud") &&
            !hasNativeSecretChannel
          ));
      if (restored && matchedPreset && placementAllowed && endpointValidForStep3) {
        return {
          step: savedStep === "3" ? 3 : 2,
          preset: matchedPreset,
          profileName: restored.profileName,
          endpoint: restored.endpoint,
          placement: restored.placement,
          authChoice: restored.authChoice,
          maxInflightInput: restored.maxInflightInput,
          selectedModel: restored.selectedModel,
          inputPrice: restored.inputPrice,
          outputPrice: restored.outputPrice,
          validUntil: restored.validUntil,
          stepResetNotice: null,
        };
      }
      const fallbackPlacement: ProviderPlacementClass =
        hideLocalHostPresets && defaultPreset.defaultPlacement === "local_loopback"
          ? "self_hosted_private"
          : defaultPreset.defaultPlacement;
      return {
        step: 1,
        preset: defaultPreset,
        profileName: defaultPreset.name,
        endpoint: defaultPreset.defaultEndpoint,
        placement: fallbackPlacement,
        authChoice:
          fallbackPlacement === "external_cloud"
            ? "secret_ref"
            : !hasNativeSecretChannel && defaultPreset.defaultAuth === "secret_ref"
              ? "none"
              : defaultPreset.defaultAuth,
        maxInflightInput: String(defaultPreset.defaultMaxInflight),
        selectedModel: defaultPreset.models[0]?.id ?? "",
        inputPrice:
          defaultPreset.models[0]?.inputUsdPerMillion !== undefined
            ? String(defaultPreset.models[0].inputUsdPerMillion)
            : "",
        outputPrice:
          defaultPreset.models[0]?.outputUsdPerMillion !== undefined
            ? String(defaultPreset.models[0].outputUsdPerMillion)
            : "",
        validUntil: defaultValidUntilDate(),
        stepResetNotice: t(
          "ui.components.wizards.ProviderSetupWizard.la_reprise_directe_de_l_etap_160e82",
        ),
      };
    }

    const basePlacement: ProviderPlacementClass =
      hideLocalHostPresets && defaultPreset.defaultPlacement === "local_loopback"
        ? "self_hosted_private"
        : defaultPreset.defaultPlacement;
    return {
      step: 1,
      preset: defaultPreset,
      profileName: defaultPreset.name,
      endpoint: defaultPreset.defaultEndpoint,
      placement: basePlacement,
      authChoice:
        basePlacement === "external_cloud"
          ? "secret_ref"
          : !hasNativeSecretChannel && defaultPreset.defaultAuth === "secret_ref"
            ? "none"
            : defaultPreset.defaultAuth,
      maxInflightInput: String(defaultPreset.defaultMaxInflight),
      selectedModel: defaultPreset.models[0]?.id ?? "",
      inputPrice:
        defaultPreset.models[0]?.inputUsdPerMillion !== undefined
          ? String(defaultPreset.models[0].inputUsdPerMillion)
          : "",
      outputPrice:
        defaultPreset.models[0]?.outputUsdPerMillion !== undefined
          ? String(defaultPreset.models[0].outputUsdPerMillion)
          : "",
      validUntil: defaultValidUntilDate(),
      stepResetNotice: null,
    };
  });

  const [step, setStep] = useState<1 | 2 | 3>(initialBoot.step);
  const [stepResetNotice, setStepResetNotice] = useState<string | null>(
    initialBoot.stepResetNotice,
  );
  const [familyFilter, setFamilyFilter] = useState<"all" | ProviderFamily>("all");
  const [preset, setPreset] = useState<ProviderWizardPreset>(initialBoot.preset);
  const [profileName, setProfileName] = useState<string>(initialBoot.profileName);
  const [endpoint, setEndpoint] = useState<string>(initialBoot.endpoint);
  const [placement, setPlacement] = useState<ProviderPlacementClass>(initialBoot.placement);
  const [authChoice, setAuthChoice] = useState<AuthChoice>(initialBoot.authChoice);
  const [maxInflightInput, setMaxInflightInput] = useState<string>(initialBoot.maxInflightInput);
  const [caCertFile, setCaCertFile] = useState("");
  const [clientCertFile, setClientCertFile] = useState("");
  const [clientKeyFile, setClientKeyFile] = useState("");
  const [extraHeadersText, setExtraHeadersText] = useState("");
  const [selectedModel, setSelectedModel] = useState<string>(initialBoot.selectedModel);
  const [inputPrice, setInputPrice] = useState<string>(initialBoot.inputPrice);
  const [outputPrice, setOutputPrice] = useState<string>(initialBoot.outputPrice);
  const [validUntil, setValidUntil] = useState<string>(initialBoot.validUntil);
  const [pricingDisclosureOpen, setPricingDisclosureOpen] = useState(false);
  const [advancedOptionsOpen, setAdvancedOptionsOpen] = useState(false);
  const [unknownModelPricingNotice, setUnknownModelPricingNotice] = useState(false);

  const [detectedResult, setDetectedResult] = useState<{
    readonly serverSignature: string;
    readonly models: readonly InventoryModel[];
  }>({ serverSignature: "", models: [] });
  const [probeFeedback, setProbeFeedback] = useState<ProbeFeedback>({ kind: "idle" });
  const [step2Error, setStep2Error] = useState<string | null>(null);
  const [step2ErrorField, setStep2ErrorField] = useState<"endpoint" | "maxInflight" | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [autoTestAndDefault, setAutoTestAndDefault] = useState(true);
  const [cleaningUp, setCleaningUp] = useState(false);
  const [cleanupError, setCleanupError] = useState<{
    readonly message: string;
    readonly tempProfileId: string;
  } | null>(null);

  const endpointInputRef = useRef<HTMLInputElement>(null);
  const maxInflightInputRef = useRef<HTMLInputElement>(null);
  const advancedDetailsRef = useRef<HTMLDetailsElement>(null);
  const draftsByPresetRef = useRef<Map<string, PresetDraft>>(new Map());
  const profileIdRef = useRef<string>(newUuid());
  const presetRadioRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const probingLockRef = useRef(false);
  const activeProbeTokenRef = useRef(0);
  const mountedRef = useRef(true);
  const savingLockRef = useRef(false);
  const savedFinalRef = useRef(false);
  const capturedSecretRef = useRef<{
    profileId: string;
    revision: number;
    providerKind: string;
    endpoint: string;
    authChoice: AuthChoice;
  } | null>(null);
  const stableObservedAtRef = useRef<number>(Date.now());
  const committedStateRef = useRef<{
    version: number;
    signature: string;
  }>({ version: 0, signature: "" });
  const inFlightProfileWriteRef = useRef<Promise<unknown> | null>(null);
  const dismissedDuringWriteRef = useRef(false);
  const dismissHandlingCleanupRef = useRef(false);

  function invalidateActiveProbe() {
    activeProbeTokenRef.current += 1;
    probingLockRef.current = false;
    setDetectedResult({ serverSignature: "", models: [] });
    setProbeFeedback({ kind: "idle" });
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeProbeTokenRef.current += 1;
      probingLockRef.current = false;
      if (inFlightProfileWriteRef.current !== null && !savedFinalRef.current) {
        dismissedDuringWriteRef.current = true;
      }
    };
  }, []);

  const currentServerSignature = `${preset.providerKind}|${endpoint.trim()}|${placement}|${authChoice}`;
  const detectedModels = useMemo(
    () => (detectedResult.serverSignature === currentServerSignature ? detectedResult.models : []),
    [currentServerSignature, detectedResult],
  );

  useEffect(() => {
    if (!isOpen || isEnterpriseLocked) {
      return;
    }
    syncUrlSearchParams({
      providerWizardStep: step === 1 ? null : String(step),
      providerWizardPreset: step === 1 ? null : preset.presetId,
    });
    return () => {
      syncUrlSearchParams({ providerWizardStep: null, providerWizardPreset: null });
    };
  }, [isEnterpriseLocked, isOpen, preset.presetId, step]);

  useEffect(() => {
    if (!isOpen || isEnterpriseLocked || savedFinalRef.current || step === 1) {
      return;
    }
    writeWizardDraft(scope, {
      presetId: preset.presetId,
      profileName,
      endpoint,
      placement,
      authChoice,
      maxInflightInput,
      selectedModel,
      inputPrice,
      outputPrice,
      validUntil,
    });
  }, [
    authChoice,
    endpoint,
    inputPrice,
    isEnterpriseLocked,
    isOpen,
    maxInflightInput,
    outputPrice,
    placement,
    preset.presetId,
    profileName,
    scope,
    selectedModel,
    step,
    validUntil,
  ]);

  const computeVisiblePresets = (filter: "all" | ProviderFamily) =>
    PROVIDER_WIZARD_PRESETS.filter((item) => {
      if (item.enterpriseOnly && !runtime.hasAifmConfigured) return false;
      if (hideCloudPresets && item.family === "cloud") return false;
      if (hideLocalHostPresets && item.family === "local") return false;
      if (filter !== "all" && item.family !== filter) return false;
      return true;
    });

  const visiblePresets = useMemo(
    () =>
      PROVIDER_WIZARD_PRESETS.filter((item) => {
        if (item.enterpriseOnly && !runtime.hasAifmConfigured) return false;
        if (hideCloudPresets && item.family === "cloud") return false;
        if (hideLocalHostPresets && item.family === "local") return false;
        if (familyFilter !== "all" && item.family !== familyFilter) return false;
        return true;
      }),
    [familyFilter, hideCloudPresets, hideLocalHostPresets, runtime.hasAifmConfigured],
  );

  const sovereigntyTier =
    placement === "local_loopback"
      ? "local"
      : placement === "self_hosted_private"
        ? "self_hosted"
        : "cloud";

  const openrouterFreeEnforced =
    runtime.openrouterFreeOnly === true && preset.providerKind === "openrouter";
  const isFreeOpenRouterId = (id: string): boolean => {
    const trimmed = id.trim();
    return trimmed.endsWith(":free") || trimmed.toLowerCase() === "openrouter/free";
  };

  const comboboxOptions = useMemo<ModelComboboxOption[]>(() => {
    const options: ModelComboboxOption[] = [];
    for (const live of detectedModels) {
      if (openrouterFreeEnforced && !isFreeOpenRouterId(live.name)) continue;
      const curatedMatch = preset.models.find(
        (m) => m.id.toLowerCase() === live.name.toLowerCase(),
      );
      options.push({
        id: live.name,
        label: live.name,
        providerLabel: preset.name,
        tier: sovereigntyTier,
        ...(curatedMatch
          ? { capabilities: curatedMatch.capabilities, capabilitiesSource: "declared" as const }
          : {}),
        detectedLive: true,
        format: live.format,
        quantization: live.quantization,
      });
    }
    for (const curated of preset.models) {
      if (openrouterFreeEnforced && !isFreeOpenRouterId(curated.id)) continue;
      if (!options.some((opt) => opt.id === curated.id)) {
        options.push({
          id: curated.id,
          label: curated.label ?? curated.id,
          providerLabel: preset.name,
          tier: sovereigntyTier,
          capabilities: curated.capabilities,
          capabilitiesSource: "declared",
        });
      }
    }
    for (const existing of existingProfiles) {
      if (openrouterFreeEnforced && !isFreeOpenRouterId(existing.model)) continue;
      if (
        existing.provider === preset.providerKind &&
        existing.subjectStatus !== "revoked" &&
        !options.some((opt) => opt.id === existing.model)
      ) {
        const declaredCaps = parseDeclaredCapabilitiesOnly(existing.declaredCapabilities);
        options.push({
          id: existing.model,
          label: existing.model,
          providerLabel: t("ui.components.wizards.ProviderSetupWizard.p0_deja_utilise_8b4be7", {
            p0: preset.name,
          }),
          tier: sovereigntyTier,
          ...(declaredCaps.length > 0
            ? { capabilities: declaredCaps, capabilitiesSource: "declared" as const }
            : {}),
        });
      }
    }
    return options;
  }, [detectedModels, existingProfiles, openrouterFreeEnforced, preset, sovereigntyTier, t]);

  if (!isOpen) return null;

  if (isEnterpriseLocked) {
    return (
      <ModalOverlay
        className="ui-modal-backdrop"
        isOpen={isOpen}
        isDismissable
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <Modal className="ui-modal-shell">
          <Dialog
            className="ui-modal-dialog"
            aria-label={t(
              "ui.components.CloudProviderProfileForm.fournisseurs_gouvernes_par_v_a108ab",
            )}
            data-testid="provider-wizard-enterprise-locked"
          >
            <div className="ui-modal-header">
              <div className="ui-modal-heading">
                <Heading slot="title" className="ui-modal-title">
                  {t(
                    "ui.components.CloudProviderProfileForm.fournisseurs_gouvernes_par_v_a108ab",
                  )}{" "}
                </Heading>
                <p className="ui-modal-subtitle">
                  {t(
                    "ui.components.wizards.ProviderSetupWizard.votre_catalogue_de_modeles_e_0cbbe5",
                  )}{" "}
                </p>
              </div>
              <Button
                className="shell-icon-button ui-modal-close"
                aria-label={t("shell.close")}
                onPress={onClose}
                data-testid="provider-setup-wizard-btn-close"
              >
                <X size={16} strokeWidth={1.85} aria-hidden="true" />
              </Button>
            </div>
            <div className="ui-modal-body space-stack">
              <div className="ui-wizard-info-box" role="note">
                <ShieldCheck size={16} strokeWidth={2} aria-hidden="true" />
                <span>
                  {t(
                    "ui.components.wizards.ProviderSetupWizard.tous_les_modeles_actifs_auto_fbef87",
                  )}{" "}
                </span>
              </div>
            </div>
            <div className="ui-modal-footer">
              <Button
                className="control-button"
                onPress={onClose}
                data-testid="provider-setup-wizard-btn-close-2"
              >
                {t("shell.close")}{" "}
              </Button>
              {aiGuardProvidersUrl ? (
                <a
                  href={aiGuardProvidersUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="control-button control-button-primary"
                  data-testid="provider-wizard-aiguard-link"
                >
                  <span>
                    {t(
                      "ui.components.CloudProviderProfileForm.gerer_les_fournisseurs_dans__0d47fc",
                    )}
                  </span>
                  <ExternalLink size={14} strokeWidth={1.85} aria-hidden="true" />
                </a>
              ) : null}
            </div>
          </Dialog>
        </Modal>
      </ModalOverlay>
    );
  }

  function choosePreset(next: ProviderWizardPreset) {
    if (next.presetId === preset.presetId) return;
    draftsByPresetRef.current.set(preset.presetId, {
      profileName,
      endpoint,
      placement,
      authChoice,
      maxInflightInput,
      caCertFile,
      clientCertFile,
      clientKeyFile,
      extraHeadersText,
      selectedModel,
      inputPrice,
      outputPrice,
      validUntil,
    });
    const restored = draftsByPresetRef.current.get(next.presetId);
    activeProbeTokenRef.current += 1;
    probingLockRef.current = false;
    setPreset(next);
    setStepResetNotice(null);
    if (restored) {
      setProfileName(restored.profileName);
      setEndpoint(restored.endpoint);
      setPlacement(restored.placement);
      setAuthChoice(restored.authChoice);
      setMaxInflightInput(restored.maxInflightInput);
      setCaCertFile(restored.caCertFile);
      setClientCertFile(restored.clientCertFile);
      setClientKeyFile(restored.clientKeyFile);
      setExtraHeadersText(restored.extraHeadersText);
      setSelectedModel(restored.selectedModel);
      setInputPrice(restored.inputPrice);
      setOutputPrice(restored.outputPrice);
      setValidUntil(restored.validUntil);
    } else {
      const nextPlacement: ProviderPlacementClass =
        hideLocalHostPresets && next.defaultPlacement === "local_loopback"
          ? "self_hosted_private"
          : next.defaultPlacement;
      setProfileName(next.name);
      setEndpoint(next.defaultEndpoint);
      setPlacement(nextPlacement);
      setAuthChoice(
        !hasNativeSecretChannel && next.defaultAuth === "secret_ref" ? "none" : next.defaultAuth,
      );
      setMaxInflightInput(String(next.defaultMaxInflight));
      setCaCertFile("");
      setClientCertFile("");
      setClientKeyFile("");
      setExtraHeadersText("");
      const firstModel = next.models[0];
      setSelectedModel(firstModel?.id ?? "");
      setInputPrice(
        firstModel?.inputUsdPerMillion !== undefined ? String(firstModel.inputUsdPerMillion) : "",
      );
      setOutputPrice(
        firstModel?.outputUsdPerMillion !== undefined ? String(firstModel.outputUsdPerMillion) : "",
      );
      setValidUntil(defaultValidUntilDate());
    }
    setUnknownModelPricingNotice(false);
    setPricingDisclosureOpen(false);
    setProbeFeedback({ kind: "idle" });
    setStep2Error(null);
    setStep2ErrorField(null);
    setSaveError(null);
  }

  function validateConnectionStep(): { error?: string; focusTarget?: "endpoint" | "maxInflight" } {
    const trimmedEndpoint = endpoint.trim();
    const isLocal = placement === "local_loopback";
    const isCloud = placement === "external_cloud";
    if (!isEndpointWithoutCredentials(trimmedEndpoint)) {
      return {
        error: t("ui.components.wizards.ProviderSetupWizard.renseignez_une_adresse_http__7f4306"),
        focusTarget: "endpoint",
      };
    }
    if (!isLocal && !trimmedEndpoint.startsWith("https://")) {
      return {
        error: t("ui.components.wizards.ProviderSetupWizard.les_serveurs_distants_et_clo_c1f887"),
        focusTarget: "endpoint",
      };
    }
    const maxInflight = Number(maxInflightInput);
    if (!Number.isSafeInteger(maxInflight) || maxInflight < 1 || maxInflight > 50) {
      return {
        error: t("ui.components.CloudProviderProfileForm.le_nombre_d_executions_simul_f6ce49"),
        focusTarget: "maxInflight",
      };
    }
    if (!isLocal) {
      if (!hideLocalHostPresets) {
        const cert = clientCertFile.trim();
        const key = clientKeyFile.trim();
        if (cert.length > 0 !== key.length > 0) {
          return {
            error: t(
              "ui.components.wizards.ProviderSetupWizard.l_authentification_mutuelle__42a639",
            ),
          };
        }
      }
      const parsedHeaders = parseHeadersSafe(extraHeadersText);
      if (parsedHeaders.error) {
        return { error: parsedHeaders.error };
      }
    }
    const requiresSecret = authChoice === "secret_ref" || isCloud;
    if (requiresSecret && !hasNativeSecretChannel) {
      return {
        error: t("ui.components.wizards.ProviderSetupWizard.en_mode_web_securise_les_cle_0fb31c"),
      };
    }
    return {};
  }

  function buildProfilePayload(modelId: string): {
    payload?: Record<string, unknown>;
    businessSignature?: string;
    error?: string;
    pricingError?: boolean;
  } {
    const connCheck = validateConnectionStep();
    if (connCheck.error) {
      return { error: connCheck.error };
    }
    const trimmedEndpoint = endpoint.trim();
    const trimmedModel = modelId.trim();
    const isLocal = placement === "local_loopback";
    const isCloud = placement === "external_cloud";
    const maxInflight = Number(maxInflightInput);
    const ca = !isLocal && !hideLocalHostPresets ? caCertFile.trim() : "";
    const cert = !isLocal && !hideLocalHostPresets ? clientCertFile.trim() : "";
    const key = !isLocal && !hideLocalHostPresets ? clientKeyFile.trim() : "";
    const parsedHeaders = isLocal ? { headers: {} } : parseHeadersSafe(extraHeadersText);
    if (parsedHeaders.error) {
      return { error: parsedHeaders.error };
    }
    if (!trimmedModel) {
      return {
        error: t("ui.components.wizards.ProviderSetupWizard.choisissez_un_modele_dans_la_62969d"),
      };
    }
    if (openrouterFreeEnforced && !isFreeOpenRouterId(trimmedModel)) {
      return {
        error: t("ui.components.wizards.ProviderSetupWizard.politique_modeles_gratuits_a_c9a826"),
      };
    }

    const requiresSecret = authChoice === "secret_ref" || isCloud;
    if (requiresSecret && !transport.completeNativeSecretImport) {
      return {
        error: t("ui.components.wizards.ProviderSetupWizard.en_mode_web_securise_les_cle_b19b5b"),
      };
    }

    let pricingPayload: Record<string, unknown>;
    let stablePricingKey: Record<string, unknown>;
    if (!isCloud) {
      pricingPayload = { kind: "none_local" };
      stablePricingKey = pricingPayload;
    } else {
      const inputMicros = usdToMicros(inputPrice);
      if (inputMicros === null) {
        return {
          error: t("ui.components.wizards.ProviderSetupWizard.tarif_d_entree_invalide_sais_fb9f74"),
          pricingError: true,
        };
      }
      const outputMicros = usdToMicros(outputPrice);
      if (outputMicros === null) {
        return {
          error: t("ui.components.wizards.ProviderSetupWizard.tarif_de_sortie_invalide_sai_f418c1"),
          pricingError: true,
        };
      }
      const nowMs = Date.now();
      const endOfDay = Date.parse(`${validUntil}T23:59:59.999Z`);
      if (!validUntil.trim() || !Number.isSafeInteger(endOfDay) || endOfDay <= nowMs) {
        return {
          error: t("ui.components.wizards.ProviderSetupWizard.date_de_validite_des_tarifs__ea79ea"),
          pricingError: true,
        };
      }
      pricingPayload = {
        kind: "user_declared",
        stale_policy: "block",
        entry: {
          currency: "USD",
          input_micros_per_million: inputMicros,
          output_micros_per_million: outputMicros,
          cached_input_micros_per_million: null,
          cache_write_micros_per_million: null,
          observed_at_ms: stableObservedAtRef.current,
          valid_until_ms: endOfDay,
          source_url: null,
        },
      };
      stablePricingKey = {
        kind: "user_declared",
        input_micros_per_million: inputMicros,
        output_micros_per_million: outputMicros,
        valid_until_ms: endOfDay,
      };
    }

    const payload: Record<string, unknown> = {
      provider_kind: preset.providerKind,
      dialect: { kind: preset.dialect, version: 1 },
      endpoint: trimmedEndpoint,
      model: trimmedModel,
      locality: isLocal ? "local_only" : "approved_remote",
      placement_class: placement,
      server_management: "user_managed",
      auth: requiresSecret
        ? { kind: "secret_ref", secret_ref: profileIdRef.current }
        : { kind: "none" },
      limits: { ...DEFAULT_PROVIDER_LIMITS, max_inflight: maxInflight },
      declared_capabilities: [...resolveKnownDeclaredCapabilities(preset, trimmedModel)],
      pricing: pricingPayload,
    };

    if (ca.length > 0 || (cert.length > 0 && key.length > 0)) {
      const tls: Record<string, string> = {};
      if (ca.length > 0) tls.ca_cert_file = ca;
      if (cert.length > 0 && key.length > 0) {
        tls.client_cert_file = cert;
        tls.client_key_file = key;
      }
      payload.tls = tls;
    }

    const mergedHeaders: Record<string, string> = { ...parsedHeaders.headers };
    const cleanLabel = sanitizeProfileLabelHeader(profileName);
    if (cleanLabel.length > 0) {
      mergedHeaders[PROFILE_LABEL_HEADER] = cleanLabel;
    }
    if (Object.keys(mergedHeaders).length > 0) {
      payload.extra_headers = mergedHeaders;
    }

    const businessSignature = JSON.stringify({ ...payload, pricing: stablePricingKey });
    return { payload, businessSignature };
  }

  async function ensureSecretCapturedIfNeeded(): Promise<string | null> {
    const requiresSecret = authChoice === "secret_ref" || placement === "external_cloud";
    if (!requiresSecret) return null;
    if (!transport.completeNativeSecretImport) {
      return t("ui.components.wizards.ProviderSetupWizard.les_cles_api_cloud_ne_sont_p_f066cc");
    }
    const profileId = profileIdRef.current;
    const trimmedEndpoint = endpoint.trim();
    const existingSecret = capturedSecretRef.current;
    if (
      existingSecret &&
      existingSecret.profileId === profileId &&
      existingSecret.providerKind === preset.providerKind &&
      existingSecret.endpoint === trimmedEndpoint &&
      existingSecret.authChoice === authChoice
    ) {
      return null;
    }
    const importSessionId = newUuid();
    const beginReceipt = await transport.submitCommand("BeginSecretImport", {
      project_id: scope,
      aggregate_id: importSessionId,
      command_id: newUuid(),
      expected_revision: 0,
      payload: {
        namespace: "provider",
        purpose: "api_key",
        secret_kind: "api_key",
        target_kind: "provider_profile",
        target_id: profileId,
      },
    });
    if (beginReceipt.state !== "accepted" && beginReceipt.state !== "completed") {
      return t("ui.components.wizards.ProviderSetupWizard.impossible_d_ouvrir_la_fenet_5fda46");
    }
    const outcome = await transport.completeNativeSecretImport({
      import_session_id: importSessionId,
      secret_ref_id: profileId,
      prompt_label: t("ui.components.CloudProviderProfileForm.cle_api_p0_1cc9de", {
        p0: preset.name,
      }),
      purpose: "api_key",
      max_bytes: null,
    });
    if (outcome.state !== "completed") {
      return t("ui.components.wizards.ProviderSetupWizard.import_de_cle_annule_ou_non__33b77b");
    }
    const expectedSecretRevision =
      existingSecret && existingSecret.profileId === profileId ? existingSecret.revision : 0;
    try {
      const bindReceipt = await transport.submitCommand("SetSecretReference", {
        project_id: scope,
        aggregate_id: profileId,
        command_id: newUuid(),
        expected_revision: expectedSecretRevision,
        payload: {
          secret_ref_id: profileId,
          opaque_secret_ref: outcome.secret_ref_id,
          target_kind: "provider_profile",
          target_id: profileId,
          reason: "Clé fournisseur associée depuis l’assistant",
        },
      });
      if (bindReceipt.state === "blocked" || bindReceipt.state === "rejected") {
        return t("ui.components.wizards.ProviderSetupWizard.l_association_de_la_cle_api__04a646");
      }
      if (bindReceipt.state === "completed") {
        capturedSecretRef.current = {
          profileId,
          revision:
            bindReceipt.new_revision > 0 ? bindReceipt.new_revision : expectedSecretRevision + 1,
          providerKind: preset.providerKind,
          endpoint: trimmedEndpoint,
          authChoice,
        };
        return null;
      }
    } catch {
      // Vérifie la liaison effective avant de conclure.
    }
    if (await isSecretReferenceLinked(transport, scope, profileId)) {
      capturedSecretRef.current = {
        profileId,
        revision: expectedSecretRevision + 1,
        providerKind: preset.providerKind,
        endpoint: trimmedEndpoint,
        authChoice,
      };
      return null;
    }
    return t("ui.components.wizards.ProviderSetupWizard.l_association_de_la_cle_api__789295");
  }

  async function persistProfileRevision(
    modelId: string,
  ): Promise<{ version: number } | { error: string; pricingError?: boolean }> {
    const built = buildProfilePayload(modelId);
    if (built.error || !built.payload || !built.businessSignature) {
      return {
        error:
          built.error ??
          t("ui.components.wizards.ProviderSetupWizard.configuration_incomplete_39c55b"),
        ...(built.pricingError ? { pricingError: true } : {}),
      };
    }
    const signature = built.businessSignature;
    if (
      committedStateRef.current.version > 0 &&
      committedStateRef.current.signature === signature
    ) {
      return { version: committedStateRef.current.version };
    }
    const secretError = await ensureSecretCapturedIfNeeded();
    if (secretError) {
      return { error: secretError };
    }
    const command: GuiCommandInput = {
      project_id: scope,
      aggregate_id: profileIdRef.current,
      command_id: newUuid(),
      expected_revision: committedStateRef.current.version,
      payload: built.payload,
    };
    const writePromise = transport.submitCommand("SetProviderProfile", command);
    inFlightProfileWriteRef.current = writePromise;
    let receipt: CommandReceipt;
    try {
      receipt = await writePromise;
    } finally {
      if (inFlightProfileWriteRef.current === writePromise) {
        inFlightProfileWriteRef.current = null;
      }
    }
    if (receipt.state === "blocked" || receipt.state === "rejected") {
      return {
        error: t("ui.components.wizards.ProviderSetupWizard.le_service_local_a_refuse_ce_c54d89"),
      };
    }
    let confirmedVersion =
      Number.isSafeInteger(receipt.new_revision) && receipt.new_revision > 0
        ? receipt.new_revision
        : 0;
    if (confirmedVersion <= 0 || receipt.state === "accepted") {
      try {
        const readBack = await transport.executeQuery("GetProviderProfile", {
          project_id: scope,
          payload: { profile_id: profileIdRef.current },
        });
        const reloaded = profileDetail(readBack.result);
        if (
          reloaded.id === profileIdRef.current &&
          Number.isSafeInteger(reloaded.version) &&
          reloaded.version > committedStateRef.current.version
        ) {
          confirmedVersion = reloaded.version;
        }
      } catch {
        // Profile not yet readable / revision not yet confirmed.
      }
    }
    if (confirmedVersion <= 0) {
      return {
        error: t("ui.components.wizards.ProviderSetupWizard.revision_en_attente_confirmation"),
      };
    }
    const nextVersion = confirmedVersion;
    committedStateRef.current = { version: nextVersion, signature };
    // AUI-1131 : si l'assistant a été démonté/annulé pendant la création en vol sans gestion active
    // par handleDismiss, lancer immédiatement la révocation différée pour éviter tout profil orphelin.
    if (
      (dismissedDuringWriteRef.current || !mountedRef.current) &&
      !savedFinalRef.current &&
      !dismissHandlingCleanupRef.current
    ) {
      const tempId = profileIdRef.current;
      committedStateRef.current = { version: 0, signature: "" };
      void transport
        .submitCommand("RevokeSubject", {
          project_id: scope,
          aggregate_id: tempId,
          command_id: newUuid(),
          expected_revision: 0,
          payload: {
            subject_kind: "provider_profile",
            subject_id: tempId,
            scope_kind: scope ? "project" : "global",
            scope_id: scope ?? "global",
            reason: "Nettoyage automatique après annulation de l’assistant fournisseur",
          },
        })
        .catch(() => {
          // Assistant déjà démonté : la tentative différée a été émise.
        });
    }
    return { version: nextVersion };
  }

  function applyModelSelection(nextModel: string) {
    setSelectedModel(nextModel);
    if (openrouterFreeEnforced && nextModel.trim().length > 0 && !isFreeOpenRouterId(nextModel)) {
      setSaveError(
        t("ui.components.wizards.ProviderSetupWizard.politique_modeles_gratuits_a_c9a826"),
      );
    } else {
      setSaveError(null);
    }
    const presetMatch = preset.models.find((m) => m.id === nextModel);
    if (
      presetMatch &&
      presetMatch.inputUsdPerMillion !== undefined &&
      presetMatch.outputUsdPerMillion !== undefined
    ) {
      setInputPrice(String(presetMatch.inputUsdPerMillion));
      setOutputPrice(String(presetMatch.outputUsdPerMillion));
      setUnknownModelPricingNotice(false);
    } else if (placement === "external_cloud") {
      setInputPrice("");
      setOutputPrice("");
      setUnknownModelPricingNotice(true);
      setPricingDisclosureOpen(true);
    }
  }

  async function handleTestAndDetect() {
    if (workspaceScoped) {
      setProbeFeedback({ kind: "error", message: t("workspaceScope.instanceAdminUnavailable") });
      return;
    }
    if (
      probingLockRef.current ||
      probeFeedback.kind === "probing" ||
      !preset.supportsInventoryProbe
    )
      return;
    probingLockRef.current = true;
    const probeToken = activeProbeTokenRef.current + 1;
    activeProbeTokenRef.current = probeToken;
    const probeServerSignature = currentServerSignature;
    const isCurrentProbe = () => mountedRef.current && activeProbeTokenRef.current === probeToken;
    setStep2Error(null);
    setSaveError(null);
    setProbeFeedback({
      kind: "probing",
      stage: t("ui.components.wizards.ProviderSetupWizard.preparation_de_la_sonde_four_2f7e3e"),
    });
    try {
      const seedModel = selectedModel.trim() || preset.models[0]?.id || "default";
      const persisted = await persistProfileRevision(seedModel);
      if (!isCurrentProbe()) return;
      if ("error" in persisted) {
        setProbeFeedback({ kind: "error", message: persisted.error });
        return;
      }

      setProbeFeedback({
        kind: "probing",
        stage: t("ui.components.wizards.ProviderSetupWizard.autorisation_de_la_detection_53aa73"),
      });
      const [statusRes, policyRes, profileRes] = await Promise.all([
        transport.executeQuery("GetDaemonStatus", { project_id: null, payload: {} }),
        transport.executeQuery("ReadPolicySummary", { project_id: scope, payload: {} }),
        transport.executeQuery("GetProviderProfile", {
          project_id: scope,
          payload: { profile_id: profileIdRef.current, profile_version: persisted.version },
        }),
      ]);
      if (!isCurrentProbe()) return;

      const detail = profileDetail(profileRes.result);
      const statusRec = asRecord(statusRes.result);
      const ownerUid = readOptionalNumber(statusRec, "owner_uid");
      const actorId = readOptionalString(statusRec, "actor_id");
      const operatorPrincipal = actorId ?? (ownerUid !== null ? `uid:${String(ownerUid)}` : null);
      const authorityGeneration = readOptionalString(statusRec, "authority_generation");
      const policyRec = asRecord(policyRes.result);
      const globalPolicy = asOptionalRecord(policyRec.global_policy);
      const projectPolicy = asOptionalRecord(policyRec.project_policy);
      const effectiveIsolation =
        readOptionalString(policyRec, "effective_isolation_mode") === "strict"
          ? "strict"
          : "standard";

      const expectedLocality = placement === "local_loopback" ? "local_only" : "approved_remote";
      const existingMandate = transportProbeMandates(policyRes.result, "inventory").find(
        (m) =>
          m.scopeKind === (scope === null ? "global" : "project") &&
          m.scopeId === (scope ?? "global") &&
          (operatorPrincipal === null || m.principal === operatorPrincipal) &&
          m.profileId === detail.id &&
          m.profileVersion === detail.version &&
          m.configurationDigest === detail.configurationDigest,
      );

      let mandateRef = existingMandate?.reference ?? null;
      if (!mandateRef) {
        if (operatorPrincipal === null || !authorityGeneration) {
          setProbeFeedback({
            kind: "error",
            message: t(
              "ui.components.wizards.ProviderSetupWizard.impossible_d_identifier_la_s_ace806",
            ),
          });
          return;
        }
        const grantReceipt = await transport.submitCommand("SetPolicy", {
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
            policy_version: `wizard-probe-${String(Date.now())}`,
            reason: "Détection des modèles lancée par l’opérateur",
            provider_probe_mandate: {
              kind: "issue",
              principal_id: operatorPrincipal,
              profile_id: detail.id,
              profile_version: detail.version,
              phase: "inventory",
              locality: expectedLocality,
              capability_set: [],
              limits: {
                timeout_ms: 5000,
                max_calls: 0,
                max_output_tokens: 0,
                max_cost_usd_micros: 0,
              },
              expires_at_ms: Date.now() + 300_000,
            },
          },
        });
        if (!isCurrentProbe()) return;
        if (grantReceipt.state === "blocked" || grantReceipt.state === "rejected") {
          setProbeFeedback({
            kind: "error",
            message: t(
              "ui.components.wizards.ProviderSetupWizard.l_autorisation_de_sonde_a_et_9d4ac9",
            ),
          });
          return;
        }
        mandateRef = grantReceipt.receipt_id;
      }

      setProbeFeedback({ kind: "probing", stage: "Interrogation du serveur fournisseur…" });
      const probeId = newUuid();
      const probeReceipt = await transport.submitCommand("TestProviderProfile", {
        project_id: scope,
        aggregate_id: probeId,
        command_id: newUuid(),
        expected_revision: 0,
        payload: {
          profile_id: detail.id,
          profile_version: detail.version,
          phase: "inventory",
          capability_set: [],
          limits: {
            timeout_ms: 5000,
            max_calls: 0,
            max_output_tokens: 0,
            max_cost_usd_micros: 0,
          },
          locality: expectedLocality,
          mandate_ref: mandateRef,
        },
      });
      if (!isCurrentProbe()) return;
      if (probeReceipt.state === "blocked" || probeReceipt.state === "rejected") {
        setProbeFeedback({
          kind: "error",
          message: t(
            "ui.components.wizards.ProviderSetupWizard.la_detection_a_ete_bloquee_p_4dfdae",
          ),
        });
        return;
      }

      // Attente active bornée de l’observation réelle côté service, strictement liée à probeId.
      for (let i = 0; i < 18; i += 1) {
        await waitMs(220);
        if (!isCurrentProbe()) return;
        const pollRes = await transport.executeQuery("GetProviderProfile", {
          project_id: scope,
          payload: { profile_id: detail.id, profile_version: detail.version },
        });
        if (!isCurrentProbe()) return;
        const polled = profileDetail(pollRes.result);
        const latest = polled.latestProbeOutcome;
        if (!latest || latest.probeId !== probeId) {
          continue;
        }
        const liveModels = currentProviderInventory(polled);
        if (liveModels !== null) {
          const allowedLive = openrouterFreeEnforced
            ? liveModels.filter((m) => isFreeOpenRouterId(m.name))
            : liveModels;
          setDetectedResult({ serverSignature: probeServerSignature, models: allowedLive });
          const first = allowedLive[0];
          if (first) {
            applyModelSelection(first.name);
          }
          const filteredOutCount = liveModels.length - allowedLive.length;
          setProbeFeedback({
            kind: "success",
            count: allowedLive.length,
            message:
              allowedLive.length > 0
                ? `Connexion réussie · ${String(allowedLive.length)} ${allowedLive.length > 1 ? "modèles détectés en direct" : "modèle détecté en direct"}${filteredOutCount > 0 ? ` (${String(filteredOutCount)} exclus par la politique gratuite)` : ""}.`
                : filteredOutCount > 0
                  ? t(
                      "ui.components.wizards.ProviderSetupWizard.connexion_etablie_mais_aucun_b8af12",
                    )
                  : t(
                      "ui.components.wizards.ProviderSetupWizard.connexion_etablie_mais_aucun_57872b",
                    ),
          });
          if (allowedLive.length > 0) {
            setStep(3);
          }
          return;
        }
        if (latest.outcome !== "pending") {
          const reason =
            probeReasonLabel(latest.reason) ??
            t("ui.components.wizards.ProviderSetupWizard.le_serveur_n_a_pas_renvoye_l_9ec48d");
          setProbeFeedback({ kind: "error", message: reason });
          return;
        }
      }

      if (isCurrentProbe()) {
        setProbeFeedback({
          kind: "error",
          message: t(
            "ui.components.wizards.ProviderSetupWizard.le_serveur_met_trop_de_temps_6f8c9e",
          ),
        });
      }
    } catch (error) {
      if (isCurrentProbe()) {
        setProbeFeedback({ kind: "error", message: extractErrorDetails(error).message });
      }
    } finally {
      if (activeProbeTokenRef.current === probeToken) {
        probingLockRef.current = false;
      }
    }
  }

  async function handleSaveFinal() {
    if (savingLockRef.current || saving) return;
    savingLockRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const persisted = await persistProfileRevision(selectedModel);
      if ("error" in persisted) {
        if (mountedRef.current) {
          setSaveError(persisted.error);
          if (persisted.pricingError) {
            setPricingDisclosureOpen(true);
          }
        }
        return;
      }
      savedFinalRef.current = true;
      if (autoTestAndDefault) {
        const savedProfileId = profileIdRef.current;
        const savedVersion = committedStateRef.current.version;
        if (savedProfileId) {
          let qualificationSucceeded = false;
          try {
            const testReceipt = await transport.submitCommand("TestProviderProfile", {
              command_id: newUuid(),
              project_id: scope,
              aggregate_id: savedProfileId,
              expected_revision: savedVersion,
              payload: { profile_id: savedProfileId },
            });
            qualificationSucceeded = testReceipt.state === "completed";
          } catch {
            qualificationSucceeded = false;
          }
          if (qualificationSucceeded) {
            let settingsRevision = 0;
            try {
              const settingsRes = await transport.executeQuery("ReadSettings", {
                project_id: scope,
                payload: {},
              });
              const settingsRec = asOptionalRecord(settingsRes.result);
              const parsedRev = settingsRec ? readOptionalNumber(settingsRec, "revision") : null;
              if (parsedRev !== null && Number.isSafeInteger(parsedRev) && parsedRev >= 0) {
                settingsRevision = parsedRev;
              }
            } catch {
              // Keep expected_revision 0 when ReadSettings is unavailable.
            }
            let settingsAggregateId: string | null = scope;
            if (settingsAggregateId === null) {
              try {
                const statusRes = await transport.executeQuery("GetDaemonStatus", {
                  project_id: null,
                  payload: {},
                });
                settingsAggregateId = readOptionalString(
                  asRecord(statusRes.result),
                  "authority_generation",
                );
              } catch {
                settingsAggregateId = null;
              }
            }
            let settingsAccepted = true;
            if (settingsAggregateId) {
              try {
                const settingsReceipt = await transport.submitCommand("SetSettings", {
                  command_id: newUuid(),
                  project_id: scope,
                  aggregate_id: settingsAggregateId,
                  expected_revision: settingsRevision,
                  payload: {
                    scope_kind: scope === null ? "user" : "project",
                    scope_id: scope ?? "default",
                    patch: {
                      chat_default_profile: {
                        operation: "set",
                        profile_id: savedProfileId,
                        profile_version: savedVersion,
                      },
                    },
                  },
                });
                settingsAccepted =
                  settingsReceipt.state !== "rejected" && settingsReceipt.state !== "blocked";
              } catch {
                // Best-effort preference persistence when SetSettings is unavailable.
              }
            }
            if (settingsAccepted) {
              try {
                if (typeof window !== "undefined") {
                  window.localStorage.setItem(
                    `unleash.chat.profile.${scope ?? "global"}`,
                    savedProfileId,
                  );
                }
              } catch {
                // Ignore restricted storage.
              }
            }
          }
        }
      }
      clearWizardDraft(scope);
      onSaved();
      if (mountedRef.current) {
        onClose();
      }
    } catch (error) {
      if (mountedRef.current) {
        setSaveError(extractErrorDetails(error).message);
      }
    } finally {
      savingLockRef.current = false;
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  }

  async function handleDismiss() {
    if (cleaningUp) return;
    activeProbeTokenRef.current += 1;
    probingLockRef.current = false;
    clearWizardDraft(scope);
    // AUD-P5-UNLEASH-017 / AUI-1131 : suivre aussi une création en vol (version === 0) pour déclencher
    // la suppression différée dès réception du reçu et afficher tout échec de nettoyage.
    const pendingWrite = inFlightProfileWriteRef.current;
    if (pendingWrite !== null && !savedFinalRef.current) {
      dismissedDuringWriteRef.current = true;
      dismissHandlingCleanupRef.current = true;
      setCleaningUp(true);
      setCleanupError(null);
      try {
        await pendingWrite;
      } catch {
        // Si la création en vol a échoué, aucun profil orphelin n'a été créé.
      }
      // Laisser micro-tâche à persistProfileRevision pour mettre à jour committedStateRef.
      await Promise.resolve();
      dismissHandlingCleanupRef.current = false;
      if (!mountedRef.current) return;
      if (committedStateRef.current.version === 0) {
        setCleaningUp(false);
        onClose();
        return;
      }
    }
    if (committedStateRef.current.version > 0 && !savedFinalRef.current) {
      const tempId = profileIdRef.current;
      setCleaningUp(true);
      setCleanupError(null);
      try {
        const receipt = await transport.submitCommand("RevokeSubject", {
          project_id: scope,
          aggregate_id: tempId,
          command_id: newUuid(),
          expected_revision: 0,
          payload: {
            subject_kind: "provider_profile",
            subject_id: tempId,
            scope_kind: scope ? "project" : "global",
            scope_id: scope ?? "global",
            reason: "Nettoyage automatique après annulation de l’assistant fournisseur",
          },
        });
        if (!mountedRef.current) return;
        if (receipt.state === "blocked" || receipt.state === "rejected") {
          setCleanupError({
            message: t(
              "ui.components.wizards.ProviderSetupWizard.le_nettoyage_automatique_du__ae72ca",
            ),
            tempProfileId: tempId,
          });
          return;
        }
        committedStateRef.current = { version: 0, signature: "" };
        onClose();
      } catch {
        if (!mountedRef.current) return;
        setCleanupError({
          message: t(
            "ui.components.wizards.ProviderSetupWizard.le_nettoyage_du_profil_tempo_568dd1",
          ),
          tempProfileId: tempId,
        });
      } finally {
        if (mountedRef.current) {
          setCleaningUp(false);
        }
      }
      return;
    }
    onClose();
  }

  return (
    <ModalOverlay
      className="ui-modal-backdrop"
      isOpen={isOpen}
      isDismissable={!cleaningUp}
      onOpenChange={(open) => {
        if (!open) void handleDismiss();
      }}
    >
      <Modal className="ui-modal-shell ui-modal-lg">
        <Dialog
          className="ui-modal-dialog"
          aria-label={t(
            "ui.components.wizards.ProviderSetupWizard.assistant_d_ajout_de_fournis_925ff2",
          )}
          data-testid="provider-wizard-modal"
        >
          <div className="ui-modal-header">
            <div className="ui-modal-heading">
              <Heading slot="title" className="ui-modal-title">
                {initialDraft
                  ? "Dupliquer un profil IA"
                  : t("ui.components.CommandPalette.ajouter_un_fournisseur_ia_6f5b74")}
              </Heading>
              <p className="ui-modal-subtitle">
                {t(
                  "ui.components.wizards.ProviderSetupWizard.configurez_votre_serveur_en__acab68",
                )}{" "}
              </p>
            </div>
            <Button
              className="shell-icon-button ui-modal-close"
              aria-label={t(
                "ui.components.wizards.ProviderSetupWizard.fermer_l_assistant_fournisse_246265",
              )}
              isDisabled={cleaningUp}
              onPress={() => {
                void handleDismiss();
              }}
              data-testid="provider-setup-wizard-btn-fermer-l-assistant-fournisse"
            >
              <X size={16} strokeWidth={1.85} aria-hidden="true" />
            </Button>
          </div>

          <nav
            className="ui-wizard-steps ui-wizard-steps-dialog"
            aria-label={t(
              "ui.components.wizards.ProviderSetupWizard.etapes_de_configuration_1a628a",
            )}
            data-testid="provider-setup-wizard-nav-etapes-de-configuration"
          >
            <span
              className="ui-wizard-step-pill"
              aria-current={step === 1 ? "step" : undefined}
              data-testid="provider-setup-wizard-badge-1-fournisseur"
            >
              {t("ui.components.wizards.ProviderSetupWizard.1_fournisseur_709577")}{" "}
            </span>
            <span
              className="ui-wizard-step-pill"
              aria-current={step === 2 ? "step" : undefined}
              data-testid="provider-setup-wizard-badge-2-connexion-detection"
            >
              {t("ui.components.wizards.ProviderSetupWizard.2_connexion_detection_d8aea8")}{" "}
            </span>
            <span
              className="ui-wizard-step-pill"
              aria-current={step === 3 ? "step" : undefined}
              data-testid="provider-setup-wizard-badge-3-choix-du-modele"
            >
              {t("ui.components.wizards.ProviderSetupWizard.3_choix_du_modele_1ae593")}{" "}
            </span>
          </nav>

          <div className="ui-modal-body space-stack">
            {cleaningUp ? (
              <p
                role="status"
                className="space-muted"
                data-testid="provider-setup-wizard-alert-nettoyage-du-profil-temporai"
              >
                {t(
                  "ui.components.wizards.ProviderSetupWizard.nettoyage_du_profil_temporai_e9aa34",
                )}{" "}
              </p>
            ) : null}
            {cleanupError ? (
              <div
                className="space-error-box space-stack"
                role="alert"
                data-testid="provider-wizard-cleanup-error"
              >
                <span>{cleanupError.message}</span>
                <small className="mono">
                  {t("ui.components.wizards.ProviderSetupWizard.profil_temporaire_4c3907")}{" "}
                  {cleanupError.tempProfileId}
                </small>
                <div className="space-actions">
                  <Button
                    className="control-button"
                    onPress={() => {
                      void handleDismiss();
                    }}
                    data-testid="provider-setup-wizard-btn-reessayer-le-nettoyage"
                  >
                    {t(
                      "ui.components.wizards.ProviderSetupWizard.reessayer_le_nettoyage_c3f01a",
                    )}{" "}
                  </Button>
                  <Button
                    className="control-button"
                    onPress={() => {
                      setCleanupError(null);
                      onClose();
                    }}
                    data-testid="provider-setup-wizard-btn-fermer-sans-confirmer-le-net"
                  >
                    {t(
                      "ui.components.wizards.ProviderSetupWizard.fermer_sans_confirmer_le_net_d76e8e",
                    )}{" "}
                  </Button>
                </div>
              </div>
            ) : null}
            {step === 1 ? (
              <div className="space-stack" data-testid="provider-wizard-step-1">
                {stepResetNotice ? (
                  <div
                    className="ui-wizard-info-box"
                    role="status"
                    data-testid="provider-wizard-step-reset-notice"
                  >
                    <span>{stepResetNotice}</span>
                  </div>
                ) : null}
                {isWebWithoutNativeChannel ? (
                  <div className="ui-wizard-info-box" role="note">
                    <Lock size={15} strokeWidth={2} aria-hidden="true" />
                    <span>
                      {t(
                        "ui.components.wizards.ProviderSetupWizard.mode_web_sans_canal_de_cle_n_dbcd2c",
                      )}{" "}
                    </span>
                    {aiGuardProvidersUrl ? (
                      <a
                        href={aiGuardProvidersUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="control-button"
                        data-testid="provider-setup-wizard-link-ouvrir-ai-guard"
                      >
                        {t("ui.components.CloudProviderProfileForm.ouvrir_ai_guard_69a169")}{" "}
                      </a>
                    ) : null}
                  </div>
                ) : null}
                <div
                  className="ui-wizard-family-tabs"
                  role="group"
                  aria-label={t(
                    "ui.components.wizards.ProviderSetupWizard.filtrer_par_hebergement_f75337",
                  )}
                >
                  {(
                    [
                      ["all", t("ui.components.wizards.ProviderSetupWizard.tous_b97ae3")],
                      ...(hideLocalHostPresets
                        ? []
                        : ([
                            [
                              "local",
                              isWebLocalHost
                                ? t(
                                    "ui.components.wizards.ProviderSetupWizard.local_hote_du_service_949da3",
                                  )
                                : t(
                                    "ui.components.wizards.ProviderSetupWizard.local_sur_ce_poste_7ddb7e",
                                  ),
                            ],
                          ] as const)),
                      [
                        "self_hosted",
                        t("ui.components.wizards.ProviderSetupWizard.auto_heberge_prive_ac230c"),
                      ],
                      ...(hideCloudPresets
                        ? []
                        : ([
                            [
                              "cloud",
                              t("ui.components.wizards.ProviderSetupWizard.cloud_chiffre_b4c31a"),
                            ],
                          ] as const)),
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className={
                        familyFilter === id ? "ui-family-tab ui-family-tab-active" : "ui-family-tab"
                      }
                      aria-pressed={familyFilter === id}
                      onClick={() => {
                        setFamilyFilter(id);
                        const nextVisible = computeVisiblePresets(id);
                        if (
                          !nextVisible.some(
                            (candidate) => candidate.presetId === preset.presetId,
                          ) &&
                          nextVisible[0]
                        ) {
                          choosePreset(nextVisible[0]);
                        }
                      }}
                      data-testid="provider-setup-wizard-btn-item-l1815"
                    >
                      {familyFilter === id ? (
                        <Check
                          size={14}
                          strokeWidth={2.4}
                          className="ui-family-tab-check"
                          aria-hidden="true"
                        />
                      ) : null}
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
                <p className="space-muted" data-testid="provider-wizard-selected-summary">
                  {t("ui.components.wizards.ProviderSetupWizard.fournisseur_selectionne_541924")}{" "}
                  <strong>{preset.name}</strong>
                </p>

                <div
                  className="ui-wizard-preset-grid"
                  role="radiogroup"
                  aria-label={t(
                    "ui.components.wizards.ProviderSetupWizard.choisir_un_fournisseur_9321f5",
                  )}
                >
                  {visiblePresets.length === 0 ? (
                    <p
                      className="space-muted"
                      role="status"
                      data-testid="provider-wizard-empty-presets"
                    >
                      {t(
                        "ui.components.wizards.ProviderSetupWizard.aucun_fournisseur_disponible_4d4e41",
                      )}{" "}
                    </p>
                  ) : (
                    (() => {
                      const enabledPresets = visiblePresets.filter(
                        (candidate) => !(runtime.localOnlyEnforced && candidate.family === "cloud"),
                      );
                      const focusablePresetId =
                        enabledPresets.find((candidate) => candidate.presetId === preset.presetId)
                          ?.presetId ??
                        enabledPresets[0]?.presetId ??
                        null;
                      return visiblePresets.map((item) => {
                        const active = item.presetId === preset.presetId;
                        const blockedByLocalOnly =
                          runtime.localOnlyEnforced && item.family === "cloud";
                        return (
                          <button
                            key={item.presetId}
                            ref={(el) => {
                              presetRadioRefs.current.set(item.presetId, el);
                            }}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            tabIndex={item.presetId === focusablePresetId ? 0 : -1}
                            disabled={blockedByLocalOnly}
                            className={
                              active ? "ui-preset-card ui-preset-card-active" : "ui-preset-card"
                            }
                            data-testid={`provider-preset-${item.presetId}`}
                            onClick={() => {
                              choosePreset(item);
                            }}
                            onKeyDown={(event) => {
                              const delta =
                                event.key === "ArrowRight" || event.key === "ArrowDown"
                                  ? 1
                                  : event.key === "ArrowLeft" || event.key === "ArrowUp"
                                    ? -1
                                    : 0;
                              if (delta === 0 || enabledPresets.length === 0) return;
                              event.preventDefault();
                              const currentIndex = enabledPresets.findIndex(
                                (candidate) => candidate.presetId === item.presetId,
                              );
                              const nextIndex =
                                ((currentIndex >= 0 ? currentIndex : 0) +
                                  delta +
                                  enabledPresets.length) %
                                enabledPresets.length;
                              const nextPreset = enabledPresets[nextIndex];
                              if (!nextPreset) return;
                              choosePreset(nextPreset);
                              presetRadioRefs.current.get(nextPreset.presetId)?.focus();
                            }}
                          >
                            <div className="ui-preset-card-top">
                              <span className="ui-preset-icon">
                                {item.family === "local" ? (
                                  <HardDrive size={17} strokeWidth={1.85} aria-hidden="true" />
                                ) : item.family === "self_hosted" ? (
                                  <Server size={17} strokeWidth={1.85} aria-hidden="true" />
                                ) : (
                                  <Cloud size={17} strokeWidth={1.85} aria-hidden="true" />
                                )}
                              </span>
                              <span
                                className="ui-placement-badge"
                                data-tier={item.family}
                                data-testid="provider-setup-wizard-badge-local"
                              >
                                {item.family === "local"
                                  ? t("ui.components.ui.modelCatalog.local_dc99d5")
                                  : item.family === "self_hosted"
                                    ? t("ui.components.ui.modelCatalog.auto_heberge_868c44")
                                    : "Cloud"}
                              </span>
                            </div>
                            <strong>{item.name}</strong>
                            <p>
                              {blockedByLocalOnly
                                ? t(
                                    "ui.components.wizards.ProviderSetupWizard.desactive_par_votre_politiqu_a40ed4",
                                  )
                                : item.subtitle}
                            </p>
                          </button>
                        );
                      });
                    })()
                  )}
                </div>
              </div>
            ) : null}

            {step === 2 ? (
              <div className="space-stack" data-testid="provider-wizard-step-2">
                <div className="space-form-grid">
                  <label className="space-field">
                    <span>
                      {t("ui.components.wizards.ProviderSetupWizard.nom_du_profil_f5ebf6")}
                    </span>
                    <input
                      className="control-input"
                      data-testid="provider-wizard-name"
                      value={profileName}
                      placeholder={`Ex. ${preset.name}`}
                      onChange={(event) => {
                        setProfileName(event.currentTarget.value);
                      }}
                    />
                  </label>
                  <label className="space-field">
                    <span>
                      {t("ui.components.LocalProviderProfileForm.adresse_du_serveur_de7906")}{" "}
                      {placement === "local_loopback"
                        ? isWebLocalHost
                          ? t(
                              "ui.components.wizards.ProviderSetupWizard.hote_local_du_service_e3e5f8",
                            )
                          : "(poste local)"
                        : "(HTTPS)"}
                    </span>
                    <input
                      ref={endpointInputRef}
                      type="url"
                      className="control-input mono"
                      data-testid="provider-wizard-endpoint"
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      {...(step2ErrorField === "endpoint"
                        ? { "aria-invalid": true as const, "aria-describedby": step2ErrorId }
                        : {})}
                      value={endpoint}
                      onChange={(event) => {
                        setEndpoint(event.currentTarget.value);
                        invalidateActiveProbe();
                        setStep2Error(null);
                        setStep2ErrorField(null);
                      }}
                    />
                  </label>
                </div>

                <div className="space-form-grid">
                  <FilterableSelect
                    label={t("ui.components.wizards.ProviderSetupWizard.mode_de_placement_b94e76")}
                    value={placement}
                    onChange={(next) => {
                      if (
                        next === "local_loopback" ||
                        next === "self_hosted_private" ||
                        next === "external_cloud"
                      ) {
                        setPlacement(next);
                        invalidateActiveProbe();
                        setStep2Error(null);
                        setStep2ErrorField(null);
                        if (next === "external_cloud") setAuthChoice("secret_ref");
                        if (next === "local_loopback") setAuthChoice("none");
                      }
                    }}
                    options={[
                      ...(hideLocalHostPresets
                        ? []
                        : [
                            {
                              value: "local_loopback",
                              label: isWebLocalHost
                                ? "Local sur l’hôte Unleash (boucle locale)"
                                : "Local uniquement (sur ce poste)",
                              description: isWebLocalHost
                                ? "Exécution sur la machine qui héberge le serveur Web Unleash"
                                : "Aucune donnée ne quitte cette machine",
                              badge: "Local",
                              badgeTone: "local" as const,
                              disabled: preset.family === "cloud",
                            },
                          ]),
                      {
                        value: "self_hosted_private",
                        label: hideLocalHostPresets
                          ? "Auto-hébergé privé (réseau du service)"
                          : "Auto-hébergé privé (LAN / VPC)",
                        description: hideLocalHostPresets
                          ? "Serveur d’entreprise HTTPS joignable depuis l’hôte du service Unleash"
                          : "Serveur d’entreprise chiffré en HTTPS",
                        badge: "Auto-hébergé",
                        badgeTone: "self_hosted",
                        disabled: preset.family === "local" || !preset.supportsSelfHosted,
                      },
                      ...(hideCloudPresets
                        ? []
                        : [
                            {
                              value: "external_cloud",
                              label: "Cloud externe chiffré",
                              description: "API fournisseur avec clé API isolée",
                              badge: "Cloud",
                              badgeTone: "cloud" as const,
                              disabled: preset.family === "local",
                            },
                          ]),
                    ]}
                    testIdPrefix="provider-setup-wizard-fselect-mode-de-placement"
                  />
                  <FilterableSelect
                    label="Authentification"
                    value={authChoice}
                    onChange={(next) => {
                      if (next === "none" || next === "secret_ref") {
                        setAuthChoice(next);
                        invalidateActiveProbe();
                        setStep2Error(null);
                      }
                    }}
                    options={[
                      {
                        value: "none",
                        label: "Aucune clé requise",
                        description: "Poste local ou réseau privé protégé",
                        disabled: placement === "external_cloud",
                      },
                      {
                        value: "secret_ref",
                        label: "Clé API (coffre sécurisé)",
                        description: hasNativeSecretChannel
                          ? "Jamais stockée dans le navigateur"
                          : "Indisponible en mode Web sans canal natif",
                        disabled: placement === "local_loopback" || !hasNativeSecretChannel,
                      },
                    ]}
                    testIdPrefix="provider-setup-wizard-fselect-authentification"
                  />
                </div>

                {step2Error ? (
                  <div
                    id={step2ErrorId}
                    className="space-error-box"
                    role="alert"
                    data-testid="provider-wizard-step2-error"
                  >
                    <span>{step2Error}</span>
                  </div>
                ) : null}

                {authChoice === "secret_ref" && !transport.completeNativeSecretImport ? (
                  <div className="ui-wizard-info-box" role="note">
                    <Lock size={15} strokeWidth={2} aria-hidden="true" />
                    <span>
                      {t(
                        "ui.components.wizards.ProviderSetupWizard.mode_web_securise_actif_les__9e69d8",
                      )}{" "}
                    </span>
                    {aiGuardProvidersUrl ? (
                      <a
                        href={aiGuardProvidersUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="control-button"
                        data-testid="provider-setup-wizard-link-ouvrir-ai-guard-2"
                      >
                        {t("ui.components.CloudProviderProfileForm.ouvrir_ai_guard_69a169")}{" "}
                      </a>
                    ) : null}
                  </div>
                ) : null}

                <div className="ui-wizard-probe-box">
                  <div className="ui-wizard-probe-head">
                    <div>
                      <strong>
                        {t(
                          "ui.components.wizards.ProviderSetupWizard.tester_et_detecter_les_model_d1dc73",
                        )}
                      </strong>
                      <p className="space-subtitle">
                        {preset.supportsInventoryProbe
                          ? t(
                              "ui.components.wizards.ProviderSetupWizard.cree_un_brouillon_de_sonde_t_173359",
                            )
                          : t(
                              "ui.components.wizards.ProviderSetupWizard.ce_fournisseur_ne_publie_pas_4eabff",
                            )}
                      </p>
                    </div>
                    {preset.supportsInventoryProbe ? (
                      <Button
                        className="control-button control-button-primary"
                        data-testid="provider-wizard-test-detect"
                        isPending={probeFeedback.kind === "probing"}
                        isDisabled={
                          probeFeedback.kind === "probing" ||
                          !endpoint.trim() ||
                          ((authChoice === "secret_ref" || placement === "external_cloud") &&
                            !transport.completeNativeSecretImport)
                        }
                        onPress={() => {
                          void handleTestAndDetect();
                        }}
                      >
                        <Radar size={15} strokeWidth={1.85} aria-hidden="true" />
                        <span>
                          {probeFeedback.kind === "probing"
                            ? t(
                                "ui.components.wizards.ProviderSetupWizard.detection_en_cours_eaa51d",
                              )
                            : t(
                                "ui.components.wizards.ProviderSetupWizard.tester_la_connexion_detecter_ea77fd",
                              )}
                        </span>
                      </Button>
                    ) : null}
                  </div>

                  {probeFeedback.kind === "probing" ? (
                    <p
                      className="space-subtitle"
                      role="status"
                      data-testid="provider-setup-wizard-alert-item-l2180"
                    >
                      {probeFeedback.stage}
                    </p>
                  ) : null}

                  {probeFeedback.kind === "success" ? (
                    <div
                      className="ui-wizard-probe-ok"
                      role="status"
                      data-testid="provider-setup-wizard-alert-item-l2186"
                    >
                      <CheckCircle2 size={16} strokeWidth={2} aria-hidden="true" />
                      <span>{probeFeedback.message}</span>
                    </div>
                  ) : null}

                  {probeFeedback.kind === "error" ? (
                    <div
                      className="space-error-box space-stack"
                      role="alert"
                      data-testid="provider-setup-wizard-alert-item-l2193"
                    >
                      <span>{probeFeedback.message}</span>
                      <AiLogicAssistButton
                        transport={transport}
                        projectId={scope}
                        domain="provider"
                        errorSummary={probeFeedback.message}
                        currentValue={endpoint}
                        compact
                        onApplyProposal={(nextEndpoint) => {
                          setEndpoint(nextEndpoint);
                          invalidateActiveProbe();
                        }}
                      />
                    </div>
                  ) : null}
                </div>

                <details
                  ref={advancedDetailsRef}
                  className="local-disclosure"
                  open={advancedOptionsOpen}
                  onToggle={(event) => {
                    setAdvancedOptionsOpen(event.currentTarget.open);
                  }}
                >
                  <summary data-testid="provider-setup-wizard-disclosure-options-avancees-certificats">
                    {placement !== "local_loopback" && !hideLocalHostPresets
                      ? t(
                          "ui.components.wizards.ProviderSetupWizard.options_avancees_certificats_32c602",
                        )
                      : placement !== "local_loopback"
                        ? t(
                            "ui.components.wizards.ProviderSetupWizard.options_avancees_en_tetes_ht_01f741",
                          )
                        : t(
                            "ui.components.wizards.ProviderSetupWizard.options_avancees_concurrence_79069e",
                          )}
                  </summary>
                  <div className="space-form-grid space-mt-2">
                    <label className="space-field">
                      <span>
                        {t(
                          "ui.components.wizards.ProviderSetupWizard.executions_simultanees_1_a_5_e3b83e",
                        )}
                      </span>
                      <input
                        ref={maxInflightInputRef}
                        type="number"
                        min={1}
                        max={50}
                        step={1}
                        className="control-input"
                        {...(step2ErrorField === "maxInflight"
                          ? { "aria-invalid": true as const, "aria-describedby": step2ErrorId }
                          : {})}
                        value={maxInflightInput}
                        onChange={(event) => {
                          setMaxInflightInput(event.currentTarget.value);
                          setStep2Error(null);
                          setStep2ErrorField(null);
                        }}
                        data-testid="provider-setup-wizard-input-item-l2239"
                      />
                    </label>
                    {placement !== "local_loopback" ? (
                      <>
                        {!hideLocalHostPresets ? (
                          <>
                            <label className="space-field">
                              <span>
                                {t(
                                  "ui.components.CloudProviderProfileForm.certificat_d_autorite_privee_cacb88",
                                )}
                              </span>
                              <input
                                type="text"
                                className="control-input mono"
                                placeholder="/etc/ssl/certs/internal-ca.pem"
                                value={caCertFile}
                                onChange={(event) => {
                                  setCaCertFile(event.currentTarget.value);
                                }}
                                data-testid="provider-setup-wizard-input-item-l2267"
                              />
                            </label>
                            <label className="space-field">
                              <span>
                                {t(
                                  "ui.components.CloudProviderProfileForm.certificat_client_tls_mutuel_0c29c2",
                                )}
                              </span>
                              <input
                                type="text"
                                className="control-input mono"
                                placeholder="/etc/ssl/certs/client.pem"
                                value={clientCertFile}
                                onChange={(event) => {
                                  setClientCertFile(event.currentTarget.value);
                                }}
                                data-testid="provider-setup-wizard-input-item-l2283"
                              />
                            </label>
                            <label className="space-field">
                              <span>
                                {t(
                                  "ui.components.CloudProviderProfileForm.cle_privee_client_tls_mutuel_79c9b5",
                                )}
                              </span>
                              <input
                                type="text"
                                className="control-input mono"
                                placeholder="/etc/ssl/private/client.key"
                                value={clientKeyFile}
                                onChange={(event) => {
                                  setClientKeyFile(event.currentTarget.value);
                                }}
                                data-testid="provider-setup-wizard-input-item-l2299"
                              />
                            </label>
                          </>
                        ) : (
                          <p className="space-muted" data-testid="provider-wizard-remote-tls-note">
                            {t(
                              "ui.components.wizards.ProviderSetupWizard.en_session_distante_les_cert_a20515",
                            )}{" "}
                          </p>
                        )}
                        <label className="space-field">
                          <span>
                            {t(
                              "ui.components.CloudProviderProfileForm.en_tetes_http_personnalises__5cf5ac",
                            )}
                          </span>
                          <textarea
                            className="control-input mono"
                            rows={2}
                            placeholder={"HTTP-Referer: https://app.example\nX-Title: Unleash"}
                            value={extraHeadersText}
                            onChange={(event) => {
                              setExtraHeadersText(event.currentTarget.value);
                            }}
                            data-testid="provider-setup-wizard-input-item-l2323"
                          />
                        </label>
                      </>
                    ) : null}
                  </div>
                </details>
              </div>
            ) : null}

            {step === 3 ? (
              <div className="space-stack" data-testid="provider-wizard-step-3">
                {openrouterFreeEnforced ? (
                  <p
                    className="space-muted"
                    role="status"
                    data-testid="provider-wizard-openrouter-free-notice"
                  >
                    {t(
                      "ui.components.wizards.ProviderSetupWizard.politique_modeles_gratuits_a_c9a826",
                    )}{" "}
                  </p>
                ) : null}
                {saving ? (
                  <p
                    className="space-muted"
                    role="status"
                    data-testid="provider-wizard-saving-status"
                  >
                    {t(
                      "ui.components.wizards.ProviderSetupWizard.enregistrement_du_profil_en__ec41b3",
                    )}{" "}
                  </p>
                ) : null}
                {probeFeedback.kind === "success" ? (
                  <div
                    className="ui-wizard-probe-ok"
                    role="status"
                    data-testid="provider-setup-wizard-alert-item-l2365"
                  >
                    <CheckCircle2 size={16} strokeWidth={2} aria-hidden="true" />
                    <span>{probeFeedback.message}</span>
                  </div>
                ) : null}
                <ModelCombobox
                  label={t("ui.components.wizards.ProviderSetupWizard.modele_p0_5b260a", {
                    p0: preset.name,
                  })}
                  value={selectedModel}
                  onChange={applyModelSelection}
                  options={comboboxOptions}
                  description={
                    detectedModels.length > 0
                      ? t(
                          "ui.components.wizards.ProviderSetupWizard.modeles_detectes_en_direct_d_d18e69",
                        )
                      : t(
                          "ui.components.wizards.ProviderSetupWizard.choisissez_un_modele_recomma_b86f03",
                        )
                  }
                  required
                />

                {placement === "external_cloud" ? (
                  <>
                    <p className="space-muted" data-testid="provider-wizard-pricing-summary">
                      {t("ui.components.wizards.ProviderSetupWizard.tarifs_declares_entree_3ba745")}{" "}
                      <strong>
                        {inputPrice.trim() ||
                          t("ui.components.wizards.ProviderSetupWizard.non_renseigne_bc09cb")}
                      </strong>{" "}
                      {t("ui.components.wizards.ProviderSetupWizard.usd_1m_sortie_a9b107")}{" "}
                      <strong>
                        {outputPrice.trim() ||
                          t("ui.components.wizards.ProviderSetupWizard.non_renseigne_bc09cb")}
                      </strong>{" "}
                      {t(
                        "ui.components.wizards.ProviderSetupWizard.usd_1m_valables_jusqu_au_3ab3af",
                      )}{" "}
                      <strong>
                        {validUntil ||
                          t("ui.components.wizards.ProviderSetupWizard.non_renseigne_bc09cb")}
                      </strong>
                      .
                    </p>
                    {unknownModelPricingNotice ? (
                      <p
                        className="space-muted"
                        role="status"
                        data-testid="provider-setup-wizard-alert-tarifs-inconnus-pour-ce-mode"
                      >
                        {t(
                          "ui.components.wizards.ProviderSetupWizard.tarifs_inconnus_pour_ce_mode_82787b",
                        )}{" "}
                      </p>
                    ) : null}
                    <details
                      className="local-disclosure"
                      open={pricingDisclosureOpen}
                      onToggle={(event) => {
                        setPricingDisclosureOpen(event.currentTarget.open);
                      }}
                    >
                      <summary data-testid="provider-setup-wizard-disclosure-tarifs-declares-obligatoires">
                        {t(
                          "ui.components.wizards.ProviderSetupWizard.tarifs_declares_obligatoires_fa6314",
                        )}
                      </summary>
                      <div className="space-form-grid space-mt-2">
                        <label className="space-field">
                          <span>
                            {t(
                              "ui.components.wizards.ProviderSetupWizard.tarif_d_entree_usd_1m_jetons_633550",
                            )}
                          </span>
                          <input
                            className="control-input"
                            inputMode="decimal"
                            placeholder={t(
                              "ui.components.wizards.ProviderSetupWizard.ex_0_ou_1_50_b221aa",
                            )}
                            value={inputPrice}
                            onChange={(event) => {
                              setInputPrice(event.currentTarget.value);
                            }}
                            data-testid="provider-setup-wizard-input-item-l2437"
                          />
                        </label>
                        <label className="space-field">
                          <span>
                            {t(
                              "ui.components.wizards.ProviderSetupWizard.tarif_de_sortie_usd_1m_jeton_3c8d31",
                            )}
                          </span>
                          <input
                            className="control-input"
                            inputMode="decimal"
                            placeholder={t(
                              "ui.components.wizards.ProviderSetupWizard.ex_0_ou_5_00_78bb9e",
                            )}
                            value={outputPrice}
                            onChange={(event) => {
                              setOutputPrice(event.currentTarget.value);
                            }}
                            data-testid="provider-setup-wizard-input-item-l2455"
                          />
                        </label>
                        <label className="space-field">
                          <span>
                            {t("ui.components.CloudProviderProfileForm.valables_jusqu_au_260bef")}
                          </span>
                          <input
                            type="date"
                            className="control-input"
                            value={validUntil}
                            onChange={(event) => {
                              setValidUntil(event.currentTarget.value);
                            }}
                            data-testid="provider-setup-wizard-input-item-l2471"
                          />
                        </label>
                      </div>
                    </details>
                  </>
                ) : null}

                <label className="space-checkbox">
                  <input
                    type="checkbox"
                    data-testid="provider-wizard-auto-test-default"
                    checked={autoTestAndDefault}
                    disabled={saving}
                    onChange={(event) => {
                      setAutoTestAndDefault(event.currentTarget.checked);
                    }}
                  />
                  <span>{t("m321.provider.autoTestAndDefault")}</span>
                </label>

                {saveError ? (
                  <div
                    className="space-error-box space-stack"
                    role="alert"
                    data-testid="provider-setup-wizard-alert-item-l2499"
                  >
                    <span>{saveError}</span>
                    <AiLogicAssistButton
                      transport={transport}
                      projectId={scope}
                      domain="provider"
                      errorSummary={saveError}
                      currentValue={`${preset.providerKind} @ ${endpoint} (${selectedModel})`}
                      compact
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="ui-modal-footer">
            {step > 1 ? (
              <Button
                className="control-button"
                data-testid="provider-wizard-back"
                isDisabled={cleaningUp}
                onPress={() => {
                  activeProbeTokenRef.current += 1;
                  probingLockRef.current = false;
                  setProbeFeedback((prev) => (prev.kind === "probing" ? { kind: "idle" } : prev));
                  setStep((prev) => (prev === 3 ? 2 : 1));
                }}
              >
                <ArrowLeft size={14} strokeWidth={1.85} aria-hidden="true" />
                <span>{t("ui.components.wizards.ProviderSetupWizard.retour_e5befb")}</span>
              </Button>
            ) : (
              <Button
                className="control-button"
                isDisabled={cleaningUp}
                onPress={() => {
                  void handleDismiss();
                }}
                data-testid="provider-setup-wizard-btn-annuler"
              >
                {t("ui.components.ui.AiLogicAssistModal.annuler_49ba32")}{" "}
              </Button>
            )}

            {step < 3 ? (
              <Button
                className="control-button control-button-primary"
                data-testid="provider-wizard-next"
                isDisabled={
                  probeFeedback.kind === "probing" ||
                  cleaningUp ||
                  (step === 1 &&
                    !visiblePresets.some((candidate) => candidate.presetId === preset.presetId)) ||
                  (step === 2 &&
                    (authChoice === "secret_ref" || placement === "external_cloud") &&
                    !hasNativeSecretChannel)
                }
                onPress={() => {
                  if (step === 1) {
                    setStep(2);
                    return;
                  }
                  const check = validateConnectionStep();
                  if (check.error) {
                    setStep2Error(check.error);
                    setStep2ErrorField(check.focusTarget ?? null);
                    if (check.focusTarget === "endpoint") {
                      endpointInputRef.current?.focus();
                    } else if (check.focusTarget === "maxInflight") {
                      if (advancedDetailsRef.current) {
                        advancedDetailsRef.current.open = true;
                      }
                      setAdvancedOptionsOpen(true);
                      maxInflightInputRef.current?.focus();
                    }
                    return;
                  }
                  setStep2Error(null);
                  setStep2ErrorField(null);
                  setStep(3);
                }}
              >
                <span>{t("ui.components.wizards.ProviderSetupWizard.continuer")}</span>
                <ArrowRight size={14} strokeWidth={1.85} aria-hidden="true" />
              </Button>
            ) : (
              <Button
                className="control-button control-button-primary"
                data-testid="provider-wizard-save"
                isPending={saving}
                isDisabled={saving || cleaningUp || !selectedModel.trim()}
                onPress={() => {
                  void handleSaveFinal();
                }}
              >
                {saving
                  ? t("ui.components.wizards.ProviderSetupWizard.enregistrement_en_cours")
                  : t("ui.components.CloudProviderProfileForm.enregistrer_le_profil_f563d0")}
              </Button>
            )}
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
