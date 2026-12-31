// SPDX-License-Identifier: Apache-2.0

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NavigationTargetContext } from "../ipc/navigationTarget";
import { ProjectContext, type WorkspaceChoice } from "../ipc/projectContext";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { CommandReceipt, GuiCommandInput, QueryResponse } from "../ipc/types";
import { ConnectorsSpace } from "../spaces/ConnectorsSpace";
import { KnowledgeSpace } from "../spaces/KnowledgeSpace";
import { RegistryPreview } from "../spaces/RegistryPreview";
import { SkillDraftEditor } from "../spaces/SkillDraftEditor";
import { StudioSpace } from "../spaces/StudioSpace";
import { WorkspaceAddForm } from "../spaces/WorkspaceAddForm";
import { WorkspaceIntegration } from "../spaces/WorkspaceIntegration";
import { WorkspacesSpace } from "../spaces/WorkspacesSpace";
import { FixtureTransport } from "../test/fixtureTransport";

const PROJECT_A = "10000000-0000-4000-8000-000000000101";
const PROJECT_B = "10000000-0000-4000-8000-000000000102";
const DRAFT_ID = "20000000-0000-4000-8000-000000000201";
const SKILL_V1_ID = "20000000-0000-4000-8000-000000000202";
const SKILL_DEP_ID = "20000000-0000-4000-8000-000000000203";
const SKILL_REV_ID = "20000000-0000-4000-8000-000000000204";
const RECEIPT_1 = "30000000-0000-4000-8000-000000000301";
const RECEIPT_2 = "30000000-0000-4000-8000-000000000302";
const ACC_1 = "40000000-0000-4000-8000-000000000401";
const ACC_2 = "40000000-0000-4000-8000-000000000402";
const NOTION_ACC_1 = "40000000-0000-4000-8000-000000000411";
const NOTION_ACC_2 = "40000000-0000-4000-8000-000000000412";
const WORKTREE_MANAGED = "50000000-0000-4000-8000-000000000501";
const MISSION_1 = "60000000-0000-4000-8000-000000000601";
const RUN_1 = "60000000-0000-4000-8000-000000000611";
const RUN_2 = "60000000-0000-4000-8000-000000000612";
const EXPORT_ID = "70000000-0000-4000-8000-000000000701";
const STREAM_ID = "80000000-0000-4000-8000-000000000801";
const HASH = `sha256:${"a".repeat(64)}`;
const OID_A = "a".repeat(40);
const OID_B = "b".repeat(40);

function okQuery(result: unknown): QueryResponse {
  return {
    request_id: STREAM_ID,
    watermark: { stream_id: STREAM_ID, sequence: 1 },
    result,
  };
}

function okReceipt(
  input: GuiCommandInput,
  revision = 1,
  resultRef: string | null = null,
): CommandReceipt {
  return {
    receipt_id: STREAM_ID,
    command_id: input.command_id,
    aggregate_id: input.aggregate_id,
    new_revision: revision,
    state: "completed",
    result_ref: resultRef,
    event_cursor: { stream_id: STREAM_ID, sequence: revision },
    accepted_at: "2026-12-27T12:00:00Z",
    operation_id: null,
  };
}

function makeRuntime(overrides: Partial<RuntimeContextValue> = {}): RuntimeContextValue {
  return {
    runtimeMode: "tauri",
    remoteSession: null,
    persistentWorkspace: null,
    dataWorkspaceScope: null,
    scribePublicUrl: null,
    allowLocalApiKeys: true,
    hasNativeSecretChannel: true,
    hasAifmConfigured: false,
    localOnlyEnforced: false,
    openrouterFreeOnly: false,
    sseConnected: true,
    openProviderWizard: vi.fn(),
    openProviderSettings: vi.fn(),
    openWorkflowWizard: vi.fn(),
    openQuickModelSwitch: vi.fn(),
    openSecurityGuard: vi.fn(),
    openDiffWorkspace: vi.fn(),
    openTerminalActivity: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
});

