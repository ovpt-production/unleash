// SPDX-License-Identifier: Apache-2.0
// Bind the actual report buttons without requiring a React renderer.
// The fixtures deliberately keep report, project, workspace and mission distinct.
import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
const src = new URL("../apps/gui-renderer/src/", import.meta.url);
const source = readFileSync(new URL("spaces/ReportsSpace.tsx", src), "utf8");
const hooks = registerHooks({
  resolve(name, context, next) {
    if (context.parentURL?.startsWith(src.href) && name.startsWith(".")) {
      if (name.endsWith("/i18n")) return {shortCircuit:true, url:"data:text/javascript,export const t=k=>k"};
      if (!name.endsWith(".ts")) return next(name + ".ts", context);
    }
    return next(name, context);
  },
});
const api = await import(new URL("ipc/suiteApi.ts", src));
const {buildUnleashToScribeDeepLink} = await import(new URL("components/suite/ovptSuiteContext.ts", src));
hooks.deregister();

async function press(id, snapshotReady, response = {}, status = {}) {
  const button = source.split('data-testid="' + id + '"')[1]?.split("</Button>")[0];
  const handler = /onPress=\{(\(\) => \{[^]*?\n +\})\}/.exec(button);
  assert.ok(handler, "Update callback binding when refactoring " + id);
  const calls = [];
  const selectedReport = {reportId:"report-17", title:"Bilan", scope:"project"};
  const snapshot = snapshotReady ? {id:selectedReport.reportId} : null;
  const state = {
    selectedReport, snapshot, activeProject:"project-11", projectName:"Janvier",
    runtime:{dataWorkspaceScope:{slug:"finance"}},
    activeLocale:"fr", hectorHandoff:{missionId:"mission-29"}, suiteContext:{},
    damPublishBusy:false, hectorSendBusy:false, actionsEnabled:snapshotReady,
    scribeBaseUrl:"https://scribe.example", hectorBaseUrl:"https://hector.example",
    reportTitle: () => selectedReport.title, buildCompleteReportMarkdown: () => "Bilan complet",
    buildUnleashToHectorArtifactLink: () => null, buildUnleashToScribeDeepLink,
    t: key => key, setDamPublishBusy() {}, setDamPublishStatus(info) { status.dam = info; },
    setHectorSendBusy() {}, setHectorSendStatus(info) { status.hector = info; },
    publishArtifactToDam: async payload => { calls.push(payload); return {status:"queued", ...response}; },
    sendArtifactToHector: async payload => { calls.push(payload); return {status:"deep_link_fallback", ...response}; },
  };
  const disabled = /isDisabled=\{([^}]+)\}/.exec(button);
  if (!disabled || !runInNewContext(disabled[1], state)) {
    await runInNewContext("(" + handler[1] + ")()", state);
    await new Promise(resolve => setImmediate(resolve));
  }
  return calls;
}
test("M338-UNL-025 / Hector mission ID must not be inferred from report ID", async () => {
  const sent = await press("report-send-to-hector", true);
  assert.ok(sent.every(item => item.mission_id === "mission-29"), JSON.stringify(sent));
});
test("M338-UNL-026 / scoped DAM ingest addresses a workspace, not a local project", async () => {
  const sent = await press("publish-artifact-dam-btn", true);
  assert.equal(sent[0]?.dam_workspace_id, "finance");
});
test("M338-UNL-027 / do not publish a report shell while the snapshot is unavailable", async () => {
  const missing = await Promise.all(["report-send-to-hector","publish-artifact-dam-btn"].map(id => press(id, false)));
  assert.deepEqual(missing.flat().map(item => item.content_markdown), []);
});
test("M338-UNL-028 / HTTP 409 is distinct from a successful link-only bridge", async () => {
  const commands = [
    [api.publishArtifactToDam, {dam_workspace_id:"finance", title:"Bilan", content_markdown:"Rapport"}],
    [api.sendArtifactToHector, {mission_id:"mission-29", title:"Bilan", content_markdown:"Rapport"}],
    [api.promoteSkillToAifm, {skill_slug:"analyse", version:"1", source_app:"unleash", manifest:{}}],
  ];
  const hidden = [];
  for (const [command, payload] of commands) {
    const fetchImpl = async () => Response.json({status:409, detail:"Conflict"}, {status:409});
    try {
      const result = await command(payload, {fetchImpl});
      if (result.status === "deep_link_fallback") hidden.push(command.name);
    } catch (error) {
      assert.equal(error.status, 409);
    }
  }
  assert.deepEqual(hidden, []);
});

test("M338-UNL-031 / two DAM reports with the same title need distinct Scribe targets", async () => {
  const links = [];
  for (const asset_id of ["doc-29", "doc-30"]) {
    const status = {};
    await press("publish-artifact-dam-btn", true, {
      status:"published", asset_id, title:"Bilan", dam_workspace_id:"finance",
    }, status);
    assert.ok(status.dam?.scribeUrl);
    links.push(status.dam.scribeUrl);
  }
  assert.notEqual(links[0], links[1]);
});
test("M338-UNL-032 / a missing Hector artifact ID cannot be reported as a confirmed delivery", async () => {
  const status = {};
  await press("report-send-to-hector", true, {
    status:"ingested", mode:"server_bridge", mission_id:"mission-29", artifact_id:null,
  }, status);
  assert.notEqual(status.hector?.text, "m321.hector.ingestedOk");
});
