// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isSyncedSkillsWriteFailed,
  parseSyncedSkillsCatalog,
  type SyncedSkillsCatalog,
} from "../ipc/enterpriseCatalog";
import { ProjectContext } from "../ipc/projectContext";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { CommandReceipt, GuiCommandInput, QueryResponse } from "../ipc/types";
import type { PersistentWorkspaceStatus, WebAuthStatus } from "../ipc/webBridge";
import { ConnectorsSpace } from "../spaces/ConnectorsSpace";
import { KnowledgeDiscovery } from "../spaces/KnowledgeDiscovery";
import { KnowledgeSpace } from "../spaces/KnowledgeSpace";
import { RegistryPreview } from "../spaces/RegistryPreview";
import {
  SkillDraftEditor,
  saveStudioDraftHandoff,
  translateReceiptSearchQuery,
} from "../spaces/SkillDraftEditor";
import { StudioSpace } from "../spaces/StudioSpace";
import {
  CatalogMeta,
  clearDateFormatterCache,
  dateLabel,
  getSharedDateFormatter,
} from "../spaces/catalogPresentation";
import { FixtureTransport } from "../test/fixtureTransport";

const PROJECT_A = "10000000-0000-4000-8000-000000001001";
const PROJECT_B = "10000000-0000-4000-8000-000000001002";
const DRAFT_A = "20000000-0000-4000-8000-000000002001";
const DRAFT_B = "20000000-0000-4000-8000-000000002002";
const DRAFT_WRONG = "20000000-0000-4000-8000-000000002099";
const ROLE_DRAFT_ID = "20000000-0000-4000-8000-000000002101";
const ROLE_REVOKED_ID = "20000000-0000-4000-8000-000000002102";
const SKILL_V1_ID = "20000000-0000-4000-8000-000000002201";
const SKILL_REVOKED_ID = "20000000-0000-4000-8000-000000002202";
const SKILL_WRONG_ID = "20000000-0000-4000-8000-000000002299";
const RECEIPT_1 = "30000000-0000-4000-8000-000000003001";
const RECEIPT_2 = "30000000-0000-4000-8000-000000003002";
const ACC_1 = "40000000-0000-4000-8000-000000004001";
const ACC_2 = "40000000-0000-4000-8000-000000004002";
const ACC_P2 = "40000000-0000-4000-8000-000000004003";
const ACC_DISC = "40000000-0000-4000-8000-000000004004";
const ACC_MISSING = "40000000-0000-4000-8000-000000004099";
const STREAM_ID = "80000000-0000-4000-8000-000000008001";
const HASH = `sha256:${"b".repeat(64)}`;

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

