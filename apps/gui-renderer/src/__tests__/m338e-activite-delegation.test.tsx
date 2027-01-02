// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { AgentDelegationForm } from "../spaces/AgentDelegationForm";
import { FixtureTransport } from "../test/fixtureTransport";
const id = (n: number) => "88000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1);
const q = (result: unknown) => ({ result, request_id: id(90), watermark: null });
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

const mock = () => ({
  state: { kind: "idle" } as const,
  submit: vi
    .fn<
      (
        operation: string,
        options?: {
          projectId?: string | null;
          aggregateId?: string;
          expectedRevision?: number;
          payload?: Record<string, unknown>;
        },
      ) => Promise<boolean>
    >()
    .mockResolvedValue(false),
  submitReceipt: vi.fn().mockResolvedValue(null),
  retryPreserved: vi.fn().mockResolvedValue(undefined),
  inspectReceipt: vi.fn().mockResolvedValue(undefined),
});
const m = {
  id: id(6),
  projectId: project,
  title: "Vérifier",
  state: "active",
  revision: 8,
  ownerRef: "atelier",
  ownerEpoch: 2,
  leaderAgentId: null,
  ownerAgentId: null,
};
const P = "agent-delegation-form-",
  B = P + "btn-",
  field = P + "field-",
  owner = field + "responsable-de-mission",
  parent = field + "agent-de-rattachement",
  role = field + "role-publie",
  scope = field + "perimetre-autorise",
  objective = P + "input-item-l724",
  level = P + "select-item-l593",
  bootstrap = P + "toggle-creer-le-responsable-du-proj",
  submit = B + "creer-l-agent-de-niveau",
  form = P + "form-impossible-de-charger-le-cat";
const agents = B + "charger-plus-d-agents",
  roles = B + "chargement-des-roles",
  scopes = B + "chargement-des-perimetres";
