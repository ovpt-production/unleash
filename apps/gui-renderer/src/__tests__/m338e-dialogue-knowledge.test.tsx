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
import { KnowledgeSpace } from "../spaces/KnowledgeSpace";
import { ProjectContext } from "../ipc/projectContext";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import { ChatSpace } from "../spaces/ChatSpace";
import { parseUnleashRoute } from "../ipc/router";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
beforeEach(() => {
  window.history.replaceState(null, "", "/knowledge");
  window.sessionStorage.clear();
  window.localStorage.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json({ models: [], skills: [] }))),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/knowledge");
});
const k = (s: string) => "knowledge-" + s;
const hit = (s: string) => click(k("btn-" + s));
const source = "Analyse Québec";
const entry = (token: string) => ({
  entry_id: "doc-" + token,
  title: source + " " + token,
  kind: "document",
  freshness: "fresh",
  source_kind: "document",
  source_ref: "aifm_doc:source-" + token,
  aifm_doc_id: "source-" + token,
});
const account = (acc: string, alias: string) => ({
  account_id: acc,
  provider: "google_drive",
  status: "active",
  tenant_or_workspace_id: alias,
});
const projectPage = (cursor: unknown, repeat: boolean) =>
  cursor === "p2" && repeat ? "p2" : cursor === "p2" ? "p3" : cursor === undefined ? "p2" : null;
