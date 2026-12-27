// SPDX-License-Identifier: Apache-2.0

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrandLogo } from "../components/BrandLogo";
import {
  buildCanonicalUrl,
  formatUnleashPageTitle,
  parseUnleashRoute,
  pushUnleashRoute,
  replaceUnleashRoute,
  type Destination,
} from "../ipc/router";
import {
  DEFAULT_THEME_PREFERENCE,
  isAllowedThemeOrigin,
  OVPT_THEME_COOKIE_NAME,
  OVPT_THEME_STORAGE_KEY,
  readThemePreference,
  resolveThemePreference,
  subscribeOvptThemeBridge,
  THEME_PREFERENCE_KEY,
  writeThemePreference,
} from "../ipc/uiPreferences";

const TITLE_GATE_RE = /^OVPT · Unleash( — .+)?$/;
const PROXY_BASE_PATH = "/ui-proxy/workspaces/ws-1";

function clearThemeState(): void {
  window.localStorage.removeItem(THEME_PREFERENCE_KEY);
  window.localStorage.removeItem(OVPT_THEME_STORAGE_KEY);
  document.cookie = `${OVPT_THEME_COOKIE_NAME}=; Path=/; Max-Age=0`;
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-theme-preference");
  delete window.OvptTheme;
}

describe("OVPT v2 — Routeur History API (UX-30)", () => {
  it("résout / vers /chat en mode AI-Guard (defaultToChat) et /overview sinon", () => {
    const aiGuardRoot = parseUnleashRoute(
      { pathname: "/", search: "", hash: "" },
      { defaultToChat: true },
    );
    expect(aiGuardRoot.destination).toBe("chat");
    expect(aiGuardRoot.canonicalPath).toBe("/chat");
    expect(aiGuardRoot.wasLegacy).toBe(false);

    const standardRoot = parseUnleashRoute(
      { pathname: "/", search: "", hash: "" },
      { defaultToChat: false },
    );
    expect(standardRoot.destination).toBe("overview");
    expect(standardRoot.canonicalPath).toBe("/overview");
    expect(standardRoot.wasLegacy).toBe(false);
  });

  it("parse et reconstruit 100 % des routes canoniques UX-30", () => {
    const cases: ReadonlyArray<{
      readonly pathname: string;
      readonly destination: Destination;
      readonly itemId: string | null;
      readonly subView: string | null;
      readonly canonicalPath: string;
    }> = [
      {
        pathname: "/chat",
        destination: "chat",
        itemId: null,
        subView: null,
        canonicalPath: "/chat",
      },
      {
        pathname: "/chat/thread-42",
        destination: "chat",
        itemId: "thread-42",
        subView: null,
        canonicalPath: "/chat/thread-42",
      },
      {
        pathname: "/overview",
        destination: "overview",
        itemId: null,
        subView: null,
        canonicalPath: "/overview",
      },
      {
        pathname: "/workflows",
        destination: "workflows",
        itemId: null,
        subView: null,
        canonicalPath: "/workflows",
      },
      {
        pathname: "/workflows/wf-101",
        destination: "workflows",
        itemId: "wf-101",
        subView: null,
        canonicalPath: "/workflows/wf-101",
      },
      {
        pathname: "/workflows/runs/run-999",
        destination: "workflows",
        itemId: "run-999",
        subView: "runs",
        canonicalPath: "/workflows/runs/run-999",
      },
      {
        pathname: "/automations",
        destination: "automations",
        itemId: null,
        subView: null,
        canonicalPath: "/automations",
      },
      {
        pathname: "/conversations",
        destination: "conversations",
        itemId: null,
        subView: null,
        canonicalPath: "/conversations",
      },
      {
        pathname: "/conversations/mission-7",
        destination: "conversations",
        itemId: "mission-7",
        subView: null,
        canonicalPath: "/conversations/mission-7",
      },
      {
        pathname: "/agents",
        destination: "agents",
        itemId: null,
        subView: null,
        canonicalPath: "/agents",
      },
      {
        pathname: "/agents/agent-n2",
        destination: "agents",
        itemId: "agent-n2",
        subView: null,
        canonicalPath: "/agents/agent-n2",
      },
      {
        pathname: "/knowledge",
        destination: "knowledge",
        itemId: null,
        subView: null,
        canonicalPath: "/knowledge",
      },
      {
        pathname: "/activity",
        destination: "activity",
        itemId: null,
        subView: null,
        canonicalPath: "/activity",
      },
      {
        pathname: "/activity/terminals/term-12",
        destination: "activity",
        itemId: "term-12",
        subView: "terminals",
        canonicalPath: "/activity/terminals/term-12",
      },
      {
        pathname: "/reports",
        destination: "reports",
        itemId: null,
        subView: null,
        canonicalPath: "/reports",
      },
      {
        pathname: "/reports/rep-2026",
        destination: "reports",
        itemId: "rep-2026",
        subView: null,
        canonicalPath: "/reports/rep-2026",
      },
      {
        pathname: "/skills",
        destination: "skills",
        itemId: null,
        subView: null,
        canonicalPath: "/skills",
      },
      {
        pathname: "/skills/skill-audit",
        destination: "skills",
        itemId: "skill-audit",
        subView: null,
        canonicalPath: "/skills/skill-audit",
      },
      {
        pathname: "/connectors",
        destination: "connectors",
        itemId: null,
        subView: null,
        canonicalPath: "/connectors",
      },
      {
        pathname: "/workspaces",
        destination: "workspaces",
        itemId: null,
        subView: null,
        canonicalPath: "/workspaces",
      },
      {
        pathname: "/settings",
        destination: "settings",
        itemId: null,
        subView: null,
        canonicalPath: "/settings",
      },
      {
        pathname: "/settings/models",
        destination: "settings",
        itemId: null,
        subView: "models",
        canonicalPath: "/settings/models",
      },
      {
        pathname: "/settings/security",
        destination: "settings",
        itemId: null,
        subView: "security",
        canonicalPath: "/settings/security",
      },
      {
        pathname: "/settings/security/guard",
        destination: "settings",
        itemId: null,
        subView: "security/guard",
        canonicalPath: "/settings/security/guard",
      },
      {
        pathname: "/settings/security/secrets",
        destination: "settings",
        itemId: null,
        subView: "security/secrets",
        canonicalPath: "/settings/security/secrets",
      },
      {
        pathname: "/settings/security/connectors",
        destination: "settings",
        itemId: null,
        subView: "security/connectors",
        canonicalPath: "/settings/security/connectors",
      },
      {
        pathname: "/settings/capacity",
        destination: "settings",
        itemId: null,
        subView: "capacity",
        canonicalPath: "/settings/capacity",
      },
      {
        pathname: "/settings/system",
        destination: "settings",
        itemId: null,
        subView: "system",
        canonicalPath: "/settings/system",
      },
      {
        pathname: "/settings/system/backups",
        destination: "settings",
        itemId: null,
        subView: "system/backups",
        canonicalPath: "/settings/system/backups",
      },
      {
        pathname: "/settings/system/display",
        destination: "settings",
        itemId: null,
        subView: "system/display",
        canonicalPath: "/settings/system/display",
      },
      {
        pathname: "/settings/system/maintenance",
        destination: "settings",
        itemId: null,
        subView: "system/maintenance",
        canonicalPath: "/settings/system/maintenance",
      },
    ];

    for (const tc of cases) {
      const parsed = parseUnleashRoute({ pathname: tc.pathname, search: "", hash: "" });
      expect(parsed.destination).toBe(tc.destination);
      expect(parsed.itemId).toBe(tc.itemId);
      expect(parsed.subView).toBe(tc.subView);
      expect(parsed.canonicalPath).toBe(tc.canonicalPath);
      expect(parsed.wasLegacy).toBe(false);
      expect(buildCanonicalUrl(parsed, "")).toBe(tc.canonicalPath);
    }
  });

  it("redirige proprement les formats legacy #space, #view=, ?space= et ?view= sans résidu", () => {
    const hashSpace = parseUnleashRoute({ pathname: "/", search: "", hash: "#skills/sk-1" });
    expect(hashSpace.wasLegacy).toBe(true);
    expect(hashSpace.destination).toBe("skills");
    expect(hashSpace.itemId).toBe("sk-1");
    expect(hashSpace.canonicalPath).toBe("/skills/sk-1");

    const hashView = parseUnleashRoute({
      pathname: "/",
      search: "",
      hash: "#view=settings/models&q=astra",
    });
    expect(hashView.wasLegacy).toBe(true);
    expect(hashView.destination).toBe("settings");
    expect(hashView.subView).toBe("models");
    expect(hashView.query.get("q")).toBe("astra");
    const hashViewUrl = buildCanonicalUrl(hashView, "");
    expect(hashViewUrl).toBe("/settings/models?q=astra");
    expect(hashViewUrl).not.toContain("#");
    expect(hashViewUrl).not.toContain("view=");

    const querySpace = parseUnleashRoute({
      pathname: "/",
      search: "?space=reports/rep-9&filter=recent",
      hash: "",
    });
    expect(querySpace.wasLegacy).toBe(true);
    expect(querySpace.destination).toBe("reports");
    expect(querySpace.itemId).toBe("rep-9");
    expect(buildCanonicalUrl(querySpace, "")).toBe("/reports/rep-9?filter=recent");

    const queryView = parseUnleashRoute({
      pathname: "/",
      search: "?view=workflows/runs/r-77&tab=steps",
      hash: "",
    });
    expect(queryView.wasLegacy).toBe(true);
    expect(queryView.destination).toBe("workflows");
    expect(queryView.subView).toBe("runs");
    expect(queryView.itemId).toBe("r-77");
    expect(buildCanonicalUrl(queryView, "")).toBe("/workflows/runs/r-77?tab=steps");

    // Le jeton de lancement interne #unleash_launch= ne doit pas être confondu avec une route legacy.
    const launchFragment = parseUnleashRoute(
      { pathname: "/chat", search: "", hash: "#unleash_launch=abc123" },
      { defaultToChat: true },
    );
    expect(launchFragment.wasLegacy).toBe(false);
    expect(launchFragment.destination).toBe("chat");
  });

  it("gère basePath=/ui-proxy/workspaces/ws-1 avec pushState et replaceState", () => {
    const parsed = parseUnleashRoute(
      {
        pathname: `${PROXY_BASE_PATH}/workflows/runs/run-55`,
        search: "?tab=events",
        hash: "",
      },
      { basePath: PROXY_BASE_PATH },
    );
    expect(parsed.destination).toBe("workflows");
    expect(parsed.subView).toBe("runs");
    expect(parsed.itemId).toBe("run-55");
    expect(parsed.canonicalPath).toBe("/workflows/runs/run-55");
    expect(buildCanonicalUrl(parsed, PROXY_BASE_PATH)).toBe(
      `${PROXY_BASE_PATH}/workflows/runs/run-55?tab=events`,
    );

    const pushState = vi.fn();
    const replaceState = vi.fn();
    const pushedUrl = pushUnleashRoute(
      { destination: "chat", itemId: "t-7" },
      PROXY_BASE_PATH,
      { pushState },
      { pathname: `${PROXY_BASE_PATH}/overview`, search: "", hash: "" },
    );
    expect(pushedUrl).toBe(`${PROXY_BASE_PATH}/chat/t-7`);
    expect(pushState).toHaveBeenCalledWith(null, "", `${PROXY_BASE_PATH}/chat/t-7`);

    const replacedUrl = replaceUnleashRoute(
      { destination: "settings", subView: "system/display" },
      PROXY_BASE_PATH,
      { replaceState },
    );
    expect(replacedUrl).toBe(`${PROXY_BASE_PATH}/settings/system/display`);
    expect(replaceState).toHaveBeenCalledWith(
      null,
      "",
      `${PROXY_BASE_PATH}/settings/system/display`,
    );
  });

  it("formatUnleashPageTitle respecte strictement ^OVPT · Unleash( — .+)?$", () => {
    const allDestinations: readonly Destination[] = [
      "chat",
      "overview",
      "workflows",
      "automations",
      "conversations",
      "agents",
      "knowledge",
      "activity",
      "reports",
      "skills",
      "connectors",
      "workspaces",
      "settings",
    ];
    expect(formatUnleashPageTitle(null)).toBe("OVPT · Unleash");
    expect(formatUnleashPageTitle()).toMatch(TITLE_GATE_RE);
    for (const dest of allDestinations) {
      const title = formatUnleashPageTitle(dest);
      expect(title).toMatch(TITLE_GATE_RE);
      expect(title.startsWith("OVPT · Unleash — ")).toBe(true);
    }
  });
});