const head = {
  agent_id: id(21),
  name: "Mira",
  level: "N+2",
  project_id: project,
  state: "active",
  revision: 2,
};
const worker = {
  ...head,
  agent_id: id(22),
  name: "Lola",
  level: "N+1",
  organization_parent_id: id(21),
};
const published = { id: "Illustration", version_id: id(31), version: 1, status: "published" };
const ref = (scope_ref: string, scope_revision: number) => ({
  sequence: scope_revision,
  payload: { scope_ref, scope_label: "Secteur " + scope_ref, scope_revision },
});
async function mount({
  error = "",
  duplicate = false,
  terminal = false,
  draft = false,
  initial = "N",
}: {
  error?: string;
  duplicate?: boolean;
  terminal?: boolean;
  draft?: boolean;
  initial?: "N" | "N+1" | "N+2";
} = {}) {
  function retry(k: string) {
    if (error === k) {
      error = "";
      fail();
    }
  }
  const fn =
      vi.fn<(draft: { parent?: string; owner?: string; role?: string; scope?: string }) => void>(),
    cmd = mock();
  const bus = new FixtureTransport({
    queries: {
      ListAgents: ({ payload }) => {
        if (payload.opaque_cursor) {
          retry("agents2");
          return q({ items: [head, worker, { ...head, agent_id: id(23), name: "Farah" }] });
        }
        retry("agents");
        return q({ items: [head], next_cursor: "agents" });
      },
      SearchRoles: ({ payload }) => {
        if (payload.opaque_cursor) {
          retry("roles2");
          return q({ items: [published, { ...published, id: "Indexation", version_id: id(32) }] });
        }
        retry("roles");
        return q({
          items: [published, { ...published, id: "Ancien", version_id: id(33), status: "draft" }],
          next_cursor: "roles",
        });
      },
      SearchEvents: ({ payload }) => {
        if (payload.opaque_cursor) {
          retry("scopes2");
          return q({ items: [ref("est", 8), ref("sud", 3)] });
        }
        retry("scopes");
        return q({
          items: duplicate ? [ref("est", 8), ref("est", 4)] : [ref("est", 8)],
          next_cursor: "scopes",
        });
      },
    },
  });
  render(
    <AgentDelegationForm
      transport={bus}
      projectId={project}
      attempt={0}
      mission={{ ...m, state: terminal ? "failed" : "active" }}
      initialLevel={initial}
      command={cmd}
      onDraftChange={fn}
      draft={
        draft
          ? {
              level: initial,
              bootstrap: true,
              parent: "",
              owner: "",
              role: id(33),
              objective: "Indexer",
              scope: "",
            }
          : undefined
      }
    />,
  );
  await settle();
  return { bus, cmd, fn };
}
it("AD01 [117,118,119,120,121,122,123,124,126,127,128,129] Recharger, compléter les trois catalogues et déléguer sur les bonnes références", async () => {
  const { cmd, bus, fn } = await mount({ error: "roles" });
  expect(el(submit)).toBeDisabled();
  await click(B + "reessayer-le-chargement");
  await settle();
  expect(bus.queries("SearchRoles")).toHaveLength(2);
  type(level, "N+1");
  expect(el(level)).toHaveValue("N+1");
  type(level, "N");
  for (const [button, query, cursor] of [
    [agents, "ListAgents", "agents"],
    [roles, "SearchRoles", "roles"],
    [scopes, "SearchEvents", "scopes"],
  ] as const) {
    await click(button);
    await settle();
    expect(bus.queries(query).at(-1)?.request.payload.opaque_cursor).toBe(cursor);
    expect(has(button)).toBeNull();
  }
  await pick(parent, /Lola/);
  expect(fn.mock.calls.at(-1)?.[0].parent).toBe(id(22));
  await pick(owner, /Farah/);
  expect(fn.mock.calls.at(-1)?.[0].owner).toBe(id(23));
  const user = userEvent.setup();
  await user.click(el(role + "-toggle"));
  expect(screen.queryByRole("option", { name: /Ancien/ })).toBeNull();
  expect(screen.getAllByRole("option", { name: /Illustration/ })).toHaveLength(1);
  await user.click(screen.getByRole("option", { name: /Indexation/ }));
  expect(fn.mock.calls.at(-1)?.[0].role).toBe(id(32));
  await pick(scope, /Secteur sud/);
  expect(fn.mock.calls.at(-1)?.[0].scope).toBe("sud");
  type(objective, "  Classer  ");
  expect(el(objective)).toHaveValue("  Classer  ");
  await click(submit);
  expect(cmd.submit).toHaveBeenCalledExactlyOnceWith(
    "CreateAgent",
    expect.objectContaining({
      projectId: project,
      expectedRevision: 0,
      payload: {
        mode: "operator_delegation",
        level: "N",
        organization_parent_id: id(22),
        owner_agent_id: id(23),
        mission_id: m.id,
        mission_revision: 8,
        role_binding_ref: id(32),
        objective: "Classer",
        scope_ref: "sud",
        scope_revision: 3,
      },
    }),
  );
});
it("AD02 [125] Le mode responsable masque le rattachement et envoie uniquement les champs du niveau N+2", async () => {
  const { cmd } = await mount();
  type(level, "N+2");
  expect(el(bootstrap)).toBeChecked();
  expect(has(parent + "-toggle")).toBeNull();
  await click(bootstrap);
  expect(el(parent + "-toggle")).toBeVisible();
  await click(bootstrap);
  expect(has(owner + "-toggle")).toBeNull();
  await pick(role, /Illustration/);
  type(objective, "Art");
  fireEvent.submit(el(form));
  expect(cmd.submit.mock.calls[0]?.[1]?.payload).toEqual({
    mode: "bootstrap_project_leader",
    level: "N+2",
    role_binding_ref: id(31),
    objective: "Art",
  });
});
it("AD03 [] Le responsable déduit du parent et la révision de référence sont transmis quand aucun choix manuel ne les remplace", async () => {
  const { cmd } = await mount();
  await click(agents);
  await settle();
  await pick(parent, /Lola/);
  await pick(role, /Illustration/);
  type(objective, "Périmètre est");
  fireEvent.submit(el(form));
  expect(cmd.submit.mock.calls[0]?.[1]?.payload).toMatchObject({
    organization_parent_id: id(22),
    owner_agent_id: id(21),
    scope_ref: "est",
    scope_revision: 8,
  });
});
it("AD04 [] Aucun mandat sur une mission terminée même avec les champs complets", async () => {
  const { cmd } = await mount({ terminal: true });
  await pick(parent, /Mira/);
  await pick(role, /Illustration/);
  type(objective, "Texte");
  expect(el(submit)).toBeDisabled();
  fireEvent.submit(el(form));
  expect(cmd.submit).not.toHaveBeenCalled();
});
it("AD05 [] Les trois pages en échec sont relançables indépendamment sans perdre les choix", async () => {
  for (const [error, action, alert] of [
    ["agents2", agents, "699"],
    ["roles2", roles, "704"],
    ["scopes2", scopes, "773"],
  ] as const) {
    const { cmd } = await mount({ error });
    type(objective, "Suite");
    await click(action);
    await settle();
    expect(el(P + "alert-item-l" + alert)).toBeVisible();
    expect(el(objective)).toHaveValue("Suite");
    await click(action);
    await settle();
    expect(has(action)).toBeNull();
    expect(has(P + "alert-item-l" + alert)).toBeNull();
    expect(cmd.submit).not.toHaveBeenCalled();
    cleanup();
  }
});
it("AD06 [] Les événements triés du plus récent au plus ancien ne doivent pas rétrograder le périmètre", async () => {
  const { cmd } = await mount({ duplicate: true });
  await pick(parent, /Mira/);
  await pick(role, /Illustration/);
  type(objective, "Périmètre est");
  fireEvent.submit(el(form));
  expect(cmd.submit.mock.calls[0]?.[1]?.payload?.scope_revision).toBe(8);
});
it("AD07 [] Aucun brouillon ne doit déléguer via une version absente du catalogue publié après rechargement complet", async () => {
  const { cmd } = await mount({ initial: "N+2", draft: true });
  await click(roles);
  await settle();
  expect(has(roles)).toBeNull();
  fireEvent.submit(el(form));
  expect(cmd.submit).not.toHaveBeenCalled();
});

