// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Button,
  Dialog,
  DialogTrigger,
  Heading,
  Modal,
  ModalOverlay,
  Popover,
} from "react-aria-components";
import { RefreshCw } from "lucide-react";
import { Icon } from "../../components/Icons";
import { AiGuardBlockCta } from "../../components/suite/AiGuardBlockCta";
import { LocalProviderProfileForm } from "../../components/LocalProviderProfileForm";
import { ProviderProbeOutcome } from "../../components/ProviderProbeOutcome";
import { SmartField } from "../../components/SmartField";
import {
  fetchDynamicModels,
  formatContextWindow,
  formatDynamicCapabilityLabel,
  isEnterprisePolicyLocked,
  isK8sManagedWorkspace,
  type DynamicModelCatalogResponse,
  type DynamicModelEntry,
} from "../../ipc/enterpriseCatalog";
import {
  PROVIDER_DEFAULT_PLACEMENTS,
  currentProviderInventory,
  isProfileDetailQualified,
  placementBadgeLabel,
  profileDetail,
  profileDisplayName,
  profilePage,
  providerLabel,
  tlsBadgeLabel,
  transportProbeMandates,
  type ProviderDataLocality,
  type ProviderPlacementClass,
  type ProviderProfileRow,
} from "../../ipc/providerProfileViews";
import { modelOptionSlug } from "../../components/ui/modelCatalog";
import { record } from "../../ipc/projections";
import { isWorkspaceScopedMultiTenant, useRuntimeContext } from "../../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../../ipc/types";
import { useIpcRead } from "../../ipc/useIpcRead";
import { newUuid } from "../../ipc/uuid";
import { CommandFeedbackBox, useSpaceCommand } from "../shared";
import type { AssistantRequest, AssistantTurn, ChatReference } from "./chatViews";
import { useChatProfilePreference } from "./useChatProfilePreference";
import { t, useI18n } from "../../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../../components/ui/UiDisclosure";
import { UiSelect } from "../../components/ui/UiSelect";

export function formatFriendlyModelLabel(rawName: string, rawId?: string): string {
  const trimmed = rawName.trim();
  const idTrimmed = (rawId ?? rawName).trim();
  const candidateLower = trimmed.toLowerCase();
  const idLower = idTrimmed.toLowerCase();
  if (
    candidateLower === "sovereign default" ||
    candidateLower === "sovereign-default" ||
    candidateLower === "sovereign_default" ||
    idLower === "sovereign default" ||
    idLower === "sovereign-default" ||
    idLower === "sovereign_default"
  ) {
    return t("ui.spaces.chat.ChatModelPicker.modele_par_defaut_souverain_461c9c");
  }
  if (
    /^(?:nvidia\/)?nvidia[-_ ]nemotron[-_ ]3\.5[-_ ]bolt[-_ ](?:e2b[-_ ]2gb|2b)$/i.test(trimmed) ||
    /^(?:nvidia\/)?nvidia[-_ ]nemotron[-_ ]3\.5[-_ ]bolt[-_ ](?:e2b[-_ ]2gb|2b)$/i.test(idTrimmed)
  ) {
    return "Nemotron 3.5 Bolt 2B";
  }
  if (
    /^grok-4\.20-non-reasoning$/i.test(idLower) ||
    /^grok-4\.20-non-reasoning$/i.test(candidateLower)
  ) {
    return "Grok 4.20";
  }
  if (/^grok-4\.3$/i.test(idLower) || /^grok-4\.3$/i.test(candidateLower)) {
    return "Grok 4.3";
  }
  if (/^grok-4\.5$/i.test(idLower) || /^grok-4\.5$/i.test(candidateLower)) {
    return "Grok 4.5";
  }
  if (/^grok-4\.6$/i.test(idLower) || /^grok-4\.6$/i.test(candidateLower)) {
    return "Grok 4.6";
  }
  if (/^grok-4\.7$/i.test(idLower) || /^grok-4\.7$/i.test(candidateLower)) {
    return "Grok 4.7";
  }
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const org = trimmed.slice(0, slashIdx).trim();
    const rest = trimmed.slice(slashIdx + 1).trim();
    const escapedOrg = org.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const redundantPrefix = new RegExp(`^${escapedOrg}[-_ ]+`, "i");
    if (redundantPrefix.test(rest)) {
      const stripped = rest
        .replace(redundantPrefix, "")
        .replace(/[-_]+E(\d+B)[-_]+\d+GB$/i, " $1")
        .replace(/[-_]+/g, " ")
        .trim();
      if (stripped.length > 0) {
        return stripped;
      }
    }
  }
  return trimmed;
}

function chatProviderLabel(provider: string): string {
  const placement = PROVIDER_DEFAULT_PLACEMENTS.get(provider);
  if (placement === "external_cloud") return `${providerLabel(provider)} · API`;
  if (placement === "local_loopback" || placement === "self_hosted_private") {
    return `${providerLabel(provider)} · serveur`;
  }
  return providerLabel(provider);
}

function qualificationLabel(value: string) {
  return value === "qualified" || value === "ready"
    ? t("ui.components.ProviderProfilesPanel.pret_c5e3c2")
    : t("ui.spaces.chat.ChatModelPicker.a_qualifier_095361");
}

function localityLabel(
  value: ProviderDataLocality | null,
  placement?: ProviderPlacementClass | null,
) {
  if (placement === "self_hosted_private")
    return t("ui.components.wizards.ProviderSetupWizard.auto_heberge_prive_ac230c");
  return value === "local_only"
    ? t("ui.spaces.chat.ChatModelPicker.local_uniquement_c34324")
    : value === "approved_remote"
      ? t("ui.spaces.chat.ChatModelPicker.distant_autorise_cloud_possi_3f29a0")
      : t("ui.spaces.chat.ChatModelPicker.localite_inconnue_e18f6e");
}

type ScopedProfile = ProviderProfileRow & { projectId: string | null };

function profilesRequest(projectId: string | null, cursor: string | null): GuiQueryInput {
  return { project_id: projectId, payload: { limit: 50, after_profile_id: cursor } };
}

function normalizeSearchText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

const consumedOpenModelRequests = new WeakMap<TransportAdapter, number>();
const consumedOpenOptionsRequests = new WeakMap<TransportAdapter, number>();

function consumeModelOpenRequest(
  transport: TransportAdapter,
  openRequest: number | undefined,
): boolean {
  if (openRequest === undefined || openRequest <= 0) return false;
  const previous = consumedOpenModelRequests.get(transport) ?? 0;
  if (openRequest <= previous) return false;
  consumedOpenModelRequests.set(transport, openRequest);
  return true;
}

function consumeOptionsOpenRequest(
  transport: TransportAdapter,
  openOptionsRequest: number | undefined,
): boolean {
  if (openOptionsRequest === undefined || openOptionsRequest <= 0) return false;
  const previous = consumedOpenOptionsRequests.get(transport) ?? 0;
  if (openOptionsRequest <= previous) return false;
  consumedOpenOptionsRequests.set(transport, openOptionsRequest);
  return true;
}

export type ChatModelPickerStatus =
  | { readonly kind: "loading" }
  | { readonly kind: "ready" }
  | { readonly kind: "empty"; readonly reason: string }
  | { readonly kind: "error"; readonly reason: string }
  | { readonly kind: "needs_choice"; readonly reason: string };

const MAX_PROBE_POLLS = 20;
const PROBE_POLL_INTERVAL_MS = 1000;
const MAX_ENTERPRISE_PROFILE_PAGES = 50;
const SIMPLE_ENTERPRISE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HASHED_ENTERPRISE_SLUG_RE = /-h[0-9a-f]{8}$/;

function isProfileUsable(profile: { readonly subjectStatus: "revoked" | "suspended" | null }) {
  return profile.subjectStatus !== "revoked" && profile.subjectStatus !== "suspended";
}

function findExactProfileForModel(
  profiles: readonly ProviderProfileRow[],
  modelId: string,
): ProviderProfileRow | null {
  return (
    profiles.find((profile) => profile.model === modelId) ??
    profiles.find((profile) => profile.id === modelId) ??
    null
  );
}

function findMatchingProfilesForModel(
  profiles: readonly ProviderProfileRow[],
  modelId: string,
): ProviderProfileRow[] {
  return profiles.filter((profile) => profile.model === modelId || profile.id === modelId);
}

async function fetchAllProfilesForScope(
  transport: TransportAdapter,
  scopeProjectId: string | null,
  signal: AbortSignal,
  onPageLoaded?: () => void,
): Promise<ProviderProfileRow[]> {
  const collected: ProviderProfileRow[] = [];
  const seenCursors = new Set<string>();
  const isAborted = (): boolean => signal.aborted;
  let cursor: string | null = null;
  for (let page = 0; page < MAX_ENTERPRISE_PROFILE_PAGES; page++) {
    if (isAborted()) return collected;
    const { result } = await transport.executeQuery("ListProviderProfiles", {
      project_id: scopeProjectId,
      payload: { limit: 50, after_profile_id: cursor },
    });
    if (isAborted()) return collected;
    const parsed = profilePage(result);
    collected.push(...parsed.profiles);
    onPageLoaded?.();
    if (parsed.next === null || seenCursors.has(parsed.next)) {
      break;
    }
    seenCursors.add(parsed.next);
    cursor = parsed.next;
  }
  return collected;
}

function profileDetailWithModel(value: unknown) {
  const detail = profileDetail(value);
  const raw = record(value);
  const rawModel =
    typeof raw.model === "string" && raw.model.trim() !== "" ? raw.model.trim() : null;
  return { ...detail, model: rawModel };
}

