// SPDX-License-Identifier: Apache-2.0

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ChatTurnStatus } from "../spaces/chat/ChatTurnStatus";
import type { AssistantTurn } from "../spaces/chat/chatViews";
import { FixtureTransport } from "../test/fixtureTransport";

function makeFailedTurn(reason: string): AssistantTurn {
  return {
    id: "00000000-0000-4000-8000-000000000500",
    messageId: "00000000-0000-4000-8000-000000000501",
    responseMessageId: null,
    invocationId: "00000000-0000-4000-8000-000000000502",
    attemptId: null,
    state: "failed",
    reason,
    model: "gpt-6.1-sol",
    profileId: "00000000-0000-4000-8000-000000000503",
    profileVersion: 1,
    dataLocality: "approved_remote",
    observedLocality: "remote",
    latencyMs: null,
    inputTokens: null,
    outputTokens: null,
  };
}

describe("CLDB-286 ChatTurnStatus reconnaît les ReasonCode majuscules du démon", () => {
  it("cldb_286_affiche_explications_pour_BUDGET_EXHAUSTED_MODEL_CALLS_FORBIDDEN_et_PRICING_UNKNOWN", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      [
        "BUDGET_EXHAUSTED",
        "Le budget configuré pour ce modèle ou ce projet est atteint ou manquant.",
      ],
      ["MODEL_CALLS_FORBIDDEN", "La politique interdit les appels au modèle."],
      ["PRICING_UNKNOWN", "Ce modèle n’a pas de tarif connu."],
    ];
    for (const [code, expected] of cases) {
      const { unmount } = render(
        <ChatTurnStatus
          turn={makeFailedTurn(code)}
          transport={new FixtureTransport()}
          projectId="00000000-0000-4000-8000-000000000100"
          onRefresh={vi.fn()}
          onRetry={vi.fn()}
        />,
      );
      expect(screen.getByText(expected)).toBeVisible();
      expect(screen.queryByText(/Le service local n’a pas terminé cette génération/i)).toBeNull();
      unmount();
    }
  });
});
