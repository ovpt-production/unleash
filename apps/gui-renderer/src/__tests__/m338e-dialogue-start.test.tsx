// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
import { setActiveLocale } from "../i18n";
const other = "24000000-0000-4000-8000-000000000002";
const project = "24000000-0000-4000-8000-000000000003";
const q = (result: unknown) => ({ request_id: "local", watermark: null, result });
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

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const box = "chat-composer-input",
  send = "chat-composer-send";
const hit = (suffix: string) => click("chat-btn-" + suffix);
const quick = (suffix: string) => "chat-quickstart-" + suffix;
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
const empty = {
  ListConversations: page([]),
  ListProviderProfiles: q({ profiles: [], next_after_profile_id: null }),
  ReadSettings: q({}),
};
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
function start(opts = {}) {
  return chat(new FixtureTransport({ queries: empty }), {
    unifiedMode: true,
    projectId: null,
    ...opts,
  });
}
it("J01 [102,103,104] · J0 sans modèle, configuration puis fermeture persistante du guide et réouverture avant fermeture", async () => {
  const x = start();
  await hit("gerer-les-profils-de-modeles");
  expect(x.configure).toHaveBeenCalledOnce();
  expect(el(quick("step-project"))).toHaveAttribute("data-done", "false");
  await click(quick("toggle"));
  expect(screen.queryByTestId(quick("step-project"))).toBeNull();
  await click(quick("toggle"));
  expect(el(quick("step-prompt"))).toBeVisible();
  await click(quick("dismiss"));
  expect(screen.queryByTestId("chat-j0-quickstart")).toBeNull();
  expect(window.localStorage.getItem("ovpt.unleash.chatQuickstart.dismissed")).toBe("1");
  x.dom.unmount();
  start();
  expect(screen.queryByTestId("chat-j0-quickstart")).toBeNull();
});
it("J02 [105,106,110,111] · Les trois étapes du guide ciblent sélecteur externe, création, compositeur et workflows", async () => {
  const pick = vi.fn();
  render(
    <button data-testid="shell-context-trigger" onClick={pick}>
      Projets
    </button>,
  );
  const x = start();
  await hit("step1-cta-choose");
  expect(pick).toHaveBeenCalledOnce();
  expect(el("shell-context-trigger")).toHaveFocus();
  await hit("step1-cta-create");
  expect(x.create).toHaveBeenCalledOnce();
  await hit("step2-cta");
  expect(el(box)).toHaveFocus();
  change(box, "Préparer un brouillon");
  expect(el(quick("step-prompt"))).toHaveAttribute("data-done", "true");
  await hit("step3-cta-workflows");
  expect(x.navigate).toHaveBeenCalledWith("workflows");
});
it("J03 [105] · Sans bouton de contexte, le champ de sélection reçoit la demande avant le repli création", async () => {
  const pick = vi.fn(),
    field = render(
      <div data-tour="unleash-context-bar">
        <input onClick={pick} />
      </div>,
    ),
    x = start();
  await hit("step1-cta-choose");
  expect(pick).toHaveBeenCalledOnce();
  expect(field.container.querySelector("input")).toHaveFocus();
  field.unmount();
  await hit("step1-cta-choose");
  expect(x.create).toHaveBeenCalledOnce();
});
it("J04 [107,108,109] · Nom élagué et une seule création en vol même après soumission répétée", async () => {
  let finish!: () => void;
  const save = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const x = start({ onCreateProjectInline: save });
  const input = quick("inline-project-input"),
    form = el(quick("inline-project-form")),
    submit = quick("inline-project-submit");
  change(input, "   ");
  expect(el(submit)).toBeDisabled();
  fireEvent.submit(form);
  expect(save).not.toHaveBeenCalled();
  change(input, "  Atlas FR   ");
  expect(el(submit)).toBeEnabled();
  await click(submit);
  expect(el(input)).toBeDisabled();
  fireEvent.submit(form);
  expect(save.mock.calls).toEqual([["Atlas FR"]]);
  await act(async () => {
    finish();
    await Promise.resolve();
  });
  expect(el(input)).toHaveValue("");
  expect(el(input)).toBeEnabled();
  x.rerender({ projectId: project });
  expect(
    screen.getAllByTestId(quick("step-project")).find((e) => !e.closest("[hidden]")),
  ).toHaveAttribute("data-done", "true");
  expect(el(input)).not.toBeVisible();
});
const suggest = async () => {
  const btn = must(
    screen.getAllByTestId("chat-btn-item-l1789").find((b) => b.dataset.action === "prefill"),
  );
  await act(async () => {
    fireEvent.click(btn);
    await Promise.resolve();
  });
};
it("J05 [101,123,124,125,126] · Suggestion sans perte du brouillon original, annuler, ajouter, restaurer, remplacer et restaurer", async () => {
  const x = start();
  await suggest();
  const suggestion = (el(box) as HTMLTextAreaElement).value;
  expect(suggestion.trim().length).toBeGreaterThan(10);
  change(box, "Mon brouillon  ");
  await suggest();
  expect(el("chat-suggestion-confirm")).toBeVisible();
  await hit("annuler");
  expect(el(box)).toHaveValue("Mon brouillon  ");
  expect(el(box)).toHaveFocus();
  await suggest();
  await hit("ajouter-a-la-suite");
  expect(el(box)).toHaveValue("Mon brouillon\n" + suggestion);
  await hit("restaurer-le-brouillon-prece");
  expect(el(box)).toHaveValue("Mon brouillon  ");
  await suggest();
  await hit("remplacer-le-texte");
  expect(el(box)).toHaveValue(suggestion);
  await hit("restaurer-le-brouillon-prece");
  expect(el(box)).toHaveValue("Mon brouillon  ");
  for (const btn of screen
    .getAllByTestId("chat-btn-item-l1789")
    .filter((b) => b.dataset.action === "navigate"))
    fireEvent.click(btn);
  expect(x.navigate).toHaveBeenCalledWith("workflows");
  expect(x.navigate).toHaveBeenCalledWith("conversations");
  expect(el(box)).toHaveValue("Mon brouillon  ");
  expect(x.bus.commands("SendHumanMessage")).toHaveLength(0);
});
it("J06 [97,98] · La reprise Hector respecte le brouillon, livre un retour vers la mission et se ferme sans envoi", async () => {
  const url = "https://hector.example.invalid/missions/" + cid;
  const handoff = { missionId: cid, prompt: "Synthèse de la mission", returnUrl: url, nonce: 11 };
  const x = start({ hectorHandoff: handoff });
  expect(el(box)).toHaveValue(handoff.prompt);
  const link = el("hector-handoff-return-link"),
    chosen = vi.fn();
  link.addEventListener("click", (ev) => {
    ev.preventDefault();
    chosen((ev.currentTarget as HTMLAnchorElement).href);
  });
  fireEvent.click(link);
  expect(chosen).toHaveBeenCalledWith(url);
  change(box, "Brouillon métier");
  x.rerender({ hectorHandoff: { ...handoff, prompt: "Autre demande", nonce: 12 } });
  expect(el(box)).toHaveValue("Brouillon métier");
  await hit("close");
  expect(x.dismiss).toHaveBeenCalledOnce();
  x.rerender({ hectorHandoff: null });
  expect(screen.queryByTestId("hector-handoff-banner")).toBeNull();
  expect(el(box)).toHaveValue("Brouillon métier");
});
it("J07 [91,92,94,95] · Historique étroit, Échap et bouton extérieur, choix du fil puis nouvelle question", async () => {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((media: string) => ({
      matches: media.includes("max-width: 1023"),
      media,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  );
  const x = chat(
    new FixtureTransport({
      queries: { ...empty, ListConversations: page([summary]), GetConversation: detail() },
    }),
  );
  for (const key of ["escape", "scrim", "select"]) {
    await hit("historique");
    expect(el("chat-history-mobile-drawer")).toBeVisible();
    expect(el("chat-nav-nouvelle-question-exporter-l")).toHaveAttribute("inert");
    if (key === "escape") await userEvent.keyboard("{Escape}");
    if (key === "scrim") await hit("fermer-l-historique");
    if (key === "select") await click("chat-history-btn-history-project-badge");
    expect(screen.queryByTestId("chat-history-mobile-drawer")).toBeNull();
  }
  expect(x.bus.queries("GetConversation").at(-1)?.request.payload.conversation_id).toBe(cid);
  expect(sessionStorage.getItem("unleash.chat.thread." + project)).toBe(cid);
  await hit("nouvelle-question");
  expect(sessionStorage.getItem("unleash.chat.thread." + project)).toBeNull();
  expect(screen.queryByTestId("chat-export-markdown")).toBeNull();
});
it("J08 [127,129] · Une erreur locale de catalogue se résout par relecture, activation de la compétence exacte et retrait", async () => {
  window.history.replaceState(null, "", "/chat?keep=q&skill=skill.atlas");
  let bad = true;
  const load = vi.fn(async () => {
    await Promise.resolve();
    if (bad) throw new Error("Hors ligne");
    return Response.json({
      skills: [
        {
          id: "skill.atlas",
          name: "Synthèse",
          version: "2.4.0",
          description: "Plan",
          markdown: "# Plan",
          source: "aifm",
          triggers: [],
        },
      ],
      count: 1,
      source: "aifm",
      enterprise_managed: true,
    });
  });
  vi.stubGlobal("fetch", load);
  start({ projectId: project });
  await screen.findByTestId("chat-skill-issue-banner");
  bad = false;
  await hit("retry-2");
  expect(load).toHaveBeenCalledTimes(2);
  expect(el("chat-active-skill-banner")).toHaveTextContent(/Synthèse/);
  expect(window.location.search).toBe("?keep=q");
  await hit("retirer-2");
  expect(screen.queryByTestId("chat-active-skill-banner")).toBeNull();
  expect(el(box)).toBeEnabled();
});
it("J09 [128] · Une compétence absente peut être retirée sans perdre les autres paramètres ni le brouillon", async () => {
  window.history.replaceState(null, "", "/chat?skill=skill.absente&keep=z");
  start({ projectId: project });
  change(box, "Brouillon");
  await screen.findByTestId("chat-skill-issue-banner");
  await hit("retirer");
  expect(window.location.search).toBe("?keep=z");
  expect(el(box)).toHaveValue("Brouillon");
  expect(screen.queryByTestId("chat-skill-issue-banner")).toBeNull();
});
it("J10 [136] · Catalogue entreprise vide, ouverture manuelle du choix des modèles sans envoi", async () => {
  netless({
    source: "aifm_c14",
    fetched_at: "2026-12-26T10:30:00Z",
    policy_locked: true,
    default_model_id: null,
    models: [],
  });
  const x = chat(new FixtureTransport({ queries: empty }), {}, true);
  await hit("ouvrir-les-modeles");
  expect(screen.getByRole("dialog")).toBeVisible();
  expect(el(send)).toBeDisabled();
  expect(x.bus.commands("SendHumanMessage")).toHaveLength(0);
});

it("J11 · Après bascule de projet, un sélecteur d’action du guide reste univoque dans la page", () => {
  const x = start();
  expect(screen.getAllByTestId(quick("dismiss"))).toHaveLength(1);
  x.rerender({ projectId: project });
  expect(
    screen.getAllByTestId(quick("dismiss")).filter((e) => !e.closest("[hidden]")),
  ).toHaveLength(1);
  expect(screen.getAllByTestId(quick("dismiss"))).toHaveLength(1);
});
