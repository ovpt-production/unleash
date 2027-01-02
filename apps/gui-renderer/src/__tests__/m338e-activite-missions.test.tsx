// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { CommandReceipt, GuiCommandInput } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";
const id = (n: number) => "88000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1),
  otherProject = id(2);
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

import { MissionsSpace } from "../spaces/MissionsSpace";
import type { FixtureConfig } from "../test/fixtureTransport";
const P = "missions-btn-",
  toggle = "missions-toggle-item-l",
  active = toggle + "733",
  all = toggle + "750",
  resolved = toggle + "1194",
  dormant = toggle + "1285",
  confirm = toggle + "1115",
  reason = "missions-input-item-l1104",
  verdict = "missions-select-item-l1084",
  submit = P + "confirmer-decision-mission",
  choose = "missions-field-mission",
  tech = "missions-disclosure-details-techniques-de-la-mis",
  alertState = "missions-disclosure-etat-des-alertes-aucun-proje";
const item = (i: number, title: string, state = "active", project_id = project) => ({
  mission_id: id(i),
  project_id,
  title,
  state,
  revision: 5,
  owner_ref: "atelier",
  owner_epoch: 3,
});
const one = item(10, "Annoter"),
  two = item(11, "Lister", "paused"),
  other = item(13, "Imprimer", "active", otherProject),
  third = item(12, "Facturer");
