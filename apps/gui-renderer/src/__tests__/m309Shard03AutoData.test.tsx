// SPDX-License-Identifier: Apache-2.0
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AutomationDataTools } from "../components/workflows/AutomationDataTools";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { CommandReceipt, QueryResponse } from "../ipc/types";
import { AutomationsSpace } from "../spaces/AutomationsSpace";
import { FixtureTransport } from "../test/fixtureTransport";

const PROJECT_A = "00000000-0000-4000-8000-0000000000a1";
const PROJECT_B = "00000000-0000-4000-8000-0000000000b2";
const DRAFT_A = "00000000-0000-4000-8000-000000000da1";
const DRAFT_B = "00000000-0000-4000-8000-000000000db2";
const DIGEST_A = `sha256:${"ab".repeat(32)}`;
const DATA_REV_A = `dr-${"11".repeat(32)}`;
const REPORT_A = `aer-data-${"22".repeat(32)}`;
const VERSION_A = `av-${"33".repeat(32)}`;
const EVAL_A = `ae-${"44".repeat(32)}`;

function okQuery(result: unknown): QueryResponse {
  return { request_id: "req-m309", result };
}

function okReceipt(
  commandId: string,
  aggregateId: string,
  newRevision = 1,
  resultRef: string | null = null,
): CommandReceipt {
  return {
    receipt_id: "00000000-0000-4000-8000-000000009999",
    command_id: commandId,
    aggregate_id: aggregateId,
    accepted_at: "2026-12-27T12:00:00Z",
    new_revision: newRevision,
    operation_id: null,
    state: "completed",
    event_cursor: { stream_id: aggregateId, sequence: newRevision },
    result_ref: resultRef,
  };
}

function makeReadOnlyRuntime(): RuntimeContextValue {
  return {
    runtimeMode: "web",
    remoteSession: {
      auth_mode: "oidc",
      authenticated: true,
      actor_label: "oidc:viewer",
      display_name: "Claire Lectrice",
      read_only: true,
      csrf_token: "csrf-ro",
      unauthenticated_remote_warning: false,
      remote_mode: true,
      secure_context_required_for_clipboard: true,
      capabilities: { secret_write_only: false, remote_oauth: false },
    },
    persistentWorkspace: null,
    scribePublicUrl: null,
    allowLocalApiKeys: false,
    hasNativeSecretChannel: false,
    hasAifmConfigured: false,
    localOnlyEnforced: false,
    sseConnected: true,
    openProviderWizard: vi.fn(),
    openWorkflowWizard: vi.fn(),
    openQuickModelSwitch: vi.fn(),
    openSecurityGuard: vi.fn(),
    openDiffWorkspace: vi.fn(),
    openTerminalActivity: vi.fn(),
  };
}

