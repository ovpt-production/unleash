// SPDX-License-Identifier: Apache-2.0
// Commandes simulées par FixtureTransport. Aucun envoi vers un service.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi, afterEach, beforeEach } from "vitest";
import { AutomationDataTools } from "../components/workflows/AutomationDataTools";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Élément attendu dans le scénario de test.");
  return value;
}

const id = (n: number) => "79000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  X = id(2),
  Y = id(3),
  V = id(4),
  R = id(5),
  D = id(6),
  E = id(7),
  W = id(8),
  Z = id(9),
  hash = "sha256:" + "a".repeat(64);
const q = (result: unknown) => ({ result, request_id: id(37), watermark: null });
const receipt = (x: GuiCommandInput, result_ref: string | null = null): CommandReceipt => ({
  aggregate_id: x.aggregate_id,
  command_id: x.command_id,
  receipt_id: id(9),
  state: "completed",
  accepted_at: "2026-07-14T08:00:00Z",
  new_revision: 3,
  result_ref,
  operation_id: null,
  event_cursor: { stream_id: id(5), sequence: 18 },
});
const key = (s: string) => "automation-data-tools-" + s;
const get = (s: string) => screen.getByTestId(key(s));
const input = (n: number) => get("input-item-l" + String(n)) as HTMLInputElement;
const btn = (s: string) => get("btn-" + s);
const hit = (s: string) => fireEvent.click(btn(s));
const edit = (el: Element, value: string) => fireEvent.change(el, { target: { value } });
const disclose = (s: string) => fireEvent.click(get("disclosure-" + s));
const detail = () => disclose("brouillon-publication-et-ref");
const refs = () => disclose("saisir-un-identifiant-techni");
const slot = async (s: string, v: string) => {
  const prefix = "field-" + s + "-";
  fireEvent.click(get(prefix + "toggle"));
  fireEvent.click(await screen.findByTestId(key(prefix + "option-" + v)));
};
const draftOption = "brouillon-a-evaluer-ou-publi";
const draft = async (x = X) => {
  detail();
  refs();
  edit(input(3101), x);
  await screen.findByTestId("draft-discovery-status");
};
const discovery = () => get("input-reference-de-decouverte-facu");
const data = (rev = R) => {
  disclose("options-avancees-schema-liai");
  edit(input(2512), rev);
};
const validate = "valider-donnees-csv",
  evaluate = "lancer-l-evaluation-sur-cibl",
  publish = "publier-la-version",
  check = "valider-le-brouillon-d-autom",
  create = "creer-brouillon-d-automatisa",
  newCopy = "creer-un-brouillon-avec-ce-r",
  accept = "reprendre-apres-etape-humain";
const target = (s: string) => edit(get("select-item-l2635"), s);
const acknowledge = () => fireEvent.click(get("toggle-item-l2720"));
const summary = "automation-evaluation-summary";
const row = { automation_id: "auto.bilan", version: 2, status: "published", mode: "replay" };
const draftRow = { ...row, status: "draft", draft_id: X, revision: 2, name: "Bilan trimestriel" };
const current = {
  project_id: A,
  entry_id: row.automation_id,
  revision: 2,
  state: "validated",
  discovery_receipt_id: D,
  validation_report_id: id(55),
};
const result = {
  evaluation_id: E,
  state: "completed",
  target_category: "fixture",
  model_dispatch_count: 0,
  model_denied_attempt_count: 0,
  data_revision_id: R,
  limitations: ["Exemple de juin"],
};
const rest = async () =>
  act(async () => {
    await Promise.resolve();
  });
