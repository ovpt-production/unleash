// SPDX-License-Identifier: Apache-2.0
// M338 F. Rendu local. Seules les commandes du transport de test sont observées.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
const id = (n: number) => "88000001-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1);
const q = (result: unknown) => ({ result, request_id: id(90), watermark: null });
const ack = (cmd: GuiCommandInput): CommandReceipt => ({
  command_id: cmd.command_id,
  receipt_id: id(91),
  state: "completed",
  aggregate_id: cmd.aggregate_id,
  event_cursor: { stream_id: id(92), sequence: 9 },
  accepted_at: "2027-01-02T10:00:00Z",
  new_revision: cmd.expected_revision + 1,
  operation_id: null,
});
const el = (s: string) => screen.getByTestId(s);
const has = (s: string) => screen.queryByTestId(s);
const key = async (s: string) => screen.findByTestId(s);
const click = async (s: string) => {
  const a = await key(s);
  expect(a).not.toBeDisabled();
  await act(async () => {
    fireEvent.click(a);
    await Promise.resolve();
  });
};
const edit = async (s: string, v: string) => {
  await act(async () => {
    fireEvent.change(el(s), { target: { value: v } });
    await Promise.resolve();
  });
};
const pick = async (s: string, re: RegExp) => {
  const user = userEvent.setup();
  await user.click(await key(s + "-toggle"));
  await user.click(await screen.findByRole("option", { name: re }));
};
const settle = async () =>
  act(async () => {
    await Promise.resolve();
  });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  history.replaceState(null, "", "/");
});

const emulator = vi.hoisted(() => {
  const wheel: (ev: WheelEvent) => boolean = () => true;
  return {
    scroll: vi.fn(),
    write: vi.fn(),
    dispose: vi.fn(),
    reset: vi.fn(),
    offline: false,
    wheel,
  };
});
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 64;
    rows = 10;
    textarea = document.createElement("textarea");
    element = document.createElement("div");
    buffer = {
      active: {
        viewportY: 40,
        baseY: 40,
        length: 50,
        getLine: (n: number) => (n < 50 ? { isWrapped: false } : undefined),
      },
    };
    options: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) {
      this.options = opts;
    }
    open(host: HTMLElement) {
      if (emulator.offline) throw new Error("Émulateur absent");
      const view = document.createElement("div");
      view.className = "xterm-viewport";
      Object.defineProperty(view, "clientHeight", { value: 200 });
      this.element.append(view, this.textarea);
      host.append(this.element);
    }
    attachCustomWheelEventHandler(cb: (ev: WheelEvent) => boolean) {
      emulator.wheel = cb;
    }
    write(text: string, done?: () => void) {
      emulator.write(text);
      done?.();
    }
    onRender(cb: () => void) {
      cb();
      return { dispose: vi.fn() };
    }
    onScroll() {
      return { dispose: vi.fn() };
    }
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
    }
    scrollToLine(line: number) {
      this.buffer.active.viewportY = Math.max(0, Math.min(40, line));
      emulator.scroll(this.buffer.active.viewportY);
    }
    scrollLines(delta: number) {
      this.scrollToLine(this.buffer.active.viewportY + delta);
    }
    scrollPages(pages: number) {
      this.scrollLines(pages * this.rows);
    }
    scrollToTop() {
      this.scrollToLine(0);
    }
    scrollToBottom() {
      this.scrollToLine(40);
    }
    reset = emulator.reset;
    dispose = emulator.dispose;
  },
}));

import { TerminalsSpace } from "../spaces/TerminalsSpace";
import { I18nProvider, resetLocaleForTests } from "../i18n";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
afterEach(() => {
  cleanup();
  resetLocaleForTests();
});
const unit = (n = 1, seq = 1) => ({
  terminal_id: id(20 + n),
  process_run_uuid: id(40 + n),
  lease_id: id(50 + n),
  resource_fence: 7,
  action_id: id(30 + n),
  state: "live",
  revision: 9,
  control_revision: 3,
  next_input_seq: seq,
  cwd_canonical: n === 1 ? "/atelier/Papier" : "/atelier/Carton",
});
const refresh = "terminals-btn-actualiser-les-sessions-2";
async function mount(cfg: FixtureConfig = {}, language = "fr") {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const bus = new FixtureTransport({
    queries: {
      ListProjects: q([{ project_id: project, name: "Atelier", revision: 4 }]),
      ListProcesses: q({ items: [unit(1, 8), unit(2)] }),
      InspectRecovery: q({ items: [] }),
      ReadTerminalLog: q({ text: "Sortie du lot" }),
      ...cfg.queries,
    },
    commands: { SendTerminalInput: ack, AcquireTerminal: ack, ...cfg.commands },
  });
  render(
    <I18nProvider initialLocale={language}>
      <TerminalsSpace transport={bus} />
    </I18nProvider>,
  );
  await settle();
  return bus;
}

