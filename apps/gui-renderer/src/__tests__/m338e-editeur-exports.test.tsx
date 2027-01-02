// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { PublishedWorkflowGraph } from "../components/workflows/PublishedWorkflowGraph";
import { WorkflowRoleContract } from "../components/workflows/WorkflowRoleContract";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Élément attendu dans le scénario de test.");
  return value;
}

const id = (n: number) => "74000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  V = id(2),
  R = id(3),
  S = id(4),
  digest = "sha256:" + "e".repeat(64);
const q = (result: unknown) => ({ result, request_id: id(7), watermark: null });
const receipt = (
  x: GuiCommandInput,
  result_ref: string | null,
  aggregate_id = x.aggregate_id,
): CommandReceipt => ({
  aggregate_id,
  command_id: x.command_id,
  receipt_id: id(9),
  state: "completed",
  accepted_at: "2026-07-14T08:00:00Z",
  new_revision: 1,
  result_ref,
  operation_id: null,
  event_cursor: { stream_id: id(5), sequence: 18 },
});
const pg = (s: string) => "published-workflow-graph-btn-" + s;
const cr = (s: string) => "workflow-role-contract-btn-" + s;
const again = "relire-l-export";
const click = async (key: string) => fireEvent.click(await screen.findByTestId(key));
const start = () => click(pg("creer-un-export-local-et-aff"));
const verify = () => click(pg("verifier-le-recu-existant"));
const exportRole = () => click(cr("item-l169"));
const visibleNode = () => screen.findByRole("button", { name: /Factures · Étape agent/ });
const fail = (code = "ResourceBusy"): never => {
  throw Object.assign(new Error("Relecture interrompue"), { code });
};
const version = {
  workflow_version_id: V,
  visibility: "published",
  content_hash: digest,
  validation_report_id: null,
};
const workflow = {
  workflow_id: "wf.factures",
  version: 2,
  body: { kind: "task", task_type: "execute_skill", id: "factures" },
};
const role = {
  entry_kind: "role",
  id: "role.lecture",
  version: 1,
  scope_kind: "project",
  namespace: A,
  version_id: R,
  content_hash: digest,
};
const skill = { ...role, entry_kind: "skill", id: "skill.bilan", version: 2, version_id: S };
const rd = {
  schema_version: "unleash.role.v1",
  id: role.id,
  version: 1,
  entry_skill: { id: skill.id, version: 2, scope: { kind: "project", owner_id: A } },
};
const sd = {
  schema_version: "unleash.skill.v2",
  skill_id: skill.id,
  version: 2,
  input_schema: { properties: { mois: { type: "number" } }, required: ["mois"] },
  output_schema: { properties: { bilan: { type: "string" } } },
};
async function bundle(kind: "role" | "skill" | "workflow_version", document: unknown) {
  const flow = kind === "workflow_version",
    item = kind === "role" ? role : skill;
  const exportId = id(flow ? 11 : kind === "role" ? 12 : 13);
  const target = { kind: flow ? kind : kind + "_version", id: flow ? V : item.version_id, digest };
  const artifact = flow
    ? { workflow_version_id: V }
    : { registry_version_id: kind + ":project:" + A + ":" + item.id + "@" + String(item.version) };
  const raw = JSON.stringify({
    schema_version: 1,
    kind: "bundle_export",
    export_id: exportId,
    secrets_redacted: true,
    target_ref: target,
    artifact: { ...artifact, kind, content_hash: digest, document },
  });
  const bytes = new TextEncoder().encode(raw);
  const sum =
    "sha256:" +
    Array.from(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes)), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
  const ref = "export:" + exportId + ":" + sum;
  const block = {
    project_id: A,
    artifact_ref: {
      kind: "artifact_export",
      export_id: exportId,
      digest: sum,
      media_type: "application/json",
      size_bytes: bytes.length,
    },
    offset_bytes: 0,
    next_offset_bytes: null,
    data_base64: btoa(String.fromCharCode(...bytes)),
  };
  return { ref, block, target, reply: (r: GuiCommandInput) => receipt(r, ref, exportId) };
}
function mount(fixture: FixtureConfig = {}, forRole = false) {
  const bus = new FixtureTransport({
    queries: {
      GetWorkflowVersion: q(version),
      GetRoleVersion: q(role),
      SearchSkills: q({ items: [skill] }),
      GetSkillVersion: q(skill),
      ...fixture.queries,
    },
    commands: { ...fixture.commands },
  });
  render(
    forRole ? (
      <WorkflowRoleContract transport={bus} projectId={A} id={role.id} version={1} />
    ) : (
      <PublishedWorkflowGraph transport={bus} projectId={A} versionId={V} />
    ),
  );
  return bus;
}
it.each(["interruption", "page vide", "décalage", "lecture tronquée"])(
  "EX01 [87 88] après %s, relire la référence exacte sans recréer un export",
  async (cause) => {
    const b = await bundle("workflow_version", workflow);
    let n = 0;
    const t = mount({
      queries: {
        ReadArtifact: () =>
          ++n === 1
            ? cause === "interruption"
              ? fail()
              : q({
                  ...b.block,
                  ...(cause === "page vide"
                    ? { data_base64: "" }
                    : cause === "décalage"
                      ? { offset_bytes: 1 }
                      : { next_offset_bytes: 54 }),
                })
            : q(b.block),
      },
      commands: { ExportBundle: b.reply },
    });
    await start();
    await click(pg(again));
    expect(await visibleNode()).toBeVisible();
    expect(t.commands("ExportBundle")).toHaveLength(1);
    expect(present(t.commands("ExportBundle")[0]).request).toMatchObject({
      project_id: A,
      payload: { target_ref: b.target, format: "json", include_dependencies: false },
    });
    expect(t.queries("ReadArtifact").map((x) => x.request.payload.artifact_ref)).toEqual([
      b.ref,
      b.ref,
    ]);
  },
);
it("EX02 [89] le reçu complété reconstitue la vue après une erreur de relecture, sans export supplémentaire", async () => {
  const b = await bundle("workflow_version", workflow);
  let call!: GuiCommandInput,
    n = 0;
  const t = mount({
    queries: {
      ReadArtifact: q(b.block),
      GetCommandReceipt: () => (++n === 1 ? fail() : q({ receipt: b.reply(call) })),
    },
    commands: {
      ExportBundle: (r) => {
        call = r;
        return receipt(r, null);
      },
    },
  });
  await start();
  await verify();
  await waitFor(() => {
    expect(screen.getByTestId(pg("verifier-le-recu-existant"))).toBeEnabled();
  });
  expect(t.queries("ReadArtifact")).toHaveLength(0);
  expect(screen.queryByTestId(pg("demander-un-nouvel-export"))).toBeNull();
  await verify();
  expect(await visibleNode()).toBeVisible();
  expect(t.queries("GetCommandReceipt").map((x) => x.request.payload.command_id)).toEqual([
    call.command_id,
    call.command_id,
  ]);
  expect(t.commands("ExportBundle")).toHaveLength(1);
});
it("EX03 [89 90] nouveau reçu de la même version uniquement après échec de la relecture du premier", async () => {
  const b = await bundle("workflow_version", workflow);
  let n = 0;
  const t = mount({
    queries: {
      ReadArtifact: q(b.block),
      GetCommandReceipt: q({ receipt: { state: "completed", result_ref: null } }),
    },
    commands: { ExportBundle: (r) => (++n === 1 ? receipt(r, null) : b.reply(r)) },
  });
  await start();
  await verify();
  await click(pg("demander-un-nouvel-export"));
  expect(await visibleNode()).toBeVisible();
  expect(t.commands("ExportBundle").map((x) => x.request.payload.target_ref)).toEqual([
    b.target,
    b.target,
  ]);
  expect(new Set(t.commands("ExportBundle").map((x) => x.request.command_id)).size).toBe(2);
  expect(t.queries("ReadArtifact")).toHaveLength(1);
});
it.each(["GetWorkflowVersion", "GetWorkflowValidation", "GetWorkflowDraft"] as const)(
  "EX04 [91] une interruption de %s ne requiert aucun export",
  async (op) => {
    let n = 0;
    const validation_report_id = id(6),
      draft_id = id(7);
    const data = {
      GetWorkflowVersion: { ...version, validation_report_id },
      GetWorkflowValidation: {
        project_id: A,
        validation_report_id,
        draft_id,
        draft_revision: 1,
        draft_digest: digest,
        status: "valid",
        normalized_digest: digest,
      },
      GetWorkflowDraft: {
        project_id: A,
        draft_id,
        revision: 1,
        text_hash: digest,
        text: JSON.stringify(workflow),
      },
    };
    const t = mount({
      queries: {
        GetWorkflowVersion: q(data.GetWorkflowVersion),
        GetWorkflowValidation: q(data.GetWorkflowValidation),
        GetWorkflowDraft: q(data.GetWorkflowDraft),
        [op]: () => (++n === 1 ? fail() : q(data[op])),
      },
    });
    await click(pg("retry"));
    expect(await visibleNode()).toBeVisible();
    expect(t.queries(op).map((r) => r.request.payload)).toEqual([
      present(t.queries(op)[0]).request.payload,
      present(t.queries(op)[0]).request.payload,
    ]);
    expect(t.commands("ExportBundle")).toHaveLength(0);
  },
);
it.each(["NotFound", "ResourceBusy"])(
  "EX05 [167 168] après %s, relire le rôle dans le même projet avant export",
  async (code) => {
    let n = 0;
    const t = mount(
      { queries: { GetRoleVersion: () => (++n === 1 ? fail(code) : q(role)) } },
      true,
    );
    await click(cr(code === "NotFound" ? "relire-le-role" : "retry-2"));
    expect(await screen.findByTestId(cr("item-l169"))).toBeEnabled();
    expect(t.queries("GetRoleVersion")).toHaveLength(2);
    expect(t.queries("GetRoleVersion")[1]?.request).toEqual(
      present(t.queries("GetRoleVersion")[0]).request,
    );
    expect(t.commands("ExportBundle")).toHaveLength(0);
  },
);
it("EX06 [163 164 165 166] le document du rôle, sa 11e page de recherche et le document associé sont relus sans mauvais export", async () => {
  const r = await bundle("role", rd),
    s = await bundle("skill", { instructions_markdown: JSON.stringify(sd) });
  let target = r,
    read = 0,
    search = 0;
  const t = mount(
    {
      queries: {
        ReadArtifact: () => (++read === 1 ? fail() : q(target.block)),
        SearchSkills: () =>
          ++search === 1
            ? fail()
            : search <= 11
              ? q({ items: [], next_cursor: "liste-" + String(search - 1) })
              : q({ items: [skill] }),
      },
      commands: {
        ExportBundle: (x) => {
          target = (x.payload.target_ref as { id: string }).id === R ? r : s;
          return target.reply(x);
        },
      },
    },
    true,
  );
  await exportRole();
  await click(cr(again));
  await click(cr("retry"));
  await screen.findByTestId(cr("poursuivre-la-recherche"));
  expect(t.queries("SearchSkills")).toHaveLength(11);
  await click(cr("poursuivre-la-recherche"));
  await exportRole();
  expect(await screen.findByText(/mois/)).toBeVisible();
  expect(screen.getByText(/bilan/, { selector: "li *" })).toBeVisible();
  expect(t.commands("ExportBundle").map((x) => x.request.payload.target_ref)).toEqual([
    r.target,
    s.target,
  ]);
  expect(t.queries("ReadArtifact").map((x) => x.request.payload.artifact_ref)).toEqual([
    r.ref,
    r.ref,
    s.ref,
  ]);
  expect(t.queries("SearchSkills").map((x) => x.request.payload.opaque_cursor)).toEqual([
    undefined,
    undefined,
    ...Array.from({ length: 10 }, (_, i) => "liste-" + String(i + 1)),
  ]);
  expect(present(t.queries("GetSkillVersion")[0]).request.payload.registry_version_id).toBe(S);
});
it("EX07 [165] en cas de panne de la lecture de version, réessaie sans exporter de nouveau le rôle", async () => {
  const r = await bundle("role", rd);
  let read = 0;
  const t = mount(
    {
      queries: {
        ReadArtifact: q(r.block),
        GetSkillVersion: () => (++read === 1 ? fail() : q(skill)),
      },
      commands: { ExportBundle: r.reply },
    },
    true,
  );
  await exportRole();
  await click(cr("retry"));
  expect(await screen.findByTestId(cr("item-l169"))).toBeEnabled();
  expect(t.queries("GetSkillVersion").map((x) => x.request.payload.registry_version_id)).toEqual([
    S,
    S,
  ]);
  expect(t.commands("ExportBundle")).toHaveLength(1);
});
it("EX08 [166] un curseur identique deux fois de suite doit sortir de l’indicateur de recherche automatique", async () => {
  const r = await bundle("role", rd);
  const t = mount(
    {
      queries: {
        ReadArtifact: q(r.block),
        SearchSkills: q({ items: [], next_cursor: "meme-curseur" }),
      },
      commands: { ExportBundle: r.reply },
    },
    true,
  );
  await exportRole();
  await waitFor(() => {
    expect(t.queries("SearchSkills")).toHaveLength(2);
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(t.queries("SearchSkills").map((x) => x.request.payload.opaque_cursor)).toEqual([
    undefined,
    "meme-curseur",
  ]);
  expect(
    screen.queryByTestId("workflow-role-contract-alert-recherche-de-la-competence"),
  ).toBeNull();
});

it("EX09 [89 90] le reçu direct non imbriqué rétablit l’export après relecture", async () => {
  const b = await bundle("workflow_version", workflow);
  let first!: GuiCommandInput;
  const bus = mount({
    queries: { GetCommandReceipt: () => q(b.reply(first)), ReadArtifact: q(b.block) },
    commands: {
      ExportBundle: (r) => {
        first = r;
        return receipt(r, null);
      },
    },
  });
  await start();
  await verify();
  expect(await visibleNode()).toBeVisible();
  expect(bus.commands("ExportBundle")).toHaveLength(1);
});
it("EX10 [89] une relecture vide rend la nouvelle demande disponible, sans déclenchement implicite", async () => {
  const bus = mount({
    queries: { GetCommandReceipt: q(null) },
    commands: { ExportBundle: (r) => receipt(r, null) },
  });
  await start();
  await verify();
  expect(await screen.findByTestId(pg("demander-un-nouvel-export"))).toBeEnabled();
  expect(bus.commands("ExportBundle")).toHaveLength(1);
  expect(bus.queries("ReadArtifact")).toHaveLength(0);
});
it("EX11 [87 88] une version sans corps de workflow ne peut pas faire apparaître un graphe vide comme valide", async () => {
  const b = await bundle("workflow_version", { workflow_id: "wf.orphelin", version: 1 });
  const bus = mount({ queries: { ReadArtifact: q(b.block) }, commands: { ExportBundle: b.reply } });
  await start();
  await click(pg(again));
  await waitFor(() => {
    expect(bus.queries("ReadArtifact")).toHaveLength(2);
  });
  expect(screen.queryByTestId("workflow-graph-btn-node-label-workflow-node-kin")).toBeNull();
});
it("EX12 [163 164] une lecture incohérente du rôle est distinguée de la panne, sa relecture reste sur la même référence", async () => {
  const r = await bundle("role", rd);
  let read = 0;
  const bus = mount(
    {
      queries: {
        ReadArtifact: () => (++read === 1 ? q({ ...r.block, offset_bytes: 2 }) : q(r.block)),
        SearchSkills: q({ items: [] }),
      },
      commands: { ExportBundle: r.reply },
    },
    true,
  );
  await exportRole();
  expect(await screen.findByTestId("workflow-role-contract-alert-item-l189")).toHaveTextContent(
    /non conforme/i,
  );
  await click(cr(again));
  expect(await screen.findByText(/compétence exacte est indisponible/)).toBeVisible();
  expect(bus.queries("ReadArtifact").map((x) => x.request.payload.artifact_ref)).toEqual([
    r.ref,
    r.ref,
  ]);
});
it.each([
  { ...rd, entry_skill: null },
  { ...rd, entry_skill: {} },
  { instructions_markdown: "{}" },
])(
  "EX13 [163] un contrat sans entrée exploitable (%j) n’enclenche pas de recherche",
  async (doc) => {
    const r = await bundle("role", doc);
    const bus = mount(
      { queries: { ReadArtifact: q(r.block) }, commands: { ExportBundle: r.reply } },
      true,
    );
    await exportRole();
    expect(await screen.findByText(/Aucune compétence d’entrée exploitable/)).toBeVisible();
    expect(bus.queries("SearchSkills")).toHaveLength(0);
  },
);
it.each([{}, null, { properties: { emplacement: null, option: { type: "durée" } } }])(
  "EX14 [163] l’entrée de compétence avec schéma %j reste distincte d’une sortie absente",
  async (input) => {
    const r = await bundle("role", rd),
      s = await bundle("skill", { ...sd, input_schema: input, output_schema: {} });
    let count = 0;
    mount(
      {
        queries: { ReadArtifact: () => q(++count === 1 ? r.block : s.block) },
        commands: { ExportBundle: (x) => (count === 0 ? r : s).reply(x) },
      },
      true,
    );
    await exportRole();
    fireEvent.click(
      await screen.findByRole("button", { name: "Exporter et afficher les entrées et sorties" }),
    );
    await waitFor(() => {
      expect(screen.getAllByText(/Aucun champ nommé déclaré/).length).toBe(
        input && !("properties" in input) ? 2 : 1,
      );
    });
    if (input && "properties" in input) {
      expect(screen.getByText("emplacement")).toBeVisible();
      expect(screen.getByText("option").closest("li")).toHaveTextContent("durée");
    }
  },
);
it("EX15 [163] le registre global demande la compétence par version exacte dans le groupe global", async () => {
  const r = await bundle("role", {
    ...rd,
    entry_skill: { ...rd.entry_skill, scope: { kind: "global" } },
  });
  const bus = mount(
    {
      queries: { ReadArtifact: q(r.block), SearchSkills: q({ items: [skill] }) },
      commands: { ExportBundle: r.reply },
    },
    true,
  );
  await exportRole();
  await screen.findByText(/compétence exacte est indisponible/);
  expect(present(bus.queries("SearchSkills")[0]).request.payload).toMatchObject({
    query: skill.id,
    scope_kind: "global",
  });
  expect(bus.queries("GetSkillVersion")).toHaveLength(0);
});
it("EX16 [163] un document de compétence d’une autre version ne doit pas montrer les champs de cette version", async () => {
  const r = await bundle("role", rd),
    s = await bundle("skill", { ...sd, version: 17 });
  let count = 0;
  mount(
    {
      queries: { ReadArtifact: () => q(++count === 1 ? r.block : s.block) },
      commands: { ExportBundle: (x) => (count === 0 ? r : s).reply(x) },
    },
    true,
  );
  await exportRole();
  fireEvent.click(
    await screen.findByRole("button", { name: "Exporter et afficher les entrées et sorties" }),
  );
  expect(await screen.findByText(/Schémas indisponibles pour cette compétence/)).toBeVisible();
  expect(screen.queryByText("mois")).toBeNull();
});
it.each(["role", "workflow_version"] as const)(
  "EX17 [87 163] naviguer ailleurs pendant la lecture de %s ne rattache pas le résultat à la nouvelle cible",
  async (kind) => {
    const roleView = kind === "role";
    const b = await bundle(kind, roleView ? rd : workflow);
    let done!: () => void;
    const t = new FixtureTransport({
      queries: {
        GetRoleVersion: q(role),
        GetWorkflowVersion: q(version),
        ReadArtifact: () =>
          new Promise((resolve) => {
            done = () => {
              resolve(q(b.block));
            };
          }),
      },
      commands: { ExportBundle: b.reply },
    });
    const page = render(
      roleView ? (
        <WorkflowRoleContract transport={t} projectId={A} id={role.id} version={1} />
      ) : (
        <PublishedWorkflowGraph transport={t} projectId={A} versionId={V} />
      ),
    );
    if (roleView) await exportRole();
    else await start();
    await waitFor(() => {
      expect(done).toBeDefined();
    });
    page.rerender(<main>Autre vue</main>);
    await act(async () => {
      await Promise.resolve();
      done();
    });
    expect(screen.getByRole("main")).toHaveTextContent("Autre vue");
    expect(t.queries("SearchSkills")).toHaveLength(0);
    expect(t.commands("ExportBundle")).toHaveLength(1);
  },
);
