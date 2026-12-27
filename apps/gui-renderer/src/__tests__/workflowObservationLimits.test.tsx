// SPDX-License-Identifier: Apache-2.0
// T-F005-008 / REQ-WF-008. Le serveur borne GetRun, indépendamment de la lecture de version.
import { act, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { PublishedWorkflowGraph } from "../components/workflows/PublishedWorkflowGraph";
import type { QueryResponse } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";
const projectId = "00000000-0000-4000-8000-000000000101";
const reportId = "00000000-0000-4000-8000-000000000102";
const draftId = "00000000-0000-4000-8000-000000000103";
const versionId = "wf.recette@7";
const digest = "sha256:" + "a".repeat(64);
const textHash = "sha256:" + "b".repeat(64);
const definition = {
  workflow_id: "wf.recette",
  version: 7,
  body: {
    kind: "for_each",
    id: "tickets",
    items_path: "/input/tickets",
    body: { id: "relire_ligne", kind: "task", task_type: "execute_skill" },
  },
};
function response(result: unknown): QueryResponse {
  return { result, request_id: reportId, watermark: null };
}
function source(revision: number) {
  return new FixtureTransport({
    queries: {
      GetWorkflowVersion: response({
        workflow_version_id: versionId,
        publication_project_id: projectId,
        content_hash: digest,
        validation_report_id: reportId,
      }),
      GetWorkflowValidation: response({
        project_id: projectId,
        validation_report_id: reportId,
        draft_id: draftId,
        draft_revision: 7,
        draft_digest: textHash,
        normalized_digest: digest,
        status: "valid",
      }),
      GetWorkflowDraft: response({
        project_id: projectId,
        draft_id: draftId,
        revision,
        text_hash: revision === 7 ? textHash : digest,
        text: JSON.stringify(definition),
      }),
    },
  });
}
const readings = Array.from({ length: 1000 }, (_, i) => ({
  step_id: "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"),
  definition_node_id: "relire_ligne",
  state: "succeeded",
  revision: 2,
  iteration_vector: [i],
  step_attempt: 1,
  duration_ms: 0,
}));
function show(transport: FixtureTransport, status: "complete" | "truncated", steps = readings) {
  return (
    <PublishedWorkflowGraph
      transport={transport}
      projectId={projectId}
      versionId={versionId}
      digest={digest}
      runSnapshot={{
        run_id: "run.recette",
        state: "running",
        steps,
        steps_coverage: { status, limit: 1000 },
      }}
    />
  );
}
function summary() {
  return screen.getByRole("region", { name: "Étapes de la version" });
}
function limited() {
  return /observations d.étapes sont partielles/i.test(summary().textContent);
}
it.each(["complete", "truncated"] as const)(
  "expose la couverture %s avant et après lecture de la définition",
  async (status) => {
    const bus = source(7);
    bus.hold("GetWorkflowVersion");
    render(show(bus, status));
    expect(screen.getByText("Lecture de la définition…")).toBeVisible();
    const pending = limited();
    await act(async () => bus.release("GetWorkflowVersion"));
    expect(await screen.findByRole("button", { name: /Relire ligne · Étape agent/ })).toBeVisible();
    expect({ pending, loaded: limited() }, "limite de lecture signalée").toEqual({
      pending: status === "truncated",
      loaded: status === "truncated",
    });
    expect(summary()).not.toHaveTextContent(/non rattach/);
  },
);
it.each(["complete", "truncated"] as const)(
  "annonce la couverture %s sur le graphe de repli de la révision 8",
  async (status) => {
    const bus = source(8);
    render(show(bus, status));
    expect(
      await screen.findByText(/La source de la révision validée est indisponible/),
    ).toBeVisible();
    expect(bus.queries("GetWorkflowDraft")).toHaveLength(1);
    expect(bus.commands("ExportBundle")).toHaveLength(0);
    expect(limited(), "limite de lecture signalée").toBe(status === "truncated");
    expect(summary()).toHaveTextContent(/1000 observations d.étapes non rattachées/i);
  },
);
it("actualise les limites de lecture sans changer de version", async () => {
  const bus = source(8);
  const page = render(show(bus, "truncated"));
  await screen.findByText(/La source de la révision validée est indisponible/);
  const first = limited();
  page.rerender(show(bus, "complete", []));
  expect([first, limited()], "limite de lecture signalée").toEqual([true, false]);
  expect(summary()).not.toHaveTextContent(/non rattach/);
  expect(bus.queries("GetWorkflowVersion")).toHaveLength(1);
});
it("signale une tentative sans nœud correspondant sans la reporter sur sa voisine", async () => {
  const bus = source(7);
  const sample = readings
    .slice(0, 2)
    .map((s, i) => (i === 1 ? { ...s, definition_node_id: "autre", state: "failed" } : s));
  render(show(bus, "complete", sample));
  const node = await screen.findByRole("button", { name: /Relire ligne · Étape agent/ });
  expect(node).toHaveAttribute("data-state", "succeeded");
  expect(limited()).toBe(false);
  expect(summary()).toHaveTextContent(/1 observation d.étape non rattachée/i);
});
