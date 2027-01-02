// SPDX-License-Identifier: Apache-2.0
// M338 F. Rendu local. Seules les commandes du transport de test sont observées.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
const id = (n: number) => "88000001-0000-4000-8000-" + String(n).padStart(12, "0");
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

import * as suite from "../components/suite/ovptSuiteContext";
import { ReportsSpace } from "../spaces/ReportsSpace";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import { I18nProvider, resetLocaleForTests } from "../i18n";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
afterEach(() => {
  cleanup();
  resetLocaleForTests();
});
const A = id(10),
  B = id(11),
  ma = id(21),
  mb = id(22),
  mc = id(23),
  asset = id(80),
  piece = id(81);
const dam = "publish-artifact-dam-btn",
  hector = "report-send-to-hector",
  damStatus = "report-dam-publish-status",
  hectorStatus = "report-hector-ingest-status",
  linkS = "report-dam-open-scribe",
  linkH = "report-hector-open-mission";
type Bridge = "PublishArtifactToDam" | "SendArtifactToHector";
type Posted = { operation: Bridge; method: string; payload: Record<string, string> };
type Reply = (post: Posted) => Response | Promise<Response>;
const report = (report_id: string, mission_id: string | null, revision = 1) => ({
  report_id,
  mission_id,
  revision,
  title: report_id === A ? "Relevé été" : "Relevé hiver",
  scope: "mission",
  status: "complete",
  format: "markdown",
});
const snapshot = (r: ReturnType<typeof report>) => ({
  ...r,
  sections: { outcome: { status: "complete", runs: { total: 9, succeeded: 8, failed: 1 } } },
  rows: [
    { key: "Synthèse " + String(r.revision), verdict: "success", evidence_ref: "source-notes" },
  ],
});
const response = (post: Posted, extra: Record<string, unknown> = {}) =>
  Response.json(
    post.operation === "PublishArtifactToDam"
      ? {
          status: "published",
          mode: "server_bridge",
          asset_id: asset,
          title: post.payload.title,
          dam_workspace_id: post.payload.dam_workspace_id,
          format: "md",
          ...extra,
        }
      : {
          status: "ingested",
          mode: "server_bridge",
          artifact_id: piece,
          title: post.payload.title,
          mission_id: post.payload.mission_id,
          ...extra,
        },
  );
