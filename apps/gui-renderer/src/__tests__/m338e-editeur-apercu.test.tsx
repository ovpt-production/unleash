// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, afterEach } from "vitest";
import { AutomationsSpace } from "../spaces/AutomationsSpace";
import { saveGuidedDraftSnapshot, getLastGuidedDraftId } from "../ipc/guidedSetupSession";
import { FixtureTransport } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Élément attendu dans le scénario de test.");
  return value;
}

const id = (n: number) => "71000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  X = id(2),
  Y = id(3),
  template = "template.reconcile-csv";
const q = (result: unknown) => ({ result, request_id: id(7), watermark: null });
const receipt = (x: GuiCommandInput, state: CommandReceipt["state"]): CommandReceipt => ({
  aggregate_id: x.aggregate_id,
  command_id: x.command_id,
  receipt_id: id(9),
  state,
  accepted_at: "2026-07-14T08:00:00Z",
  new_revision: 2,
  result_ref: "guided-draft:" + x.aggregate_id,
  operation_id: null,
  event_cursor: { stream_id: id(5), sequence: 18 },
});
const url = (draft: string, step: number) =>
  "/workflows/automations?autoStep=" + String(step) + "&autoDraft=" + draft;
const btn = (s: string) => screen.getByTestId("automations-btn-" + s);
const check = "aller-a-l-etape-3-verifier",
  save = "sauvegarder-le-brouillon-2",
  change = "Corrections de juin";
const goal = () => screen.getByTestId("automations-input-item-l2584");
const pop = async (draft: string, step: number) => {
  history.replaceState(null, "", url(draft, step));
  await act(async () => {
    window.dispatchEvent(new PopStateEvent("popstate"));
    await Promise.resolve();
  });
};
const edit = () => fireEvent.change(goal(), { target: { value: change } });
async function mount(state: CommandReceipt["state"] = "completed", pause?: () => Promise<void>) {
  history.replaceState(null, "", url(X, 1));
  let rev = 1;
  const t = new FixtureTransport({
    queries: {
      ListGuidedTemplates: q([
        { template_id: template, mode: "forbidden", version: 1, status: "ready" },
      ]),
      SearchAutomations: q({ items: [] }),
      ListProviderProfiles: q({ profiles: [] }),
      GetGuidedSetupDraft: async (r) => {
        if (r.payload.draft_id === Y && pause) await pause();
        return q({
          project_id: A,
          draft_id: r.payload.draft_id,
          state: "draft",
          template_id: template,
          name: "Lot",
          goal: r.payload.draft_id === X ? (rev === 1 ? "Initial" : change) : "Autre",
          revision: rev,
          sources: ["/demo/mai.csv"],
          completion_criteria: ["Terminé"],
          parameters: {},
          model_policy: "forbidden",
        });
      },
      GetGuidedSetupValidation: () => {
        throw Object.assign(new Error("Aucun rapport"), { code: "NotFound" });
      },
    },
    commands: {
      SaveGuidedSetupDraft: (r) => {
        if (state === "completed") rev = 2;
        return receipt(r, state);
      },
    },
  });
  render(<AutomationsSpace transport={t} projectId={A} showParityDrawer={false} />);
  await waitFor(() => {
    expect(goal()).toHaveValue("Initial");
  });
  return t;
}
afterEach(() => {
  history.replaceState(null, "", "/");
});
it("AP01 [197] le retour sur l’aperçu sans validation ramène au contrôle et bloque l’application", async () => {
  const t = await mount();
  await pop(X, 4);
  fireEvent.click(btn(check));
  expect(new URL(location.href).searchParams.get("autoStep")).toBe("3");
  expect(btn("valider")).toBeEnabled();
  expect(t.commands("ApplyGuidedSetup")).toHaveLength(0);
  expect(t.commands("SaveGuidedSetupDraft")).toHaveLength(0);
});
it.each(["completed", "rejected", "blocked"] as const)(
  "AP02 [197 198] une sauvegarde %s dans l’aperçu ne vaut pas validation",
  async (state) => {
    const t = await mount(state);
    edit();
    await pop(X, 4);
    expect(screen.getByTestId("guided-preview-unsaved-warning")).toBeVisible();
    fireEvent.click(btn(save));
    await act(async () => {
      await Promise.resolve();
    });
    expect(t.commands("SaveGuidedSetupDraft")).toHaveLength(1);
    expect(present(t.commands("SaveGuidedSetupDraft")[0]).request).toMatchObject({
      project_id: A,
      aggregate_id: X,
      expected_revision: 1,
      payload: { goal: change },
    });
    expect(t.commands("ValidateGuidedSetup")).toHaveLength(0);
    expect(t.commands("ApplyGuidedSetup")).toHaveLength(0);
    if (state === "completed")
      expect(screen.queryByTestId("guided-preview-unsaved-warning")).toBeNull();
    else expect(screen.getByTestId("guided-preview-unsaved-warning")).toBeVisible();
    fireEvent.click(btn(check));
    if (state === "completed") expect(btn("valider")).toBeEnabled();
    else expect(btn("valider")).toBeDisabled();
  },
);
it("AP03 [198] un retour au même brouillon sans changer de cible conserve la saisie entre étapes", async () => {
  const t = await mount();
  edit();
  await pop(X, 4);
  await pop(X, 1);
  expect(goal()).toHaveValue(change);
  expect(t.commands("SaveGuidedSetupDraft")).toHaveLength(0);
});
it.each(["ok", "panne"])(
  "AP04 [198] changer de brouillon via Retour doit sortir du chargement après la réponse distante %s",
  async (outcome) => {
    let finish!: () => void;
    const t = await mount(
      "completed",
      async () =>
        new Promise<void>((resolve, reject) => {
          finish = () => {
            if (outcome === "ok") resolve();
            else reject(new Error("Relecture interrompue"));
          };
        }),
    );
    await pop(X, 4);
    await pop(Y, 1);
    expect(screen.getByTestId("guided-resume-loading")).toBeVisible();
    expect(t.queries("GetGuidedSetupDraft").map((r) => r.request.payload.draft_id)).toEqual([X, Y]);
    await act(async () => {
      finish();
      await Promise.resolve();
    });
    expect(t.commands("SaveGuidedSetupDraft")).toHaveLength(0);
    expect(screen.queryByTestId("guided-resume-loading")).toBeNull();
    if (outcome === "ok") expect(goal()).toHaveValue("Autre");
    else expect(screen.getByTestId("guided-resume-error")).toBeVisible();
  },
);

