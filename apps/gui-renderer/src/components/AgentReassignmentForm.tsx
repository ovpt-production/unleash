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
import { useI18n } from "../i18n";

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
  const { t } = useI18n();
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
              error: t("ui.components.AgentReassignmentForm.impossible_de_charger_les_mi_09cf2b"),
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
    t,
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
    ? t("ui.components.AgentReassignmentForm.reaffectation_indisponible_e_c968ae")
    : read.state === "error"
      ? t("ui.components.AgentReassignmentForm.la_lecture_des_missions_de_d_a56cf0")
      : read.state === "loading"
        ? "Chargement des missions de destination en cours."
        : disabled
          ? t("ui.components.AgentReassignmentForm.reaffectation_temporairement_61c9ce")
          : revision === null
            ? t("ui.components.AgentReassignmentForm.revision_de_l_agent_non_enco_126b04")
            : !target
              ? t("ui.components.AgentReassignmentForm.selectionnez_une_mission_de__e4aefe")
              : alreadyRequested
                ? t("ui.components.AgentReassignmentForm.une_reaffectation_vers_cette_bb774c")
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
          data-testid="agent-reassignment-form-btn-preparer-une-reaffectation"
        >
          {t("ui.components.AgentReassignmentForm.preparer_une_reaffectation_c98134")}{" "}
        </Button>
      </div>
      {isReadOnly ? (
        <p className="space-muted">
          {t("ui.components.AgentReassignmentForm.reaffectation_indisponible_e_c968ae")}
        </p>
      ) : null}
      {isExpanded ? (
        <div id={panelId} className="space-stack">
          <QueryStateView
            reading={read}
            emptyCheck={() => missions.length === 0}
            emptyLabel={t(
              "ui.components.AgentReassignmentForm.aucune_mission_de_destinatio_97b185",
            )}
            errorLabel={t(
              "ui.components.AgentReassignmentForm.impossible_de_charger_les_mi_0020ff",
            )}
            onRetry={refresh}
            testId="agent-reassignment-form-query-item-l213"
          >
            {() => null}
          </QueryStateView>
          {read.state === "error" && missions.length > 0 ? (
            <p
              className="space-muted"
              role="status"
              data-testid="agent-reassignment-form-alert-liste-precedente-conservee-a"
            >
              {t("ui.components.AgentReassignmentForm.liste_precedente_conservee_a_2bf96b")}{" "}
            </p>
          ) : null}
          {missions.length > 0 ? (
            <div className="hierarchy-reassignment-fields">
              <SmartField
                label={t("ui.components.AgentReassignmentForm.mission_de_destination_19ab78")}
                placeholder={t("ui.components.AgentReassignmentForm.choisir_la_mission_fc3692")}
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
                testId="agent-reassignment-form-field-mission-de-destination"
              />
              {effectiveNextCursor ? (
                <div className="space-actions">
                  <Button
                    className="control-button"
                    isDisabled={activeExtra?.loading === true || read.state !== "ready"}
                    onPress={loadMoreMissions}
                    data-testid="agent-reassignment-form-btn-charger-les-missions-suivant"
                  >
                    {activeExtra?.loading === true
                      ? "Chargement des missions suivantes…"
                      : t(
                          "ui.components.AgentReassignmentForm.charger_les_missions_suivant_53e693",
                        )}
                  </Button>
                  <span className="space-muted">
                    {missions.length}{" "}
                    {t(
                      "ui.components.AgentReassignmentForm.missions_chargees_d_autres_p_1de9cc",
                    )}{" "}
                  </span>
                </div>
              ) : null}
              {activeExtra?.error ? (
                <p
                  className="space-muted"
                  role="alert"
                  data-testid="agent-reassignment-form-alert-item-l269"
                >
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
                data-testid="agent-reassignment-form-btn-reaffecter-au-point-sur"
              >
                {t("ui.components.AgentReassignmentForm.reaffecter_au_point_sur_7ccc20")}{" "}
              </Button>
              {unavailableReason ? <p className="space-muted">{unavailableReason}</p> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