function makeEnterpriseSession(overrides: Partial<WebAuthStatus> = {}): WebAuthStatus {
  const workspace: PersistentWorkspaceStatus = {
    workspace_id: "00420042-0042-4042-8042-004200420042",
    tenant_id: "22223333-4444-4555-8666-777788889999",
    label: "Atelier Confine QA",
    return_url: "https://hector.qa.k8s.home.arpa/workspaces",
    guardport_mode: "required_fail_closed",
    c14_relay_configured: true,
    model_profile_id: "astra-6.3",
    allow_local_api_keys: false,
    workspace_dir: "/workspace/work",
    storage_limit_mib: 512,
    storage_used_bytes: 128 * 1024 * 1024,
    skills_dir: "/workspace/skills",
    skills_sync_status: {
      count: 2,
      synced_at: "2026-12-26T10:20:00Z",
      aifm_skills_url: "https://aifm.qa.k8s.home.arpa/skills",
    },
  };
  return {
    auth_mode: "persistent_confined_ui",
    authenticated: true,
    actor_label: "aiguard:alice",
    display_name: "Alice Martin",
    csrf_token: "csrf-shard-f",
    unauthenticated_remote_warning: false,
    remote_mode: true,
    secure_context_required_for_clipboard: true,
    capabilities: { secret_write_only: false, remote_oauth: false },
    persistent_workspace: workspace,
    workspace_dir: "/workspace/work",
    storage_limit_mib: 512,
    storage_used_bytes: 128 * 1024 * 1024,
    skills_dir: "/workspace/skills",
    aifm_skills_url: "https://aifm.qa.k8s.home.arpa/skills",
    ai_guard_providers_url: "https://ai-guard.qa.k8s.home.arpa/providers",
    enterprise_policy_locked: true,
    k8s_managed_workspace: true,
    ...overrides,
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

function makeEnterpriseRuntime(
  sessionOverrides: Partial<WebAuthStatus> = {},
  runtimeOverrides: Partial<RuntimeContextValue> = {},
): RuntimeContextValue {
  const session = makeEnterpriseSession(sessionOverrides);
  return makeRuntime({
    runtimeMode: "web",
    remoteSession: session,
    persistentWorkspace: session.persistent_workspace ?? null,
    allowLocalApiKeys: false,
    hasNativeSecretChannel: false,
    hasAifmConfigured: true,
    ...runtimeOverrides,
  });
}

const SAMPLE_SYNCED_CATALOG: SyncedSkillsCatalog = {
  skills: [
    {
      id: "skill.audit-secu",
      name: "Audit Sécurité OVPT",
      description: "Vérifie les politiques AI-Guard.",
      version: "2.1.0",
      triggers: ["audit", "securite"],
      markdown: "# Consignes\n\nToujours vérifier les journaux.",
      source: "aifm_synced",
      updated_at: "2026-12-26T09:45:00Z",
    },
    {
      id: "skill.redaction-synthese",
      name: "Synthèse Exécutive",
      description: "Produit un compte rendu structuré.",
      version: "1.4.0",
      triggers: ["synthese", "rapport"],
      markdown: "## Format\n\nTrois points clés.",
      source: "aifm_synced",
      updated_at: "2026-12-26T08:15:00Z",
    },
  ],
  synced_at: "2026-12-26T10:20:00Z",
  count: 2,
  source: "aifm_live",
  skills_dir: "/workspace/skills",
  aifm_skills_url: "https://aifm.qa.k8s.home.arpa/skills",
  enterprise_managed: true,
};

function installFetchMapMock(
  handlers: ReadonlyMap<
    string,
    (init?: RequestInit) => Promise<Response> | { status?: number; body: unknown }
  >,
) {
  const spy = vi.fn((input: URL | RequestInfo, init?: RequestInit) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const entry = handlers.get(`${method} ${rawUrl}`) ?? handlers.get(rawUrl);
    if (!entry) {
      return Promise.resolve(
        new Response(JSON.stringify({ error: `Unexpected route ${method} ${rawUrl}` }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    const outcome = entry(init);
    if (outcome instanceof Promise) {
      return outcome;
    }
    return Promise.resolve(
      new Response(JSON.stringify(outcome.body), {
        status: outcome.status ?? 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  });
  vi.stubGlobal("fetch", spy);
  return spy;
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
});

describe("M309v2 Shard F — SkillDraftEditor (AUI-3409, AUI-4487, AUI-4488, AUI-4489, AUI-4490)", () => {
  it("AUI-3409 : indique le reçu de découverte requis sans métadonnée existante et facultatif uniquement si un reçu réutilisable est présent", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        SearchKnowledge: okQuery({
          items: [
            {
              entry_id: RECEIPT_1,
              title: "create",
              provenance: { source_kind: "discovery_receipt" },
            },
          ],
          next_cursor: null,
        }),
        GetSkillDraft: okQuery({
          draft_id: DRAFT_B,
          entry_id: "skill.avec-recu",
          content: JSON.stringify({
            title: "skill.avec-recu",
            instructions_markdown: "## Consignes\nTexte avec reçu.",
            contract: {},
            permissions: [],
            dependencies: [],
            metadata: { discovery_receipt_id: RECEIPT_1 },
          }),
          revision: 2,
          validation_report_id: "val-2",
        }),
        GetEvaluationReport: okQuery({ result: "passed" }),
      },
      commands: {
        CreateSkillDraft: (input) => okReceipt(input, 1),
        ValidateSkill: (input) => okReceipt(input, 2, `evaluation-report:${STREAM_ID}`),
        PublishSkillVersion: (input) => okReceipt(input, 3),
      },
    });

    // Cas 1 : nouveau brouillon Markdown sans reçu dans les métadonnées -> reçu requis (jamais présenté comme optionnel).
    const first = render(
      <SkillDraftEditor
        draftId={DRAFT_A}
        transport={transport}
        projectId={PROJECT_A}
        onChange={vi.fn()}
      />,
    );
    await user.click(screen.getByText("Nouvelle compétence", { selector: "summary" }));
    await user.click(screen.getByRole("button", { name: "Créer le brouillon" }));
    await user.click(screen.getByTestId("skill-draft-editor-btn-verifier-le-brouillon"));

    const receiptInput = screen.getByRole("combobox", { name: "Reçu de découverte" });
    expect(receiptInput).toHaveAttribute(
      "placeholder",
      expect.stringMatching(/Requis avant publication/i),
    );
    expect(receiptInput.getAttribute("placeholder")).not.toMatch(/Optionnel/i);
    expect(screen.getByTestId("skill-discovery-requirement-notice")).toHaveTextContent(
      /Reçu de découverte requis par le service avant publication/i,
    );
    expect(screen.getByTestId("skill-open-discovery-btn")).toHaveClass("control-button-primary");

    // Sélection explicite d'un reçu -> prêt à publier avec discovery_receipt_id transmis.
    await user.click(receiptInput);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "Création consignée" }));
    await waitFor(() => {
      expect(screen.getByTestId("skill-discovery-requirement-notice")).toHaveTextContent(
        /Reçu de découverte sélectionné et brouillon vérifié/i,
      );
    });
    const publishSkillBtn = screen.getByTestId("skill-draft-editor-btn-publier-la-competence");
    await waitFor(() => {
      expect(publishSkillBtn).toBeEnabled();
    });
    await user.click(publishSkillBtn);
    await waitFor(() => {
      expect(transport.commands("PublishSkillVersion")[0]?.request.payload).toMatchObject({
        discovery_receipt_id: RECEIPT_1,
      });
    });
    first.unmount();

    // Cas 2 : brouillon contenant déjà un reçu valide dans metadata -> sélection présentée comme facultative.
    render(
      <SkillDraftEditor
        draftId={DRAFT_B}
        transport={transport}
        projectId={PROJECT_A}
        resumedDraft={{
          id: DRAFT_B,
          skillId: "skill.avec-recu",
          revision: 2,
          status: "validated",
          nonce: 1,
        }}
        onChange={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("skill-discovery-requirement-notice")).toHaveTextContent(
        /reçu de découverte réutilisable est déjà présent.*facultative/i,
      );
    });
    expect(screen.getByRole("combobox", { name: "Reçu de découverte" })).toHaveAttribute(
      "placeholder",
      expect.stringMatching(/Optionnel/i),
    );
  });

  it("AUI-4487 : bloque SaveSkillDraft sur un brouillon repris pendant le chargement, une erreur ou un identifiant discordant avec relance ciblée", async () => {
    const user = userEvent.setup();
    let readStep = 0;
    const transport = new FixtureTransport({
      queries: {
        SearchKnowledge: okQuery({ items: [], next_cursor: null }),
        GetSkillDraft: () => {
          readStep += 1;
          if (readStep === 1) {
            return Promise.reject(new Error("Lecture temporairement en échec"));
          }
          if (readStep === 2) {
            return Promise.resolve(
              okQuery({
                draft_id: DRAFT_WRONG,
                entry_id: "skill.autre",
                content: "Contenu d'un autre brouillon",
                revision: 4,
              }),
            );
          }
          return Promise.resolve(
            okQuery({
              draft_id: DRAFT_A,
              entry_id: "skill.cible",
              content: "## Consignes réelles du service",
              revision: 2,
              validation_report_id: null,
            }),
          );
        },
      },
      commands: {
        SaveSkillDraft: (input) => okReceipt(input, 3),
      },
    });
    transport.hold("GetSkillDraft");

    render(
      <SkillDraftEditor
        draftId={DRAFT_A}
        transport={transport}
        projectId={PROJECT_A}
        resumedDraft={{
          id: DRAFT_A,
          skillId: "skill.cible",
          revision: 2,
          status: "draft",
          nonce: 1,
        }}
        onChange={vi.fn()}
      />,
    );

    // Pendant le chargement initial : pas de texte d'exemple et enregistrement bloqué.
    const textarea = screen.getByLabelText<HTMLTextAreaElement>("Consignes");
    expect(textarea.value).not.toContain("Relire le document");
    expect(screen.getByTestId("skill-draft-read-loading")).toBeVisible();
    const saveBtn = screen.getByRole("button", { name: "Enregistrer les modifications" });
    expect(saveBtn).toBeDisabled();

    // Relâcher -> échec de lecture : enregistrement toujours bloqué + relance ciblée disponible.
    await act(() => transport.release("GetSkillDraft"));
    expect(await screen.findByTestId("skill-draft-read-error")).toBeVisible();
    expect(saveBtn).toBeDisabled();
    expect(transport.commands("SaveSkillDraft")).toHaveLength(0);

    // Relance 1 -> réponse avec mauvais draft_id : bloquée et signalée sans écrasement.
    await user.click(screen.getByTestId("skill-draft-retry-read"));
    expect(await screen.findByTestId("skill-draft-read-mismatch")).toBeVisible();
    expect(saveBtn).toBeDisabled();
    expect(textarea.value).not.toContain("Contenu d'un autre brouillon");

    // Relance 2 -> réponse concordante : consignes chargées et enregistrement débloqué.
    await user.click(screen.getByTestId("skill-draft-retry-read"));
    await waitFor(() => {
      expect(textarea.value).toBe("## Consignes réelles du service");
    });
    expect(saveBtn).toBeEnabled();
  });

  it("AUI-4488, AUI-4489 & AUI-4490 : préserve les modifications locales au retour de découverte, conserve le titre modifié et traduit la recherche FR des reçus", async () => {
    const user = userEvent.setup();
    expect(translateReceiptSearchQuery("Création consignée")).toBe("create");
    expect(translateReceiptSearchQuery("Réutilisation consignée")).toBe("reuse");
    expect(translateReceiptSearchQuery("Décision de découverte")).toBe("");
    expect(translateReceiptSearchQuery(RECEIPT_1)).toBe(RECEIPT_1);

    // AUI-4488 : déposer un handoff localement modifié avant retour depuis Connaissances.
    saveStudioDraftHandoff({
      draftId: DRAFT_A,
      projectId: PROJECT_A,
      name: "skill.reprise",
      content: "## Consignes locales non enregistrées",
      revision: 2,
      validatedRevision: null,
      savedName: "skill.reprise",
      savedContent: "## Anciennes consignes serveur",
      hasUnsavedChanges: true,
      registryEntryId: "skill.reprise",
    });

    let storedContent = "## Anciennes consignes serveur";
    const transport = new FixtureTransport({
      queries: {
        GetSkillDraft: () =>
          okQuery({
            draft_id: DRAFT_A,
            entry_id: "skill.reprise",
            content: storedContent,
            revision: 2,
            validation_report_id: null,
          }),
        SearchKnowledge: ({ payload }) => {
          const q = typeof payload.query === "string" ? payload.query : "";
          const items =
            q === "" || q === "create"
              ? [
                  {
                    entry_id: RECEIPT_1,
                    title: "create",
                    provenance: { source_kind: "discovery_receipt" },
                  },
                ]
              : [];
          return okQuery({ items, next_cursor: null });
        },
      },
      commands: {
        SaveSkillDraft: (input) => {
          if (typeof input.payload.content === "string") {
            storedContent = input.payload.content;
          }
          return okReceipt(input, 3);
        },
      },
    });

    const first = render(
      <SkillDraftEditor
        draftId={DRAFT_A}
        transport={transport}
        projectId={PROJECT_A}
        resumedDraft={{
          id: DRAFT_A,
          skillId: "skill.reprise",
          revision: 2,
          status: "draft",
          nonce: 1,
        }}
        initialReceiptId={RECEIPT_2}
        onChange={vi.fn()}
      />,
    );

    const textarea = await screen.findByLabelText<HTMLTextAreaElement>("Consignes");
    expect(await screen.findByTestId("skill-draft-handoff-restored")).toBeVisible();
    expect(textarea.value).toBe("## Consignes locales non enregistrées");

    // AUI-4490 : taper le libellé français « Création consignée » interroge le service avec « create » et garde l'option visible.
    const receiptCombo = screen.getByRole("combobox", { name: "Reçu de découverte" });
    await user.clear(receiptCombo);
    await user.type(receiptCombo, "Création consignée");
    await waitFor(() => {
      expect(
        transport
          .queries("SearchKnowledge")
          .some((call) => call.request.payload.query === "create"),
      ).toBe(true);
    });
    if (!screen.queryByRole("listbox")) {
      await user.keyboard("{ArrowDown}");
    }
    expect(await screen.findByRole("option", { name: "Création consignée" })).toBeVisible();
    await user.keyboard("{Escape}");

    // AUI-4489 : renommer le titre du brouillon, enregistrer, puis rouvrir -> le nouveau titre est conservé tout en affichant l'identifiant fixe du registre.
    const nameCombo = screen.getByRole("combobox", { name: "Nom de la compétence" });
    await user.clear(nameCombo);
    await user.type(nameCombo, "skill.nouveau-titre");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Enregistrer les modifications" }));
    await waitFor(() => {
      expect(transport.commands("SaveSkillDraft")).toHaveLength(1);
    });
    first.unmount();

    render(
      <SkillDraftEditor
        draftId={DRAFT_A}
        transport={transport}
        projectId={PROJECT_A}
        resumedDraft={{
          id: DRAFT_A,
          skillId: "skill.reprise",
          revision: 3,
          status: "draft",
          nonce: 2,
        }}
        onChange={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: "Nom de la compétence" })).toHaveValue(
        "skill.nouveau-titre",
      );
    });
    expect(screen.getByTestId("skill-registry-entry-id")).toHaveTextContent("skill.reprise");
  });
});

