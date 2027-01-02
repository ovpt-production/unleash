// SPDX-License-Identifier: Apache-2.0

import { getDateTimeFormatter } from "../i18n/formatters";

import { decodeReportSummaryList, type ReportSummaryProjection } from "../ipc/connectedProjections";
import {
  asOptionalRecord,
  asRecord,
  decodeRecordList,
  isValidUuid,
  readOptionalNumber,
  readOptionalString,
  readString,
} from "./shared";
import { t } from "../i18n";

const scopes: Readonly<Record<string, { label: string; report: string }>> = {
  project: {
    get label() {
      return t("ui.components.WorkflowRunPanel.projet_a9de3a");
    },
    get report() {
      return t("ui.spaces.reportPresentation.rapport_du_projet_7c8a4a");
    },
  },
  mission: {
    label: "Mission",
    get report() {
      return t("ui.spaces.reportPresentation.rapport_de_mission_ec0bfd");
    },
  },
  run: {
    get label() {
      return t("ui.components.WorkflowRunPanel.execution_9b1e0b");
    },
    get report() {
      return t("ui.spaces.reportPresentation.rapport_d_execution_627bc8");
    },
  },
  goal: {
    label: "Objectif",
    get report() {
      return t("ui.spaces.reportPresentation.rapport_d_objectif_1f6023");
    },
  },
  automation: {
    get label() {
      return t("ui.spaces.reportPresentation.automatisation_598357");
    },
    get report() {
      return t("ui.spaces.reportPresentation.rapport_d_automatisation_65b869");
    },
  },
  action: {
    label: "Action",
    get report() {
      return t("ui.spaces.reportPresentation.rapport_d_action_2e46c2");
    },
  },
};

const sections: Readonly<Record<string, { label: string; metrics: Record<string, string> }>> = {
  outcome: {
    get label() {
      return t("ui.components.ui.StructuredDetailModal.resultat_7186e8");
    },
    metrics: {
      get "runs.total"() {
        return t("ui.spaces.reportPresentation.executions_recensees_a880f7");
      },
      get "runs.active"() {
        return t("ui.components.charts.CapacityGaugeChart.executions_actives_42728c");
      },
      get "runs.succeeded"() {
        return t("ui.spaces.reportPresentation.executions_reussies_facc11");
      },
      get "runs.failed"() {
        return t("ui.spaces.reportPresentation.executions_echouees_cc9fb0");
      },
      get "runs.cancelled"() {
        return t("ui.spaces.reportPresentation.executions_annulees_9d9475");
      },
      get decisions_count() {
        return t("ui.spaces.reportPresentation.decisions_enregistrees_34b210");
      },
    },
  },
  deliverables: {
    label: "Livrables",
    metrics: {
      get items_count() {
        return t("ui.components.workflows.WorkflowGraph.actions_enregistrees_70279a");
      },
      publications_count: "Publications",
      get snapshots_count() {
        return t("ui.spaces.reportPresentation.versions_capturees_22f6ce");
      },
    },
  },
  evidence: {
    get label() {
      return t("ui.spaces.reportPresentation.preuves_8eb898");
    },
    metrics: {
      observations_count: "Observations",
      get claims_count() {
        return t("ui.spaces.reportPresentation.declarations_dd7a51");
      },
      judgments_count: "Jugements",
      get missing_count() {
        return t("ui.spaces.reportPresentation.sources_manquantes_d4e511");
      },
    },
  },
  uncertainties: {
    label: "Incertitudes",
    metrics: {
      blocking_alerts_count: "Alertes bloquantes",
      get unknown_actions_count() {
        return t("ui.spaces.reportPresentation.actions_au_resultat_inconnu_201e3e");
      },
      get missing_sources_count() {
        return t("ui.spaces.reportPresentation.sources_manquantes_d4e511");
      },
    },
  },
  discovery: {
    get label() {
      return t("ui.spaces.reportPresentation.decouverte_4c4a8c");
    },
    metrics: {
      uses_count: "Utilisations",
      get distinct_receipts_count() {
        return t("ui.spaces.reportPresentation.recus_distincts_96b5d0");
      },
    },
  },
  costs: {
    get label() {
      return t("ui.spaces.reportPresentation.couts_517e30");
    },
    metrics: {
      get reported_micros() {
        return t("ui.spaces.reportPresentation.cout_declare_usd_4ab1a2");
      },
      get reserved_micros() {
        return t("ui.spaces.reportPresentation.budget_reserve_usd_69c824");
      },
      get unknown_count() {
        return t("ui.spaces.reportPresentation.couts_inconnus_85b387");
      },
    },
  },
};

export type ReportChoice = ReportSummaryProjection & { readonly capturedAt: number | null };

