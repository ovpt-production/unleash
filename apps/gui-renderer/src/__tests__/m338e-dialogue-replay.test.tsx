// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
import { setActiveLocale } from "../i18n";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
const id = "24000000-0000-4000-8000-000000000001";
const other = "24000000-0000-4000-8000-000000000002";
const project = "24000000-0000-4000-8000-000000000003";
const q = (result: unknown) => ({ request_id: "local", watermark: null, result });
const ack = (req: GuiCommandInput): CommandReceipt => ({
  receipt_id: other,
  command_id: req.command_id,
  aggregate_id: req.aggregate_id,
  accepted_at: "2026-12-27T12:00:00Z",
  new_revision: 1,
  operation_id: null,
  state: "completed",
  event_cursor: { stream_id: project, sequence: 1 },
  result_ref: null,
});
const el = (s: string) => screen.getByTestId(s);
const click = async (s: string) => {
  const target = await screen.findByTestId(s);
  await act(async () => {
    fireEvent.click(target);
    await Promise.resolve();
  });
};
const change = (s: string, v: string) => fireEvent.change(el(s), { target: { value: v } });
afterEach(() => {
  vi.useRealTimers();
  setActiveLocale("fr");
});
import { BudgetSettings } from "../spaces/settings/BudgetSettings";
import { KnowledgeIndexAction } from "../spaces/KnowledgeIndexAction";
import { KnowledgeDiscovery } from "../spaces/KnowledgeDiscovery";
import { SkillDraftEditor } from "../spaces/SkillDraftEditor";
import { ChatTurnStatus } from "../spaces/chat/ChatTurnStatus";
import { ChatSendStatus } from "../spaces/chat/ChatSendStatus";
import type { ChatSender } from "../spaces/chat/useChatSend";
import { assistantTurn } from "../spaces/chat/chatViews";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import type { ReactNode } from "react";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const retry = "shared-btn-reessayer-la-meme-demande-en",
  inspect = "shared-btn-reessayer-l-inspection-du-re";
const unavailable = () =>
  Object.assign(new Error("Service occupé"), { code: "Unavailable", retry_class: "after_backoff" });
const unknown = () => Object.assign(new Error("Résultat inconnu"), { code: "OutcomeUnknown" });
const save = "budget-settings-btn-enregistrer-le-budget",
  money = "budget-settings-input-item-l613";
const pool = {
  max_active_executions: 6,
  control_reserve_mode: "soft",
  control_reserved_units: 2,
  control_burst_limit: 2,
  checkpoint_escalation_s: 30,
  project_weight: 4,
};
function network(reconcile = false, fields: object = {}, generation = id) {
  let fail = true,
    receipt: CommandReceipt | null = null,
    hit = 0;
  const send = (r: GuiCommandInput): CommandReceipt => {
    hit++;
    receipt = { ...ack(r), new_revision: r.expected_revision + 1 };
    if (fail) throw reconcile ? unknown() : unavailable();
    return receipt;
  };
  const changed = vi.fn();
  const b = new FixtureTransport({
    queries: {
      GetCommandReceipt: () => q({ lineage_status: "current", receipt }),
      GetInvocation: q({ invocation_id: other, revision: 7 }),
      ReadSettings: q({ revision: 9, execution_pool: pool, model_policy_versions: [], ...fields }),
      GetDaemonStatus: q({ authority_generation: generation, revision: 1 }),
      ListProviderProfiles: q({ profiles: [], next_after_profile_id: null }),
    },
    commands: {
      SetSettings: send,
      RequestInterruption: send,
      RebuildIndex: send,
      DeclareWorkIntent: send,
      CreateSkillDraft: send,
    },
  });
  return {
    b,
    changed,
    hits: () => hit,
    proceed: () => {
      fail = false;
    },
  };
}
for (const [tag, replay] of [
  ["Z01", false],
  ["Z02", true],
] as const)
  it(
    tag +
      " · Budget et conservation du montant initial après " +
      (replay ? "inspection du reçu" : "rejeu explicite"),
    async () => {
      const x = network(replay);
      render(<BudgetSettings transport={x.b} projectId={project} />);
      await screen.findByTestId(money);
      await waitFor(() => {
        expect(el(money)).toBeEnabled();
      });
      change(money, "26,12");
      await waitFor(() => {
        expect(el(save)).toBeEnabled();
      });
      await click(save);
      x.proceed();
      expect(x.hits()).toBe(1);
      await click(replay ? inspect : retry);
      const sent = x.b.commands("SetSettings");
      if (replay) {
        expect(x.b.queries("GetCommandReceipt")[0]?.request.payload.command_id).toBe(
          must(sent[0]).request.command_id,
        );
        expect(sent).toHaveLength(1);
      } else {
        expect(sent).toHaveLength(2);
        expect(sent[0]?.request).toEqual(sent[1]?.request);
      }
      expect(el("budget-current-limit")).toHaveTextContent("26,12");
      change(money, "");
      expect(el("budget-chart-source-caption")).toHaveTextContent("26,12");
    },
  );
