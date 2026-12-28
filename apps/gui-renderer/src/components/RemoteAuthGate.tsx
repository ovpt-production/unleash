// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useMemo, useRef, useState, type SyntheticEvent } from "react";
import { Eye, EyeOff, KeyRound, LogIn, RefreshCw, ShieldCheck } from "lucide-react";
import type { ThemeMode } from "../ipc/types";
import {
  readWebBasePath,
  sanitizeHttpsUrl,
  type WebAuthMode,
  type WebAuthStatus,
  type WebLoginPayload,
  type WebLogoutRevocationPropagation,
} from "../ipc/webBridge";
import { extractErrorDetails } from "../spaces/shared";
import { BrandLogo } from "./BrandLogo";
import { Icon } from "./Icons";
import { ShellIcon } from "./ShellIcon";
import "./remoteAuth.css";

export const SSO_SILENT_TRIED_STORAGE_KEY = "ovpt-unleash-sso-tried";
export const SILENT_SSO_FALLBACK_TIMEOUT_MS = 4000;

export type AuthRetryOutcome = "authenticated" | "unauthenticated" | "unreachable";

export type RemoteAuthGateProps = {
  readonly authStatus: WebAuthStatus;
  readonly theme: ThemeMode;
  readonly onToggleTheme?: () => void;
  readonly onSubmitLogin: (payload: WebLoginPayload) => Promise<WebAuthStatus>;
  readonly onAuthenticated: (status: WebAuthStatus) => void;
  readonly onRetryStatus: (() => Promise<AuthRetryOutcome>) | (() => Promise<void>) | (() => void);
  readonly oidcLoginUrl?: string;
  readonly onNavigateUrl?: (url: string) => void;
  readonly postLogoutEndSessionUrl?: string | null;
  readonly postLogoutPropagation?: WebLogoutRevocationPropagation | null;
  readonly sessionExpired?: boolean;
};

type InvalidField = "username" | "password" | "code" | null;
type AuthErrorKind = "invalid_credentials" | "rate_limited" | "service_unavailable" | null;
type AuthGateVisualState = "unauthenticated" | "session-expired" | "loading" | "error";

function readHttpErrorStatus(error: unknown): number | null {
  if (
    error !== null &&
    typeof error === "object" &&
    "status" in error &&
    typeof (error as { status?: unknown }).status === "number"
  ) {
    return (error as { status: number }).status;
  }
  return null;
}

function classifySubmitError(
  error: unknown,
  fallbackCredentialsMessage: string,
): { readonly kind: Exclude<AuthErrorKind, null>; readonly message: string } {
  const status = readHttpErrorStatus(error);
  const details = extractErrorDetails(error);
  if (status === 429 || /trop de tentatives|rate.?limit/i.test(details.message)) {
    return {
      kind: "rate_limited",
      message:
        details.message.length > 0
          ? details.message
          : "Trop de tentatives de connexion. Patientez quelques instants avant de réessayer.",
    };
  }
  if (
    (status !== null && status >= 500) ||
    details.code === "InternalFailure" ||
    details.retryClass === "after_backoff" ||
    /service indisponible|réseau|network|timeout|délai dépassé/i.test(details.message)
  ) {
    return {
      kind: "service_unavailable",
      message:
        details.message.length > 0 && !/^service indisponible$/i.test(details.message)
          ? `Service d’authentification momentanément indisponible (${details.message}). Réessayez dans quelques instants.`
          : "Service d’authentification momentanément indisponible. Patientez quelques instants puis réessayez.",
    };
  }
  return {
    kind: "invalid_credentials",
    message: details.message.length > 0 ? details.message : fallbackCredentialsMessage,
  };
}

const USERNAME_INPUT_ID = "remote-auth-username";
const PASSWORD_INPUT_ID = "remote-auth-password";
const OTP_INPUT_ID = "remote-auth-otp";
const OTP_HINT_ID = "remote-auth-otp-hint";
const ERROR_ALERT_ID = "remote-auth-error";