export function decodeReportChoices(value: unknown): ReportChoice[] {
  const timestampById = new Map(
    decodeRecordList(value, ["items", "reports"]).map((record) => [
      readString(record, "report_id"),
      readOptionalNumber(record, "created_at_ms"),
    ]),
  );
  return decodeReportSummaryList(value).map((report) => ({
    ...report,
    capturedAt: timestampById.get(report.reportId) ?? null,
  }));
}

export function reportTitle(title: string, scope: string, id: string, projectName: string | null) {
  const prefix = `${scope} `;
  if (title !== id && !(title.startsWith(prefix) && isValidUuid(title.slice(prefix.length)))) {
    return title;
  }
  const fallback = scopes[scope]?.report ?? "Rapport";
  return scope === "project" && projectName ? `${fallback} ${projectName}` : fallback;
}

export function reportScopeLabel(scope: string): string {
  return scopes[scope]?.label ?? "Rapport";
}

export function reportStatusLabel(status: string): string {
  if (status === "complete") return t("ui.spaces.reportPresentation.complet_26275e");
  if (status.includes("unknown"))
    return t("ui.spaces.reportPresentation.resultat_incertain_991578");
  if (status === "partial") return t("ui.components.charts.WorkflowRunFlowChart.partiel_4a6472");
  return t("ui.spaces.ConnectorsSpace.etat_non_renseigne_8410b1");
}

export function reportDate(timestamp: number | null): string | undefined {
  if (timestamp === null) return undefined;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return undefined;
  return getDateTimeFormatter("report-date", {
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(date);
}

export function reportReference(id: string): string {
  return `#${id.slice(-12)}`;
}

export function reportChoiceLabel(
  report: Pick<ReportChoice, "reportId" | "title" | "scope" | "capturedAt">,
  projectName: string | null,
): string {
  return [
    reportReference(report.reportId),
    reportTitle(report.title, report.scope, report.reportId, projectName),
    reportDate(report.capturedAt),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function reportSectionLabel(key: string): string {
  return sections[key]?.label ?? key;
}

function decodeSections(value: Record<string, unknown> | null) {
  return Object.entries(value ?? {})
    .filter(([key]) => key !== "requested")
    .map(([key, value]) => {
      const record = asOptionalRecord(value);
      const measures = Object.entries(sections[key]?.metrics ?? {}).flatMap(([path, label]) => {
        const [field, child] = path.split(".");
        if (!record || !field) return [];
        const parent = child ? asOptionalRecord(record[field]) : record;
        const number = parent ? readOptionalNumber(parent, child ?? field) : null;
        if (number === null) return [];
        // The JSON amount may already have rounded to a neighbouring integer.
        const cost = key === "costs" && (path === "reported_micros" || path === "reserved_micros");
        const value =
          cost && !Number.isSafeInteger(number)
            ? t("ui.spaces.reportPresentation.precision_insuffisante_eaea43")
            : number;
        return [{ key: path, label, value }];
      });
      return {
        key,
        label: reportSectionLabel(key),
        status: record ? readOptionalString(record, "status") : null,
        measures,
      };
    });
}

export type ReportSection = ReturnType<typeof decodeSections>[number];

export function decodeReportSnapshot(value: unknown) {
  const record = asRecord(value);
  const missing = Array.isArray(record.missing_sources)
    ? record.missing_sources.filter((source): source is string => typeof source === "string")
    : [];
  const rows = Array.isArray(record.rows)
    ? record.rows.flatMap((item, index) => {
        const row = asOptionalRecord(item);
        if (!row) return [];
        const key = readString(row, "key", "Ligne");
        const isReference = isValidUuid(key);
        return [
          {
            label: isReference ? `Action ${String(index + 1)}` : key,
            actionRef: isReference ? key : null,
            verdict: readString(row, "verdict", "unknown"),
            evidenceRef: readOptionalString(row, "evidence_ref"),
          },
        ];
      })
    : [];
  const sectionProjection = asOptionalRecord(record.sections);
  const requested = sectionProjection?.requested;
  const unavailableSections = Array.isArray(requested)
    ? requested.filter((name): name is string => typeof name === "string")
    : [];
  return {
    id: readString(record, "report_id"),
    title: readString(record, "title", "Rapport"),
    scope: readString(record, "scope", "project"),
    missionId: readOptionalString(record, "mission_id"),
    status: readString(record, "status"),
    capturedAt: readOptionalNumber(record, "created_at_ms"),
    sequence: readOptionalNumber(record, "as_of_sequence"),
    subject: readOptionalString(record, "subject_id"),
    contentHash: readOptionalString(record, "content_hash"),
    rows,
    missing,
    sections: decodeSections(sectionProjection),
    unavailableSections,
  };
}

export type ReportSnapshot = ReturnType<typeof decodeReportSnapshot>;
