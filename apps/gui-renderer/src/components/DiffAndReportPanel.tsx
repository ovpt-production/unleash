// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { MergeView } from "@codemirror/merge";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { Button } from "react-aria-components";
import { formatLocalizedNumber } from "../i18n/formatters";
import { sanitizeHttpUrl } from "../ipc/tauriBridge";
import type {
  DiffDocument,
  MarkdownBlockNode,
  MarkdownDocumentAst,
  MarkdownInlineNode,
} from "../ipc/types";
import { TechnicalDetails } from "./ui/TechnicalDetails";
import { t, useI18n } from "../i18n";

type DiffAndReportPanelProps = {
  diff: DiffDocument | null;
  reportAst: MarkdownDocumentAst | null;
  mode?: "both" | "diff" | "report";
  diffEmptyLabel?: string;
  reportEmptyLabel?: string;
  diffBadgeLabel?: string | undefined;
  diffSubtitle?: string | undefined;
  diffErrorLabel?: string | null;
  reportErrorLabel?: string | null;
  reportSubtitle?: string | null;
  reportDetailsTitle?: string;
  reportHeaderAction?: ReactNode;
};

type DiffHunk = {
  readonly startLine: number;
  readonly endLine: number;
};

type UnifiedDiffEntry = {
  readonly key: string;
  readonly lineNumber: number;
  readonly kind: "context" | "removed" | "added" | "separator";
  readonly text: string;
  readonly hunkIndex: number | null;
};

function computeDiffHunks(originalText: string, modifiedText: string): readonly DiffHunk[] {
  const left = originalText.split("\n");
  const right = modifiedText.split("\n");
  const maxLen = Math.max(left.length, right.length);
  const hunks: DiffHunk[] = [];
  let inHunk = false;
  let start = 1;
  for (let i = 0; i < maxLen; i += 1) {
    const changed = left[i] !== right[i];
    if (changed && !inHunk) {
      inHunk = true;
      start = i + 1;
    } else if (!changed && inHunk) {
      hunks.push({ startLine: start, endLine: i });
      inHunk = false;
    }
  }
  if (inHunk) {
    hunks.push({ startLine: start, endLine: maxLen });
  }
  return hunks;
}

const MAX_UNIFIED_HUNKS = 40;

function buildUnifiedDiffPreview(
  originalText: string,
  modifiedText: string,
  hunks: readonly DiffHunk[],
  activeHunkIndex: number | null,
): readonly UnifiedDiffEntry[] {
  const left = originalText.split("\n");
  const right = modifiedText.split("\n");
  if (hunks.length === 0) {
    return left.slice(0, 60).map((line, idx) => ({
      key: `ctx-${String(idx + 1)}`,
      lineNumber: idx + 1,
      kind: "context",
      text: line,
      hunkIndex: null,
    }));
  }
  const entries: UnifiedDiffEntry[] = [];
  const contextRadius = 2;
  const windowCount = Math.min(hunks.length, MAX_UNIFIED_HUNKS);
  const windowStart =
    activeHunkIndex === null || hunks.length <= MAX_UNIFIED_HUNKS
      ? 0
      : Math.max(
          0,
          Math.min(activeHunkIndex - Math.floor(MAX_UNIFIED_HUNKS / 2), hunks.length - windowCount),
        );
  const windowEnd = windowStart + windowCount;
  const lineToHunkIndex = new Map<number, number>();
  for (
    let idx = Math.max(0, windowStart - 1);
    idx < Math.min(hunks.length, windowEnd + 1);
    idx += 1
  ) {
    const hunk = hunks[idx];
    if (!hunk) continue;
    for (let lineNum = hunk.startLine; lineNum <= hunk.endLine; lineNum += 1) {
      lineToHunkIndex.set(lineNum, idx);
    }
  }
  let lastLineEmitted = 0;
  for (let hIdx = windowStart; hIdx < windowEnd; hIdx += 1) {
    const hunk = hunks[hIdx];
    if (!hunk) continue;
    const fromLine = Math.max(1, hunk.startLine - contextRadius);
    const toLine = Math.min(Math.max(left.length, right.length), hunk.endLine + contextRadius);
    if (fromLine > lastLineEmitted + 1) {
      entries.push({
        key: `sep-${String(hIdx)}`,
        lineNumber: fromLine,
        kind: "separator",
        text: t("ui.components.DiffAndReportPanel.lignes_p0_a_p1_inchangees_11ff05", {
          p0: String(lastLineEmitted + 1),
          p1: String(fromLine - 1),
        }),
        hunkIndex: null,
      });
    }
    const start = Math.max(fromLine, lastLineEmitted + 1);
    for (let lineNum = start; lineNum <= toLine; lineNum += 1) {
      const a = left[lineNum - 1];
      const b = right[lineNum - 1];
      if (a === b) {
        entries.push({
          key: `ctx-${String(hIdx)}-${String(lineNum)}`,
          lineNumber: lineNum,
          kind: "context",
          text: a ?? "",
          hunkIndex: null,
        });
      } else {
        const ownerHunkIndex = lineToHunkIndex.get(lineNum) ?? hIdx;
        if (a !== undefined) {
          entries.push({
            key: `rem-${String(ownerHunkIndex)}-${String(lineNum)}`,
            lineNumber: lineNum,
            kind: "removed",
            text: a,
            hunkIndex: ownerHunkIndex,
          });
        }
        if (b !== undefined) {
          entries.push({
            key: `add-${String(ownerHunkIndex)}-${String(lineNum)}`,
            lineNumber: lineNum,
            kind: "added",
            text: b,
            hunkIndex: ownerHunkIndex,
          });
        }
      }
    }
    lastLineEmitted = Math.max(lastLineEmitted, toLine);
  }
  return entries;
}