describe("M309v2 Shard F — StudioSpace AIFM & Atelier local", () => {
  it("AUI-3517 & AUI-3401 : affiche un avertissement explicite sur pvc_write_failed en conservant la dernière copie confirmée et vérifie les routes skills/synced et skills/sync", async () => {
    const user = userEvent.setup();
    const parsedFailed = parseSyncedSkillsCatalog({
      ...SAMPLE_SYNCED_CATALOG,
      source: "pvc_write_failed",
      warning: "Écriture PVC refusée (disque plein).",
    });
    expect(isSyncedSkillsWriteFailed(parsedFailed)).toBe(true);
    expect(parsedFailed.persisted).toBe(false);

    const fetchSpy = installFetchMapMock(
      new Map([
        ["GET /api/v1/skills/synced", () => ({ body: SAMPLE_SYNCED_CATALOG })],
        [
          "POST /api/v1/skills/sync",
          () => ({
            body: {
              ...SAMPLE_SYNCED_CATALOG,
              source: "pvc_write_failed",
              warning: "Écriture PVC refusée : dernière copie confirmée conservée.",
            },
          }),
        ],
      ]),
    );
    const transport = new FixtureTransport({ queries: {} });

    const mounted = render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime()}>
        <StudioSpace transport={transport} />
      </RuntimeContext.Provider>,
    );

    expect(await screen.findByText("Audit Sécurité OVPT")).toBeVisible();
    expect(screen.getByTestId("aifm-skills-sync-badge")).toHaveClass("badge-success");

    await user.click(screen.getByTestId("aifm-skills-refresh"));
    const warning = await screen.findByTestId("aifm-skills-write-failed-warning");
    expect(warning).toHaveTextContent(/dernière copie confirmée conservée/i);
    expect(warning).toHaveTextContent("/workspace/skills");
    const badge = screen.getByTestId("aifm-skills-sync-badge");
    expect(badge).not.toHaveClass("badge-success");
    expect(badge).toHaveClass("badge-attention");
    expect(badge).toHaveTextContent(/Échec d’enregistrement PVC/i);
    expect(screen.getByText("Audit Sécurité OVPT")).toBeVisible();
    mounted.unmount();

    // AUI-3401 : en lecture seule, Actualiser utilise GET /api/v1/skills/synced (jamais POST).
    fetchSpy.mockClear();
    render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime({ read_only: true })}>
        <StudioSpace transport={transport} />
      </RuntimeContext.Provider>,
    );
    await screen.findByText("Audit Sécurité OVPT");
    await user.click(screen.getByTestId("aifm-skills-refresh"));
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
    expect(
      fetchSpy.mock.calls.every((call) => (call[1]?.method ?? "GET").toUpperCase() === "GET"),
    ).toBe(true);
  });

  it("AUI-3412, AUI-3413 & AUI-3521 : distingue échec de lecture et catalogue vide, termine le chargement sur actualisation concurrente en erreur et résout le mode avant l’éditeur local", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        SearchSkills: okQuery({ items: [], next_cursor: null }),
        SearchRoles: okQuery({ items: [], next_cursor: null }),
      },
    });

    // AUI-3412 & AUI-3413 : première lecture en attente, actualisation manuelle rejetée -> jamais bloqué en chargement ni faux succès / faux vide.
    let resolveInitial: ((res: Response) => void) | null = null;
    installFetchMapMock(
      new Map<string, () => Promise<Response> | { status?: number; body: unknown }>([
        [
          "GET /api/v1/skills/synced",
          () =>
            new Promise<Response>((resolveFn) => {
              resolveInitial = resolveFn;
            }),
        ],
        [
          "POST /api/v1/skills/sync",
          () => Promise.reject(new Error("Service compétences indisponible")),
        ],
      ]),
    );

    const view1 = render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime()}>
        <StudioSpace transport={transport} />
      </RuntimeContext.Provider>,
    );
    expect(screen.getByText("Chargement des compétences synchronisées…")).toBeVisible();
    await user.click(screen.getByTestId("aifm-skills-refresh"));

    await waitFor(() => {
      expect(screen.getByTestId("aifm-skills-read-error")).toBeVisible();
    });
    expect(screen.queryByText("Chargement des compétences synchronisées…")).toBeNull();
    expect(screen.queryByTestId("aifm-skills-empty")).toBeNull();
    expect(screen.getByTestId("aifm-skills-sync-badge")).toHaveClass("badge-danger");
    expect(screen.getByTestId("aifm-skills-sync-badge")).toHaveTextContent("Lecture impossible");

    // Résolution tardive de la première lecture ignorée proprement.
    await act(async () => {
      resolveInitial?.(
        new Response(JSON.stringify(SAMPLE_SYNCED_CATALOG), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await Promise.resolve();
    });
    expect(screen.getByTestId("aifm-skills-read-error")).toBeVisible();
    view1.unmount();

    // AUI-3521 : en session Web sans verrou initial mais avec catalogue AIFM géré confirmé tardivement,
    // l'éditeur local n'est jamais monté avant la résolution du mode.
    let resolveProbe: ((res: Response) => void) | null = null;
    installFetchMapMock(
      new Map<string, () => Promise<Response> | { status?: number; body: unknown }>([
        [
          "GET /api/v1/skills/synced",
          () =>
            new Promise<Response>((resolveFn) => {
              resolveProbe = resolveFn;
            }),
        ],
      ]),
    );
    const plainWebRuntime = makeRuntime({
      runtimeMode: "web",
      remoteSession: null,
      persistentWorkspace: null,
      hasAifmConfigured: false,
    });
    render(
      <RuntimeContext.Provider value={plainWebRuntime}>
        <StudioSpace transport={transport} projectId={PROJECT_A} />
      </RuntimeContext.Provider>,
    );
    expect(screen.getByTestId("studio-mode-resolving")).toBeVisible();
    expect(screen.queryByText("Nouvelle compétence")).toBeNull();

    await act(async () => {
      resolveProbe?.(
        new Response(JSON.stringify(SAMPLE_SYNCED_CATALOG), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await Promise.resolve();
    });
    expect(await screen.findByTestId("aifm-skills-view")).toBeVisible();
  });

  it("AUI-3414, AUI-3415, AUI-3416 & AUI-3417 : conserve skillSearch à l’ouverture/retour, signale une cible absente/masquée, associe le nom aux actions et verrouille le chat en lecture seule", async () => {
    const user = userEvent.setup();
    installFetchMapMock(
      new Map([["GET /api/v1/skills/synced", () => ({ body: SAMPLE_SYNCED_CATALOG })]]),
    );
    const transport = new FixtureTransport({
      queries: {},
      markdown: {
        blocks: [{ kind: "paragraph", children: [{ kind: "text", text: "Consigne OK" }] }],
        total_nodes: 2,
        blocked_raw_html_count: 0,
        blocked_url_count: 0,
        truncated: false,
      },
    });

    // AUI-3415 : cible inexistante dans l'URL -> alerte explicite + retour au catalogue.
    window.history.replaceState(null, "", "/skills/skill.obsolete");
    const first = render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime()}>
        <StudioSpace transport={transport} />
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByTestId("aifm-skill-missing-notice")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Revenir au catalogue" }));
    expect(screen.queryByTestId("aifm-skill-missing-notice")).toBeNull();

    // AUI-3416 : chaque bouton de carte est associé par aria-describedby au nom de sa compétence.
    const useBtns = screen.getAllByRole("button", { name: "Utiliser dans le chat" });
    const previewBtns = screen.getAllByRole("button", { name: "Voir les consignes" });
    expect(useBtns[0]).toHaveAccessibleDescription("Audit Sécurité OVPT");
    expect(useBtns[1]).toHaveAccessibleDescription("Synthèse Exécutive");
    expect(previewBtns[0]).toHaveAccessibleDescription("Audit Sécurité OVPT");
    expect(previewBtns[1]).toHaveAccessibleDescription("Synthèse Exécutive");

    // AUI-3414 : recherche conservée lors de l'ouverture/repli des consignes et relue au retour popstate.
    const searchInput = screen.getByLabelText("Rechercher une compétence");
    await user.type(searchInput, "audit");
    await user.click(screen.getByRole("button", { name: "Voir les consignes" }));
    expect(window.location.pathname).toBe("/skills/skill.audit-secu");
    expect(window.location.search).toContain("skillSearch=audit");

    // AUI-3415 (variante masquée par le filtre) : filtrer sur un autre terme affiche l'avis de masquage.
    await user.clear(searchInput);
    await user.type(searchInput, "synthese");
    expect(await screen.findByTestId("aifm-skill-filtered-out-notice")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Effacer le filtre" }));
    expect(screen.queryByTestId("aifm-skill-filtered-out-notice")).toBeNull();

    // Popstate sans skillSearch restaure la recherche vide.
    await act(async () => {
      window.history.pushState(null, "", "/skills?skillSearch=audit");
      window.dispatchEvent(new PopStateEvent("popstate"));
      await Promise.resolve();
    });
    expect(searchInput).toHaveValue("audit");
    first.unmount();

    // AUI-3417 : en session lecture seule, Utiliser dans le chat est désactivé avec explication préalable.
    window.history.replaceState(null, "", "/skills");
    const onUseInChat = vi.fn();
    render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime({ read_only: true })}>
        <StudioSpace transport={transport} onUseInChat={onUseInChat} />
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByTestId("aifm-skills-readonly-note")).toBeVisible();
    const roUseBtn = await screen.findByTestId("aifm-skill-use-chat-skill.audit-secu");
    expect(roUseBtn).toBeDisabled();
    expect(onUseInChat).not.toHaveBeenCalled();
  });

  it("AUI-3518, AUI-3519 & AUI-3520 : sépare date de contenu et date de contrôle, conserve l’état hors ligne à la réouverture et signale un catalogue partiel au-delà de la limite", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({ queries: {} });

    // AUI-3518 & AUI-3520 : contenu mis à jour hier, vérifié aujourd'hui, et catalogue partiel 2/300.
    let syncMode: "live_checked" | "offline" | "pvc_reopen" | "live_recovered" = "live_checked";
    installFetchMapMock(
      new Map<string, () => Promise<Response> | { status?: number; body: unknown }>([
        [
          "GET /api/v1/skills/synced",
          () => {
            if (syncMode === "pvc_reopen") {
              return {
                body: {
                  ...SAMPLE_SYNCED_CATALOG,
                  source: "pvc_cache",
                  content_updated_at: "2026-12-25T08:00:00Z",
                  synced_at: "2026-12-25T08:00:00Z",
                },
              };
            }
            return {
              body: {
                ...SAMPLE_SYNCED_CATALOG,
                source: "aifm_live",
                content_updated_at: "2026-12-25T08:00:00Z",
                checked_at: "2026-12-27T11:30:00Z",
                total_count: 300,
                truncated: true,
              },
            };
          },
        ],
        [
          "POST /api/v1/skills/sync",
          () => {
            if (syncMode === "offline") {
              return {
                body: {
                  ...SAMPLE_SYNCED_CATALOG,
                  source: "pvc_cache_offline_fallback",
                  synced_at: "2026-12-25T08:00:00Z",
                },
              };
            }
            return {
              body: {
                ...SAMPLE_SYNCED_CATALOG,
                source: "aifm_live",
                synced_at: "2026-12-27T12:00:00Z",
              },
            };
          },
        ],
      ]),
    );

    const view1 = render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime()}>
        <StudioSpace transport={transport} />
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByTestId("aifm-skills-check-timestamp")).toHaveTextContent(
      /Contenu mis à jour le .*dernier contrôle le/i,
    );
    expect(screen.getByTestId("aifm-skills-truncated-notice")).toHaveTextContent(
      /Catalogue partiel : 2 compétences chargées sur 300/i,
    );

    // Recherche sans correspondance sur catalogue partiel -> précise la portée partielle.
    await user.type(screen.getByLabelText("Rechercher une compétence"), "introuvable257");
    expect(await screen.findByTestId("aifm-skills-search-empty")).toHaveTextContent(
      /catalogue partiel sur 300/i,
    );

    // AUI-3519 : échec hors ligne, puis démontage/réouverture sur pvc_cache -> reste hors-ligne (jamais badge-success).
    syncMode = "offline";
    await user.click(screen.getByTestId("aifm-skills-refresh"));
    await waitFor(() => {
      expect(screen.getByTestId("aifm-skills-sync-badge")).toHaveClass("badge-attention");
    });
    view1.unmount();

    syncMode = "pvc_reopen";
    render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime()}>
        <StudioSpace transport={transport} />
      </RuntimeContext.Provider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("aifm-skills-sync-badge")).toHaveTextContent(
        /Cache PVC hors-ligne/i,
      );
    });
    expect(screen.getByTestId("aifm-skills-sync-badge")).not.toHaveClass("badge-success");

    // Nouvelle synchronisation réussie -> retrouve badge-success.
    syncMode = "live_recovered";
    await user.click(screen.getByTestId("aifm-skills-refresh"));
    await waitFor(() => {
      expect(screen.getByTestId("aifm-skills-sync-badge")).toHaveClass("badge-success");
    });
  });

  it("AUI-3847, AUI-4491, AUI-4492, AUI-4493 & AUI-4890 : validation/publication guidée d’un rôle, confirmation avant abandon d’édition, filtrage des versions publiées et popstate sans brouillon", async () => {
    const user = userEvent.setup();
    let pubSkillStatus: "published" | "deprecated" = "published";
    const transport = new FixtureTransport({
      queries: {
        SearchSkills: () =>
          okQuery({
            items: [
              {
                skill_id: "skill.brouillon",
                draft_id: DRAFT_A,
                version: 0,
                revision: 1,
                namespace: PROJECT_A,
                scope_kind: "project",
                status: "draft",
              },
              {
                skill_id: "skill.publiee",
                version_id: SKILL_V1_ID,
                version: 2,
                revision: 2,
                namespace: PROJECT_A,
                scope_kind: "project",
                status: pubSkillStatus,
              },
            ],
            next_cursor: null,
          }),
        SearchRoles: okQuery({
          items: [
            {
              role_id: "role.nouveau",
              draft_id: ROLE_DRAFT_ID,
              version: 0,
              revision: 1,
              namespace: PROJECT_A,
              scope_kind: "project",
              status: "draft",
            },
          ],
          next_cursor: null,
        }),
        GetSkillDraft: okQuery({
          draft_id: DRAFT_A,
          entry_id: "skill.brouillon",
          content: "Consignes initiales",
          revision: 1,
          validation_report_id: null,
        }),
        SearchKnowledge: okQuery({
          items: [
            {
              entry_id: RECEIPT_1,
              title: "create",
              provenance: { source_kind: "discovery_receipt" },
            },
          ],
          next_cursor: null,
        }),
        GetEvaluationReport: okQuery({ result: "passed" }),
      },
      commands: {
        ValidateRole: (input) => okReceipt(input, 2, `evaluation-report:${STREAM_ID}`),
        PublishRoleVersion: (input) => okReceipt(input, 3),
        CreateRoleDraft: (input) => okReceipt(input, 1),
      },
    });

    window.history.replaceState(null, "", `/skills?draft=${DRAFT_A}&receipt=${RECEIPT_1}`);
    render(<StudioSpace transport={transport} projectId={PROJECT_A} />);
    await screen.findByText("role.nouveau", { selector: "strong" });

    // AUI-3847 : parcours guidé ValidateRole -> PublishRoleVersion depuis la carte de rôle.
    await user.click(screen.getByText("Valider et publier role.nouveau", { selector: "summary" }));
    const publishRoleBtn = screen.getByTestId(`publish-role-draft-${ROLE_DRAFT_ID}`);
    expect(publishRoleBtn).toBeDisabled();
    await user.click(screen.getByTestId(`validate-role-draft-${ROLE_DRAFT_ID}`));
    await waitFor(() => {
      expect(transport.commands("ValidateRole")[0]?.request.aggregate_id).toBe(ROLE_DRAFT_ID);
      expect(publishRoleBtn).toBeEnabled();
    });
    const roleReceiptCombo = screen.getByRole("combobox", {
      name: "Reçu de découverte pour role.nouveau",
    });
    await user.click(roleReceiptCombo);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "Création consignée" }));
    await user.click(publishRoleBtn);
    await waitFor(() => {
      expect(transport.commands("PublishRoleVersion")[0]?.request).toMatchObject({
        aggregate_id: ROLE_DRAFT_ID,
        payload: { discovery_receipt_id: RECEIPT_1 },
      });
    });

    // AUI-4492 & AUI-4890 : sans sélection le bouton est désactivé (aucun skill.default), les brouillons v0 sont exclus,
    // et une compétence devenue dépréciée bloque la création.
    await user.click(screen.getByText("Nouveau rôle", { selector: "summary" }));
    const createRoleBtn = screen.getByTestId("studio-btn-creer-le-brouillon-de-role");
    expect(createRoleBtn).toBeDisabled();
    expect(screen.getByTestId("role-skill-required-notice")).toBeVisible();

    const assocSkillCombo = screen.getByRole("combobox", { name: "Compétence associée" });
    await user.click(assocSkillCombo);
    await user.keyboard("{ArrowDown}");
    const listbox = await screen.findByRole("listbox");
    expect(within(listbox).queryByRole("option", { name: "skill.brouillon" })).toBeNull();
    await user.click(within(listbox).getByRole("option", { name: "skill.publiee" }));
    expect(createRoleBtn).toBeEnabled();

    pubSkillStatus = "deprecated";
    await user.click(screen.getByTestId("studio-btn-actualiser-le-registre"));
    expect(await screen.findByTestId("role-skill-ineligible-notice")).toBeVisible();
    expect(createRoleBtn).toBeDisabled();

    // AUI-4491 : modification locale du brouillon -> reprendre demande confirmation avant d'écraser.
    const textarea = await screen.findByLabelText<HTMLTextAreaElement>("Consignes");
    await waitFor(() => {
      expect(textarea.value).toBe("Consignes initiales");
    });
    await user.type(textarea, " modifiées");
    await user.click(screen.getByTestId(`resume-skill-draft-${DRAFT_A}`));
    const confirmDialog = await screen.findByTestId("draft-switch-confirm-dialog");
    await user.click(
      within(confirmDialog).getByRole("button", { name: "Conserver le brouillon en cours" }),
    );
    expect(textarea.value).toBe("Consignes initiales modifiées");

    // AUI-4493 : retour popstate vers /skills sans ?draft= ni ?receipt= propose confirmation et nettoie les cibles.
    await act(async () => {
      window.history.pushState(null, "", "/skills");
      window.dispatchEvent(new PopStateEvent("popstate"));
      await Promise.resolve();
    });
    const popDialog = await screen.findByTestId("draft-switch-confirm-dialog");
    await user.click(within(popDialog).getByRole("button", { name: "Abandonner et continuer" }));
    await waitFor(() => {
      expect(screen.getByText("Nouvelle compétence", { selector: "summary" })).toBeVisible();
    });
  });

  it("AUI-4857, AUI-4855, AUI-4246 & AUI-4858 : distingue recherche vide des rôles, nomme la portée consultée, unifie les tons de statut et équilibre les colonnes du Studio", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_A, name: "Atlas" }]),
        SearchSkills: ({ payload }) =>
          okQuery({
            items:
              payload.query === ""
                ? [
                    {
                      skill_id: "skill.rev",
                      version_id: SKILL_REVOKED_ID,
                      version: 1,
                      revision: 2,
                      namespace: PROJECT_A,
                      scope_kind: "project",
                      status: "revoked",
                    },
                  ]
                : [],
            next_cursor: null,
          }),
        SearchRoles: ({ payload }) =>
          okQuery({
            items:
              payload.query === ""
                ? [
                    {
                      role_id: "role.rev",
                      version_id: ROLE_REVOKED_ID,
                      version: 1,
                      revision: 2,
                      namespace: PROJECT_A,
                      scope_kind: "project",
                      status: "revoked",
                    },
                  ]
                : [],
            next_cursor: null,
          }),
      },
    });

    const first = render(<StudioSpace transport={transport} />);
    expect(await screen.findByTestId("studio-active-scope")).toHaveTextContent("Atlas");

    // AUI-4246 : compétence révoquée et rôle révoqué partagent tous deux data-tone="danger".
    const revokedBadges = await screen.findAllByText("Révoqué", { selector: ".catalog-status" });
    expect(revokedBadges).toHaveLength(2);
    for (const badge of revokedBadges) {
      expect(badge).toHaveAttribute("data-tone", "danger");
    }

    // AUI-4857 : une recherche sans rôle correspondant affiche « Aucun rôle correspondant. » + Effacer le filtre.
    const searchInput = screen.getByRole("combobox", {
      name: "Rechercher une compétence ou un rôle",
    });
    await user.type(searchInput, "inexistant");
    await user.keyboard("{Escape}");
    expect(await screen.findByText("Aucun rôle correspondant.")).toBeVisible();
    await user.click(screen.getByTestId("studio-clear-roles-filter"));
    expect(await screen.findByText("role.rev", { selector: "strong" })).toBeVisible();
    first.unmount();

    // AUI-4855 : catalogue vide nomme explicitement la portée globale (jamais « dans cette portée »).
    const emptyTransport = new FixtureTransport({
      queries: {
        SearchSkills: okQuery({ items: [], next_cursor: null }),
        SearchRoles: okQuery({ items: [], next_cursor: null }),
      },
    });
    render(<StudioSpace transport={emptyTransport} projectId={null} />);
    expect(
      await screen.findByText("Aucune compétence dans la portée globale (tous les projets)."),
    ).toBeVisible();
    expect(screen.getByText("Aucun rôle dans la portée globale (tous les projets).")).toBeVisible();

    // AUI-4858 : colonnes équilibrées 1fr/1fr sur le Studio et boîtes d'erreur empilées de manière homogène.
    const css = readFileSync(resolve(process.cwd(), "src/spaces/catalogPresentation.css"), "utf8");
    expect(css).toMatch(
      /\.studio-page \.catalog-layout\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/,
    );
    expect(css).toMatch(/\.studio-page \.space-error-box\s*\{[^}]*flex-direction:\s*column;/);
  });
});

