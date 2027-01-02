// SPDX-License-Identifier: Apache-2.0
// Promotion d'une compétence par le pont applicatif et par le formulaire de l'atelier.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
import { SkillDraftEditor, clearStudioDraftHandoff } from "../spaces/SkillDraftEditor";
import * as catalog from "../ipc/enterpriseCatalog";
import {
  promoteSkillToAifm,
  SuiteBridgeConflictError,
  type PromoteSkillContractPayload,
} from "../ipc/suiteApi";
import { setActiveLocale } from "../i18n";
const draft = "24000000-0000-4000-8000-000000000001";
const project = "24000000-0000-4000-8000-000000000003";
const contract: PromoteSkillContractPayload = {
  source_app: "unleash",
  skill_slug: "skill.relecture",
  version: "0.1.0",
  manifest: { draft_id: draft, content: "## Bilan" },
};
const old = location.href;
const conflict = "Mise à jour concurrente";
const button = "skill-promote-aifm-btn",
  status = "skill-promote-aifm-status",
  body = "skill-draft-editor-input-item-l1071";
const click = async (key: string) => {
  const node = await screen.findByTestId(key);
  expect(node).toBeEnabled();
  await act(async () => {
    fireEvent.click(node);
    await Promise.resolve();
  });
};
beforeEach(() => {
  setActiveLocale("fr");
  history.replaceState(null, "", "/skills");
  vi.spyOn(catalog, "resolveAifmSkillsUrl").mockReturnValue(
    "https://aifm.example.invalid/catalogue",
  );
});
afterEach(() => {
  clearStudioDraftHandoff();
  history.replaceState(null, "", old);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it("FA01 · Le client de promotion conserve le statut 409 et le détail du conflit", async () => {
  const fetchImpl = vi.fn<typeof fetch>(() =>
    Promise.resolve(Response.json({ detail: conflict }, { status: 409 })),
  );
  const result = promoteSkillToAifm(contract, { fetchImpl });
  await expect(result).rejects.toBeInstanceOf(SuiteBridgeConflictError);
  await expect(result).rejects.toMatchObject({ status: 409, code: "Conflict", detail: conflict });
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(fetchImpl.mock.calls[0]?.[0]).toBe("/api/v1/command/PromoteSkillToAifm");
  expect(fetchImpl.mock.calls[0]?.[1]?.body).toBe(JSON.stringify(contract));
});
it.each([
  ["FA02", { message: " Autre version " }, "Autre version"],
  ["FA03", { detail: " ", message: "Conflit local" }, "Conflit local"],
  ["FA04", {}, "Conflict"],
] as const)(
  "%s · Un conflit sans détail utilise le premier message disponible",
  async (_c, data, reason) => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(Response.json(data, { status: 409 })),
    );
    await expect(promoteSkillToAifm(contract, { fetchImpl })).rejects.toMatchObject({
      status: 409,
      detail: reason,
    });
  },
);
async function mount(
  response: (item: PromoteSkillContractPayload) => Response | Promise<Response>,
) {
  const calls: PromoteSkillContractPayload[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (path, init) => {
    if (typeof path !== "string" || !path.endsWith("/PromoteSkillToAifm"))
      throw new Error("Appel inattendu");
    if (typeof init?.body !== "string") throw new Error("Charge sérialisée attendue");
    const value = JSON.parse(init.body) as PromoteSkillContractPayload;
    calls.push(value);
    return response(value);
  });
  vi.stubGlobal("fetch", fetchImpl);
  const bus = new FixtureTransport({
    queries: { SearchKnowledge: { result: { items: [], next_cursor: null }, request_id: draft } },
    commands: {
      CreateSkillDraft: (r) => ({
        receipt_id: project,
        command_id: r.command_id,
        aggregate_id: r.aggregate_id,
        accepted_at: "2027-01-02T03:04:05Z",
        new_revision: 1,
        operation_id: null,
        state: "completed",
        event_cursor: { stream_id: project, sequence: 1 },
        result_ref: null,
      }),
    },
  });
  render(
    <SkillDraftEditor
      transport={bus}
      draftId={draft}
      projectId={project}
      onChange={vi.fn()}
      onDirtyChange={vi.fn()}
      onResetNewDraft={vi.fn()}
      availableProjects={[{ id: project, name: "Atlas" }]}
    />,
  );
  await click("skill-draft-editor-disclosure-item-l956");
  fireEvent.change(screen.getByTestId(body), { target: { value: "## Bilan" } });
  await click("skill-draft-editor-btn-enregistrer-les-modification");
  await click(button);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject(contract);
  return calls;
}
it("FA05 · Le formulaire annonce la compétence confirmée pour la version publiée", async () => {
  await mount((value) => Response.json({ status: "promoted", contract: value }));
  expect(await screen.findByTestId(status)).toHaveTextContent("skill.relecture");
  expect(screen.getByTestId(button)).toBeEnabled();
});
it("FA06 · Un service indisponible laisse le contrat à finaliser sans annoncer la publication", async () => {
  await mount(() => Response.json({}, { status: 503 }));
  expect(await screen.findByTestId(status)).toHaveTextContent("Contrat prêt");
  expect(screen.getByTestId(status)).not.toHaveTextContent("transmise");
});
it("FA07 · Le clic de promotion doit distinguer le conflit d’une indisponibilité", async () => {
  await mount(() => Response.json({ detail: conflict }, { status: 409 }));
  const result = await screen.findByTestId(status);
  expect(screen.getByTestId(body)).toHaveValue("## Bilan");
  expect(screen.getByTestId(button)).toBeEnabled();
  expect(result, result.textContent).toHaveTextContent(/conflit|concurrente|409/i);
});
it("FA08 · La confirmation d’une autre compétence ne valide pas celle du formulaire", async () => {
  await mount((value) =>
    Response.json({ status: "promoted", contract: { ...value, skill_slug: "skill.factures" } }),
  );
  const result = await screen.findByTestId(status);
  expect(result, result.textContent).not.toHaveTextContent("transmise");
});
it("FA09 · Le retour relatif à la version précédente ne valide pas la nouvelle version", async () => {
  await mount((value) =>
    Response.json({ status: "promoted", contract: { ...value, version: "0.0.4" } }),
  );
  const result = await screen.findByTestId(status);
  expect(result, result.textContent).not.toHaveTextContent("transmise");
});
it("FA10 · Une réponse retardée ne doit pas certifier un texte modifié pendant la demande", async () => {
  let finish: (value: Response) => void = () => {
    throw new Error("Réponse non préparée");
  };
  const calls = await mount(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  expect(screen.getByTestId(button)).toBeDisabled();
  const field = screen.getByTestId(body);
  expect(field).toBeEnabled();
  fireEvent.change(field, { target: { value: "## Juin" } });
  await act(async () => {
    finish(Response.json({ status: "promoted", contract: calls[0] }));
    await Promise.resolve();
  });
  expect(field).toHaveValue("## Juin");
  const info = screen.queryByTestId(status)?.textContent ?? "";
  expect(info).not.toContain("transmise");
});
