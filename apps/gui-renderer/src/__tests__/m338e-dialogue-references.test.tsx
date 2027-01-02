// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { ChatReferencePicker } from "../spaces/chat/ChatReferencePicker";
import { FixtureTransport } from "../test/fixtureTransport";
import { setActiveLocale } from "../i18n";
const project = "41000000-0000-4000-8000-000000000033";
const q = (result: unknown) => ({ request_id: project, result, watermark: null });
const page = (items: unknown[], next_cursor: string | null = null) => q({ items, next_cursor });
const skill = (id: string) => ({
  id: "skill." + id,
  version_id: id,
  version: 3,
  status: "published",
});
const know = (id: string) => ({
  entry_id: id,
  title: "Ressource " + id,
  kind: "file",
  confidence: "inferred",
  freshness: "stale",
});
const work = (id: string) => ({
  workflow_id: "wf." + id,
  workflow_version_id: id,
  name: "Rapport " + id,
  version: 5,
  digest: "empreinte-numero-" + id,
  status: "published",
});
const el = (s: string) => screen.getByTestId("chat-ref-" + s);
const hit = async (s: string) => {
  await act(async () => {
    fireEvent.click(el(s));
    await Promise.resolve();
  });
};
const btn = (s: string) => screen.getByTestId("chat-reference-picker-btn-" + s);
const click = async (s: string) => {
  expect(btn(s)).toBeEnabled();
  await act(async () => {
    fireEvent.click(btn(s));
    await Promise.resolve();
  });
};
const links = ["workflows", "competences", "connaissance"];
function start(offline = false, repeat = false, solo = false) {
  let missing = offline,
    brokenMore = false;
  const b = new FixtureTransport({
    queries: {
      ListProjects: () => q([{ project_id: project, name: "Atlas" }]),
      ListWorkflows: (r) => {
        if (brokenMore && r.payload.opaque_cursor) throw new Error("Page absente");
        return r.payload.opaque_cursor
          ? page([work("w2")], repeat ? "w-c" : null)
          : page([work("w1")], "w-c");
      },
      SearchSkills: (r) => {
        if (missing || (brokenMore && r.payload.opaque_cursor)) throw new Error("Catalogue absent");
        if (r.payload.query) return page([skill("autre")]);
        return r.payload.opaque_cursor
          ? page([skill("s2")], repeat ? "s-c" : null)
          : page([skill("s1")], "s-c");
      },
      SearchKnowledge: (r) => {
        if (brokenMore && r.payload.opaque_cursor) throw new Error("Page absente");
        return r.payload.opaque_cursor
          ? q({
              items: [know("k2")],
              next_cursor: repeat ? "k-c" : null,
              limitations: ["Couverture locale"],
              freshness_status: "stale",
              coverage_status: "partial",
            })
          : page([know("k1")], "k-c");
      },
    },
  });
  const one = vi.fn<(ref: { attachment: { id: string } }) => void>(),
    many = vi.fn<(refs: readonly { attachment: { id: string } }[]) => void>(),
    close = vi.fn();
  const v = render(
    <ChatReferencePicker
      projectId={solo ? null : project}
      transport={b}
      onSelect={one}
      onSelectMany={many}
      onClose={close}
    />,
  );
  return {
    b,
    one,
    many,
    close,
    v,
    restore: () => {
      missing = false;
    },
    broken: (bad: boolean) => {
      brokenMore = bad;
    },
  };
}
it("R01 [278,280,282,283,284,285] · Quatre sources et trois secondes pages conservent leurs identités et versions", async () => {
  const x = start();
  await screen.findByTestId("chat-ref-checkbox-w1");
  for (const [group, ext, item] of [
    ["projects", null, project],
    ["workflows", "workflows", "w2"],
    ["skills", "competences", "s2"],
    ["knowledge", "connaissance", "k2"],
  ] as const) {
    await hit("filter-" + group);
    expect(el("filter-" + group)).toHaveAttribute("aria-pressed", "true");
    if (ext) await click("charger-plus-de-" + ext);
    await hit("checkbox-" + item);
    expect(el("checkbox-" + item)).toBeChecked();
  }
  await hit("filter-all");
  await hit("checkbox-s1");
  await hit("checkbox-s1");
  expect(el("checkbox-s1")).not.toBeChecked();
  expect(x.b.queries("ListWorkflows").at(-1)?.request.payload).toEqual({
    opaque_cursor: "w-c",
    page_size: 100,
  });
  expect(x.b.queries("SearchSkills").at(-1)?.request.payload).toEqual({
    opaque_cursor: "s-c",
    query: "",
    page_size: 25,
  });
  expect(x.b.queries("SearchKnowledge").at(-1)?.request.payload).toEqual({
    opaque_cursor: "k-c",
    query: "",
    page_size: 25,
  });
  await hit("confirm-multi");
  expect(x.many).toHaveBeenCalledOnce();
  expect(x.many.mock.calls[0]?.[0].map((r: { attachment: unknown }) => r.attachment)).toEqual([
    { kind: "project", id: project },
    { kind: "workflow_version", id: "w2", version: "5", digest: "empreinte-numero-w2" },
    { kind: "skill_version", id: "s2", version: "3" },
    { kind: "file", id: "k2" },
  ]);
});
it("R02 [281,286] · Le rejeu d’une source en erreur conserve la sélection des sources disponibles et ferme une fois", async () => {
  const x = start(true);
  await screen.findByTestId("chat-ref-checkbox-w1");
  await hit("checkbox-w1");
  x.restore();
  await click("reessayer-les-sources-en-ech");
  expect(el("checkbox-s1")).toBeVisible();
  expect(el("checkbox-w1")).toBeChecked();
  expect(x.b.queries("SearchSkills")).toHaveLength(2);
  expect(x.b.queries("ListWorkflows")).toHaveLength(1);
  await click("close");
  expect(x.close).toHaveBeenCalledOnce();
  expect(x.many).not.toHaveBeenCalled();
});
it("R03 [277] · Échap ferme sans engager une référence en cours de choix", async () => {
  const user = userEvent.setup(),
    x = start();
  await screen.findByTestId("chat-ref-checkbox-s1");
  await user.click(el("checkbox-s1"));
  await user.keyboard("{Escape}");
  expect(x.close).toHaveBeenCalledOnce();
  expect(x.many).not.toHaveBeenCalled();
});
it("R04 [279] · Rechercher et valider une référence précise au clavier", async () => {
  const x = start();
  await screen.findByTestId("chat-ref-checkbox-w1");
  const user = userEvent.setup();
  const input = screen.getByRole("combobox");
  await user.type(input, "Rapport w1");
  await user.keyboard("{ArrowDown}{Enter}");
  expect(x.one).toHaveBeenCalledOnce();
  expect(x.one.mock.calls[0]?.[0].attachment.id).toBe("w1");
});
it("R05 · Une recherche suivante ne fait pas perdre l’objet déjà coché", async () => {
  const x = start();
  await screen.findByTestId("chat-ref-checkbox-s1");
  await hit("checkbox-s1");
  const input = screen.getByRole("combobox");
  fireEvent.change(input, { target: { value: "autre" } });
  await screen.findByTestId("chat-ref-checkbox-autre");
  await hit("checkbox-autre");
  expect(el("confirm-multi")).toHaveTextContent("2");
  await hit("confirm-multi");
  expect(
    x.many.mock.calls[0]?.[0].map((r: { attachment: { id: string } }) => r.attachment.id),
  ).toEqual(["s1", "autre"]);
});
it("R06 · Une recherche par identifiant de workflow retrouve la référence de sa version", async () => {
  start();
  await screen.findByTestId("chat-ref-checkbox-w1");
  const field = screen.getByRole("combobox");
  fireEvent.change(field, { target: { value: "wf.w1" } });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 260));
  });
  expect(screen.queryByTestId("chat-ref-checkbox-w1")).not.toBeNull();
});
it("R07 · Deux pages adjacentes présentant le même curseur de workflow interrompent la relance", async () => {
  const x = start(false, true);
  await screen.findByTestId("chat-ref-checkbox-w1");
  await click("charger-plus-de-workflows");
  expect(el("checkbox-w2")).toBeVisible();
  expect(x.b.queries("ListWorkflows")).toHaveLength(2);
  expect(screen.queryByTestId("chat-reference-picker-btn-charger-plus-de-workflows")).toBeNull();
});
it("R08 · La description des connaissances est en anglais sous EN", async () => {
  setActiveLocale("en", { persist: false });
  start();
  await screen.findByTestId("chat-ref-checkbox-k1");
  expect(el("checkbox-k1").closest("li")).not.toHaveTextContent("Connaissance");
});
it("R09 · Filtrer les compétences ne propose pas de paginer une source invisible", async () => {
  start();
  await screen.findByTestId("chat-ref-checkbox-k1");
  await hit("filter-skills");
  expect(screen.queryByTestId("chat-ref-checkbox-w1")).toBeNull();
  expect(screen.queryByTestId("chat-reference-picker-btn-charger-plus-de-workflows")).toBeNull();
});
it("R10 · Les trois échecs de pagination peuvent être repris par source", async () => {
  const x = start();
  await screen.findByTestId("chat-ref-checkbox-w1");
  x.broken(true);
  for (const name of links) await click("charger-plus-de-" + name);
  expect(
    screen.getByTestId("chat-reference-picker-alert-impossible-de-charger-la-pag"),
  ).toBeVisible();
  x.broken(false);
  for (const name of links) await click("charger-plus-de-" + name);
  for (const name of ["k2", "w2", "s2"]) expect(el("checkbox-" + name)).toBeVisible();
  expect(
    screen.queryByTestId("chat-reference-picker-alert-impossible-de-charger-la-pag"),
  ).toBeNull();
});
it("R11 · La portée personnelle n’appelle que les compétences", async () => {
  const x = start(false, false, true);
  await screen.findByTestId("chat-ref-checkbox-s1");
  expect(x.b.queries("SearchSkills")[0]?.request.project_id).toBeNull();
  expect(x.b.queries("SearchKnowledge")).toHaveLength(0);
  expect(x.b.queries("ListProjects")).toHaveLength(0);
  expect(x.b.queries("ListWorkflows")).toHaveLength(0);
});