for (const [tag, replay] of [
  ["Z03", false],
  ["Z04", true],
] as const)
  it(
    tag + " · Index et reprise d’un échec par " + (replay ? "vérification" : "relance"),
    async () => {
      const x = network(replay);
      render(
        <KnowledgeIndexAction
          transport={x.b}
          projectId={project}
          unavailable={false}
          disabled={false}
          onChange={x.changed}
        />,
      );
      const button = "knowledge-index-action-btn-construire-l-index";
      await click(button);
      expect(el(button)).toBeDisabled();
      x.proceed();
      await click(replay ? inspect : retry);
      expect(x.b.commands("RebuildIndex")).toHaveLength(replay ? 1 : 2);
      expect(x.changed).toHaveBeenCalledOnce();
      expect(el(button)).toBeEnabled();
    },
  );
for (const [tag, replay] of [
  ["Z05", false],
  ["Z06", true],
] as const)
  it(
    tag +
      " · La découverte reprend l’objectif déclaré sans le réécrire après " +
      (replay ? "inspection" : "rejeu"),
    async () => {
      const x = network(replay);
      render(
        <KnowledgeDiscovery
          transport={x.b}
          activeProject={project}
          searchQuery="Atlas"
          initialOpen
          onChange={x.changed}
        />,
      );
      const field = "knowledge-discovery-input-item-l371";
      change(field, "Titre à conserver");
      await click("knowledge-discovery-btn-enregistrer-l-objectif");
      expect(el(field)).toHaveValue("Titre à conserver");
      x.proceed();
      await click(replay ? inspect : retry);
      const sent = x.b.commands("DeclareWorkIntent");
      expect(sent).toHaveLength(replay ? 1 : 2);
      expect(sent.at(-1)?.request).toEqual(sent[0]?.request);
      expect(el(field)).toHaveValue("Titre à conserver");
      expect(el("knowledge-discovery-btn-lancer-la-recherche")).toBeEnabled();
    },
  );
for (const [tag, replay] of [
  ["Z07", false],
  ["Z08", true],
] as const)
  it(
    tag +
      " · La création du brouillon reprend le même identifiant lors de " +
      (replay ? "l’inspection" : "la reprise"),
    async () => {
      const x = network(replay);
      render(
        <SkillDraftEditor
          draftId={other}
          projectId={project}
          transport={x.b}
          onChange={x.changed}
        />,
      );
      await click("skill-draft-editor-disclosure-item-l956");
      change("skill-draft-editor-input-item-l1071", "Consignes exactes");
      await click("skill-draft-editor-btn-enregistrer-les-modification");
      x.proceed();
      await click(replay ? inspect : retry);
      const sent = x.b.commands("CreateSkillDraft");
      expect(sent).toHaveLength(replay ? 1 : 2);
      expect(sent[0]?.request.aggregate_id).toBe(other);
      expect(sent.at(-1)?.request).toEqual(sent[0]?.request);
      expect(el("skill-draft-editor-input-item-l1071")).toHaveValue("Consignes exactes");
      expect(el("skill-draft-editor-btn-verifier-le-brouillon")).toBeEnabled();
    },
  );
const turn = (state = "running") =>
  assistantTurn({
    turn_id: "t",
    state,
    message_id: "m",
    invocation_id: other,
    profile_id: id,
    profile_version: 3,
    model_id: "Vega",
    data_locality: "local_only",
  });
