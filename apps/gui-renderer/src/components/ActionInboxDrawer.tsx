// SPDX-License-Identifier: Apache-2.0
/**
 * LEV-04 (UNLEASH-L04): Unified Header "À traiter" Action Inbox Drawer.
 * Consolidates all 4 blocking queues without leaving the current space:
 * 1. AI-Guard / Action Approvals (ResolveActionApproval + 3 quick-reason chips + LEV-09 AI-Guard link)
 * 2. Unknown Actions to Reconcile (unified intent: ReconcileAction with auto-suggested ObservationRecorded proof OR ResolveActionOutcome Retry/Abandon)
 * 3. Active Alerts (OverviewSignals)
 * 4. Mission Decisions awaiting closure (MissionsSpace)
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Inbox, RefreshCw, X } from "lucide-react";
import { useI18n } from "../i18n";
import { isWorkspaceScopedMultiTenant, useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { newUuid } from "../ipc/uuid";
import { decodeOverviewAlerts, decodeOverviewRecovery } from "../spaces/OverviewSignals";
import {
  asOptionalRecord,
  decodeRecordList,
  readOptionalString,
  readString,
} from "../spaces/shared";
import { AiGuardBlockCta } from "./suite/AiGuardBlockCta";
import { OvptEmptyState } from "./ovpt-ui";
import "./ActionInboxDrawer.css";

type InboxTab = "all" | "approvals" | "reconciliations" | "alerts" | "missions";

type PendingMissionItem = {
  readonly id: string;
  readonly projectId: string | null;
  readonly title: string;
  readonly state: string;
  readonly revision: number;
};

type ObservationProofHint = {
  readonly eventId: string;
  readonly summary: string;
};

function decodePendingMissions(value: unknown): readonly PendingMissionItem[] {
  return decodeRecordList(value, ["items", "missions"]).flatMap((rec) => {
    const id = readOptionalString(rec, "mission_id") ?? readOptionalString(rec, "id");
    const state = readString(rec, "state", "");
    if (
      !id ||
      ![
        "awaiting_decision",
        "pending_decision",
        "needs_review",
        "ready_for_review",
        "blocked",
      ].includes(state)
    ) {
      return [];
    }
    const revRaw = rec.revision;
    return [
      {
        id,
        projectId: readOptionalString(rec, "project_id"),
        title: readString(rec, "title", id),
        state,
        revision: typeof revRaw === "number" && Number.isFinite(revRaw) ? revRaw : 1,
      },
    ];
  });
}

function decodeLatestObservationProof(value: unknown): ObservationProofHint | null {
  const rows = decodeRecordList(value, ["items", "events"]);
  for (const row of rows) {
    const evType = readString(row, "event_type", "");
    const eventId = readOptionalString(row, "event_id");
    if (
      eventId &&
      (evType === "ObservationRecorded" || evType.toLowerCase().includes("observation"))
    ) {
      const payload = asOptionalRecord(row.payload);
      const summary =
        (payload ? readOptionalString(payload, "summary") : null) ??
        readOptionalString(row, "summary") ??
        `ObservationRecorded #${eventId.slice(0, 8)}`;
      return { eventId, summary };
    }
  }
  return null;
}

const EMPTY_QUERY: GuiQueryInput = { project_id: null, payload: {} };
const OBS_EVENTS_QUERY: GuiQueryInput = {
  project_id: null,
  payload: { limit: 25 },
};

export function ActionInboxDrawer({
  transport,
  projectId,
  enabled,
  refreshSignal = 0,
  onNavigateSpace,
  onCountChange,
  onMutation,
}: {
  readonly transport: TransportAdapter;
  readonly projectId: string | null;
  readonly enabled: boolean;
  readonly refreshSignal?: number;
  readonly onNavigateSpace?: (
    space: "settings" | "activity" | "overview" | "conversations",
  ) => void;
  readonly onCountChange?: (total: number) => void;
  readonly onMutation?: () => void;
}) {
  const { t } = useI18n();
  const runtime = useRuntimeContext();
  const readOnly = runtime.remoteSession?.read_only === true;
  const [open, setOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<InboxTab>("all");
  const [localRefresh, setLocalRefresh] = useState(0);
  const [reasonsById, setReasonsById] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    readonly kind: "ok" | "error";
    readonly text: string;
  } | null>(null);

  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const effectiveRefresh = refreshSignal + localRefresh;
  const req = enabled ? EMPTY_QUERY : null;
  const recoveryReq = enabled && !workspaceScoped ? EMPTY_QUERY : null;
  const eventsReq = enabled && open ? OBS_EVENTS_QUERY : null;

  const recoveryRead = useIpcRead(
    transport,
    "InspectRecovery",
    recoveryReq,
    decodeOverviewRecovery,
    effectiveRefresh,
  );
  const alertsRead = useIpcRead(
    transport,
    "ListAlerts",
    req,
    decodeOverviewAlerts,
    effectiveRefresh,
  );
  const missionsRead = useIpcRead(
    transport,
    "ListMissions",
    req,
    decodePendingMissions,
    effectiveRefresh,
  );
  const observationRead = useIpcRead(
    transport,
    "SearchEvents",
    eventsReq,
    decodeLatestObservationProof,
    effectiveRefresh,
  );

  const recovery =
    recoveryReq === null
      ? null
      : recoveryRead.state === "ready"
        ? recoveryRead.data
        : (recoveryRead.previousData ?? null);
  const approvals = useMemo(
    () => (recovery?.actions ?? []).filter((a) => a.state === "approval_required"),
    [recovery],
  );
  const reconciliations = useMemo(
    () => (recovery?.actions ?? []).filter((a) => a.state === "outcome_unknown"),
    [recovery],
  );
  const alerts = useMemo(() => {
    const page = alertsRead.state === "ready" ? alertsRead.data : (alertsRead.previousData ?? null);
    return (page?.items ?? []).filter(
      (item) => item.state !== "resolved" && item.state !== "superseded",
    );
  }, [alertsRead]);
  const pendingMissions = useMemo(
    () => (missionsRead.state === "ready" ? missionsRead.data : (missionsRead.previousData ?? [])),
    [missionsRead],
  );
  const suggestedProof =
    observationRead.state === "ready"
      ? observationRead.data
      : (observationRead.previousData ?? null);

  const totalCount =
    approvals.length + reconciliations.length + alerts.length + pendingMissions.length;

  useEffect(() => {
    onCountChange?.(totalCount);
  }, [onCountChange, totalCount]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const setItemReason = useCallback((id: string, value: string) => {
    setReasonsById((prev) => ({ ...prev, [id]: value }));
  }, []);

  const submitCommand = useCallback(
    async (
      id: string,
      operation:
        | "ResolveActionApproval"
        | "ReconcileAction"
        | "ResolveActionOutcome"
        | "RecordMissionDecision",
      targetProjectId: string | null,
      payload: Record<string, unknown>,
      expectedRevision = 1,
    ) => {
      if (readOnly) return;
      setBusyId(id);
      setFeedback(null);
      try {
        await transport.submitCommand(operation, {
          command_id: newUuid(),
          project_id: targetProjectId ?? projectId,
          aggregate_id: id,
          expected_revision: expectedRevision,
          payload,
        });
        setFeedback({ kind: "ok", text: t("m321.inbox.actionDone") });
        setLocalRefresh((n) => n + 1);
        onMutation?.();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setFeedback({ kind: "error", text: t("m321.inbox.actionError", { error: message }) });
      } finally {
        setBusyId(null);
      }
    },
    [onMutation, projectId, readOnly, t, transport],
  );

  const quickReasonChips = [
    t("m321.inbox.chipMandate"),
    t("m321.inbox.chipVerified"),
    t("m321.inbox.chipOutOfScope"),
  ];

  const showApprovals = activeTab === "all" || activeTab === "approvals";
  const showReconciliations = activeTab === "all" || activeTab === "reconciliations";
  const showAlerts = activeTab === "all" || activeTab === "alerts";
  const showMissions = activeTab === "all" || activeTab === "missions";

  return (
    <>
      <button
        type="button"
        className="action-inbox-trigger"
        data-testid="topbar-action-inbox-trigger"
        data-has-pending={totalCount > 0 ? "true" : "false"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("m321.inbox.triggerAria", { count: String(totalCount) })}
        title={t("m321.inbox.trigger")}
        onClick={() => {
          setOpen((curr) => !curr);
        }}
      >
        <Inbox size={15} strokeWidth={1.9} aria-hidden="true" />
        <span className="action-inbox-trigger-label">{t("m321.inbox.trigger")}</span>
        {totalCount > 0 ? (
          <span className="action-inbox-badge" data-testid="topbar-action-inbox-badge">
            {totalCount > 99 ? "99+" : String(totalCount)}
          </span>
        ) : null}
      </button>

      {open
        ? (() => {
            const overlay = (
              <div className="action-inbox-overlay" data-testid="action-inbox-overlay">
                <button
                  type="button"
                  className="action-inbox-scrim"
                  aria-label={t("shell.close")}
                  tabIndex={-1}
                  onClick={() => {
                    setOpen(false);
                  }}
                  data-testid="action-inbox-drawer-btn-close"
                />
                <section
                  role="dialog"
                  aria-modal="true"
                  aria-label={t("m321.inbox.title")}
                  className="action-inbox-drawer"
                  data-testid="action-inbox-drawer"
                >
                  <header
                    className="action-inbox-header"
                    data-testid="action-inbox-drawer-nav-item-l305"
                  >
                    <div>
                      <h2>{t("m321.inbox.title")}</h2>
                      <p className="action-inbox-subtitle">{t("m321.inbox.subtitle")}</p>
                    </div>
                    <div className="space-actions">
                      <button
                        type="button"
                        className="control-button"
                        aria-label={t("m321.inbox.refresh")}
                        onClick={() => {
                          setLocalRefresh((n) => n + 1);
                        }}
                        data-testid="action-inbox-drawer-btn-refresh"
                      >
                        <RefreshCw size={14} strokeWidth={1.9} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="control-button"
                        data-testid="action-inbox-close"
                        aria-label={t("m321.inbox.close")}
                        onClick={() => {
                          setOpen(false);
                        }}
                      >
                        <X size={14} strokeWidth={1.9} aria-hidden="true" />
                      </button>
                    </div>
                  </header>

                  <div
                    className="action-inbox-tabs"
                    role="group"
                    aria-label={t("m321.inbox.title")}
                  >
                    {(
                      [
                        ["all", t("m321.inbox.tabAll", { count: String(totalCount) })],
                        [
                          "approvals",
                          t("m321.inbox.tabApprovals", { count: String(approvals.length) }),
                        ],
                        [
                          "reconciliations",
                          t("m321.inbox.tabReconciliations", {
                            count: String(reconciliations.length),
                          }),
                        ],
                        ["alerts", t("m321.inbox.tabAlerts", { count: String(alerts.length) })],
                        [
                          "missions",
                          t("m321.inbox.tabMissions", { count: String(pendingMissions.length) }),
                        ],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        className="action-inbox-tab"
                        data-testid={`action-inbox-tab-${id}`}
                        aria-pressed={activeTab === id}
                        onClick={() => {
                          setActiveTab(id);
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <div className="action-inbox-body">
                    {readOnly ? (
                      <p className="space-muted" role="note">
                        {t("m321.inbox.readOnlyHint")}
                      </p>
                    ) : null}

                    {feedback ? (
                      <div
                        className={
                          feedback.kind === "ok" ? "space-receipt-card" : "space-error-box"
                        }
                        role={feedback.kind === "ok" ? "status" : "alert"}
                        data-testid="action-inbox-feedback"
                      >
                        {feedback.text}
                      </div>
                    ) : null}

                    {totalCount === 0 ? (
                      <div data-testid="action-inbox-empty">
                        <OvptEmptyState
                          testId="action-inbox-empty-card"
                          title={t("m321.inbox.empty")}
                          compact
                        />
                      </div>
                    ) : null}

                    {showApprovals
                      ? approvals.map((item) => {
                          const reason = reasonsById[item.id] ?? "";
                          const isBusy = busyId === item.id;
                          return (
                            <article
                              key={`appr-${item.id}`}
                              className="action-inbox-card"
                              data-testid={`action-inbox-approval-${item.id}`}
                            >
                              <div className="action-inbox-card-head">
                                <strong>{item.reason ?? item.classification}</strong>
                                <span
                                  className="badge badge-danger"
                                  data-testid="action-inbox-drawer-badge-tab-approvals"
                                >
                                  {t("m321.inbox.tabApprovals", { count: "1" })}
                                </span>
                              </div>
                              <div className="action-inbox-chips">
                                {quickReasonChips.map((chip) => (
                                  <button
                                    key={chip}
                                    type="button"
                                    className="action-inbox-chip"
                                    disabled={readOnly || isBusy}
                                    onClick={() => {
                                      setItemReason(item.id, chip);
                                    }}
                                    data-testid="action-inbox-drawer-btn-item-l418"
                                  >
                                    {chip}
                                  </button>
                                ))}
                              </div>
                              <input
                                type="text"
                                className="control-input"
                                value={reason}
                                disabled={readOnly || isBusy}
                                placeholder={t("m321.inbox.reasonPlaceholder")}
                                aria-label={t("m321.inbox.reasonPlaceholder")}
                                onChange={(e) => {
                                  setItemReason(item.id, e.currentTarget.value);
                                }}
                                data-testid="action-inbox-drawer-input-reason-placeholder"
                              />
                              <div className="space-actions">
                                <button
                                  type="button"
                                  className="control-button control-button-primary"
                                  data-testid={`inbox-approve-${item.id}`}
                                  disabled={readOnly || isBusy || reason.trim().length < 2}
                                  onClick={() => {
                                    void submitCommand(
                                      item.id,
                                      "ResolveActionApproval",
                                      item.projectId,
                                      {
                                        action_id: item.id,
                                        decision: "approve",
                                        reason: reason.trim(),
                                      },
                                    );
                                  }}
                                >
                                  {t("m321.inbox.approve")}
                                </button>
                                <button
                                  type="button"
                                  className="control-button"
                                  data-testid={`inbox-reject-${item.id}`}
                                  disabled={readOnly || isBusy || reason.trim().length < 2}
                                  onClick={() => {
                                    void submitCommand(
                                      item.id,
                                      "ResolveActionApproval",
                                      item.projectId,
                                      {
                                        action_id: item.id,
                                        decision: "reject",
                                        reason: reason.trim(),
                                      },
                                    );
                                  }}
                                >
                                  {t("m321.inbox.reject")}
                                </button>
                                <AiGuardBlockCta
                                  kind="approval"
                                  inspect={item.id}
                                  workspaceId={item.projectId}
                                  compact
                                />
                              </div>
                            </article>
                          );
                        })
                      : null}

                    {showReconciliations
                      ? reconciliations.map((item) => {
                          const reason = reasonsById[item.id] ?? suggestedProof?.summary ?? "";
                          const isBusy = busyId === item.id;
                          return (
                            <article
                              key={`rec-${item.id}`}
                              className="action-inbox-card"
                              data-testid={`action-inbox-reconcile-${item.id}`}
                            >
                              <div className="action-inbox-card-head">
                                <strong>{item.reason ?? item.classification}</strong>
                                <span
                                  className="badge badge-attention"
                                  data-testid="action-inbox-drawer-badge-reconcile-title"
                                >
                                  {t("m321.inbox.reconcileTitle")}
                                </span>
                              </div>
                              {suggestedProof ? (
                                <p
                                  className="space-muted"
                                  data-testid={`inbox-suggested-proof-${item.id}`}
                                >
                                  {t("m321.inbox.suggestedProof", {
                                    proof: suggestedProof.summary,
                                  })}
                                </p>
                              ) : null}
                              <input
                                type="text"
                                className="control-input"
                                value={reason}
                                disabled={readOnly || isBusy}
                                placeholder={t("m321.inbox.reasonPlaceholder")}
                                aria-label={t("m321.inbox.reasonPlaceholder")}
                                onChange={(e) => {
                                  setItemReason(item.id, e.currentTarget.value);
                                }}
                                data-testid="action-inbox-drawer-input-suggested-proof"
                              />
                              <div className="space-actions">
                                <button
                                  type="button"
                                  className="control-button control-button-primary"
                                  data-testid={`inbox-reconcile-confirm-${item.id}`}
                                  disabled={readOnly || isBusy || reason.trim().length < 2}
                                  onClick={() => {
                                    void submitCommand(item.id, "ReconcileAction", item.projectId, {
                                      action_id: item.id,
                                      outcome: "observed_success",
                                      evidence_event_id: suggestedProof?.eventId ?? null,
                                      reason: reason.trim(),
                                    });
                                  }}
                                >
                                  {t("m321.inbox.reconcileConfirmProof")}
                                </button>
                                <button
                                  type="button"
                                  className="control-button"
                                  data-testid={`inbox-reconcile-retry-${item.id}`}
                                  disabled={readOnly || isBusy || reason.trim().length < 2}
                                  onClick={() => {
                                    void submitCommand(
                                      item.id,
                                      "ResolveActionOutcome",
                                      item.projectId,
                                      {
                                        action_id: item.id,
                                        resolution: "retry",
                                        reason: reason.trim(),
                                      },
                                    );
                                  }}
                                >
                                  {t("m321.inbox.reconcileRetry")}
                                </button>
                                <button
                                  type="button"
                                  className="control-button"
                                  data-testid={`inbox-reconcile-abandon-${item.id}`}
                                  disabled={readOnly || isBusy || reason.trim().length < 2}
                                  onClick={() => {
                                    void submitCommand(
                                      item.id,
                                      "ResolveActionOutcome",
                                      item.projectId,
                                      {
                                        action_id: item.id,
                                        resolution: "abandon",
                                        reason: reason.trim(),
                                      },
                                    );
                                  }}
                                >
                                  {t("m321.inbox.reconcileAbandon")}
                                </button>
                              </div>
                            </article>
                          );
                        })
                      : null}

                    {showAlerts
                      ? alerts.map((alert) => (
                          <article
                            key={`alert-${alert.id}`}
                            className="action-inbox-card"
                            data-testid={`action-inbox-alert-${alert.id}`}
                          >
                            <div className="action-inbox-card-head">
                              <strong>{alert.message}</strong>
                              <span
                                className={
                                  alert.blocking ? "badge badge-danger" : "badge badge-attention"
                                }
                                data-testid="action-inbox-drawer-badge-item-l604"
                              >
                                {alert.severity}
                              </span>
                            </div>
                            <div className="space-actions">
                              {onNavigateSpace ? (
                                <button
                                  type="button"
                                  className="control-button"
                                  onClick={() => {
                                    setOpen(false);
                                    onNavigateSpace("overview");
                                  }}
                                  data-testid="action-inbox-drawer-btn-open-space"
                                >
                                  {t("m321.inbox.openSpace")}
                                </button>
                              ) : null}
                            </div>
                          </article>
                        ))
                      : null}

                    {showMissions
                      ? pendingMissions.map((mission) => {
                          const verdict = reasonsById[mission.id] ?? "";
                          const isBusy = busyId === mission.id;
                          return (
                            <article
                              key={`mission-${mission.id}`}
                              className="action-inbox-card"
                              data-testid={`action-inbox-mission-${mission.id}`}
                            >
                              <div className="action-inbox-card-head">
                                <strong>{mission.title}</strong>
                                <span
                                  className="badge badge-attention"
                                  data-testid="action-inbox-drawer-badge-item-l642"
                                >
                                  {mission.state}
                                </span>
                              </div>
                              <input
                                type="text"
                                className="control-input"
                                value={verdict}
                                disabled={readOnly || isBusy}
                                placeholder={t("m321.inbox.missionVerdictPlaceholder")}
                                aria-label={t("m321.inbox.missionVerdictPlaceholder")}
                                onChange={(e) => {
                                  setItemReason(mission.id, e.currentTarget.value);
                                }}
                                data-testid="action-inbox-drawer-input-mission-verdict-placeholder"
                              />
                              <div className="space-actions">
                                <button
                                  type="button"
                                  className="control-button control-button-primary"
                                  data-testid={`inbox-mission-decide-${mission.id}`}
                                  disabled={readOnly || isBusy || verdict.trim().length < 2}
                                  onClick={() => {
                                    void submitCommand(
                                      mission.id,
                                      "RecordMissionDecision",
                                      mission.projectId,
                                      {
                                        mission_id: mission.id,
                                        decision: "close",
                                        rationale: verdict.trim(),
                                      },
                                      mission.revision,
                                    );
                                  }}
                                >
                                  {t("m321.inbox.missionClose")}
                                </button>
                                {onNavigateSpace ? (
                                  <button
                                    type="button"
                                    className="control-button"
                                    onClick={() => {
                                      setOpen(false);
                                      onNavigateSpace("conversations");
                                    }}
                                    data-testid="action-inbox-drawer-btn-open-space-2"
                                  >
                                    {t("m321.inbox.openSpace")}
                                  </button>
                                ) : null}
                              </div>
                            </article>
                          );
                        })
                      : null}
                  </div>
                </section>
              </div>
            );
            return typeof document !== "undefined" ? createPortal(overlay, document.body) : overlay;
          })()
        : null}
    </>
  );
}