describe("M309v2 Shard F — RegistryPreview (AUI-3410, AUI-3411)", () => {
  it("AUI-3410 & AUI-3411 : vérifie identité/type avant l’aperçu incorporé et annonce la création d’un export filtré dans RegistryPreview", async () => {
    // AUI-3411 : document incorporé avec mauvais version_id ou mauvais entry_kind -> refusé.
    const mismatchTransport = new FixtureTransport({
      queries: {
        GetSkillVersion: okQuery({
          version_id: SKILL_WRONG_ID,
          entry_kind: "skill",
          status: "published",
          version: 1,
          document: { title: "Mauvaise cible", instructions_markdown: "Ne pas afficher" },
        }),
      },
    });
    const v1 = render(
      <RegistryPreview
        transport={mismatchTransport}
        projectId={PROJECT_A}
        kind="skill"
        aggregateId={SKILL_V1_ID}
        draft={false}
      />,
    );
    expect(
      await screen.findByText("La version relue ne correspond pas à la sélection."),
    ).toBeVisible();
    expect(screen.queryByText("Ne pas afficher")).toBeNull();
    v1.unmount();

    // AUI-3411 : document incorporé concordant -> affiche le libellé de consultation directe sans export.
    const inlineOkTransport = new FixtureTransport({
      queries: {
        GetSkillVersion: okQuery({
          version_id: SKILL_V1_ID,
          entry_kind: "skill",
          status: "published",
          version: 2,
          document: { title: "Consigne directe", instructions_markdown: "Lecture immédiate." },
        }),
      },
    });
    const v2 = render(
      <RegistryPreview
        transport={inlineOkTransport}
        projectId={PROJECT_A}
        kind="skill"
        aggregateId={SKILL_V1_ID}
        draft={false}
      />,
    );
    expect(await screen.findByTestId("registry-preview-inline-note")).toHaveTextContent(
      /Consultation directe.*aucun export créé/i,
    );
    expect(screen.getByText("Lecture immédiate.")).toBeVisible();
    v2.unmount();

    // AUI-3410 : version par référence seule -> annonce explicitement la création d'un export enregistré.
    const refOnlyTransport = new FixtureTransport({
      queries: {
        GetSkillVersion: okQuery({
          version_id: SKILL_V1_ID,
          id: "skill.export",
          namespace: "global",
          scope_kind: "global",
          entry_kind: "skill",
          version: 1,
          content_hash: HASH,
          status: "published",
        }),
      },
    });
    render(
      <RegistryPreview
        transport={refOnlyTransport}
        projectId={PROJECT_A}
        kind="skill"
        aggregateId={SKILL_V1_ID}
        draft={false}
      />,
    );
    const notice = await screen.findByTestId("registry-preview-export-notice");
    expect(notice).toHaveTextContent(/crée et enregistre un export filtré/i);
    const loadBtn = screen.getByRole("button", { name: "Charger l’aperçu" });
    expect(loadBtn).toHaveAccessibleDescription(/crée et enregistre un export filtré/i);
    expect(screen.getByTestId("registry-preview-export-action-hint")).toBeVisible();
  });
});