const note = (i: number) => ({
  alert_id: id(70 + i),
  message: "Avis " + String(i),
  state: "active",
  severity: "info",
});
const dec = (i: number) => ({
  decision_id: id(80 + i),
  title: "Décision locale " + String(i),
  status: "recorded",
});
const param = (s: string) => new URL(location.href).searchParams.get(s);
async function space({
  deep = "",
  error = "",
  empty = false,
  noAlerts = false,
  multiple = false,
  config = {},
}: {
  deep?: string;
  error?: string;
  empty?: boolean;
  noAlerts?: boolean;
  multiple?: boolean;
  config?: FixtureConfig;
} = {}) {
  function retry(name: string) {
    if (error === name) {
      error = "";
      fail();
    }
  }
  const nav = vi.fn();
  const bus = new FixtureTransport({
    queries: {
      ListProjects: q({
        items: [
          { project_id: project, name: "Alpha", state: "active" },
          ...(multiple ? [{ project_id: otherProject, name: "Zinc", state: "active" }] : []),
        ],
      }),
      ListMissions: ({ payload, project_id }) => {
        retry(payload.opaque_cursor ? "more" : "list");
        return q(
          empty
            ? { items: [] }
            : payload.opaque_cursor
              ? { items: [one, third] }
              : { items: project_id === null ? [one, two, other] : [one, two], next_cursor: "mp2" },
        );
      },
      GetMission: ({ payload }) => q(payload.mission_id === id(11) ? two : null),
      ListDecisions: ({ payload }) => {
        retry("dec");
        return q(
          payload.opaque_cursor ? { items: [dec(2)] } : { items: [dec(1)], next_cursor: "dp2" },
        );
      },
      ListAlerts: ({ payload }) => {
        retry("alert");
        return q(
          noAlerts && payload.state
            ? { items: [] }
            : payload.opaque_cursor
              ? { items: [note(2)] }
              : { items: [note(1)], next_cursor: "ap2" },
        );
      },
      InspectRecovery: q({ items: [] }),
      SearchEvents: q({ items: [] }),
      ListAgents: q({ items: [] }),
      ListInvocations: q({ items: [] }),
      GetActivitySnapshot: q({ recent_events: [] }),
      ListDependencies: q({ items: [] }),
      ListConversations: q({ items: [] }),
      ...config.queries,
    },
    commands: { RecordMissionDecision: ack, ReviseMission: ack, ...config.commands },
  });
  history.replaceState(null, "", "/?autre=ok" + deep);
  render(<MissionsSpace transport={bus} onNavigateSpace={nav} />);
  await settle();
  return { bus, nav };
}
const decide = async () => {
  await click(P + "fermer-les-decisions");
  await key(reason);
};
const data = async () => {
  const summary = await key(tech);
  fireEvent.click(summary);
  const box = must(summary.closest("details"));
  expect(box.open).toBe(true);
  return box;
};
const pop = (suffix: string) => {
  act(() => {
    history.replaceState(null, "", "/?autre=ok" + suffix);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
};
it("MS01 [160,161] Échanges, décisions et historique conservent leurs états indépendants", async () => {
  const { bus } = await space();
  const ex = P + "fermer-les-echanges";
  await click(ex);
  await settle();
  expect(el(ex)).toHaveAttribute("aria-expanded", "true");
  expect(param("missionExchanges")).toBe("1");
  expect(bus.queries("ListConversations").length).toBeGreaterThan(0);
  await decide();
  expect(param("missionDecisions")).toBe("1");
  expect(el(reason)).toBeVisible();
  await click(ex);
  expect(el(ex)).toHaveAttribute("aria-expanded", "false");
  expect(param("missionExchanges")).toBe("0");
  await click(P + "fermer-les-decisions");
  expect(has(reason)).toBeNull();
  expect(param("missionDecisions")).toBeNull();
  pop("&missionDecisions=1&missionExchanges=1");
  expect(await key(reason)).toBeVisible();
  expect(el(ex)).toHaveAttribute("aria-expanded", "true");
});
it("MS02 [162,163] Les portées actif et tous projets pilotent séparément les lectures et la sélection", async () => {
  const { bus } = await space({ multiple: true });
  await click(active);
  await settle();
  expect(el(active)).toBeChecked();
  expect(bus.queries("ListMissions").at(-1)?.request).toMatchObject({
    project_id: project,
    payload: { state: "active" },
  });
  expect(param("missionActive")).toBe("1");
  await click(all);
  await settle();
  expect(el(all)).toBeChecked();
  expect(bus.queries("ListMissions").at(-1)?.request).toMatchObject({
    project_id: null,
    payload: { state: "active" },
  });
  expect(param("missionAllProjects")).toBe("1");
  await pick(choose, /Imprimer/);
  await decide();
  expect(bus.queries("ListDecisions").at(-1)?.request).toMatchObject({
    project_id: otherProject,
    payload: { subject_id: id(13) },
  });
});
it("MS03 [164] Le réessai de la première page rend les missions utilisables", async () => {
  const { bus } = await space({ error: "list" });
  await click("missions-query-item-l778-retry");
  expect(await key(choose + "-toggle")).toBeEnabled();
  expect(bus.queries("ListMissions")).toHaveLength(2);
});
it("MS04 [165] Révéler une cible suspendue désactive le filtre et conserve cette mission", async () => {
  const { bus } = await space({ deep: "&mission=" + id(11) + "&missionActive=1" });
  expect(el("missions-alert-item-l799")).toHaveTextContent(id(11));
  expect(bus.queries("GetMission")[0]?.request.payload.mission_id).toBe(id(11));
  await click(P + "afficher-toutes-les-missions");
  expect(await data()).toHaveTextContent(id(11));
  expect(param("mission")).toBe(id(11));
  expect(param("missionActive")).toBeNull();
});
it("MS05 [166] Une cible introuvable est abandonnée par un geste explicite", async () => {
  await space({ deep: "&mission=" + id(99) });
  expect(el("missions-alert-afficher-les-missions-dispon")).toHaveTextContent(id(99));
  expect(has(tech)).toBeNull();
  await click(P + "afficher-les-missions-dispon");
  expect(param("mission")).toBeNull();
  expect(await data()).toHaveTextContent(id(10));
  expect(param("autre")).toBe("ok");
});
it("MS06 [167,168,171] Deuxième page sans doublon et détail technique de la mission choisie", async () => {
  const { bus } = await space();
  await click(P + "charger-plus-de-missions");
  await settle();
  expect(bus.queries("ListMissions").at(-1)?.request.payload.opaque_cursor).toBe("mp2");
  expect(has(P + "charger-plus-de-missions")).toBeNull();
  const user = userEvent.setup();
  await user.click(el(choose + "-toggle"));
  expect(screen.getAllByRole("option", { name: /Annoter/ })).toHaveLength(1);
  await user.click(screen.getByRole("option", { name: /Facturer/ }));
  expect(param("mission")).toBe(id(12));
  const box = await data();
  expect(box).toHaveTextContent(id(12));
  expect(box).toHaveTextContent("atelier");
  expect(within(box).getByText("5")).toBeVisible();
  fireEvent.click(el(tech));
  expect(box.open).toBe(false);
});
it("MS07 [169,170] Sans mission les deux sorties proposées pointent respectivement sur Agents et Vue d’ensemble", async () => {
  const { nav } = await space({ empty: true });
  expect(el("missions-empty-guidance")).toBeVisible();
  await click(P + "preparer-dans-agents");
  expect(nav).toHaveBeenLastCalledWith("agents");
  await click(P + "ouvrir-la-vue-d-ensemble");
  expect(nav.mock.calls).toEqual([["agents"], ["overview"]]);
});
it("MS08 [172,173,174] Incident puis deuxième page et retour sur les décisions de la même mission", async () => {
  const { bus } = await space({ error: "dec" });
  await decide();
  await click("missions-query-item-l1019-retry");
  expect(await screen.findByText("Décision locale 1")).toBeVisible();
  await click(P + "decisions-suivantes");
  expect(await screen.findByText("Décision locale 2")).toBeVisible();
  expect(bus.queries("ListDecisions").at(-1)?.request.payload).toMatchObject({
    opaque_cursor: "dp2",
    subject_id: id(10),
  });
  await click(P + "decisions-precedentes");
  expect(await screen.findByText("Décision locale 1")).toBeVisible();
  expect(bus.queries("ListDecisions").at(-1)?.request.payload.opaque_cursor).toBeUndefined();
});
it("MS09 [175,176,177,178] Le verdict et le motif invalident la confirmation puis la décision reprend le responsable et la révision", async () => {
  const { bus } = await space();
  await decide();
  expect(el(submit)).toBeDisabled();
  type(reason, "Attente");
  await click(confirm);
  expect(el(submit)).toBeEnabled();
  for (const target of ["fail", "escalate", "rework"]) {
    type(verdict, target);
    expect(el(verdict)).toHaveValue(target);
    expect(el(confirm)).not.toBeChecked();
    await click(confirm);
  }
  type(reason, "  À reprendre  ");
  expect(el(reason)).toHaveValue("  À reprendre  ");
  expect(el(confirm)).not.toBeChecked();
  await click(confirm);
  expect(el(confirm)).toBeChecked();
  await click(submit);
  await settle();
  expect(bus.commands("RecordMissionDecision")[0]?.request).toMatchObject({
    project_id: project,
    aggregate_id: id(10),
    expected_revision: 5,
    payload: {
      subject_id: id(10),
      criteria_revision: 5,
      reviewed_revision: 5,
      owner_ref: "atelier",
      owner_epoch: 3,
      reason: "À reprendre",
      verdict: "rework",
      confirmed_explicitly: true,
    },
  });
  expect(el(confirm)).not.toBeChecked();
});
it("MS10 [179] Une proposition de révision conserve le motif sans trancher la décision", async () => {
  const { bus } = await space();
  await decide();
  const propose = P + "proposer-une-revision";
  type(reason, "   ");
  expect(el(propose)).toBeDisabled();
  type(reason, "  Affiner  ");
  await click(propose);
  await settle();
  expect(bus.commands("ReviseMission")[0]?.request).toMatchObject({
    aggregate_id: id(10),
    project_id: project,
    expected_revision: 5,
    payload: { reason: "Affiner" },
  });
  expect(bus.commands("RecordMissionDecision")).toHaveLength(0);
});
it("MS11 [180,181,182,183] Erreur puis pagination des alertes, le filtre résolu réinitialise son curseur", async () => {
  const { bus } = await space({ error: "alert" });
  await click("missions-query-item-l1205-retry");
  expect(await screen.findByText("Avis 1")).toBeVisible();
  const next = P + "alertes-suivantes",
    previous = P + "alertes-precedentes";
  await click(next);
  expect(await screen.findByText("Avis 2")).toBeVisible();
  expect(bus.queries("ListAlerts").at(-1)?.request.payload).toEqual({
    state: "active",
    opaque_cursor: "ap2",
  });
  await click(previous);
  expect(await screen.findByText("Avis 1")).toBeVisible();
  expect(bus.queries("ListAlerts").at(-1)?.request.payload).toEqual({ state: "active" });
  await click(next);
  await settle();
  await click(resolved);
  await settle();
  expect(el(resolved)).toBeChecked();
  expect(bus.queries("ListAlerts").at(-1)?.request.payload).toEqual({});
  expect(el(previous)).toBeDisabled();
});
it("MS12 [184,185] Le dépliant vide ouvre les alertes résolues et bascule sur la liste active", async () => {
  const { bus } = await space({ noAlerts: true });
  fireEvent.click(el(alertState));
  expect(el(dormant)).toBeVisible();
  await click(dormant);
  expect(await screen.findByText("Avis 1")).toBeVisible();
  expect(el(resolved)).toBeChecked();
  expect(bus.queries("ListAlerts").at(-1)?.request.payload.state).toBeUndefined();
});
it("MS13 [] La seule branche d’erreur active concerne le panneau déplié, le dépliant sans projet reste informatif", async () => {
  await space({ error: "alert" });
  expect(has(alertState)).toBeNull();
  expect(has("missions-query-item-l1295-retry")).toBeNull();
  expect(el("missions-query-item-l1205-retry")).toBeVisible();
});
it("MS14 [] La seconde page peut être relancée après une interruption sans perdre la première", async () => {
  const { bus } = await space({ error: "more" });
  const button = P + "charger-plus-de-missions";
  await click(button);
  expect(await key("missions-alert-impossible-de-charger-les-mi")).toBeVisible();
  expect(await data()).toHaveTextContent(id(10));
  await click(button);
  await settle();
  expect(has(button)).toBeNull();
  expect(bus.queries("ListMissions").map((x) => x.request.payload.opaque_cursor)).toEqual([
    undefined,
    "mp2",
    "mp2",
  ]);
});
it("MS15 [] Le changement de mission par le sélecteur retire le brouillon, le verdict et la confirmation", async () => {
  await space();
  await decide();
  type(reason, "Mission précédente");
  type(verdict, "fail");
  await click(confirm);
  await pick(choose, /Lister/);
  expect(el(confirm)).not.toBeChecked();
  expect(el(reason)).toHaveValue("");
  expect(el(verdict)).toHaveValue("accept");
});
it("MS16 [] Par l’historique, changer de mission doit réinitialiser le verdict comme le sélecteur", async () => {
  await space();
  await decide();
  type(reason, "Mission précédente");
  type(verdict, "fail");
  await click(confirm);
  pop("&mission=" + id(11) + "&missionDecisions=1");
  await settle();
  expect(await data()).toHaveTextContent(id(11));
  expect(el(confirm)).not.toBeChecked();
  expect(el(reason)).toHaveValue("");
  expect(el(verdict)).toHaveValue("accept");
});
it("MS17 [] Sans projet le volet indique cet état et ne demande aucune alerte", async () => {
  const { bus } = await space({ config: { queries: { ListProjects: q({ items: [] }) } } });
  await click(alertState);
  expect(el("missions-view-aucun-projet-selectionne")).toBeVisible();
  expect(has(dormant)).toBeNull();
  expect(bus.queries("ListAlerts")).toHaveLength(0);
});
it("MS18 [] Les deux points de saisie d’un verdict de clôture doivent émettre les mêmes champs", async () => {
  const rec = { ...one, state: "awaiting_decision" };
  const { bus } = await space({ config: { queries: { ListMissions: q({ items: [rec] }) } } });
  await decide();
  type(reason, "Vérifié");
  await click(confirm);
  await click(submit);
  await settle();
  const canonical = must(bus.commands("RecordMissionDecision")[0]).request;
  expect(canonical.payload).toMatchObject({
    subject_id: id(10),
    verdict: "accept",
    reason: "Vérifié",
    reviewed_revision: 5,
  });
  const { ActionInboxDrawer } = await import("../components/ActionInboxDrawer");
  render(
    <ActionInboxDrawer
      transport={bus}
      projectId={project}
      onMutation={vi.fn()}
      enabled
      onNavigateSpace={vi.fn()}
    />,
  );
  await click("topbar-action-inbox-trigger");
  await key("inbox-mission-decide-" + id(10));
  type("action-inbox-drawer-input-mission-verdict-placeholder", "Vérifié");
  await click("inbox-mission-decide-" + id(10));
  await settle();
  const quick = must(bus.commands("RecordMissionDecision")[1]).request;
  expect(quick.aggregate_id).toBe(canonical.aggregate_id);
  expect(quick.expected_revision).toBe(canonical.expected_revision);
  expect(quick.payload).toEqual(canonical.payload);
});

import { cleanup } from "@testing-library/react";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
it("MS19 [] F5 restaure la sélection, les deux volets et les filtres multi-projets, puis le Retour les retire", async () => {
  const { bus } = await space({
    deep:
      "&mission=" +
      id(13) +
      "&missionAllProjects=1&missionExchanges=1&missionDecisions=1&missionActive=1",
    multiple: true,
  });
  expect(el(all)).toBeChecked();
  expect(el(active)).toBeChecked();
  expect(el(reason)).toBeVisible();
  expect(bus.queries("ListDecisions").at(-1)?.request).toMatchObject({
    project_id: otherProject,
    payload: { subject_id: id(13) },
  });
  pop("&mission=" + id(10) + "&missionAllProjects=0&missionExchanges=0&missionActive=0");
  await settle();
  expect(el(all)).not.toBeChecked();
  expect(el(active)).not.toBeChecked();
  expect(has(reason)).toBeNull();
  expect(el(P + "fermer-les-echanges")).toHaveAttribute("aria-expanded", "false");
  expect(await data()).toHaveTextContent(id(10));
  expect(bus.queries("ListMissions").at(-1)?.request.project_id).toBe(project);
});
it("MS20 [] Au retour dans la même session, les filtres explicites sont conservés sans URL forcée", async () => {
  const { bus } = await space({
    multiple: true,
    deep: "&missionExchanges=0&missionDecisions=0&missionActive=0&missionAllProjects=0",
  });
  await click(active);
  await click(all);
  await settle();
  await decide();
  expect(el(all)).toBeChecked();
  await click(P + "charger-plus-de-missions");
  await settle();
  expect(bus.queries("ListMissions").at(-1)?.request).toMatchObject({
    project_id: null,
    payload: { state: "active", opaque_cursor: "mp2" },
  });
  cleanup();
  history.replaceState(null, "", "/");
  render(<MissionsSpace transport={bus} />);
  await settle();
  expect(el(active)).toBeChecked();
  expect(el(all)).toBeChecked();
  expect(el(reason)).toBeVisible();
  expect(param("missionExchanges")).toBe("0");
});
it("MS21 [] Une fiche directe valide mais hors catalogue fournit le responsable et la révision aux décisions", async () => {
  const { bus } = await space({
    deep: "&mission=" + id(82) + "&missionAllProjects=1&missionDecisions=1",
    multiple: true,
    config: {
      queries: {
        GetMission: q({
          mission_id: id(82),
          state: "active",
          title: "Hors catalogue",
          owner_kind: "agent",
          owner_ref: id(80),
          revision: 6,
          project_id: otherProject,
        }),
      },
    },
  });
  expect(bus.queries("GetMission").at(-1)?.request.project_id).toBeNull();
  expect(await data()).toHaveTextContent(id(80));
  type(reason, "Validation");
  await click(confirm);
  await click(submit);
  await settle();
  expect(bus.commands("RecordMissionDecision")[0]?.request).toMatchObject({
    aggregate_id: id(82),
    project_id: otherProject,
    expected_revision: 6,
    payload: { owner_ref: id(80), owner_epoch: 0 },
  });
});
it("MS22 [] Sans révision exploitable, une fiche directe ne rend aucune décision possible", async () => {
  await space({
    deep: "&mission=" + id(83) + "&missionDecisions=1",
    config: {
      queries: {
        GetMission: q({ mission_id: id(83), project_id: project, title: "Sans version" }),
      },
    },
  });
  expect(el("missions-alert-afficher-les-missions-dispon")).toHaveTextContent(id(83));
  expect(has(submit)).toBeNull();
  expect(has(tech)).toBeNull();
});
it("MS23 [] Les décisions sans libellé humain utilisent le verdict et le type, les enregistrements incomplets sont écartés", async () => {
  await space({
    config: {
      queries: {
        ListDecisions: q({
          items: [
            {
              decision_id: id(71),
              decision_kind: "mission_decision",
              title: "mission_decision (mission)",
              subject_kind: "mission",
              verdict: "rework",
            },
            { decision_id: id(72), decision_kind: "review" },
            { decision_id: id(73) },
            { title: "Élément sans identifiant" },
          ],
        }),
      },
    },
  });
  await decide();
  await settle();
  expect(screen.getByText(/Décision de mission · Demander une reprise/)).toBeVisible();
  expect(screen.queryByText("Élément sans identifiant")).toBeNull();
});
it("MS24 [] Le verdict refusé ne provoque aucune actualisation de succès", async () => {
  const { bus } = await space({
    config: { commands: { RecordMissionDecision: (c) => ({ ...ack(c), state: "rejected" }) } },
  });
  await decide();
  type(reason, "Relire");
  await click(confirm);
  await click(confirm);
  expect(el(submit)).toBeDisabled();
  await click(confirm);
  await click(submit);
  await settle();
  expect(bus.commands("RecordMissionDecision")).toHaveLength(1);
  expect(bus.queries("ListMissions")).toHaveLength(1);
  expect(el(reason)).toHaveValue("Relire");
});
it("MS25 [] Une commande encore en cours verrouille les deux envois et évite un doublon", async () => {
  const { bus } = await space();
  await decide();
  bus.hold("RecordMissionDecision");
  type(reason, "Fin");
  await click(confirm);
  await click(submit);
  expect(el(submit)).toBeDisabled();
  expect(el(P + "proposer-une-revision")).toBeDisabled();
  fireEvent.click(el(submit));
  expect(bus.commands("RecordMissionDecision")).toHaveLength(1);
  await act(() => bus.release("RecordMissionDecision"));
  expect(el(confirm)).not.toBeChecked();
});
it("MS26 [] Une panne passagère de commande interdit la nouvelle émission tant que le sort de la reprise est ouvert", async () => {
  const { bus } = await space({
    config: {
      commands: {
        RecordMissionDecision: () => {
          throw Object.assign(new Error("Service occupé"), {
            code: "Busy",
            retry_class: "after_backoff",
          });
        },
      },
    },
  });
  await decide();
  type(reason, "Fin");
  await click(confirm);
  await click(submit);
  await settle();
  expect(el(submit)).toBeDisabled();
  expect(el(P + "proposer-une-revision")).toBeDisabled();
  expect(bus.commands("RecordMissionDecision")).toHaveLength(1);
});
async function competingPages() {
  let accept!: (x: ReturnType<typeof q>) => void, reject!: (e: Error) => void;
  const deferred = new Promise<ReturnType<typeof q>>((ok, ko) => {
    accept = ok;
    reject = ko;
  });
  const { bus } = await space({
    config: {
      queries: {
        ListMissions: ({ payload }) =>
          payload.opaque_cursor
            ? payload.state
              ? q({ items: [third] })
              : deferred
            : q({ items: [one], next_cursor: "mp2" }),
      },
    },
  });
  const more = P + "charger-plus-de-missions";
  await click(more);
  expect(el(more)).toBeDisabled();
  await click(active);
  await settle();
  await click(more);
  await settle();
  expect(has(more)).toBeNull();
  expect(
    bus
      .queries("ListMissions")
      .map((x) => [x.request.payload.state, x.request.payload.opaque_cursor]),
  ).toEqual([
    [undefined, undefined],
    [undefined, "mp2"],
    ["active", undefined],
    ["active", "mp2"],
  ]);
  return { more, accept, reject };
}
it("MS27 [] Une ancienne réponse de pagination réussie ne remplace pas la page du nouveau filtre", async () => {
  const { more, accept } = await competingPages();
  await act(async () => {
    accept(q({ items: [two] }));
    await Promise.resolve();
  });
  expect(has(more)).toBeNull();
  await pick(choose, /Facturer/);
  expect(param("mission")).toBe(id(12));
});
it("MS28 [] Une ancienne réponse de pagination échouée ne doit pas non plus effacer la page du nouveau filtre", async () => {
  const { more, reject } = await competingPages();
  await act(async () => {
    reject(new Error("Panne ancienne"));
    await Promise.resolve();
  });
  expect(has(more)).toBeNull();
  await pick(choose, /Facturer/);
  expect(param("mission")).toBe(id(12));
});
