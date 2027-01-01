// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { profileDetail } from "../ipc/providerProfileViews";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { CommandReceipt, GuiCommandInput, TransportAdapter } from "../ipc/types";
import { t, useI18n } from "../i18n";

type Submission =
  | { state: "editing"; error?: string }
  | { state: "pending" }
  | { state: "unconfirmed"; request: GuiCommandInput; receiptId: string | null }
  | { state: "retryable"; request: GuiCommandInput }
  | { state: "stale" }
  | { state: "saved"; reference: string };

export function isEndpointWithoutCredentials(value: string) {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === "" &&
      !/^https?:\/\/[^/]*@/iu.test(value) &&
      !/[?#]/u.test(value)
    );
  } catch {
    return false;
  }
}

// Création de profil commune à tous les presets ADR-28, y compris xAI (`xai`, Chat Completions).
export const DEFAULT_PROVIDER_LIMITS = {
  max_inflight: 1,
  connect_timeout_ms: 2000,
  queue_timeout_ms: 1000,
  load_timeout_ms: 180000,
  first_token_timeout_ms: 60000,
  generation_timeout_ms: 300000,
};

export function useProfileCreation(transport: TransportAdapter, onSaved: () => void) {
  const [submission, setSubmission] = useState<Submission>({ state: "editing" });
  const mounted = useRef(false);
  const inFlight = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function readVersion(request: GuiCommandInput, receiptId: string | null) {
    let reference: string | null = null;
    try {
      const { result } = await transport.executeQuery("GetProviderProfile", {
        project_id: request.project_id,
        payload: { profile_id: request.aggregate_id, profile_version: 1 },
      });
      const detail = profileDetail(result);
      if (
        detail.id === request.aggregate_id &&
        detail.version === 1 &&
        (receiptId === null || detail.configurationReceiptId === receiptId)
      ) {
        reference = detail.reference;
      }
    } catch {
      // The exact version remains unknown until the authority can be read.
    }
    if (!mounted.current) return;
    if (reference === null) {
      setSubmission({ state: "unconfirmed", request, receiptId });
    } else {
      setSubmission({ state: "saved", reference });
      onSaved();
    }
  }

  async function send(request: GuiCommandInput) {
    let receipt: CommandReceipt;
    try {
      receipt = await transport.submitCommand("SetProviderProfile", request);
    } catch (error) {
      if (!mounted.current) return;
      const failure = typeof error === "object" && error !== null ? error : {};
      const reason = "reason_code" in failure ? failure.reason_code : null;
      const code = "code" in failure ? failure.code : null;
      const retryClass = "retry_class" in failure ? failure.retry_class : null;
      if (code === "StaleFence" || reason === "STALE_AUTHORITY_GENERATION") {
        setSubmission({ state: "stale" });
      } else if (retryClass === "after_backoff") {
        setSubmission({ state: "retryable", request });
      } else if (
        retryClass === "never" &&
        (code === "InvalidArgument" || code === "ScopeDenied" || code === "CapabilityDenied")
      ) {
        const errorMessage =
          code === "InvalidArgument"
            ? t("ui.components.profileCreation.parametres_refuses_verifiez__6657b2")
            : code === "ScopeDenied"
              ? t("ui.components.profileCreation.acces_refuse_pour_cette_port_357328")
              : t("ui.components.profileCreation.action_non_autorisee_pour_vo_3df686");
        setSubmission({ state: "editing", error: errorMessage });
      } else {
        await readVersion(request, null);
      }
      return;
    }
    if (!mounted.current) return;
    const matches =
      receipt.command_id === request.command_id && receipt.aggregate_id === request.aggregate_id;
    if (matches && (receipt.state === "blocked" || receipt.state === "rejected")) {
      setSubmission({
        state: "editing",
        error:
          receipt.state === "blocked"
            ? t("ui.components.profileCreation.enregistrement_bloque_par_la_4886ae")
            : t("ui.components.profileCreation.enregistrement_rejete_par_le_f040ac"),
      });
      return;
    }
    const accepted =
      matches &&
      receipt.new_revision === 1 &&
      (receipt.state === "accepted" || receipt.state === "completed");
    await readVersion(request, accepted ? receipt.receipt_id : null);
  }

  function perform(action: () => Promise<void>) {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setSubmission({ state: "pending" });
    void action().finally(() => {
      inFlight.current = false;
    });
  }

  return { submission, setSubmission, perform, send, readVersion };
}