it("AD08 [] Les listes d’agents et périmètres se rechargent après une panne initiale", async () => {
  for (const error of ["agents", "scopes"]) {
    const { bus } = await mount({ error });
    expect(el(P + "alert-item-l577")).toBeVisible();
    await click(B + "reessayer-le-chargement");
    await settle();
    expect(has(P + "alert-item-l577")).toBeNull();
    expect(bus.queries(error === "agents" ? "ListAgents" : "SearchEvents")).toHaveLength(2);
    cleanup();
  }
});
it("AD09 [] Les trois réponses d’anciennes pages, réussies comme refusées, ne remplacent pas les pages de la nouvelle mission", async () => {
  for (const reject of [false, true]) {
    let pending = true;
    const page = (items: unknown[], after: boolean) => {
      if (after) {
        if (reject) fail();
        return q({ items });
      }
      return q({ items: [], next_cursor: pending ? "page2" : null });
    };
    const bus = new FixtureTransport({
      queries: {
        ListAgents: ({ payload }) => page([head], !!payload.opaque_cursor),
        SearchRoles: ({ payload }) => page([published], !!payload.opaque_cursor),
        SearchEvents: ({ payload }) => page([ref("est", 8)], !!payload.opaque_cursor),
      },
    });
    const cmd = mock();
    const view = (attempt: number) => (
      <AgentDelegationForm
        initialLevel="N"
        mission={{ ...m, id: id(6 + attempt) }}
        projectId={project}
        transport={bus}
        command={cmd}
        attempt={attempt}
      />
    );
    const rendered = render(view(0));
    await settle();
    const operations = ["ListAgents", "SearchRoles", "SearchEvents"] as const;
    for (const op of operations) bus.hold(op);
    for (const button of [agents, roles, scopes]) {
      await click(button);
      expect(el(button)).toBeDisabled();
    }
    pending = false;
    rendered.rerender(view(1));
    for (const op of operations) await act(() => bus.release(op));
    await settle();
    for (const button of [agents, roles, scopes]) expect(has(button)).toBeNull();
    for (const i of [699, 704, 773]) expect(has(P + "alert-item-l" + String(i))).toBeNull();
    expect(el(submit)).toBeDisabled();
    expect(cmd.submit).not.toHaveBeenCalled();
    cleanup();
  }
});
it("AD10 [] Sans parent de niveau supérieur, le responsable unique du projet est proposé et la révision absente reste omise", async () => {
  const bus = new FixtureTransport({
    queries: {
      ListAgents: q([head, { ...worker, organization_parent_id: null }]),
      SearchRoles: q([published]),
      SearchEvents: q([
        { payload: { title: "Introduction" } },
        { payload: { scope_ref: "catalogue", title: "Périmètre initial" } },
      ]),
    },
  });
  const cmd = mock();
  render(
    <AgentDelegationForm
      initialLevel="N"
      mission={m}
      projectId={project}
      transport={bus}
      command={cmd}
      attempt={0}
    />,
  );
  await settle();
  await pick(parent, /Lola/);
  await pick(role, /Illustration/);
  type(objective, "Tri");
  await click(submit);
  const payload = cmd.submit.mock.calls[0]?.[1]?.payload;
  expect(payload).toMatchObject({ scope_ref: "catalogue", owner_agent_id: id(21) });
  expect(payload).not.toHaveProperty("scope_revision");
});
it("AD11 [] Lorsqu’aucun responsable ne peut être déduit, la mission reste à compléter", async () => {
  const bus = new FixtureTransport({
    queries: {
      ListAgents: q([{ ...worker, organization_parent_id: null }]),
      SearchRoles: q([published]),
      SearchEvents: q([ref("est", 8)]),
    },
  });
  const cmd = mock();
  render(
    <AgentDelegationForm
      initialLevel="N"
      mission={m}
      projectId={project}
      transport={bus}
      command={cmd}
      attempt={0}
    />,
  );
  await settle();
  await pick(parent, /Lola/);
  await pick(role, /Illustration/);
  type(objective, "Tri");
  expect(el(submit)).toBeDisabled();
  fireEvent.submit(el(form));
  expect(cmd.submit).not.toHaveBeenCalled();
});
