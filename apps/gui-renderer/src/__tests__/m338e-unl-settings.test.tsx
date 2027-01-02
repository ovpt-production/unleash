// SPDX-License-Identifier: Apache-2.0
// Uniquement des composants et des réponses synthétiques. Aucune commande ne sort du double mémoire.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SettingsSpace } from "../spaces/SettingsSpace";
import { DisplaySettings } from "../spaces/settings/DisplaySettings";
import { MaintenanceSettings } from "../spaces/settings/MaintenanceSettings";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import {
  DIAGNOSTIC_IPC_MODE_KEY,
  readDiagnosticIpcModePreference,
  readThemePreference,
  readShortcutModePreference,
  readUiScalePreference,
} from "../ipc/uiPreferences";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
const id = (n: number) => "77000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  B = id(2);
const q = (result: unknown) => ({ result, request_id: id(6) }),
  empty = q({ items: [], next_cursor: null });
const meta = { mode: "ready", authority_generation: id(4), revision: 3 };
const config = {
  revision: 8,
  execution_pool: {
    max_active_executions: 6,
    control_reserve_mode: "soft",
    control_reserved_units: 1,
    control_burst_limit: 1,
    checkpoint_escalation_s: 6,
    project_weight: 4,
  },
  retention_policy: { policy_version: "v8" },
};
function receipt(r: GuiCommandInput, state: CommandReceipt["state"] = "completed"): CommandReceipt {
  return {
    command_id: r.command_id,
    receipt_id: id(7),
    state,
    aggregate_id: r.aggregate_id,
    event_cursor: { stream_id: id(8), sequence: 9 },
    accepted_at: "2027-01-01T10:00:00Z",
    new_revision: 1,
    operation_id: null,
  };
}
function bus(data: FixtureConfig = {}) {
  return new FixtureTransport({
    queries: {
      GetDaemonStatus: q(meta),
      ReadSettings: q(config),
      ListProjects: q([{ project_id: A, name: "Atlas", revision: 3 }]),
      ListProviderProfiles: q({ profiles: [], next_after_profile_id: null }),
      ListWorkspaces: empty,
      SearchEvents: empty,
      ...data.queries,
    },
    commands: {
      RebuildIndex: (r) => receipt(r),
      StopDaemon: (r) => receipt(r),
      PurgeHistory: (r) => receipt(r),
      ...data.commands,
    },
  });
}
const get = (s: string) => screen.getByTestId(s),
  hit = (s: string) => fireEvent.click(get(s));
const change = (key: string, value: string) => fireEvent.change(get(key), { target: { value } });
const theme = "display-settings-select-theme-de-l-interface",
  scale = "display-settings-select-taille-du-texte-de-l-interfa",
  shortcuts = "display-settings-select-raccourcis-clavier-des-espac",
  diagnostic = "display-diagnostic-ipc-toggle";
