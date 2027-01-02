// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { CommandReceipt, GuiCommandInput } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";
const id = (n: number) => "88000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1);
const q = (result: unknown) => ({ result, request_id: id(90), watermark: null });
const ack = (cmd: GuiCommandInput): CommandReceipt => ({
  command_id: cmd.command_id,
  receipt_id: id(91),
  state: "completed",
  aggregate_id: cmd.aggregate_id,
  event_cursor: { stream_id: id(92), sequence: 9 },
  accepted_at: "2027-01-01T10:00:00Z",
  new_revision: cmd.expected_revision + 1,
  operation_id: null,
});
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
const type = (s: string, v: string) => fireEvent.change(el(s), { target: { value: v } });
const pick = async (s: string, re: RegExp) => {
  const user = userEvent.setup();
  await user.click(await key(s + "-toggle"));
  await user.click(await screen.findByRole("option", { name: re }));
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
import * as api from "../ipc/suiteApi";
import { ReportsSpace } from "../spaces/ReportsSpace";
import type { FixtureConfig } from "../test/fixtureTransport";
const item = (i: number) => ({
  report_id: id(100 + i),
  title: "Bilan " + String(i),
  scope: "mission",
  mission_id: id(57),
  status: "complete",
  revision: 4,
  created_at_ms: 1796423798535 - i,
  format: "json",
});
const version = (name: string) => ({
  automation_id: name,
  name,
  mode: "replay_deterministic",
  status: "published",
  version: 3,
});
const ref = "export:spool:rapport";
const btn = (suffix: string) => click("reports-btn-" + suffix);
const params = () => new URL(location.href).searchParams;
function create(config: FixtureConfig = {}) {
  const bus = new FixtureTransport({
    queries: {
      ListProjects: q([{ project_id: project, name: "Papeterie" }]),
      ListReports: q({ items: [item(1), item(2)] }),
      GetReportSnapshot: ({ payload }) =>
        q({
          ...item(payload.report_id === id(101) ? 1 : 2),
          report_id: payload.report_id,
          sections: {},
          rows: [],
        }),
      CompareReports: q({ entries: [] }),
      SearchAutomations: q({ items: [] }),
      GetAutomationVersion: q({ automation_version_id: id(71) }),
      ReadArtifact: q({ data_base64: btoa("Rapport"), next_offset_bytes: null }),
      ...config.queries,
    },
    commands: {
      CreateReportSnapshot: ack,
      ExportReport: (c) => ({ ...ack(c), result_ref: ref }),
      RepairAutomation: (c) => ({ ...ack(c), result_ref: "draft:7" }),
      ...config.commands,
    },
  });
  const ctx = suite.resolveOvptSuiteContext({
    currentApp: "unleash",
    location: { protocol: "https:", hostname: "unleash.airgap.exemple.test", port: "" },
  });
  vi.spyOn(suite, "resolveOvptSuiteContext").mockReturnValue(ctx);
  render(<ReportsSpace transport={bus} />);
  return bus;
}
function clicks() {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:rapport");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const names: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    names.push(this.download);
  });
  return names;
}
const rowClick = async (n: number) => {
  const all = await screen.findAllByTestId("reports-btn-item-l517");
  const sel = all.find((x) => x.textContent.includes("Bilan " + String(n)));
  expect(sel).toBeDefined();
  await act(async () => {
    fireEvent.click(must(sel));
    await Promise.resolve();
  });
  return must(sel);
};
it("RP01 [197,198,199,200,207,208] La fenêtre 101 et le retour renvoient à la bonne lecture puis à la troisième tranche", async () => {
  const bus = create({
    queries: {
      ListReports: ({ payload }) =>
        q(
          payload.opaque_cursor
            ? { items: [item(102)] }
            : { items: Array.from({ length: 101 }, (_, i) => item(i + 1)), next_cursor: "jour2" },
        ),
    },
  });
  await btn("afficher-les-suivants");
  expect(screen.getAllByTestId("reports-btn-item-l517")).toHaveLength(1);
  await rowClick(101);
  await waitFor(() => {
    expect(bus.queries("GetReportSnapshot").at(-1)?.request.payload.report_id).toBe(id(201));
  });
  await btn("afficher-les-precedents");
  expect(screen.getAllByTestId("reports-btn-item-l517")).toHaveLength(100);
  await btn("charger-les-rapports-suivant");
  expect(bus.queries("ListReports").at(-1)?.request.payload.opaque_cursor).toBe("jour2");
  const user = userEvent.setup();
  const combo = screen.getByRole("combobox", { name: /Rechercher un rapport/ });
  await user.click(combo);
  await user.clear(combo);
  await user.type(combo, "Bilan 102");
  await user.click(await screen.findByRole("option", { name: /Bilan 102/ }));
  await waitFor(() => {
    expect(params().get("report")).toBe(id(202));
  });
  expect(bus.queries("GetReportSnapshot").at(-1)?.request.payload.report_id).toBe(id(202));
});
it("RP02 [201,202] Actualiser puis demander un instantané de projet capturent les bons identifiants", async () => {
  const bus = create();
  await key("reports-btn-exporter");
  const n = bus.queries("ListReports").length;
  await btn("actualiser");
  await waitFor(() => {
    expect(bus.queries("ListReports").length).toBeGreaterThan(n);
  });
  await waitFor(() => {
    expect(el("reports-btn-creer-un-rapport")).toBeEnabled();
  });
  await btn("creer-un-rapport");
  await settle();
  const req = bus.commands("CreateReportSnapshot")[0]?.request;
  expect(req).toMatchObject({ project_id: project, payload: { scope: "project" } });
  expect(params().get("report")).toBe(req?.aggregate_id);
});
it("RP03 [203,209] Du sélecteur au lecteur puis retour par focus sur la sélection exacte", async () => {
  create();
  const second = await rowClick(2);
  await key("return-to-report-list");
  await click("jump-to-report-reader");
  expect(document.activeElement).not.toBe(document.body);
  expect(document.activeElement).toContainElement(el("return-to-report-list"));
  await click("return-to-report-list");
  expect(second).toHaveFocus();
});
it("RP04 [204] La reprise de l’annuaire projets recharge le rapport", async () => {
  let n = 0;
  const bus = create({
    queries: { ListProjects: () => (n++ ? q([{ project_id: project, name: "X" }]) : fail()) },
  });
  await btn("retry");
  await key("reports-btn-exporter");
  expect(bus.queries("ListProjects")).toHaveLength(2);
  expect(bus.queries("ListReports")[0]?.request.project_id).toBe(project);
});
it("RP05 [205,206] Après une panne de catalogue, zéro rapport amène à la création de mission", async () => {
  let n = 0;
  create({ queries: { ListReports: () => (n++ ? q({ items: [] }) : fail()) } });
  await click("reports-query-item-l1197-retry");
  await click("reports-empty-launch-mission");
  expect(n).toBe(2);
  expect(location.pathname).toMatch(/conversations|chat/);
});
it("RP06 [210,211,218,220,221] Export JSON du bon rapport, copie de secours puis téléchargement", async () => {
  const names = clicks();
  const bus = create({
    queries: {
      ReadArtifact: q({
        data_base64: btoa(JSON.stringify({ summary: "Rapport" })),
        next_offset_bytes: null,
      }),
    },
  });
  await key("reports-btn-exporter");
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(
    new Error("Presse-papiers indisponible"),
  );
  type("reports-select-item-l1319", "json");
  expect(params().get("reportFormat")).toBe("json");
  await btn("exporter");
  await key("report-export-ready");
  expect(bus.commands("ExportReport")[0]?.request).toMatchObject({
    aggregate_id: id(101),
    expected_revision: 4,
    payload: { format: "json" },
  });
  await btn("reference-copiee");
  const manual = await key("reports-input-reference-d-export-a-copier");
  expect(manual).toHaveValue(ref);
  expect(manual).toHaveAttribute("readonly");
  await btn("telecharger-le-document-expo");
  await waitFor(() => {
    expect(names).toHaveLength(1);
  });
  expect(names[0]).toMatch(/\.json$/);
  expect(bus.queries("ReadArtifact")[0]?.request.payload.artifact_ref).toBe(ref);
});
it("RP07 [219] Repli local après une réponse de contenu vide avec instantané conservé", async () => {
  const names = clicks();
  create({ queries: { ReadArtifact: fail } });
  await key("markdown-ast-report");
  await btn("exporter");
  await btn("telecharger-le-document-expo");
  await click("report-export-local-fallback");
  await waitFor(() => {
    expect(names).toHaveLength(1);
  });
  expect(names[0]).toMatch(/\.md$/);
});
it("RP08 [214,215] Contrôler les URL émises vers le chat et le journal pour le rapport choisi", async () => {
  create();
  await rowClick(2);
  await click("report-discuss-chat");
  expect(params().get("compose")).toContain(id(102));
  await click("report-inspect-timeline");
  expect(params().get("eventSearch")).toBe(id(102));
  expect(location.pathname).toContain("activity");
});
it("RP09 [212,213,216,217] Publication puis vérification des deux cibles Airgap", async () => {
  const dam = vi.spyOn(api, "publishArtifactToDam").mockResolvedValue({
    status: "published",
    mode: "server_bridge",
    title: "Bilan 1",
    dam_workspace_id: "finance",
    asset_id: id(77),
  } as Awaited<ReturnType<typeof api.publishArtifactToDam>>);
  const hector = vi
    .spyOn(api, "sendArtifactToHector")
    .mockResolvedValue({ status: "ingested", mission_id: id(57), artifact_id: id(45) } as Awaited<
      ReturnType<typeof api.sendArtifactToHector>
    >);
  create();
  await key("markdown-ast-report");
  await click("publish-artifact-dam-btn");
  expect(await key("report-dam-publish-status")).toHaveTextContent(id(77));
  expect(dam.mock.calls[0]?.[0].title).toBe("Bilan 1");
  const link = await follow("report-dam-open-scribe");
  expect(link.host).toBe("scribe.airgap.exemple.test");
  expect(link.href).toContain("finance");
  await click("report-send-to-hector");
  expect(await key("report-hector-ingest-status")).toHaveTextContent(id(45));
  expect(hector.mock.calls[0]?.[0].title).toBe("Bilan 1");
  expect((await follow("report-hector-open-mission")).host).toBe("hector.airgap.exemple.test");
});
it("RP10 [222,223,224,225] Réparer avec la version de la deuxième page après incident catalogue", async () => {
  let n = 0;
  const bus = create({
    queries: {
      SearchAutomations: ({ payload }) =>
        !n++
          ? fail()
          : q(
              payload.opaque_cursor
                ? { items: [version("Factures")] }
                : { items: [version("Livres")], next_cursor: "suite" },
            ),
    },
  });
  fireEvent.click(await screen.findByText("Réparation d’automatisation", { selector: "summary" }));
  await btn("reessayer-le-catalogue");
  await btn("charger-les-automatisations");
  expect(bus.queries("SearchAutomations").at(-1)?.request.payload.opaque_cursor).toBe("suite");
  await pick("reports-field-automatisation-a-reparer", /Factures/);
  await waitFor(() => {
    expect(el("reports-btn-demander-une-reparation")).toBeEnabled();
  });
  await btn("demander-une-reparation");
  expect((await key("repair-draft-created")).textContent).toContain("draft:7");
  expect(bus.commands("RepairAutomation")[0]?.request.payload).toMatchObject({
    source_automation_version_id: id(71),
    source_report_id: id(101),
  });
});
it("RP11 [] Une confirmation Hector du premier rapport ne doit pas suivre l’utilisateur sur le second", async () => {
  vi.spyOn(api, "sendArtifactToHector").mockResolvedValue({
    status: "ingested",
    mission_id: id(57),
    artifact_id: id(45),
  } as Awaited<ReturnType<typeof api.sendArtifactToHector>>);
  const bus = create();
  await key("markdown-ast-report");
  await click("report-send-to-hector");
  await key("report-hector-ingest-status");
  await rowClick(2);
  await waitFor(() => {
    expect(bus.queries("GetReportSnapshot").at(-1)?.request.payload.report_id).toBe(id(102));
  });
  expect(has("report-hector-ingest-status")).toBeNull();
});
it("RP12 [] Une demande d’export refuse un artefact portant un autre identifiant de rapport", async () => {
  const names = clicks();
  create({
    queries: {
      ReadArtifact: q({
        data_base64: btoa(
          JSON.stringify({
            kind: "report_export",
            report_id: id(102),
            report_content: "Bilan tiers",
          }),
        ),
      }),
    },
  });
  await key("markdown-ast-report");
  await btn("exporter");
  await btn("telecharger-le-document-expo");
  await settle();
  expect(names).toEqual([]);
});

