// SPDX-License-Identifier: Apache-2.0

import { formatLocalizedLocaleString } from "../i18n/formatters";
import { redactSecretsForAiPrompt } from "./secretRedaction";
import { t } from "../i18n";

export type ExportableChatMessage = {
  readonly role: string;
  readonly body: string;
  readonly createdAt?: number | string | null;
  readonly model?: string | null;
};

export function sanitizeFilenameSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned.length > 0 ? cleaned : fallback;
}

function formatExportTimestamp(value: number | string | null | undefined, exact = false): string {
  if (value === null || value === undefined) {
    return formatLocalizedLocaleString(new Date());
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const local = formatLocalizedLocaleString(date);
  return exact ? `${local} [${date.toISOString()}]` : local;
}

export function buildChatMarkdown({
  title,
  projectName,
  modelLabel,
  messages,
}: {
  readonly title: string;
  readonly projectName?: string | null;
  readonly modelLabel?: string | null;
  readonly messages: readonly ExportableChatMessage[];
}): string {
  const lines: string[] = [
    `# ${title.trim() || "Conversation OVPT Unleash"}`,
    "",
    t("ui.spaces.ChatSpace.date_d_export_p0_52f25c", { p0: formatExportTimestamp(Date.now()) }),
  ];
  if (projectName) {
    lines.push(t("ui.utils.markdownExport.projet_p0_1096f5", { p0: projectName }));
  }
  if (modelLabel) {
    lines.push(t("ui.spaces.ChatSpace.modele_actif_p0_64ba67", { p0: modelLabel }));
  }
  lines.push(
    t("ui.spaces.ChatSpace.messages_p0_f44063", { p0: String(messages.length) }),
    "",
    "---",
    "",
  );

  if (messages.length === 0) {
    lines.push(t("ui.spaces.ChatSpace.aucun_message_enregistre_dan_e73e28"), "");
  } else {
    for (const msg of messages) {
      const speaker =
        msg.role === "assistant"
          ? `Assistant${msg.model ? ` (${msg.model})` : ""}`
          : msg.role === "system"
            ? t("ui.spaces.ChatSpace.systeme_62d095")
            : "Vous";
      const when =
        msg.createdAt !== null && msg.createdAt !== undefined
          ? ` · ${formatExportTimestamp(msg.createdAt, true)}`
          : "";
      const safeBody = redactSecretsForAiPrompt(msg.body).redacted;
      lines.push(`## ${speaker}${when}`, "", safeBody, "");
    }
  }

  return lines.join("\n");
}

export function buildWorkflowMarkdown({
  name,
  description,
  modelPolicy,
  steps,
  sourceJson,
}: {
  readonly name: string;
  readonly description?: string | null;
  readonly modelPolicy?: string | null;
  readonly steps: readonly {
    readonly id: string;
    readonly label: string;
    readonly kind: string;
    readonly detail?: string | null;
  }[];
  readonly sourceJson?: string | null;
}): string {
  const policyLabel =
    modelPolicy === "forbidden"
      ? t("ui.utils.markdownExport.sans_appel_ia_execution_dete_07020a")
      : modelPolicy === "local_only"
        ? t("ui.utils.markdownExport.modele_local_uniquement_799adc")
        : t("ui.utils.markdownExport.modele_autorise_sous_budget__cdf173");

  const lines: string[] = [
    `# Workflow : ${name.trim() || "Workflow sans titre"}`,
    "",
    t("ui.utils.markdownExport.exporte_le_p0_c187c3", { p0: formatExportTimestamp(Date.now()) }),
    t("ui.utils.markdownExport.politique_ia_p0_4cb2c0", { p0: policyLabel }),
    t("ui.utils.markdownExport.nombre_d_etapes_p0_045545", { p0: String(steps.length) }),
  ];
  if (description && description.trim().length > 0) {
    lines.push("", "## Objectif", "", redactSecretsForAiPrompt(description.trim()).redacted);
  }
  lines.push("", "## Étapes", "");
  if (steps.length === 0) {
    lines.push(t("ui.utils.markdownExport.aucune_etape_structuree_dete_86f58a"));
  } else {
    steps.forEach((step, idx) => {
      lines.push(
        `${String(idx + 1)}. **${step.label}** (${step.kind})${step.detail ? ` — ${step.detail}` : ""}`,
      );
    });
  }

  if (sourceJson && sourceJson.trim().length > 0) {
    const safeSource = redactSecretsForAiPrompt(sourceJson).redacted;
    lines.push("", "## Définition complète", "", "```json", safeSource, "```", "");
  }

  return lines.join("\n");
}

function triggerTextDownload(filename: string, content: string, mimeType: string): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return false;
  }
  try {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    window.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 1000);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.rel = "noopener";
    link.style.display = "none";
    document.body.appendChild(link);
    try {
      link.click();
      return true;
    } finally {
      link.remove();
    }
  } catch {
    return false;
  }
}

export function downloadMarkdownFile(filename: string, content: string): boolean {
  const safeName = filename.endsWith(".md") ? filename : `${filename}.md`;
  return triggerTextDownload(safeName, content, "text/markdown;charset=utf-8");
}

export function downloadJsonFile(filename: string, content: string): boolean {
  const safeName = filename.endsWith(".json") ? filename : `${filename}.json`;
  const safeContent = redactSecretsForAiPrompt(content).redacted;
  return triggerTextDownload(safeName, safeContent, "application/json;charset=utf-8");
}
