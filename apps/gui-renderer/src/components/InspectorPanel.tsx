// SPDX-License-Identifier: Apache-2.0

import { Compass } from "lucide-react";
import type { AgentNode, TimelineEventItem } from "../ipc/types";
import { formatEnumLabel } from "../spaces/shared";
import { eventLabel as sharedEventLabel } from "./hierarchyData";
import { EmptyState } from "./ui/EmptyState";
import { HumanTime } from "./ui/HumanTime";
import { TechnicalDetails } from "./ui/TechnicalDetails";
import { t, useI18n } from "../i18n";

type InspectorPanelProps = {
  selectedAgent: AgentNode | null;
  selectedEvent: TimelineEventItem | null;
};

function renderAgentStatus(agent: AgentNode) {
  if (agent.blockedReason) {
    return (
      <span className="badge badge-danger" data-testid="inspector-badge-blocage">
        {t("ui.components.InspectorPanel.blocage_afde6a")} {formatEnumLabel(agent.blockedReason)}
      </span>
    );
  }
  switch (agent.logicalState) {
    case "active":
      return "Opérationnel";
    case "error":
      return (
        <span
          className="badge badge-danger"
          data-testid="inspector-badge-en-erreur-aucun-motif-de-blo"
        >
          {t("ui.components.InspectorPanel.en_erreur_aucun_motif_de_blo_9c1bc7")}
        </span>
      );
    case "blocked":
      return (
        <span
          className="badge badge-danger"
          data-testid="inspector-badge-bloque-aucun-motif-de-blocag"
        >
          {t("ui.components.InspectorPanel.bloque_aucun_motif_de_blocag_e711c4")}
        </span>
      );
    case "retired":
      return (
        <span className="badge" data-testid="inspector-badge-retire">
          {t("ui.components.InspectorPanel.retire_37523b")}
        </span>
      );
    default:
      return formatEnumLabel(agent.logicalState);
  }
}

function resolveEventTypeLabel(item: TimelineEventItem): string {
  const fromJournal = sharedEventLabel(item);
  if (fromJournal !== "Événement du projet") {
    return fromJournal;
  }
  const raw = item.envelope.event_type;
  const fromEnum = formatEnumLabel(raw);
  if (fromEnum !== raw) {
    return fromEnum;
  }
  return t("events.projectEvent");
}

export function InspectorPanel({ selectedAgent, selectedEvent }: InspectorPanelProps) {
  useI18n();
  return (
    <aside
      className="inspector-card"
      aria-labelledby="inspector-title"
      data-testid="inspector-nav-agent-selectionne-evenement"
    >
      <h2 id="inspector-title" className="panel-title">
        {t("ui.components.InspectorPanel.inspecteur_de_detail_2a9183")}{" "}
      </h2>
      <p className="inspector-lead">
        {t("ui.components.InspectorPanel.consultez_la_provenance_et_l_713ea2")}{" "}
      </p>

      {selectedAgent ? (
        <div className="inspector-block" data-testid="inspector-agent">
          <h3 className="inspector-heading">
            {t("ui.components.InspectorPanel.agent_selectionne_f6d20b")}
          </h3>
          <ul className="inspector-list">
            <li>
              {t("ui.components.InspectorPanel.nom_9c0bd8")} {selectedAgent.name}
            </li>
            <li>
              {t("ui.components.InspectorPanel.niveau_4c9b4d")} {selectedAgent.level}
            </li>
            <li>
              {t("ui.components.InspectorPanel.role_28da94")} {selectedAgent.role}
            </li>
            <li>
              {t("ui.components.InspectorPanel.modele_effectif_164704")} {selectedAgent.model}
            </li>
            <li>
              {t("ui.components.InspectorPanel.etat_logique_9bf0b8")}{" "}
              {formatEnumLabel(selectedAgent.logicalState)}
            </li>
            <li>
              {t("ui.components.InspectorPanel.invocation_738881")}{" "}
              {formatEnumLabel(selectedAgent.invocationState)}
            </li>
            <li>
              {t("ui.components.InspectorPanel.statut_b20e7f")} {renderAgentStatus(selectedAgent)}
            </li>
          </ul>
          <TechnicalDetails
            title={t("topbar.technicalDetails")}
            entries={[
              { label: "Identifiant agent", value: selectedAgent.id, copyable: true },
              {
                label: "Agent parent",
                value: selectedAgent.parentId ?? "Racine",
                copyable: selectedAgent.parentId !== null,
              },
            ]}
          />
        </div>
      ) : null}

      {selectedEvent ? (
        <div className="inspector-block" data-testid="inspector-event">
          <h3 className="inspector-heading">
            {t("ui.components.InspectorPanel.evenement_selectionne_d26a3a")}
          </h3>
          <ul className="inspector-list">
            <li>
              {t("ui.components.InspectorPanel.type_50c8cd")} {resolveEventTypeLabel(selectedEvent)}
            </li>
            <li>
              {t("ui.components.InspectorPanel.sequence_32a843")} {selectedEvent.envelope.sequence}
            </li>
            <li>
              {t("ui.components.InspectorPanel.horodatage_2515c4")}{" "}
              <HumanTime value={selectedEvent.envelope.occurred_at} />
            </li>
            <li>
              {t("ui.components.InspectorPanel.sensibilite_24bd21")}{" "}
              {formatEnumLabel(selectedEvent.envelope.sensitivity)}
            </li>
            <li>
              {t("ui.components.InspectorPanel.detail_fd53c2")} {selectedEvent.summary}
            </li>
          </ul>
          <TechnicalDetails
            title={t("topbar.technicalDetails")}
            entries={[
              { label: "Événement", value: selectedEvent.envelope.event_id, copyable: true },
              { label: "Type technique", value: selectedEvent.envelope.event_type },
              { label: "Stream", value: selectedEvent.envelope.stream_id, copyable: true },
              {
                label: "Causalité",
                value: `${selectedEvent.envelope.causation.kind} (${selectedEvent.envelope.causation.id})`,
                copyable: true,
              },
              {
                label: "Commande",
                value: selectedEvent.envelope.command_id ?? "aucune",
                copyable: selectedEvent.envelope.command_id !== null,
              },
              {
                label: "Empreinte SHA-256",
                value: selectedEvent.envelope.payload_hash,
                copyable: true,
              },
            ]}
          />
        </div>
      ) : (
        <EmptyState
          compact
          icon={<Compass size={18} strokeWidth={1.75} />}
          title={
            selectedAgent
              ? t("ui.components.InspectorPanel.aucun_evenement_selectionne_b09210")
              : t("ui.components.InspectorPanel.aucune_selection_active_89b7bc")
          }
          description={
            selectedAgent
              ? t("ui.components.InspectorPanel.selectionnez_un_evenement_da_5bfdd5")
              : t("ui.components.InspectorPanel.selectionnez_un_agent_ou_un__c8e55d")
          }
          testId="inspector-empty-aucun-evenement-selectionne"
        />
      )}
    </aside>
  );
}