function baseTemplates() {
  return {
    templates: [
      {
        template_id: "template.reconcile-csv",
        version: 1,
        mode: "forbidden",
        status: "ready",
        label: "Rapprocher deux fichiers CSV",
        required_sources: ["csv"],
        recommended: true,
      },
      {
        template_id: "template.supervised-report",
        version: 1,
        mode: "supervised",
        status: "ready",
        label: "Rapport avec supervision par blocs",
        required_sources: ["csv"],
        recommended: false,
      },
    ],
  };
}

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("M309 shard-03-auto-data — P1 regressions", () => {
  it("AUI-1139 & AUI-3109: invalide la confirmation cible réelle au changement de brouillon/données et demande le brouillon avant la confirmation", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        SearchAutomations: okQuery({ items: [] }),
        GetProject: okQuery({
          project_id: PROJECT_A,
          name: "Alpha",
          sources: [],
          repositories: [],
        }),
        GetAutomationDraft: ({ payload }) => {
          const id = String(payload.draft_id);
          return okQuery({
            draft_id: id,
            project_id: PROJECT_A,
            entry_id: id === DRAFT_A ? "auto.alpha" : "auto.beta",
            origin_kind: "manual",
            content_hash: DIGEST_A,
            supported_modes: ["replay"],
            state: "draft",
            revision: 1,
            created_by_principal_id: "u1",
            created_at_ms: 0,
            updated_at_ms: 0,
          });
        },
      },
      commands: {
        EvaluateAutomationDraft: (req) =>
          okReceipt(req.command_id, req.aggregate_id, 2, `automation-evaluation:${EVAL_A}`),
      },
    });

    render(
      <AutomationDataTools
        transport={transport}
        projectId={PROJECT_A}
        setAutomationId={() => {}}
        template="template.reconcile-csv"
        goal="CSV"
        parameters={{}}
        modelPolicy="forbidden"
      />,
    );

    // Sélectionne cible réelle sans brouillon -> AUI-3109 demande d'abord le brouillon
    await user.selectOptions(screen.getByLabelText(/Cible d.évaluation/i), "live");
    expect(screen.getByText(/Sélectionnez d’abord un brouillon/i)).toBeVisible();
    expect(screen.queryByRole("checkbox", { name: /Confirmer/i })).not.toBeInTheDocument();

    // Choisit brouillon A (via identifiant technique UUID)
    await user.click(screen.getByText("Brouillon, publication et références avancées"));
    await user.click(screen.getByText("Saisir un identifiant technique (UUID) de brouillon"));
    const draftField = screen.getByLabelText("Identifiant UUID du brouillon");
    fireEvent.change(draftField, { target: { value: DRAFT_A } });
    const checkbox = await screen.findByRole("checkbox", { name: /Confirmer/i });
    await user.click(checkbox);
    expect(checkbox).toBeChecked();

    // Changer de brouillon -> doit invalider confirmRealTarget (AUI-1139)
    fireEvent.change(draftField, { target: { value: DRAFT_B } });
    await waitFor(() => {
      expect(screen.getByRole("checkbox", { name: /Confirmer/i })).not.toBeChecked();
    });

    // Re-confirmer puis changer la révision de données -> doit invalider
    await user.click(screen.getByRole("checkbox", { name: /Confirmer/i }));
    expect(screen.getByRole("checkbox", { name: /Confirmer/i })).toBeChecked();
    await user.click(screen.getByText(/Options avancées schéma/i));
    fireEvent.change(screen.getByLabelText(/Révision de données active/i), {
      target: { value: DATA_REV_A },
    });
    expect(screen.getByRole("checkbox", { name: /Confirmer/i })).not.toBeChecked();

    // Re-confirmer puis soumettre -> doit invalider après tentative
    await user.click(screen.getByRole("checkbox", { name: /Confirmer/i }));
    await user.click(screen.getByRole("button", { name: /cible réelle/i }));
    await waitFor(() => {
      expect(transport.commands("EvaluateAutomationDraft")).toHaveLength(1);
    });
    expect(screen.getByRole("checkbox", { name: /Confirmer/i })).not.toBeChecked();
  });

  it("AUI-1160: demande confirmation avant recharger la version enregistrée et permet de rétablir les modifications locales", async () => {
    const user = userEvent.setup();
    let createdId = "";
    const transport = new FixtureTransport({
      queries: {
        ListGuidedTemplates: okQuery(baseTemplates()),
        GetProject: okQuery({
          project_id: PROJECT_A,
          name: "Alpha",
          sources: [],
          repositories: [],
        }),
        GetGuidedSetupDraft: () =>
          okQuery({
            draft_id: createdId,
            revision: 1,
            state: "draft",
            template_id: "template.reconcile-csv",
            name: "Brouillon serveur",
            goal: "Objectif serveur",
            completion_criteria: ["Critère serveur"],
            sources: [],
            parameters: {},
            model_policy: "forbidden",
            policy_refs: [],
          }),
      },
      commands: {
        CreateGuidedSetupDraft: (req) => {
          createdId = req.aggregate_id;
          return okReceipt(req.command_id, req.aggregate_id, 1, `guided-draft:${req.aggregate_id}`);
        },
      },
    });

    render(<AutomationsSpace transport={transport} projectId={PROJECT_A} />);
    await screen.findByText("Rapprocher deux fichiers CSV");
    await user.click(screen.getByRole("button", { name: "Enregistrer et continuer" }));
    await waitFor(() => {
      expect(transport.commands("CreateGuidedSetupDraft")).toHaveLength(1);
    });
    await user.click(screen.getByRole("button", { name: /Étape 1/i }));
    const goalInput = screen.getByTestId("automations-input-item-l2584");
    await user.clear(goalInput);
    await user.type(goalInput, "Modification locale précieuse");

    const reloadBtn = screen.getByRole("button", { name: "Recharger la version enregistrée" });
    await user.click(reloadBtn);

    // Dialogue de confirmation visible, modification locale encore intacte
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toBeVisible();
    expect(goalInput).toHaveValue("Modification locale précieuse");

    // Annuler conserve les modifications
    await user.click(within(dialog).getByRole("button", { name: "Annuler" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(goalInput).toHaveValue("Modification locale précieuse");

    // Confirmer recharge le serveur et propose un rétablissement local
    await user.click(reloadBtn);
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: /Confirmer/i }),
    );
    await waitFor(() => {
      expect(goalInput).toHaveValue("Objectif serveur");
    });
    const restoreLocalBtn = screen.getByRole("button", {
      name: /Rétablir mes modifications locales/i,
    });
    await user.click(restoreLocalBtn);
    expect(goalInput).toHaveValue("Modification locale précieuse");
  });

  it("AUI-1161: signale explicitement un échec de reprise distante et suspend les sauvegardes tant que la révision n'est pas confirmée", async () => {
    const user = userEvent.setup();
    let failRead = true;
    const transport = new FixtureTransport({
      queries: {
        ListGuidedTemplates: okQuery(baseTemplates()),
        GetGuidedSetupDraft: () => {
          if (failRead) {
            return Promise.reject(new Error("Daemon indisponible"));
          }
          return okQuery({
            draft_id: DRAFT_A,
            revision: 3,
            state: "draft",
            template_id: "template.reconcile-csv",
            name: "Reprise confirmée",
            goal: "Objectif confirmé",
            completion_criteria: [],
            sources: [],
            parameters: {},
          });
        },
      },
    });

    render(
      <AutomationsSpace
        transport={transport}
        projectId={PROJECT_A}
        resumeDraft={{
          draftId: DRAFT_A,
          name: "Ancien nom",
          revision: 2,
          state: "draft",
          nonce: 1,
        }}
      />,
    );

    const errBanner = await screen.findByTestId("guided-resume-error");
    expect(errBanner).toHaveTextContent(/Daemon indisponible/i);
    expect(screen.getByRole("button", { name: "Enregistrer et continuer" })).toBeDisabled();

    failRead = false;
    await user.click(within(errBanner).getByRole("button", { name: /Réessayer/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("guided-resume-error")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("automations-input-item-l2584")).toHaveValue("Objectif confirmé");
    expect(screen.getByRole("button", { name: "Enregistrer et continuer" })).toBeEnabled();
  });

  it("AUI-1162: isole le brouillon intégré par projet lors d'une bascule A -> B sans démontage", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListGuidedTemplates: okQuery(baseTemplates()),
      },
    });

    const { rerender } = render(
      <AutomationsSpace transport={transport} projectId={PROJECT_A} embeddedInOverview />,
    );
    await screen.findByText("Rapprocher deux fichiers CSV");
    const nameInput = screen.getByLabelText(/Nom du brouillon/i);
    await user.type(nameInput, "Préparation Projet A");
    expect(nameInput).toHaveValue("Préparation Projet A");

    rerender(<AutomationsSpace transport={transport} projectId={PROJECT_B} embeddedInOverview />);
    expect(screen.getByLabelText(/Nom du brouillon/i)).toHaveValue("");
    expect(screen.getByTestId("guided-project-switch-notice")).toBeVisible();

    rerender(<AutomationsSpace transport={transport} projectId={PROJECT_A} embeddedInOverview />);
    expect(screen.getByLabelText(/Nom du brouillon/i)).toHaveValue("Préparation Projet A");
  });

  it("AUI-3104 & AUI-1170: charge l'atelier CSV à la première ouverture et conserve les modifications locales au repli/réouverture", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListGuidedTemplates: okQuery(baseTemplates()),
        SearchAutomations: okQuery({ items: [] }),
        GetProject: okQuery({
          project_id: PROJECT_A,
          name: "Alpha",
          sources: [],
          repositories: [],
        }),
      },
    });

    render(<AutomationsSpace transport={transport} projectId={PROJECT_A} />);
    await screen.findByText("Rapprocher deux fichiers CSV");
    // AUI-1170: aucune requête CSV tant que le volet n'a pas été ouvert
    expect(transport.queries("SearchAutomations")).toHaveLength(0);

    const toggleBtn = screen.getByRole("button", {
      name: "Préparer les données CSV et évaluer une automatisation",
    });
    await user.click(toggleBtn);
    await waitFor(() => {
      expect(transport.queries("SearchAutomations").length).toBeGreaterThanOrEqual(1);
    });
    const csvField = screen.getByTestId("automation-data-tools-input-item-l2109");
    fireEvent.change(csvField, { target: { value: "id,qty\nrow-1,9\n" } });
    expect(csvField).toHaveValue("id,qty\nrow-1,9\n");

    // Replier puis rouvrir -> contenu local préservé (AUI-3104)
    await user.click(toggleBtn);
    await user.click(toggleBtn);
    expect(screen.getByTestId("automation-data-tools-input-item-l2109")).toHaveValue(
      "id,qty\nrow-1,9\n",
    );
  });

  it("AUI-3108: indique l'exigence de découverte avant publication et propose d'associer un reçu via un nouveau brouillon", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        SearchAutomations: okQuery({ items: [] }),
        GetProject: okQuery({
          project_id: PROJECT_A,
          name: "Alpha",
          sources: [],
          repositories: [],
        }),
        GetAutomationDraft: okQuery({
          draft_id: DRAFT_A,
          project_id: PROJECT_A,
          entry_id: "auto.ventes",
          origin_kind: "manual",
          discovery_receipt_id: null,
          content_hash: DIGEST_A,
          supported_modes: ["replay"],
          state: "validated",
          revision: 2,
          created_by_principal_id: "u1",
          created_at_ms: 0,
          updated_at_ms: 0,
        }),
      },
      commands: {
        CreateAutomationDraft: (req) => okReceipt(req.command_id, req.aggregate_id, 1),
      },
    });

    render(
      <AutomationDataTools
        transport={transport}
        projectId={PROJECT_A}
        setAutomationId={() => {}}
        template="template.reconcile-csv"
        goal="CSV"
        parameters={{}}
        modelPolicy="forbidden"
      />,
    );

    await user.click(screen.getByText("Brouillon, publication et références avancées"));
    await user.click(screen.getByText("Saisir un identifiant technique (UUID) de brouillon"));
    const discInput = screen.getByLabelText(/obligatoire pour publier/i);
    fireEvent.change(screen.getByLabelText("Identifiant UUID du brouillon"), {
      target: { value: DRAFT_A },
    });

    expect(await screen.findByTestId("draft-discovery-status")).toHaveTextContent(/absent/i);
    expect(screen.getByRole("button", { name: "Publier la version" })).toBeDisabled();

    await user.type(discInput, "disc-receipt-42");
    const recreateBtn = screen.getByRole("button", {
      name: /Créer un brouillon avec ce reçu de découverte/i,
    });
    expect(recreateBtn).toBeEnabled();
    await user.click(recreateBtn);
    await waitFor(() => {
      expect(transport.commands("CreateAutomationDraft")).toHaveLength(1);
    });
    expect(transport.commands("CreateAutomationDraft")[0]?.request.payload).toMatchObject({
      entry_id: "auto.ventes",
      discovery_receipt_id: "disc-receipt-42",
    });
  });

  it("AUI-1158 & AUI-3107: affiche l'unité micro-USD et convertit précisément 0, 1 000 et 1 000 000 sans convertir les saisies invalides", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: { ListGuidedTemplates: okQuery(baseTemplates()) },
    });

    render(<AutomationsSpace transport={transport} projectId={PROJECT_A} />);
    await screen.findByText("Rapprocher deux fichiers CSV");
    await user.click(screen.getByText("Détails techniques"));

    const budgetInput = screen.getByLabelText(/micro-USD/i);
    fireEvent.change(budgetInput, { target: { value: "1000" } });
    expect(screen.getByTestId("budget-usd-equivalent")).toHaveTextContent(/0,001/);
    expect(screen.getByTestId("budget-usd-equivalent")).not.toHaveTextContent("0.00");

    fireEvent.change(budgetInput, { target: { value: "0" } });
    expect(screen.getByTestId("budget-usd-equivalent")).toHaveTextContent(/0,00/);

    fireEvent.change(budgetInput, { target: { value: "1e6" } });
    expect(screen.queryByTestId("budget-usd-equivalent")).not.toBeInTheDocument();
  });
});

