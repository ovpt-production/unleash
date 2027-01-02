// SPDX-License-Identifier: Apache-2.0

import { useMemo, useState } from "react";
import { Button } from "react-aria-components";
import { SmartField, type SmartFieldOption } from "../components/SmartField";
import { isEnterprisePolicyLocked, resolveAiGuardProvidersUrl } from "../ipc/enterpriseCatalog";
import { useRuntimeContext } from "../ipc/runtimeContext";
import { newUuid } from "../ipc/uuid";
import { CatalogDetails, CatalogMeta } from "./catalogPresentation";
import { isValidUuid, type SecretRefRow, type useSpaceCommand } from "./shared";
import { t, useI18n, createLocalizedMap } from "../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../components/ui/UiDisclosure";

export const PROVIDER_DISPLAY: Readonly<Record<string, string>> = {
  google_drive: "Google Drive",
  onedrive: "OneDrive",
  notion: "Notion",
};

export const CONNECTOR_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  ...PROVIDER_DISPLAY,
  mcp: "Serveur MCP",
};

const CONNECTOR_PROVIDER_LABEL_MAP: ReadonlyMap<string, string> = new Map(
  Object.entries(CONNECTOR_PROVIDER_LABELS),
);

export function connectorProviderLabel(provider: string): string {
  return (
    CONNECTOR_PROVIDER_LABEL_MAP.get(provider) ??
    t("ui.spaces.ConnectorSetup.compte_documentaire_3be53b")
  );
}

export function connectorAccountAlias(
  account: Pick<
    ConnectorAccount,
    "id" | "provider" | "profileRef" | "principalSubjectId" | "tenantOrWorkspaceId"
  >,
  accounts: readonly Pick<ConnectorAccount, "id" | "provider">[],
): string | null {
  const sameProviderCount = accounts.filter((item) => item.provider === account.provider).length;
  const named =
    account.tenantOrWorkspaceId?.trim() ||
    account.principalSubjectId?.trim() ||
    account.profileRef?.trim() ||
    null;
  if (named) {
    return sameProviderCount > 1 ? `${named} (#${account.id.slice(0, 8)})` : named;
  }
  if (sameProviderCount > 1) {
    return `compte #${account.id.slice(0, 8)}`;
  }
  return null;
}

export function connectorAccountDisplayName(
  account: Pick<
    ConnectorAccount,
    "id" | "provider" | "profileRef" | "principalSubjectId" | "tenantOrWorkspaceId"
  >,
  accounts: readonly Pick<ConnectorAccount, "id" | "provider">[],
): string {
  const base = connectorProviderLabel(account.provider);
  const alias = connectorAccountAlias(account, accounts);
  return alias ? `${base} · ${alias}` : base;
}

