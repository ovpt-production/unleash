// SPDX-License-Identifier: Apache-2.0
// M338 F. Rendu local. Seules les commandes du transport de test sont observées.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
const id = (n: number) => "88000001-0000-4000-8000-" + String(n).padStart(12, "0");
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
import { BackupsPanel } from "../spaces/terminals/BackupsPanel";
const target = id(33),
  second = id(34),
  newId = id(35),
  summary = "selected-backup-summary",
  restore = "backups-btn-restaurer-la-sauvegarde",
  dialog = "restore-backup-confirmation",
  approve = "backups-btn-confirmer-la-restauration",
  verify = "backups-btn-valider-la-sauvegarde",
  create = "backups-btn-creer-une-sauvegarde",
  manual = "backups-input-item-l836";
const entry = (backup_id: string) => ({
  event_type: "BackupRequested",
  payload: { backup_id },
  occurred_at: "2027-01-02T08:10:00Z",
});
const manifest = (backup_id = target, state = "completed", manifest_digest = "lot-1") => ({
  backup_id,
  state,
  action_state: "completed",
  lineage_status: "current",
  manifest_digest,
});
async function mount(cfg: FixtureConfig = {}, held = false) {
  const changed = vi.fn();
  const bus = new FixtureTransport({
    queries: {
      SearchEvents: q({ items: [entry(target), entry(second)] }),
      GetBackupManifest: ({ payload }) => q(manifest(String(payload.backup_id))),
      ...cfg.queries,
    },
    commands: {
      RestoreBackup: ack,
      ValidateBackup: ack,
      RequestBackup: (c) => ({ ...ack(c), aggregate_id: newId }),
      ...cfg.commands,
    },
  });
  if (held) bus.hold("GetBackupManifest");
  render(
    <View workspace={false}>
      <BackupsPanel transport={bus} onMutation={changed} />
    </View>,
  );
  await settle();
  return { bus, changed };
}
it("FB01 La restauration attend une confirmation explicite sur une fiche terminée et conserve son identifiant", async () => {
  const { bus, changed } = await mount();
  await click(restore);
  await click("backups-disclosure-technical-details");
  expect(el(dialog)).toHaveTextContent(target);
  expect(el(dialog)).toHaveTextContent("lot-1");
  expect(bus.commands("RestoreBackup")).toHaveLength(0);
  await click(approve);
  expect(bus.commands("RestoreBackup")[0]?.request).toMatchObject({
    aggregate_id: target,
    payload: {
      backup_id: target,
      expected_manifest_digest: "lot-1",
      confirm_exclusive_recovery: true,
    },
  });
  expect(changed).toHaveBeenCalledOnce();
  expect(has(dialog)).toBeNull();
});
it("FB02 Tant que le manifeste est en vol on ne doit pas déclencher une restauration privée de référence", async () => {
  const { bus } = await mount({}, true);
  expect(bus.queries("GetBackupManifest")[0]?.request.payload.backup_id).toBe(target);
  expect(el(summary)).toHaveTextContent(target);
  await act(async () => {
    fireEvent.click(el(restore));
    await Promise.resolve();
  });
  const button = has(approve);
  if (button)
    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });
  const sent = bus.commands("RestoreBackup").map((c) => c.request.payload.expected_manifest_digest);
  await act(() => bus.release("GetBackupManifest"));
  expect(sent).toEqual([]);
});
it("FB03 Une sauvegarde qui a échoué ne doit pas être proposée comme un instantané restaurable", async () => {
  const { bus } = await mount({ queries: { GetBackupManifest: q(manifest(target, "failed")) } });
  expect(el(summary)).toHaveTextContent(target);
  expect(bus.queries("GetBackupManifest")).toHaveLength(1);
  expect(el(restore)).toBeDisabled();
});
it("FB04 Une sauvegarde annulée ne doit pas être proposée comme un instantané restaurable", async () => {
  const { bus } = await mount({ queries: { GetBackupManifest: q(manifest(target, "cancelled")) } });
  expect(el(summary)).toHaveTextContent(target);
  expect(bus.queries("GetBackupManifest")).toHaveLength(1);
  expect(el(restore)).toBeDisabled();
});
it("FB05 Une sauvegarde non terminée ne doit pas déjà solliciter sa restauration", async () => {
  const { bus } = await mount({ queries: { GetBackupManifest: q(manifest(target, "executing")) } });
  expect(el("backups-badge-en-cours-d-execution")).toBeVisible();
  expect(bus.commands("RestoreBackup")).toHaveLength(0);
  expect(el(restore)).toBeDisabled();
});
it("FB06 Une sauvegarde invalide ne peut pas commencer le parcours de restauration", async () => {
  const { bus } = await mount({ queries: { GetBackupManifest: q(manifest(target, "invalid")) } });
  expect(el("backups-badge-invalide")).toBeVisible();
  expect(el(restore)).toBeDisabled();
  await act(async () => {
    fireEvent.click(el(restore));
    await Promise.resolve();
  });
  expect(has(dialog)).toBeNull();
  expect(bus.commands("RestoreBackup")).toHaveLength(0);
});
it("FB07 Un reçu de restauration rejeté n’appelle aucun rafraîchissement métier", async () => {
  const { bus, changed } = await mount({
    commands: { RestoreBackup: (c) => ({ ...ack(c), state: "rejected" }) },
  });
  await click(restore);
  await click(approve);
  expect(bus.commands("RestoreBackup")).toHaveLength(1);
  expect(changed).not.toHaveBeenCalled();
  expect(el("backup-check-warning")).toBeVisible();
});
it("FB08 Lorsqu’un manifeste change après ouverture, conserver la confirmation ancienne ne doit pas suffire pour la nouvelle version", async () => {
  let label = "lot-1";
  const { bus } = await mount({
    queries: { GetBackupManifest: () => q(manifest(target, "completed", label)) },
  });
  await click(restore);
  await click("backups-disclosure-technical-details");
  expect(el(dialog)).toHaveTextContent("lot-1");
  label = "lot-2";
  await click(verify);
  expect(bus.queries("GetBackupManifest").length).toBeGreaterThan(1);
  const confirm = has(approve);
  if (confirm)
    await act(async () => {
      fireEvent.click(confirm);
      await Promise.resolve();
    });
  expect(
    bus.commands("RestoreBackup").map((c) => c.request.payload.expected_manifest_digest),
  ).not.toContain("lot-2");
});
it("FB09 Une relecture inchangée n’altère pas la référence de confirmation", async () => {
  const { bus } = await mount();
  await click(restore);
  await click(verify);
  expect(bus.queries("GetBackupManifest").length).toBeGreaterThan(1);
  await click(approve);
  expect(bus.commands("RestoreBackup")[0]?.request.payload.expected_manifest_digest).toBe("lot-1");
});
it("FB10 L’indicateur de validation automatique doit correspondre au reçu demandé", async () => {
  const { bus } = await mount({
    commands: { ValidateBackup: (c) => ({ ...ack(c), aggregate_id: target, command_id: id(72) }) },
  });
  await click(create);
  expect(bus.commands("ValidateBackup")[0]?.request.aggregate_id).toBe(newId);
  expect(el(summary)).toHaveTextContent(newId);
  expect(has("backup-integrity-verified")).toBeNull();
});
it("FB11 La validation manuelle d’un reçu discordant ne doit pas être affichée comme réussie", async () => {
  const { bus } = await mount({
    commands: { ValidateBackup: (c) => ({ ...ack(c), aggregate_id: second, command_id: id(72) }) },
  });
  await click(verify);
  expect(bus.commands("ValidateBackup")[0]?.request.aggregate_id).toBe(target);
  expect(has("backup-integrity-verified")).toBeNull();
  expect(el("backup-command-lock-banner")).toBeVisible();
});
it("FB12 Une sélection manuelle annule la confirmation épinglée et modifie uniquement la nouvelle fiche", async () => {
  const { bus } = await mount();
  await click(restore);
  await click("backups-disclosure-choisir-une-sauvegarde-par-i");
  await edit(manual, second);
  expect(el(summary)).toHaveTextContent(second);
  expect(has(dialog)).toBeNull();
  expect(bus.commands("RestoreBackup")).toHaveLength(0);
});
it("FB13 Un contrôle réussi de la sauvegarde A ne doit pas décorer B au moment où le reçu arrive", async () => {
  const { bus } = await mount();
  bus.hold("ValidateBackup");
  await click(verify);
  await click("backups-disclosure-choisir-une-sauvegarde-par-i");
  await edit(manual, second);
  await act(() => bus.release("ValidateBackup"));
  expect(el(summary)).toHaveTextContent(second);
  expect(has("backup-integrity-verified")).toBeNull();
  await edit(manual, target);
  expect(el("backup-integrity-verified")).toBeVisible();
});
it("FB14 Le reçu terminé issu de la création et de la vérification automatique rend un unique signal de réussite", async () => {
  const { bus } = await mount();
  await click(create);
  expect(bus.commands("RequestBackup")).toHaveLength(1);
  expect(bus.commands("ValidateBackup")).toHaveLength(1);
  expect(bus.commands("ValidateBackup")[0]?.request.aggregate_id).toBe(newId);
  expect(el(summary)).toHaveTextContent(newId);
  expect(el("backup-integrity-verified")).toBeVisible();
});
it("FB15 Toute relecture du même dossier devenu invalide doit retirer l’état positif hérité du contrôle", async () => {
  let invalid = false;
  await mount({
    queries: { GetBackupManifest: () => q(manifest(target, invalid ? "invalid" : "completed")) },
    commands: {
      ValidateBackup: (c) => {
        invalid = true;
        return ack(c);
      },
    },
  });
  await click(verify);
  expect(el(restore)).toBeDisabled();
  expect(el("backups-badge-invalide")).toBeVisible();
  expect(has("backup-integrity-verified")).toBeNull();
});
