// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { BudgetSettings } from "../spaces/settings/BudgetSettings";
import { FixtureTransport } from "../test/fixtureTransport";
import { RuntimeContext, useRuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import { setActiveLocale } from "../i18n";
const project = "41000000-0000-4000-8000-000000000033";
const gen = "41000000-0000-4000-8000-000000000034";
const pool = {
  max_active_executions: 6,
  control_reserve_mode: "soft",
  control_reserved_units: 2,
  control_burst_limit: 2,
  checkpoint_escalation_s: 30,
  project_weight: 4,
};
const q = (result: unknown) => ({ request_id: gen, result, watermark: null });
const el = (s: string) => screen.getByTestId("budget-" + s);
const hit = async (s: string) => {
  expect(el(s)).toBeEnabled();
  await act(async () => {
    fireEvent.click(el(s));
    await Promise.resolve();
  });
};
const money = "settings-input-item-l613",
  cap = "settings-input-item-l343";
const fill = (id: string, v: string) => fireEvent.change(el(id), { target: { value: v } });
const save = "settings-btn-enregistrer-le-budget",
  saveCap = "settings-btn-enregistrer-la-capacite";
type Outage = "daemon" | "user" | "project" | "profiles" | "none";
const main = (outage: Outage = "none", custom: object = {}, fields: object = {}) => {
  let bad: Outage = outage;
  const ui = (v: unknown, at: Outage) => {
    if (bad === at) throw new Error("Indisponible");
    return q(v);
  };
  const bus = new FixtureTransport({
    queries: {
      ReadSettings: (r) =>
        ui(
          {
            revision: 9,
            execution_pool: { ...pool, ...custom },
            retention_policy: { policy_version: "v1" },
            model_policy_versions: [],
            ...fields,
          },
          r.project_id ? "project" : "user",
        ),
      GetDaemonStatus: () => ui({ authority_generation: gen, revision: 1 }, "daemon"),
      ListProviderProfiles: () => ui({ profiles: [], next_after_profile_id: null }, "profiles"),
    },
    commands: {
      SetSettings: (r) => ({
        receipt_id: gen,
        command_id: r.command_id,
        aggregate_id: r.aggregate_id,
        state: "completed",
        new_revision: r.expected_revision + 1,
        operation_id: null,
        event_cursor: { stream_id: gen, sequence: 1 },
        accepted_at: "2026-12-11T09:00:00Z",
      }),
    },
  });
  return {
    bus,
    load: async () => {
      await act(async () => {
        render(<BudgetSettings transport={bus} projectId={project} />);
        await Promise.resolve();
      });
    },
    restore: () => {
      bad = "none";
    },
    writes: () => bus.commands("SetSettings"),
  };
};
it("B01 [300,301,302] · La capacité seule conserve le poids, les réserves et la bonne révision", async () => {
  const x = main();
  await x.load();
  for (const n of [5, 10, 25]) {
    await hit("preset-concurrency-" + String(n));
    expect(el(cap)).toHaveValue(n);
  }
  for (const n of ["", "51", "2.5", "0"]) {
    fill(cap, n);
    expect(el(saveCap)).toBeDisabled();
    expect(screen.getByTestId("capacity-limit-error")).toBeVisible();
  }
  fill(cap, "50");
  await hit(saveCap);
  expect(x.writes()).toHaveLength(1);
  expect(x.writes()[0]?.request).toMatchObject({
    aggregate_id: gen,
    expected_revision: 9,
    payload: {
      scope_kind: "user",
      scope_id: "default",
      patch: { execution_pool: { ...pool, max_active_executions: 50 } },
    },
  });
  expect(x.bus.queries("ReadSettings").map((x) => x.request.project_id)).toEqual([
    null,
    project,
    null,
    project,
  ]);
});
it("B02 [305,306,307] · Tarifs, micro-unités et sauvegarde globale distincte du projet", async () => {
  const x = main();
  await x.load();
  for (const n of [25, 100, 250]) {
    await hit("preset-usd-" + String(n));
    expect(el(money)).toHaveValue(String(n));
  }
  for (const text of ["-1", "1,0000001", "trop"]) {
    fill(money, text);
    expect(el(save)).toBeDisabled();
    expect(el("settings-alert-saisissez-un-montant-positif")).toBeVisible();
  }
  fill(money, "3,000007");
  await hit(save);
  expect(x.writes()).toHaveLength(1);
  expect(x.writes()[0]?.request).toMatchObject({
    aggregate_id: gen,
    expected_revision: 9,
    payload: {
      scope_kind: "user",
      patch: {
        budget_account: {
          scope_type: "global",
          scope_id: "global",
          currency: "USD",
          limit_micros: 3000007,
        },
      },
    },
  });
  expect(el("current-limit")).toHaveTextContent(/3,000007/);
});
it("B03 [308] · Tout enregistrer transmet les mêmes six champs du pool que la sauvegarde séparée", async () => {
  const x = main();
  await x.load();
  await hit("preset-concurrency-10");
  await hit("preset-usd-25");
  await hit("save-all");
  expect(x.writes()).toHaveLength(1);
  expect(x.writes()[0]?.request).toMatchObject({
    aggregate_id: gen,
    expected_revision: 9,
    payload: {
      patch: {
        budget_account: { limit_micros: 25000000 },
        execution_pool: { ...pool, max_active_executions: 10 },
      },
    },
  });
});
it("B04 · Une capacité de un avec deux unités réservées doit être bloquée avant l’envoi", async () => {
  const x = main();
  await x.load();
  fill(cap, "1");
  fireEvent.click(el(saveCap));
  expect(x.writes()).toHaveLength(0);
});
it("B05 · Le passage du mode de réserve hard à une capacité de un doit être refusé avant envoi", async () => {
  const x = main("none", { control_reserve_mode: "hard", control_reserved_units: 1 });
  await x.load();
  fill(cap, "1");
  fireEvent.click(el(saveCap));
  expect(x.writes()).toHaveLength(0);
});
it("B06 [299] · La relance capacité recharge les paramètres sans écriture implicite", async () => {
  const x = main("user");
  await x.load();
  x.restore();
  await hit("settings-query-item-l300-retry");
  expect(el(cap)).toHaveValue(pool.max_active_executions);
  expect(x.writes()).toHaveLength(0);
});
it("B07 [310] · Une relance par le budget après indisponibilité relit les deux portées", async () => {
  const x = main("user");
  await x.load();
  fill(money, "3,20");
  expect(el(save)).toBeDisabled();
  x.restore();
  await hit("settings-btn-reessayer-la-lecture");
  expect(x.bus.queries("ReadSettings").map((x) => x.request.project_id)).toEqual([
    null,
    project,
    null,
    project,
  ]);
  expect(el(save)).toBeEnabled();
  expect(el(money)).toHaveValue("3,20");
});
it("B08 [304] · Une politique de projet indisponible est relue indépendamment du plafond courant", async () => {
  const x = main("project", {}, { global_budget_limit_micros: 11000000 });
  await x.load();
  expect(el("settings-alert-item-l538")).toBeVisible();
  x.restore();
  await hit("settings-btn-reessayer-la-lecture-des-pol");
  expect(screen.queryByTestId("budget-settings-alert-item-l538")).toBeNull();
  expect(x.bus.queries("ReadSettings").at(-1)?.request.payload.scope_id).toBe(project);
  expect(el("current-limit")).toHaveTextContent("11,00");
});
it("B09 [311] · La reprise des profils ne doit pas refaire les lectures de capacité", async () => {
  const x = main("profiles");
  await x.load();
  expect(el("profiles-error")).toBeVisible();
  x.restore();
  await hit("settings-btn-reessayer-les-profils");
  expect(screen.queryByTestId("budget-profiles-error")).toBeNull();
  expect(x.bus.queries("ListProviderProfiles")).toHaveLength(2);
  expect(x.bus.queries("ReadSettings")).toHaveLength(2);
});
it("B10 [303] · La capacité et le montant redeviennent disponibles après relecture du service", async () => {
  const x = main("daemon");
  await x.load();
  fill(money, "80");
  expect(el(saveCap)).toBeDisabled();
  x.restore();
  await hit("settings-btn-actualiser-l-etat-du-service");
  expect(el(saveCap)).toBeEnabled();
  expect(el(save)).toBeEnabled();
  expect(x.bus.queries("GetDaemonStatus")).toHaveLength(2);
});
it("B11 [309] · Le bouton de budget relit l’état du service et préserve le montant préparé", async () => {
  const x = main("daemon");
  await x.load();
  fill(money, "99,50");
  x.restore();
  await hit("settings-btn-actualiser-l-etat-du-service-2");
  expect(el(money)).toHaveValue("99,50");
  expect(el(save)).toBeEnabled();
  expect(x.bus.queries("GetDaemonStatus")).toHaveLength(2);
});
it("B12 · Le descriptif de l’aperçu change de langue avec le montant en anglais", async () => {
  setActiveLocale("en", { persist: false });
  const x = main("none", {}, { global_budget_limit_micros: 45000000 });
  await x.load();
  fill(money, "91");
  expect(el("chart-source-caption")).not.toHaveTextContent(
    /Source du graphique|aperçu de modification|plafond actuel/,
  );
});
it("B13 · Le message de politique partielle est complètement traduit", async () => {
  setActiveLocale("en", { persist: false });
  const x = main("project");
  await x.load();
  expect(el("settings-alert-item-l538")).not.toHaveTextContent("lecture en échec");
});
it("B14 [298] · Lien de quota d’entreprise vers l’édition du déploiement, sans modification de réglage", () => {
  const bus = new FixtureTransport({});
  function View() {
    const v = useRuntimeContext();
    return (
      <RuntimeContext.Provider
        value={{
          ...v,
          persistentWorkspace: {
            workspace_id: "atelier",
          } as RuntimeContextValue["persistentWorkspace"],
          remoteSession: {
            ai_guard_providers_url: "https://ai-guard.airgap.example.test/providers",
          } as RuntimeContextValue["remoteSession"],
        }}
      >
        <BudgetSettings transport={bus} />
      </RuntimeContext.Provider>
    );
  }
  render(<View />);
  const link = el("settings-link-item-l269");
  const open = vi.fn();
  link.addEventListener("click", (ev) => {
    ev.preventDefault();
    open((ev.currentTarget as HTMLAnchorElement).href);
  });
  fireEvent.click(link);
  expect(open).toHaveBeenCalledWith("https://ai-guard.airgap.example.test/usage");
  expect(xCount()).toBe(0);
  function xCount() {
    return bus.commands("SetSettings").length + bus.queries("ReadSettings").length;
  }
});
for (const [id, payload] of [
  [
    "B15",
    {
      extra_typed: {
        budget_account: { limit_micros: 12000000, spent_micros: 7000000, reserved_micros: 5000000 },
      },
    },
  ],
  ["B16", { budget_account: { limit_micros: 12000000, reserved_micros: 2000000 } }],
  ["B17", { global_budget_account: { limit_micros: 12000000, spent_micros: 10000000 } }],
] as const) {
  it(id + " · Trois enveloppes de relecture de budget produisent le même plafond", async () => {
    const x = main("none", {}, payload);
    await x.load();
    expect(el("current-limit")).toHaveTextContent("12,00");
  });
}
