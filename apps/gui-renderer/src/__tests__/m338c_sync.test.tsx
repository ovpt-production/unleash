// SPDX-License-Identifier: Apache-2.0
import { act, render, renderHook, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
import { WorkflowDraftsSection } from "../spaces/WorkflowDraftsSection";
import { useChatSend } from "../spaces/chat/useChatSend";
import { messageCommit } from "../spaces/chat/chatViews";
import {
  parseSyncedSkillsCatalog,
  isSyncedSkillsTruncated,
  isSyncedSkillsOfflineFallback,
  isSyncedSkillsWriteFailed,
  isSyncedSkillsReadError,
} from "../ipc/enterpriseCatalog";
import { parseWebAuthStatus } from "../ipc/webBridge";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";

const uid = (n: number) => "75000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = uid(1),
  conversation = uid(2),
  answer = uid(3);
const message = {
  projectId: project,
  conversationId: conversation,
  revision: 6,
  body: "Facture été",
  attachments: [{ kind: "project", id: project }],
};
const binding = { draftKey: "draft", body: message.body, attachmentKeys: [project] };
const receipt = (c: GuiCommandInput): CommandReceipt => ({
  command_id: c.command_id,
  aggregate_id: c.aggregate_id,
  receipt_id: uid(4),
  accepted_at: "2027-01-01T10:00:00Z",
  new_revision: c.expected_revision + 1,
  operation_id: null,
  event_cursor: { stream_id: uid(5), sequence: 9 },
  state: "completed",
  result_ref: "message:" + answer,
});
const q = (result: unknown) => ({ result, request_id: uid(10), watermark: null });
it.each([
  ["wf.intent.revue.client42", "wf.intent.devis.client42"],
  ["bilan.vente", "bilan-vente"],
  [uid(14), uid(15)],
  ["analyse.facture", "analyse.fournisseur"],
])("C017 / graph buttons distinguish neighboring IDs %s and %s", async (a, b) => {
  const items = [a, b].map((workflow_id, index) => ({
    workflow_id,
    workflow_version_id: uid(70 + index),
    version: 1,
    status: "published",
    digest: "sha256:" + "a".repeat(64),
  }));
  const bus = new FixtureTransport({
    queries: {
      ListWorkflows: ({ payload }) => q({ items: payload.visibility === "draft" ? [] : items }),
      ListRuns: q({ items: [] }),
    },
  });
  render(<WorkflowDraftsSection transport={bus} projectId={project} onNavigateRuns={vi.fn()} />);
  const graph = await screen.findAllByRole("button", { name: /^Voir le graphe/ });
  expect(graph).toHaveLength(2);
  const labels = graph.map((el) => el.getAttribute("aria-label"));
  expect(new Set(labels).size, JSON.stringify(labels)).toBe(2);
});

it.each([
  { total: 2, limit: 2 },
  { total: 2, limit: 3 },
  { total: 3, limit: 2 },
])("C018 / skills count at the known upper boundary $total / $limit", ({ total, limit }) => {
  const skills = [
    { id: "s1", version: "2" },
    { id: "s2", version: "3" },
  ];
  const parsed = parseSyncedSkillsCatalog({
    skills,
    source: "aifm_live",
    enterprise_managed: true,
    count: 2,
    total_count: total,
    limit,
    truncated: false,
  });
  expect(parsed.skills).toHaveLength(2);
  expect(isSyncedSkillsTruncated(parsed)).toBe(total > 2);
});

it.each(["pvc_write_failed", "pvc_read_failed", "pvc_cache_offline_fallback", "aifm_live"])(
  "Skills / the error source %s is preserved with the last usable records",
  (source) => {
    const catalog = parseSyncedSkillsCatalog({
      skills: [
        null,
        {},
        {
          id: "a",
          description: "Note",
          source: "dossier",
          updated_at: "2027-01-01T00:00:00Z",
          version: "2",
          name: "Analyse",
          triggers: [" A ", null],
        },
      ],
      source,
    });
    expect(catalog.skills).toHaveLength(1);
    expect(catalog.skills[0]).toMatchObject({ name: "Analyse", triggers: ["A"] });
    expect(isSyncedSkillsReadError(catalog)).toBe(source === "pvc_read_failed");
    expect(isSyncedSkillsWriteFailed(catalog)).toBe(source === "pvc_write_failed");
    expect(isSyncedSkillsOfflineFallback(catalog)).toBe(source === "pvc_cache_offline_fallback");
    expect(isSyncedSkillsTruncated(null)).toBe(false);
  },
);

it("Workspace / normalize the parameters of a mounted workspace and preserve zero used bytes", () => {
  const workspace = {
    workspace_id: "one",
    tenant_id: "t",
    label: " Dossier ",
    guardport_mode: "broker_only",
    c14_relay_configured: true,
    allow_local_api_keys: false,
    model_profile_id: "model",
    data_workspace_id: project,
    data_workspace_slug: "a",
    data_workspace_label: "Dossier",
    allow_public_workspace_read: false,
    workspace_dir: " /work ",
    skills_dir: " /skills ",
    storage_limit_mib: 1024,
    storage_used_bytes: 0,
    skills_sync_status: {
      count: 0,
      synced_at: " 2027-01-01T00:00:00Z ",
      aifm_skills_url: "https://aifm.airgap.demo.ovpt.ai/skills",
    },
  };
  const status = parseWebAuthStatus({
    auth_mode: "persistent_confined_ui",
    authenticated: true,
    actor_label: null,
    csrf_token: null,
    capabilities: { secret_write_only: false, remote_oauth: false },
    persistent_workspace: workspace,
    data_workspace_scope: {
      slug: "a",
      label: "Equipe",
      workspace_id: project,
      confined: true,
      allow_public_workspace_read: false,
      authorized_workspaces: [" a ", null, ""],
    },
  });
  expect(status?.persistent_workspace).toMatchObject({
    workspace_dir: "/work",
    skills_dir: "/skills",
    storage_used_bytes: 0,
    storage_limit_mib: 1024,
    skills_sync_status: { count: 0, synced_at: "2027-01-01T00:00:00Z" },
  });
  expect(status?.data_workspace_scope?.authorized_workspaces).toEqual(["a"]);
});

it("Chat / backoff retry must use the exact same draft, command, target and bytes", async () => {
  let phase = 0;
  const bus = new FixtureTransport({
    commands: {
      SendHumanMessage: (input) => {
        if (phase++ === 0)
          throw Object.assign(new Error("Busy"), {
            code: "ResourceBusy",
            retry_class: "after_backoff",
          });
        return receipt(input);
      },
    },
  });
  const commit = vi.fn();
  const hook = renderHook(() => useChatSend(bus, commit, vi.fn()));
  await act(async () => {
    hook.result.current.submit(message);
    hook.result.current.submit(message);
    await Promise.resolve();
  });
  expect(hook.result.current.state.kind).toBe("retryable");
  expect(hook.result.current.locked).toBe(true);
  await act(async () => {
    hook.result.current.retry();
    await Promise.resolve();
  });
  const requests = bus.commands("SendHumanMessage").map((c) => c.request);
  expect(requests).toHaveLength(2);
  expect(requests[0]).toEqual(requests[1]);
  expect(commit).toHaveBeenCalledOnce();
  expect(hook.result.current.state.kind).toBe("committed");
  act(() => {
    hook.result.current.reset();
  });
  expect(hook.result.current.state.kind).toBe("idle");
});

it.each(["historical", "expired", "unavailable", "unconfirmed", "committed"] as const)(
  "Chat / inspect a lost send once and keep the thread intact (%s)",
  async (outcome) => {
    let captured: GuiCommandInput | undefined;
    const bus = new FixtureTransport({
      commands: {
        SendHumanMessage: (input) => {
          captured = input;
          throw Object.assign(new Error("lost"), { code: "OutcomeUnknown" });
        },
      },
      queries: {
        GetCommandReceipt: () => {
          if (!captured) throw new Error("Missing command");
          if (outcome === "unavailable") throw new Error("Retry later");
          if (outcome === "expired")
            throw Object.assign(new Error("Expired"), {
              reason_code: "IDEMPOTENCY_WINDOW_EXPIRED",
            });
          if (outcome === "unconfirmed")
            throw Object.assign(new Error("Not found"), { code: "NotFoundOrHidden" });
          return q({
            lineage_status: outcome === "historical" ? "historical" : "current",
            receipt: receipt(captured),
          });
        },
      },
    });
    const commit = vi.fn();
    const hook = renderHook(() => useChatSend(bus, commit, vi.fn()));
    await act(async () => {
      hook.result.current.submit({ ...message, draftBinding: binding });
      await Promise.resolve();
    });
    expect(hook.result.current.locked).toBe(true);
    act(() => {
      hook.result.current.submit(message);
    });
    await act(async () => {
      await Promise.all([hook.result.current.verify(), hook.result.current.verify()]);
    });
    expect(bus.queries("GetCommandReceipt")).toHaveLength(1);
    expect(bus.commands("SendHumanMessage")).toHaveLength(1);
    if (outcome === "committed") {
      expect(commit).toHaveBeenCalledWith(
        { conversationId: conversation, messageId: answer, receiptId: uid(4) },
        binding,
      );
    } else {
      expect(commit).not.toHaveBeenCalled();
      expect(hook.result.current.state).toMatchObject({ kind: "unknown", check: outcome });
      act(() => {
        hook.result.current.reset({ forceTerminalUnknown: true });
      });
      expect(hook.result.current.locked).toBe(outcome !== "expired" && outcome !== "historical");
    }
  },
);

it("Chat / non-matching or incomplete acknowledgements never commit another conversation", () => {
  const request = {
    project_id: project,
    aggregate_id: conversation,
    expected_revision: 6,
    command_id: uid(25),
    payload: {},
  };
  for (const partial of [
    { receipt_id: null },
    { new_revision: 6 },
    { new_revision: 6.5 },
    { command_id: uid(26) },
    { aggregate_id: uid(30) },
    { result_ref: "missing" },
    { result_ref: "message:invalid" },
  ])
    expect(messageCommit({ ...receipt(request), ...partial }, request)).toBeNull();
});
it("Chat / a revision conflict refreshes the thread and preserves input for editing", async () => {
  const bus = new FixtureTransport({
    commands: {
      SendHumanMessage: () => {
        throw Object.assign(new Error("Conflict"), {
          code: "RevisionConflict",
          retry_class: "after_refresh",
        });
      },
    },
  });
  const refresh = vi.fn();
  const commit = vi.fn();
  const hook = renderHook(() => useChatSend(bus, commit, refresh));
  await act(async () => {
    hook.result.current.submit({ ...message, draftBinding: binding });
    await Promise.resolve();
  });
  expect(refresh).toHaveBeenCalledOnce();
  expect(commit).not.toHaveBeenCalled();
  expect(hook.result.current.state).toMatchObject({ kind: "refused", code: "RevisionConflict" });
  expect(hook.result.current.locked).toBe(false);
});
