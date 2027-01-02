// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
import { setActiveLocale } from "../i18n";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
const id = "24000000-0000-4000-8000-000000000001";
const other = "24000000-0000-4000-8000-000000000002";
const project = "24000000-0000-4000-8000-000000000003";
const q = (result: unknown) => ({ request_id: "local", watermark: null, result });
const ack = (req: GuiCommandInput): CommandReceipt => ({
  receipt_id: other,
  command_id: req.command_id,
  aggregate_id: req.aggregate_id,
  accepted_at: "2026-12-27T12:00:00Z",
  new_revision: 1,
  operation_id: null,
  state: "completed",
  event_cursor: { stream_id: project, sequence: 1 },
  result_ref: null,
});
const el = (s: string) => screen.getByTestId(s);
const click = async (s: string) => {
  const target = await screen.findByTestId(s);
  await act(async () => {
    fireEvent.click(target);
    await Promise.resolve();
  });
};
const change = (s: string, v: string) => fireEvent.change(el(s), { target: { value: v } });
afterEach(() => {
  vi.useRealTimers();
  setActiveLocale("fr");
});
import { ChatSpace } from "../spaces/ChatSpace";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import type { ReactNode, ComponentProps } from "react";
import { beforeEach } from "vitest";
const box = "chat-composer-input",
  send = "chat-composer-send";
const hit = (suffix: string) => click("chat-btn-" + suffix);
const model = {
  profile_id: id,
  profile_version: 7,
  profile_version_ref: "provider-profile:" + id + ":7",
  configuration_digest: "sha256:" + "a".repeat(64),
  configuration_receipt_id: other,
  provider_kind: "ollama",
  model: "Vega",
  data_locality: "local_only",
  qualification: "qualified",
  observations: [],
};
const profiles = {
  ReadSettings: q({}),
  ListProviderProfiles: q({ profiles: [model], next_after_profile_id: null }),
  GetProviderProfile: q(model),
};
const cid = "22000000-0000-4000-8000-000000000033";
const mid = "22000000-0000-4000-8000-000000000044";
const summary = {
  conversation_id: cid,
  project_id: project,
  title: "Fil Atlas",
  state: "open",
  revision: 2,
  created_at_ms: 1798761600000,
  updated_at_ms: 1798761622000,
};
const row = (text: string, id = mid) => ({
  message_id: id,
  author: "human",
  body: text,
  created_at_ms: 1798761622000,
  attachments: [],
});
const page = (items: unknown[], next_cursor: string | null = null) => q({ items, next_cursor });
const detail = (more = {}) =>
  q({
    conversation: summary,
    messages: [row("Début de conversation")],
    assistant_turns: [],
    next_cursor: null,
    ...more,
  });
const netless = (v: unknown) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json(v))),
  );
