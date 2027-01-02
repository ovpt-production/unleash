// SPDX-License-Identifier: Apache-2.0

import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import type { MissionRow } from "../components/hierarchyData";
import {
  asOptionalRecord,
  asRecord,
  decodeRecordList,
  formatEnumLabel,
  isValidUuid,
  readOptionalString,
  readString,
  readUrlSearchParam,
  useUrlSearchParamSync,
} from "./shared";
import { t, useI18n } from "../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../components/ui/UiDisclosure";

type CursorPair = {
  readonly from: string | null;
  readonly to: string | null;
};

const MAX_PEER_CONCURRENCY = 4;

type DependencyRow = {
  readonly id: string;
  readonly source: string;
  readonly destination: string;
  readonly state: string;
  readonly evidence: string | null;
  readonly resource: string | null;
};

function decodeSingleDependency(value: unknown): DependencyRow | null {
  const record = asOptionalRecord(value);
  if (!record) return null;
  const id = readOptionalString(record, "dependency_id");
  const source = readOptionalString(record, "producer_mission_id");
  const destination = readOptionalString(record, "consumer_mission_id");
  if (!id || !source || !destination) return null;
  return {
    id,
    source,
    destination,
    state: readString(record, "state", "unknown"),
    evidence: readOptionalString(record, "satisfied_evidence_id"),
    resource: readOptionalString(record, "expected_resource_ref"),
  };
}

function decodeDependencies(value: unknown) {
  const rows = decodeRecordList(value, ["items"]).flatMap((record) => {
    const decoded = decodeSingleDependency(record);
    return decoded ? [decoded] : [];
  });
  return { rows, nextCursor: readOptionalString(asRecord(value), "next_cursor") };
}

function pushDependencyHistoryParam(depId: string | null): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    const params = new URLSearchParams(window.location.search);
    if (depId) {
      params.set("missionDependency", depId);
      params.set("missionDependencies", "1");
    } else {
      params.delete("missionDependency");
    }
    const search = params.toString();
    window.history.pushState(
      window.history.state,
      "",
      `${window.location.pathname}${search ? `?${search}` : ""}`,
    );
  } catch {
    // Environnement sans History API
  }
}

