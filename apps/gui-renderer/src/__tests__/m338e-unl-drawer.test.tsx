// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import {
  InlineConfirmDialog,
  ParityOperationDrawer,
  ProjectDirectoryProvider,
  RunControlFeedbackBanner,
  SpaceSubNav,
} from "../spaces/shared";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
const id = (n: number) => "79000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  B = id(2),
  R = id(3),
  S = id(4);
const q = (result: unknown) => ({ result, request_id: id(6) });
function receipt(r: GuiCommandInput): CommandReceipt {
  return {
    command_id: r.command_id,
    receipt_id: id(7),
    state: "completed",
    aggregate_id: r.aggregate_id,
    event_cursor: { stream_id: id(8), sequence: 9 },
    accepted_at: "2027-01-01T10:00:00Z",
    new_revision: r.expected_revision + 1,
    operation_id: null,
  };
}
function bus(data: FixtureConfig = {}) {
  return new FixtureTransport({
    stream: data.stream ?? { cursor: { stream_id: S, sequence: 4 } },
    queries: {
      GetRun: (r) => q("Consultation " + String(r.payload.run_id)),
      SearchEvents: q("Trois événements"),
      GetCommandReceipt: q("Numéro relu"),
      ListWorkflows: q("Catalogue"),
      ...data.queries,
    },
    commands: { CancelRun: receipt, PauseRun: receipt, ...data.commands },
  });
}
const get = (s: string) => screen.getByTestId(s),
  hit = (s: string) => fireEvent.click(get(s));
const change = (key: string, value: string) => fireEvent.change(get(key), { target: { value } });
const summary = "shared-disclosure-commandes-avancees",
  expert = "parity-expert-mode-toggle",
  send = "shared-btn-connexion-au-flux",
  project = "shared-input-item-l3269",
  lookup = "shared-select-item-l3226",
  projectText = "shared-input-item-l3247",
  aggregate = "shared-input-item-l3291",
  revision = "shared-input-item-l3312",
  payload = "shared-input-item-l3337",
  confirm = "shared-toggle-item-l3372",
  result = "shared-alert-resultat-p0",
  cursor = "parity-stream-cursor-badge";
