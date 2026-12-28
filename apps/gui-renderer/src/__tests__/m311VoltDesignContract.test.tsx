// SPDX-License-Identifier: Apache-2.0
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PersistentWorkspaceBanner } from "../components/PersistentWorkspaceBanner";
import { RemoteAuthGate } from "../components/RemoteAuthGate";
import { parseUnleashRoute } from "../ipc/router";
import type { WebAuthStatus } from "../ipc/webBridge";

const rendererRoot = resolve(process.cwd());
const repoRoot = process.env.UNLEASH_REPO_ROOT
  ? resolve(process.env.UNLEASH_REPO_ROOT)
  : resolve(rendererRoot, "../..");

const BANNED_V1_HEXES = [
  "#151713",
  "#161714",
  "#1c1f19",
  "#272b23",
  "#e2f471",
  "#d6ea56",
  "#c8de44",
  "#efffa1",
  "#171b07",
] as const;

const BANNED_PRIMARY_BLUES = ["#2563eb", "#3b82f6", "#1d4ed8", "#60a5fa"] as const;

const FORBIDDEN_TAILWIND_BLUE_CLASSES = [
  /\bbg-blue-\d+/,
  /\btext-blue-\d+/,
  /\bring-blue-\d+/,
  /\bborder-blue-\d+/,
  /\bbg-indigo-\d+/,
  /\btext-indigo-\d+/,
  /\bring-indigo-\d+/,
] as const;

function walkFiles(dir: string, allowedExts: Set<string>, skipTests = false): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (skipTests && (entry === "__tests__" || entry === "test")) {
      continue;
    }
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...walkFiles(full, allowedExts, skipTests));
    } else if (allowedExts.has(extname(entry))) {
      results.push(full);
    }
  }
  return results;
}

function relativeLuminance(hex: string): number {
  const normalized = hex.replace("#", "").trim();
  const value = Number.parseInt(normalized, 16);
  const channels = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (channels[0] ?? 0) + 0.7152 * (channels[1] ?? 0) + 0.0722 * (channels[2] ?? 0);
}

function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

function parseCssVars(block: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    const name = match[1]?.trim().toLowerCase();
    const val = match[2]?.trim().toLowerCase();
    if (name && val) {
      vars.set(name, val);
    }
  }
  return vars;
}

