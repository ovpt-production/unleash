// SPDX-License-Identifier: Apache-2.0
// T-F006-009 / T-F014-007. Une lecture en vol ne doit pas viser le brouillon précédent.
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { WorkflowDraftsSection } from "../spaces/WorkflowDraftsSection";
import { FixtureTransport } from "../test/fixtureTransport";
import {
  buildWorkflowTierDocument,
  WORKFLOW_TIER_PRESETS,
} from "../components/workflows/workflowTierPresets";
const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(100),
  nord = id(101),
  sud = id(102);
const source = (nom: string) =>
  JSON.stringify({
    ...buildWorkflowTierDocument(WORKFLOW_TIER_PRESETS[0]),
    name: nom,
    workflow_id: "wf." + nom.toLowerCase(),
  });
const reply = (result: unknown) => ({ request_id: project, result, watermark: null });
const title = () => screen.getByLabelText<HTMLInputElement>("Titre du workflow");
const sourceField = () => screen.getByLabelText<HTMLTextAreaElement>(/^Définition du workflow/);
const proceed = () => screen.getByRole("button", { name: "Continuer vers la vérification" });
async function prepare(failure = false) {
  const records = new Map([
    [nord, { text: source("Nord"), revision: 1 }],
    [sud, { text: source("Sud"), revision: 5 }],
  ]);
  const empty = reply({ items: [] });
  const bus = new FixtureTransport({
    queries: {
      ListWorkflows: ({ payload }) =>
        payload.visibility === "draft"
          ? reply({
              items: Array.from(records, ([key, r]) => ({
                workflow_version_id: key,
                workflow_id: key === nord ? "wf.nord" : "wf.sud",
                version: r.revision,
                status: "draft",
                digest: "sha256:" + "a".repeat(64),
              })),
            })
          : empty,
      ListRuns: empty,
      SearchRoles: empty,
      GetWorkflowDraft: ({ payload }) => {
        if (failure) throw new Error("Lecture interrompue");
        const key = String(payload.draft_id);
        return reply({
          project_id: project,
          draft_id: key,
          ...records.get(key),
          text_hash: "sha256:" + "a".repeat(64),
        });
      },
    },
    commands: {
      SaveWorkflowDraft: (q) => {
        const previous = records.get(q.aggregate_id);
        if (!previous || q.expected_revision !== previous.revision)
          throw new Error("Révision de départ incorrecte");
        const revision = previous.revision + 1;
        records.set(q.aggregate_id, { text: String(q.payload.text), revision });
        return {
          command_id: q.command_id,
          receipt_id: id(222),
          aggregate_id: q.aggregate_id,
          new_revision: revision,
          operation_id: null,
          state: "completed",
          accepted_at: "2026-12-01T10:00:00Z",
          event_cursor: { stream_id: project, sequence: 1 },
          result_ref: "workflow-draft:" + q.aggregate_id,
        };
      },
    },
  });
  const user = userEvent.setup();
  render(
    <WorkflowDraftsSection
      projectId={project}
      transport={bus}
      createdDraft={{ id: nord, source: source("Nord"), nonce: 1 }}
      onNavigateRuns={() => {}}
    />,
  );
  const picker = await screen.findByRole("combobox", { name: "Ouvrir un brouillon enregistré" });
  bus.hold("GetWorkflowDraft");
  await user.clear(picker);
  await user.type(picker, "sud");
  await user.click(await screen.findByRole("option", { name: /Sud/i }));
  expect(bus.queries("GetWorkflowDraft")[0]?.request.payload).toEqual({ draft_id: sud });
  expect(sourceField()).toBeDisabled();
  const finish = async () => {
    await act(async () => {
      await bus.release("GetWorkflowDraft");
    });
  };
  return { bus, user, finish, records };
}
it.each(["avant le reçu", "après le reçu"])(
  "isole le changement de brouillon quand la lecture revient %s",
  async (order) => {
    const { bus, user, finish, records } = await prepare();
    bus.hold("SaveWorkflowDraft");
    const blocked = [title().disabled, proceed().hasAttribute("disabled")];
    await user.type(title(), " bis");
    await user.click(proceed());
    const release = async () => {
      await act(async () => {
        await bus.release("SaveWorkflowDraft");
      });
    };
    if (order === "avant le reçu") {
      await finish();
      await release();
    } else {
      await release();
      await finish();
    }
    const output = bus
      .commands("SaveWorkflowDraft")
      .map(({ request: q }) => ({
        id: q.aggregate_id,
        revision: q.expected_revision,
        title: (JSON.parse(String(q.payload.text)) as { name: string }).name,
      }));
    const revision = sourceField().labels?.[0]?.textContent?.match(/révision (\d+)/)?.[1];
    const back = screen.queryByRole("button", { name: "Revoir les étapes" });
    if (back) await user.click(back);
    expect(title()).toHaveValue("Sud");
    await user.type(title(), " confirmé");
    await user.click(proceed());
    const subsequent = bus.commands("SaveWorkflowDraft").at(-1)?.request;
    const next = {
      key: subsequent?.aggregate_id,
      rev: subsequent?.expected_revision,
      sent: (JSON.parse(String(subsequent?.payload.text)) as { name: string }).name,
      stored: (JSON.parse(records.get(sud)?.text ?? "{}") as { name: string }).name,
    };
    const got = {
      blocked,
      output,
      revision,
      next,
      north: (JSON.parse(records.get(nord)?.text ?? "{}") as { name?: string }).name,
      south: (JSON.parse(sourceField().value) as { name: string }).name,
    };
    expect(got, "aucune sauvegarde sur Nord pendant la lecture de Sud").toEqual({
      blocked: [true, true],
      output: [],
      revision: "5",
      next: { key: sud, rev: 5, sent: "Sud confirmé", stored: "Sud confirmé" },
      north: "Nord",
      south: "Sud confirmé",
    });
  },
);
it.each([false, true])(
  "rétablit les commandes après la réponse, lecture interrompue %s",
  async (failure) => {
    const { bus, user, finish, records } = await prepare(failure);
    await finish();
    const current = failure ? nord : sud;
    const name = failure ? "Nord" : "Sud";
    expect(title()).toHaveValue(name);
    expect(title()).toBeEnabled();
    expect(proceed()).toBeEnabled();
    await user.type(title(), " bis");
    await user.click(proceed());
    await waitFor(() => {
      expect(bus.commands("SaveWorkflowDraft")).toHaveLength(1);
    });
    expect(bus.commands("SaveWorkflowDraft")[0]?.request).toMatchObject({
      aggregate_id: current,
      expected_revision: failure ? 1 : 5,
    });
    expect(JSON.parse(records.get(current)?.text ?? "{}")).toMatchObject({ name: name + " bis" });
    expect(records.get(failure ? sud : nord)?.text).toBe(source(failure ? "Sud" : "Nord"));
  },
);