const request = async () => {
  await act(async () => {
    hit(send);
    await Promise.resolve();
  });
};
function choose(operation: string) {
  const b = document.querySelector<HTMLButtonElement>('[data-operation="' + operation + '"]');
  if (!b) throw new Error("Missing " + operation);
  fireEvent.click(b);
}
function drawer(t: FixtureTransport, mode: "activity" | "workflows" = "workflows", known = false) {
  const projects = known
    ? [A, B].map((id, i) => ({
        id,
        name: "Dossier " + String(i),
        description: "",
        revision: 1,
        weight: 1,
        primaryRootPath: null,
        sources: [],
        repositories: [],
      }))
    : [];
  function show(projectId: string) {
    return (
      <ProjectDirectoryProvider
        value={{ transport: t, projects, projectsRead: { state: "ready", data: projects } }}
      >
        <ParityOperationDrawer
          spaceId={mode}
          transport={t}
          groupFilter={mode === "activity" ? ["PAR-ACTIVITY-02"] : ["PAR-WORKFLOWS-05"]}
          projectId={projectId}
          defaultAggregateId={R}
        />
      </ProjectDirectoryProvider>
    );
  }
  const v = render(show(A));
  hit(summary);
  return {
    unmount: v.unmount,
    changeProject: (id: string) => {
      v.rerender(show(id));
    },
  };
}
it("DR01 · Modifier le projet depuis la liste ou le champ libre conserve la cible des deux consultations", async () => {
  const t = bus();
  drawer(t, "workflows", true);
  expect(get(summary).closest("details")).toHaveAttribute("open");
  hit(expert);
  choose("GetRun");
  change(lookup, B);
  expect(get(projectText)).toHaveValue(B);
  change(payload, JSON.stringify({ run_id: R }));
  await request();
  expect(t.queries("GetRun")[0]?.request).toEqual({ project_id: B, payload: { run_id: R } });
  expect(get(result)).toHaveTextContent(R);
  change(projectText, "projet inconnu");
  await request();
  expect(get(projectText)).toHaveAttribute("aria-invalid", "true");
  expect(t.queries("GetRun")).toHaveLength(1);
  change(projectText, A);
  expect(get(lookup)).toHaveValue(A);
  change(payload, JSON.stringify({ run_id: S }));
  await request();
  expect(t.queries("GetRun").at(-1)?.request).toEqual({ project_id: A, payload: { run_id: S } });
  expect(get(result)).toHaveTextContent(S);
  hit("shared-btn-fermer-editeur");
  expect(screen.queryByTestId(result)).toBeNull();
  expect(screen.queryByTestId(payload)).toBeNull();
  hit(expert);
  expect(screen.queryByTestId("parity-raw-catalog")).toBeNull();
});
it("DR02 · Les charges invalides restent modifiables sans transmettre de lecture puis le champ libre accepte une correction", async () => {
  const t = bus();
  drawer(t);
  hit(expert);
  choose("GetRun");
  change(project, "illisible");
  change(payload, "{}");
  await request();
  expect(get(project)).toHaveAttribute("aria-invalid", "true");
  change(project, " " + B + " ");
  for (const item of ["[3]", "null", "1", "{incomplet"]) {
    change(payload, item);
    await request();
    expect(get(payload)).toHaveAttribute("aria-invalid", "true");
  }
  expect(t.queries("GetRun")).toHaveLength(0);
  change(payload, JSON.stringify({ run_id: R }));
  await request();
  expect(t.queries("GetRun")[0]?.request).toMatchObject({ project_id: B, payload: { run_id: R } });
  expect(get(payload)).not.toHaveAttribute("aria-invalid", "true");
});
it("DR03 · La confirmation d’annulation expire à chaque changement de projet, cible, version ou motif", async () => {
  const t = bus();
  drawer(t);
  hit(expert);
  choose("CancelRun");
  expect(get(send)).toBeDisabled();
  for (const [key, value] of [
    [project, B],
    [aggregate, S],
    [revision, "9"],
    [payload, JSON.stringify({ reason: "Client averti" })],
  ] as const) {
    hit(confirm);
    expect(get(send)).toBeEnabled();
    change(key, value);
    expect(get(confirm)).not.toBeChecked();
    expect(get(send)).toBeDisabled();
    expect(t.commands("CancelRun")).toHaveLength(0);
  }
  hit(confirm);
  t.hold("CancelRun");
  await request();
  expect(t.commands("CancelRun")).toHaveLength(1);
  expect(t.commands("CancelRun")[0]?.request).toMatchObject({
    project_id: B,
    aggregate_id: S,
    expected_revision: 9,
    payload: { reason: "Client averti" },
  });
  await act(() => t.release("CancelRun"));
  expect(get(confirm)).not.toBeChecked();
  expect(get(send)).toBeDisabled();
  expect(get("shared-alert-item-l2223")).toHaveTextContent("rev=10");
});
it("DR04 · Une pause ne quitte l’éditeur qu’avec une cible et une révision entière représentables", async () => {
  const t = bus();
  drawer(t);
  hit(expert);
  choose("PauseRun");
  for (const bad of ["", "inconnu", "00000000-0000-0000-0000-000000000000"]) {
    change(aggregate, bad);
    await request();
    expect(get(aggregate)).toHaveAttribute("aria-invalid", "true");
  }
  change(aggregate, R);
  for (const bad of ["", "-2", "0.1", "9007199254740992"]) {
    change(revision, bad);
    await request();
    expect(get(revision)).toHaveAttribute("aria-invalid", "true");
  }
  expect(t.commands("PauseRun")).toHaveLength(0);
  change(revision, "18");
  change(payload, JSON.stringify({ reason: "Attente de résultat" }));
  await request();
  expect(t.commands("PauseRun")[0]?.request).toMatchObject({
    project_id: A,
    aggregate_id: R,
    expected_revision: 18,
    payload: { reason: "Attente de résultat" },
  });
});
it("DR05 · Lire un dossier depuis la vue guidée sans JSON conserve le texte et verrouille les doublons en vol", async () => {
  const t = bus();
  drawer(t);
  const field = get("shared-input-item-l3113");
  fireEvent.change(field, { target: { value: "  " + R + "  " } });
  const action = screen.getByRole("button", { name: "Consulter une exécution" });
  t.hold("GetRun");
  fireEvent.click(action);
  fireEvent.click(action);
  expect(t.queries("GetRun")).toHaveLength(1);
  expect(t.queries("GetRun")[0]?.request).toEqual({ project_id: A, payload: { run_id: R } });
  await act(() => t.release("GetRun"));
  expect(get(result)).toHaveTextContent(R);
  expect(field).toHaveValue("  " + R + "  ");
  fireEvent.click(screen.getByRole("button", { name: "Lister les workflows publiés" }));
  await screen.findByText("Catalogue");
  expect(t.queries("ListWorkflows")[0]?.request).toEqual({
    project_id: A,
    payload: { page_size: 25 },
  });
});
it("DR06 · La recherche de journal distingue un filtre vide et une recherche accentuée dans le même projet", async () => {
  const t = bus();
  drawer(t, "activity");
  const input = screen.getAllByTestId("shared-input-item-l3113")[0];
  if (!input) throw new Error("champ absent");
  const search = screen.getByRole("button", { name: "Rechercher dans le journal" });
  for (const word of ["   ", "  clôture été  "]) {
    fireEvent.change(input, { target: { value: word } });
    await act(async () => {
      fireEvent.click(search);
      await Promise.resolve();
    });
  }
  expect(t.queries("SearchEvents").map((c) => c.request.payload)).toEqual([
    { page_size: 25 },
    { page_size: 25, query: "clôture été" },
  ]);
  expect(get(result)).toHaveTextContent("Trois événements");
});
it("DR07 · Une réponse guidée ancienne ne doit pas revenir après le changement de projet", async () => {
  const t = bus();
  const v = drawer(t);
  change("shared-input-item-l3113", R);
  t.hold("GetRun");
  fireEvent.click(screen.getByRole("button", { name: "Consulter une exécution" }));
  expect(t.queries("GetRun")[0]?.request.project_id).toBe(A);
  v.changeProject(B);
  await act(() => t.release("GetRun"));
  expect(screen.queryByTestId(result) === null).toBe(true);
});
it("DR08 · Quitter l’éditeur pendant la lecture invalide le résultat différé et son erreur éventuelle", async () => {
  const t = bus();
  drawer(t);
  hit(expert);
  choose("GetRun");
  t.hold("GetRun");
  await request();
  hit("shared-btn-fermer-editeur");
  await act(() => t.release("GetRun"));
  expect(screen.queryByTestId(result)).toBeNull();
  expect(screen.queryByTestId("shared-alert-item-l3424")).toBeNull();
});
it("DR09 · Le dernier clic sur une action guidée après une première erreur redemande le bon résultat", async () => {
  let broken = true;
  const t = bus({
    queries: {
      GetRun: () => {
        if (broken) throw new Error("Dossier absent");
        return q("Projection vérifiée");
      },
    },
  });
  drawer(t);
  change("shared-input-item-l3113", R);
  const b = screen.getByRole("button", { name: "Consulter une exécution" });
  fireEvent.click(b);
  await screen.findByTestId("shared-alert-item-l3424");
  broken = false;
  fireEvent.click(b);
  await screen.findByText("Projection vérifiée");
  expect(screen.queryByTestId("shared-alert-item-l3424")).toBeNull();
  expect(t.queries("GetRun").map((c) => c.request.payload.run_id)).toEqual([R, R]);
});
it("DR10 · Le flux confirme la cible choisie, ignore une séquence ancienne et se ferme sans nouvelle réception", async () => {
  const t = bus();
  drawer(t, "activity");
  hit(expert);
  choose("SubscribeEvents");
  change(aggregate, "---");
  await request();
  expect(t.subscriptions()).toHaveLength(0);
  change(aggregate, R);
  await request();
  expect(t.subscriptions()[0]?.request).toMatchObject({
    project_id: A,
    aggregate_id: R,
    batch_limit: 20,
  });
  for (const sequence of [10, 7])
    act(() => {
      t.pushNotification({ kind: "events", events: [], cursor: { stream_id: S, sequence } });
    });
  expect(get(cursor)).toHaveTextContent(/4.*10/);
  hit("shared-btn-arreter-l-abonnement");
  expect(screen.queryByTestId(cursor)).toBeNull();
  act(() => {
    t.pushNotification({ kind: "events", events: [], cursor: { stream_id: S, sequence: 15 } });
  });
  expect(screen.queryByTestId(cursor)).toBeNull();
  expect(t.subscriptions()).toHaveLength(1);
});
it("DR11 · Un abonnement obtenu après fermeture doit être immédiatement libéré", async () => {
  const stop = vi.fn();
  const t = bus();
  let resolve!: (sub: {
    cursor: { stream_id: string; sequence: number };
    close: () => void;
  }) => void;
  const loading = new Promise<{
    cursor: { stream_id: string; sequence: number };
    close: () => void;
  }>((done) => {
    resolve = done;
  });
  vi.spyOn(t, "subscribeEvents").mockImplementation(() => loading);
  drawer(t, "activity");
  hit(expert);
  choose("SubscribeEvents");
  await request();
  hit("shared-btn-fermer-editeur");
  await act(async () => {
    resolve({ cursor: { stream_id: S, sequence: 17 }, close: stop });
    await loading;
  });
  expect(stop).toHaveBeenCalledOnce();
  expect(screen.queryByTestId(cursor)).toBeNull();
});
it("DR12 · Une notification portant un autre identifiant de flux ne doit pas avancer le curseur actif", async () => {
  const t = bus();
  drawer(t, "activity");
  hit(expert);
  choose("SubscribeEvents");
  await request();
  act(() => {
    t.pushNotification({ kind: "events", events: [], cursor: { stream_id: B, sequence: 89 } });
  });
  expect(get(cursor).textContent).not.toContain("89");
});
it("DR13 · Le départ d’un projet doit détacher le flux de la cible précédente", async () => {
  const t = bus();
  const v = drawer(t, "activity");
  hit(expert);
  choose("SubscribeEvents");
  await request();
  expect(get(cursor)).toHaveTextContent("4");
  v.changeProject(B);
  act(() => {
    t.pushNotification({ kind: "events", events: [], cursor: { stream_id: S, sequence: 11 } });
  });
  expect(screen.queryByTestId(cursor)?.textContent.includes("11") ?? false).toBe(false);
});
it("DR14 · Fermer le volet complet durant la demande doit invalider la réponse et libérer l’éditeur", async () => {
  const t = bus();
  drawer(t, "activity");
  hit(expert);
  choose("SubscribeEvents");
  await request();
  hit(summary);
  await waitFor(() => {
    expect(screen.queryByTestId(cursor)).toBeNull();
  });
  expect(get(summary).closest("details")).not.toHaveAttribute("open");
});
it("DR15 · Avant la sélection d’une autre action l’accord sur la précédente ne s’applique jamais", async () => {
  const t = bus();
  drawer(t);
  hit(expert);
  choose("CancelRun");
  hit(confirm);
  expect(get(send)).toBeEnabled();
  choose("PauseRun");
  choose("CancelRun");
  expect(get(confirm)).not.toBeChecked();
  expect(get(send)).toBeDisabled();
  hit(expert);
  expect(screen.queryByTestId(send)).toBeNull();
  expect(t.commands("CancelRun")).toHaveLength(0);
  await Promise.resolve();
});
it("DR16 · Le geste de fermeture extérieure restaure le focus et évite la confirmation involontaire", async () => {
  const user = userEvent.setup();
  const confirm = vi.fn();
  function Panel() {
    const [open, set] = useState(false);
    return (
      <>
        <button
          type="button"
          data-testid="open"
          onClick={() => {
            set(true);
          }}
        >
          Ouvrir
        </button>
        <InlineConfirmDialog
          title="Arrêter la démo"
          open={open}
          description="Choisir le résultat"
          confirmLabel="Valider"
          testId="prompt"
          onCancel={() => {
            set(false);
          }}
          onConfirm={confirm}
        />
      </>
    );
  }
  render(<Panel />);
  await user.click(get("open"));
  await waitFor(() => {
    expect(get("prompt-cancel")).toHaveFocus();
  });
  const scrim = get("prompt").closest(".ui-modal-backdrop");
  if (!scrim) throw new Error("fond absent");
  await user.click(scrim);
  await waitFor(() => {
    expect(screen.queryByTestId("prompt")).toBeNull();
  });
  expect(confirm).not.toHaveBeenCalled();
  await waitFor(() => {
    expect(get("open")).toHaveFocus();
  });
});
it("DR17 · Le détail de contrôle indique la bonne opération et la révision attachée", () => {
  render(
    <RunControlFeedbackBanner
      feedback={{
        kind: "success",
        message: "Pause reçue",
        details: "PauseRun du lot Avril · version 8",
      }}
      onInspectReceipt={vi.fn()}
    />,
  );
  const summary = get("shared-disclosure-details-de-la-demande");
  fireEvent.click(summary);
  expect(summary.closest("details")).toHaveAttribute("open");
  expect(summary.closest("details")).toHaveTextContent("PauseRun du lot Avril · version 8");
  fireEvent.click(summary);
  expect(summary.closest("details")).not.toHaveAttribute("open");
});
it("DR18 · Une seule rubrique reste active quand les libellés de lien sont identiques", () => {
  function Nav() {
    const [active, set] = useState("a");
    return (
      <SpaceSubNav
        activeId={active}
        onChange={set}
        label="Dossiers"
        items={[
          { id: "a", label: "Été" },
          { id: "b", label: "Été" },
        ]}
      />
    );
  }
  render(<Nav />);
  hit("space-subnav-item-b");
  expect(get("space-subnav-item-b")).toHaveAttribute("aria-pressed", "true");
  expect(get("space-subnav-item-a")).toHaveAttribute("aria-pressed", "false");
});
it("DR19 · Une première demande guidée sans erreur ne doit pas revenir après repli pendant la lecture", async () => {
  const t = bus();
  drawer(t);
  t.hold("GetRun");
  change("shared-input-item-l3113", R);
  fireEvent.click(screen.getByRole("button", { name: "Consulter une exécution" }));
  hit(summary);
  await waitFor(() => {
    expect(get(summary).closest("details")).not.toHaveAttribute("open");
  });
  await act(() => t.release("GetRun"));
  hit(summary);
  expect(screen.queryByTestId(result) === null).toBe(true);
});
it("DR20 · Une souscription au même flux réinitialise son repère au deuxième abonnement", async () => {
  let seq = 13;
  const t = bus({ stream: () => ({ cursor: { stream_id: S, sequence: seq } }) });
  drawer(t, "activity");
  hit(expert);
  choose("SubscribeEvents");
  await request();
  expect(get(cursor)).toHaveTextContent(/13.*13/);
  hit("shared-btn-arreter-l-abonnement");
  seq = 4;
  await request();
  expect(get(cursor)).toHaveTextContent(/4.*4/);
  expect(t.subscriptions()).toHaveLength(2);
});
it("DR21 · L’éditeur d’une demande refusée peut être quitté avant une autre consultation", async () => {
  const t = bus({ commands: { PauseRun: (c) => ({ ...receipt(c), state: "rejected" }) } });
  drawer(t);
  hit(expert);
  choose("PauseRun");
  change(revision, "6");
  await request();
  expect(get("shared-alert-item-l2223")).toHaveTextContent("rejected");
  hit("shared-btn-fermer-editeur");
  choose("GetRun");
  change(payload, JSON.stringify({ run_id: S }));
  await request();
  expect(get(result)).toHaveTextContent(S);
  expect(screen.queryByTestId("shared-alert-item-l2223") === null).toBe(true);
});
