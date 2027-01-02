// SPDX-License-Identifier: Apache-2.0
// Measures real rendered TopBar DOM rectangles at 390x844 (FR + EN) against built apps/gui-renderer/dist
// using Playwright Chromium, matching the JSONL schema verified by tools/test_m338_mobile.py.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { extname, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const DIST = resolve(ROOT, "apps/gui-renderer/dist");
const PLAYWRIGHT_ENTRY = resolve(ROOT, "apps/gui-renderer/node_modules/@playwright/test/index.mjs");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
};

function areaInside(a, b) {
  const [x, y, w, h] = a;
  const [u, v, s, t] = b;
  return Math.max(0, Math.min(x + w, u + s) - Math.max(x, u)) *
    Math.max(0, Math.min(y + h, v + t) - Math.max(y, v));
}

const outIdx = process.argv.indexOf("--out");
const outPath = outIdx >= 0 ? resolve(process.cwd(), process.argv[outIdx + 1]) : null;

const { chromium } = await import(pathToFileURL(PLAYWRIGHT_ENTRY).href);
const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
    : {}),
});

try {
  const rows = [];
  for (const lang of ["fr", "en"]) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.route("https://unleash.airgap.demo.ovpt.ai/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith("/api/v1/auth/status")) {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            auth_mode: "oidc",
            authenticated: true,
            read_only: false,
            actor_label: "operator@ovpt.local",
            csrf_token: "csrf-local",
            remote_mode: true,
            capabilities: { secret_write_only: false, remote_oauth: false },
          }),
        });
      }
      if (url.pathname.endsWith("/api/v1/suite/pending-summary")) {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ total_pending: 2, approvals: 1, alerts: 1 }),
        });
      }
      if (url.pathname.includes("/api/v1/events")) {
        return route.fulfill({
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
          body: ": keepalive\n\n",
        });
      }
      if (url.pathname.includes("/api/v1/query/")) {
        const op = url.pathname.split("/").at(-1) ?? "";
        const fixtures = {
          GetDaemonStatus: { mode: "ready" },
          ListProjects: [{ project_id: "11000000-0000-4000-8000-000000000001", name: "Atelier" }],
          ListWorkspaces: { items: [] },
          ListAgents: [],
          ListConversations: { items: [] },
          GetOverview: { mode: "ready", projects_count: 1 },
          ListProviderProfiles: { profiles: [], next_after_profile_id: null },
          GetHealth: { status: "healthy", mode: "ready", dead_letter_count: 0 },
          ReadGuardHealth: { guard_mode: "broker_only", health_status: "healthy" },
          InspectRecovery: { items: [] },
        };
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            request_id: "m338-mobile",
            watermark: null,
            result: fixtures[op] ?? { items: [] },
          }),
        });
      }
      const rel = url.pathname === "/" ? "/index.html" : url.pathname;
      const candidate = resolve(DIST, rel.replace(/^\/+/, ""));
      const target = candidate.startsWith(DIST) && existsSync(candidate) ? candidate : resolve(DIST, "index.html");
      const contentType = MIME[extname(target)] ?? "application/octet-stream";
      return route.fulfill({ status: 200, contentType, body: readFileSync(target) });
    });

    await page.goto(`https://unleash.airgap.demo.ovpt.ai/?lang=${lang}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="topbar-header"]');
    await page.waitForSelector('[data-testid="topbar-action-inbox-trigger"]');
    await page.waitForSelector('[data-testid="global-health-pill"]');
    await page.waitForFunction(() => {
      const img = document.querySelector('[data-testid="topbar-header"] img');
      return Boolean(img && img.complete && img.getBoundingClientRect().width > 0);
    });

    const haut = await page.evaluate(() => {
      const header = document.querySelector('[data-testid="topbar-header"]');
      if (!header) return [];
      const out = [];
      for (const el of header.querySelectorAll("button, img, picture, span, svg")) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") continue;
        out.push([
          el.tagName,
          el.getAttribute("data-testid"),
          [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
        ]);
      }
      return out;
    });

    const logoEntry = haut.find(([tag]) => tag === "IMG");
    const buttons = Object.fromEntries(
      haut.filter(([tag, name]) => tag === "BUTTON" && name).map(([, name, rect]) => [name, rect]),
    );
    if (!logoEntry) {
      throw new Error(`Missing header IMG in ${lang}`);
    }
    const logo = logoEntry[2];
    const overlaps = Object.fromEntries(
      Object.entries(buttons).map(([k, rect]) => [k, areaInside(logo, rect)]),
    );
    const totalOverlap = Object.values(overlaps).reduce((acc, v) => acc + v, 0);
    console.log(JSON.stringify({ lang, logo, buttons, overlaps, totalOverlap }));
    if (totalOverlap !== 0) {
      throw new Error(`Mobile 390px header overlap detected in ${lang}: ${JSON.stringify(overlaps)}`);
    }
    rows.push({ site: "unleash.airgap", lang, viewport: [390, 844], haut });
    await context.close();
  }

  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    console.log(`Wrote ${rows.length} measured frames to ${outPath}`);
  }
} finally {
  await browser.close();
}
