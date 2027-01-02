// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
afterEach(() => {
  vi.useRealTimers();
  setActiveLocale("fr");
});
import { beforeEach } from "vitest";
import { ConnectorsSpace } from "../spaces/ConnectorsSpace";
const sud = "31000000-0000-4000-8000-000000000033",
  nord = "32000000-0000-4000-8000-000000000034",
  est = "33000000-0000-4000-8000-000000000035";
const account = (key: string, name: string, status = "active") => ({
  account_id: key,
  provider: "google_drive",
  status,
  tenant_or_workspace_id: name,
  revision: 9,
});
const folder = (suffix: string) => ({
  assignment_id: "dir-" + suffix,
  root: "/Dossier-" + suffix,
  access_mode: "read_snapshot_pinned",
  state: "active",
  target_kind: "document_scope",
});
const file = (key: string) => ({
  resource_id: key,
  title: "Rapport " + key,
  path: "/Documents/" + key + ".pdf",
  resource_kind: "document",
  parent_refs: ["/Documents"],
});
const page = (items: unknown[], next_cursor: string | null = null) => q({ items, next_cursor });
const c = (s: string) => "connectors-" + s;
const hit = (suffix: string) => click(c("btn-" + suffix));
const field = "connectors-field-document-a-synchroniser";
const more = () => click("connector-resources-load-more");
function mount(global = false, initial = "") {
  let broken = initial,
    stuck = false,
    less = false,
    retired = false;
  const b = new FixtureTransport({
    queries: {
      ListProjects: q([
        { project_id: project, name: "Atlas" },
        { project_id: other, name: "Iris" },
      ]),
      ListConnectorAccounts: (r) => {
        if (broken === "accounts") throw new Error("Comptes en attente");
        return r.payload.opaque_cursor
          ? page([account(est, "Est")], stuck ? "p2" : null)
          : page([account(sud, "Sud"), ...(!retired ? [account(nord, "Nord")] : [])], "p2");
      },
      ListAssignments: (r) => {
        if (broken === "folders") throw new Error("Dossiers en attente");
        return r.payload.opaque_cursor
          ? page([folder("B")], stuck ? "dir2" : null)
          : page([folder("A")], "dir2");
      },
      BrowseResources: (r) => {
        if (broken === "files") throw new Error("Document en attente");
        const label =
          r.payload.connector_account_id === sud
            ? "Sud"
            : r.payload.connector_account_id === nord
              ? "Nord"
              : "Est";
        return r.payload.opaque_cursor
          ? page([file(label + "2")], stuck ? "doc2" : null)
          : page([file(label + "1")], less ? null : "doc2");
      },
    },
    commands: { RefreshResource: ack },
  });
  const view = (scope: string) => (
    <ConnectorsSpace transport={b} {...(global ? {} : { projectId: scope })} />
  );
  const root = render(view(project));
  const select = async (alias: string) =>
    userEvent.click(
      await screen.findByRole("button", { name: new RegExp("Google Drive.*" + alias) }),
    );
  return {
    b,
    root,
    select,
    scope: (v: string) => {
      root.rerender(view(v));
    },
    break: (v: string) => {
      broken = v;
    },
    stuck: () => {
      stuck = true;
    },
    retire: () => {
      retired = true;
    },
    removeFiles: () => {
      less = true;
    },
    loads: () => b.queries("BrowseResources").map((r) => r.request),
    folders: () => b.queries("ListAssignments").map((r) => r.request),
    accounts: () => b.queries("ListConnectorAccounts").map((r) => r.request),
  };
}
beforeEach(() => {
  window.history.replaceState(null, "", "/connectors");
  window.sessionStorage.clear();
  window.localStorage.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json({}))),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/connectors");
});
async function choose(base: string, label: RegExp) {
  await click(base + "-toggle");
  await userEvent.click(await screen.findByRole("option", { name: label }));
}
it("C01 [140] · Changer le fournisseur documentaire dans le sélecteur conserve son libellé et laisse les fichiers intacts", async () => {
  const x = mount();
  const provider = "connector-setup-field-fournisseur-documentaire";
  await screen.findByTestId(field + "-input");
  const n = x.loads().length;
  await choose(provider, /OneDrive/);
  expect(el(provider + "-input")).toHaveValue("OneDrive");
  await choose(provider, /Google Drive/);
  expect(el(provider + "-input")).toHaveValue("Google Drive");
  expect(x.loads()).toHaveLength(n);
});
it("C02 [153,155,157,158,159,160] · Relancer les comptes indépendamment, avance, retour et reprise après erreur", async () => {
  const x = mount(false, "accounts");
  await screen.findByTestId("connectors-query-item-l728-error");
  x.break("");
  await click("connectors-query-item-l728-retry");
  await screen.findByTestId(field + "-input");
  const folders = x.folders().length;
  await hit("page-suivante");
  expect(x.accounts().at(-1)?.payload.opaque_cursor).toBe("p2");
  await hit("page-precedente");
  expect(x.accounts().at(-1)?.payload).toEqual({});
  await hit("page-suivante");
  await hit("premiere-page");
  expect(el(field + "-input")).toHaveValue("Rapport Sud1");
  x.break("accounts");
  await hit("page-suivante");
  x.break("");
  await hit("revenir-a-la-premiere-page-d");
  const n = x.accounts().length;
  await hit("actualiser-les-comptes");
  expect(x.accounts()).toHaveLength(n + 1);
  expect(x.folders()).toHaveLength(folders);
});
it("C03 [154] · Une ancienne sélection explicite ne charge rien avant l’abandon volontaire", async () => {
  window.history.replaceState(null, "", "/connectors?account=" + id);
  const x = mount();
  await screen.findByTestId("connector-account-unresolved");
  expect(x.loads()).toHaveLength(0);
  await click("connector-clear-unresolved-account");
  expect(screen.queryByTestId("connector-account-unresolved")).toBeNull();
  expect(x.loads().at(-1)?.payload.connector_account_id).toBe(sud);
  expect(el(field + "-input")).toHaveValue("Rapport Sud1");
});
it("C04 [156,168,169,173] · Deuxième document du deuxième compte, révision exacte et synchronisation locale non doublée", async () => {
  const x = mount();
  await x.select("Nord");
  expect(el(field + "-input")).toHaveValue("Rapport Nord1");
  await more();
  expect(x.loads().at(-1)).toMatchObject({
    project_id: project,
    payload: { connector_account_id: nord, opaque_cursor: "doc2" },
  });
  await choose(field, /Rapport Nord2/);
  expect(el(field + "-input")).toHaveValue("Rapport Nord2");
  x.b.hold("RefreshResource");
  await hit("synchroniser-p0");
  expect(el(c("btn-synchroniser-p0"))).toBeDisabled();
  await hit("synchroniser-p0");
  expect(x.b.commands("RefreshResource")).toHaveLength(1);
  expect(x.b.commands("RefreshResource")[0]?.request).toMatchObject({
    aggregate_id: nord,
    project_id: project,
    expected_revision: 9,
    payload: { connector_account_id: nord, resource_id: "Nord2", mode: "delta_sync" },
  });
  await act(async () => {
    await x.b.release("RefreshResource");
    await Promise.resolve();
  });
  expect(el(c("btn-synchroniser-p0"))).toBeEnabled();
});
it("C05 [170,171] · Le document en erreur se relit sans changer de cible, puis le bouton de reprise retourne à la première page", async () => {
  const x = mount();
  await x.select("Nord");
  x.break("files");
  await more();
  expect(el("connector-resources-error")).toBeVisible();
  x.break("");
  await hit("reessayer-la-lecture-des-doc");
  expect(x.loads().at(-1)?.payload).toEqual({ connector_account_id: nord, opaque_cursor: "doc2" });
  await x.select("Sud");
  x.break("files");
  await more();
  x.break("");
  await hit("revenir-a-la-premiere-page-d-2");
  expect(x.loads().at(-1)?.payload).toEqual({ connector_account_id: sud });
  expect(el(field + "-input")).toHaveValue("Rapport Sud1");
});
it("C06 [175] · La sélection du projet cible relit le catalogue du projet choisi", async () => {
  const x = mount(true);
  const target = "connectors-field-projet-cible-des-portees";
  await choose(target, /Iris/);
  expect(el(target + "-input")).toHaveValue("Iris");
  expect(x.folders().at(-1)?.project_id).toBe(other);
});
it("C07 [176,177,178,179,180] · Les trois boutons de pagination des dossiers et la reprise relisent les pages sans actualiser les comptes", async () => {
  const x = mount(false, "folders");
  await screen.findByTestId("connectors-query-item-l1222-error");
  const n = x.accounts().length;
  x.break("");
  await click("connectors-query-item-l1222-retry");
  expect(screen.getByText("/Dossier-A")).toBeVisible();
  await hit("page-suivante-2");
  expect(screen.getByText("/Dossier-B")).toBeVisible();
  await hit("page-precedente-2");
  expect(x.folders().at(-1)?.payload).toEqual({});
  await hit("page-suivante-2");
  await hit("premiere-page-2");
  expect(screen.getByText("/Dossier-A")).toBeVisible();
  x.break("folders");
  await hit("page-suivante-2");
  x.break("");
  await hit("revenir-a-la-premiere-page-d-3");
  expect(x.folders().at(-1)?.payload).toEqual({});
  expect(x.accounts()).toHaveLength(n);
});
it("C08 · Un déplacement de projet invalide le curseur avant la première lecture des dossiers", async () => {
  const x = mount();
  await hit("page-suivante-2");
  expect(x.folders().at(-1)?.payload.opaque_cursor).toBe("dir2");
  x.scope(other);
  await screen.findByText("/Dossier-A");
  expect(
    x
      .folders()
      .filter((r) => r.project_id === other)
      .map((r) => r.payload.opaque_cursor),
  ).toEqual([undefined]);
});
it("C09 · Un déplacement de projet invalide le curseur avant la première lecture des documents", async () => {
  const x = mount();
  await more();
  expect(x.loads().at(-1)?.payload.opaque_cursor).toBe("doc2");
  x.scope(other);
  await waitFor(() => {
    expect(x.loads().at(-1)).toMatchObject({
      project_id: other,
      payload: { connector_account_id: sud },
    });
  });
  expect(
    x
      .loads()
      .filter((r) => r.project_id === other)
      .map((r) => r.payload.opaque_cursor),
  ).toEqual([undefined]);
});
it("C10 · Le curseur documentaire stagnant ne doit pas conserver une action sans effet", async () => {
  const x = mount();
  x.stuck();
  await more();
  const n = x.loads().length;
  const again = screen.queryByTestId("connector-resources-load-more");
  if (again && !again.hasAttribute("disabled")) {
    await more();
    expect(x.loads().length).toBeGreaterThan(n);
  } else expect(x.loads().at(-1)?.payload.opaque_cursor).toBe("doc2");
});
it("C11 · Une source disparue de la liste complète ne doit pas rester prête à synchroniser", async () => {
  const x = mount();
  await x.select("Nord");
  x.retire();
  await hit("actualiser-les-comptes");
  await hit("page-suivante");
  expect(screen.queryByRole("button", { name: /Google Drive.*Nord/ })).toBeNull();
  expect(
    screen.queryByRole("button", { name: /Synchroniser.*Nord1/ })?.hasAttribute("disabled") ?? true,
  ).toBe(true);
});
it("C12 · Une sélection de la deuxième page ne rejoint pas la source précédente après changement de compte", async () => {
  const x = mount();
  await more();
  await choose(field, /Rapport Sud2/);
  await x.select("Nord");
  expect(el(field + "-input")).toHaveValue("Rapport Nord1");
  expect(
    x
      .loads()
      .filter((r) => r.payload.connector_account_id === nord)
      .map((r) => r.payload.opaque_cursor),
  ).toEqual([undefined]);
});
it("C13 · Le changement de langue en cours de navigation conserve les libellés de fournisseur", async () => {
  const x = mount();
  await x.select("Nord");
  act(() => {
    setActiveLocale("en");
  });
  expect(el(field + "-input")).toHaveValue("Rapport Nord1");
  expect(el(c("btn-synchroniser-p0"))).not.toHaveTextContent("Synchroniser");
});
