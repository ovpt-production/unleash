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
} from "../spaces/SkillDraftEditor";
import { beforeEach } from "vitest";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const prefix = "skill-draft-editor-";
const field = prefix + "input-item-l1071",
  name = prefix + "field-nom-de-la-competence-input";
const save = () => click(prefix + "btn-enregistrer-les-modification");
const check = () => click(prefix + "btn-verifier-le-brouillon");
const publish = prefix + "btn-publier-la-competence",
  fast = "skill-verify-and-publish";
const base = {
  draft_id: id,
  entry_id: "skill.rapport",
  revision: 2,
  content: "## Version enregistrée",
  validation_report_id: null,
};
const reused = { id, skillId: "skill.rapport", revision: 2, status: "draft", nonce: 1 };
beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/skills");
});
afterEach(() => {
  clearStudioDraftHandoff();
  vi.unstubAllGlobals();
});
function editor({
  draft = base,
  report = { result: "passed" },
  ref = other,
  resume = false,
  initial = other,
  inline = false,
  global = false,
  state = "draft",
}: {
  draft?: unknown;
  report?: unknown;
  ref?: string | null;
  resume?: boolean;
  initial?: string | null;
  inline?: boolean;
  global?: boolean;
  state?: string;
} = {}) {
  let reject = inline;
  const b = new FixtureTransport({
    queries: {
      GetSkillDraft: q(draft),
      GetEvaluationReport: q(report),
      SearchKnowledge: () =>
        q({
          items: [
            { entry_id: "sans-format", title: "A" },
            {
              entry_id: other,
              title: "reuse",
              provenance: { source_kind: "discovery_receipt", observed_at_ms: 1798761600000 },
            },
            {
              entry_id: project,
              title: "original",
              provenance: { source_kind: "discovery_receipt" },
            },
            { entry_id: id, provenance: { source_kind: "discovery_receipt" } },
          ],
          next_cursor: "suite",
        }),
      ListProjects: q([
        { project_id: project, name: "Atlas" },
        { project_id: other, name: "Iris" },
      ]),
    },
    commands: {
      DiscoverResources: (r) => {
        if (reject) throw new Error("Recherche en panne");
        return ack(r);
      },
      RecordDiscoveryDecision: ack,
      CreateSkillDraft: ack,
      SaveSkillDraft: (r) => ({ ...ack(r), new_revision: r.expected_revision + 1 }),
      ValidateSkill: (r) => ({ ...ack(r), new_revision: r.expected_revision, result_ref: ref }),
      PublishSkillVersion: ack,
    },
  });
  const changed = vi.fn();
  const v = render(
    <SkillDraftEditor
      draftId={id}
      transport={b}
      projectId={global ? null : project}
      initialReceiptId={initial}
      onChange={changed}
      {...(resume ? { resumedDraft: { ...reused, status: state } } : {})}
    />,
  );
  return {
    b,
    v,
    changed,
    restore: () => {
      reject = false;
    },
  };
}
for (const [tag, data, status] of [
  ["Y01", { judgment: { verdict: " passed " } }, "passed"],
  ["Y02", { judgment: { verdict: "FAILED" } }, "failed"],
  ["Y03", { structural_validation: { passed: true } }, "passed"],
  ["Y04", { structural_validation: { passed: false } }, "failed"],
  ["Y05", {}, "unknown"],
  ["Y06", null, "unknown"],
  ["Y07", { result: "  FAILED  " }, "failed"],
] as const)
  it(
    tag + " · Lecture d’un rapport " + JSON.stringify(data) + " et état de publication " + status,
    async () => {
      const x = editor({ report: data });
      await save();
      await check();
      expect(x.b.queries("GetEvaluationReport")[0]?.request.payload.evaluation_report_id).toBe(
        other,
      );
      if (status === "passed") expect(el(publish)).toBeEnabled();
      else {
        expect(el(publish)).toBeDisabled();
        expect(
          el(
            status === "failed"
              ? "skill-validation-failed-alert"
              : "skill-validation-verdict-error",
          ),
        ).toBeVisible();
      }
      expect(x.b.commands("PublishSkillVersion")).toHaveLength(0);
    },
  );