export function ProfileCreationFeedback({
  creation,
  submitLabel = t("ui.components.CloudProviderProfileForm.enregistrer_le_profil_f563d0"),
  disabled = false,
}: {
  creation: ReturnType<typeof useProfileCreation>;
  submitLabel?: string;
  disabled?: boolean;
}) {
  useI18n();
  const runtime = useRuntimeContext();
  const isRemoteOrWeb =
    runtime.runtimeMode === "web" || runtime.remoteSession?.remote_mode === true;
  const { submission, perform, send, readVersion } = creation;
  const feedback = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const node = feedback.current;
    if (!node) return;
    if (submission.state === "editing" && typeof document !== "undefined") {
      const active = document.activeElement;
      const parentForm = node.closest("form");
      const isFormFieldFocused =
        active !== null &&
        parentForm !== null &&
        parentForm.contains(active) &&
        (active instanceof HTMLInputElement ||
          active instanceof HTMLSelectElement ||
          active instanceof HTMLTextAreaElement);
      if (isFormFieldFocused) {
        return;
      }
    }
    node.focus();
  }, [submission]);

  return (
    <>
      {submission.state === "editing" || submission.state === "pending" ? (
        <div className="provider-create-actions">
          <Button
            className="control-button control-button-primary"
            type="submit"
            isPending={submission.state === "pending"}
            isDisabled={disabled}
            data-testid="profile-creation-btn-item-l184"
          >
            {submitLabel}
          </Button>
          {submission.state === "editing" && submission.error ? (
            <p
              ref={feedback}
              role="alert"
              tabIndex={-1}
              data-testid="profile-creation-alert-item-l193"
            >
              {submission.error}
            </p>
          ) : null}
          {submission.state === "pending" ? (
            <p role="status" data-testid="profile-creation-alert-enregistrement-en-cours">
              {t("ui.components.profileCreation.enregistrement_en_cours_6695f7")}
            </p>
          ) : null}
        </div>
      ) : null}
      {submission.state === "saved" ? (
        <div>
          <p
            ref={feedback}
            role="status"
            tabIndex={-1}
            data-testid="profile-creation-alert-profil-enregistre"
          >
            {t("ui.components.profileCreation.profil_enregistre_b915d6")}{" "}
          </p>
          <details className="local-disclosure">
            <summary data-testid="profile-creation-disclosure-reference-du-profil">
              {t("ui.components.profileCreation.reference_du_profil_3890fd")}
            </summary>
            <p className="mono">{submission.reference}</p>
          </details>
        </div>
      ) : null}
      {submission.state === "stale" ? (
        <div className="provider-create-actions">
          <p
            ref={feedback}
            role="alert"
            tabIndex={-1}
            data-testid="profile-creation-alert-le-service-unleash-hote-a-re"
          >
            {isRemoteOrWeb
              ? t("ui.components.profileCreation.le_service_unleash_hote_a_re_84dc8b")
              : t("ui.components.profileCreation.le_service_local_unleash_a_r_5b1810")}
          </p>
          <Button
            className="control-button"
            onPress={() => {
              creation.setSubmission({ state: "editing" });
            }}
            data-testid="profile-creation-btn-reprendre-la-saisie"
          >
            {t("ui.components.profileCreation.reprendre_la_saisie_2649f7")}{" "}
          </Button>
        </div>
      ) : null}
      {submission.state === "unconfirmed" ? (
        <div className="provider-create-actions">
          <p
            ref={feedback}
            role="alert"
            tabIndex={-1}
            data-testid="profile-creation-alert-resultat-de-l-enregistrement"
          >
            {t("ui.components.profileCreation.resultat_de_l_enregistrement_e9ddc6")}{" "}
          </p>
          <Button
            className="control-button"
            onPress={() => {
              perform(() => readVersion(submission.request, submission.receiptId));
            }}
            data-testid="profile-creation-btn-relire-le-profil"
          >
            {t("ui.components.profileCreation.relire_le_profil_403429")}{" "}
          </Button>
        </div>
      ) : null}
      {submission.state === "retryable" ? (
        <div className="provider-create-actions">
          <p
            ref={feedback}
            role="alert"
            tabIndex={-1}
            data-testid="profile-creation-alert-enregistrement-temporairemen"
          >
            {t("ui.components.profileCreation.enregistrement_temporairemen_adcd73")}{" "}
          </p>
          <Button
            className="control-button"
            onPress={() => {
              perform(() => send(submission.request));
            }}
            data-testid="profile-creation-btn-reprendre-l-enregistrement"
          >
            {t("ui.components.profileCreation.reprendre_l_enregistrement_25e72c")}{" "}
          </Button>
        </div>
      ) : null}
    </>
  );
}
