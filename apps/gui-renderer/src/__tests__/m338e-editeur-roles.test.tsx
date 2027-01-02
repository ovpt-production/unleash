// SPDX-License-Identifier: Apache-2.0
// L’atelier orchestre les messages en mémoire. Aucun appel de publication réel.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, afterEach, beforeEach } from "vitest";
import { StudioSpace } from "../spaces/StudioSpace";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Élément attendu dans le scénario de test.");
  return value;
}

const id = (n: number) => "88000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  R = id(2),
  S = id(3),
  D = id(4),
  B = id(5);
const q = (result: unknown) => ({ result, request_id: id(7), watermark: null });
const receipt = (
  x: GuiCommandInput,
  state: CommandReceipt["state"] = "completed",
  revision = x.expected_revision + 1,
): CommandReceipt => ({
  aggregate_id: x.aggregate_id,
  command_id: x.command_id,
  receipt_id: id(9),
  state,
  accepted_at: "2026-07-14T08:00:00Z",
  new_revision: revision,
  result_ref: null,
  operation_id: null,
  event_cursor: { stream_id: id(5), sequence: 18 },
});
// registry_studio.rs, validate_studio_draft. La validation produit un rapport sans changer la révision du brouillon.
const reportId = id(71);
const validatedReceipt = (r: GuiCommandInput): CommandReceipt => ({
  ...receipt(r, "completed", r.expected_revision),
  result_ref: "evaluation-report:" + reportId,
});
const base = { revision: 3, scope_kind: "project", namespace: A };
const skill = { ...base, skill_id: "skill.bilan", version_id: S, version: 2, status: "published" };
const role = { ...base, role_id: "role.bilan", version: 0, draft_id: R, status: "draft" };
const entry = {
  entry_id: D,
  title: "create",
  provenance: { source_kind: "discovery_receipt", observed_at_ms: 1798761600000 },
};
const get = (s: string) => screen.getByTestId(s);
const hit = (s: string) => fireEvent.click(get(s));
const quick = () => hit("role-validate-and-publish-" + R);
const panel = "role-draft-lifecycle-" + R;
const validate = "validate-role-draft-" + R,
  publish = "publish-role-draft-" + R,
  refresh = "studio-btn-actualiser-le-registre";
const create = "studio-btn-creer-le-brouillon-de-role";
const toggle = () => hit("studio-disclosure-valider-et-publier");
const rest = async () =>
  act(async () => {
    await Promise.resolve();
  });