const orig = location.href;
beforeEach(() => {
  history.replaceState(null, "", "/settings/system/accessibility");
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  history.replaceState(null, "", orig);
  localStorage.clear();
  sessionStorage.clear();
});
it("ST01 · Choisir la préférence système, la taille et la navigation puis relire les mêmes choix après remontage", () => {
  const h = render(<DisplaySettings />);
  change(theme, "system");
  expect(readThemePreference()).toBe("system");
  for (const n of [125, 150, 200, 100, 150]) {
    change(scale, String(n));
    expect(readUiScalePreference()).toBe(n);
  }
  for (const mode of ["disabled", "single_key", "alt_modifier"]) {
    change(shortcuts, mode);
    expect(readShortcutModePreference()).toBe(mode);
  }
  change(diagnostic, "1");
  expect(readDiagnosticIpcModePreference()).toBe(true);
  h.unmount();
  render(<DisplaySettings />);
  expect(get(theme)).toHaveValue("system");
  expect(get(scale)).toHaveValue("150");
  expect(get(shortcuts)).toHaveValue("alt_modifier");
  expect(get(diagnostic)).toHaveValue("1");
  change(diagnostic, "0");
  expect(readDiagnosticIpcModePreference()).toBe(false);
});
it("ST02 · Une écriture externe de taille ou de raccourcis synchronise le formulaire et le document", () => {
  render(<DisplaySettings />);
  for (const [key, value, control, attr] of [
    ["unleash.gui.uiScale", "200", scale, "data-ui-scale"],
    ["unleash.gui.shortcutMode", "disabled", shortcuts, "data-shortcut-mode"],
  ] as const) {
    localStorage.setItem(key, value);
    fireEvent(window, new StorageEvent("storage", { key, newValue: value }));
    expect(get(control)).toHaveValue(value);
    expect(document.documentElement).toHaveAttribute(attr, value);
  }
});
it("ST03 · Le diagnostic mis à jour dans une autre fenêtre doit suivre le même rendu que la préférence relue", () => {
  render(<DisplaySettings />);
  expect(get(diagnostic)).toHaveValue("0");
  localStorage.setItem(DIAGNOSTIC_IPC_MODE_KEY, "1");
  fireEvent(window, new StorageEvent("storage", { key: DIAGNOSTIC_IPC_MODE_KEY, newValue: "1" }));
  expect(readDiagnosticIpcModePreference()).toBe(true);
  expect(get(diagnostic)).toHaveValue("1");
});
it("ST04 · En cas de stockage indisponible la taille locale reste explicitement temporaire puis peut être enregistrée", () => {
  render(<DisplaySettings />);
  const real = localStorage.setItem.bind(localStorage);
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (key === "unleash.gui.uiScale") throw new Error("Stockage indisponible");
    real(key, value);
  });
  change(scale, "125");
  expect(get(scale)).toHaveValue("125");
  expect(get("display-storage-warning")).toBeInTheDocument();
  write.mockRestore();
  change(scale, "150");
  expect(readUiScalePreference()).toBe(150);
  expect(screen.queryByTestId("display-storage-warning")).toBeNull();
});
it("ST05 · La préférence de diagnostic ne doit pas être présentée comme persistée après un échec d’écriture", () => {
  render(<DisplaySettings />);
  const real = localStorage.setItem.bind(localStorage);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (key === DIAGNOSTIC_IPC_MODE_KEY) throw new Error("Stockage indisponible");
    real(key, value);
  });
  change(diagnostic, "1");
  expect(readDiagnosticIpcModePreference()).toBe(false);
  expect(
    screen.queryByTestId("display-storage-warning") !== null ||
      (get(diagnostic) as HTMLSelectElement).value === "0",
  ).toBe(true);
});
const action = (s: string) => "maintenance-settings-btn-" + s;
const checkP = "maintenance-settings-toggle-item-l234",
  checkS = "maintenance-settings-toggle-item-l281";
const purge = action("purger-l-historique"),
  stop = action("arreter-le-service"),
  index = action("reconstruire-l-index"),
  refresh = action("actualiser-l-etat");