const url = (s: string) => new URL((el(s) as HTMLAnchorElement).href);
const activate = async (n: number) => {
  const rows = await screen.findAllByTestId("reports-btn-item-l517");
  const selected = must(rows[n]);
  await act(async () => {
    fireEvent.click(selected);
    await Promise.resolve();
  });
  expect(selected).toHaveAttribute("aria-pressed", "true");
};
type Setup = {
  raw?: string;
  lane?: "cloud" | "airgap" | "standalone";
  scribe?: string | null;
  catalog?: string | null;
  detail?: string | null;
  hold?: boolean;
  reply?: Reply;
  locale?: string;
  slug?: string;
  empty?: boolean;
  readError?: boolean;
  wrongId?: boolean;
};
async function setup({
  raw = "",
  lane = "airgap",
  scribe = null,
  catalog = ma,
  detail = ma,
  hold = false,
  reply = response,
  locale = "fr",
  slug = "imprimerie",
  empty = false,
  readError = false,
  wrongId = false,
}: Setup = {}) {
  const ctx = suite.resolveOvptSuiteContext({
    currentApp: "unleash",
    location: { protocol: "https:", hostname: "unleash." + lane + ".exemple.test", port: "" },
  });
  vi.spyOn(suite, "resolveOvptSuiteContext").mockReturnValue(ctx);
  let revision = 1;
  const bus = new FixtureTransport({
    queries: {
      ListProjects: q([{ project_id: project, name: "Papeterie" }]),
      ListReports: () =>
        q({ items: empty ? [] : [report(A, catalog, revision), report(B, mb, 1)] }),
      GetReportSnapshot: ({ payload }) => {
        if (readError) fail();
        return q(
          snapshot(
            payload.report_id === A ? report(wrongId ? B : A, detail, revision) : report(B, mb),
          ),
        );
      },
      SearchAutomations: q({ items: [] }),
      CompareReports: q({ entries: [] }),
    },
  });
  if (hold) bus.hold("GetReportSnapshot");
  const posts: Posted[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const path =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const name = path.split("/").at(-1);
      if (name !== "PublishArtifactToDam" && name !== "SendArtifactToHector")
        return new Response(null, { status: 404 });
      const post: Posted = {
        operation: name,
        method: String(init?.method),
        payload: JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
          string,
          string
        >,
      };
      posts.push(post);
      return reply(post);
    }),
  );
  function Screen({ nonce }: { nonce: number }) {
    const base = useRuntimeContext();
    return (
      <I18nProvider initialLocale={locale}>
        <RuntimeContext.Provider
          value={{
            ...base,
            runtimeMode: "web",
            scribePublicUrl: scribe,
            dataWorkspaceScope: {
              workspace_id: null,
              slug,
              label: "Imprimerie",
              confined: false,
              allow_public_workspace_read: false,
              authorized_workspaces: [slug],
            },
          }}
        >
          <div data-update={nonce}>
            <ReportsSpace transport={bus} />
          </div>
        </RuntimeContext.Provider>
      </I18nProvider>
    );
  }
  window.history.replaceState(null, "", "/reports" + raw);
  let tick = 0;
  const screenView = render(<Screen nonce={tick} />);
  await settle();
  return {
    posts,
    bus,
    complete: () => act(() => bus.release("GetReportSnapshot")),
    changeVersion: async (n: number) => {
      revision = n;
      await click("reports-btn-actualiser");
      await settle();
    },
    navigate: async (search: string) => {
      await act(async () => {
        history.replaceState(null, "", "/reports" + search);
        window.dispatchEvent(new PopStateEvent("popstate"));
        screenView.rerender(<Screen nonce={++tick} />);
        await Promise.resolve();
      });
    },
  };
}

