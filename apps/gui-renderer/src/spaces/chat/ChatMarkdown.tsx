// SPDX-License-Identifier: Apache-2.0

import { useEffect, useId, useState } from "react";
import { Button } from "react-aria-components";
import { Skeleton } from "../../components/Skeleton";
import { buildSafeFallbackMarkdownAst, sanitizeHttpUrl } from "../../ipc/tauriBridge";
import type {
  MarkdownBlockNode,
  MarkdownDocumentAst,
  MarkdownInlineNode,
  TransportAdapter,
} from "../../ipc/types";

export function CopyText({ text, label = "Copier" }: { text: string; label?: string }) {
  const [feedback, setFeedback] = useState<string | null>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback("Copié");
    } catch {
      setFeedback("Copie indisponible. Sélectionnez le texte pour le copier.");
    }
  }
  return (
    <span className="chat-copy-control">
      <Button
        className="chat-text-button"
        onPress={() => {
          void copy();
        }}
      >
        {label}
      </Button>
      {feedback ? <span role="status">{feedback}</span> : null}
    </span>
  );
}

function InlineContent({
  nodes,
  newTabHintId,
}: {
  nodes: readonly MarkdownInlineNode[];
  newTabHintId: string;
}) {
  return nodes.map((node, index) => {
    switch (node.kind) {
      case "text":
        return <span key={index}>{node.text}</span>;
      case "strong":
        return (
          <strong key={index}>
            <InlineContent nodes={node.children} newTabHintId={newTabHintId} />
          </strong>
        );
      case "emphasis":
        return (
          <em key={index}>
            <InlineContent nodes={node.children} newTabHintId={newTabHintId} />
          </em>
        );
      case "strikethrough":
        return (
          <del key={index}>
            <InlineContent nodes={node.children} newTabHintId={newTabHintId} />
          </del>
        );
      case "code":
        return <code key={index}>{node.text}</code>;
      case "link": {
        const href = sanitizeHttpUrl(node.href);
        return href === null ? (
          <span key={index}>
            <InlineContent nodes={node.children} newTabHintId={newTabHintId} />
          </span>
        ) : (
          <a
            key={index}
            href={href}
            title={
              node.title
                ? `${node.title} (ouvre dans un nouvel onglet)`
                : "Ouvre dans un nouvel onglet"
            }
            aria-describedby={newTabHintId}
            target="_blank"
            rel="noopener noreferrer"
          >
            <InlineContent nodes={node.children} newTabHintId={newTabHintId} />
          </a>
        );
      }
      case "soft_break":
        return " ";
      case "hard_break":
        return <br key={index} />;
    }
  });
}

function Blocks({
  blocks,
  newTabHintId,
}: {
  blocks: readonly MarkdownBlockNode[];
  newTabHintId: string;
}) {
  return blocks.map((block, index) => {
    switch (block.kind) {
      case "heading": {
        const content = <InlineContent nodes={block.children} newTabHintId={newTabHintId} />;
        const targetLevel = Math.max(block.level + 2, 3);
        if (targetLevel === 3) return <h3 key={index}>{content}</h3>;
        if (targetLevel === 4) return <h4 key={index}>{content}</h4>;
        if (targetLevel === 5) return <h5 key={index}>{content}</h5>;
        if (targetLevel === 6) {
          return (
            <h6 key={index} className="chat-heading-level-6">
              {content}
            </h6>
          );
        }
        return (
          // eslint-disable-next-line jsx-a11y/no-redundant-roles -- AUI-0944 : preserve ARIA heading hierarchy (levels 7-8) on h6 for Markdown levels 5-6.
          <h6
            key={index}
            role="heading"
            aria-level={targetLevel}
            className={`chat-heading-level-${String(targetLevel)}`}
          >
            {content}
          </h6>
        );
      }
      case "paragraph":
        return (
          <p key={index}>
            <InlineContent nodes={block.children} newTabHintId={newTabHintId} />
          </p>
        );
      case "list": {
        const items = block.items.map((item, itemIndex) => (
          <li key={itemIndex}>
            <Blocks blocks={item} newTabHintId={newTabHintId} />
          </li>
        ));
        return block.ordered ? (
          <ol key={index} start={block.start}>
            {items}
          </ol>
        ) : (
          <ul key={index}>{items}</ul>
        );
      }
      case "blockquote":
        return (
          <blockquote key={index}>
            <Blocks blocks={block.children} newTabHintId={newTabHintId} />
          </blockquote>
        );
      case "code_block":
        return (
          <div className="chat-code" key={index}>
            <div className="chat-code-header">
              <span>{block.language ?? "Code"}</span>
              <CopyText text={block.code} label="Copier le code" />
            </div>
            {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users need to scroll long code without moving the page. */}
            <pre tabIndex={0} aria-label="Bloc de code">
              <code>{block.code}</code>
            </pre>
          </div>
        );
      case "thematic_break":
        return <hr key={index} />;
      case "table":
        return (
          <div
            className="chat-table-scroll"
            key={index}
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- The table scroll region must be reachable by keyboard.
            tabIndex={0}
            role="region"
            aria-label="Tableau de la réponse"
          >
            <table>
              <thead>
                <tr>
                  {block.headers.map((cell, cellIndex) => (
                    <th key={cellIndex} scope="col">
                      <InlineContent nodes={cell} newTabHintId={newTabHintId} />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {row.map((cell, cellIndex) => (
                      <td key={cellIndex}>
                        <InlineContent nodes={cell} newTabHintId={newTabHintId} />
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

export function ChatMarkdown({ body, transport }: { body: string; transport: TransportAdapter }) {
  const newTabHintId = useId();
  const [parsed, setParsed] = useState<{ body: string; ast: MarkdownDocumentAst } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void transport.renderMarkdownAst(body).then(
      (ast) => {
        if (!active) return;
        const safeAst = Array.isArray((ast as Partial<MarkdownDocumentAst> | null)?.blocks)
          ? ast
          : buildSafeFallbackMarkdownAst(body);
        setParsed({ body, ast: safeAst });
      },
      () => {
        if (active) setFailed(body);
      },
    );
    return () => {
      active = false;
    };
  }, [body, transport]);
  if (parsed?.body !== body) {
    if (failed === body) {
      return (
        <p className="chat-message-body">
          {body}
          <small className="chat-markdown-fallback">
            Mise en forme indisponible. Texte intégral conservé.
          </small>
        </p>
      );
    }
    return (
      <Skeleton
        variant="inline"
        label="Mise en forme de la réponse…"
        className="chat-markdown-pending"
      />
    );
  }
  return (
    <div className="chat-markdown">
      <span id={newTabHintId} className="sr-only">
        Ouvre dans un nouvel onglet
      </span>
      <Blocks blocks={parsed.ast.blocks} newTabHintId={newTabHintId} />
      {parsed.ast.truncated ? (
        <p role="status" className="chat-muted">
          Mise en forme limitée à la taille autorisée.
        </p>
      ) : null}
    </div>
  );
}
