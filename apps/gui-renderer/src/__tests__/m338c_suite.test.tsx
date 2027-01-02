// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, it, vi } from "vitest";
import {
  fetchSuitePendingSummary,
  publishArtifactToDam,
  promoteSkillToAifm,
  sendArtifactToHector,
} from "../ipc/suiteApi";
import {
  buildSuiteDeepLink,
  parseSuiteInboundContext,
  resolveOvptSuiteContext,
  buildAiGuardBlockDeepLink,
  buildUnleashToScribeDeepLink,
  buildUnleashToHectorArtifactLink,
  buildUnleashToAifmPromoteSkillLink,
} from "../components/suite/ovptSuiteContext";
import {
  readShortcutModePreference,
  writeShortcutModePreference,
  writeThemePreference,
  readThemePreference,
  readUiScalePreference,
  writeUiScalePreference,
  subscribeOvptThemeBridge,
  OVPT_THEME_STORAGE_KEY,
} from "../ipc/uiPreferences";
import {
  parseDynamicModelCatalog,
  fetchDynamicModels,
  fetchSyncedSkills,
  syncAifmSkills,
  formatBytesAsMib,
  formatContextWindow,
  formatSyncTimestamp,
} from "../ipc/enterpriseCatalog";
import { parseWebAuthStatus } from "../ipc/webBridge";
import {
  resolveParentCookieDomain,
  readLocaleCookie,
  appendUiLocalesParam,
} from "../i18n/ovptLocaleCookie";
import { estimateModelUsdPerMillion, inferModelCapabilities } from "../components/ui/modelCatalog";

const address = (hostname: string) => ({ hostname, protocol: "https:", port: "" });
const product = (hostname: string) =>
  resolveOvptSuiteContext({ currentApp: "unleash", location: address(hostname) });
const base = "https://unleash.airgap.demo.ovpt.ai";
const workspace = "finance";
const dam = { dam_workspace_id: workspace, title: "Synthèse", content_markdown: "Crédits : 42 €" };
const skill = {
  skill_slug: "analyse",
  version: "2",
  source_app: "unleash" as const,
  manifest: { title: "Analyse" },
};
const hector = {
  mission_id: "mission-29",
  title: dam.title,
  content_markdown: dam.content_markdown,
};
const all = (fetchImpl: typeof fetch) =>
  Promise.all([
    publishArtifactToDam(dam, { fetchImpl }),
    promoteSkillToAifm(skill, { fetchImpl }),
    sendArtifactToHector(hector, { fetchImpl }),
  ]);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  document.cookie = "ovpt_theme=; Path=/; Max-Age=0";
});

