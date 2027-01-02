// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Dialog, Heading, Modal, ModalOverlay } from "react-aria-components";
import { Check, ChevronRight, Clock, Copy, FileCode2, X } from "lucide-react";
import { formatLocalizedNumber } from "../../i18n/formatters";
import { formatExactTimeFr, HumanTime } from "./HumanTime";
import { looksLikeMachineId } from "./humanIdentity";
import { useToast } from "./ToastProvider";
import { t, useI18n } from "../../i18n";

const rawSerializationCache = new WeakMap<object, string>();

function serializeRawData(data: unknown): string | null {
  if (data === undefined || data === null) {
    return null;
  }
  if (typeof data === "string") {
    return data;
  }
  if (typeof data === "object") {
    const cached = rawSerializationCache.get(data);
    if (cached !== undefined) {
      return cached;
    }
    const serialized = JSON.stringify(data, null, 2);
    rawSerializationCache.set(data, serialized);
    return serialized;
  }
  return JSON.stringify(data, null, 2);
}

export type StructuredBadge = {
  readonly label: string;
  readonly tone?: "default" | "success" | "attention" | "danger" | "info";
};

export type StructuredField = {
  readonly label: string;
  readonly value: string | number | boolean | null | undefined;
  readonly timestamp?: string | number | null | undefined;
  readonly mono?: boolean;
};

export type StructuredTimelineStep = {
  readonly id: string;
  readonly title: string;
  readonly detail?: string | null | undefined;
  readonly timestamp?: string | number | null | undefined;
  readonly tone?: "default" | "success" | "attention" | "danger";
};

export type StructuredDiffBlock = {
  readonly before: string;
  readonly after: string;
  readonly beforeLabel?: string;
  readonly afterLabel?: string;
};

const HUMAN_KEY_LABELS: Readonly<Record<string, string>> = {
  status: "Statut",
  state: "État",
  mode: "Mode",
  name: "Nom",
  get title() {
    return t("ui.components.ui.StructuredDetailModal.titre_eb9789");
  },
  get description() {
    return t("ui.components.ui.StructuredDetailModal.description_55f8eb");
  },
  reason: "Motif",
  get phase() {
    return t("ui.components.ui.StructuredDetailModal.etape_13146b");
  },
  get outcome() {
    return t("ui.components.ui.StructuredDetailModal.resultat_7186e8");
  },
  model: "Modèle",
  provider_kind: "Fournisseur",
  data_locality: "Localité des données",
  placement_class: "Hébergement",
  get model_policy() {
    return t("ui.components.ui.StructuredDetailModal.politique_ia_505950");
  },
  get workflow_id() {
    return t("ui.components.ui.StructuredDetailModal.procedure_21a628");
  },
  version: "Version",
  get revision() {
    return t("ui.components.VersionBadge.revision_d6cbfa");
  },
  get scope() {
    return t("ui.components.ProviderProfilesPanel.portee_f42a1d");
  },
  scope_kind: "Portée",
  classification: "Catégorie",
  get decision() {
    return t("ui.components.ui.StructuredDetailModal.decision_288791");
  },
  verdict: "Verdict",
  get duration_ms() {
    return t("ui.components.ui.StructuredDetailModal.duree_ms_077413");
  },
  latency_ms: "Latence (ms)",
  count: "Nombre",
  get total() {
    return t("ui.components.ui.StructuredDetailModal.total_b25928");
  },
  get step_count() {
    return t("ui.components.ui.StructuredDetailModal.etapes_adabc0");
  },
  get steps() {
    return t("ui.components.ui.StructuredDetailModal.etapes_adabc0");
  },
  get nodes() {
    return t("ui.components.ui.StructuredDetailModal.etapes_adabc0");
  },
  actions: "Actions",
  warnings: "Avertissements",
  get errors() {
    return t("ui.components.ui.StructuredDetailModal.erreurs_e10ab7");
  },
  get diagnostics() {
    return t("ui.components.ui.StructuredDetailModal.diagnostics_3af227");
  },
};

function humanizeKey(key: string): string {
  const mapped = HUMAN_KEY_LABELS[key];
  if (mapped) return mapped;
  const cleaned = key.replace(/[_-]+/g, " ").trim();
  return cleaned.length > 0 ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : key;
}

