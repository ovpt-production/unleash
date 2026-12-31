// SPDX-License-Identifier: Apache-2.0
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentGovernanceActions } from "../components/AgentGovernanceActions";
import { DiffAndReportPanel } from "../components/DiffAndReportPanel";
import type { AgentGovernance } from "../components/hierarchyData";
import { navigationTargetFromEvent } from "../ipc/navigationTarget";
import {
  assertExposedGuiOperation,
  buildSafeFallbackMarkdownAst,
  createTauriTransportAdapter,
  FORBIDDEN_GUI_OPERATIONS,
  isDemoQueryParamEnabled,
  isExposedGuiOperation,
  operationToTauriCommand,
  sanitizeHttpUrl,
} from "../ipc/tauriBridge";
import { buildSendTerminalInputCommand } from "../ipc/terminalInput";
import type {
  GuiStreamNotification,
  GuiSubscribeInput,
  MarkdownDocumentAst,
  NativeSecretImportSpec,
  TimelineEventItem,
} from "../ipc/types";
import type { useSpaceCommand } from "../spaces/shared";
import {
  buildChatMarkdown,
  buildWorkflowMarkdown,
  downloadJsonFile,
  downloadMarkdownFile,
  sanitizeFilenameSegment,
} from "../utils/markdownExport";
import { redactSecretsForAiPrompt } from "../utils/secretRedaction";

const originalTauri = (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = originalTauri;
  window.history.replaceState(null, "", "/");
});

function fakeCommand(overrides?: Partial<ReturnType<typeof useSpaceCommand>>): {
  command: ReturnType<typeof useSpaceCommand>;
  submit: ReturnType<typeof vi.fn>;
} {
  const submit = vi.fn(() => Promise.resolve(undefined));
  const command = {
    state: { phase: "idle" as const },
    submit,
    reset: vi.fn(),
    ...overrides,
  } as unknown as ReturnType<typeof useSpaceCommand>;
  return { command, submit };
}

const EMPTY_SUB: GuiSubscribeInput = {
  project_id: null,
  aggregate_id: null,
  batch_limit: null,
};

const SAMPLE_IMPORT_SPEC: NativeSecretImportSpec = {
  import_session_id: "s1",
  secret_ref_id: "r1",
  prompt_label: "Clé test",
  purpose: "BeginSecretImport:openai",
  max_bytes: 256,
};

