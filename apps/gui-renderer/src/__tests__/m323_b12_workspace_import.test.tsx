// SPDX-License-Identifier: Apache-2.0
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { PersistentWorkspaceStatus, WebAuthStatus } from "../ipc/webBridge";
import { WorkspacesSpace } from "../spaces/WorkspacesSpace";
import { FixtureTransport } from "../test/fixtureTransport";

const PROJECT_ID = "88000002-0000-4000-8000-000000000001";
const WORKSPACE_ID = "88000002-0000-4000-8000-000000000050";
const TENANT_ID = "88000002-0000-4000-8000-000000000051";
const CSRF_TOKEN = "csrf-b12-workspace-files-token";

const persistentWs: PersistentWorkspaceStatus = {
  workspace_id: WORKSPACE_ID,
  tenant_id: TENANT_ID,
  label: "Atelier Persistant",
  return_url: null,
  guardport_mode: "broker_only",
  c14_relay_configured: false,
  model_profile_id: null,
  allow_local_api_keys: false,
  data_workspace_slug: "atelier",
  workspace_dir: "/workspace/atelier",
};

function makeAuthenticatedWebRuntime(
  overrides: Partial<RuntimeContextValue> = {},
): RuntimeContextValue {
  const remoteSession: WebAuthStatus = {
    auth_mode: "persistent_confined_ui",
    authenticated: true,
    actor_label: "operator@example.test",
    read_only: false,
    csrf_token: CSRF_TOKEN,
    unauthenticated_remote_warning: false,
    remote_mode: true,
    secure_context_required_for_clipboard: false,
    capabilities: { secret_write_only: true, remote_oauth: false },
    persistent_workspace: persistentWs,
    k8s_managed_workspace: true,
    workspace_dir: "/workspace/atelier",
    storage_limit_mib: 64,
    storage_used_bytes: 1024 * 1024,
  };
  return {
    runtimeMode: "web",
    sseConnected: true,
    allowLocalApiKeys: false,
    hasNativeSecretChannel: false,
    hasAifmConfigured: false,
    localOnlyEnforced: false,
    openrouterFreeOnly: false,
    remoteSession,
    persistentWorkspace: persistentWs,
    dataWorkspaceScope: null,
    scribePublicUrl: null,
    openProviderWizard: () => {},
    openWorkflowWizard: () => {},
    openQuickModelSwitch: () => {},
    openSecurityGuard: () => {},
    openDiffWorkspace: () => {},
    openTerminalActivity: () => {},
    ...overrides,
  };
}

function makeTransport() {
  const q = (result: unknown) => ({
    result,
    request_id: "88000002-0000-4000-8000-000000000090",
    watermark: null,
  });
  return new FixtureTransport({
    queries: {
      ListProjects: q([{ project_id: PROJECT_ID, name: "Atelier", repositories: [] }]),
      ListWorkspaces: q({
        items: [
          {
            workspace_id: WORKSPACE_ID,
            project_id: PROJECT_ID,
            root_path: "/workspace/atelier",
            kind: "directory",
            status: "active",
            repo_id: null,
            worktree_id: null,
          },
        ],
        next_cursor: null,
      }),
      GetWorkspaceDiff: q({}),
    },
  });
}

