// SPDX-License-Identifier: Apache-2.0
// Contre-audit BARB2-153 (groupe M-UNL2) : autres constructeurs d'AST affichés par le même panneau.
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { DiffAndReportPanel } from "../components/DiffAndReportPanel";
import { buildInitialReportAst, M0_SAMPLE_MARKDOWN_REPORT } from "../data/m0Fixtures";
import { reportSnapshotToMarkdownAst } from "../ipc/connectedProjections";
import { buildSafeFallbackMarkdownAst, createTauriTransportAdapter } from "../ipc/tauriBridge";
import type { MarkdownBlockNode, MarkdownDocumentAst, MarkdownInlineNode } from "../ipc/types";

// Même convention que le correctif : un nœud par bloc et par fragment, les éléments de liste à travers leurs blocs.
function count(nodes: readonly (MarkdownBlockNode | MarkdownInlineNode)[]): number {
  return nodes.reduce((sum, node) => {
    if ("children" in node) return sum + 1 + count(node.children);
    if (node.kind === "list") return sum + 1 + node.items.reduce((n, i) => n + count(i), 0);
    return sum + 1;
  }, 0);
}
function shown(ast: MarkdownDocumentAst) {
  const { unmount } = render(<DiffAndReportPanel mode="report" diff={null} reportAst={ast} />);
  const row = screen.getByText("Nœuds").closest("li");
  const text = row?.textContent ?? "";
  unmount();
  return text;
}

it("témoin : la projection corrigée affiche tous ses nœuds", () => {
  const ast = reportSnapshotToMarkdownAst({
    title: "Essai",
    rows: [{ key: "A", verdict: "Terminé" }],
  });
  expect(ast.total_nodes).toBe(count(ast.blocks));
  expect(shown(ast)).toContain(String(count(ast.blocks)));
});

it("lecteur de repli du navigateur", async () => {
  const ast = await createTauriTransportAdapter({ demoMode: true }).renderMarkdownAst(
    M0_SAMPLE_MARKDOWN_REPORT,
  );
  expect(ast).toEqual(buildSafeFallbackMarkdownAst(M0_SAMPLE_MARKDOWN_REPORT));
  expect(shown(ast)).toContain(String(count(ast.blocks)));
  expect(ast.total_nodes, "le compte comprend les nœuds enfants du rapport").toBe(
    count(ast.blocks),
  );
});

it("rapport d’exemple de la démonstration", () => {
  const ast = buildInitialReportAst();
  expect(shown(ast)).toContain(String(count(ast.blocks)));
  expect(ast.total_nodes, "le compte comprend les nœuds enfants du rapport").toBe(
    count(ast.blocks),
  );
});
