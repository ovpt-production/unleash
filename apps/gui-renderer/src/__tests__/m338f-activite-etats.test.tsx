// SPDX-License-Identifier: Apache-2.0
// M338 F. Rendu local. Seules les commandes du transport de test sont observées.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
const id = (n: number) => "88000001-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1);
const q = (result: unknown) => ({ result, request_id: id(90), watermark: null });
const ack = (cmd: GuiCommandInput): CommandReceipt => ({
  command_id: cmd.command_id,
  receipt_id: id(91),
  state: "completed",
  aggregate_id: cmd.aggregate_id,
  event_cursor: { stream_id: id(92), sequence: 9 },
  accepted_at: "2027-01-02T10:00:00Z",
  new_revision: cmd.expected_revision + 1,
  operation_id: null,
});
const el = (s: string) => screen.getByTestId(s);
const has = (s: string) => screen.queryByTestId(s);
const key = async (s: string) => screen.findByTestId(s);
const click = async (s: string) => {
  const a = await key(s);
  expect(a).not.toBeDisabled();
  await act(async () => {
    fireEvent.click(a);
    await Promise.resolve();
  });
};
const edit = async (s: string, v: string) => {
  await act(async () => {
    fireEvent.change(el(s), { target: { value: v } });
    await Promise.resolve();
  });
};
const settle = async () =>
  act(async () => {
    await Promise.resolve();
  });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  history.replaceState(null, "", "/");
});

import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import type { ReactNode } from "react";
import { I18nProvider, resetLocaleForTests } from "../i18n";
afterEach(() => {
  cleanup();
  resetLocaleForTests();
});
const dataScope = {
  workspace_id: null,
  slug: "imprimerie",
  label: "Imprimerie",
  confined: false,
  allow_public_workspace_read: false,
  authorized_workspaces: ["imprimerie"],
};
function View({
  children,
  locale = "fr",
  workspace = true,
}: {
  children: ReactNode;
  locale?: string;
  workspace?: boolean;
}) {
  const base = useRuntimeContext();
  return (
    <I18nProvider initialLocale={locale}>
      <RuntimeContext.Provider
        value={{ ...base, runtimeMode: "web", dataWorkspaceScope: workspace ? dataScope : null }}
      >
        {children}
      </RuntimeContext.Provider>
    </I18nProvider>
  );
}

const emulator = vi.hoisted(() => {
  const wheel: (ev: WheelEvent) => boolean = () => true;
  return {
    scroll: vi.fn(),
    write: vi.fn(),
    dispose: vi.fn(),
    reset: vi.fn(),
    offline: false,
    wheel,
  };
});
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 64;
    rows = 10;
    textarea = document.createElement("textarea");
    element = document.createElement("div");
    buffer = {
      active: {
        viewportY: 40,
        baseY: 40,
        length: 50,
        getLine: (n: number) => (n < 50 ? { isWrapped: false } : undefined),
      },
    };
    options: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) {
      this.options = opts;
    }
    open(host: HTMLElement) {
      if (emulator.offline) throw new Error("Émulateur absent");
      const view = document.createElement("div");
      view.className = "xterm-viewport";
      Object.defineProperty(view, "clientHeight", { value: 200 });
      this.element.append(view, this.textarea);
      host.append(this.element);
    }
    attachCustomWheelEventHandler(cb: (ev: WheelEvent) => boolean) {
      emulator.wheel = cb;
    }
    write(text: string, done?: () => void) {
      emulator.write(text);
      done?.();
    }
    onRender(cb: () => void) {
      cb();
      return { dispose: vi.fn() };
    }
    onScroll() {
      return { dispose: vi.fn() };
    }
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
    }
    scrollToLine(line: number) {
      this.buffer.active.viewportY = Math.max(0, Math.min(40, line));
      emulator.scroll(this.buffer.active.viewportY);
    }
    scrollLines(delta: number) {
      this.scrollToLine(this.buffer.active.viewportY + delta);
    }
    scrollPages(pages: number) {
      this.scrollLines(pages * this.rows);
    }
    scrollToTop() {
      this.scrollToLine(0);
    }
    scrollToBottom() {
      this.scrollToLine(40);
    }
    reset = emulator.reset;
    dispose = emulator.dispose;
  },
}));
import { TerminalsSpace } from "../spaces/TerminalsSpace";
import { ActionInboxDrawer } from "../components/ActionInboxDrawer";
import { BackupsPanel } from "../spaces/terminals/BackupsPanel";
const recovery = "terminals-disclosure-actions-a-reconcilier-p0-en",
  recoveryNote = "terminals-recovery-workspace-scope-notice",
  backupNote = "backups-workspace-scope-notice",
  backupMenu = "terminals-disclosure-sauvegardes-et-restauration",
  inbox = "topbar-action-inbox-trigger",
  backupButton = "backups-btn-restaurer-la-sauvegarde",
  dialog = "restore-backup-confirmation";