function EnterpriseChatModelPicker({
  transport,
  projectId,
  writeLocked,
  onSelection,
  onStatusChange,
  conversationProfile,
  openRequest,
}: {
  transport: TransportAdapter;
  projectId: string | null;
  writeLocked: boolean;
  onSelection: (request: AssistantRequest | null) => void;
  onStatusChange?: (status: ChatModelPickerStatus) => void;
  conversationProfile?: AssistantTurn;
  openRequest?: number;
}) {
  const { t } = useI18n();
  const runtime = useRuntimeContext();
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [catalog, setCatalog] = useState<DynamicModelCatalogResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [manualChoice, setManualChoice] = useState<{
    readonly id: string;
    readonly displayName: string;
    readonly lost: boolean;
    readonly profileId?: string;
    readonly profileVersion?: number;
  } | null>(null);
  const [profilesState, setProfilesState] = useState<{
    readonly status: "loading" | "ready" | "error";
    readonly profiles: readonly ProviderProfileRow[];
    readonly suspendedCount: number;
    readonly pagesLoaded: number;
    readonly errorMessage: string | null;
  }>({
    status: "loading",
    profiles: [],
    suspendedCount: 0,
    pagesLoaded: 0,
    errorMessage: null,
  });
  const requestSeqRef = useRef(0);
  const modelsAbortRef = useRef<AbortController | null>(null);
  const profilesSeqRef = useRef(0);
  const profilesAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (consumeModelOpenRequest(transport, openRequest)) {
      setOpen(true);
    }
  }, [openRequest, transport]);

  const loadProfiles = useCallback(() => {
    profilesAbortRef.current?.abort();
    const controller = new AbortController();
    profilesAbortRef.current = controller;
    const seq = profilesSeqRef.current + 1;
    profilesSeqRef.current = seq;
    setProfilesState((prev) => ({
      ...prev,
      status: "loading",
      pagesLoaded: 0,
      errorMessage: null,
    }));
    const onPageLoaded = () => {
      if (profilesSeqRef.current !== seq || controller.signal.aborted) return;
      setProfilesState((prev) => ({ ...prev, pagesLoaded: prev.pagesLoaded + 1 }));
    };
    const scopes: readonly (string | null)[] = workspaceScoped
      ? projectId === null
        ? []
        : [projectId]
      : projectId === null
        ? [null]
        : [projectId, null];
    void Promise.all(
      scopes.map((scope) =>
        fetchAllProfilesForScope(transport, scope, controller.signal, onPageLoaded),
      ),
    )
      .then((pages) => {
        if (profilesSeqRef.current !== seq || controller.signal.aborted) return;
        const allRows = pages.flat();
        const suspendedCount = allRows.filter((p) => p.subjectStatus === "suspended").length;
        const seenIds = new Set<string>();
        const usable: ProviderProfileRow[] = [];
        for (const row of allRows) {
          if (!isProfileUsable(row)) continue;
          const dedupKey = `${row.id}:${String(row.version)}`;
          if (seenIds.has(dedupKey)) continue;
          seenIds.add(dedupKey);
          usable.push(row);
        }
        setProfilesState({
          status: "ready",
          profiles: usable,
          suspendedCount,
          pagesLoaded: pages.length,
          errorMessage: null,
        });
      })
      .catch((err: unknown) => {
        if (profilesSeqRef.current !== seq || controller.signal.aborted) return;
        setProfilesState({
          status: "error",
          profiles: [],
          suspendedCount: 0,
          pagesLoaded: 0,
          errorMessage:
            err instanceof Error
              ? err.message
              : t("ui.spaces.chat.ChatModelPicker.impossible_de_lire_les_profi_16278a"),
        });
      });
  }, [projectId, transport, t, workspaceScoped]);

  const loadModels = useCallback(
    (forceRefresh: boolean) => {
      modelsAbortRef.current?.abort();
      const controller = new AbortController();
      modelsAbortRef.current = controller;
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      if (forceRefresh) setRefreshing(true);
      else setLoading(true);
      setErrorMessage(null);
      void fetchDynamicModels({ refresh: forceRefresh, signal: controller.signal })
        .then((data) => {
          if (requestSeqRef.current !== seq || controller.signal.aborted) return;
          setCatalog(data);
          setLoading(false);
          setRefreshing(false);
        })
        .catch((err: unknown) => {
          if (requestSeqRef.current !== seq || controller.signal.aborted) return;
          setErrorMessage(
            err instanceof Error
              ? err.message
              : t("ui.spaces.chat.ChatModelPicker.impossible_de_lire_les_model_eb5d5a"),
          );
          setLoading(false);
          setRefreshing(false);
        });
    },
    [t],
  );

  useEffect(() => {
    loadModels(false);
    return () => {
      requestSeqRef.current += 1;
      modelsAbortRef.current?.abort();
    };
  }, [loadModels]);

  useEffect(() => {
    loadProfiles();
    return () => {
      profilesSeqRef.current += 1;
      profilesAbortRef.current?.abort();
    };
  }, [loadProfiles]);

  const activeModels = useMemo<readonly DynamicModelEntry[]>(() => {
    const all = catalog?.models ?? [];
    return all.filter((item) => item.status !== "deprecated" && item.status !== "disabled");
  }, [catalog]);

  const displayNameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of activeModels) {
      const friendly = formatFriendlyModelLabel(entry.display_name, entry.id);
      counts.set(friendly, (counts.get(friendly) ?? 0) + 1);
    }
    return counts;
  }, [activeModels]);

  const lowerIdCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of activeModels) {
      const lower = entry.id.trim().toLowerCase();
      counts.set(lower, (counts.get(lower) ?? 0) + 1);
    }
    return counts;
  }, [activeModels]);

  const enterpriseOptionSlug = useCallback(
    (modelId: string): string => {
      const lower = modelId.trim().toLowerCase();
      if (
        SIMPLE_ENTERPRISE_SLUG_RE.test(lower) &&
        !HASHED_ENTERPRISE_SLUG_RE.test(lower) &&
        (lowerIdCounts.get(lower) ?? 0) === 1
      ) {
        return lower;
      }
      return modelOptionSlug(modelId);
    },
    [lowerIdCounts],
  );

  const visibleModelName = useCallback(
    (entry: DynamicModelEntry): string => {
      const friendly = formatFriendlyModelLabel(entry.display_name, entry.id);
      return (displayNameCounts.get(friendly) ?? 0) > 1 ? `${friendly} (${entry.id})` : friendly;
    },
    [displayNameCounts],
  );

  const daemonProfiles = profilesState.profiles;
  const profilesReady = profilesState.status === "ready";
  const requireExplicitDaemonProfile = profilesReady && daemonProfiles.length > 0;

  const profileByModelId = useMemo(() => {
    const map = new Map<string, ProviderProfileRow>();
    if (!profilesReady || daemonProfiles.length === 0) return map;
    for (const entry of activeModels) {
      const match = findExactProfileForModel(daemonProfiles, entry.id);
      if (match) {
        map.set(entry.id, match);
      }
    }
    return map;
  }, [activeModels, daemonProfiles, profilesReady]);

  const selectableModels = useMemo<readonly DynamicModelEntry[]>(() => {
    if (!profilesReady) return [];
    if (!requireExplicitDaemonProfile) return activeModels;
    return activeModels.filter((entry) => profileByModelId.has(entry.id));
  }, [activeModels, profileByModelId, profilesReady, requireExplicitDaemonProfile]);

  const unmappedCount =
    profilesReady && requireExplicitDaemonProfile
      ? activeModels.length - selectableModels.length
      : 0;

  useEffect(() => {
    if (loading || !profilesReady || catalog === null || manualChoice === null) return;
    if (!manualChoice.lost && !selectableModels.some((m) => m.id === manualChoice.id)) {
      setManualChoice((prev) => (prev ? { ...prev, lost: true } : null));
    }
  }, [catalog, loading, manualChoice, profilesReady, selectableModels]);

  const pinnedResolution = useMemo<{
    readonly model: DynamicModelEntry | null;
    readonly profile: ProviderProfileRow | null;
    readonly unavailable: boolean;
  }>(() => {
    if (!conversationProfile || !profilesReady || catalog === null) {
      return { model: null, profile: null, unavailable: false };
    }
    if (requireExplicitDaemonProfile) {
      const exactPinnedProfile =
        daemonProfiles.find(
          (profile) =>
            profile.id === conversationProfile.profileId &&
            profile.version === conversationProfile.profileVersion,
        ) ?? null;
      if (!exactPinnedProfile) {
        return { model: null, profile: null, unavailable: true };
      }
      const matchedModel =
        selectableModels.find(
          (m) =>
            m.id === conversationProfile.model &&
            (exactPinnedProfile.model === m.id || exactPinnedProfile.id === m.id),
        ) ??
        selectableModels.find(
          (m) => exactPinnedProfile.model === m.id || exactPinnedProfile.id === m.id,
        ) ??
        null;
      if (matchedModel) {
        return { model: matchedModel, profile: exactPinnedProfile, unavailable: false };
      }
      return { model: null, profile: null, unavailable: true };
    }
    const byModelId = selectableModels.find((m) => m.id === conversationProfile.model);
    if (byModelId) {
      return { model: byModelId, profile: null, unavailable: false };
    }
    return { model: null, profile: null, unavailable: true };
  }, [
    catalog,
    conversationProfile,
    daemonProfiles,
    profilesReady,
    requireExplicitDaemonProfile,
    selectableModels,
  ]);

  const manualChoiceUnavailable =
    manualChoice !== null &&
    (manualChoice.lost ||
      (profilesReady &&
        catalog !== null &&
        !selectableModels.some((m) => m.id === manualChoice.id)));

  const selectedModel = useMemo<DynamicModelEntry | null>(() => {
    if (!profilesReady || selectableModels.length === 0) {
      return null;
    }
    if (manualChoice !== null) {
      if (manualChoiceUnavailable) return null;
      return selectableModels.find((m) => m.id === manualChoice.id) ?? null;
    }
    if (conversationProfile) {
      return pinnedResolution.model;
    }
    if (catalog?.default_model_id) {
      const byDefaultId = selectableModels.find((m) => m.id === catalog.default_model_id);
      if (byDefaultId) return byDefaultId;
    }
    const flaggedDefault = selectableModels.find((m) => m.is_default);
    return flaggedDefault ?? selectableModels[0] ?? null;
  }, [
    catalog?.default_model_id,
    conversationProfile,
    manualChoice,
    manualChoiceUnavailable,
    pinnedResolution.model,
    profilesReady,
    selectableModels,
  ]);

  const matchedDaemonProfile = useMemo<ProviderProfileRow | null>(() => {
    if (!selectedModel || !profilesReady) return null;
    if (manualChoice === null && conversationProfile) {
      return pinnedResolution.profile;
    }
    if (
      manualChoice !== null &&
      manualChoice.profileId !== undefined &&
      manualChoice.profileVersion !== undefined
    ) {
      const candidates = findMatchingProfilesForModel(daemonProfiles, selectedModel.id);
      const exactManual = candidates.find(
        (profile) =>
          profile.id === manualChoice.profileId && profile.version === manualChoice.profileVersion,
      );
      if (exactManual) return exactManual;
    }
    return profileByModelId.get(selectedModel.id) ?? null;
  }, [
    conversationProfile,
    daemonProfiles,
    manualChoice,
    pinnedResolution.profile,
    profileByModelId,
    profilesReady,
    selectedModel,
  ]);

  useEffect(() => {
    if (!profilesReady || !selectedModel) {
      onSelection(null);
      return;
    }
    if (requireExplicitDaemonProfile && matchedDaemonProfile === null) {
      onSelection(null);
      return;
    }
    const profileId = matchedDaemonProfile?.id ?? selectedModel.id;
    const profileVersion = matchedDaemonProfile?.version ?? 1;
    onSelection({
      profile_id: profileId,
      profile_version: profileVersion,
      model_policy: "allowed_bounded",
    });
  }, [
    matchedDaemonProfile,
    onSelection,
    profilesReady,
    requireExplicitDaemonProfile,
    selectedModel,
  ]);

  const pickerStatus = useMemo<ChatModelPickerStatus>(() => {
    if (loading || profilesState.status === "loading") {
      return { kind: "loading" };
    }
    if (errorMessage !== null && catalog === null) {
      return { kind: "error", reason: errorMessage };
    }
    if (profilesState.status === "error") {
      return {
        kind: "error",
        reason:
          profilesState.errorMessage ??
          t("ui.spaces.chat.ChatModelPicker.impossible_de_lire_les_profi_16278a"),
      };
    }
    if (manualChoiceUnavailable) {
      return {
        kind: "needs_choice",
        reason: t("ui.spaces.chat.ChatModelPicker.le_modele_choisi_p0_n_est_pl_bfdc61", {
          p0: manualChoice.displayName,
        }),
      };
    }
    if (manualChoice === null && conversationProfile && pinnedResolution.unavailable) {
      return {
        kind: "needs_choice",
        reason: t("ui.spaces.chat.ChatModelPicker.le_modele_du_dernier_tour_p0_f97d06", {
          p0: conversationProfile.model,
        }),
      };
    }
    if (activeModels.length === 0) {
      const hasInactiveOnly = (catalog?.models.length ?? 0) > 0;
      return {
        kind: "empty",
        reason: hasInactiveOnly
          ? t("ui.spaces.chat.ChatModelPicker.aucun_modele_entreprise_acti_43a07e")
          : t("ui.spaces.chat.ChatModelPicker.aucun_modele_entreprise_acti_020def"),
      };
    }
    if (selectableModels.length === 0) {
      return {
        kind: "empty",
        reason: t("ui.spaces.chat.ChatModelPicker.aucun_modele_entreprise_ne_d_119759"),
      };
    }
    if (selectedModel !== null) {
      return { kind: "ready" };
    }
    return {
      kind: "needs_choice",
      reason: t("ui.spaces.chat.ChatModelPicker.choisissez_un_modele_entrepr_b79bb7"),
    };
  }, [
    activeModels.length,
    catalog,
    conversationProfile,
    errorMessage,
    loading,
    manualChoice,
    manualChoiceUnavailable,
    pinnedResolution.unavailable,
    profilesState.errorMessage,
    profilesState.status,
    selectableModels.length,
    selectedModel,
    t,
  ]);

  useEffect(() => {
    onStatusChange?.(pickerStatus);
  }, [onStatusChange, pickerStatus]);

  const filteredModels = useMemo(() => {
    const needle = normalizeSearchText(filter.trim());
    if (!needle) return activeModels;
    return activeModels.filter(
      (item) =>
        normalizeSearchText(visibleModelName(item)).includes(needle) ||
        normalizeSearchText(item.display_name).includes(needle) ||
        normalizeSearchText(item.id).includes(needle) ||
        normalizeSearchText(item.provider).includes(needle),
    );
  }, [activeModels, filter, visibleModelName]);

  const selectedLabel = selectedModel ? visibleModelName(selectedModel) : null;
  const triggerText =
    selectedLabel ??
    (loading || profilesState.status === "loading"
      ? t("ui.spaces.chat.ChatModelPicker.chargement_des_modeles_6f00e4")
      : manualChoiceUnavailable
        ? t("ui.spaces.chat.ChatModelPicker.modele_indisponible_348328")
        : conversationProfile && pinnedResolution.unavailable
          ? t("ui.spaces.chat.ChatModelPicker.choisir_un_remplacant_3752d4")
          : t("ui.components.CloudProviderProfileForm.modele_985317"));

  return (
    <div className="chat-models" data-testid="chat-enterprise-model-picker">
      <DialogTrigger isOpen={open} onOpenChange={setOpen}>
        <Button
          className="chat-model-pill"
          data-testid="chat-quick-model-trigger"
          isDisabled={writeLocked}
          aria-label={
            selectedLabel
              ? t("ui.spaces.chat.ChatModelPicker.choisir_un_modele_p0_4d206d", {
                  p0: selectedLabel,
                })
              : t("ui.spaces.chat.ChatModelPicker.choisir_un_modele_426a41")
          }
        >
          <Icon name="cloud" />
          <span className="chat-model-pill-name" title={selectedModel?.id}>
            {triggerText}
          </span>
          <Icon name="chevron-down" />
        </Button>
        <Popover
          className="chat-model-popover"
          placement="top start"
          offset={8}
          containerPadding={12}
          isNonModal
        >
          <Dialog
            className="chat-model-dialog"
            aria-label={t("ui.spaces.chat.ChatModelPicker.choisir_un_modele_426a41")}
            data-testid="chat-model-picker-dialog-actualisation-echouee-la-lis"
          >
            <div className="catalog-row">
              <Heading slot="title">
                {t("ui.spaces.chat.ChatModelPicker.modeles_disponibles_125e3e")}
              </Heading>
              <Button
                className="chat-text-button"
                data-testid="chat-models-refresh"
                isDisabled={refreshing || profilesState.status === "loading"}
                onPress={() => {
                  loadModels(true);
                  loadProfiles();
                }}
              >
                <RefreshCw size={14} strokeWidth={1.85} aria-hidden="true" />
                <span>
                  {refreshing
                    ? "Actualisation…"
                    : t("ui.components.HierarchyPanel.actualiser_9d3b2a")}
                </span>
              </Button>
            </div>
            {errorMessage ? (
              <p
                className="chat-muted"
                role="alert"
                data-testid="chat-model-picker-alert-actualisation-echouee-la-lis"
              >
                {catalog !== null
                  ? t("ui.spaces.chat.ChatModelPicker.actualisation_echouee_la_lis_3c850f", {
                      p0: errorMessage,
                    })
                  : errorMessage}
              </p>
            ) : null}
            {profilesState.status === "loading" ? (
              <p
                className="chat-muted"
                role="status"
                data-testid="chat-model-picker-alert-lecture-des-profils-associes"
              >
                {t("ui.spaces.chat.ChatModelPicker.lecture_des_profils_associes_255a44")}{" "}
                {profilesState.pagesLoaded > 0
                  ? ` (${String(profilesState.pagesLoaded)} page${profilesState.pagesLoaded > 1 ? "s" : ""} lue${profilesState.pagesLoaded > 1 ? "s" : ""})`
                  : ""}
              </p>
            ) : null}
            {profilesState.status === "error" ? (
              <p
                className="chat-muted"
                role="alert"
                data-testid="chat-model-picker-alert-impossible-de-lire-les-profi"
              >
                {profilesState.errorMessage ??
                  t("ui.spaces.chat.ChatModelPicker.impossible_de_lire_les_profi_25fe48")}
              </p>
            ) : null}
            {manualChoiceUnavailable ? (
              <p className="chat-muted" role="alert" data-testid="chat-enterprise-choice-lost">
                {t("ui.spaces.chat.ChatModelPicker.le_modele_choisi_db952b")}{" "}
                {manualChoice.displayName}{" "}
                {t("ui.spaces.chat.ChatModelPicker.n_est_plus_disponible_select_435e3f")}{" "}
              </p>
            ) : null}
            {manualChoice === null && conversationProfile && pinnedResolution.unavailable ? (
              <p className="chat-muted" role="alert" data-testid="chat-enterprise-pinned-lost">
                {t("ui.spaces.chat.ChatModelPicker.le_modele_du_dernier_tour_f5ccd5")}{" "}
                {conversationProfile.model}{" "}
                {t("ui.spaces.chat.ChatModelPicker.n_est_plus_disponible_choisi_463d9d")}{" "}
              </p>
            ) : null}
            {unmappedCount > 0 ? (
              <p
                className="chat-muted"
                role="status"
                data-testid="chat-model-picker-alert-modele-sans-profil-compatibl"
              >
                {String(unmappedCount)} {t("ui.spaces.chat.ChatModelPicker.modele_609247")}
                {unmappedCount > 1 ? "s" : ""}{" "}
                {t("ui.spaces.chat.ChatModelPicker.sans_profil_compatible_dans__88624b")}{" "}
                {unmappedCount > 1 ? "sont" : "est"}{" "}
                {t("ui.spaces.chat.ChatModelPicker.pas_selectionnable_36fdf7")}{" "}
                {unmappedCount > 1 ? "s" : ""}.
              </p>
            ) : null}
            {profilesState.suspendedCount > 0 ? (
              <p
                className="chat-muted"
                role="status"
                data-testid="chat-model-picker-alert-profil-s-suspendus-sont-ecar"
              >
                {String(profilesState.suspendedCount)} profil
                {profilesState.suspendedCount > 1
                  ? t("ui.spaces.chat.ChatModelPicker.s_suspendus_sont_ecartes_10b442")
                  : t("ui.spaces.chat.ChatModelPicker.suspendu_est_ecarte_12aaaa")}
                .
              </p>
            ) : null}
            {activeModels.length > 0 ? (
              <div className="chat-quick-switch-block">
                <label className="sr-only" htmlFor="chat-enterprise-model-filter">
                  {t("ui.spaces.chat.ChatModelPicker.rechercher_un_modele_e0b52f")}{" "}
                </label>
                <input
                  id="chat-enterprise-model-filter"
                  type="search"
                  className="control-input"
                  placeholder={t("ui.spaces.chat.ChatModelPicker.rechercher_un_modele_57af3d")}
                  value={filter}
                  onChange={(event) => {
                    setFilter(event.currentTarget.value);
                  }}
                  data-testid="chat-model-picker-input-chat-enterprise-model-filter"
                />
                {filter.trim().length > 0 ? (
                  <div
                    className="chat-inline"
                    role="status"
                    data-testid="chat-model-picker-alert-item-l747"
                  >
                    <span className="chat-muted">
                      {String(filteredModels.length)}{" "}
                      {t("ui.spaces.chat.ChatModelPicker.resultat_b39950")}{" "}
                      {filteredModels.length > 1 ? "s" : ""} sur {String(activeModels.length)}
                    </span>
                    <Button
                      className="chat-text-button"
                      onPress={() => {
                        setFilter("");
                      }}
                      data-testid="chat-model-picker-btn-effacer-la-recherche"
                    >
                      {t(
                        "ui.components.workflows.GuidedTemplatePicker.effacer_la_recherche_189351",
                      )}{" "}
                    </Button>
                  </div>
                ) : null}
                {filteredModels.length === 0 ? (
                  <p className="chat-muted">
                    {t("ui.spaces.chat.ChatModelPicker.aucun_modele_ne_correspond_a_9a10fd")}
                  </p>
                ) : (
                  <ul
                    className="chat-quick-model-list"
                    aria-label={t("banner.modelsActive")}
                    data-testid="chat-enterprise-model-list"
                  >
                    {filteredModels.map((entry) => {
                      const label = visibleModelName(entry);
                      const isCurrent = selectedModel?.id === entry.id;
                      const isDefault = entry.is_default || entry.id === catalog?.default_model_id;
                      const hasCompatibleProfile =
                        profilesReady &&
                        (!requireExplicitDaemonProfile || profileByModelId.has(entry.id));
                      const capLabels = [
                        ...new Set(
                          entry.capabilities
                            .map(formatDynamicCapabilityLabel)
                            .filter((item): item is string => item !== null),
                        ),
                      ];
                      const contextLabel = formatContextWindow(entry.context_window);
                      return (
                        <li key={entry.id}>
                          <button
                            type="button"
                            className={
                              isCurrent
                                ? "chat-quick-model-item chat-quick-model-item-active"
                                : "chat-quick-model-item"
                            }
                            data-testid={`model-combobox-option-${enterpriseOptionSlug(entry.id)}`}
                            title={entry.id}
                            aria-pressed={isCurrent}
                            disabled={!hasCompatibleProfile}
                            onClick={() => {
                              if (!hasCompatibleProfile) return;
                              const chosenProfile = profileByModelId.get(entry.id);
                              setManualChoice({
                                id: entry.id,
                                displayName: label,
                                lost: false,
                                ...(chosenProfile
                                  ? {
                                      profileId: chosenProfile.id,
                                      profileVersion: chosenProfile.version,
                                    }
                                  : {}),
                              });
                              setFilter("");
                              setOpen(false);
                            }}
                          >
                            <span className="chat-quick-model-title">
                              <strong>{label}</strong>
                              <small>
                                {entry.provider}
                                {contextLabel ? ` · ${contextLabel}` : ""}
                              </small>
                            </span>
                            <span className="provider-badges">
                              {!hasCompatibleProfile && profilesReady ? (
                                <span
                                  className="badge"
                                  data-testid="chat-model-picker-badge-aucun-profil-associe"
                                >
                                  {t("ui.spaces.chat.ChatModelPicker.aucun_profil_associe_01c536")}
                                </span>
                              ) : null}
                              {isDefault ? (
                                <span
                                  className="badge badge-success"
                                  data-testid="chat-model-picker-badge-par-defaut"
                                >
                                  {t("ui.components.ProviderProfilesPanel.par_defaut_4550c6")}
                                </span>
                              ) : null}
                              {capLabels.map((capLabel) => (
                                <span
                                  key={capLabel}
                                  className="badge"
                                  data-testid="chat-model-picker-badge-item-l833"
                                >
                                  {capLabel}
                                </span>
                              ))}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            ) : loading ? (
              <p className="chat-muted">
                {t("ui.spaces.chat.ChatModelPicker.decouverte_des_modeles_entre_8aadee")}
              </p>
            ) : catalog === null && errorMessage !== null ? (
              <p className="chat-muted">
                {t("ui.spaces.chat.ChatModelPicker.catalogue_indisponible_pour__08d6ec")}{" "}
              </p>
            ) : (
              <p className="chat-muted">
                {(catalog?.models.length ?? 0) > 0
                  ? t("ui.spaces.chat.ChatModelPicker.aucun_modele_entreprise_acti_c5d09f")
                  : t("ui.spaces.chat.ChatModelPicker.aucun_modele_entreprise_acti_020def")}
              </p>
            )}
            <p className="chat-muted">
              {t("ui.spaces.chat.ChatModelPicker.modeles_gouvernes_par_votre__554d9b")}
            </p>
          </Dialog>
        </Popover>
      </DialogTrigger>
    </div>
  );
}

export function ChatModelPicker(props: {
  transport: TransportAdapter;
  projectId: string | null;
  onConfigureModel: () => void;
  onReference: (reference: ChatReference) => void;
  writeLocked: boolean;
  onSelection: (request: AssistantRequest | null) => void;
  onValidationError?: (reason: string | null) => void;
  onStatusChange?: (status: ChatModelPickerStatus) => void;
  openOptionsRequest?: number;
  conversationProfile?: AssistantTurn;
  newConversation: boolean;
  openRequest?: number;
}) {
  useI18n();
  const runtime = useRuntimeContext();
  const useEnterprisePicker =
    isEnterprisePolicyLocked(runtime.remoteSession) ||
    isK8sManagedWorkspace(runtime.remoteSession) ||
    runtime.persistentWorkspace !== null ||
    (runtime.runtimeMode === "web" && !runtime.allowLocalApiKeys);

  const { onValidationError } = props;

  useEffect(() => {
    if (useEnterprisePicker) {
      onValidationError?.(null);
    }
  }, [onValidationError, useEnterprisePicker]);

  if (useEnterprisePicker) {
    return (
      <EnterpriseChatModelPicker
        transport={props.transport}
        projectId={props.projectId}
        writeLocked={props.writeLocked}
        onSelection={props.onSelection}
        {...(props.onStatusChange !== undefined ? { onStatusChange: props.onStatusChange } : {})}
        {...(props.conversationProfile !== undefined
          ? { conversationProfile: props.conversationProfile }
          : {})}
        {...(props.openRequest !== undefined ? { openRequest: props.openRequest } : {})}
      />
    );
  }

  return <LocalChatModelPicker {...props} />;
}

function LocalChatModelPicker({
  transport,
  projectId,
  onConfigureModel,
  onReference,
  writeLocked,
  onSelection,
  onValidationError,
  openOptionsRequest,
  conversationProfile,
  newConversation,
  openRequest,
}: {
  transport: TransportAdapter;
  projectId: string | null;
  onConfigureModel: () => void;
  onReference: (reference: ChatReference) => void;
  writeLocked: boolean;
  onSelection: (request: AssistantRequest | null) => void;
  onValidationError?: (reason: string | null) => void;
  openOptionsRequest?: number;
  conversationProfile?: AssistantTurn;
  newConversation: boolean;
  openRequest?: number;
}) {
  useI18n();
  const runtime = useRuntimeContext();
  const canCreateLocalProfile =
    runtime.allowLocalApiKeys &&
    runtime.remoteSession?.read_only !== true &&
    runtime.remoteSession?.remote_mode !== true &&
    !isK8sManagedWorkspace(runtime.remoteSession);
  const [cursor, setCursor] = useState({
    personal: null as string | null,
    project: null as string | null,
  });
  const [chosen, setChosen] = useState<ScopedProfile | null>(null);
  const preference = useChatProfilePreference(
    transport,
    projectId,
    newConversation && chosen === null,
  );
  const [attempt, setAttempt] = useState(0);
  const [detailPollAttempt, setDetailPollAttempt] = useState(0);
  const [mandateAttempt, setMandateAttempt] = useState(0);
  const [open, setOpen] = useState(false);
  const [optionsExpanded, setOptionsExpanded] = useState(false);
  const readinessId = useId();
  const outputLimitInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (consumeModelOpenRequest(transport, openRequest)) {
      setOpen(true);
    }
  }, [openRequest, transport]);

  useEffect(() => {
    if (consumeOptionsOpenRequest(transport, openOptionsRequest)) {
      setOpen(true);
      setOptionsExpanded(true);
      window.setTimeout(() => {
        outputLimitInputRef.current?.focus();
      }, 30);
    }
  }, [openOptionsRequest, transport]);

  const [configuring, setConfiguring] = useState(false);
  const [probeStatus, setProbeStatus] = useState<string | null>(null);
  const [probeId, setProbeId] = useState<string | null>(null);
  const [probeTimedOut, setProbeTimedOut] = useState(false);
  const probePollCountRef = useRef(0);
  const [checking, setChecking] = useState(false);
  const qualifying = useRef(false);
  const [mandateReference, setMandateReference] = useState("");
  const [outputLimit, setOutputLimit] = useState("512");
  const maxOutputTokens = Number(outputLimit);
  const validOutputLimit =
    outputLimit.trim() !== "" &&
    Number.isSafeInteger(maxOutputTokens) &&
    maxOutputTokens >= 1 &&
    maxOutputTokens <= 4096;
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const userRequest = useMemo(
    () => (workspaceScoped ? null : profilesRequest(null, cursor.personal)),
    [cursor.personal, workspaceScoped],
  );
  const projectRequest = useMemo(
    () => (projectId === null ? null : profilesRequest(projectId, cursor.project)),
    [cursor.project, projectId],
  );
  const personal = useIpcRead(transport, "ListProviderProfiles", userRequest, profilePage, attempt);
  const forProject = useIpcRead(
    transport,
    "ListProviderProfiles",
    projectRequest,
    profilePage,
    attempt,
  );
  const rawProjectProfiles: ScopedProfile[] =
    forProject.state === "ready"
      ? forProject.data.profiles.map((profile) => ({ ...profile, projectId }))
      : [];
  const rawPersonalProfiles: ScopedProfile[] =
    !workspaceScoped && personal.state === "ready"
      ? personal.data.profiles.map((profile) => ({ ...profile, projectId: null }))
      : [];
  const suspendedProfiles = [...rawProjectProfiles, ...rawPersonalProfiles].filter(
    (profile) => profile.subjectStatus === "suspended",
  );
  const projectProfiles = rawProjectProfiles.filter(isProfileUsable);
  const personalProfiles = rawPersonalProfiles.filter(isProfileUsable);
  const seenReferences = new Set<string>();
  const profiles = [...projectProfiles, ...personalProfiles].filter((profile) => {
    if (seenReferences.has(profile.reference)) return false;
    seenReferences.add(profile.reference);
    return true;
  });
  const preferredInPage =
    preference.preference === null
      ? null
      : (profiles.find(
          (profile) =>
            profile.id === preference.preference?.id &&
            profile.version === preference.preference.version,
        ) ?? null);
  const sources = workspaceScoped
    ? projectId === null
      ? []
      : [forProject]
    : projectId === null
      ? [personal]
      : [personal, forProject];
  const loading = sources.some((source) => source.state === "loading");
  const unavailable = sources.some((source) => source.state === "error");

  const needsDirectPreferredLookup =
    chosen === null &&
    !conversationProfile &&
    !preference.loading &&
    preference.preference !== null &&
    preferredInPage === null &&
    !loading;
  const directPreferredProjectReq = useMemo<GuiQueryInput | null>(
    () =>
      needsDirectPreferredLookup && preference.preference !== null
        ? {
            project_id: projectId,
            payload: {
              profile_id: preference.preference.id,
              profile_version: preference.preference.version,
            },
          }
        : null,
    [needsDirectPreferredLookup, preference.preference, projectId],
  );
  const directPreferredScoped = useIpcRead(
    transport,
    "GetProviderProfile",
    directPreferredProjectReq,
    profileDetailWithModel,
    attempt,
  );
  const needsDirectPreferredPersonal =
    !workspaceScoped &&
    needsDirectPreferredLookup &&
    projectId !== null &&
    directPreferredScoped.state === "error" &&
    directPreferredScoped.code === "NotFoundOrHidden";
  const directPreferredPersonalReq = useMemo<GuiQueryInput | null>(
    () =>
      needsDirectPreferredPersonal && preference.preference !== null
        ? {
            project_id: null,
            payload: {
              profile_id: preference.preference.id,
              profile_version: preference.preference.version,
            },
          }
        : null,
    [needsDirectPreferredPersonal, preference.preference],
  );
  const directPreferredPersonal = useIpcRead(
    transport,
    "GetProviderProfile",
    directPreferredPersonalReq,
    profileDetailWithModel,
    attempt,
  );
  const directPreferredRead = needsDirectPreferredPersonal
    ? directPreferredPersonal
    : directPreferredScoped;
  const directPreferredLoading =
    needsDirectPreferredLookup &&
    (directPreferredScoped.state === "loading" ||
      (needsDirectPreferredPersonal && directPreferredPersonal.state === "loading"));
  const directPreferredError =
    needsDirectPreferredLookup &&
    directPreferredRead.state === "error" &&
    directPreferredRead.code !== "NotFoundOrHidden";
  const directPreferredSuspended =
    needsDirectPreferredLookup &&
    directPreferredRead.state === "ready" &&
    directPreferredRead.data.subjectStatus === "suspended";
  const directPreferredProfile: ScopedProfile | null =
    needsDirectPreferredLookup &&
    preference.preference !== null &&
    directPreferredRead.state === "ready" &&
    directPreferredRead.data.id === preference.preference.id &&
    directPreferredRead.data.version === preference.preference.version &&
    directPreferredRead.data.configurationDigest === preference.preference.configurationDigest &&
    isProfileUsable(directPreferredRead.data)
      ? {
          id: directPreferredRead.data.id,
          version: directPreferredRead.data.version,
          reference: directPreferredRead.data.reference,
          model:
            directPreferredRead.data.model ??
            profileDisplayName({
              model: t("ui.spaces.chat.ChatModelPicker.profil_p0_v_p1_372c5a", {
                p0: providerLabel(directPreferredRead.data.provider ?? "modèle"),
                p1: String(directPreferredRead.data.version),
              }),
              extraHeaders: directPreferredRead.data.extraHeaders,
            }),
          provider:
            directPreferredRead.data.provider ??
            t("ui.spaces.chat.ChatModelPicker.profil_par_defaut_693c28"),
          qualification: directPreferredRead.data.qualification,
          dataLocality: directPreferredRead.data.dataLocality,
          placementClass: directPreferredRead.data.placementClass,
          tls: directPreferredRead.data.tls,
          maxInflight: directPreferredRead.data.maxInflight,
          extraHeaders: directPreferredRead.data.extraHeaders,
          declaredCapabilities: directPreferredRead.data.declaredCapabilities,
          subjectStatus: directPreferredRead.data.subjectStatus,
          projectId: needsDirectPreferredPersonal ? null : projectId,
        }
      : null;
  const preferred = preferredInPage ?? directPreferredProfile;
  const currentPinnedRow = conversationProfile
    ? profiles.find((profile) => profile.id === conversationProfile.profileId)
    : undefined;
  const pinned: ScopedProfile | null = conversationProfile
    ? (profiles.find(
        (profile) =>
          profile.id === conversationProfile.profileId &&
          profile.version === conversationProfile.profileVersion,
      ) ?? {
        id: conversationProfile.profileId,
        version: conversationProfile.profileVersion,
        reference: `chat-pinned:${conversationProfile.profileId}:${String(conversationProfile.profileVersion)}`,
        model: conversationProfile.model,
        provider: "Profil du fil",
        qualification: "required",
        dataLocality:
          conversationProfile.dataLocality === "local_only"
            ? "local_only"
            : conversationProfile.dataLocality === "approved_remote"
              ? "approved_remote"
              : null,
        placementClass: null,
        tls: null,
        maxInflight: null,
        extraHeaders: {},
        declaredCapabilities: [],
        subjectStatus: null,
        projectId: currentPinnedRow === undefined ? projectId : currentPinnedRow.projectId,
      })
    : null;
  const suggested =
    projectProfiles.length === 1
      ? projectProfiles[0]
      : profiles.length === 1
        ? profiles[0]
        : undefined;
  const selected =
    chosen === null
      ? (pinned ??
        preferred ??
        (preference.loading || preference.error || preference.preference !== null
          ? null
          : (suggested ?? null)))
      : (profiles.find((profile) => profile.reference === chosen.reference) ?? chosen);
  const choices = useMemo(
    () =>
      selected !== null && !profiles.some((profile) => profile.reference === selected.reference)
        ? [selected, ...profiles]
        : profiles,
    [profiles, selected],
  );
  const selectedId = selected?.id;
  const selectedVersion = selected?.version;
  const profileScope = selected?.projectId ?? null;
  const pinnedWaitingScope =
    chosen === null &&
    selected !== null &&
    selected === pinned &&
    currentPinnedRow === undefined &&
    loading;
  const selectionRequest = useMemo<GuiQueryInput | null>(
    () =>
      pinnedWaitingScope || selectedId === undefined || selectedVersion === undefined
        ? null
        : {
            project_id: profileScope,
            payload: { profile_id: selectedId, profile_version: selectedVersion },
          },
    [pinnedWaitingScope, profileScope, selectedId, selectedVersion],
  );
  const scopedDetail = useIpcRead(
    transport,
    "GetProviderProfile",
    selectionRequest,
    profileDetail,
    attempt + detailPollAttempt,
  );
  const readPinnedPersonal =
    !workspaceScoped &&
    selected !== null &&
    selected === pinned &&
    currentPinnedRow === undefined &&
    profileScope !== null &&
    scopedDetail.state === "error" &&
    scopedDetail.code === "NotFoundOrHidden";
  const pinnedPersonalRequest = useMemo<GuiQueryInput | null>(
    () =>
      readPinnedPersonal && selectionRequest ? { ...selectionRequest, project_id: null } : null,
    [readPinnedPersonal, selectionRequest],
  );
  const pinnedPersonalDetail = useIpcRead(
    transport,
    "GetProviderProfile",
    pinnedPersonalRequest,
    profileDetail,
    attempt + detailPollAttempt,
  );
  const detail = readPinnedPersonal ? pinnedPersonalDetail : scopedDetail;
  const selectedScope = readPinnedPersonal ? null : profileScope;
  const exactSuspended = detail.state === "ready" && detail.data.subjectStatus === "suspended";
  const exact =
    detail.state === "ready" &&
    isProfileUsable(detail.data) &&
    detail.data.id === selected?.id &&
    detail.data.version === selected.version &&
    (detail.data.reference === selected.reference ||
      selected.reference.startsWith("chat-pinned:")) &&
    (chosen !== null ||
      preference.preference === null ||
      detail.data.configurationDigest === preference.preference.configurationDigest)
      ? detail.data
      : null;
  const inventory = currentProviderInventory(exact);
  const detectedModels = inventory ? [...new Set(inventory.map((model) => model.name))] : null;
  const exactId = exact?.id;
  const exactVersion = exact?.version;
  useEffect(() => {
    if (!validOutputLimit) {
      onValidationError?.(t("ui.spaces.chat.ChatModelPicker.longueur_maximale_de_reponse_c54810"));
    } else {
      onValidationError?.(null);
    }
    onSelection(
      exactId === undefined || exactVersion === undefined || !validOutputLimit
        ? null
        : {
            profile_id: exactId,
            profile_version: exactVersion,
            model_policy: "allowed_bounded",
            ...(maxOutputTokens === 512 ? {} : { max_output_tokens: maxOutputTokens }),
          },
    );
  }, [exactId, exactVersion, maxOutputTokens, onSelection, onValidationError, validOutputLimit]);
  const policyRequest = useMemo<GuiQueryInput | null>(
    () => (open && !workspaceScoped ? { project_id: selectedScope, payload: {} } : null),
    [open, selectedScope, workspaceScoped],
  );
  const mandates = useIpcRead(
    transport,
    "ReadPolicySummary",
    policyRequest,
    inventoryMandates,
    attempt + mandateAttempt,
  );
  const available =
    mandates.state === "ready" && exact
      ? mandates.data.filter(
          (mandate) =>
            mandate.scopeKind === (selectedScope === null ? "global" : "project") &&
            mandate.scopeId === (selectedScope ?? "global") &&
            mandate.profileId === exact.id &&
            mandate.profileVersion === exact.version &&
            mandate.configurationDigest === exact.configurationDigest,
        )
      : [];
  const mandate =
    available.length === 1
      ? available[0]
      : available.find((item) => item.reference === mandateReference);
  const command = useSpaceCommand(transport, () => {
    setDetailPollAttempt((next) => next + 1);
  });
  const locked =
    writeLocked ||
    checking ||
    command.state.kind === "submitting" ||
    command.state.kind === "outcome_unknown" ||
    command.state.kind === "retryable" ||
    command.state.kind === "stale_lineage";
  const nextPersonal = personal.state === "ready" ? personal.data.next : null;
  const nextProject = forProject.state === "ready" ? forProject.data.next : null;
  const observed =
    probeId !== null &&
    exact?.latestProbeOutcome?.probeId === probeId &&
    exact.latestProbeOutcome.outcome !== "pending";

  useEffect(() => {
    if (!probeId || observed || !open || probeTimedOut) return;
    if (detail.state === "loading") return;
    if (probePollCountRef.current >= MAX_PROBE_POLLS) {
      setProbeTimedOut(true);
      return;
    }
    const timer = window.setTimeout(() => {
      probePollCountRef.current += 1;
      setDetailPollAttempt((next) => next + 1);
    }, PROBE_POLL_INTERVAL_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [detail.state, open, observed, probeId, probeTimedOut]);

  function refresh() {
    setCursor({ personal: null, project: null });
    setAttempt((next) => next + 1);
  }

  async function refreshInventory() {
    if (workspaceScoped || locked || qualifying.current || !exact || !mandate) return;
    qualifying.current = true;
    setChecking(true);
    setProbeStatus(null);
    setProbeTimedOut(false);
    probePollCountRef.current = 0;
    const id = newUuid();
    try {
      const { result } = await transport.executeQuery("ReadPolicySummary", {
        project_id: selectedScope,
        payload: {},
      });
      const current = inventoryMandates(result).find(
        (item) =>
          item.reference === mandate.reference &&
          item.profileId === exact.id &&
          item.profileVersion === exact.version &&
          item.configurationDigest === exact.configurationDigest,
      );
      if (!current) {
        setProbeStatus(t("ui.spaces.chat.ChatModelPicker.l_autorisation_d_inventaire__a7a411"));
        refresh();
        return;
      }
      const receipt = await command.submitReceipt("TestProviderProfile", {
        projectId: selectedScope,
        aggregateId: id,
        expectedRevision: 0,
        payload: {
          profile_id: exact.id,
          profile_version: exact.version,
          phase: "inventory",
          capability_set: [],
          limits: {
            timeout_ms: Math.min(current.timeoutMs, 60000),
            max_calls: 0,
            max_output_tokens: 0,
            max_cost_usd_micros: 0,
          },
          locality: current.locality,
          mandate_ref: current.reference,
        },
      });
      if (receipt) setProbeId(id);
    } catch {
      setProbeStatus(t("ui.spaces.chat.ChatModelPicker.impossible_de_relire_l_autor_bb6c6e"));
    } finally {
      qualifying.current = false;
      setChecking(false);
    }
  }

  const [inlineQualifying, setInlineQualifying] = useState(false);
  const [inlineQualifyState, setInlineQualifyState] = useState<{
    readonly profileId: string;
    readonly profileVersion: number;
    readonly kind: "awaiting_read" | "pending" | "rejected" | "error";
  } | null>(null);
  const recommendedReadyProfile = useMemo(
    () =>
      choices.find(
        (profile) =>
          isProfileUsable(profile) &&
          (profile.qualification === "qualified" || profile.qualification === "ready") &&
          profile.reference !== selected?.reference,
      ) ?? null,
    [choices, selected],
  );
  const isSelectedBlockedOrUnqualified = Boolean(
    selected &&
    (exactSuspended ||
      (!isProfileDetailQualified(exact) &&
        selected.qualification !== "qualified" &&
        selected.qualification !== "ready")),
  );
  const inlineQualifyMatchesSelected = Boolean(
    selected &&
    inlineQualifyState &&
    selected.id === inlineQualifyState.profileId &&
    selected.version === inlineQualifyState.profileVersion,
  );
  const inlineTargetConfirmedQualified =
    inlineQualifyMatchesSelected &&
    !exactSuspended &&
    exact !== null &&
    (isProfileDetailQualified(exact) ||
      selected?.qualification === "qualified" ||
      selected?.qualification === "ready");
  const inlineQualifiedNotice =
    !inlineQualifyMatchesSelected || !inlineQualifyState
      ? null
      : inlineQualifyState.kind === "rejected"
        ? t("m321.chat.modelQualifyRejected")
        : inlineQualifyState.kind === "error"
          ? t("m321.chat.modelQualifyError")
          : inlineTargetConfirmedQualified
            ? t("m321.chat.modelQualified")
            : t("m321.chat.modelQualifyPending");

  return (
    <div className="chat-models">
      {isSelectedBlockedOrUnqualified ? (
        <div
          className="space-warning-box space-actions"
          role="status"
          data-testid="chat-model-recovery-banner"
        >
          <span>{t("m321.chat.modelBlockedTitle")}</span>
          {recommendedReadyProfile ? (
            <Button
              className="control-button control-button-primary"
              data-testid="chat-model-switch-recommended"
              isDisabled={writeLocked}
              onPress={() => {
                setChosen(recommendedReadyProfile);
                setInlineQualifyState(null);
              }}
            >
              {t("m321.chat.modelSwitchRecommended", {
                model: formatFriendlyModelLabel(recommendedReadyProfile.model),
              })}
            </Button>
          ) : null}
          {selected && !exactSuspended && !writeLocked ? (
            <Button
              className="control-button"
              data-testid="chat-model-qualify-inline"
              isPending={inlineQualifying}
              isDisabled={inlineQualifying || exact === null}
              onPress={() => {
                if (!exact || inlineQualifying) return;
                const targetId = exact.id;
                const targetVersion = exact.version;
                setInlineQualifying(true);
                setInlineQualifyState(null);
                void transport
                  .submitCommand("TestProviderProfile", {
                    command_id: newUuid(),
                    project_id: selected.projectId,
                    aggregate_id: targetId,
                    expected_revision: targetVersion,
                    payload: { profile_id: targetId },
                  })
                  .then((receipt) => {
                    if (receipt.state === "rejected" || receipt.state === "blocked") {
                      setInlineQualifyState({
                        profileId: targetId,
                        profileVersion: targetVersion,
                        kind: "rejected",
                      });
                      return;
                    }
                    if (receipt.state === "completed") {
                      setInlineQualifyState({
                        profileId: targetId,
                        profileVersion: targetVersion,
                        kind: "awaiting_read",
                      });
                      refresh();
                      return;
                    }
                    setInlineQualifyState({
                      profileId: targetId,
                      profileVersion: targetVersion,
                      kind: "pending",
                    });
                    refresh();
                  })
                  .catch(() => {
                    setInlineQualifyState({
                      profileId: targetId,
                      profileVersion: targetVersion,
                      kind: "error",
                    });
                  })
                  .finally(() => {
                    setInlineQualifying(false);
                  });
              }}
            >
              {inlineQualifying ? t("m321.chat.modelQualifying") : t("m321.chat.modelQualifyHere")}
            </Button>
          ) : null}
          <AiGuardBlockCta kind="model" query={selected?.model ?? null} compact />
        </div>
      ) : null}
      {inlineQualifiedNotice ? (
        <p className="space-muted" role="status" data-testid="chat-model-qualified-notice">
          {inlineQualifiedNotice}
        </p>
      ) : null}
      <DialogTrigger
        isOpen={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen) {
            setOptionsExpanded(false);
          }
        }}
      >
        <Button
          className="chat-model-pill"
          data-testid="chat-quick-model-trigger"
          isDisabled={writeLocked}
          aria-label={
            selected
              ? t("ui.spaces.chat.ChatModelPicker.choisir_un_modele_p0_4d206d", {
                  p0: formatFriendlyModelLabel(selected.model),
                })
              : t("ui.spaces.chat.ChatModelPicker.choisir_un_modele_426a41")
          }
          {...(!validOutputLimit || selected !== null ? { "aria-describedby": readinessId } : {})}
        >
          <Icon name={selected?.dataLocality === "local_only" ? "local" : "cloud"} />
          <span className="chat-model-pill-name" title={selected?.model}>
            {selected
              ? formatFriendlyModelLabel(selected.model)
              : loading
                ? t("ui.spaces.chat.ChatModelPicker.lecture_des_modeles_a268fb")
                : t("ui.components.CloudProviderProfileForm.modele_985317")}
          </span>
          {!validOutputLimit ? (
            <span id={readinessId} className="chat-model-readiness" data-invalid="true">
              {t("ui.spaces.chat.ChatModelPicker.limite_invalide_1fd0b0")}{" "}
            </span>
          ) : selected ? (
            <span id={readinessId} className="chat-model-readiness">
              {exactSuspended
                ? "Suspendu"
                : isProfileDetailQualified(exact)
                  ? t("ui.components.ProviderProfilesPanel.pret_c5e3c2")
                  : qualificationLabel(exact?.qualification ?? selected.qualification)}
            </span>
          ) : null}
          <Icon name="chevron-down" />
        </Button>
        <Popover
          className="chat-model-popover"
          placement="top start"
          offset={8}
          containerPadding={12}
          isNonModal
        >
          <Dialog
            className="chat-model-dialog"
            aria-label={t("ui.spaces.chat.ChatModelPicker.choisir_un_modele_426a41")}
            data-testid="chat-model-picker-dialog-preference-de-modele-indispo"
          >
            <Heading slot="title">
              {t("ui.spaces.chat.ChatModelPicker.votre_modele_926415")}
            </Heading>
            {preference.error ? (
              <p
                className="chat-muted"
                role="status"
                data-testid="chat-model-picker-alert-preference-de-modele-indispo"
              >
                {t("ui.spaces.chat.ChatModelPicker.preference_de_modele_indispo_4debfb")}{" "}
              </p>
            ) : null}
            {directPreferredLoading ? (
              <p
                className="chat-muted"
                role="status"
                data-testid="chat-model-picker-alert-verification-du-modele-par-d"
              >
                {t("ui.spaces.chat.ChatModelPicker.verification_du_modele_par_d_7e7875")}{" "}
              </p>
            ) : null}
            {!preference.loading &&
            !loading &&
            !directPreferredLoading &&
            preference.preference !== null &&
            preferred == null &&
            chosen === null ? (
              <p
                className="chat-muted"
                role="status"
                data-testid="chat-model-picker-alert-le-modele-par-defaut-est-act"
              >
                {directPreferredSuspended
                  ? t("ui.spaces.chat.ChatModelPicker.le_modele_par_defaut_est_act_3e8511")
                  : directPreferredError
                    ? t("ui.spaces.chat.ChatModelPicker.impossible_de_verifier_le_mo_d818d1")
                    : t("ui.spaces.chat.ChatModelPicker.la_version_du_modele_par_def_f09c32")}
              </p>
            ) : null}
            {suspendedProfiles.length > 0 ? (
              <p className="chat-muted" role="status" data-testid="chat-suspended-profiles-notice">
                {String(suspendedProfiles.length)} profil
                {suspendedProfiles.length > 1
                  ? "s suspendus sont indisponibles"
                  : " suspendu est indisponible"}{" "}
                ({suspendedProfiles.map((p) => p.model).join(", ")}).
              </p>
            ) : null}
            {choices.length > 0 ? (
              <div className="chat-quick-switch-block">
                <SmartField
                  label={t("ui.spaces.ChatSpace.profil_de_modele_2bdf8a")}
                  options={choices.map((profile) => {
                    const availability =
                      profile.subjectStatus === "suspended"
                        ? "Suspendu"
                        : qualificationLabel(profile.qualification);
                    return {
                      value: profile.reference,
                      label: formatFriendlyModelLabel(profile.model),
                      description: availability,
                      keywords: [
                        profile.model,
                        profileDisplayName(profile),
                        providerLabel(profile.provider),
                      ],
                    };
                  })}
                  value={selected?.reference ?? ""}
                  onValueChange={(reference) => {
                    const profile = choices.find((item) => item.reference === reference);
                    if (profile) {
                      setChosen(profile);
                      setProbeId(null);
                      setMandateReference("");
                    }
                  }}
                  placeholder={t(
                    "ui.spaces.chat.ChatModelPicker.rechercher_ou_choisir_un_pro_ea423d",
                  )}
                  testId="chat-model-picker-field-profil-de-modele"
                />
              </div>
            ) : (
              <p className="chat-muted">
                {loading
                  ? t("ui.components.ProviderProfilesPanel.lecture_des_profils_c76ad9")
                  : unavailable
                    ? t("ui.spaces.chat.ChatModelPicker.lecture_des_profils_indispon_6eaa25")
                    : t("ui.spaces.chat.ChatModelPicker.aucun_modele_configure_d9c9a9")}
              </p>
            )}
            {selected && exact ? (
              <>
                <p className="chat-model-full-name" title={selected.model}>
                  {formatFriendlyModelLabel(selected.model)}
                </p>
                <p className="chat-muted">
                  {isProfileDetailQualified(exact)
                    ? t("ui.components.ProviderProfilesPanel.pret_c5e3c2")
                    : qualificationLabel(exact.qualification)}
                </p>
                <ProviderProbeOutcome outcome={exact.latestProbeOutcome} />
                {detectedModels?.length ? (
                  <UiDisclosure className="chat-technical">
                    <UiDisclosureSummary data-testid="chat-model-picker-disclosure-modele-detecte">
                      {detectedModels.length}{" "}
                      {detectedModels.length === 1
                        ? t("ui.components.ui.ModelCombobox.modele_detecte_5172a4")
                        : t("ui.components.ui.ModelCombobox.modeles_detectes_0db7a3")}
                    </UiDisclosureSummary>
                    <ul aria-label={t("ui.spaces.chat.ChatModelPicker.modeles_detectes_3a8e05")}>
                      {detectedModels.map((name) => (
                        <li key={name}>{name}</li>
                      ))}
                    </ul>
                  </UiDisclosure>
                ) : detectedModels !== null ? (
                  <p className="chat-muted">
                    {t("ui.spaces.chat.ChatModelPicker.aucun_modele_detecte_6ab5cd")}
                  </p>
                ) : null}
                {exact.configurationDigest === null ? null : (
                  <Button
                    className="chat-text-button"
                    isDisabled={writeLocked}
                    onPress={() => {
                      if (!exact.configurationDigest) return;
                      onReference({
                        label: selected.model,
                        description: "Profil de modèle",
                        attachment: {
                          kind: "provider_profile",
                          id: exact.reference,
                          digest: exact.configurationDigest,
                        },
                      });
                      setOpen(false);
                    }}
                    data-testid="chat-model-picker-btn-citer-ce-profil"
                  >
                    {t("ui.spaces.chat.ChatModelPicker.citer_ce_profil_2a8039")}{" "}
                  </Button>
                )}
                <UiDisclosure className="chat-technical" data-testid="chat-profile-admin">
                  <UiDisclosureSummary data-testid="chat-model-picker-disclosure-administration-du-profil-inv">
                    {t("ui.spaces.chat.ChatModelPicker.administration_du_profil_inv_4b8313")}
                  </UiDisclosureSummary>
                  <p className="chat-muted">
                    {chatProviderLabel(selected.provider)} ·{" "}
                    {localityLabel(
                      exact.dataLocality,
                      exact.placementClass ?? selected.placementClass,
                    )}
                  </p>
                  {placementBadgeLabel(
                    exact.placementClass ?? selected.placementClass,
                    exact.dataLocality,
                  ) || tlsBadgeLabel(exact.tls ?? selected.tls) ? (
                    <p className="provider-badges">
                      {placementBadgeLabel(
                        exact.placementClass ?? selected.placementClass,
                        exact.dataLocality,
                      ) ? (
                        <span className="badge" data-testid="chat-model-picker-badge-item-l1683">
                          {placementBadgeLabel(
                            exact.placementClass ?? selected.placementClass,
                            exact.dataLocality,
                          )}
                        </span>
                      ) : null}
                      {tlsBadgeLabel(exact.tls ?? selected.tls) ? (
                        <span className="badge" data-testid="chat-model-picker-badge-item-l1691">
                          {tlsBadgeLabel(exact.tls ?? selected.tls)}
                        </span>
                      ) : null}
                    </p>
                  ) : null}
                  {available.length > 1 ? (
                    <label className="chat-probe-mandate">
                      {t("ui.spaces.chat.ChatModelPicker.autorisation_de_test_cdbbcd")}{" "}
                      <UiSelect
                        className="control-input"
                        value={mandateReference}
                        onChange={(event) => {
                          setMandateReference(event.currentTarget.value);
                        }}
                        data-testid="chat-model-picker-select-item-l1698"
                      >
                        <option value="">
                          {t("ui.spaces.chat.ChatModelPicker.choisir_une_autorisation_0cd495")}
                        </option>
                        {available.map((item) => (
                          <option key={item.reference} value={item.reference}>
                            {item.principal}
                          </option>
                        ))}
                      </UiSelect>
                    </label>
                  ) : null}
                  <Button
                    className="control-button control-button-primary"
                    isDisabled={locked || !mandate}
                    onPress={() => void refreshInventory()}
                    data-testid="chat-model-picker-btn-actualiser-les-modeles-dispo"
                  >
                    {checking
                      ? "Actualisation en cours…"
                      : t("ui.spaces.chat.ChatModelPicker.actualiser_les_modeles_dispo_23650d")}
                  </Button>
                  <p className="chat-muted">
                    {t("ui.spaces.chat.ChatModelPicker.interroge_l_inventaire_du_se_0e13f5")}{" "}
                  </p>
                  {policyRequest !== null && mandates.state === "loading" ? (
                    <p
                      className="chat-muted"
                      role="status"
                      data-testid="chat-model-picker-alert-lecture-des-autorisations-de"
                    >
                      {t("ui.spaces.chat.ChatModelPicker.lecture_des_autorisations_de_e996d8")}{" "}
                    </p>
                  ) : null}
                  {policyRequest !== null && mandates.state === "error" ? (
                    <div
                      className="chat-inline"
                      role="alert"
                      data-testid="chat-model-picker-alert-item-l1734"
                    >
                      <p className="chat-muted">
                        {t(
                          "ui.spaces.chat.ChatModelPicker.impossible_de_lire_les_autor_748249",
                        )}{" "}
                      </p>
                      <Button
                        className="chat-text-button"
                        onPress={() => {
                          setMandateAttempt((n) => n + 1);
                        }}
                        data-testid="chat-model-picker-btn-relire-les-autorisations"
                      >
                        {t("ui.spaces.chat.ChatModelPicker.relire_les_autorisations_18b9c0")}{" "}
                      </Button>
                    </div>
                  ) : null}
                  {mandates.state === "ready" && available.length === 0 ? (
                    <p className="chat-muted">
                      {t("ui.spaces.chat.ChatModelPicker.aucune_autorisation_d_invent_5b2c11")}{" "}
                    </p>
                  ) : null}
                  {probeId && !observed && !probeTimedOut ? (
                    <p
                      role="status"
                      className="chat-muted"
                      data-testid="chat-model-picker-alert-inventaire-demande-en-attent"
                    >
                      {t("ui.spaces.chat.ChatModelPicker.inventaire_demande_en_attent_52ee06")}{" "}
                    </p>
                  ) : null}
                  {probeId && !observed && probeTimedOut ? (
                    <div
                      className="chat-inline"
                      role="status"
                      data-testid="chat-model-picker-alert-item-l1761"
                    >
                      <p className="chat-muted">
                        {t(
                          "ui.spaces.chat.ChatModelPicker.le_resultat_tarde_a_apparait_592522",
                        )}{" "}
                      </p>
                      <Button
                        className="chat-text-button"
                        onPress={() => {
                          setProbeTimedOut(false);
                          probePollCountRef.current = 0;
                          setDetailPollAttempt((n) => n + 1);
                        }}
                        data-testid="chat-model-picker-btn-relire-le-resultat"
                      >
                        {t("ui.components.ProviderProfilesPanel.relire_le_resultat_b74536")}{" "}
                      </Button>
                    </div>
                  ) : null}
                  <dl>
                    <dt>{t("ui.components.VersionBadge.version_2da600")}</dt>
                    <dd>{exact.version}</dd>
                    <dt>{t("ui.components.charts.ModelCostComparisonChart.reference_f8130b")}</dt>
                    <dd>{exact.reference}</dd>
                    <dt>Empreinte</dt>
                    <dd>
                      {exact.configurationDigest ??
                        t("ui.components.DiffAndReportPanel.indisponible_c04980")}
                    </dd>
                    <dt>{t("ui.spaces.chat.ChatModelPicker.politique_de_localite_886193")}</dt>
                    <dd>
                      {localityLabel(
                        exact.dataLocality,
                        exact.placementClass ?? selected.placementClass,
                      )}
                    </dd>
                  </dl>
                </UiDisclosure>
              </>
            ) : selected ? (
              <p
                className="chat-muted"
                role="status"
                data-testid="chat-model-picker-alert-ce-profil-est-suspendu-et-in"
              >
                {exactSuspended
                  ? t("ui.spaces.chat.ChatModelPicker.ce_profil_est_suspendu_et_in_7244f1")
                  : detail.state === "loading"
                    ? t("ui.spaces.chat.ChatModelPicker.lecture_du_profil_6723f1")
                    : t("ui.spaces.chat.ChatModelPicker.details_du_profil_indisponib_d8f56c")}
              </p>
            ) : null}
            {probeStatus ? (
              <p
                role="alert"
                className="chat-muted"
                data-testid="chat-model-picker-alert-item-l1809"
              >
                {probeStatus}
              </p>
            ) : null}
            <CommandFeedbackBox
              state={command.state}
              testId="chat-probe-feedback"
              onInspectReceipt={() => void command.inspectReceipt()}
              onRetryPreserved={() => void command.retryPreserved()}
            />
            <UiDisclosure
              className="chat-technical"
              open={optionsExpanded}
              onToggle={(event) => {
                setOptionsExpanded(event.currentTarget.open);
              }}
            >
              <UiDisclosureSummary data-testid="chat-model-picker-disclosure-options-de-reponse">
                {t("ui.spaces.chat.ChatModelPicker.options_de_reponse_32a021")}
              </UiDisclosureSummary>
              <label className="chat-probe-mandate">
                {t("ui.spaces.chat.ChatModelPicker.longueur_maximale_de_reponse_0c800a")}{" "}
                <input
                  ref={outputLimitInputRef}
                  type="number"
                  className="control-input"
                  min={1}
                  max={4096}
                  step={1}
                  value={outputLimit}
                  disabled={writeLocked}
                  aria-invalid={!validOutputLimit || undefined}
                  onChange={(event) => {
                    setOutputLimit(event.currentTarget.value);
                  }}
                  data-testid="chat-model-picker-input-longueur-maximale-de-reponse"
                />
              </label>
              <p>{t("ui.spaces.chat.ChatModelPicker.entre_1_et_4_096_jetons_le_s_7beae8")}</p>
              {!validOutputLimit ? (
                <p role="alert" data-testid="chat-model-picker-alert-choisissez-une-valeur-entier">
                  {t("ui.spaces.chat.ChatModelPicker.choisissez_une_valeur_entier_9d3c22")}
                </p>
              ) : null}
            </UiDisclosure>
            <div className="chat-inline">
              {canCreateLocalProfile ? (
                <Button
                  className="chat-text-button"
                  isDisabled={writeLocked}
                  onPress={() => {
                    setOpen(false);
                    setConfiguring(true);
                  }}
                  data-testid="chat-model-picker-btn-ajouter-un-modele-local"
                >
                  {t("ui.spaces.chat.ChatModelPicker.ajouter_un_modele_local_104349")}{" "}
                </Button>
              ) : null}
              <Button
                className="chat-text-button"
                onPress={() => {
                  setOpen(false);
                  onConfigureModel();
                }}
                data-testid="chat-model-picker-btn-ouvrir-les-parametres"
              >
                {t("ui.spaces.chat.ChatModelPicker.ouvrir_les_parametres_57d49e")}{" "}
              </Button>
              {unavailable || directPreferredError || cursor.personal || cursor.project ? (
                <Button
                  className="chat-text-button"
                  onPress={refresh}
                  data-testid="chat-model-picker-btn-relire-les-profils"
                >
                  {t("ui.components.ProviderProfilesPanel.relire_les_profils_3671a8")}{" "}
                </Button>
              ) : null}
              {nextProject ? (
                <Button
                  className="chat-text-button"
                  onPress={() => {
                    setCursor({ ...cursor, project: nextProject });
                  }}
                  data-testid="chat-model-picker-btn-autres-profils-du-projet"
                >
                  {t("ui.spaces.chat.ChatModelPicker.autres_profils_du_projet_e6c1e8")}{" "}
                </Button>
              ) : null}
              {nextPersonal ? (
                <Button
                  className="chat-text-button"
                  onPress={() => {
                    setCursor({ ...cursor, personal: nextPersonal });
                  }}
                  data-testid="chat-model-picker-btn-autres-profils-personnels"
                >
                  {t("ui.spaces.chat.ChatModelPicker.autres_profils_personnels_daa41f")}{" "}
                </Button>
              ) : null}
            </div>
          </Dialog>
        </Popover>
      </DialogTrigger>
      {choices.length === 0 && !loading && canCreateLocalProfile ? (
        <Button
          className="chat-text-button"
          isDisabled={writeLocked}
          onPress={() => {
            setConfiguring(true);
          }}
          data-testid="chat-model-picker-btn-ajouter-un-modele-local-2"
        >
          {t("ui.spaces.chat.ChatModelPicker.ajouter_un_modele_local_104349")}{" "}
        </Button>
      ) : null}
      {configuring && canCreateLocalProfile ? (
        <ModalOverlay className="chat-overlay" isOpen isDismissable onOpenChange={setConfiguring}>
          <Modal className="chat-dialog-shell">
            <Dialog className="chat-dialog" data-testid="chat-model-picker-dialog-item-l1916">
              <Heading slot="title">
                {t("ui.spaces.chat.ChatModelPicker.ajouter_un_modele_local_104349")}
              </Heading>
              <LocalProviderProfileForm
                transport={transport}
                scope={projectId}
                onSaved={() => {
                  refresh();
                  setConfiguring(false);
                }}
              />
              <div className="chat-inline">
                <Button
                  className="control-button"
                  onPress={onConfigureModel}
                  data-testid="chat-model-picker-btn-ouvrir-les-parametres-2"
                >
                  {t("ui.spaces.chat.ChatModelPicker.ouvrir_les_parametres_57d49e")}{" "}
                </Button>
                <Button
                  className="chat-text-button"
                  onPress={() => {
                    setConfiguring(false);
                  }}
                  data-testid="chat-model-picker-btn-close"
                >
                  {t("shell.close")}{" "}
                </Button>
              </div>
            </Dialog>
          </Modal>
        </ModalOverlay>
      ) : null}
    </div>
  );
}

function inventoryMandates(value: unknown) {
  const fields = record(value);
  return transportProbeMandates(
    { ...fields, provider_probe_mandates: fields.provider_probe_mandates ?? [] },
    "inventory",
  );
}