function requestUrlToString(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

type CapturedWorkspaceUpload = {
  readonly headers: Headers;
  readonly credentials: RequestCredentials | undefined;
  readonly body: {
    readonly files: readonly { readonly name: string; readonly content_base64: string }[];
  };
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("M323-EFG-B12 — Persistance serveur des fichiers importés dans WorkspacesSpace", () => {
  it("envoie un vrai POST /api/v1/workspace/files avec base64 réel + X-Unleash-CSRF et met à jour liste persistée et jauge", async () => {
    const user = userEvent.setup();
    const serverFiles: { name: string; size_bytes: number; modified_at: string }[] = [];
    let storageUsedBytes = 1024 * 1024;
    const capturedPosts: CapturedWorkspaceUpload[] = [];

    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const url = requestUrlToString(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/v1/workspace/files") && method === "GET") {
        return Promise.resolve(
          Response.json({
            workspace_dir: "/workspace/atelier",
            files: serverFiles,
            storage_used_bytes: storageUsedBytes,
            storage_limit_mib: 64,
          }),
        );
      }
      if (url.endsWith("/api/v1/workspace/files") && method === "POST") {
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        const parsed = JSON.parse(rawBody) as CapturedWorkspaceUpload["body"];
        capturedPosts.push({
          headers: new Headers(init?.headers),
          credentials: init?.credentials,
          body: parsed,
        });
        for (const item of parsed.files) {
          serverFiles.push({
            name: item.name,
            size_bytes: 2 * 1024 * 1024,
            modified_at: "2027-01-02T17:00:00Z",
          });
        }
        storageUsedBytes = 6 * 1024 * 1024;
        return Promise.resolve(
          Response.json({
            workspace_dir: "/workspace/atelier",
            imported: parsed.files.map((item) => item.name),
            files: serverFiles,
            storage_used_bytes: storageUsedBytes,
            storage_limit_mib: 64,
          }),
        );
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <RuntimeContext.Provider value={makeAuthenticatedWebRuntime()}>
        <WorkspacesSpace transport={makeTransport()} />
      </RuntimeContext.Provider>,
    );

    await user.click(await screen.findByTestId("workspaces-btn-item-l1060"));
    const input = screen.getByTestId("workspace-inline-import-input");
    const textFile = new File(["Contenu réel vérifié €!"], "rapport-q4.txt", {
      type: "text/plain",
    });
    const binaryBytes = new Uint8Array([0x00, 0x01, 0x7f, 0xfe, 0xff]);
    const binaryFile = new File([binaryBytes], "sample.bin", {
      type: "application/octet-stream",
    });
    await user.upload(input, [textFile, binaryFile]);

    await waitFor(() => {
      const list = screen.getByTestId("workspace-persisted-files-list");
      expect(list).toHaveTextContent("rapport-q4.txt");
      expect(list).toHaveTextContent("sample.bin");
    });

    expect(capturedPosts).toHaveLength(1);
    const post = capturedPosts[0];
    expect(post).toBeDefined();
    expect(post?.headers.get("X-Unleash-CSRF")).toBe(CSRF_TOKEN);
    expect(post?.headers.get("Content-Type")).toBe("application/json");
    expect(post?.credentials).toBe("same-origin");
    expect(post?.body.files).toHaveLength(2);

    const uploadedText = post?.body.files[0];
    expect(uploadedText?.name).toBe("rapport-q4.txt");
    const decodedText = new TextDecoder().decode(
      Uint8Array.from(atob(uploadedText?.content_base64 ?? ""), (ch) => ch.charCodeAt(0)),
    );
    expect(decodedText).toBe("Contenu réel vérifié €!");

    const uploadedBinary = post?.body.files[1];
    expect(uploadedBinary?.name).toBe("sample.bin");
    const decodedBinary = Array.from(
      Uint8Array.from(atob(uploadedBinary?.content_base64 ?? ""), (ch) => ch.charCodeAt(0)),
    );
    expect(decodedBinary).toEqual([0x00, 0x01, 0x7f, 0xfe, 0xff]);

    expect(screen.getByTestId("workspace-inline-import-status")).toHaveTextContent(
      "rapport-q4.txt, sample.bin",
    );
    expect(screen.queryByTestId("workspace-inline-import-error")).toBeNull();
    expect(
      within(screen.getByTestId("persistent-workspace-storage-gauge")).getByRole("progressbar"),
    ).toHaveAttribute("value", "6");
  });

  it("restaure la liste persistée après démontage et remontage (F5 simulé) via GET /api/v1/workspace/files", async () => {
    const persisted = [
      { name: "budget-2027.csv", size_bytes: 524288, modified_at: "2027-01-02T17:05:00Z" },
      { name: "notes.md", size_bytes: 4096, modified_at: "2027-01-02T17:06:00Z" },
    ];
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const url = requestUrlToString(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/v1/workspace/files") && method === "GET") {
        expect(init?.credentials).toBe("same-origin");
        return Promise.resolve(
          Response.json({
            workspace_dir: "/workspace/atelier",
            files: persisted,
            storage_used_bytes: 9 * 1024 * 1024,
            storage_limit_mib: 64,
          }),
        );
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = render(
      <RuntimeContext.Provider value={makeAuthenticatedWebRuntime()}>
        <WorkspacesSpace transport={makeTransport()} />
      </RuntimeContext.Provider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("workspace-persisted-files-list")).toHaveTextContent(
        "budget-2027.csv",
      );
    });
    first.unmount();

    // Simule un rechargement F5 (composant remonté à froid)
    render(
      <RuntimeContext.Provider value={makeAuthenticatedWebRuntime()}>
        <WorkspacesSpace transport={makeTransport()} />
      </RuntimeContext.Provider>,
    );
    await waitFor(() => {
      const list = screen.getByTestId("workspace-persisted-files-list");
      expect(list).toHaveTextContent("budget-2027.csv");
      expect(list).toHaveTextContent("notes.md");
    });
    expect(
      within(screen.getByTestId("persistent-workspace-storage-gauge")).getByRole("progressbar"),
    ).toHaveAttribute("value", "9");
    expect(
      fetchMock.mock.calls.filter(
        ([input, init]) =>
          requestUrlToString(input).endsWith("/api/v1/workspace/files") &&
          (init?.method ?? "GET").toUpperCase() === "GET",
      ),
    ).toHaveLength(2);
  });

  it("affiche workspace-inline-import-error (role=alert) et zéro faux succès sur rejet HTTP 413 et 500", async () => {
    const user = userEvent.setup();
    let nextStatus = 413;
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const url = requestUrlToString(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/v1/workspace/files") && method === "GET") {
        return Promise.resolve(
          Response.json({
            workspace_dir: "/workspace/atelier",
            files: [],
            storage_used_bytes: 1024 * 1024,
            storage_limit_mib: 64,
          }),
        );
      }
      if (url.endsWith("/api/v1/workspace/files") && method === "POST") {
        return Promise.resolve(
          Response.json(
            { detail: nextStatus === 413 ? "Fichier trop volumineux" : "Erreur interne serveur" },
            { status: nextStatus },
          ),
        );
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <RuntimeContext.Provider value={makeAuthenticatedWebRuntime()}>
        <WorkspacesSpace transport={makeTransport()} />
      </RuntimeContext.Provider>,
    );

    await user.click(await screen.findByTestId("workspaces-btn-item-l1060"));
    const input = screen.getByTestId("workspace-inline-import-input");

    // 1. Rejet HTTP 413
    fireEvent.change(input, {
      target: { files: [new File(["x".repeat(64)], "trop-gros.bin")] },
    });
    await waitFor(() => {
      const alert = screen.getByTestId("workspace-inline-import-error");
      expect(alert).toHaveAttribute("role", "alert");
      expect(alert).toHaveTextContent("Fichier trop volumineux");
    });
    expect(screen.queryByTestId("workspace-persisted-files-list")).toBeNull();
    expect(screen.getByTestId("workspace-inline-import-status")).not.toHaveTextContent(
      /préparé|jauge actualisée/i,
    );
    expect(
      within(screen.getByTestId("persistent-workspace-storage-gauge")).getByRole("progressbar"),
    ).toHaveAttribute("value", "1");

    // 2. Rejet HTTP 500
    nextStatus = 500;
    fireEvent.change(input, {
      target: { files: [new File(["hello"], "panne.txt")] },
    });
    await waitFor(() => {
      const alert = screen.getByTestId("workspace-inline-import-error");
      expect(alert).toHaveAttribute("role", "alert");
      expect(alert).toHaveTextContent("Erreur interne serveur");
    });
    expect(screen.queryByTestId("workspace-persisted-files-list")).toBeNull();
    expect(screen.getByTestId("workspace-inline-import-status")).not.toHaveTextContent(
      /préparé|jauge actualisée/i,
    );
  });

  it("refuse fail-closed hors mode web sans faux succès", async () => {
    const user = userEvent.setup();
    render(
      <RuntimeContext.Provider value={makeAuthenticatedWebRuntime({ runtimeMode: "tauri" })}>
        <WorkspacesSpace transport={makeTransport()} />
      </RuntimeContext.Provider>,
    );

    await user.click(await screen.findByTestId("workspaces-btn-item-l1060"));
    const input = screen.getByTestId("workspace-inline-import-input");
    fireEvent.change(input, {
      target: { files: [new File(["offline"], "local.txt")] },
    });
    const alert = await screen.findByTestId("workspace-inline-import-error");
    expect(alert).toHaveAttribute("role", "alert");
    expect(screen.queryByTestId("workspace-persisted-files-list")).toBeNull();
    expect(screen.getByTestId("workspace-inline-import-status")).not.toHaveTextContent(
      /préparé|jauge actualisée/i,
    );
  });
});
