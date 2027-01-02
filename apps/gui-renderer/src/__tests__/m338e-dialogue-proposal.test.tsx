// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen } from "@testing-library/react";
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
afterEach(() => {
  vi.useRealTimers();
  setActiveLocale("fr");
});
import { AiLogicAssistButton } from "../components/ui/AiLogicAssistModal";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const ref = (s: string) => "ai-logic-assist-" + s;
const open = () => click(ref("trigger")),
  analyze = () => click(ref("btn-item-l1298")),
  apply = () => click(ref("apply"));
const profile = {
  profile_id: id,
  profile_version: 3,
  profile_version_ref: "provider-profile:" + id + ":3",
  provider_kind: "ollama",
  model: "Vega",
  data_locality: "local_only",
  placement_class: "local_loopback",
  qualification: "qualified",
};
const plan = {
  workflow_id: "wf.atlas",
  name: "Rapport",
  schema_version: "unleash.workflow.v1.2",
  version: 1,
  body: { kind: "fail", code: "FIN", id: "root", message: "Terminer" },
  completion: { success_when: { op: "exists", path: "/results/root/status" } },
  budget: { max_llm_calls: 0, max_output_tokens: 0 },
  model_policy: "forbidden",
};
const profiles = (items: unknown[], next_after_profile_id: string | null = null) =>
  q({ profiles: items, next_after_profile_id });
const code = (doc: unknown) =>
  ["Conseil Atlas", "~~~json", JSON.stringify(doc), "~~~"]
    .join("\n")
    .replaceAll("~~~", String.fromCharCode(96).repeat(3));