function describeAuthModeHeading(mode: WebAuthMode): { title: string; subtitle: string } {
  switch (mode) {
    case "password":
      return {
        title: "Connexion à l’instance distante",
        subtitle: "Identifiez-vous avec votre compte opérateur pour ouvrir une session sécurisée.",
      };
    case "one_time_code":
      return {
        title: "Validation par code unique",
        subtitle:
          "Saisissez le code à usage unique délivré sur la console de l’hôte distant Unleash.",
      };
    case "oidc":
      return {
        title: "Connexion requise",
        subtitle:
          "Authentifiez-vous avec votre compte unique OVPT SSO pour accéder à OVPT · Unleash.",
      };
    case "trusted_proxy":
      return {
        title: "Authentification déléguée requise",
        subtitle:
          "L’accès est contrôlé par le proxy frontal de confiance. Aucune identité autorisée n’a été reçue.",
      };
    case "persistent_confined_ui":
      return {
        title: "Accès réservé au propriétaire de l’espace",
        subtitle:
          "Cet espace persistant est confiné par AI-Guard. Si la session a été fermée ou interrompue, rouvrez votre espace depuis AI-Guard.",
      };
    case "none":
      return {
        title: "Lien de lancement requis",
        subtitle:
          "Ouvrez le lien de session affiché au démarrage du service Web local. Le jeton d’accès est réservé au compte propriétaire de cette session locale.",
      };
  }
}

function describeLogoutPropagationNotice(
  propagation: WebLogoutRevocationPropagation | null,
): { readonly severity: "info" | "warning"; readonly text: string } | null {
  switch (propagation) {
    case null:
      return null;
    case "local_only":
      return {
        severity: "info",
        text: "Session locale fermée sur cette instance (portée locale seule).",
      };
    case "confirmed":
      return {
        severity: "info",
        text: "Déconnexion confirmée et propagée au registre partagé.",
      };
    case "pending_propagation":
      return {
        severity: "warning",
        text: "Session locale fermée, mais la propagation vers les autres réplicas est en attente de confirmation (reprise durable enregistrée).",
      };
    case "failed":
      return {
        severity: "warning",
        text: "Session locale fermée, mais l’enregistrement de la révocation partagée a échoué — reprise automatique non garantie sur les autres réplicas.",
      };
    case "unconfirmed":
      return {
        severity: "warning",
        text: "Session locale fermée, mais le statut de propagation globale n’a pas pu être confirmé par le serveur.",
      };
  }
}

function readCurrentRelativeReturnTo(): string {
  if (typeof window === "undefined") {
    return "/";
  }
  const basePath = readWebBasePath();
  const rawPathname = window.location.pathname || "/";
  const isSafePath =
    rawPathname.startsWith("/") &&
    !rawPathname.startsWith("//") &&
    !rawPathname.includes("/api/v1/auth/oidc/");
  let safePath = isSafePath ? rawPathname : basePath ? `${basePath}/` : "/";
  // AUI-3522 : la racine préfixée sans barre finale (ex. /unleash?foo=1) doit être normalisée
  // en /unleash/ afin que le serveur ne préfixe pas une seconde fois l’adresse de retour.
  if (basePath && safePath === basePath) {
    safePath = `${basePath}/`;
  }
  const params = new URLSearchParams(window.location.search);
  params.delete("sso");
  params.delete("error");
  params.delete("auth_error");
  const queryString = params.toString();
  return queryString.length > 0 ? `${safePath}?${queryString}` : safePath;
}

function buildOidcLoginTarget(
  baseLoginUrl: string,
  options: { readonly silent: boolean; readonly returnTo: string },
): string {
  const separator = baseLoginUrl.includes("?") ? "&" : "?";
  const encodedReturnTo = encodeURIComponent(options.returnTo);
  if (options.silent) {
    return `${baseLoginUrl}${separator}silent=1&return_to=${encodedReturnTo}`;
  }
  return `${baseLoginUrl}${separator}return_to=${encodedReturnTo}`;
}

