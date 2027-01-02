// SPDX-License-Identifier: Apache-2.0
// Node >= 22.15. Run the TypeScript modules without starting React or a browser.
// Resolve extensionless production imports and isolate the React translation provider.
// The explicit translation port marks localized text and uses the actual language files.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

const src = new URL("../apps/gui-renderer/src/", import.meta.url);
const read = file => readFileSync(new URL(file, src), "utf8");
const messages = {en: JSON.parse(read("i18n/locales/en.json")), fr: JSON.parse(read("i18n/locales/fr.json"))};
let language = "en";
globalThis.m338Translate = key => messages[language][key] ?? key;
const hooks = registerHooks({
  resolve(name, context, next) {
    if (context.parentURL?.startsWith(src.href) && name.startsWith(".")) {
      if (name.endsWith("/i18n")) {
        return { shortCircuit: true, url: "data:text/javascript,export const t=globalThis.m338Translate" };
      }
      if (!name.endsWith(".ts")) return next(name + ".ts", context);
    }
    return next(name, context);
  },
});
const load = name => import(new URL(name + ".ts", src));
const web = await load("ipc/webBridge");
const version = await load("ipc/version");
const router = await load("ipc/router");
const csv = await load("ipc/csvEditor");
const suite = await load("components/suite/ovptSuiteContext");
const locale = await load("i18n/ovptLocaleCookie");
const model = await load("components/ui/modelCatalog");
const terminal = await load("ipc/terminalInput");
const tour = await load("components/tour/unleashTourSteps");
hooks.deregister();
delete globalThis.m338Translate;

test("M338-UNL-004 / invalid CSV quantities and currencies follow the selected language", () => {
  const table = csv.parseCsvText("id,qty,currency\nA,-1,eur\n");
  const errors = lang => {
    language = lang;
    return csv.validateCsvTable(table, csv.buildSchemaFromTable(table)).map(e => e.reason);
  };
  const fr = errors("fr");
  const en = errors("en");
  assert.equal(fr.length, 2);
  assert.equal(en.length, 2);
  assert.deepEqual(en.filter(text => fr.includes(text)), []);
});

test("M338-UNL-005 / first status request has a cancellation deadline on a stalled connection", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const pending = Promise.withResolvers();
  t.mock.method(AbortSignal, "timeout", delay => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), delay);
    return controller.signal;
  });
  let signal;
  const adapter = web.createWebTransportAdapter({
    launchToken: null,
    fetchImpl: (_url, init) => {
      signal = init.signal;
      signal?.addEventListener("abort", () => pending.reject(signal.reason));
      return pending.promise;
    },
  });
  const result = adapter.fetchAuthStatus();
  try {
    t.mock.timers.runAll();
    assert.equal(signal?.aborted, true,
      "Pending auth/status fetch was never aborted");
  } finally {
    pending.reject(new Error("end of unit test"));
    await result;
  }
});

test("M338-UNL-006 / completed logout cancels the body of a still pending query", async () => {
  const body = Promise.withResolvers();
  const reading = Promise.withResolvers();
  let signal;
  const adapter = web.createWebTransportAdapter({
    launchToken: null,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/logout")) return Response.json({logged_out:true});
      signal = init.signal;
      return {ok: true, json: () => {reading.resolve(); return body.promise;}};
    },
  });
  const result = adapter.executeQuery("ListProjects", {project_id: null, payload: {}});
  await reading.promise;
  try {
    const logout = await adapter.logout();
    assert.equal(logout.logged_out, true);
    assert.equal(signal.aborted, true, "unread response body survived logout");
  } finally {
    body.resolve({result: []});
    await result.catch(() => {});
  }
});

test("M338-UNL-007 / language from a named workspace remains visible to sibling apps", () => {
  for (const lane of ["cloud", "airgap"]) {
    const host = "w-a1b2c3d4.ws-ai-guard." + lane + ".demo.ovpt.ai";
    const sibling = "scribe." + lane + ".demo.ovpt.ai";
    assert.equal(locale.resolveParentCookieDomain(host), locale.resolveParentCookieDomain(sibling));
  }
});

test("M338-UNL-008 / an outdated runtime URL cannot send an Airgap action to Cloud", () => {
  const location = new URL("https://ws-ai-guard.airgap.demo.ovpt.ai/ui-proxy/workspaces/one/");
  const stale = "https://ai-guard.cloud.demo.ovpt.ai";
  const ctx = suite.resolveOvptSuiteContext({currentApp: "unleash", location, overrides: {"ai-guard": stale}});
  const action = suite.buildAiGuardBlockDeepLink(ctx, {
    kind: "model", aiGuardBaseOverride: stale, workspaceId: "one", lang: "fr",
  });
  assert.equal(ctx.lane, "airgap");
  assert.ok(action === null || new URL(action).hostname === "ai-guard.airgap.demo.ovpt.ai", action);
});

test("M338-UNL-009 / wizard proposes the economic tier and retires 2.x suggestions", () => {
  const expected = {openai: "gpt-6-luna", anthropic: "claude-haiku-5-5", gemini: "gemini-3.5-flash-lite"};
  const drift = [];
  for (const [family, id] of Object.entries(expected)) {
    const preset = model.findPresetByIdOrKind(family);
    assert.ok(preset);
    const ids = preset.models.map(entry => entry.id);
    if (!ids.includes(id)) drift.push("missing " + id);
    drift.push(...ids.filter(s => s.startsWith("gemini-2.")));
  }
  assert.deepEqual(drift, []);
});