const pick = async (key: string, value: string) => {
  const prefix = "studio-field-" + key + "-";
  hit(prefix + "toggle");
  fireEvent.click(await screen.findByTestId(prefix + "option-" + value));
};
const open = async () => {
  toggle();
  await waitFor(() => {
    expect(get(validate)).toBeVisible();
  });
};
const choose = async () => pick("recu-de-decouverte-pour-p0", D);
async function mount(cfg: FixtureConfig = {}) {
  const bus = new FixtureTransport({
    queries: {
      SearchSkills: q({ items: [skill] }),
      SearchRoles: q({ items: [role] }),
      SearchKnowledge: q({ items: [entry] }),
      GetEvaluationReport: q({
        evaluation_report_id: reportId,
        subject_kind: "role_draft",
        subject_id: R,
        draft_revision: 3,
        result: "passed",
      }),
      ...cfg.queries,
    },
    commands: {
      CreateRoleDraft: (r) => receipt(r),
      ValidateRole: validatedReceipt,
      PublishRoleVersion: (r) => receipt(r),
      RecordDiscoveryDecision: (r) => receipt(r),
      DiscoverResources: (r) => receipt(r),
      ...cfg.commands,
    },
  });
  const view = (p: string | null) => <StudioSpace transport={bus} projectId={p} />;
  const page = render(view(A));
  await rest();
  return {
    bus,
    show: (p: string | null) => {
      page.rerender(view(p));
    },
  };
}
async function configure() {
  fireEvent.click(screen.getByText("Nouveau rôle", { selector: "summary" }));
  await waitFor(() => {
    expect(get(create)).toBeVisible();
  });
  expect(get(create)).toBeDisabled();
  await pick("nom-du-role", "role.documenter");
  await pick("niveau-hierarchique", "n-1");
  await pick("competence-associee", "skill:project:" + A + ":skill.bilan-2");
  expect(get("role-selected-skill-summary")).toHaveTextContent(skill.skill_id);
  expect(get(create)).toBeEnabled();
}
beforeEach(() => {
  history.replaceState(null, "", "/skills");
  sessionStorage.clear();
});
afterEach(() => {
  sessionStorage.clear();
});
it("RO01 [219 220 221 222 223] publier manuellement la révision confirmée avec le reçu choisi et refermer la section", async () => {
  const { bus } = await mount();
  await open();
  expect(get(publish)).toBeDisabled();
  hit(validate);
  await waitFor(() => {
    expect(get(publish)).toBeEnabled();
  });
  expect(present(bus.commands("ValidateRole")[0]).request).toMatchObject({
    aggregate_id: R,
    project_id: A,
    expected_revision: 3,
  });
  await choose();
  hit(publish);
  await rest();
  expect(present(bus.commands("PublishRoleVersion")[0]).request).toMatchObject({
    aggregate_id: R,
    project_id: A,
    expected_revision: 3,
    payload: { discovery_receipt_id: D },
  });
  expect(get(panel)).toHaveAttribute("open");
  toggle();
  await waitFor(() => {
    expect(get(validate)).not.toBeVisible();
  });
  expect(get(panel)).not.toHaveAttribute("open");
});
it("RO02 [218] le raccourci publie directement un brouillon déjà validé si le reçu est sélectionné", async () => {
  const { bus } = await mount({
    queries: { SearchRoles: q({ items: [{ ...role, status: "validated" }] }) },
  });
  await open();
  await choose();
  quick();
  await rest();
  expect(bus.commands("ValidateRole")).toHaveLength(0);
  expect(bus.commands("DiscoverResources")).toHaveLength(0);
  expect(present(bus.commands("PublishRoleVersion")[0]).request).toMatchObject({
    aggregate_id: R,
    expected_revision: 3,
    payload: { discovery_receipt_id: D },
  });
});
it("RO03 [240 241 242 243] créer le brouillon de rôle avec la bonne version de compétence et le niveau choisi", async () => {
  const { bus } = await mount();
  await configure();
  hit(create);
  await rest();
  expect(bus.commands("CreateRoleDraft")).toHaveLength(1);
  const call = present(bus.commands("CreateRoleDraft")[0]).request;
  expect(call).toMatchObject({
    project_id: A,
    payload: { role_id: "role.documenter", skills: ["skill:project:" + A + ":skill.bilan@2"] },
  });
  expect(JSON.parse(String(call.payload.content))).toMatchObject({
    schema_version: "unleash.role.v1",
    role_id: "role.documenter",
    level: "N+1",
    entry_skill: { id: skill.skill_id, version: 2, scope: { kind: "project", owner_id: A } },
  });
});
it("RO04 [227 242 243] l’actualisation qui déprécie la compétence exacte bloque la création", async () => {
  let deprecated = false;
  const { bus } = await mount({
    queries: {
      SearchSkills: () =>
        q({ items: [{ ...skill, status: deprecated ? "deprecated" : "published" }] }),
    },
  });
  await configure();
  deprecated = true;
  hit(refresh);
  await screen.findByTestId("role-skill-ineligible-notice");
  expect(get(create)).toBeDisabled();
  expect(bus.commands("CreateRoleDraft")).toHaveLength(0);
});
it.each(["rejected", "blocked", "error"] as const)(
  "RO05 [221 223] le parcours manuel conserve la publication bloquée si la validation échoue (%s)",
  async (state) => {
    const { bus } = await mount({
      commands: {
        ValidateRole: (r) =>
          state === "error"
            ? Promise.reject(new Error("Interruption"))
            : receipt(r, state, r.expected_revision),
      },
    });
    await open();
    hit(validate);
    await rest();
    expect(bus.commands("ValidateRole")).toHaveLength(1);
    expect(get(publish)).toBeDisabled();
    expect(bus.commands("PublishRoleVersion")).toHaveLength(0);
  },
);
it("RO06 [218] la procédure automatique reprend la révision vérifiée, inchangée comme dans le service", async () => {
  const { bus } = await mount();
  quick();
  await rest();
  expect(present(bus.commands("DiscoverResources")[0]).request.payload).toMatchObject({
    query: role.role_id,
    resource_kind: "role",
  });
  expect(present(bus.commands("ValidateRole")[0]).request).toMatchObject({
    aggregate_id: R,
    expected_revision: 3,
  });
  const publishRequest = present(bus.commands("PublishRoleVersion")[0]).request;
  expect(publishRequest.payload.discovery_receipt_id).toBe(
    present(bus.commands("RecordDiscoveryDecision")[0]).request.aggregate_id,
  );
  expect(publishRequest.expected_revision).toBe(3);
});
it.each(["rejected", "blocked", "error"] as const)(
  "RO07 [218] le raccourci ne doit pas publier après validation en échec (%s)",
  async (state) => {
    const { bus } = await mount({
      commands: {
        ValidateRole: (r) =>
          state === "error"
            ? Promise.reject(new Error("Interruption"))
            : receipt(r, state, r.expected_revision),
      },
    });
    await open();
    await choose();
    quick();
    await rest();
    expect(bus.commands("ValidateRole")).toHaveLength(1);
    expect(bus.commands("PublishRoleVersion")).toHaveLength(0);
  },
);
it.each(["rejected", "blocked"] as const)(
  "RO08 [218] la publication ne doit pas utiliser une décision de découverte sans succès (%s)",
  async (state) => {
    const { bus } = await mount({
      queries: { SearchRoles: q({ items: [{ ...role, status: "validated" }] }) },
      commands: { RecordDiscoveryDecision: (r) => receipt(r, state) },
    });
    quick();
    await rest();
    const decision = present(bus.commands("RecordDiscoveryDecision")[0]).request.aggregate_id;
    expect(
      bus
        .commands("PublishRoleVersion")
        .some((x) => x.request.payload.discovery_receipt_id === decision),
    ).toBe(false);
  },
);
it("RO09 [218] double pression pendant la première commande, une seule séquence de création du reçu", async () => {
  const release: (() => void)[] = [];
  const { bus } = await mount({
    commands: {
      DiscoverResources: (r) =>
        new Promise<CommandReceipt>((resolve) => {
          release.push(() => {
            resolve(receipt(r));
          });
        }),
    },
  });
  quick();
  quick();
  expect(release.length).toBeGreaterThan(0);
  for (const done of release)
    await act(async () => {
      await Promise.resolve();
      done();
    });
  expect(bus.commands("RecordDiscoveryDecision")).toHaveLength(1);
  expect(bus.commands("PublishRoleVersion")).toHaveLength(1);
});
it("RO10 [242 243] le projet suivant sans cette compétence ne doit pas la réutiliser dans un nouveau brouillon", async () => {
  const { bus, show } = await mount({
    queries: { SearchSkills: (r) => q({ items: r.project_id === A ? [skill] : [] }) },
  });
  await configure();
  show(B);
  await rest();
  expect(bus.queries("SearchSkills").at(-1)?.request.project_id).toBe(B);
  hit(create);
  await rest();
  expect(
    bus
      .commands("CreateRoleDraft")
      .filter((x) => x.request.project_id === B && String(x.request.payload.content).includes(A)),
  ).toHaveLength(0);
});