describe("M309v2 Shard F — KnowledgeSpace & KnowledgeDiscovery", () => {
  it("AUI-4244, AUI-4482, AUI-4483, AUI-4693 & AUI-4694 : adapte l’aide lecture seule, isole la pagination par projet, suspend la pagination en cours de recherche, sépare les relances et diffère la saisie sur index indisponible", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          { project_id: PROJECT_A, name: "Projet A" },
          { project_id: PROJECT_B, name: "Projet B" },
        ]),
        SearchKnowledge: ({ project_id, payload }) => {
          if (project_id === PROJECT_B) {
            return okQuery({
              items: [
                { entry_id: "b1", title: "Doc Projet B", kind: "document", freshness: "fresh" },
              ],
              freshness_status: "fresh",
              coverage_status: "complete",
              next_cursor: null,
            });
          }
          if (payload.opaque_cursor === "p2") {
            return okQuery({
              items: [
                { entry_id: "a2", title: "Page 2 Projet A", kind: "document", freshness: "fresh" },
              ],
              freshness_status: "fresh",
              coverage_status: "complete",
              next_cursor: null,
            });
          }
          return okQuery({
            items: [
              { entry_id: "a1", title: "Page 1 Projet A", kind: "document", freshness: "fresh" },
            ],
            freshness_status: "fresh",
            coverage_status: "complete",
            next_cursor: "p2",
          });
        },
        ListConnectorAccounts: okQuery({
          items: [{ account_id: ACC_1, provider: "google_drive", status: "active" }],
        }),
        BrowseResources: okQuery({
          items: [
            {
              resource_id: "r1",
              title: "Spec Drive",
              provider_kind: "google_drive",
              access_state: "lecture",
            },
          ],
          next_cursor: null,
        }),
      },
    });

    // AUI-4693 : actualiser les résultats ne recharge pas BrowseResources et conserve « Accès » ouvert.
    const viewA = render(
      <ProjectContext.Provider
        value={{ projectId: PROJECT_A, setProjectId: vi.fn(), workspace: null }}
      >
        <KnowledgeSpace transport={transport} />
      </ProjectContext.Provider>,
    );
    expect(await screen.findByText("Page 1 Projet A")).toBeVisible();
    await user.click(screen.getByText("Documents connectés", { selector: "summary" }));
    expect(await screen.findByText("Spec Drive")).toBeVisible();
    await user.click(screen.getByText("Accès", { selector: "summary" }));
    expect(screen.getByText("lecture")).toBeVisible();
    const browseCallsBefore = transport.queries("BrowseResources").length;
    await user.click(screen.getByTestId("knowledge-refresh-results"));
    await waitFor(() => {
      expect(transport.queries("SearchKnowledge").length).toBeGreaterThanOrEqual(2);
    });
    expect(transport.queries("BrowseResources")).toHaveLength(browseCallsBefore);
    expect(screen.getByText("lecture")).toBeVisible();

    // AUI-4483 : pendant un changement de type en attente, Page suivante est suspendue.
    transport.hold("SearchKnowledge");
    const kindCombo = screen.getByRole("combobox", { name: "Type de résultat" });
    await user.click(kindCombo);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "Document" }));
    expect(screen.getByRole("button", { name: "Page suivante" })).toBeDisabled();
    await act(() => transport.release("SearchKnowledge"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Page suivante" })).toBeEnabled();
    });

    // AUI-4482 : aller en page 2 sur Projet A, puis changer vers Projet B -> page 1 sans curseur de Projet A.
    await user.click(screen.getByRole("button", { name: "Page suivante" }));
    expect(await screen.findByText("Page 2 Projet A")).toBeVisible();
    viewA.unmount();

    const viewB = render(
      <ProjectContext.Provider
        value={{ projectId: PROJECT_B, setProjectId: vi.fn(), workspace: null }}
      >
        <KnowledgeSpace transport={transport} />
      </ProjectContext.Provider>,
    );
    expect(await screen.findByText("Doc Projet B")).toBeVisible();
    const projectBQueries = transport
      .queries("SearchKnowledge")
      .filter((q) => q.request.project_id === PROJECT_B);
    expect(projectBQueries.every((q) => q.request.payload.opaque_cursor === undefined)).toBe(true);
    viewB.unmount();

    // AUI-4244 : en session lecture seule, CapabilityDenied n'invite pas le lecteur à connecter un compte.
    window.sessionStorage.clear();
    const roTransport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_A, name: "Projet A" }]),
        SearchKnowledge: () =>
          okQuery({
            items: [],
            freshness_status: "unavailable",
            coverage_status: "unavailable",
            next_cursor: null,
          }),
        ListConnectorAccounts: okQuery({
          items: [{ account_id: ACC_1, provider: "google_drive", status: "active" }],
        }),
        BrowseResources: () =>
          Promise.reject(Object.assign(new Error("Interdit"), { code: "CapabilityDenied" })),
      },
    });
    render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime({ read_only: true })}>
        <ProjectContext.Provider
          value={{ projectId: PROJECT_A, setProjectId: vi.fn(), workspace: null }}
        >
          <KnowledgeSpace transport={roTransport} />
        </ProjectContext.Provider>
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByTestId("knowledge-index-unavailable-banner")).toBeVisible();
    await user.click(screen.getByText("Documents connectés", { selector: "summary" }));
    expect(await screen.findByTestId("knowledge-capability-denied-message")).toHaveTextContent(
      /lecture seule.*opérateur habilité/i,
    );

    // AUI-4694 : saisir un terme alors que l'index est indisponible ne relance pas SearchKnowledge.
    const searchCallsBeforeType = roTransport.queries("SearchKnowledge").length;
    const searchField = screen.getByRole("combobox", { name: "Rechercher dans la connaissance" });
    await user.type(searchField, "contrat");
    await new Promise((resolveFn) => {
      window.setTimeout(resolveFn, 220);
    });
    expect(roTransport.queries("SearchKnowledge")).toHaveLength(searchCallsBeforeType);
    expect(searchField).toHaveValue("contrat");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Vérifier l’état de l’index" }));
    await waitFor(() => {
      expect(roTransport.queries("SearchKnowledge")).toHaveLength(searchCallsBeforeType + 1);
    });
  });

  it("AUI-4677, AUI-4678, AUI-4815 & AUI-4515 : précise l’exemple hors dépôt, unifie la relance sur erreur d’index, équilibre le sous-titre Connaissances et réinitialise le motif sur nouvel objectif", async () => {
    const user = userEvent.setup();
    let failSearch = true;
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_A, name: "Atlas" }]),
        SearchKnowledge: () =>
          failSearch
            ? Promise.reject(new Error("Index en erreur"))
            : okQuery({ items: [], freshness_status: "fresh", coverage_status: "complete" }),
        GetCommandReceipt: okQuery({
          catalog_revision: 3,
          results: [],
          coverage: { status: "complete", limitations: [] },
          warnings: [],
        }),
      },
      commands: {
        DeclareWorkIntent: (input) => okReceipt(input, 1),
        DiscoverResources: (input) => okReceipt(input, 1, `discovery-query:${input.aggregate_id}`),
        RecordDiscoveryDecision: (input) => okReceipt(input, 1, `discovery-receipt:${RECEIPT_1}`),
      },
    });

    const view = render(<KnowledgeSpace transport={transport} demoMode />);
    // AUI-4815 : sous-titre concis + équilibrage CSS.
    expect(
      await screen.findByText("Retrouvez les documents et ressources du projet."),
    ).toBeVisible();
    const css = readFileSync(resolve(process.cwd(), "src/spaces/catalogPresentation.css"), "utf8");
    expect(css).toMatch(/\.catalog-header p\s*\{[^}]*text-wrap:\s*balance;/);

    // AUI-4677 : en mode démonstration sans dépôt Git, le volet précise qu'il s'agit d'un exemple.
    expect(
      screen.getByText("Comparer les modifications (exemple de démonstration)", {
        selector: "summary",
      }),
    ).toBeVisible();

    // AUI-4678 : sur erreur de l'index, une seule commande de relance dédiée (pas Actualiser + Réessayer).
    expect(await screen.findByTestId("knowledge-retry-index")).toBeVisible();
    expect(screen.queryByTestId("knowledge-refresh-results")).toBeNull();
    failSearch = false;
    await user.click(screen.getByTestId("knowledge-retry-index"));
    expect(await screen.findByTestId("knowledge-refresh-results")).toBeVisible();
    view.unmount();

    // AUI-4515 : après consignation, le motif est vidé ; sur nouvel objectif distinct, le motif est aussi réinitialisé.
    const discoveryView = render(
      <KnowledgeDiscovery
        transport={transport}
        activeProject={PROJECT_A}
        searchQuery=""
        initialOpen
        onChange={vi.fn()}
      />,
    );
    const objInput = screen.getByLabelText("Objectif");
    await user.type(objInput, "Modèle finops");
    await user.click(screen.getByRole("button", { name: "Enregistrer l’objectif" }));
    await user.click(await screen.findByRole("button", { name: "Lancer la recherche" }));
    await screen.findByTestId("discovery-results-summary");
    const motifInput = screen.getByLabelText("Motif de création");
    await user.type(motifInput, "Absence de ressource existante");
    await user.click(screen.getByRole("button", { name: "Consigner la création d’une ressource" }));
    await waitFor(() => {
      expect(motifInput).toHaveValue("");
    });
    discoveryView.unmount();

    // Un objectif non consigné remplacé par un objectif distinct efface également le motif saisi.
    render(
      <KnowledgeDiscovery
        transport={transport}
        activeProject={PROJECT_A}
        searchQuery=""
        initialOpen
        onChange={vi.fn()}
      />,
    );
    const objInput2 = screen.getByLabelText("Objectif");
    await user.type(objInput2, "Modèle finops");
    await user.click(screen.getByRole("button", { name: "Enregistrer l’objectif" }));
    await user.click(await screen.findByRole("button", { name: "Lancer la recherche" }));
    await screen.findByTestId("discovery-results-summary");
    await user.type(screen.getByLabelText("Motif de création"), "Justification dédiée finops");
    await user.clear(objInput2);
    await user.type(objInput2, "Connecteur juridique");
    await user.click(screen.getByRole("button", { name: "Enregistrer l’objectif" }));
    await user.click(await screen.findByRole("button", { name: "Lancer la recherche" }));
    await screen.findByTestId("discovery-results-summary");
    expect(screen.getByLabelText("Motif de création")).toHaveValue("");
    expect(
      screen.getByRole("button", { name: "Consigner la création d’une ressource" }),
    ).toBeDisabled();
  });
});