function summarizeScalar(value: unknown, includeIdentifiers = false): string {
  if (value === null || value === undefined)
    return t("ui.components.ui.StructuredDetailModal.non_renseigne_9ccfe1");
  if (typeof value === "boolean")
    return value
      ? t("ui.components.ui.StructuredDetailModal.oui_eaa02f")
      : t("ui.components.ui.StructuredDetailModal.non_a72199");
  if (typeof value === "number") return formatLocalizedNumber(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return t("ui.components.ui.StructuredDetailModal.vide_10784a");
    if (!includeIdentifiers && looksLikeMachineId(trimmed)) {
      return t("ui.components.ui.StructuredDetailModal.reference_interne_voir_sourc_477aeb");
    }
    const codePoints = Array.from(trimmed);
    return codePoints.length > 140 ? `${codePoints.slice(0, 137).join("")}…` : trimmed;
  }
  if (Array.isArray(value)) {
    return `${String(value.length)} ${value.length > 1 ? "éléments" : "élément"}`;
  }
  if (typeof value === "object") {
    const count = Object.keys(value).length;
    return `${String(count)} ${count > 1 ? "propriétés" : "propriété"}`;
  }
  return t("ui.components.ui.StructuredDetailModal.donnee_structuree_947f62");
}

export function extractStructuredFields(
  data: unknown,
  maxFields = 14,
  includeIdentifiers = false,
): StructuredField[] {
  if (data === null || data === undefined) return [];
  const fields: StructuredField[] = [];
  const pushEntry = (label: string, val: unknown, depth: number) => {
    if (val === null || val === undefined || fields.length >= maxFields) return;
    if (Array.isArray(val)) {
      if (depth < 2 && val.length > 0 && val.length <= 4) {
        val.forEach((item, idx) => {
          pushEntry(`${label} #${String(idx + 1)}`, item, depth + 1);
        });
        return;
      }
      fields.push({ label, value: summarizeScalar(val, includeIdentifiers) });
      return;
    }
    if (typeof val === "object") {
      const entries = Object.entries(val as Record<string, unknown>).filter(
        ([, v]) => v !== null && v !== undefined,
      );
      if (depth < 2 && entries.length > 0 && entries.length <= 6) {
        for (const [subKey, subVal] of entries) {
          if (
            !includeIdentifiers &&
            /(?:^|_)(?:uuid|id|digest|hash|sha256|sub|token|secret)$/i.test(subKey) &&
            typeof subVal === "string" &&
            looksLikeMachineId(subVal)
          ) {
            continue;
          }
          pushEntry(`${label} · ${humanizeKey(subKey)}`, subVal, depth + 1);
          if (fields.length >= maxFields) break;
        }
        return;
      }
      fields.push({ label, value: summarizeScalar(val, includeIdentifiers) });
      return;
    }
    fields.push({
      label,
      value: summarizeScalar(val, includeIdentifiers),
      mono: includeIdentifiers && typeof val === "string" && looksLikeMachineId(val),
    });
  };

  if (Array.isArray(data)) {
    data.slice(0, 4).forEach((item, idx) => {
      pushEntry(
        t("ui.components.ui.StructuredDetailModal.entree_p0_54573f", { p0: String(idx + 1) }),
        item,
        1,
      );
    });
    return fields;
  }
  if (typeof data !== "object") {
    return [
      {
        label: t("ui.components.ui.StructuredDetailModal.valeur_68f92b"),
        value: summarizeScalar(data, includeIdentifiers),
      },
    ];
  }
  for (const [key, val] of Object.entries(data as Record<string, unknown>)) {
    if (val === null || val === undefined) continue;
    if (
      !includeIdentifiers &&
      /(?:^|_)(?:uuid|id|digest|hash|sha256|sub|token|secret)$/i.test(key) &&
      typeof val === "string" &&
      looksLikeMachineId(val)
    ) {
      continue;
    }
    pushEntry(humanizeKey(key), val, 0);
    if (fields.length >= maxFields) break;
  }
  return fields;
}

