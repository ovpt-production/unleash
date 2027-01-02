// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
  await act(async () => {
    fireEvent.click(await screen.findByTestId(s));
  });
};
const change = (s: string, v: string) => fireEvent.change(el(s), { target: { value: v } });
afterEach(() => {
  vi.useRealTimers();
  setActiveLocale("fr");
});
import { AiLogicAssistButton } from "../components/ui/AiLogicAssistModal";
import { ModelCombobox } from "../components/ui/ModelCombobox";
import { ToastProvider, useToast } from "../components/ui/ToastProvider";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const ai = (s: string) => "ai-logic-assist-" + s;
const hit = (s: string) => click(ai(s));
const empty = q({ profiles: [], next_after_profile_id: null });
const assist = (
  bus = new FixtureTransport({ queries: { ListProviderProfiles: empty } }),
  source = '{"name":"Factures"}',
) => {
  const configure = vi.fn(),
    apply = vi.fn<(raw: string) => void>();
  const view = (doc: string) => (
    <AiLogicAssistButton
      compact
      buttonLabel="Conseiller"
      transport={bus}
      domain="workflow"
      errorSummary="Champ manquant"
      currentValue={doc}
      onApplyProposal={apply}
      onConfigureModel={configure}
    />
  );
  const mounted = render(view(source));
  return {
    apply,
    configure,
    bus,
    replace: (doc: string) => {
      mounted.rerender(view(doc));
    },
  };
};
const gone = async () => {
  await waitFor(() => {
    expect(screen.queryByTestId(ai("modal"))).toBeNull();
  });
};
it("A01 [45,46,47,51] · Deux fermetures explicites et Échap abandonnent sans application ni lancement", async () => {
  const { bus, apply } = assist();
  for (const method of ["cancel", "btn-fermer-l-assistant", "escape"]) {
    await hit("trigger");
    expect(el(ai("modal"))).toBeVisible();
    expect(el(ai("diff"))).toHaveTextContent("Factures");
    if (method === "escape") {
      // La restauration du focus de la fenêtre précédente est différée par React Aria.
      const close = el(ai("btn-fermer-l-assistant"));
      act(() => {
        close.focus();
      });
      expect(close).toHaveFocus();
      fireEvent.keyDown(close, { key: "Escape", code: "Escape" });
      fireEvent.keyUp(close, { key: "Escape", code: "Escape" });
    } else await hit(method);
    await gone();
  }
  expect(bus.commands("SendHumanMessage")).toHaveLength(0);
  expect(apply).not.toHaveBeenCalled();
});
it("A02 [45,48,49] · Lecture en panne puis liste vide, configurer ferme la fenêtre et transfère une seule fois", async () => {
  let retry = false;
  const bus = new FixtureTransport({
    queries: {
      ListProviderProfiles: () => {
        if (!retry) throw new Error("Liste indisponible");
        return empty;
      },
    },
  });
  const { configure, apply } = assist(bus);
  await hit("trigger");
  expect(screen.queryByTestId(ai("btn-configurer-un-modele-ia"))).toBeNull();
  const before = bus.queries("ListProviderProfiles").length;
  expect(before).toBeGreaterThan(0);
  retry = true;
  await hit("btn-reessayer-la-lecture");
  expect(bus.queries("ListProviderProfiles").length).toBeGreaterThan(before);
  await hit("btn-configurer-un-modele-ia");
  await gone();
  expect(configure).toHaveBeenCalledTimes(1);
  expect(apply).not.toHaveBeenCalled();
});
it("A03 [45,52] · Appliquer une correction locale conserve le titre et construit un budget borné", async () => {
  const { apply, bus } = assist();
  await hit("trigger");
  await hit("apply");
  await gone();
  expect(apply).toHaveBeenCalledTimes(1);
  expect(JSON.parse(must(apply.mock.calls[0])[0])).toMatchObject({
    name: "Factures",
    schema_version: "unleash.workflow.v1.2",
    budget: { max_llm_calls: 0, max_duration_seconds: 120 },
  });
  expect(bus.commands("SendHumanMessage")).toHaveLength(0);
});
const ready = q({
  profiles: [
    {
      profile_id: id,
      profile_version: 1,
      profile_version_ref: "provider-profile:" + id + ":1",
      provider_kind: "openai",
      model: "gpt-6-luna",
      data_locality: "approved_remote",
      placement_class: "external_cloud",
      qualification: "qualified",
      subject_status: null,
    },
  ],
  next_after_profile_id: null,
});
function model(fail = false) {
  return new FixtureTransport({
    queries: {
      ListProviderProfiles: ready,
      GetConversation: q({
        conversation: {
          conversation_id: "c1",
          state: "active",
          revision: 1,
          created_at_ms: 1,
          updated_at_ms: 2,
        },
        messages: [
          {
            message_id: "m2",
            author: "assistant",
            body: "Utiliser un titre lisible.",
            created_at_ms: 2,
            attachments: [],
          },
        ],
        assistant_turns: [
          {
            turn_id: "t1",
            message_id: "m1",
            response_message_id: "m2",
            invocation_id: "inv1",
            state: "completed",
            profile_id: id,
            profile_version: 1,
            model_id: "gpt-6-luna",
            data_locality: "approved_remote",
          },
        ],
        next_cursor: null,
      }),
    },
    commands: {
      SendHumanMessage: (req) => {
        if (fail) throw new Error("Simulé");
        return ack(req);
      },
    },
  });
}
it("A04 [50,52] · Requête unique et bouton d’application inactif en vol, explication distincte de la proposition", async () => {
  const bus = model();
  bus.hold("SendHumanMessage");
  const { apply } = assist(bus);
  await hit("trigger");
  expect(bus.commands("SendHumanMessage")).toHaveLength(0);
  await hit("btn-item-l1298");
  expect(el(ai("apply"))).toBeDisabled();
  await hit("btn-item-l1298");
  expect(bus.commands("SendHumanMessage")).toHaveLength(1);
  await act(async () => {
    await bus.release("SendHumanMessage");
    await Promise.resolve();
  });
  expect(await screen.findByText(/Utiliser un titre lisible/)).toBeVisible();
  expect(el(ai("patch-source"))).toHaveTextContent(/locale/);
  await hit("apply");
  expect((JSON.parse(must(apply.mock.calls[0])[0]) as { name: string }).name).toBe("Factures");
});
it("A05 [50,51] · Échec de génération, repli local et annulation sans mutation", async () => {
  const { apply, bus } = assist(model(true));
  await hit("trigger");
  await hit("btn-item-l1298");
  expect(bus.commands("SendHumanMessage")).toHaveLength(1);
  expect(el(ai("patch-source"))).toHaveTextContent(/locale/);
  expect(el(ai("apply"))).toBeEnabled();
  await hit("cancel");
  await gone();
  expect(apply).not.toHaveBeenCalled();
});
it("A06 [52] · Sous EN le bouton proposant la correction locale est traduit", async () => {
  setActiveLocale("en");
  assist();
  await hit("trigger");
  expect(el(ai("apply")).textContent).not.toContain("Appliquer la correction locale");
});
it("A07 [52] · Changer le brouillon ouvert remplace l’ancienne correction", async () => {
  const { apply, replace } = assist();
  await hit("trigger");
  replace('{"name":"Nouveau","model_policy":"forbidden","budget":{"max_llm_calls":5}}');
  await hit("apply");
  expect(JSON.parse(must(apply.mock.calls[0])[0])).toMatchObject({
    name: "Nouveau",
    budget: { max_llm_calls: 0 },
  });
});
const mc = (s: string) => "model-combobox-" + s;
const options = [
  { id: "zz", label: "Périmé", tier: "cloud" },
  {
    id: "base",
    label: "Base",
    providerLabel: "École",
    tier: "self_hosted",
    capabilities: ["tools"],
  },
  {
    id: "zz",
    label: "Direct",
    tier: "local",
    capabilities: ["vision"],
    detectedLive: true,
    format: "GGUF",
    quantization: "Q5",
  },
  { id: "aa", label: "Vif", tier: "local", detectedLive: true },
] as const;
function Combo() {
  const [choice, choose] = useState("zz");
  return (
    <>
      <ModelCombobox
        value={choice}
        onChange={choose}
        options={options}
        description="Choix"
        required
        className="audit"
      />
      <output data-testid="actual">{choice}</output>
    </>
  );
}
it("A08 [53,54] · La recherche insensible aux accents filtre par fournisseur et conserve l’identifiant sélectionné", async () => {
  render(<Combo />);
  const user = userEvent.setup(),
    box = el(mc("search"));
  expect(box).toHaveValue("Direct");
  await user.click(box);
  expect(el(mc("listbox"))).not.toHaveTextContent("Périmé");
  expect(screen.getAllByRole("option").map((x) => x.getAttribute("data-testid"))).toEqual(
    ["aa", "zz", "base"].map((s) => mc("option-" + s)),
  );
  await user.clear(box);
  await user.type(box, "ecole");
  expect(screen.getAllByRole("option")).toHaveLength(1);
  await user.click(el(mc("option-base")));
  await user.tab();
  expect(el("actual")).toHaveTextContent(/^base$/);
  expect(box).toHaveValue("Base");
});
it("A09 [53,54] · Abandonner une recherche vide restaure le choix confirmé", async () => {
  render(<Combo />);
  const user = userEvent.setup(),
    box = el(mc("search"));
  await user.clear(box);
  await user.type(box, "aucun-resultat");
  expect(el(mc("view-item-l251"))).toBeVisible();
  expect(screen.queryAllByTestId(/^model-combobox-option-/)).toHaveLength(0);
  await user.keyboard("{Escape}");
  expect(box).toHaveValue("Direct");
  expect(el("actual")).toHaveTextContent(/^zz$/);
});
it("A10 [55,56] · Un identifiant libre reçoit le focus, survit au repli et cède à un choix connu", async () => {
  render(<Combo />);
  await click(mc("custom-toggle"));
  const input = el(mc("custom-input"));
  await waitFor(() => {
    expect(input).toHaveFocus();
  });
  change(mc("custom-input"), "mon-lora:latest");
  await click(mc("custom-toggle"));
  expect(screen.queryByTestId(mc("custom-input"))).toBeNull();
  expect(el(mc("search"))).toHaveValue("mon-lora:latest");
  await click(mc("custom-toggle"));
  expect(el(mc("custom-input"))).toHaveValue("mon-lora:latest");
  await waitFor(() => {
    expect(el(mc("custom-input"))).toHaveFocus();
  });
  await userEvent.click(el(mc("search")));
  await userEvent.click(el(mc("option-aa")));
  expect(el("actual")).toHaveTextContent(/^aa$/);
  expect(screen.queryByTestId(mc("custom-input"))).toBeNull();
});
function Snack() {
  const add = useToast().notify;
  return (
    <>
      <button
        onClick={() => {
          add({ title: "Premier", tone: "attention", description: "Lecture", durationMs: 1000 });
        }}
      >
        Créer
      </button>
      <button
        onClick={() => {
          for (const title of ["Deux", "Trois", "Quatre", "Cinq"]) add({ title, durationMs: 0 });
        }}
      >
        Rafale
      </button>
    </>
  );
}
it("A11 [57] · Fermer restitue le focus et garde les autres notifications d’une rafale", async () => {
  render(
    <ToastProvider>
      <Snack />
    </ToastProvider>,
  );
  const trigger = screen.getByText("Créer");
  trigger.focus();
  fireEvent.click(trigger);
  const close = el("toast-close-1");
  act(() => {
    close.focus();
  });
  fireEvent.click(screen.getByText("Rafale"));
  expect(close).toHaveFocus();
  expect(screen.queryByText("Deux")).toBeNull();
  await click("toast-close-1");
  expect(screen.queryByText("Premier")).toBeNull();
  expect(trigger).toHaveFocus();
  expect(screen.getAllByTestId(/^toast-close-/)).toHaveLength(3);
});
it("A12 [57] · Le survol puis le focus suspendent le même délai, même lorsque la souris quitte la notification", () => {
  vi.useFakeTimers();
  render(
    <ToastProvider>
      <Snack />
    </ToastProvider>,
  );
  fireEvent.click(screen.getByText("Créer"));
  const card = el("toast-item-1"),
    close = el("toast-close-1");
  act(() => {
    vi.advanceTimersByTime(600);
  });
  fireEvent.mouseEnter(card);
  act(() => {
    close.focus();
  });
  fireEvent.mouseLeave(card);
  act(() => {
    vi.advanceTimersByTime(1400);
  });
  expect(card).toBeVisible();
  act(() => {
    close.blur();
  });
  act(() => {
    vi.advanceTimersByTime(399);
  });
  expect(card).toBeVisible();
  act(() => {
    vi.advanceTimersByTime(2);
  });
  expect(card).not.toBeInTheDocument();
});
