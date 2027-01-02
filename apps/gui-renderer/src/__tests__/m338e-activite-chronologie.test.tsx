// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
const id = (n: number) => "88000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1);
const q = (result: unknown) => ({ result, request_id: id(90), watermark: null });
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

import { TimelinePanel } from "../components/TimelinePanel";
import type { TimelineEventItem } from "../ipc/types";
const evt = (n = 1, who = id(21)): TimelineEventItem => ({
  severity: n % 2 ? "attention" : "info",
  summary: "Action numéro " + String(n),
  envelope: {
    event_id: id(1000 + n),
    stream_id: id(900),
    sequence: n,
    event_type: "RunCreated",
    schema_version: 1,
    occurred_at: "2027-01-01T10:01:00Z",
    recorded_at: "2027-01-01T10:01:00Z",
    project_id: project,
    aggregate_id: who,
    aggregate_revision: 1,
    actor_ref: "operator",
    correlation_id: project,
    command_id: project,
    causation: { kind: "command", id: project },
    payload_hash: "sha256:" + "a".repeat(64),
    payload: { agent_id: who, mission_id: id(6) },
    sensitivity: "project",
  },
});
const numbers = () =>
  screen
    .queryAllByTestId(/^event-row-/)
    .map((el) => Number(el.dataset.testid?.slice("event-row-".length)));
const filt = "timeline-filter-input",
  next = "timeline-btn-page-suivante",
  prev = "timeline-btn-page-precedente",
  clear = "timeline-btn-effacer",
  open = "structured-detail-open-event",
  inline = "timeline-inline-open-detail",
  modal = "structured-detail-modal";
