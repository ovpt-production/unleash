// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { CloudProviderProfileForm } from "../components/CloudProviderProfileForm";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";

const id = (n: number) => "74000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  R = id(2);
const el = (s: string) => screen.getByTestId("cloud-provider-profile-form-" + s);
const marker = (s: string) => screen.getByTestId("profile-creation-" + s);
const field = (s: string, v: string) => fireEvent.change(el(s), { target: { value: v } });
const pick = "select-item-l806",
  model = "field-modele-input",
  limit = "input-concurrent-runs-title",
  entry = "input-item-l928",
  exit = "input-item-l957",
  valid = "input-item-l986";
type Options = {
  status?: CommandReceipt["state"];
  interruption?: string;
  firstReadMissing?: boolean;
  wrongReceipt?: boolean;
  wrongProfileId?: boolean;
};
function receipt(c: GuiCommandInput, state: CommandReceipt["state"]): CommandReceipt {
  return {
    command_id: c.command_id,
    receipt_id: R,
    state,
    aggregate_id: c.aggregate_id,
    event_cursor: { stream_id: id(8), sequence: 9 },
    accepted_at: "2027-01-01T10:00:00Z",
    new_revision: 1,
    operation_id: null,
  };
}
function setup(options: Options = {}) {
  const saved = vi.fn();
  let n = 0,
    reads = 0;
  const bus = new FixtureTransport({
    commands: {
      SetProviderProfile: (r) => {
        if (++n === 1 && options.interruption) {
          throw Object.assign(new Error("Service indisponible"), {
            code: options.interruption,
            retry_class: options.interruption === "Busy" ? "after_backoff" : "never",
          });
        }
        return receipt(r, options.status ?? "completed");
      },
    },
    queries: {
      GetProviderProfile: (r) => {
        if (++reads === 1 && options.firstReadMissing) throw new Error("Lecture différée");
        const ref = String(r.payload.profile_id);
        return {
          request_id: id(10),
          result: {
            profile_id: options.wrongProfileId ? id(77) : ref,
            profile_version: 1,
            profile_version_ref: id(75),
            configuration_receipt_id: options.wrongReceipt ? id(63) : R,
            data_locality: "approved_remote",
            placement_class: "self_hosted_private",
            provider_kind: "litellm",
            model: "gemini-3.5-flash-lite",
            qualification: "required",
            observations: [],
          },
        };
      },
    },
  });
  const view = (project: string | null) => (
    // ProviderProfilesPanel:2380 remonte ScopedProfiles sur chaque changement de projet.
    <CloudProviderProfileForm
      key={project ?? "personal"}
      transport={bus}
      scope={project}
      onSaved={saved}
      suggestedModels={[]}
    />
  );
  const root = render(view(A));
  field(pick, "litellm");
  const choice = screen.getByRole("button", { name: "gemini-3.5-flash-lite" });
  fireEvent.click(choice);
  expect(el(model)).toHaveValue("gemini-3.5-flash-lite");
  return {
    bus,
    saved,
    root,
    change: (project: string | null) => {
      root.rerender(view(project));
    },
  };
}
function pricing(a = "0,300001", b = "2.500001", date = "2090-05-01") {
  field("select-item-l1059", "user_declared");
  field(entry, a);
  field(exit, b);
  field(valid, date);
}
async function submit() {
  const parent = el(pick).closest("form");
  if (!parent) throw new Error("Missing provider form");
  await act(async () => {
    fireEvent.submit(parent);
    await Promise.resolve();
  });
}
it("PF01 · Les deux tarifs normalisés et la limite haute sont vérifiés par la relecture du même profil", async () => {
  const { bus, saved } = setup();
  pricing();
  field(limit, "50");
  await submit();
  const cmd = bus.commands("SetProviderProfile")[0]?.request;
  if (!cmd) throw new Error("Missing profile write");
  expect(cmd).toMatchObject({
    project_id: A,
    expected_revision: 0,
    payload: {
      provider_kind: "litellm",
      limits: { max_inflight: 50 },
      model: "gemini-3.5-flash-lite",
      pricing: {
        kind: "user_declared",
        entry: {
          currency: "USD",
          input_micros_per_million: 300001,
          output_micros_per_million: 2500001,
          valid_until_ms: Date.parse("2090-05-01T23:59:59.999Z"),
        },
      },
    },
  });
  expect(bus.queries("GetProviderProfile")[0]?.request).toMatchObject({
    project_id: A,
    payload: { profile_id: cmd.aggregate_id, profile_version: 1 },
  });
  expect(saved).toHaveBeenCalledOnce();
  const heading = marker("disclosure-reference-du-profil");
  fireEvent.click(heading);
  expect(heading.closest("details")).toHaveTextContent(id(75));
});
for (const [code, value] of [
  ["PF02", "0"],
  ["PF03", "51"],
  ["PF04", "1.5"],
  ["PF05", ""],
] as const) {
  it(
    code + " · Une limite de concurrence invalide ne doit pas être transmise (" + value + ")",
    async () => {
      const { bus } = setup();
      field(limit, value);
      await submit();
      expect(el(limit)).toHaveAttribute("aria-invalid", "true");
      expect(bus.commands("SetProviderProfile")).toHaveLength(0);
    },
  );
}
for (const [code, a, b, date, key] of [
  ["PF06", "1.0000001", "2", "2090-01-01", entry],
  ["PF07", "0.1", "1,5,0", "2090-01-01", exit],
  ["PF08", "0.1", "0.2", "2020-05-01", valid],
  ["PF09", "0.1", "0.2", "", valid],
  ["PF10", "9007199254.740992", "0.3", "2090-01-01", entry],
] as const) {
  it(code + " · La saisie fautive est signalée avant de soumettre " + key, async () => {
    const { bus } = setup();
    pricing(a, b, date);
    await submit();
    expect(el(key)).toHaveAttribute("aria-invalid", "true");
    expect(bus.commands("SetProviderProfile")).toHaveLength(0);
  });
}
it("PF11 · Le retour à une tarification sans coût ne conserve pas les anciens montants", async () => {
  const { bus } = setup();
  pricing();
  field("select-item-l1059", "none_local");
  field(limit, "1");
  await submit();
  expect(bus.commands("SetProviderProfile")[0]?.request.payload).toMatchObject({
    pricing: { kind: "none_local" },
    limits: { max_inflight: 1 },
  });
});
it("PF12 · Le changement de fournisseur efface le modèle et une soumission vide attend un nouveau choix", async () => {
  const { bus } = setup();
  field(pick, "vllm");
  expect(el(model)).toHaveValue("");
  await submit();
  expect(bus.commands("SetProviderProfile")).toHaveLength(0);
  expect(marker("alert-item-l193")).toBeInTheDocument();
  field(model, "local-compact");
  await submit();
  expect(bus.commands("SetProviderProfile")[0]?.request.payload).toMatchObject({
    provider_kind: "vllm",
    model: "local-compact",
  });
});
it("PF13 · Une relecture reportée ne duplique pas l’écriture et ne confirme pas avant lecture", async () => {
  const { bus, saved } = setup({ firstReadMissing: true });
  await submit();
  expect(saved).not.toHaveBeenCalled();
  fireEvent.click(marker("btn-relire-le-profil"));
  await screen.findByTestId("profile-creation-alert-profil-enregistre");
  expect(saved).toHaveBeenCalledOnce();
  expect(bus.commands("SetProviderProfile")).toHaveLength(1);
  expect(bus.queries("GetProviderProfile")).toHaveLength(2);
});
it("PF14 · Après indisponibilité, reprendre la même écriture sans modifier l’identité", async () => {
  const { bus, saved } = setup({ interruption: "Busy" });
  await submit();
  fireEvent.click(marker("btn-reprendre-l-enregistrement"));
  await screen.findByTestId("profile-creation-alert-profil-enregistre");
  const requests = bus.commands("SetProviderProfile").map((r) => r.request);
  expect(requests).toHaveLength(2);
  expect(requests[0]).toEqual(requests[1]);
  expect(saved).toHaveBeenCalledOnce();
});
for (const [code, status] of [
  ["PF15", "rejected"],
  ["PF16", "blocked"],
] as const) {
  it(
    code + " · Le reçu " + status + " préserve les champs pour correction sans relecture de succès",
    async () => {
      const { bus, saved } = setup({ status });
      await submit();
      expect(saved).not.toHaveBeenCalled();
      expect(bus.queries("GetProviderProfile")).toHaveLength(0);
      expect(el(model)).toHaveValue("gemini-3.5-flash-lite");
      expect(marker("btn-item-l184")).toBeEnabled();
    },
  );
}
it("PF17 · Une révision ayant un autre reçu de configuration n’est pas confirmée", async () => {
  const { saved } = setup({ wrongReceipt: true });
  await submit();
  expect(saved).not.toHaveBeenCalled();
  expect(marker("btn-relire-le-profil")).toBeEnabled();
});
it("PF18 · Une lecture de profil visant un autre identifiant ne confirme pas la saisie", async () => {
  const { saved, bus } = setup({ wrongProfileId: true });
  await submit();
  expect(bus.queries("GetProviderProfile")).toHaveLength(1);
  expect(saved.mock.calls.length).toBe(0);
});
it("PF19 · Réinitialiser la saisie après une révision périmée ne renvoie aucune écriture", async () => {
  const { saved, bus } = setup({ interruption: "StaleFence" });
  await submit();
  fireEvent.click(marker("btn-reprendre-la-saisie"));
  expect(marker("btn-item-l184")).toBeEnabled();
  expect(saved).not.toHaveBeenCalled();
  expect(bus.commands("SetProviderProfile")).toHaveLength(1);
});
it("PF20 · Le démontage d’un formulaire en attente n’annonce aucun enregistrement à la vue suivante", async () => {
  const { root, bus, saved } = setup();
  bus.hold("SetProviderProfile");
  await submit();
  root.unmount();
  await act(() => bus.release("SetProviderProfile"));
  expect(saved).not.toHaveBeenCalled();
  expect(bus.queries("GetProviderProfile")).toHaveLength(0);
});
it("PF21 · La fin d’un enregistrement de A ne doit pas confirmer un profil de B après changement de périmètre", async () => {
  const { bus, saved, change } = setup();
  bus.hold("SetProviderProfile");
  await submit();
  change(id(23));
  await act(() => bus.release("SetProviderProfile"));
  expect(bus.commands("SetProviderProfile")[0]?.request.project_id).toBe(A);
  expect([
    saved.mock.calls.length,
    !!screen.queryByTestId("profile-creation-alert-profil-enregistre"),
  ]).toEqual([0, false]);
});
it("PF22 · L’absence de réponse déclenche la lecture de la version prévue sans réémettre la commande", async () => {
  const { bus, saved } = setup({ interruption: "OutcomeUnknown" });
  await submit();
  expect(bus.commands("SetProviderProfile")).toHaveLength(1);
  expect(bus.queries("GetProviderProfile")).toHaveLength(1);
  expect(saved).toHaveBeenCalledOnce();
});
it("PF23 · Deux soumissions simultanées du profil emploient une seule commande puis une seule relecture", async () => {
  const { bus, saved } = setup();
  bus.hold("SetProviderProfile");
  await submit();
  await submit();
  expect(bus.commands("SetProviderProfile")).toHaveLength(1);
  expect(bus.queries("GetProviderProfile")).toHaveLength(0);
  await act(() => bus.release("SetProviderProfile"));
  expect(bus.queries("GetProviderProfile")).toHaveLength(1);
  expect(saved).toHaveBeenCalledOnce();
});
it("PF24 · Le rejet de paramètres rend les champs modifiables sans présenter un profil enregistré", async () => {
  const { bus, saved } = setup({ interruption: "InvalidArgument" });
  await submit();
  expect(marker("btn-item-l184")).toBeEnabled();
  expect(marker("alert-item-l193")).toBeInTheDocument();
  expect(bus.queries("GetProviderProfile")).toHaveLength(0);
  expect(saved).not.toHaveBeenCalled();
});
it("PF25 · La virgule décimale et les six chiffres de précision supportent aussi les montants nuls", async () => {
  const { bus } = setup();
  pricing("0,000000", "0,000001");
  await submit();
  expect(bus.commands("SetProviderProfile")[0]?.request.payload.pricing).toMatchObject({
    entry: { input_micros_per_million: 0, output_micros_per_million: 1 },
  });
});
