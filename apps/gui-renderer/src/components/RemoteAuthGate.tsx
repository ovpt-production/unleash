// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useMemo, useRef, useState, type SyntheticEvent } from "react";
import { Eye, EyeOff, KeyRound, LogIn, RefreshCw, ShieldCheck } from "lucide-react";
import {
  appendUiLocalesParam,
  hasExplicitLocalePreference,
  useI18n,
  type TranslationParams,
} from "../i18n";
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
import { LanguageSelector } from "./LanguageSelector";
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
  t: (key: string, params?: TranslationParams) => string,
): { readonly kind: Exclude<AuthErrorKind, null>; readonly message: string } {
  const status = readHttpErrorStatus(error);
  const details = extractErrorDetails(error);
  if (status === 429 || /trop de tentatives|rate.?limit/i.test(details.message)) {
    return {
      kind: "rate_limited",
      message: details.message.length > 0 ? details.message : t("auth.error.rateLimited"),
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
          ? t("auth.error.serviceUnavailableDetail", { detail: details.message })
          : t("auth.error.serviceUnavailable"),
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

function describeAuthModeHeading(
  mode: WebAuthMode,
  t: (key: string) => string,
): { title: string; subtitle: string } {
  return {
    title: t(`auth.mode.${mode}.title`),
    subtitle: t(`auth.mode.${mode}.subtitle`),
  };
}

function describeLogoutPropagationNotice(
  propagation: WebLogoutRevocationPropagation | null,
  t: (key: string) => string,
): { readonly severity: "info" | "warning"; readonly text: string } | null {
  switch (propagation) {
    case null:
      return null;
    case "local_only":
      return { severity: "info", text: t("auth.logout.local_only") };
    case "confirmed":
      return { severity: "info", text: t("auth.logout.confirmed") };
    case "pending_propagation":
      return { severity: "warning", text: t("auth.logout.pending_propagation") };
    case "failed":
      return { severity: "warning", text: t("auth.logout.failed") };
    case "unconfirmed":
      return { severity: "warning", text: t("auth.logout.unconfirmed") };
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
  options: { readonly silent: boolean; readonly returnTo: string; readonly uiLocales?: string },
): string {
  const separator = baseLoginUrl.includes("?") ? "&" : "?";
  const encodedReturnTo = encodeURIComponent(options.returnTo);
  const rawUrl = options.silent
    ? `${baseLoginUrl}${separator}silent=1&return_to=${encodedReturnTo}`
    : `${baseLoginUrl}${separator}return_to=${encodedReturnTo}`;
  if (options.uiLocales) {
    return appendUiLocalesParam(rawUrl, options.uiLocales);
  }
  return rawUrl;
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
  const { locale, t } = useI18n();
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

  const heading = describeAuthModeHeading(authStatus.auth_mode, t);
  const safeEndSessionUrl =
    postLogoutEndSessionUrl !== null ? sanitizeHttpsUrl(postLogoutEndSessionUrl) : null;
  const logoutPropagationNotice = describeLogoutPropagationNotice(postLogoutPropagation, t);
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

  const oidcReturnErrorMessage = useMemo(() => {
    if (
      authStatus.auth_mode !== "oidc" ||
      authStatus.authenticated ||
      !urlQueryState.hasAuthError
    ) {
      return null;
    }
    if (urlQueryState.authErrorCode === "access_denied") {
      return t("auth.error.oidcAccessDenied");
    }
    return t("auth.error.oidcFailed");
  }, [
    authStatus.auth_mode,
    authStatus.authenticated,
    t,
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

  const resolvedUiLocales = hasExplicitLocalePreference() ? locale : undefined;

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
      ...(resolvedUiLocales ? { uiLocales: resolvedUiLocales } : {}),
    });
    navigateTo(silentUrl);
  }, [
    effectiveOidcLoginUrl,
    navigateTo,
    resolvedUiLocales,
    shouldAutoSilentSso,
    urlQueryState.currentRelPath,
  ]);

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
      setErrorMessage(t("auth.error.usernameRequired"));
      setErrorKind("invalid_credentials");
      setInvalidField("username");
      usernameRef.current?.focus();
      return;
    }
    if (password.length === 0) {
      setErrorMessage(t("auth.error.passwordRequired"));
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
      const classified = classifySubmitError(error, t("auth.error.invalidCredentials"), t);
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
      setErrorMessage(t("auth.error.otpRequired"));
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
      const classified = classifySubmitError(error, t("auth.error.otpInvalid"), t);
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
          text: t("auth.error.retryUnreachable"),
        });
      } else {
        setRetryFeedback({
          tone: "warning",
          text:
            authStatus.auth_mode === "persistent_confined_ui"
              ? t("auth.error.retryConfined")
              : t("auth.error.retryProxy"),
        });
      }
    } catch {
      setRetryFeedback({
        tone: "danger",
        text: t("auth.error.retryFailed"),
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
      returnTo: urlQueryState.currentRelPath,
      ...(resolvedUiLocales ? { uiLocales: resolvedUiLocales } : {}),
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

  const themeToggleLabel =
    theme === "light" ? t("topbar.themeDarkAria") : t("topbar.themeLightAria");

  return (
    <div
      className="ovpt-auth-gate"
      data-theme={theme}
      data-testid="remote-auth-gate"
      data-ovpt-auth-gate={visualState}
    >
      <div className="ovpt-auth-gate__container">
        <header className="remote-auth-topbar" data-testid="remote-auth-header">
          <div className="ovpt-auth-gate__brand">
            <BrandLogo theme={theme} size="md" />
          </div>
          <div className="remote-auth-topbar-actions">
            <LanguageSelector compact testId="remote-auth-language-selector" />
            {onToggleTheme ? (
              <button
                type="button"
                className="shell-icon-button"
                data-testid="remote-auth-theme-toggle"
                aria-label={themeToggleLabel}
                title={themeToggleLabel}
                onClick={onToggleTheme}
              >
                <ShellIcon name={theme === "light" ? "moon" : "sun"} />
              </button>
            ) : null}
          </div>
        </header>

        <main
          className="ovpt-auth-gate__card"
          aria-labelledby="remote-auth-heading"
          data-testid="remote-auth-main"
        >
          <div className="ovpt-auth-gate__body">
            <div className="remote-auth-header">
              <h1 id="remote-auth-heading" className="ovpt-auth-gate__title">
                {isOidcLoading ? t("auth.probe.pendingTitle") : heading.title}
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
                <span>{t("auth.sessionExpired")}</span>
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
                <p>{t("auth.endSessionNotice")}</p>
                <a
                  href={safeEndSessionUrl}
                  rel="noopener noreferrer"
                  className="remote-auth-secondary-action"
                  data-testid="oidc-end-session-link"
                >
                  {t("auth.endSessionLink")}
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
                <span>{t("auth.ssoFallbackNotice")}</span>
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
                    {t("auth.username")}
                  </label>
                  <input
                    ref={usernameRef}
                    id={USERNAME_INPUT_ID}
                    name="username"
                    type="text"
                    className="remote-auth-input"
                    data-testid="remote-auth-username-input"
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
                    {t("auth.password")}
                  </label>
                  <div className="remote-auth-password-row">
                    <input
                      ref={passwordRef}
                      id={PASSWORD_INPUT_ID}
                      name="password"
                      type={showPassword ? "text" : "password"}
                      className="remote-auth-input"
                      data-testid="remote-auth-password-input"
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
                      aria-label={showPassword ? t("auth.hidePassword") : t("auth.showPassword")}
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
                      <span>{showPassword ? t("auth.hide") : t("auth.show")}</span>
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
                    <span>{submitting ? t("auth.signingIn") : t("auth.signIn")}</span>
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
                    {t("auth.otpLabel")}
                  </label>
                  <p id={OTP_HINT_ID} className="remote-auth-hint">
                    {t("auth.otpHint")}
                  </p>
                  <input
                    ref={codeRef}
                    id={OTP_INPUT_ID}
                    name="one-time-code"
                    type="text"
                    inputMode="text"
                    className="remote-auth-input remote-auth-otp-input"
                    data-testid="remote-auth-otp-input"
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
                    <span>{submitting ? t("auth.verifying") : t("auth.validateCode")}</span>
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
                      <span>{t("auth.ssoChecking")}</span>
                    </div>
                    <button
                      type="button"
                      className="remote-auth-secondary-action"
                      onClick={handleOidcLogin}
                      data-testid="remote-auth-oidc-manual-fallback"
                    >
                      <ShieldCheck size={16} strokeWidth={2} aria-hidden="true" />
                      <span>{t("auth.ssoManualFallback")}</span>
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
                    <span>{t("auth.ssoSignIn")}</span>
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
                    {t("auth.reopenInAiGuard")}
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
                  <span>{checkingSession ? t("auth.verifying") : t("auth.checkSession")}</span>
                </button>
              </div>
            )}
          </div>

          <footer className="ovpt-auth-gate__footer">{t("auth.footer")}</footer>
        </main>
      </div>
    </div>
  );
}