const process = {
  terminal_id: id(21),
  process_run_uuid: id(41),
  lease_id: id(51),
  resource_fence: 7,
  action_id: id(31),
  state: "live",
  revision: 9,
  control_revision: 3,
  next_input_seq: 2,
  cwd_canonical: "/exemple/Papier",
};
const issue = {
  action_id: id(31),
  state: "outcome_unknown",
  project_id: project,
  last_dispatch_id: id(33),
  revision: 4,
  reason: "Retour de lot",
};
const entry = {
  event_type: "BackupRequested",
  payload: { backup_id: id(92) },
  occurred_at: "2027-01-02T08:10:00Z",
};
function busWith(cfg: FixtureConfig = {}) {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  return new FixtureTransport({
    queries: {
      ListProjects: q([{ project_id: project, name: "Papeterie", revision: 3 }]),
      ListProcesses: q({ items: [process] }),
      InspectRecovery: q({ items: [issue] }),
      ReadTerminalLog: q({ text: "Sortie du lot" }),
      ListAlerts: q({ items: [] }),
      ListMissions: q({ items: [] }),
      SearchEvents: q({ items: [entry] }),
      GetBackupManifest: q({
        backup_id: id(92),
        state: "completed",
        action_state: "completed",
        lineage_status: "current",
        manifest_digest: "lot-092",
      }),
      ...cfg.queries,
    },
    commands: { ResizeTerminal: ack, ...cfg.commands },
  });
}
it("FE01 Le centre À traiter renouvelle son compteur lorsque le contexte d’affichage change", async () => {
  const bus = busWith(),
    update = vi.fn();
  const view = (workspace: boolean) => (
    <View workspace={workspace}>
      <ActionInboxDrawer enabled transport={bus} projectId={project} onCountChange={update} />
    </View>
  );
  const ui = render(view(false));
  await settle();
  expect(update).toHaveBeenLastCalledWith(1);
  await click(inbox);
  expect(el("action-inbox-reconcile-" + issue.action_id)).toBeVisible();
  ui.rerender(view(true));
  await settle();
  expect(update).toHaveBeenLastCalledWith(0);
  expect(has("action-inbox-reconcile-" + issue.action_id)).toBeNull();
  expect(el("action-inbox-empty")).toBeVisible();
  ui.rerender(view(false));
  await settle();
  expect(update).toHaveBeenLastCalledWith(1);
  expect(el("action-inbox-reconcile-" + issue.action_id)).toBeVisible();
});
it("FE02 Au démarrage de la vue par espace une mission en attente reste visible et distincte de la reprise globale", async () => {
  const bus = busWith({
    queries: {
      ListMissions: q([
        {
          mission_id: id(9),
          title: "Chiffrer les lots",
          state: "needs_review",
          project_id: project,
          revision: 6,
        },
      ]),
    },
  });
  const update = vi.fn();
  render(
    <View>
      <ActionInboxDrawer enabled transport={bus} projectId={project} onCountChange={update} />
    </View>,
  );
  await settle();
  await click(inbox);
  expect(update).toHaveBeenLastCalledWith(1);
  expect(el("action-inbox-drawer")).toHaveTextContent("Chiffrer les lots");
  expect(has("action-inbox-empty")).toBeNull();
});
it("FE03 Les notes de reprise et sauvegarde en mode espace sont lisibles dans les deux langues", async () => {
  for (const locale of ["fr", "en"]) {
    const bus = busWith();
    render(
      <View locale={locale}>
        <TerminalsSpace transport={bus} showActivityHeading />
      </View>,
    );
    await settle();
    await click(recovery);
    expect(el(recoveryNote)).toHaveAttribute("role", "note");
    expect(el(recoveryNote)).toHaveTextContent(
      locale === "fr" ? /rapport de reprise/ : /recovery report/,
    );
    expect(has("terminals-view-aucune-action-visible-ne-cor")).toBeNull();
    expect(has("terminals-btn-selectionner")).toBeNull();
    await click(backupMenu);
    expect(await key(backupNote)).toHaveTextContent(locale === "fr" ? /sauvegardes/ : /backups/);
    expect(has("selected-backup-summary")).toBeNull();
    cleanup();
    vi.restoreAllMocks();
  }
});
it("FE04 Après changement de contexte, le résumé de reprise ne doit plus annoncer un ancien nombre d’actions", async () => {
  const bus = busWith();
  const view = (workspace: boolean) => (
    <View workspace={workspace}>
      <TerminalsSpace transport={bus} />
    </View>
  );
  const ui = render(view(false));
  await settle();
  await click(recovery);
  expect(el(recovery)).toHaveTextContent("1");
  ui.rerender(view(true));
  await settle();
  expect(el(recoveryNote)).toBeVisible();
  expect(el(recovery)).not.toHaveTextContent(/1 en attente/);
});
it("FE05 La note sur les sauvegardes remplace le panneau sans produire une erreur de chargement", async () => {
  const bus = busWith();
  const view = (workspace: boolean) => (
    <View workspace={workspace}>
      <BackupsPanel transport={bus} />
    </View>
  );
  const ui = render(view(false));
  await settle();
  expect(el("selected-backup-summary")).toHaveTextContent(id(92));
  ui.rerender(view(true));
  await settle();
  expect(el(backupNote)).toBeVisible();
  expect(has("backups-catalog-error")).toBeNull();
  expect(has("selected-backup-summary")).toBeNull();
  ui.rerender(view(false));
  await settle();
  expect(el("selected-backup-summary")).toHaveTextContent(id(92));
});
it("FE06 Une confirmation de restauration cachée par changement de contexte ne doit pas revenir spontanément", async () => {
  const bus = busWith();
  const view = (workspace: boolean) => (
    <View workspace={workspace}>
      <BackupsPanel transport={bus} />
    </View>
  );
  const ui = render(view(false));
  await settle();
  await click(backupButton);
  expect(el(dialog)).toBeVisible();
  ui.rerender(view(true));
  await settle();
  expect(has(dialog)).toBeNull();
  ui.rerender(view(false));
  await settle();
  expect(bus.commands("RestoreBackup")).toHaveLength(0);
  expect(has(dialog)).toBeNull();
});
it("FE07 Le repli explicite ferme la confirmation sans perdre la cible courante", async () => {
  const bus = busWith();
  const view = (active: boolean) => (
    <View workspace={false}>
      <BackupsPanel transport={bus} active={active} />
    </View>
  );
  const ui = render(view(true));
  await settle();
  await click(backupButton);
  expect(el(dialog)).toBeVisible();
  ui.rerender(view(false));
  await settle();
  ui.rerender(view(true));
  await settle();
  expect(has(dialog)).toBeNull();
  expect(el("selected-backup-summary")).toHaveTextContent(id(92));
  expect(bus.commands("RestoreBackup")).toHaveLength(0);
});
it("FE08 Les dimensions et l’invite anglaises réagissent aux valeurs valides et invalides sans conserver de texte français", async () => {
  const bus = busWith();
  render(
    <View workspace={false} locale="en">
      <TerminalsSpace transport={bus} />
    </View>,
  );
  await settle();
  expect(el("terminals-pty-input")).toHaveAttribute("placeholder", "Enter a command");
  await click("terminals-disclosure-dimensions-du-terminal");
  const rows = "terminals-input-item-l1434",
    cols = "terminals-input-item-l1449",
    send = "terminals-btn-item-l1462";
  expect(el(cols)).toHaveAccessibleName("Columns");
  await edit(rows, "31");
  await edit(cols, "92");
  expect(el(send)).toHaveTextContent("Resize (31×92)");
  await edit(cols, "0");
  expect(el(send)).toBeDisabled();
  expect(el(send)).toHaveTextContent("Resize");
  await edit(cols, "92");
  await click(send);
  expect(bus.commands("ResizeTerminal")[0]?.request.payload).toMatchObject({
    rows: 31,
    cols: 92,
    terminal_id: id(21),
  });
});
it("FE09 Le dépliant garde son rôle natif et la case accepte la touche Espace après migration des primitives", async () => {
  const bus = busWith();
  render(
    <View workspace={false}>
      <TerminalsSpace transport={bus} />
    </View>,
  );
  await settle();
  const user = userEvent.setup();
  const summary = el(recovery);
  expect(summary.parentElement).toHaveClass("ovpt-disclosure");
  summary.focus();
  expect(summary).toHaveFocus();
  await user.click(summary);
  expect(summary.closest("details")?.open).toBe(true);
  const field = el("terminals-select-decision-humaine");
  expect(field).toHaveClass("ovpt-ui-select-control");
  await user.selectOptions(field, "abandon_effect");
  expect(field).toHaveValue("abandon_effect");
  const check = el("terminals-toggle-item-l2154");
  expect(check).toHaveClass("ovpt-ui-checkbox-control");
  check.focus();
  await user.keyboard(" ");
  expect(check).toBeChecked();
  await user.keyboard(" ");
  expect(check).not.toBeChecked();
  expect(bus.commands("ResolveActionOutcome")).toHaveLength(0);
});
it("FE10 Un retour depuis la vue par espace vers le panneau ordinaire relit le catalogue sans masquer la sélection", async () => {
  const bus = busWith();
  const view = (workspace: boolean) => (
    <View workspace={workspace}>
      <TerminalsSpace transport={bus} />
    </View>
  );
  const ui = render(view(true));
  await settle();
  await click(recovery);
  expect(el(recoveryNote)).toBeVisible();
  ui.rerender(view(false));
  await settle();
  expect(has(recoveryNote)).toBeNull();
  expect(el("terminals-btn-selectionner")).toBeVisible();
  expect(el(recovery)).toHaveTextContent("1");
});