it("RO11 [222 223] sélectionner un reçu de réutilisation puis retirer le choix avant publication ne transmet pas l’ancien reçu", async () => {
  const { bus } = await mount({
    queries: {
      SearchKnowledge: q({
        items: [
          {},
          entry,
          { ...entry, title: "reuse", entry_id: id(40) },
          { ...entry, title: "observe", entry_id: id(41) },
        ],
      }),
      SearchRoles: q({ items: [{ ...role, status: "validated" }] }),
    },
  });
  await open();
  await pick("recu-de-decouverte-pour-p0", id(40));
  expect(get("studio-field-recu-de-decouverte-pour-p0-input")).toHaveValue(
    "Réutilisation consignée",
  );
  hit("studio-field-recu-de-decouverte-pour-p0-clear");
  hit(publish);
  await rest();
  expect(present(bus.commands("PublishRoleVersion")[0]).request.payload).not.toHaveProperty(
    "discovery_receipt_id",
  );
});
it("RO12 [218] un rôle global déjà validé publie sa propre référence et ne demande aucun reçu de projet", async () => {
  const { bus, show } = await mount({
    queries: {
      SearchRoles: q({
        items: [{ ...role, status: "validated", namespace: "global", scope_kind: "global" }],
      }),
    },
  });
  show(null);
  await rest();
  await open();
  quick();
  await rest();
  expect(bus.commands("DiscoverResources")).toHaveLength(0);
  expect(present(bus.commands("PublishRoleVersion")[0]).request.aggregate_id).toBe(R);
});

it.each([
  ["manuel", "passed"],
  ["rapide", "passed"],
  ["manuel", "failed"],
  ["rapide", "failed"],
] as const)(
  "RO13 [218 221 223] parcours %s, une commande achevée et un rapport %s donnent la bonne décision de publication",
  async (path, verdict) => {
    const passed = verdict === "passed";
    // Le service associe le rapport à la fiche uniquement si le résultat métier est positif.
    let completed = false;
    const report = {
      evaluation_report_id: reportId,
      subject_kind: "role_draft",
      subject_id: R,
      draft_revision: 3,
      result: verdict,
      structural_validation: {
        passed,
        diagnostics: passed ? [] : [{ severity: "error", message: "Donnée obligatoire manquante" }],
      },
    };
    const { bus } = await mount({
      queries: {
        SearchRoles: () =>
          q({
            items: [
              {
                ...role,
                status: completed && passed ? "validated" : "draft",
                validation_report_id: completed && passed ? reportId : null,
              },
            ],
          }),
        GetRoleDraft: () =>
          q({
            draft_id: R,
            revision: 3,
            validation_report_id: completed && passed ? reportId : null,
          }),
        GetEvaluationReport: q(report),
      },
      commands: {
        ValidateRole: (r) => {
          completed = true;
          return validatedReceipt(r);
        },
      },
    });
    await open();
    await choose();
    if (path === "manuel") {
      hit(validate);
      await rest();
      if (!(get(publish) as HTMLButtonElement).disabled) {
        hit(publish);
        await rest();
      }
    } else {
      quick();
      await rest();
    }
    expect(completed).toBe(true);
    const validation = present(bus.commands("ValidateRole")[0]).request;
    expect(validation).toMatchObject({
      aggregate_id: report.subject_id,
      expected_revision: report.draft_revision,
    });
    const published = bus
      .commands("PublishRoleVersion")
      .map((x) => [x.request.aggregate_id, x.request.expected_revision]);
    expect(published).toEqual(passed ? [[R, 3]] : []);
  },
);