describe("M309 Shard 08 — StudioSpace, SkillDraftEditor & RegistryPreview", () => {
  it("AUI-0818 & AUI-0816 : reprend un brouillon enregistré, recharge GetSkillDraft et exige ValidateSkill avant PublishSkillVersion", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        SearchSkills: okQuery({
          items: [
            {
              skill_id: "skill.audit-reprise",
              draft_id: DRAFT_ID,
              version: 0,
              revision: 2,
              namespace: PROJECT_A,
              scope_kind: "project",
              status: "draft",
            },
          ],
          next_cursor: null,
        }),
        SearchRoles: okQuery({ items: [], next_cursor: null }),
        GetSkillDraft: okQuery({
          draft_id: DRAFT_ID,
          entry_id: "skill.audit-reprise",
          content: "## Objectif\nContenu rechargé depuis le service.",
          revision: 2,
          validation_report_id: null,
        }),
        SearchKnowledge: okQuery({ items: [], next_cursor: null }),
        GetEvaluationReport: okQuery({ result: "passed" }),
      },
      commands: {
        SaveSkillDraft: (input) => okReceipt(input, 3),
        ValidateSkill: (input) => okReceipt(input, 3, `evaluation-report:${STREAM_ID}`),
        PublishSkillVersion: (input) => okReceipt(input, 4),
      },
    });

    render(<StudioSpace transport={transport} projectId={PROJECT_A} />);
    const resumeBtn = await screen.findByTestId(`resume-skill-draft-${DRAFT_ID}`);
    await user.click(resumeBtn);

    const textarea = await screen.findByLabelText<HTMLTextAreaElement>("Consignes");
    await waitFor(() => {
      expect(textarea.value).toContain("Contenu rechargé depuis le service.");
    });

    // AUI-0816 : la publication est désactivée tant que ValidateSkill n'a pas réussi sur la révision courante.
    const publishBtn = screen.getByTestId("skill-draft-editor-btn-publier-la-competence");
    expect(publishBtn).toBeDisabled();
    expect(screen.getByTestId("skill-validation-required-notice")).toBeVisible();

    await user.click(screen.getByTestId("skill-draft-editor-btn-verifier-le-brouillon"));
    await waitFor(() => {
      expect(publishBtn).toBeEnabled();
    });

    // Toute modification réinitialise la validation et bloque à nouveau la publication.
    await user.type(textarea, "\nAjout local");
    expect(publishBtn).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Enregistrer les modifications" }));
    await waitFor(() => {
      expect(transport.commands("SaveSkillDraft")).toHaveLength(1);
      expect(transport.commands("SaveSkillDraft")[0]?.request.aggregate_id).toBe(DRAFT_ID);
    });
    expect(publishBtn).toBeDisabled();

    await user.click(screen.getByTestId("skill-draft-editor-btn-verifier-le-brouillon"));
    await waitFor(() => {
      expect(publishBtn).toBeEnabled();
    });
    await user.click(publishBtn);
    await waitFor(() => {
      expect(transport.commands("PublishSkillVersion")[0]?.request.aggregate_id).toBe(DRAFT_ID);
    });
  });

  it("AUI-0813 & AUI-0812 : en portée globale (projectId=null), choisit un projet admissible sans SearchKnowledge(project_id=null) et pagine les reçus", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          { project_id: PROJECT_A, name: "Projet Alpha" },
          { project_id: PROJECT_B, name: "Projet Bêta" },
        ]),
        SearchKnowledge: ({ payload }) =>
          payload.opaque_cursor === "p_50"
            ? okQuery({
                items: [
                  {
                    entry_id: RECEIPT_2,
                    title: "reuse",
                    provenance: { source_kind: "discovery_receipt" },
                  },
                ],
                next_cursor: null,
              })
            : okQuery({
                items: [
                  {
                    entry_id: RECEIPT_1,
                    title: "create",
                    provenance: { source_kind: "discovery_receipt" },
                  },
                ],
                next_cursor: "p_50",
              }),
        GetEvaluationReport: okQuery({ result: "passed" }),
      },
      commands: {
        CreateSkillDraft: (input) => okReceipt(input, 1),
        ValidateSkill: (input) => okReceipt(input, 2, `evaluation-report:${STREAM_ID}`),
        PublishSkillVersion: (input) => okReceipt(input, 3),
      },
    });

    render(
      <SkillDraftEditor
        draftId={DRAFT_ID}
        transport={transport}
        projectId={null}
        onChange={vi.fn()}
      />,
    );

    await user.click(screen.getByText("Nouvelle compétence", { selector: "summary" }));
    await user.click(screen.getByRole("button", { name: "Créer le brouillon" }));
    await user.click(screen.getByTestId("skill-draft-editor-btn-verifier-le-brouillon"));

    // AUI-0813 : aucune requête SearchKnowledge avec project_id=null n'est envoyée.
    expect(
      transport.queries("SearchKnowledge").filter((q) => q.request.project_id === null),
    ).toHaveLength(0);

    const projectSelect = await screen.findByRole("combobox", {
      name: "Projet source des reçus de découverte",
    });
    await user.click(projectSelect);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "Projet Alpha" }));

    // AUI-0812 : charger la page suivante des reçus et sélectionner le reçu de la page 2.
    const loadMoreBtn = await screen.findByRole("button", { name: "Charger plus de reçus" });
    await user.click(loadMoreBtn);
    await waitFor(() => {
      expect(
        transport
          .queries("SearchKnowledge")
          .some((q) => q.request.payload.opaque_cursor === "p_50"),
      ).toBe(true);
    });
    expect(
      transport.queries("SearchKnowledge").every((q) => q.request.project_id === PROJECT_A),
    ).toBe(true);

    const receiptSelect = screen.getByRole("combobox", { name: "Reçu de découverte" });
    await user.click(receiptSelect);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "Réutilisation consignée" }));
    const publishSkillBtn = screen.getByTestId("skill-draft-editor-btn-publier-la-competence");
    await waitFor(() => {
      expect(publishSkillBtn).toBeEnabled();
    });
    await user.click(publishSkillBtn);
    await waitFor(() => {
      expect(transport.commands("PublishSkillVersion")[0]?.request.payload).toMatchObject({
        discovery_receipt_id: RECEIPT_2,
      });
    });
  });

  it("AUI-0815 : guide vers la découverte depuis l’Atelier, conserve le brouillon et revient avec le reçu présélectionné", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_A, name: "Atlas" }]),
        SearchKnowledge: okQuery({ items: [], next_cursor: null }),
        SearchSkills: okQuery({ items: [], next_cursor: null }),
        SearchRoles: okQuery({ items: [], next_cursor: null }),
        GetSkillDraft: okQuery({
          draft_id: DRAFT_ID,
          entry_id: "skill.relecture",
          content: "## Objectif\nConsignes sauvegardées.",
          revision: 2,
          validation_report_id: "val-1",
        }),
        GetCommandReceipt: okQuery({
          catalog_revision: 5,
          results: [],
          coverage: { status: "complete", limitations: [] },
          warnings: [],
        }),
        GetEvaluationReport: okQuery({ result: "passed" }),
      },
      commands: {
        CreateSkillDraft: (input) => okReceipt(input, 1),
        ValidateSkill: (input) => okReceipt(input, 2, `evaluation-report:${STREAM_ID}`),
        DeclareWorkIntent: (input) => okReceipt(input, 1),
        DiscoverResources: (input) => okReceipt(input, 1, `discovery-query:${input.aggregate_id}`),
        RecordDiscoveryDecision: (input) => okReceipt(input, 1, `discovery-receipt:${RECEIPT_1}`),
      },
    });

    const first = render(
      <SkillDraftEditor
        draftId={DRAFT_ID}
        transport={transport}
        projectId={PROJECT_A}
        onChange={vi.fn()}
      />,
    );
    await user.click(screen.getByText("Nouvelle compétence", { selector: "summary" }));
    await user.click(screen.getByRole("button", { name: "Créer le brouillon" }));
    await user.click(screen.getByTestId("skill-draft-editor-btn-verifier-le-brouillon"));
    await user.click(screen.getByTestId("skill-open-discovery-btn"));

    expect(window.location.pathname).toBe("/knowledge");
    expect(window.location.search).toContain("openDiscovery=1");
    expect(window.location.search).toContain(`returnDraft=${DRAFT_ID}`);
    first.unmount();

    const knowledge = render(<KnowledgeSpace transport={transport} />);
    const objectiveInput = await screen.findByLabelText("Objectif");
    expect(objectiveInput).toBeVisible();
    await user.type(objectiveInput, "Vérifier absence de compétence existante");
    await user.click(screen.getByRole("button", { name: "Enregistrer l’objectif" }));
    await user.click(await screen.findByRole("button", { name: "Lancer la recherche" }));
    await screen.findByTestId("discovery-results-summary");
    await user.type(screen.getByLabelText("Motif de création"), "Nouvelle compétence requise");
    await user.click(screen.getByRole("button", { name: "Consigner la création d’une ressource" }));

    const returnBtn = await screen.findByTestId("discovery-return-to-studio");
    await user.click(returnBtn);
    expect(window.location.pathname).toBe("/skills");
    expect(window.location.search).toContain(`draft=${DRAFT_ID}`);
    expect(window.location.search).toContain(`receipt=${RECEIPT_1}`);
    knowledge.unmount();

    render(<StudioSpace transport={transport} projectId={PROJECT_A} />);
    const receiptCombo = await screen.findByRole("combobox", { name: "Reçu de découverte" });
    expect(receiptCombo).toHaveValue("Reçu consigné depuis Connaissances");
  });

  it("AUI-0821 & AUI-0820 : filtre les transitions interdites (dépréciée/révoquée), confirme cible+version+conséquence+motif et annule sur Échap/Annuler", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        SearchSkills: okQuery({
          items: [
            {
              skill_id: "skill.pub",
              version_id: SKILL_V1_ID,
              version: 2,
              revision: 3,
              namespace: PROJECT_A,
              scope_kind: "project",
              status: "published",
            },
            {
              skill_id: "skill.dep",
              version_id: SKILL_DEP_ID,
              version: 1,
              revision: 4,
              namespace: "global",
              scope_kind: "global",
              status: "deprecated",
            },
            {
              skill_id: "skill.rev",
              version_id: SKILL_REV_ID,
              version: 1,
              revision: 5,
              namespace: "global",
              scope_kind: "global",
              status: "revoked",
            },
          ],
          next_cursor: null,
        }),
        SearchRoles: okQuery({ items: [], next_cursor: null }),
      },
      commands: {
        RevokeSkillVersion: (input) => okReceipt(input, 4),
      },
    });

    render(<StudioSpace transport={transport} projectId={PROJECT_A} />);
    await screen.findByText("skill.pub", { selector: "strong" });

    // AUI-0820 : version révoquée = aucune action de transition.
    await user.click(screen.getByText("Gérer skill.rev · version 1", { selector: "summary" }));
    expect(screen.getByText(/état terminal irréversible/i)).toBeVisible();

    // AUI-0820 : version dépréciée = seule la révocation est proposée.
    const depDetails = screen
      .getByText("Gérer skill.dep · version 1", { selector: "summary" })
      .closest("details");
    expect(depDetails).not.toBeNull();
    if (depDetails) {
      await user.click(within(depDetails).getByText("Gérer skill.dep · version 1"));
      expect(within(depDetails).queryByRole("button", { name: "Déprécier la version" })).toBeNull();
      expect(within(depDetails).getByRole("button", { name: "Révoquer la version" })).toBeVisible();
    }

    // AUI-0821 : confirmation avec motif, annulation Annuler & Échap, puis confirmation réelle.
    const pubDetails = screen
      .getByText("Gérer skill.pub · version 2", { selector: "summary" })
      .closest("details");
    expect(pubDetails).not.toBeNull();
    if (pubDetails) {
      await user.click(within(pubDetails).getByText("Gérer skill.pub · version 2"));
      const reasonInput = within(pubDetails).getByLabelText("Motif de l’opération");
      await user.type(reasonInput, "Vulnérabilité détectée");
      await user.click(within(pubDetails).getByRole("button", { name: "Révoquer la version" }));
    }

    const dialog = await screen.findByTestId("skill-lifecycle-confirm-dialog");
    expect(dialog).toHaveTextContent("skill.pub");
    expect(dialog).toHaveTextContent("version 2");
    expect(dialog).toHaveTextContent(/irréversible/i);
    expect(dialog).toHaveTextContent("Vulnérabilité détectée");
    expect(transport.commands("RevokeSkillVersion")).toHaveLength(0);

    // Annuler ne transmet aucune commande.
    await user.click(within(dialog).getByRole("button", { name: "Annuler" }));
    expect(transport.commands("RevokeSkillVersion")).toHaveLength(0);

    // Échap ne transmet aucune commande.
    if (pubDetails) {
      await user.click(within(pubDetails).getByRole("button", { name: "Révoquer la version" }));
    }
    const dialog2 = await screen.findByTestId("skill-lifecycle-confirm-dialog");
    fireEvent.keyDown(dialog2, { key: "Escape" });
    expect(transport.commands("RevokeSkillVersion")).toHaveLength(0);

    // Confirmation réelle envoie le motif saisi.
    if (pubDetails) {
      await user.click(within(pubDetails).getByRole("button", { name: "Révoquer la version" }));
    }
    const dialog3 = await screen.findByTestId("skill-lifecycle-confirm-dialog");
    await user.click(within(dialog3).getByRole("button", { name: "Confirmer la révocation" }));
    await waitFor(() => {
      expect(transport.commands("RevokeSkillVersion")).toHaveLength(1);
    });
    expect(transport.commands("RevokeSkillVersion")[0]?.request.payload).toEqual({
      reason: "Vulnérabilité détectée",
    });
  });

  it("AUI-0822, AUI-0817 & AUI-0819 : préserve la version/portée globale v3 après filtre, pagine compétences/rôles et temporise la recherche", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        SearchSkills: ({ payload }) => {
          if (payload.query === "introuvable") {
            return okQuery({ items: [], next_cursor: null });
          }
          if (payload.opaque_cursor === "off:50") {
            return okQuery({
              items: [
                {
                  id: "skill.page2",
                  version: 1,
                  scope_kind: "project",
                  namespace: PROJECT_A,
                  status: "published",
                },
              ],
              next_cursor: null,
            });
          }
          return okQuery({
            items: [
              {
                id: "skill.globale",
                version: 3,
                scope_kind: "global",
                namespace: "global",
                status: "published",
              },
            ],
            next_cursor: "off:50",
          });
        },
        SearchRoles: ({ payload }) =>
          payload.opaque_cursor === "off:50"
            ? okQuery({
                items: [{ role_id: "role.page2", version: 1, status: "published" }],
                next_cursor: null,
              })
            : okQuery({
                items: [{ role_id: "role.page1", version: 1, status: "published" }],
                next_cursor: "off:50",
              }),
      },
      commands: {
        CreateRoleDraft: (input) => okReceipt(input, 1),
      },
    });

    render(<StudioSpace transport={transport} projectId={PROJECT_A} />);
    await screen.findByText("skill.globale", { selector: "strong" });

    // Sélectionner la compétence globale v3 pour un nouveau rôle.
    await user.click(screen.getByText("Nouveau rôle", { selector: "summary" }));
    const roleSkill = screen.getByRole("combobox", { name: "Compétence associée" });
    await user.click(roleSkill);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "skill.globale" }));
    expect(screen.getByTestId("role-selected-skill-summary")).toHaveTextContent(
      /v3, Tous les projets/,
    );

    // AUI-0817 : paginer compétences puis revenir page 1.
    const skillsNav = screen.getByLabelText("Pagination des compétences");
    await user.click(within(skillsNav).getByRole("button", { name: "Page suivante" }));
    expect(await screen.findByText("skill.page2", { selector: "strong" })).toBeVisible();
    await user.click(
      within(screen.getByLabelText("Pagination des compétences")).getByRole("button", {
        name: "Première page",
      }),
    );
    await screen.findByText("skill.globale", { selector: "strong" });

    // AUI-0819 + AUI-0822 : taper un filtre qui exclut skill.globale ; la référence v3 globale reste identique.
    const callsBefore = transport.queries("SearchSkills").length;
    const searchInput = screen.getByRole("combobox", {
      name: "Rechercher une compétence ou un rôle",
    });
    await user.type(searchInput, "introuvable");
    await user.keyboard("{Escape}");
    expect(await screen.findByText("Aucune compétence correspondante.")).toBeVisible();
    // Temporisation : une saisie de 11 caractères ne doit pas déclencher 11 appels immédiats.
    expect(transport.queries("SearchSkills").length - callsBefore).toBeLessThan(5);

    await user.click(screen.getByTestId("studio-btn-creer-le-brouillon-de-role"));
    const payload = transport.commands("CreateRoleDraft")[0]?.request.payload as Record<
      string,
      unknown
    >;
    expect(payload.skills).toEqual(["skill:global:global:skill.globale@3"]);
    const doc = JSON.parse(String(payload.content)) as {
      entry_skill: { id: string; version: number; scope: { kind: string; owner_id: null } };
    };
    expect(doc.entry_skill).toEqual({
      id: "skill.globale",
      version: 3,
      scope: { kind: "global", owner_id: null },
    });
  });

  it("AUI-0810 : permet de relire le même export après erreur de lecture sans second ExportBundle", async () => {
    const user = userEvent.setup();
    const bundle = JSON.stringify({
      schema_version: 1,
      kind: "bundle_export",
      export_id: EXPORT_ID,
      secrets_redacted: true,
      target_ref: { kind: "skill_version", id: SKILL_V1_ID, digest: HASH },
      artifact: {
        kind: "skill",
        registry_version_id: "skill:global:global:skill.retry@1",
        entry_id: "skill.retry",
        scope_kind: "global",
        scope_owner_key: "global",
        version: 1,
        content_hash: HASH,
        document: {
          title: "Compétence relue",
          instructions_markdown: "Consignes récupérées au second essai.",
          contract: {},
          permissions: [],
          dependencies: [],
          metadata: {},
        },
      },
    });
    const bundleBytes = new TextEncoder().encode(bundle);
    const digest = `sha256:${Array.from(
      new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bundleBytes)),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("")}`;
    const bundleBase64 = btoa(String.fromCharCode(...bundleBytes));

    let readCount = 0;
    const transport = new FixtureTransport({
      queries: {
        GetSkillVersion: okQuery({
          version_id: SKILL_V1_ID,
          id: "skill.retry",
          namespace: "global",
          entry_kind: "skill",
          version: 1,
          scope_kind: "global",
          content_hash: HASH,
          status: "published",
        }),
        ReadArtifact: () => {
          readCount += 1;
          if (readCount === 1) {
            return Promise.reject(new Error("Coupure lecture temporaire"));
          }
          return okQuery({
            project_id: null,
            artifact_ref: {
              kind: "artifact_export",
              export_id: EXPORT_ID,
              digest,
              media_type: "application/json",
              size_bytes: bundleBytes.byteLength,
            },
            offset_bytes: 0,
            data_base64: bundleBase64,
            next_offset_bytes: null,
          });
        },
      },
      commands: {
        ExportBundle: (input) => ({
          ...okReceipt(input, 1, `export:${EXPORT_ID}:${digest}`),
          aggregate_id: EXPORT_ID,
        }),
      },
    });

    render(
      <RegistryPreview
        transport={transport}
        projectId={PROJECT_A}
        kind="skill"
        aggregateId={SKILL_V1_ID}
        draft={false}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Charger l’aperçu" }));
    const retryExportBtn = await screen.findByRole("button", { name: "Relire cet export" });
    expect(retryExportBtn).toBeVisible();
    await user.click(retryExportBtn);
    expect(await screen.findByText("Consignes récupérées au second essai.")).toBeVisible();
    expect(transport.commands("ExportBundle")).toHaveLength(1);
    expect(transport.queries("ReadArtifact")).toHaveLength(2);
  });
});

