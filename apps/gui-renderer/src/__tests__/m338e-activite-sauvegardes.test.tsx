// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { CommandReceipt, GuiCommandInput } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";
const id = (n: number) => "88000000-0000-4000-8000-" + String(n).padStart(12, "0");
const q = (result: unknown) => ({ result, request_id: id(90), watermark: null });
const ack = (cmd: GuiCommandInput): CommandReceipt => ({
  command_id: cmd.command_id,
  receipt_id: id(91),
  state: "completed",
  aggregate_id: cmd.aggregate_id,
  event_cursor: { stream_id: id(92), sequence: 9 },
  accepted_at: "2027-01-01T10:00:00Z",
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
const type = (s: string, v: string) => fireEvent.change(el(s), { target: { value: v } });
const pick = async (s: string, re: RegExp) => {
  const user = userEvent.setup();
  await user.click(await key(s + "-toggle"));
  await user.click(await screen.findByRole("option", { name: re }));
};
const settle = async () =>
  act(async () => {
    await Promise.resolve();
  });
function fail(): never {
  throw Object.assign(new Error("Service indisponible"), { code: "Busy" });
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  history.replaceState(null, "", "/");
});

import { BackupsPanel } from "../spaces/terminals/BackupsPanel";
import type { FixtureConfig } from "../test/fixtureTransport";
const P = "backups-btn-",
  field = "backups-field-sauvegarde",
  text = "backups-input-item-l836",
  disclose = "backups-disclosure-choisir-une-sauvegarde-par-i",
  more = P + "charger-les-sauvegardes-suiv",
  create = P + "creer-une-sauvegarde",
  check = P + "valider-la-sauvegarde",
  restore = P + "restaurer-la-sauvegarde",
  confirm = P + "confirmer-la-restauration",
  panel = "restore-backup-confirmation",
  summary = "selected-backup-summary",
  verified = "backups-badge-manifeste-valide",
  pending = "backup-validation-pending-badge";
const A = id(10),
  B = id(12),
  C = id(13);
const entry = (backup_id: string) => ({
  event_type: "BackupRequested",
  payload: { backup_id },
  occurred_at: "2026-12-27T09:00:00Z",
});
const manifest = (backup_id: unknown, state = "completed", manifest_digest = "lot-1") => ({
  backup_id,
  state,
  action_state: "completed",
  lineage_status: "current",
  manifest_digest,
});
async function mount({
  err = false,
  config = {},
  deep = "",
}: { err?: boolean; config?: FixtureConfig; deep?: string } = {}) {
  const mutation = vi.fn();
  const bus = new FixtureTransport({
    queries: {
      SearchEvents: ({ payload }) => {
        if (err) {
          err = false;
          fail();
        }
        return q(
          payload.opaque_cursor
            ? { items: [entry(A), entry(B)] }
            : { items: [entry(A)], next_cursor: "archive2" },
        );
      },
      GetBackupManifest: ({ payload }) => q(manifest(payload.backup_id)),
      ...config.queries,
    },
    commands: {
      RequestBackup: (c) => ({ ...ack(c), aggregate_id: C, new_revision: 3 }),
      ValidateBackup: ack,
      RestoreBackup: ack,
      ...config.commands,
    },
  });
  history.replaceState(null, "", "/?autre=ok" + deep);
  const view = render(<BackupsPanel transport={bus} onMutation={mutation} />);
  await settle();
  return {
    bus,
    mutation,
    hide: () => {
      view.rerender(<BackupsPanel transport={bus} onMutation={mutation} active={false} />);
    },
  };
}
const target = () => new URL(location.href).searchParams.get("backup");
it("BP01 [303,304,305] Recharger le catalogue puis distinguer deux sauvegardes datées de la même seconde", async () => {
  const { bus } = await mount({ err: true });
  expect(el("backups-catalog-error")).toBeVisible();
  await click(P + "reessayer-la-lecture");
  await settle();
  expect(el(summary)).toHaveTextContent(A);
  await click(more);
  await settle();
  expect(bus.queries("SearchEvents").at(-1)?.request.payload.opaque_cursor).toBe("archive2");
  expect(has(more)).toBeNull();
  await pick(field, /00000012/);
  expect(el(summary)).toHaveTextContent(B);
  expect(target()).toBe(B);
  expect(bus.queries("GetBackupManifest").at(-1)?.request.payload.backup_id).toBe(B);
});
it("BP02 [306,307,308] Une référence incorrecte est signalée et sa correction restaure le détail technique", async () => {
  const { bus } = await mount();
  await click(disclose);
  expect(el(text)).toBeVisible();
  type(text, "incomplet");
  expect(el("backups-alert-verifiez-l-identifiant-de-sa")).toBeVisible();
  expect(el(check)).toBeDisabled();
  expect(el(restore)).toBeDisabled();
  type(text, B);
  await settle();
  expect(el(text)).toHaveValue(B);
  expect(target()).toBe(B);
  expect(bus.queries("GetBackupManifest").at(-1)?.request.payload.backup_id).toBe(B);
  const label = "backups-disclosure-details-techniques-de-la-sau";
  await click(label);
  const box = must(el(label).closest("details"));
  expect(box.open).toBe(true);
  expect(box).toHaveTextContent(B);
  await click(label);
  expect(box.open).toBe(false);
});
it("BP03 [309] La création terminée cible automatiquement la nouvelle sauvegarde pour la validation", async () => {
  const { bus } = await mount();
  await click(disclose);
  type(text, A);
  await click(create);
  await settle();
  expect(bus.commands("RequestBackup")).toHaveLength(1);
  expect(bus.commands("ValidateBackup")[0]?.request).toMatchObject({
    aggregate_id: C,
    expected_revision: 3,
    payload: { backup_id: C },
  });
  expect(el(text)).toHaveValue("");
  expect(target()).toBe(C);
  expect(el(verified)).toBeVisible();
});
it("BP04 [310] Une validation simplement acceptée reste en attente", async () => {
  const { bus } = await mount({
    config: {
      commands: { ValidateBackup: (c) => ({ ...ack(c), state: "accepted", operation_id: id(90) }) },
    },
  });
  await click(check);
  await settle();
  expect(bus.commands("ValidateBackup")[0]?.request).toMatchObject({
    aggregate_id: A,
    payload: { backup_id: A },
  });
  expect(el(pending)).toBeVisible();
  expect(has(verified)).toBeNull();
});
it("BP05 [311,313,314,315] La restauration épingle le bon manifeste, attend la confirmation et tolère l’annulation", async () => {
  const { bus, mutation } = await mount();
  await click(restore);
  expect(el(panel)).toBeVisible();
  expect(bus.commands("RestoreBackup")).toHaveLength(0);
  const detail = "backups-disclosure-technical-details";
  await click(detail);
  const details = must(el(detail).closest("details"));
  expect(details.open).toBe(true);
  expect(details).toHaveTextContent(A);
  expect(details).toHaveTextContent("lot-1");
  await click(P + "annuler");
  expect(has(panel)).toBeNull();
  expect(bus.commands("RestoreBackup")).toHaveLength(0);
  await click(restore);
  await click(confirm);
  await settle();
  expect(bus.commands("RestoreBackup")[0]?.request).toMatchObject({
    aggregate_id: A,
    payload: { backup_id: A, confirm_exclusive_recovery: true, expected_manifest_digest: "lot-1" },
  });
  expect(mutation).toHaveBeenCalledOnce();
  expect(has(panel)).toBeNull();
});
it("BP06 [312] Abandonner le suivi d’une réponse inconnue libère les boutons sans doublon", async () => {
  const { bus } = await mount({
    config: {
      commands: {
        ValidateBackup: () => {
          throw new Error("Interruption simulée");
        },
      },
    },
  });
  await click(check);
  await settle();
  expect(el("backup-command-lock-banner")).toBeVisible();
  expect(el(create)).toBeDisabled();
  await click(P + "abandonner-le-suivi-et-dever");
  expect(has("backup-command-lock-banner")).toBeNull();
  expect(el(create)).toBeEnabled();
  expect(bus.commands("ValidateBackup")).toHaveLength(1);
  expect(bus.commands("RestoreBackup")).toHaveLength(0);
});
it("BP07 [] Un changement de sélection et le repli annulent chacun une restauration non confirmée", async () => {
  const { bus, hide } = await mount();
  await click(restore);
  await click(disclose);
  type(text, B);
  await settle();
  expect(has(panel)).toBeNull();
  expect(target()).toBe(B);
  await click(restore);
  expect(el(panel)).toBeVisible();
  hide();
  expect(has(panel)).toBeNull();
  expect(bus.commands("RestoreBackup")).toHaveLength(0);
});
it("BP08 [] Un ancien succès ne doit pas masquer une nouvelle vérification simplement acceptée", async () => {
  let n = 0;
  const { bus } = await mount({
    config: {
      commands: {
        ValidateBackup: (c) =>
          ++n === 1 ? ack(c) : { ...ack(c), state: "accepted", operation_id: id(93) },
      },
    },
  });
  await click(check);
  await settle();
  expect(el(verified)).toBeVisible();
  await click(check);
  await settle();
  expect(bus.commands("ValidateBackup")).toHaveLength(2);
  expect(has(pending)).not.toBeNull();
  expect(has(verified)).toBeNull();
});
it("BP09 [] Un manifeste relu invalide ne doit plus cohabiter avec le badge de vérification réussie", async () => {
  let invalid = false;
  await mount({
    config: {
      queries: {
        GetBackupManifest: ({ payload }) =>
          q(manifest(payload.backup_id, invalid ? "invalid" : "completed")),
      },
      commands: {
        ValidateBackup: (c) => {
          invalid = true;
          return ack(c);
        },
      },
    },
  });
  await click(check);
  await settle();
  expect(el("backups-badge-invalide")).toBeVisible();
  expect(el(restore)).toBeDisabled();
  expect(has("backup-integrity-verified")).toBeNull();
});
it("BP10 [] Changer de cible via l’historique doit rafraîchir la sélection et la lecture du manifeste", async () => {
  const { bus } = await mount({ deep: "&backup=" + A });
  expect(target()).toBe(A);
  act(() => {
    history.replaceState(null, "", "/?backup=" + B);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await settle();
  expect(bus.queries("GetBackupManifest").at(-1)?.request.payload.backup_id).toBe(B);
  expect(el(summary)).toHaveTextContent(B);
});
it("BP11 [] Une panne du manifeste révoque la confirmation et ne soumet rien", async () => {
  const { bus } = await mount({ config: { queries: { GetBackupManifest: fail } } });
  await click(restore);
  await settle();
  expect(has(panel)).toBeNull();
  expect(el("restore-confirm-cancelled-notice")).toBeVisible();
  expect(bus.commands("RestoreBackup")).toHaveLength(0);
});
it("BP12 [] Un manifeste pour une autre sauvegarde ne doit pas permettre une restauration de la première", async () => {
  const { bus } = await mount({ config: { queries: { GetBackupManifest: q(manifest(B)) } } });
  expect(bus.queries("GetBackupManifest").at(-1)?.request.payload.backup_id).toBe(A);
  fireEvent.click(el(restore));
  await settle();
  if (has(confirm))
    await act(async () => {
      fireEvent.click(el(confirm));
      await Promise.resolve();
    });
  expect(bus.commands("RestoreBackup")).toHaveLength(0);
});

import { cleanup } from "@testing-library/react";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
it("BP13 [] Une validation rejetée ou bloquée est signalée sans lancer de restauration", async () => {
  for (const state of ["rejected", "blocked"] as const) {
    const { bus } = await mount({
      config: { commands: { ValidateBackup: (c) => ({ ...ack(c), state }) } },
    });
    await click(check);
    await settle();
    expect(el("backup-check-warning")).toBeVisible();
    expect(has(verified)).toBeNull();
    expect(bus.commands("RestoreBackup")).toHaveLength(0);
    cleanup();
  }
});
it("BP14 [] Le refus de restauration referme le dialogue, prévient et n’annonce aucune mutation", async () => {
  const { mutation, bus } = await mount({
    config: { commands: { RestoreBackup: (c) => ({ ...ack(c), state: "rejected" }) } },
  });
  await click(restore);
  await click(confirm);
  await settle();
  expect(bus.commands("RestoreBackup")).toHaveLength(1);
  expect(mutation).not.toHaveBeenCalled();
  expect(has(panel)).toBeNull();
  expect(el("backup-check-warning")).toBeVisible();
});
it("BP15 [] La création acceptée en attente reste sélectionnée, sans validation automatique prématurée", async () => {
  const { bus } = await mount({
    config: {
      commands: {
        RequestBackup: (c) => ({
          ...ack(c),
          state: "accepted",
          aggregate_id: C,
          operation_id: id(90),
        }),
      },
    },
  });
  await click(create);
  await settle();
  expect(target()).toBe(C);
  expect(bus.commands("ValidateBackup")).toHaveLength(0);
  expect(has(verified)).toBeNull();
  await click(create);
  await settle();
  const user = userEvent.setup();
  await user.click(el(field + "-toggle"));
  expect(screen.getAllByRole("option")).toHaveLength(2);
  await user.keyboard("{Escape}");
});
it("BP16 [] Après un contrôle refusé, puis une réponse en attente, une validation terminée seule rétablit le succès", async () => {
  let n = 0;
  const { bus } = await mount({
    config: {
      commands: {
        ValidateBackup: (c) => {
          n++;
          if (n === 1)
            throw Object.assign(new Error("Service en maintenance"), { code: "Conflict" });
          if (n === 2) return { ...ack(c), state: "accepted" };
          return ack(c);
        },
      },
    },
  });
  await click(check);
  await settle();
  expect(el("backup-check-warning")).toBeVisible();
  await click(check);
  await settle();
  expect(el(pending)).toBeVisible();
  expect(has("backup-check-warning")).toBeNull();
  await click(check);
  await settle();
  expect(has(pending)).toBeNull();
  expect(el(verified)).toBeVisible();
  expect(bus.commands("ValidateBackup")).toHaveLength(3);
});
it("BP17 [] Une erreur déclarant les données invalides supprime la validation précédente et empêche la restauration", async () => {
  let n = 0;
  await mount({
    config: {
      commands: {
        ValidateBackup: (c) => {
          if (n++ === 1)
            throw Object.assign(new Error("Support incompatible"), { code: "InvalidArgument" });
          return ack(c);
        },
      },
    },
  });
  await click(check);
  await settle();
  expect(el(verified)).toBeVisible();
  await click(check);
  await settle();
  expect(has(verified)).toBeNull();
  expect(has("backup-integrity-verified")).toBeNull();
  expect(el("backups-badge-invalide")).toBeVisible();
  expect(el(restore)).toBeDisabled();
  await click(check);
  await settle();
  expect(el(verified)).toBeVisible();
  expect(el(restore)).toBeEnabled();
});
it("BP18 [] La liste dédoublonne les événements et n’expose que les références de sauvegarde utilisables", async () => {
  const { bus } = await mount({
    config: {
      queries: {
        SearchEvents: q([
          { event_type: "RunCreated", aggregate_id: C },
          { event_type: "BackupRequested", aggregate_id: "court" },
          { event_type: "BackupValidated", aggregate_id: A },
          entry(A),
          entry(B),
        ]),
      },
    },
  });
  expect(bus.queries("GetBackupManifest")[0]?.request.payload.backup_id).toBe(A);
  const user = userEvent.setup();
  await user.click(el(field + "-toggle"));
  expect(screen.getAllByRole("option")).toHaveLength(2);
  await user.keyboard("{Escape}");
});
it("BP19 [] Le suivi des états intermédiaires s’arrête dès le repli", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    for (const state of [
      "claimed",
      "requested",
      "dispatching",
      "executing",
      "running",
      "pending",
      "authorizing",
    ]) {
      const { bus, hide } = await mount({
        config: { queries: { GetBackupManifest: q(manifest(A, state)) } },
      });
      expect(bus.queries("GetBackupManifest")).toHaveLength(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(901);
      });
      expect(bus.queries("GetBackupManifest")).toHaveLength(2);
      hide();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1801);
      });
      expect(bus.queries("GetBackupManifest")).toHaveLength(2);
      cleanup();
    }
  } finally {
    vi.useRealTimers();
  }
});
it("BP20 [] Un changement d’état invalidant la sauvegarde retire une confirmation ouverte pendant le suivi", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let n = 0;
  try {
    const { bus } = await mount({
      config: {
        queries: { GetBackupManifest: () => q(manifest(A, n++ === 0 ? "pending" : "invalid")) },
      },
    });
    fireEvent.click(el(restore));
    expect(el(panel)).toBeVisible();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(901);
    });
    expect(has(panel)).toBeNull();
    expect(el("restore-confirm-cancelled-notice")).toBeVisible();
    expect(bus.commands("RestoreBackup")).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});
