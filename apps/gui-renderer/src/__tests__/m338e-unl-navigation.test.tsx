// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CommandPalette } from "../components/CommandPalette";
import { ShellNavigation, type Destination } from "../components/ShellNavigation";
import { HumanUserChip } from "../components/ui/HumanUserChip";
import { OvptAppSwitcher } from "../components/suite/OvptAppSwitcher";
import { AiGuardBlockCta } from "../components/suite/AiGuardBlockCta";
import { I18nProvider } from "../i18n";
import type { WebAuthStatus } from "../ipc/webBridge";
const get = (id: string) => screen.getByTestId(id);
const hit = (suffix: string) => fireEvent.click(get(suffix));
const query = "command-palette-input-palette-search-input";
const search = (text: string) => fireEvent.change(get(query), { target: { value: text } });
const advanced = "unleash.nav.advancedOpen.v1";
const initial = location.href;
beforeEach(() => {
  localStorage.removeItem(advanced);
  history.replaceState(null, "", "/overview");
});
afterEach(() => {
  localStorage.removeItem(advanced);
  history.replaceState(null, "", initial);
  vi.restoreAllMocks();
});
function palette(readOnly = false, enterprise = false) {
  const select = vi.fn<(id: Destination) => void>(),
    close = vi.fn(),
    create = vi.fn(),
    workflow = vi.fn(),
    openDiff = vi.fn(),
    terminal = vi.fn(),
    provider = vi.fn(),
    enterpriseView = vi.fn();
  render(
    <CommandPalette
      theme="light"
      selectSpace={select}
      closePalette={close}
      onCreate={create}
      readOnly={readOnly}
      onCreateWorkflow={workflow}
      onAddProvider={provider}
      allowAddProvider={!enterprise}
      onOpenEnterpriseModels={enterpriseView}
      onOpenDiff={openDiff}
      onOpenTerminals={terminal}
    />,
  );
  return { select, close, create, workflow, openDiff, terminal, provider, enterpriseView };
}
it("NV01 · La palette clavier distingue un retour à la ligne répété, une composition et la navigation volontaire", async () => {
  const p = palette();
  const field = get(query);
  await waitFor(() => {
    expect(field).toHaveFocus();
  });
  search("  creer projet ");
  fireEvent.keyDown(field, { key: "Enter", repeat: true });
  fireEvent.keyDown(field, { key: "Enter", isComposing: true });
  expect(p.create).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: "Enter" });
  expect(p.create).toHaveBeenCalledOnce();
  expect(p.select).toHaveBeenCalledWith("overview");
  expect(p.close).toHaveBeenCalledWith("navigate");
});
it("NV02 · Depuis une recherche sans résultat, les flèches ne valident rien, puis le premier résultat correspond à la nouvelle requête", () => {
  const p = palette(true);
  search("introuvable-septembre");
  const field = get(query);
  fireEvent.keyDown(field, { key: "ArrowDown" });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(p.select).not.toHaveBeenCalled();
  expect(field).toHaveAttribute("aria-expanded", "false");
  search("tableau de bord");
  fireEvent.keyDown(field, { key: "Enter" });
  expect(p.select.mock.calls).toEqual([["overview"]]);
  expect(p.close).toHaveBeenCalledWith("navigate");
});
it("NV03 · La liste complète des groupes donne une destination puis le filtre retire le mode étendu", () => {
  const p = palette();
  search("PAR-");
  expect(screen.getAllByTestId("command-palette-btn-item-l599")).toHaveLength(12);
  hit("command-palette-show-all-groups");
  const groups = screen.getAllByTestId("command-palette-btn-item-l599");
  expect(groups.length).toBeGreaterThan(12);
  search("PAR-WORKFLOWS-05");
  hit("command-palette-btn-item-l599");
  expect(p.select).toHaveBeenCalledWith("workflows");
  expect(p.close).toHaveBeenCalledWith("navigate");
  search("PAR-");
  expect(screen.getAllByTestId("command-palette-btn-item-l599")).toHaveLength(12);
});
it("NV04 · Les actions rapides distinguent la création, les modèles, le terminal et les différences", () => {
  const p = palette();
  for (const [id, cb] of [
    ["command-palette-action-create-workflow", p.workflow],
    ["command-palette-action-add-provider", p.provider],
    ["command-palette-open-terminals", p.terminal],
    ["command-palette-open-diff", p.openDiff],
  ] as const) {
    hit(id);
    expect(cb).toHaveBeenCalledOnce();
  }
  expect(p.close).toHaveBeenCalledTimes(4);
  expect(p.select).not.toHaveBeenCalled();
});
it("NV05 · Les modèles gérés proposent leur propre consultation et la destination Git garde son menu", async () => {
  const p = palette(false, true);
  hit("command-palette-enterprise-models");
  expect(p.enterpriseView).toHaveBeenCalledOnce();
  expect(p.provider).not.toHaveBeenCalled();
  search("worktrees");
  const entries = screen.getAllByTestId("command-palette-btn-item-l539");
  const selected = entries.find((button) => /travail|Git|dossier/i.test(button.textContent));
  if (!selected) throw new Error("Missing Git destination");
  fireEvent.click(selected);
  expect(p.select).toHaveBeenCalledWith("workspaces");
  await waitFor(() => {
    expect(p.close).toHaveBeenCalledTimes(2);
  });
});
it("NV06 · Fermer par Échap ou le bouton annule la sélection sans naviguer", async () => {
  const user = userEvent.setup();
  const p = palette();
  await waitFor(() => {
    expect(get(query)).toHaveFocus();
  });
  hit("command-palette-btn-item-l441");
  expect(p.close).toHaveBeenCalledWith("cancel");
  p.close.mockClear();
  await user.keyboard("{Escape}");
  expect(p.close).toHaveBeenCalledWith("cancel");
  expect(p.select).not.toHaveBeenCalled();
});
it("NV07 · Les flèches rebouclent sous filtre et Entrée ouvre le groupe exact", async () => {
  const p = palette();
  await waitFor(() => {
    expect(get(query)).toHaveFocus();
  });
  search("PAR-");
  const field = get(query);
  fireEvent.keyDown(field, { key: "ArrowUp" });
  const current = field.getAttribute("aria-activedescendant") ?? "";
  expect(document.getElementById(current)).toHaveTextContent(/PAR-/);
  fireEvent.keyDown(field, { key: "ArrowDown" });
  expect(field.getAttribute("aria-activedescendant")).not.toBe(current);
  search("PAR-WORKFLOWS-05");
  fireEvent.keyDown(field, { key: "ArrowUp" });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(p.select).toHaveBeenCalledWith("workflows");
});
function captureClick(id: string) {
  const link = screen.getByTestId<HTMLAnchorElement>(id);
  const observed: string[] = [];
  link.addEventListener(
    "click",
    (event) => {
      event.preventDefault();
      observed.push(link.href);
    },
    { once: true },
  );
  fireEvent.click(link);
  expect(observed).toHaveLength(1);
  return new URL(observed[0] ?? "");
}
const menu = "ovpt-app-switcher-menu",
  trigger = "ovpt-app-switcher-trigger";