it("Bridges / preserve payload, workspace prefix, method, service and result", async () => {
  const meta = document.createElement("meta");
  meta.name = "unleash-base-path";
  meta.content = "/ui-proxy/workspaces/one";
  document.head.appendChild(meta);
  const seen: unknown[] = [];
  try {
    const reply = await all((url, opts) => {
      const path = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      seen.push([
        path,
        opts?.method,
        JSON.parse(typeof opts?.body === "string" ? opts.body : "{}") as unknown,
      ]);
      return Promise.resolve(
        Response.json({
          status: path.includes("ToDam")
            ? "published"
            : path.includes("ToAifm")
              ? "promoted"
              : "ingested",
        }),
      );
    });
    const commands = "/ui-proxy/workspaces/one/api/v1/command/";
    expect(seen).toEqual([
      [commands + "PublishArtifactToDam", "POST", dam],
      [commands + "PromoteSkillToAifm", "POST", skill],
      [commands + "SendArtifactToHector", "POST", hector],
    ]);
    expect(reply.map((r) => r.status)).toEqual(["published", "promoted", "ingested"]);
  } finally {
    meta.remove();
  }
});
it.each(["offline", "unavailable", "unreadable"])(
  "Bridges / unavailable destination without fake identifiers (%s)",
  async (mode) => {
    const fetchImpl: typeof fetch = () =>
      mode === "offline"
        ? Promise.reject(new Error("offline"))
        : Promise.resolve(new Response("", { status: mode === "unavailable" ? 503 : 200 }));
    const [report, catalog, artifact] = await all(fetchImpl);
    expect([report, catalog, artifact].map((x) => x.mode)).toEqual(
      Array(3).fill("deep_link_fallback"),
    );
    expect(report.asset_id).toBeNull();
    expect(artifact.artifact_id).toBeNull();
    expect(artifact.hector_params.inspect).toBe(hector.mission_id);
    expect(catalog.contract).toEqual(skill);
    expect(await fetchSuitePendingSummary(fetchImpl)).toBeNull();
  },
);
it("Bridges / pending summary keeps zero distinct from a missing response", async () => {
  expect(
    await fetchSuitePendingSummary(() => Promise.resolve(Response.json({ total_pending: 0 }))),
  ).toMatchObject({ total_pending: 0 });
  expect(await fetchSuitePendingSummary(() => Promise.resolve(Response.json({})))).toBeNull();
});
it.each(["cloud", "airgap"])("Lane / preserve app, selected object and language on %s", (lane) => {
  const domain = lane + ".demo.ovpt.ai";
  const context = product("w-12ab.ws-ai-guard." + domain);
  expect(context.lane).toBe(lane);
  const back = "https://unleash." + domain + "/reports/r-9?project=p-1";
  const common = { returnUrl: back, lang: "en", workspace };
  const links = [
    [
      buildUnleashToHectorArtifactLink(context, { ...common, missionId: "m-13", title: "Été" }),
      "hector",
      "/missions",
    ],
    [
      buildUnleashToAifmPromoteSkillLink(context, {
        ...common,
        skillSlug: "facture",
        version: "4",
      }),
      "aifm",
      "/skills",
    ],
    [
      buildUnleashToScribeDeepLink(context.byId.scribe, {
        ...common,
        docId: "doc-12",
        query: "facture",
        action: "publish",
      }),
      "scribe",
      "/doc/doc-12",
    ],
    [
      buildAiGuardBlockDeepLink(context, {
        ...common,
        workspaceId: workspace,
        kind: "model",
        query: "local",
      }),
      "ai-guard",
      "/providers",
    ],
    [
      buildAiGuardBlockDeepLink(context, { ...common, workspaceId: workspace, kind: "quota" }),
      "ai-guard",
      "/usage",
    ],
    [
      buildAiGuardBlockDeepLink(context, { ...common, workspaceId: workspace, kind: "confined" }),
      "ai-guard",
      "/workspaces",
    ],
  ] as const;
  for (const [raw, app, path] of links) {
    const url = new URL(raw ?? "");
    expect(url.hostname).toBe(app + "." + domain);
    expect(url.pathname).toBe(path);
    const inbound = parseSuiteInboundContext(url.search, context);
    expect(inbound).toMatchObject({ ...common, from: "unleash" });
  }
  expect(context.byId["ops-console"]).toBeUndefined();
  expect(resolveParentCookieDomain("unleash." + domain)).toBe(".demo.ovpt.ai");
});
it("Lane / preserve the whole comparison context and dates", () => {
  const context = product("unleash-airgap.qa.k8s.home.arpa");
  expect(context.byId.hector).toBe("https://hector-airgap.qa.k8s.home.arpa");
  const expected = {
    from: "unleash" as const,
    docId: "doc",
    version: "12",
    draftId: "d",
    action: "compare" as const,
    fromTs: "2027-01-01",
    toTs: "2027-01-03",
    trace: "t",
    autoReask: true,
    workspace,
    lang: "en",
  };
  const link = buildSuiteDeepLink(context.byId.scribe, expected);
  expect(parseSuiteInboundContext(new URL(link ?? "").search, context)).toMatchObject(expected);
  const standalone = product("dam.standalone.demo.ovpt.ai");
  expect(standalone.apps.map((item) => item.id)).toEqual(["dam", "scribe"]);
  expect(buildUnleashToHectorArtifactLink(standalone, {})).toBeNull();
  expect(
    buildUnleashToAifmPromoteSkillLink(standalone, { skillSlug: "a", version: "1" }),
  ).toBeNull();
  expect(buildAiGuardBlockDeepLink(standalone, { kind: "model" })).toBeNull();
  expect(buildSuiteDeepLink(undefined, {})).toBeNull();
  expect(buildUnleashToScribeDeepLink(null, {})).toBeNull();
});
it.each([498, 499])(
  "C014 / a query at the handoff limit never splits an emoji (prefix=%i)",
  (n) => {
    const input = "a".repeat(n) + "🚀";
    const url = buildSuiteDeepLink(base, { query: input, from: "hector", action: "handoff" });
    const q = new URL(url ?? "").searchParams.get("q");
    expect(q?.endsWith("🚀") || q === "a".repeat(n)).toBe(true);
  },
);
it("C015 / a return URL that exceeds the limit cannot silently point to a different object", () => {
  const nested = base + "/reports?selection=" + "s".repeat(2055) + "&project=finance";
  const built = buildSuiteDeepLink(base, { returnUrl: nested });
  const value = new URL(built ?? "").searchParams.get("return");
  expect(value === null || value === nested).toBe(true);
});
it("Preferences / language redirect preserves existing locale, other arguments and the fragment", () => {
  expect(appendUiLocalesParam("/enter?project=1#run", "en")).toBe(
    "/enter?project=1&ui_locales=en#run",
  );
  expect(appendUiLocalesParam("/enter?ui_locales=fr", "en")).toBe("/enter?ui_locales=fr");
  expect(appendUiLocalesParam("", "en")).toBe("");
  expect(appendUiLocalesParam("/enter", "")).toBe("/enter");
  expect(readLocaleCookie("")).toBeNull();
  expect(readLocaleCookie("unrelated; ovpt_lang=fr; ovpt_locale=en")).toBe("en");
  expect(readLocaleCookie("ovpt_lang=fr")).toBe("fr");
  expect(readLocaleCookie("ovpt_locale=%XY")).toBe("%XY");
  for (const host of ["127.0.0.1", "localhost", "[::1]", "tauri.localhost", ""])
    expect(resolveParentCookieDomain(host)).toBeNull();
  expect(resolveParentCookieDomain("unleash.qa.k8s.home.arpa")).toBe(".qa.k8s.home.arpa");
});
it("Preferences / synchronization and subscription cleanup", () => {
  const observe = vi.fn();
  const close = subscribeOvptThemeBridge(observe);
  writeThemePreference("light");
  expect(readThemePreference()).toBe("light");
  window.dispatchEvent(
    new StorageEvent("storage", { key: OVPT_THEME_STORAGE_KEY, newValue: "dark" }),
  );
  expect(readThemePreference()).toBe("dark");
  expect(observe).toHaveBeenLastCalledWith({ theme: "dark", preference: "dark" });
  close();
  observe.mockClear();
  window.dispatchEvent(
    new StorageEvent("storage", { key: OVPT_THEME_STORAGE_KEY, newValue: "light" }),
  );
  expect(observe).not.toHaveBeenCalled();
});
it("C016 / failed preference writes must not resurrect stale shortcut and scale settings", () => {
  writeShortcutModePreference("disabled");
  writeUiScalePreference(125);
  expect([readShortcutModePreference(), readUiScalePreference()]).toEqual(["disabled", 125]);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("storage full");
  });
  writeShortcutModePreference("alt_modifier");
  writeUiScalePreference(200);
  expect([readShortcutModePreference(), readUiScalePreference()]).toEqual(["alt_modifier", 200]);
});
it("Catalog / degraded and successful model and skill lookups", async () => {
  const unavailable = () => Promise.resolve(new Response("", { status: 503 }));
  for (const call of [fetchDynamicModels, fetchSyncedSkills, syncAifmSkills]) {
    await expect(call({ fetchImpl: unavailable })).rejects.toThrow();
  }
  const fetchImpl = vi.fn<typeof fetch>(() =>
    Promise.resolve(
      Response.json({
        source: "active_profiles_fallback",
        models: [{ id: "gpt-6-luna" }, null],
        skills: [],
      }),
    ),
  );
  const signal = new AbortController().signal;
  const basePath = "/ui-proxy/workspaces/work";
  expect(await fetchDynamicModels({ fetchImpl, refresh: true, signal, basePath })).toMatchObject({
    models: [{ id: "gpt-6-luna" }],
  });
  await fetchSyncedSkills({ fetchImpl, signal, basePath });
  await syncAifmSkills({ fetchImpl, signal, basePath });
  expect(fetchImpl.mock.calls.map((x) => x[0])).toEqual([
    basePath + "/api/v1/models?refresh=1",
    basePath + "/api/v1/skills/synced",
    basePath + "/api/v1/skills/sync",
  ]);
  expect(() => parseDynamicModelCatalog(null)).toThrow();
  expect(parseDynamicModelCatalog({ models: "indisponible" }).models).toEqual([]);
  expect(parseWebAuthStatus(null)).toBeNull();
  expect(formatBytesAsMib(1048576)).toContain("1");
  expect(formatContextWindow(0)).toBeNull();
  expect(formatSyncTimestamp("  ")).toBeNull();
  expect(formatSyncTimestamp("inconnu")).toBe("inconnu");
  expect(inferModelCapabilities("local", ["tool", "image", "thinking"])).toEqual([
    "tools",
    "vision",
    "reasoning",
  ]);
  expect(estimateModelUsdPerMillion("local", "self_hosted")).toMatchObject({
    estimated: false,
    input: 0,
    output: 0,
  });
});