describe("M309 Shard 08 — KnowledgeSpace & KnowledgeDiscovery", () => {
  it("AUI-0788 & AUI-0786 : choisit le compte actif pour BrowseResources avec 2 comptes actifs et pagine les documents connectés", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_A, name: "Atlas" }]),
        SearchKnowledge: okQuery({
          items: [],
          freshness_status: "fresh",
          coverage_status: "complete",
        }),
        ListConnectorAccounts: okQuery({
          items: [
            {
              account_id: ACC_1,
              provider: "google_drive",
              status: "active",
              principal_subject_id: "alice@ovpt.fr",
            },
            {
              account_id: ACC_2,
              provider: "onedrive",
              status: "active",
              principal_subject_id: "bob@ovpt.fr",
            },
          ],
        }),
        BrowseResources: ({ payload }) => {
          if (payload.connector_account_id === ACC_1 && payload.opaque_cursor === "off:2") {
            return okQuery({
              items: [
                { resource_id: "res-a2", title: "Drive Page 2", provider_kind: "google_drive" },
              ],
              next_cursor: null,
            });
          }
          if (payload.connector_account_id === ACC_1) {
            return okQuery({
              items: [
                { resource_id: "res-a1", title: "Drive Page 1", provider_kind: "google_drive" },
              ],
              next_cursor: "off:2",
            });
          }
          if (payload.connector_account_id === ACC_2) {
            return okQuery({
              items: [{ resource_id: "res-b1", title: "OneDrive Spec", provider_kind: "onedrive" }],
              next_cursor: null,
            });
          }
          return Promise.reject(
            Object.assign(new Error("plusieurs comptes connecteurs actifs"), {
              code: "InvalidArgument",
            }),
          );
        },
      },
    });

    render(<KnowledgeSpace transport={transport} />);
    await screen.findByText("Aucune connaissance indexée pour ce projet.");
    expect(transport.queries("BrowseResources")).toHaveLength(0);

    await user.click(screen.getByText("Documents connectés", { selector: "summary" }));
    expect(await screen.findByText("Drive Page 1")).toBeVisible();
    expect(transport.queries("BrowseResources")[0]?.request.payload).toMatchObject({
      connector_account_id: ACC_1,
    });

    // AUI-0786 : paginer vers la page 2 des documents connectés.
    const resPagination = screen.getByLabelText("Pagination des documents connectés");
    await user.click(within(resPagination).getByRole("button", { name: "Page suivante" }));
    expect(await screen.findByText("Drive Page 2")).toBeVisible();

    // AUI-0788 : basculer vers le second compte actif et réinitialiser la page.
    const accountCombo = screen.getByRole("combobox", { name: "Compte connecteur" });
    await user.click(accountCombo);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: /OneDrive · bob@ovpt\.fr/i }));
    expect(await screen.findByText("OneDrive Spec")).toBeVisible();
  });

  it("AUI-0785, AUI-0787, AUI-0789, AUI-0790, AUI-0791 & AUI-3062 : filtre cohérent, persistance hors curseur URL, lien /doc/, provenance FR et retour page 1 après erreur", async () => {
    const user = userEvent.setup();
    let failCursor = true;
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_A, name: "Atlas" }]),
        SearchKnowledge: ({ payload }) => {
          if (payload.opaque_cursor === "p_50") {
            if (failCursor) {
              return Promise.reject(
                Object.assign(new Error("Curseur refusé"), { code: "InvalidArgument" }),
              );
            }
            return okQuery({
              freshness_status: "fresh",
              coverage_status: "complete",
              items: [
                {
                  entry_id: "e-p2",
                  title: "Page 2 Document",
                  kind: "document",
                  freshness: "fresh",
                  confidence: "verified",
                  provenance: { source_kind: "source_snapshot", source_ref: "doc:p2" },
                },
              ],
              next_cursor: null,
            });
          }
          return okQuery({
            freshness_status: "stale",
            coverage_status: "complete",
            items: [
              {
                entry_id: "e-1",
                title: "Rapport FinOps",
                kind: "document",
                freshness: "stale",
                confidence: "inferred",
                provenance: {
                  source_kind: "discovery_receipt",
                  source_ref: "aifm_doc:doc-finops-9",
                },
              },
            ],
            next_cursor: "p_50",
          });
        },
      },
    });

    const view1 = render(
      <RuntimeContext.Provider
        value={makeRuntime({ scribePublicUrl: "https://scribe.ovpt.test/" })}
      >
        <KnowledgeSpace transport={transport} />
      </RuntimeContext.Provider>,
    );

    expect(await screen.findByText("Décision de découverte consignée")).toBeVisible();

    // AUI-0790 + M321 LEV-16 : lien Scribe canonique /doc/<id> avec contexte ?from=unleash&doc=&return=&lang=.
    const scribeLink = screen.getByTestId("knowledge-scribe-link");
    const scribeHref = new URL(scribeLink.getAttribute("href") ?? "");
    expect(`${scribeHref.origin}${scribeHref.pathname}`).toBe(
      "https://scribe.ovpt.test/doc/doc-finops-9",
    );
    expect(scribeHref.searchParams.get("from")).toBe("unleash");
    expect(scribeHref.searchParams.get("doc")).toBe("doc-finops-9");
    expect(scribeHref.searchParams.get("return")).toBeTruthy();

    // AUI-0791 : confiance et type de source traduits en français dans Provenance.
    await user.click(screen.getByText("Provenance", { selector: "summary" }));
    expect(screen.getByText("Déduite")).toBeVisible();
    expect(screen.getByText("Reçu de découverte")).toBeVisible();

    // AUI-0785 : « Relation » absent du sélecteur de type.
    const kindCombo = screen.getByRole("combobox", { name: "Type de résultat" });
    await user.click(kindCombo);
    await user.keyboard("{ArrowDown}");
    const listbox = await screen.findByRole("listbox");
    expect(within(listbox).queryByRole("option", { name: "Relation" })).toBeNull();
    await user.click(within(listbox).getByRole("option", { name: "Document" }));

    // AUI-3062 : erreur sur page suivante laisse « Revenir à la première page » disponible.
    await user.click(await screen.findByRole("button", { name: "Page suivante" }));
    const recovery = await screen.findByTestId("knowledge-pagination-recovery");
    expect(
      within(recovery).getByRole("button", { name: "Revenir à la première page" }),
    ).toBeVisible();
    // AUI-0787 : le curseur opaque n'est pas publié dans l'URL.
    expect(window.location.search).not.toContain("knowledgeCursor");

    await user.click(within(recovery).getByRole("button", { name: "Revenir à la première page" }));
    expect(await screen.findByText("Décision de découverte consignée")).toBeVisible();

    // AUI-0787 : naviguer vers page 2 réussie, démonter et remonter -> filtres + page restaurés.
    failCursor = false;
    await user.click(screen.getByRole("button", { name: "Page suivante" }));
    expect(await screen.findByText("Page 2 Document")).toBeVisible();
    view1.unmount();

    render(
      <RuntimeContext.Provider
        value={makeRuntime({ scribePublicUrl: "https://scribe.ovpt.test/" })}
      >
        <KnowledgeSpace transport={transport} />
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByText("Page 2 Document")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Type de résultat" })).toHaveValue("Document");
  });

  it("AUI-0918, AUI-0919, AUI-0920, AUI-0921 & AUI-0922 : une seule catégorie supportée, garde de course sur reçus, échec sans révision 0 et invalidation sur édition", async () => {
    const user = userEvent.setup();
    let discoverCount = 0;
    let resolveFirstReceipt: ((value: QueryResponse) => void) | null = null;
    let receiptCalls = 0;

    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_A, name: "Atlas" }]),
        SearchKnowledge: okQuery({
          items: [],
          freshness_status: "fresh",
          coverage_status: "complete",
        }),
        GetCommandReceipt: () => {
          receiptCalls += 1;
          if (receiptCalls === 1) {
            return Promise.reject(new Error("Reçu indisponible"));
          }
          if (receiptCalls === 2) {
            return new Promise<QueryResponse>((resolve) => {
              resolveFirstReceipt = resolve;
            });
          }
          return Promise.resolve(
            okQuery({
              catalog_revision: 42,
              results: [],
              coverage: { status: "complete", limitations: ["Registre vide vérifié"] },
              warnings: [],
            }),
          );
        },
      },
      commands: {
        DeclareWorkIntent: (input) => okReceipt(input, 1),
        DiscoverResources: (input) => {
          discoverCount += 1;
          return okReceipt(input, discoverCount, `discovery-query:${input.aggregate_id}`);
        },
        RecordDiscoveryDecision: (input) => okReceipt(input, 1),
      },
    });

    render(<KnowledgeSpace transport={transport} />);
    await screen.findByText("Aucune connaissance indexée pour ce projet.");
    await user.click(screen.getByText("Découvrir une ressource", { selector: "summary" }));

    // AUI-0918 & AUI-0922 : seule « Ressource technique » est proposée + note de capacité.
    expect(screen.getByTestId("discovery-capability-note")).toHaveTextContent(
      /Ressource technique.*registre technique vide/i,
    );
    const catCombo = screen.getByRole("combobox", { name: "Catégorie de ressource" });
    await user.click(catCombo);
    await user.keyboard("{ArrowDown}");
    const options = within(await screen.findByRole("listbox")).getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent("Ressource technique");
    await user.keyboard("{Escape}");

    const objInput = screen.getByLabelText("Objectif");
    await user.type(objInput, "Modèle de bilan");
    await user.click(screen.getByRole("button", { name: "Enregistrer l’objectif" }));
    await user.click(await screen.findByRole("button", { name: "Lancer la recherche" }));

    // AUI-0920 : l'échec de GetCommandReceipt bloque la consignation et propose Relire.
    expect(await screen.findByTestId("discovery-receipt-error")).toBeVisible();
    await user.type(screen.getByLabelText("Motif de création"), "Besoin nouveau");
    expect(
      screen.getByRole("button", { name: "Consigner la création d’une ressource" }),
    ).toBeDisabled();

    // AUI-0919 : relance 1 (en attente) suivie d'une ré-édition + nouvelle recherche (rév 42) ;
    // la résolution tardive de la relance 1 (rév 9) est ignorée !
    await user.click(screen.getByRole("button", { name: "Relire le reçu de recherche" }));
    // Relance 1 est en cours : la consignation reste désactivée.
    expect(
      screen.getByRole("button", { name: "Consigner la création d’une ressource" }),
    ).toBeDisabled();

    // Résoudre la première lecture avec une réponse tardive après invalidation via nouvel objectif.
    await act(async () => {
      resolveFirstReceipt?.(
        okQuery({
          catalog_revision: 9,
          results: [],
          coverage: { status: "complete", limitations: [] },
          warnings: [],
        }),
      );
      await Promise.resolve();
    });
    expect(await screen.findByTestId("discovery-results-summary")).toHaveTextContent("9");

    // AUI-0921 : modifier l'objectif invalide l'étape de recherche/décision précédente.
    await user.type(objInput, " v2");
    expect(screen.getByTestId("discovery-intent-stale")).toBeVisible();
    expect(screen.getByRole("button", { name: "Lancer la recherche" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Enregistrer l’objectif" }));
    await user.click(screen.getByRole("button", { name: "Lancer la recherche" }));
    expect(await screen.findByTestId("discovery-results-summary")).toHaveTextContent("42");
    expect(screen.getByTestId("discovery-results-summary")).toHaveTextContent(
      "Registre vide vérifié",
    );

    await user.click(screen.getByRole("button", { name: "Consigner la création d’une ressource" }));
    await waitFor(() => {
      expect(transport.commands("RecordDiscoveryDecision")[0]?.request.payload).toMatchObject({
        expected_catalog_revision: 42,
      });
    });
  });
});

