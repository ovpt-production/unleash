// SPDX-License-Identifier: Apache-2.0
import { useCallback, useMemo, useState } from "react";
import { Button } from "react-aria-components";
import { ShellIcon } from "../components/ShellIcon";
import { getDateTimeFormatter } from "../i18n/formatters";
import { Icon } from "../components/Icons";
import { decodeMissionRows, missionTitle } from "../components/hierarchyData";
import type { NavigationTarget } from "../ipc/navigationTarget";
import type { GuiQueryInput, QueryResponse, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import {
  asOptionalRecord,
  decodeRecordList,
  readOptionalNumber,
  readOptionalString,
} from "./shared";
import { t, useI18n } from "../i18n";

const OPEN_RUN_STATES = new Set(["prepared", "running", "paused", "blocked", "cancelling"]);
const RUN_PAGE_SIZE = 20;
const MAX_RUN_SCAN_PAGES = 10;

const RUN_TIME_FORMAT = {
  format(value: Date | number): string {
    return getDateTimeFormatter("overview-run-time", {
      dateStyle: "short",
      timeStyle: "short",
    }).format(value);
  },
};

type OpenRunItem = {
  readonly id: string;
  readonly state: string;
  readonly workflowLabel: string;
  readonly updatedAtIso: string | null;
  readonly updatedAtLabel: string | null;
  readonly metaTail: string | null;
};

type OpenRunsScanResult = {
  readonly runs: readonly OpenRunItem[];
  readonly truncated: boolean;
  readonly scannedCount: number;
};

function formatRunWorkflowLabel(record: Record<string, unknown>): string {
  const explicitName =
    readOptionalString(record, "workflow_name")?.trim() ||
    readOptionalString(record, "title")?.trim() ||
    null;
  if (explicitName) {
    return explicitName;
  }
  const versionId = readOptionalString(record, "workflow_version_id");
  if (versionId) {
    return versionId;
  }
  return "Workflow";
}

function parseRunTimestamp(record: Record<string, unknown>): {
  readonly iso: string | null;
  readonly label: string | null;
} {
  const numericTs =
    readOptionalNumber(record, "updated_at_ms") ?? readOptionalNumber(record, "created_at_ms");
  if (numericTs !== null && Number.isFinite(numericTs) && numericTs > 0) {
    const parsed = new Date(numericTs);
    if (Number.isFinite(parsed.getTime())) {
      return { iso: parsed.toISOString(), label: RUN_TIME_FORMAT.format(parsed) };
    }
  }
  const stringTs =
    readOptionalString(record, "updated_at") ?? readOptionalString(record, "created_at");
  if (stringTs !== null) {
    const parsed = new Date(stringTs);
    if (Number.isFinite(parsed.getTime())) {
      return { iso: parsed.toISOString(), label: RUN_TIME_FORMAT.format(parsed) };
    }
  }
  return { iso: null, label: null };
}

function formatRunMetaTail(
  record: Record<string, unknown>,
  id: string,
  hasTimestamp: boolean,
): string | null {
  const revision = readOptionalNumber(record, "revision");
  if (revision !== null) {
    return t("ui.spaces.OverviewResume.rev_p0_6ec085", { p0: String(revision) });
  }
  if (!hasTimestamp) {
    return id.slice(0, 8);
  }
  return null;
}

function extractOpenRuns(value: unknown): {
  readonly openRuns: OpenRunItem[];
  readonly rawCount: number;
  readonly nextCursor: string | null;
} {
  const records = decodeRecordList(value, ["items", "runs"]);
  const openRuns = records.flatMap((record): OpenRunItem[] => {
    const id = readOptionalString(record, "run_id");
    const state = readOptionalString(record, "state");
    if (!id || !state || !OPEN_RUN_STATES.has(state)) {
      return [];
    }
    const ts = parseRunTimestamp(record);
    return [
      {
        id,
        state,
        workflowLabel: formatRunWorkflowLabel(record),
        updatedAtIso: ts.iso,
        updatedAtLabel: ts.label,
        metaTail: formatRunMetaTail(record, id, ts.label !== null),
      },
    ];
  });
  const rec = asOptionalRecord(value);
  const nextCursor = rec ? readOptionalString(rec, "next_cursor") : null;
  return { openRuns, rawCount: records.length, nextCursor };
}

function decodeOpenRunsScan(value: unknown): OpenRunsScanResult {
  const rec = asOptionalRecord(value);
  if (rec && Array.isArray(rec.scanned_open_runs)) {
    const runs = rec.scanned_open_runs as OpenRunItem[];
    return {
      runs,
      truncated: rec.truncated === true,
      scannedCount: readOptionalNumber(rec, "scanned_count") ?? runs.length,
    };
  }
  const { openRuns, rawCount, nextCursor } = extractOpenRuns(value);
  return {
    runs: openRuns,
    truncated: openRuns.length === 0 && nextCursor !== null,
    scannedCount: rawCount,
  };
}

// AUI-1064 : parcourt les pages suivantes de ListRuns si la première page ne contient
// que des exécutions terminées, dans une borne stricte et annoncée.
async function loadOpenRunsAcrossPages(
  transport: TransportAdapter,
  firstRequest: GuiQueryInput,
  current: () => boolean,
): Promise<QueryResponse> {
  const firstResponse = await transport.executeQuery("ListRuns", firstRequest);
  const firstPage = extractOpenRuns(firstResponse.result);
  if (firstPage.openRuns.length > 0 || !firstPage.nextCursor) {
    return {
      ...firstResponse,
      result: {
        scanned_open_runs: firstPage.openRuns,
        truncated: false,
        scanned_count: firstPage.rawCount,
      },
    };
  }

  let cursor: string | null = firstPage.nextCursor;
  let scannedCount = firstPage.rawCount;
  let lastResponse = firstResponse;
  const seenCursors = new Set<string>([cursor]);
  for (let page = 1; page < MAX_RUN_SCAN_PAGES; page += 1) {
    if (!current()) {
      break;
    }
    const nextResponse = await transport.executeQuery("ListRuns", {
      project_id: firstRequest.project_id,
      payload: { page_size: RUN_PAGE_SIZE, opaque_cursor: cursor },
    });
    lastResponse = nextResponse;
    const parsed = extractOpenRuns(nextResponse.result);
    scannedCount += parsed.rawCount;
    if (parsed.openRuns.length > 0) {
      return {
        ...nextResponse,
        result: {
          scanned_open_runs: parsed.openRuns,
          truncated: false,
          scanned_count: scannedCount,
        },
      };
    }
    if (!parsed.nextCursor) {
      cursor = null;
      break;
    }
    if (seenCursors.has(parsed.nextCursor)) {
      break;
    }
    seenCursors.add(parsed.nextCursor);
    cursor = parsed.nextCursor;
  }

  return {
    ...lastResponse,
    result: {
      scanned_open_runs: [],
      truncated: cursor !== null,
      scanned_count: scannedCount,
    },
  };
}

export function OverviewResume({
  transport,
  projectId,
  projectName,
  enabled,
  attempt,
  onOpenTarget,
}: {
  transport: TransportAdapter;
  projectId: string | null;
  projectName: string | null;
  enabled: boolean;
  attempt: number;
  onOpenTarget: (target: NavigationTarget) => void;
}) {
  useI18n();
  const [localRetry, setLocalRetry] = useState(0);
  const effectiveAttempt = attempt + localRetry;
  const request = useMemo<GuiQueryInput | null>(
    () =>
      enabled && projectId
        ? { project_id: projectId, payload: { page_size: RUN_PAGE_SIZE } }
        : null,
    [enabled, projectId],
  );
  const missionRequest = useMemo<GuiQueryInput | null>(
    () => (request ? { ...request, payload: { state: "active", page_size: 5 } } : null),
    [request],
  );
  const missions = useIpcRead(
    transport,
    "ListMissions",
    missionRequest,
    decodeMissionRows,
    effectiveAttempt,
  );
  const runs = useIpcRead(
    transport,
    "ListRuns",
    request,
    decodeOpenRunsScan,
    effectiveAttempt,
    loadOpenRunsAcrossPages,
  );
  const handleRetry = useCallback(() => {
    setLocalRetry((n) => n + 1);
  }, []);

  if (!enabled || !projectId) {
    return null;
  }

  const mission =
    missions.state === "ready"
      ? (missions.data.find((item) => item.state === "active") ?? null)
      : null;
  const run = runs.state === "ready" ? (runs.data.runs[0] ?? null) : null;
  const runsTruncated = runs.state === "ready" && runs.data.truncated;
  const missionsError = missions.state === "error";
  const runsError = runs.state === "error";
  const hasError = missionsError || runsError;

  // AUI-1065 : ne jamais masquer une panne de lecture en retournant null.
  if (!mission && !run && !hasError && !runsTruncated) {
    return null;
  }

  const errorMessage =
    missionsError && runsError
      ? t("ui.spaces.OverviewResume.impossible_de_verifier_les_t_92a7ed")
      : runsError
        ? t("ui.spaces.OverviewResume.les_executions_ouvertes_n_on_84b442")
        : t("ui.spaces.OverviewResume.les_missions_actives_n_ont_p_87e145");

  return (
    <section
      className="overview-resume"
      aria-label={t("ui.spaces.OverviewResume.reprendre_le_travail_du_proj_632789")}
    >
      <h3>{t("ui.spaces.OverviewResume.reprendre_1c5671")}</h3>
      {mission || run ? (
        <div className="overview-resume-list">
          {run ? (
            <Button
              className="overview-resume-row"
              onPress={() => {
                onOpenTarget({ kind: "run", id: run.id, projectId, nonce: Date.now() });
              }}
              data-testid="overview-resume-btn-item-l287"
            >
              <ShellIcon name="workflows" />
              <span>
                <strong>
                  {t("ui.spaces.OverviewResume.execution_du_workflow_753106")} {run.workflowLabel}
                </strong>
                <span>
                  {
                    {
                      prepared: t("ui.spaces.OverviewResume.prete_f09e98"),
                      running: t("ui.components.WorkflowRunPanel.en_cours_bc9b53"),
                      paused: "En pause",
                      blocked: t("ui.spaces.OverviewResume.bloquee_523833"),
                      cancelling: "Annulation en cours",
                    }[run.state]
                  }
                </span>
                {run.updatedAtLabel || run.metaTail ? (
                  <span className="space-muted tabular-nums" data-testid="overview-resume-run-meta">
                    {run.updatedAtLabel && run.updatedAtIso ? (
                      <time dateTime={run.updatedAtIso}>{run.updatedAtLabel}</time>
                    ) : null}
                    {run.updatedAtLabel && run.metaTail ? " · " : null}
                    {run.metaTail}
                  </span>
                ) : null}
              </span>
              <Icon name="arrow-up-right" className="overview-resume-arrow" />
            </Button>
          ) : null}
          {mission ? (
            <Button
              className="overview-resume-row"
              onPress={() => {
                onOpenTarget({ kind: "mission", id: mission.id, projectId, nonce: Date.now() });
              }}
              data-testid="overview-resume-btn-item-l323"
            >
              <ShellIcon name="conversations" />
              <span>
                <strong>{missionTitle(mission, 0, projectName ?? undefined)}</strong>
                <span>{t("ui.spaces.MissionsSpace.mission_active_2bd694")}</span>
              </span>
              <Icon name="arrow-up-right" className="overview-resume-arrow" />
            </Button>
          ) : null}
        </div>
      ) : null}
      {runsTruncated ? (
        <div className="space-actions space-mt-1">
          <p
            className="space-muted"
            role="status"
            data-testid="overview-resume-alert-aucune-execution-ouverte-tro"
          >
            {t("ui.spaces.OverviewResume.aucune_execution_ouverte_tro_c05cb3")}{" "}
            {String(runs.data.scannedCount)}{" "}
            {t("ui.spaces.OverviewResume.plus_recentes_abff3a")}{" "}
          </p>
          <Button
            className="control-button"
            onPress={() => {
              onOpenTarget({ kind: "run", projectId, filter: "active", nonce: Date.now() });
            }}
            data-testid="overview-resume-btn-parcourir-les-executions"
          >
            {t("ui.spaces.OverviewResume.parcourir_les_executions_3204be")}{" "}
          </Button>
        </div>
      ) : null}
      {hasError ? (
        <div
          className="space-error-box space-mt-1"
          role="alert"
          data-testid="overview-resume-alert-item-l357"
        >
          <span>{errorMessage}</span>
          <Button
            className="control-button"
            onPress={handleRetry}
            data-testid="overview-resume-btn-retry"
          >
            {t("errorBoundary.retry")}{" "}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