it("FP01 Une fiche complète adresse séparément le bon rapport, sa mission et le dossier DAM", async () => {
  const { posts } = await setup({ slug: "  imprimerie  " });
  await click(dam);
  await click(hector);
  expect(posts.map((p) => [p.operation, p.method])).toEqual([
    ["PublishArtifactToDam", "POST"],
    ["SendArtifactToHector", "POST"],
  ]);
  expect(must(posts[0]).payload).toMatchObject({
    title: "Relevé été",
    format: "md",
    dam_workspace_id: "imprimerie",
    open_in_scribe: true,
  });
  expect(must(posts[1]).payload).toMatchObject({
    title: "Relevé été",
    mission_id: ma,
    workspace: "imprimerie",
    artifact_kind: "report",
  });
  for (const p of posts) {
    expect(p.payload.content_markdown).toContain("Synthèse 1");
    expect(p.payload.content_markdown).toContain("source-notes");
  }
  expect(el(hectorStatus)).toHaveTextContent(piece);
  expect(el(damStatus)).toHaveTextContent(asset);
  expect(url(linkS).hostname).toBe("scribe.airgap.exemple.test");
  expect(url(linkS).pathname).toBe("/doc/" + asset);
  expect(url(linkS).searchParams.get("doc")).toBe(asset);
  expect(url(linkS).searchParams.get("ws")).toBe("imprimerie");
  expect(url(linkH).hostname).toBe("hector.airgap.exemple.test");
  expect(url(linkH).searchParams.get("inspect")).toBe(ma);
  expect(url(linkH).searchParams.get("ws")).toBe("imprimerie");
  expect(url(linkH).searchParams.get("lang")).toBe("fr");
});
it("FP02 Le rapport bloqué en lecture ne peut pas être transmis avant sa photographie", async () => {
  const { posts, complete } = await setup({ hold: true });
  expect(el(dam)).toBeDisabled();
  expect(el(hector)).toBeDisabled();
  await act(async () => {
    fireEvent.click(el(dam));
    fireEvent.click(el(hector));
    await Promise.resolve();
  });
  expect(posts).toHaveLength(0);
  await complete();
  expect(el(dam)).toBeEnabled();
  expect(el(hector)).toBeEnabled();
  await click(hector);
  expect(posts[0]?.payload.content_markdown).toContain("Synthèse 1");
});
it("FP03 Une lecture en erreur ou une réponse appartenant à un autre rapport laissent les deux actions inactives", async () => {
  for (const mode of [{ readError: true }, { wrongId: true }]) {
    const { posts } = await setup(mode);
    expect(el(dam)).toBeDisabled();
    expect(el(hector)).toBeDisabled();
    expect(posts).toHaveLength(0);
    cleanup();
    vi.restoreAllMocks();
  }
});
it("FP04 Aucun dépôt vers Hector sans mission déterminée, DAM restant utilisable", async () => {
  const { posts } = await setup({ catalog: null, detail: null });
  expect(el(hector)).toBeDisabled();
  expect(el(dam)).toBeEnabled();
  await click(dam);
  expect(posts).toHaveLength(1);
  expect(posts[0]?.operation).toBe("PublishArtifactToDam");
});
it("FP05 Lorsque seule la photographie connaît la mission le pont et le retour utilisent cette référence", async () => {
  const { posts } = await setup({ catalog: null, detail: mb });
  await click(hector);
  expect(posts[0]?.payload.mission_id).toBe(mb);
  expect(url(linkH).searchParams.get("inspect")).toBe(mb);
});
it("FP06 Une destination Hector explicite prévaut dès l’ouverture et reste distincte de l’identifiant du rapport", async () => {
  const { posts } = await setup({ raw: "?from=hector&inspect=" + mc });
  await click(hector);
  expect(posts[0]?.payload.mission_id).toBe(mc);
  expect(url(linkH).searchParams.get("inspect")).toBe(mc);
});
it("FP07 Un lien d’une autre application ne substitue pas sa cible à la mission du rapport", async () => {
  const { posts } = await setup({ raw: "?from=scribe&inspect=" + mc });
  await click(hector);
  expect(posts[0]?.payload.mission_id).toBe(ma);
  expect(url(linkH).searchParams.get("inspect")).toBe(ma);
});
it("FP08 Un lien de retour restauré dans la vue déjà montée doit utiliser la nouvelle mission Hector", async () => {
  const { posts, navigate } = await setup({ raw: "?from=hector&inspect=" + mc });
  await navigate("?from=hector&inspect=" + mb);
  expect(new URL(location.href).searchParams.get("inspect")).toBe(mb);
  await click(hector);
  expect([posts[0]?.payload.mission_id, url(linkH).searchParams.get("inspect")]).toEqual([mb, mb]);
});
it("FP09 L’abandon du lien entrant par Retour doit restaurer la mission propre au rapport", async () => {
  const { posts, navigate } = await setup({ raw: "?from=hector&inspect=" + mc });
  await navigate("");
  expect(new URL(location.href).searchParams.get("inspect")).toBeNull();
  await click(hector);
  expect(posts[0]?.payload.mission_id).toBe(ma);
});
it("FP10 La ligne du catalogue sans mission explicite transmet la mission de la photographie après changement de ligne", async () => {
  const { posts } = await setup({ catalog: null, detail: mc });
  await activate(1);
  await click(hector);
  await activate(0);
  await click(hector);
  expect(posts.map((p) => p.payload.mission_id)).toEqual([mb, mc]);
  expect(url(linkH).searchParams.get("inspect")).toBe(mc);
});
it("FP11 Un reçu Hector sans référence de pièce demande une vérification manuelle", async () => {
  for (const artifact_id of [null, "", "  "]) {
    const { posts } = await setup({ reply: (p) => response(p, { artifact_id }) });
    await click(hector);
    expect(posts).toHaveLength(1);
    expect(el(hectorStatus)).toHaveTextContent(/sans identifiant/);
    expect(el(hectorStatus)).not.toHaveTextContent(/Livrable transmis/);
    expect(url(linkH).searchParams.get("inspect")).toBe(ma);
    cleanup();
    vi.restoreAllMocks();
  }
});
it("FP12 Un numéro de pièce valide est présenté sans espaces de bord", async () => {
  await setup({ reply: (p) => response(p, { artifact_id: "  " + piece + "  " }) });
  await click(hector);
  expect(el(hectorStatus).textContent).toContain("(" + piece + ")");
});
it("FP13 Une mission de réponse différente de la cible ne doit pas confirmer la livraison", async () => {
  const { posts } = await setup({ reply: (p) => response(p, { mission_id: mb }) });
  await click(hector);
  expect(posts[0]?.payload.mission_id).toBe(ma);
  expect(el(hectorStatus)).not.toHaveTextContent(/Livrable transmis/);
});
it("FP14 Une référence DAM entièrement blanche ne doit pas annoncer une publication ni ouvrir une fausse pièce", async () => {
  const { posts } = await setup({ reply: (p) => response(p, { asset_id: "   " }) });
  await click(dam);
  expect(posts).toHaveLength(1);
  expect(el(damStatus)).not.toHaveTextContent(/déposée dans DAM/);
  if (has(linkS)) expect(url(linkS).pathname).toBe("/");
});
it("FP15 Après désaccord entre catalogue et photographie, aucune transmission ne devrait partir sans résolution", async () => {
  const { posts, bus } = await setup({ catalog: ma, detail: mb });
  expect(bus.queries("GetReportSnapshot")[0]?.request.payload.report_id).toBe(A);
  await act(async () => {
    fireEvent.click(el(hector));
    await Promise.resolve();
  });
  expect(posts).toHaveLength(0);
});
it("FP16 Le 409 reçu par les deux vrais clients conserve le rapport et ne présente aucun lien de réussite", async () => {
  const { posts } = await setup({
    reply: () => Response.json({ detail: "Mise à jour concurrente" }, { status: 409 }),
  });
  for (const [button, status, link] of [
    [dam, damStatus, linkS],
    [hector, hectorStatus, linkH],
  ] as const) {
    await click(button);
    expect(el(status)).toHaveTextContent(/Conflit.*409/);
    expect(has(link)).toBeNull();
    expect(el(button)).toBeEnabled();
    expect(el("markdown-ast-report")).toHaveTextContent("Synthèse 1");
  }
  expect(posts).toHaveLength(2);
});
it("FP17 Les formes alternatives d’un conflit ne sont pas assimilées à un repli vers une autre application", async () => {
  for (const reply of [
    () => Response.json({ message: "Version désuète" }, { status: 409 }),
    () => new Response("Réponse incomplète", { status: 409 }),
    () => Response.json(null, { status: 409 }),
  ]) {
    await setup({ reply });
    await click(hector);
    expect(el(hectorStatus)).toHaveTextContent(/409/);
    expect(has(linkH)).toBeNull();
    cleanup();
    vi.restoreAllMocks();
  }
});
it("FP18 Un service indisponible propose un repli explicite sans fabriquer de pièce", async () => {
  const { posts } = await setup({ reply: () => new Response(null, { status: 503 }) });
  await click(dam);
  await click(hector);
  expect(posts).toHaveLength(2);
  expect(el(damStatus)).toHaveTextContent(/Repli/);
  expect(url(linkS).searchParams.get("doc")).toBeNull();
  expect(el(hectorStatus)).toHaveTextContent(/Repli/);
  expect(url(linkH).searchParams.get("inspect")).toBe(ma);
});
it("FP19 Le renvoi après un conflit remplace le message d’erreur par le reçu du même document", async () => {
  let i = 0;
  const { posts } = await setup({
    reply: (p) => (i++ === 0 ? new Response(null, { status: 409 }) : response(p)),
  });
  await click(dam);
  expect(el(damStatus)).toHaveTextContent("409");
  await click(dam);
  expect(el(damStatus)).toHaveTextContent(asset);
  expect(el(damStatus)).not.toHaveTextContent("409");
  expect(posts[0]?.payload).toEqual(posts[1]?.payload);
});
it("FP20 Deux réponses homonymes produisent deux liens Scribe différents", async () => {
  let n = 0;
  await setup({ reply: (p) => response(p, { asset_id: id(71 + n++), title: "Même intitulé" }) });
  const links: string[] = [];
  for (let i = 0; i < 2; i++) {
    await click(dam);
    links.push(url(linkS).pathname);
    expect(url(linkS).searchParams.get("doc")).toBe(id(71 + i));
  }
  expect(links).toEqual(["/doc/" + id(71), "/doc/" + id(72)]);
});
it("FP21 Les liens Cloud et Airgap préservent la langue et le dossier", async () => {
  for (const lane of ["cloud", "airgap"] as const) {
    await setup({ locale: "en", lane });
    await click(dam);
    await click(hector);
    for (const [name, app] of [
      [linkS, "scribe"],
      [linkH, "hector"],
    ] as const) {
      const link = url(name);
      expect(link.hostname).toBe(app + "." + lane + ".exemple.test");
      expect(link.searchParams.get("lang")).toBe("en");
      expect(link.searchParams.get("ws")).toBe("imprimerie");
      expect(link.searchParams.get("return")).toBe(location.href);
    }
    cleanup();
    vi.restoreAllMocks();
  }
});
it("FP22 Sur Airgap une adresse Scribe Cloud configurée ne doit pas remplacer le destinataire de la lane", async () => {
  await setup({ scribe: "https://scribe.cloud.exemple.test" });
  await click(dam);
  expect(url(linkS).hostname).toBe("scribe.airgap.exemple.test");
});
it("FP23 Changer de version d’un rapport doit réinitialiser les statuts de livraison antérieurs", async () => {
  const { changeVersion } = await setup();
  await click(hector);
  await click(dam);
  expect(el(hectorStatus)).toHaveTextContent(piece);
  expect(el(damStatus)).toHaveTextContent(asset);
  await changeVersion(2);
  expect(el("markdown-ast-report")).toHaveTextContent("Synthèse 2");
  expect([Boolean(has(damStatus)), Boolean(has(hectorStatus))]).toEqual([false, false]);
});