/** AUI-3120 : traduit les codes techniques résiduels des exemples de démonstration M0 en français courant. */
function localizeDemoReportText(text: string): string {
  return text
    .replace(
      /(\d+)\s+slots utilisés sur (\d+) configurés \(plafond dur (\d+)\)/g,
      "$1 places d’exécution utilisées sur $2 configurées (plafond maximal : $3)",
    )
    .replace(
      /Intégration bloquée\s*:\s*blocked_target_checkout sur la branche cible dev/g,
      "Intégration bloquée sur la branche cible dev (copie de travail occupée)",
    )
    .replace(
      /Aucun effet OutcomeUnknown n'est converti en succès par les logs/g,
      "Aucune action à issue indéterminée n’est convertie en succès à partir des journaux",
    );
}

function renderInlineNodes(nodes: readonly MarkdownInlineNode[], keyPrefix: string) {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-i-${String(index)}`;
    switch (node.kind) {
      case "text":
        return <span key={key}>{localizeDemoReportText(node.text)}</span>;
      case "strong":
        return <strong key={key}>{renderInlineNodes(node.children, key)}</strong>;
      case "emphasis":
        return <em key={key}>{renderInlineNodes(node.children, key)}</em>;
      case "strikethrough":
        return <del key={key}>{renderInlineNodes(node.children, key)}</del>;
      case "code":
        return (
          <code key={key} className="mono">
            {node.text}
          </code>
        );
      case "link": {
        const safeHref = sanitizeHttpUrl(node.href);
        if (safeHref === null) {
          return (
            <span
              key={key}
              className="badge badge-danger"
              data-testid="diff-and-report-badge-url-non-sure-neutralisee"
            >
              {t("ui.components.DiffAndReportPanel.url_non_sure_neutralisee_54aa0e")}{" "}
              {renderInlineNodes(node.children, key)}
            </span>
          );
        }
        return (
          <a
            key={key}
            href={safeHref}
            title={node.title ?? undefined}
            rel="noopener noreferrer"
            target="_blank"
            data-testid="diff-and-report-link-item-l190"
          >
            {renderInlineNodes(node.children, key)}
          </a>
        );
      }
      case "soft_break":
        return " ";
      case "hard_break":
        return <br key={key} />;
    }
  });
}

function renderBlockNodes(blocks: readonly MarkdownBlockNode[], keyPrefix: string) {
  return blocks.map((block, index) => {
    const key = `${keyPrefix}-b-${String(index)}`;
    switch (block.kind) {
      case "heading": {
        const content = renderInlineNodes(block.children, key);
        if (block.level === 1) return <h3 key={key}>{content}</h3>;
        if (block.level === 2) return <h4 key={key}>{content}</h4>;
        if (block.level === 3) return <h5 key={key}>{content}</h5>;
        if (block.level === 4) return <h6 key={key}>{content}</h6>;
        return (
          <div
            key={key}
            role="heading"
            aria-level={Math.max(7, block.level + 2)}
            className="markdown-heading-deep"
          >
            {content}
          </div>
        );
      }
      case "paragraph":
        return <p key={key}>{renderInlineNodes(block.children, key)}</p>;
      case "list": {
        const listItems = block.items.map((itemBlocks, itemIdx) => (
          <li key={`${key}-li-${String(itemIdx)}`}>
            {renderBlockNodes(itemBlocks, `${key}-li-${String(itemIdx)}`)}
          </li>
        ));
        return block.ordered ? (
          <ol key={key} start={block.start}>
            {listItems}
          </ol>
        ) : (
          <ul key={key}>{listItems}</ul>
        );
      }
      case "blockquote":
        return (
          <blockquote key={key} className="markdown-blockquote">
            {renderBlockNodes(block.children, key)}
          </blockquote>
        );
      case "code_block":
        return (
          <pre key={key} className="mono markdown-pre">
            <code>{block.code}</code>
          </pre>
        );
      case "thematic_break":
        return <hr key={key} />;
      case "table":
        return (
          <div key={key} className="markdown-table-scroll" style={{ overflowX: "auto" }}>
            <table className="markdown-table">
              <thead>
                <tr>
                  {block.headers.map((cell, cIdx) => (
                    <th key={`${key}-th-${String(cIdx)}`} className="markdown-th">
                      {renderInlineNodes(cell, `${key}-th-${String(cIdx)}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rIdx) => (
                  <tr key={`${key}-tr-${String(rIdx)}`}>
                    {row.map((cell, cIdx) => (
                      <td key={`${key}-td-${String(rIdx)}-${String(cIdx)}`} className="markdown-td">
                        {renderInlineNodes(cell, `${key}-td-${String(rIdx)}-${String(cIdx)}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
    }
  });
}

function buildOvptEditorTheme(isDark: boolean) {
  return EditorView.theme(
    {
      "&": {
        backgroundColor: "var(--ovpt-surface, transparent)",
        color: "var(--ovpt-text-primary, inherit)",
        borderColor: "var(--ovpt-border, currentColor)",
      },
      ".cm-gutters": {
        backgroundColor: "var(--ovpt-surface-elevated, var(--ovpt-canvas, transparent))",
        color: "var(--ovpt-text-muted, inherit)",
        borderRightColor: "var(--ovpt-border, currentColor)",
      },
      ".cm-activeLine": {
        backgroundColor: "var(--ovpt-surface-elevated, transparent)",
      },
    },
    { dark: isDark },
  );
}

function checkNarrowViewport(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  if (typeof window.matchMedia === "function") {
    return window.matchMedia("(max-width: 640px)").matches || window.innerWidth <= 640;
  }
  return window.innerWidth <= 640;
}

export function DiffAndReportPanel({
  diff,
  reportAst,
  mode = "both",
  diffEmptyLabel = t("ui.components.DiffAndReportPanel.aucun_diff_d_espace_de_trava_d8e539"),
  reportEmptyLabel = t("ui.components.DiffAndReportPanel.aucun_rapport_genere_pour_le_4257cd"),
  diffBadgeLabel,
  diffSubtitle,
  diffErrorLabel = null,
  reportErrorLabel = null,
  reportSubtitle = null,
  reportDetailsTitle = t("ui.components.DiffAndReportPanel.details_du_rendu_548797"),
  reportHeaderAction = null,
}: DiffAndReportPanelProps) {
  useI18n();
  const diffTitleId = useId();
  const reportTitleId = useId();
  const mergeHostRef = useRef<HTMLDivElement | null>(null);
  const mergeViewRef = useRef<MergeView | null>(null);
  const unifiedHostRef = useRef<HTMLDivElement | null>(null);
  const reportScrollRef = useRef<HTMLDivElement | null>(null);
  const themeCompartmentRef = useRef<Compartment>(new Compartment());
  const wrapCompartmentRef = useRef<Compartment>(new Compartment());
  const [isDarkTheme, setIsDarkTheme] = useState<boolean>(
    () => typeof document !== "undefined" && document.documentElement.dataset.theme === "dark",
  );
  const isDarkThemeRef = useRef(isDarkTheme);
  isDarkThemeRef.current = isDarkTheme;
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(checkNarrowViewport);
  const [userDiffLayout, setUserDiffLayout] = useState<"side-by-side" | "unified" | null>(null);
  const [wrapLines, setWrapLines] = useState<boolean>(false);
  const wrapLinesRef = useRef(wrapLines);
  wrapLinesRef.current = wrapLines;
  const [activeHunkIndex, setActiveHunkIndex] = useState<number | null>(null);
  const [reportExpanded, setReportExpanded] = useState(false);
  const [hasMoreReportContent, setHasMoreReportContent] = useState(false);

  const diffLayoutMode: "side-by-side" | "unified" =
    userDiffLayout ?? (isNarrowViewport ? "unified" : "side-by-side");

  const diffHunks = useMemo(
    () => (diff ? computeDiffHunks(diff.originalText, diff.modifiedText) : []),
    [diff],
  );
  const unifiedEntries = useMemo(
    () =>
      diff && diffLayoutMode === "unified"
        ? buildUnifiedDiffPreview(diff.originalText, diff.modifiedText, diffHunks, activeHunkIndex)
        : [],
    [activeHunkIndex, diff, diffHunks, diffLayoutMode],
  );

  useEffect(() => {
    setActiveHunkIndex(null);
  }, [diff]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const onResize = () => {
      setIsNarrowViewport(checkNarrowViewport());
    };
    onResize();
    window.addEventListener("resize", onResize);
    const mql =
      typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 640px)") : null;
    mql?.addEventListener("change", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      mql?.removeEventListener("change", onResize);
    };
  }, []);

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
      return;
    }
    const syncDark = () => {
      const next = document.documentElement.dataset.theme === "dark";
      setIsDarkTheme((prev) => (prev === next ? prev : next));
    };
    syncDark();
    const observer = new MutationObserver(syncDark);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => {
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    const container = mergeHostRef.current;
    if (!container || !diff || diffLayoutMode !== "side-by-side") {
      return;
    }

    const themeCompartment = themeCompartmentRef.current;
    const wrapCompartment = wrapCompartmentRef.current;
    const ovptEditorTheme = buildOvptEditorTheme(isDarkThemeRef.current);
    const wrapExt = wrapLinesRef.current ? EditorView.lineWrapping : [];

    const supportsConstructableShadow =
      typeof container.attachShadow === "function" &&
      typeof CSSStyleSheet !== "undefined" &&
      "adoptedStyleSheets" in Document.prototype;
    let hostRoot: ShadowRoot | null = null;
    let mountParent: HTMLElement = container;
    if (supportsConstructableShadow) {
      const shadow = container.shadowRoot ?? container.attachShadow({ mode: "open" });
      const inner = document.createElement("div");
      shadow.replaceChildren(inner);
      hostRoot = shadow;
      mountParent = inner;
    }

    const view = new MergeView({
      a: {
        doc: diff.originalText,
        extensions: [
          themeCompartment.of(ovptEditorTheme),
          wrapCompartment.of(wrapExt),
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          EditorView.contentAttributes.of({
            "aria-label": t("ui.components.DiffAndReportPanel.revision_de_base_du_diff_57aede"),
          }),
        ],
      },
      b: {
        doc: diff.modifiedText,
        extensions: [
          themeCompartment.of(ovptEditorTheme),
          wrapCompartment.of(wrapExt),
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          EditorView.contentAttributes.of({
            "aria-label": t("ui.components.DiffAndReportPanel.revision_cible_du_diff_bac80b"),
          }),
        ],
      },
      parent: mountParent,
      ...(hostRoot ? { root: hostRoot } : {}),
    });
    mergeViewRef.current = view;

    return () => {
      mergeViewRef.current = null;
      view.destroy();
      if (hostRoot) {
        hostRoot.replaceChildren();
      }
    };
  }, [diff, diffLayoutMode, mode]);

  useEffect(() => {
    const view = mergeViewRef.current;
    if (!view) {
      return;
    }
    const nextTheme = buildOvptEditorTheme(isDarkTheme);
    const effect = themeCompartmentRef.current.reconfigure(nextTheme);
    view.a.dispatch({ effects: effect });
    view.b.dispatch({ effects: effect });
  }, [isDarkTheme]);

  useEffect(() => {
    const view = mergeViewRef.current;
    if (!view) {
      return;
    }
    const effect = wrapCompartmentRef.current.reconfigure(wrapLines ? EditorView.lineWrapping : []);
    view.a.dispatch({ effects: effect });
    view.b.dispatch({ effects: effect });
  }, [wrapLines]);

  const jumpToHunk = useCallback(
    (index: number) => {
      if (diffHunks.length === 0) return;
      const clamped = ((index % diffHunks.length) + diffHunks.length) % diffHunks.length;
      const target = diffHunks[clamped];
      if (!target) return;
      setActiveHunkIndex(clamped);
      const view = mergeViewRef.current;
      if (view) {
        const lineA = Math.min(target.startLine, view.a.state.doc.lines);
        const lineB = Math.min(target.startLine, view.b.state.doc.lines);
        view.a.dispatch({
          effects: EditorView.scrollIntoView(view.a.state.doc.line(lineA).from, { y: "center" }),
        });
        view.b.dispatch({
          effects: EditorView.scrollIntoView(view.b.state.doc.line(lineB).from, { y: "center" }),
        });
      } else if (unifiedHostRef.current) {
        const el = unifiedHostRef.current.querySelector<HTMLElement>(
          `[data-hunk-index="${String(clamped)}"]`,
        );
        if (el && typeof el.scrollIntoView === "function") {
          el.scrollIntoView({ block: "center" });
        }
      }
    },
    [diffHunks],
  );

  useEffect(() => {
    if (diffLayoutMode !== "unified" || activeHunkIndex === null || !unifiedHostRef.current) {
      return;
    }
    const el = unifiedHostRef.current.querySelector<HTMLElement>(
      `[data-hunk-index="${String(activeHunkIndex)}"]`,
    );
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center" });
    }
  }, [activeHunkIndex, diffLayoutMode, unifiedEntries]);

  const updateReportOverflow = useCallback(() => {
    const el = reportScrollRef.current;
    if (!el || reportExpanded) {
      setHasMoreReportContent(false);
      return;
    }
    setHasMoreReportContent(el.scrollHeight > el.clientHeight + el.scrollTop + 2);
  }, [reportExpanded]);

  useEffect(() => {
    updateReportOverflow();
    if (typeof window === "undefined") return;
    window.addEventListener("resize", updateReportOverflow);
    return () => {
      window.removeEventListener("resize", updateReportOverflow);
    };
  }, [reportAst, reportExpanded, updateReportOverflow]);

  const activeHunk = activeHunkIndex !== null ? (diffHunks[activeHunkIndex] ?? null) : null;

  return (
    <div className={mode === "both" ? "split-grid" : undefined}>
      {mode !== "report" ? (
        <section className="panel-card" aria-labelledby={diffTitleId}>
          <div className="panel-header">
            <div>
              <h2 id={diffTitleId} className="panel-title">
                {diff
                  ? `${diff.title} (${formatLocalizedNumber(diff.totalLines)} ligne${diff.totalLines > 1 ? "s" : ""})`
                  : "Modifications Git"}
              </h2>
              {diff ? (
                <TechnicalDetails
                  title={t("topbar.technicalDetails")}
                  className="space-mt-2"
                  entries={[
                    {
                      label: "Comparaison",
                      value: `${diff.path} (${diff.baseRevision} → ${diff.targetRevision})`,
                    },
                  ]}
                />
              ) : diffSubtitle ? (
                <p className="space-subtitle">{diffSubtitle}</p>
              ) : null}
            </div>
            <span className="badge" data-testid="diff-and-report-badge-connection-read-only">
              {diff
                ? t("topbar.connectionReadOnly")
                : diffErrorLabel
                  ? t("ui.components.DiffAndReportPanel.erreur_ab546c")
                  : (diffBadgeLabel ?? t("ui.components.DiffAndReportPanel.indisponible_c04980"))}
            </span>
          </div>
          {diff ? (
            <>
              <div className="diff-toolbar" data-testid="diff-change-nav">
                <div className="space-actions">
                  <span className="badge" data-testid="diff-change-counter" role="status">
                    {diffHunks.length === 0
                      ? t("ui.components.DiffAndReportPanel.aucune_difference_6ba402")
                      : activeHunk !== null && activeHunkIndex !== null
                        ? `Changement ${String(activeHunkIndex + 1)} / ${String(diffHunks.length)} · ligne ${String(activeHunk.startLine)}`
                        : `${String(diffHunks.length)} changement${diffHunks.length > 1 ? "s" : ""}`}
                  </span>
                  {diffHunks.length > 0 && activeHunkIndex === null ? (
                    <Button
                      className="control-button"
                      onPress={() => {
                        jumpToHunk(0);
                      }}
                      data-testid="diff-and-report-btn-premier-changement"
                    >
                      {t("ui.components.DiffAndReportPanel.premier_changement_cc1e8c")}{" "}
                    </Button>
                  ) : null}
                  <Button
                    className="control-button"
                    isDisabled={diffHunks.length === 0}
                    onPress={() => {
                      jumpToHunk(activeHunkIndex === null ? 0 : activeHunkIndex - 1);
                    }}
                    data-testid="diff-and-report-btn-changement-precedent"
                  >
                    {t("ui.components.DiffAndReportPanel.changement_precedent_239a78")}{" "}
                  </Button>
                  <Button
                    className="control-button"
                    isDisabled={diffHunks.length === 0}
                    onPress={() => {
                      jumpToHunk(activeHunkIndex === null ? 0 : activeHunkIndex + 1);
                    }}
                    data-testid="diff-and-report-btn-changement-suivant"
                  >
                    {t("ui.components.DiffAndReportPanel.changement_suivant_63330b")}{" "}
                  </Button>
                </div>
                <div className="space-actions">
                  <Button
                    className="control-button"
                    data-testid="diff-layout-toggle"
                    aria-pressed={diffLayoutMode === "unified"}
                    onPress={() => {
                      setUserDiffLayout(diffLayoutMode === "unified" ? "side-by-side" : "unified");
                    }}
                  >
                    {diffLayoutMode === "unified"
                      ? t("ui.components.DiffAndReportPanel.vue_cote_a_cote_d91e2a")
                      : t("ui.components.DiffAndReportPanel.vue_unifiee_1d59fe")}
                  </Button>
                  {diffLayoutMode === "side-by-side" ? (
                    <Button
                      className="control-button"
                      aria-pressed={wrapLines}
                      onPress={() => {
                        setWrapLines((prev) => !prev);
                      }}
                      data-testid="diff-and-report-btn-sans-retour-a-la-ligne"
                    >
                      {wrapLines
                        ? t("ui.components.DiffAndReportPanel.sans_retour_a_la_ligne_bfc508")
                        : t("ui.components.DiffAndReportPanel.retour_a_la_ligne_c5f77c")}
                    </Button>
                  ) : null}
                </div>
              </div>
              <div
                className={
                  diffLayoutMode === "unified"
                    ? "diff-column-headers diff-column-headers-unified"
                    : "diff-column-headers"
                }
                data-testid="diff-column-headers"
              >
                {diffLayoutMode === "unified" ? (
                  <span>
                    {t("ui.components.DiffAndReportPanel.vue_unifiee_base_390111")}
                    {diff.baseRevision}
                    {t("ui.components.DiffAndReportPanel.cible_b28722")}
                    {diff.targetRevision})
                  </span>
                ) : (
                  <>
                    <span>
                      {t("ui.components.DiffAndReportPanel.base_4dbdb3")}
                      {diff.baseRevision})
                    </span>
                    <span>
                      {t("ui.components.DiffAndReportPanel.cible_cc6b63")}
                      {diff.targetRevision})
                    </span>
                  </>
                )}
              </div>
              {diffLayoutMode === "unified" ? (
                <div
                  ref={unifiedHostRef}
                  className="diff-unified-view"
                  data-testid="diff-unified-view"
                  role="region"
                  aria-label={t(
                    "ui.components.DiffAndReportPanel.diff_unifie_de_p0_ligne_p1_e7445f",
                    {
                      p0: formatLocalizedNumber(diff.totalLines),
                      p1: diff.totalLines > 1 ? "s" : "",
                    },
                  )}
                >
                  {unifiedEntries.map((entry) => (
                    <div
                      key={entry.key}
                      data-hunk-index={
                        entry.hunkIndex !== null ? String(entry.hunkIndex) : undefined
                      }
                      className={
                        entry.kind === "removed"
                          ? `diff-unified-line diff-unified-line-removed${
                              entry.hunkIndex === activeHunkIndex ? " diff-unified-line-active" : ""
                            }`
                          : entry.kind === "added"
                            ? `diff-unified-line diff-unified-line-added${
                                entry.hunkIndex === activeHunkIndex
                                  ? " diff-unified-line-active"
                                  : ""
                              }`
                            : "diff-unified-line"
                      }
                    >
                      <span className="diff-unified-lineno">
                        {entry.kind === "separator" ? "···" : String(entry.lineNumber)}
                      </span>
                      <span aria-hidden="true">
                        {entry.kind === "removed" ? "−" : entry.kind === "added" ? "+" : " "}
                      </span>
                      <span>{entry.text}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div
                  ref={mergeHostRef}
                  className="codemirror-host"
                  data-testid="codemirror-diff-host"
                  data-editor-theme={isDarkTheme ? "dark" : "light"}
                  aria-label={`Diff CodeMirror de ${formatLocalizedNumber(diff.totalLines)} ligne${diff.totalLines > 1 ? "s" : ""}`}
                />
              )}
            </>
          ) : diffErrorLabel ? (
            <div className="space-error-box" role="alert" data-testid="diff-error-state">
              <span>{diffErrorLabel}</span>
            </div>
          ) : (
            <p className="space-empty-note" role="status" data-testid="diff-empty-state">
              {diffEmptyLabel}
            </p>
          )}
        </section>
      ) : null}

      {mode !== "diff" ? (
        <section className="panel-card" aria-labelledby={reportTitleId}>
          <div className="panel-header">
            <div>
              <h2 id={reportTitleId} className="panel-title">
                {t("ui.components.DiffAndReportPanel.lecture_du_rapport_fd938f")}{" "}
              </h2>
              {reportSubtitle ? (
                <p className="space-subtitle" data-testid="report-reader-subtitle">
                  {reportSubtitle}
                </p>
              ) : null}
              {reportAst ? (
                <TechnicalDetails
                  title={reportDetailsTitle}
                  className="space-mt-2"
                  entries={[
                    { label: "Nœuds", value: reportAst.total_nodes, mono: false },
                    { label: "HTML bloqué", value: reportAst.blocked_raw_html_count, mono: false },
                    { label: "URLs bloquées", value: reportAst.blocked_url_count, mono: false },
                  ]}
                />
              ) : null}
            </div>
            <div className="header-meta">
              {reportHeaderAction}
              {reportAst ? (
                <Button
                  className="control-button"
                  data-testid="report-expand-toggle"
                  aria-expanded={reportExpanded}
                  onPress={() => {
                    setReportExpanded((prev) => !prev);
                  }}
                >
                  {reportExpanded
                    ? t("ui.components.DiffAndReportPanel.reduire_l_apercu_982d2c")
                    : t("ui.components.DiffAndReportPanel.deployer_tout_le_rapport_985fb0")}
                </Button>
              ) : null}
              {reportAst ? (
                reportAst.truncated ? (
                  <span
                    className="badge badge-attention"
                    data-testid="diff-and-report-badge-contenu-tronque-au-plafond"
                  >
                    {t("ui.components.DiffAndReportPanel.contenu_tronque_au_plafond_8e33e9")}
                  </span>
                ) : null
              ) : reportErrorLabel ? (
                <span className="badge badge-danger" data-testid="diff-and-report-badge-erreur">
                  {t("ui.components.DiffAndReportPanel.erreur_ab546c")}
                </span>
              ) : null}
            </div>
          </div>
          {reportAst ? (
            <>
              <div
                ref={reportScrollRef}
                className={
                  reportExpanded
                    ? "markdown-ast-view markdown-ast-view-expanded"
                    : "markdown-ast-view"
                }
                data-testid="markdown-ast-report"
                onScroll={updateReportOverflow}
              >
                {renderBlockNodes(reportAst.blocks, "report")}
              </div>
              {!reportExpanded && hasMoreReportContent ? (
                <div
                  className="report-scroll-more-hint"
                  role="status"
                  data-testid="report-scroll-more-hint"
                >
                  <span>
                    {t("ui.components.DiffAndReportPanel.suite_du_rapport_disponible__90d4a0")}
                  </span>
                </div>
              ) : null}
            </>
          ) : reportErrorLabel ? (
            <div className="space-error-box" role="alert" data-testid="report-error-state">
              <span>{reportErrorLabel}</span>
            </div>
          ) : (
            <p className="space-empty-note" role="status" data-testid="report-empty-state">
              {reportEmptyLabel}
            </p>
          )}
        </section>
      ) : null}
    </div>
  );
}