describe("M309 shard-03-auto-data — P2 regressions (AutomationDataTools)", () => {
  it("AUI-1138, AUI-1145 & AUI-1146: garde le numéro de version dans le libellé, gère l'erreur catalogue et pagine next_cursor", async () => {
    const user = userEvent.setup();
    let failFirst = true;
    const transport = new FixtureTransport({
      queries: {
        SearchAutomations: ({ payload }) => {
          if (failFirst) {
            return Promise.reject(new Error("Catalogue hors ligne"));
          }
          if (!payload.opaque_cursor) {
            return okQuery({
              items: [
                { automation_id: "auto.csv", version: 1, mode: "replay", status: "published" },
              ],
              next_cursor: "cursor-page-2",
            });
          }
          return okQuery({
            items: [{ automation_id: "auto.csv", version: 2, mode: "replay", status: "published" }],
            next_cursor: null,
          });
        },
        GetProject: okQuery({
          project_id: PROJECT_A,
          name: "Alpha",
          sources: [],
          repositories: [],
        }),
      },
    });

    render(
      <AutomationDataTools
        transport={transport}
        projectId={PROJECT_A}
        setAutomationId={() => {}}
        template="template.reconcile-csv"
        goal="CSV"
        parameters={{}}
        modelPolicy="forbidden"
      />,
    );

    const errBox = await screen.findByTestId("automation-catalog-error");
    expect(errBox).toHaveTextContent(/Catalogue hors ligne/i);

    failFirst = false;
    await user.click(within(errBox).getByRole("button", { name: /Réessayer/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("automation-catalog-error")).not.toBeInTheDocument();
    });

    await user.click(
      screen.getByRole("button", { name: /Afficher les choix pour Version à examiner/i }),
    );
    expect(await screen.findByRole("option", { name: /Auto csv · v1/ })).toBeVisible();
    const optV2 = await screen.findByRole("option", { name: /Auto csv · v2/ });
    await user.click(optV2);
    expect(screen.getByRole("combobox", { name: "Version à examiner" })).toHaveValue(
      "Auto csv · v2",
    );
  });

  it("AUI-1141, AUI-1143, AUI-1144, AUI-2947, AUI-2948, AUI-2949, AUI-2950, AUI-2951: pagination 5000 lignes, undo retrait, noms accessibles, 64/65 cols, unicité redondante, déduction schéma et priorité max_rows", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        SearchAutomations: okQuery({ items: [] }),
        GetProject: okQuery({
          project_id: PROJECT_A,
          name: "Alpha",
          sources: [],
          repositories: [],
        }),
      },
    });

    render(
      <AutomationDataTools
        transport={transport}
        projectId={PROJECT_A}
        setAutomationId={() => {}}
        template="template.reconcile-csv"
        goal="CSV"
        parameters={{}}
        modelPolicy="forbidden"
      />,
    );

    // AUI-1153: nom accessible = "Nombre maximal de lignes"
    const maxRowsInput = screen.getByLabelText("Nombre maximal de lignes");
    expect(maxRowsInput).toBeVisible();

    // AUI-2951: 65 colonnes -> bloqué ; 64 colonnes -> conforme
    const headers65 = Array.from({ length: 65 }, (_, i) => `c${String(i + 1)}`).join(",");
    const row65 = Array.from({ length: 65 }, (_, i) => `v${String(i + 1)}`).join(",");
    const csvArea = screen.getByTestId("automation-data-tools-input-item-l2109");
    await user.click(screen.getByText(/Options avancées schéma/i));
    const schemaArea = screen.getByLabelText(/Schéma JSON des colonnes/i);
    fireEvent.change(schemaArea, { target: { value: "" } });
    fireEvent.change(csvArea, { target: { value: `${headers65}\n${row65}\n` } });
    expect(screen.getByTestId("csv-validation-issues")).toHaveTextContent(/64/);
    expect(
      screen.getByTestId("automation-data-tools-btn-enregistrer-revision-csv-cor"),
    ).toBeDisabled();

    // AUI-2947: en-têtes distingués par espaces -> noms accessibles distincts avec numéro de colonne
    fireEvent.change(csvArea, { target: { value: 'id,qty," qty "\na1,2,3\n' } });
    const qtyInputs = screen.getAllByRole("textbox", { name: /Cellule L1/i });
    const labels = qtyInputs.map((el) => el.getAttribute("aria-label") ?? "");
    expect(new Set(labels).size).toBe(3);
    expect(labels.some((l) => /colonne 2/i.test(l))).toBe(true);
    expect(labels.some((l) => /colonne 3/i.test(l))).toBe(true);

    // AUI-2949: schéma ambigu (erreur schéma) garde le bouton "Déduire les colonnes du fichier"
    fireEvent.change(schemaArea, {
      target: {
        value: JSON.stringify({
          columns: [{ name: "  qty  ", column_type: "positive_quantity", required: true }],
        }),
      },
    });
    expect(screen.getByTestId("csv-validation-issues")).toHaveTextContent(/ambigu/i);
    expect(screen.getByRole("button", { name: "Déduire les colonnes du fichier" })).toBeEnabled();

    // AUI-2948: deux règles unique:true identiques sur la même colonne -> signale redondance schéma et non doublon ligne 1
    fireEvent.change(csvArea, { target: { value: "note\nbonjour\n" } });
    fireEvent.change(schemaArea, {
      target: {
        value: JSON.stringify({
          columns: [
            { name: "note", column_type: "text", required: false, unique: true },
            { name: "note", column_type: "text", required: false, unique: true },
          ],
          max_rows: 1,
        }),
      },
    });
    const issuesText = screen.getByTestId("csv-validation-issues").textContent;
    expect(issuesText).toMatch(/redondant|plusieurs fois/i);
    expect(issuesText).not.toMatch(/Doublon détecté/);

    // AUI-2950: indique la priorité du champ 1000 sur max_rows=1 du schéma
    expect(screen.getByTestId("csv-max-rows-source")).toHaveTextContent(
      /remplace la limite du schéma/i,
    );

    // AUI-1144 & AUI-1143: boutons Retirer nommés par ligne + annulation du retrait
    fireEvent.change(schemaArea, { target: { value: "" } });
    fireEvent.change(csvArea, { target: { value: "id,qty\nL1,2\nL2,4\n" } });
    const remove1 = screen.getByRole("button", { name: "Retirer la ligne 1" });
    expect(screen.getByRole("button", { name: "Retirer la ligne 2" })).toBeVisible();
    await user.click(remove1);
    expect(screen.queryByDisplayValue("L1")).not.toBeInTheDocument();
    const undoBanner = screen.getByTestId("csv-row-undo-banner");
    await user.click(within(undoBanner).getByRole("button", { name: /Annuler/i }));
    expect(screen.getByDisplayValue("L1")).toBeVisible();

    // AUI-1141: 5000 lignes -> grille paginée (<= 50 lignes montées dans le DOM)
    const manyRows = Array.from({ length: 5000 }, (_, i) => `row-${String(i + 1)},1`).join("\n");
    fireEvent.change(csvArea, { target: { value: `id,qty\n${manyRows}\n` } });
    const renderedRows = within(
      screen.getByRole("table", { name: "Tableau interactif des lignes CSV" }),
    ).getAllByRole("row");
    // 1 header row + 50 data rows = 51
    expect(renderedRows.length).toBeLessThanOrEqual(51);
    expect(screen.getByTestId("csv-grid-pagination")).toHaveTextContent(/5\s*000/);
  });

  it("AUI-1147 & AUI-1148: mutualise GetWorkflowVersion (1 seul appel) et affiche erreur + relance si échec", async () => {
    const user = userEvent.setup();
    let failWorkflow = true;
    const transport = new FixtureTransport({
      queries: {
        SearchAutomations: okQuery({
          items: [{ automation_id: "auto.csv", version: 1, mode: "replay", status: "published" }],
        }),
        GetAutomationVersion: okQuery({
          automation_version_id: VERSION_A,
          content_hash: DIGEST_A,
          modes: [{ automation_mode: "replay", workflow_version_id: "wf-v1" }],
        }),
        GetWorkflowVersion: () => {
          if (failWorkflow) {
            return Promise.reject(new Error("Workflow introuvable"));
          }
          return okQuery({ workflow_version_id: "wf-v1", content_hash: DIGEST_A });
        },
        GetProject: okQuery({
          project_id: PROJECT_A,
          name: "Alpha",
          sources: [],
          repositories: [],
        }),
      },
    });

    render(
      <AutomationDataTools
        transport={transport}
        projectId={PROJECT_A}
        setAutomationId={() => {}}
        template="template.reconcile-csv"
        goal="CSV"
        parameters={{}}
        modelPolicy="forbidden"
      />,
    );

    await user.click(
      await screen.findByRole("button", { name: /Afficher les choix pour Version à examiner/i }),
    );
    await user.click(await screen.findByRole("option", { name: /Auto csv · v1/ }));

    const wfErr = await screen.findByTestId("workflow-version-error");
    expect(wfErr).toHaveTextContent(/Workflow introuvable/i);
    // AUI-1148: un seul appel GetWorkflowVersion malgré PublishedWorkflowGraph monté
    expect(transport.queries("GetWorkflowVersion")).toHaveLength(1);

    failWorkflow = false;
    await user.click(within(wfErr).getByRole("button", { name: /Relire la version du workflow/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("workflow-version-error")).not.toBeInTheDocument();
    });
    expect(transport.queries("GetWorkflowVersion")).toHaveLength(2);
  });

  it("AUI-1150, AUI-1151, AUI-1152, AUI-1154: libellés français sans dry-run/dry_run=false, bilan marqué antérieur, blocage publication brouillon publié, validation paire sources", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        SearchAutomations: okQuery({ items: [] }),
        GetProject: okQuery({
          project_id: PROJECT_A,
          name: "Alpha",
          sources: [],
          repositories: [],
        }),
        GetAutomationDraft: ({ payload }) =>
          okQuery({
            draft_id: String(payload.draft_id),
            project_id: PROJECT_A,
            entry_id: String(payload.draft_id) === DRAFT_A ? "auto.publie" : "auto.edition",
            origin_kind: "manual",
            discovery_receipt_id: "disc-1",
            validation_report_id: "val-1",
            content_hash: DIGEST_A,
            supported_modes: ["replay"],
            state: String(payload.draft_id) === DRAFT_A ? "published" : "validated",
            revision: 2,
            created_by_principal_id: "u1",
            created_at_ms: 0,
            updated_at_ms: 0,
          }),
        GetAutomationEvaluation: okQuery({
          evaluation_id: EVAL_A,
          state: "completed",
          target_category: "fixture",
          model_dispatch_count: 0,
          model_denied_attempt_count: 0,
          data_revision_id: DATA_REV_A,
          limitations: [],
        }),
      },
      commands: {
        EvaluateAutomationDraft: (req) =>
          okReceipt(req.command_id, req.aggregate_id, 2, `automation-evaluation:${EVAL_A}`),
      },
    });

    render(
      <AutomationDataTools
        transport={transport}
        projectId={PROJECT_A}
        setAutomationId={() => {}}
        template="template.reconcile-csv"
        goal="CSV"
        parameters={{}}
        modelPolicy="forbidden"
      />,
    );

    // AUI-1150: bouton français sans "dry-run"
    const simBtn = screen.getByRole("button", { name: /simulation sans effet/i });
    expect(simBtn.textContent).not.toMatch(/dry-run/i);

    await user.click(screen.getByText("Brouillon, publication et références avancées"));

    // AUI-1154: source gauche seule bloque la création avec alerte
    fireEvent.change(screen.getByRole("combobox", { name: "Identifiant du brouillon" }), {
      target: { value: "auto.rapprochement" },
    });
    fireEvent.change(screen.getByLabelText("Source CSV gauche"), {
      target: { value: "ventes.csv" },
    });
    expect(screen.getByTestId("reconcile-sources-warning")).toBeVisible();
    expect(screen.getByRole("button", { name: "Créer brouillon d'automatisation" })).toBeDisabled();

    // AUI-1152: brouillon déjà publié -> Publier désactivé
    await user.click(screen.getByText("Saisir un identifiant technique (UUID) de brouillon"));
    const draftField = screen.getByLabelText("Identifiant UUID du brouillon");
    fireEvent.change(draftField, { target: { value: DRAFT_A } });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Publier la version" })).toBeDisabled();
    });

    // Brouillon B évaluable -> lancer simulation -> puis basculer sur DRAFT_A marque bilan antérieur (AUI-1151)
    fireEvent.change(draftField, { target: { value: DRAFT_B } });
    await waitFor(() => {
      expect(simBtn).toBeEnabled();
    });
    await user.click(simBtn);
    const evalSummary = await screen.findByTestId("automation-evaluation-summary");
    expect(evalSummary.textContent).not.toMatch(/dry_run=false/i);
    expect(evalSummary).toHaveTextContent(/Auto edition/i);

    fireEvent.change(draftField, { target: { value: DRAFT_A } });
    expect(await screen.findByTestId("evaluation-stale-badge")).toBeVisible();
  });

  it("AUI-1193, AUI-1194, AUI-2889 & AUI-2952: invalide runSource si csvPath change, efface révision au nouveau fichier, bloque lecture locale en cours et masque création de run aux lecteurs", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        SearchAutomations: okQuery({
          items: [{ automation_id: "auto.csv", version: 1, mode: "replay", status: "published" }],
        }),
        GetAutomationVersion: okQuery({
          automation_version_id: VERSION_A,
          content_hash: DIGEST_A,
          modes: [{ automation_mode: "replay", workflow_version_id: "wf-v1" }],
        }),
        GetWorkflowVersion: okQuery({ workflow_version_id: "wf-v1", content_hash: DIGEST_A }),
        GetProject: okQuery({
          project_id: PROJECT_A,
          name: "Alpha",
          sources: [],
          repositories: [],
        }),
        ListMissions: okQuery([]),
        GetAutomationDataRevision: okQuery({
          data_revision_id: DATA_REV_A,
          source_binding_id: `sb-${"18".repeat(32)}`,
          row_count: 1,
          schema_hash: DIGEST_A,
          parser_profile_hash: DIGEST_A,
          content_hash: DIGEST_A,
          validation_report_id: REPORT_A,
          validation_report: {
            schema_version: 1,
            content_hash: DIGEST_A,
            created_at_ms: 1796448207209,
            evaluation_report_id: REPORT_A,
            subject_kind: "automation_data_revision",
            subject_id: DATA_REV_A,
            result: "valid",
            judge_policy: "deterministic.csv.v1",
            validated_binding: {
              schema_version: 1,
              automation_version_id: VERSION_A,
              automation_mode: "replay",
              model_policy: "forbidden",
            },
          },
        }),
      },
      commands: {
        ImportAutomationData: (req) =>
          okReceipt(req.command_id, req.aggregate_id, 1, `automation-data:${DATA_REV_A}`),
        ValidateAutomationData: (req) => okReceipt(req.command_id, req.aggregate_id, 2),
      },
    });

    // AUI-2889: lecteur ne doit pas voir WorkflowRunCreateForm sur révision restaurée
    const roView = render(
      <RuntimeContext.Provider value={makeReadOnlyRuntime()}>
        <AutomationDataTools
          transport={transport}
          projectId={PROJECT_A}
          setAutomationId={() => {}}
          template="template.reconcile-csv"
          goal="CSV"
          parameters={{}}
          modelPolicy="forbidden"
        />
      </RuntimeContext.Provider>,
    );
    await user.click(
      await screen.findByRole("button", { name: /Afficher les choix pour Version à examiner/i }),
    );
    await user.click(await screen.findByRole("option", { name: /Auto csv · v1/ }));
    await user.click(screen.getByText("Reprendre une révision CSV enregistrée"));
    fireEvent.change(
      screen.getByRole("textbox", { name: "Référence de révision CSV enregistrée" }),
      {
        target: { value: DATA_REV_A },
      },
    );
    await user.click(screen.getByTestId("automation-data-tools-btn-relecture-de-la-revision"));
    expect(await screen.findByTestId("csv-restored-revision")).toHaveTextContent(
      /consultation seule/i,
    );
    expect(screen.queryByText("Préparer une exécution")).not.toBeInTheDocument();
    roView.unmount();

    // Opérateur: AUI-1193, AUI-1194, AUI-2952
    render(
      <AutomationDataTools
        transport={transport}
        projectId={PROJECT_A}
        setAutomationId={() => {}}
        template="template.reconcile-csv"
        goal="CSV"
        parameters={{}}
        modelPolicy="forbidden"
      />,
    );
    await user.click(
      await screen.findByRole("button", { name: /Afficher les choix pour Version à examiner/i }),
    );
    await user.click(await screen.findByRole("option", { name: /Auto csv · v1/ }));

    // Import project_file A + validation -> runSource prêt -> changer vers B invalide runSource (AUI-1193)
    const pathField = screen.getByRole("combobox", { name: "Fichier CSV du projet" });
    fireEvent.change(pathField, { target: { value: "data/A.csv" } });
    await user.click(screen.getByRole("button", { name: "Importer données CSV" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Valider données CSV" })).toBeEnabled();
    });
    await user.click(screen.getByRole("button", { name: "Valider données CSV" }));
    expect(await screen.findByText("Préparer une exécution")).toBeVisible();

    fireEvent.change(pathField, { target: { value: "data/B.csv" } });
    expect(screen.queryByText("Préparer une exécution")).not.toBeInTheDocument();

    // AUI-2952 + AUI-1194: fichier local en cours de lecture bloque l'import de l'ancien contenu,
    // puis son chargement réinitialise dataRevisionId et désactive Valider
    fireEvent.change(screen.getByTestId("automation-data-tools-input-item-l2109"), {
      target: { value: "id,qty\na1,2\n" },
    });
    expect(
      screen.getByTestId("automation-data-tools-btn-enregistrer-revision-csv-cor"),
    ).toBeEnabled();

    let resolveFileText: ((text: string) => void) | null = null;
    const mockFile = new File(["id,qty\nb1,5\n"], "nouveau.csv", { type: "text/csv" });
    Object.defineProperty(mockFile, "text", {
      value: () =>
        new Promise<string>((resolve) => {
          resolveFileText = resolve;
        }),
    });
    const fileInput = screen.getByLabelText("Charger un fichier CSV local");
    fireEvent.change(fileInput, { target: { files: [mockFile] } });

    expect(
      screen.getByTestId("automation-data-tools-btn-enregistrer-revision-csv-cor"),
    ).toBeDisabled();
    await act(async () => {
      resolveFileText?.("id,qty\nb1,5\n");
      await Promise.resolve();
    });
    expect(screen.getByTestId("automation-data-tools-input-item-l2109")).toHaveValue(
      "id,qty\nb1,5\n",
    );
    expect(screen.getByRole("button", { name: "Valider données CSV" })).toBeDisabled();
  });
});

