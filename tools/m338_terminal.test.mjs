// SPDX-License-Identifier: Apache-2.0
// No shell, browser or live terminal is invoked. Test the actual send form with a
// registered acquisition receipt, then check the byte limit before submission.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { runInNewContext } from "node:vm";

const src = new URL("../apps/gui-renderer/src/", import.meta.url);
const hooks = registerHooks({
  resolve(name, context, next) {
    return next(name === "./uuid" ? "./uuid.ts" : name, context);
  },
});
const { buildSendTerminalInputCommand } = await import(new URL("ipc/terminalInput.ts", src));
hooks.deregister();
const terminalId = "00000000-0000-4000-8000-000000000022";
const processRunUuid = "00000000-0000-4000-8000-000000000023";
const projectId = "00000000-0000-4000-8000-000000000024";
const leaseId = "00000000-0000-4000-8000-000000000025";

test("M338-UNL-015 / a control intent is not a new terminal lease", async () => {
  // Exercise the existing form's JS callback in isolation, not a transcription.
  const source = readFileSync(new URL("spaces/TerminalsSpace.tsx", src), "utf8");
  const handler = /onSubmit=\{(\(event\) => \{[^]*?\})\}\s+data-testid="terminals-form-item-/.exec(source);
  assert.ok(handler, "Update the form binding if the handler moves");
  const sent = [];
  const cmd = {
    submitReceipt: async (operation, args) => {
      assert.equal(operation, "AcquireTerminal");
      assert.equal(args.payload.terminal_id, terminalId);
      // crates/unleash-store/src/commands.rs:1629-1644, 1804.
      return {
        state: "accepted", aggregate_id: terminalId, new_revision: 5,
        result_ref: "terminal-control:00000000-0000-4000-8000-000000000026",
      };
    },
    submit: async (operation, args) => {
      sent.push({ operation, lease: args.payload.lease_id, fence: args.payload.fence });
      return false;
    },
  };
  const submit = runInNewContext('(' + handler[1] + ')', {
    canUseLease: false, canAcquireControl: true, activeProject: projectId,
    selectedProcess: {terminalId, processRunUuid, leaseId: null, fence: 7, controlRevision: 4},
    projectsDir: {selectedProject: {revision: 2}}, effectiveInputSeq: 2,
    ptyInput: "échantillon", buildSendTerminalInputCommand, cmd,
    pendingPtyFocusRef: {current: false}, ptyInputRef: {current: null},
  });
  submit({preventDefault() {}});
  await new Promise(resolve => setImmediate(resolve));
  // No renewed ListProcesses projection yet; the old fence (7) is stale.
  assert.deepEqual(sent, [], "Wait for the observed lease and fresh fence before sending");
});

test("M338-UNL-016 / enforce 65536 octets including the final newline for UTF-8 input", () => {
  const build = inputText => buildSendTerminalInputCommand({
    terminalId, projectId, processRunUuid, leaseId, fence: 8, inputSeq: 1, controlRevision: 5, inputText,
  });
  const exact = build("é".repeat(32767) + "x");
  assert.equal(exact.payload.payload_bytes.length, 65536);
  const tooLarge = build("é".repeat(32768));
  assert.equal(tooLarge?.payload.payload_bytes.length ?? 0, 0,
    "No unsendable TerminalInputRequest should be constructed");
});
