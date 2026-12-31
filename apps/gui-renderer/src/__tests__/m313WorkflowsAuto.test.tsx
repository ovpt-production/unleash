// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as csvEditor from "../ipc/csvEditor";
import type { CommandReceipt, QueryResponse } from "../ipc/types";
import { AutomationDataTools } from "../components/workflows/AutomationDataTools";
import { VisualWorkflowEditor } from "../components/workflows/VisualWorkflowEditor";
import { WorkflowGraph } from "../components/workflows/WorkflowGraph";
import { buildWorkflowGraph } from "../components/workflows/workflowGraphModel";
import { WorkflowScaleWorkbench } from "../components/workflows/WorkflowScaleWorkbench";
import { AutomationsSpace } from "../spaces/AutomationsSpace";
import { WorkflowDraftsSection } from "../spaces/WorkflowDraftsSection";
import { FixtureTransport } from "../test/fixtureTransport";

const PROJECT_A = "00000000-0000-4000-8000-0000000000a1";
const DRAFT_1 = "00000000-0000-4000-8000-000000000d01";
const DRAFT_2 = "00000000-0000-4000-8000-000000000d02";
const VAL_REPORT_1 = "00000000-0000-4000-8000-000000000e01";
const DIGEST_1 = `sha256:${"ab".repeat(32)}`;
const DATA_REV_OLD = `dr-${"11".repeat(32)}`;
const VERSION_1 = "00000000-0000-4000-8000-000000000f01";
const VERSION_2 = "00000000-0000-4000-8000-000000000f02";

function okQuery(result: unknown): QueryResponse {
  return { request_id: "req-m313", result };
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
    accepted_at: "2026-12-29T12:00:00Z",
    new_revision: newRevision,
    operation_id: null,
    state: "completed",
    event_cursor: { stream_id: aggregateId, sequence: newRevision },
    result_ref: resultRef,
  };
}

function threeTemplates() {
  return {
    templates: [
      {
        template_id: "template.reconcile-csv",
        version: 1,
        mode: "forbidden",
        status: "ready",
        label: "Rapprocher deux fichiers CSV",
        summary: "Compare deux tableaux CSV par clé.",
        required_sources: ["csv"],
        recommended: true,
      },
      {
        template_id: "template.supervised-report",
        version: 1,
        mode: "supervised",
        status: "ready",
        label: "Rapport avec supervision par blocs",
        summary: "Synthèse documentaire contrôlée.",
        required_sources: ["csv"],
        recommended: false,
      },
      {
        template_id: "template.invoice-audit",
        version: 1,
        mode: "forbidden",
        status: "ready",
        label: "Contrôle factures fournisseurs",
        summary: "Audit comptable automatisé.",
        required_sources: ["csv"],
        recommended: false,
      },
    ],
  };
}