it("BP21 [] Après création terminée, un simple accusé de la validation automatique ne vaut pas validation", async () => {
  const { bus } = await mount({
    config: { commands: { ValidateBackup: (c) => ({ ...ack(c), state: "accepted" }) } },
  });
  await click(create);
  await settle();
  expect(bus.commands("ValidateBackup")).toHaveLength(1);
  expect(has(verified)).toBeNull();
  expect(has("backup-integrity-verified")).toBeNull();
});
it("BP22 [] Le manifeste devenu inaccessible explique l’impossibilité de rétablir les données", async () => {
  await mount({
    config: {
      queries: { GetBackupManifest: q({ ...manifest(A), blocked_reason: "Volume indisponible" }) },
    },
  });
  expect(el("backups-badge-blocage")).toHaveTextContent("Volume indisponible");
  expect(el(restore)).toBeDisabled();
});
it("BP23 [] Après un refus de création sans effet aucune sauvegarde de session n’est ajoutée", async () => {
  const { bus } = await mount({
    config: { commands: { RequestBackup: (c) => ({ ...ack(c), state: "rejected" }) } },
  });
  await click(create);
  await settle();
  expect(target()).toBe(A);
  expect(bus.commands("ValidateBackup")).toHaveLength(0);
  expect(has("backup-check-warning")).toBeNull();
});
it("BP24 [] Une validation automatique en attente doit être signalée comme une validation manuelle en attente", async () => {
  await mount({
    config: {
      commands: { ValidateBackup: (c) => ({ ...ack(c), state: "accepted", operation_id: id(90) }) },
    },
  });
  await click(create);
  await settle();
  expect(target()).toBe(C);
  expect(has(pending)).not.toBeNull();
});
it("BP25 [] Un échec de la validation automatique doit être signalé comme un refus manuel", async () => {
  const { bus } = await mount({
    config: { commands: { ValidateBackup: (c) => ({ ...ack(c), state: "rejected" }) } },
  });
  await click(create);
  await settle();
  expect(bus.commands("ValidateBackup")).toHaveLength(1);
  expect(target()).toBe(C);
  expect(has("backup-check-warning")).not.toBeNull();
});
it("BP26 [] Un échec de création ne doit pas masquer la sauvegarde active", async () => {
  const { bus } = await mount({
    config: {
      commands: {
        RequestBackup: () => {
          throw Object.assign(new Error("Dossier en cours"), { code: "Conflict" });
        },
      },
    },
  });
  await click(create);
  await settle();
  expect(target()).toBe(A);
  expect(el(summary)).toHaveTextContent(A);
  expect(bus.commands("ValidateBackup")).toHaveLength(0);
});
