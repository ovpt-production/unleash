// SPDX-License-Identifier: Apache-2.0

import { useId, useMemo, useState } from "react";
import { Button } from "react-aria-components";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { QueryStateView, formatEnumLabel, type useSpaceCommand } from "../spaces/shared";
import { SmartField } from "./SmartField";
import { decodeMissionRows, missionTitle } from "./hierarchyData";

export function AgentReassignmentForm({
  transport,
  projectId,
  agentId,
  revision,
  attempt,
  disabled,
  command,
  refresh,
}: {
  transport: TransportAdapter;
  projectId: string;
  agentId: string;
  revision: number | null;
  attempt: number;
  disabled: boolean;
  command: ReturnType<typeof useSpaceCommand>;
  refresh: () => void;
}) {
  const panelId = useId();
  const [expanded, setExpanded] = useState(false);
  const [destinationId, setDestinationId] = useState("");
  const request = useMemo<GuiQueryInput | null>(
    () => (expanded ? { project_id: projectId, payload: { page_size: 100 } } : null),
    [expanded, projectId],
  );
  const read = useIpcRead(transport, "ListMissions", request, decodeMissionRows, attempt);
  const lastRead = read.state === "ready" ? read.data : (read.previousData ?? []);
  const missions = lastRead.filter((mission) => mission.projectId === projectId);
  const target = missions.find((mission) => mission.id === destinationId);
  const last = command.state;
  const alreadyRequested =
    last.kind === "receipt" &&
    last.operation === "RequestAgentReassignment" &&
    last.command.aggregate_id === agentId &&
    last.command.payload.destination_mission_id === target?.id &&
    (last.receipt.state === "accepted" || last.receipt.state === "completed");
  const unavailable =
    disabled || read.state !== "ready" || revision === null || !target || alreadyRequested;

  const unavailableReason = disabled
    ? "Réaffectation indisponible en mode lecture seule ou pendant une actualisation."
    : read.state !== "ready"
      ? "Chargement des missions de destination en cours."
      : revision === null
        ? "Révision de l’agent non encore confirmée."
        : !target
          ? "Sélectionnez une mission de destination pour activer la réaffectation."
          : alreadyRequested
            ? "Une réaffectation vers cette mission a déjà été demandée."
            : null;

  return (
    <div className="hierarchy-reassignment space-stack">
      <div>
        <Button
          className="control-button"
          aria-expanded={expanded}
          aria-controls={panelId}
          onPress={() => {
            setExpanded((prev) => !prev);
          }}
        >
          Préparer une réaffectation
        </Button>
      </div>
      {expanded ? (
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
          {missions.length > 0 ? (
            <div className="hierarchy-reassignment-fields">
              <SmartField
                label="Mission de destination"
                placeholder="Choisir la mission"
                value={target?.id ?? ""}
                onValueChange={setDestinationId}
                options={missions.map((mission, index) => ({
                  value: mission.id,
                  label: missionTitle(mission, index, undefined),
                  description: formatEnumLabel(mission.state),
                  keywords: [mission.id],
                }))}
              />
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