const disclosure = "maintenance-settings-disclosure-entretien-avance";
async function open(t: FixtureTransport) {
  const mutation = vi.fn();
  const view = (projectId: string) => (
    <MaintenanceSettings transport={t} projectId={projectId} onMutation={mutation} />
  );
  const h = render(view(A));
  hit(disclosure);
  await waitFor(() => {
    expect(get(checkP)).toBeEnabled();
    expect(get(checkS)).toBeEnabled();
  });
  return {
    mutation,
    show: (p: string) => {
      h.rerender(view(p));
    },
  };
}
it("ST06 · Le repli avancé et le changement de cible effacent les deux confirmations locales", async () => {
  const t = bus();
  const h = await open(t);
  hit(checkP);
  hit(checkS);
  expect(get(purge)).toBeEnabled();
  expect(get(stop)).toBeEnabled();
  hit(disclosure);
  await waitFor(() => {
    expect(get(checkP)).not.toBeChecked();
    expect(get(checkS)).not.toBeChecked();
  });
  hit(disclosure);
  hit(checkP);
  hit(checkS);
  h.show(B);
  expect(get(purge)).toBeDisabled();
  expect(get(stop)).toBeDisabled();
  expect(t.calls.filter((c) => c.method === "submitCommand")).toHaveLength(0);
});
it("ST07 · Un index de projet ne peut être demandé qu’avec le bon périmètre et une seule fois", async () => {
  const t = bus();
  const h = await open(t);
  h.show("absent");
  expect(get(index)).toBeDisabled();
  h.show(B);
  t.hold("RebuildIndex");
  hit(index);
  hit(index);
  expect(t.commands("RebuildIndex")).toHaveLength(1);
  expect(t.commands("RebuildIndex")[0]?.request).toMatchObject({
    project_id: B,
    expected_revision: 0,
    payload: { scope: "project" },
  });
  await act(() => t.release("RebuildIndex"));
  expect(t.queries("ReadSettings")).toHaveLength(2);
  expect(get(index)).toBeEnabled();
});
it("ST08 · Après indisponibilité, relire la version d’historique puis vérifier l’enveloppe simulée et la remise à zéro", async () => {
  let n = 0;
  const t = bus({
    queries: {
      ReadSettings: () => {
        if (++n === 1) throw new Error("Paramètres absents");
        return q(config);
      },
    },
  });
  render(<MaintenanceSettings transport={t} projectId={A} />);
  hit(disclosure);
  await screen.findByTestId("maintenance-retention-error");
  expect(get(checkP)).toBeDisabled();
  hit(action("relire-la-politique-de-reten"));
  await waitFor(() => {
    expect(get(checkP)).toBeEnabled();
  });
  hit("maintenance-settings-disclosure-details-techniques-de-retent");
  expect(get("maintenance-retention-details")).toHaveTextContent("v8");
  expect(get(purge)).toBeDisabled();
  hit(checkP);
  expect(get(purge)).toBeEnabled();
  t.hold("PurgeHistory");
  hit(purge);
  expect(get(checkP)).not.toBeChecked();
  expect(t.commands("PurgeHistory")[0]?.request).toMatchObject({
    project_id: null,
    expected_revision: 0,
    payload: { scope_kind: "user", scope_id: "default" },
  });
  await act(() => t.release("PurgeHistory"));
  expect(get(purge)).toBeDisabled();
  expect(t.commands("PurgeHistory")).toHaveLength(1);
});
it("ST09 · L’intention d’arrêt en mémoire inclut la génération observée et ne peut pas être répétée sans confirmation", async () => {
  const t = bus();
  const h = await open(t);
  expect(get(stop)).toBeDisabled();
  hit(checkS);
  t.hold("StopDaemon");
  hit(stop);
  expect(t.commands("StopDaemon")[0]?.request).toMatchObject({
    project_id: null,
    aggregate_id: meta.authority_generation,
    expected_revision: 3,
    payload: { drain_timeout_ms: 5000 },
  });
  expect(get(checkS)).not.toBeChecked();
  await act(() => t.release("StopDaemon"));
  expect(h.mutation).toHaveBeenCalledOnce();
  expect(get(stop)).toBeDisabled();
  expect(t.commands("StopDaemon")).toHaveLength(1);
});
it("ST10 · Une confirmation d’arrêt ne doit pas être transférée à une autre génération après actualisation", async () => {
  let latest = meta;
  const t = bus({ queries: { GetDaemonStatus: () => q(latest) } });
  await open(t);
  hit(checkS);
  latest = { ...meta, authority_generation: id(94), revision: 1 };
  await act(async () => {
    hit(refresh);
    await Promise.resolve();
  });
  expect(t.queries("GetDaemonStatus")).toHaveLength(2);
  expect(t.commands("StopDaemon")).toHaveLength(0);
  expect(get(stop)).toBeDisabled();
});
it("ST11 · Une confirmation de retrait d’historique doit être renouvelée après changement de politique", async () => {
  let version = "v8";
  const t = bus({
    queries: {
      ReadSettings: () => q({ ...config, retention_policy: { policy_version: version } }),
    },
  });
  await open(t);
  hit(checkP);
  version = "v9";
  await act(async () => {
    hit(refresh);
    await Promise.resolve();
  });
  expect(get("maintenance-retention-details")).toHaveTextContent("v9");
  expect(t.commands("PurgeHistory")).toHaveLength(0);
  expect(get(purge)).toBeDisabled();
});
for (const [code, op, toggle, btn] of [
  ["ST12", "StopDaemon", checkS, stop],
  ["ST13", "PurgeHistory", checkP, purge],
] as const) {
  it(
    code +
      " · Une réponse inconnue ne doit pas permettre une seconde enveloppe avant rapprochement de " +
      op,
    async () => {
      const uncertain = () => {
        throw Object.assign(new Error("Confirmation non reçue"), { code: "OutcomeUnknown" });
      };
      const t = bus({ commands: { [op]: uncertain } });
      await open(t);
      hit(toggle);
      await act(async () => {
        hit(btn);
        await Promise.resolve();
      });
      expect(t.commands(op)).toHaveLength(1);
      hit(toggle);
      hit(btn);
      expect(t.commands(op)).toHaveLength(1);
    },
  );
}
it("ST14 · La navigation entre capacité et affichage conserve le chemin au retour navigateur", async () => {
  const t = bus();
  const onView = vi.fn();
  render(<SettingsSpace transport={t} initialSubView="display" onSubViewChange={onView} />);
  await screen.findByTestId(theme);
  hit("settings-flat-item-capacity");
  expect(location.pathname).toBe("/settings/capacity");
  hit("settings-tab-system");
  expect(location.pathname).toBe("/settings/system/display");
  await screen.findByTestId(theme);
  act(() => {
    history.replaceState(null, "", "/settings/capacity");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(get("settings-tab-capacity")).toHaveAttribute("aria-selected", "true");
  expect(onView).toHaveBeenCalledWith("capacity");
});
it("ST15 · Depuis la capacité gérée, le bouton retourne à la liste de modèles de l’organisation", async () => {
  history.replaceState(null, "", "/settings/capacity");
  const t = bus();
  function Managed() {
    const runtime = useRuntimeContext();
    return (
      <RuntimeContext.Provider
        value={{
          ...runtime,
          remoteSession: {
            auth_mode: "oidc",
            authenticated: true,
            actor_label: "atelier",
            csrf_token: null,
            unauthenticated_remote_warning: false,
            remote_mode: true,
            secure_context_required_for_clipboard: false,
            capabilities: { secret_write_only: false, remote_oauth: false },
            enterprise_policy_locked: true,
          },
        }}
      >
        <SettingsSpace transport={t} />
      </RuntimeContext.Provider>
    );
  }
  render(<Managed />);
  fireEvent.click(await screen.findByTestId("enterprise-capacity-back-models"));
  expect(location.pathname).toBe("/settings/models");
  expect(screen.queryByTestId("enterprise-capacity-route-view")).toBeNull();
});
it("ST16 · Le mode de démonstration expose sa nature dans les réglages et conserve la sélection après repli", async () => {
  history.replaceState(null, "", "/settings/system/accessibility?demo=1");
  const t = bus();
  render(<SettingsSpace transport={t} initialSubView="display" />);
  const summary = await screen.findByTestId("settings-disclosure-mode-demonstration-donnees-s");
  fireEvent.click(summary);
  expect(summary.closest("details")).toHaveAttribute("open");
  expect(get("demo-runtime-mode-card")).toBeInTheDocument();
  fireEvent.click(summary);
  expect(summary.closest("details")).not.toHaveAttribute("open");
  expect(get("settings-tab-system")).toHaveAttribute("aria-selected", "true");
});
it("ST17 · Le brouillon de chemin de connecteur s’affiche et peut être effacé sans sauvegarde métier", async () => {
  history.replaceState(null, "", "/settings/security/connectors");
  const t = bus();
  render(<SettingsSpace transport={t} activeProject={A} />);
  const user = userEvent.setup();
  const name = "connectors-field-dossier-a-autoriser-input";
  const input = await screen.findByTestId(name);
  const parent = input.closest("details");
  if (parent) parent.open = true;
  await user.type(input, "/Factures/Avril");
  expect(get("settings-connectors-draft-banner")).toHaveTextContent("/Factures/Avril");
  hit("settings-btn-effacer-le-brouillon");
  expect(screen.queryByTestId("settings-connectors-draft-banner")).toBeNull();
  expect(t.calls.some((c) => c.method === "submitCommand")).toBe(false);
  expect(input).toHaveValue("");
});
