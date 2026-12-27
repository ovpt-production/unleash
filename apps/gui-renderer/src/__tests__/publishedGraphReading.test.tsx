// SPDX-License-Identifier: Apache-2.0
// T-F005-008. Seules les pièces déjà disponibles de la version sont lues en mémoire.
import { act, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { PublishedWorkflowGraph } from "../components/workflows/PublishedWorkflowGraph";
import { FixtureTransport } from "../test/fixtureTransport";
import type { QueryResponse } from "../ipc/types";
const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(100);
const version = (n: number) => "wf.factures@" + String(n);
const content = (n: number) => "sha256:" + String(n).repeat(64);
const reply = (result: unknown): QueryResponse => ({
  request_id: project,
  result,
  watermark: null,
});
const stages = ["GetWorkflowVersion", "GetWorkflowValidation", "GetWorkflowDraft"] as const;
type Phase = (typeof stages)[number];
function scenario(stage: Phase, unavailable = false) {
  let release!: () => void;
  const wait = new Promise<void>((ok) => {
    release = ok;
  });
  async function deliver(part: Phase, n: number, result: unknown) {
    if (n === 1 && part === stage) {
      await wait;
      if (unavailable) throw new Error("Lecture inachevée");
    }
    return reply(result);
  }
  const bus = new FixtureTransport({
    queries: {
      GetWorkflowVersion: ({ payload }) => {
        const n = payload.workflow_version_id === version(1) ? 1 : 7;
        return deliver("GetWorkflowVersion", n, {
          workflow_version_id: version(n),
          content_hash: content(n),
          validation_report_id: id(200 + n),
          visibility: "published",
        });
      },
      GetWorkflowValidation: ({ payload }) => {
        const n = payload.validation_report_id === id(201) ? 1 : 7;
        return deliver("GetWorkflowValidation", n, {
          validation_report_id: id(200 + n),
          normalized_digest: content(n),
          draft_id: id(300 + n),
          draft_revision: n,
          draft_digest: content(n),
          status: "valid",
          project_id: project,
        });
      },
      GetWorkflowDraft: ({ payload }) => {
        const n = payload.draft_id === id(301) ? 1 : 7;
        return deliver("GetWorkflowDraft", n, {
          draft_id: id(300 + n),
          revision: n,
          text_hash: content(n),
          project_id: project,
          text: JSON.stringify({
            workflow_id: "wf.factures",
            version: n,
            body: { kind: "task", task_type: "execute_skill", id: n === 1 ? "nord" : "sud" },
          }),
        });
      },
    },
  });
  function view(n: number) {
    const observation = unavailable
      ? {
          runSnapshot: {
            run_id: id(700 + n),
            state: "paused",
            steps: [],
            steps_coverage: { status: "complete", limit: 1000 },
          },
        }
      : {};
    return (
      <PublishedWorkflowGraph
        transport={bus}
        projectId={project}
        versionId={version(n)}
        {...observation}
      />
    );
  }
  return { bus, view, release };
}
const createLabel = /Créer un export local et afficher les étapes/;
const reading = () => screen.queryByText("Lecture de la définition…") !== null;
it.each(stages)("conserve le choix v7 si v1 attend %s", async (stage) => {
  const { bus, view, release } = scenario(stage);
  const page = render(view(1));
  await act(async () => {
    await Promise.resolve();
  });
  expect(bus.queries(stage)).toHaveLength(1);
  const pending = {
    reading: reading(),
    exportVisible: screen.queryByRole("button", { name: createLabel }) !== null,
  };
  page.rerender(view(7));
  expect(
    bus.queries("GetWorkflowVersion").map((q) => q.request.payload.workflow_version_id),
    "nouvelle demande pour la septième version",
  ).toEqual([version(1), version(7)]);
  const button = await screen.findByRole("button", { name: /Sud · Étape agent/ });
  await act(async () => {
    release();
    await Promise.resolve();
  });
  expect(pending, "lecture de la définition en cours").toEqual({
    reading: true,
    exportVisible: false,
  });
  expect(button).toBeVisible();
  expect(screen.queryByRole("button", { name: /Nord · Étape agent/ })).toBeNull();
  expect(bus.queries("GetWorkflowDraft").at(-1)?.request.payload).toEqual({ draft_id: id(307) });
  for (const [index, part] of stages.entries())
    expect(bus.queries(part)).toHaveLength(index <= stages.indexOf(stage) ? 2 : 1);
  expect(bus.commands("ExportBundle")).toHaveLength(0);
});
it.each(stages)("expose la fin de lecture de %s en erreur sans lancer d’export", async (stage) => {
  const { bus, view, release } = scenario(stage, true);
  render(view(1));
  await act(async () => {
    await Promise.resolve();
  });
  const pending = reading();
  await act(async () => {
    release();
    await Promise.resolve();
  });
  expect(pending, "lecture de la définition en cours").toBe(true);
  expect(reading()).toBe(false);
  expect(screen.getByRole("button", { name: /Exécution · Exécution · En pause/ })).toBeVisible();
  if (stage === "GetWorkflowVersion") {
    expect(screen.queryByRole("button", { name: createLabel })).toBeNull();
    expect(screen.getByText(/indisponible pour cette version/)).toBeVisible();
  } else expect(screen.getByRole("button", { name: createLabel })).toBeVisible();
  expect(bus.commands("ExportBundle")).toHaveLength(0);
});
it("une ancienne erreur ne remplace pas l’activité affichée pour v7", async () => {
  const { bus, view, release } = scenario("GetWorkflowDraft", true);
  const page = render(view(1));
  await act(async () => {
    await Promise.resolve();
  });
  expect(bus.queries("GetWorkflowDraft")).toHaveLength(1);
  page.rerender(view(7));
  expect(
    bus.queries("GetWorkflowVersion").map((q) => q.request.payload.workflow_version_id),
    "nouvelle demande pour la septième version",
  ).toEqual([version(1), version(7)]);
  const current = await screen.findByRole("button", { name: /Sud · Étape agent/ });
  await act(async () => {
    release();
    await Promise.resolve();
  });
  expect(current).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: createLabel })).toBeNull();
});
