// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { Button } from "react-aria-components";
import { SmartField } from "../components/SmartField";
import { isEnterprisePolicyLocked, resolveAiGuardProvidersUrl } from "../ipc/enterpriseCatalog";
import { useRuntimeContext } from "../ipc/runtimeContext";
import { newUuid } from "../ipc/uuid";
import { CatalogDetails, CatalogMeta } from "./catalogPresentation";
import { isValidUuid, type SecretRefRow, type useSpaceCommand } from "./shared";

export const PROVIDER_DISPLAY: Readonly<Record<string, string>> = {
  google_drive: "Google Drive",
  onedrive: "OneDrive",
  notion: "Notion",
};

export const CONNECTOR_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  ...PROVIDER_DISPLAY,
  mcp: "Serveur MCP",
};

export function connectorProviderLabel(provider: string): string {
  return CONNECTOR_PROVIDER_LABELS[provider] ?? "Compte documentaire";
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
  { value: "secret_ref", label: "Référence de secret enregistrée" },
  { value: "oauth_pkce", label: "Autoriser dans le navigateur" },
];
const profiles = [
  { value: "ovpt_official", label: "Profil Unleash" },
  { value: "bring_your_own", label: "Profil personnalisé" },
];
export const scopeLabels: Readonly<Record<string, string>> = {
  "read:metadata": "Lire les métadonnées",
  "read:content": "Lire le contenu",
  read_content: "Lire le contenu",
  "read:catalog": "Lire le catalogue",
  "read:finops": "Lire les métriques FinOps",
  "write:content": "Modifier les documents",
  "https://www.googleapis.com/auth/drive.readonly": "Lire les fichiers Drive",
  "drive.readonly": "Lire les fichiers Drive",
  "https://www.googleapis.com/auth/drive.metadata.readonly": "Lire les métadonnées Drive",
  "https://www.googleapis.com/auth/drive.file": "Gérer les fichiers choisis",
  "Files.Read": "Lire les fichiers",
  "Files.Read.All": "Lire les fichiers accessibles",
  "Files.ReadWrite": "Lire et modifier les fichiers",
  "Files.ReadWrite.All": "Lire et modifier les fichiers accessibles",
  offline_access: "Maintenir la connexion",
  openid: "Vérifier l’identité du compte",
  profile: "Lire le profil du compte",
};

const scopeSuggestions: Readonly<Record<string, readonly string[]>> = {
  google_drive: ["openid", "https://www.googleapis.com/auth/drive.readonly"],
  onedrive: ["openid", "offline_access", "Files.Read", "Files.Read.All"],
  notion: ["read_content"],
};