const A = id(31),
  B = id(32),
  E = id(70),
  F = id(71);
const ref = "sha256:" + "a".repeat(64),
  otherRef = "sha256:" + "b".repeat(64);
const recovery = "terminals-disclosure-actions-a-reconcilier-p0-en",
  choose = "terminals-btn-selectionner",
  outcome = "terminals-select-item-l1892",
  reason = "terminals-input-item-l1916",
  evidence = "terminals-field-preuve-d-observation-reconci",
  external = "terminals-field-preuve-externe-decision-huma",
  record = "terminals-btn-enregistrer-le-constat",
  decision = "terminals-select-decision-humaine",
  motive = "terminals-input-item-l2092",
  confirm = "terminals-toggle-item-l2154",
  resolve = "terminals-btn-enregistrer-la-decision";
const externalChoice = "external_effect_confirmed_by_evidence",
  agreement = "confirmed_success",
  err = "terminals-alert-item-l1964",
  err2 = "terminals-alert-item-l2140";
const observation = (action_id: string, evidence_id: string, summary: string, digest = ref) => ({
  event_type: "ObservationRecorded",
  payload: { action_id, evidence_id, summary, digest },
});
const known = observation(A, E, "Réception"),
  nextObs = observation(A, F, "Classement", otherRef);
const issue = (action_id: string, revision = 6) => ({
  action_id,
  project_id: project,
  revision,
  last_dispatch_id: id(90),
  state: "outcome_unknown",
  reason: action_id === A ? "Papier" : "Carton",
});
const result = (evidence_id = E, action_id = A) => ({
  availability: "available",
  action_id,
  evidence_id,
});
async function open(cfg: FixtureConfig = {}, language = "fr") {
  const bus = await mount(
    {
      queries: {
        InspectRecovery: q({ items: [issue(A), issue(B)] }),
        SearchEvents: q({ items: [known, nextObs] }),
        ReadEvidence: ({ payload }) => q(result(String(payload.evidence_id))),
        ...cfg.queries,
      },
      commands: { ReconcileAction: ack, ResolveActionOutcome: ack, ...cfg.commands },
    },
    language,
  );
  await click(recovery);
  await select(0);
  return bus;
}
async function select(n: number) {
  const button = must(screen.getAllByTestId(choose)[n]);
  await act(async () => {
    fireEvent.click(button);
    await Promise.resolve();
  });
  expect(button).toHaveAttribute("aria-pressed", "true");
}
async function both() {
  await edit(outcome, agreement);
  await edit(reason, "Vérifié");
  await edit(decision, externalChoice);
  await edit(motive, "Vérifié");
  await click(confirm);
}
it("FO01 Un identifiant exact suffit à valider le constat sur la bonne action", async () => {
  const bus = await open();
  await both();
  await pick(evidence, /Réception/);
  expect(el(record)).toBeEnabled();
  await click(record);
  expect(bus.commands("ReconcileAction")[0]?.request).toMatchObject({
    aggregate_id: A,
    expected_revision: 6,
    payload: { action_id: A, outcome: agreement, observation_evidence_id: E },
  });
  expect(bus.queries("ReadEvidence").at(-1)?.request.payload).toEqual({ evidence_id: E });
});
it("FO02 Les deux formulaires refusent une pièce absente ou rattachée à une autre action", async () => {
  for (const data of [
    result(F),
    result(E, B),
    { evidence_id: E, availability: "available" },
    { action_id: A, availability: "available" },
    { ...result(), availability: "purged" },
    { evidence: { ...result(), action_id: B } },
  ]) {
    const bus = await open({ queries: { ReadEvidence: q(data) } }, "en");
    await both();
    await pick(evidence, /Réception/);
    await pick(external, /Réception/);
    expect(bus.queries("ReadEvidence")).toHaveLength(2);
    expect(el(record)).toBeDisabled();
    expect(el(resolve)).toBeDisabled();
    expect(el(err)).toHaveAttribute("role", "alert");
    expect(el(err2)).toHaveAttribute("role", "alert");
    expect(bus.commands("ReconcileAction")).toHaveLength(0);
    expect(bus.commands("ResolveActionOutcome")).toHaveLength(0);
    cleanup();
    vi.restoreAllMocks();
  }
});
it("FO03 Une référence d’observation présente dans le catalogue est convertie en identifiant avant lecture et émission", async () => {
  const bus = await open();
  await both();
  await edit(evidence + "-input", ref);
  await edit(external + "-input", ref);
  expect(bus.queries("ReadEvidence").map((x) => x.request.payload.evidence_id)).toEqual([E, E]);
  expect(el(record)).toBeEnabled();
  expect(el(resolve)).toBeEnabled();
  await click(resolve);
  expect(bus.commands("ResolveActionOutcome")[0]?.request).toMatchObject({
    aggregate_id: A,
    expected_revision: 6,
    payload: { evidence_ids: [E], disposition: externalChoice },
  });
});
it("FO04 Une référence seule sans correspondance ne produit aucune lecture par UUID", async () => {
  const bus = await open({ queries: { SearchEvents: q({ items: [] }) } }, "en");
  await both();
  await edit(evidence + "-input", ref);
  await edit(external + "-input", ref);
  expect(bus.queries("ReadEvidence")).toHaveLength(0);
  expect(el(record)).toBeDisabled();
  expect(el(resolve)).toBeDisabled();
  expect(el(err)).toHaveTextContent("UUID");
  expect(el(err2)).toHaveTextContent("UUID");
});
it("FO05 Un second catalogue peut rendre la référence saisie exploitable sans nouvelle frappe", async () => {
  const bus = await open({
    queries: {
      SearchEvents: ({ payload }) =>
        q(payload.opaque_cursor ? { items: [known] } : { items: [nextObs], next_cursor: "suite" }),
    },
  });
  await edit(outcome, agreement);
  await edit(reason, "Relu");
  await edit(evidence + "-input", ref);
  expect(el(record)).toBeDisabled();
  expect(bus.queries("ReadEvidence")).toHaveLength(0);
  await click("terminals-btn-charger-plus-d-observations");
  await settle();
  expect(el(record)).toBeEnabled();
  expect(bus.queries("ReadEvidence")[0]?.request.payload.evidence_id).toBe(E);
  await click(record);
  expect(bus.commands("ReconcileAction")[0]?.request.payload.observation_evidence_id).toBe(E);
});
it("FO06 La relation au contexte métier est lue y compris pour une pièce imbriquée", async () => {
  const bus = await open({
    queries: {
      ReadEvidence: q({ evidence: { availability: "available", evidence_id: E }, action_id: A }),
    },
  });
  await both();
  await pick(external, /Réception/);
  expect(el(resolve)).toBeEnabled();
  await click(resolve);
  expect(bus.commands("ResolveActionOutcome")[0]?.request.payload.evidence_ids).toEqual([E]);
});
it("FO07 Pendant une lecture différée le changement d’action retire le verdict et la pièce de l’ancienne ligne", async () => {
  const bus = await open();
  await both();
  bus.hold("ReadEvidence");
  await pick(external, /Réception/);
  expect(el(resolve)).toBeDisabled();
  await select(1);
  await act(() => bus.release("ReadEvidence"));
  expect(el(decision)).toHaveValue("");
  expect(el(confirm)).not.toBeChecked();
  expect(has("resolve-evidence-picker")).toBeNull();
  expect(bus.commands("ResolveActionOutcome")).toHaveLength(0);
});
it("FO08 Une formule modifiée par actualisation de révision exige une nouvelle confirmation", async () => {
  let rev = 5;
  const bus = await open({ queries: { InspectRecovery: () => q({ items: [issue(A, rev)] }) } });
  await edit(decision, "abandon_effect");
  await edit(motive, "Dossier clos");
  await click(confirm);
  expect(el(resolve)).toBeEnabled();
  rev = 6;
  await click(refresh);
  expect(el(decision)).toHaveValue("");
  expect(el(confirm)).not.toBeChecked();
  expect(el(resolve)).toBeDisabled();
  expect(bus.commands("ResolveActionOutcome")).toHaveLength(0);
});
it("FO09 Un reçu différé de la première action ne doit pas écraser le nouveau brouillon de la seconde", async () => {
  const bus = await open();
  await edit(decision, "abandon_effect");
  await edit(motive, "Dossier A");
  await click(confirm);
  bus.hold("ResolveActionOutcome");
  await click(resolve);
  expect(bus.commands("ResolveActionOutcome")[0]?.request.aggregate_id).toBe(A);
  await select(1);
  await edit(decision, "abandon_effect");
  await edit(motive, "Dossier B à reprendre");
  expect(el(motive)).toHaveValue("Dossier B à reprendre");
  await act(() => bus.release("ResolveActionOutcome"));
  expect(new URL(location.href).searchParams.get("action")).toBe(B);
  expect(el(motive)).toHaveValue("Dossier B à reprendre");
});
it("FO10 Un reçu avant permutation de ligne laisse le nouveau brouillon disponible", async () => {
  const bus = await open();
  await edit(decision, "abandon_effect");
  await edit(motive, "Dossier A");
  await click(confirm);
  await click(resolve);
  expect(bus.commands("ResolveActionOutcome")[0]?.request.aggregate_id).toBe(A);
  await select(1);
  await edit(decision, "abandon_effect");
  await edit(motive, "Dossier B à reprendre");
  expect(el(motive)).toHaveValue("Dossier B à reprendre");
  expect(new URL(location.href).searchParams.get("action")).toBe(B);
});
it("FO11 La modification de la preuve doit révoquer une confirmation précédente même si la nouvelle pièce est valide", async () => {
  const bus = await open();
  await edit(decision, externalChoice);
  await edit(motive, "Contrôle");
  await pick(external, /Réception/);
  await click(confirm);
  expect(el(resolve)).toBeEnabled();
  await pick(external, /Classement/);
  expect(bus.queries("ReadEvidence").at(-1)?.request.payload.evidence_id).toBe(F);
  expect(el(confirm)).not.toBeChecked();
});
it("FO12 Une observation de catalogue dont la référence ne correspond plus à la réponse ne doit pas être présentée comme vérifiée", async () => {
  const bus = await open({ queries: { ReadEvidence: q({ ...result(), digest: otherRef }) } });
  await both();
  await edit(evidence + "-input", ref);
  expect(bus.queries("ReadEvidence")[0]?.request.payload.evidence_id).toBe(E);
  expect(el(record)).toBeDisabled();
});
it("FO13 La même référence dans la réponse et le catalogue restitue la bonne preuve", async () => {
  const bus = await open({ queries: { ReadEvidence: q({ ...result(), digest: ref }) } });
  await both();
  await edit(evidence + "-input", ref);
  await click(record);
  expect(bus.commands("ReconcileAction")[0]?.request.payload.observation_evidence_id).toBe(E);
});
it("FO14 Un texte modifié après confirmation de la décision doit révoquer l’accord précédent", async () => {
  await open();
  await edit(decision, "abandon_effect");
  await edit(motive, "Approuvé par erreur");
  await click(confirm);
  expect(el(resolve)).toBeEnabled();
  await edit(motive, "À examiner à nouveau");
  expect(el(confirm)).not.toBeChecked();
});
it("FO15 Des identifiants concordants dans une pièce explicitement indisponible ne suffisent pas", async () => {
  const bus = await open({
    queries: { ReadEvidence: q({ evidence: { ...result(), availability: "missing" } }) },
  });
  await both();
  await pick(external, /Réception/);
  expect(el(resolve)).toBeDisabled();
  expect(el(err2)).toHaveAttribute("role", "alert");
  expect(bus.commands("ResolveActionOutcome")).toHaveLength(0);
});
it("FO16 La pièce d’une autre action ne peut pas donner un identifiant à la référence saisie", async () => {
  const bus = await open({
    queries: { SearchEvents: q({ items: [observation(B, E, "Nouveau")] }) },
  });
  await both();
  await edit(evidence + "-input", ref);
  expect(bus.queries("ReadEvidence")).toHaveLength(0);
  expect(el(record)).toBeDisabled();
});