function fixture(repo = false) {
  let offline = false,
    unavailable = false,
    docsBroken = false,
    repeat = false,
    gitBroken = false;
  const b = new FixtureTransport({
    queries: {
      ListProjects: q([
        {
          project_id: project,
          name: "Atlas",
          repositories: repo ? [{ repo_id: id, root_path: "/atlas", default_branch: "main" }] : [],
        },
      ]),
      SearchKnowledge: (r) => {
        if (offline) throw new Error("Index en erreur");
        if (unavailable)
          return q({
            items: [],
            coverage_status: "unavailable",
            freshness_status: "unavailable",
            next_cursor: null,
            limitations: ["Index local absent"],
          });
        const cursor = r.payload.opaque_cursor;
        const label = typeof cursor === "string" ? cursor : "p1";
        return q({
          items: [entry(label)],
          coverage_status: "complete",
          freshness_status: "fresh",
          next_cursor: projectPage(cursor, repeat),
        });
      },
      ListWorktrees: () => {
        if (gitBroken) throw new Error("Historique en attente");
        return q({ items: [{ path: "/atlas", branch_ref: "main", dirty: "no" }] });
      },
      ListConnectorAccounts: q({
        items: [account(id, "Sud"), account(other, "Nord")],
        next_cursor: null,
      }),
      BrowseResources: (r) => {
        if (docsBroken) throw new Error("Lecture des documents");
        const cursor = r.payload.opaque_cursor;
        const label = typeof cursor === "string" ? cursor : "p1";
        const name = (r.payload.connector_account_id === id ? "Sud" : "Nord") + label;
        return q({
          items: [
            {
              resource_id: name,
              title: "Lettre " + name,
              provider_kind: "google_drive",
              access_state: "lecture",
            },
          ],
          next_cursor: projectPage(cursor, repeat),
        });
      },
    },
    commands: { RebuildIndex: ack },
  });
  function Mounted() {
    const env = useRuntimeContext();
    return (
      <RuntimeContext.Provider
        value={{ ...env, scribePublicUrl: "https://scribe.example.invalid" }}
      >
        <ProjectContext.Provider
          value={{ projectId: project, setProjectId: vi.fn(), workspace: null }}
        >
          <KnowledgeSpace transport={b} />
        </ProjectContext.Provider>
      </RuntimeContext.Provider>
    );
  }
  const view = render(<Mounted />);
  return {
    view,
    b,
    offline: (v: boolean) => {
      offline = v;
    },
    unavailable: (v: boolean) => {
      unavailable = v;
    },
    docsBroken: (v: boolean) => {
      docsBroken = v;
    },
    repeat: (v: boolean) => {
      repeat = v;
    },
    gitBroken: (v: boolean) => {
      gitBroken = v;
    },
    requests: () => b.queries("SearchKnowledge").map((c) => c.request.payload),
    resources: () => b.queries("BrowseResources").map((c) => c.request.payload),
  };
}
const ready = () => screen.findByText(source + " p1");
it("K01 [197,198,199] · Navigation de trois pages, recul et retour au premier résultat", async () => {
  const x = fixture();
  await ready();
  await hit("page-suivante");
  await hit("page-suivante");
  expect(screen.getByText(source + " p3")).toBeVisible();
  await hit("page-precedente");
  expect(screen.getByText(source + " p2")).toBeVisible();
  await hit("premiere-page");
  expect(await ready()).toBeVisible();
  expect(x.requests().map((p) => p.opaque_cursor)).toEqual([
    undefined,
    "p2",
    "p3",
    "p2",
    undefined,
  ]);
});
it("K02 [203,204,205,206] · Échec de pagination, reprise sur la même page, recul puis retour à l’origine en erreur", async () => {
  const x = fixture();
  await ready();
  x.offline(true);
  await hit("page-suivante");
  expect(el(k("pagination-recovery"))).toBeVisible();
  x.offline(false);
  await click(k("retry-index"));
  expect(screen.getByText(source + " p2")).toBeVisible();
  x.offline(true);
  await hit("page-suivante");
  x.offline(false);
  await hit("page-precedente-2");
  expect(x.requests().at(-1)?.opaque_cursor).toBe("p2");
  x.offline(true);
  await hit("page-suivante");
  x.offline(false);
  await hit("revenir-a-la-premiere-page");
  expect(await ready()).toBeVisible();
  const n = x.requests().length;
  await click(k("refresh-results"));
  expect(x.requests()).toHaveLength(n + 1);
  expect(x.requests().at(-1)?.opaque_cursor).toBeUndefined();
});
const search = k("field-rechercher-dans-la-connaissa-input");
it("K03 [201,202] · La recherche saisie sur une autre page remet le curseur à zéro et le filtre conserve le texte", async () => {
  const x = fixture();
  await ready();
  await hit("page-suivante");
  await userEvent.type(el(search), "  Montréal  ");
  await userEvent.tab();
  await waitFor(() => {
    expect(x.requests().at(-1)?.query).toBe("Montréal");
  });
  expect(x.requests().at(-1)?.opaque_cursor).toBeUndefined();
  await click(k("field-type-de-resultat-toggle"));
  await userEvent.click(await screen.findByRole("option", { name: /^Document$/i }));
  expect(x.requests().at(-1)).toMatchObject({ query: "Montréal", kinds: ["document"] });
  expect((el(search) as HTMLInputElement).value.trim()).toBe("Montréal");
});
it("K04 [194,200,203] · Un index indisponible diffère la recherche, une reconstruction unique relance l’index", async () => {
  const x = fixture();
  await ready();
  x.unavailable(true);
  await click(k("refresh-results"));
  expect(el(k("index-unavailable-banner"))).toBeVisible();
  const n = x.requests().length;
  await userEvent.type(el(search), "Atlas");
  await userEvent.tab();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 400));
  });
  expect(x.requests()).toHaveLength(n);
  x.b.hold("RebuildIndex");
  const rebuild = k("index-action-btn-construire-l-index");
  await click(rebuild);
  expect(el(rebuild)).toBeDisabled();
  await click(rebuild);
  expect(x.b.commands("RebuildIndex")).toHaveLength(1);
  expect(x.b.commands("RebuildIndex")[0]?.request).toMatchObject({
    project_id: project,
    payload: { scope: "project" },
  });
  x.unavailable(false);
  await act(async () => {
    await x.b.release("RebuildIndex");
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(x.requests().at(-1)?.query).toBe("Atlas");
  });
  expect(await ready()).toBeVisible();
  expect(screen.queryByTestId(k("index-unavailable-banner"))).toBeNull();
});
it("K05 [195,196] · Le document sélectionné dirige Scribe vers la source et le Chat vers la bonne référence", async () => {
  fixture();
  await ready();
  const link = el("knowledge-scribe-link"),
    go = vi.fn<(url: string) => void>();
  link.addEventListener("click", (ev) => {
    ev.preventDefault();
    go((ev.currentTarget as HTMLAnchorElement).href);
  });
  fireEvent.click(link);
  const url = new URL(must(go.mock.calls[0])[0]);
  expect(url.hostname).toBe("scribe.example.invalid");
  expect(url.href).toContain("source-p1");
  const nav = vi.fn();
  window.addEventListener("popstate", nav, { once: true });
  await click("knowledge-use-in-chat-doc-p1");
  expect(nav).toHaveBeenCalledOnce();
  expect(parseUnleashRoute().destination).toBe("chat");
  expect(window.location.href).toContain("doc=doc-p1");
});
it("K06 [196] · Une fois la route réelle ouverte, le Chat doit récupérer le document ou sa requête sans saisie manuelle", async () => {
  const x = fixture();
  await ready();
  await click("knowledge-use-in-chat-doc-p1");
  expect(window.location.href).toContain("doc=doc-p1");
  x.view.unmount();
  const bus = new FixtureTransport({
    queries: {
      ReadSettings: q({}),
      ListProviderProfiles: q({ profiles: [], next_after_profile_id: null }),
      ListConversations: q({ items: [], next_cursor: null }),
    },
  });
  render(<ChatSpace transport={bus} projectId={project} onConfigureModel={vi.fn()} />);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40));
  });
  const text = (el("chat-composer-input") as HTMLTextAreaElement).value;
  expect(text.includes(source) || Boolean(screen.queryByTestId("chat-btn-retirer-p0"))).toBe(true);
});
const show = () => click("knowledge-disclosure-documents-connectes");
const choose = async () => {
  await click(k("field-compte-connecteur-toggle"));
  await userEvent.click(await screen.findByRole("option", { name: /Nord/ }));
};
it("K07 [208,209,211,212,213] · Documents de plusieurs comptes, navigation et choix d’un autre catalogue", async () => {
  const x = fixture();
  await ready();
  expect(x.resources()).toHaveLength(0);
  await show();
  expect(await screen.findByText("Lettre Sudp1")).toBeVisible();
  await hit("page-suivante-2");
  await hit("page-suivante-2");
  expect(screen.getByText("Lettre Sudp3")).toBeVisible();
  await hit("page-precedente-3");
  expect(screen.getByText("Lettre Sudp2")).toBeVisible();
  await hit("premiere-page-2");
  expect(screen.getByText("Lettre Sudp1")).toBeVisible();
  await choose();
  expect(x.resources().at(-1)).toEqual({ connector_account_id: other });
  expect(screen.getByText("Lettre Nordp1")).toBeVisible();
  await show();
  expect(screen.getByText("Lettre Nordp1")).not.toBeVisible();
});
it("K08 [210,214] · Reprise de la page des documents, puis repli sur la première après incident", async () => {
  const x = fixture();
  await ready();
  x.docsBroken(true);
  await show();
  await screen.findByTestId("knowledge-query-item-l1179-error");
  x.docsBroken(false);
  await click("knowledge-query-item-l1179-retry");
  expect(await screen.findByText("Lettre Sudp1")).toBeVisible();
  x.docsBroken(true);
  await hit("page-suivante-2");
  x.docsBroken(false);
  await hit("revenir-a-la-premiere-page-d");
  expect(screen.getByText("Lettre Sudp1")).toBeVisible();
  expect(x.resources().at(-1)).toEqual({ connector_account_id: id });
});
it("K09 [209] · Le changement de compte ne doit jamais transférer le curseur personnel de la page précédente", async () => {
  const x = fixture();
  await ready();
  await show();
  await hit("page-suivante-2");
  expect(screen.getByText("Lettre Sudp2")).toBeVisible();
  await choose();
  expect(screen.getByText("Lettre Nordp1")).toBeVisible();
  expect(
    x
      .resources()
      .filter((p) => p.connector_account_id === other)
      .map((p) => p.opaque_cursor),
  ).toEqual([undefined]);
});
it("K10 [215] · La relance du dépôt en panne ne recharge ni les résultats ni les documents", async () => {
  const x = fixture(true);
  x.gitBroken(true);
  await ready();
  const reload = await screen.findByTestId("knowledge-query-item-l1269-retry");
  const details = must(reload.closest("details"));
  if (!details.open) fireEvent.click(must(details.querySelector("summary")));
  expect(reload).toBeVisible();
  x.gitBroken(false);
  const before = x.requests().length;
  await click("knowledge-query-item-l1269-retry");
  expect(x.b.queries("ListWorktrees").at(-1)?.request).toMatchObject({
    project_id: project,
    payload: { repo_id: id },
  });
  expect(screen.getByText(/main/)).toBeVisible();
  expect(x.requests()).toHaveLength(before);
  expect(x.resources()).toHaveLength(0);
});
it("K11 · Une page stagnante ne devrait pas nécessiter deux retours pour retrouver le premier résultat", async () => {
  const x = fixture();
  await ready();
  x.repeat(true);
  await hit("page-suivante");
  const again = screen.queryByTestId("knowledge-btn-page-suivante");
  if (again) fireEvent.click(again);
  await hit("page-precedente");
  expect(x.requests().at(-1)?.opaque_cursor).toBeUndefined();
});
it("K12 · Le changement de langue après chargement du module traduit la liste des types", async () => {
  setActiveLocale("en");
  fixture();
  await ready();
  await click(k("field-type-de-resultat-toggle"));
  expect(screen.getByRole("listbox").textContent).not.toContain("Symbole");
});