const refScopeLabels: Readonly<Record<string, string>> = {
  global: "portée globale",
  project: "portée projet",
  user: "portée utilisateur",
};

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
  const providerAccounts = accounts.filter((account) => account.provider === provider);
  const knownScopes = [
    ...new Set([
      ...(scopeSuggestions[provider] ?? []),
      ...providerAccounts.flatMap((account) => account.consentedScopes),
    ]),
  ];
  const knownProfiles = [
    ...new Set(
      providerAccounts.flatMap((account) => (account.profileRef ? [account.profileRef] : [])),
    ),
  ];
  const secretFlow = provider === "notion" && notionAuthMode === "secret_ref";
  const compatibleRefs = refs.filter((ref) => {
    const account = accounts.find((item) => item.id === ref.targetId);
    return (
      ref.status === "active" &&
      ref.namespace === "connectors" &&
      ref.purpose === "connector_auth" &&
      ref.targetKind === "connector" &&
      (!account || account.provider === "notion")
    );
  });
  const isRotatedRef = (ref: SecretRefRow) =>
    accounts.some(
      (account) =>
        account.id === ref.targetId &&
        Boolean(account.secretRefId) &&
        account.secretRefId !== ref.refId,
    );
  compatibleRefs.sort(
    (a, b) =>
      (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0) ||
      Number(isRotatedRef(b)) - Number(isRotatedRef(a)),
  );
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
  const matchingAccount = accounts.find((account) => account.id === target);
  const busy = command.state.kind === "submitting";
  // AUI-1089 : bloquer tout nouvel envoi tant qu'une commande est en issue inconnue, réessayable ou obsolète.
  const commandBlocked =
    command.state.kind === "outcome_unknown" ||
    command.state.kind === "retryable" ||
    command.state.kind === "stale_lineage";
  const canConnect =
    !readOnlySession &&
    !busy &&
    !commandBlocked &&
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
    ? "Action désactivée en session lecture seule."
    : command.state.kind === "outcome_unknown"
      ? "Issue de la tentative précédente inconnue : inspectez le reçu ci-dessous avant toute nouvelle connexion."
      : command.state.kind === "retryable"
        ? "Tentative précédente en attente de reprise : utilisez « Réessayer la même demande en sécurité » ci-dessous."
        : command.state.kind === "stale_lineage"
          ? "Session du service obsolète : actualisez les comptes avant de réessayer."
          : secretFlow && refsState === "loading"
            ? "Chargement des références de secrets Notion en cours…"
            : secretFlow && refsState === "error"
              ? "Impossible de lire les références Notion : réessayez la lecture avant de connecter."
              : ambiguousNotionRef
                ? "Plusieurs références Notion existent : choisissez explicitement le compte cible."
                : secretFlow && (!target || !secretRef)
                  ? enterpriseLocked
                    ? "Les secrets de connecteurs sont gérés par votre organisation dans AI-Guard."
                    : !canImportNativeSecrets
                      ? remoteOauthAllowed
                        ? "Aucune référence enregistrée : utilisez « Autoriser dans le navigateur » pour connecter Notion depuis le Web."
                        : "Aucune référence Notion prête : demandez à l’opérateur de l’hôte local de préparer la référence de secret."
                      : "Sélectionnez ou importez une référence de secret Notion valide dans le Coffre de secrets."
                  : !secretFlow && profile === "bring_your_own" && !customProfile.trim()
                    ? "Renseignez la référence du profil personnalisé avant de connecter."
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
          >
            Renouveler l’autorisation
          </Button>
        </div>
      ) : null}
      <CatalogDetails title="Ajouter un compte" action>
        <div className="catalog-fields">
          <SmartField
            label="Fournisseur documentaire"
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
                if (
                  value === "notion" &&
                  !canImportNativeSecrets &&
                  refsState === "ready" &&
                  compatibleRefs.length === 0 &&
                  remoteOauthAllowed
                ) {
                  setNotionAuthMode("oauth_pkce");
                }
              }
            }}
            disabled={busy || commandBlocked}
          />
          {provider === "notion" ? (
            <SmartField
              label="Connexion Notion"
              options={authModes}
              value={notionAuthMode}
              onValueChange={setNotionAuthMode}
              disabled={busy || commandBlocked}
            />
          ) : null}
          {secretFlow ? (
            <SmartField
              label="Référence de secret Notion"
              options={compatibleRefs.map((ref) => {
                const linkedAccount = accounts.find((account) => account.id === ref.targetId);
                const scopeSuffix = ref.scopeKind
                  ? ` (${refScopeLabels[ref.scopeKind] ?? ref.scopeKind})`
                  : "";
                const targetShort = ref.targetId ? `#${ref.targetId.slice(0, 8)}` : "";
                const label = linkedAccount
                  ? `${connectorAccountDisplayName(linkedAccount, accounts)}${scopeSuffix}`
                  : `Notion · nouveau compte ${targetShort}${scopeSuffix}`.trim();
                return {
                  value: ref.refId,
                  label,
                  description: linkedAccount ? "Compte Notion existant" : "Nouveau compte Notion",
                  keywords: [
                    ref.refId,
                    ...(ref.targetId ? [ref.targetId] : []),
                    ...(linkedAccount?.profileRef ? [linkedAccount.profileRef] : []),
                    ...(linkedAccount?.tenantOrWorkspaceId
                      ? [linkedAccount.tenantOrWorkspaceId]
                      : []),
                    ...(linkedAccount?.principalSubjectId
                      ? [linkedAccount.principalSubjectId]
                      : []),
                  ],
                };
              })}
              value={secretRef?.refId ?? ""}
              onValueChange={setSelectedRef}
              loading={refsState === "loading"}
              disabled={busy || commandBlocked || refsState === "error"}
              placeholder={ambiguousNotionRef ? "Choisissez le compte Notion cible" : "Rechercher…"}
              emptyMessage={
                refsState === "error"
                  ? "Lecture des références en échec."
                  : "Aucune référence de connecteur disponible."
              }
            />
          ) : null}
          {!secretFlow ? (
            <SmartField
              label="Profil client"
              options={profiles}
              value={profile}
              onValueChange={(next) => {
                setProfile(next);
                if (next !== "bring_your_own") {
                  setCustomProfile("");
                }
              }}
              disabled={busy || commandBlocked}
            />
          ) : null}
          {!secretFlow && profile === "bring_your_own" ? (
            <SmartField
              label="Référence du profil personnalisé"
              options={knownProfiles.map((ref) => ({ value: ref, label: ref }))}
              value={customProfile}
              onValueChange={setCustomProfile}
              allowCustomValue
              disabled={busy || commandBlocked}
            />
          ) : null}
        </div>
        {secretFlow && refsState === "error" ? (
          <div className="space-error-box" role="alert" data-testid="connector-refs-error">
            <span>Impossible de lire les références de secrets Notion depuis le service.</span>
            {onRetryRefs ? (
              <Button className="control-button" onPress={onRetryRefs}>
                Réessayer la lecture des références
              </Button>
            ) : null}
          </div>
        ) : secretFlow && refsState === "ready" && !secretRef && compatibleRefs.length === 0 ? (
          <div className="catalog-stack" data-testid="connector-notion-empty-help">
            <p className="catalog-caption">
              {enterpriseLocked ? (
                <>
                  Les secrets de connecteurs sont gérés de manière centralisée dans AI-Guard.
                  {aiGuardProvidersUrl ? (
                    <>
                      {" "}
                      <a href={aiGuardProvidersUrl} target="_blank" rel="noopener noreferrer">
                        Ouvrir AI-Guard
                      </a>
                    </>
                  ) : null}
                </>
              ) : !canImportNativeSecrets ? (
                remoteOauthAllowed ? (
                  "L’import interactif d’un jeton dans le Coffre de secrets est indisponible depuis le navigateur. Utilisez l’autorisation navigateur ou demandez à un opérateur local de préparer la référence."
                ) : (
                  "L’import interactif de secret et l’OAuth distant sont désactivés dans cette session Web. Demandez à l’opérateur de l’hôte local de préparer la référence de secret Notion."
                )
              ) : (
                "Importez d’abord une référence de connecteur dans Paramètres → Sécurité & Garde → Coffre de secrets."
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
                >
                  Passer à l’autorisation dans le navigateur
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
        <details className="ovpt-disclosure">
          <summary>Options d’authentification</summary>
          <div className="ovpt-disclosure__body space-stack">
            {knownScopes.length > 0 ? (
              <SmartField
                label="Ajouter une autorisation connue"
                options={knownScopes.map((scope) => ({
                  value: scope,
                  label: scopeLabels[scope] ?? scope,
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
              />
            ) : null}
            {scopes.length > 0 ? (
              <ul className="catalog-list" aria-label="Autorisations demandées">
                {scopes.map((scope) => (
                  <li key={scope}>
                    <div className="catalog-row">
                      <span>{scopeLabels[scope] ?? scope}</span>
                      <Button
                        className="control-button"
                        aria-label={`Retirer l’autorisation ${scopeLabels[scope] ?? scope}`}
                        onPress={() => {
                          setScopes((current) => current.filter((value) => value !== scope));
                          if (scope === lastScope) setLastScope("");
                        }}
                        isDisabled={busy || commandBlocked}
                      >
                        Retirer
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
              <span>Autorisations supplémentaires</span>
              <input
                className="control-input"
                value={customScopes}
                onChange={(event) => {
                  setCustomScopes(event.currentTarget.value);
                }}
                placeholder="Séparez les valeurs par des virgules"
                disabled={busy || commandBlocked}
              />
            </label>
          </div>
        </details>
        <div className="space-actions">
          <Button
            className="control-button control-button-primary"
            isDisabled={!canConnect}
            onPress={connect}
          >
            {secretFlow ? "Connecter avec la référence" : "Connecter le compte"}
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
