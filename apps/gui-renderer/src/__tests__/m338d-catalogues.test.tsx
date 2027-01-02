// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AutomationsSpace } from "../spaces/AutomationsSpace";
import type { GuiCommandInput, CommandReceipt, GuiQueryInput } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";
const id = (n: number) => "75000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1);
const q = (result: unknown) => ({ result, request_id: id(6) });
function receipt(c: GuiCommandInput): CommandReceipt {
  return {
    command_id: c.command_id,
    receipt_id: id(7),
    state: "completed",
    aggregate_id: c.aggregate_id,
    event_cursor: { stream_id: id(8), sequence: 9 },
    accepted_at: "2027-01-01T10:00:00Z",
    new_revision: c.expected_revision + 1,
    operation_id: null,
    result_ref: "guided-draft:" + c.aggregate_id,
  };
}
const blank = q({ profiles: [], next_after_profile_id: null });
const previous = location.href;
beforeEach(() => {
  history.replaceState(null, "", "/workflows?tab=automations");
});
afterEach(() => {
  history.replaceState(null, "", previous);
});
const tpls = [
  {
    template_id: "template.reconcile-csv",
    version: 1,
    mode: "forbidden",
    label: "Rapprochement fournisseurs",
  },
  { template_id: "template.replay-rows", version: 1, mode: "forbidden", label: "Relevé de mars" },
  {
    template_id: "template.dev-feature",
    version: 1,
    mode: "supervised",
    label: "Publication du lot",
  },
];
const entry = {
  profile_id: id(12),
  profile_version: 2,
  profile_version_ref: id(13),
  provider_kind: "litellm",
  model: "gemini-3.5-flash-lite",
  qualification: "qualified",
  placement_class: "self_hosted_private",
  data_locality: "approved_remote",
};
function setup(
  profiles: (r: GuiQueryInput) => ReturnType<typeof q> = () => blank,
  templates: () => ReturnType<typeof q> = () => q(tpls),
) {
  const t = new FixtureTransport({
    queries: {
      ListGuidedTemplates: templates,
      ListProviderProfiles: profiles,
      GetGuidedSetupDraft: (r) => q({ draft_id: r.payload.draft_id, revision: 1, state: "draft" }),
      GetProject: q({ project_id: A, name: "Atlas", sources: [], repositories: [] }),
      SearchAutomations: q({ items: [] }),
    },
    commands: { CreateGuidedSetupDraft: receipt, SaveGuidedSetupDraft: receipt },
  });
  render(<AutomationsSpace transport={t} projectId={A} showParityDrawer={false} />);
  return t;
}
const el = (s: string) => screen.getByTestId("automations-" + s);
const picker = (s: string) => screen.getByTestId("guided-template-picker-" + s);
const search = (text: string) =>
  fireEvent.change(picker("input-item-l72"), { target: { value: text } });
