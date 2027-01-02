// SPDX-License-Identifier: Apache-2.0

import { useEffect, useId, useState } from "react";
import { Button } from "react-aria-components";
import { isWorkspaceScopedMultiTenant, useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import {
  asOptionalRecord,
  decodeRecordList,
  formatEnumLabel,
  readOptionalString,
} from "../spaces/shared";
import { HumanTime } from "./ui/HumanTime";
import { TechnicalDetails, type TechnicalDetailEntry } from "./ui/TechnicalDetails";
import { t, useI18n } from "../i18n";

export type ConnectionNoticeState = "connected" | "daemon non prêt" | "disconnected" | "connecting";

const recoveryRequest: GuiQueryInput = { project_id: null, payload: {} };

function decodeRecovery(value: unknown) {
  const root = asOptionalRecord(value) ?? {};
  const requests = decodeRecordList(
    Array.isArray(root.restore_requests)
      ? root.restore_requests
      : Array.isArray(root.requests)
        ? root.requests
        : [],
  );
  const latest = requests.at(-1) ?? {};
  const imports = Array.isArray(root.restore_imports) ? decodeRecordList(root.restore_imports) : [];
  const latestImport = imports.at(-1) ?? {};
  const manifest = asOptionalRecord(root.maintenance_manifest) ?? {};
  return {
    restoreId: readOptionalString(latest, "restore_id"),
    backupId: readOptionalString(latest, "backup_id"),
    state: readOptionalString(latest, "state"),
    blockedReason: readOptionalString(latest, "blocked_reason"),
    targetAuthorityGeneration: readOptionalString(latestImport, "target_authority_generation"),
    manifestCommandId: readOptionalString(manifest, "command_id"),
    frozenScopesCount: Array.isArray(root.frozen_scopes)
      ? decodeRecordList(root.frozen_scopes).length
      : 0,
    reason: readOptionalString(root, "reason"),
  };
}

type NoticeProps = {
  status: ConnectionNoticeState;
  mode: string | null;
  disconnectReason?: string | null;
  transport: TransportAdapter;
  refreshSignal: number;
  onRefresh: () => void;
  onOpenActivity: () => void;
};

type ConnectionLocality = "local" | "remote" | "confined" | "web_unknown";

function resolveConnectionLocality(
  runtime: ReturnType<typeof useRuntimeContext>,
): ConnectionLocality {
  if (
    runtime.persistentWorkspace !== null ||
    runtime.remoteSession?.auth_mode === "persistent_confined_ui"
  ) {
    return "confined";
  }
  if (runtime.remoteSession?.remote_mode === true) {
    return "remote";
  }
  if (runtime.runtimeMode === "web") {
    // AUI-3454 : distinguer explicitement Web local (`remote_mode === false`) d’un mode Web
    // dont la localisation n’a pas encore été déterminée (`remoteSession === null`).
    if (runtime.remoteSession !== null) {
      return "local";
    }
    return "web_unknown";
  }
  return "local";
}

function hasDistinctDisconnectDetail(reason: string | null | undefined): boolean {
  if (!reason) {
    return false;
  }
  const trimmed = reason.trim();
  if (trimmed.length === 0) {
    return false;
  }
  return !/^service(?:\s+unleash)?\s+(?:local\s+|distant\s+)?(?:est\s+)?(?:actuellement\s+)?(?:indisponible|déconnecté)\.?$/i.test(
    trimmed,
  );
}

function describeDisconnectHint(
  reason: string | null | undefined,
  locality: ConnectionLocality,
): string {
  if (locality === "confined" || locality === "remote") {
    return t("ui.components.HomeConnectionNotice.la_connexion_a_votre_espace__923a6c");
  }
  if (locality === "web_unknown") {
    return t("ui.components.HomeConnectionNotice.la_connexion_au_service_unle_23e64e");
  }
  if (!reason) {
    return t("ui.components.HomeConnectionNotice.impossible_de_joindre_le_ser_70b2ec");
  }
  if (/no such file or directory|non démarré|client daemon non initialisé/i.test(reason)) {
    return t("ui.components.HomeConnectionNotice.le_canal_local_du_service_es_f79285");
  }
  if (/connection refused|econnrefused|epipe|broken pipe|socket[_ ]closed/i.test(reason)) {
    return t("ui.components.HomeConnectionNotice.la_connexion_au_service_loca_2e7e9a");
  }
  if (/service indisponible/i.test(reason)) {
    return "Le service local Unleash est actuellement indisponible.";
  }
  return t("ui.components.HomeConnectionNotice.impossible_de_joindre_le_ser_5e56af");
}

export function HomeConnectionNotice({
  status,
  mode,
  disconnectReason = null,
  transport,
  refreshSignal,
  onRefresh,
  onOpenActivity,
}: NoticeProps) {
  useI18n();
  const headingId = useId();
  const runtime = useRuntimeContext();
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const locality = resolveConnectionLocality(runtime);
  const isRemoteOrConfined = locality !== "local";
  const showDistinctDetail = hasDistinctDisconnectDetail(disconnectReason);
  const isRecovery = status === "daemon non prêt" && mode === "read_only_recovery";
  const recovery = useIpcRead(
    transport,
    "InspectRecovery",
    isRecovery && !workspaceScoped ? recoveryRequest : null,
    decodeRecovery,
    refreshSignal,
  );
  const [lastRecoveryCheckedAt, setLastRecoveryCheckedAt] = useState<string | null>(null);
  const recoveryReadyData = recovery.state === "ready" ? recovery.data : null;
  useEffect(() => {
    if (isRecovery && recoveryReadyData !== null) {
      setLastRecoveryCheckedAt(new Date().toISOString());
    }
  }, [isRecovery, recoveryReadyData]);

  if (status === "connected") {
    return null;
  }

  return (
    <section
      className="mission-header-card home-connection-notice"
      aria-labelledby={headingId}
      data-testid="connected-home-summary"
    >
      {isRecovery ? (
        <RecoveryNotice
          headingId={headingId}
          isRemoteOrConfined={isRemoteOrConfined}
          readingState={workspaceScoped ? "ready" : recovery.state}
          errorMessage={
            !workspaceScoped && recovery.state === "error"
              ? (recovery.message ?? "Impossible de relire l’état de reprise auprès du service.")
              : null
          }
          lastUpdatedAt={lastRecoveryCheckedAt}
          data={
            workspaceScoped
              ? null
              : recovery.state === "ready"
                ? recovery.data
                : (recovery.previousData ?? null)
          }
          onOpenActivity={onOpenActivity}
          onRefresh={onRefresh}
        />
      ) : status === "disconnected" ? (
        <div className="space-stack">
          <div role="alert" data-testid="home-connection-notice-alert-item-l180">
            <h2 id={headingId} className="mission-title">
              {t("ui.components.HomeConnectionNotice.service_unleash_deconnecte_fc803c")}{" "}
            </h2>
            <p className="mission-objective">
              {describeDisconnectHint(disconnectReason, locality)}
            </p>
          </div>
          <div className="home-connection-guide">
            <p>
              {locality === "confined"
                ? t("ui.components.HomeConnectionNotice.votre_espace_confine_ai_guar_1604b3")
                : locality === "remote"
                  ? t("ui.components.HomeConnectionNotice.le_service_distant_unleash_e_472853")
                  : locality === "web_unknown"
                    ? t("ui.components.HomeConnectionNotice.le_service_unleash_est_momen_cbfbf7")
                    : t("ui.components.HomeConnectionNotice.demarrez_le_service_local_un_9ff90b")}
            </p>
            {showDistinctDetail && disconnectReason ? (
              <TechnicalDetails
                title={t("ui.components.HomeConnectionNotice.cause_detaillee_1d0a96")}
                entries={[{ label: "Détail technique", value: disconnectReason }]}
              />
            ) : (
              <p className="space-muted" data-testid="disconnect-no-extra-detail">
                {t("ui.components.HomeConnectionNotice.aucun_detail_technique_suppl_c57cf4")}{" "}
              </p>
            )}
          </div>
          <div className="space-actions">
            <Button
              className="control-button control-button-primary"
              onPress={onRefresh}
              data-testid="home-connection-notice-btn-retry"
            >
              {t("auth.probe.retry")}{" "}
            </Button>
          </div>
        </div>
      ) : (
        <div role="status" data-testid="home-connection-notice-alert-technical-details">
          <h2 id={headingId} className="mission-title">
            {status === "connecting"
              ? t("ui.components.HomeConnectionNotice.connexion_au_service_unleash_e9ba43")
              : t("ui.components.HomeConnectionNotice.service_en_transition_d555b2")}
          </h2>
          <p className="mission-objective">
            {status === "connecting"
              ? t("ui.components.HomeConnectionNotice.connexion_a_votre_espace_de__3b5589")
              : t("ui.components.HomeConnectionNotice.les_donnees_seront_chargees__f57797")}
          </p>
          {status === "daemon non prêt" && mode ? (
            <TechnicalDetails
              title={t("topbar.technicalDetails")}
              entries={[{ label: "Mode du service", value: formatEnumLabel(mode), mono: false }]}
            />
          ) : null}
        </div>
      )}
    </section>
  );
}

function RecoveryNotice({
  headingId,
  isRemoteOrConfined,
  readingState,
  errorMessage,
  lastUpdatedAt,
  data,
  onOpenActivity,
  onRefresh,
}: Pick<NoticeProps, "onOpenActivity" | "onRefresh"> & {
  headingId: string;
  isRemoteOrConfined: boolean;
  readingState: "loading" | "error" | "ready";
  errorMessage: string | null;
  lastUpdatedAt: string | null;
  data: ReturnType<typeof decodeRecovery> | null;
}) {
  useI18n();
  const handedOver = data?.state === "handed_over";
  const isStale = readingState === "error" && data !== null;
  const restorePath = data?.manifestCommandId ? `data/restored/${data.manifestCommandId}/` : null;

  const recoveryEntries: TechnicalDetailEntry[] = data
    ? [
        {
          label: t("ui.components.HomeConnectionNotice.mode_a7b93d"),
          value: formatEnumLabel("read_only_recovery"),
          mono: false,
        },
        ...(data.state
          ? [
              {
                label: t("ui.components.HomeConnectionNotice.etat_d3b28a"),
                value: formatEnumLabel(data.state),
                mono: false,
              },
            ]
          : []),
        ...(data.reason ? [{ label: "Motif", value: data.reason, mono: false }] : []),
        ...(data.restoreId
          ? [
              {
                label: t("ui.components.HomeConnectionNotice.identifiant_de_restauration_bfa836"),
                value: data.restoreId,
                copyable: true,
              },
            ]
          : []),
        ...(data.backupId
          ? [
              {
                label: t("ui.components.HomeConnectionNotice.identifiant_de_sauvegarde_8e9383"),
                value: data.backupId,
                copyable: true,
              },
            ]
          : []),
        ...(data.targetAuthorityGeneration
          ? [
              {
                label: t("ui.components.HomeConnectionNotice.generation_cible_e00b7c"),
                value: data.targetAuthorityGeneration,
                copyable: true,
              },
            ]
          : []),
      ]
    : [];

  return (
    <div data-testid="read-only-recovery-card">
      <div role="status" data-testid="home-connection-notice-alert-verification-de-l-etat-de-re">
        <h2 id={headingId} className="mission-title">
          {t("ui.components.HomeConnectionNotice.reprise_en_lecture_seule_24c156")}{" "}
        </h2>
        {readingState === "loading" && !data ? (
          <p className="mission-objective">
            {t("ui.components.HomeConnectionNotice.verification_de_l_etat_de_re_12972b")}
          </p>
        ) : handedOver ? (
          <p className="mission-objective">
            {isStale
              ? t("ui.components.HomeConnectionNotice.dernier_etat_connu_perime_no_05d2e2")
              : ""}
            {t("ui.components.HomeConnectionNotice.la_restauration_est_prete_9e31ba")}{" "}
            {restorePath ? (
              <>
                {" "}
                dans <code>{restorePath}</code>
              </>
            ) : null}
            .{" "}
            {isRemoteOrConfined
              ? t("ui.components.HomeConnectionNotice.pour_poursuivre_redemarrez_v_99eb1c")
              : t("ui.components.HomeConnectionNotice.pour_poursuivre_arretez_ce_s_01cf16")}
          </p>
        ) : data?.state === "blocked" ? (
          <p className="mission-objective">
            {isStale
              ? t("ui.components.HomeConnectionNotice.dernier_etat_connu_perime_no_05d2e2")
              : ""}
            {t("ui.components.HomeConnectionNotice.la_restauration_est_bloquee_942102")}{" "}
            {data.blockedReason ??
              t("ui.components.HomeConnectionNotice.verifiez_les_executeurs_et_l_3f0bca")}
          </p>
        ) : (
          <p className="mission-objective">
            {t("ui.components.HomeConnectionNotice.les_sauvegardes_et_leur_mani_582fc0")}{" "}
          </p>
        )}
        {readingState === "loading" && data ? (
          <p className="space-muted">
            {t("ui.components.HomeConnectionNotice.actualisation_de_l_etat_de_r_03b08c")}
          </p>
        ) : null}
        {lastUpdatedAt ? (
          <p className="space-muted" data-testid="recovery-last-checked">
            {t("ui.components.HomeConnectionNotice.dernier_etat_confirme_dd7f2b")}{" "}
            <HumanTime value={lastUpdatedAt} />
          </p>
        ) : null}
        {data && data.frozenScopesCount > 0 ? (
          <p
            className="badge badge-attention"
            data-testid="home-connection-notice-badge-perimetres-geles"
          >
            {t("ui.components.HomeConnectionNotice.perimetres_geles_3ee340")}{" "}
            {data.frozenScopesCount}
          </p>
        ) : null}
      </div>
      {readingState === "error" ? (
        <div className="space-error-box space-mt-2" role="alert" data-testid="recovery-read-error">
          <span>
            {t("ui.components.HomeConnectionNotice.impossible_d_actualiser_l_et_5af69b")}
            {errorMessage ?? "erreur de lecture"}).
            {data
              ? t("ui.components.HomeConnectionNotice.les_informations_affichees_c_8647fb")
              : t("ui.components.HomeConnectionNotice.cliquez_sur_actualiser_l_eta_94af07")}
          </span>
        </div>
      ) : null}
      <div className="space-actions">
        <Button
          className="control-button"
          onPress={onOpenActivity}
          data-testid="home-connection-notice-btn-ouvrir-activite-et-sauvegard"
        >
          {t("ui.components.HomeConnectionNotice.ouvrir_activite_et_sauvegard_d8d879")}{" "}
        </Button>
        <Button
          className="control-button"
          onPress={onRefresh}
          data-testid="home-connection-notice-btn-actualiser-l-etat"
        >
          {t("ui.components.HomeConnectionNotice.actualiser_l_etat_28244a")}{" "}
        </Button>
      </div>
      {recoveryEntries.length > 0 ? (
        <TechnicalDetails
          className="space-mt-2"
          title={t("topbar.technicalDetails")}
          entries={recoveryEntries}
        />
      ) : null}
    </div>
  );
}
