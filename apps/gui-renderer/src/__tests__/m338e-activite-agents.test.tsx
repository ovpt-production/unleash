// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { CommandReceipt, GuiCommandInput } from "../ipc/types";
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

import { AgentsSpace } from "../spaces/AgentsSpace";
const P = "agents-btn-",
  prospect = P + "fermer-la-creation",
  tab = P + "executions-et-commandes-d-ag",
  directory = P + "liste-et-details-techniques",
  moreM = P + "charger-les-missions-suivant",
  moreI = P + "chargement-des-executions",
  moreA = P + "charger-les-agents-suivants",
  choose = "agents-field-field-label",
  pickInv = "agents-field-execution",
  pause = P + "pause-mission",
  resume = P + "reprise-mission",
  interrupt = P + "interrompre-invocation";
const inv = (n: number, state = "running") => ({
  invocation_id: id(n),
  agent_id: id(21),
  session_id: id(49),
  state,
  revision: 7,
});
const who = (n: number, name: string) => ({
  agent_id: id(n),
  name,
  project_id: project,
  level: "N",
  revision: 2,
  state: "active",
});
const job = (n: number, title: string, state = "active") => ({
  mission_id: id(n),
  project_id: project,
  title,
  state,
  revision: 4,
});
const param = (s: string) => new URL(location.href).searchParams.get(s);
async function space({
  deep = "&agentTab=commands",
  err = "",
  refuse = false,
  single = false,
} = {}) {
  function retry(key: string) {
    if (err === key) {
      err = "";
      fail();
    }
  }
  const select = vi.fn<(agent: { id: string }) => void>();
  const bus = new FixtureTransport({
    queries: {
      ListProjects: q([{ project_id: project, name: "Alpha" }]),
      ListMissions: ({ payload }) => {
        retry(payload.opaque_cursor ? "missions2" : "missions");
        return q(
          payload.opaque_cursor
            ? { items: [job(13, "Archiver")] }
            : { items: [job(10, "Annoter"), job(11, "Lister", "paused")], next_cursor: "mission2" },
        );
      },
      ListAgents: ({ payload, project_id }) => {
        if (payload.page_size) return q({ items: [who(21, "Mira")] });
        if (project_id) retry(payload.opaque_cursor ? "agents2" : "agents");
        return q(
          payload.opaque_cursor
            ? { items: [who(21, "Mira"), who(22, "Alain")] }
            : { items: [who(21, "Mira")], next_cursor: "agents2" },
        );
      },
      ListInvocations: ({ payload }) => {
        if (payload.page_size) return q({ items: [] });
        retry(payload.opaque_cursor ? "inv2" : "inv");
        return q(
          payload.opaque_cursor
            ? { items: [inv(41), inv(43, "completed")] }
            : { items: single ? [inv(41)] : [inv(41), inv(42)], next_cursor: "inv2" },
        );
      },
      GetContextManifest: () => {
        retry("context");
        return q({
          manifest_id: id(99),
          selection: "Résumé choisi",
          availability: "local",
          transmission_state: "done",
        });
      },
      GetActivitySnapshot: q({ recent_events: [] }),
      GetOverview: q({ tasks: [] }),
      SearchEvents: q({ items: [] }),
      SearchRoles: q({ items: [] }),
    },
    commands: {
      PauseMission: (cmd) => {
        if (refuse) throw Object.assign(new Error("Révision dépassée"), { code: "Conflict" });
        return ack(cmd);
      },
      ResumeMission: ack,
      RequestInterruption: ack,
    },
  });
  history.replaceState(null, "", "/?autre=ok" + deep);
  render(<AgentsSpace transport={bus} onSelectAgent={select} />);
  await settle();
  return { bus, select };
}
it("AS01 [130] En cas de conflit, l’opération et son code restent consultables dans le détail du refus", async () => {
  const { bus } = await space({ refuse: true });
  await click(pause);
  const summary = await key("agents-disclosure-details-du-refus");
  fireEvent.click(summary);
  const box = must(summary.closest("details"));
  expect(box.open).toBe(true);
  expect(box).toHaveTextContent("Conflict · PauseMission");
  expect(bus.commands("PauseMission")).toHaveLength(1);
  fireEvent.click(summary);
  expect(box.open).toBe(false);
});
it("AS02 [131] Réessayer la lecture des missions après panne réactive les actions pertinentes", async () => {
  const { bus } = await space({ err: "missions" });
  expect(el(pause)).toBeDisabled();
  await click(P + "retry");
  await settle();
  expect(bus.queries("ListMissions")).toHaveLength(2);
  expect(el(pause)).toBeEnabled();
  expect(has("agents-alert-item-l584")).toBeNull();
});
it("AS03 [132] Un lien en dehors de la première page ne se substitue pas à la mission par défaut", async () => {
  const { bus } = await space({ deep: "&agentTab=commands&mission=" + id(13) });
  expect(el("missing-mission-alert")).toBeVisible();
  expect(el(pause)).toBeDisabled();
  await click(moreM);
  await settle();
  expect(bus.queries("ListMissions").at(-1)?.request.payload.opaque_cursor).toBe("mission2");
  expect(has("missing-mission-alert")).toBeNull();
  expect(el("agents-mission-command-target")).toHaveTextContent("Archiver");
  expect(el(pause)).toBeEnabled();
});
it("AS04 [133] Effacer une sélection introuvable restaure une cible active puis sa commande", async () => {
  await space({ deep: "&agentTab=commands&mission=" + id(99) });
  await click(P + "effacer-la-selection");
  expect(has("missing-mission-alert")).toBeNull();
  expect(param("mission")).toBeNull();
  expect(el("agents-mission-command-target")).toHaveTextContent("Annoter");
  expect(el(pause)).toBeEnabled();
});
it("AS05 [134,135,141] Charger la suite puis mettre en pause la mission choisie avec la révision lue", async () => {
  const { bus } = await space();
  await click(moreM + "-2");
  await settle();
  expect(has(moreM + "-2")).toBeNull();
  await pick(choose, /Archiver/);
  expect(param("mission")).toBe(id(13));
  expect(el(resume)).toBeDisabled();
  await click(pause);
  await settle();
  expect(bus.commands("PauseMission")[0]?.request).toMatchObject({
    aggregate_id: id(13),
    project_id: project,
    expected_revision: 4,
  });
});
it("AS06 [142] Le choix d’une mission suspendue inverse les disponibilités de reprise et de pause", async () => {
  const { bus } = await space();
  await pick(choose, /Lister/);
  expect(el(pause)).toBeDisabled();
  await click(resume);
  await settle();
  expect(bus.commands("ResumeMission")[0]?.request).toMatchObject({
    aggregate_id: id(11),
    project_id: project,
    expected_revision: 4,
  });
});
it("AS07 [136,137,138] La création change de mode, se referme et conserve le brouillon pour la même mission", async () => {
  await space({ deep: "" });
  const delegate = P + "deleguer-un-mandat",
    byTask = P + "depuis-une-tache",
    objective = "agent-delegation-form-input-item-l724",
    task = "agent-creation-form-field-tache-toggle";
  await click(prospect);
  expect(el(prospect)).toHaveAttribute("aria-expanded", "true");
  expect(await key(task)).toBeVisible();
  await click(delegate);
  expect(el(delegate)).toHaveAttribute("aria-pressed", "true");
  type(objective, "Répertorier");
  await click(byTask);
  expect(has(objective)).toBeNull();
  expect(el(task)).toBeVisible();
  await click(delegate);
  expect(el(objective)).toHaveValue("Répertorier");
  await click(prospect);
  expect(has(delegate)).toBeNull();
  expect(el(prospect)).toHaveAttribute("aria-expanded", "false");
  await click(prospect);
  expect(el(objective)).toHaveValue("Répertorier");
});
it("AS08 [139,140,149] Deux volets indépendants, page supplémentaire du répertoire puis sélection de l’agent", async () => {
  const { bus, select } = await space({ deep: "" });
  await click(tab);
  await settle();
  expect(param("agentTab")).toBe("commands");
  expect(el(pause)).toBeVisible();
  await click(directory);
  await settle();
  expect(param("agentTab")).toBe("both");
  expect(el("agent-row-" + id(21))).toBeVisible();
  await click(moreA);
  await settle();
  expect(bus.queries("ListAgents").some((x) => x.request.payload.opaque_cursor === "agents2")).toBe(
    true,
  );
  expect(screen.getAllByRole("treeitem")).toHaveLength(2);
  await click("agent-row-" + id(22));
  expect(select.mock.calls[0]?.[0].id).toBe(id(22));
  expect(param("directoryAgent")).toBe(id(22));
  await click(tab);
  expect(has(pause)).toBeNull();
  expect(param("agentTab")).toBe("directory");
  await click(directory);
  expect(has("agent-row-" + id(22))).toBeNull();
  expect(param("agentTab")).toBeNull();
});
it("AS09 [143,144,145,148] Recharger les invocations, choisir la deuxième et l’interrompre sans viser la troisième terminée", async () => {
  const { bus } = await space({ err: "inv" });
  await click("agents-query-item-l946-retry");
  await click(moreI);
  await settle();
  expect(
    bus.queries("ListInvocations").some((x) => x.request.payload.opaque_cursor === "inv2"),
  ).toBe(true);
  await pick(pickInv, /Exécution 3/);
  expect(el(interrupt)).toBeDisabled();
  await pick(pickInv, /Exécution 2/);
  expect(param("invocation")).toBe(id(42));
  expect(bus.queries("GetContextManifest").at(-1)?.request.payload.invocation_id).toBe(id(42));
  await click(interrupt);
  await settle();
  expect(bus.commands("RequestInterruption")[0]?.request).toMatchObject({
    aggregate_id: id(42),
    project_id: project,
    expected_revision: 7,
    payload: { target_kind: "invocation" },
  });
});
it("AS10 [146] Une invocation absente se désélectionne sans interruption accidentelle", async () => {
  const { bus } = await space({ deep: "&agentTab=commands&invocation=" + id(99) });
  expect(el("missing-invocation-alert")).toBeVisible();
  await click(P + "effacer-la-cible-introuvable");
  expect(param("invocation")).toBeNull();
  expect(has("missing-invocation-alert")).toBeNull();
  expect(el(interrupt)).toBeDisabled();
  expect(bus.commands("RequestInterruption")).toHaveLength(0);
});
it("AS11 [147] Le réessai du manifeste technique relit la bonne exécution et rend son contenu", async () => {
  const { bus } = await space({ single: true, err: "context" });
  const retry = await key("agents-query-item-l1041-retry");
  const details = must(retry.closest("details"));
  if (!details.open) fireEvent.click(must(details.querySelector("summary")));
  expect(retry).toBeVisible();
  fireEvent.click(retry);
  await settle();
  expect(bus.queries("GetContextManifest").map((x) => x.request.payload.invocation_id)).toEqual([
    id(41),
    id(41),
  ]);
  const result = await screen.findByText("Résumé choisi");
  const next = must(result.closest("details"));
  if (!next.open) fireEvent.click(must(next.querySelector("summary")));
  expect(result).toBeVisible();
});
it("AS12 [] Le retour sur l’espace Agents doit réaligner les panneaux, la mission et l’exécution sur l’URL", async () => {
  await space({ deep: "&agentTab=commands&mission=" + id(10) });
  expect(el(pause)).toBeEnabled();
  act(() => {
    history.replaceState(null, "", "/?agentTab=both&mission=" + id(11) + "&invocation=" + id(42));
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await settle();
  expect([
    el(directory).getAttribute("aria-expanded"),
    el(resume).hasAttribute("disabled"),
    has(interrupt)?.hasAttribute("disabled"),
  ]).toEqual(["true", false, false]);
});
it("AS13 [] Relance de page du répertoire après panne sans doublon", async () => {
  const { bus } = await space({ deep: "&agentTab=directory", err: "agents2" });
  await click(moreA);
  expect(await key("agents-alert-item-l1169")).toBeVisible();
  await click(moreA);
  await settle();
  expect(has("agents-alert-item-l1169")).toBeNull();
  expect(el("agent-row-" + id(22))).toBeVisible();
  expect(
    bus.queries("ListAgents").filter((x) => x.request.payload.opaque_cursor === "agents2"),
  ).toHaveLength(2);
});
it("AS14 [] Relance de page des missions et maintien de la sélection", async () => {
  await space({ err: "missions2" });
  await pick(choose, /Lister/);
  await click(moreM + "-2");
  expect(await key("agents-alert-item-l678")).toBeVisible();
  await click(moreM + "-2");
  await settle();
  expect(has("agents-alert-item-l678")).toBeNull();
  expect(param("mission")).toBe(id(11));
  expect(el(resume)).toBeEnabled();
});
it("AS15 [] Relance de page d’exécutions et dédoublonnage des choix", async () => {
  await space({ err: "inv2" });
  await click(moreI);
  expect(await key("agents-alert-item-l988")).toBeVisible();
  await click(moreI);
  await settle();
  expect(has("agents-alert-item-l988")).toBeNull();
  await pick(pickInv, /Exécution 3/);
  expect(param("invocation")).toBe(id(43));
});

import { cleanup } from "@testing-library/react";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
it("AS16 [] Chaque nouvelle demande de création rouvre le bon niveau et distingue les brouillons", async () => {
  const { bus } = await space({ deep: "" });
  cleanup();
  const child = (level: "N" | "N+2", sequence: number) => (
    <AgentsSpace transport={bus} creationRequest={{ level, sequence }} />
  );
  const current = render(child("N", 1));
  await settle();
  const text = "agent-delegation-form-input-item-l724",
    level = "agent-delegation-form-select-item-l593";
  type(text, "Exécutant");
  await click(prospect);
  expect(has(text)).toBeNull();
  current.rerender(child("N+2", 2));
  await settle();
  expect(el(level)).toHaveValue("N+2");
  expect(el(text)).toHaveValue("");
  type(text, "Responsable");
  current.rerender(child("N", 3));
  await settle();
  expect(el(level)).toHaveValue("N");
  expect(el(text)).toHaveValue("Exécutant");
});
it("AS17 [] Une erreur d’annuaire n’empêche pas d’ouvrir les commandes de mission", async () => {
  const { bus } = await space({ deep: "&agentTab=directory", err: "agents" });
  expect(el("agents-error-state")).toHaveTextContent("Agents indisponibles");
  await click(tab);
  await settle();
  expect(el(pause)).toBeEnabled();
  expect(bus.commands("PauseMission")).toHaveLength(0);
});
it("AS18 [] En démo l’organigramme et la liste se remplissent sans interroger le catalogue réel", async () => {
  const bus = new FixtureTransport({ queries: { ListProjects: q([]) } });
  history.replaceState(null, "", "/?agentTab=directory");
  render(<AgentsSpace transport={bus} demoMode />);
  await settle();
  expect(screen.getAllByRole("treeitem").length).toBeGreaterThan(0);
  expect(bus.queries("ListAgents")).toHaveLength(0);
});
it("AS19 [] Le basculement de génération de lecture isole les trois paginations en cours", async () => {
  for (const stale of [false, true]) {
    let fresh = false;
    function page(items: unknown[], more: boolean) {
      if (more && stale) fail();
      return q({ items, next_cursor: more || fresh ? null : "suite" });
    }
    const bus = new FixtureTransport({
      queries: {
        ListProjects: q([{ project_id: project, name: "Alpha" }]),
        ListMissions: ({ payload }) =>
          page([job(10, "Annoter"), job(10, "Annoter")], !!payload.opaque_cursor),
        ListInvocations: ({ payload }) => page([inv(41)], !!payload.opaque_cursor),
        ListAgents: ({ payload }) => page([who(21, "Mira")], !!payload.opaque_cursor),
        GetContextManifest: q({ manifest_id: id(44) }),
        GetActivitySnapshot: q({ recent_events: [] }),
      },
      commands: { PauseMission: ack },
    });
    history.replaceState(null, "", "/?agentTab=both");
    render(<AgentsSpace transport={bus} />);
    await settle();
    const ops = ["ListMissions", "ListAgents", "ListInvocations"] as const;
    for (const op of ops) bus.hold(op);
    for (const btn of [moreM + "-2", moreA, moreI]) {
      await click(btn);
      expect(el(btn)).toBeDisabled();
    }
    fresh = true;
    await click(pause);
    await settle();
    for (const op of ops) await act(() => bus.release(op));
    await settle();
    for (const btn of [
      moreM + "-2",
      moreA,
      moreI,
      "agents-alert-item-l678",
      "agents-alert-item-l988",
      "agents-alert-item-l1169",
    ])
      expect(has(btn)).toBeNull();
    expect(bus.commands("PauseMission")).toHaveLength(1);
    expect(el("agents-mission-command-target")).toHaveTextContent("Annoter");
    cleanup();
  }
});
