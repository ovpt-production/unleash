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
import { useRuntimeContext } from "../../ipc/runtimeContext";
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
    return { headers: {}, error: "Au plus 16 en-têtes personnalisés sont autorisés." };
  }
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0) {
      return { headers: {}, error: "Chaque en-tête doit suivre le format « Nom: Valeur »." };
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
        error: `En-tête refusé (« ${name} ») : les secrets doivent rester dans le coffre sécurisé.`,
      };
    }
    if (value.length === 0 || value.length > 512) {
      return { headers: {}, error: `Valeur invalide pour l’en-tête « ${name} ».` };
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
  const runtime = useRuntimeContext();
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
        stepResetNotice:
          "La reprise directe de l’étape demandée n’est pas possible sans les paramètres du fournisseur : sélectionnez votre fournisseur pour recommencer.",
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
          providerLabel: `${preset.name} · déjà utilisé`,
          tier: sovereigntyTier,
          ...(declaredCaps.length > 0
            ? { capabilities: declaredCaps, capabilitiesSource: "declared" as const }
            : {}),
        });
      }
    }
    return options;
  }, [detectedModels, existingProfiles, openrouterFreeEnforced, preset, sovereigntyTier]);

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
            aria-label="Fournisseurs gouvernés par votre entreprise (AI-Guard)"
            data-testid="provider-wizard-enterprise-locked"
          >
            <div className="ui-modal-header">
              <div className="ui-modal-heading">
                <Heading slot="title" className="ui-modal-title">
                  Fournisseurs gouvernés par votre entreprise (AI-Guard)
                </Heading>
                <p className="ui-modal-subtitle">
                  Votre catalogue de modèles est géré de manière centralisée et découvert
                  automatiquement sans configuration manuelle de clé API.
                </p>
              </div>
              <Button
                className="shell-icon-button ui-modal-close"
                aria-label="Fermer"
                onPress={onClose}
              >
                <X size={16} strokeWidth={1.85} aria-hidden="true" />
              </Button>
            </div>
            <div className="ui-modal-body space-stack">
              <div className="ui-wizard-info-box" role="note">
                <ShieldCheck size={16} strokeWidth={2} aria-hidden="true" />
                <span>
                  Tous les modèles actifs autorisés pour votre organisation apparaissent directement
                  dans le sélecteur de modèles du chat. Pour ajouter ou modifier un fournisseur IA,
                  utilisez la console AI-Guard.
                </span>
              </div>
            </div>
            <div className="ui-modal-footer">
              <Button className="control-button" onPress={onClose}>
                Fermer
              </Button>
              {aiGuardProvidersUrl ? (
                <a
                  href={aiGuardProvidersUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="control-button control-button-primary"
                  data-testid="provider-wizard-aiguard-link"
                >
                  <span>Gérer les fournisseurs dans AI-Guard</span>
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
        error: "Renseignez une adresse HTTP ou HTTPS valide sans identifiants ni paramètres.",
        focusTarget: "endpoint",
      };
    }
    if (!isLocal && !trimmedEndpoint.startsWith("https://")) {
      return {
        error: "Les serveurs distants et cloud exigent une adresse chiffrée en HTTPS.",
        focusTarget: "endpoint",
      };
    }
    const maxInflight = Number(maxInflightInput);
    if (!Number.isSafeInteger(maxInflight) || maxInflight < 1 || maxInflight > 50) {
      return {
        error: "Le nombre d’exécutions simultanées doit être un entier entre 1 et 50.",
        focusTarget: "maxInflight",
      };
    }
    if (!isLocal) {
      if (!hideLocalHostPresets) {
        const cert = clientCertFile.trim();
        const key = clientKeyFile.trim();
        if (cert.length > 0 !== key.length > 0) {
          return {
            error:
              "L’authentification mutuelle TLS nécessite à la fois le certificat client et sa clé privée.",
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
        error:
          "En mode Web sécurisé, les clés API cloud ne sont pas saisies dans le navigateur ; choisissez un fournisseur auto-hébergé sans clé ou provisionnez dans AI-Guard.",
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
      return { error: "Choisissez un modèle dans la liste avant d’enregistrer." };
    }
    if (openrouterFreeEnforced && !isFreeOpenRouterId(trimmedModel)) {
      return {
        error:
          "Politique modèles gratuits active : seuls les modèles OpenRouter se terminant par « :free » ou « openrouter/free » sont autorisés.",
      };
    }

    const requiresSecret = authChoice === "secret_ref" || isCloud;
    if (requiresSecret && !transport.completeNativeSecretImport) {
      return {
        error:
          "En mode Web sécurisé, les clés API cloud ne sont pas saisies dans le navigateur ; elles doivent être provisionnées côté hôte ou dans AI-Guard.",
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
          error:
            "Tarif d’entrée invalide : saisissez un montant USD positif ou nul (ex. 0 ou 1,50, jusqu’à 6 décimales).",
          pricingError: true,
        };
      }
      const outputMicros = usdToMicros(outputPrice);
      if (outputMicros === null) {
        return {
          error:
            "Tarif de sortie invalide : saisissez un montant USD positif ou nul (ex. 0 ou 5,00, jusqu’à 6 décimales).",
          pricingError: true,
        };
      }
      const nowMs = Date.now();
      const endOfDay = Date.parse(`${validUntil}T23:59:59.999Z`);
      if (!validUntil.trim() || !Number.isSafeInteger(endOfDay) || endOfDay <= nowMs) {
        return {
          error: "Date de validité des tarifs invalide : choisissez une date future.",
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
      return "Les clés API cloud ne sont pas saisies dans le navigateur ; elles doivent être provisionnées côté hôte ou dans AI-Guard.";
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
      return "Impossible d’ouvrir la fenêtre sécurisée d’import de clé.";
    }
    const outcome = await transport.completeNativeSecretImport({
      import_session_id: importSessionId,
      secret_ref_id: profileId,
      prompt_label: `Clé API ${preset.name}`,
      purpose: "api_key",
      max_bytes: null,
    });
    if (outcome.state !== "completed") {
      return "Import de clé annulé ou non confirmé.";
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
        return "L’association de la clé API dans le coffre a été refusée par la politique active.";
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
    return "L’association de la clé API au profil reste à confirmer avant d’enregistrer.";
  }

  async function persistProfileRevision(
    modelId: string,
  ): Promise<{ version: number } | { error: string; pricingError?: boolean }> {
    const built = buildProfilePayload(modelId);
    if (built.error || !built.payload || !built.businessSignature) {
      return {
        error: built.error ?? "Configuration incomplète.",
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
        error:
          "Le service local a refusé cette configuration. Vérifiez l’adresse et la politique active.",
      };
    }
    const nextVersion =
      receipt.new_revision > 0 ? receipt.new_revision : committedStateRef.current.version + 1;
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
        "Politique modèles gratuits active : seuls les modèles OpenRouter se terminant par « :free » ou « openrouter/free » sont autorisés.",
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
    setProbeFeedback({ kind: "probing", stage: "Préparation de la sonde fournisseur…" });
    try {
      const seedModel = selectedModel.trim() || preset.models[0]?.id || "default";
      const persisted = await persistProfileRevision(seedModel);
      if (!isCurrentProbe()) return;
      if ("error" in persisted) {
        setProbeFeedback({ kind: "error", message: persisted.error });
        return;
      }

      setProbeFeedback({ kind: "probing", stage: "Autorisation de la détection des modèles…" });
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
            message: "Impossible d’identifier la session opérateur pour autoriser la détection.",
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
            message: "L’autorisation de sonde a été refusée par la politique de sécurité active.",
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
          message: "La détection a été bloquée par la politique active.",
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
                  ? "Connexion établie, mais aucun modèle détecté n’est autorisé par la politique gratuite active."
                  : "Connexion établie, mais aucun modèle n’est actuellement exposé par ce serveur.",
          });
          if (allowedLive.length > 0) {
            setStep(3);
          }
          return;
        }
        if (latest.outcome !== "pending") {
          const reason =
            probeReasonLabel(latest.reason) ??
            "Le serveur n’a pas renvoyé la liste des modèles. Vérifiez l’adresse et que le serveur est démarré.";
          setProbeFeedback({ kind: "error", message: reason });
          return;
        }
      }

      if (isCurrentProbe()) {
        setProbeFeedback({
          kind: "error",
          message:
            "Le serveur met trop de temps à répondre. Vous pouvez tout de même choisir un modèle suggéré.",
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
            message:
              "Le nettoyage automatique du profil temporaire a été refusé. Réessayez ou retirez-le depuis la liste des profils.",
            tempProfileId: tempId,
          });
          return;
        }
        committedStateRef.current = { version: 0, signature: "" };
        onClose();
      } catch {
        if (!mountedRef.current) return;
        setCleanupError({
          message:
            "Le nettoyage du profil temporaire n’a pas pu être confirmé. Réessayez ou vérifiez la liste des profils.",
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
          aria-label="Assistant d’ajout de fournisseur IA"
          data-testid="provider-wizard-modal"
        >
          <div className="ui-modal-header">
            <div className="ui-modal-heading">
              <Heading slot="title" className="ui-modal-title">
                {initialDraft ? "Dupliquer un profil IA" : "Ajouter un fournisseur IA"}
              </Heading>
              <p className="ui-modal-subtitle">
                Configurez votre serveur en 3 étapes et détectez automatiquement les modèles
                disponibles.
              </p>
            </div>
            <Button
              className="shell-icon-button ui-modal-close"
              aria-label="Fermer l’assistant fournisseur"
              isDisabled={cleaningUp}
              onPress={() => {
                void handleDismiss();
              }}
            >
              <X size={16} strokeWidth={1.85} aria-hidden="true" />
            </Button>
          </div>

          <nav
            className="ui-wizard-steps ui-wizard-steps-dialog"
            aria-label="Étapes de configuration"
          >
            <span className="ui-wizard-step-pill" aria-current={step === 1 ? "step" : undefined}>
              1. Fournisseur
            </span>
            <span className="ui-wizard-step-pill" aria-current={step === 2 ? "step" : undefined}>
              2. Connexion &amp; Détection
            </span>
            <span className="ui-wizard-step-pill" aria-current={step === 3 ? "step" : undefined}>
              3. Choix du modèle
            </span>
          </nav>

          <div className="ui-modal-body space-stack">
            {cleaningUp ? (
              <p role="status" className="space-muted">
                Nettoyage du profil temporaire en cours…
              </p>
            ) : null}
            {cleanupError ? (
              <div
                className="space-error-box space-stack"
                role="alert"
                data-testid="provider-wizard-cleanup-error"
              >
                <span>{cleanupError.message}</span>
                <small className="mono">Profil temporaire : {cleanupError.tempProfileId}</small>
                <div className="space-actions">
                  <Button
                    className="control-button"
                    onPress={() => {
                      void handleDismiss();
                    }}
                  >
                    Réessayer le nettoyage
                  </Button>
                  <Button
                    className="control-button"
                    onPress={() => {
                      setCleanupError(null);
                      onClose();
                    }}
                  >
                    Fermer sans confirmer le nettoyage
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
                      Mode Web sans canal de clé natif : les fournisseurs cloud nécessitant une clé
                      API sont masqués ici et doivent être provisionnés côté hôte ou dans AI-Guard.
                    </span>
                    {aiGuardProvidersUrl ? (
                      <a
                        href={aiGuardProvidersUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="control-button"
                      >
                        Ouvrir AI-Guard
                      </a>
                    ) : null}
                  </div>
                ) : null}
                <div
                  className="ui-wizard-family-tabs"
                  role="group"
                  aria-label="Filtrer par hébergement"
                >
                  {(
                    [
                      ["all", "Tous"],
                      ...(hideLocalHostPresets
                        ? []
                        : ([
                            [
                              "local",
                              isWebLocalHost ? "Local (hôte du service)" : "Local (sur ce poste)",
                            ],
                          ] as const)),
                      ["self_hosted", "Auto-hébergé privé"],
                      ...(hideCloudPresets ? [] : ([["cloud", "Cloud chiffré"]] as const)),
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
                  Fournisseur sélectionné : <strong>{preset.name}</strong>
                </p>

                <div
                  className="ui-wizard-preset-grid"
                  role="radiogroup"
                  aria-label="Choisir un fournisseur"
                >
                  {visiblePresets.length === 0 ? (
                    <p
                      className="space-muted"
                      role="status"
                      data-testid="provider-wizard-empty-presets"
                    >
                      Aucun fournisseur disponible pour ce mode d’hébergement dans cet
                      environnement.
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
                              <span className="ui-placement-badge" data-tier={item.family}>
                                {item.family === "local"
                                  ? "Local"
                                  : item.family === "self_hosted"
                                    ? "Auto-hébergé"
                                    : "Cloud"}
                              </span>
                            </div>
                            <strong>{item.name}</strong>
                            <p>
                              {blockedByLocalOnly
                                ? "Désactivé par votre politique locale."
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
                    <span>Nom du profil</span>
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
                      Adresse du serveur{" "}
                      {placement === "local_loopback"
                        ? isWebLocalHost
                          ? "(hôte local du service)"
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
                    label="Mode de placement"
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
                      Mode Web sécurisé actif : les clés API cloud ne sont jamais saisies dans le
                      navigateur. Choisissez un serveur auto-hébergé sans clé navigateur ou gérez
                      vos fournisseurs cloud dans AI-Guard.
                    </span>
                    {aiGuardProvidersUrl ? (
                      <a
                        href={aiGuardProvidersUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="control-button"
                      >
                        Ouvrir AI-Guard
                      </a>
                    ) : null}
                  </div>
                ) : null}

                <div className="ui-wizard-probe-box">
                  <div className="ui-wizard-probe-head">
                    <div>
                      <strong>Tester et détecter les modèles avant d’enregistrer</strong>
                      <p className="space-subtitle">
                        {preset.supportsInventoryProbe
                          ? "Crée un brouillon de sonde temporaire (nettoyé avec confirmation si vous annulez) pour interroger la liste des modèles exposés par ce serveur."
                          : "Ce fournisseur ne publie pas d’inventaire automatique de modèles : poursuivez vers l’étape 3 pour sélectionner un modèle recommandé ou personnalisé."}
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
                            ? "Détection en cours…"
                            : "Tester la connexion & détecter les modèles"}
                        </span>
                      </Button>
                    ) : null}
                  </div>

                  {probeFeedback.kind === "probing" ? (
                    <p className="space-subtitle" role="status">
                      {probeFeedback.stage}
                    </p>
                  ) : null}

                  {probeFeedback.kind === "success" ? (
                    <div className="ui-wizard-probe-ok" role="status">
                      <CheckCircle2 size={16} strokeWidth={2} aria-hidden="true" />
                      <span>{probeFeedback.message}</span>
                    </div>
                  ) : null}

                  {probeFeedback.kind === "error" ? (
                    <div className="space-error-box space-stack" role="alert">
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
                  <summary>
                    {placement !== "local_loopback" && !hideLocalHostPresets
                      ? "Options avancées (certificats privés, en-têtes, concurrence)"
                      : placement !== "local_loopback"
                        ? "Options avancées (en-têtes HTTP, concurrence)"
                        : "Options avancées (concurrence)"}
                  </summary>
                  <div className="space-form-grid space-mt-2">
                    <label className="space-field">
                      <span>Exécutions simultanées (1 à 50)</span>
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
                      />
                    </label>
                    {placement !== "local_loopback" ? (
                      <>
                        {!hideLocalHostPresets ? (
                          <>
                            <label className="space-field">
                              <span>Certificat d’autorité privée (PEM)</span>
                              <input
                                type="text"
                                className="control-input mono"
                                placeholder="/etc/ssl/certs/internal-ca.pem"
                                value={caCertFile}
                                onChange={(event) => {
                                  setCaCertFile(event.currentTarget.value);
                                }}
                              />
                            </label>
                            <label className="space-field">
                              <span>Certificat client (TLS mutuel)</span>
                              <input
                                type="text"
                                className="control-input mono"
                                placeholder="/etc/ssl/certs/client.pem"
                                value={clientCertFile}
                                onChange={(event) => {
                                  setClientCertFile(event.currentTarget.value);
                                }}
                              />
                            </label>
                            <label className="space-field">
                              <span>Clé privée client (TLS mutuel)</span>
                              <input
                                type="text"
                                className="control-input mono"
                                placeholder="/etc/ssl/private/client.key"
                                value={clientKeyFile}
                                onChange={(event) => {
                                  setClientKeyFile(event.currentTarget.value);
                                }}
                              />
                            </label>
                          </>
                        ) : (
                          <p className="space-muted" data-testid="provider-wizard-remote-tls-note">
                            En session distante, les certificats privés (CA PEM et TLS mutuel) sont
                            gérés côté serveur hôte ou via la plateforme.
                          </p>
                        )}
                        <label className="space-field">
                          <span>En-têtes HTTP personnalisés (non secrets)</span>
                          <textarea
                            className="control-input mono"
                            rows={2}
                            placeholder={"HTTP-Referer: https://app.example\nX-Title: Unleash"}
                            value={extraHeadersText}
                            onChange={(event) => {
                              setExtraHeadersText(event.currentTarget.value);
                            }}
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
                    Politique modèles gratuits active : seuls les modèles OpenRouter se terminant
                    par « :free » ou « openrouter/free » sont autorisés.
                  </p>
                ) : null}
                {saving ? (
                  <p
                    className="space-muted"
                    role="status"
                    data-testid="provider-wizard-saving-status"
                  >
                    Enregistrement du profil en cours…
                  </p>
                ) : null}
                {probeFeedback.kind === "success" ? (
                  <div className="ui-wizard-probe-ok" role="status">
                    <CheckCircle2 size={16} strokeWidth={2} aria-hidden="true" />
                    <span>{probeFeedback.message}</span>
                  </div>
                ) : null}
                <ModelCombobox
                  label={`Modèle ${preset.name}`}
                  value={selectedModel}
                  onChange={applyModelSelection}
                  options={comboboxOptions}
                  description={
                    detectedModels.length > 0
                      ? "Modèles détectés en direct depuis votre serveur, complétés par les choix recommandés."
                      : "Choisissez un modèle recommandé ou ouvrez la saisie personnalisée si besoin."
                  }
                  required
                />

                {placement === "external_cloud" ? (
                  <>
                    <p className="space-muted" data-testid="provider-wizard-pricing-summary">
                      Tarifs déclarés : entrée{" "}
                      <strong>{inputPrice.trim() || "non renseigné"}</strong> USD / 1M · sortie{" "}
                      <strong>{outputPrice.trim() || "non renseigné"}</strong> USD / 1M · valables
                      jusqu’au <strong>{validUntil || "non renseigné"}</strong>.
                    </p>
                    {unknownModelPricingNotice ? (
                      <p className="space-muted" role="status">
                        Tarifs inconnus pour ce modèle personnalisé : saisissez-les ci-dessous (0
                        autorisé pour un modèle gratuit) avant d’enregistrer.
                      </p>
                    ) : null}
                    <details
                      className="local-disclosure"
                      open={pricingDisclosureOpen}
                      onToggle={(event) => {
                        setPricingDisclosureOpen(event.currentTarget.open);
                      }}
                    >
                      <summary>Tarifs déclarés (obligatoires pour un profil cloud)</summary>
                      <div className="space-form-grid space-mt-2">
                        <label className="space-field">
                          <span>Tarif d’entrée (USD / 1M jetons)</span>
                          <input
                            className="control-input"
                            inputMode="decimal"
                            placeholder="Ex. 0 ou 1,50"
                            value={inputPrice}
                            onChange={(event) => {
                              setInputPrice(event.currentTarget.value);
                            }}
                          />
                        </label>
                        <label className="space-field">
                          <span>Tarif de sortie (USD / 1M jetons)</span>
                          <input
                            className="control-input"
                            inputMode="decimal"
                            placeholder="Ex. 0 ou 5,00"
                            value={outputPrice}
                            onChange={(event) => {
                              setOutputPrice(event.currentTarget.value);
                            }}
                          />
                        </label>
                        <label className="space-field">
                          <span>Valables jusqu’au</span>
                          <input
                            type="date"
                            className="control-input"
                            value={validUntil}
                            onChange={(event) => {
                              setValidUntil(event.currentTarget.value);
                            }}
                          />
                        </label>
                      </div>
                    </details>
                  </>
                ) : null}

                {saveError ? (
                  <div className="space-error-box space-stack" role="alert">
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
                <span>Retour</span>
              </Button>
            ) : (
              <Button
                className="control-button"
                isDisabled={cleaningUp}
                onPress={() => {
                  void handleDismiss();
                }}
              >
                Annuler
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
                <span>Continuer</span>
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
                {saving ? "Enregistrement…" : "Enregistrer le profil"}
              </Button>
            )}
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
