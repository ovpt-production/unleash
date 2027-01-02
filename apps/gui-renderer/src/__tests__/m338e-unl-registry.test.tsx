// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { RegistryPreview } from "../spaces/RegistryPreview";
import { FixtureTransport } from "../test/fixtureTransport";
import { I18nProvider } from "../i18n";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
const id = (n: number) => "78000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1),
  version = id(2),
  exportId = id(3),
  other = id(4),
  hash = "sha256:" + "a".repeat(64);
const q = (result: unknown) => ({ result, request_id: id(6) });
const load = "registry-preview-btn-charger-l-apercu",
  retry = "registry-preview-btn-relire-cet-export";
const click = async (name: string) => {
  fireEvent.click(await screen.findByTestId(name));
};
type Flags = {
  failFirst?: boolean;
  chunks?: boolean;
  inline?: boolean;
  wrongVersion?: boolean;
  foreignCommand?: boolean;
  wrongBlock?: boolean;
  rejected?: boolean;
  otherArtifact?: boolean;
  role?: boolean;
};
function registry(flags: Flags = {}) {
  const entry = flags.role ? "role" : "skill",
    asset = entry + ".gestion";
  const file = {
    title: "Écriture de juin",
    instructions_markdown: "Vérifier le montant associé à la pièce.",
    contract: {},
    dependencies: [],
    permissions: [],
    metadata: { note: flags.chunks ? "é".repeat(150000) : "" },
  };
  const target = { kind: entry + "_version", id: version, digest: hash };
  const bundle = {
    schema_version: 1,
    kind: "bundle_export",
    export_id: exportId,
    secrets_redacted: true,
    target_ref: target,
    artifact: {
      kind: entry,
      registry_version_id: entry + ":global:global:" + asset + "@3",
      entry_id: asset,
      scope_kind: "global",
      scope_owner_key: "global",
      version: 3,
      content_hash: hash,
      document: file,
    },
  };
  const data = Buffer.from(JSON.stringify(bundle), "utf8");
  const digest = "sha256:" + createHash("sha256").update(data).digest("hex");
  const ref = "export:" + exportId + ":" + digest;
  const result = {
    version_id: flags.wrongVersion ? other : version,
    id: asset,
    entry_kind: entry,
    version: 3,
    scope_kind: "global",
    namespace: "global",
    status: "published",
    content_hash: hash,
    ...(flags.inline ? { document: file } : {}),
  };
  let reads = 0;
  const t = new FixtureTransport({
    queries: {
      GetSkillVersion: q(result),
      GetRoleVersion: q(result),
      ReadArtifact: (r) => {
        if (++reads === 1 && flags.failFirst) throw new Error("Export non disponible");
        const offset = Number(r.payload.offset_bytes),
          end = Math.min(offset + Number(r.payload.limit_bytes), data.length);
        return q({
          project_id: null,
          artifact_ref: {
            kind: "artifact_export",
            export_id: flags.otherArtifact ? other : exportId,
            digest,
            media_type: "application/json",
            size_bytes: data.length,
          },
          offset_bytes: flags.wrongBlock ? offset + 1 : offset,
          data_base64: data.subarray(offset, end).toString("base64"),
          next_offset_bytes: end < data.length ? end : null,
        });
      },
    },
    commands: {
      ExportBundle: (c: GuiCommandInput): CommandReceipt => ({
        command_id: flags.foreignCommand ? other : c.command_id,
        receipt_id: id(7),
        state: flags.rejected ? "rejected" : "completed",
        aggregate_id: exportId,
        event_cursor: { stream_id: id(8), sequence: 9 },
        accepted_at: "2027-01-01T10:00:00Z",
        new_revision: 1,
        operation_id: null,
        result_ref: ref,
      }),
    },
  });
  const panel = (selection: string) => (
    <RegistryPreview
      transport={t}
      projectId={project}
      kind={entry}
      aggregateId={selection}
      draft={false}
    />
  );
  const view = render(panel(version));
  return {
    t,
    ref,
    target,
    change: () => {
      view.rerender(panel(other));
    },
  };
}
for (const [code, role] of [
  ["RG01", false],
  ["RG02", true],
] as const) {
  it(
    code +
      " · Une lecture différée de " +
      (role ? "rôle" : "compétence") +
      " reprend le même export, sans le recréer",
    async () => {
      const flow = registry({ role, failFirst: true });
      await click(load);
      await click(retry);
      await screen.findByText("Écriture de juin");
      expect(screen.getByText("Vérifier le montant associé à la pièce.")).toBeInTheDocument();
      expect(flow.t.commands("ExportBundle")).toHaveLength(1);
      expect(flow.t.commands("ExportBundle")[0]?.request).toMatchObject({
        project_id: project,
        payload: { target_ref: flow.target, include_dependencies: false, format: "json" },
      });
      expect(flow.t.queries("ReadArtifact").map((r) => r.request.payload.artifact_ref)).toEqual([
        flow.ref,
        flow.ref,
      ]);
      expect(screen.queryByTestId(retry)).toBeNull();
    },
  );
}
it("RG03 · Un fichier UTF-8 de plus de 256 Kio est réassemblé dans l’ordre au premier dépliage", async () => {
  const { t } = registry({ chunks: true });
  await click(load);
  await screen.findByText("Écriture de juin");
  expect(t.queries("ReadArtifact").map((r) => r.request.payload.offset_bytes)).toEqual([
    0,
    256 * 1024,
  ]);
  expect(t.commands("ExportBundle")).toHaveLength(1);
});
it("RG04 · Un document déjà présent dans la réponse de version n’ouvre pas d’export auxiliaire", async () => {
  const { t } = registry({ inline: true });
  await screen.findByText("Écriture de juin");
  expect(screen.queryByTestId(load)).toBeNull();
  expect(t.commands("ExportBundle")).toHaveLength(0);
  expect(t.queries("ReadArtifact")).toHaveLength(0);
});
for (const [code, label, flags] of [
  ["RG05", "bloc non contigu", { wrongBlock: true }],
  ["RG06", "fichier étranger", { otherArtifact: true }],
] as const) {
  it(
    code +
      " · Une réponse de lecture avec " +
      label +
      " reste en reprise et n’affiche pas le texte",
    async () => {
      const { t } = registry(flags);
      await click(load);
      await screen.findByTestId(retry);
      expect(screen.queryByText("Écriture de juin")).toBeNull();
      expect(t.commands("ExportBundle")).toHaveLength(1);
    },
  );
}
for (const [code, label, flags] of [
  ["RG07", "commande étrangère", { foreignCommand: true }],
  ["RG08", "publication refusée", { rejected: true }],
] as const) {
  it(code + " · Aucun chargement de document sur " + label, async () => {
    const { t } = registry(flags);
    await click(load);
    await waitFor(() => {
      expect(t.commands("ExportBundle")).toHaveLength(1);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(t.queries("ReadArtifact")).toHaveLength(0);
    expect(screen.queryByText("Écriture de juin")).toBeNull();
  });
}
it("RG09 · Une version de catalogue étrangère est signalée avant de créer un export", async () => {
  const { t } = registry({ wrongVersion: true });
  await screen.findByTestId("registry-preview-alert-la-version-relue-ne-correspo");
  expect(screen.queryByTestId(load)).toBeNull();
  expect(t.commands("ExportBundle")).toHaveLength(0);
});
it("RG10 · Une consultation terminée après un changement de cible n’injecte pas le document précédent", async () => {
  const { t, change } = registry();
  t.hold("ReadArtifact");
  await click(load);
  await waitFor(() => {
    expect(t.queries("ReadArtifact")).toHaveLength(1);
  });
  change();
  await act(() => t.release("ReadArtifact"));
  expect(screen.queryByText("Écriture de juin")).toBeNull();
  expect(t.queries("GetSkillVersion").at(-1)?.request.payload.registry_version_id).toBe(other);
});
it("RG11 · Un brouillon de rôle avec définition intégrée affiche ses responsabilités et ses références", async () => {
  const t = new FixtureTransport({
    queries: {
      GetRoleDraft: q({
        draft_id: version,
        content: JSON.stringify({
          name: "Réviseur",
          schema_version: "unleash.role.v1",
          responsibilities: ["Relire la synthèse"],
          contracts: [{ id: "cadre-juillet" }],
          objective: "Concilier les montants",
        }),
      }),
    },
  });
  render(
    <RegistryPreview transport={t} projectId={project} kind="role" aggregateId={version} draft />,
  );
  await screen.findByText("Relire la synthèse");
  expect(screen.getByText("Concilier les montants")).toBeInTheDocument();
  expect(t.queries("GetRoleDraft")[0]?.request.payload.draft_id).toBe(version);
  expect(t.commands("ExportBundle")).toHaveLength(0);
});
it("RG12 · L’aperçu d’un document en anglais traduit les légendes de publication et de consignes", async () => {
  const t = new FixtureTransport({
    queries: {
      GetSkillVersion: q({
        version_id: version,
        entry_kind: "skill",
        version: 4,
        status: "published",
        document: { title: "April report", instructions_markdown: "Check the values." },
      }),
    },
  });
  const h = render(
    <I18nProvider initialLocale="en">
      <RegistryPreview
        transport={t}
        projectId={project}
        kind="skill"
        aggregateId={version}
        draft={false}
      />
    </I18nProvider>,
  );
  await screen.findByText("Check the values.");
  expect(h.container.textContent).not.toContain("Consignes");
});
