// SPDX-License-Identifier: Apache-2.0
// T-F014-007 / T-F006-002. L’édition ne doit pas exporter un champ d’un autre profil.
import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { VisualWorkflowEditor } from "../components/workflows/VisualWorkflowEditor";
import { FixtureTransport } from "../test/fixtureTransport";

function page(schema: string) {
  const v1 = schema === "unleash.workflow.v1";
  const initial = {
    schema_version: schema,
    workflow_id: "wf.catalog",
    name: "Lecture",
    version: 1,
    description: "Lecture du livre.",
    bindings: { reader: { mode: "fixed", role: { id: "role.reader", version: 1 } } },
    ...(v1 ? {} : { model_policy: "allowed_bounded" }),
    budget: {
      max_duration_seconds: 300,
      max_step_activations: 100,
      max_llm_calls: v1 ? 2 : 0,
      max_output_tokens: v1 ? 500 : 0,
      max_cost_microusd: v1 ? 300 : 0,
      max_agent_executions: v1 ? 1 : 0,
      ...(v1 ? {} : { max_concurrent_action_executions: 2 }),
    },
    body: v1
      ? {
          id: "read",
          kind: "task",
          binding: "reader",
          task_type: "execute_skill",
          scope_key: "book",
          inputs: {},
          timeout_seconds: 30,
          max_attempts: 1,
        }
      : {
          id: "read",
          kind: "action",
          operation: { id: "demo.data.observe", version: 1 },
          contract_profile: { id: "demo.contract.v1", version: 1 },
          scope_key: "book",
          inputs: {},
          timeout_seconds: 30,
          max_attempts: 1,
          retry_policy: "never",
        },
    completion: { success_when: { op: "exists", path: "/input/note" } },
  };
  const transport = new FixtureTransport({});
  let text = JSON.stringify(initial);
  function Editor() {
    const [document, setDocument] = useState(text);
    return (
      <VisualWorkflowEditor
        source={document}
        projectId={null}
        transport={transport}
        onSourceChange={(next) => {
          text = next;
          setDocument(next);
        }}
      />
    );
  }
  render(<Editor />);
  return { initial, read: () => text };
}

it.each(["unleash.workflow.v1", "unleash.workflow.v1.1", "unleash.workflow.v1.2"])(
  "%s conserve son profil lors du choix de politique",
  async (schema) => {
    const { initial, read } = page(schema);
    const user = userEvent.setup();
    await user.click(screen.getByText("Résultat attendu et politique du workflow"));
    const menu = screen.getByRole("combobox", { name: "Appels aux modèles" });
    const v1 = schema === "unleash.workflow.v1";
    await user.selectOptions(menu, "forbidden");
    const once = read();
    expect(
      JSON.parse(once) as unknown,
      "champ de politique limité aux profils compatibles",
    ).toStrictEqual(v1 ? initial : { ...initial, model_policy: "forbidden" });
    if (v1) {
      expect(menu).toBeDisabled();
      expect(menu).toHaveDisplayValue(/indisponible en v1/);
    } else {
      expect(menu).toBeEnabled();
      expect(menu).toHaveValue("forbidden");
      await user.selectOptions(menu, "allowed_bounded");
      expect(JSON.parse(read()) as unknown).toStrictEqual(initial);
    }
    await user.selectOptions(screen.getByRole("combobox", { name: "Comparaison" }), "eq");
    expect(JSON.parse(read()) as unknown).toStrictEqual({
      ...initial,
      completion: { success_when: { op: "eq", path: "/input/note", value: true } },
    });
  },
);
