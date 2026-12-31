// SPDX-License-Identifier: Apache-2.0
// M328 bilingual resilience proof: verifies core Unleash chrome, auth gate, navigation,
// modals/popovers, primitives, and settings tabs work identically in FR and EN using ONLY data-testid.

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LanguageSelector } from "../components/LanguageSelector";
import { RemoteAuthGate } from "../components/RemoteAuthGate";
import { ShellNavigation } from "../components/ShellNavigation";
import { SmartField } from "../components/SmartField";
import { SpaceErrorBoundary } from "../components/SpaceErrorBoundary";
import { TopBar } from "../components/TopBar";
import { VersionBadge } from "../components/VersionBadge";
import { EmptyState } from "../components/ui/EmptyState";
import { ToastProvider, useToast } from "../components/ui/ToastProvider";
import { I18nProvider, setActiveLocale, type SupportedLocaleCode } from "../i18n";
import type { WebAuthStatus } from "../ipc/webBridge";
import { SpaceSubNav } from "../spaces/shared";

function buildAuthStatus(mode: WebAuthStatus["auth_mode"], authenticated: boolean): WebAuthStatus {
  return {
    auth_mode: mode,
    authenticated,
    actor_label: authenticated ? "oidc:operator" : null,
    csrf_token: authenticated ? "csrf-test-token" : null,
    unauthenticated_remote_warning: false,
    remote_mode: mode !== "none",
    secure_context_required_for_clipboard: false,
    capabilities: {
      secret_write_only: true,
      remote_oauth: false,
    },
  };
}

function ThrowingChild(): never {
  throw new Error("boom");
}

function ToastTriggerHarness() {
  const { notify } = useToast();
  return (
    <button
      type="button"
      data-testid="bilingual-toast-trigger"
      onClick={() => {
        notify({ title: "Saved", tone: "success", durationMs: 0 });
      }}
    >
      Trigger
    </button>
  );
}