describe("M309 shard-03-auto-data — P2 regressions (AutomationsSpace)", () => {
  it("AUI-1156, AUI-1157, AUI-3105, AUI-3106: verrouille les étapes non atteignables, renomme sans Lancer, bloque autoStep=5 sans brouillon et initialise le bon gabarit", async () => {
    window.history.replaceState(null, "", "/?autoStep=5&autoTemplate=template.supervised-report");
    const transport = new FixtureTransport({
      queries: { ListGuidedTemplates: okQuery(baseTemplates()) },
    });

    render(<AutomationsSpace transport={transport} projectId={PROJECT_A} />);
    await screen.findByText("Rapport avec supervision par blocs");

    // AUI-3105: pas de "Prêt à appliquer" sans brouillon valide
    expect(screen.queryByText(/Prêt à appliquer/i)).not.toBeInTheDocument();
    // AUI-3106: objectif ne reprend pas le texte CSV par défaut
    expect(screen.getByTestId("automations-input-item-l2584")).toHaveValue("");
    // AUI-1157: aucune pastille intitulée "Lancer"
    expect(screen.queryByRole("button", { name: /Lancer/i })).not.toBeInTheDocument();
    // AUI-1156: étapes 3, 4, 5 désactivées tant qu'aucun brouillon n'est créé
    expect(screen.getByRole("button", { name: /Étape 3/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Étape 4/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Étape 5/i })).toBeDisabled();
  });

  it("AUI-1159, AUI-1163, AUI-1164, AUI-1165, AUI-1166, AUI-1168: réinitialisation complète vs duplication, retrait profil sans modèle, chargement profils sans projet, filtrage révoqués, erreur sources + focus étape", async () => {
    const user = userEvent.setup();
    let failProject = true;
    let createdId = "";
    const transport = new FixtureTransport({
      queries: {
        ListGuidedTemplates: okQuery(baseTemplates()),
        GetProject: () => {
          if (failProject) return Promise.reject(new Error("Projet injoignable"));
          return okQuery({
            project_id: PROJECT_A,
            name: "Alpha",
            sources: [
              { kind: "file", path_or_uri: "data/ok.csv", label: "OK CSV", read_only: true },
            ],
            repositories: [],
          });
        },
        ListProviderProfiles: okQuery({
          profiles: [
            {
              profile_id: "p-active",
              profile_version: 1,
              profile_version_ref: "profile:active@1",
              model: "model-actif",
              provider_kind: "ollama",
              qualification: "qualified",
              subject_status: null,
            },
            {
              profile_id: "p-revoked",
              profile_version: 1,
              profile_version_ref: "profile:revoked@1",
              model: "model-revoque",
              provider_kind: "ollama",
              qualification: "qualified",
              subject_status: "revoked",
            },
          ],
          next_after_profile_id: null,
        }),
      },
      commands: {
        CreateGuidedSetupDraft: (req) => {
          createdId = req.aggregate_id;
          return okReceipt(req.command_id, req.aggregate_id, 1, `guided-draft:${createdId}`);
        },
        SaveGuidedSetupDraft: (req) => okReceipt(req.command_id, req.aggregate_id, 2),
      },
    });

    render(<AutomationsSpace transport={transport} projectId={PROJECT_A} />);
    await screen.findByText("Rapprocher deux fichiers CSV");
    const goalInput = screen.getByTestId("automations-input-item-l2584");
    await user.clear(goalInput);
    await user.type(goalInput, "Mon objectif personnalisé");

    await user.click(screen.getByRole("button", { name: "Enregistrer et continuer" }));
    // AUI-1168: focus déplacé sur le titre de l'étape 2
    const step2Heading = await screen.findByRole("heading", {
      name: "Préparer les données et le résultat",
    });
    expect(step2Heading).toHaveFocus();

    // AUI-1166: erreur GetProject affichée avec bouton Réessayer
    const srcErr = await screen.findByTestId("project-sources-error");
    expect(srcErr).toHaveTextContent(/Projet injoignable/i);
    failProject = false;
    await user.click(within(srcErr).getByRole("button", { name: /Réessayer/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("project-sources-error")).not.toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Enregistrer et continuer" }));
    // Étape 3: passer en supervision -> voir profils filtrés (AUI-1165)
    await user.selectOptions(screen.getByLabelText(/Mode \/ Politique modèle/i), "supervised");
    await user.click(
      await screen.findByRole("button", { name: /Afficher les choix pour Profil fournisseur/i }),
    );
    expect(await screen.findByRole("option", { name: /model-actif/i })).toBeVisible();
    expect(screen.queryByRole("option", { name: /model-revoque/i })).not.toBeInTheDocument();
    await user.click(screen.getByRole("option", { name: /model-actif/i }));

    // AUI-1163: repasser en "Sans modèle" retire provider_profile_ref du payload
    await user.selectOptions(screen.getByLabelText(/Mode \/ Politique modèle/i), "forbidden");
    await user.click(screen.getByRole("button", { name: "Sauvegarder le brouillon" }));
    await waitFor(() => {
      expect(transport.commands("SaveGuidedSetupDraft")).toHaveLength(1);
    });
    expect(
      transport.commands("SaveGuidedSetupDraft")[0]?.request.payload.provider_profile_ref,
    ).toBeNull();

    // AUI-1159: Nouvelle préparation vide l'objectif personnalisé (contrairement à Dupliquer)
    await user.click(screen.getByRole("button", { name: "Nouvelle préparation" }));
    expect(screen.getByTestId("automations-input-item-l2584")).toHaveValue(
      "Rapprocher deux fichiers CSV sans appel modèle",
    );
  });

  it("AUI-1164 & AUI-2890: sans projet le sélecteur de profil ne boucle pas en chargement et le lecteur ne détruit pas l'aperçu", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListGuidedTemplates: okQuery(baseTemplates()),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        GetGuidedSetupDraft: okQuery({
          draft_id: DRAFT_A,
          revision: 1,
          state: "draft",
          template_id: "template.supervised-report",
          name: "Rapport Q4",
          goal: "Synthèse Q4",
          completion_criteria: ["Complet"],
          sources: ["ventes.csv"],
          parameters: {},
          model_policy: "allowed_bounded",
          preview_hash: DIGEST_A,
        }),
        GetGuidedSetupValidation: okQuery({
          validation_id: "val-1",
          draft_id: DRAFT_A,
          draft_revision: 1,
          status: "valid",
          diagnostics: [],
          missing_prerequisites: [],
        }),
      },
    });

    // AUI-1164: sans projet (projectId=null) à l'étape 3
    const noProj = render(
      <AutomationsSpace
        transport={transport}
        projectId={null}
        resumeDraft={{ draftId: DRAFT_A, revision: 1, state: "draft", nonce: 1 }}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("automations-input-item-l2584")).toHaveValue("Synthèse Q4");
    });
    await user.click(screen.getByRole("button", { name: /Étape 3/i }));
    await user.click(
      await screen.findByRole("button", { name: /Afficher les choix pour Profil fournisseur/i }),
    );
    expect(await screen.findByText(/Aucun profil fournisseur dans cette portée/i)).toBeVisible();
    noProj.unmount();

    // AUI-2890: en session read_only, le champ objectif est en lecture seule et ne détruit pas les preuves
    render(
      <RuntimeContext.Provider value={makeReadOnlyRuntime()}>
        <AutomationsSpace
          transport={transport}
          projectId={PROJECT_A}
          resumeDraft={{ draftId: DRAFT_A, revision: 1, state: "draft", nonce: 2 }}
        />
      </RuntimeContext.Provider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("automations-input-item-l2584")).toHaveValue("Synthèse Q4");
    });
    expect(screen.getByTestId("guided-readonly-banner")).toBeVisible();
    expect(screen.getByTestId("automations-input-item-l2584")).toHaveAttribute("readonly");
    await user.click(screen.getByText("Détails techniques"));
    expect(screen.getByTestId("guided-draft-status-strip")).toHaveTextContent(DIGEST_A);
  });

  it("AUI-1149, AUI-1167 & AUI-1169: conserve la liste nommée des brouillons, restaure autoDraft via URL et traduit les diagnostics en français", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        SearchAutomations: okQuery({ items: [] }),
        GetProject: okQuery({
          project_id: PROJECT_A,
          name: "Alpha",
          sources: [],
          repositories: [],
        }),
        GetAutomationDraft: okQuery({
          draft_id: DRAFT_A,
          project_id: PROJECT_A,
          entry_id: "auto.factures",
          origin_kind: "manual",
          content_hash: DIGEST_A,
          supported_modes: ["replay"],
          state: "draft",
          revision: 1,
          created_by_principal_id: "u1",
          created_at_ms: 0,
          updated_at_ms: 0,
        }),
        ListGuidedTemplates: okQuery(baseTemplates()),
        GetGuidedSetupDraft: okQuery({
          draft_id: DRAFT_B,
          revision: 2,
          state: "draft",
          template_id: "template.reconcile-csv",
          name: "Brouillon URL",
          goal: "Objectif restauré par URL",
          completion_criteria: ["Critère URL"],
          sources: ["ventes.csv"],
          parameters: {},
          model_policy: "forbidden",
        }),
        GetGuidedSetupValidation: okQuery({
          validation_id: "val-err",
          draft_id: DRAFT_B,
          draft_revision: 2,
          status: "needs_prerequisites",
          missing_prerequisites: ["provider_profile"],
          diagnostics: [
            {
              code: "MISSING_PROVIDER",
              path: "provider_profile_ref",
              severity: "error",
              message: "Un profil actif est requis.",
            },
          ],
        }),
      },
      commands: {
        ValidateGuidedSetup: (req) => okReceipt(req.command_id, req.aggregate_id, 2),
      },
    });

    // AUI-1149 : premier montage charge DRAFT_A puis démonte -> second montage retrouve "Auto factures" par nom
    const first = render(
      <AutomationDataTools
        transport={transport}
        projectId={PROJECT_A}
        setAutomationId={() => {}}
        template="template.reconcile-csv"
        goal="CSV"
        parameters={{}}
        modelPolicy="forbidden"
      />,
    );
    await user.click(screen.getByText("Brouillon, publication et références avancées"));
    await user.click(screen.getByText("Saisir un identifiant technique (UUID) de brouillon"));
    fireEvent.change(screen.getByLabelText("Identifiant UUID du brouillon"), {
      target: { value: DRAFT_A },
    });
    expect(await screen.findByText(/Auto factures · rév 1/i)).toBeVisible();
    first.unmount();

    const second = render(
      <AutomationDataTools
        transport={transport}
        projectId={PROJECT_A}
        setAutomationId={() => {}}
        template="template.reconcile-csv"
        goal="CSV"
        parameters={{}}
        modelPolicy="forbidden"
      />,
    );
    await user.click(screen.getByText("Brouillon, publication et références avancées"));
    await user.click(
      screen.getByRole("button", {
        name: /Afficher les choix pour Brouillon à évaluer ou publier/i,
      }),
    );
    expect(await screen.findByRole("option", { name: /Auto factures · rév 1/i })).toBeVisible();
    second.unmount();

    // AUI-1167 & AUI-1169 : autoDraft restaure le brouillon et affiche des diagnostics traduits en français
    window.history.replaceState(null, "", `/?autoDraft=${DRAFT_B}&autoStep=3`);
    render(<AutomationsSpace transport={transport} projectId={PROJECT_A} />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /Contrôle de la procédure/i })).toBeVisible();
    });
    const diagBox = await screen.findByTestId("guided-validation-diagnostics");
    expect(diagBox).toHaveTextContent(/Validation : Prérequis manquants/);
    expect(diagBox).toHaveTextContent(/Profil fournisseur actif \(étape 3\)/);
    expect(diagBox).toHaveTextContent(/Bloquant/);
  });
});
