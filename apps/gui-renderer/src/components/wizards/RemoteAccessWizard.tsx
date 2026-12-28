// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState } from "react";
import { Check, Copy, Globe, Laptop, Lock, ShieldCheck, Wifi } from "lucide-react";
import { isEnterprisePolicyLocked, isK8sManagedWorkspace } from "../../ipc/enterpriseCatalog";
import { useRuntimeContext } from "../../ipc/runtimeContext";
import { useToast } from "../ui/ToastProvider";
import { resolveHumanActor } from "../ui/humanIdentity";
import type { WebAuthStatus, WebAuthMode } from "../../ipc/webBridge";
import "../providerProfilesV2.css";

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
      const message =
        "Accès au presse-papiers refusé par le navigateur. La commande a été sélectionnée pour une copie manuelle (Ctrl+C / Cmd+C).";
      setCopyFeedback({ kind: "denied", message });
      notify({
        title: "Copie refusée",
        description: message,
        tone: "attention",
      });
    };
    const handleUnavailable = () => {
      if (!mountedRef.current) return;
      selectCommandText();
      const message = !isSecure
        ? "Le presse-papiers automatique est restreint hors contexte sécurisé (HTTPS ou localhost). La commande a été sélectionnée pour une copie manuelle."
        : "Votre navigateur n’expose pas la fonction de copie automatique. La commande a été sélectionnée pour une copie manuelle (Ctrl+C / Cmd+C).";
      setCopyFeedback({ kind: "unavailable", message });
      notify({
        title: "Copie automatique indisponible",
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
        notify({ title: "Commande copiée", tone: "success", durationMs: 2200 });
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
      aria-label="Accès Web distant et appairage"
      data-testid="remote-access-wizard"
    >
      <div className="panel-header">
        <div>
          <h3 className="panel-title">Accès distant &amp; Appairage</h3>
          <p className="space-subtitle">
            {isWeb
              ? isHttps
                ? "Vous utilisez actuellement Unleash via son interface Web chiffrée (HTTPS)."
                : "Vous utilisez actuellement Unleash via son interface Web (connexion HTTP non chiffrée)."
              : "Configurez un accès Web chiffré ou appairez un poste distant en deux étapes."}
          </p>
        </div>
        <span className="badge badge-success">
          {isWeb
            ? session?.remote_mode
              ? "Mode Web distant"
              : "Mode Web local"
            : "Application bureau"}
        </span>
      </div>

      {!isConfinedK8s ? (
        <nav className="ui-wizard-steps" aria-label="Étapes de l’assistant d’accès distant">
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
          >
            {activeStep === 1 ? <Check size={13} strokeWidth={2.4} aria-hidden="true" /> : null}
            <span>1</span>
            État de la connexion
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
          >
            {activeStep === 2 ? <Check size={13} strokeWidth={2.4} aria-hidden="true" /> : null}
            <span>2</span>
            Guide d’appairage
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
              <strong>Mode d’exécution actif</strong>
            </div>
            <p className="space-subtitle">
              {isConfinedK8s
                ? "Espace isolé et sécurisé par AI-Guard : l’authentification, les clés et le réseau sont entièrement gouvernés côté plateforme."
                : isWeb
                  ? "Interface Web servie par la passerelle dédiée, sans exposer le service sur le réseau."
                  : "Application bureau connectée directement au service de votre session."}
            </p>
            <dl className="ui-struct-kv-grid">
              <div className="ui-struct-kv-item">
                <dt>Authentification</dt>
                <dd>
                  {session
                    ? authModeHumanLabel(session.auth_mode, isRemote)
                    : "Session locale du poste"}
                </dd>
              </div>
              {actor ? (
                <div className="ui-struct-kv-item">
                  <dt>Opérateur connecté</dt>
                  <dd>{actor.displayName}</dd>
                </div>
              ) : null}
              <div className="ui-struct-kv-item">
                <dt>Protocole de transport</dt>
                <dd>
                  {isWeb
                    ? isHttps
                      ? "HTTPS chiffré"
                      : isRemote
                        ? "HTTP non chiffré (accès distant)"
                        : "HTTP non chiffré (boucle locale)"
                    : "Canal local bureau"}
                </dd>
              </div>
              <div className="ui-struct-kv-item">
                <dt>Contexte navigateur</dt>
                <dd>
                  {isSecure
                    ? "Contexte sécurisé actif"
                    : "Contexte non sécurisé (HTTP hors boucle locale)"}
                </dd>
              </div>
              <div className="ui-struct-kv-item">
                <dt>Presse-papiers</dt>
                <dd>
                  {!isSecure
                    ? "Restreint hors contexte sécurisé (sélection manuelle requise)"
                    : hasClipboardWrite
                      ? "Fonction de copie détectée (sous réserve d’autorisation navigateur)"
                      : "Fonction de copie absente dans ce navigateur (sélection manuelle requise)"}
                </dd>
              </div>
              <div className="ui-struct-kv-item">
                <dt>Flux temps réel</dt>
                <dd>{runtime.sseConnected ? "Synchronisé" : "En attente de reconnexion"}</dd>
              </div>
            </dl>
          </article>

          <article className="space-subcard">
            <div className="ui-remote-card-head">
              <ShieldCheck size={17} strokeWidth={1.85} aria-hidden="true" />
              <strong>Garanties de sécurité actives</strong>
            </div>
            <ul className="ui-remote-checklist">
              <li>
                <Lock size={14} strokeWidth={2} aria-hidden="true" />
                <span>
                  Clés API et secrets conservés uniquement côté hôte — jamais stockés dans le
                  navigateur.
                </span>
              </li>
              <li>
                <Wifi size={14} strokeWidth={2} aria-hidden="true" />
                <span>
                  Protection anti-falsification et politique de sécurité de contenu strictes
                  appliquées par défaut.
                </span>
              </li>
            </ul>
          </article>
        </div>
      ) : (
        <div className="space-subcard space-stack">
          <strong>
            {isWeb
              ? "Appairer un poste ou un exécuteur complémentaire"
              : "Activer l’accès Web distant en toute sécurité"}
          </strong>
          <p className="space-subtitle">
            {isWeb
              ? "L’intention d’appairage est d’abord émise depuis Hector. Sur la machine hôte, fournissez cette intention via l’entrée standard (--hector-intent-stdin) ou un fichier protégé (--hector-intent-file), jamais en argument direct :"
              : "Lancez le serveur Web opt-in derrière un proxy HTTPS ou sur votre poste local :"}
          </p>
          <div className="ui-remote-cmd-box">
            <code ref={cmdCodeRef} className="mono">
              {recommendedCli}
            </code>
            <button
              type="button"
              className="control-button"
              onClick={copyCommand}
              aria-label="Copier la commande d’appairage"
            >
              {copiedCmd ? (
                <Check size={14} strokeWidth={2} aria-hidden="true" />
              ) : (
                <Copy size={14} strokeWidth={1.85} aria-hidden="true" />
              )}
              <span>{copiedCmd ? "Copié" : "Copier"}</span>
            </button>
            {!hasClipboardWrite || copyFeedback !== null ? (
              <button
                type="button"
                className="control-button"
                onClick={selectCommandText}
                data-testid="remote-select-command"
              >
                Sélectionner manuellement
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
              Aide détaillée des options sur l’hôte :{" "}
              <code className="mono">unleash worker pair --help</code>.
            </p>
          ) : null}
          <p className="space-muted">
            Aucun mot de passe ni jeton n’est affiché dans cette interface. Les réglages réseau et
            certificats restent gérés côté hôte.
          </p>
        </div>
      )}
    </section>
  );
}