describe("M328 bilingual FR + EN data-testid resilience", () => {
  afterEach(() => {
    cleanup();
    setActiveLocale("fr");
  });

  const locales: readonly SupportedLocaleCode[] = ["fr", "en"];

  it.each(locales)(
    "executes RemoteAuthGate password + OTP flows in locale=%s using strictly data-testid",
    async (locale) => {
      setActiveLocale(locale);
      const user = userEvent.setup();
      const onSubmit = vi.fn().mockResolvedValue(buildAuthStatus("password", true));
      const onAuthenticated = vi.fn();

      const { rerender } = render(
        <I18nProvider>
          <RemoteAuthGate
            authStatus={buildAuthStatus("password", false)}
            theme="light"
            onToggleTheme={vi.fn()}
            onSubmitLogin={onSubmit}
            onAuthenticated={onAuthenticated}
            onRetryStatus={vi.fn()}
          />
        </I18nProvider>,
      );

      expect(screen.getByTestId("remote-auth-gate")).toBeInTheDocument();
      expect(screen.getByTestId("remote-auth-header")).toBeInTheDocument();
      expect(screen.getByTestId("remote-auth-main")).toBeInTheDocument();
      expect(screen.getByTestId("remote-auth-language-selector")).toBeInTheDocument();
      expect(screen.getByTestId("remote-auth-theme-toggle")).toBeInTheDocument();

      // Empty submit triggers deterministic error alert via data-testid
      await user.click(screen.getByTestId("remote-auth-submit"));
      expect(screen.getByTestId("remote-auth-error")).toBeInTheDocument();

      await user.type(screen.getByTestId("remote-auth-username-input"), "operator");
      await user.type(screen.getByTestId("remote-auth-password-input"), "secret-pass");
      await user.click(screen.getByTestId("remote-auth-password-toggle"));
      await user.click(screen.getByTestId("remote-auth-submit"));
      expect(onSubmit).toHaveBeenCalledWith({
        username: "operator",
        password: "secret-pass",
      });

      // OTP mode using strictly data-testid
      rerender(
        <I18nProvider>
          <RemoteAuthGate
            authStatus={buildAuthStatus("one_time_code", false)}
            theme="dark"
            onSubmitLogin={onSubmit}
            onAuthenticated={onAuthenticated}
            onRetryStatus={vi.fn()}
          />
        </I18nProvider>,
      );
      expect(screen.getByTestId("remote-auth-otp-form")).toBeInTheDocument();
      await user.type(screen.getByTestId("remote-auth-otp-input"), "123456");
      await user.click(screen.getByTestId("remote-auth-submit"));
      expect(onSubmit).toHaveBeenCalledWith({ code: "123456" });
    },
  );

  it.each(locales)(
    "operates TopBar, ShellNavigation, App Switcher, VersionBadge, LanguageSelector, SmartField, EmptyState, ToastProvider, and SpaceErrorBoundary in locale=%s using strictly data-testid",
    async (locale) => {
      setActiveLocale(locale);
      const user = userEvent.setup();
      const onSelectSpace = vi.fn();
      const onPalette = vi.fn();
      const onMenu = vi.fn();
      const onCreate = vi.fn();
      const onFieldChange = vi.fn();
      const onReturnHome = vi.fn();
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        render(
          <I18nProvider>
            <ToastProvider>
              <TopBar
                projects={[
                  {
                    id: "proj-1",
                    name: "Atlas",
                    description: "Workspace project",
                    weight: 1,
                    primaryRootPath: null,
                    sources: [],
                    repositories: [],
                    revision: 1,
                  },
                ]}
                workspaces={[]}
                projectId="proj-1"
                workspace={null}
                onSelect={vi.fn()}
                onCreate={onCreate}
                onMenu={onMenu}
                navExpanded
                onPalette={onPalette}
                onStartTour={vi.fn()}
                theme="light"
                onTheme={vi.fn()}
                status="connected"
                statusClass="badge badge-success"
                diagnostics={null}
                projectsError={false}
                workspacesError={false}
                liveStatus="connected"
                remoteSession={buildAuthStatus("oidc", true)}
                onLogout={vi.fn()}
              />
              <ShellNavigation
                active="overview"
                narrow={false}
                expanded
                onSelect={onSelectSpace}
                onClose={vi.fn()}
              />
              <LanguageSelector testId="bilingual-lang-selector" />
              <VersionBadge
                version={{
                  product: "unleash",
                  version: "26.12.29",
                  release: "v26.12.29",
                  revision: "9fb36c01",
                }}
              />
              <SmartField
                testId="bilingual-smart-field"
                label="Target"
                value="a"
                options={[
                  { value: "a", label: "Alpha" },
                  { value: "b", label: "Beta" },
                ]}
                onValueChange={onFieldChange}
              />
              <EmptyState testId="bilingual-empty-state" title="No data" />
              <SpaceSubNav
                testId="settings-subnav-security"
                label={locale === "fr" ? "Réglages de sécurité" : "Security settings"}
                activeId="guard_isolation"
                onChange={vi.fn()}
                items={[
                  {
                    id: "guard_isolation",
                    label: locale === "fr" ? "Protection" : "Protection",
                  },
                  {
                    id: "secrets",
                    label: locale === "fr" ? "Coffre de secrets" : "Secrets vault",
                  },
                ]}
              />
              <ToastTriggerHarness />
              <SpaceErrorBoundary spaceLabel="Overview" onReturnHome={onReturnHome}>
                <ThrowingChild />
              </SpaceErrorBoundary>
            </ToastProvider>
          </I18nProvider>,
        );

        // TopBar controls
        expect(screen.getByTestId("topbar-header")).toBeInTheDocument();
        await user.click(screen.getByTestId("topbar-nav-menu-btn"));
        expect(onMenu).toHaveBeenCalledTimes(1);
        await user.click(screen.getByTestId("topbar-command-palette-btn"));
        expect(onPalette).toHaveBeenCalledTimes(1);

        // Context popover + new project button
        await user.click(screen.getByTestId("shell-context-trigger"));
        expect(screen.getByTestId("shell-context-popover")).toBeInTheDocument();
        expect(screen.getByTestId("top-bar-field-active-project-input")).toBeInTheDocument();
        await user.click(screen.getByTestId("topbar-new-project-trigger"));
        expect(onCreate).toHaveBeenCalledTimes(1);

        // TopBar utility chrome (tour, theme, actor menu, logout)
        expect(screen.getByTestId("topbar-tour-trigger")).toBeInTheDocument();
        expect(screen.getByTestId("theme-toggle")).toBeInTheDocument();
        await user.click(screen.getByTestId("remote-actor-badge"));
        expect(screen.getByTestId("human-user-menu")).toBeInTheDocument();
        expect(screen.getByTestId("remote-logout-button")).toBeInTheDocument();

        // Sidebar navigation tabs (all 12 destinations addressable by data-testid in FR & EN)
        expect(screen.getByTestId("shell-nav")).toBeInTheDocument();
        expect(screen.getByTestId("shell-nav-tablist")).toBeInTheDocument();
        for (const dest of [
          "chat",
          "overview",
          "workflows",
          "conversations",
          "agents",
          "knowledge",
          "activity",
          "reports",
          "skills",
          "connectors",
          "workspaces",
          "settings",
        ]) {
          expect(screen.getByTestId(`shell-nav-tab-${dest}`)).toBeInTheDocument();
        }
        await user.click(screen.getByTestId("shell-nav-tab-workflows"));
        expect(onSelectSpace).toHaveBeenCalledWith("workflows");

        // Language selector
        expect(screen.getByTestId("bilingual-lang-selector")).toBeInTheDocument();
        await user.click(screen.getByTestId("bilingual-lang-selector-trigger"));
        expect(screen.getByTestId("bilingual-lang-selector-menu")).toBeInTheDocument();
        expect(screen.getByTestId("bilingual-lang-selector-option-fr")).toBeInTheDocument();
        expect(screen.getByTestId("bilingual-lang-selector-option-en")).toBeInTheDocument();

        // VersionBadge popover & close button
        const versionButtons = screen.getAllByTestId("ovpt-version-badge");
        const firstVersionButton = versionButtons[0];
        expect(firstVersionButton).toBeDefined();
        if (firstVersionButton) {
          await user.click(firstVersionButton);
        }
        expect(screen.getByTestId("ovpt-version-popover")).toBeInTheDocument();
        await user.click(screen.getByTestId("ovpt-version-close"));

        // SmartField, EmptyState, SpaceSubNav, ToastProvider, SpaceErrorBoundary
        expect(screen.getByTestId("bilingual-smart-field-input")).toBeInTheDocument();
        expect(screen.getByTestId("bilingual-empty-state")).toBeInTheDocument();
        expect(screen.getByTestId("settings-subnav-security")).toBeInTheDocument();
        expect(
          screen.getByTestId("settings-subnav-security-item-guard_isolation"),
        ).toBeInTheDocument();
        expect(screen.getByTestId("settings-subnav-security-item-secrets")).toBeInTheDocument();
        await user.click(screen.getByTestId("bilingual-toast-trigger"));
        expect(screen.getByTestId("toast-item-1")).toBeInTheDocument();
        await user.click(screen.getByTestId("toast-close-1"));
        expect(screen.queryByTestId("toast-item-1")).not.toBeInTheDocument();

        expect(screen.getByTestId("space-error-boundary-alert")).toBeInTheDocument();
        await user.click(screen.getByTestId("space-error-boundary-btn-return-home"));
        expect(onReturnHome).toHaveBeenCalledTimes(1);
      } finally {
        consoleErrorSpy.mockRestore();
      }
    },
  );
});
