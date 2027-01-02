// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { CommandReceipt, GuiCommandInput } from "../ipc/types";
import { TerminalsSpace } from "../spaces/TerminalsSpace";
import type { FixtureConfig } from "../test/fixtureTransport";
import { FixtureTransport } from "../test/fixtureTransport";
const id = (n: number) => "88000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1);
const q = (result: unknown) => ({ result, request_id: id(90), watermark: null });
const ack = (cmd: GuiCommandInput): CommandReceipt => ({
  command_id: cmd.command_id,
  receipt_id: id(91),
  state: "completed",
  aggregate_id: cmd.aggregate_id,
  event_cursor: { stream_id: id(92), sequence: 9 },
  accepted_at: "2027-01-01T10:00:00Z",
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
const type = (s: string, v: string) => fireEvent.change(el(s), { target: { value: v } });
const pick = async (s: string, re: RegExp) => {
  const user = userEvent.setup();
  await user.click(await key(s + "-toggle"));
  await user.click(await screen.findByRole("option", { name: re }));
};
const settle = async () =>
  act(async () => {
    await Promise.resolve();
  });
function fail(): never {
  throw Object.assign(new Error("Service indisponible"), { code: "Busy" });
}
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
const P = "terminals-btn-",
  reload = P + "actualiser-les-sessions",
  session = "terminals-field-session",
  next = P + "page-suivante",
  prev = P + "page-precedente",
  historyBtn = "terminals-disclosure-historique-du-terminal",
  log = "terminal-continuous-log",
  recovery = "terminals-disclosure-actions-a-reconcilier-p0-en",
  stop = P + "arreter-le-processus",
  dialog = "stop-process-confirm-dialog",
  choose = P + "selectionner",
  filter = "terminals-input-item-l1777",
  outcome = "terminals-select-item-l1892",
  reason = "terminals-input-item-l1916",
  evidence = "terminals-field-preuve-d-observation-reconci",
  external = "terminals-field-preuve-externe-decision-huma",
  record = P + "enregistrer-le-constat",
  proc = P + "reconcilier-processus",
  disposition = "terminals-select-decision-humaine",
  motive = "terminals-input-item-l2092",
  confirm = "terminals-toggle-item-l2154",
  resolve = P + "enregistrer-la-decision",
  retry = P + "reessayer-les-observations";
const T = id(21),
  S = id(22),
  A = id(31),
  D = id(33),
  E = id(41),
  F = id(42);
const processRow = {
  terminal_id: T,
  process_run_uuid: S,
  lease_id: id(23),
  resource_fence: 7,
  action_id: A,
  state: "live",
  revision: 9,
  control_revision: 3,
  next_input_seq: 2,
  cwd_canonical: "/exemple/Papier",
};
const issue = {
  action_id: A,
  state: "outcome_unknown",
  project_id: project,
  last_dispatch_id: D,
  revision: 4,
  reason: "Inventaire",
};
const observation = (evidence_id: string, summary: string) => ({
  event_type: "ObservationRecorded",
  payload: { action_id: A, evidence_id, summary },
});
const param = (s: string) => new URL(location.href).searchParams.get(s);
async function mount({
  full = false,
  deep = "",
  issueName = "",
  noProject = false,
  config = {},
}: {
  full?: boolean;
  deep?: string;
  issueName?: string;
  noProject?: boolean;
  config?: FixtureConfig;
} = {}) {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const select = vi.fn(),
    mutation = vi.fn();
  function again(k: string) {
    if (issueName === k) {
      issueName = "";
      fail();
    }
  }
  const bus = new FixtureTransport({
    queries: {
      ListProjects: q(noProject ? [] : [{ project_id: project, name: "Papeterie", revision: 2 }]),
      ListProcesses: ({ payload }) => {
        again("catalogue");
        return q(
          payload.opaque_cursor
            ? {
                items: [
                  {
                    ...processRow,
                    terminal_id: id(26),
                    process_run_uuid: id(27),
                    cwd_canonical: "/exemple/Crayon",
                    action_id: id(32),
                  },
                ],
              }
            : { items: [processRow], next_cursor: "suite" },
        );
      },
      InspectRecovery: () => {
        again("recovery");
        return q({ items: [issue, { ...issue, action_id: id(32), reason: "Archives" }] });
      },
      SearchEvents: () => {
        again("evidence");
        return q({ items: [observation(E, "Réception"), observation(F, "Comptage")] });
      },
      ReadEvidence: ({ payload }) =>
        q({
          availability: "available",
          action_id: A,
          evidence_id: payload.evidence_id,
          kind: "observation",
        }),
      ReadTerminalLog: ({ payload }) => {
        again("log");
        const start = Number(payload.after_offset);
        return q({
          text: "Tranche " + String(start),
          log: {
            volatile_head_offset: 15000,
            segments: [{ end_offset: Math.min(start + 4096, 15000) }],
          },
        });
      },
      ...config.queries,
    },
    commands: {
      StopProcess: ack,
      ReconcileProcess: ack,
      ReconcileAction: ack,
      ResolveActionOutcome: ack,
      ...config.commands,
    },
  });
  history.replaceState(null, "", "/activity?autre=ok" + deep);
  render(
    <>
      <button data-testid="shell-context-trigger" onClick={select}>
        Projet
      </button>
      <TerminalsSpace transport={bus} showActivityHeading={full} onMutation={mutation} />
    </>,
  );
  await settle();
  return { bus, select, mutation };
}
const choice = async () => {
  await click(recovery);
  fireEvent.click(must(screen.getAllByTestId(choose)[0]));
  expect(param("action")).toBe(A);
};
const externalVerdict = "external_effect_confirmed_by_evidence";
const human = async () => {
  await choice();
  type(disposition, externalVerdict);
  expect(el(disposition)).toHaveValue(externalVerdict);
  type(motive, " Compté ");
  expect(el(motive)).toHaveValue(" Compté ");
  await settle();
};
it("TS01 [226] Depuis Activité l’actualisation relit projets, actions et sessions", async () => {
  const { bus } = await mount({ full: true });
  const counts = () => [
    bus.queries("ListProjects").length,
    bus.queries("ListProcesses").length,
    bus.queries("InspectRecovery").length,
  ];
  const old = counts();
  await click(reload);
  await settle();
  expect(counts()).toEqual(old.map((x) => x + 1));
  expect(el(session + "-input")).toHaveValue("Papier");
});
it("TS02 [227,228] Dans le panneau seul abandonner la cible absente puis relire la session choisie", async () => {
  const { bus } = await mount({ deep: "&terminal=" + id(99) });
  expect(el("terminal-url-target-missing")).toBeVisible();
  await click(P + "afficher-les-sessions-dispon");
  await settle();
  expect(has("terminal-url-target-missing")).toBeNull();
  expect(param("terminal")).toBeNull();
  expect(el(session + "-input")).toHaveValue("Papier");
  const old = bus.queries("InspectRecovery").length;
  await click(reload + "-2");
  await settle();
  expect(bus.queries("InspectRecovery")).toHaveLength(old + 1);
  expect(bus.queries("ReadTerminalLog").at(-1)?.request.payload.terminal_id).toBe(T);
});
it("TS03 [229,230,231] Réessayer puis charger la deuxième page et lire la nouvelle cible sélectionnée", async () => {
  const { bus } = await mount({ issueName: "catalogue" });
  await click("terminals-query-item-l1142-retry");
  await click(P + "charger-les-sessions-suivant");
  await settle();
  expect(
    bus.queries("ListProcesses").some((x) => x.request.payload.opaque_cursor === "suite"),
  ).toBe(true);
  await pick(session, /Crayon/);
  expect(param("terminal")).toBe(id(27));
  expect(el(session + "-input")).toHaveValue("Crayon");
  expect(bus.queries("ReadTerminalLog").at(-1)?.request.payload.terminal_id).toBe(id(26));
});
it("TS04 [232,236] Historique par octets, tranche suivante et retour au direct sur tête stable", async () => {
  const { bus } = await mount();
  await click(historyBtn);
  expect(el(log)).toHaveTextContent("Tranche 10904");
  await click(prev);
  await settle();
  expect(el(log)).toHaveTextContent("Tranche 6808");
  expect(param("terminalLogOffset")).toBe(S + ":6808");
  await click(next);
  await settle();
  expect(el(log)).toHaveTextContent("Tranche 10904");
  expect(bus.queries("ReadTerminalLog").at(-1)?.request.payload.after_offset).toBe(10904);
  await click(prev);
  await settle();
  await click(P + "revenir-au-direct");
  await settle();
  expect(has("terminal-history-mode-badge")).toBeNull();
  expect(param("terminalLogOffset")).toBeNull();
  expect(el(log)).toHaveTextContent("Tranche 10904");
});
it("TS05 [233] Sans projet, la sortie vide propose de rouvrir le sélecteur partagé", async () => {
  const { select, bus } = await mount({ noProject: true });
  await click("terminals-empty-choose-project");
  expect(select).toHaveBeenCalledOnce();
  expect(el("shell-context-trigger")).toHaveFocus();
  expect(bus.queries("ListProcesses")).toHaveLength(0);
});
it("TS06 [234] L’arrêt simulé est annulable puis la confirmation transmet le processus et sa version", async () => {
  const { bus, mutation } = await mount();
  await click(stop);
  expect(el(dialog)).toHaveTextContent(S);
  const user = userEvent.setup();
  await user.click(within(el(dialog)).getByRole("button", { name: "Annuler" }));
  expect(bus.commands("StopProcess")).toHaveLength(0);
  expect(has(dialog)).toBeNull();
  await click(stop);
  await user.click(within(el(dialog)).getByRole("button", { name: /Confirmer/ }));
  await settle();
  expect(bus.commands("StopProcess")[0]?.request).toMatchObject({
    project_id: project,
    aggregate_id: T,
    expected_revision: 9,
    payload: { terminal_id: T, process_run_uuid: S },
  });
  expect(mutation).toHaveBeenCalledOnce();
  expect(has(dialog)).toBeNull();
});
it("TS07 [235] Le réessai de lecture restaure la sortie sans changer la cible", async () => {
  const { bus } = await mount({ issueName: "log" });
  await click(historyBtn);
  await click("terminals-query-item-l1622-retry");
  await settle();
  expect(el(log)).toHaveTextContent("Tranche 10904");
  expect(bus.queries("ReadTerminalLog").every((x) => x.request.payload.terminal_id === T)).toBe(
    true,
  );
});
it("TS08 [237,238,239,240] Réconciliation, réessai puis filtre, abandon et contrôle du détail technique", async () => {
  const { bus } = await mount({ issueName: "recovery" });
  await click(recovery);
  expect(el(recovery).closest("details")?.open).toBe(true);
  await click("terminals-query-item-l1814-retry");
  await settle();
  expect(bus.queries("InspectRecovery")).toHaveLength(2);
  fireEvent.click(must(screen.getAllByTestId(choose)[0]));
  expect(param("action")).toBe(A);
  type(filter, "Archives");
  expect(el("terminals-alert-item-l1802")).toBeVisible();
  await click(P + "reinitialiser-la-selection");
  expect(param("action")).toBeNull();
  expect(has("terminals-alert-item-l1802")).toBeNull();
  const d = "terminals-disclosure-technical-details";
  await click(d);
  expect(el(d).closest("details")?.open).toBe(true);
  expect(el(d).parentElement).toHaveTextContent(id(32));
  await click(recovery);
  expect(el(recovery).closest("details")?.open).toBe(false);
});
it("TS09 [241,242,243] Réessayer les observations, sélectionner une pièce et envoyer le constat", async () => {
  const { bus, mutation } = await mount({ issueName: "evidence" });
  await choice();
  type(outcome, "confirmed_success");
  type(reason, "  Vérifié  ");
  expect(el(reason)).toHaveValue("  Vérifié  ");
  await click(retry);
  await settle();
  expect(bus.queries("SearchEvents")).toHaveLength(2);
  expect(el(record)).toBeDisabled();
  await pick(evidence, /Réception/);
  await settle();
  expect(bus.queries("ReadEvidence").at(-1)?.request.payload.evidence_id).toBe(E);
  await click(record);
  await settle();
  expect(bus.commands("ReconcileAction")[0]?.request).toMatchObject({
    project_id: project,
    aggregate_id: A,
    expected_revision: 4,
    payload: {
      outcome: "confirmed_success",
      observation_evidence_id: E,
      reason: "Vérifié",
      action_id: A,
    },
  });
  expect(mutation).toHaveBeenCalledOnce();
});
it("TS10 [244] Réconciliation du processus réservée à l’action correspondante de la session choisie", async () => {
  const { bus } = await mount();
  await choice();
  fireEvent.click(must(screen.getAllByTestId(choose)[1]));
  expect(el(proc)).toBeDisabled();
  fireEvent.click(must(screen.getAllByTestId(choose)[0]));
  await click(proc);
  await settle();
  expect(bus.commands("ReconcileProcess")[0]?.request).toMatchObject({
    aggregate_id: T,
    project_id: project,
    expected_revision: 3,
    payload: { terminal_id: T, process_run_uuid: S, source_action_id: A, source_dispatch_id: D },
  });
});
it("TS11 [245,246,247,248,249] Décision humaine, réessai et preuve externe, validation explicite requise", async () => {
  const { bus, mutation } = await mount({ issueName: "evidence" });
  await human();
  await click(retry + "-2");
  await settle();
  expect(bus.queries("SearchEvents")).toHaveLength(2);
  await pick(external, /Comptage/);
  await settle();
  expect(bus.queries("ReadEvidence").at(-1)?.request.payload.evidence_id).toBe(F);
  expect(el(resolve)).toBeDisabled();
  await click(confirm);
  await click(resolve);
  await settle();
  expect(bus.commands("ResolveActionOutcome")[0]?.request).toMatchObject({
    aggregate_id: A,
    expected_revision: 4,
    payload: { action_id: A, reason: "Compté", disposition: externalVerdict, evidence_ids: [F] },
  });
  expect(mutation).toHaveBeenCalledOnce();
  expect(el(confirm)).not.toBeChecked();
});
it("TS12 [250,251] Ouverture des sauvegardes et routage vers la rubrique unifiée", async () => {
  const { bus } = await mount({
    full: true,
    config: { queries: { SearchEvents: q({ items: [] }) } },
  });
  const menu = "terminals-disclosure-sauvegardes-et-restauration";
  await click(menu);
  await waitFor(() => {
    expect(param("activityTab")).toBe("backups");
  });
  expect(
    bus.queries("SearchEvents").some((x) => x.request.payload.event_type === "BackupRequested"),
  ).toBe(true);
  expect(el(menu).closest("details")?.open).toBe(true);
  const pop = vi.fn();
  window.addEventListener("popstate", pop, { once: true });
  await click("terminals-open-settings-backups");
  expect(location.pathname).toBe("/settings/system/backups");
  expect(pop).toHaveBeenCalledOnce();
});
it("TS13 [] Un nouvel élément justificatif doit invalider la confirmation de la décision précédente", async () => {
  await mount();
  await human();
  await pick(external, /Réception/);
  await click(confirm);
  expect(el(resolve)).toBeEnabled();
  await pick(external, /Comptage/);
  await settle();
  expect(el(confirm)).not.toBeChecked();
  expect(el(resolve)).toBeDisabled();
});
it("TS14 [] Changer la décision elle-même invalide la confirmation", async () => {
  await mount();
  await choice();
  type(disposition, "abandon_effect");
  type(motive, "Classé");
  await click(confirm);
  expect(el(resolve)).toBeEnabled();
  type(disposition, "accept_risk_retry");
  expect(el(confirm)).not.toBeChecked();
  expect(el(resolve)).toBeDisabled();
});
it("TS15 [] Les caractères accentués répartis sur deux segments adjacents doivent rester lisibles", async () => {
  await mount({
    config: {
      queries: {
        ReadTerminalLog: q({
          log: { segments: [{ bytes: [76, 111, 116, 32, 195] }, { bytes: [169, 116, 195, 169] }] },
        }),
      },
    },
  });
  await click(historyBtn);
  expect(el(log)).toHaveTextContent("Lot été");
});
it("TS16 [] Une révision actualisée rend caduque la confirmation d’arrêt antérieure", async () => {
  let revision = 9;
  const { bus } = await mount({
    config: { queries: { ListProcesses: () => q({ items: [{ ...processRow, revision }] }) } },
  });
  await click(stop);
  expect(el(dialog)).toBeVisible();
  revision = 10;
  await click(reload + "-2");
  await settle();
  expect(bus.queries("ListProcesses").length).toBeGreaterThan(1);
  if (has(dialog))
    await act(async () => {
      fireEvent.click(within(el(dialog)).getByRole("button", { name: /Confirmer/ }));
      await Promise.resolve();
    });
  expect(bus.commands("StopProcess")).toHaveLength(0);
});
it("TS17 [] La disparition du processus pendant la confirmation annule la demande", async () => {
  let state = "live";
  const { bus } = await mount({
    config: { queries: { ListProcesses: () => q({ items: [{ ...processRow, state }] }) } },
  });
  await click(stop);
  expect(el(dialog)).toBeVisible();
  state = "exited";
  await click(reload + "-2");
  await settle();
  expect(has(dialog)).toBeNull();
  expect(bus.commands("StopProcess")).toHaveLength(0);
  expect(el(stop)).toBeDisabled();
});
it("TS18 [] Une unité de texte accentuée dans un segment unique est restituée sans altération", async () => {
  await mount({
    config: {
      queries: {
        ReadTerminalLog: q({
          log: { segments: [{ bytes: Array.from(new TextEncoder().encode("Lot été")) }] },
        }),
      },
    },
  });
  await click(historyBtn);
  expect(el(log)).toHaveTextContent("Lot été");
});

import { cleanup } from "@testing-library/react";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
it("TS19 [] Le bas de page de la sortie textuelle déclenche la lecture suivante et ne dépasse jamais la dernière page", async () => {
  const { bus } = await mount();
  await click(historyBtn);
  await click(prev);
  await settle();
  const current = el(log);
  Object.defineProperties(current, { scrollHeight: { value: 500 }, clientHeight: { value: 200 } });
  const n = bus.queries("ReadTerminalLog").length;
  current.scrollTop = 270;
  fireEvent.scroll(current);
  expect(bus.queries("ReadTerminalLog")).toHaveLength(n);
  current.scrollTop = 290;
  fireEvent.scroll(current);
  await settle();
  expect(el(log)).toHaveTextContent("Tranche 10904");
  expect(bus.queries("ReadTerminalLog")).toHaveLength(n + 1);
  fireEvent.scroll(el(log));
  expect(bus.queries("ReadTerminalLog")).toHaveLength(n + 1);
});
it("TS20 [] Le filtre reconnaît le nom du projet et sépare liste partielle et vraie absence", async () => {
  for (const partial of [false, true]) {
    await mount({
      config: {
        queries: {
          InspectRecovery: q({
            items: [issue, { ...issue, action_id: id(90), project_id: null }],
            truncation_warning: partial ? "Page limitée" : null,
          }),
        },
      },
    });
    await click(recovery);
    type(filter, "Papeterie");
    expect(screen.getAllByTestId(choose)).toHaveLength(1);
    type(filter, "Inconnu hors page");
    expect(has(choose)).toBeNull();
    expect(el("terminals-view-aucune-action-visible-ne-cor")).toBeVisible();
    expect(Boolean(has("recovery-truncation-warning"))).toBe(partial);
    type(filter, "");
    expect(screen.getAllByTestId(choose)).toHaveLength(2);
    cleanup();
  }
});
it("TS21 [] La réception refusée ou indisponible d’une pièce empêche de soumettre la décision", async () => {
  for (const reply of [
    fail,
    q(null),
    q({}),
    q({ evidence: { evidence_id: E, availability: "purged" } }),
  ]) {
    const { bus } = await mount({ config: { queries: { ReadEvidence: reply } } });
    await human();
    await pick(external, /Réception/);
    await click(confirm);
    await settle();
    expect(el(resolve)).toBeDisabled();
    expect(has("terminals-alert-preuve-externe-verifiee-disp")).toBeNull();
    fireEvent.click(el(resolve));
    expect(bus.commands("ResolveActionOutcome")).toHaveLength(0);
    cleanup();
  }
});
it("TS22 [] Un catalogue de pièces sans enveloppe et une lecture imbriquée restent exploitables", async () => {
  const { bus } = await mount({
    config: {
      queries: {
        SearchEvents: q([{ event_type: "ObservationRecorded", evidence_id: E }]),
        ReadEvidence: q({ evidence: { evidence_id: E, action_id: A } }),
      },
    },
  });
  await human();
  await pick(external, /ObservationRecorded/);
  await click(confirm);
  await click(resolve);
  await settle();
  expect(bus.commands("ResolveActionOutcome")[0]?.request.payload.evidence_ids).toEqual([E]);
});
it("TS23 [] Les pages d’observations tardives n’interfèrent pas avec la deuxième action", async () => {
  for (const rejected of [false, true]) {
    const { bus } = await mount({
      config: {
        queries: {
          SearchEvents: ({ payload }) => {
            if (payload.opaque_cursor && rejected) fail();
            return q({
              items: [observation(E, "Réception"), observation(F, "Comptage")],
              next_cursor: "suite",
            });
          },
        },
      },
    });
    await human();
    bus.hold("SearchEvents");
    await click(P + "charger-plus-d-observations");
    fireEvent.click(must(screen.getAllByTestId(choose)[1]));
    await act(() => bus.release("SearchEvents"));
    expect(el(disposition)).toHaveValue("");
    expect(has("resolve-evidence-page-error")).toBeNull();
    expect(has("resolve-evidence-picker")).toBeNull();
    cleanup();
  }
});
it("TS24 [] Une décision refusée conserve son texte et n’envoie aucune mutation", async () => {
  const { bus, mutation } = await mount({
    config: { commands: { ResolveActionOutcome: (c) => ({ ...ack(c), state: "rejected" }) } },
  });
  await choice();
  type(disposition, "abandon_effect");
  type(motive, "");
  await click(confirm);
  expect(el(resolve)).toBeDisabled();
  type(motive, "À reprendre");
  await click(resolve);
  await settle();
  expect(mutation).not.toHaveBeenCalled();
  expect(el(motive)).toHaveValue("À reprendre");
  expect(bus.commands("ResolveActionOutcome")).toHaveLength(1);
});
it("TS25 [] Un changement de session après choix explicite retire toute position d’historique de l’ancienne cible", async () => {
  const { bus } = await mount();
  await click(historyBtn);
  await click(prev);
  await settle();
  expect(param("terminalLogOffset")).toBe(S + ":6808");
  await click(P + "charger-les-sessions-suivant");
  await settle();
  await pick(session, /Crayon/);
  expect(param("terminalLogOffset")).toBeNull();
  expect(
    bus
      .queries("ReadTerminalLog")
      .some(
        (x) => x.request.payload.terminal_id === id(26) && x.request.payload.after_offset === 0,
      ),
  ).toBe(true);
});
it("TS26 [] Une sélection restaurée par Retour relit la nouvelle cible, sans conserver celle de l’URL précédente", async () => {
  const { bus } = await mount();
  await click(P + "charger-les-sessions-suivant");
  await settle();
  await pick(session, /Crayon/);
  expect(param("terminal")).toBe(id(27));
  act(() => {
    history.replaceState(null, "", "/activity?terminal=" + S);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await settle();
  expect([
    el(session + "-input").getAttribute("value"),
    bus.queries("ReadTerminalLog").at(-1)?.request.payload.terminal_id,
  ]).toEqual(["Papier", T]);
});
it("TS27 [] Le filtre qui retire la ligne sélectionnée annule aussi sa confirmation", async () => {
  await mount();
  await choice();
  type(disposition, "abandon_effect");
  type(motive, "Corrigé");
  await click(confirm);
  expect(el(confirm)).toBeChecked();
  type(filter, "Archives");
  await settle();
  expect(el(resolve)).toBeDisabled();
  type(filter, "");
  await settle();
  expect(el(confirm)).not.toBeChecked();
});