async function mount(cfg: FixtureConfig = {}) {
  const chosen = vi.fn();
  const bus = new FixtureTransport({
    queries: {
      SearchAutomations: (r) => q({ items: r.payload.status === "draft" ? [draftRow] : [row] }),
      GetProject: q({
        project_id: A,
        name: "Factures",
        sources: [{ kind: "local", label: "Juin", path_or_uri: "data/juin.csv", read_only: true }],
        repositories: [],
      }),
      GetAutomationDataRevision: q({ data_revision_id: R, row_count: 1 }),
      GetAutomationVersion: q({
        automation_version_id: V,
        content_hash: hash,
        modes: [
          { automation_mode: "replay", workflow_version_id: W },
          { automation_mode: "supervised", workflow_version_id: Z },
        ],
      }),
      GetWorkflowVersion: (r) =>
        q({ workflow_version_id: r.payload.workflow_version_id, content_hash: hash }),
      GetAutomationDraft: (r) => q({ ...current, draft_id: r.payload.draft_id }),
      GetAutomationEvaluation: q(result),
      ...cfg.queries,
    },
    commands: {
      ImportAutomationData: (r) => receipt(r, "automation-data:" + R),
      ValidateAutomationData: (r) => receipt(r),
      CreateAutomationDraft: (r) => receipt(r),
      ValidateAutomationDraft: (r) => receipt(r),
      PublishAutomationVersion: (r) => receipt(r),
      AcceptStep: (r) => receipt(r),
      EvaluateAutomationDraft: (r) => receipt(r, "automation-evaluation:" + E),
      ...cfg.commands,
    },
  });
  const view = (p: string) => (
    <AutomationDataTools
      projectId={p}
      transport={bus}
      template="template.reconcile-csv"
      parameters={{ max_items: 25 }}
      goal="Rapport"
      modelPolicy="forbidden"
      setAutomationId={chosen}
    />
  );
  const ui = render(view(A));
  await rest();
  return {
    bus,
    chosen,
    show: (p: string) => {
      ui.rerender(view(p));
    },
  };
}
beforeEach(() => {
  history.replaceState(null, "", "/workflows/automations");
  sessionStorage.clear();
});
afterEach(() => {
  history.replaceState(null, "", "/");
  sessionStorage.clear();
});
it("AU01 [46 47 62 64 65] la version choisie et son mode ciblent le bon workflow et la même révision du fichier", async () => {
  const { bus } = await mount();
  await slot("version-a-examiner", "auto.bilan-2");
  await screen.findByTestId(key("field-mode-de-la-version-toggle"));
  expect(present(bus.queries("GetAutomationVersion")[0]).request).toMatchObject({
    project_id: A,
    payload: { entry_id: "auto.bilan", version: 2 },
  });
  await slot("mode-de-la-version", "supervised");
  await rest();
  expect(
    bus.queries("GetWorkflowVersion").map((r) => r.request.payload.workflow_version_id),
  ).toEqual([W, Z]);
  await slot("fichier-csv-du-projet", "data-juin.csv");
  hit("importer-donnees-csv");
  await screen.findByTestId("csv-revision-summary");
  expect(present(bus.commands("ImportAutomationData")[0]).request).toMatchObject({
    project_id: A,
    payload: { source: { kind: "project_file", path: "data/juin.csv" } },
  });
  await waitFor(() => {
    expect(btn(validate)).toBeEnabled();
  });
  hit(validate);
  await rest();
  expect(present(bus.commands("ValidateAutomationData")[0]).request.payload).toEqual({
    data_revision_id: R,
    automation_version_id: V,
    automation_mode: "supervised",
  });
  expect(
    bus.queries("GetAutomationDataRevision").map((r) => r.request.payload.data_revision_id),
  ).toEqual([R, R]);
});
it("AU02 [67 68 70 71 72 73 74 81] envoyer un rapprochement complet, en conservant les paramètres explicites", async () => {
  const { bus, chosen } = await mount();
  detail();
  await waitFor(() => {
    expect(discovery()).toBeVisible();
  });
  await slot("identifiant-du-brouillon", "auto.bilan");
  edit(discovery(), " " + D + " ");
  edit(get("input-source-csv-gauche"), " mai.csv ");
  expect(btn(create)).toBeDisabled();
  edit(get("input-source-csv-droite"), " juin.csv ");
  edit(get("input-colonne-de-rapprochement"), "facture");
  edit(get("input-colonnes-a-comparer"), " montant, , devise ");
  hit(create);
  await rest();
  const call = present(bus.commands("CreateAutomationDraft")[0]).request;
  expect(call).toMatchObject({
    project_id: A,
    expected_revision: 0,
    payload: {
      entry_id: "auto.bilan",
      origin_kind: "manual",
      discovery_receipt_id: D,
      supported_modes: ["replay"],
    },
  });
  expect(JSON.parse(String(call.payload.content))).toMatchObject({
    template_id: "template.reconcile-csv",
    goal: "Rapport",
    parameters: {
      left_source: "mai.csv",
      right_source: "juin.csv",
      join_key: "facture",
      compare_columns: ["montant", "devise"],
      max_items: 25,
    },
  });
  expect(chosen).toHaveBeenLastCalledWith(call.aggregate_id);
  detail();
  await waitFor(() => {
    expect(discovery()).not.toBeVisible();
  });
});
it("AU03 [68 69 75 82] choisir le brouillon par nom, valider la bonne révision puis joindre un reçu dans une copie", async () => {
  const { bus } = await mount({
    queries: {
      GetAutomationDraft: (r) =>
        q({ ...current, draft_id: r.payload.draft_id, discovery_receipt_id: null }),
    },
  });
  detail();
  await slot(draftOption, X);
  await screen.findByTestId("draft-discovery-status");
  expect(btn(newCopy)).toBeDisabled();
  hit(check);
  await rest();
  expect(present(bus.commands("ValidateAutomationDraft")[0]).request).toMatchObject({
    aggregate_id: X,
    expected_revision: 2,
    payload: {},
  });
  edit(discovery(), D);
  await waitFor(() => {
    expect(btn(newCopy)).toBeEnabled();
  });
  hit(newCopy);
  await rest();
  const copy = present(bus.commands("CreateAutomationDraft")[0]).request;
  expect(copy.aggregate_id).not.toBe(X);
  expect(copy.payload).toMatchObject({ entry_id: "auto.bilan", discovery_receipt_id: D });
});
it("AU04 [76 77 80 65] lecture explicite d’un UUID de brouillon et validation d’une version technique", async () => {
  const { bus } = await mount();
  detail();
  refs();
  await waitFor(() => {
    expect(input(3101)).toBeVisible();
  });
  edit(input(3101), "incomplet");
  expect(btn(check)).toBeDisabled();
  expect(bus.queries("GetAutomationDraft")).toHaveLength(0);
  edit(input(3101), X);
  await screen.findByTestId("draft-discovery-status");
  expect(present(bus.queries("GetAutomationDraft")[0]).request.payload).toEqual({ draft_id: X });
  refs();
  await waitFor(() => {
    expect(input(3101)).not.toBeVisible();
  });
  data();
  edit(input(3193), " " + V + " ");
  hit(validate);
  await rest();
  expect(present(bus.commands("ValidateAutomationData")[0]).request.payload).toEqual({
    data_revision_id: R,
    automation_version_id: V,
    automation_mode: "replay",
  });
});
it.each(["", "0", "-1", "1.5", "9007199254740993"])(
  "AU05 [78 79 84] refuser la révision %s puis accepter une seule fois la bonne étape et sa révision",
  async (value) => {
    const { bus } = await mount();
    detail();
    const step = get("input-format-uuid-requis-ex-550e84"),
      rev = get("input-la-revision-de-l-etape-doit");
    edit(step, "incomplet");
    edit(rev, "7");
    expect(btn(accept)).toBeDisabled();
    edit(rev, value);
    edit(step, X);
    expect(btn(accept)).toBeDisabled();
    edit(rev, "7");
    hit(accept);
    await rest();
    expect(bus.commands("AcceptStep")).toHaveLength(1);
    expect(present(bus.commands("AcceptStep")[0]).request).toMatchObject({
      project_id: A,
      aggregate_id: X,
      expected_revision: 7,
    });
  },
);
it.each(["fixture", "test_service"])(
  "AU06 [63 66 85 86] évaluer le brouillon en mémoire pour %s, lire les détails puis écarter le bilan ancien",
  async (mode) => {
    const { bus } = await mount({
      queries: { GetAutomationEvaluation: q({ ...result, target_category: mode }) },
    });
    await draft();
    data();
    target(mode);
    if (mode !== "fixture") {
      expect(btn(evaluate)).toBeDisabled();
      acknowledge();
      expect(btn(evaluate)).toBeEnabled();
    }
    hit(evaluate);
    const card = await screen.findByTestId(summary);
    expect(card).toHaveTextContent("Exemple de juin");
    expect(present(bus.commands("EvaluateAutomationDraft")[0]).request).toMatchObject({
      project_id: A,
      aggregate_id: X,
      expected_revision: 2,
      payload: {
        data_revision_id: R,
        target: mode,
        dry_run: mode === "fixture",
        explicit_real_target_confirmed: mode !== "fixture",
      },
    });
    expect(present(bus.queries("GetAutomationEvaluation")[0]).request.payload).toEqual({
      evaluation_id: E,
    });
    await waitFor(() => {
      expect(btn(check)).toBeEnabled();
    });
    if (mode !== "fixture")
      expect(await screen.findByTestId(key("toggle-item-l2720"))).not.toBeChecked();
    disclose("details-techniques-de-l-eval");
    await waitFor(() => {
      expect(screen.getByText(/eval=/)).toBeVisible();
    });
    expect(screen.getByText(/eval=/)).toHaveTextContent(E);
    expect(screen.getByText(/eval=/)).toHaveTextContent(R);
    edit(input(2512), Y);
    expect(screen.getByTestId("evaluation-stale-badge")).toBeVisible();
    hit("masquer-ce-bilan-anterieur");
    expect(screen.queryByTestId(summary)).toBeNull();
    expect(bus.commands("EvaluateAutomationDraft")).toHaveLength(1);
  },
);
it("AU07 [83] la publication reprend la dernière version de la bonne entrée au-delà de la première page", async () => {
  const { bus } = await mount({
    queries: {
      SearchAutomations: (r) =>
        r.payload.status === "draft"
          ? q({ items: [draftRow] })
          : !r.payload.query
            ? q({ items: [row] })
            : r.payload.opaque_cursor
              ? q({
                  items: [
                    { ...row, version: 7 },
                    { ...row, automation_id: "auto.autre", version: 31 },
                  ],
                })
              : q({ items: [{ ...row, status: "draft", version: 19 }], next_cursor: "suite" }),
      GetAutomationDraft: q({ ...current, draft_id: X, evaluation_passed: true }),
    },
  });
  await draft();
  hit(publish);
  await rest();
  expect(
    bus
      .queries("SearchAutomations")
      .filter((x) => x.request.payload.query === "auto.bilan" && !x.request.payload.status)
      .map((x) => x.request.payload.opaque_cursor),
  ).toEqual([undefined, "suite"]);
  expect(present(bus.commands("PublishAutomationVersion")[0]).request).toMatchObject({
    aggregate_id: X,
    project_id: A,
    expected_revision: 2,
    payload: { expected_previous_version: 7 },
  });
});
it.each(["published", "archived", "discarded"])(
  "AU08 [82 83] ne pas évaluer, revalider ou publier un brouillon %s",
  async (state) => {
    await mount({
      queries: {
        GetAutomationDraft: q({ ...current, state, draft_id: X, evaluation_passed: true }),
      },
    });
    await draft();
    for (const key of [publish, check, evaluate]) expect(btn(key)).toBeDisabled();
  },
);
it("AU09 [83] un catalogue tronqué à 20 pages empêche toute publication spéculative", async () => {
  let page = 0;
  const { bus } = await mount({
    queries: {
      SearchAutomations: (r) =>
        r.payload.query === "auto.bilan" && !r.payload.status
          ? q({ items: [row], next_cursor: String(++page) })
          : q({ items: [] }),
      GetAutomationDraft: q({ ...current, draft_id: X, evaluation_passed: true }),
    },
  });
  await draft();
  hit(publish);
  await screen.findByTestId("publish-version-warning");
  expect(page).toBe(20);
  expect(bus.commands("PublishAutomationVersion")).toHaveLength(0);
});
it.each([{ evaluation_id: Y }, { data_revision_id: Y }, { target_category: "test_service" }])(
  "AU10 [66 83] une relecture incohérente (%j) ne doit pas rendre le brouillon publiable",
  async (patch) => {
    const { bus } = await mount({
      queries: { GetAutomationEvaluation: q({ ...result, ...patch }) },
    });
    await draft();
    data();
    expect(btn(publish)).toBeDisabled();
    hit(evaluate);
    await rest();
    expect(present(bus.queries("GetAutomationEvaluation")[0]).request.payload.evaluation_id).toBe(
      E,
    );
    await waitFor(() => {
      expect(btn(check)).toBeEnabled();
    });
    if (!(btn(publish) as HTMLButtonElement).disabled) {
      hit(publish);
      await rest();
    }
    expect(bus.commands("PublishAutomationVersion")).toHaveLength(0);
  },
);
it("AU11 [83] deux pressions pendant la résolution du catalogue ne doivent émettre qu’une publication", async () => {
  const release: (() => void)[] = [];
  const { bus } = await mount({
    queries: {
      GetAutomationDraft: q({ ...current, draft_id: X, evaluation_passed: true }),
      SearchAutomations: (r) =>
        r.payload.query === "auto.bilan" && !r.payload.status
          ? new Promise((resolve) => {
              release.push(() => {
                resolve(q({ items: [row] }));
              });
            })
          : q({ items: [row] }),
    },
  });
  await draft();
  hit(publish);
  hit(publish);
  expect(release.length).toBeGreaterThan(0);
  for (const done of release)
    await act(async () => {
      await Promise.resolve();
      done();
    });
  expect(bus.commands("PublishAutomationVersion")).toHaveLength(1);
});
it("AU12 [83] un curseur de résolution bloqué ne prouve pas la dernière version avant publication", async () => {
  let n = 0;
  const { bus } = await mount({
    queries: {
      GetAutomationDraft: q({ ...current, draft_id: X, evaluation_passed: true }),
      SearchAutomations: (r) =>
        r.payload.query === "auto.bilan" && !r.payload.status
          ? (() => {
              n++;
              return q({ items: [row], next_cursor: "constant" });
            })()
          : q({ items: [row] }),
    },
  });
  await draft();
  hit(publish);
  await rest();
  expect(n).toBeGreaterThanOrEqual(2);
  expect(bus.commands("PublishAutomationVersion")).toHaveLength(0);
});
it("AU13 [83] la fin de publication de X doit respecter une nouvelle sélection de version Y", async () => {
  let done!: () => void;
  const fresh = { ...row, automation_id: "auto.recette", version: 1 };
  const { bus } = await mount({
    queries: {
      GetAutomationDraft: (r) =>
        q({ ...current, draft_id: r.payload.draft_id, evaluation_passed: true }),
      SearchAutomations: (r) =>
        r.payload.query === "auto.bilan" && !r.payload.status
          ? new Promise((resolve) => {
              done = () => {
                resolve(q({ items: [row] }));
              };
            })
          : q({ items: [row, fresh, { ...row, version: 3 }] }),
    },
  });
  await draft();
  hit(publish);
  edit(input(3101), Y);
  await rest();
  expect(bus.queries("GetAutomationDraft").at(-1)?.request.payload.draft_id).toBe(Y);
  await slot("version-a-examiner", "auto.recette-1");
  await rest();
  expect(bus.queries("GetAutomationVersion").at(-1)?.request.payload.entry_id).toBe(
    fresh.automation_id,
  );
  await act(async () => {
    await Promise.resolve();
    done();
  });
  expect(present(bus.commands("PublishAutomationVersion")[0]).request.aggregate_id).toBe(X);
  await waitFor(() => {
    expect(btn(publish)).toBeEnabled();
  });
  expect(bus.queries("GetAutomationVersion").at(-1)?.request.payload.entry_id).toBe(
    fresh.automation_id,
  );
});
it("AU14 [85 83] le masquage d’un bilan périmé ne doit pas changer la décision de publication", async () => {
  await mount();
  await draft();
  data();
  hit(evaluate);
  await screen.findByTestId(summary);
  await waitFor(() => {
    expect(btn(check)).toBeEnabled();
  });
  edit(input(2512), Y);
  expect(screen.getByTestId("evaluation-stale-badge")).toBeVisible();
  const before = (btn(publish) as HTMLButtonElement).disabled;
  hit("masquer-ce-bilan-anterieur");
  expect((btn(publish) as HTMLButtonElement).disabled).toBe(before);
});
it("AU15 [66] après une première évaluation valide, une seconde réponse sans référence ne doit pas conserver le verdict précédent", async () => {
  let n = 0;
  const { bus } = await mount({
    commands: {
      EvaluateAutomationDraft: (r) => receipt(r, ++n === 1 ? "automation-evaluation:" + E : null),
    },
  });
  await draft();
  data();
  hit(evaluate);
  await screen.findByTestId(summary);
  await waitFor(() => {
    expect(btn(evaluate)).toBeEnabled();
  });
  hit(evaluate);
  await rest();
  expect(bus.commands("EvaluateAutomationDraft")).toHaveLength(2);
  expect(bus.queries("GetAutomationEvaluation")).toHaveLength(1);
  expect(screen.queryByTestId(summary)).toBeNull();
});