const providers = Object.entries(PROVIDER_DISPLAY).map(([value, label]) => ({ value, label }));
const authModes = [
  {
    value: "secret_ref",
    get label() {
      return t("ui.spaces.ConnectorSetup.reference_de_secret_enregist_6c6aa3");
    },
  },
  { value: "oauth_pkce", label: "Autoriser dans le navigateur" },
];
const profiles = [
  {
    value: "ovpt_official",
    get label() {
      return t("ui.spaces.ConnectorSetup.profil_unleash_e25118");
    },
  },
  {
    value: "bring_your_own",
    get label() {
      return t("ui.spaces.ConnectorSetup.profil_personnalise_3b1529");
    },
  },
];
export const scopeLabels: Readonly<Record<string, string>> = {
  get "read:metadata"() {
    return t("ui.spaces.ConnectorSetup.lire_les_metadonnees_caa9a7");
  },
  get "read:content"() {
    return t("ui.spaces.ConnectorSetup.lire_le_contenu_615eb2");
  },
  get read_content() {
    return t("ui.spaces.ConnectorSetup.lire_le_contenu_615eb2");
  },
  get "read:catalog"() {
    return t("ui.spaces.ConnectorSetup.lire_le_catalogue_8f594f");
  },
  get "read:finops"() {
    return t("ui.spaces.ConnectorSetup.lire_les_metriques_finops_3cc53b");
  },
  get "write:content"() {
    return t("ui.spaces.ConnectorSetup.modifier_les_documents_5c0b62");
  },
  get "https://www.googleapis.com/auth/drive.readonly"() {
    return t("ui.spaces.ConnectorSetup.lire_les_fichiers_drive_b163b8");
  },
  get "drive.readonly"() {
    return t("ui.spaces.ConnectorSetup.lire_les_fichiers_drive_b163b8");
  },
  get "https://www.googleapis.com/auth/drive.metadata.readonly"() {
    return t("ui.spaces.ConnectorSetup.lire_les_metadonnees_drive_c42520");
  },
  get "https://www.googleapis.com/auth/drive.file"() {
    return t("ui.spaces.ConnectorSetup.gerer_les_fichiers_choisis_375cec");
  },
  get "Files.Read"() {
    return t("ui.spaces.ConnectorSetup.lire_les_fichiers_de562e");
  },
  get "Files.Read.All"() {
    return t("ui.spaces.ConnectorSetup.lire_les_fichiers_accessible_137dcc");
  },
  get "Files.ReadWrite"() {
    return t("ui.spaces.ConnectorSetup.lire_et_modifier_les_fichier_9dd277");
  },
  get "Files.ReadWrite.All"() {
    return t("ui.spaces.ConnectorSetup.lire_et_modifier_les_fichier_ef7dc8");
  },
  offline_access: "Maintenir la connexion",
  get openid() {
    return t("ui.spaces.ConnectorSetup.verifier_l_identite_du_compt_45186c");
  },
  get profile() {
    return t("ui.spaces.ConnectorSetup.lire_le_profil_du_compte_0626e2");
  },
};

const SCOPE_LABELS_MAP: ReadonlyMap<string, string> = new Map(Object.entries(scopeLabels));

const scopeSuggestions: ReadonlyMap<string, readonly string[]> = new Map([
  ["google_drive", ["openid", "https://www.googleapis.com/auth/drive.readonly"]],
  ["onedrive", ["openid", "offline_access", "Files.Read", "Files.Read.All"]],
  ["notion", ["read_content"]],
]);

const refScopeLabels: ReadonlyMap<string, string> = createLocalizedMap([
  ["global", "ui.spaces.ConnectorSetup.portee_globale_1cc0c1"],
  ["project", "ui.spaces.ConnectorSetup.portee_projet_327467"],
  ["user", "ui.spaces.ConnectorSetup.portee_utilisateur_f0448c"],
]);

const EMPTY_COMPATIBLE_REFS: readonly SecretRefRow[] = [];
const EMPTY_REF_OPTIONS: readonly SmartFieldOption[] = [];

function isNotionCompatibleRef(
  ref: SecretRefRow,
  accountsById: ReadonlyMap<string, ConnectorAccount>,
): boolean {
  const account = ref.targetId ? accountsById.get(ref.targetId) : undefined;
  return (
    ref.status === "active" &&
    ref.namespace === "connectors" &&
    ref.purpose === "connector_auth" &&
    ref.targetKind === "connector" &&
    (!account || account.provider === "notion")
  );
}

export type ConnectorAccount = {
  readonly id: string;
  readonly provider: string;
  readonly status: string;
  readonly clientProfile: string;
  readonly profileRef: string | null;
  readonly secretRefId: string | null;
  readonly consentedScopes: readonly string[];
  readonly revision: number;
  readonly principalSubjectId?: string | null;
  readonly tenantOrWorkspaceId?: string | null;
};