describe("CLDUT-056 — IPC, décisions de gouvernance, rédaction et rendu de sortie d'agent (Unleash)", () => {
  describe("tauriBridge.ts — opérations autorisées, URLs, Markdown AST et flux Tauri", () => {
    it("cldut_056_tauri_bridge_interdit_les_operations_daemon_et_valide_les_urls", () => {
      for (const forbidden of FORBIDDEN_GUI_OPERATIONS) {
        expect(isExposedGuiOperation(forbidden)).toBe(false);
        expect(() => {
          assertExposedGuiOperation(forbidden);
        }).toThrow(/Opération interdite/);
      }
      expect(isExposedGuiOperation("ListProjects")).toBe(true);
      expect(() => {
        assertExposedGuiOperation("ListProjects");
      }).not.toThrow();
      expect(operationToTauriCommand("GetWorkspaceDiff")).toBe("op_get_workspace_diff");

      expect(sanitizeHttpUrl("https://ovpt.invalid/doc?a=1")).toBe("https://ovpt.invalid/doc?a=1");
      expect(sanitizeHttpUrl("http://127.0.0.1:8080/ok")).toBe("http://127.0.0.1:8080/ok");
      for (const bad of [
        "",
        "   ",
        "javascript:alert(1)",
        "file:///etc/passwd",
        "https://user:pass@ovpt.invalid/",
        "not a url",
      ]) {
        expect(sanitizeHttpUrl(bad), bad).toBeNull();
      }
    });

    it("cldut_056_tauri_bridge_markdown_ast_neutralise_html_et_liens_non_surs", () => {
      const md = [
        "# Titre [sûr](https://ovpt.invalid/guide) et [piège](javascript:alert(1))",
        "<script>alert(1)</script>",
        "- Élément de liste",
        "> Citation [externe](https://user:pass@evil.invalid/)",
        "```ts",
        "const x = 1;",
        "```",
        "```",
        "brut",
        "```",
        "",
        "Paragraphe final",
      ].join("\n");

      const ast = buildSafeFallbackMarkdownAst(md);
      expect(ast.blocked_raw_html_count).toBe(1);
      expect(ast.blocked_url_count).toBe(2);
      expect(ast.blocks.map((b) => b.kind)).toEqual([
        "heading",
        "paragraph",
        "list",
        "blockquote",
        "code_block",
        "code_block",
        "paragraph",
      ]);
      const code1 = ast.blocks[4];
      const code2 = ast.blocks[5];
      if (code1?.kind === "code_block" && code2?.kind === "code_block") {
        expect(code1.language).toBe("ts");
        expect(code1.code).toBe("const x = 1;");
        expect(code2.language).toBeNull();
      }
      expect(buildSafeFallbackMarkdownAst("").blocks).toEqual([]);
    });

    it("cldut_056_tauri_adapter_echoue_ferme_hors_demo_et_reordonne_les_evenements_tauri", async () => {
      (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = undefined;
      expect(isDemoQueryParamEnabled()).toBe(false);
      window.history.replaceState(null, "", "/?demo=true");
      expect(isDemoQueryParamEnabled()).toBe(true);

      // Hors Tauri sans mode démo -> Service indisponible sur requêtes/commandes/import secret
      const strictAdapter = createTauriTransportAdapter({ demoMode: false });
      await expect(
        strictAdapter.executeQuery("ListProjects", { project_id: null, payload: {} }),
      ).rejects.toThrow("Service indisponible");
      await expect(
        strictAdapter.submitCommand("SuspendSubject", {
          project_id: null,
          aggregate_id: "a1",
          expected_revision: 1,
          command_id: "c1",
          payload: {},
        }),
      ).rejects.toThrow("Service indisponible");
      await expect(strictAdapter.subscribeEvents(EMPTY_SUB, () => {})).rejects.toThrow(
        "Service indisponible",
      );
      if (!strictAdapter.completeNativeSecretImport) {
        throw new Error("completeNativeSecretImport absent");
      }
      await expect(strictAdapter.completeNativeSecretImport(SAMPLE_IMPORT_SPEC)).rejects.toThrow(
        "Service indisponible",
      );

      // En mode démo explicite -> fixtures bornées et AST fallback sûr
      const demoAdapter = createTauriTransportAdapter({ demoMode: true });
      const listProj = await demoAdapter.executeQuery("ListProjects", {
        project_id: null,
        payload: {},
      });
      expect(Array.isArray(listProj.result)).toBe(true);
      const listWs = await demoAdapter.executeQuery("ListWorkspaces", {
        project_id: null,
        payload: {},
      });
      expect(listWs.result).toEqual({ items: [], next_cursor: null });
      const otherQ = await demoAdapter.executeQuery("GetOverview", {
        project_id: null,
        payload: {},
      });
      expect(otherQ.request_id).toBe("demo-req-GetOverview");
      const receipt = await demoAdapter.submitCommand("SuspendSubject", {
        project_id: null,
        aggregate_id: "ag-1",
        expected_revision: 3,
        command_id: "cmd-1",
        payload: {},
      });
      expect(receipt.new_revision).toBe(4);
      if (!demoAdapter.completeNativeSecretImport) {
        throw new Error("completeNativeSecretImport absent");
      }
      const importOutcome = await demoAdapter.completeNativeSecretImport(SAMPLE_IMPORT_SPEC);
      expect(importOutcome.state).toBe("no_interactive_channel");
      expect((await demoAdapter.listExposedOperations()).length).toBeGreaterThan(0);
      expect(
        (await demoAdapter.renderMarkdownAst("<script>x</script>")).blocked_raw_html_count,
      ).toBe(1);

      // Avec __TAURI_INTERNALS__ : réordonnancement des messages hors ordre et fermeture propre
      type EnvelopeHandler = (env: {
        message?: GuiStreamNotification;
        index?: number;
        end?: boolean;
      }) => void;
      const cbHolder: { current: EnvelopeHandler | null } = { current: null };
      const invoke = vi.fn((cmd: string) => {
        if (cmd === "op_subscribe_events") {
          return Promise.resolve({ stream_id: "s-1", sequence: 10 });
        }
        return Promise.resolve({ cmd });
      });
      const unregisterCallback = vi.fn();
      (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
        invoke,
        transformCallback(cb: EnvelopeHandler) {
          cbHolder.current = cb;
          return 77;
        },
        unregisterCallback,
      };

      const tauriAdapter = createTauriTransportAdapter({ demoMode: false });
      await expect(
        tauriAdapter.submitCommand("Hello", {
          project_id: null,
          aggregate_id: "ag-1",
          expected_revision: 1,
          command_id: "cmd-forbidden",
          payload: {},
        }),
      ).rejects.toThrow(/Opération interdite/);
      await expect(
        tauriAdapter.executeQuery("RecordClaim", { project_id: null, payload: {} }),
      ).rejects.toThrow(/Opération interdite/);
      expect(invoke).not.toHaveBeenCalled();
      await tauriAdapter.executeQuery("GetOverview", { project_id: null, payload: {} });
      expect(invoke).toHaveBeenCalledWith("op_get_overview", {
        input: { project_id: null, payload: {} },
      });
      await tauriAdapter.submitCommand("ResumeSubject", {
        project_id: null,
        aggregate_id: "ag-1",
        expected_revision: 2,
        command_id: "cmd-2",
        payload: {},
      });
      expect(invoke).toHaveBeenCalledWith("op_resume_subject", expect.anything());
      await tauriAdapter.renderMarkdownAst("# hi");
      await tauriAdapter.listExposedOperations();
      if (!tauriAdapter.completeNativeSecretImport) {
        throw new Error("completeNativeSecretImport absent");
      }
      await tauriAdapter.completeNativeSecretImport(SAMPLE_IMPORT_SPEC);

      const received: GuiStreamNotification[] = [];
      const sub = await tauriAdapter.subscribeEvents(EMPTY_SUB, (n) => {
        received.push(n);
      });
      const emit = cbHolder.current;
      if (!emit) {
        throw new Error("Callback Tauri non enregistré");
      }
      // Index 1 arrive avant index 0 -> livrés dans l'ordre 0 puis 1
      emit({ message: { kind: "disconnected", reason: "second" }, index: 1 });
      expect(received).toHaveLength(0);
      emit({}); // message absent ignoré
      emit({ message: { kind: "disconnected", reason: "first" }, index: 0 });
      expect(received.map((n) => (n.kind === "disconnected" ? n.reason : ""))).toEqual([
        "first",
        "second",
      ]);

      // Fin inattendue du canal -> notification disconnected et désinscription
      emit({ end: true });
      expect(received).toHaveLength(3);
      expect(unregisterCallback).toHaveBeenCalledWith(77);
      // Appels post-fermeture ignorés
      emit({ message: { kind: "disconnected", reason: "ignored" }, index: 2 });
      expect(received).toHaveLength(3);
      sub.close();

      // Échec d'abonnement -> nettoie immédiatement le callback
      invoke.mockRejectedValueOnce(new Error("boom"));
      await expect(tauriAdapter.subscribeEvents(EMPTY_SUB, () => {})).rejects.toThrow("boom");
      expect(unregisterCallback).toHaveBeenCalledTimes(2);
    });
  });

  describe("terminalInput.ts et navigationTarget.ts — validation stricte des identifiants IPC", () => {
    it("cldut_056_terminal_input_refuse_parametres_incomplets_et_encode_utf8", () => {
      const validTermId = "11111111-2222-4333-8444-555555555555";
      const base = {
        projectId: "proj-1",
        terminalId: validTermId,
        processRunUuid: "run-1",
        leaseId: "lease-1",
        fence: 7,
        controlRevision: 4,
        inputSeq: 1,
        inputText: "  echo ok  ",
      };

      expect(buildSendTerminalInputCommand({ ...base, projectId: null })).toBeNull();
      expect(buildSendTerminalInputCommand({ ...base, leaseId: null })).toBeNull();
      expect(buildSendTerminalInputCommand({ ...base, inputText: "   " })).toBeNull();
      expect(buildSendTerminalInputCommand({ ...base, terminalId: null })).toBeNull();
      expect(buildSendTerminalInputCommand({ ...base, terminalId: "not-a-uuid" })).toBeNull();
      expect(buildSendTerminalInputCommand({ ...base, inputSeq: 0 })).toBeNull();

      const cmd = buildSendTerminalInputCommand(base);
      expect(cmd).not.toBeNull();
      expect(cmd?.aggregate_id).toBe(validTermId);
      expect(cmd?.expected_revision).toBe(4);
      expect(cmd?.payload).toMatchObject({
        terminal_id: validTermId,
        process_run_uuid: "run-1",
        lease_id: "lease-1",
        fence: 7,
        input_seq: 1,
        payload_bytes: Array.from(new TextEncoder().encode("echo ok\n")),
      });
    });

    it("cldut_056_navigation_target_utilise_uniquement_les_identifiants_types", () => {
      const makeItem = (eventType: string, payload: Record<string, unknown>): TimelineEventItem =>
        ({
          envelope: {
            event_id: "evt-99",
            event_type: eventType,
            aggregate_id: "agg-42",
            project_id: "proj-1",
            payload,
          },
        }) as unknown as TimelineEventItem;

      expect(navigationTargetFromEvent(makeItem("AnyEvent", { workflow_id: "wf-7" }), 1)).toEqual({
        kind: "workflow",
        id: "wf-7",
        projectId: "proj-1",
        nonce: 1,
      });
      expect(navigationTargetFromEvent(makeItem("MissionStarted", { mission_id: "" }), 2)).toEqual({
        kind: "mission",
        id: "agg-42",
        projectId: "proj-1",
        nonce: 2,
      });
      expect(navigationTargetFromEvent(makeItem("CustomUnknown", {}), 3)).toEqual({
        kind: "event",
        id: "evt-99",
        projectId: "proj-1",
        nonce: 3,
      });
    });
  });

  describe("secretRedaction.ts et markdownExport.ts — rédaction avant export", () => {
    it("cldut_056_redaction_et_export_masquent_tous_les_secrets_et_normalisent_les_noms", async () => {
      // Valeurs manifestement factices assemblées à l'exécution (zéro secret littéral)
      const pem = [
        "-----BEGIN ",
        "PRIVATE KEY-----\nFAKE_BODY\n-----END ",
        "PRIVATE KEY-----",
      ].join("");
      const googleKey = ["AIza", "FakeTestKey1234567890abcd"].join("");
      const skKey = ["sk-", "live-", "FakeProviderKey1234567890"].join("");
      const ghTok = ["ghp_", "FakeGitHubToken123456789012"].join("");
      const bearerVal = "fakeBearerTokenValue12345";
      const sample = [
        pem,
        `g=${googleKey} p=${skKey} gh=${ghTok}`,
        `Authorization: Bearer ${bearerVal}`,
        "Cookie: unleash_session=sess-secret-123; theme=dark",
        "https://alice:topsecret@ovpt.invalid/api?api_key=querySecret99",
        "x-api-key: headerSecret88",
      ].join("\n");

      const res = redactSecretsForAiPrompt(sample);
      expect(res.redactionCount).toBeGreaterThanOrEqual(8);
      for (const secret of [
        "FAKE_BODY",
        googleKey,
        skKey,
        ghTok,
        bearerVal,
        "sess-secret-123",
        "topsecret",
        "querySecret99",
        "headerSecret88",
      ]) {
        expect(res.redacted).not.toContain(secret);
      }
      expect(res.categories).toContain("pem_private_key");
      expect(res.categories).toContain("url_userinfo");

      expect(sanitizeFilenameSegment("Été 2026 / Rapport #1!", "fallback")).toBe(
        "ete-2026-rapport-1",
      );
      expect(sanitizeFilenameSegment("!!!", "defaut")).toBe("defaut");

      const emptyChat = buildChatMarkdown({ title: "  ", messages: [] });
      expect(emptyChat).toContain("# Conversation OVPT Unleash");
      expect(emptyChat).toContain("Aucun message enregistré");

      const chatSecret = ["secret", "Demo123"].join("");
      const chatMd = buildChatMarkdown({
        title: "Audit",
        projectName: "P1",
        modelLabel: "Local",
        messages: [
          { role: "user", body: `x-api-key: ${chatSecret}`, createdAt: "invalid-date" },
          { role: "assistant", body: "Réponse", model: "qwen", createdAt: 1700000000000 },
          { role: "assistant", body: "Sans modèle" },
          { role: "system", body: "Note" },
        ],
      });
      expect(chatMd).not.toContain(chatSecret);
      expect(chatMd).toContain("Assistant (qwen)");
      expect(chatMd).toContain("## Système");

      const wfEmpty = buildWorkflowMarkdown({ name: "", modelPolicy: "forbidden", steps: [] });
      expect(wfEmpty).toContain("Workflow sans titre");
      expect(wfEmpty).toContain("Sans appel IA");
      expect(wfEmpty).toContain("Aucune étape");

      const pwSecret = ["pw", "Demo99"].join("");
      const wfFull = buildWorkflowMarkdown({
        name: "Pipeline",
        description: `password=${pwSecret}`,
        modelPolicy: "local_only",
        steps: [
          { id: "s1", label: "Lire", kind: "tool", detail: "détail" },
          { id: "s2", label: "Valider", kind: "gate" },
        ],
        sourceJson: JSON.stringify({ token: `Bearer ${bearerVal}` }),
      });
      expect(wfFull).toContain("Modèle local uniquement");
      expect(wfFull).not.toContain(pwSecret);
      expect(wfFull).not.toContain(bearerVal);

      const wfDefault = buildWorkflowMarkdown({ name: "Défaut", steps: [] });
      expect(wfDefault).toContain("budget borné");

      // Téléchargements Markdown et JSON avec rédaction automatique du jeton Bearer dans le JSON
      const origCreateDesc = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
      const origRevokeDesc = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
      const capturedBlobs: Blob[] = [];
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        writable: true,
        value: vi.fn((blob: Blob) => {
          capturedBlobs.push(blob);
          return "blob:cldut056";
        }),
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        configurable: true,
        writable: true,
        value: vi.fn(),
      });
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
      try {
        expect(downloadMarkdownFile("rapport", "# ok")).toBe(true);
        expect(downloadMarkdownFile("rapport.md", "# ok")).toBe(true);
        expect(downloadJsonFile("export", JSON.stringify({ auth: `Bearer ${bearerVal}` }))).toBe(
          true,
        );
        expect(downloadJsonFile("export.json", "{}")).toBe(true);
      } finally {
        if (origCreateDesc) Object.defineProperty(URL, "createObjectURL", origCreateDesc);
        if (origRevokeDesc) Object.defineProperty(URL, "revokeObjectURL", origRevokeDesc);
      }
      expect(clickSpy).toHaveBeenCalledTimes(4);
      const jsonBlob = capturedBlobs[2];
      expect(jsonBlob).toBeDefined();
      const jsonText = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          resolve(typeof reader.result === "string" ? reader.result : "");
        };
        reader.onerror = () => {
          reject(new Error("FileReader failed"));
        };
        if (jsonBlob) reader.readAsText(jsonBlob);
      });
      expect(jsonText).not.toContain(bearerVal);
      expect(jsonText).toContain("[JETON_MASQUÉ]");
    });
  });

  describe("DiffAndReportPanel.tsx et AgentGovernanceActions.tsx — rendu sûr et décisions ciblées", () => {
    it("cldut_056_diff_and_report_rend_ast_complet_et_neutralise_urls_dangereuses", () => {
      const ast: MarkdownDocumentAst = {
        truncated: true,
        total_nodes: 8,
        blocked_raw_html_count: 1,
        blocked_url_count: 1,
        blocks: [
          { kind: "heading", level: 1, children: [{ kind: "text", text: "H1" }] },
          { kind: "heading", level: 2, children: [{ kind: "text", text: "H2" }] },
          { kind: "heading", level: 3, children: [{ kind: "text", text: "H3" }] },
          {
            kind: "paragraph",
            children: [
              { kind: "strong", children: [{ kind: "text", text: "gras" }] },
              { kind: "soft_break" },
              { kind: "emphasis", children: [{ kind: "text", text: "ital" }] },
              { kind: "hard_break" },
              { kind: "strikethrough", children: [{ kind: "text", text: "barré" }] },
              { kind: "code", text: "fn()" },
              {
                kind: "link",
                href: "https://ovpt.invalid/ok",
                title: "Doc",
                children: [{ kind: "text", text: "Lien sûr" }],
              },
              {
                kind: "link",
                href: "javascript:alert(1)",
                title: null,
                children: [{ kind: "text", text: "Lien piégé" }],
              },
            ],
          },
          {
            kind: "list",
            ordered: true,
            start: 2,
            items: [[{ kind: "paragraph", children: [{ kind: "text", text: "Un" }] }]],
          },
          {
            kind: "list",
            ordered: false,
            start: 1,
            items: [[{ kind: "paragraph", children: [{ kind: "text", text: "Puce" }] }]],
          },
          {
            kind: "blockquote",
            children: [{ kind: "paragraph", children: [{ kind: "text", text: "Citation" }] }],
          },
          { kind: "code_block", language: "ts", code: "const ok = true;" },
          { kind: "thematic_break" },
          {
            kind: "table",
            headers: [[{ kind: "text", text: "Col" }]],
            rows: [[[{ kind: "text", text: "Val" }]]],
          },
        ],
      };

      const { container } = render(
        <DiffAndReportPanel
          diff={null}
          reportAst={ast}
          mode="both"
          diffSubtitle="Sous-titre"
          diffErrorLabel="Erreur diff"
        />,
      );
      expect(screen.getByText("Contenu tronqué au plafond")).toBeInTheDocument();
      expect(screen.getByTestId("diff-error-state")).toHaveTextContent("Erreur diff");
      expect(screen.getByText(/\[URL non sûre neutralisée\]/)).toBeInTheDocument();
      const anchors = container.querySelectorAll("a");
      expect(anchors).toHaveLength(1);
      expect(anchors[0]?.getAttribute("href")).toBe("https://ovpt.invalid/ok");
      expect(anchors[0]?.getAttribute("rel")).toBe("noopener noreferrer");
      expect(container.querySelector("ol")?.getAttribute("start")).toBe("2");
      expect(container.querySelector("table")).not.toBeNull();
      expect(container.querySelector("hr")).not.toBeNull();

      // État erreur rapport et état vide
      cleanup();
      render(
        <DiffAndReportPanel
          diff={null}
          reportAst={null}
          mode="report"
          reportErrorLabel="Rapport KO"
        />,
      );
      expect(screen.getByTestId("report-error-state")).toHaveTextContent("Rapport KO");

      cleanup();
      render(<DiffAndReportPanel diff={null} reportAst={null} mode="both" />);
      expect(screen.getByTestId("diff-empty-state")).toBeInTheDocument();
      expect(screen.getByTestId("report-empty-state")).toBeInTheDocument();
    });

    it("cldut_056_agent_governance_envoie_la_decision_pour_le_bon_agent_et_respecte_les_verrous", () => {
      const { command, submit } = fakeCommand();
      const projectGov: AgentGovernance = {
        status: "active",
        scopeKind: "project",
        scopeId: "proj-42",
        revision: 7,
        reason: "RAS",
        guardPropagationState: "local_only",
      };
      const globalRestriction: AgentGovernance = {
        status: "suspended",
        scopeKind: "global",
        scopeId: "global",
        revision: 2,
        reason: "Audit en cours",
        guardPropagationState: null,
      };

      // Motif vide ou uniquement espaces -> bouton désactivé même avec fresh=true
      const { rerender } = render(
        <AgentGovernanceActions
          agentId="agent-alpha"
          governance={projectGov}
          globalGovernance={globalRestriction}
          command={command}
          fresh={true}
        />,
      );
      expect(screen.getByText(/restriction globale/i)).toBeInTheDocument();
      expect(screen.getByText(/locale uniquement/i)).toBeInTheDocument();
      expect(screen.getByTestId("agent-governance-actions-btn-suspendre-cet-agent")).toBeDisabled();
      const input = screen.getByLabelText(/Motif de la modification/);
      fireEvent.change(input, { target: { value: "   " } });
      expect(screen.getByTestId("agent-governance-actions-btn-suspendre-cet-agent")).toBeDisabled();

      // Données périmées (fresh=false) -> bouton désactivé même avec motif
      fireEvent.change(input, { target: { value: "  Comportement anormal  " } });
      rerender(
        <AgentGovernanceActions
          agentId="agent-alpha"
          governance={projectGov}
          globalGovernance={globalRestriction}
          command={command}
          fresh={false}
        />,
      );
      expect(screen.getByTestId("agent-governance-actions-btn-suspendre-cet-agent")).toBeDisabled();

      // Commande déjà en cours (submitting) -> double-clic bloqué même avec fresh=true et motif
      const lockedCmd = fakeCommand({
        state: { kind: "submitting" } as unknown as ReturnType<typeof useSpaceCommand>["state"],
      });
      rerender(
        <AgentGovernanceActions
          agentId="agent-alpha"
          governance={projectGov}
          globalGovernance={globalRestriction}
          command={lockedCmd.command}
          fresh={true}
        />,
      );
      expect(screen.getByTestId("agent-governance-actions-btn-suspendre-cet-agent")).toBeDisabled();
      fireEvent.click(screen.getByTestId("agent-governance-actions-btn-suspendre-cet-agent"));
      expect(lockedCmd.submit).not.toHaveBeenCalled();

      // Données fraîches -> envoie SuspendSubject ciblé sur agent-alpha, révision 7, projet proj-42
      rerender(
        <AgentGovernanceActions
          agentId="agent-alpha"
          governance={projectGov}
          globalGovernance={globalRestriction}
          command={command}
          fresh={true}
        />,
      );
      fireEvent.click(screen.getByTestId("agent-governance-actions-btn-suspendre-cet-agent"));
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledWith("SuspendSubject", {
        projectId: "proj-42",
        aggregateId: "agent-alpha",
        expectedRevision: 7,
        payload: {
          subject_kind: "agent",
          subject_id: "agent-alpha",
          scope_kind: "project",
          scope_id: "proj-42",
          reason: "Comportement anormal",
        },
      });

      // Agent suspendu sur portée globale -> propose Reprendre (projectId=null) et Révocation
      const suspendedGlobal: AgentGovernance = {
        status: "suspended",
        scopeKind: "global",
        scopeId: "global",
        revision: 9,
        reason: null,
        guardPropagationState: "synced",
      };
      rerender(
        <AgentGovernanceActions
          agentId="agent-beta"
          governance={suspendedGlobal}
          globalGovernance={null}
          command={command}
          fresh={true}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Reprendre cet agent" }));
      expect(submit).toHaveBeenLastCalledWith("ResumeSubject", {
        projectId: null,
        aggregateId: "agent-beta",
        expectedRevision: 9,
        payload: {
          subject_kind: "agent",
          subject_id: "agent-beta",
          scope_kind: "global",
          scope_id: "global",
          reason: "Comportement anormal",
        },
      });

      fireEvent.click(screen.getByRole("button", { name: "Révoquer l’accès de cet agent" }));
      fireEvent.click(screen.getByRole("button", { name: "Confirmer la révocation de cet agent" }));
      expect(submit).toHaveBeenLastCalledWith(
        "RevokeSubject",
        expect.objectContaining({ aggregateId: "agent-beta" }),
      );

      // Agent révoqué -> aucune action de mutation affichée ; governance null -> null
      rerender(
        <AgentGovernanceActions
          agentId="agent-beta"
          governance={{ ...suspendedGlobal, status: "revoked" }}
          globalGovernance={{ ...globalRestriction, status: "revoked" }}
          command={command}
          fresh={true}
        />,
      );
      expect(screen.queryByRole("button", { name: /Suspendre|Reprendre|révocation/i })).toBeNull();

      rerender(
        <AgentGovernanceActions
          agentId="agent-beta"
          governance={null}
          globalGovernance={null}
          command={command}
          fresh={true}
        />,
      );
      expect(screen.queryByLabelText("Accès de cet agent")).toBeNull();
    });
  });
});
