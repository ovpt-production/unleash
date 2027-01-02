// SPDX-License-Identifier: Apache-2.0
// Unit-level fault injection into the actual Playwright callbacks. No browser, no network.
// These tests validate the E2E oracles only, never the served product.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readdirSync } from "node:fs";

const cases = new Map();
const e2e = new URL("../apps/gui-renderer/e2e/", import.meta.url);
const register = (title, callback) => cases.set(title, callback);
register.describe = (_, callback) => callback();
function expect(value) {
  return {
    toMatch: pattern => assert.match(value, pattern),
    toBe: expected => assert.equal(value, expected),
    toBeGreaterThan: floor => assert.ok(value > floor),
    toContain: item => assert.ok(value.includes(item)),
    not: { toContainText: item => assert.ok(!value.text.includes(item)) },
    toBeEnabled: () => assert.equal(value.visible, true, value.name),
    toBeHidden: () => assert.equal(value.visible, false),
    toBeVisible: () => assert.equal(value.visible, true, value.name),
  };
}
expect.poll = callback => ({ toBe: async expected => assert.equal(await callback(), expected), toBeGreaterThan: async floor => assert.ok((await callback()) > floor) });
globalThis.m338Fixture = { test: register, expect };
const fixtures = {
  "./helpers/strictFixture": "export const {test, expect} = globalThis.m338Fixture; export const assertZeroHorizontalOverflow = () => {};",
  "./helpers/auth": `export const loginViaOidc = async () => ({user: {id: "operator"}});
    export const waitForDaemonConnected = async () => {};`,
  "./helpers/navigation": `export const ALL_TWELVE_SPACES = [];
    export const ensureE2eProjectExists = async () => {};
    export const navigateToSpace = async (page, id) => {page.space = id;};`,
};
const hooks = registerHooks({
  resolve(name, context, next) {
    if (context.parentURL?.startsWith(e2e.href) && Object.hasOwn(fixtures, name)) {
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(fixtures[name]) };
    }
    return next(name, context);
  },
});
try {
  for (const prefix of ["03-", "04-", "05-", "06-"]) {
    const file = readdirSync(e2e).find(name => name.startsWith(prefix) && name.endsWith(".spec.ts"));
    assert.ok(file, prefix);
    await import(new URL(file, e2e));
  }
} finally {
  hooks.deregister();
  delete globalThis.m338Fixture;
}

function scenario(prefix) {
  const match = [...cases].find(([name]) => name.startsWith(prefix));
  assert.ok(match, "Identify the relevant callback after changing the scenario title");
  return match[1];
}
const chat = scenario("bascule modèle rapide");
const reconnect = scenario("récupération automatique");
const workflow = scenario("workflow Unicode");
const terminals = scenario("Terminaux, CodeMirror");

function fixture({ startPresent = true, loseRoute = false } = {}) {
  const calls = [];
  let wizardOpen = false;
  let modelOpen = false;
  let paletteOpen = false;
  let online = true;
  const locator = (name, visible = true) => ({
    get visible() {
      if (name === "workflow-wizard-modal") return wizardOpen;
      if (name.startsWith("chat-model-picker-dialog-")) return modelOpen;
      if (name === "command-palette-dialog") return paletteOpen;
      if (name.startsWith("space-panel-")) return name === "space-panel-" + page.space;
      return visible;
    },
    or() { return this; },
    locator: () => locator("model-option", false),
    first() { return this; },
    count: async () => Number(visible),
    isVisible: async () => visible,
    click: async () => {
      if (name === "chat-quick-model-trigger") modelOpen = true;
      if (name === "topbar-command-palette-btn") paletteOpen = true;
      if (name === "command-palette-model-switch") { modelOpen = true; paletteOpen = false; }
      if (name === "chat-composer-send" || name === "chat-export-markdown") calls.push(name);
      if (name === "workflow-wizard-open") wizardOpen = true;
      if (name === "workflow-wizard-save") wizardOpen = false;
    },
    dblclick: async () => { assert.ok(visible); calls.push("dblclick"); },
    fill: async () => {},
    text: "",
  });
  const reply = (value, status = 200) => ({
    json: async () => value, status: () => status, text: async () => JSON.stringify(value),
  });
  const project = "00000000-0000-4000-8000-000000000001";
  const run = "00000000-0000-4000-8000-000000000002";
  const page = {
    space: "overview",
    getByTestId: name => locator(name),
    getByRole: () => locator("start", startPresent),
    locator,
    keyboard: { press: async key => { if (key === "Escape") modelOpen = false; } },
    waitForEvent: async event => {
      assert.equal(event, "download");
      return {suggestedFilename: () => "empty.md", createReadStream: async () => null};
    },
    context: () => ({setOffline: async offline => { online = !offline; }}),
    evaluate: async callback => {
      assert.match(callback.toString(), /navigator\.onLine/);
      return online;
    },
    waitForTimeout: async () => {},
    reload: async () => { if (loseRoute) page.space = "overview"; },
    url: () => "https://unleash.example/" + page.space,
    request: {
      get: async () => reply({csrf_token: "x".repeat(12)}),
      post: async (url, opts) => {
        const op = url.split("/").at(-1);
        calls.push(op);
        // QueryResponse.result, Vec<ProjectRecord> and RunPage.items in the real wire contract.
        if (op === "ListProjects") return reply({ result: [{project_id: project}] });
        if (op === "ListRuns") {
          assert.equal(opts.data.project_id, project);
          return reply({result: {project_id: project, items: [
            {run_id: run, revision: 4, state: "prepared"},
          ], next_cursor: null}});
        }
        assert.equal(op, "StartRun");
        assert.equal(opts.data.aggregate_id, run);
        assert.equal(opts.data.expected_revision, 4);
        return reply({reason_code: "STALE_EVIDENCE"}, 409);
      },
    },
  };
  return { page, calls, strictGuard: {
    allowConsoleError() {}, assertZeroSecretsInBrowser: async () => {}, assertSurfaceClean: async () => {},
  } };
}