describe("M311 Design System v2.1 — Direction 1 (Encre Noire + Volt #E2FA66) & UX-27", () => {
  const tokensCss = readFileSync(resolve(rendererRoot, "src/styles/tokens.css"), "utf8");
  const serverRsPath = resolve(repoRoot, "crates/unleash-web/src/server.rs");
  const serverRs = existsSync(serverRsPath) ? readFileSync(serverRsPath, "utf8") : null;

  it("verrouille la palette Light (Encre Noire #0F172A + touches Volt #E2FA66 AAA) et interdit tout texte jaune sur fond clair", () => {
    const rootBlock = /:root\s*\{([\s\S]*?)\n\}/m.exec(tokensCss)?.[1] ?? "";
    const lightBlock = /\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/m.exec(tokensCss)?.[1] ?? "";
    const lightVars = parseCssVars(rootBlock);
    const explicitLightVars = parseCssVars(lightBlock);

    for (const vars of [lightVars, explicitLightVars]) {
      expect(vars.get("--ovpt-canvas")).toBe("#f8fafc");
      expect(vars.get("--ovpt-surface")).toBe("#ffffff");
      expect(vars.get("--ovpt-surface-elevated")).toBe("#f1f5f9");
      expect(vars.get("--ovpt-border")).toBe("#e2e8f0");
      expect(vars.get("--ovpt-border-strong")).toBe("#cbd5e1");
      expect(vars.get("--ovpt-text-primary")).toBe("#0f172a");
      expect(vars.get("--ovpt-text-secondary")).toBe("#475569");
      expect(vars.get("--ovpt-accent")).toBe("#0f172a");
      expect(vars.get("--ovpt-accent-hover")).toBe("#1e293b");
      expect(vars.get("--ovpt-accent-active")).toBe("#020617");
      expect(vars.get("--ovpt-accent-ink")).toBe("#ffffff");
      expect(vars.get("--ovpt-brand-volt")).toBe("#e2fa66");
      expect(vars.get("--ovpt-brand-volt-ink")).toBe("#0f172a");
      expect(vars.get("--ovpt-brand-volt-border")).toBe("#c5de3b");
      expect(vars.get("--ovpt-brand-volt-ui")).toBe("#6a7e00");
      expect(vars.get("--ovpt-link")).toBe("#4d5e00");
      expect(vars.get("--ovpt-link-hover")).toBe("#3a4700");
      expect(vars.get("--ovpt-accent-subtle")).toBe("rgba(226, 250, 102, 0.28)");
      expect(vars.get("--ovpt-accent-subtle-ink")).toBe("#0f172a");
      expect(vars.get("--ovpt-focus")).toBe("#0f172a");
      expect(vars.get("--ovpt-focus-ring")).toBe("rgba(226, 250, 102, 0.65)");
      expect(vars.get("--ovpt-info-bg")).toBe("#f1f5f9");
      expect(vars.get("--ovpt-info-ink")).toBe("#334155");

      // Garde-fou critique : JAMAIS de texte jaune clair sur fond blanc/clair en mode Light.
      for (const textToken of [
        "--ovpt-text-primary",
        "--ovpt-text-secondary",
        "--ovpt-link",
        "--ovpt-link-hover",
        "--ovpt-accent-subtle-ink",
        "--ovpt-brand-volt-ink",
        "--ovpt-info-ink",
      ]) {
        const value = vars.get(textToken) ?? "";
        expect(value).not.toMatch(/#e2fa66|#d4f33d|#c5de3b/i);
      }
    }

    expect(contrastRatio("#0f172a", "#ffffff")).toBeGreaterThanOrEqual(17.5);
    expect(contrastRatio("#1e293b", "#ffffff")).toBeGreaterThanOrEqual(14.5);
    expect(contrastRatio("#0f172a", "#e2fa66")).toBeGreaterThanOrEqual(15.0);
    expect(contrastRatio("#4d5e00", "#ffffff")).toBeGreaterThanOrEqual(7.0);
    expect(contrastRatio("#3a4700", "#ffffff")).toBeGreaterThanOrEqual(10.0);
    expect(contrastRatio("#6a7e00", "#ffffff")).toBeGreaterThanOrEqual(4.5);
  });

  it("verrouille la fidélité 100 % du Mode Dark (#0B0F14/#131A24/#192231 + CTA #E2FA66/#090D16 AAA)", () => {
    const mediaDarkBlock =
      /@media \(prefers-color-scheme: dark\)\s*\{[\s\S]*?\{([\s\S]*?)\n {2}\}/m.exec(
        tokensCss,
      )?.[1] ?? "";
    const explicitDarkBlock =
      /\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/m.exec(tokensCss)?.[1] ?? "";

    for (const block of [mediaDarkBlock, explicitDarkBlock]) {
      const vars = parseCssVars(block);
      expect(vars.get("--ovpt-canvas")).toBe("#0b0f14");
      expect(vars.get("--ovpt-surface")).toBe("#131a24");
      expect(vars.get("--ovpt-surface-elevated")).toBe("#192231");
      expect(vars.get("--ovpt-popover")).toBe("#1f2a3b");
      expect(vars.get("--ovpt-border")).toBe("#253244");
      expect(vars.get("--ovpt-border-strong")).toBe("#334155");
      expect(vars.get("--ovpt-text-primary")).toBe("#f8fafc");
      expect(vars.get("--ovpt-text-secondary")).toBe("#94a3b8");
      expect(vars.get("--ovpt-text-muted")).toBe("#8494a7");
      expect(vars.get("--ovpt-accent")).toBe("#e2fa66");
      expect(vars.get("--ovpt-accent-hover")).toBe("#c5de3b");
      expect(vars.get("--ovpt-accent-active")).toBe("#b4cf2e");
      expect(vars.get("--ovpt-accent-ink")).toBe("#090d16");
      expect(vars.get("--ovpt-brand-volt")).toBe("#e2fa66");
      expect(vars.get("--ovpt-brand-volt-ink")).toBe("#090d16");
      expect(vars.get("--ovpt-brand-volt-border")).toBe("rgba(226, 250, 102, 0.34)");
      expect(vars.get("--ovpt-link")).toBe("#e2fa66");
      expect(vars.get("--ovpt-link-hover")).toBe("#f0ff9e");
      expect(vars.get("--ovpt-accent-subtle")).toBe("rgba(226, 250, 102, 0.14)");
      expect(vars.get("--ovpt-accent-subtle-ink")).toBe("#e2fa66");
      expect(vars.get("--ovpt-focus")).toBe("#e2fa66");
      expect(vars.get("--ovpt-focus-ring")).toBe("rgba(226, 250, 102, 0.34)");
      expect(vars.get("--ovpt-ok-solid")).toBe("#4ade80");
      expect(vars.get("--ovpt-warn-solid")).toBe("#fbbf24");
      expect(vars.get("--ovpt-danger-solid")).toBe("#f87171");
      expect(vars.get("--ovpt-info-bg")).toBe("#192231");
      expect(vars.get("--ovpt-info-ink")).toBe("#cbd5e1");
    }

    expect(contrastRatio("#e2fa66", "#090d16")).toBeGreaterThanOrEqual(16.5);
    expect(contrastRatio("#c5de3b", "#090d16")).toBeGreaterThanOrEqual(12.5);
    expect(contrastRatio("#e2fa66", "#0b0f14")).toBeGreaterThanOrEqual(16.5);
    expect(contrastRatio("#f8fafc", "#0b0f14")).toBeGreaterThanOrEqual(18.0);
  });

  it("éradique 100 % des bleus primaires résiduels et des 9 hex v1 bannis dans tout le CSS/TSX produit et la page OIDC Rust", () => {
    const cssFiles = walkFiles(resolve(rendererRoot, "src"), new Set([".css"]), true);
    expect(cssFiles.length).toBeGreaterThanOrEqual(20);

    for (const file of cssFiles) {
      const content = readFileSync(file, "utf8").toLowerCase();
      for (const hex of [...BANNED_V1_HEXES, ...BANNED_PRIMARY_BLUES]) {
        expect(content, `${file} ne doit pas contenir ${hex}`).not.toContain(hex);
      }
    }

    const tsxFiles = walkFiles(resolve(rendererRoot, "src"), new Set([".ts", ".tsx"]), true);
    for (const file of tsxFiles) {
      const content = readFileSync(file, "utf8");
      const lower = content.toLowerCase();
      for (const hex of [...BANNED_V1_HEXES, ...BANNED_PRIMARY_BLUES]) {
        expect(lower, `${file} ne doit pas contenir ${hex}`).not.toContain(hex);
      }
      for (const pattern of FORBIDDEN_TAILWIND_BLUE_CLASSES) {
        expect(content, `${file} ne doit pas contenir ${pattern.source}`).not.toMatch(pattern);
      }
    }

    // Vérifier aussi la feuille CSS inline servie par crates/unleash-web/src/server.rs
    if (serverRs !== null) {
      const oidcCssMatch = /const OIDC_ERROR_PAGE_CSS: &str = "([\s\S]*?)";/m.exec(serverRs);
      expect(oidcCssMatch?.[1]).toBeTruthy();
      const oidcCss = (oidcCssMatch?.[1] ?? "").toLowerCase();
      for (const hex of [...BANNED_V1_HEXES, ...BANNED_PRIMARY_BLUES]) {
        expect(oidcCss, `OIDC_ERROR_PAGE_CSS ne doit pas contenir ${hex}`).not.toContain(hex);
      }
      expect(oidcCss).toContain("#e2fa66");
      expect(oidcCss).toContain("#0f172a");
      expect(oidcCss).toContain("#0b0f14");
    }
  });

  it("préserve 100 % le mode confiné AI-Guard UX-27, le lien de retour et le paramètre ?launch=unleash", () => {
    const parsed = parseUnleashRoute(
      {
        pathname: "/ui-proxy/workspaces/ws-demo-01/chat",
        search: "?launch=unleash&skill=audit-rgpd",
        hash: "",
      },
      { basePath: "/ui-proxy/workspaces/ws-demo-01" },
    );
    expect(parsed.destination).toBe("chat");
    expect(parsed.query.get("launch")).toBe("unleash");
    expect(parsed.query.get("skill")).toBe("audit-rgpd");

    const persistentWorkspace = {
      workspace_id: "ws-demo-01",
      tenant_id: "tenant-demo-01",
      label: "Atelier Confidentiel",
      workspace_dir: "/var/lib/unleash/ws-demo-01",
      return_url: "https://ai-guard.cloud.demo.ovpt.ai/workspaces?launch=unleash",
      guardport_mode: "required_fail_closed",
      c14_relay_configured: true,
      allow_local_api_keys: false,
      model_profile_id: "astra-6.3",
      storage_limit_mib: 2048,
      storage_used_bytes: 12_000_000,
      skills_dir: "/var/lib/unleash/ws-demo-01/skills",
      data_workspace_id: "dw-1",
      data_workspace_slug: "entreprise-a",
      data_workspace_label: "Entreprise A",
      allow_public_workspace_read: false,
    } as const;

    render(
      <PersistentWorkspaceBanner
        connected
        guardHealthStatus="healthy"
        modelsCatalogStatus="available"
        workspace={persistentWorkspace}
      />,
    );

    expect(screen.getByTestId("persistent-workspace-badge")).toHaveTextContent(
      "Confiné par AI-Guard",
    );
    const returnLink = screen.getByTestId("persistent-workspace-return-link");
    expect(returnLink).toHaveAttribute(
      "href",
      "https://ai-guard.cloud.demo.ovpt.ai/workspaces?launch=unleash",
    );

    const confinedAuthStatus: WebAuthStatus = {
      auth_mode: "persistent_confined_ui",
      authenticated: false,
      actor_label: null,
      csrf_token: null,
      unauthenticated_remote_warning: false,
      remote_mode: true,
      secure_context_required_for_clipboard: false,
      capabilities: {
        secret_write_only: true,
        remote_oauth: false,
      },
      persistent_workspace: persistentWorkspace,
    };

    render(
      <RemoteAuthGate
        authStatus={confinedAuthStatus}
        theme="light"
        onSubmitLogin={vi.fn().mockResolvedValue(confinedAuthStatus)}
        onAuthenticated={vi.fn()}
        onRetryStatus={vi.fn().mockResolvedValue("unauthenticated")}
      />,
    );

    const gateReturnLink = screen.getByTestId("remote-auth-workspace-return-link");
    expect(gateReturnLink).toHaveAttribute(
      "href",
      "https://ai-guard.cloud.demo.ovpt.ai/workspaces?launch=unleash",
    );
  });
});