function setup(
  opts: {
    text?: string;
    doc?: string;
    wrong?: boolean;
    mismatch?: boolean;
    noTurn?: boolean;
    scope?: boolean;
    index?: boolean;
    repeat?: boolean;
    managed?: boolean;
    domain?: "provider" | "workflow";
    status?: string;
    broken?: boolean;
    answer?: string;
  } = {},
) {
  const b = new FixtureTransport({
    queries: {
      ListProviderProfiles: (r) =>
        opts.index
          ? !r.payload.after_profile_id
            ? profiles(
                [{ ...profile, profile_id: other, model: "Ancien", qualification: "required" }],
                other,
              )
            : profiles([profile], opts.repeat ? other : null)
          : profiles([profile]),
      GetConversation: (r) => {
        if (opts.broken) throw new Error("Conversation absente");
        const reply = opts.answer ?? "m2";
        return q({
          conversation: {
            conversation_id: opts.wrong ? other : r.payload.conversation_id,
            project_id: opts.scope ? project : null,
            state: "open",
            revision: 2,
            created_at_ms: 1798761600000,
            updated_at_ms: 1798761622000,
          },
          messages: [
            {
              message_id: "m2",
              author: "assistant",
              body: opts.text ?? code(plan),
              created_at_ms: 1798761622000,
              attachments: [],
            },
          ],
          assistant_turns: opts.noTurn
            ? []
            : [
                {
                  turn_id: "t",
                  message_id: "m1",
                  response_message_id: reply,
                  invocation_id: other,
                  state: opts.status ?? "completed",
                  profile_id: opts.mismatch ? other : id,
                  profile_version: 3,
                  model_id: "Vega",
                  data_locality: "local_only",
                },
              ],
          next_cursor: null,
        });
      },
    },
    commands: { SendHumanMessage: ack },
  });
  const accept = vi.fn<(raw: string) => void>();
  function View({ raw }: { raw: string }) {
    const runtime = useRuntimeContext();
    const modal = (
      <AiLogicAssistButton
        transport={b}
        projectId={opts.scope ? project : null}
        domain={opts.domain ?? "workflow"}
        currentValue={raw}
        errorSummary="Titre absent"
        onApplyProposal={accept}
      />
    );
    return opts.managed ? (
      <RuntimeContext.Provider
        value={{
          ...runtime,
          persistentWorkspace: {
            workspace_id: project,
            tenant_id: other,
            label: "Atlas",
            return_url: null,
            guardport_mode: "local",
            c14_relay_configured: false,
            model_profile_id: null,
            allow_local_api_keys: false,
          },
        }}
      >
        {modal}
      </RuntimeContext.Provider>
    ) : (
      modal
    );
  }
  const root = render(<View raw={opts.doc ?? '{"name":"Brouillon"}'} />);
  return {
    b,
    accept,
    root,
    replace: (s: string) => {
      root.rerender(<View raw={s} />);
    },
  };
}
afterEach(() => vi.unstubAllGlobals());
it("Q01 · Une proposition structurée conforme identifie sa source et fournit exactement le plan accepté", async () => {
  const x = setup();
  await open();
  await analyze();
  expect(el(ref("patch-source"))).toHaveTextContent(/Proposition structurée du modèle/);
  expect(x.b.commands("SendHumanMessage")[0]?.request.payload.assistant_request).toMatchObject({
    profile_id: id,
    profile_version: 3,
  });
  await apply();
  expect(JSON.parse(must(x.accept.mock.calls[0])[0])).toEqual(plan);
});
it("Q02 · Les propositions incomplètes ou incompatibles laissent la correction locale comme seule source du patch", async () => {
  for (const data of [
    null,
    [],
    {},
    17,
    { ...plan, schema_version: "ancienne" },
    { ...plan, name: "  " },
    { ...plan, workflow_id: "" },
    { ...plan, model_policy: "absent" },
    { ...plan, budget: null },
    { ...plan, body: "x" },
    { ...plan, body: {} },
    { ...plan, body: { kind: "" } },
    { ...plan, completion: null },
  ]) {
    const x = setup({ text: code(data) });
    await open();
    await analyze();
    expect(el(ref("patch-source"))).toHaveTextContent(/locale/);
    await apply();
    expect((JSON.parse(must(x.accept.mock.calls[0])[0]) as { name: string }).name).toBe(
      "Brouillon",
    );
    x.root.unmount();
  }
});
it("Q03 · Un plan inchangé ne doit pas être proposé une seconde fois comme modification", async () => {
  const x = setup({ doc: JSON.stringify(plan, null, 2) });
  await open();
  await analyze();
  expect(el(ref("apply"))).toBeDisabled();
  expect(x.accept).not.toHaveBeenCalled();
});
it("Q04 · Une réponse structurée provenant d’une autre conversation ne doit pas être attribuée à ce brouillon", async () => {
  const x = setup({ wrong: true });
  await open();
  await analyze();
  expect(x.b.queries("GetConversation")[0]?.request.payload.conversation_id).not.toBe(other);
  expect(el(ref("patch-source")).textContent).not.toContain("Proposition structurée du modèle");
});
it("Q05 · Une réponse liée à un autre identifiant de message ne doit pas devenir une proposition applicable", async () => {
  const x = setup({ answer: "réponse-manquante" });
  await open();
  await analyze();
  expect(x.b.queries("GetConversation")).toHaveLength(1);
  expect(el(ref("patch-source")).textContent).not.toContain("Proposition structurée du modèle");
});
it("Q06 · Un échec de conversion de la réponse en cours ne réattribue pas le résultat d’un ancien brouillon", async () => {
  const x = setup();
  x.b.hold("GetConversation");
  await open();
  await analyze();
  expect(el(ref("apply"))).toBeDisabled();
  await act(async () => {
    x.replace('{"name":"Remplacement"}');
    await Promise.resolve();
  });
  await act(async () => {
    await x.b.release("GetConversation");
    await Promise.resolve();
  });
  expect(el(ref("patch-source"))).toHaveTextContent(/locale/);
  await apply();
  expect((JSON.parse(must(x.accept.mock.calls[0])[0]) as { name: string }).name).toBe(
    "Remplacement",
  );
});
it("Q07 · Interruption avant le reçu, fermeture sans lecture tardive de résultat", async () => {
  const x = setup();
  x.b.hold("SendHumanMessage");
  await open();
  await analyze();
  await click(ref("cancel"));
  await act(async () => {
    await x.b.release("SendHumanMessage");
    await Promise.resolve();
  });
  expect(x.b.queries("GetConversation")).toHaveLength(0);
  expect(x.accept).not.toHaveBeenCalled();
});
it("Q08 · Deux catalogues paginés fournissent une même cible sans aucune substitution de version", async () => {
  const x = setup({ scope: true, index: true });
  await open();
  await analyze();
  const pages = x.b
    .queries("ListProviderProfiles")
    .filter((r) => r.request.payload.after_profile_id === other);
  expect(pages.map((c) => c.request.project_id).sort()).toEqual([project, null].sort());
  expect(x.b.commands("SendHumanMessage")[0]?.request.payload.assistant_request).toMatchObject({
    profile_id: id,
    profile_version: 3,
  });
});
it("Q09 · Un curseur répété dans les deux catalogues interrompt la lecture sans déboucher sur une boucle", async () => {
  const x = setup({ scope: true, index: true, repeat: true });
  await open();
  expect(x.b.queries("ListProviderProfiles").length).toBeLessThanOrEqual(4);
  expect(x.b.commands("SendHumanMessage")).toHaveLength(0);
});
it("Q10 · En cas de refus métier ou de conversation introuvable le diagnostic revient à la proposition locale", async () => {
  for (const config of [{ status: "failed" }, { broken: true }]) {
    const x = setup(config);
    await open();
    await analyze();
    expect(el(ref("patch-source"))).toHaveTextContent(/locale/);
    await apply();
    expect((JSON.parse(must(x.accept.mock.calls[0])[0]) as { name: string }).name).toBe(
      "Brouillon",
    );
    x.root.unmount();
  }
});
it("Q11 · Corriger l’adresse de modèle conserve la base et désactive une application à vide", async () => {
  const x = setup({
    domain: "provider",
    doc: "https://models.example.invalid/v1/chat/completions/",
  });
  await open();
  await apply();
  expect(x.accept).toHaveBeenCalledWith("https://models.example.invalid/v1");
  x.replace("https://models.example.invalid/v1");
  await open();
  expect(el(ref("apply"))).toBeDisabled();
});
it("Q12 · Les chemins de résultat et budgets par défaut sont normalisés selon la définition", async () => {
  for (const [input, expected] of [
    ["results/total", "/results/total"],
    ["entier", "/results/root/status"],
  ] as const) {
    const x = setup({
      doc: JSON.stringify({
        name: "Bilan",
        model_policy: "allowed_bounded",
        completion: { success_when: { op: "exists", path: input } },
      }),
    });
    await open();
    await apply();
    const data = JSON.parse(must(x.accept.mock.calls[0])[0]) as {
      budget: Record<string, unknown>;
      completion: { success_when: { path: string } };
    };
    expect(data.budget).toMatchObject({ max_llm_calls: 4, max_output_tokens: 2048 });
    expect(data.completion.success_when.path).toBe(expected);
    x.root.unmount();
  }
});
it("Q13 · Sous EN le contenu envoyé au modèle simulé ne doit pas exiger une explication en français", async () => {
  setActiveLocale("en", { persist: false });
  const x = setup();
  await open();
  await analyze();
  const sent = must(x.b.commands("SendHumanMessage")[0]).request;
  expect(String(sent.payload.body)).not.toContain("explique en français");
});
it("Q14 · Une réponse en texte simple sans tour reste une explication distincte de la proposition calculée", async () => {
  setup({ noTurn: true, text: "Ajuster le titre du plan." });
  await open();
  await analyze();
  expect(screen.getByText("Ajuster le titre du plan.")).toBeVisible();
  expect(el(ref("patch-source"))).toHaveTextContent(/locale/);
});
it("Q15 · En mode entreprise le catalogue et les profils concordants transmettent une seule fois la bonne cible", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        Response.json({
          source: "aifm_c14",
          fetched_at: "2026-12-27T11:05:00Z",
          policy_locked: true,
          default_model_id: "Vega",
          models: [
            {
              id: "Vega",
              provider: "OVPT",
              display_name: "Vega",
              status: "active",
              capabilities: ["tools"],
              context_window: 65536,
              is_default: true,
            },
          ],
        }),
      ),
    ),
  );
  const x = setup({ managed: true });
  await open();
  await analyze();
  expect(x.b.commands("SendHumanMessage")[0]?.request.payload.assistant_request).toMatchObject({
    profile_id: id,
    profile_version: 3,
  });
});