describe("OVPT v2 — Préférences de thème & synchronisation window.OvptTheme (UX-05)", () => {
  beforeEach(() => {
    clearThemeState();
  });

  afterEach(() => {
    clearThemeState();
    vi.restoreAllMocks();
  });

  it("initialise le thème par défaut à light lorsqu'aucune préférence n'est stockée", () => {
    expect(DEFAULT_THEME_PREFERENCE).toBe("light");
    expect(readThemePreference()).toBe("light");
    expect(resolveThemePreference(null, true)).toBe("light");
    expect(resolveThemePreference("system", true)).toBe("dark");
    expect(resolveThemePreference("dark", false)).toBe("dark");
    expect(resolveThemePreference("light", true)).toBe("light");
  });

  it("synchronise écriture et lecture avec window.OvptTheme, cookie ovpt_theme et unleash.gui.theme", () => {
    const setPreference = vi.fn().mockReturnValue({ theme: "dark", preference: "dark" });
    const getPreference = vi.fn().mockReturnValue("dark");
    window.OvptTheme = { setPreference, getPreference };

    writeThemePreference("dark");

    expect(setPreference).toHaveBeenCalledWith("dark");
    expect(window.localStorage.getItem(THEME_PREFERENCE_KEY)).toBe("dark");
    expect(window.localStorage.getItem(OVPT_THEME_STORAGE_KEY)).toBe("dark");
    expect(readThemePreference()).toBe("dark");

    delete window.OvptTheme;
    writeThemePreference("light");
    expect(document.cookie).toContain(`${OVPT_THEME_COOKIE_NAME}=light`);
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(readThemePreference()).toBe("light");
  });

  it("valide les origines postMessage et synchronise ovpt:theme / ovpt:theme-change", () => {
    expect(isAllowedThemeOrigin("https://ai-guard.qa.k8s.home.arpa")).toBe(true);
    expect(isAllowedThemeOrigin("https://aifm.dev.k8s.home.arpa")).toBe(true);
    expect(isAllowedThemeOrigin("https://hector.demo.ovpt.ai")).toBe(true);
    expect(isAllowedThemeOrigin("http://localhost:5173")).toBe(true);
    expect(isAllowedThemeOrigin("https://evil.example.com")).toBe(false);
    expect(isAllowedThemeOrigin("null")).toBe(false);

    const onChange = vi.fn();
    const unsubscribe = subscribeOvptThemeBridge(onChange);

    // Origine malveillante rejetée
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "https://evil.example.com",
        data: { type: "ovpt:theme-change", theme: "dark" },
      }),
    );
    expect(onChange).not.toHaveBeenCalled();
    expect(readThemePreference()).toBe("light");

    // Origine autorisée ovpt:theme-change
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "https://ai-guard.qa.k8s.home.arpa",
        data: { type: "ovpt:theme-change", theme: "dark" },
      }),
    );
    expect(onChange).toHaveBeenCalledWith({ theme: "dark", preference: "dark" });
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(window.localStorage.getItem(THEME_PREFERENCE_KEY)).toBe("dark");
    expect(window.localStorage.getItem(OVPT_THEME_STORAGE_KEY)).toBe("dark");

    // Origine autorisée ovpt:theme
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "https://aifm.dev.k8s.home.arpa",
        data: { type: "ovpt:theme", theme: "light" },
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith({ theme: "light", preference: "light" });
    expect(document.documentElement.dataset.theme).toBe("light");

    unsubscribe();
  });
});