const createForm = "workflow-run-create-form-disclosure-preparer-une-execution";
const prepare = "workflow-run-preparation-fields-btn-preparer-l-execution-2";
const M = id(22),
  scopeHash = "sha256:" + "b".repeat(64);
async function combined(override: string | null) {
  const { bus } = await mount({
    queries: {
      ListMissions: q({
        items: [
          {
            project_id: A,
            mission_id: M,
            state: "active",
            owner_kind: "user",
            revision: 4,
            title: "Factures",
          },
        ],
      }),
      SearchEvents: q({
        items: [
          {
            event_type: "MissionAssigned",
            aggregate_id: M,
            project_id: A,
            aggregate_revision: 4,
            payload: { scope_ref: scopeHash },
          },
        ],
      }),
      GetRun: (r) =>
        q({
          project_id: A,
          run_id: r.payload.run_id,
          mission_id: M,
          purpose: "operational",
          workflow_version_id: W,
          definition_hash: hash,
          automation: { automation_version_id: V, data_revision_id: R, automation_mode: "replay" },
          plan: { mission_id: M, mission_revision: 4, scope_manifest_hash: scopeHash },
        }),
    },
    commands: { CreateRun: (r) => receipt(r) },
  });
  await slot("version-a-examiner", "auto.bilan-2");
  await screen.findByTestId(key("field-mode-de-la-version-toggle"));
  await slot("fichier-csv-du-projet", "data-juin.csv");
  hit("importer-donnees-csv");
  await screen.findByTestId("csv-revision-summary");
  if (override) {
    detail();
    edit(input(3193), override);
  }
  await waitFor(() => {
    expect(btn(validate)).toBeEnabled();
  });
  hit(validate);
  await rest();
  await waitFor(() => {
    expect(btn(validate)).toBeEnabled();
  });
  expect(
    present(bus.commands("ValidateAutomationData")[0]).request.payload.automation_version_id,
  ).toBe(override ?? V);
  const start = screen.queryByTestId(createForm);
  if (start) {
    fireEvent.click(start);
    await waitFor(() => {
      expect(screen.getByTestId(prepare)).toBeEnabled();
    });
    fireEvent.click(screen.getByTestId(prepare));
    await rest();
  }
  return bus;
}
it("AU16 [46 62 64 65] la validation suivie d’une préparation transmet une seule identité cohérente au formulaire d’exécution", async () => {
  const bus = await combined(null);
  expect(bus.commands("CreateRun")).toHaveLength(1);
  expect(present(bus.commands("CreateRun")[0]).request.payload.source).toEqual({
    kind: "automation_version",
    id: V,
    version: 2,
    digest: hash,
    automation_mode: "replay",
    data_revision_ref: R,
  });
  const open = await screen.findByTestId(
    "workflow-run-create-form-btn-consulter-l-execution-creee",
  );
  fireEvent.click(open);
  await waitFor(() => {
    expect(bus.queries("GetRun").length).toBeGreaterThan(1);
  });
  expect(
    bus
      .queries("GetRun")
      .every(
        (x) =>
          x.request.payload.run_id === present(bus.commands("CreateRun")[0]).request.aggregate_id,
      ),
  ).toBe(true);
});
it("AU17 [65 80] la version technique ne doit pas hériter du numéro et de l’empreinte d’une autre version", async () => {
  const bus = await combined(Y);
  expect(
    bus
      .queries("GetAutomationVersion")
      .every((x) => x.request.payload.entry_id === "auto.bilan" && x.request.payload.version === 2),
  ).toBe(true);
  expect(bus.commands("CreateRun").map((x) => x.request.payload.source)).not.toContainEqual(
    expect.objectContaining({ id: Y, version: 2, digest: hash }),
  );
});
it("AU18 [63 66] une révision changée après confirmation requiert une nouvelle confirmation avant toute commande", async () => {
  const { bus } = await mount();
  await draft();
  data();
  target("test_service");
  acknowledge();
  expect(btn(evaluate)).toBeEnabled();
  acknowledge();
  expect(btn(evaluate)).toBeDisabled();
  acknowledge();
  edit(input(2512), Y);
  expect(get("toggle-item-l2720")).not.toBeChecked();
  expect(btn(evaluate)).toBeDisabled();
  expect(bus.commands("EvaluateAutomationDraft")).toHaveLength(0);
});
it.each(["ok", "erreur"])(
  "AU19 [64] une relecture %s libérée après choix d’une autre révision ne doit pas la réinstaller",
  async (state) => {
    let finish!: () => void;
    const { bus } = await mount({
      queries: {
        GetAutomationDataRevision: () =>
          new Promise((resolve, reject) => {
            finish = () => {
              if (state === "ok") resolve(q({ data_revision_id: R, row_count: 5 }));
              else reject(new Error("Panne"));
            };
          }),
      },
    });
    await slot("fichier-csv-du-projet", "data-juin.csv");
    hit("importer-donnees-csv");
    await waitFor(() => {
      expect(finish).toBeDefined();
    });
    data(Y);
    await act(async () => {
      await Promise.resolve();
      finish();
    });
    expect(input(2512)).toHaveValue(Y);
    expect(screen.queryByTestId("csv-revision-summary")).toBeNull();
    expect(screen.queryByTestId(key("alert-lecture-revision-csv-impossi"))).toBeNull();
    expect(bus.commands("ImportAutomationData")).toHaveLength(1);
  },
);
it("AU20 [65] la réponse retardée à la validation ne rouvre pas les détails de l’ancienne révision", async () => {
  let finish!: () => void;
  const { bus } = await mount({
    queries: {
      GetAutomationDataRevision: () =>
        new Promise((resolve) => {
          finish = () => {
            resolve(q({ data_revision_id: R, row_count: 5 }));
          };
        }),
    },
  });
  data();
  detail();
  edit(input(3193), V);
  hit(validate);
  await waitFor(() => {
    expect(finish).toBeDefined();
  });
  edit(input(2512), Y);
  await act(async () => {
    await Promise.resolve();
    finish();
  });
  expect(input(2512)).toHaveValue(Y);
  expect(screen.queryByTestId("csv-revision-summary")).toBeNull();
  expect(present(bus.commands("ValidateAutomationData")[0]).request.payload.data_revision_id).toBe(
    R,
  );
});
it("AU21 [66 86] deux bilans successifs, le plus récent reste consultable après une erreur tardive sur le premier", async () => {
  let n = 0,
    fail!: () => void;
  const { bus } = await mount({
    commands: {
      EvaluateAutomationDraft: (r) => receipt(r, "automation-evaluation:" + (++n === 1 ? E : Y)),
    },
    queries: {
      GetAutomationEvaluation: (r) =>
        r.payload.evaluation_id === E
          ? new Promise((_res, rej) => {
              fail = () => {
                rej(new Error("Retard"));
              };
            })
          : q({ ...result, evaluation_id: Y, evaluation_run_id: W }),
    },
  });
  await draft();
  data();
  hit(evaluate);
  await waitFor(() => {
    expect(btn(evaluate)).toBeEnabled();
  });
  hit(evaluate);
  await screen.findByTestId(summary);
  await act(async () => {
    await Promise.resolve();
    fail();
  });
  disclose("details-techniques-de-l-eval");
  expect(screen.getByText(/eval=/)).toHaveTextContent(Y);
  expect(screen.getByText(/eval=/)).toHaveTextContent(W);
  expect(
    bus.queries("GetAutomationEvaluation").map((x) => x.request.payload.evaluation_id),
  ).toEqual([E, Y]);
  expect(screen.queryByTestId(key("alert-lecture-evaluation-impossibl"))).toBeNull();
});
it("AU22 [77] l’identifiant illisible du brouillon affiche l’alerte et ne laisse pas agir la sélection passée", async () => {
  const { bus } = await mount({
    queries: {
      GetAutomationDraft: (r) => {
        if (r.payload.draft_id === Y) throw new Error("Indisponible");
        return q({ ...current, draft_id: X });
      },
    },
  });
  await draft();
  expect(btn(check)).toBeEnabled();
  edit(input(3101), Y);
  await screen.findByTestId(key("alert-brouillon-indisponible-dans"));
  expect(btn(check)).toBeDisabled();
  expect(btn(evaluate)).toBeDisabled();
  expect(bus.commands("ValidateAutomationDraft")).toHaveLength(0);
});
it("AU23 [83] la panne de résolution sur catalogue déjà tronqué conserve le blocage de publication", async () => {
  let page = 0;
  const { bus } = await mount({
    queries: {
      SearchAutomations: (r) => {
        if (r.payload.status === "draft") return q({ items: [draftRow] });
        if (r.payload.query) throw new Error("Indisponible");
        return q({ items: [row], next_cursor: String(++page) });
      },
      GetAutomationDraft: q({ ...current, draft_id: X, evaluation_passed: true }),
    },
  });
  await screen.findByTestId("automation-catalog-truncated-warning");
  await draft();
  hit(publish);
  await screen.findByTestId("publish-version-warning");
  expect(page).toBe(20);
  expect(bus.commands("PublishAutomationVersion")).toHaveLength(0);
});
it("AU24 [83] une projection de brouillon dont la validation n’est pas réussie reste non publiable même après évaluation réussie", async () => {
  const { bus } = await mount({
    queries: {
      GetAutomationDraft: q({
        ...current,
        state: "draft",
        validation_status: "invalid",
        draft_id: X,
        evaluation_passed: true,
      }),
    },
  });
  await draft();
  expect(btn(publish)).toBeDisabled();
  expect(btn(check)).toBeEnabled();
  expect(bus.commands("PublishAutomationVersion")).toHaveLength(0);
});
it("AU25 [64] un import acquitté sans référence ne crée pas de révision factice", async () => {
  const { bus } = await mount({ commands: { ImportAutomationData: (r) => receipt(r) } });
  await slot("fichier-csv-du-projet", "data-juin.csv");
  hit("importer-donnees-csv");
  await rest();
  expect(bus.queries("GetAutomationDataRevision")).toHaveLength(0);
  expect(screen.queryByTestId("csv-revision-summary")).toBeNull();
  expect(btn(validate)).toBeDisabled();
});