export function MissionDependencies({
  transport,
  mission,
  missions,
  allMissions,
  attempt,
  refresh,
  onSelectMission,
}: {
  transport: TransportAdapter;
  mission: MissionRow;
  missions: readonly MissionRow[];
  allMissions?: readonly MissionRow[];
  attempt: number;
  refresh: () => void;
  onSelectMission: (missionId: string) => void;
}) {
  useI18n();
  // AUI-1040 : reprend l’ouverture et la dépendance ciblée depuis l’URL.
  const [selectedId, setSelectedId] = useState(() => readUrlSearchParam("missionDependency") ?? "");
  const [opened, setOpened] = useState(
    () =>
      Boolean(readUrlSearchParam("missionDependency")) ||
      readUrlSearchParam("missionDependencies") === "1",
  );
  // AUI-1039 & AUI-1040 : conserve l’historique des paires de curseurs et restaure les curseurs URL si présents.
  const [cursorHistory, setCursorHistory] = useState<readonly CursorPair[]>(() => {
    const initialFrom = readUrlSearchParam("missionDepFrom");
    const initialTo = readUrlSearchParam("missionDepTo");
    if (initialFrom || initialTo) {
      return [
        { from: null, to: null },
        { from: initialFrom, to: initialTo },
      ];
    }
    return [{ from: null, to: null }];
  });
  const [resolvedPeers, setResolvedPeers] = useState<
    ReadonlyMap<string, { readonly title: string; readonly state: string }>
  >(() => new Map());
  const [failedPeers, setFailedPeers] = useState<ReadonlySet<string>>(() => new Set());
  const inFlightPeersRef = useRef<Set<string>>(new Set());
  const peerQueueRef = useRef<string[]>([]);
  const activePeerWorkersRef = useRef(0);
  const peerSessionRef = useRef(0);

  const page = cursorHistory.length - 1;
  const currentCursors = cursorHistory[page] ?? { from: null, to: null };

  useUrlSearchParamSync({
    missionDependency: selectedId || null,
    missionDependencies: opened ? "1" : null,
    missionDepFrom: currentCursors.from,
    missionDepTo: currentCursors.to,
  });

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const onPopState = (): void => {
      const nextDep = readUrlSearchParam("missionDependency") ?? "";
      setSelectedId(nextDep);
      setOpened(Boolean(nextDep) || readUrlSearchParam("missionDependencies") === "1");
      const nextFrom = readUrlSearchParam("missionDepFrom");
      const nextTo = readUrlSearchParam("missionDepTo");
      if (nextFrom || nextTo) {
        setCursorHistory([
          { from: null, to: null },
          { from: nextFrom, to: nextTo },
        ]);
      } else {
        setCursorHistory([{ from: null, to: null }]);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
    };
  }, []);

  const from = useMemo<GuiQueryInput | null>(
    () =>
      opened && (page === 0 || currentCursors.from)
        ? {
            project_id: mission.projectId,
            payload: {
              producer_mission_id: mission.id,
              page_size: 30,
              ...(currentCursors.from ? { opaque_cursor: currentCursors.from } : {}),
            },
          }
        : null,
    [currentCursors.from, mission.id, mission.projectId, opened, page],
  );
  const to = useMemo<GuiQueryInput | null>(
    () =>
      opened && (page === 0 || currentCursors.to)
        ? {
            project_id: mission.projectId,
            payload: {
              consumer_mission_id: mission.id,
              page_size: 30,
              ...(currentCursors.to ? { opaque_cursor: currentCursors.to } : {}),
            },
          }
        : null,
    [currentCursors.to, mission.id, mission.projectId, opened, page],
  );
  const outgoing = useIpcRead(transport, "ListDependencies", from, decodeDependencies, attempt);
  const incoming = useIpcRead(transport, "ListDependencies", to, decodeDependencies, attempt);
  const loading = Boolean(
    (from && outgoing.state === "loading") || (to && incoming.state === "loading"),
  );
  const failed = Boolean(
    (from && outgoing.state === "error") || (to && incoming.state === "error"),
  );
  const fromData = from && outgoing.state === "ready" ? outgoing.data : null;
  const toData = to && incoming.state === "ready" ? incoming.data : null;
  const rows = useMemo(
    () =>
      [
        ...new Map(
          [...(fromData?.rows ?? []), ...(toData?.rows ?? [])].map((row) => [row.id, row]),
        ).values(),
      ].filter((row) => row.source === mission.id || row.destination === mission.id),
    [fromData, mission.id, toData],
  );

  const knownMissions = useMemo(() => {
    const map = new Map<string, MissionRow>();
    for (const item of allMissions ?? []) {
      map.set(item.id, item);
    }
    for (const item of missions) {
      map.set(item.id, item);
    }
    map.set(mission.id, mission);
    return map;
  }, [allMissions, mission, missions]);

  const selectedInPage = rows.find((row) => row.id === selectedId) ?? null;

  // AUI-1040 : lecture ciblée GetDependency lorsqu’une dépendance sélectionnée par URL est hors page courante
  const directDepRequest = useMemo<GuiQueryInput | null>(
    () =>
      opened && selectedId.trim().length > 0 && !selectedInPage
        ? {
            project_id: mission.projectId,
            payload: { dependency_id: selectedId.trim() },
          }
        : null,
    [mission.projectId, opened, selectedId, selectedInPage],
  );
  const directDepRead = useIpcRead(
    transport,
    "GetDependency",
    directDepRequest,
    decodeSingleDependency,
    attempt,
  );
  const directSelected = useMemo(() => {
    if (!directDepRequest || directDepRead.state !== "ready" || !directDepRead.data) {
      return null;
    }
    const row = directDepRead.data;
    return row.id === selectedId.trim() &&
      (row.source === mission.id || row.destination === mission.id)
      ? row
      : null;
  }, [directDepRead, directDepRequest, mission.id, selectedId]);

  const selected = selectedInPage ?? directSelected ?? undefined;

  // AUI-1038 / AUI-4553 / AUI-4554 : résout les missions liées absentes avec concurrence bornée,
  // mise à jour progressive et possibilité de reprise après annulation ou erreur.
  const missingPeerIds = useMemo(() => {
    const ids = new Set<string>();
    const allVisibleRows = directSelected ? [...rows, directSelected] : rows;
    for (const row of allVisibleRows) {
      for (const peerId of [row.source, row.destination]) {
        if (
          peerId !== mission.id &&
          !knownMissions.has(peerId) &&
          !resolvedPeers.has(peerId) &&
          !failedPeers.has(peerId) &&
          !inFlightPeersRef.current.has(peerId)
        ) {
          ids.add(peerId);
        }
      }
    }
    return [...ids];
  }, [directSelected, failedPeers, knownMissions, mission.id, resolvedPeers, rows]);

  // Distingue la durée de vie du lot de lectures (repli / changement de cible) des résultats accumulés.
  useEffect(() => {
    const inFlightPeers = inFlightPeersRef.current;
    const queue = peerQueueRef.current;
    return () => {
      peerSessionRef.current += 1;
      inFlightPeers.clear();
      queue.length = 0;
      activePeerWorkersRef.current = 0;
    };
  }, [mission.id, mission.projectId, opened, transport]);

  useEffect(() => {
    if (!opened || missingPeerIds.length === 0) {
      return;
    }
    const session = peerSessionRef.current;
    const inFlightPeers = inFlightPeersRef.current;
    const queue = peerQueueRef.current;
    for (const peerId of missingPeerIds) {
      if (!inFlightPeers.has(peerId)) {
        inFlightPeers.add(peerId);
        queue.push(peerId);
      }
    }

    const runWorker = async () => {
      try {
        while (peerSessionRef.current === session && queue.length > 0) {
          const peerId = queue.shift();
          if (!peerId) break;
          try {
            const response = await transport.executeQuery("GetMission", {
              project_id: mission.projectId,
              payload: { mission_id: peerId },
            });
            if (peerSessionRef.current !== session) return;
            inFlightPeers.delete(peerId);
            const rec = asOptionalRecord(response.result);
            const returnedMissionId = rec ? readOptionalString(rec, "mission_id") : null;
            const returnedProjectId = rec ? readOptionalString(rec, "project_id") : null;
            if (
              rec &&
              (returnedMissionId !== peerId ||
                (returnedProjectId !== null &&
                  mission.projectId &&
                  returnedProjectId !== mission.projectId))
            ) {
              setFailedPeers((prev) => {
                const next = new Set(prev);
                next.add(peerId);
                return next;
              });
              continue;
            }
            const rawTitle = rec ? readString(rec, "title", "").trim() : "";
            const title =
              rawTitle && rawTitle !== peerId && !isValidUuid(rawTitle)
                ? rawTitle
                : t("ui.spaces.MissionDependencies.mission_liee_50cd39");
            const state = rec ? readString(rec, "state", "unknown") : "unknown";
            setResolvedPeers((prev) => {
              const next = new Map(prev);
              next.set(peerId, { title, state });
              return next;
            });
          } catch {
            if (peerSessionRef.current !== session) return;
            inFlightPeers.delete(peerId);
            setFailedPeers((prev) => {
              const next = new Set(prev);
              next.add(peerId);
              return next;
            });
          }
        }
      } finally {
        if (peerSessionRef.current === session) {
          activePeerWorkersRef.current = Math.max(0, activePeerWorkersRef.current - 1);
        }
      }
    };

    const availableSlots = MAX_PEER_CONCURRENCY - activePeerWorkersRef.current;
    const workerCount = Math.min(availableSlots, queue.length);
    for (let index = 0; index < workerCount; index += 1) {
      activePeerWorkersRef.current += 1;
      void runWorker();
    }
  }, [mission.projectId, missingPeerIds, opened, transport]);

  const otherMissionId = selected
    ? selected.source === mission.id
      ? selected.destination
      : selected.source
    : null;
  function title(id: string): string {
    const known = knownMissions.get(id)?.title ?? resolvedPeers.get(id)?.title;
    if (known) return known;
    return failedPeers.has(id)
      ? t("ui.spaces.MissionDependencies.mission_liee_p0_afc6d1", { p0: id.slice(0, 8) })
      : t("ui.spaces.MissionDependencies.mission_liee_50cd39");
  }
  const otherTitle = otherMissionId ? title(otherMissionId) : null;
  const unresolvedVisibleCount = useMemo(() => {
    const ids = new Set<string>();
    for (const row of rows) {
      if (row.source !== mission.id && failedPeers.has(row.source)) ids.add(row.source);
      if (row.destination !== mission.id && failedPeers.has(row.destination))
        ids.add(row.destination);
    }
    return ids.size;
  }, [failedPeers, mission.id, rows]);

  return (
    <UiDisclosure
      className="orchestration-disclosure"
      open={opened}
      onToggle={(event) => {
        setOpened(event.currentTarget.open);
      }}
    >
      <UiDisclosureSummary data-testid="mission-dependencies-disclosure-dependances-de-la-mission">
        {t("ui.spaces.MissionDependencies.dependances_de_la_mission_82022a")}
      </UiDisclosureSummary>
      {opened ? (
        <section
          className="space-stack space-mt-2"
          aria-label={t("ui.spaces.MissionDependencies.dependances_entre_missions_acfb6b")}
        >
          {loading ? (
            <p role="status" data-testid="mission-dependencies-alert-chargement-des-dependances">
              {t("ui.spaces.MissionDependencies.chargement_des_dependances_6278c2")}
            </p>
          ) : null}
          {failed ? (
            <div className="space-actions">
              <p role="alert" data-testid="mission-dependencies-alert-la-lecture-des-dependances-e">
                {t("ui.spaces.MissionDependencies.la_lecture_des_dependances_e_8c4aca")}
              </p>
              <Button
                className="control-button"
                onPress={refresh}
                data-testid="mission-dependencies-btn-retry"
              >
                {t("errorBoundary.retry")}{" "}
              </Button>
            </div>
          ) : null}
          {unresolvedVisibleCount > 0 ? (
            <div className="space-actions" data-testid="dependency-peers-error">
              <p
                role="status"
                className="space-muted"
                data-testid="mission-dependencies-alert-le-nom-d-une-mission-liee-n"
              >
                {unresolvedVisibleCount === 1
                  ? t("ui.spaces.MissionDependencies.le_nom_d_une_mission_liee_n__e5a119")
                  : t("ui.spaces.MissionDependencies.le_nom_de_p0_missions_liees__bab300", {
                      p0: String(unresolvedVisibleCount),
                    })}
              </p>
              <Button
                className="control-button"
                onPress={() => {
                  setFailedPeers(new Set());
                }}
                data-testid="mission-dependencies-btn-relancer-la-lecture-des-noms"
              >
                {t("ui.spaces.MissionDependencies.relancer_la_lecture_des_noms_5f1486")}{" "}
              </Button>
            </div>
          ) : null}
          {!loading && !failed && rows.length === 0 ? (
            <p>{t("ui.spaces.MissionDependencies.aucune_dependance_enregistre_dec7de")}</p>
          ) : null}
          {rows.length ? (
            <ul className="mission-dependency-list">
              {rows.map((row) => (
                <li className="mission-dependency-row" key={row.id}>
                  <span>{title(row.source)}</span>
                  <Button
                    className="control-button mission-dependency-link"
                    aria-label={t("ui.spaces.MissionDependencies.dependance_de_p0_a_p1_d37914", {
                      p0: title(row.source),
                      p1: title(row.destination),
                    })}
                    aria-pressed={selectedId === row.id}
                    onPress={() => {
                      const nextId = selectedId === row.id ? "" : row.id;
                      setSelectedId(nextId);
                      pushDependencyHistoryParam(nextId || null);
                    }}
                    data-testid="mission-dependencies-btn-dependance-de-p0-a-p1"
                  >
                    <svg width="26" height="16" viewBox="0 0 26 16" aria-hidden="true">
                      <path
                        d="M1 8h23m-6-6 6 6-6 6"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </Button>
                  <span>{title(row.destination)}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {directDepRequest && !selected && directDepRead.state === "loading" ? (
            <p role="status" className="space-muted" data-testid="dependency-direct-loading">
              {t("ui.spaces.MissionDependencies.chargement_du_detail_de_la_d_33cb99")}{" "}
            </p>
          ) : null}
          {directDepRequest &&
          !selected &&
          (directDepRead.state === "error" || directDepRead.state === "ready") ? (
            <div
              className="space-warning-box space-actions"
              role="status"
              data-testid="dependency-direct-missing"
            >
              <span>
                {t("ui.spaces.MissionDependencies.la_dependance_demandee_313e70")}
                <code className="mono">{selectedId}</code>
                {t("ui.spaces.MissionDependencies.est_introuvable_dans_cette_m_e38036")}{" "}
              </span>
              <Button
                className="control-button"
                onPress={() => {
                  setSelectedId("");
                  pushDependencyHistoryParam(null);
                }}
                data-testid="mission-dependencies-btn-close"
              >
                {t("shell.close")}{" "}
              </Button>
            </div>
          ) : null}
          {selected ? (
            <section
              className="space-subcard space-stack"
              aria-label={t("ui.spaces.MissionDependencies.detail_de_la_dependance_1706bd")}
            >
              <h4>
                {title(selected.source)} → {title(selected.destination)}
              </h4>
              <p>
                {t("ui.spaces.MissionDependencies.etat_f7a2d1")} {formatEnumLabel(selected.state)}
              </p>
              {otherMissionId && otherMissionId !== mission.id ? (
                <Button
                  className="control-button"
                  onPress={() => {
                    onSelectMission(otherMissionId);
                  }}
                  data-testid="mission-dependencies-btn-voir-la-mission-liee"
                >
                  {t("ui.spaces.MissionDependencies.voir_8a754f")}{" "}
                  {otherTitle ?? t("ui.spaces.MissionDependencies.la_mission_liee_9c9c65")}
                </Button>
              ) : null}
              <UiDisclosure className="space-muted">
                <UiDisclosureSummary data-testid="mission-dependencies-disclosure-details-techniques-de-la-dep">
                  {t("ui.spaces.MissionDependencies.details_techniques_de_la_dep_41189d")}
                </UiDisclosureSummary>
                <dl className="space-kv-list">
                  <div>
                    <dt>{t("auth.username")}</dt>
                    <dd className="mono">{selected.id}</dd>
                  </div>
                  <div>
                    <dt>Productrice</dt>
                    <dd className="mono">{selected.source}</dd>
                  </div>
                  <div>
                    <dt>Consommatrice</dt>
                    <dd className="mono">{selected.destination}</dd>
                  </div>
                  {selected.resource ? (
                    <div>
                      <dt>{t("ui.spaces.MissionDependencies.ressource_attendue_9c4117")}</dt>
                      <dd className="mono">{selected.resource}</dd>
                    </div>
                  ) : null}
                  {selected.evidence ? (
                    <div>
                      <dt>{t("ui.spaces.MissionDependencies.preuve_enregistree_e5b6e0")}</dt>
                      <dd className="mono">{selected.evidence}</dd>
                    </div>
                  ) : null}
                </dl>
              </UiDisclosure>
            </section>
          ) : null}
          {page > 0 || fromData?.nextCursor || toData?.nextCursor ? (
            <div className="space-actions">
              {page > 0 ? (
                <>
                  <Button
                    className="control-button"
                    onPress={() => {
                      setSelectedId("");
                      setCursorHistory([{ from: null, to: null }]);
                    }}
                    data-testid="mission-dependencies-btn-premiere-page"
                  >
                    {t("ui.components.ProviderProfilesPanel.premiere_page_809f48")}{" "}
                  </Button>
                  <Button
                    className="control-button"
                    onPress={() => {
                      setSelectedId("");
                      setCursorHistory((previous) =>
                        previous.length > 1 ? previous.slice(0, -1) : previous,
                      );
                    }}
                    data-testid="mission-dependencies-btn-page-precedente"
                  >
                    {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
                  </Button>
                </>
              ) : null}
              <Button
                className="control-button"
                isDisabled={loading || failed || !(fromData?.nextCursor || toData?.nextCursor)}
                onPress={() => {
                  setSelectedId("");
                  setCursorHistory((previous) => [
                    ...previous,
                    {
                      from: fromData?.nextCursor ?? null,
                      to: toData?.nextCursor ?? null,
                    },
                  ]);
                }}
                data-testid="mission-dependencies-btn-dependances-suivantes"
              >
                {t("ui.spaces.MissionDependencies.dependances_suivantes_cc7096")}{" "}
              </Button>
            </div>
          ) : null}
        </section>
      ) : null}
    </UiDisclosure>
  );
}
