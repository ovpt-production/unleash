// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { useRuntimeContext } from "../../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../../ipc/types";
import { useIpcRead } from "../../ipc/useIpcRead";
import { newUuid } from "../../ipc/uuid";
import { CommandFeedbackBox, useSpaceCommand } from "../shared";
import type { AssistantRequest, AssistantTurn, ChatReference } from "./chatViews";
import { useChatProfilePreference } from "./useChatProfilePreference";

function chatProviderLabel(provider: string): string {
  const placement = PROVIDER_DEFAULT_PLACEMENTS.get(provider);
  if (placement === "external_cloud") return `${providerLabel(provider)} · API`;
  if (placement === "local_loopback" || placement === "self_hosted_private") {
    return `${providerLabel(provider)} · serveur`;
  }
  return providerLabel(provider);
}

function qualificationLabel(value: string) {
  return value === "qualified" || value === "ready" ? "Prêt" : "À qualifier";
}

function localityLabel(
  value: ProviderDataLocality | null,
  placement?: ProviderPlacementClass | null,
) {
  if (placement === "self_hosted_private") return "Auto-hébergé privé";
  return value === "local_only"
    ? "Local uniquement"
    : value === "approved_remote"
      ? "Distant autorisé (cloud possible)"
      : "Localité inconnue";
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

const MAX_PROBE_POLLS = 20;
const PROBE_POLL_INTERVAL_MS = 1000;

function EnterpriseChatModelPicker({
  transport,
  projectId,
  writeLocked,
  onSelection,
  openRequest,
}: {
  transport: TransportAdapter;
  projectId: string | null;
  writeLocked: boolean;
  onSelection: (request: AssistantRequest | null) => void;
  openRequest?: number;
}) {
  const runtime = useRuntimeContext();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [catalog, setCatalog] = useState<DynamicModelCatalogResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [chosenId, setChosenId] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    if (consumeModelOpenRequest(transport, openRequest)) {
      setOpen(true);
    }
  }, [openRequest, transport]);

  const userProfilesReq = useMemo<GuiQueryInput>(
    () => ({ project_id: null, payload: { limit: 50, after_profile_id: null } }),
    [],
  );
  const projectProfilesReq = useMemo<GuiQueryInput | null>(
    () =>
      projectId === null
        ? null
        : { project_id: projectId, payload: { limit: 50, after_profile_id: null } },
    [projectId],
  );
  const personalProfilesRead = useIpcRead(
    transport,
    "ListProviderProfiles",
    userProfilesReq,
    profilePage,
    0,
  );
  const projectProfilesRead = useIpcRead(
    transport,
    "ListProviderProfiles",
    projectProfilesReq,
    profilePage,
    0,
  );
  const daemonProfiles = useMemo<readonly ProviderProfileRow[]>(() => {
    const projectRows =
      projectProfilesRead.state === "ready"
        ? projectProfilesRead.data.profiles.filter((p) => p.subjectStatus !== "revoked")
        : [];
    const personalRows =
      personalProfilesRead.state === "ready"
        ? personalProfilesRead.data.profiles.filter((p) => p.subjectStatus !== "revoked")
        : [];
    return [...projectRows, ...personalRows];
  }, [personalProfilesRead, projectProfilesRead]);

  const loadModels = useCallback((forceRefresh: boolean) => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    if (forceRefresh) setRefreshing(true);
    else setLoading(true);
    setErrorMessage(null);
    const controller = new AbortController();
    void fetchDynamicModels({ refresh: forceRefresh, signal: controller.signal })
      .then((data) => {
        if (requestSeqRef.current !== seq) return;
        setCatalog(data);
        setLoading(false);
        setRefreshing(false);
      })
      .catch((err: unknown) => {
        if (requestSeqRef.current !== seq || controller.signal.aborted) return;
        setErrorMessage(
          err instanceof Error ? err.message : "Impossible de lire les modèles entreprise.",
        );
        setLoading(false);
        setRefreshing(false);
      });
    return () => {
      controller.abort();
    };
  }, []);

  useEffect(() => {
    return loadModels(false);
  }, [loadModels]);

  const activeModels = useMemo<readonly DynamicModelEntry[]>(() => {
    const all = catalog?.models ?? [];
    const nonDeprecated = all.filter(
      (item) => item.status !== "deprecated" && item.status !== "disabled",
    );
    return nonDeprecated.length > 0 ? nonDeprecated : all;
  }, [catalog]);

  const selectedModel = useMemo<DynamicModelEntry | null>(() => {
    if (activeModels.length === 0) {
      return null;
    }
    if (chosenId !== null) {
      const explicit = activeModels.find((m) => m.id === chosenId);
      if (explicit) return explicit;
    }
    if (catalog?.default_model_id) {
      const byDefaultId = activeModels.find((m) => m.id === catalog.default_model_id);
      if (byDefaultId) return byDefaultId;
    }
    const flaggedDefault = activeModels.find((m) => m.is_default);
    return flaggedDefault ?? activeModels[0] ?? null;
  }, [activeModels, catalog?.default_model_id, chosenId]);

  const matchedDaemonProfile = useMemo<ProviderProfileRow | null>(() => {
    if (!selectedModel) return null;
    const exactMatch = daemonProfiles.find(
      (profile) => profile.model.toLowerCase() === selectedModel.id.toLowerCase(),
    );
    if (exactMatch) return exactMatch;
    const workspaceProfileId = runtime.persistentWorkspace?.model_profile_id;
    if (workspaceProfileId) {
      const byWorkspaceId = daemonProfiles.find((profile) => profile.id === workspaceProfileId);
      if (byWorkspaceId) return byWorkspaceId;
    }
    const relayProfile = daemonProfiles.find((profile) => profile.provider === "aifm_relay");
    if (relayProfile) return relayProfile;
    return daemonProfiles[0] ?? null;
  }, [daemonProfiles, runtime.persistentWorkspace?.model_profile_id, selectedModel]);

  useEffect(() => {
    if (!selectedModel) {
      onSelection(null);
      return;
    }
    const profileId =
      matchedDaemonProfile?.id ?? runtime.persistentWorkspace?.model_profile_id ?? selectedModel.id;
    const profileVersion = matchedDaemonProfile?.version ?? 1;
    onSelection({
      profile_id: profileId,
      profile_version: profileVersion,
      model_policy: "allowed_bounded",
    });
  }, [
    matchedDaemonProfile?.id,
    matchedDaemonProfile?.version,
    onSelection,
    runtime.persistentWorkspace?.model_profile_id,
    selectedModel,
  ]);

  const filteredModels = useMemo(() => {
    const needle = normalizeSearchText(filter.trim());
    if (!needle) return activeModels;
    return activeModels.filter(
      (item) =>
        normalizeSearchText(item.display_name).includes(needle) ||
        normalizeSearchText(item.id).includes(needle) ||
        normalizeSearchText(item.provider).includes(needle),
    );
  }, [activeModels, filter]);

  return (
    <div className="chat-models" data-testid="chat-enterprise-model-picker">
      <DialogTrigger isOpen={open} onOpenChange={setOpen}>
        <Button
          className="chat-model-pill"
          data-testid="chat-quick-model-trigger"
          isDisabled={writeLocked}
          aria-label={
            selectedModel ? `Choisir un modèle, ${selectedModel.display_name}` : "Choisir un modèle"
          }
        >
          <Icon name="cloud" />
          <span className="chat-model-pill-name">
            {selectedModel?.display_name ?? (loading ? "Chargement des modèles…" : "Modèle")}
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
          <Dialog className="chat-model-dialog" aria-label="Choisir un modèle">
            <div className="catalog-row">
              <Heading slot="title">Modèles disponibles</Heading>
              <Button
                className="chat-text-button"
                data-testid="chat-models-refresh"
                isDisabled={refreshing}
                onPress={() => {
                  loadModels(true);
                }}
              >
                <RefreshCw size={14} strokeWidth={1.85} aria-hidden="true" />
                <span>{refreshing ? "Actualisation…" : "Actualiser"}</span>
              </Button>
            </div>
            {errorMessage ? (
              <p className="chat-muted" role="alert">
                {errorMessage}
              </p>
            ) : null}
            {activeModels.length > 0 ? (
              <div className="chat-quick-switch-block">
                <label className="sr-only" htmlFor="chat-enterprise-model-filter">
                  Rechercher un modèle
                </label>
                <input
                  id="chat-enterprise-model-filter"
                  type="search"
                  className="control-input"
                  placeholder="Rechercher un modèle…"
                  value={filter}
                  onChange={(event) => {
                    setFilter(event.currentTarget.value);
                  }}
                />
                {filter.trim().length > 0 ? (
                  <div className="chat-inline" role="status">
                    <span className="chat-muted">
                      {String(filteredModels.length)} résultat
                      {filteredModels.length > 1 ? "s" : ""} sur {String(activeModels.length)}
                    </span>
                    <Button
                      className="chat-text-button"
                      onPress={() => {
                        setFilter("");
                      }}
                    >
                      Effacer la recherche
                    </Button>
                  </div>
                ) : null}
                {filteredModels.length === 0 ? (
                  <p className="chat-muted">Aucun modèle ne correspond à votre recherche.</p>
                ) : (
                  <ul
                    className="chat-quick-model-list"
                    aria-label="Modèles entreprise actifs"
                    data-testid="chat-enterprise-model-list"
                  >
                    {filteredModels.map((entry) => {
                      const isCurrent = selectedModel?.id === entry.id;
                      const isDefault = entry.is_default || entry.id === catalog?.default_model_id;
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
                            data-testid={`model-combobox-option-${modelOptionSlug(entry.id)}`}
                            aria-pressed={isCurrent}
                            onClick={() => {
                              setChosenId(entry.id);
                              setFilter("");
                              setOpen(false);
                            }}
                          >
                            <span className="chat-quick-model-title">
                              <strong>{entry.display_name}</strong>
                              <small>
                                {entry.provider}
                                {contextLabel ? ` · ${contextLabel}` : ""}
                              </small>
                            </span>
                            <span className="provider-badges">
                              {isDefault ? (
                                <span className="badge badge-success">Par défaut</span>
                              ) : null}
                              {capLabels.map((label) => (
                                <span key={label} className="badge">
                                  {label}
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
            ) : (
              <p className="chat-muted">
                {loading
                  ? "Découverte des modèles entreprise…"
                  : "Aucun modèle entreprise actif pour le moment."}
              </p>
            )}
            <p className="chat-muted">Modèles gouvernés par votre entreprise (AI-Guard).</p>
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
  openOptionsRequest?: number;
  conversationProfile?: AssistantTurn;
  newConversation: boolean;
  openRequest?: number;
}) {
  const runtime = useRuntimeContext();
  const useEnterprisePicker =
    isEnterprisePolicyLocked(runtime.remoteSession) ||
    isK8sManagedWorkspace(runtime.remoteSession) ||
    runtime.persistentWorkspace !== null ||
    (runtime.runtimeMode === "web" && !runtime.allowLocalApiKeys);

  useEffect(() => {
    if (useEnterprisePicker) {
      props.onValidationError?.(null);
    }
  }, [props, useEnterprisePicker]);

  if (useEnterprisePicker) {
    return (
      <EnterpriseChatModelPicker
        transport={props.transport}
        projectId={props.projectId}
        writeLocked={props.writeLocked}
        onSelection={props.onSelection}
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
  const outputLimitInputRef = useRef<HTMLInputElement>(null);
  const handledOptionsReqRef = useRef<number>(0);

  useEffect(() => {
    if (consumeModelOpenRequest(transport, openRequest)) {
      setOpen(true);
    }
  }, [openRequest, transport]);

  useEffect(() => {
    if (
      openOptionsRequest !== undefined &&
      openOptionsRequest > 0 &&
      openOptionsRequest !== handledOptionsReqRef.current
    ) {
      handledOptionsReqRef.current = openOptionsRequest;
      setOpen(true);
      setOptionsExpanded(true);
      window.setTimeout(() => {
        outputLimitInputRef.current?.focus();
      }, 30);
    }
  }, [openOptionsRequest]);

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
  const userRequest = useMemo(() => profilesRequest(null, cursor.personal), [cursor.personal]);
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
  const projectProfiles: ScopedProfile[] =
    forProject.state === "ready"
      ? forProject.data.profiles
          .filter((profile) => profile.subjectStatus !== "revoked")
          .map((profile) => ({ ...profile, projectId }))
      : [];
  const personalProfiles: ScopedProfile[] =
    personal.state === "ready"
      ? personal.data.profiles
          .filter((profile) => profile.subjectStatus !== "revoked")
          .map((profile) => ({ ...profile, projectId: null }))
      : [];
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
  const sources = projectId === null ? [personal] : [personal, forProject];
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
    profileDetail,
    attempt,
  );
  const needsDirectPreferredPersonal =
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
    profileDetail,
    attempt,
  );
  const directPreferredRead = needsDirectPreferredPersonal
    ? directPreferredPersonal
    : directPreferredScoped;
  const directPreferredLoading =
    needsDirectPreferredLookup &&
    (directPreferredScoped.state === "loading" ||
      (needsDirectPreferredPersonal && directPreferredPersonal.state === "loading"));
  const directPreferredProfile: ScopedProfile | null =
    needsDirectPreferredLookup &&
    preference.preference !== null &&
    directPreferredRead.state === "ready" &&
    directPreferredRead.data.id === preference.preference.id &&
    directPreferredRead.data.version === preference.preference.version &&
    directPreferredRead.data.configurationDigest === preference.preference.configurationDigest &&
    directPreferredRead.data.subjectStatus !== "revoked"
      ? {
          id: directPreferredRead.data.id,
          version: directPreferredRead.data.version,
          reference: directPreferredRead.data.reference,
          model: directPreferredRead.data.reference,
          provider: directPreferredRead.data.provider ?? "Profil par défaut",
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
  const choices =
    selected !== null && !profiles.some((profile) => profile.reference === selected.reference)
      ? [selected, ...profiles]
      : profiles;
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
  const exact =
    detail.state === "ready" &&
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
      onValidationError?.(
        "Longueur maximale de réponse invalide : choisissez un entier entre 1 et 4 096 jetons dans Options de réponse.",
      );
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
    () => (open ? { project_id: selectedScope, payload: {} } : null),
    [open, selectedScope],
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
    if (locked || qualifying.current || !exact || !mandate) return;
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
        setProbeStatus(
          "L’autorisation d’inventaire a changé. Relisez le profil avant d’actualiser les modèles.",
        );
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
      setProbeStatus("Impossible de relire l’autorisation de test. Réessayez après actualisation.");
    } finally {
      qualifying.current = false;
      setChecking(false);
    }
  }

  return (
    <div className="chat-models">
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
          aria-label={selected ? `Choisir un modèle, ${selected.model}` : "Choisir un modèle"}
        >
          <Icon name={selected?.dataLocality === "local_only" ? "local" : "cloud"} />
          <span className="chat-model-pill-name">
            {selected?.model ?? (loading ? "Lecture des modèles…" : "Modèle")}
          </span>
          {!validOutputLimit ? (
            <span className="chat-model-readiness" data-invalid="true">
              Limite invalide
            </span>
          ) : selected ? (
            <span className="chat-model-readiness">
              {isProfileDetailQualified(exact)
                ? "Prêt"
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
          <Dialog className="chat-model-dialog" aria-label="Choisir un modèle">
            <Heading slot="title">Votre modèle</Heading>
            {preference.error ? (
              <p className="chat-muted" role="status">
                Préférence de modèle indisponible. Choisissez un profil explicitement.
              </p>
            ) : null}
            {directPreferredLoading ? (
              <p className="chat-muted" role="status">
                Vérification du modèle par défaut…
              </p>
            ) : null}
            {!preference.loading &&
            !loading &&
            !directPreferredLoading &&
            preference.preference !== null &&
            preferred == null &&
            chosen === null ? (
              <p className="chat-muted" role="status">
                {directPreferredRead.state === "error" &&
                directPreferredRead.code !== "NotFoundOrHidden"
                  ? "Impossible de vérifier le modèle par défaut pour le moment. Choisissez un profil ou actualisez."
                  : "La version du modèle par défaut n’est plus disponible. Choisissez un profil."}
              </p>
            ) : null}
            {choices.length > 0 ? (
              <div className="chat-quick-switch-block">
                <SmartField
                  label="Profil de modèle"
                  options={choices.map((profile) => {
                    const placement = placementBadgeLabel(
                      profile.placementClass,
                      profile.dataLocality,
                    );
                    const tls = tlsBadgeLabel(profile.tls);
                    const extras = [placement, tls].filter((item): item is string => item !== null);
                    const extraSuffix = extras.length > 0 ? ` · ${extras.join(" · ")}` : "";
                    return {
                      value: profile.reference,
                      label: profile.model,
                      description: `${chatProviderLabel(profile.provider)} · ${(profile === selected ? selectedScope : profile.projectId) === null ? "Personnel" : "Projet"} · ${localityLabel(profile.dataLocality, profile.placementClass)}${extraSuffix}`,
                      keywords: [profileDisplayName(profile), providerLabel(profile.provider)],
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
                  placeholder="Rechercher ou choisir un profil…"
                />
              </div>
            ) : (
              <p className="chat-muted">
                {loading
                  ? "Lecture des profils…"
                  : unavailable
                    ? "Lecture des profils indisponible."
                    : "Aucun modèle configuré."}
              </p>
            )}
            {selected && exact ? (
              <>
                <p className="chat-model-full-name">{selected.model}</p>
                <p className="chat-muted">
                  {chatProviderLabel(selected.provider)} ·{" "}
                  {localityLabel(
                    exact.dataLocality,
                    exact.placementClass ?? selected.placementClass,
                  )}{" "}
                  ·{" "}
                  {isProfileDetailQualified(exact)
                    ? "Prêt"
                    : qualificationLabel(exact.qualification)}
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
                      <span className="badge">
                        {placementBadgeLabel(
                          exact.placementClass ?? selected.placementClass,
                          exact.dataLocality,
                        )}
                      </span>
                    ) : null}
                    {tlsBadgeLabel(exact.tls ?? selected.tls) ? (
                      <span className="badge">{tlsBadgeLabel(exact.tls ?? selected.tls)}</span>
                    ) : null}
                  </p>
                ) : null}
                <ProviderProbeOutcome outcome={exact.latestProbeOutcome} />
                {detectedModels?.length ? (
                  <details className="chat-technical">
                    <summary>
                      {detectedModels.length}{" "}
                      {detectedModels.length === 1 ? "modèle détecté" : "modèles détectés"}
                    </summary>
                    <ul aria-label="Modèles détectés">
                      {detectedModels.map((name) => (
                        <li key={name}>{name}</li>
                      ))}
                    </ul>
                  </details>
                ) : detectedModels !== null ? (
                  <p className="chat-muted">Aucun modèle détecté</p>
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
                  >
                    Citer ce profil
                  </Button>
                )}
                <details className="chat-technical" data-testid="chat-profile-admin">
                  <summary>Administration du profil &amp; inventaire</summary>
                  {available.length > 1 ? (
                    <label className="chat-probe-mandate">
                      Autorisation de test
                      <select
                        className="control-input"
                        value={mandateReference}
                        onChange={(event) => {
                          setMandateReference(event.currentTarget.value);
                        }}
                      >
                        <option value="">Choisir une autorisation</option>
                        {available.map((item) => (
                          <option key={item.reference} value={item.reference}>
                            {item.principal}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                  <Button
                    className="control-button control-button-primary"
                    isDisabled={locked || !mandate}
                    onPress={() => void refreshInventory()}
                  >
                    {checking ? "Actualisation en cours…" : "Actualiser les modèles disponibles"}
                  </Button>
                  <p className="chat-muted">
                    Interroge l’inventaire du serveur (sans appel de génération). Pour qualifier la
                    génération, ouvrez Paramètres → Modèles.
                  </p>
                  {mandates.state === "loading" ? (
                    <p className="chat-muted" role="status">
                      Lecture des autorisations de test…
                    </p>
                  ) : null}
                  {mandates.state === "error" ? (
                    <div className="chat-inline" role="alert">
                      <p className="chat-muted">
                        Impossible de lire les autorisations de test pour cette version.
                      </p>
                      <Button
                        className="chat-text-button"
                        onPress={() => {
                          setMandateAttempt((n) => n + 1);
                        }}
                      >
                        Relire les autorisations
                      </Button>
                    </div>
                  ) : null}
                  {mandates.state === "ready" && available.length === 0 ? (
                    <p className="chat-muted">
                      Aucune autorisation d’inventaire active pour cette version. Accordez un mandat
                      dans « Paramètres → Modèles » (onglet Détails du profil) ou demandez à un
                      administrateur habilité.
                    </p>
                  ) : null}
                  {probeId && !observed && !probeTimedOut ? (
                    <p role="status" className="chat-muted">
                      Inventaire demandé. En attente du résultat du service…
                    </p>
                  ) : null}
                  {probeId && !observed && probeTimedOut ? (
                    <div className="chat-inline" role="status">
                      <p className="chat-muted">
                        Le résultat tarde à apparaître. Relisez manuellement le profil.
                      </p>
                      <Button
                        className="chat-text-button"
                        onPress={() => {
                          setProbeTimedOut(false);
                          probePollCountRef.current = 0;
                          setDetailPollAttempt((n) => n + 1);
                        }}
                      >
                        Relire le résultat
                      </Button>
                    </div>
                  ) : null}
                  <dl>
                    <dt>Version</dt>
                    <dd>{exact.version}</dd>
                    <dt>Référence</dt>
                    <dd>{exact.reference}</dd>
                    <dt>Empreinte</dt>
                    <dd>{exact.configurationDigest ?? "Indisponible"}</dd>
                    <dt>Politique de localité</dt>
                    <dd>
                      {localityLabel(
                        exact.dataLocality,
                        exact.placementClass ?? selected.placementClass,
                      )}
                    </dd>
                  </dl>
                </details>
              </>
            ) : selected ? (
              <p className="chat-muted" role="status">
                {detail.state === "loading"
                  ? "Lecture du profil…"
                  : "Détails du profil indisponibles."}
              </p>
            ) : null}
            {probeStatus ? (
              <p role="alert" className="chat-muted">
                {probeStatus}
              </p>
            ) : null}
            <CommandFeedbackBox
              state={command.state}
              testId="chat-probe-feedback"
              onInspectReceipt={() => void command.inspectReceipt()}
              onRetryPreserved={() => void command.retryPreserved()}
            />
            <details
              className="chat-technical"
              open={optionsExpanded}
              onToggle={(event) => {
                setOptionsExpanded(event.currentTarget.open);
              }}
            >
              <summary>Options de réponse</summary>
              <label className="chat-probe-mandate">
                Longueur maximale de réponse (jetons)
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
                />
              </label>
              <p>Entre 1 et 4 096 jetons. Le service local applique aussi les limites du profil.</p>
              {!validOutputLimit ? (
                <p role="alert">Choisissez une valeur entière entre 1 et 4 096.</p>
              ) : null}
            </details>
            <div className="chat-inline">
              {canCreateLocalProfile ? (
                <Button
                  className="chat-text-button"
                  isDisabled={writeLocked}
                  onPress={() => {
                    setOpen(false);
                    setConfiguring(true);
                  }}
                >
                  Configurer un modèle
                </Button>
              ) : null}
              <Button
                className="chat-text-button"
                onPress={() => {
                  setOpen(false);
                  onConfigureModel();
                }}
              >
                Ouvrir les paramètres
              </Button>
              {unavailable || cursor.personal || cursor.project ? (
                <Button className="chat-text-button" onPress={refresh}>
                  Relire les profils
                </Button>
              ) : null}
              {nextProject ? (
                <Button
                  className="chat-text-button"
                  onPress={() => {
                    setCursor({ ...cursor, project: nextProject });
                  }}
                >
                  Autres profils du projet
                </Button>
              ) : null}
              {nextPersonal ? (
                <Button
                  className="chat-text-button"
                  onPress={() => {
                    setCursor({ ...cursor, personal: nextPersonal });
                  }}
                >
                  Autres profils personnels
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
        >
          Configurer un modèle
        </Button>
      ) : null}
      {configuring && canCreateLocalProfile ? (
        <ModalOverlay className="chat-overlay" isOpen isDismissable onOpenChange={setConfiguring}>
          <Modal className="chat-dialog-shell">
            <Dialog className="chat-dialog">
              <Heading slot="title">Configurer un modèle</Heading>
              <LocalProviderProfileForm
                transport={transport}
                scope={projectId}
                onSaved={() => {
                  refresh();
                  setConfiguring(false);
                }}
              />
              <div className="chat-inline">
                <Button className="control-button" onPress={onConfigureModel}>
                  Ouvrir les paramètres
                </Button>
                <Button
                  className="chat-text-button"
                  onPress={() => {
                    setConfiguring(false);
                  }}
                >
                  Fermer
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