describe("OVPT v2 — BrandLogo officiel (ovpt.official-logos.v3, 0 SVG synthétique)", () => {
  afterEach(() => {
    cleanup();
    document.querySelector('meta[name="unleash-base-path"]')?.remove();
  });

  it("rend les logos officiels WebP/PNG Light et Dark sans aucun SVG synthétique", () => {
    const { container, rerender } = render(<BrandLogo theme="light" />);
    expect(container.querySelector("svg")).toBeNull();

    const sourceLight = container.querySelector("picture > source");
    const imgLight = screen.getByRole("img", { name: "OVPT · Unleash" });
    expect(sourceLight).toHaveAttribute("type", "image/webp");
    expect(sourceLight).toHaveAttribute("srcset", "/logos/unleash-light.webp");
    expect(imgLight).toHaveAttribute("src", "/logos/unleash-light.png");
    expect(imgLight).toHaveAttribute("decoding", "async");
    const forbiddenExternalPrefix = ["", "Volumes", "personal_folder", "logo"].join("/");
    expect(imgLight.getAttribute("src")).not.toContain(forbiddenExternalPrefix);

    rerender(<BrandLogo theme="dark" size="lg" showProductLabel />);
    expect(container.querySelector("svg")).toBeNull();
    const sourceDark = container.querySelector("picture > source");
    const imgDark = screen.getByRole("img", { name: "OVPT · Unleash" });
    expect(sourceDark).toHaveAttribute("srcset", "/logos/unleash-dark.webp");
    expect(imgDark).toHaveAttribute("src", "/logos/unleash-dark.png");
    expect(imgDark).toHaveAttribute("height", "44");
    expect(container).toHaveTextContent("Unleash");
  });

  it("préfixe automatiquement les chemins de logos avec readWebBasePath()", () => {
    const meta = document.createElement("meta");
    meta.setAttribute("name", "unleash-base-path");
    meta.setAttribute("content", PROXY_BASE_PATH);
    document.head.appendChild(meta);

    const { container } = render(<BrandLogo theme="dark" size="sm" />);
    const source = container.querySelector("picture > source");
    const img = screen.getByRole("img", { name: "OVPT · Unleash" });
    expect(source).toHaveAttribute("srcset", `${PROXY_BASE_PATH}/logos/unleash-dark.webp`);
    expect(img).toHaveAttribute("src", `${PROXY_BASE_PATH}/logos/unleash-dark.png`);
    expect(img).toHaveAttribute("height", "24");
  });
});