export function computeSimpleLineDiff(
  before: string,
  after: string,
): readonly { readonly kind: "same" | "remove" | "add"; readonly line: string }[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const bSet = new Set(b);
  const aSet = new Set(a);
  const rows: { readonly kind: "same" | "remove" | "add"; readonly line: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const la = a[i];
    const lb = b[j];
    if (la !== undefined && lb !== undefined && la === lb) {
      rows.push({ kind: "same", line: la });
      i += 1;
      j += 1;
    } else if (la !== undefined && !bSet.has(la)) {
      rows.push({ kind: "remove", line: la });
      i += 1;
    } else if (lb !== undefined && !aSet.has(lb)) {
      rows.push({ kind: "add", line: lb });
      j += 1;
    } else {
      if (la !== undefined) {
        rows.push({ kind: "remove", line: la });
        i += 1;
      }
      if (lb !== undefined) {
        rows.push({ kind: "add", line: lb });
        j += 1;
      }
    }
  }
  return rows;
}

export function VisualDiffView({ diff }: { readonly diff: StructuredDiffBlock }) {
  useI18n();
  const rows = computeSimpleLineDiff(diff.before, diff.after);
  const addedCount = rows.filter((row) => row.kind === "add").length;
  const removedCount = rows.filter((row) => row.kind === "remove").length;
  return (
    <div
      className="ui-diff-view"
      role="region"
      aria-label={t("ui.components.ui.StructuredDetailModal.comparaison_avant_et_apres_8de2cf")}
    >
      <div className="ui-diff-header">
        <span
          className="ui-diff-pill ui-diff-pill-remove"
          data-testid="structured-detail-badge-item-l293"
        >
          {diff.beforeLabel ?? "Avant"}
        </span>
        <span className="ui-diff-pill ui-diff-pill-add" data-testid="structured-detail-badge-apres">
          {diff.afterLabel ?? t("ui.components.ui.StructuredDetailModal.apres_546e1c")}
        </span>
        <span className="sr-only">
          {String(addedCount)}{" "}
          {addedCount > 1
            ? t("ui.components.ui.StructuredDetailModal.lignes_ajoutees_dd8764")
            : t("ui.components.ui.StructuredDetailModal.ligne_ajoutee_e2e886")}
          , {String(removedCount)}{" "}
          {removedCount > 1
            ? t("ui.components.ui.StructuredDetailModal.lignes_supprimees_6561d8")
            : t("ui.components.ui.StructuredDetailModal.ligne_supprimee_abd422")}
          .
        </span>
      </div>
      <div className="ui-diff-lines">
        {rows.map((row, idx) => (
          <div
            key={idx}
            className={`ui-diff-line ui-diff-line-${row.kind}`}
            data-diff-kind={row.kind}
          >
            <span className="ui-diff-gutter" aria-hidden="true">
              {row.kind === "add" ? "+" : row.kind === "remove" ? "−" : " "}
            </span>
            <span className="sr-only">
              {row.kind === "add"
                ? t("ui.components.ui.StructuredDetailModal.ligne_ajoutee_a443f0")
                : row.kind === "remove"
                  ? t("ui.components.ui.StructuredDetailModal.ligne_supprimee_2ffbf3")
                  : t("ui.components.ui.StructuredDetailModal.ligne_inchangee_322a9b")}
            </span>
            <code className="ui-diff-text">{row.line || " "}</code>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Vue structurée en ligne (cartes clé-valeur + source technique repliée par défaut).
 * Remplace tout affichage brut `<pre>{JSON.stringify(...)}</pre>`.
 */
export function StructuredDataView({
  title,
  data,
  fields,
  badges,
  timeline,
  diff,
  rawLabel = t("ui.components.ui.StructuredDetailModal.source_technique_fc16ec"),
  rawTestId,
  copyTestId,
  compact = false,
  includeIdentifiers = false,
}: {
  readonly title?: string | undefined;
  readonly data?: unknown;
  readonly fields?: readonly StructuredField[] | undefined;
  readonly badges?: readonly StructuredBadge[] | undefined;
  readonly timeline?: readonly StructuredTimelineStep[] | undefined;
  readonly diff?: StructuredDiffBlock | undefined;
  readonly rawLabel?: string;
  readonly rawTestId?: string;
  readonly copyTestId?: string;
  readonly compact?: boolean;
  readonly includeIdentifiers?: boolean;
}) {
  const { t } = useI18n();
  const [copiedSummaryText, setCopiedSummaryText] = useState<string | null>(null);
  const [copiedRawSource, setCopiedRawSource] = useState<string | null>(null);
  const [rawOpen, setRawOpen] = useState(false);
  const summaryTimerRef = useRef<number | null>(null);
  const rawTimerRef = useRef<number | null>(null);
  const summaryCopyReqRef = useRef(0);
  const rawCopyReqRef = useRef(0);
  const mountedRef = useRef(true);

  const resolvedFields = useMemo(
    () =>
      fields && fields.length > 0 ? fields : extractStructuredFields(data, 14, includeIdentifiers),
    [data, fields, includeIdentifiers],
  );
  const summaryText = useMemo(
    () =>
      resolvedFields
        .filter(
          (f) =>
            (f.value !== null && f.value !== undefined && String(f.value) !== "") ||
            Boolean(f.timestamp),
        )
        .map((f) => {
          const displayValue = f.timestamp
            ? formatExactTimeFr(f.timestamp)
            : typeof f.value === "boolean"
              ? f.value
                ? t("ui.components.ui.StructuredDetailModal.oui_eaa02f")
                : t("ui.components.ui.StructuredDetailModal.non_a72199")
              : String(f.value);
          return `${f.label}: ${displayValue}`;
        })
        .join("\n"),
    [resolvedFields, t],
  );
  const hasRawData = data !== undefined && data !== null;
  const rawText = useMemo(
    () => (rawOpen && hasRawData ? serializeRawData(data) : null),
    [data, hasRawData, rawOpen],
  );
  const summaryTextRef = useRef(summaryText);
  summaryTextRef.current = summaryText;
  const latestDataRef = useRef(data);
  latestDataRef.current = data;

  const copiedSummary = copiedSummaryText !== null && copiedSummaryText === summaryText;
  const copiedRaw =
    copiedRawSource !== null && hasRawData && serializeRawData(data) === copiedRawSource;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      summaryCopyReqRef.current += 1;
      rawCopyReqRef.current += 1;
      if (summaryTimerRef.current !== null) window.clearTimeout(summaryTimerRef.current);
      if (rawTimerRef.current !== null) window.clearTimeout(rawTimerRef.current);
    };
  }, []);

  useEffect(() => {
    summaryCopyReqRef.current += 1;
    if (summaryTimerRef.current !== null) {
      window.clearTimeout(summaryTimerRef.current);
      summaryTimerRef.current = null;
    }
    setCopiedSummaryText(null);
  }, [summaryText]);

  useEffect(() => {
    rawCopyReqRef.current += 1;
    if (rawTimerRef.current !== null) {
      window.clearTimeout(rawTimerRef.current);
      rawTimerRef.current = null;
    }
    setCopiedRawSource(null);
  }, [data]);

  const { notify } = useToast();
  const writeClipboardText = useCallback(
    (textToCopy: string, successTitle: string, onCopied: () => boolean): void => {
      const isInsecureContext = typeof window !== "undefined" && !window.isSecureContext;
      const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
      if (!clipboard?.writeText) {
        notify({
          title: t("ui.components.VersionBadge.copie_indisponible_88ea60"),
          description: isInsecureContext
            ? t("ui.components.ui.StructuredDetailModal.le_presse_papiers_automatiqu_b54205")
            : t("ui.components.ui.StructuredDetailModal.le_presse_papiers_automatiqu_146f88"),
          tone: "attention",
        });
        return;
      }
      const notifyDenied = () => {
        notify({
          title: t("ui.components.ui.CopyIdButton.copie_refusee_c000d4"),
          description: isInsecureContext
            ? t("ui.components.ui.StructuredDetailModal.le_presse_papiers_automatiqu_b54205")
            : t("ui.components.ui.StructuredDetailModal.le_navigateur_a_refuse_l_acc_583ccb"),
          tone: "attention",
        });
      };
      try {
        void clipboard.writeText(textToCopy).then(() => {
          if (onCopied()) {
            notify({ title: successTitle, tone: "success", durationMs: 2200 });
          }
        }, notifyDenied);
      } catch {
        notifyDenied();
      }
    },
    [notify, t],
  );

  const copySummary = useCallback(() => {
    if (!summaryText) {
      return;
    }
    const reqId = ++summaryCopyReqRef.current;
    const targetSummary = summaryText;
    writeClipboardText(
      targetSummary,
      t("ui.components.ui.StructuredDetailModal.resume_copie_e5363e"),
      () => {
        if (
          !mountedRef.current ||
          summaryCopyReqRef.current !== reqId ||
          summaryTextRef.current !== targetSummary
        ) {
          return false;
        }
        setCopiedSummaryText(targetSummary);
        if (summaryTimerRef.current !== null) window.clearTimeout(summaryTimerRef.current);
        summaryTimerRef.current = window.setTimeout(() => {
          summaryTimerRef.current = null;
          if (mountedRef.current && summaryCopyReqRef.current === reqId) {
            setCopiedSummaryText(null);
          }
        }, 1600);
        return true;
      },
    );
  }, [summaryText, writeClipboardText, t]);

  const copyRawSource = useCallback(() => {
    const textToCopy = serializeRawData(data);
    if (!textToCopy) {
      return;
    }
    const reqId = ++rawCopyReqRef.current;
    const targetData = data;
    writeClipboardText(
      textToCopy,
      t("ui.components.ui.StructuredDetailModal.source_technique_copiee_bb62b3"),
      () => {
        if (
          !mountedRef.current ||
          rawCopyReqRef.current !== reqId ||
          !Object.is(latestDataRef.current, targetData)
        ) {
          return false;
        }
        setCopiedRawSource(textToCopy);
        if (rawTimerRef.current !== null) window.clearTimeout(rawTimerRef.current);
        rawTimerRef.current = window.setTimeout(() => {
          rawTimerRef.current = null;
          if (mountedRef.current && rawCopyReqRef.current === reqId) {
            setCopiedRawSource(null);
          }
        }, 1600);
        return true;
      },
    );
  }, [data, writeClipboardText, t]);

  return (
    <div className={compact ? "ui-struct-card ui-struct-card-compact" : "ui-struct-card"}>
      {title || (badges && badges.length > 0) || resolvedFields.length > 0 || hasRawData ? (
        <div className="ui-struct-head">
          <div className="ui-struct-head-main">
            {title ? <strong className="ui-struct-title">{title}</strong> : null}
            {badges && badges.length > 0 ? (
              <div className="ui-struct-badges">
                {badges.map((badge) => (
                  <span
                    key={badge.label}
                    className={`badge ${
                      badge.tone === "success"
                        ? "badge-success"
                        : badge.tone === "attention"
                          ? "badge-attention"
                          : badge.tone === "danger"
                            ? "badge-danger"
                            : ""
                    }`}
                    data-testid="structured-detail-badge-item-l485"
                  >
                    {badge.label}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
          {resolvedFields.length > 0 ? (
            <button
              type="button"
              className="ui-copy-id-btn ui-copy-id-btn-compact"
              data-testid={copyTestId}
              aria-label={t("ui.components.ui.StructuredDetailModal.copier_le_resume_d124ea")}
              onClick={copySummary}
            >
              {copiedSummary ? (
                <Check size={13} strokeWidth={2.2} aria-hidden="true" />
              ) : (
                <Copy size={13} strokeWidth={1.85} aria-hidden="true" />
              )}
              <span>
                {copiedSummary
                  ? t("ui.components.ui.StructuredDetailModal.resume_copie_e5363e")
                  : t("ui.components.ui.StructuredDetailModal.copier_le_resume_d124ea")}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}

      {resolvedFields.length > 0 ? (
        <dl className="ui-struct-kv-grid">
          {resolvedFields.map((field) => {
            if (
              (field.value === null || field.value === undefined || String(field.value) === "") &&
              !field.timestamp
            ) {
              return null;
            }
            return (
              <div key={field.label} className="ui-struct-kv-item">
                <dt>{field.label}</dt>
                <dd className={field.mono ? "mono" : undefined}>
                  {field.timestamp ? (
                    <HumanTime value={field.timestamp} />
                  ) : typeof field.value === "boolean" ? (
                    field.value ? (
                      t("ui.components.ui.StructuredDetailModal.oui_eaa02f")
                    ) : (
                      t("ui.components.ui.StructuredDetailModal.non_a72199")
                    )
                  ) : (
                    String(field.value)
                  )}
                </dd>
              </div>
            );
          })}
        </dl>
      ) : null}

      {timeline && timeline.length > 0 ? (
        <ol className="ui-struct-timeline" aria-label="Chronologie">
          {timeline.map((step) => (
            <li
              key={step.id}
              className="ui-struct-timeline-item"
              data-tone={step.tone ?? "default"}
            >
              <span className="ui-struct-timeline-dot" aria-hidden="true" />
              <div className="ui-struct-timeline-body">
                <div className="ui-struct-timeline-top">
                  <strong>{step.title}</strong>
                  {step.timestamp ? (
                    <span className="ui-struct-timeline-time">
                      <Clock size={11} strokeWidth={2} aria-hidden="true" />
                      <HumanTime value={step.timestamp} />
                    </span>
                  ) : null}
                </div>
                {step.detail ? <p>{step.detail}</p> : null}
              </div>
            </li>
          ))}
        </ol>
      ) : null}

      {diff ? <VisualDiffView diff={diff} /> : null}

      {hasRawData ? (
        <div className="ui-tech-details ui-struct-raw">
          <div className="ui-struct-head">
            <button
              type="button"
              className="ui-tech-details-summary ui-struct-raw-btn"
              aria-expanded={rawOpen}
              data-testid={rawTestId}
              onClick={() => {
                setRawOpen((prev) => !prev);
              }}
            >
              <ChevronRight
                size={14}
                strokeWidth={2}
                className={rawOpen ? "ui-tech-chevron ui-tech-chevron-open" : "ui-tech-chevron"}
                aria-hidden="true"
              />
              <FileCode2 size={13} strokeWidth={1.85} aria-hidden="true" />
              <span>{rawLabel}</span>
            </button>
            <button
              type="button"
              className="ui-copy-id-btn ui-copy-id-btn-compact"
              data-testid={copyTestId ? `${copyTestId}-raw` : "structured-detail-copy-raw"}
              aria-label={t(
                "ui.components.ui.StructuredDetailModal.copier_la_source_technique_a21c58",
              )}
              onClick={copyRawSource}
            >
              {copiedRaw ? (
                <Check size={13} strokeWidth={2.2} aria-hidden="true" />
              ) : (
                <Copy size={13} strokeWidth={1.85} aria-hidden="true" />
              )}
              <span>
                {copiedRaw
                  ? t("ui.components.ui.StructuredDetailModal.source_copiee_fc0360")
                  : t("ui.components.ui.StructuredDetailModal.copier_la_source_technique_a21c58")}
              </span>
            </button>
          </div>
          {rawOpen && rawText !== null ? (
            <div className="ui-tech-details-body" data-testid="structured-detail-raw">
              <code className="ui-struct-raw-code">{rawText}</code>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function StructuredDetailModal({
  isOpen,
  onClose,
  title,
  subtitle,
  badges,
  fields,
  timeline,
  diff,
  rawData,
}: {
  readonly isOpen: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly badges?: readonly StructuredBadge[] | undefined;
  readonly fields?: readonly StructuredField[] | undefined;
  readonly timeline?: readonly StructuredTimelineStep[] | undefined;
  readonly diff?: StructuredDiffBlock | undefined;
  readonly rawData?: unknown;
}) {
  useI18n();
  if (!isOpen) return null;

  return (
    <ModalOverlay
      className="ui-modal-backdrop"
      isOpen={isOpen}
      isDismissable
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal className="ui-modal-shell ui-modal-lg">
        <Dialog
          className="ui-modal-dialog"
          aria-label={title}
          data-testid="structured-detail-modal"
        >
          <div className="ui-modal-header">
            <div className="ui-modal-heading">
              <Heading slot="title" className="ui-modal-title">
                {title}
              </Heading>
              {subtitle ? <p className="ui-modal-subtitle">{subtitle}</p> : null}
            </div>
            <Button
              className="shell-icon-button ui-modal-close"
              data-testid="structured-detail-close"
              aria-label={t(
                "ui.components.ui.StructuredDetailModal.fermer_la_fenetre_de_detail_5c65de",
              )}
              onPress={onClose}
            >
              <X size={16} strokeWidth={1.85} aria-hidden="true" />
            </Button>
          </div>
          <div className="ui-modal-body">
            <StructuredDataView
              badges={badges}
              fields={fields}
              timeline={timeline}
              diff={diff}
              data={rawData}
              copyTestId="structured-detail-copy"
              rawTestId="structured-detail-raw-toggle"
            />
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