function makeWorkflowDoc(stepCount: number) {
  const steps = Array.from({ length: stepCount }, (_, i) => ({
    id: `etape_${String(i + 1)}`,
    kind: "action",
    operation: { id: "csv.reconcile", version: 1 },
    contract_profile: { id: "profile.csv", version: 1 },
    scope_key: "workspace",
    inputs: {},
    timeout_seconds: 60,
    max_attempts: 1,
  }));
  return {
    schema_version: "unleash.workflow.v1.2",
    workflow_id: "wf.scale.test",
    name: "Workflow test pagination",
    version: 1,
    description: "Test pagination étapes",
    bindings: {},
    model_policy: "forbidden",
    budget: {
      max_duration_seconds: 300,
      max_step_activations: 200,
      max_llm_calls: 0,
      max_output_tokens: 0,
      max_cost_microusd: 0,
      max_agent_executions: 1,
      max_concurrent_action_executions: 2,
    },
    body: {
      id: "root",
      kind: "sequence",
      steps,
    },
    completion: { success_when: { op: "exists", path: "/input/ok" } },
  };
}

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("M313 — AutomationsSpace, AutomationDataTools & Workflows", () => {
  it("R2-V1-AUI-1134: bloque Enregistrer et continuer lorsqu’un gabarit sélectionné est masqué par la recherche", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListGuidedTemplates: okQuery(threeTemplates()),
        GetProject: okQuery({
          project_id: PROJECT_A,
          name: "Alpha",
          sources: [],
          repositories: [],
        }),
      },
      commands: {
        CreateGuidedSetupDraft: (req) => okReceipt(req.command_id, req.aggregate_id, 1),
      },
    });

    render(<AutomationsSpace transport={transport} projectId={PROJECT_A} />);
    await screen.findByText("Rapprocher deux fichiers CSV");

    const searchInput = screen.getByRole("searchbox", {
      name: /Rechercher un gabarit de workflow/i,
    });
    await user.type(searchInput, "factures");

    // Le gabarit recommandé (CSV) est désormais masqué par le filtre « factures »
    expect(screen.getByTestId("guided-template-hidden-selection")).toBeVisible();
    const saveBtn = screen.getByRole("button", { name: "Enregistrer et continuer" });
    expect(saveBtn).toBeDisabled();
    expect(screen.getByTestId("guided-save-hidden-template-blocked")).toBeVisible();
    expect(transport.commands("CreateGuidedSetupDraft")).toHaveLength(0);
  });

  it("R2-V1-AUI-1156: interdit l’accès à l’étape 4 (Aperçu) tant que le brouillon n’est pas validé sans erreur", async () => {
    const user = userEvent.setup();
    let createdId = "";
    const transport = new FixtureTransport({
      queries: {
        ListGuidedTemplates: okQuery(threeTemplates()),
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
            name: "Brouillon non validé",
            goal: "Comparer deux exports",
            completion_criteria: ["Écart nul"],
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

    // Étape 1 -> enregistre le brouillon (rev 1, non validé)
    await user.click(screen.getByRole("button", { name: "Enregistrer et continuer" }));
    await waitFor(() => {
      expect(transport.commands("CreateGuidedSetupDraft")).toHaveLength(1);
    });

    // Étape 3 est atteignable, mais Étape 4 (Aperçu) doit rester désactivée avant validation réussie
    expect(screen.getByRole("button", { name: /Étape 3/i })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Étape 4 · Aperçu/i })).toBeDisabled();
  });

  it("R2-V1-AUI-1167: réconcilie autoDraft et autoStep sur popstate lors d’un retour navigateur entre deux brouillons", async () => {
    window.history.replaceState(null, "", `/?autoDraft=${DRAFT_1}&autoStep=3`);
    const transport = new FixtureTransport({
      queries: {
        ListGuidedTemplates: okQuery(threeTemplates()),
        GetProject: okQuery({
          project_id: PROJECT_A,
          name: "Alpha",
          sources: [],
          repositories: [],
        }),
        GetGuidedSetupDraft: ({ payload }) => {
          const id = String(payload.draft_id);
          return okQuery({
            draft_id: id,
            revision: 2,
            state: "draft",
            template_id: "template.reconcile-csv",
            name: id === DRAFT_1 ? "Brouillon Un" : "Brouillon Deux",
            goal: id === DRAFT_1 ? "Objectif Un" : "Objectif Deux",
            completion_criteria: ["Critère"],
            sources: [],
            parameters: {},
            model_policy: "forbidden",
            policy_refs: [],
          });
        },
        GetGuidedSetupValidation: () =>
          okQuery({
            validation_id: VAL_REPORT_1,
            draft_revision: 2,
            status: "valid",
            diagnostics: [],
          }),
      },
    });

    render(<AutomationsSpace transport={transport} projectId={PROJECT_A} />);
    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Contrôle de la procédure et vérification" }),
      ).toBeVisible();
    });

    // Simule un retour navigateur vers un autre brouillon (DRAFT_2) à l’étape 2
    act(() => {
      window.history.replaceState(null, "", `/?autoDraft=${DRAFT_2}&autoStep=2`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    await waitFor(() => {
      expect(
        transport
          .queries("GetGuidedSetupDraft")
          .some((q) => q.request.payload.draft_id === DRAFT_2),
      ).toBe(true);
    });
    expect(
      await screen.findByRole("heading", { name: "Préparer les données et le résultat" }),
    ).toBeVisible();
  });

  it("R2-V1-AUI-1137: renomme le titre d’étape 1 en « Choisir un gabarit et l’objectif » pour cohérence terminologique", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListGuidedTemplates: okQuery(threeTemplates()),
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

    expect(screen.getByRole("heading", { name: "Choisir un gabarit et l’objectif" })).toBeVisible();
    expect(
      screen.queryByRole("heading", { name: "Choisir un modèle et l’objectif" }),
    ).not.toBeInTheDocument();
  });

  it("R2-V1-AUI-1141: évite de rappeler serializeCsvTable à chaque frappe sur un tableau CSV de plus de 200 lignes", async () => {
    const serializeSpy = vi.spyOn(csvEditor, "serializeCsvTable");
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

    const rows = Array.from({ length: 220 }, (_, i) => `row-${String(i + 1)},${String(i + 1)},EUR`);
    const largeCsv = `id,qty,currency\n${rows.join("\n")}`;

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

    const textarea = screen.getByTestId("automation-data-tools-input-item-l2109");
    fireEvent.change(textarea, { target: { value: largeCsv } });

    const firstQtyInput = await screen.findByLabelText("Cellule L1 qty");
    serializeSpy.mockClear();

    fireEvent.change(firstQtyInput, { target: { value: "42" } });
    fireEvent.change(firstQtyInput, { target: { value: "43" } });
    fireEvent.change(firstQtyInput, { target: { value: "44" } });

    expect(serializeSpy).toHaveBeenCalledTimes(0);
  });

  it("R2-V1-AUI-1146: affiche un indicateur de troncature au-delà de 20 pages et résout la dernière version via le service avant publication", async () => {
    const user = userEvent.setup();
    let publishedCalls = 0;
    const transport = new FixtureTransport({
      queries: {
        SearchAutomations: ({ payload }) => {
          if (payload.status === "draft") {
            return okQuery({
              items: [
                {
                  draft_id: DRAFT_1,
                  automation_id: "auto.factures",
                  name: "Factures",
                  version: 1,
                  revision: 2,
                  mode: "replay",
                  model_policy: "forbidden",
                  status: "validated",
                },
              ],
            });
          }
          if (payload.query === "auto.factures") {
            return okQuery({
              items: [
                {
                  automation_id: "auto.factures",
                  version: 25,
                  mode: "replay",
                  model_policy: "forbidden",
                  status: "published",
                },
              ],
            });
          }
          const cursorStr = typeof payload.opaque_cursor === "string" ? payload.opaque_cursor : "";
          const pageNum = cursorStr ? Number(cursorStr.slice(1)) : 1;
          return okQuery({
            items: [
              {
                automation_id: `auto.item.${String(pageNum)}`,
                version: 1,
                mode: "replay",
                model_policy: "forbidden",
                status: "published",
              },
            ],
            next_cursor: pageNum <= 22 ? `p${String(pageNum + 1)}` : null,
          });
        },
        GetProject: okQuery({
          project_id: PROJECT_A,
          name: "Alpha",
          sources: [],
          repositories: [],
        }),
        GetAutomationDraft: okQuery({
          draft_id: DRAFT_1,
          project_id: PROJECT_A,
          entry_id: "auto.factures",
          origin_kind: "manual",
          discovery_receipt_id: "disc-1",
          content_hash: DIGEST_1,
          supported_modes: ["replay"],
          state: "validated",
          revision: 2,
          validation_report_id: VAL_REPORT_1,
          validation_status: "valid",
          evaluation_passed: true,
        }),
      },
      commands: {
        PublishAutomationVersion: (req) => {
          publishedCalls += 1;
          return okReceipt(req.command_id, req.aggregate_id, 3);
        },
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

    // Indicateur visible de troncature au-delà de 20 pages dans le sélecteur
    expect(await screen.findByTestId("automation-catalog-truncated-warning")).toBeVisible();

    // Sélectionne le brouillon puis publie -> doit interroger SearchAutomations pour auto.factures et envoyer expected_previous_version=25
    await user.click(screen.getByText("Brouillon, publication et références avancées"));
    await user.click(
      screen.getByRole("button", {
        name: "Afficher les choix pour Brouillon à évaluer ou publier",
      }),
    );
    await user.click(await screen.findByRole("option", { name: /Factures/i }));

    const publishBtn = await screen.findByRole("button", { name: /Publier la version/i });
    await waitFor(() => {
      expect(publishBtn).toBeEnabled();
    });
    await user.click(publishBtn);

    await waitFor(() => {
      expect(publishedCalls).toBe(1);
    });
    const publishCmd = transport.commands("PublishAutomationVersion")[0];
    expect(publishCmd?.request.payload.expected_previous_version).toBe(25);
  });

  it("R2-V1-AUI-1149: alimente le sélecteur de brouillons depuis SearchAutomations(status=draft) et relègue l’UUID manuel en section avancée", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        SearchAutomations: ({ payload }) => {
          if (payload.status === "draft") {
            return okQuery({
              items: [
                {
                  draft_id: DRAFT_2,
                  automation_id: "auto.rapprochement-q4",
                  name: "Rapprochement factures Q4",
                  version: 3,
                  revision: 3,
                  mode: "replay",
                  model_policy: "forbidden",
                  status: "draft",
                  updated_at_ms: 1_767_000_000_000,
                },
              ],
            });
          }
          return okQuery({ items: [] });
        },
        GetProject: okQuery({
          project_id: PROJECT_A,
          name: "Alpha",
          sources: [],
          repositories: [],
        }),
        GetAutomationDraft: okQuery({
          draft_id: DRAFT_2,
          project_id: PROJECT_A,
          entry_id: "auto.rapprochement-q4",
          origin_kind: "manual",
          content_hash: DIGEST_1,
          supported_modes: ["replay"],
          state: "draft",
          revision: 3,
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

    await user.click(screen.getByText("Brouillon, publication et références avancées"));

    // Le daemon a bien été interrogé avec status="draft"
    await waitFor(() => {
      expect(
        transport.queries("SearchAutomations").some((q) => q.request.payload.status === "draft"),
      ).toBe(true);
    });

    // Le brouillon du daemon apparaît sous son nom lisible dans le sélecteur (sans sessionStorage)
    await user.click(
      screen.getByRole("button", {
        name: "Afficher les choix pour Brouillon à évaluer ou publier",
      }),
    );
    const option = await screen.findByRole("option", { name: /Rapprochement factures Q4/i });
    expect(option).toBeVisible();
    await user.click(option);

    // La saisie manuelle d’UUID est reléguée dans une section <details> repliée par défaut
    const uuidDetails = screen.getByTestId("automation-draft-uuid-details");
    expect(uuidDetails.tagName).toBe("DETAILS");
    expect(uuidDetails).not.toHaveAttribute("open");
  });

  it("R2-V1-AUI-1194: réinitialise immédiatement dataRevisionId et csvRevisionView dès la lecture d’un fichier CSV local", async () => {
    const user = userEvent.setup();
    let resolveFileText: ((text: string) => void) | null = null;
    const transport = new FixtureTransport({
      queries: {
        SearchAutomations: okQuery({ items: [] }),
        GetProject: okQuery({
          project_id: PROJECT_A,
          name: "Alpha",
          sources: [],
          repositories: [],
        }),
        GetAutomationDataRevision: okQuery({
          data_revision_id: DATA_REV_OLD,
          source_binding_id: "bind-old",
          row_count: 1,
          content_hash: DIGEST_1,
          validation_report_id: null,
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

    // Charge une révision CSV existante
    await user.click(screen.getByText(/Options avancées schéma/i));
    const revInput = screen.getByLabelText(/Révision de données active/i);
    fireEvent.change(revInput, { target: { value: DATA_REV_OLD } });
    await user.click(await screen.findByRole("button", { name: /Relire cette révision/i }));
    await waitFor(() => {
      expect(screen.getByTestId("csv-revision-summary")).toBeVisible();
    });

    // Lance la lecture d’un nouveau fichier CSV local dont .text() reste en attente
    const fileInput = screen.getByLabelText("Charger un fichier CSV local");
    const pendingFile = new File(["id,qty,currency\nnew-1,10,EUR\n"], "nouveau.csv", {
      type: "text/csv",
    });
    Object.defineProperty(pendingFile, "text", {
      value: () =>
        new Promise<string>((resolvePromise) => {
          resolveFileText = resolvePromise;
        }),
    });

    fireEvent.change(fileInput, { target: { files: [pendingFile] } });

    // Avant même la fin de lecture, l’ancienne révision et sa vue doivent être vidées
    expect(revInput).toHaveValue("");
    expect(screen.queryByTestId("csv-revision-summary")).not.toBeInTheDocument();

    await act(async () => {
      resolveFileText?.("id,qty,currency\nnew-1,10,EUR\n");
      await Promise.resolve();
    });
    expect(revInput).toHaveValue("");
  });

  it("R2-V1-AUI-1188: réinitialise la validation et exige un diff réel après « Préparer une nouvelle révision » avant republication", async () => {
    const user = userEvent.setup();
    const savedSource = JSON.stringify(makeWorkflowDoc(1), null, 2);
    window.history.replaceState(null, "", `/workflows?draft=${DRAFT_1}&draftStage=publish`);

    const transport = new FixtureTransport({
      queries: {
        ListWorkflows: okQuery({ items: [] }),
        ListRuns: okQuery({ items: [] }),
        SearchRoles: okQuery({ items: [] }),
        GetWorkflowDraft: okQuery({
          project_id: PROJECT_A,
          draft_id: DRAFT_1,
          revision: 1,
          text: savedSource,
        }),
        GetWorkflowValidation: okQuery({
          project_id: PROJECT_A,
          draft_id: DRAFT_1,
          draft_revision: 1,
          validation_report_id: VAL_REPORT_1,
          normalized_digest: DIGEST_1,
          status: "valid",
          diagnostics: [],
        }),
      },
      commands: {
        ValidateWorkflowDraft: (req) =>
          okReceipt(req.command_id, req.aggregate_id, 1, `workflow-validation:${VAL_REPORT_1}`),
        PublishWorkflowVersion: (req) => okReceipt(req.command_id, req.aggregate_id, 2),
      },
    });

    render(
      <WorkflowDraftsSection
        transport={transport}
        projectId={PROJECT_A}
        onNavigateRuns={() => {}}
      />,
    );

    // Valide puis publie la révision 1
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Valider brouillon" })).toBeEnabled();
    });
    await user.click(screen.getByRole("button", { name: "Valider brouillon" }));
    const publishBtn = await screen.findByRole("button", { name: "Publier version" });
    await waitFor(() => {
      expect(publishBtn).toBeEnabled();
    });
    await user.click(publishBtn);
    await waitFor(() => {
      expect(transport.commands("PublishWorkflowVersion")).toHaveLength(1);
    });

    // Clique sur « Préparer une nouvelle révision »
    const prepareNewBtn = await screen.findByRole("button", {
      name: "Préparer une nouvelle révision",
    });
    await user.click(prepareNewBtn);

    // La validation précédente doit avoir été réinitialisée
    expect(screen.queryByTestId("workflow-validation-report")).not.toBeInTheDocument();

    // Revient sur la vérification sans aucune modification du brouillon
    await user.click(
      screen.getByTestId("workflow-drafts-section-btn-continuer-vers-la-verificati"),
    );
    const publishBtnAfter = screen.getByRole("button", { name: "Publier version" });
    expect(publishBtnAfter).toBeDisabled();

    // Même en relançant la validation sans diff réel, Publier version reste désactivé
    await user.click(screen.getByRole("button", { name: "Valider brouillon" }));
    await screen.findByTestId("workflow-validation-report");
    expect(screen.getByRole("button", { name: "Publier version" })).toBeDisabled();
  });

  it("R2-V1-AUI-1179: garde « Dupliquer » désactivé sur l’exemple par défaut même lorsque draftStage=graph est ouvert sans brouillon", async () => {
    window.history.replaceState(null, "", "/workflows?draftStage=graph");
    const transport = new FixtureTransport({
      queries: {
        ListWorkflows: okQuery({ items: [] }),
        ListRuns: okQuery({ items: [] }),
        SearchRoles: okQuery({ items: [] }),
      },
    });

    render(
      <WorkflowDraftsSection
        transport={transport}
        projectId={PROJECT_A}
        onNavigateRuns={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Dupliquer" })).toBeDisabled();
    });
  });

  it("R2-V1-AUI-0896: détecte une ambiguïté d’homonymes de rôle sur plusieurs pages et affiche la qualification de portée", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        SearchRoles: ({ payload }) => {
          if (payload.opaque_cursor === "page-2") {
            return okQuery({
              items: [
                {
                  id: "role.shared",
                  version: 1,
                  status: "published",
                  scope_kind: "project",
                  namespace: "projet-alpha",
                  version_id: "bbbbbbbb-0000-4000-8000-000000000002",
                },
              ],
              next_cursor: null,
            });
          }
          return okQuery({
            items: [
              {
                id: "role.shared",
                version: 1,
                status: "published",
                scope_kind: "global",
                namespace: "global",
                version_id: "aaaaaaaa-0000-4000-8000-000000000001",
              },
            ],
            next_cursor: "page-2",
          });
        },
        GetRoleVersion: okQuery({
          id: "role.shared",
          version: 1,
          entry_kind: "role",
          namespace: "global",
          scope_kind: "global",
          version_id: "aaaaaaaa-0000-4000-8000-000000000001",
          content_hash: DIGEST_1,
        }),
      },
    });

    const initialSource = JSON.stringify({
      schema_version: "unleash.workflow.v1.2",
      workflow_id: "wf.roles",
      name: "Test rôles",
      version: 1,
      description: "Test rôles multi-pages",
      bindings: {
        slot1: { mode: "fixed", role: { id: "role.shared", version: 1 } },
      },
      model_policy: "allowed_bounded",
      budget: {
        max_duration_seconds: 300,
        max_step_activations: 50,
        max_llm_calls: 2,
        max_output_tokens: 500,
        max_cost_microusd: 100,
        max_agent_executions: 1,
        max_concurrent_action_executions: 1,
      },
      body: {
        id: "seq",
        kind: "sequence",
        steps: [
          {
            id: "step_agent",
            kind: "task",
            task_type: "execute_skill",
            binding: "slot1",
            scope_key: "workspace",
            inputs: {},
            timeout_seconds: 30,
            max_attempts: 1,
          },
        ],
      },
      completion: { success_when: { op: "exists", path: "/input/ok" } },
    });

    function EditorHost() {
      const [src, setSrc] = useState(initialSource);
      return (
        <VisualWorkflowEditor
          source={src}
          onSourceChange={setSrc}
          transport={transport}
          projectId={PROJECT_A}
        />
      );
    }

    render(<EditorHost />);
    await user.click(screen.getByRole("button", { name: /Step agent · Étape agent/i }));

    // Même si la page 1 ne contient qu'un seul item et l'homonyme est sur page-2, l'ambiguïté multi-pages est signalée
    expect(await screen.findByTestId("role-selection-ambiguous")).toBeVisible();
    expect(screen.getByTestId("role-selection-ambiguous")).toHaveTextContent(
      /Plusieurs espaces de noms/i,
    );
  });

  it("R2-V1-AUI-0760: pilote stroke-width de .workflow-graph-link-target par --wf-zoom pour garantir une zone interactive >= 24 px à zoom 20 %", () => {
    const cssPath = resolve(process.cwd(), "src/components/workflows/workflowGraph.css");
    const css = readFileSync(cssPath, "utf8");
    const match = /\.workflow-graph-link-target\s*\{([^}]*)\}/u.exec(css);
    expect(match?.[1]).toBeDefined();
    expect(match?.[1]).not.toMatch(/stroke-width:\s*14\s*;/u);
    expect(match?.[1]).toMatch(/stroke-width:\s*[^;]*var\(--wf-zoom/u);

    const doc = makeWorkflowDoc(2);
    const graph = buildWorkflowGraph(doc, "draft", null);
    if (!graph) {
      throw new Error("Graphe attendu non nul");
    }
    const { container } = render(<WorkflowGraph title="Test zoom" graph={graph} />);
    const plane = container.querySelector<HTMLElement>(".workflow-graph-plane");
    expect(plane?.style.getPropertyValue("--wf-zoom")).toBe("1");
  });

  it("R2-V1-AUI-1189: attribue un nom accessible distinctif aux boutons « Voir le graphe » de workflows wf.intent.* homonymes", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListWorkflows: ({ payload }) => {
          if (payload.visibility === "draft") {
            return okQuery({ items: [] });
          }
          return okQuery({
            items: [
              {
                workflow_id: "wf.intent.alpha-11111111",
                version: 1,
                workflow_version_id: VERSION_1,
                status: "published",
              },
              {
                workflow_id: "wf.intent.beta-22222222",
                version: 1,
                workflow_version_id: VERSION_2,
                status: "published",
              },
            ],
          });
        },
        ListRuns: okQuery({ items: [] }),
        SearchRoles: okQuery({ items: [] }),
      },
    });

    render(
      <WorkflowDraftsSection
        transport={transport}
        projectId={PROJECT_A}
        onNavigateRuns={() => {}}
      />,
    );

    const buttons = await screen.findAllByRole("button", { name: /^Voir le graphe/i });
    expect(buttons).toHaveLength(2);
    const names = buttons.map((btn) => btn.getAttribute("aria-label") ?? "");
    expect(names[0]).not.toBe(names[1]);
    expect(names[0]).toContain("11111111");
    expect(names[1]).toContain("22222222");
  });

  it("R2-V1-AUI-0768: accorde au singulier « Afficher 1 étape suivante » lorsqu’une seule étape reste masquée", () => {
    const doc = makeWorkflowDoc(26); // 25 affichées + 1 masquée
    render(
      <WorkflowScaleWorkbench
        definition={doc}
        sourceText={JSON.stringify(doc)}
        onUpdateDocument={() => {}}
        onCloneWorkflow={() => {}}
        onImportWorkflowJson={() => {}}
        onDryRun={() => {}}
        dryRunReport={null}
        validationStatusLabel="Brouillon"
      />,
    );

    expect(screen.getByRole("button", { name: "Afficher 1 étape suivante" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Afficher 1 étapes suivantes" }),
    ).not.toBeInTheDocument();
  });
});