function readSilentSsoTriedFlag(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  try {
    return window.sessionStorage.getItem(SSO_SILENT_TRIED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeSilentSsoTriedFlag(): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.sessionStorage.setItem(SSO_SILENT_TRIED_STORAGE_KEY, "1");
  } catch {
    // Stockage de session indisponible
  }
}

export function RemoteAuthGate({
  authStatus,
  theme,
  onToggleTheme,
  onSubmitLogin,
  onAuthenticated,
  onRetryStatus,
  oidcLoginUrl,
  onNavigateUrl,
  postLogoutEndSessionUrl = null,
  postLogoutPropagation = null,
  sessionExpired = false,
}: RemoteAuthGateProps) {
  const effectiveOidcLoginUrl = oidcLoginUrl ?? `${readWebBasePath()}/api/v1/auth/oidc/login`;
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [oneTimeCode, setOneTimeCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<AuthErrorKind>(null);
  const [invalidField, setInvalidField] = useState<InvalidField>(null);
  const [silentSsoRedirecting, setSilentSsoRedirecting] = useState(false);
  const [silentSsoFallbackReady, setSilentSsoFallbackReady] = useState(false);
  const [checkingSession, setCheckingSession] = useState(false);
  const [retryFeedback, setRetryFeedback] = useState<{
    readonly tone: "warning" | "danger";
    readonly text: string;
  } | null>(null);

  const usernameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const errorAlertRef = useRef<HTMLDivElement>(null);
  const silentRedirectTriggeredRef = useRef(false);

  const heading = describeAuthModeHeading(authStatus.auth_mode);
  const safeEndSessionUrl =
    postLogoutEndSessionUrl !== null ? sanitizeHttpsUrl(postLogoutEndSessionUrl) : null;
  const logoutPropagationNotice = describeLogoutPropagationNotice(postLogoutPropagation);
  const safeWorkspaceReturnUrl = authStatus.persistent_workspace?.return_url
    ? sanitizeHttpsUrl(authStatus.persistent_workspace.return_url)
    : null;

  const urlQueryState = useMemo(() => {
    if (typeof window === "undefined") {
      return {
        ssoRequired: false,
        hasAuthError: false,
        authErrorCode: null as string | null,
        currentRelPath: "/",
      };
    }
    const params = new URLSearchParams(window.location.search);
    const rawError = params.get("error")?.trim() || params.get("auth_error")?.trim() || null;
    return {
      ssoRequired: params.get("sso") === "required",
      hasAuthError: rawError !== null && rawError.length > 0,
      authErrorCode: rawError,
      currentRelPath: readCurrentRelativeReturnTo(),
    };
  }, []);

  // AUI-3435 : afficher une explication générique de reprise lorsque le retour SSO porte ?error ou ?auth_error.
  const oidcReturnErrorMessage = useMemo(() => {
    if (
      authStatus.auth_mode !== "oidc" ||
      authStatus.authenticated ||
      !urlQueryState.hasAuthError
    ) {
      return null;
    }
    if (urlQueryState.authErrorCode === "access_denied") {
      return "La connexion SSO a été annulée ou refusée. Vous pouvez relancer la connexion manuellement ci-dessous.";
    }
    return "Le retour d’authentification SSO a échoué. Relancez la connexion manuellement ci-dessous.";
  }, [
    authStatus.auth_mode,
    authStatus.authenticated,
    urlQueryState.authErrorCode,
    urlQueryState.hasAuthError,
  ]);

  const navigateTo = useCallback(
    (url: string): void => {
      if (onNavigateUrl) {
        onNavigateUrl(url);
        return;
      }
      window.location.assign(url);
    },
    [onNavigateUrl],
  );

  const showSessionExpiredNotice =
    sessionExpired && postLogoutEndSessionUrl === null && postLogoutPropagation === null;

  const shouldAutoSilentSso =
    authStatus.auth_mode === "oidc" &&
    !authStatus.authenticated &&
    !urlQueryState.ssoRequired &&
    !urlQueryState.hasAuthError &&
    !showSessionExpiredNotice &&
    postLogoutEndSessionUrl === null &&
    postLogoutPropagation === null &&
    errorMessage === null &&
    !silentSsoFallbackReady &&
    !readSilentSsoTriedFlag();

  useEffect(() => {
    if (!shouldAutoSilentSso || silentRedirectTriggeredRef.current) {
      return;
    }
    silentRedirectTriggeredRef.current = true;
    writeSilentSsoTriedFlag();
    setSilentSsoRedirecting(true);
    const silentUrl = buildOidcLoginTarget(effectiveOidcLoginUrl, {
      silent: true,
      returnTo: urlQueryState.currentRelPath,
    });
    navigateTo(silentUrl);
  }, [effectiveOidcLoginUrl, navigateTo, shouldAutoSilentSso, urlQueryState.currentRelPath]);

  // AUI-3436 : si la navigation silencieuse ne quitte pas la page (blocage navigateur,
  // restauration bfcache ou retour d’onglet), rétablir le bouton manuel sans seconde tentative auto.
  useEffect(() => {
    if (!silentSsoRedirecting || typeof window === "undefined") {
      return;
    }
    const restoreManualEntry = (): void => {
      setSilentSsoRedirecting(false);
      setSilentSsoFallbackReady(true);
    };
    const timer = window.setTimeout(restoreManualEntry, SILENT_SSO_FALLBACK_TIMEOUT_MS);
    const handlePageShow = (): void => {
      restoreManualEntry();
    };
    const handleVisibilityChange = (): void => {
      if (document.visibilityState === "visible") {
        restoreManualEntry();
      }
    };
    window.addEventListener("pageshow", handlePageShow);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pageshow", handlePageShow);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [silentSsoRedirecting]);

  const handlePasswordSubmit = async (event: SyntheticEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting) {
      return;
    }
    const trimmedUser = username.trim();
    if (trimmedUser.length === 0) {
      setErrorMessage("Saisissez votre identifiant.");
      setErrorKind("invalid_credentials");
      setInvalidField("username");
      usernameRef.current?.focus();
      return;
    }
    if (password.length === 0) {
      setErrorMessage("Saisissez votre mot de passe.");
      setErrorKind("invalid_credentials");
      setInvalidField("password");
      passwordRef.current?.focus();
      return;
    }
    setSubmitting(true);
    setErrorMessage(null);
    setErrorKind(null);
    setInvalidField(null);
    try {
      const nextStatus = await onSubmitLogin({ username: trimmedUser, password });
      setPassword("");
      onAuthenticated(nextStatus);
    } catch (error) {
      const classified = classifySubmitError(error, "Identifiant ou mot de passe refusé.");
      setErrorMessage(classified.message);
      setErrorKind(classified.kind);
      if (classified.kind === "invalid_credentials") {
        setInvalidField("password");
        passwordRef.current?.focus();
      } else {
        setInvalidField(null);
        queueMicrotask(() => {
          errorAlertRef.current?.focus();
        });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleOtpSubmit = async (event: SyntheticEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting) {
      return;
    }
    const trimmedCode = oneTimeCode.trim();
    if (trimmedCode.length === 0) {
      setErrorMessage("Saisissez ou collez le code à usage unique.");
      setErrorKind("invalid_credentials");
      setInvalidField("code");
      codeRef.current?.focus();
      return;
    }
    setSubmitting(true);
    setErrorMessage(null);
    setErrorKind(null);
    setInvalidField(null);
    try {
      const nextStatus = await onSubmitLogin({ code: trimmedCode });
      setOneTimeCode("");
      onAuthenticated(nextStatus);
    } catch (error) {
      const classified = classifySubmitError(error, "Code à usage unique invalide ou expiré.");
      setErrorMessage(classified.message);
      setErrorKind(classified.kind);
      if (classified.kind === "invalid_credentials") {
        setInvalidField("code");
        codeRef.current?.focus();
      } else {
        setInvalidField(null);
        queueMicrotask(() => {
          errorAlertRef.current?.focus();
        });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetryStatusClick = async (): Promise<void> => {
    if (checkingSession) {
      return;
    }
    setCheckingSession(true);
    setRetryFeedback(null);
    try {
      const outcome = await onRetryStatus();
      if (outcome === "authenticated") {
        return;
      }
      if (outcome === "unreachable") {
        setRetryFeedback({
          tone: "danger",
          text: "Le serveur Web Unleash est momentanément injoignable. Vérifiez votre connexion puis réessayez.",
        });
      } else {
        setRetryFeedback({
          tone: "warning",
          text:
            authStatus.auth_mode === "persistent_confined_ui"
              ? "Aucune session active n’a été détectée. Rouvrez votre espace depuis AI-Guard puis réessayez."
              : "Aucune session autorisée n’a été détectée. Vérifiez l’authentification du proxy frontal puis réessayez.",
        });
      }
    } catch {
      setRetryFeedback({
        tone: "danger",
        text: "La vérification de session a échoué (service injoignable). Réessayez dans quelques instants.",
      });
    } finally {
      setCheckingSession(false);
    }
  };

  const handleOidcLogin = (): void => {
    setSilentSsoRedirecting(false);
    setSilentSsoFallbackReady(true);
    const manualUrl = buildOidcLoginTarget(effectiveOidcLoginUrl, {
      silent: false,
      returnTo: readCurrentRelativeReturnTo(),
    });
    navigateTo(manualUrl);
  };

  const displayedErrorMessage = errorMessage ?? oidcReturnErrorMessage;
  const usernameHasError = errorMessage !== null && invalidField === "username";
  const passwordHasError = errorMessage !== null && invalidField === "password";
  const codeHasError = errorMessage !== null && invalidField === "code";
  const otpDescribedBy = codeHasError ? `${OTP_HINT_ID} ${ERROR_ALERT_ID}` : OTP_HINT_ID;

  const isOidcLoading =
    authStatus.auth_mode === "oidc" && (shouldAutoSilentSso || silentSsoRedirecting);
  const visualState: AuthGateVisualState = isOidcLoading
    ? "loading"
    : displayedErrorMessage !== null
      ? "error"
      : showSessionExpiredNotice ||
          postLogoutPropagation !== null ||
          authStatus.auth_mode === "persistent_confined_ui"
        ? "session-expired"
        : "unauthenticated";

  return (
    <div
      className="ovpt-auth-gate"
      data-theme={theme}
      data-testid="remote-auth-gate"
      data-ovpt-auth-gate={visualState}
    >
      <div className="ovpt-auth-gate__container">
        <header className="remote-auth-topbar">
          <div className="ovpt-auth-gate__brand">
            <BrandLogo theme={theme} size="md" />
          </div>
          {onToggleTheme ? (
            <button
              type="button"
              className="shell-icon-button"
              data-testid="remote-auth-theme-toggle"
              aria-label={theme === "light" ? "Activer le thème sombre" : "Activer le thème clair"}
              title={theme === "light" ? "Activer le thème sombre" : "Activer le thème clair"}
              onClick={onToggleTheme}
            >
              <ShellIcon name={theme === "light" ? "moon" : "sun"} />
            </button>
          ) : null}
        </header>

        <main className="ovpt-auth-gate__card" aria-labelledby="remote-auth-heading">
          <div className="ovpt-auth-gate__body">
            <div className="remote-auth-header">
              <h1 id="remote-auth-heading" className="ovpt-auth-gate__title">
                {isOidcLoading ? "Vérification de votre session" : heading.title}
              </h1>
              {!isOidcLoading ? (
                <p className="ovpt-auth-gate__message">{heading.subtitle}</p>
              ) : null}
            </div>

            {showSessionExpiredNotice ? (
              <div
                className="ovpt-auth-gate__alert ovpt-auth-gate__alert--warn"
                role="status"
                data-testid="session-expired-notice"
              >
                <Icon name="alert" />
                <span>
                  Votre session a expiré ou a été interrompue. Reconnectez-vous pour reprendre votre
                  travail sur cette vue.
                </span>
              </div>
            ) : null}

            {logoutPropagationNotice !== null ? (
              <div
                className={
                  logoutPropagationNotice.severity === "warning"
                    ? "ovpt-auth-gate__alert ovpt-auth-gate__alert--danger"
                    : "ovpt-auth-gate__alert ovpt-auth-gate__alert--warn"
                }
                role={logoutPropagationNotice.severity === "warning" ? "alert" : "status"}
                data-testid="logout-propagation-notice"
                data-propagation={postLogoutPropagation ?? undefined}
              >
                {logoutPropagationNotice.severity === "warning" ? <Icon name="alert" /> : null}
                <span>{logoutPropagationNotice.text}</span>
              </div>
            ) : null}

            {safeEndSessionUrl !== null ? (
              <div
                className="ovpt-auth-gate__alert ovpt-auth-gate__alert--warn"
                role="status"
                data-testid="oidc-end-session-notice"
              >
                <p>
                  Votre session Unleash a été fermée. Vous pouvez également fermer la session auprès
                  du fournisseur d’identité SSO.
                </p>
                <a
                  href={safeEndSessionUrl}
                  rel="noopener noreferrer"
                  className="remote-auth-secondary-action"
                  data-testid="oidc-end-session-link"
                >
                  Fermer aussi la session SSO
                </a>
              </div>
            ) : null}

            {displayedErrorMessage !== null ? (
              <div
                ref={errorAlertRef}
                tabIndex={-1}
                id={ERROR_ALERT_ID}
                className="ovpt-auth-gate__alert ovpt-auth-gate__alert--danger"
                role="alert"
                data-testid="remote-auth-error"
                data-error-kind={
                  errorKind ?? (oidcReturnErrorMessage ? "oidc_return_error" : undefined)
                }
              >
                <Icon name="alert" />
                <span>{displayedErrorMessage}</span>
              </div>
            ) : null}

            {silentSsoFallbackReady && !isOidcLoading && displayedErrorMessage === null ? (
              <div
                className="ovpt-auth-gate__alert ovpt-auth-gate__alert--warn"
                role="status"
                data-testid="remote-auth-sso-fallback-notice"
              >
                <Icon name="alert" />
                <span>
                  La vérification automatique de session n’a pas abouti. Cliquez sur « Se connecter
                  avec OVPT SSO » pour poursuivre.
                </span>
              </div>
            ) : null}

            {retryFeedback !== null ? (
              <div
                className={
                  retryFeedback.tone === "danger"
                    ? "ovpt-auth-gate__alert ovpt-auth-gate__alert--danger"
                    : "ovpt-auth-gate__alert ovpt-auth-gate__alert--warn"
                }
                role={retryFeedback.tone === "danger" ? "alert" : "status"}
                data-testid="remote-auth-retry-feedback"
              >
                <Icon name="alert" />
                <span>{retryFeedback.text}</span>
              </div>
            ) : null}

            {authStatus.auth_mode === "password" ? (
              <form
                className="remote-auth-form"
                onSubmit={(event) => {
                  void handlePasswordSubmit(event);
                }}
                noValidate
                data-testid="remote-auth-password-form"
              >
                <div className="remote-auth-field">
                  <label htmlFor={USERNAME_INPUT_ID} className="remote-auth-label">
                    Identifiant
                  </label>
                  <input
                    ref={usernameRef}
                    id={USERNAME_INPUT_ID}
                    name="username"
                    type="text"
                    className="remote-auth-input"
                    autoComplete="username"
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    enterKeyHint="next"
                    required
                    value={username}
                    aria-invalid={usernameHasError ? "true" : "false"}
                    aria-describedby={usernameHasError ? ERROR_ALERT_ID : undefined}
                    onChange={(event) => {
                      setUsername(event.currentTarget.value);
                      if (invalidField === "username") {
                        setInvalidField(null);
                        setErrorMessage(null);
                      }
                    }}
                  />
                </div>

                <div className="remote-auth-field">
                  <label htmlFor={PASSWORD_INPUT_ID} className="remote-auth-label">
                    Mot de passe
                  </label>
                  <div className="remote-auth-password-row">
                    <input
                      ref={passwordRef}
                      id={PASSWORD_INPUT_ID}
                      name="password"
                      type={showPassword ? "text" : "password"}
                      className="remote-auth-input"
                      autoComplete="current-password"
                      spellCheck={false}
                      autoCapitalize="none"
                      autoCorrect="off"
                      enterKeyHint="done"
                      required
                      value={password}
                      aria-invalid={passwordHasError ? "true" : "false"}
                      aria-describedby={passwordHasError ? ERROR_ALERT_ID : undefined}
                      onChange={(event) => {
                        setPassword(event.currentTarget.value);
                        if (invalidField === "password") {
                          setInvalidField(null);
                          setErrorMessage(null);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="remote-auth-toggle"
                      aria-pressed={showPassword}
                      aria-controls={PASSWORD_INPUT_ID}
                      aria-label={
                        showPassword ? "Masquer le mot de passe" : "Afficher le mot de passe"
                      }
                      data-testid="remote-auth-password-toggle"
                      onClick={() => {
                        setShowPassword((current) => !current);
                      }}
                    >
                      {showPassword ? (
                        <EyeOff size={15} strokeWidth={1.85} aria-hidden="true" />
                      ) : (
                        <Eye size={15} strokeWidth={1.85} aria-hidden="true" />
                      )}
                      <span>{showPassword ? "Masquer" : "Afficher"}</span>
                    </button>
                  </div>
                </div>

                <div className="ovpt-auth-gate__actions">
                  <button
                    type="submit"
                    className="ovpt-auth-gate__cta"
                    disabled={submitting}
                    aria-busy={submitting}
                    data-testid="remote-auth-submit"
                  >
                    <LogIn size={16} strokeWidth={2} aria-hidden="true" />
                    <span>{submitting ? "Connexion en cours…" : "Se connecter"}</span>
                  </button>
                </div>
              </form>
            ) : authStatus.auth_mode === "one_time_code" ? (
              <form
                className="remote-auth-form"
                onSubmit={(event) => {
                  void handleOtpSubmit(event);
                }}
                noValidate
                data-testid="remote-auth-otp-form"
              >
                <div className="remote-auth-field">
                  <label htmlFor={OTP_INPUT_ID} className="remote-auth-label">
                    Code à usage unique
                  </label>
                  <p id={OTP_HINT_ID} className="remote-auth-hint">
                    Copiez-collez le code affiché par l’hôte distant. Il expire automatiquement
                    après son délai de validité.
                  </p>
                  <input
                    ref={codeRef}
                    id={OTP_INPUT_ID}
                    name="one-time-code"
                    type="text"
                    inputMode="text"
                    className="remote-auth-input remote-auth-otp-input"
                    autoComplete="one-time-code"
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    enterKeyHint="done"
                    required
                    value={oneTimeCode}
                    aria-invalid={codeHasError ? "true" : "false"}
                    aria-describedby={otpDescribedBy}
                    onChange={(event) => {
                      setOneTimeCode(event.currentTarget.value);
                      if (invalidField === "code") {
                        setInvalidField(null);
                        setErrorMessage(null);
                      }
                    }}
                  />
                </div>

                <div className="ovpt-auth-gate__actions">
                  <button
                    type="submit"
                    className="ovpt-auth-gate__cta"
                    disabled={submitting}
                    aria-busy={submitting}
                    data-testid="remote-auth-submit"
                  >
                    <KeyRound size={16} strokeWidth={2} aria-hidden="true" />
                    <span>{submitting ? "Vérification en cours…" : "Valider le code"}</span>
                  </button>
                </div>
              </form>
            ) : authStatus.auth_mode === "oidc" ? (
              <div className="ovpt-auth-gate__actions" data-testid="remote-auth-oidc-panel">
                {isOidcLoading ? (
                  <>
                    <div
                      className="ovpt-auth-gate__loading"
                      role="status"
                      aria-live="polite"
                      data-testid="remote-auth-sso-loading"
                    >
                      <span className="ovpt-auth-gate__spinner" aria-hidden="true" />
                      <span>Vérification de votre session OVPT SSO…</span>
                    </div>
                    <button
                      type="button"
                      className="remote-auth-secondary-action"
                      onClick={handleOidcLogin}
                      data-testid="remote-auth-oidc-manual-fallback"
                    >
                      <ShieldCheck size={16} strokeWidth={2} aria-hidden="true" />
                      <span>Continuer manuellement avec OVPT SSO</span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="ovpt-auth-gate__cta"
                    onClick={handleOidcLogin}
                    data-testid="remote-auth-oidc-button"
                  >
                    <ShieldCheck size={17} strokeWidth={2} aria-hidden="true" />
                    <span>Se connecter avec OVPT SSO</span>
                  </button>
                )}
              </div>
            ) : (
              <div className="ovpt-auth-gate__actions" data-testid="remote-auth-proxy-panel">
                {authStatus.auth_mode === "persistent_confined_ui" &&
                safeWorkspaceReturnUrl !== null ? (
                  <a
                    href={safeWorkspaceReturnUrl}
                    rel="noopener noreferrer"
                    className="ovpt-auth-gate__cta"
                    data-testid="remote-auth-workspace-return-link"
                  >
                    Rouvrir mon espace dans AI-Guard
                  </a>
                ) : null}
                <button
                  type="button"
                  className={
                    authStatus.auth_mode === "persistent_confined_ui" &&
                    safeWorkspaceReturnUrl !== null
                      ? "remote-auth-secondary-action"
                      : "ovpt-auth-gate__cta"
                  }
                  disabled={checkingSession}
                  aria-busy={checkingSession}
                  onClick={() => {
                    void handleRetryStatusClick();
                  }}
                  data-testid="remote-auth-retry-button"
                >
                  <RefreshCw size={16} strokeWidth={2} aria-hidden="true" />
                  <span>{checkingSession ? "Vérification en cours…" : "Vérifier la session"}</span>
                </button>
              </div>
            )}
          </div>

          <footer className="ovpt-auth-gate__footer">
            Authentification unique souveraine · OVPT Identity — aucun identifiant stocké dans le
            navigateur.
          </footer>
        </main>
      </div>
    </div>
  );
}