const url = (s = "timelineFilter") => new URL(location.href).searchParams.get(s);
function demo(compact = false) {
  const select = vi.fn<(ev: { envelope: { sequence: number; event_id: string } }) => void>();
  render(
    <TimelinePanel
      demoMode
      totalEvents={14}
      pageSize={4}
      laggingCount={5}
      compact={compact}
      selectedEventId={null}
      onSelectEvent={select}
    />,
  );
  return select;
}
const dated = (n: number) => ({ ...evt(n).envelope, payload: { title: "Chapitre " + String(n) } });
async function journal({
  compact = false,
  searchErr = false,
  snapshotErr = false,
  deep = "",
  lookupFail = false,
} = {}) {
  const select = vi.fn<(ev: { envelope: { sequence: number; event_id: string } }) => void>();
  const bus = new FixtureTransport({
    stream: { cursor: { stream_id: id(900), sequence: 9 } },
    queries: {
      GetActivitySnapshot: () => {
        if (snapshotErr) {
          snapshotErr = false;
          fail();
        }
        return q({ sequence: 9, stream_id: id(900), recent_events: [dated(8), dated(9)] });
      },
      SearchEvents: ({ payload }) => {
        if (searchErr) {
          searchErr = false;
          fail();
        }
        if (payload.page_size === 20) {
          if (lookupFail) fail();
          return q({ items: [dated(3)] });
        }
        if (payload.opaque_cursor) return q({ items: [dated(7)] });
        if (payload.query) return q({ items: [dated(5)] });
        return q({ items: [dated(9), dated(8)], next_cursor: "older" });
      },
    },
  });
  history.replaceState(null, "", "/?autre=ok" + deep);
  render(
    <TimelinePanel
      transport={bus}
      compact={compact}
      projectId={project}
      pageSize={2}
      selectedEventId={null}
      onSelectEvent={select}
    />,
  );
  await settle();
  return { select, bus };
}
const status = async (demo: boolean) => {
  const suffix = demo ? "" : "-2";
  const button = el("timeline-disclosure-etat-du-journal" + suffix);
  const details = must(button.closest("details"));
  expect(details.open).toBe(false);
  await userEvent.setup().click(button);
  expect(details.open).toBe(true);
  expect(el("timeline-badge-curseur-sequence" + (demo ? "" : "-3"))).toBeVisible();
  fireEvent.click(button);
  expect(details.open).toBe(false);
};
function pop(query: string) {
  act(() => {
    history.replaceState(null, "", "/?autre=ok&" + query);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
}
it("TL01 [87] Le journal compact de démonstration expose état, retard et fenêtre", async () => {
  demo(true);
  await status(true);
  expect(el("timeline-badge-fenetre")).toHaveTextContent("1..4");
  expect(el("timeline-badge-retard-simule-p0-en-attente")).toHaveTextContent("5");
});
it("TL02 [88,89,90] La composition diffère le filtre, les deux effacements ramènent la première page", async () => {
  demo();
  const input = el(filt);
  fireEvent.compositionStart(input);
  type(filt, "integrationblocked");
  expect(numbers()).toEqual([1, 2, 3, 4]);
  fireEvent.compositionEnd(input);
  expect(numbers()).toEqual([5, 11]);
  expect(url()).toBe("integrationblocked");
  await click(clear);
  expect(input).toHaveValue("");
  expect(url()).toBeNull();
  expect(numbers()).toEqual([1, 2, 3, 4]);
  type(filt, "Sans aucun résultat");
  expect(el("timeline-empty")).toBeVisible();
  await click(clear + "-le-filtre");
  expect(has("timeline-empty")).toBeNull();
  expect(input).toHaveValue("");
  expect(numbers()).toEqual([1, 2, 3, 4]);
});
it("TL03 [91,92,93,94] Aller-retour, sélection et dernière page incomplète en démo", async () => {
  const select = demo();
  expect(el(prev)).toBeDisabled();
  await click(next);
  expect(numbers()).toEqual([5, 6, 7, 8]);
  await click("event-row-7");
  expect(select.mock.calls[0]?.[0].envelope.sequence).toBe(7);
  expect(el("event-row-7")).toHaveAttribute("aria-pressed", "true");
  await click(prev);
  expect(numbers()).toEqual([1, 2, 3, 4]);
  await click("timeline-btn-fin");
  expect(numbers()).toEqual([13, 14]);
  expect(el(next)).toBeDisabled();
});
it("TL04 [95] L’état compact du journal connecté restitue le dernier numéro lu", async () => {
  await journal({ compact: true });
  await status(false);
  expect(el("timeline-badge-curseur-sequence-3")).toHaveTextContent("9");
});
it("TL05 [96,97,98,99] Entrée valide le filtre, effacer rétablit la tête et actualiser lit les deux sources", async () => {
  const { bus } = await journal();
  type(filt, "  Chapitre 5  ");
  expect(el(filt)).toHaveValue("  Chapitre 5  ");
  fireEvent.keyDown(el(filt), { key: "Enter" });
  await settle();
  expect(bus.queries("SearchEvents").at(-1)?.request.payload).toEqual({
    query: "Chapitre 5",
    page_size: 2,
  });
  expect(numbers()).toEqual([5]);
  expect(url()).toBe("Chapitre 5");
  await click(clear + "-2");
  await settle();
  expect(numbers()).toEqual([9, 8]);
  expect(el(filt)).toHaveValue("");
  expect(url()).toBeNull();
  const n = bus.queries("SearchEvents").length;
  await click("timeline-btn-actualiser");
  await settle();
  expect(bus.queries("SearchEvents")).toHaveLength(n + 1);
  expect(bus.queries("GetActivitySnapshot")).toHaveLength(2);
  expect(numbers()).toEqual([9, 8]);
});
it("TL06 [100,103,104] Le clic sélectionne la bonne ligne puis les deux raccourcis ouvrent sa fiche", async () => {
  const { select } = await journal();
  await click("event-row-8");
  expect(select.mock.calls[0]?.[0].envelope.event_id).toBe(id(1008));
  expect(el("timeline-inline-preview")).toHaveTextContent("#8");
  for (const button of [open, inline]) {
    await click(button);
    expect(await key(modal)).toHaveTextContent("Chapitre 8");
    expect(url("timelineEvent")).toBe(id(1008));
    await click("structured-detail-close");
    expect(has(modal)).toBeNull();
    expect(url("timelineEvent")).toBeNull();
  }
});
it("TL07 [101] Si la recherche est indisponible le résumé est ordonné, le réessai restaure la pagination", async () => {
  const { bus } = await journal({ searchErr: true });
  expect(el("timeline-degraded-recent")).toBeVisible();
  expect(numbers()).toEqual([9, 8]);
  expect(el(next + "-2")).toBeDisabled();
  await click("timeline-btn-reessayer-la-recherche-compl");
  await settle();
  expect(bus.queries("SearchEvents")).toHaveLength(2);
  expect(has("timeline-degraded-recent")).toBeNull();
  expect(el(next + "-2")).toBeEnabled();
});
it("TL08 [102] Quand les deux lectures échouent, un réessai restaure la liste", async () => {
  const { bus } = await journal({ searchErr: true, snapshotErr: true });
  expect(el("timeline-error")).toBeVisible();
  await click("timeline-btn-reessayer-la-lecture");
  await settle();
  expect(numbers()).toEqual([9, 8]);
  expect(has("timeline-error")).toBeNull();
  expect(bus.queries("GetActivitySnapshot")).toHaveLength(2);
});
it("TL09 [105,106] Les pages transmettent le curseur, le retour le retire et restaure le choix", async () => {
  const { bus } = await journal();
  await click("event-row-8");
  await click(next + "-2");
  await settle();
  expect(numbers()).toEqual([7]);
  expect(bus.queries("SearchEvents").at(-1)?.request.payload.opaque_cursor).toBe("older");
  expect(has(inline)).toBeNull();
  expect(el("timeline-alert-evenement-selectionne-hors-d")).toBeVisible();
  await click(prev + "-2");
  await settle();
  expect(bus.queries("SearchEvents").at(-1)?.request.payload.opaque_cursor).toBeUndefined();
  expect(numbers()).toEqual([9, 8]);
  expect(el("event-row-8")).toHaveAttribute("aria-pressed", "true");
});
it("TL10 [107] Fermer une cible absente préserve la liste et les paramètres tiers", async () => {
  const { bus } = await journal({ deep: "&timelineEvent=" + id(1004) });
  expect(el("timeline-event-not-found")).toBeVisible();
  expect(bus.queries("SearchEvents").at(-1)?.request.payload.query).toBe(id(1004));
  await click("timeline-btn-close");
  expect(url("timelineEvent")).toBeNull();
  expect(url("autre")).toBe("ok");
  expect(has("timeline-event-not-found")).toBeNull();
  expect(numbers()).toEqual([9, 8]);
});
it("TL11 [] Le lien direct hors page s’ouvre puis le retour ferme la fiche", async () => {
  await journal({ deep: "&timelineEvent=" + id(1003) });
  expect(await key(modal)).toHaveTextContent("Chapitre 3");
  pop("");
  expect(has(modal)).toBeNull();
  expect(url("timelineEvent")).toBeNull();
});
it("TL12 [] Revenir avec un nouveau filtre ne doit pas transmettre le curseur d’une autre recherche", async () => {
  const { bus } = await journal();
  await click(next + "-2");
  await settle();
  expect(numbers()).toEqual([7]);
  pop("timelineFilter=Chapitre%205");
  await settle();
  expect(el(filt)).toHaveValue("Chapitre 5");
  expect(bus.queries("SearchEvents").at(-1)?.request.payload).toEqual({
    query: "Chapitre 5",
    page_size: 2,
  });
  expect(numbers()).toEqual([5]);
  expect(el(prev + "-2")).toBeDisabled();
});
it("TL13 [] Le journal de démonstration suit aussi le filtre restauré par le navigateur", () => {
  demo();
  type(filt, "integrationblocked");
  expect(numbers()).toEqual([5, 11]);
  pop("");
  expect(url()).toBeNull();
  expect(el(filt)).toHaveValue("");
  expect(numbers()).toEqual([1, 2, 3, 4]);
});
it("TL14 [] La fiche ouverte depuis l’aperçu doit pouvoir se fermer avec Retour comme celle du bandeau", async () => {
  await journal();
  const start = history.length;
  await click(inline);
  expect(el(modal)).toHaveTextContent("Chapitre 9");
  expect(url("timelineEvent")).toBe(id(1009));
  expect(history.length).toBe(start + 1);
});
it("TL15 [] La fiche du bandeau ajoute une entrée d’historique", async () => {
  await journal();
  const start = history.length;
  await click(open);
  expect(el(modal)).toHaveTextContent("Chapitre 9");
  expect(url("timelineEvent")).toBe(id(1009));
  expect(history.length).toBe(start + 1);
});
it("TL16 [] La saisie en cours de composition n’adresse aucune recherche avant sa validation", async () => {
  const { bus } = await journal();
  const input = el(filt);
  fireEvent.compositionStart(input);
  type(filt, "Chapitre 5");
  expect(bus.queries("SearchEvents")).toHaveLength(1);
  fireEvent.compositionEnd(input);
  await settle();
  expect(bus.queries("SearchEvents")).toHaveLength(2);
  expect(numbers()).toEqual([5]);
});

import { cleanup } from "@testing-library/react";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
it("TL17 [] La recherche démo accepte les libellés français sans accents, sans modifier l’ordre des événements", () => {
  demo();
  type(filt, "integration bloquee");
  expect(numbers()).toEqual([5, 11]);
  type(filt, "Observation enregistrée");
  expect(numbers()).toEqual([3, 9]);
  type(filt, "");
  expect(numbers()).toEqual([1, 2, 3, 4]);
});
it("TL18 [] Journal démo au premier jour, fenêtre vide et navigation neutralisée", async () => {
  render(
    <TimelinePanel
      demoMode
      compact
      totalEvents={0}
      pageSize={2}
      selectedEventId={null}
      onSelectEvent={vi.fn()}
    />,
  );
  await status(true);
  expect(el("timeline-badge-fenetre")).toHaveTextContent("0..0");
  expect(el("timeline-empty")).toBeVisible();
  expect(el(next)).toBeDisabled();
  expect(el(prev)).toBeDisabled();
});
it("TL19 [] Une actualisation manuelle valide la saisie immédiate avant la temporisation puis effacer rétablit le catalogue", async () => {
  const { bus } = await journal();
  type(filt, "Chapitre 5");
  fireEvent.click(el("timeline-btn-actualiser"));
  await settle();
  expect(numbers()).toEqual([5]);
  expect(bus.queries("SearchEvents").at(-1)?.request.payload.query).toBe("Chapitre 5");
  type(filt, "");
  await settle();
  expect(numbers()).toEqual([9, 8]);
  expect(url()).toBeNull();
  expect(bus.queries("SearchEvents").at(-1)?.request.payload.query).toBeUndefined();
});
it("TL20 [] Une notification répétée dans deux livraisons ne crée pas de doublon", async () => {
  const { bus } = await journal();
  for (let n = 0; n < 2; n++)
    act(() => {
      bus.pushNotification({
        kind: "events",
        events: [dated(10)],
        cursor: { stream_id: id(900), sequence: 10 },
      });
    });
  expect(numbers()).toEqual([10, 9, 8]);
  expect(screen.getAllByTestId("event-row-10")).toHaveLength(1);
});
it("TL21 [] Un doublon à l’intérieur du même lot doit être éliminé comme entre deux livraisons", async () => {
  const { bus } = await journal();
  act(() => {
    bus.pushNotification({
      kind: "events",
      events: [dated(10), dated(10)],
      cursor: { stream_id: id(900), sequence: 10 },
    });
  });
  expect(numbers()).toEqual([10, 9, 8]);
});
it("TL22 [] Un événement dont la séquence précède la tête du serveur ne doit pas revenir pendant la fusion", async () => {
  const { bus } = await journal();
  act(() => {
    bus.pushNotification({
      kind: "events",
      events: [dated(7), dated(11), dated(10)],
      cursor: { stream_id: id(900), sequence: 11 },
    });
  });
  expect(numbers()).toEqual([11, 10, 9, 8]);
  await click(next + "-2");
  await settle();
  expect(bus.queries("SearchEvents").at(-1)?.request.payload).toEqual({
    page_size: 2,
    before_sequence: 9,
  });
});
it("TL23 [] Une interruption du flux et la reconnexion conservent les lignes tout en changeant le statut", async () => {
  const { bus } = await journal();
  expect(el("timeline-badge-flux-temps-reel-actif")).toBeVisible();
  act(() => {
    bus.pushNotification({ kind: "disconnected", reason: "Lecture interrompue" });
  });
  expect(el("timeline-alert-flux-interrompu-service-deco")).toHaveTextContent(
    "Lecture interrompue",
  );
  expect(numbers()).toEqual([9, 8]);
  act(() => {
    bus.pushNotification({
      kind: "snapshot_loaded",
      watermark: { stream_id: id(900), sequence: 10 },
      snapshot: null,
      resync_reason: null,
    });
  });
  expect(has("timeline-alert-flux-interrompu-service-deco")).toBeNull();
  expect(el("timeline-badge-flux-temps-reel-actif")).toBeVisible();
  expect(numbers()).toEqual([9, 8]);
});
it("TL24 [] Un changement de flux ferme le détail, replace la pagination en tête et relit les événements", async () => {
  const { bus } = await journal();
  await click(next + "-2");
  await settle();
  await click(open);
  expect(el(modal)).toHaveTextContent("Chapitre 7");
  act(() => {
    bus.pushNotification({
      kind: "snapshot_loaded",
      watermark: { stream_id: id(901), sequence: 1 },
      snapshot: null,
      resync_reason: null,
    });
  });
  await settle();
  expect(has(modal)).toBeNull();
  expect(url("timelineEvent")).toBeNull();
  expect(el(prev + "-2")).toBeDisabled();
  expect(bus.queries("GetActivitySnapshot")).toHaveLength(2);
});
it("TL25 [] La vue condensée décrit les heures proches et omet une date impossible, même avec retard du flux", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-01-01T10:00:00Z"));
  const items = [
    { ...dated(3), occurred_at: "2027-01-01T09:52:00Z" },
    { ...dated(2), event_type: "RunPaused", occurred_at: "2027-01-01T07:00:00Z" },
    { ...dated(1), event_type: "RunCancelled", occurred_at: "jour inconnu" },
  ];
  const bus = new FixtureTransport({
    stream: { cursor: { stream_id: id(900), sequence: 3 } },
    queries: { GetActivitySnapshot: q({ recent_events: [] }), SearchEvents: q({ items }) },
  });
  render(
    <TimelinePanel
      compact
      transport={bus}
      enabled
      laggingCount={4}
      selectedEventId={null}
      onSelectEvent={vi.fn()}
    />,
  );
  await settle();
  expect(el("timeline-alert-flux-retarde-en-attente")).toHaveTextContent("4");
  expect(el("event-row-3").querySelector("time")).toHaveTextContent(/8/);
  expect(el("event-row-2").querySelector("time")).toHaveTextContent(/3/);
  expect(el("event-row-1").querySelector("time")).toBeNull();
});
it("TL26 [] La légende de ligne conserve la description métier et le détail disponible quand le titre est technique", async () => {
  const variants = [
    { summary: "Contrôle de la facture", payload: {}, expected: "Contrôle de la facture" },
    { summary: "RunCreated - En cours", payload: {}, expected: "En cours" },
    {
      summary: "RunCreated",
      payload: { message: "Exécution générale" },
      expected: "Exécution générale",
    },
    {
      summary: "RunCreated",
      payload: { detail: "Nouvelle facture" },
      expected: "Nouvelle facture",
    },
  ];
  for (const item of variants) {
    const bus = new FixtureTransport({
      queries: {
        GetActivitySnapshot: q({ recent_events: [] }),
        SearchEvents: q({
          items: [
            {
              envelope: { ...dated(2), payload: item.payload },
              summary: item.summary,
              severity: "info",
            },
          ],
        }),
      },
    });
    render(
      <TimelinePanel transport={bus} enabled selectedEventId={null} onSelectEvent={vi.fn()} />,
    );
    await settle();
    expect(el("event-row-2")).toHaveTextContent(item.expected);
    cleanup();
  }
});
it("TL27 [] Sans transport la vue vide ne présente aucun événement de démonstration", () => {
  render(<TimelinePanel compact selectedEventId={null} onSelectEvent={vi.fn()} />);
  expect(numbers()).toHaveLength(0);
  expect(el("timeline-empty")).toBeVisible();
  expect(has("timeline-error")).toBeNull();
});