test("M338-UNL-010 / model reasoning and local server subtitles change language", () => {
  const labels = lang => {
    language = lang;
    return [model.CAPABILITY_LABELS.reasoning, model.findPresetByIdOrKind("lmstudio").subtitle];
  };
  const fr = labels("fr");
  const en = labels("en");
  assert.deepEqual(en.filter(text => fr.includes(text)), []);
});

test("M338-UNL-017 / version badge must not attribute another product's revision to Unleash", async () => {
  const fallback = {product:"unleash", release:"v26.12.29.0", version:"26.12.29.0", revision:"unknown"};
  const result = await version.fetchProductVersion({
    fallback, baseUrl:"/ui-proxy/workspaces/one",
    fetchImpl: async () => Response.json({
      product:"ai-guard", release:"v27.01.01.1", version:"27.01.01.1", revision:"decade012345",
    }),
  });
  assert.doesNotMatch(version.formatVersionClipboardText(result), /Unleash.*v27\.01\.01\.1/);
});

test("M338-UNL-018 / dynamic model test IDs distinguish valid options", () => {
  const ids = ["vendor/model", "vendor-model"].map(model.modelOptionSlug);
  assert.equal(new Set(ids).size, ids.length, JSON.stringify(ids));
});

test("M338-UNL-019 / dynamic model test IDs conform to kebab-case", () => {
  const id = "model-combobox-option-" + model.modelOptionSlug("qwen2.5-coder:7b");
  assert.match(id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
});

test("M338-UNL controls / split UTF-8 SSE, base-path reload, expired PTY lease and tour", () => {
  const frames = [];
  const parser = web.createSseParser(frame => frames.push(frame));
  for (const byte of new TextEncoder().encode("id: main:22\r\ndata: révisé 🚀\r\n\r\n")) {
    parser.feed(Uint8Array.of(byte));
  }
  parser.flush();
  assert.equal(frames.length, 1);
  assert.equal(frames[0].data, "révisé 🚀");
  assert.equal(web.parseSseEventId(frames[0].id).sequence, 22);
  const basePath = "/ui-proxy/workspaces/one";
  const terminalId = "00000000-0000-4000-8000-000000000022";
  const path = router.buildCanonicalUrl({destination:"activity", subView:"terminals", itemId:terminalId}, basePath);
  const parsed = router.parseUnleashRoute(new URL(path, "https://unleash.example"), {basePath});
  assert.equal(parsed.itemId, terminalId);
  assert.equal(parsed.notFound, false);
  assert.equal(terminal.buildSendTerminalInputCommand({
    terminalId, processRunUuid: terminalId, projectId:"one", inputSeq: 1,
    controlRevision: 1, fence: 1, leaseId: null, inputText:"é",
  }), null);
  const steps = tour.buildUnleashTourSteps({isK8sManaged:true, projectCount:1});
  assert.equal(steps.find(step => step.id === "context-selector").target, '[data-testid="persistent-workspace-banner"]');
  for (const step of steps) for (const key of [step.titleKey, step.bodyKey, step.hintKey, step.calloutKey].filter(Boolean)) {
    assert.ok(messages.fr[key] && messages.en[key], key);
  }
  const viewer = steps.filter(s => s.roles.includes("all") || s.roles.includes("readonly"));
  assert.ok(!viewer.some(s => s.id === "chat-composer" || s.id === "workflows-automation"));
});

test("M338-UNL-029 / reloading the canonical chat route keeps the Hector handoff", async () => {
  const {runInNewContext} = await import("node:vm");
  const {stripTypeScriptTypes} = await import("node:module");
  const source = read("App.tsx");
  const match = /const selectSpace = useCallback\(\s*(\(spaceId: Destination\) => \{[^]*?\n    \}),/.exec(source);
  assert.ok(match, "Rebind selectSpace if extracted into its own module");
  const incoming = new URL("https://unleash.airgap.demo.ovpt.ai/?from=hector&action=handoff&inspect=m-25&ws=finance&lang=en&return=https%3A%2F%2Fhector.airgap.demo.ovpt.ai%2Fmissions");
  const ctx = suite.resolveOvptSuiteContext({currentApp:"unleash", location:incoming});
  const first = suite.parseSuiteInboundContext(incoming.search, ctx);
  assert.equal(first.inspect, "m-25");
  const noop = () => {};
  let canonical;
  const select = runInNewContext(stripTypeScriptTypes("(" + match[1] + ")"), {
    userNavigatedRef:{}, clearTransientCreationIntents:noop, setMobileExpanded:noop,
    setUnknownRoutePath:noop, setWorkflowRouteView:noop, setNavigationTarget:noop,
    setRouteTargetState:noop, setActiveSpace:noop, setLiveStatus:noop, t:noop,
    destinationLabel:noop, window:{location:incoming}, hectorHandoff:{missionId:first.inspect},
    readDemoPreserveQuery: () => router.readDemoPreserveQuery(incoming.search),
    readWebBasePath: () => "",
    pushUnleashRoute: (route, base) => {
      canonical = new URL(router.pushUnleashRoute(route, base, null, incoming), incoming);
    },
  });
  select("chat");
  const refreshed = suite.parseSuiteInboundContext(canonical.search, ctx);
  assert.deepEqual([refreshed.from, refreshed.inspect, refreshed.returnUrl, refreshed.workspace, refreshed.lang],
    [first.from, first.inspect, first.returnUrl, first.workspace, first.lang]);
});