function Web({ children }: { children: ReactNode }) {
  const runtime = useRuntimeContext();
  return (
    <RuntimeContext.Provider value={{ ...runtime, runtimeMode: "web" }}>
      {children}
    </RuntimeContext.Provider>
  );
}
const stop = "chat-turn-status-btn-lecture-de-la-generation";
for (const [tag, replay] of [
  ["Z09", false],
  ["Z10", true],
] as const)
  it(
    tag +
      " · L’interruption reprend la même invocation après " +
      (replay ? "consultation du reçu" : "rejeu"),
    async () => {
      const x = network(replay);
      render(
        <Web>
          <ChatTurnStatus
            turn={turn()}
            projectId={project}
            transport={x.b}
            onRefresh={x.changed}
            onRetry={vi.fn()}
          />
        </Web>,
      );
      await click(stop);
      expect(el(stop)).toBeDisabled();
      x.proceed();
      await click(replay ? inspect : retry);
      const sent = x.b.commands("RequestInterruption");
      expect(sent).toHaveLength(replay ? 1 : 2);
      expect(sent.at(-1)?.request).toEqual(sent[0]?.request);
      expect(sent[0]?.request).toMatchObject({ aggregate_id: other, expected_revision: 7 });
      expect(x.changed).toHaveBeenCalledOnce();
      if (replay) {
        const remaining = screen.queryByTestId(stop);
        if (remaining && !remaining.hasAttribute("disabled")) await click(stop);
        expect(x.b.commands("RequestInterruption")).toHaveLength(1);
      }
      expect(el("chat-turn-status-alert-arret-demande-en-attente-de")).toBeVisible();
    },
  );
it("Z11 · Une lecture d’invocation indisponible ne crée pas de demande et peut être rafraîchie", async () => {
  const reload = vi.fn(),
    b = new FixtureTransport({
      queries: {
        GetInvocation: () => {
          throw new Error("Plus de lecture");
        },
      },
    });
  render(
    <ChatTurnStatus
      transport={b}
      turn={turn()}
      projectId={project}
      onRefresh={reload}
      onRetry={vi.fn()}
    />,
  );
  await click(stop);
  expect(el("chat-turn-status-alert-item-l260")).toBeVisible();
  expect(b.commands("RequestInterruption")).toHaveLength(0);
  await click("chat-turn-status-btn-actualiser-le-fil");
  expect(reload).toHaveBeenCalledOnce();
});
it("Z12 · Un motif inconnu de refus reste visible dans les détails techniques et le libellé humain", async () => {
  const sender: ChatSender = {
    state: { kind: "refused", code: "blocked", details: "R-3", reason: "quota_atlas" },
    locked: false,
    checking: false,
    submit: vi.fn(),
    verify: vi.fn(),
    retry: vi.fn(),
    reset: vi.fn(),
  };
  render(<ChatSendStatus active sender={sender} />);
  expect(el("chat-send-status-alert-item-l72").querySelector("p")).toHaveTextContent("quota_atlas");
  await click("chat-send-status-disclosure-technical-details");
  expect(screen.getByText("R-3")).toBeVisible();
});
it("Z13 · Des comptes de budget divergents ne doivent pas assembler un plafond et les dépenses d’une autre projection", async () => {
  const x = network(false, {
    global_budget_account: { limit_micros: 50000000, spent_micros: 3000000 },
    budget_account: { limit_micros: 12000000, spent_micros: 10000000 },
  });
  render(<BudgetSettings transport={x.b} projectId={project} />);
  await waitFor(() => {
    expect(el("budget-current-limit")).toHaveTextContent("50,00");
  });
  expect(el("budget-current-limit")).toHaveTextContent("3,00");
});
it("Z14 · Un plafond hérité non entier est écarté et un état de service incomplet suspend la sauvegarde", async () => {
  const x = network(
    false,
    {
      global_budget_account: { limit_micros: 1.75 },
      budget_account: { limit_micros: -5 },
      extra_typed: { budget_account: { limit_micros: 3000000 } },
    },
    "",
  );
  render(<BudgetSettings transport={x.b} projectId={project} />);
  await waitFor(() => {
    expect(el("budget-current-limit")).toHaveTextContent("3,00");
  });
  expect(el("capacity-authority-status")).toBeVisible();
  change(money, "13");
  expect(el(save)).toBeDisabled();
});
