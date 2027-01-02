// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, afterEach, beforeEach } from "vitest";
import { StudioSpace } from "../spaces/StudioSpace";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Élément attendu dans le scénario de test.");
  return value;
}

const id = (n: number) => "78000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  X = id(2),
  Y = id(3),
  R = id(4),
  V = id(5);
const q = (result: unknown) => ({ result, request_id: id(7), watermark: null });
const receipt = (x: GuiCommandInput): CommandReceipt => ({
  aggregate_id: x.aggregate_id,
  command_id: x.command_id,
  receipt_id: id(9),
  state: "completed",
  accepted_at: "2026-07-14T08:00:00Z",
  new_revision: x.expected_revision + 1,
  result_ref: null,
  operation_id: null,
  event_cursor: { stream_id: id(5), sequence: 18 },
});
const base = { revision: 2, scope_kind: "project", namespace: A, version: 0, status: "draft" };
const one = { ...base, skill_id: "skill.rapport", draft_id: X };
const two = { ...base, skill_id: "skill.bilan", draft_id: Y };
const published = {
  ...base,
  skill_id: "skill.lecture",
  version_id: V,
  version: 2,
  status: "published",
};
const role = { ...base, role_id: "role.lecture", draft_id: R };
const target = (s: string) => screen.getByTestId(s);
const click = (s: string) => fireEvent.click(target(s));
const hit = (s: string) => click("studio-btn-" + s);
const visible = (s: string) => screen.findByTestId(s);
const edit = (el: Element, value: string) => fireEvent.change(el, { target: { value } });
const text = () => target("skill-draft-editor-input-item-l1071");
const url = (s: string) => new URL(window.location.href).searchParams.get(s);
const resume = (draft: string) => click("resume-skill-draft-" + draft);
const confirm = "draft-switch-confirm-dialog";
const lifecycle = "skill-lifecycle-confirm-dialog",
  refresh = () => hit("actualiser-le-registre");
const rest = async () =>
  act(async () => {
    await Promise.resolve();
  });
