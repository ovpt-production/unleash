// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState } from "react";
import { Check, Copy, Globe, Laptop, Lock, ShieldCheck, Wifi } from "lucide-react";
import { isEnterprisePolicyLocked, isK8sManagedWorkspace } from "../../ipc/enterpriseCatalog";
import { useRuntimeContext } from "../../ipc/runtimeContext";
import { useToast } from "../ui/ToastProvider";
import { resolveHumanActor } from "../ui/humanIdentity";
import type { WebAuthStatus, WebAuthMode } from "../../ipc/webBridge";
import "../providerProfilesV2.css";
import { t, useI18n } from "../../i18n";

function authModeHumanLabel(mode: WebAuthMode, remoteMode: boolean): string {
  switch (mode) {
    case "oidc":
      return "Connexion unique d’entreprise (SSO)";
    case "password":
      return "Mot de passe dédié";
    case "one_time_code":
      return "Code temporaire à usage unique";
    case "trusted_proxy":
      return "Authentification par passerelle frontale";
    case "persistent_confined_ui":
      return "Espace persistant confiné par AI-Guard";
    case "none":
      return remoteMode
        ? "Sans authentification applicative (accès distant opt-in)"
        : "Sans authentification applicative (accès local)";
  }
}

export function RemoteAccessWizard() {
  useI18n();
  const runtime = useRuntimeContext();
  const { notify } = useToast();
  const [step, setStep] = useState<1 | 2>(1);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<{
    readonly kind: "unavailable" | "denied";
    readonly message: string;
  } | null>(null);
  const cmdCodeRef = useRef<HTMLElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const session: WebAuthStatus | null = runtime.remoteSession;
  const isConfinedK8s =
    isEnterprisePolicyLocked(session) ||
    isK8sManagedWorkspace(session) ||
    runtime.persistentWorkspace !== null;
  const actor = session ? resolveHumanActor(session) : null;
  const isWeb = runtime.runtimeMode === "web";
  const isRemote = session?.remote_mode === true;
  const protocol = typeof window === "undefined" ? "https:" : window.location.protocol;
  const isHttps = protocol === "https:";
  const isSecure = typeof window === "undefined" ? true : window.isSecureContext;
  const clipboardApi: Clipboard | undefined =
    typeof navigator !== "undefined" ? navigator.clipboard : undefined;
  const hasClipboardWrite = typeof clipboardApi?.writeText === "function";

  const recommendedCli = isWeb
    ? "unleash worker pair --hector-intent-stdin --endpoint https://<hote-hector> --state-dir <repertoire-etat>"
    : "unleash web serve --listen 127.0.0.1:8443 --auth-mode one_time_code";
  const activeStep: 1 | 2 = isConfinedK8s ? 1 : step;

  function selectCommandText() {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const node = cmdCodeRef.current;
    if (!node) return;
    try {
      const range = document.createRange();
      range.selectNodeContents(node);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    } catch {
      // Ignore environments without DOM Selection API.
    }
  }

  function copyCommand() {
    setCopyFeedback(null);
    const handleDenied = () => {
      if (!mountedRef.current) return;
      selectCommandText();
      const message = t(
        "ui.components.wizards.RemoteAccessWizard.acces_au_presse_papiers_refu_86cdc9",
      );
      setCopyFeedback({ kind: "denied", message });
      notify({
        title: t("ui.components.ui.CopyIdButton.copie_refusee_c000d4"),
        description: message,
        tone: "attention",
      });
    };
    const handleUnavailable = () => {
      if (!mountedRef.current) return;
      selectCommandText();
      const message = !isSecure
        ? t("ui.components.wizards.RemoteAccessWizard.le_presse_papiers_automatiqu_8a3698")
        : t("ui.components.wizards.RemoteAccessWizard.votre_navigateur_n_expose_pa_f62962");
      setCopyFeedback({ kind: "unavailable", message });
      notify({
        title: t("ui.components.wizards.RemoteAccessWizard.copie_automatique_indisponib_91106f"),
        description: message,
        tone: "attention",
      });
    };
    try {
      const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
      if (typeof clipboard?.writeText !== "function") {
        handleUnavailable();
        return;
      }
      void clipboard.writeText(recommendedCli).then(() => {
        if (!mountedRef.current) return;
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        setCopiedCmd(true);
        notify({
          title: t("ui.components.wizards.RemoteAccessWizard.commande_copiee_7c4ce5"),
          tone: "success",
          durationMs: 2200,
        });
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          if (mountedRef.current) {
            setCopiedCmd(false);
          }
        }, 1600);
      }, handleDenied);
    } catch {
      handleDenied();
    }
  }

  return (
    <section
      className="panel-card space-panel space-stack"
      aria-label={t("ui.components.wizards.RemoteAccessWizard.acces_web_distant_et_appaira_00e424")}
      data-testid="remote-access-wizard"
    >
      <div className="panel-header">
        <div>
          <h3 className="panel-title">
            {t("ui.components.wizards.RemoteAccessWizard.acces_distant_appairage_2fb0b3")}
          </h3>
          <p className="space-subtitle">
            {isWeb
              ? isHttps
                ? t("ui.components.wizards.RemoteAccessWizard.vous_utilisez_actuellement_u_a9a7f9")
                : t("ui.components.wizards.RemoteAccessWizard.vous_utilisez_actuellement_u_bc9b6d")
              : t("ui.components.wizards.RemoteAccessWizard.configurez_un_acces_web_chif_da481e")}
          </p>
        </div>
        <span
          className="badge badge-success"
          data-testid="remote-access-wizard-badge-mode-web-distant"
        >
          {isWeb
            ? session?.remote_mode
              ? t("ui.components.wizards.RemoteAccessWizard.mode_web_distant_e19b31")
              : t("ui.components.wizards.RemoteAccessWizard.mode_web_local_e37e37")
            : "Application bureau"}
        </span>
      </div>

      {!isConfinedK8s ? (
        <nav
          className="ui-wizard-steps"
          aria-label={t(
            "ui.components.wizards.RemoteAccessWizard.etapes_de_l_assistant_d_acce_7d7b27",
          )}
          data-testid="remote-access-wizard-nav-etapes-de-l-assistant-d-acce"
        >
          <button
            type="button"
            className={
              activeStep === 1
                ? "ui-wizard-step-tab ui-wizard-step-tab-active"
                : "ui-wizard-step-tab"
            }
            aria-current={activeStep === 1 ? "step" : undefined}
            onClick={() => {
              setStep(1);
            }}
            data-testid="remote-access-wizard-btn-etat-de-la-connexion"
          >
            {activeStep === 1 ? <Check size={13} strokeWidth={2.4} aria-hidden="true" /> : null}
            <span>1</span>
            {t("ui.components.wizards.RemoteAccessWizard.etat_de_la_connexion_5fc989")}{" "}
          </button>
          <button
            type="button"
            className={
              activeStep === 2
                ? "ui-wizard-step-tab ui-wizard-step-tab-active"
                : "ui-wizard-step-tab"
            }
            aria-current={activeStep === 2 ? "step" : undefined}
            onClick={() => {
              setStep(2);
            }}
            data-testid="remote-access-wizard-btn-guide-d-appairage"
          >
            {activeStep === 2 ? <Check size={13} strokeWidth={2.4} aria-hidden="true" /> : null}
            <span>2</span>
            {t("ui.components.wizards.RemoteAccessWizard.guide_d_appairage_fbeb67")}{" "}
          </button>
        </nav>
      ) : null}

      {activeStep === 1 ? (
        <div className="ui-remote-cards">
          <article className="space-subcard">
            <div className="ui-remote-card-head">
              {isWeb ? (
                <Globe size={17} strokeWidth={1.85} aria-hidden="true" />
              ) : (
                <Laptop size={17} strokeWidth={1.85} aria-hidden="true" />
              )}
              <strong>
                {t("ui.components.wizards.RemoteAccessWizard.mode_d_execution_actif_22cfd6")}
              </strong>
            </div>
            <p className="space-subtitle">
              {isConfinedK8s
                ? t("ui.components.wizards.RemoteAccessWizard.espace_isole_et_securise_par_d7802a")
                : isWeb
                  ? t(
                      "ui.components.wizards.RemoteAccessWizard.interface_web_servie_par_la__744714",
                    )
                  : t(
                      "ui.components.wizards.RemoteAccessWizard.application_bureau_connectee_01a10a",
                    )}
            </p>
            <dl className="ui-struct-kv-grid">
              <div className="ui-struct-kv-item">
                <dt>Authentification</dt>
                <dd>
                  {session
                    ? authModeHumanLabel(session.auth_mode, isRemote)
                    : t("ui.components.wizards.RemoteAccessWizard.session_locale_du_poste_3db576")}
                </dd>
              </div>
              {actor ? (
                <div className="ui-struct-kv-item">
                  <dt>{t("ui.components.wizards.RemoteAccessWizard.operateur_connecte_bfd96f")}</dt>
                  <dd>{actor.displayName}</dd>
                </div>
              ) : null}
              <div className="ui-struct-kv-item">
                <dt>
                  {t("ui.components.wizards.RemoteAccessWizard.protocole_de_transport_6d3633")}
                </dt>
                <dd>
                  {isWeb
                    ? isHttps
                      ? t("ui.components.wizards.RemoteAccessWizard.https_chiffre_300855")
                      : isRemote
                        ? t(
                            "ui.components.wizards.RemoteAccessWizard.http_non_chiffre_acces_dista_c6ff2a",
                          )
                        : t(
                            "ui.components.wizards.RemoteAccessWizard.http_non_chiffre_boucle_loca_e29a92",
                          )
                    : "Canal local bureau"}
                </dd>
              </div>
              <div className="ui-struct-kv-item">
                <dt>{t("ui.components.wizards.RemoteAccessWizard.contexte_navigateur_36de35")}</dt>
                <dd>
                  {isSecure
                    ? t("ui.components.wizards.RemoteAccessWizard.contexte_securise_actif_8d8a29")
                    : t(
                        "ui.components.wizards.RemoteAccessWizard.contexte_non_securise_http_h_9a1947",
                      )}
                </dd>
              </div>
              <div className="ui-struct-kv-item">
                <dt>Presse-papiers</dt>
                <dd>
                  {!isSecure
                    ? t(
                        "ui.components.wizards.RemoteAccessWizard.restreint_hors_contexte_secu_31970a",
                      )
                    : hasClipboardWrite
                      ? t(
                          "ui.components.wizards.RemoteAccessWizard.fonction_de_copie_detectee_s_513262",
                        )
                      : t(
                          "ui.components.wizards.RemoteAccessWizard.fonction_de_copie_absente_da_514d29",
                        )}
                </dd>
              </div>
              <div className="ui-struct-kv-item">
                <dt>{t("ui.components.wizards.RemoteAccessWizard.flux_temps_reel_5e20cb")}</dt>
                <dd>
                  {runtime.sseConnected
                    ? t("ui.components.wizards.RemoteAccessWizard.synchronise_ee1930")
                    : "En attente de reconnexion"}
                </dd>
              </div>
            </dl>
          </article>

          <article className="space-subcard">
            <div className="ui-remote-card-head">
              <ShieldCheck size={17} strokeWidth={1.85} aria-hidden="true" />
              <strong>
                {t("ui.components.wizards.RemoteAccessWizard.garanties_de_securite_active_5d07eb")}
              </strong>
            </div>
            <ul className="ui-remote-checklist">
              <li>
                <Lock size={14} strokeWidth={2} aria-hidden="true" />
                <span>
                  {t(
                    "ui.components.wizards.RemoteAccessWizard.cles_api_et_secrets_conserve_75f3ca",
                  )}{" "}
                </span>
              </li>
              <li>
                <Wifi size={14} strokeWidth={2} aria-hidden="true" />
                <span>
                  {t(
                    "ui.components.wizards.RemoteAccessWizard.protection_anti_falsificatio_a8d6d0",
                  )}{" "}
                </span>
              </li>
            </ul>
          </article>
        </div>
      ) : (
        <div className="space-subcard space-stack">
          <strong>
            {isWeb
              ? t("ui.components.wizards.RemoteAccessWizard.appairer_un_poste_ou_un_exec_934dfd")
              : t("ui.components.wizards.RemoteAccessWizard.activer_l_acces_web_distant__71da26")}
          </strong>
          <p className="space-subtitle">
            {isWeb
              ? t("ui.components.wizards.RemoteAccessWizard.l_intention_d_appairage_est__95f7a0")
              : t("ui.components.wizards.RemoteAccessWizard.lancez_le_serveur_web_opt_in_35ffd3")}
          </p>
          <div className="ui-remote-cmd-box">
            <code ref={cmdCodeRef} className="mono">
              {recommendedCli}
            </code>
            <button
              type="button"
              className="control-button"
              onClick={copyCommand}
              aria-label={t(
                "ui.components.wizards.RemoteAccessWizard.copier_la_commande_d_appaira_e96224",
              )}
              data-testid="remote-access-wizard-btn-copier-la-commande-d-appaira"
            >
              {copiedCmd ? (
                <Check size={14} strokeWidth={2} aria-hidden="true" />
              ) : (
                <Copy size={14} strokeWidth={1.85} aria-hidden="true" />
              )}
              <span>
                {copiedCmd
                  ? t("ui.components.VersionBadge.copie_b3ae01")
                  : t("ui.components.wizards.RemoteAccessWizard.copier_cdd28e")}
              </span>
            </button>
            {!hasClipboardWrite || copyFeedback !== null ? (
              <button
                type="button"
                className="control-button"
                onClick={selectCommandText}
                data-testid="remote-select-command"
              >
                {t(
                  "ui.components.wizards.RemoteAccessWizard.selectionner_manuellement_6de881",
                )}{" "}
              </button>
            ) : null}
          </div>
          {copyFeedback ? (
            <p className="space-muted" role="alert" data-testid="remote-copy-feedback">
              {copyFeedback.message}
            </p>
          ) : null}
          {isWeb ? (
            <p className="space-muted">
              {t("ui.components.wizards.RemoteAccessWizard.aide_detaillee_des_options_s_a47dc1")}{" "}
              <code className="mono">
                {t("ui.components.wizards.RemoteAccessWizard.unleash_worker_pair_help_e98d81")}
              </code>
              .
            </p>
          ) : null}
          <p className="space-muted">
            {t("ui.components.wizards.RemoteAccessWizard.aucun_mot_de_passe_ni_jeton__82cba5")}{" "}
          </p>
        </div>
      )}
    </section>
  );
}
