// SPDX-License-Identifier: Apache-2.0

import { useCallback, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import {
  QueryStateView,
  asRecord,
  formatEnumLabel,
  readOptionalString,
  type useSpaceCommand,
} from "../spaces/shared";
import { SmartField } from "./SmartField";
import { decodeMissionRows, missionTitle, type MissionRow } from "./hierarchyData";

type MissionPage = {
  items: MissionRow[];
  nextCursor: string | null;
};

function decodeMissionPage(value: unknown): MissionPage {
  return {
    items: decodeMissionRows(value),
    nextCursor: Array.isArray(value) ? null : readOptionalString(asRecord(value), "next_cursor"),
  };
}

export function AgentReassignmentForm({
  transport,
  projectId,
  agentId,
  revision,
  attempt,
  disabled,
  readOnly = false,
  command,
  refresh,
}: {
  transport: TransportAdapter;
  projectId: string;
  agentId: string;
  revision: number | null;
  attempt: number;
  disabled: boolean;
  readOnly?: boolean;
  command: ReturnType<typeof useSpaceCommand>;
  refresh: () => void;
}) {
  const runtime = useRuntimeContext();
  const isReadOnly = readOnly || runtime.remoteSession?.read_only === true;
  const panelId = useId();
  const [expanded, setExpanded] = useState(false);
  const [destinationId, setDestinationId] = useState("");
  const pageScopeKey = `${projectId}:${String(attempt)}`;
  const currentScopeKeyRef = useRef(pageScopeKey);
  currentScopeKeyRef.current = pageScopeKey;
  const [extraPages, setExtraPages] = useState<{
    key: string;
    items: MissionRow[];
    nextCursor: string | null | undefined;
    loading: boolean;
    error: string | null;
  }>({
    key: "",
    items: [],
    nextCursor: undefined,
    loading: false,
    error: null,
  });

  const request = useMemo<GuiQueryInput | null>(
    () => (expanded && !isReadOnly ? { project_id: projectId, payload: { page_size: 100 } } : null),
    [expanded, isReadOnly, projectId],
  );
  const read = useIpcRead(transport, "ListMissions", request, decodeMissionPage, attempt);
  const activeExtra = extraPages.key === pageScopeKey ? extraPages : null;
  const firstPage = read.state === "ready" ? read.data : read.previousData;
  const allLoadedMissions = useMemo(() => {
    const seen = new Set<string>();
    const combined: MissionRow[] = [];
    for (const row of [...(firstPage?.items ?? []), ...(activeExtra?.items ?? [])]) {
      if (row.projectId !== projectId || seen.has(row.id)) continue;
      seen.add(row.id);
      combined.push(row);
    }
    return combined;
  }, [activeExtra?.items, firstPage?.items, projectId]);

  const effectiveNextCursor =
    activeExtra && activeExtra.nextCursor !== undefined
      ? activeExtra.nextCursor
      : (firstPage?.nextCursor ?? null);

  const loadMoreMissions = useCallback(() => {
    if (!effectiveNextCursor || activeExtra?.loading) return;
    const cursorToFetch = effectiveNextCursor;
    const requestScopeKey = pageScopeKey;
    setExtraPages((prev) => ({
      key: requestScopeKey,
      items: prev.key === requestScopeKey ? prev.items : [],
      nextCursor: prev.key === requestScopeKey ? prev.nextCursor : firstPage?.nextCursor,
      loading: true,
      error: null,
    }));
    void transport
      .executeQuery("ListMissions", {
        project_id: projectId,
        payload: { page_size: 100, opaque_cursor: cursorToFetch },
      })
      .then(
        ({ result }) => {
          // AUI-4505 : ignorer toute réponse d’une génération révolue.
          if (currentScopeKeyRef.current !== requestScopeKey) return;
          const decoded = decodeMissionPage(result);
          setExtraPages((prev) => {
            if (currentScopeKeyRef.current !== requestScopeKey) return prev;
            const base = prev.key === requestScopeKey ? prev.items : [];
            return {
              key: requestScopeKey,
              items: [...base, ...decoded.items],
              nextCursor: decoded.nextCursor,
              loading: false,
              error: null,
            };
          });
        },
        () => {
          if (currentScopeKeyRef.current !== requestScopeKey) return;
          setExtraPages((prev) => {
            if (currentScopeKeyRef.current !== requestScopeKey) return prev;
            return {
              key: requestScopeKey,
              items: prev.key === requestScopeKey ? prev.items : [],
              nextCursor: cursorToFetch,
              loading: false,
              error: "Impossible de charger les missions suivantes.",
            };
          });
        },
      );
  }, [
    activeExtra?.loading,
    effectiveNextCursor,
    firstPage?.nextCursor,
    pageScopeKey,
    projectId,
    transport,
  ]);

  const missions = allLoadedMissions;
  const target = missions.find((mission) => mission.id === destinationId);
  const last = command.state;
  const alreadyRequested =
    last.kind === "receipt" &&
    last.operation === "RequestAgentReassignment" &&
    last.command.aggregate_id === agentId &&
    last.command.payload.destination_mission_id === target?.id &&
    (last.receipt.state === "accepted" || last.receipt.state === "completed");
  const unavailable =
    isReadOnly ||
    disabled ||
    read.state !== "ready" ||
    revision === null ||
    !target ||
    alreadyRequested;

  const unavailableReason = isReadOnly
    ? "Réaffectation indisponible en session lecture seule."
    : read.state === "error"
      ? "La lecture des missions de destination a échoué. Réessayez avant de réaffecter."
      : read.state === "loading"
        ? "Chargement des missions de destination en cours."
        : disabled
          ? "Réaffectation temporairement verrouillée pendant une commande ou une actualisation."
          : revision === null
            ? "Révision de l’agent non encore confirmée."
            : !target
              ? "Sélectionnez une mission de destination pour activer la réaffectation."
              : alreadyRequested
                ? "Une réaffectation vers cette mission a déjà été demandée."
                : null;

  const isExpanded = expanded && !isReadOnly;

  return (
    <div className="hierarchy-reassignment space-stack">
      <div>
        <Button
          className="control-button"
          isDisabled={isReadOnly}
          aria-expanded={isExpanded}
          {...(isExpanded ? { "aria-controls": panelId } : {})}
          onPress={() => {
            if (isReadOnly) return;
            setExpanded((prev) => !prev);
          }}
        >
          Préparer une réaffectation
        </Button>
      </div>
      {isReadOnly ? (
        <p className="space-muted">Réaffectation indisponible en session lecture seule.</p>
      ) : null}
      {isExpanded ? (
        <div id={panelId} className="space-stack">
          <QueryStateView
            reading={read}
            emptyCheck={() => missions.length === 0}
            emptyLabel="Aucune mission de destination dans le projet de cet agent."
            errorLabel="Impossible de charger les missions de destination."
            onRetry={refresh}
          >
            {() => null}
          </QueryStateView>
          {read.state === "error" && missions.length > 0 ? (
            <p className="space-muted" role="status">
              Liste précédente conservée à titre indicatif ; relancez la lecture pour réactiver la
              réaffectation.
            </p>
          ) : null}
          {missions.length > 0 ? (
            <div className="hierarchy-reassignment-fields">
              <SmartField
                label="Mission de destination"
                placeholder="Choisir la mission"
                value={target?.id ?? ""}
                loading={read.state === "loading" || activeExtra?.loading === true}
                disabled={read.state === "error"}
                onValueChange={setDestinationId}
                options={missions.map((mission, index) => ({
                  value: mission.id,
                  label: missionTitle(mission, index, undefined),
                  description: formatEnumLabel(mission.state),
                  keywords: [mission.id],
                }))}
              />
              {effectiveNextCursor ? (
                <div className="space-actions">
                  <Button
                    className="control-button"
                    isDisabled={activeExtra?.loading === true || read.state !== "ready"}
                    onPress={loadMoreMissions}
                  >
                    {activeExtra?.loading === true
                      ? "Chargement des missions suivantes…"
                      : "Charger les missions suivantes"}
                  </Button>
                  <span className="space-muted">
                    {missions.length} missions chargées · d’autres pages sont disponibles.
                  </span>
                </div>
              ) : null}
              {activeExtra?.error ? (
                <p className="space-muted" role="alert">
                  {activeExtra.error}
                </p>
              ) : null}
              <Button
                className="control-button"
                isDisabled={unavailable}
                onPress={() => {
                  if (unavailable) return;
                  void command.submit("RequestAgentReassignment", {
                    projectId,
                    aggregateId: agentId,
                    expectedRevision: revision,
                    payload: {
                      destination_mission_id: target.id,
                      drain_policy: "safe_point",
                      reason: "Réaffectation demandée depuis le graphe",
                    },
                  });
                }}
              >
                Réaffecter au point sûr
              </Button>
              {unavailableReason ? <p className="space-muted">{unavailableReason}</p> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