export function ConnectorSetup({
  accounts,
  selectedAccount,
  refs,
  refsState = "ready",
  onRetryRefs,
  command,
}: {
  accounts: readonly ConnectorAccount[];
  selectedAccount: ConnectorAccount | null;
  refs: readonly SecretRefRow[];
  refsState?: "loading" | "ready" | "error";
  onRetryRefs?: () => void;
  command: ReturnType<typeof useSpaceCommand>;
}) {
  const { t } = useI18n();
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const enterpriseLocked =
    isEnterprisePolicyLocked(runtime.remoteSession) || !runtime.allowLocalApiKeys;
  const aiGuardProvidersUrl = resolveAiGuardProvidersUrl(runtime.remoteSession);
  const canImportNativeSecrets = runtime.hasNativeSecretChannel && !enterpriseLocked;
  const remoteOauthAllowed =
    runtime.runtimeMode !== "web" || runtime.remoteSession?.capabilities.remote_oauth !== false;

  const [provider, setProvider] = useState("google_drive");
  const [notionAuthMode, setNotionAuthMode] = useState("secret_ref");
  const [profile, setProfile] = useState("ovpt_official");
  const [customProfile, setCustomProfile] = useState("");
  const [selectedRef, setSelectedRef] = useState("");
  const [scopes, setScopes] = useState<readonly string[]>([]);
  const [lastScope, setLastScope] = useState("");
  const [customScopes, setCustomScopes] = useState("");
  // AUI-4260 : indexer les comptes une fois par catalogue et mémoriser les listes dépendantes.
  const accountsById = useMemo(() => {
    const map = new Map<string, ConnectorAccount>();
    for (const account of accounts) {
      map.set(account.id, account);
    }
    return map;
  }, [accounts]);

  const providerAccounts = useMemo(
    () => accounts.filter((account) => account.provider === provider),
    [accounts, provider],
  );
  const knownScopes = useMemo(
    () => [
      ...new Set([
        ...(scopeSuggestions.get(provider) ?? []),
        ...providerAccounts.flatMap((account) => account.consentedScopes),
      ]),
    ],
    [provider, providerAccounts],
  );
  const knownProfiles = useMemo(
    () => [
      ...new Set(
        providerAccounts.flatMap((account) => (account.profileRef ? [account.profileRef] : [])),
      ),
    ],
    [providerAccounts],
  );

  // AUI-4559 : retirer « Autoriser dans le navigateur » pour Notion quand remoteOauthAllowed est faux.
  const availableNotionAuthModes = useMemo(
    () =>
      remoteOauthAllowed ? authModes : authModes.filter((mode) => mode.value !== "oauth_pkce"),
    [remoteOauthAllowed],
  );
  const effectiveNotionAuthMode =
    provider === "notion" && !remoteOauthAllowed ? "secret_ref" : notionAuthMode;
  const secretFlow = provider === "notion" && effectiveNotionAuthMode === "secret_ref";

  const compatibleRefs = useMemo(() => {
    if (provider !== "notion") return EMPTY_COMPATIBLE_REFS;
    const filtered = refs.filter((ref) => isNotionCompatibleRef(ref, accountsById));
    const isRotatedRef = (ref: SecretRefRow) => {
      const account = ref.targetId ? accountsById.get(ref.targetId) : undefined;
      return Boolean(account?.secretRefId) && account?.secretRefId !== ref.refId;
    };
    return [...filtered].sort(
      (a, b) =>
        (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0) ||
        Number(isRotatedRef(b)) - Number(isRotatedRef(a)),
    );
  }, [accountsById, provider, refs]);

  const notionRefOptions = useMemo<readonly SmartFieldOption[]>(() => {
    if (!secretFlow) return EMPTY_REF_OPTIONS;
    return compatibleRefs.map((ref) => {
      const linkedAccount = ref.targetId ? accountsById.get(ref.targetId) : undefined;
      const scopeSuffix = ref.scopeKind
        ? ` (${refScopeLabels.get(ref.scopeKind) ?? ref.scopeKind})`
        : "";
      const targetShort = ref.targetId ? `#${ref.targetId.slice(0, 8)}` : "";
      const label = linkedAccount
        ? `${connectorAccountDisplayName(linkedAccount, accounts)}${scopeSuffix}`
        : `Notion · nouveau compte ${targetShort}${scopeSuffix}`.trim();
      return {
        value: ref.refId,
        label,
        description: linkedAccount
          ? t("ui.spaces.ConnectorSetup.compte_notion_existant_157ae1")
          : t("ui.spaces.ConnectorSetup.nouveau_compte_notion_50cf7e"),
        keywords: [
          ref.refId,
          ...(ref.targetId ? [ref.targetId] : []),
          ...(linkedAccount?.profileRef ? [linkedAccount.profileRef] : []),
          ...(linkedAccount?.tenantOrWorkspaceId ? [linkedAccount.tenantOrWorkspaceId] : []),
          ...(linkedAccount?.principalSubjectId ? [linkedAccount.principalSubjectId] : []),
        ],
      };
    });
  }, [accounts, accountsById, compatibleRefs, secretFlow, t]);

  // AUI-1088 + CLDB-452 : préférer la référence active la plus récente associée au compte Notion
  // sélectionné (ou unique compte cible lors d'une rotation sur un même compte).
  const selectedAccountMatchingRef =
    selectedAccount?.provider === "notion"
      ? (compatibleRefs.find((ref) => ref.targetId === selectedAccount.id) ?? null)
      : null;
  const uniqueTargetIds = new Set(compatibleRefs.map((ref) => ref.targetId));
  const secretRef =
    compatibleRefs.find((ref) => ref.refId === selectedRef) ??
    selectedAccountMatchingRef ??
    (uniqueTargetIds.size === 1 ? (compatibleRefs[0] ?? null) : null);
  const ambiguousNotionRef =
    secretFlow && refsState === "ready" && uniqueTargetIds.size > 1 && secretRef === null;

  const targetId =
    secretRef?.targetId ??
    (!secretRef?.targetId && selectedAccount?.provider === "notion" ? selectedAccount.id : null);
  const target = targetId && isValidUuid(targetId) ? targetId.trim() : null;
  const matchingAccount = target ? accountsById.get(target) : undefined;
  const busy = command.state.kind === "submitting";
  // AUI-1089 : bloquer tout nouvel envoi tant qu'une commande est en issue inconnue, réessayable ou obsolète.
  const commandBlocked =
    command.state.kind === "outcome_unknown" ||
    command.state.kind === "retryable" ||
    command.state.kind === "stale_lineage";
  const notionBrowserOauthBlocked = provider === "notion" && !secretFlow && !remoteOauthAllowed;
  const canConnect =
    !readOnlySession &&
    !busy &&
    !commandBlocked &&
    !notionBrowserOauthBlocked &&
    (secretFlow
      ? refsState === "ready" && Boolean(target && secretRef)
      : profile !== "bring_your_own" || Boolean(customProfile.trim()));
  const selectedOAuthAccount =
    selectedAccount &&
    selectedAccount.provider !== "mcp" &&
    selectedAccount.clientProfile !== "internal_token"
      ? selectedAccount
      : null;
  const canRenewOAuth =
    !busy && selectedOAuthAccount !== null && isValidUuid(selectedOAuthAccount.id);

  function renewSelectedOAuth() {
    if (!selectedOAuthAccount || busy || !isValidUuid(selectedOAuthAccount.id)) return;
    const requested =
      selectedOAuthAccount.consentedScopes.length > 0
        ? { requested_scopes: [...selectedOAuthAccount.consentedScopes] }
        : {};
    const clientProfile =
      selectedOAuthAccount.clientProfile === "bring_your_own" ? "bring_your_own" : "ovpt_official";
    void command.submit("ConnectAccount", {
      projectId: null,
      payload: {
        provider: selectedOAuthAccount.provider,
        auth_mode: "oauth_pkce",
        client_profile: clientProfile,
        pkce: true,
        account_id: selectedOAuthAccount.id,
        ...(clientProfile === "bring_your_own" && selectedOAuthAccount.profileRef
          ? { profile_ref: selectedOAuthAccount.profileRef }
          : {}),
        ...requested,
      },
    });
  }

  const disabledReason = readOnlySession
    ? t("ui.spaces.ConnectorSetup.action_desactivee_en_session_be752b")
    : command.state.kind === "outcome_unknown"
      ? t("ui.spaces.ConnectorSetup.issue_de_la_tentative_preced_2d870a")
      : command.state.kind === "retryable"
        ? t("ui.spaces.ConnectorSetup.tentative_precedente_en_atte_e20352")
        : command.state.kind === "stale_lineage"
          ? t("ui.spaces.ConnectorSetup.session_du_service_obsolete__803cef")
          : secretFlow && refsState === "loading"
            ? t("ui.spaces.ConnectorSetup.chargement_des_references_de_ab07b7")
            : secretFlow && refsState === "error"
              ? t("ui.spaces.ConnectorSetup.impossible_de_lire_les_refer_e8440b")
              : ambiguousNotionRef
                ? t("ui.spaces.ConnectorSetup.plusieurs_references_notion__008c4a")
                : secretFlow && (!target || !secretRef)
                  ? enterpriseLocked
                    ? t("ui.spaces.ConnectorSetup.les_secrets_de_connecteurs_s_1c5f03")
                    : !canImportNativeSecrets
                      ? remoteOauthAllowed
                        ? t("ui.spaces.ConnectorSetup.aucune_reference_enregistree_d8b71f")
                        : t("ui.spaces.ConnectorSetup.aucune_reference_notion_pret_e61c57")
                      : t("ui.spaces.ConnectorSetup.selectionnez_ou_importez_une_c19598")
                  : !secretFlow && profile === "bring_your_own" && !customProfile.trim()
                    ? t("ui.spaces.ConnectorSetup.renseignez_la_reference_du_p_c2e7a8")
                    : null;

  function connect() {
    if (!canConnect) return;
    const additionalScopes = customScopes
      .split(",")
      .map((scope) => scope.trim())
      .filter(Boolean);
    const requestedScopes = [...new Set([...scopes, ...additionalScopes])];
    const effectiveScopes =
      requestedScopes.length > 0
        ? requestedScopes
        : secretFlow
          ? []
          : provider === "google_drive"
            ? ["drive.readonly"]
            : provider === "onedrive"
              ? ["Files.Read"]
              : [];
    const requested = effectiveScopes.length > 0 ? { requested_scopes: effectiveScopes } : {};

    if (secretFlow && secretRef && target) {
      void command.submit("ConnectAccount", {
        projectId: null,
        aggregateId: matchingAccount ? newUuid() : target,
        expectedRevision: matchingAccount?.revision ?? 0,
        payload: {
          provider: "notion",
          auth_mode: "secret_ref",
          client_profile: "internal_token",
          secret_ref_id: secretRef.refId,
          ...(matchingAccount ? { account_id: matchingAccount.id } : {}),
          ...requested,
        },
      });
    } else {
      void command.submit("ConnectAccount", {
        projectId: null,
        payload: {
          provider,
          auth_mode: "oauth_pkce",
          client_profile: profile,
          pkce: true,
          ...(profile === "bring_your_own" ? { profile_ref: customProfile.trim() } : {}),
          ...requested,
        },
      });
    }
  }

  return (
    <>
      {selectedOAuthAccount ? (
        <div className="space-actions">
          <Button
            className="control-button control-button-primary"
            isDisabled={!canRenewOAuth}
            onPress={renewSelectedOAuth}
            data-testid="connector-setup-btn-renouveler-l-autorisation"
          >
            {t("ui.spaces.ConnectorSetup.renouveler_l_autorisation_51ec08")}{" "}
          </Button>
        </div>
      ) : null}
      <CatalogDetails title={t("ui.spaces.ConnectorSetup.ajouter_un_compte_351ab0")} action>
        <div className="catalog-fields">
          <SmartField
            label={t("ui.spaces.ConnectorSetup.fournisseur_documentaire_62d4fa")}
            options={providers}
            value={provider}
            onValueChange={(value) => {
              if (value !== provider) {
                setProvider(value);
                setScopes([]);
                setLastScope("");
                setCustomScopes("");
                // AUI-1087 : réinitialiser le profil personnalisé lors du changement de fournisseur.
                setProfile("ovpt_official");
                setCustomProfile("");
                setSelectedRef("");
                // AUI-1085 : sur le Web sans coffre natif ni référence existante, proposer directement OAuth navigateur.
                if (value === "notion") {
                  const hasAnyNotionRef = refs.some((ref) =>
                    isNotionCompatibleRef(ref, accountsById),
                  );
                  if (
                    !canImportNativeSecrets &&
                    refsState === "ready" &&
                    !hasAnyNotionRef &&
                    remoteOauthAllowed
                  ) {
                    setNotionAuthMode("oauth_pkce");
                  } else if (!remoteOauthAllowed) {
                    setNotionAuthMode("secret_ref");
                  }
                }
              }
            }}
            disabled={busy || commandBlocked}
            testId="connector-setup-field-fournisseur-documentaire"
          />
          {provider === "notion" ? (
            <SmartField
              label={t("ui.spaces.ConnectorSetup.connexion_notion_e3164c")}
              options={availableNotionAuthModes}
              value={effectiveNotionAuthMode}
              onValueChange={(nextMode) => {
                if (!remoteOauthAllowed && nextMode === "oauth_pkce") return;
                setNotionAuthMode(nextMode);
              }}
              disabled={busy || commandBlocked}
              testId="connector-setup-field-connexion-notion"
            />
          ) : null}
          {secretFlow ? (
            <SmartField
              label={t("ui.spaces.ConnectorSetup.reference_de_secret_notion_f923ab")}
              options={notionRefOptions}
              value={secretRef?.refId ?? ""}
              onValueChange={setSelectedRef}
              loading={refsState === "loading"}
              disabled={busy || commandBlocked || refsState === "error"}
              placeholder={
                ambiguousNotionRef
                  ? t("ui.spaces.ConnectorSetup.choisissez_le_compte_notion__812097")
                  : "Rechercher…"
              }
              emptyMessage={
                refsState === "error"
                  ? t("ui.spaces.ConnectorSetup.lecture_des_references_en_ec_bf3796")
                  : t("ui.spaces.ConnectorSetup.aucune_reference_de_connecte_419da7")
              }
              testId="connector-setup-field-item-l508"
            />
          ) : null}
          {!secretFlow ? (
            <SmartField
              label={t("ui.spaces.ConnectorSetup.profil_client_b85486")}
              options={profiles}
              value={profile}
              onValueChange={(next) => {
                setProfile(next);
                if (next !== "bring_your_own") {
                  setCustomProfile("");
                }
              }}
              disabled={busy || commandBlocked}
              testId="connector-setup-field-profil-client"
            />
          ) : null}
          {!secretFlow && profile === "bring_your_own" ? (
            <SmartField
              label={t("ui.spaces.ConnectorSetup.reference_du_profil_personna_87274b")}
              options={knownProfiles.map((ref) => ({ value: ref, label: ref }))}
              value={customProfile}
              onValueChange={setCustomProfile}
              allowCustomValue
              disabled={busy || commandBlocked}
              testId="connector-setup-field-reference-du-profil-personna"
            />
          ) : null}
        </div>
        {!remoteOauthAllowed ? (
          <p
            className="catalog-caption"
            role="note"
            data-testid={
              provider === "notion"
                ? "connector-notion-oauth-disabled"
                : "connector-host-oauth-notice"
            }
          >
            {provider === "notion"
              ? t("ui.spaces.ConnectorSetup.l_autorisation_interactive_d_25edee")
              : t("ui.spaces.ConnectorSetup.l_autorisation_oauth_interac_97e01e")}
          </p>
        ) : null}
        {secretFlow && refsState === "error" ? (
          <div className="space-error-box" role="alert" data-testid="connector-refs-error">
            <span>{t("ui.spaces.ConnectorSetup.impossible_de_lire_les_refer_0bf473")}</span>
            {onRetryRefs ? (
              <Button
                className="control-button"
                onPress={onRetryRefs}
                data-testid="connector-setup-btn-reessayer-la-lecture-des-ref"
              >
                {t("ui.spaces.ConnectorSetup.reessayer_la_lecture_des_ref_864891")}{" "}
              </Button>
            ) : null}
          </div>
        ) : secretFlow && refsState === "ready" && !secretRef && compatibleRefs.length === 0 ? (
          <div className="catalog-stack" data-testid="connector-notion-empty-help">
            <p className="catalog-caption">
              {enterpriseLocked ? (
                <>
                  {t("ui.spaces.ConnectorSetup.les_secrets_de_connecteurs_s_31329f")}{" "}
                  {aiGuardProvidersUrl ? (
                    <>
                      {" "}
                      <a
                        href={aiGuardProvidersUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-testid="connector-setup-link-ouvrir-ai-guard"
                      >
                        {t("ui.components.CloudProviderProfileForm.ouvrir_ai_guard_69a169")}{" "}
                      </a>
                    </>
                  ) : null}
                </>
              ) : !canImportNativeSecrets ? (
                remoteOauthAllowed ? (
                  t("ui.spaces.ConnectorSetup.l_import_interactif_d_un_jet_6176f3")
                ) : (
                  t("ui.spaces.ConnectorSetup.l_import_interactif_de_secre_c81d33")
                )
              ) : (
                t("ui.spaces.ConnectorSetup.importez_d_abord_une_referen_bfe59b")
              )}
            </p>
            {!enterpriseLocked && !canImportNativeSecrets && remoteOauthAllowed ? (
              <div className="space-actions">
                <Button
                  className="control-button"
                  isDisabled={busy || commandBlocked}
                  onPress={() => {
                    setNotionAuthMode("oauth_pkce");
                  }}
                  data-testid="connector-setup-btn-passer-a-l-autorisation-dans"
                >
                  {t("ui.spaces.ConnectorSetup.passer_a_l_autorisation_dans_2f529d")}{" "}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
        <UiDisclosure className="ovpt-disclosure">
          <UiDisclosureSummary data-testid="connector-setup-disclosure-options-d-authentification">
            {t("ui.spaces.ConnectorSetup.options_d_authentification_b85879")}
          </UiDisclosureSummary>
          <div className="ovpt-disclosure__body space-stack">
            {knownScopes.length > 0 ? (
              <SmartField
                label={t("ui.spaces.ConnectorSetup.ajouter_une_autorisation_con_2004d5")}
                options={knownScopes.map((scope) => ({
                  value: scope,
                  label: SCOPE_LABELS_MAP.get(scope) ?? scope,
                  description: scopes.includes(scope) ? "Déjà ajoutée" : undefined,
                  keywords: [scope],
                }))}
                value={lastScope}
                onValueChange={(scope) => {
                  if (scope) {
                    setScopes((current) => [...new Set([...current, scope])]);
                    setLastScope(scope);
                  }
                }}
                disabled={busy || commandBlocked}
                testId="connector-setup-field-ajouter-une-autorisation-con"
              />
            ) : null}
            {scopes.length > 0 ? (
              <ul
                className="catalog-list"
                aria-label={t("ui.spaces.ConnectorSetup.autorisations_demandees_8cf924")}
              >
                {scopes.map((scope) => (
                  <li key={scope}>
                    <div className="catalog-row">
                      <span>{SCOPE_LABELS_MAP.get(scope) ?? scope}</span>
                      <Button
                        className="control-button"
                        aria-label={t("ui.spaces.ConnectorSetup.retirer_l_autorisation_p0_2a2b5e", {
                          p0: SCOPE_LABELS_MAP.get(scope) ?? scope,
                        })}
                        onPress={() => {
                          setScopes((current) => current.filter((value) => value !== scope));
                          if (scope === lastScope) setLastScope("");
                        }}
                        isDisabled={busy || commandBlocked}
                        data-testid="connector-setup-btn-retirer"
                      >
                        {t("ui.components.workflows.AutomationDataTools.retirer_54ec24")}{" "}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : null}
            {secretFlow && secretRef ? (
              <CatalogMeta
                rows={[
                  ["Référence du coffre", secretRef.refId],
                  ["Cible", secretRef.targetId],
                ]}
              />
            ) : null}
            <label className="space-field">
              <span>{t("ui.spaces.ConnectorSetup.autorisations_supplementaire_11d34a")}</span>
              <input
                className="control-input"
                value={customScopes}
                onChange={(event) => {
                  setCustomScopes(event.currentTarget.value);
                }}
                placeholder={t("ui.spaces.ConnectorSetup.separez_les_valeurs_par_des__17f64b")}
                disabled={busy || commandBlocked}
                data-testid="connector-setup-input-item-l675"
              />
            </label>
          </div>
        </UiDisclosure>
        <div className="space-actions">
          <Button
            className="control-button control-button-primary"
            isDisabled={!canConnect}
            onPress={connect}
            data-testid="connector-setup-btn-connecter-avec-la-reference"
          >
            {secretFlow
              ? t("ui.spaces.ConnectorSetup.connecter_avec_la_reference_db9dc6")
              : "Connecter le compte"}
          </Button>
        </div>
        {!canConnect && !busy && disabledReason ? (
          <p className="catalog-caption" data-testid="connector-setup-disabled-reason">
            {disabledReason}
          </p>
        ) : null}
      </CatalogDetails>
    </>
  );
}