it("FP24 Une topologie Standalone conserve le document lié à Scribe sans fabriquer de lien vers Hector", async () => {
  await setup({
    lane: "standalone",
    reply: (p) =>
      p.operation === "PublishArtifactToDam" ? response(p) : new Response(null, { status: 503 }),
  });
  await click(dam);
  expect(url(linkS).hostname).toBe("scribe.standalone.exemple.test");
  expect(url(linkS).searchParams.get("doc")).toBe(asset);
  expect(has(linkH)).toBeNull();
});
it("FP25 En absence d’adresse de mission, un repli doit fournir une action utilisable ou indiquer son indisponibilité", async () => {
  await setup({ lane: "standalone", reply: () => new Response(null, { status: 503 }) });
  expect(el(hector)).toBeVisible();
  await click(hector);
  expect(has(linkH)).toBeNull();
  expect(el(hectorStatus)).not.toHaveTextContent(/ouvrez la mission/);
});
it("FP26 Confirmer A après la sélection de B ne doit pas valider le second rapport", async () => {
  for (const button of [dam, hector]) {
    let release!: (r: Response) => void;
    const pending = new Promise<Response>((ok) => {
      release = ok;
    });
    const { posts } = await setup({ reply: () => pending });
    await click(button);
    expect(posts).toHaveLength(1);
    await activate(1);
    await act(async () => {
      release(response(must(posts[0])));
      await pending;
    });
    expect(has(damStatus)).toBeNull();
    expect(has(hectorStatus)).toBeNull();
    expect(el(button)).toBeEnabled();
    cleanup();
    vi.restoreAllMocks();
  }
});
it("FP27 Un conflit tardif du premier rapport est ignoré sur le second", async () => {
  for (const button of [dam, hector]) {
    let release!: (r: Response) => void;
    const pending = new Promise<Response>((ok) => {
      release = ok;
    });
    const { posts } = await setup({ reply: () => pending });
    await click(button);
    expect(posts).toHaveLength(1);
    await activate(1);
    await act(async () => {
      release(new Response(null, { status: 409 }));
      await pending;
    });
    expect(has(damStatus)).toBeNull();
    expect(has(hectorStatus)).toBeNull();
    expect(el(button)).toBeEnabled();
    cleanup();
    vi.restoreAllMocks();
  }
});
it("FP28 Pendant le changement de version, un reçu antérieur ne doit pas annoncer la publication du contenu modifié", async () => {
  let release!: (r: Response) => void;
  const pending = new Promise<Response>((ok) => {
    release = ok;
  });
  const { posts, changeVersion } = await setup({ reply: () => pending });
  await click(dam);
  expect(must(posts[0]).payload.content_markdown).toContain("Synthèse 1");
  await changeVersion(2);
  expect(el("markdown-ast-report")).toHaveTextContent("Synthèse 2");
  await act(async () => {
    release(response(must(posts[0])));
    await pending;
  });
  expect(has(damStatus)).toBeNull();
});
it("FP29 Une remise vers Hector déjà en vol ne doit pas être dupliquée par un second clic", async () => {
  let finish!: (r: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const { posts } = await setup({ reply: () => pending });
  await click(hector);
  await act(async () => {
    fireEvent.click(el(hector));
    await Promise.resolve();
  });
  expect(posts).toHaveLength(1);
  await act(async () => {
    finish(response(must(posts[0])));
    await pending;
  });
  expect(el(hectorStatus)).toHaveTextContent(piece);
  expect(el(hector)).toBeEnabled();
});
it("FP30 Une adresse Scribe de même environnement désigne la pièce et le bon contexte", async () => {
  await setup({ scribe: "https://scribe.airgap.second.test" });
  await click(dam);
  const link = url(linkS);
  expect(link.hostname).toBe("scribe.airgap.second.test");
  expect(link.pathname).toBe("/doc/" + asset);
  expect(link.searchParams.get("ws")).toBe("imprimerie");
});
it("FP31 Une publication en file doit être distinguée d’un repli de service", async () => {
  const { posts } = await setup({
    reply: (p) => response(p, { status: "queued", asset_id: null }),
  });
  await click(dam);
  expect(posts).toHaveLength(1);
  expect(el(damStatus)).not.toHaveTextContent(/déposée dans DAM/);
  expect(el(damStatus)).toHaveTextContent(/attente|file|traitement/);
});
it("FP32 Un état de file ne doit pas fournir de raccourci de publication manuelle vers une pièce non publiée", async () => {
  await setup({ reply: (p) => response(p, { status: "queued", asset_id: asset }) });
  await click(dam);
  expect(el(damStatus)).not.toHaveTextContent(/déposée dans DAM/);
  expect(has(linkS)).toBeNull();
});
it("FP33 Un retour au rapport initial sans changement de contenu retrouve son état sans marquer l’autre rapport", async () => {
  await setup();
  await click(hector);
  await click(dam);
  await activate(1);
  expect(has(damStatus)).toBeNull();
  expect(has(hectorStatus)).toBeNull();
  await activate(0);
  expect(el(damStatus)).toHaveTextContent(asset);
  expect(el(hectorStatus)).toHaveTextContent(piece);
});
it("FP34 Une réponse illisible et un refus de transport donnent uniquement un repli, sans référence inventée", async () => {
  for (const reply of [
    () => new Response("illisible"),
    () => {
      throw new Error("Hors ligne");
    },
  ]) {
    await setup({ reply });
    await click(hector);
    await click(dam);
    expect(el(hectorStatus)).toHaveTextContent(/Repli/);
    expect(el(damStatus)).toHaveTextContent(/Repli/);
    expect(url(linkS).searchParams.get("doc")).toBeNull();
    cleanup();
    vi.restoreAllMocks();
  }
});
it("FP35 Le texte anglais d’un conflit ne laisse aucune balise de traduction non résolue", async () => {
  await setup({ locale: "en", reply: () => new Response(null, { status: 409 }) });
  for (const [button, status] of [
    [dam, damStatus],
    [hector, hectorStatus],
  ] as const) {
    await click(button);
    expect(el(status)).toHaveTextContent(/409/);
    expect(el(status)).not.toHaveTextContent(/m321|\{\{|Conflit/);
  }
});