describe("M309v2 Shard F — ConnectorsSpace, ConnectorSetup & catalogPresentation", () => {
  it("AUI-3442, AUI-4511, AUI-4512, AUI-4513 & AUI-4514 : refuse le repli accounts[0] sur référence introuvable, pagine BrowseResources, verrouille la sync d’un compte déconnecté, filtre les racines par compte et vide le dossier au changement de compte", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListConnectorAccounts: ({ payload }) =>
          payload.opaque_cursor === "page2"
            ? okQuery({
                items: [
                  {
                    account_id: ACC_P2,
                    provider: "notion",
                    status: "active",
                    tenant_or_workspace_id: "Notion-Page2",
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
                    revision: 1,
                  },
                  {
                    account_id: ACC_2,
                    provider: "onedrive",
                    status: "active",
                    principal_subject_id: "bob@ovpt.fr",
                    consented_scopes: ["Files.Read"],
                    revision: 1,
                  },
                  {
                    account_id: ACC_DISC,
                    provider: "notion",
                    status: "disconnected",
                    tenant_or_workspace_id: "Notion-Off",
                    consented_scopes: [],
                    revision: 1,
                  },
                ],
                next_cursor: "page2",
              }),
        GetSecretReferenceStatus: okQuery({ items: [] }),
        ListAssignments: okQuery({
          items: [
            {
              assignment_id: "asg-1",
              connector_account_id: ACC_1,
              target_kind: "document_scope",
              root: "/Partage",
              access_mode: "read_only",
              state: "active",
            },
          ],
          next_cursor: null,
        }),
        BrowseResources: ({ payload }) => {
          if (payload.connector_account_id === ACC_1 && payload.opaque_cursor === "res-p2") {
            return okQuery({
              items: [
                {
                  resource_id: "doc-a2",
                  title: "Document Page 2",
                  path: "/Partage/Doc2.pdf",
                  resource_kind: "document",
                  parent_refs: ["/Partage"],
                },
              ],
              next_cursor: null,
            });
          }
          if (payload.connector_account_id === ACC_1) {
            return okQuery({
              items: [
                {
                  resource_id: "doc-a1",
                  title: "Document Page 1",
                  path: "/Partage/Doc1.pdf",
                  resource_kind: "document",
                  parent_refs: ["/Partage"],
                },
              ],
              next_cursor: "res-p2",
            });
          }
          if (payload.connector_account_id === ACC_2) {
            return okQuery({
              items: [
                {
                  resource_id: "doc-b1",
                  title: "Note Bob",
                  path: "/Partage/Bob.docx",
                  resource_kind: "document",
                  parent_refs: ["/Partage"],
                },
              ],
              next_cursor: null,
            });
          }
          return okQuery({ items: [], next_cursor: null });
        },
      },
      commands: {
        DisconnectAccount: (input) => okReceipt(input, 2),
      },
    });

    // AUI-3442 (référence périmée) : jamais de repli sur accounts[0] ni d'action Déconnecter localement.
    window.history.replaceState(null, "", `/connectors?account=${ACC_MISSING}`);
    const view1 = render(<ConnectorsSpace transport={transport} projectId={PROJECT_A} />);
    expect(await screen.findByTestId("connector-account-unresolved")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Déconnecter localement" })).toBeNull();
    view1.unmount();

    // AUI-3442 (référence sur page 2) : non résolue sur page 1, puis résolue dès chargement de page 2.
    window.history.replaceState(null, "", `/connectors?account=${ACC_P2}`);
    const view2 = render(<ConnectorsSpace transport={transport} projectId={PROJECT_A} />);
    expect(await screen.findByTestId("connector-account-unresolved")).toBeVisible();
    await user.click(
      within(screen.getByLabelText("Pagination des comptes")).getByRole("button", {
        name: "Page suivante",
      }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("connector-account-unresolved")).toBeNull();
      expect(screen.getByText(/Déconnecter Notion · Notion-Page2/)).toBeVisible();
    });
    view2.unmount();

    // AUI-4511, AUI-4512, AUI-4513 & AUI-4514 : pagination ressources, sync déconnecté, racines filtrées, reset dossier.
    window.history.replaceState(null, "", "/connectors");
    render(<ConnectorsSpace transport={transport} projectId={PROJECT_A} />);
    const loadMoreDocs = await screen.findByTestId("connector-resources-load-more");
    await user.click(loadMoreDocs);
    const docCombo = screen.getByRole("combobox", { name: "Document à synchroniser" });
    await user.click(docCombo);
    await user.keyboard("{ArrowDown}");
    expect(await screen.findByRole("option", { name: "Document Page 2" })).toBeVisible();
    await user.keyboard("{Escape}");

    // Saisir un dossier sur ACC_1 puis basculer vers ACC_2 -> le dossier est vidé (AUI-4514) et /Partage n'est pas « Déjà autorisé » sur ACC_2 (AUI-4513).
    await user.click(screen.getByText("Autoriser un dossier en lecture", { selector: "summary" }));
    const folderInput = screen.getByRole("combobox", { name: "Dossier à autoriser" });
    await user.type(folderInput, "/DossierAlice");
    await user.keyboard("{Escape}");
    expect(folderInput).toHaveValue("/DossierAlice");

    await user.click(screen.getByRole("button", { name: /OneDrive.*bob@ovpt\.fr/i }));
    await waitFor(() => {
      expect(folderInput).toHaveValue("");
    });
    expect(screen.getByRole("button", { name: "Autoriser ce dossier" })).toBeDisabled();
    await user.click(folderInput);
    await user.keyboard("{ArrowDown}");
    const bobOption = await screen.findByRole("option", { name: /\/Partage/ });
    expect(bobOption).toHaveTextContent("Dossier du compte");
    expect(bobOption).not.toHaveTextContent("Déjà autorisé");
    await user.keyboard("{Escape}");

    // AUI-4512 : compte déconnecté -> bouton Actualiser le premier document admissible désactivé + explication.
    await user.click(screen.getByRole("button", { name: /Notion.*Notion-Off/i }));
    expect(await screen.findByTestId("connector-sync-inactive-notice")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Actualiser le premier document admissible" }),
    ).toBeDisabled();
  });

  it("AUI-4559, AUI-4673, AUI-4674 & AUI-4260 : retire OAuth navigateur pour Notion si remote_oauth=false, isole les relances comptes/dossiers, rappelle le préalable de compte et mémoïse les comptes", async () => {
    const user = userEvent.setup();
    let failAssignments = false;
    const transport = new FixtureTransport({
      queries: {
        ListConnectorAccounts: () => okQuery({ items: [], next_cursor: null }),
        GetSecretReferenceStatus: okQuery({ items: [] }),
        ListAssignments: () =>
          failAssignments
            ? Promise.reject(new Error("Dossiers indisponibles"))
            : okQuery({ items: [], next_cursor: null }),
      },
    });

    // AUI-4559 (remote_oauth=false), AUI-4674 (liste vide comptes -> rappel préalable dans Dossiers) & AUI-4673 (relances isolées).
    const restrictedWeb = makeRuntime({
      runtimeMode: "web",
      hasNativeSecretChannel: false,
      allowLocalApiKeys: true,
      remoteSession: makeEnterpriseSession({
        auth_mode: "oidc",
        enterprise_policy_locked: false,
        k8s_managed_workspace: false,
        persistent_workspace: null,
        workspace_dir: null,
        capabilities: { secret_write_only: false, remote_oauth: false },
      }),
    });

    render(
      <RuntimeContext.Provider value={restrictedWeb}>
        <ConnectorsSpace transport={transport} projectId={PROJECT_A} />
      </RuntimeContext.Provider>,
    );

    // AUI-4674 : le préalable d'un compte actif est visible dans le panneau Dossiers sans ouvrir le formulaire.
    expect(await screen.findByTestId("connectors-folder-requires-account")).toBeVisible();

    // AUI-4673 : Actualiser les comptes ne recharge pas ListAssignments.
    const assignCallsBefore = transport.queries("ListAssignments").length;
    const accountCallsBefore = transport.queries("ListConnectorAccounts").length;
    await user.click(screen.getByTestId("connectors-btn-actualiser-les-comptes"));
    await waitFor(() => {
      expect(transport.queries("ListConnectorAccounts")).toHaveLength(accountCallsBefore + 1);
    });
    expect(transport.queries("ListAssignments")).toHaveLength(assignCallsBefore);

    // AUI-4559 : Notion retire « Autoriser dans le navigateur » quand remote_oauth=false.
    await user.click(screen.getByText("Ajouter un compte", { selector: "summary" }));
    const providerCombo = screen.getByRole("combobox", { name: "Fournisseur documentaire" });
    await user.click(providerCombo);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "Notion" }));
    expect(await screen.findByTestId("connector-notion-oauth-disabled")).toBeVisible();
    const notionModeCombo = screen.getByRole("combobox", { name: "Connexion Notion" });
    await user.click(notionModeCombo);
    await user.keyboard("{ArrowDown}");
    const modeListbox = await screen.findByRole("listbox");
    expect(
      within(modeListbox).queryByRole("option", { name: "Autoriser dans le navigateur" }),
    ).toBeNull();
    await user.keyboard("{Escape}");

    // AUI-4260 : saisir des autorisations supplémentaires fonctionne sans recalcul parasite sur les comptes.
    await user.click(screen.getByText("Options d’authentification", { selector: "summary" }));
    const customScopesInput = screen.getByLabelText("Autorisations supplémentaires");
    await user.type(customScopesInput, "read:comments");
    expect(customScopesInput).toHaveValue("read:comments");

    // AUI-4673 (sens inverse) : relancer ListAssignments en erreur ne recharge pas ListConnectorAccounts.
    cleanup();
    failAssignments = true;
    const retryTransport = new FixtureTransport({
      queries: {
        ListConnectorAccounts: () => okQuery({ items: [], next_cursor: null }),
        GetSecretReferenceStatus: okQuery({ items: [] }),
        ListAssignments: () =>
          failAssignments
            ? Promise.reject(new Error("Dossiers indisponibles"))
            : okQuery({ items: [], next_cursor: null }),
      },
    });
    render(
      <RuntimeContext.Provider value={restrictedWeb}>
        <ConnectorsSpace transport={retryTransport} projectId={PROJECT_A} />
      </RuntimeContext.Provider>,
    );
    const foldersSection = screen.getByRole("region", { name: "Dossiers autorisés" });
    const retryFoldersBtn = await within(foldersSection).findByRole("button", {
      name: "Réessayer la lecture",
    });
    const accountsBeforeRetry = retryTransport.queries("ListConnectorAccounts").length;
    const assignmentsBeforeRetry = retryTransport.queries("ListAssignments").length;
    failAssignments = false;
    await user.click(retryFoldersBtn);
    await waitFor(() => {
      expect(retryTransport.queries("ListAssignments")).toHaveLength(assignmentsBeforeRetry + 1);
    });
    expect(retryTransport.queries("ListConnectorAccounts")).toHaveLength(accountsBeforeRetry);
  });

  it("AUI-4255, AUI-4732 & AUI-4837 : réutilise le formateur Intl.DateTimeFormat, remplace le chevron d’étape par une flèche de fin et aligne les mesures compactes de CatalogMeta sur mobile", () => {
    // AUI-4255 : réutilisation du même Intl.DateTimeFormat et conservation du repli null sur date invalide.
    clearDateFormatterCache();
    expect(dateLabel(Number.NaN)).toBeNull();
    const sharedFrA = getSharedDateFormatter();
    const sharedFrB = getSharedDateFormatter();
    const sharedUtc = getSharedDateFormatter("fr-FR", "medium", "short", "UTC");
    expect(sharedFrA).toBe(sharedFrB);
    expect(sharedUtc).not.toBe(sharedFrA);
    const firstFormatted = dateLabel(1_767_221_280_000);
    const secondFormatted = dateLabel(1_767_307_680_000);
    expect(firstFormatted).not.toBeNull();
    expect(secondFormatted).not.toBeNull();

    // AUI-4837 : CatalogMeta marque les mesures courtes data-compact="true" et garde les valeurs longues non compactes.
    const { container } = render(
      <CatalogMeta
        rows={[
          ["Contrôles réussis", 6],
          ["Taux", "100 %"],
          [
            "Chemin complet du rapport",
            "/srv/unleash/projects/atlas/reports/2026-12-27-final.json",
          ],
        ]}
      />,
    );
    const rows = Array.from(container.querySelectorAll<HTMLDivElement>(".catalog-meta > div"));
    expect(rows[0]).toHaveAttribute("data-compact", "true");
    expect(rows[1]).toHaveAttribute("data-compact", "true");
    expect(rows[2]).not.toHaveAttribute("data-compact");

    // AUI-4732 & AUI-4837 : vérifications structurelles CSS.
    const css = readFileSync(resolve(process.cwd(), "src/spaces/catalogPresentation.css"), "utf8");
    expect(css).not.toContain(".catalog-steps li + li::before");
    expect(css).toMatch(/\.catalog-steps li:not\(:last-child\)::after\s*\{[^}]*content:\s*"→";/);
    expect(css).toMatch(
      /\.catalog-meta > div\[data-compact="true"\] dd\s*\{[^}]*text-align:\s*end;/,
    );
    expect(css).toMatch(
      /@media \(max-width: 580px\)\s*\{[\s\S]*?\.catalog-meta > div\[data-compact="true"\]\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*auto;/,
    );
  });
});