test("M338-UNL-001 / real envelopes must reach StartRun on the prepared run", async () => {
  const input = fixture();
  await workflow(input);
  assert.deepEqual(input.calls.filter(op => op !== "dblclick"), ["ListProjects", "ListRuns", "StartRun"]);
});
test("M338-UNL-002 / scenario must reject a missing Start button", async () => {
  await assert.rejects(() => workflow(fixture({startPresent: false})), assert.AssertionError);
});
test("M338-UNL-003 / F5 that returns to Overview must fail before any navigation repair", async () => {
  await assert.rejects(() => terminals(fixture({loseRoute: true})), assert.AssertionError);
});

test("M338-UNL-020 / zero model options and an empty export cannot certify a model change", async () => {
  const input = fixture();
  await assert.rejects(() => chat(input), assert.AssertionError);
});
test("M338-UNL-021 / restored connectivity cannot certify SSE without a single new frame", async () => {
  // The daemon answers queries and navigator.onLine returns true, while no event is delivered.
  await assert.rejects(() => reconnect(fixture()), assert.AssertionError);
});

test("M338-UNL-022 / English badge is a valid connected state", async () => {
  const { waitForDaemonConnected } = await import(new URL("helpers/auth.ts", e2e));
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const state = lang => JSON.parse(readFileSync(new URL("../src/i18n/locales/" + lang + ".json", e2e), "utf8"))["connection.connected"];
  for (const lang of ["fr", "en"]) {
    const textContent = state(lang);
    const page = {
      getByTestId: () => ({waitFor: async () => {}}),
      waitForFunction: async predicate => {
        const document = {querySelector: () => ({textContent, dataset:{connectionState:"connected"}})};
        assert.ok(runInNewContext("(" + predicate.toString() + ")()", {document}), textContent);
      },
    };
    await waitForDaemonConnected(page);
  }
});

test("M338-UNL-030 / first project helper must use the active inline form on J0", async () => {
  const {readFileSync} = await import("node:fs");
  const top = readFileSync(new URL("../src/components/TopBar.tsx", e2e), "utf8");
  const inline = /data-testid="topbar-inline-create-project-form"([^]*?)<\/form>/.exec(top);
  assert.ok(inline);
  const fields = [...inline[1].matchAll(/data-testid="([^"]+)"/g)].map(match => match[1]);
  const moduleUrl = new URL("helpers/navigation.ts", e2e);
  globalThis.m338Check = expect;
  const loader = registerHooks({
    resolve(name, context, next) {
      if (name === "@playwright/test" && context.parentURL === moduleUrl.href) {
        return {shortCircuit:true, url:"data:text/javascript,export const expect=globalThis.m338Check"};
      }
      return next(name, context);
    },
  });
  let navigation;
  try { navigation = await import(moduleUrl); }
  finally { loader.deregister(); delete globalThis.m338Check; }
  let project = "";
  let typed = "";
  const visible = new Set(["space-panel-overview", "shell-context-trigger", "shell-context-popover",
    "topbar-new-project-trigger", "top-bar-field-active-project-input"]);
  const page = {
    getByTestId: name => ({
      name, visible: visible.has(name), count: async () => Number(visible.has(name)),
      isVisible: async () => visible.has(name),
      click: async () => {
        if (name === "topbar-new-project-trigger") fields.forEach(id => visible.add(id));
        if (name === "topbar-inline-project-submit") project = typed;
      },
      fill: async value => { typed = value; }, inputValue: async () => project,
    }),
  };
  await navigation.ensureE2eProjectExists(page, "codex-m338-local");
  assert.equal(project, "codex-m338-local");
});