it("Y08 · Une validation sans référence et une référence non interprétable demandent une nouvelle validation", async () => {
  for (const ref of [null, "inconnu"]) {
    const x = editor({ ref });
    await save();
    await check();
    expect(el("skill-validation-verdict-error")).toBeVisible();
    expect(el(publish)).toBeDisabled();
    expect(x.b.queries("GetEvaluationReport")).toHaveLength(0);
    x.v.unmount();
  }
});
it("Y09 · Édition d’une fiche structurée, ordre des dépendances et reçu embarqué après enregistrement", async () => {
  const content = JSON.stringify({
    name: "Rapport source",
    instructions: "## Ancien",
    contract: { input: "texte" },
    dependencies: ["a", "b"],
    permissions: [],
    metadata: { conversion: "v1" },
    discovery_receipt_id: other,
  });
  const x = editor({ resume: true, draft: { ...base, content }, initial: null });
  await waitFor(() => {
    expect(el(field)).toHaveValue("## Ancien");
  });
  expect(el(name)).toHaveValue("Rapport source");
  change(field, "## Révisé");
  await save();
  const sent = must(x.b.commands("SaveSkillDraft")[0]).request;
  expect(sent.expected_revision).toBe(2);
  expect(JSON.parse(String(sent.payload.content))).toMatchObject({
    title: "Rapport source",
    instructions_markdown: "## Révisé",
    contract: { input: "texte" },
    dependencies: ["a", "b"],
    metadata: { conversion: "v1", discovery_receipt_id: other },
  });
});
it("Y10 · Un brouillon réduit au contenu Markdown conserve le titre connu lors de sa révision", async () => {
  const x = editor({
    resume: true,
    draft: {
      ...base,
      entry_id: undefined,
      skill_id: "skill.alt",
      content: JSON.stringify({ instructions_markdown: "Un texte" }),
    },
  });
  await waitFor(() => {
    expect(el(field)).toHaveValue("Un texte");
  });
  expect(el(name)).toHaveValue("skill.alt");
  change(field, "Mise à jour");
  await save();
  expect(
    JSON.parse(String(x.b.commands("SaveSkillDraft")[0]?.request.payload.content)),
  ).toMatchObject({ title: "skill.alt", instructions_markdown: "Mise à jour" });
});
it("Y11 · Une lecture incomplète du brouillon ne crée pas de contenu ou de validation fantôme", async () => {
  const x = editor({ resume: true, draft: null });
  await screen.findByTestId("skill-draft-read-mismatch");
  expect(el(prefix + "btn-enregistrer-les-modification")).toBeDisabled();
  expect(x.b.commands("SaveSkillDraft")).toHaveLength(0);
});
it("Y12 · Une révision issue du sélecteur ne doit pas rendre publiable le texte antérieur lu depuis le service", async () => {
  const x = editor({
    resume: true,
    draft: { ...base, revision: 1, content: "Version un", validation_report_id: other },
  });
  await waitFor(() => {
    expect(el(field)).toHaveValue("Version un");
  });
  expect(x.b.queries("GetSkillDraft")).toHaveLength(1);
  expect(el(publish)).toBeDisabled();
});
it("Y13 · Un rapport validé attaché à la bonne révision permet de reprendre le brouillon", async () => {
  const x = editor({
    resume: true,
    draft: { ...base, validation_report_id: other },
    report: { result: "passed" },
  });
  await waitFor(() => {
    expect(el(field)).toHaveValue(base.content);
  });
  expect(x.b.queries("GetSkillDraft")).toHaveLength(1);
  expect(el(publish)).toBeEnabled();
  await click(publish);
  expect(x.b.commands("PublishSkillVersion")[0]?.request.expected_revision).toBe(2);
});
it("Y14 [235] · En un clic, la découverte, la décision et la validation ont la même portée et le reçu accompagne le brouillon", async () => {
  const x = editor({ initial: null });
  await click(prefix + "disclosure-item-l956");
  await save();
  await click(fast);
  const published = x.b.commands("PublishSkillVersion");
  expect(published).toHaveLength(1);
  const receipt = must(x.b.commands("RecordDiscoveryDecision")[0]).request;
  expect(x.b.commands("DiscoverResources")[0]?.request.project_id).toBe(project);
  expect(x.b.commands("ValidateSkill")[0]?.request.project_id).toBe(project);
  expect(receipt.project_id).toBe(project);
  expect(published[0]?.request).toMatchObject({
    project_id: project,
    aggregate_id: id,
    payload: { discovery_receipt_id: receipt.aggregate_id },
  });
});
it("Y15 [235] · Si la vérification des doublons échoue, aucune publication sans reçu ne doit être tentée", async () => {
  const x = editor({ initial: null, inline: true });
  await click(prefix + "disclosure-item-l956");
  await save();
  await click(fast);
  expect(x.b.commands("DiscoverResources")).toHaveLength(1);
  expect(x.b.commands("RecordDiscoveryDecision")).toHaveLength(0);
  expect(x.b.commands("PublishSkillVersion")).toHaveLength(0);
});
it("Y16 · Après pagination des reçus, la recherche d’un nouveau terme ne doit pas transmettre le curseur de la recherche précédente", async () => {
  const x = editor();
  await save();
  await click(prefix + "btn-charger-plus-de-recus");
  await userEvent.type(el(prefix + "field-recu-de-decouverte-input"), "Atlas");
  await waitFor(() => {
    expect(x.b.queries("SearchKnowledge").some((r) => r.request.payload.query)).toBe(true);
  });
  const filtered = x.b.queries("SearchKnowledge").filter((r) => r.request.payload.query);
  expect(filtered.map((r) => r.request.payload.opaque_cursor)).not.toContain("suite");
});
it("Y17 · Les décisions françaises et anglaises retrouvent leur code et le texte métier reste intact", () => {
  for (const label of ["CREA", "creation", "création consignée", "recorded creation"])
    expect(translateReceiptSearchQuery(label)).toBe("create");
  for (const label of ["RÉUT", "réutilisation consignée", "recorded reuse"])
    expect(translateReceiptSearchQuery(label)).toBe("reuse");
  for (const label of [
    "",
    "consigne",
    "consignée",
    "recorded",
    "décision de découverte",
    "discovery decision",
  ])
    expect(translateReceiptSearchQuery(label)).toBe("");
  expect(translateReceiptSearchQuery("  Numéro Atlas  ")).toBe("Numéro Atlas");
});
it("Y18 · L’éditeur ignore les copies locales incomplètes ou associées à un autre brouillon", () => {
  for (const v of [
    "{",
    "null",
    JSON.stringify({ draftId: id }),
    JSON.stringify({ draftId: other, name: "Titre", content: "Texte", revision: 1 }),
  ]) {
    sessionStorage.setItem("unleash.studio.pendingDraft.v1", v);
    expect(readStudioDraftHandoff(id)).toBeNull();
  }
  saveStudioDraftHandoff({
    draftId: id,
    projectId: project,
    name: "Atlas",
    revision: 1,
    content: "Corps",
    validatedRevision: null,
  });
  expect(readStudioDraftHandoff(id)).toMatchObject({
    name: "Atlas",
    content: "Corps",
    revision: 1,
  });
});
it("Y19 · En mode global un changement du projet des reçus efface le curseur de la portée antérieure", async () => {
  const x = editor({ global: true });
  await save();
  const choose = async (label: RegExp) => {
    await click(prefix + "field-projet-source-des-recus-de-d-toggle");
    await userEvent.click(screen.getByRole("option", { name: label }));
  };
  await choose(/Atlas/);
  await click(prefix + "btn-charger-plus-de-recus");
  await choose(/Iris/);
  const arrivals = x.b.queries("SearchKnowledge").filter((q) => q.request.project_id === other);
  expect(arrivals.length).toBeGreaterThan(0);
  expect(arrivals.some((r) => r.request.payload.opaque_cursor)).toBe(false);
});