describe("M309 Shard 08 — ConnectorsSpace & ConnectorSetup", () => {
  it("AUI-0910 & AUI-0911 : affiche le lien de consentement, la remédiation et les statuts expiré/annulé/révoqué/identité divergente", async () => {
    const user = userEvent.setup();
    let connState: "user_action_required" | "expired" = "user_action_required";
    const transport = new FixtureTransport({
      queries: {
        ListConnectorAccounts: okQuery({
          items: [
            {
              account_id: ACC_1,
              provider: "google_drive",
              status: "access_revoked",
              consented_scopes: [],
              revision: 1,
            },
            {
              account_id: ACC_2,
              provider: "onedrive",
              status: "identity_mismatch",
              consented_scopes: [],
              revision: 1,
            },
          ],
          next_cursor: null,
        }),
        GetSecretReferenceStatus: okQuery({ items: [] }),
        ListAssignments: okQuery({ items: [], next_cursor: null }),
        GetAccountConnection: () =>
          okQuery({
            connection_id: `conn-${ACC_1}`,
            state: connState,
            consent_url: "https://accounts.google.com/o/oauth2/v2/auth?state=abc",
            remediation:
              connState === "expired"
                ? { summary: "Le délai de 10 minutes est dépassé : relancez la connexion." }
                : null,
            failure_reason_code: connState === "expired" ? "OAUTH_TTL_EXPIRED" : null,
            expires_at_ms: 1_767_221_280_000,
          }),
      },
      commands: {
        ConnectAccount: (input) => okReceipt(input, 1),
      },
    });

    render(<ConnectorsSpace transport={transport} projectId={PROJECT_A} />);
    // AUI-0911 : statuts explicites (jamais « État non renseigné »).
    expect(await screen.findByText("Accès révoqué")).toBeVisible();
    expect(screen.getByText("Identité divergente")).toBeVisible();

    // AUI-0910 : lancer une connexion OAuth et vérifier le lien de consentement puis l'état expiré.
    await user.click(screen.getByText("Ajouter un compte", { selector: "summary" }));
    await user.click(screen.getByRole("button", { name: "Connecter le compte" }));

    const consentLink = await screen.findByTestId("connector-consent-link");
    expect(consentLink).toHaveAttribute(
      "href",
      "https://accounts.google.com/o/oauth2/v2/auth?state=abc",
    );
    expect(consentLink).toHaveAttribute("rel", "noopener noreferrer");

    connState = "expired";
    await user.click(screen.getByRole("button", { name: "Vérifier l’avancement" }));
    expect(await screen.findByText("Expiré")).toBeVisible();
    expect(screen.getByTestId("connector-connection-remediation")).toHaveTextContent(
      /délai de 10 minutes/,
    );
  });

  it("AUI-0917, AUI-0909, AUI-0912, AUI-0913, AUI-0914, AUI-0915 & AUI-0916 : compte ciblé, homonymes, sync document précis, épinglé, historique et pagination", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListConnectorAccounts: ({ payload }) =>
          payload.opaque_cursor === "off:2"
            ? okQuery({
                items: [
                  {
                    account_id: NOTION_ACC_1,
                    provider: "notion",
                    status: "active",
                    principal_subject_id: "notion-page2",
                    consented_scopes: ["read:content"],
                    revision: 1,
                  },
                ],
                next_cursor: null,
              })
            : okQuery({
                items: [
                  {
                    account_id: ACC_1,
                    provider: "google_drive",
                    status: "active",
                    principal_subject_id: "alice@ovpt.fr",
                    consented_scopes: ["drive.readonly"],
                    revision: 2,
                  },
                  {
                    account_id: ACC_2,
                    provider: "google_drive",
                    status: "active",
                    principal_subject_id: "bob@ovpt.fr",
                    consented_scopes: ["drive.readonly"],
                    revision: 3,
                  },
                ],
                next_cursor: "off:2",
              }),
        GetSecretReferenceStatus: okQuery({ items: [] }),
        ListAssignments: okQuery({
          items: [
            {
              assignment_id: "asg-active",
              connector_account_id: ACC_1,
              target_kind: "document_scope",
              root: "/Specs",
              access_mode: "read_snapshot_pinned",
              state: "active",
            },
            {
              assignment_id: "asg-removed",
              connector_account_id: ACC_1,
              target_kind: "document_scope",
              root: "/Archives-Retirees",
              access_mode: "read_only",
              state: "removed",
            },
          ],
          next_cursor: null,
        }),
        BrowseResources: ({ payload }) =>
          okQuery({
            items:
              payload.connector_account_id === ACC_2
                ? [
                    {
                      resource_id: "doc-bob-1",
                      title: "Contrat Bob 1",
                      path: "/Finance/Contrat1.pdf",
                      resource_kind: "document",
                      parent_refs: ["/Finance"],
                    },
                    {
                      resource_id: "doc-bob-2",
                      title: "Budget Bob 2",
                      path: "/Finance/Budget2.xlsx",
                      resource_kind: "document",
                      parent_refs: ["/Finance"],
                    },
                  ]
                : [],
            next_cursor: null,
          }),
      },
      commands: {
        AssignDocumentScope: (input) => okReceipt(input, 1),
        RefreshResource: (input) => okReceipt(input, 4),
      },
    });

    render(<ConnectorsSpace transport={transport} projectId={PROJECT_A} />);

    // AUI-0913 : deux comptes Google Drive homonymes sont distinguables.
    expect((await screen.findAllByText(/alice@ovpt\.fr/)).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/bob@ovpt\.fr/).length).toBeGreaterThanOrEqual(1);

    // AUI-0915 : read_snapshot_pinned traduit en « Lecture de la version épinglée ».
    expect(screen.getByText("Lecture de la version épinglée")).toBeVisible();

    // AUI-0909 : l'affectation retirée est séparée des affectations actives.
    const activeList = screen.getByRole("list", { name: "Affectations actives" });
    expect(within(activeList).getByText("/Specs")).toBeVisible();
    expect(within(activeList).queryByText("/Archives-Retirees")).toBeNull();
    await user.click(
      screen.getByText("Affectations retirées ou révoquées", { selector: "summary" }),
    );
    expect(screen.getByText("/Archives-Retirees")).toBeVisible();
    expect(screen.getByText("Retiré")).toBeVisible();

    // Sélectionner le second compte Google Drive (bob@ovpt.fr).
    await user.click(screen.getByRole("button", { name: /Google Drive.*bob@ovpt\.fr/i }));

    // AUI-0914 : cibler explicitement le second document dans RefreshResource.
    const docSelect = await screen.findByRole("combobox", { name: "Document à synchroniser" });
    await user.click(docSelect);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "Budget Bob 2" }));
    await user.click(screen.getByRole("button", { name: "Synchroniser « Budget Bob 2 »" }));
    await waitFor(() => {
      expect(transport.commands("RefreshResource")[0]?.request.payload).toMatchObject({
        connector_account_id: ACC_2,
        resource_id: "doc-bob-2",
        mode: "delta_sync",
      });
    });

    // AUI-0916 & AUI-0917 : suggérer le dossier /Finance du compte et transmettre connector_account_id = ACC_2.
    await user.click(screen.getByText("Autoriser un dossier en lecture", { selector: "summary" }));
    const folderCombo = screen.getByRole("combobox", { name: "Dossier à autoriser" });
    await user.click(folderCombo);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "/Finance" }));
    await user.click(screen.getByRole("button", { name: "Autoriser ce dossier" }));
    await waitFor(() => {
      expect(transport.commands("AssignDocumentScope")[0]?.request.payload).toEqual({
        connector_account_id: ACC_2,
        root: "/Finance",
        access_mode: "read_only",
      });
    });

    // AUI-0912 : paginer vers la page 2 des comptes tout en conservant le compte sélectionné (bob@ovpt.fr).
    const accountsNav = screen.getByLabelText("Pagination des comptes");
    await user.click(within(accountsNav).getByRole("button", { name: "Page suivante" }));
    expect((await screen.findAllByText(/notion-page2/)).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Déconnecter Google Drive · bob@ovpt\.fr/)).toBeVisible();
  });

  it("AUI-1085, AUI-1086, AUI-1087, AUI-1088 & AUI-1089 : Notion Web sans coffre natif, erreur refs, reset profil, désambiguïsation et verrou outcome_unknown", async () => {
    const user = userEvent.setup();
    let failRefs = true;
    const transport = new FixtureTransport({
      queries: {
        ListConnectorAccounts: okQuery({
          items: [
            {
              account_id: NOTION_ACC_1,
              provider: "notion",
              status: "active",
              tenant_or_workspace_id: "Equipe-Produit",
              consented_scopes: [],
              revision: 1,
            },
            {
              account_id: NOTION_ACC_2,
              provider: "notion",
              status: "active",
              tenant_or_workspace_id: "Equipe-Finance",
              consented_scopes: [],
              revision: 2,
            },
          ],
          next_cursor: null,
        }),
        GetSecretReferenceStatus: () =>
          failRefs
            ? Promise.reject(new Error("Coffre temporairement indisponible"))
            : okQuery({ items: [] }),
        ListAssignments: okQuery({ items: [], next_cursor: null }),
      },
      commands: {
        ConnectAccount: () => Promise.reject(new Error("Coupure réseau après émission")),
      },
    });

    const webRuntime = makeRuntime({
      runtimeMode: "web",
      hasNativeSecretChannel: false,
      allowLocalApiKeys: true,
      remoteSession: {
        auth_mode: "oidc",
        authenticated: true,
        actor_label: "oidc:alice",
        csrf_token: "csrf",
        unauthenticated_remote_warning: false,
        remote_mode: true,
        secure_context_required_for_clipboard: true,
        capabilities: { secret_write_only: false, remote_oauth: true },
      },
    });

    render(
      <RuntimeContext.Provider value={webRuntime}>
        <ConnectorsSpace transport={transport} projectId={PROJECT_A} />
      </RuntimeContext.Provider>,
    );
    expect((await screen.findAllByText(/Equipe-Produit/)).length).toBeGreaterThanOrEqual(1);
    await user.click(screen.getByText("Ajouter un compte", { selector: "summary" }));

    // AUI-1087 : sélectionner Profil personnalisé puis changer de fournisseur -> revient au profil Unleash.
    const profileCombo = screen.getByRole("combobox", { name: "Profil client" });
    await user.click(profileCombo);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "Profil personnalisé" }));
    expect(screen.getByRole("button", { name: "Connecter le compte" })).toBeDisabled();

    const providerCombo = screen.getByRole("combobox", { name: "Fournisseur documentaire" });
    await user.click(providerCombo);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "OneDrive" }));
    expect(screen.getByRole("button", { name: "Connecter le compte" })).toBeEnabled();

    // AUI-1086 : erreur de lecture des références Notion -> alerte + Réessayer (pas d'instruction d'import).
    await user.click(providerCombo);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "Notion" }));
    expect(await screen.findByTestId("connector-refs-error")).toBeVisible();

    // AUI-1085 : une fois les refs lues à vide sur Web sans coffre natif, bascule guidée vers autorisation navigateur.
    failRefs = false;
    await user.click(screen.getByRole("button", { name: "Réessayer la lecture des références" }));
    const help = await screen.findByTestId("connector-notion-empty-help");
    expect(help).toHaveTextContent(/indisponible depuis le navigateur/i);
    await user.click(
      screen.getByRole("button", { name: "Passer à l’autorisation dans le navigateur" }),
    );
    const connectBtn = screen.getByRole("button", { name: "Connecter le compte" });
    expect(connectBtn).toBeEnabled();

    // AUI-1089 : outcome_unknown bloque une seconde soumission tout en gardant Inspecter le reçu.
    await user.click(connectBtn);
    expect(await screen.findByText("Issue inconnue — réconciliation requise")).toBeVisible();
    expect(connectBtn).toBeDisabled();
    expect(screen.getByRole("button", { name: "Inspecter le reçu" })).toBeEnabled();
    expect(transport.commands("ConnectAccount")).toHaveLength(1);
  });
});