function Hosted({ children }: { children: ReactNode }) {
  const runtime = useRuntimeContext();
  return (
    <RuntimeContext.Provider
      value={{
        ...runtime,
        runtimeMode: "web",
        persistentWorkspace: {
          workspace_id: project,
          tenant_id: other,
          label: "Atlas",
          return_url: null,
          guardport_mode: "local",
          c14_relay_configured: false,
          model_profile_id: null,
          allow_local_api_keys: false,
        },
        allowLocalApiKeys: false,
        scribePublicUrl: "https://scribe.example.invalid",
      }}
    >
      {children}
    </RuntimeContext.Provider>
  );
}
beforeEach(() => {
  window.history.replaceState(null, "", "/chat");
  window.sessionStorage.clear();
  window.localStorage.clear();
  netless({ models: [], skills: [] });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/chat");
});
function chat(
  bus: FixtureTransport,
  custom: Partial<ComponentProps<typeof ChatSpace>> = {},
  hosted = false,
) {
  const configure = vi.fn(),
    navigate = vi.fn(),
    create = vi.fn(),
    dismiss = vi.fn();
  const view = (extra = {}) => (
    <ChatSpace
      transport={bus}
      projectId={project}
      onConfigureModel={configure}
      onOpenJourney={navigate}
      onCreateProject={create}
      onDismissHectorHandoff={dismiss}
      {...custom}
      {...extra}
    />
  );
  const dom = render(hosted ? <Hosted>{view()}</Hosted> : view());
  return {
    configure,
    navigate,
    create,
    dismiss,
    bus,
    dom,
    rerender: (p: object) => {
      dom.rerender(hosted ? <Hosted>{view(p)}</Hosted> : view(p));
    },
  };
}
import * as markdown from "../utils/markdownExport";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const turn = {
  turn_id: other,
  state: "failed",
  message_id: mid,
  invocation_id: other,
  profile_id: id,
  profile_version: 7,
  model_id: "Vega",
  data_locality: "local_only",
  reason: "budget_exhausted",
};
function thread(
  load: (r: import("../ipc/types").GuiQueryInput) => ReturnType<typeof q> = () => detail(),
  hosted = false,
) {
  sessionStorage.setItem("unleash.chat.thread." + project, cid);
  const bus = new FixtureTransport({
    queries: { ...profiles, ListConversations: page([summary]), GetConversation: load },
    commands: { SendHumanMessage: (r) => ({ ...ack(r), state: "rejected" }) },
  });
  const x = chat(bus, {}, hosted);
  return {
    ...x,
    reads: () => bus.queries("GetConversation").map((c) => c.request.payload.opaque_cursor),
  };
}
it("T01 [116,113,120] · Échec initial puis échec de rafraîchissement, conservation du dernier contenu et relecture ciblée", async () => {
  let offline = true,
    message = "Atlas v1";
  const x = thread(() => {
    if (offline) throw new Error("Indisponible");
    return detail({ messages: [row(message)] });
  });
  await screen.findByTestId("chat-query-item-l2139-error");
  offline = false;
  await click("chat-query-item-l2139-retry");
  expect(screen.getByText("Atlas v1")).toBeVisible();
  offline = true;
  await hit("actualiser");
  expect(screen.getByText("Atlas v1")).toBeVisible();
  expect(el("chat-query-item-l2271-error")).toBeVisible();
  offline = false;
  message = "Atlas v2";
  await click("chat-query-item-l2271-retry");
  expect(screen.getByText("Atlas v2")).toBeVisible();
  expect(screen.queryByText("Atlas v1")).toBeNull();
  expect(x.reads()).toEqual(["tail", undefined, "tail", "tail", undefined, "tail"]);
});
it("T02 [118,119] · Un premier chargement de page ancienne échoue, la reprise garde le curseur et ajoute le bon texte", async () => {
  let bad = true;
  const x = thread((r) => {
    if (r.payload.opaque_cursor === "tail") return detail({ next_cursor: "tail_before_1" });
    if (bad) throw new Error("Page absente");
    return detail({ messages: [row("Origine", other)] });
  });
  await hit("chargement-des-messages-prec");
  expect(el("chat-older-pages-error")).toBeVisible();
  expect(screen.getByText("Début de conversation")).toBeVisible();
  bad = false;
  await hit("retry");
  expect(screen.getByText("Origine")).toBeVisible();
  expect(screen.queryByTestId("chat-older-pages-error")).toBeNull();
  expect(x.reads()).toEqual(["tail", "tail_before_1", "tail_before_1"]);
});
it("T03 [118] · L’affichage de plus de quarante lignes locales ne redemande aucune page au service", async () => {
  const x = thread(() =>
    detail({
      messages: Array.from({ length: 42 }, (_, i) =>
        row("Texte n°" + String(i), "question-" + String(i)),
      ),
    }),
  );
  await screen.findByText("Texte n°41");
  expect(screen.queryByText("Texte n°0")).toBeNull();
  await hit("chargement-des-messages-prec");
  expect(screen.getByText("Texte n°0")).toBeVisible();
  expect(x.reads()).toEqual(["tail"]);
});
it("T04 [93,100] · Un curseur cyclique ne crée aucun fichier, le rejeu transmet le texte antérieur dédoublonné puis le plus récent", async () => {
  let repeat = true;
  const x = thread((r) =>
    r.payload.opaque_cursor === "tail"
      ? detail({ next_cursor: "tail_before_1" })
      : detail({
          messages: [row("Origine", other), row("Doublon")],
          next_cursor: repeat ? "tail_before_1" : null,
        }),
  );
  const download = vi.spyOn(markdown, "downloadMarkdownFile").mockReturnValue(true);
  await click("chat-export-markdown");
  expect(el("chat-export-error")).toBeVisible();
  expect(download).not.toHaveBeenCalled();
  expect(x.reads()).toEqual(["tail", "tail_before_1"]);
  repeat = false;
  await hit("reessayer-l-export");
  expect(download).toHaveBeenCalledOnce();
  const [filename, content] = must(download.mock.calls[0]);
  expect(filename).toMatch(/\.md$/);
  expect(content).toMatch(/Origine[\s\S]+Début de conversation/);
  expect(content).not.toContain("Doublon");
  expect(screen.queryByTestId("chat-export-error")).toBeNull();
});
it("T05 [93,100] · Un changement de projet ou d’identité pendant la pagination interdit le téléchargement", async () => {
  let foreign = true;
  thread((r) =>
    r.payload.opaque_cursor === "tail"
      ? detail({ next_cursor: "tail_before_1" })
      : detail({
          conversation: {
            ...summary,
            project_id: foreign ? other : project,
            conversation_id: foreign ? cid : other,
          },
        }),
  );
  const download = vi.spyOn(markdown, "downloadMarkdownFile").mockReturnValue(true);
  await click("chat-export-markdown");
  expect(el("chat-export-error")).toBeVisible();
  foreign = false;
  await hit("reessayer-l-export");
  expect(el("chat-export-error")).toBeVisible();
  expect(download).not.toHaveBeenCalled();
});
it("T06 [114,115] · Un fil mission s’ouvre en consultation puis la réponse inline cible le fil et la navigation la mission", async () => {
  const x = thread(() => detail({ conversation: { ...summary, mission_id: other } }));
  await screen.findByTestId("chat-mission-thread-banner");
  expect(el(box)).not.toBeVisible();
  await click("chat-mission-reply-inline");
  await waitFor(() => {
    expect(el(box)).toHaveFocus();
  });
  change(box, "Réponse à la mission");
  await click(send);
  expect(x.bus.commands("SendHumanMessage")[0]?.request).toMatchObject({
    aggregate_id: cid,
    payload: { body: "Réponse à la mission" },
  });
  const nav = vi.fn();
  window.addEventListener("popstate", nav, { once: true });
  await click("chat-open-mission-btn");
  expect(nav).toHaveBeenCalledOnce();
  expect(window.location.href).toContain(other);
  expect(window.location.href).toContain("missionExchanges=1");
  expect(x.navigate).toHaveBeenCalledWith("conversations");
});
const retry = "chat-turn-status-btn-reprendre-cette-question";
it("T07 [117,137] · Un brouillon distinct déclenche confirmation, annulation puis reprise explicite sans envoi et restauration", async () => {
  const x = thread(() => detail({ assistant_turns: [turn] }));
  await screen.findByTestId(retry);
  change(box, "Brouillon de travail");
  await click(retry);
  expect(el("chat-retry-replace-confirm")).toBeVisible();
  await click("chat-retry-replace-confirm-cancel");
  expect(el(box)).toHaveValue("Brouillon de travail");
  await click(retry);
  await click("chat-retry-replace-confirm-confirm");
  expect(el(box)).toHaveValue("Début de conversation");
  await hit("restaurer-le-brouillon-prece");
  expect(el(box)).toHaveValue("Brouillon de travail");
  expect(x.bus.commands("SendHumanMessage")).toHaveLength(0);
});
it("T08 [117] · Reprendre sans texte initial reste éditable, le renvoi direct garde les pièces de la question", async () => {
  const refs = [{ kind: "file", id: "doc-atlas" }];
  const x = thread(() =>
    detail({
      messages: [{ ...row("Début de conversation"), attachments: refs }],
      assistant_turns: [turn],
    }),
  );
  await click(retry);
  expect(el(box)).toHaveValue("Début de conversation");
  expect(screen.queryByTestId("chat-retry-replace-confirm")).toBeNull();
  await click("chat-turn-retry-direct");
  expect(x.bus.commands("SendHumanMessage")[0]?.request).toMatchObject({
    aggregate_id: cid,
    expected_revision: 2,
    payload: { body: "Début de conversation", attachments: refs },
  });
});
function publish() {
  let finish!: () => void;
  const payloads: Array<Record<string, unknown>> = [];
  const link = vi.fn(async (url: unknown, init?: RequestInit) => {
    if (String(url).includes("PublishArtifactToDam")) {
      payloads.push(
        JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>,
      );
      return new Promise<Response>((resolve) => {
        finish = () => {
          resolve(
            Response.json({
              status: "published",
              title: "Fil Atlas",
              asset_id: "atlas-45",
              dam_workspace_id: "atlas",
            }),
          );
        };
      });
    }
    return Response.json({ models: [], skills: [] });
  });
  vi.stubGlobal("fetch", link);
  const x = thread(() => detail(), true);
  return {
    ...x,
    payloads,
    release: async () =>
      act(async () => {
        finish();
        await Promise.resolve();
      }),
  };
}
it("T09 [99,112] · Une publication en mémoire désactive le double clic et produit un lien Scribe pour le bon contenu", async () => {
  const x = publish();
  await click("chat-publish-dam-btn");
  expect(el("chat-publish-dam-btn")).toBeDisabled();
  await click("chat-publish-dam-btn");
  expect(x.payloads).toHaveLength(1);
  expect(x.payloads[0]?.content_markdown).toContain("Début de conversation");
  await x.release();
  expect(el("chat-dam-publish-status")).toHaveTextContent("atlas-45");
  const anchor = el("chat-dam-open-scribe"),
    open = vi.fn();
  anchor.addEventListener("click", (ev) => {
    ev.preventDefault();
    open(new URL((ev.target as HTMLAnchorElement).href));
  });
  fireEvent.click(anchor);
  expect(open).toHaveBeenCalledOnce();
  const url = must(open.mock.calls[0])[0] as URL;
  expect(url.hostname).toBe("scribe.example.invalid");
  expect(url.href).toContain("atlas");
});
for (const [tag, late] of [
  ["T10", false],
  ["T11", true],
] as const)
  it(
    tag + " [112] · La confirmation DAM appartient au fil publié, réponse tardive " + String(late),
    async () => {
      const x = publish();
      await click("chat-publish-dam-btn");
      expect(x.payloads).toHaveLength(1);
      if (!late) {
        await x.release();
        expect(el("chat-dam-publish-status")).toHaveTextContent("atlas-45");
      }
      await hit("nouvelle-question");
      if (late) await x.release();
      expect(screen.queryByTestId("chat-publish-dam-btn")).toBeNull();
      expect(screen.queryByTestId("chat-dam-publish-status")?.textContent ?? "").not.toContain(
        "atlas-45",
      );
    },
  );
