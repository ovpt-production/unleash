// SPDX-License-Identifier: Apache-2.0

import { useEffect, useId, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { OvptTable } from "../../components/ovpt-ui/OvptTable";
import { Skeleton } from "../../components/Skeleton";
import { sanitizeHttpUrl } from "../../ipc/tauriBridge";
import type {
  MarkdownBlockNode,
  MarkdownDocumentAst,
  MarkdownInlineNode,
  TransportAdapter,
} from "../../ipc/types";
import { t, useI18n } from "../../i18n";

export function CopyText({
  text,
  label = t("ui.components.wizards.RemoteAccessWizard.copier_cdd28e"),
}: {
  text: string;
  label?: string;
}) {
  useI18n();
  const [feedback, setFeedback] = useState<{
    readonly text: string;
    readonly message: string;
  } | null>(null);
  const latestTextRef = useRef(text);
  latestTextRef.current = text;

  useEffect(() => {
    setFeedback((prev) => (prev && prev.text !== text ? null : prev));
  }, [text]);

  async function copy() {
    const targetText = text;
    try {
      await navigator.clipboard.writeText(targetText);
      if (latestTextRef.current === targetText) {
        setFeedback({
          text: targetText,
          message: t("ui.components.VersionBadge.copie_b3ae01"),
        });
      }
    } catch {
      if (latestTextRef.current === targetText) {
        setFeedback({
          text: targetText,
          message: t("ui.spaces.chat.ChatMarkdown.copie_indisponible_selection_e98ded"),
        });
      }
    }
  }
  const visibleFeedback = feedback?.text === text ? feedback.message : null;
  return (
    <span className="chat-copy-control">
      <Button
        className="chat-text-button"
        onPress={() => {
          void copy();
        }}
        data-testid="chat-markdown-btn-item-l34"
      >
        {label}
      </Button>
      {visibleFeedback ? (
        <span role="status" data-testid="chat-markdown-alert-item-l42">
          {visibleFeedback}
        </span>
      ) : null}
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
  useI18n();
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
                ? t("ui.spaces.chat.ChatMarkdown.lien_avec_titre_nouvel_onglet", {
                    title: node.title,
                  })
                : t("ui.spaces.chat.ChatMarkdown.ouvre_dans_un_nouvel_onglet_684535")
            }
            aria-describedby={newTabHintId}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="chat-markdown-link-item-l86"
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
  useI18n();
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
              <CopyText
                text={block.code}
                label={t("ui.spaces.chat.ChatMarkdown.copier_le_code_ffdfce")}
              />
            </div>
            {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users need to scroll long code without moving the page. */}
            <pre tabIndex={0} aria-label={t("ui.spaces.chat.ChatMarkdown.bloc_de_code_316127")}>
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
            aria-label={t("ui.spaces.chat.ChatMarkdown.tableau_de_la_reponse_bf933d")}
          >
            <OvptTable
              testId={`chat-markdown-table-${String(index)}`}
              ariaLabel={t("ui.spaces.chat.ChatMarkdown.tableau_de_la_reponse_bf933d")}
              dense
              columns={block.headers.map((cell, cellIndex) => ({
                key: `col-${String(cellIndex)}`,
                header: <InlineContent nodes={cell} newTabHintId={newTabHintId} />,
                render: (row: readonly (readonly MarkdownInlineNode[])[]) => (
                  <InlineContent nodes={row[cellIndex] ?? []} newTabHintId={newTabHintId} />
                ),
              }))}
              rows={block.rows}
              getRowKey={(_, rowIndex) => String(rowIndex)}
            />
          </div>
        );
    }
  });
}

export function ChatMarkdown({ body, transport }: { body: string; transport: TransportAdapter }) {
  useI18n();
  const newTabHintId = useId();
  const [parsed, setParsed] = useState<{ body: string; ast: MarkdownDocumentAst } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void transport.renderMarkdownAst(body).then(
      (ast) => {
        if (!active) return;
        const blocks = (ast as Partial<MarkdownDocumentAst> | null)?.blocks;
        if (!Array.isArray(blocks) || (blocks.length === 0 && body.trim().length > 0)) {
          setFailed(body);
          return;
        }
        setFailed((prev) => (prev === body ? null : prev));
        setParsed({ body, ast });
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
            {t("ui.spaces.chat.ChatMarkdown.mise_en_forme_indisponible_t_748723")}{" "}
          </small>
        </p>
      );
    }
    return (
      <Skeleton
        variant="inline"
        label={t("ui.spaces.chat.ChatMarkdown.mise_en_forme_de_la_reponse_2ae61e")}
        className="chat-markdown-pending"
      />
    );
  }
  return (
    <div className="chat-markdown">
      <span id={newTabHintId} className="sr-only">
        {t("ui.spaces.chat.ChatMarkdown.ouvre_dans_un_nouvel_onglet_684535")}{" "}
      </span>
      <Blocks blocks={parsed.ast.blocks} newTabHintId={newTabHintId} />
      {parsed.ast.truncated ? (
        <p
          role="status"
          className="chat-muted"
          data-testid="chat-markdown-alert-mise-en-forme-limitee-a-la-t"
        >
          {t("ui.spaces.chat.ChatMarkdown.mise_en_forme_limitee_a_la_t_739257")}{" "}
        </p>
      ) : null}
    </div>
  );
}