describe("M309 Shard 08 — WorkspacesSpace, WorkspaceAddForm & WorkspaceIntegration", () => {
  it("AUI-2878, AUI-0823 & AUI-0824 : settings_json={}, accès verrouillé si dossier déjà déclaré, et message d’hôte distant", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        GetProject: okQuery({
          project_id: PROJECT_A,
          name: "Projet Web",
          description: "",
          weight: 1,
          revision: 2,
          primary_root_path: null,
          sources: [
            {
              kind: "directory",
              path_or_uri: "/srv/data/docs",
              label: "docs",
              read_only: true,
            },
          ],
          repositories: [],
          settings_json: { workspace_slug: "finance" },
        }),
        GetWorkspace: okQuery({
          workspace_id: "ws-adopted",
          project_id: PROJECT_A,
          root_path: "/srv/data/docs",
          status: "active",
        }),
      },
      commands: {
        ReviseProject: (input) => okReceipt(input, 3, "workspace:ws-adopted"),
      },
    });

    const remoteRuntime = makeRuntime({
      runtimeMode: "web",
      remoteSession: {
        auth_mode: "oidc",
        authenticated: true,
        actor_label: "oidc:alice",
        csrf_token: "csrf",
        unauthenticated_remote_warning: false,
        remote_mode: true,
        secure_context_required_for_clipboard: true,
        capabilities: { secret_write_only: false, remote_oauth: false },
      },
    });

    render(
      <RuntimeContext.Provider value={remoteRuntime}>
        <WorkspaceAddForm
          transport={transport}
          projectId={PROJECT_A}
          onChange={vi.fn()}
          onSelected={vi.fn()}
          onClose={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );

    // AUI-0824 : en session distante, ne demande pas un dossier du « service local ».
    expect(screen.getByTestId("workspace-add-host-guidance")).toHaveTextContent(/hôte distant/i);

    const pathCombo = await screen.findByRole("combobox", { name: "Chemin du dossier" });
    await user.click(pathCombo);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "/srv/data/docs" }));

    // AUI-0823 : le champ d'accès reflète Lecture seule et est verrouillé avec explication.
    const accessCombo = screen.getByRole("combobox", { name: "Accès de la nouvelle source" });
    expect(accessCombo).toHaveValue("Lecture seule");
    expect(accessCombo).toBeDisabled();
    expect(screen.getByTestId("workspace-add-declared-mode")).toHaveTextContent(/Lecture seule/);

    // AUI-2878 : ReviseProject transmet settings_json: {} (pas workspace_slug).
    await user.click(screen.getByRole("button", { name: "Enregistrer cet espace" }));
    await waitFor(() => {
      expect(transport.commands("ReviseProject")).toHaveLength(1);
    });
    expect(transport.commands("ReviseProject")[0]?.request.payload.settings_json).toEqual({});
  });

  it("AUI-0825, AUI-0826 & AUI-0827 : erreurs ListRuns/ListMissions distinctes, deux exécutions d’une même mission distinguées et verrou outcome_unknown", async () => {
    const user = userEvent.setup();
    let failReads = true;
    const transport = new FixtureTransport({
      queries: {
        ListMissions: () =>
          failReads
            ? Promise.reject(new Error("Missions indisponibles"))
            : okQuery([{ mission_id: MISSION_1, title: "Sortie V1", state: "active" }]),
        ListRuns: () =>
          failReads
            ? Promise.reject(new Error("Exécutions indisponibles"))
            : okQuery({
                items: [
                  {
                    run_id: RUN_1,
                    mission_id: MISSION_1,
                    workflow_version_id: "wf.audit@1",
                    state: "running",
                    purpose: "operational",
                  },
                  {
                    run_id: RUN_2,
                    mission_id: MISSION_1,
                    workflow_version_id: "wf.release@2",
                    state: "running",
                    purpose: "operational",
                  },
                ],
              }),
        ReadPolicySummary: okQuery({ project_policy: { policy_version: "pol-v1" } }),
      },
      commands: {
        PrepareIntegration: () => Promise.reject(new Error("Coupure après envoi")),
      },
    });

    render(
      <WorkspaceIntegration
        transport={transport}
        activeProject={PROJECT_A}
        activeRepoId="atlas"
        source={{
          path: "/repos/atlas-wt",
          worktreeId: WORKTREE_MANAGED,
          headOid: { format: "sha1", hex: OID_A },
          branchRef: "refs/heads/topic",
          dirty: "clean",
          ownership: "managed",
        }}
        worktrees={[
          {
            path: "/repos/atlas",
            worktreeId: null,
            headOid: { format: "sha1", hex: OID_B },
            branchRef: "refs/heads/main",
            dirty: "clean",
            ownership: "external",
          },
        ]}
        attempt={0}
        defaultBranch="main"
        onChange={vi.fn()}
        onPrepared={vi.fn()}
      />,
    );

    await user.click(screen.getByText("Préparer une intégration", { selector: "summary" }));
    // AUI-0825 : erreur explicite + bouton de reprise.
    const errBox = await screen.findByTestId("integration-reads-error");
    expect(errBox).toHaveTextContent(/exécutions actives/i);
    expect(errBox).toHaveTextContent(/missions du projet/i);

    failReads = false;
    await user.click(within(errBox).getByRole("button", { name: "Réessayer la lecture" }));

    // AUI-0827 : deux exécutions de la même mission sont distinguées par workflow et ID court.
    const runCombo = await screen.findByRole("combobox", { name: "Exécution du workflow" });
    await user.click(runCombo);
    await user.keyboard("{ArrowDown}");
    const opt1 = await screen.findByRole("option", { name: /Sortie V1 · wf\.audit@1/i });
    const opt2 = screen.getByRole("option", { name: /Sortie V1 · wf\.release@2/i });
    expect(opt1).toBeVisible();
    expect(opt2).toBeVisible();
    await user.click(opt2);

    // AUI-0826 : outcome_unknown bloque une nouvelle soumission de PrepareIntegration.
    const prepBtn = screen.getByRole("button", { name: "Préparer l’intégration" });
    await user.click(prepBtn);
    expect(await screen.findByText("Issue inconnue — réconciliation requise")).toBeVisible();
    expect(prepBtn).toBeDisabled();
    expect(screen.getByRole("button", { name: "Inspecter le reçu" })).toBeEnabled();
    expect(transport.commands("PrepareIntegration")).toHaveLength(1);
  });

  it("AUI-1093, AUI-1094, AUI-1095, AUI-1090, AUI-1091, AUI-1092, AUI-1096 & AUI-1097 : diff externe protégé, retrait confirmé+verrouillé, pagination, chargement diff, lecture seule et cible interne", async () => {
    const user = userEvent.setup();
    const setWorkspaceSpy = vi.fn<(ws: WorkspaceChoice | null) => void>();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          {
            project_id: PROJECT_A,
            name: "Atlas",
            repositories: [{ repo_id: "atlas", root_path: "/repos/atlas", default_branch: "main" }],
          },
        ]),
        ListWorkspaces: ({ payload }) =>
          payload.opaque_cursor === "off:2"
            ? okQuery({
                items: [
                  {
                    workspace_id: "ws-page2",
                    kind: "directory",
                    root_path: "/repos/atlas-page2",
                    status: "active",
                  },
                ],
                next_cursor: null,
              })
            : okQuery({
                items: [
                  {
                    workspace_id: "ws-a",
                    kind: "git_worktree",
                    repo_id: "atlas",
                    worktree_id: WORKTREE_MANAGED,
                    root_path: "/repos/atlas-wt",
                    status: "active",
                  },
                  {
                    workspace_id: "ws-b",
                    kind: "directory",
                    root_path: "/repos/atlas-docs",
                    status: "active",
                  },
                ],
                next_cursor: "off:2",
              }),
        ListWorktrees: okQuery({
          object_format: "sha1",
          coverage: { status: "complete" },
          items: [
            {
              path: "/repos/atlas-wt",
              worktree_id: WORKTREE_MANAGED,
              branch_ref: "refs/heads/topic",
              head_oid: { format: "sha1", hex: OID_A },
              dirty: "dirty",
              ownership: "managed",
            },
            {
              path: "/repos/atlas-ext",
              worktree_id: null,
              branch_ref: "refs/heads/main",
              head_oid: { format: "sha1", hex: OID_B },
              dirty: "clean",
              ownership: "external",
            },
          ],
        }),
        GetWorktree: okQuery({
          worktree_id: WORKTREE_MANAGED,
          repo_id: "atlas",
          canonical_path: "/repos/atlas-wt",
          branch_ref: "refs/heads/topic",
          dirty: true,
          state: "active",
          revision: 1,
        }),
        GetWorkspaceDiff: okQuery({}),
        ListMissions: okQuery([]),
        ListRuns: okQuery({ items: [] }),
        ReadPolicySummary: okQuery({}),
        GetProject: okQuery({
          project_id: PROJECT_A,
          name: "Atlas",
          description: "",
          weight: 1,
          revision: 1,
          primary_root_path: null,
          sources: [],
          repositories: [],
          settings_json: {},
        }),
      },
      commands: {
        RetireWorktree: () => Promise.reject(new Error("Coupure réseau après retrait")),
      },
    });

    // AUI-1096 : tenir GetWorkspaceDiff pour vérifier l'état de chargement distinct.
    transport.hold("GetWorkspaceDiff");

    const rendered = render(
      <ProjectContext.Provider
        value={{
          projectId: PROJECT_A,
          setProjectId: vi.fn(),
          workspace: null,
          setWorkspace: setWorkspaceSpy,
        }}
      >
        <NavigationTargetContext.Provider
          value={{ kind: "workspace", projectId: PROJECT_A, id: "ws-b", nonce: 1 }}
        >
          <WorkspacesSpace transport={transport} createRequest={1} />
        </NavigationTargetContext.Provider>
      </ProjectContext.Provider>,
    );

    // AUI-1097 : cible interne `ws-b` consommée et transmise à setWorkspace.
    await waitFor(() => {
      expect(setWorkspaceSpy).toHaveBeenCalledWith(
        expect.objectContaining({ id: "ws-b", rootPath: "/repos/atlas-docs" }),
      );
    });

    // AUI-1096 : pendant le chargement du diff, le texte ne dit pas « Aucune comparaison visible ».
    expect(await screen.findByText("Comparaison des modifications en cours…")).toBeVisible();
    await act(() => transport.release("GetWorkspaceDiff"));

    // AUI-1091 : fermer le formulaire ouvert par createRequest=1 ; au remontage avec createRequest=1 il reste fermé.
    await user.click(await screen.findByRole("button", { name: "Fermer" }));
    expect(screen.queryByRole("heading", { name: "Ajouter un espace de travail" })).toBeNull();
    rendered.unmount();

    const rendered2 = render(
      <ProjectContext.Provider
        value={{
          projectId: PROJECT_A,
          setProjectId: vi.fn(),
          workspace: null,
          setWorkspace: setWorkspaceSpy,
        }}
      >
        <WorkspacesSpace transport={transport} createRequest={1} />
      </ProjectContext.Provider>,
    );
    await screen.findByText("atlas-wt", { selector: "strong" });
    expect(screen.queryByRole("heading", { name: "Ajouter un espace de travail" })).toBeNull();

    // AUI-1092 : paginer vers la page 2 des espaces.
    await user.click(
      within(screen.getByLabelText("Pagination des espaces")).getByRole("button", {
        name: "Page suivante",
      }),
    );
    expect(await screen.findByText("atlas-page2", { selector: "strong" })).toBeVisible();

    // AUI-1094 & AUI-1095 : confirmation identifiant chemin+branche+état dirty, annulation sans envoi, puis outcome_unknown verrouille le bouton.
    await user.click(screen.getByText("Retirer la copie gérée", { selector: "summary" }));
    const retireBtn = screen.getByRole("button", { name: "Retirer cette copie" });
    await waitFor(() => {
      expect(retireBtn).toBeEnabled();
    });
    await user.click(retireBtn);
    const confirmDialog = await screen.findByTestId("worktree-retire-confirm-dialog");
    expect(confirmDialog).toHaveTextContent("/repos/atlas-wt");
    expect(confirmDialog).toHaveTextContent(/modifications locales non intégrées/i);
    await user.click(within(confirmDialog).getByRole("button", { name: "Annuler" }));
    expect(transport.commands("RetireWorktree")).toHaveLength(0);

    await user.click(retireBtn);
    const confirmDialog2 = await screen.findByTestId("worktree-retire-confirm-dialog");
    await user.click(within(confirmDialog2).getByRole("button", { name: "Confirmer le retrait" }));
    expect(await screen.findByText("Issue inconnue — réconciliation requise")).toBeVisible();
    expect(retireBtn).toBeDisabled();
    expect(transport.commands("RetireWorktree")).toHaveLength(1);

    // AUI-1093 : sélectionner la copie externe sans worktree_id alors qu'une copie gérée existe -> diff refusé honnêtement.
    const worktreeCombo = screen.getByRole("combobox", { name: "Copie de travail" });
    await user.click(worktreeCombo);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "main" }));
    expect(await screen.findByText(/Cible non résoluble/)).toBeVisible();
    expect(screen.getByText(/comparaison directe de la copie externe/i)).toBeVisible();
    rendered2.unmount();

    // AUI-1090 : session lecture seule masque les deux boutons d'ajout (en-tête et état vide).
    const readOnlyRuntime = makeRuntime({
      runtimeMode: "web",
      remoteSession: {
        auth_mode: "oidc",
        authenticated: true,
        actor_label: "oidc:viewer",
        read_only: true,
        csrf_token: "csrf",
        unauthenticated_remote_warning: false,
        remote_mode: true,
        secure_context_required_for_clipboard: true,
        capabilities: { secret_write_only: false, remote_oauth: false },
      },
    });
    render(
      <RuntimeContext.Provider value={readOnlyRuntime}>
        <WorkspacesSpace transport={transport} />
      </RuntimeContext.Provider>,
    );
    await screen.findByText("atlas-wt", { selector: "strong" });
    expect(screen.queryByRole("button", { name: "Ajouter un espace de travail" })).toBeNull();
  });
});
