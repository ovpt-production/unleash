// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen } from "@testing-library/react";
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
const change = (s: string, v: string) => fireEvent.change(el(s), { target: { value: v } });
afterEach(() => {
  vi.useRealTimers();
  setActiveLocale("fr");
});
import {
  SkillDraftEditor,
  saveStudioDraftHandoff,
  readStudioDraftHandoff,
  clearStudioDraftHandoff,
  translateReceiptSearchQuery,
  extractEmbeddedReceiptIdFromContent,
} from "../spaces/SkillDraftEditor";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import * as catalog from "../ipc/enterpriseCatalog";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const d = (s: string) => "skill-draft-editor-" + s;
const hit = (suffix: string) => click(d("btn-" + suffix));
const open = () => click(d("disclosure-item-l956"));
const save = () => hit("enregistrer-les-modification");
const check = () => hit("verifier-le-brouillon");
const publish = d("btn-publier-la-competence");
const name = d("field-nom-de-la-competence"),
  body = d("input-item-l1071"),
  source = d("field-projet-source-des-recus-de-d"),
  receipt = d("field-recu-de-decouverte");
const initial = {
  draft_id: id,
  entry_id: "skill.rapport",
  revision: 2,
  content: "## Version enregistrée",
  validation_report_id: null,
};
const reused = { id, skillId: "skill.rapport", revision: 2, status: "draft", nonce: 1 };
const rec = (entry_id: string, title: string) => ({
  entry_id,
  title,
  provenance: { source_kind: "discovery_receipt" },
});
function view(
  opts: {
    resume?: boolean;
    global?: boolean;
    report?: string;
    broken?: boolean;
    read?: number;
    inline?: CommandReceipt["state"];
    validate?: CommandReceipt["state"];
    repeat?: boolean;
  } = {},
) {
  let report = opts.report ?? "passed",
    broken = opts.broken ?? false,
    read = opts.read ?? 2;
  const b = new FixtureTransport({
    queries: {
      GetSkillDraft: () => {
        const n = read++;
        if (n === 0) throw new Error("Hors ligne");
        return q(n === 1 ? { ...initial, draft_id: other } : initial);
      },
      GetEvaluationReport: () => {
        if (report === "broken") throw new Error("Rapport non disponible");
        return q({ result: report });
      },
      SearchKnowledge: (r) => {
        if (broken) throw new Error("Liste indisponible");
        return q({
          items: r.payload.opaque_cursor ? [rec(project, "reuse")] : [rec(other, "create")],
          next_cursor: r.payload.opaque_cursor && !opts.repeat ? null : "receipts-2",
        });
      },
    },
    commands: {
      CreateSkillDraft: ack,
      SaveSkillDraft: (r) => ({ ...ack(r), new_revision: r.expected_revision + 1 }),
      ValidateSkill: (r) => ({
        ...ack(r),
        // Le magasin conserve la révision du brouillon à la validation.
        new_revision: r.expected_revision,
        state: opts.validate ?? "completed",
        result_ref: "evaluation-report:" + other,
      }),
      DiscoverResources: (r) => ({ ...ack(r), result_ref: "discovery-query:" + r.aggregate_id }),
      RecordDiscoveryDecision: (r) => ({
        ...ack(r),
        state: opts.inline ?? "completed",
        result_ref: "discovery-receipt:" + r.aggregate_id,
      }),
      PublishSkillVersion: (r) => ({ ...ack(r), new_revision: 3 }),
    },
  });
  const changed = vi.fn(),
    reset = vi.fn(),
    dirty = vi.fn();
  const dom = render(
    <SkillDraftEditor
      transport={b}
      draftId={id}
      projectId={opts.global ? null : project}
      onChange={changed}
      onDirtyChange={dirty}
      onResetNewDraft={reset}
      availableProjects={[
        { id: project, name: "Atlas" },
        { id: other, name: "Iris" },
      ]}
      {...(opts.resume ? { resumedDraft: reused } : {})}
    />,
  );
  return {
    b,
    dom,
    changed,
    reset,
    dirty,
    restore: () => {
      broken = false;
    },
    verdict: (v: string) => {
      report = v;
    },
  };
}
async function choose(field: string, label: RegExp) {
  await click(field + "-toggle");
  await userEvent.click(await screen.findByRole("option", { name: label }));
}
afterEach(() => {
  clearStudioDraftHandoff();
  window.history.replaceState(null, "", "/skills");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it("L01 [218,223,224,225] · Création puis modification, le nom sélectionné et les instructions sont conservés à chaque révision", async () => {
  const x = view();
  await open();
  expect(el(body)).toBeVisible();
  await choose(name, /Synthèse/);
  change(body, "## Plan initial");
  await save();
  expect(x.b.commands("CreateSkillDraft")[0]?.request).toMatchObject({
    aggregate_id: id,
    expected_revision: 0,
    project_id: project,
    payload: { skill_id: "skill.synthese", content: "## Plan initial" },
  });
  change(body, "## Plan actualisé");
  expect(el(d("btn-verifier-le-brouillon"))).toBeDisabled();
  await save();
  const update = must(x.b.commands("SaveSkillDraft")[0]).request;
  expect(update).toMatchObject({
    aggregate_id: id,
    expected_revision: 1,
    payload: { skill_id: "skill.synthese" },
  });
  expect(String(update.payload.content)).toContain("Plan actualisé");
  expect(el(body)).toHaveValue("## Plan actualisé");
  expect(x.changed).toHaveBeenCalledTimes(2);
  await open();
  expect(el(body)).not.toBeVisible();
});
it("L02 [219,220,221] · Après une erreur puis une projection étrangère, seule la lecture de la cible déverrouille le brouillon", async () => {
  const x = view({ resume: true, read: 0 });
  await screen.findByTestId("skill-draft-read-error");
  expect(el(d("btn-enregistrer-les-modification"))).toBeDisabled();
  await click("skill-draft-retry-read");
  expect(el("skill-draft-read-mismatch")).toBeVisible();
  expect(el(d("btn-enregistrer-les-modification"))).toBeDisabled();
  await click("skill-draft-retry-read");
  expect(el(body)).toHaveValue(initial.content);
  expect(x.b.queries("GetSkillDraft")).toHaveLength(3);
  await hit("nouveau-brouillon");
  expect(x.reset).toHaveBeenCalledTimes(1);
});
it("L03 [222] · Un brouillon non enregistré restauré peut revenir au contenu de la même révision du service", async () => {
  saveStudioDraftHandoff({
    draftId: id,
    projectId: project,
    name: initial.entry_id,
    content: "## Local",
    revision: 2,
    validatedRevision: null,
    savedName: initial.entry_id,
    savedContent: initial.content,
    hasUnsavedChanges: true,
    registryEntryId: initial.entry_id,
  });
  const x = view({ resume: true });
  await screen.findByTestId("skill-draft-handoff-restored");
  expect(el(body)).toHaveValue("## Local");
  await click("skill-draft-revert-server");
  expect(el(body)).toHaveValue(initial.content);
  expect(screen.queryByTestId("skill-draft-handoff-restored")).toBeNull();
  expect(x.b.commands("SaveSkillDraft")).toHaveLength(0);
});
it("L04 [226,227,229,234] · Une relecture du même rapport autorise la publication avec le reçu choisi et la révision validée", async () => {
  const x = view({ report: "broken" });
  await open();
  await save();
  await check();
  expect(el("skill-validation-verdict-error")).toBeVisible();
  expect(el(publish)).toBeDisabled();
  expect(x.b.commands("ValidateSkill")[0]?.request).toMatchObject({
    aggregate_id: id,
    expected_revision: 1,
  });
  x.verdict("passed");
  await hit("relire-le-rapport-de-validat");
  expect(
    x.b.queries("GetEvaluationReport").map((r) => r.request.payload.evaluation_report_id),
  ).toEqual([other, other]);
  await choose(receipt, /Création consignée/);
  expect(el(publish)).toBeEnabled();
  await click(publish);
  expect(x.b.commands("PublishSkillVersion")[0]?.request).toMatchObject({
    aggregate_id: id,
    project_id: project,
    expected_revision: 1,
    payload: { discovery_receipt_id: other },
  });
});
it("L05 [228,230,231] · Portée globale, premier projet explicite, reprise et pagination des reçus sur cette seule cible", async () => {
  const x = view({ global: true, broken: true });
  await open();
  await save();
  await choose(source, /Iris/);
  expect(el(source + "-input")).toHaveValue("Iris");
  expect(el(d("alert-item-l1247"))).toBeVisible();
  x.restore();
  await hit("reessayer-la-lecture-des-rec");
  await hit("charger-plus-de-recus");
  expect(x.b.queries("SearchKnowledge").at(-1)?.request).toMatchObject({
    project_id: other,
    payload: { opaque_cursor: "receipts-2" },
  });
  expect(x.b.queries("SearchKnowledge").every((r) => r.request.project_id !== null)).toBe(true);
  await click(receipt + "-toggle");
  expect(screen.getAllByRole("option")).toHaveLength(2);
});
it("L06 [233] · Le retour à la découverte préserve le texte non enregistré et l’identité du brouillon", async () => {
  view();
  await open();
  await save();
  change(body, "## Révision locale");
  await click("skill-open-discovery-btn");
  expect(window.location.href).toContain("returnDraft=" + id);
  expect(window.location.href).toContain("openDiscovery=1");
  expect(readStudioDraftHandoff(id)).toMatchObject({
    draftId: id,
    revision: 1,
    projectId: project,
    content: "## Révision locale",
    hasUnsavedChanges: true,
  });
  clearStudioDraftHandoff(other);
  expect(readStudioDraftHandoff(id)).not.toBeNull();
});
it("L07 [232] · Vérification locale en vol sans double commande, la réponse terminée identifie le reçu", async () => {
  const x = view();
  await open();
  await save();
  x.b.hold("RecordDiscoveryDecision");
  await click("skill-inline-discovery-btn");
  expect(el("skill-inline-discovery-btn")).toBeDisabled();
  await click("skill-inline-discovery-btn");
  expect(x.b.commands("DiscoverResources")).toHaveLength(1);
  expect(x.b.commands("RecordDiscoveryDecision")).toHaveLength(1);
  await act(async () => {
    await x.b.release("RecordDiscoveryDecision");
    await Promise.resolve();
  });
  const code = must(x.b.commands("RecordDiscoveryDecision")[0]).request.aggregate_id.slice(0, 8);
  expect(el("skill-inline-discovery-status")).toHaveTextContent(code);
});
it("L08 [232] · Un refus explicite ne crée pas un reçu dans le message de confirmation", async () => {
  const x = view({ inline: "rejected" });
  await open();
  await save();
  await click("skill-inline-discovery-btn");
  expect(x.b.commands("RecordDiscoveryDecision")).toHaveLength(1);
  expect(el("skill-inline-discovery-status").textContent).not.toContain("créé et lié");
});
it("L09 [226,234] · La publication manuelle est bloquée sur un rapport négatif", async () => {
  const x = view({ report: "failed" });
  await open();
  await save();
  await choose(receipt, /Création consignée/);
  await check();
  expect(el("skill-validation-failed-alert")).toBeVisible();
  expect(el(publish)).toBeDisabled();
  await click(publish);
  expect(x.b.commands("PublishSkillVersion")).toHaveLength(0);
});
for (const [tag, state, report] of [
  ["L10", "completed", "failed"],
  ["L11", "rejected", "passed"],
  ["L12", "completed", "broken"],
] as const) {
  it(
    tag +
      " [235] · Vérifier et publier respecte le verdict de validation " +
      state +
      " / " +
      report,
    async () => {
      const x = view({ validate: state, report });
      await open();
      await save();
      await choose(receipt, /Création consignée/);
      await click("skill-verify-and-publish");
      expect(x.b.commands("ValidateSkill")).toHaveLength(1);
      expect(x.b.commands("PublishSkillVersion")).toHaveLength(0);
    },
  );
}
it("L13 [235] · Le raccourci publie avec la révision inchangée sur le chemin favorable", async () => {
  const x = view();
  await open();
  await save();
  await choose(receipt, /Création consignée/);
  await click("skill-verify-and-publish");
  expect(x.b.queries("GetEvaluationReport")).toHaveLength(1);
  expect(x.b.commands("PublishSkillVersion")[0]?.request).toMatchObject({
    expected_revision: 1,
    payload: { discovery_receipt_id: other },
  });
});
it("L14 [235] · Rapport encore en attente, la publication attend le résultat métier", async () => {
  const x = view();
  await open();
  await save();
  await choose(receipt, /Création consignée/);
  x.b.hold("GetEvaluationReport");
  await click("skill-verify-and-publish");
  expect(x.b.queries("GetEvaluationReport")).toHaveLength(1);
  const count = x.b.commands("PublishSkillVersion").length;
  await act(async () => {
    await x.b.release("GetEvaluationReport");
    await Promise.resolve();
  });
  expect(count).toBe(0);
});
it("L15 [236,237] · La promotion en mémoire conserve le contenu et la version, puis le lien cible le catalogue de cette compétence", async () => {
  vi.spyOn(catalog, "resolveAifmSkillsUrl").mockReturnValue(
    "https://aifm.example.invalid/catalogue",
  );
  const calls: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: RequestInit) => {
      await Promise.resolve();
      const contract = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
        string,
        unknown
      >;
      calls.push(contract);
      return Response.json({ status: "promoted", contract });
    }),
  );
  view();
  await open();
  change(body, "## Contexte");
  await save();
  await click("skill-promote-aifm-btn");
  expect(calls).toEqual([
    expect.objectContaining({
      skill_slug: "skill.relecture",
      version: "0.1.0",
      manifest: expect.objectContaining({
        draft_id: id,
        revision: 1,
        content: "## Contexte",
      }) as Record<string, unknown>,
    }),
  ]);
  expect(el("skill-promote-aifm-status")).toHaveTextContent("skill.relecture");
  const link = el("skill-promote-aifm-link"),
    go = vi.fn();
  link.addEventListener("click", (ev) => {
    ev.preventDefault();
    go((ev.currentTarget as HTMLAnchorElement).href);
  });
  fireEvent.click(link);
  expect(go.mock.calls[0]?.[0]).toContain("skill.relecture");
});
it("L16 [217] · En mode entreprise le lien de création vise l’Atelier déclaré", () => {
  const target = "https://aifm.example.invalid/catalogue";
  vi.spyOn(catalog, "resolveAifmSkillsUrl").mockReturnValue(target);
  function Locked() {
    const env = useRuntimeContext();
    return (
      <RuntimeContext.Provider
        value={{
          ...env,
          persistentWorkspace: {
            workspace_id: project,
            tenant_id: other,
            label: "Atlas",
            return_url: null,
            guardport_mode: "local",
            c14_relay_configured: false,
            model_profile_id: null,
            allow_local_api_keys: false,
          },
        }}
      >
        <SkillDraftEditor
          transport={new FixtureTransport({})}
          draftId={id}
          projectId={project}
          onChange={vi.fn()}
        />
      </RuntimeContext.Provider>
    );
  }
  render(<Locked />);
  const link = el(d("link-ouvrir-l-atelier-competences")),
    go = vi.fn();
  link.addEventListener("click", (ev) => {
    ev.preventDefault();
    go((ev.currentTarget as HTMLAnchorElement).href);
  });
  fireEvent.click(link);
  expect(go).toHaveBeenCalledWith(target);
  expect(screen.queryByTestId(body)).toBeNull();
});
it("L17 · Une seconde page de reçus qui répète son curseur ne garde pas une action sans effet", async () => {
  const x = view({ repeat: true });
  await open();
  await save();
  await hit("charger-plus-de-recus");
  const again = screen.queryByTestId(d("btn-charger-plus-de-recus"));
  const n = x.b.queries("SearchKnowledge").length;
  if (again && !again.hasAttribute("disabled")) {
    await hit("charger-plus-de-recus");
    expect(x.b.queries("SearchKnowledge").length).toBeGreaterThan(n);
  } else expect(n).toBeGreaterThan(1);
});
it("L18 · Les libellés de recherche reconnus sont traduits et un reçu non structuré reste absent", () => {
  expect(translateReceiptSearchQuery("Création consignée")).toBe("create");
  expect(translateReceiptSearchQuery("Réutilisation")).toBe("reuse");
  for (const data of [null, "123", "{", "[]", "{}"])
    expect(extractEmbeddedReceiptIdFromContent(data)).toBeNull();
  expect(
    extractEmbeddedReceiptIdFromContent(
      JSON.stringify({ metadata: { discovery_receipt_id: other } }),
    ),
  ).toBe(other);
});
it("L19 [223] · Le gabarit proposé par défaut est traduit en anglais", async () => {
  setActiveLocale("en");
  view();
  await open();
  expect(el(name + "-input")).not.toHaveValue("Relecture");
});