for (const [code, lane] of [
  ["NV08", "cloud"],
  ["NV09", "airgap"],
] as const) {
  it(
    code + " · Les applications et le retour portail gardent leur destination pour " + lane,
    () => {
      render(
        <OvptAppSwitcher
          currentApp="unleash"
          t={(s) => s}
          pendingCount={2}
          locationOverride={{
            protocol: "https:",
            hostname: "unleash." + lane + ".demo.ovpt.ai",
            port: "",
          }}
        />,
      );
      hit(trigger);
      expect(get("ovpt-app-link-unleash")).toHaveAttribute("aria-current", "page");
      expect(get("ovpt-app-badge-unleash")).toHaveTextContent("2");
      expect(screen.queryByTestId("ovpt-app-link-ops-console")).toBeNull();
      for (const name of ["dam", "scribe", "hector", "aifm", "unleash"]) {
        if (!screen.queryByTestId(menu)) hit(trigger);
        expect(captureClick("ovpt-app-link-" + name).hostname).toBe(
          name + "." + lane + ".demo.ovpt.ai",
        );
        expect(screen.queryByTestId(menu)).toBeNull();
      }
      hit(trigger);
      expect(captureClick("ovpt-app-switcher-portal-link").origin).toBe("https://demo.ovpt.ai");
      expect(screen.queryByTestId(menu)).toBeNull();
    },
  );
}
it("NV10 · Le sélecteur conserve sa lane à travers un préfixe d’espace et restitue le focus après Échap", () => {
  render(
    <OvptAppSwitcher
      currentApp="unleash"
      t={(s) => s}
      locationOverride={{
        protocol: "https:",
        hostname: "w-85fa.unleash.airgap.demo.ovpt.ai",
        port: "",
      }}
    />,
  );
  hit(trigger);
  expect(get("ovpt-app-link-dam").getAttribute("href")).toContain("dam.airgap.demo.ovpt.ai");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(get(trigger)).toHaveFocus();
  expect(screen.queryByTestId(menu)).toBeNull();
  hit(trigger);
  fireEvent.pointerDown(document.body);
  expect(screen.queryByTestId(menu)).toBeNull();
});
it("NV11 · La destination des modèles transporte le bon espace, la recherche, la langue et le lien de retour", () => {
  history.replaceState(null, "", "/workflows?tab=runs&lang=en");
  const source = location.href;
  render(
    <I18nProvider initialLocale="en">
      <AiGuardBlockCta
        kind="model"
        aiGuardBaseOverride="https://ai-guard.airgap.demo.ovpt.ai"
        workspaceId="devis"
        query="modèle juin"
        testId="provider"
      />
    </I18nProvider>,
  );
  const url = captureClick("provider");
  expect(url.pathname).toBe("/providers");
  expect(url.hostname).toBe("ai-guard.airgap.demo.ovpt.ai");
  expect(url.searchParams.get("ws")).toBe("devis");
  expect(url.searchParams.get("q")).toBe("modèle juin");
  expect(url.searchParams.get("lang")).toBe("en");
  expect(url.searchParams.get("return")).toBe(source);
});
it("NV12 · Le panneau avancé conserve le choix entre deux montages et ne perd pas la destination choisie", () => {
  const active = vi.fn();
  function Nav() {
    const [picked, select] = useState<Destination>("chat");
    return (
      <ShellNavigation
        active={picked}
        narrow={false}
        expanded
        unifiedNav
        onSelect={select}
        onClose={vi.fn()}
        onAdvancedOpenChange={active}
      />
    );
  }
  const v = render(<Nav />);
  hit("nav-advanced-toggle");
  expect(get("nav-advanced-toggle")).toHaveAttribute("aria-expanded", "true");
  expect(localStorage.getItem(advanced)).toBe("1");
  v.unmount();
  render(<Nav />);
  expect(get("nav-advanced-toggle")).toHaveAttribute("aria-expanded", "true");
  hit("shell-nav-tab-reports");
  expect(get("shell-nav-tab-reports")).toHaveAttribute("aria-selected", "true");
  hit("nav-advanced-toggle");
  expect(localStorage.getItem(advanced)).toBe("0");
  expect(get("shell-nav-tab-chat")).toHaveAttribute("tabindex", "0");
  expect(active).toHaveBeenLastCalledWith(false);
});
const person: WebAuthStatus = {
  auth_mode: "oidc",
  authenticated: true,
  actor_label: "atelier",
  display_name: "Équipe Démo",
  read_only: false,
  csrf_token: null,
  unauthenticated_remote_warning: false,
  remote_mode: true,
  secure_context_required_for_clipboard: false,
  capabilities: { secret_write_only: false, remote_oauth: false },
};
it("NV13 · Le menu du profil se replie avant la demande de sortie et neutralise le bouton pendant l’attente", () => {
  const leave = vi.fn();
  const view = (busy: boolean) => (
    <HumanUserChip session={person} onLogout={leave} loggingOut={busy} />
  );
  const v = render(view(true));
  hit("remote-actor-badge");
  expect(get("human-user-menu")).toHaveTextContent("Équipe Démo");
  hit("remote-logout-button");
  expect(leave).not.toHaveBeenCalled();
  v.rerender(view(false));
  hit("remote-logout-button");
  expect(leave).toHaveBeenCalledOnce();
  expect(screen.queryByTestId("human-user-menu")).toBeNull();
  hit("remote-actor-badge");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(get("remote-actor-badge")).toHaveFocus();
});
it("NV14 · Le retour mobile à l’espace reste précis et la sortie appelle uniquement les rappels locaux", async () => {
  const order: string[] = [];
  const dest = "https://ai-guard.airgap.demo.ovpt.ai/workspaces/atlas";
  const status: WebAuthStatus = {
    ...person,
    persistent_workspace: {
      workspace_id: "atlas",
      tenant_id: "atelier",
      label: "Atlas",
      return_url: dest,
      guardport_mode: "broker_only",
      c14_relay_configured: false,
      model_profile_id: null,
      allow_local_api_keys: false,
    },
  };
  render(
    <ShellNavigation
      active="chat"
      narrow
      expanded
      remoteSession={status}
      onClose={() => {
        order.push("fermer");
      }}
      onSelect={vi.fn()}
      onLogout={() => {
        order.push("sortir");
      }}
    />,
  );
  await screen.findByTestId("mobile-drawer-return-link");
  expect(captureClick("mobile-drawer-return-link").href).toBe(dest);
  hit("mobile-drawer-logout");
  expect(order).toEqual(["fermer", "sortir"]);
});
it("NV15 · Le menu du profil se ferme au clic extérieur sans envoyer de demande", () => {
  const close = vi.fn();
  render(<HumanUserChip session={person} onLogout={close} />);
  hit("remote-actor-badge");
  expect(get("remote-actor-badge")).toHaveAttribute("aria-expanded", "true");
  act(() => {
    fireEvent.mouseDown(document.body);
    fireEvent.pointerDown(document.body);
  });
  expect(screen.queryByTestId("human-user-menu")).toBeNull();
  expect(close).not.toHaveBeenCalled();
});