async function click(element: HTMLElement) {
  expect(element).toBeEnabled();
  await act(async () => {
    fireEvent.click(element);
    await Promise.resolve();
  });
}
const hit = (suffix: string) => click(el("btn-" + suffix));
const save = "enregistrer-et-continuer";
async function configure() {
  await screen.findByText("Rapprochement fournisseurs");
  await hit(save);
  fireEvent.click(screen.getByRole("button", { name: /Étape 3 /i }));
  fireEvent.change(el("select-item-l2824"), { target: { value: "supervised" } });
}
it("CT01 · Reprendre le catalogue puis choisir un gabarit accentué en conservant la bonne identité", async () => {
  let offline = true;
  const t = setup(undefined, () => {
    if (offline) throw new Error("Catalogue indisponible");
    return q(tpls);
  });
  const retry = await screen.findByTestId("guided-template-picker-query-item-l93-retry");
  offline = false;
  await click(retry);
  search("  releve de mars ");
  expect(screen.getByTestId("guided-template-hidden-selection")).toBeInTheDocument();
  expect(el("btn-" + save)).toBeDisabled();
  await click(picker("btn-choisir"));
  await hit(save);
  expect(t.commands("CreateGuidedSetupDraft")[0]?.request.payload.template_id).toBe(
    "template.replay-rows",
  );
});
it("CT02 · Un filtre sans correspondance revient à la sélection, puis la recherche courante se vide", async () => {
  const t = setup();
  await screen.findByText("Rapprochement fournisseurs");
  search("inconnu-12");
  expect(el("btn-" + save)).toBeDisabled();
  await click(picker("btn-effacer-le-filtre"));
  expect(picker("input-item-l72")).toHaveValue("");
  search("publication du lot");
  await click(picker("btn-effacer-la-recherche"));
  expect(picker("input-item-l72")).toHaveValue("");
  search("relevé de mars");
  await click(picker("btn-visible-action-tpl-label"));
  await hit(save);
  expect(t.commands("CreateGuidedSetupDraft")[0]?.request.payload.template_id).toBe(
    "template.replay-rows",
  );
});
it("CT03 · Retirer une sélection masquée ne doit pas sauvegarder silencieusement le premier modèle", async () => {
  const t = setup();
  await screen.findByText("Rapprochement fournisseurs");
  search("inconnu-24");
  await click(picker("btn-retirer-la-selection-hors-fi"));
  expect(el("btn-" + save)).toBeDisabled();
  await click(picker("btn-effacer-le-filtre-2"));
  expect(el("btn-" + save)).toBeDisabled();
  expect(t.commands("CreateGuidedSetupDraft")).toHaveLength(0);
});
it("CT04 · Les préférences avancées se replient puis la fermeture au clavier conserve le document", async () => {
  const t = setup();
  await screen.findByText("Rapprochement fournisseurs");
  const details = screen.getByTestId("guided-technical-details");
  fireEvent.click(el("disclosure-technical-details"));
  expect(details).toHaveAttribute("open");
  fireEvent.click(el("disclosure-technical-details"));
  expect(details).not.toHaveAttribute("open");
  await hit(save);
  fireEvent.change(el("input-item-l2778"), { target: { value: "Condition nouvelle" } });
  await hit("nouvelle-preparation");
  const dialog = await screen.findByTestId("guided-new-draft-confirm-dialog");
  // L’ouverture de React Aria et le transfert de focus sont deux étapes distinctes.
  await waitFor(() => {
    expect(dialog.contains(document.activeElement)).toBe(true);
  });
  await userEvent.setup().keyboard("{Escape}");
  await waitFor(() => {
    expect(screen.queryByTestId("guided-new-draft-confirm-dialog")).toBeNull();
  });
  expect(el("input-item-l2778")).toHaveValue("Condition nouvelle");
  expect(t.commands("SaveGuidedSetupDraft")).toHaveLength(0);
});
it("CT05 · Après erreur de lecture du projet, relire les deux portées et transmettre la bonne version de profil", async () => {
  let offline = true;
  const t = setup((r) => {
    if (r.project_id && offline) throw new Error("Projet temporairement indisponible");
    return r.project_id ? q({ profiles: [entry], next_after_profile_id: null }) : blank;
  });
  await configure();
  await screen.findByTestId("guided-profiles-error");
  offline = false;
  await hit("reessayer-la-lecture-des-pro");
  const user = userEvent.setup();
  await user.click(el("field-profil-fournisseur-toggle"));
  await user.click(await screen.findByRole("option", { name: /gemini-3.5-flash-lite/ }));
  await hit("sauvegarder-le-brouillon");
  expect(t.commands("SaveGuidedSetupDraft")[0]?.request.payload.provider_profile_ref).toBe(
    entry.profile_version_ref,
  );
  const scopes = t.queries("ListProviderProfiles").map((c) => c.request.project_id);
  expect(scopes.filter((p) => p === A).length).toBeGreaterThanOrEqual(2);
  expect(scopes.filter((p) => p === null).length).toBeGreaterThanOrEqual(2);
});
it("CT06 · Le bouton de continuation lit la page 21 sans recommencer les vingt premières", async () => {
  let n = 0;
  const t = setup((r) =>
    r.project_id
      ? q({
          profiles: n === 20 ? [entry] : [],
          next_after_profile_id: ++n > 20 ? null : id(100 + n),
        })
      : blank,
  );
  await configure();
  await screen.findByTestId("guided-profiles-truncated-note");
  expect(n).toBe(20);
  await hit("charger-plus-de-profils");
  expect(n).toBe(21);
  expect(screen.queryByTestId("guided-profiles-truncated-note")).toBeNull();
  const reads = t.queries("ListProviderProfiles").filter((c) => c.request.project_id === A);
  expect(reads.at(-1)?.request.payload.after_profile_id).toBe(id(120));
  const user = userEvent.setup();
  await user.click(el("field-profil-fournisseur-toggle"));
  expect(await screen.findByRole("option", { name: /gemini-3.5-flash-lite/ })).toBeVisible();
});
it("CT07 · Une répétition de curseur de profil ne vaut pas une lecture complète", async () => {
  const t = setup((r) =>
    r.project_id ? q({ profiles: [entry], next_after_profile_id: id(95) }) : blank,
  );
  await configure();
  await waitFor(() => {
    expect(
      t.queries("ListProviderProfiles").filter((c) => c.request.project_id === A),
    ).toHaveLength(2);
  });
  await act(async () => {
    await Promise.resolve();
  });
  const warning =
    screen.queryByTestId("guided-profiles-truncated-note") ??
    screen.queryByTestId("guided-profiles-error");
  expect(warning !== null).toBe(true);
});
it("CT08 · Quand le chargement supplémentaire échoue, la reprise doit conserver le curseur de projet", async () => {
  let n = 0;
  const t = setup((r) => {
    if (!r.project_id) return blank;
    ++n;
    if (n === 21) throw new Error("Page suivante non lue");
    return q({ profiles: [], next_after_profile_id: n > 20 ? null : id(120 + n) });
  });
  await configure();
  await screen.findByTestId("guided-profiles-truncated-note");
  await hit("charger-plus-de-profils");
  expect(n).toBe(21);
  expect(screen.getByTestId("guided-profiles-truncated-note")).toBeInTheDocument();
  await hit("charger-plus-de-profils");
  const cursors = t
    .queries("ListProviderProfiles")
    .filter((c) => c.request.project_id === A)
    .map((c) => c.request.payload.after_profile_id);
  expect(cursors.slice(-2)).toEqual([id(140), id(140)]);
});