async function follow(s: string) {
  const link = await key(s);
  let destination = "";
  link.addEventListener(
    "click",
    (event) => {
      event.preventDefault();
      destination = (event.currentTarget as HTMLAnchorElement).href;
    },
    { once: true },
  );
  fireEvent.click(link);
  expect(destination).toBeTruthy();
  return new URL(destination);
}

import { cleanup } from "@testing-library/react";
import { TimelinePanel } from "../components/TimelinePanel";
import * as download from "../utils/markdownExport";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const retrieve = "telecharger-le-document-expo";
const inspectTimeline = async () => {
  cleanup();
  const bus = new FixtureTransport({
    queries: { GetActivitySnapshot: q({ recent_events: [] }), SearchEvents: q({ items: [] }) },
  });
  render(
    <TimelinePanel
      transport={bus}
      enabled
      projectId={project}
      selectedEventId={null}
      onSelectEvent={vi.fn()}
    />,
  );
  await settle();
  return bus;
};
it("RP13 [215] Le journal ouvert depuis le rapport doit réellement demander des événements pour ce rapport", async () => {
  create();
  await rowClick(2);
  await click("report-inspect-timeline");
  expect(location.pathname).toContain("activity");
  const bus = await inspectTimeline();
  expect(bus.queries("SearchEvents")).toHaveLength(1);
  expect([
    el("timeline-filter-input").getAttribute("value"),
    bus.queries("SearchEvents")[0]?.request.payload.query,
  ]).toEqual([id(102), id(102)]);
});
it("RP14 [] Le lien direct avec le filtre natif transmet la même référence au journal", async () => {
  history.replaceState(null, "", "/activity?timelineFilter=" + id(102));
  const bus = await inspectTimeline();
  expect(el("timeline-filter-input")).toHaveValue(id(102));
  expect(bus.queries("SearchEvents")[0]?.request.payload.query).toBe(id(102));
});
const projection = {
  report_id: id(101),
  scope: "project",
  title: "",
  status: "",
  rows: [
    { key: id(81), verdict: "success", evidence_ref: "source-notes" },
    { key: "Synthèse", verdict: "partial" },
  ],
  missing_sources: ["Archive"],
  sections: {
    requested: ["execution"],
    outcome: { status: "partial" },
    costs: { status: "partial", reported_micros: 350000 },
    vide: { status: "partial" },
  },
};
const markdown = () => vi.spyOn(download, "downloadMarkdownFile").mockReturnValue(true);
const jsonFile = () => vi.spyOn(download, "downloadJsonFile").mockReturnValue(true);
const request = async (f: FixtureConfig, format = "markdown") => {
  const bus = create(f);
  await key("markdown-ast-report");
  type("reports-select-item-l1319", format);
  await btn("exporter");
  await key("report-export-ready");
  await btn(retrieve);
  await settle();
  return bus;
};
it("RP15 [] Une projection locale Markdown sans référence d’artefact conserve les limites, états et preuves", async () => {
  const save = markdown();
  const bus = await request({
    queries: { GetReportSnapshot: q(projection) },
    commands: { ExportReport: ack },
  });
  expect(bus.queries("ReadArtifact")).toHaveLength(0);
  expect(save).toHaveBeenCalledOnce();
  const [name, body] = must(save.mock.calls[0]);
  expect(name).toMatch(/\.md$/);
  for (const value of [
    "Limites et couverture",
    "Archive",
    "source-notes",
    id(81),
    "Synthèse",
    "350000",
    "## vide",
  ])
    expect(body).toContain(value);
});
it("RP16 [] Une projection locale JSON conserve les champs de la fiche en l’absence de date dans l’instantané", async () => {
  const save = jsonFile();
  await request(
    { queries: { GetReportSnapshot: q(projection) }, commands: { ExportReport: ack } },
    "json",
  );
  expect(JSON.parse(must(save.mock.calls[0])[1])).toMatchObject({
    report_id: id(101),
    title: "Bilan 1",
    revision: 4,
    captured_at_ms: item(1).created_at_ms,
    missing_sources: ["Archive"],
    rows: [{ actionRef: id(81), evidenceRef: "source-notes" }, { label: "Synthèse" }],
  });
});
it("RP17 [] Une réponse vide autorise une copie JSON locale complète uniquement sur nouvelle demande", async () => {
  const save = jsonFile();
  await request(
    { queries: { GetReportSnapshot: q(projection), ReadArtifact: q({ text: "  " }) } },
    "json",
  );
  expect(save).not.toHaveBeenCalled();
  await click("report-export-local-fallback");
  expect(JSON.parse(must(save.mock.calls[0])[1])).toMatchObject({
    report_id: id(101),
    revision: 4,
    missing_sources: ["Archive"],
  });
});
it("RP18 [] Les objets internes JSON sont extraits sans les métadonnées de l’enveloppe", async () => {
  const save = jsonFile();
  const body = {
    kind: "report_export",
    report_id: id(101),
    report_content: { bilan: "Période 1", rows: [1, 2, 3] },
  };
  await request({ queries: { ReadArtifact: q({ text: JSON.stringify(body) }) } }, "json");
  expect(JSON.parse(must(save.mock.calls[0])[1])).toEqual(body.report_content);
});
it("RP19 [] Une réponse sans artefact ou sans contenu ne peut pas déclencher de sauvegarde automatique", async () => {
  const failures = [
    null,
    {},
    { text: "" },
    { text: JSON.stringify({ kind: "report_export" }) },
    { text: JSON.stringify({ report_id: id(101), format: "markdown" }) },
    { text: JSON.stringify({ export_id: "aucun" }) },
    { text: JSON.stringify({ report_content: null }) },
  ];
  const save = markdown();
  for (const result of failures) {
    await request({ queries: { ReadArtifact: q(result) } });
    expect(save).not.toHaveBeenCalled();
    expect(el("report-export-local-fallback")).toBeVisible();
    cleanup();
  }
});
it("RP20 [] Les deux blocs de contenu binaire préservent les caractères multioctets à la jonction", async () => {
  const save = markdown();
  const bus = await request({
    queries: {
      ReadArtifact: ({ payload }) =>
        q(
          payload.offset_bytes === 5
            ? { data_base64: btoa(String.fromCharCode(169, 116, 195, 169)) }
            : {
                data_base64: btoa(String.fromCharCode(76, 111, 116, 32, 195)),
                next_offset_bytes: 5,
              },
        ),
    },
  });
  expect(bus.queries("ReadArtifact").map((x) => x.request.payload.offset_bytes)).toEqual([0, 5]);
  expect(must(save.mock.calls[0])[1]).toBe("Lot été");
});
it("RP21 [] Un curseur qui se répète avec du contenu non vide ne doit pas produire un export tronqué", async () => {
  const save = markdown();
  const bus = await request({
    queries: { ReadArtifact: q({ data_base64: btoa("Lot "), next_offset_bytes: 4 }) },
  });
  expect(bus.queries("ReadArtifact").map((x) => x.request.payload.offset_bytes)).toEqual([0, 4]);
  expect(save).not.toHaveBeenCalled();
});
it("RP22 [] Un artefact JSON illisible ne doit pas être enregistré avec l’extension JSON", async () => {
  const save = jsonFile();
  await request({ queries: { ReadArtifact: q({ text: '{"rows":[' }) } }, "json");
  expect(save).not.toHaveBeenCalled();
});
it("RP23 [] Le contenu interne tout blanc doit être refusé de la même façon que le contenu direct", async () => {
  const save = markdown();
  await request({
    queries: {
      ReadArtifact: q({
        text: JSON.stringify({ report_id: id(101), format: "markdown", report_content: "  \n " }),
      }),
    },
  });
  expect(save).not.toHaveBeenCalled();
});
it("RP24 [] Après une interruption de copie, une nouvelle tentative réussie remplace le secours manuel", async () => {
  const write = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValueOnce(new Error("Presse-papiers occupé"))
    .mockResolvedValue(undefined);
  create();
  await key("markdown-ast-report");
  await btn("exporter");
  await btn("reference-copiee");
  await key("reports-input-reference-d-export-a-copier");
  await btn("reference-copiee");
  await settle();
  expect(write.mock.calls).toEqual([[ref], [ref]]);
  expect(has("reports-input-reference-d-export-a-copier")).toBeNull();
});
it("RP25 [] Au format 390 la sélection déplace la lecture et le retour retrouve le bouton d’origine", async () => {
  vi.stubGlobal("innerWidth", 390);
  const seen = vi.fn();
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: seen,
  });
  try {
    create();
    const row = await rowClick(2);
    await waitFor(() => {
      expect(seen).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
    });
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toContainElement(el("return-to-report-list"));
    await click("return-to-report-list");
    expect(row).toHaveFocus();
    expect(seen).toHaveBeenCalledTimes(2);
  } finally {
    if (original) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original);
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  }
});
it("RP26 [] Si l’export est refusé, aucun téléchargement n’est disponible", async () => {
  const names = clicks();
  const bus = create({ commands: { ExportReport: (c) => ({ ...ack(c), state: "rejected" }) } });
  await key("markdown-ast-report");
  await btn("exporter");
  await settle();
  expect(bus.commands("ExportReport")).toHaveLength(1);
  expect(has("report-export-ready")).toBeNull();
  expect(names).toEqual([]);
});
it("RP27 [] Un instantané indisponible ne doit pas être confondu avec une copie locale prête", async () => {
  const save = markdown();
  const bus = create({ commands: { ExportReport: ack }, queries: { GetReportSnapshot: fail } });
  await key("reports-btn-exporter");
  await settle();
  await btn("exporter");
  await settle();
  expect(bus.commands("ExportReport")).toHaveLength(1);
  expect(save).not.toHaveBeenCalled();
  expect(has("report-export-ready")).toBeNull();
});