const busy = (): never => {
  throw Object.assign(new Error("Relecture interrompue"), { code: "ResourceBusy" });
};
async function mount(cfg: FixtureConfig = {}, path = "/skills") {
  history.replaceState(null, "", path);
  const bus = new FixtureTransport({
    queries: {
      SearchSkills: q({ items: [one] }),
      SearchRoles: q({ items: [role] }),
      SearchKnowledge: q({ items: [] }),
      GetSkillDraft: (r) =>
        q({
          draft_id: r.payload.draft_id,
          entry_id: r.payload.draft_id === X ? one.skill_id : two.skill_id,
          content: r.payload.draft_id === X ? "Première version" : "Autre document",
          revision: 2,
          validation_report_id: null,
        }),
      GetRoleDraft: q({
        draft_id: R,
        entry_id: role.role_id,
        content: "Rôle de lecture, révision 2",
        revision: 2,
      }),
      ...cfg.queries,
    },
    commands: {
      SaveSkillDraft: receipt,
      DeprecateSkillVersion: receipt,
      RevokeSkillVersion: receipt,
      ...cfg.commands,
    },
  });
  const view = (p: string) => <StudioSpace transport={bus} projectId={p} />;
  const page = render(view(A));
  await rest();
  return {
    bus,
    show: (p: string) => {
      page.rerender(view(p));
    },
  };
}
beforeEach(() => {
  sessionStorage.clear();
});
afterEach(() => {
  history.replaceState(null, "", "/");
  sessionStorage.clear();
});
it("RE01 [209 217] ouvrir puis refermer deux fiches de brouillon relit le nom et le contenu du bon identifiant", async () => {
  const { bus } = await mount();
  hit("voir-les-consignes-et-le-con");
  expect(await screen.findByText("Première version", { selector: "pre" })).toBeVisible();
  expect(present(bus.queries("GetSkillDraft")[0]).request).toMatchObject({
    project_id: A,
    payload: { draft_id: X },
  });
  hit("voir-le-role-et-ses-autorisa");
  expect(await screen.findByText("Rôle de lecture, révision 2", { selector: "pre" })).toBeVisible();
  expect(screen.queryByText("Première version", { selector: "pre" })).toBeNull();
  expect(present(bus.queries("GetRoleDraft")[0]).request).toMatchObject({
    project_id: A,
    payload: { draft_id: R },
  });
  hit("voir-le-role-et-ses-autorisa");
  expect(screen.queryByText("Rôle de lecture, révision 2", { selector: "pre" })).toBeNull();
});
it("RE02 [210 234 244] reprendre, modifier puis conserver ou abandonner la copie locale avant d’enregistrer le bon document", async () => {
  const { bus } = await mount({ queries: { SearchSkills: q({ items: [one, two] }) } });
  resume(X);
  await waitFor(() => {
    expect(text()).toHaveValue("Première version");
  });
  edit(text(), "Saisie locale");
  resume(Y);
  await visible(confirm);
  click(confirm + "-cancel");
  expect(url("draft")).toBe(X);
  expect(text()).toHaveValue("Saisie locale");
  resume(Y);
  click(confirm + "-confirm");
  await waitFor(() => {
    expect(text()).toHaveValue("Autre document");
  });
  expect(url("draft")).toBe(Y);
  const reads = bus.queries("SearchSkills").length;
  edit(text(), "Texte ajusté");
  click("skill-draft-editor-btn-enregistrer-les-modification");
  await rest();
  expect(bus.commands("SaveSkillDraft")).toHaveLength(1);
  const call = present(bus.commands("SaveSkillDraft")[0]).request;
  expect(call).toMatchObject({
    project_id: A,
    aggregate_id: Y,
    expected_revision: 2,
    payload: { skill_id: two.skill_id },
  });
  expect(String(call.payload.content)).toContain("Texte ajusté");
  expect(bus.queries("SearchSkills").length).toBeGreaterThan(reads);
});
it.each(["DeprecateSkillVersion", "RevokeSkillVersion"] as const)(
  "RE03 [211 212 213 245] annuler puis confirmer %s maintient la cible et son motif",
  async (op) => {
    const { bus } = await mount({ queries: { SearchSkills: q({ items: [published] }) } });
    const field = target("studio-input-item-l1399");
    const summary = present(present(field.closest("details")).querySelector("summary"));
    fireEvent.click(summary);
    await waitFor(() => {
      expect(field).toBeVisible();
    });
    edit(field, "  Remplacée par le bilan  ");
    const action = () =>
      hit(op === "DeprecateSkillVersion" ? "deprecier-la-version" : "revoquer-la-version");
    action();
    expect(await visible(lifecycle)).toHaveTextContent(published.skill_id);
    expect(target(lifecycle)).toHaveTextContent("Remplacée par le bilan");
    click(lifecycle + "-cancel");
    expect(bus.commands(op)).toHaveLength(0);
    action();
    click(lifecycle + "-confirm");
    await rest();
    expect(bus.commands(op)).toHaveLength(1);
    expect(present(bus.commands(op)[0]).request).toMatchObject({
      project_id: A,
      aggregate_id: V,
      expected_revision: 2,
      payload: { reason: "Remplacée par le bilan" },
    });
  },
);
const pages = [
  {
    kind: "skills",
    op: "SearchSkills",
    end: "",
    err: "-3",
    retry: "studio-query-item-l1890-retry",
    item: one,
  },
  {
    kind: "roles",
    op: "SearchRoles",
    end: "-2",
    err: "-4",
    retry: "studio-query-item-l2002-retry",
    item: role,
  },
] as const;
it.each(pages)(
  "RE04 [214 215 216 224 225 226] pagination $kind en avant, en arrière et retour en tête sans décaler le second catalogue",
  async ({ op, end, item }) => {
    const next = "page-suivante" + end,
      prev = "page-precedente" + end;
    const { bus } = await mount({
      queries: {
        [op]: (r: { payload: Record<string, unknown> }) =>
          q({
            items: [item],
            next_cursor:
              r.payload.opaque_cursor === "suite"
                ? "fin"
                : r.payload.opaque_cursor === undefined
                  ? "suite"
                  : null,
          }),
      },
    });
    hit(next);
    await rest();
    hit(next);
    await rest();
    expect(screen.queryByTestId("studio-btn-" + next)).toBeNull();
    hit(prev);
    await rest();
    hit("premiere-page" + end);
    await rest();
    expect(bus.queries(op).map((x) => x.request.payload.opaque_cursor)).toEqual([
      undefined,
      "suite",
      "fin",
      "suite",
      undefined,
    ]);
    expect(bus.queries(op === "SearchSkills" ? "SearchRoles" : "SearchSkills")).toHaveLength(1);
    expect(screen.queryByTestId("studio-btn-" + prev)).toBeNull();
  },
);
it.each(pages)(
  "RE05 [230 231 232 236 237 238] page $kind interrompue, trois sorties distinctes et récupération au même curseur",
  async ({ kind, op, end, err, retry, item }) => {
    let valid = false;
    const { bus } = await mount({
      queries: {
        [op]: (r: { payload: Record<string, unknown> }) =>
          r.payload.opaque_cursor && !valid
            ? busy()
            : q({ items: [item], next_cursor: r.payload.opaque_cursor ? null : "suite" }),
      },
    });
    for (const button of ["page-precedente", "premiere-page"]) {
      hit("page-suivante" + end);
      await visible("studio-" + kind + "-error-pagination");
      hit(button + err);
      await rest();
      expect(bus.queries(op).at(-1)?.request.payload.opaque_cursor).toBeUndefined();
    }
    hit("page-suivante" + end);
    await visible(retry);
    valid = true;
    click(retry);
    await rest();
    expect(bus.queries(op).map((x) => x.request.payload.opaque_cursor)).toEqual([
      undefined,
      "suite",
      undefined,
      "suite",
      undefined,
      "suite",
      "suite",
    ]);
    expect(screen.queryByTestId(retry)).toBeNull();
    expect(target("studio-btn-page-precedente" + end)).toBeEnabled();
  },
);
it.each(pages)(
  "RE06 [228 233 239] choisir le nom puis effacer le filtre depuis une liste $kind vide remet les deux recherches à zéro",
  async ({ kind, op }) => {
    const { bus } = await mount({
      queries: {
        SearchSkills: (r) => q({ items: r.payload.query ? [] : [one] }),
        SearchRoles: (r) => q({ items: r.payload.query ? [] : [role] }),
      },
    });
    const field = "studio-field-rechercher-une-competence-ou-";
    click(field + "toggle");
    fireEvent.click(await visible(field + "option-" + one.skill_id));
    const clear = await visible("studio-clear-" + kind + "-filter");
    expect(url("skillSearch")).toBe(one.skill_id);
    expect(bus.queries(op).at(-1)?.request.payload.query).toBe(one.skill_id);
    fireEvent.click(clear);
    await waitFor(() => {
      expect(bus.queries(op).at(-1)?.request.payload.query).toBe("");
    });
    expect(url("skillSearch")).toBeNull();
    expect(target("resume-skill-draft-" + X)).toBeVisible();
    expect(target("role-validate-and-publish-" + R)).toBeVisible();
  },
);
it.each(pages)(
  "RE07 [227 229 235] effacer le filtre pendant l’actualisation de $kind ignore la réponse tardive de l’ancienne recherche",
  async ({ op, err, item }) => {
    let n = 0,
      done!: () => void;
    const { bus } = await mount(
      {
        queries: {
          [op]: (r: { payload: Record<string, unknown> }) =>
            !r.payload.query
              ? q({ items: [item] })
              : ++n === 1
                ? q({ items: [] })
                : new Promise((resolve) => {
                    done = () => {
                      resolve(q({ items: [] }));
                    };
                  }),
        },
      },
      "/skills?skillSearch=vide",
    );
    refresh();
    await visible("studio-btn-effacer-le-filtre" + err);
    hit("effacer-le-filtre" + err);
    await waitFor(() => {
      expect(bus.queries(op).at(-1)?.request.payload.query).toBe("");
    });
    await act(async () => {
      await Promise.resolve();
      done();
    });
    expect(bus.queries(op).map((x) => x.request.payload.query)).toEqual(["vide", "vide", ""]);
    expect(url("skillSearch")).toBeNull();
    expect(
      target(op === "SearchSkills" ? "resume-skill-draft-" + X : "role-validate-and-publish-" + R),
    ).toBeVisible();
  },
);
it.each(pages)(
  "RE08 [216 226] un curseur inchangé sur $kind doit désactiver la progression ou signaler la fin",
  async ({ op, end, item }) => {
    const { bus } = await mount({
      queries: { [op]: q({ items: [item], next_cursor: "identique" }) },
    });
    hit("page-suivante" + end);
    await rest();
    expect(bus.queries(op).map((x) => x.request.payload.opaque_cursor)).toEqual([
      undefined,
      "identique",
    ]);
    const next = screen.queryByTestId("studio-btn-page-suivante" + end);
    if (next) fireEvent.click(next);
    await rest();
    expect(bus.queries(op)).toHaveLength(2);
    expect(next?.hasAttribute("disabled") ?? true).toBe(true);
  },
);
it("RE09 [244] annuler un retour navigateur vers un autre brouillon restaure aussi la bonne adresse pour F5", async () => {
  const { bus } = await mount({}, "/skills?draft=" + X);
  await waitFor(() => {
    expect(text()).toHaveValue("Première version");
  });
  edit(text(), "Texte local");
  history.replaceState(null, "", "/skills?draft=" + Y);
  act(() => {
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await visible(confirm);
  click(confirm + "-cancel");
  expect(text()).toHaveValue("Texte local");
  expect(bus.queries("GetSkillDraft").at(-1)?.request.payload.draft_id).toBe(X);
  expect(url("draft")).toBe(X);
});
it("RE10 [245] changer de projet pendant la confirmation ne doit pas transmettre la référence précédente au second projet", async () => {
  const { bus, show } = await mount({
    queries: { SearchSkills: (r) => q({ items: r.project_id === A ? [published] : [] }) },
  });
  const field = target("studio-input-item-l1399");
  fireEvent.click(present(present(field.closest("details")).querySelector("summary")));
  hit("deprecier-la-version");
  await visible(lifecycle);
  show(Y);
  await rest();
  const button = screen.queryByTestId(lifecycle + "-confirm");
  if (button) fireEvent.click(button);
  await rest();
  expect(bus.queries("SearchSkills").at(-1)?.request.project_id).toBe(Y);
  expect(
    bus
      .commands("DeprecateSkillVersion")
      .some((x) => x.request.project_id === Y && x.request.aggregate_id === V),
  ).toBe(false);
});

it.each(["propre", "modifié"])(
  "RE11 [210 234 244] partir d’un brouillon %s pour ouvrir une fiche neuve retire la cible active et son reçu",
  async (status) => {
    const { bus } = await mount({}, "/skills?draft=" + X + "&receipt=" + R);
    await waitFor(() => {
      expect(text()).toHaveValue("Première version");
    });
    if (status === "modifié") edit(text(), "Texte de travail");
    click("skill-draft-editor-btn-nouveau-brouillon");
    if (status === "modifié") {
      await visible(confirm);
      click(confirm + "-confirm");
    }
    await waitFor(() => {
      expect(url("draft")).toBeNull();
    });
    expect(url("receipt")).toBeNull();
    expect(text()).not.toHaveValue("Première version");
    expect(bus.commands("SaveSkillDraft")).toHaveLength(0);
  },
);
it("RE12 [210 244] suivre les retours sans modification charge le document suivant et son reçu explicitement", async () => {
  const { bus } = await mount();
  for (const d of [X, Y]) {
    history.replaceState(null, "", "/skills?draft=" + d + "&receipt=" + R);
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await waitFor(() => {
      expect(text()).toHaveValue(d === X ? "Première version" : "Autre document");
    });
    expect(url("receipt")).toBe(R);
  }
  expect(bus.queries("GetSkillDraft").map((r) => r.request.payload.draft_id)).toEqual([X, Y]);
  expect(screen.queryByTestId(confirm)).toBeNull();
});

it.each(pages)(
  "RE13 [230 236] une panne sur $kind et une relecture conservent le filtre et les consignes en cours",
  async ({ op, retry, item }) => {
    let n = 0;
    const { bus } = await mount(
      { queries: { [op]: () => (++n === 1 ? busy() : q({ items: [item] })) } },
      "/skills?skillSearch=lecture&draft=" + X,
    );
    await waitFor(() => {
      expect(text()).toHaveValue("Première version");
    });
    edit(text(), "Saisie avant nouvelle lecture");
    click(retry);
    await rest();
    expect(text()).toHaveValue("Saisie avant nouvelle lecture");
    expect(url("skillSearch")).toBe("lecture");
    expect(bus.queries(op).map((x) => x.request.payload.query)).toEqual(["lecture", "lecture"]);
    expect(screen.queryByTestId(retry)).toBeNull();
  },
);
