// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen } from "@testing-library/react";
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
import { KnowledgeDiscovery } from "../spaces/KnowledgeDiscovery";
import { KnowledgeSpace } from "../spaces/KnowledgeSpace";
import { ProjectContext } from "../ipc/projectContext";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const field = "knowledge-discovery-field-categorie-de-ressource";
const input = "knowledge-discovery-input-item-l371",
  why = "knowledge-discovery-input-item-l569";
const hit = (suffix: string) => click("knowledge-discovery-btn-" + suffix);
const save = () => hit("enregistrer-l-objectif"),
  run = () => hit("lancer-la-recherche"),
  record = () => hit("consigner-la-creation-d-une");
const candidate = {
  catalog_revision: 13,
  results: [
    { resource_id: id, title: "Plan", summary: "Initial" },
    { candidate_id: other, name: "Offre", description: "Article" },
    null,
  ],
  coverage: { status: "partial", limitations: ["Deux sources seulement"] },
  warnings: ["À actualiser"],
};
function mount(initial: unknown = candidate, main = false) {
  let status = initial,
    ref: string | null = "discovery-receipt:" + other;
  const b = new FixtureTransport({
    queries: {
      GetCommandReceipt: () => {
        if (status === "broken") throw new Error("Indisponible");
        return q(status);
      },
      ListProjects: q([{ project_id: project, name: "Atlas" }]),
      SearchKnowledge: q({ items: [], freshness_status: "fresh", coverage_status: "complete" }),
    },
    commands: {
      DeclareWorkIntent: (r) => ({ ...ack(r), new_revision: 8 }),
      DiscoverResources: (r) => ({ ...ack(r), result_ref: "discovery-query:" + r.aggregate_id }),
      RecordDiscoveryDecision: (r) => ({ ...ack(r), result_ref: ref }),
    },
  });
  const changed = vi.fn();
  if (main)
    render(
      <ProjectContext.Provider
        value={{ projectId: project, setProjectId: vi.fn(), workspace: null }}
      >
        <KnowledgeSpace transport={b} />
      </ProjectContext.Provider>,
    );
  else
    render(
      <KnowledgeDiscovery
        transport={b}
        activeProject={project}
        searchQuery="Plan initial"
        returnDraftId={id}
        onChange={changed}
      />,
    );
  return {
    b,
    changed,
    status: (v: unknown) => {
      status = v;
    },
    result: (s: string | null) => {
      ref = s;
    },
  };
}
afterEach(() => {
  window.history.replaceState(null, "", "/knowledge");
  window.sessionStorage.clear();
});
it("D01 [183,184,185,186,187,190,191,216] · Déplier, sélectionner, déclarer, chercher et consigner en conservant révisions, cible et motif", async () => {
  const x = mount(candidate, true);
  await click("knowledge-discovery-disclosure-decouvrir-une-ressource");
  expect(el(input)).toBeVisible();
  await click(field + "-toggle");
  await userEvent.click(await screen.findByRole("option", { name: /Ressource technique/ }));
  expect(el(field + "-input")).toHaveValue("Ressource technique");
  change(input, "  Modèle Atlas  ");
  await save();
  const first = must(x.b.commands("DeclareWorkIntent")[0]).request;
  expect(first).toMatchObject({
    project_id: project,
    payload: { objective: "Modèle Atlas", category: "technical_resource" },
  });
  await run();
  const discovery = must(x.b.commands("DiscoverResources")[0]).request;
  expect(discovery.payload).toMatchObject({
    intent_id: first.aggregate_id,
    intent_revision: 8,
    query: "Modèle Atlas",
    scope: { project_id: project },
    resource_kinds: ["technical_resource"],
  });
  expect(x.b.queries("GetCommandReceipt")[0]?.request).toMatchObject({
    project_id: project,
    payload: {
      command_id: discovery.command_id,
      result_ref: "discovery-query:" + discovery.aggregate_id,
    },
  });
  expect(el("discovery-results-summary")).toHaveTextContent("Plan");
  expect(el("discovery-results-summary")).toHaveTextContent("Offre");
  expect(el("discovery-results-summary")).toHaveTextContent("À actualiser");
  change(why, "  Aucun gabarit récent  ");
  const n = x.b.queries("SearchKnowledge").length;
  await record();
  expect(x.b.commands("RecordDiscoveryDecision")[0]?.request).toMatchObject({
    project_id: project,
    payload: {
      intent_id: first.aggregate_id,
      intent_revision: 8,
      expected_catalog_revision: 13,
      query_ids: [discovery.aggregate_id],
      justification: "Aucun gabarit récent",
    },
  });
  expect(el(why)).toHaveValue("");
  expect(x.b.queries("SearchKnowledge").length).toBeGreaterThan(n);
  await click("knowledge-discovery-disclosure-decouvrir-une-ressource");
  expect(el(input)).not.toBeVisible();
});
it("D02 [188] · Une révision manquante, négative, fractionnaire ou une lecture impossible interdisent la décision jusqu’à relecture", async () => {
  const x = mount(null);
  change(input, "Plan");
  await save();
  await run();
  for (const status of [{ catalog_revision: -1 }, { catalog_revision: 3.5 }, "broken", candidate]) {
    expect(el("discovery-receipt-error")).toBeVisible();
    expect(el("knowledge-discovery-btn-consigner-la-creation-d-une")).toBeDisabled();
    x.status(status);
    await hit("relire-le-recu-de-recherche");
  }
  expect(x.b.queries("GetCommandReceipt")).toHaveLength(5);
  expect(x.b.commands("DiscoverResources")).toHaveLength(1);
  expect(el("discovery-results-summary")).toBeVisible();
});
it("D03 [189] · Allonger un objectif conserve le contexte du motif puis le bouton l’efface avant consignation", async () => {
  mount();
  change(input, "Atlas");
  await save();
  await run();
  change(why, "À vérifier");
  change(input, "Atlas 2026");
  expect(el("discovery-intent-stale")).toBeVisible();
  expect(el("knowledge-discovery-btn-lancer-la-recherche")).toBeDisabled();
  await save();
  await run();
  expect(el("discovery-justification-origin-notice")).toHaveTextContent("Atlas");
  await hit("effacer-le-motif");
  expect(el(why)).toHaveValue("");
  expect(screen.queryByTestId("discovery-justification-origin-notice")).toBeNull();
  expect(el("knowledge-discovery-btn-consigner-la-creation-d-une")).toBeDisabled();
});
it("D04 [192] · Retour Atelier avec les deux identités après consignation et remise à zéro lors du changement de sujet", async () => {
  const x = mount();
  change(input, "Jours");
  await save();
  await run();
  change(why, "Nouvelle période");
  await record();
  expect(x.changed).toHaveBeenCalledTimes(3);
  await click("discovery-return-to-studio");
  expect(window.location.href).toContain("receipt=" + other);
  expect(window.location.href).toContain("draft=" + id);
  change(input, "Coût");
  expect(screen.queryByTestId("discovery-return-to-studio")).toBeNull();
  expect(screen.queryByTestId("discovery-results-summary")).toBeNull();
});
it("D05 [193] · Retour direct sans reçu avant consignation", async () => {
  const x = mount();
  await hit("retourner-au-brouillon-dans");
  expect(window.location.href).toContain("draft=" + id);
  expect(window.location.href).not.toContain("receipt=");
  expect(x.b.commands("RecordDiscoveryDecision")).toHaveLength(0);
});
it("D06 · Un reçu explicitement mal formé ne devient pas un identifiant exploitable dans l’Atelier", async () => {
  const x = mount();
  x.result("discovery-receipt:invalide");
  change(input, "Jours");
  await save();
  await run();
  change(why, "Nouvelle période");
  await record();
  expect(x.b.commands("RecordDiscoveryDecision")).toHaveLength(1);
  expect(screen.queryByTestId("discovery-return-to-studio")).toBeNull();
});
it("D07 [184] · La catégorie visible suit la langue anglaise", () => {
  setActiveLocale("en");
  mount();
  expect(el(field + "-input")).not.toHaveValue("Ressource technique");
});
it("D08 · Une décision en cours et une révision du catalogue tardive gardent les champs verrouillés et une seule commande", async () => {
  const x = mount();
  change(input, "Jours");
  await save();
  x.b.hold("GetCommandReceipt");
  await run();
  expect(el(input)).toBeDisabled();
  await act(async () => {
    await x.b.release("GetCommandReceipt");
    await Promise.resolve();
  });
  change(why, "Aucun");
  x.b.hold("RecordDiscoveryDecision");
  await record();
  await record();
  expect(x.b.commands("RecordDiscoveryDecision")).toHaveLength(1);
  await act(async () => {
    await x.b.release("RecordDiscoveryDecision");
  });
  expect(el(input)).toBeEnabled();
  expect(el(why)).toHaveValue("");
});