const source = {
  project_id: A,
  draft_id: X,
  state: "draft",
  template_id: template,
  goal: "But serveur",
  name: "Bilan",
  revision: 1,
  parameters: {},
  sources: ["mai.csv"],
  completion_criteria: ["Terminé"],
  model_policy: "forbidden",
};
const snapshot = {
  draftId: X,
  projectId: A,
  templateId: template,
  name: "Local",
  goalText: "But local",
  completionCriteriaText: "À vérifier",
  sourcesText: "archive.csv",
  parametersJson: "{}",
  policyMode: "forbidden" as const,
  providerProfileRef: "",
  budgetMicrosText: "",
  policyRefsText: "",
  revision: 1,
  state: "draft" as const,
  contentHash: null,
  validationId: null,
  previewDigest: null,
};
async function restore(
  opts: {
    doc?: unknown;
    valid?: unknown;
    failed?: boolean;
    cache?: boolean;
    embedded?: boolean;
    target?: boolean;
  } = {},
) {
  const t = new FixtureTransport({
    queries: {
      ListGuidedTemplates: q([
        { template_id: template, version: 1, mode: "forbidden", status: "ready" },
        { template_id: "template.replay-rows", version: 1, mode: "forbidden", status: "ready" },
      ]),
      GetGuidedSetupDraft: () => {
        if (opts.failed) throw new Error("Lecture suspendue");
        return q(opts.doc ?? source);
      },
      GetGuidedSetupValidation: q(
        opts.valid ?? { status: "invalid", draft_revision: 1, diagnostics: [] },
      ),
      SearchAutomations: q({ items: [] }),
      ListProviderProfiles: q({ profiles: [] }),
    },
  });
  if (opts.cache) saveGuidedDraftSnapshot(t, snapshot);
  history.replaceState(
    null,
    "",
    opts.embedded || opts.target ? "/workflows/automations" : url(X, 1),
  );
  render(
    <AutomationsSpace
      transport={t}
      projectId={A}
      showParityDrawer={false}
      autoFocusHeading
      embeddedInOverview={!!opts.embedded}
      resumeDraft={
        opts.target
          ? { draftId: X, nonce: 1, templateVersionId: template + "@1", name: "Reprise" }
          : null
      }
    />,
  );
  await act(async () => {
    await Promise.resolve();
  });
  return t;
}
it.each(["valid", "invalid", "needs_prerequisites", "inattendu"])(
  "AP05 [197] le diagnostic %s explique le rapport et détermine si l’aperçu peut être rejoint",
  async (status) => {
    const t = await restore({
      valid: {
        validation_id: id(22),
        draft_id: X,
        draft_revision: 1,
        status,
        diagnostics: [
          null,
          { message: "Champ à compléter", severity: "observation", code: "EXEMPLE", path: "/data" },
        ],
        missing_prerequisites: status === "valid" ? [] : ["goal", "sources"],
      },
    });
    const diag = screen.getByTestId("guided-validation-diagnostics");
    expect(diag).toHaveTextContent("Champ à compléter");
    fireEvent.click(screen.getByTestId("automations-disclosure-references-techniques-de-val"));
    expect(diag).toHaveTextContent("EXEMPLE");
    await pop(X, 4);
    if (status === "valid")
      expect(screen.queryByTestId("guided-preview-validation-required")).toBeNull();
    else expect(btn(check)).toBeEnabled();
    expect(t.commands("ApplyGuidedSetup")).toHaveLength(0);
  },
);
it("AP06 [198] dupliquer la préparation conserve les champs mais détache la copie de la révision relue", async () => {
  const t = await restore();
  expect(goal()).toHaveValue(source.goal);
  fireEvent.click(btn("dupliquer-cette-preparation"));
  expect(screen.getByTestId("automations-input-item-l2570")).toHaveValue("Bilan (copie)");
  expect(goal()).toHaveValue(source.goal);
  expect(new URL(location.href).searchParams.has("autoDraft")).toBe(false);
  expect(t.commands("SaveGuidedSetupDraft")).toHaveLength(0);
});
it("AP07 [] la reprise explicite indisponible garde la copie déjà chargée et interdit une écriture prématurée", async () => {
  const t = await restore({ cache: true, target: true, failed: true });
  expect(screen.getByTestId("guided-resume-error")).toBeVisible();
  expect(goal()).toHaveValue("But local");
  expect(btn("enregistrer-et-continuer")).toBeDisabled();
  expect(t.commands("SaveGuidedSetupDraft")).toHaveLength(0);
});
it("AP08 [] l’accueil ne réutilise pas automatiquement une préparation déjà appliquée", async () => {
  const t = await restore({ cache: true, embedded: true, doc: { ...source, state: "applied" } });
  expect(t.queries("GetGuidedSetupDraft")).toHaveLength(1);
  expect(screen.queryByTestId("guided-resume-loading")).toBeNull();
  expect(getLastGuidedDraftId(t, A)).toBeNull();
  expect(goal()).not.toHaveValue("But serveur");
  expect(new URL(location.href).searchParams.has("autoDraft")).toBe(false);
});
it.each([{}, { revision: 0 }])(
  "AP09 [] aucune révision utilisable dans %j, ne pas annoncer un brouillon chargé",
  async (doc) => {
    const t = await restore({ doc });
    expect(t.queries("GetGuidedSetupValidation")).toHaveLength(0);
    expect(screen.queryByTestId("guided-resume-loading")).toBeNull();
    expect(screen.queryByTestId("automations-btn-dupliquer-cette-preparation")).toBeNull();
  },
);
it("AP10 [] rétablir les valeurs par défaut d’une reprise explicite incomplète sans recopier de paramètre inattendu", async () => {
  const t = await restore({
    target: true,
    doc: {
      name: null,
      goal: null,
      sources: null,
      completion_criteria: null,
      parameters: [],
      provider_profile_ref: null,
      budget_micros: null,
      policy_refs: null,
    },
  });
  expect(goal()).toHaveValue("");
  expect(screen.getByTestId("automations-input-item-l2570")).toHaveValue("");
  fireEvent.click(screen.getByTestId("automations-disclosure-technical-details"));
  expect(screen.getByTestId("automations-input-item-l2211")).toHaveValue("{}");
  expect(t.commands("CreateGuidedSetupDraft")).toHaveLength(0);
});
it("AP11 [] en l’absence de champs distants dans une reprise historique, conserver les valeurs de la copie locale", async () => {
  const t = await restore({ target: true, cache: true, doc: { state: "draft" } });
  expect(goal()).toHaveValue("But local");
  expect(screen.getByTestId("automations-input-item-l2570")).toHaveValue("Local");
  expect(present(t.queries("GetGuidedSetupValidation")[0]).request.payload).toMatchObject({
    draft_id: X,
    draft_revision: 1,
  });
});
it("AP12 [] la reprise depuis un lien vers un document sans titre ne doit pas montrer son UUID dans le nom", async () => {
  await restore({ doc: { ...source, name: X } });
  expect(screen.getByTestId("automations-input-item-l2570")).toHaveValue("");
  fireEvent.click(btn("dupliquer-cette-preparation"));
  expect(screen.getByTestId("automations-input-item-l2570")).toHaveValue("");
  expect(goal()).toHaveValue(source.goal);
});
it("AP13 [] une valeur autoDraft absente change d’étape sans lancer de nouvelle lecture", async () => {
  const t = await restore();
  history.replaceState(null, "", "/workflows/automations?autoStep=3");
  await act(async () => {
    await Promise.resolve();
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(t.queries("GetGuidedSetupDraft")).toHaveLength(1);
  expect(btn("valider")).toBeEnabled();
});
