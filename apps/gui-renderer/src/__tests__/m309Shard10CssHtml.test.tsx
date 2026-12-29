// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const rendererRoot = process.cwd();
const repoRoot = resolve(rendererRoot, "..", "..");

function readRendererFile(relativePath: string): string {
  return readFileSync(resolve(rendererRoot, relativePath), "utf8");
}

function srgbToLinear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const normalized = hex.replace("#", "");
  const r = Number.parseInt(normalized.slice(0, 2), 16);
  const g = Number.parseInt(normalized.slice(2, 4), 16);
  const b = Number.parseInt(normalized.slice(4, 6), 16);
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("M309 shard-10 CSS/HTML reconciliation", () => {
  const smartFieldCss = readRendererFile("src/components/smartField.css");
  const remoteAuthCss = readRendererFile("src/components/remoteAuth.css");
  const settingsTerminalsCss = readRendererFile("src/styles/settings-terminals.css");
  const shellCss = readRendererFile("src/styles/shell.css");
  const appCss = readRendererFile("src/styles/app.css");
  const tokensCss = readRendererFile("src/styles/tokens.css");
  const ui2026Css = readRendererFile("src/styles/ui2026.css");
  const indexHtml = readRendererFile("index.html");
  const commencerIciHtml = readFileSync(resolve(repoRoot, "COMMENCER-ICI.html"), "utf8");

  it("AUI-0735: smart-field-options subtracts popover padding and borders from max-block-size", () => {
    expect(smartFieldCss).toMatch(
      /\.smart-field-popover:not\(\[hidden\]\)\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/,
    );
    expect(smartFieldCss).toMatch(
      /\.smart-field-options\s*\{[^}]*min-block-size:\s*0;[^}]*calc\(18rem - \(var\(--space-1\) \* 2\) - 2px\)/,
    );
  });

  it("AUI-0828: workspace-grid lets flex column distribute height instead of hardcoded 100vh offsets", () => {
    expect(shellCss).not.toContain("min-height: calc(100vh - 60px);");
    expect(shellCss).not.toContain("min-height: calc(100vh - 52px);");
    expect(shellCss).toMatch(
      /\.workspace-grid\.redesigned-grid\[data-space\]\s*\{[^}]*min-height:\s*0;/,
    );
  });

  it("AUI-2883: compact 390px at 200% scale reserves two non-overlapping 44px buttons", () => {
    expect(shellCss).toContain("padding-inline-end: calc(44px + 44px + 8px);");
    expect(shellCss).toContain("inset-inline-end: calc(44px + 8px);");
    expect(shellCss).not.toContain("inset-inline-end: 34px;");
  });

  it("AUI-0831: pending step index removes opacity attenuation for WCAG AA contrast", () => {
    expect(ui2026Css).toMatch(/\.ui-flow-live-pill-index\s*\{[^}]*opacity:\s*1;/);
    expect(contrastRatio("#475569", "#f1f5f9")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio("#94a3b8", "#192231")).toBeGreaterThanOrEqual(4.5);
  });

  it("AUI-0832: live step pills allow full wrapping without ellipsis truncation", () => {
    expect(ui2026Css).not.toMatch(/\.ui-flow-live-pill\s*\{[^}]*max-width:\s*240px;/);
    expect(ui2026Css).toMatch(
      /\.ui-flow-live-pill-label\s*\{[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/,
    );
  });

  it("AUI-0833: StructuredDetailModal copy classes share ui-copy-btn styles", () => {
    expect(ui2026Css).toMatch(/\.ui-copy-btn,\s*\.ui-copy-id-btn\s*\{/);
    expect(ui2026Css).toMatch(/\.ui-copy-btn-compact,\s*\.ui-copy-id-btn-compact\s*\{/);
    expect(ui2026Css).toMatch(/\.ui-copy-btn:focus-visible,\s*\.ui-copy-id-btn:focus-visible\s*\{/);
  });

  it("AUI-0834: toast viewport stacks above modal backdrop and popovers", () => {
    const toastZ = /\.ui-toast-viewport\s*\{[^}]*z-index:\s*(\d+);/.exec(ui2026Css);
    const modalZ = /\.ui-modal-backdrop\s*\{[^}]*z-index:\s*(\d+);/.exec(ui2026Css);
    const fselectZ = /\.ui-fselect-popover\s*\{[^}]*z-index:\s*(\d+);/.exec(ui2026Css);
    expect(Number(toastZ?.[1])).toBeGreaterThan(Number(modalZ?.[1]));
    expect(Number(toastZ?.[1])).toBeGreaterThan(Number(fselectZ?.[1]));
  });

  it("AUI-0836: command palette search input restores visible focus-visible outline", () => {
    expect(ui2026Css).toMatch(
      /\.ui-palette-search-bar:focus-within\s*\{[^}]*border-bottom-color:\s*var\(--ovpt-focus\);/,
    );
    expect(ui2026Css).toMatch(
      /\.ui-palette-input:focus:not\(:focus-visible\)\s*\{[^}]*outline-color:\s*transparent;/,
    );
    expect(ui2026Css).toMatch(
      /\.ui-palette-input:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--ovpt-focus\);/,
    );
  });

  it("AUI-0837: FilterableSelect and ModelCombobox focused options expose high-contrast outline", () => {
    expect(ui2026Css).toMatch(
      /\.ui-fselect-option\[data-focused\],[\s\S]*?outline:\s*2px solid var\(--ovpt-focus\);[\s\S]*?outline-offset:\s*-2px;/,
    );
    expect(ui2026Css).toMatch(
      /\.ui-fselect-option\[data-selected\]\[data-focused\],[\s\S]*?outline:\s*2px solid var\(--ovpt-focus\);/,
    );
  });

  it("AUI-0838: timeline dots inherit data-tone placed on parent li item", () => {
    for (const tone of ["success", "attention", "danger", "info"]) {
      expect(ui2026Css).toContain(
        `.ui-struct-timeline-item[data-tone="${tone}"] > .ui-struct-timeline-dot`,
      );
    }
  });

  it("AUI-0840: COMMENCER-ICI.html print stylesheet overrides variables and high-contrast text selectors", () => {
    const printBlock = /@media print\{([\s\S]*?)\}\s*<\/style>/.exec(commencerIciHtml)?.[1] ?? "";
    expect(printBlock).toContain(":root{");
    expect(printBlock).toContain("--text:#17241b");
    expect(printBlock).toContain(".card .outcome");
    expect(printBlock).toContain(".chain span");
    expect(printBlock).toContain(".brand");
    expect(contrastRatio("#17241b", "#f4f7f4")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio("#17241b", "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio("#415148", "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio("#415148", "#f4f7f4")).toBeGreaterThanOrEqual(4.5);
  });

  it("AUI-0873: remote auth card uses canonical 28rem width, 4px Volt top bar and --ovpt-shadow-md", () => {
    expect(remoteAuthCss).toContain("width: min(100%, 28rem);");
    expect(remoteAuthCss).toMatch(
      /\.remote-auth-card::before\s*\{[^}]*block-size:\s*4px;[^}]*background-color:\s*var\(--ovpt-brand-volt\);/,
    );
    expect(ui2026Css).toMatch(
      /\.ovpt-auth-gate__card::before\s*\{[^}]*block-size:\s*4px;[^}]*background-color:\s*var\(--ovpt-brand-volt\);/,
    );
    expect(ui2026Css).toMatch(/\.remote-auth-card\s*\{[^}]*box-shadow:\s*var\(--ovpt-shadow-md\);/);
  });

  it("AUI-0987: light ANSI terminal backgrounds enforce readable dark foreground colors", () => {
    expect(appCss).toMatch(
      /\.xterm-host \.xterm-bg-7\s*\{[^}]*color:\s*var\(--xterm-on-light-fg\);/,
    );
    expect(appCss).toMatch(
      /\.xterm-host \.xterm-bg-257\s*\{[^}]*color:\s*var\(--xterm-on-light-fg\);/,
    );
    expect(appCss).toContain(
      ":is(.xterm-bg-7, .xterm-bg-257):is(.xterm-fg-7, .xterm-fg-15, .xterm-fg-257)",
    );
    for (const fg of [
      "#0b0f14",
      "#334155",
      "#991b1b",
      "#166534",
      "#854d0e",
      "#1e40af",
      "#6b21a8",
      "#155e75",
    ]) {
      expect(contrastRatio(fg, "#cbd5e1")).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("AUI-1000 / AUI-0986 / AUI-0988 / AUI-0829 / AUI-0839: OVPT v2.1 Volt palette has zero legacy or cobalt blue leaks", () => {
    const allCss = [
      smartFieldCss,
      remoteAuthCss,
      settingsTerminalsCss,
      shellCss,
      appCss,
      tokensCss,
      ui2026Css,
    ]
      .join("\n")
      .toLowerCase();
    for (const forbidden of [
      "#151713",
      "#161714",
      "#1c1f19",
      "#272b23",
      "#e2f471",
      "#d6ea56",
      "#c8de44",
      "#efffa1",
      "#171b07",
      "#303422",
      "#2563eb",
      "#3b82f6",
      "#1d4ed8",
      "#60a5fa",
    ]) {
      expect(allCss).not.toContain(forbidden);
    }
    expect(tokensCss).toContain("--ovpt-accent: #0f172a;");
    expect(tokensCss).toContain("--ovpt-brand-volt: #e2fa66;");
    expect(tokensCss).toContain("--ovpt-link: #4d5e00;");
    expect(tokensCss).toContain("--xterm-selection: rgba(226, 250, 102, 0.34);");
    expect(tokensCss).toContain("--chart-series-primary: var(--ovpt-accent);");
    expect(contrastRatio("#0f172a", "#ffffff")).toBeGreaterThanOrEqual(17);
    expect(contrastRatio("#0f172a", "#e2fa66")).toBeGreaterThanOrEqual(15);
    expect(contrastRatio("#4d5e00", "#ffffff")).toBeGreaterThanOrEqual(7);
    expect(contrastRatio("#e2fa66", "#090d16")).toBeGreaterThanOrEqual(16);
    expect(contrastRatio("#b91c1c", "#e8d2d6")).toBeGreaterThanOrEqual(4.5);
  });

  it("AUI-0991 / AUI-0992 / AUI-3092: index.html preserves canonical title and official v3 icons", () => {
    expect(indexHtml).toContain("<title>OVPT · Unleash</title>");
    expect(indexHtml).toContain('href="./favicon.svg"');
    expect(indexHtml).toContain('href="./favicon.ico"');
    expect(indexHtml).toContain('href="./favicon-32x32.png"');
    expect(indexHtml).toContain('href="./apple-touch-icon.png"');
    expect(indexHtml).toContain('src="./theme-sync.js"');
  });

  it("AUI-0993: theme-sync.js synchronizes meta[name=theme-color] for explicit light/dark choices and system mode", () => {
    const colorScheme = document.createElement("meta");
    colorScheme.setAttribute("name", "color-scheme");
    colorScheme.setAttribute("content", "light dark");
    const lightMeta = document.createElement("meta");
    lightMeta.setAttribute("name", "theme-color");
    lightMeta.setAttribute("content", "#F8FAFC");
    lightMeta.setAttribute("media", "(prefers-color-scheme: light)");
    const darkMeta = document.createElement("meta");
    darkMeta.setAttribute("name", "theme-color");
    darkMeta.setAttribute("content", "#0B0F14");
    darkMeta.setAttribute("media", "(prefers-color-scheme: dark)");
    document.head.replaceChildren(colorScheme, lightMeta, darkMeta);

    const themeSyncSrc = readRendererFile("public/theme-sync.js");
    const mod: { exports: unknown } = { exports: {} };
    vm.runInNewContext(themeSyncSrc, {
      window,
      document,
      URL,
      module: mod,
      exports: mod.exports,
    });
    const api = mod.exports as {
      setPreference: (pref: "light" | "dark" | "system") => { theme: string; preference: string };
    };

    api.setPreference("light");
    expect([lightMeta.getAttribute("content"), darkMeta.getAttribute("content")]).toEqual([
      "#F8FAFC",
      "#F8FAFC",
    ]);

    api.setPreference("dark");
    expect([lightMeta.getAttribute("content"), darkMeta.getAttribute("content")]).toEqual([
      "#0B0F14",
      "#0B0F14",
    ]);

    api.setPreference("system");
    expect([lightMeta.getAttribute("content"), darkMeta.getAttribute("content")]).toEqual([
      "#F8FAFC",
      "#0B0F14",
    ]);
  });

  it("AUI-0835 / AUI-0989 / AUI-0990: touch targets and settings tabpanel focus-visible remain intact", () => {
    expect(ui2026Css).toMatch(
      /\.ui-toast-close\s*\{[^}]*min-width:\s*28px;[^}]*min-height:\s*28px;/,
    );
    expect(appCss).toMatch(
      /\.tree-toggle-button\s*\{[^}]*min-width:\s*28px;[^}]*min-height:\s*28px;/,
    );
    expect(settingsTerminalsCss).toMatch(
      /\.settings-tabpanel:focus-visible,[\s\S]*?outline:\s*2px solid var\(--ovpt-focus\);/,
    );
  });

  it("AUI-2884: mobile user account menu is clamped to the topbar bounds", () => {
    expect(ui2026Css).toMatch(
      /\.app-shell\[data-compact-nav="true"\] \.ui-user-popover\s*\{[^}]*position:\s*static;/,
    );
    expect(ui2026Css).toMatch(
      /\.app-shell\[data-compact-nav="true"\] \.ui-user-menu\s*\{[^}]*left:\s*var\(--space-2\);[^}]*right:\s*var\(--space-2\);[^}]*max-width:\s*calc\(100vw - 16px\);/,
    );
  });

  it("AUI-3066: disclosures suppress duplicate chevrons on .ovpt-disclosure and workflow-run-identity", () => {
    expect(ui2026Css).toContain("):not(.ovpt-disclosure)\n  > summary::before");
    expect(ui2026Css).toMatch(
      /details\.ovpt-disclosure\.workflow-run-identity > summary::after\s*\{\s*display:\s*none;/,
    );
  });

  it("AUI-3067: closed disclosure summary draws inset focus ring without clipping", () => {
    expect(ui2026Css).toMatch(
      /details\.ovpt-disclosure > summary:focus-visible,[\s\S]*?outline:\s*2px solid var\(--ovpt-focus\);[\s\S]*?outline-offset:\s*-2px;/,
    );
    expect(ui2026Css).toMatch(
      /details\.ovpt-disclosure:has\(> summary:focus-visible\)\s*\{\s*border-color:\s*var\(--ovpt-focus\);/,
    );
  });

  it("AUI-3068: confirmation dialog allows scrolling direct .space-stack content", () => {
    expect(ui2026Css).toMatch(
      /dialog\.ovpt-dialog:not\(:has\(> \.ovpt-dialog__body\)\)\s*\{[^}]*overflow-y:\s*auto;/,
    );
    expect(ui2026Css).toMatch(
      /dialog\.ovpt-dialog > \.space-stack\s*\{[^}]*min-block-size:\s*0;[^}]*overflow-y:\s*auto;/,
    );
  });

  it("AUI-3093: scrollbar thumb uses --ovpt-control-border with >= 3:1 contrast in both themes", () => {
    expect(tokensCss).toContain("scrollbar-color: var(--ovpt-control-border) var(--ovpt-canvas);");
    expect(tokensCss).toMatch(
      /::-webkit-scrollbar-thumb\s*\{[^}]*background-color:\s*var\(--ovpt-control-border\);/,
    );
    expect(contrastRatio("#64748b", "#f8fafc")).toBeGreaterThanOrEqual(3);
    expect(contrastRatio("#64748b", "#0b0f14")).toBeGreaterThanOrEqual(3);
    expect(contrastRatio("#64748b", "#192231")).toBeGreaterThanOrEqual(3);
  });
});
