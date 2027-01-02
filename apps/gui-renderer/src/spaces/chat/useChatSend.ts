// SPDX-License-Identifier: Apache-2.0

import { useCallback, useRef, useState } from "react";
import type { GuiCommandInput, TransportAdapter } from "../../ipc/types";
import { newUuid } from "../../ipc/uuid";
import { asOptionalRecord, extractErrorDetails, isOutcomeUnknownError } from "../shared";
import {
  messageCommit,
  type AssistantRequest,
  type ChatAttachment,
  type MessageCommit,
} from "./chatViews";
import { t } from "../../i18n";

export type ChatSendDraftBinding = {
  readonly draftKey: string;
  readonly body: string;
  readonly attachmentKeys: readonly string[];
};

type SendState =
  | { kind: "idle" }
  | { kind: "pending"; draftBinding?: ChatSendDraftBinding }
  | { kind: "committed"; data: MessageCommit }
  | { kind: "refused"; code: string; details: string; reason?: string | null }
  | {
      kind: "retryable";
      command: GuiCommandInput;
      details: string;
      draftBinding?: ChatSendDraftBinding;
    }
  | {
      kind: "unknown";
      command: GuiCommandInput;
      check: "unconfirmed" | "historical" | "expired" | "unavailable" | null;
      details: string;
      draftBinding?: ChatSendDraftBinding;
    };

function extractReceiptRefusalReason(receipt: unknown): string | null {
  const fields = asOptionalRecord(receipt);
  if (!fields) return null;
  const candidate =
    fields.blocked_reason ?? fields.reason_code ?? fields.reason ?? fields.rejection_reason;
  return typeof candidate === "string" && candidate.trim().length > 0 ? candidate.trim() : null;
}

export function useChatSend(
  transport: TransportAdapter,
  onCommit: (message: MessageCommit, draftBinding?: ChatSendDraftBinding) => void,
  onRefresh: () => void,
) {
  const [state, setState] = useState<SendState>({ kind: "idle" });
  const [checking, setChecking] = useState(false);
  const inFlight = useRef(false);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const locked = state.kind === "pending" || state.kind === "unknown" || state.kind === "retryable";
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const stateRef = useRef(state);
  stateRef.current = state;

  function accept(data: MessageCommit, draftBinding?: ChatSendDraftBinding) {
    setState({ kind: "committed", data });
    onCommitRef.current(data, draftBinding);
  }

  async function send(command: GuiCommandInput, draftBinding?: ChatSendDraftBinding) {
    if (inFlight.current) return;
    inFlight.current = true;
    setState(draftBinding ? { kind: "pending", draftBinding } : { kind: "pending" });
    try {
      const receipt = await transport.submitCommand("SendHumanMessage", command);
      const data = messageCommit(receipt, command);
      if (data !== null) {
        accept(data, draftBinding);
      } else if (
        receipt.command_id === command.command_id &&
        receipt.aggregate_id === command.aggregate_id &&
        (receipt.state === "blocked" || receipt.state === "rejected")
      ) {
        setState({
          kind: "refused",
          code: receipt.state,
          details: receipt.receipt_id,
          reason: extractReceiptRefusalReason(receipt),
        });
      } else {
        setState({
          kind: "unknown",
          command,
          check: null,
          details: t("ui.spaces.chat.useChatSend.le_recu_ne_confirme_pas_l_en_c12946"),
          ...(draftBinding ? { draftBinding } : {}),
        });
      }
    } catch (error) {
      const details = extractErrorDetails(error);
      if (isOutcomeUnknownError(details)) {
        setState({
          kind: "unknown",
          command,
          check: null,
          details: details.message,
          ...(draftBinding ? { draftBinding } : {}),
        });
      } else if (details.retryClass === "after_backoff") {
        setState({
          kind: "retryable",
          command,
          details: details.message,
          ...(draftBinding ? { draftBinding } : {}),
        });
      } else {
        setState({
          kind: "refused",
          code: details.code ?? "Refus du service",
          details: details.message,
        });
        if (details.code === "RevisionConflict") onRefreshRef.current();
      }
    } finally {
      inFlight.current = false;
    }
  }

  function submit({
    projectId,
    conversationId,
    revision,
    body,
    attachments,
    assistantRequest,
    draftBinding,
  }: {
    projectId: string | null;
    conversationId: string;
    revision: number;
    body: string;
    attachments: ChatAttachment[];
    assistantRequest?: AssistantRequest;
    draftBinding?: ChatSendDraftBinding;
  }) {
    if (locked) return;
    void send(
      {
        command_id: newUuid(),
        aggregate_id: conversationId,
        project_id: projectId,
        expected_revision: revision,
        payload: {
          body,
          audience: "project",
          ...(attachments.length ? { attachments } : {}),
          ...(assistantRequest ? { assistant_request: assistantRequest } : {}),
        },
      },
      draftBinding,
    );
  }

  async function verify() {
    if (state.kind !== "unknown" || inFlight.current) return;
    const { command, draftBinding } = state;
    inFlight.current = true;
    setChecking(true);
    try {
      const { result } = await transport.executeQuery("GetCommandReceipt", {
        project_id: command.project_id,
        payload: { command_id: command.command_id },
      });
      const inspection = asOptionalRecord(result);
      const isCurrentLineage = inspection?.lineage_status === "current";
      const committed = isCurrentLineage ? messageCommit(inspection.receipt, command) : null;
      if (committed !== null) {
        accept(committed, draftBinding);
        return;
      }
      const inspectedReceipt = isCurrentLineage ? asOptionalRecord(inspection.receipt) : null;
      if (
        inspectedReceipt &&
        inspectedReceipt.command_id === command.command_id &&
        inspectedReceipt.aggregate_id === command.aggregate_id &&
        (inspectedReceipt.state === "blocked" || inspectedReceipt.state === "rejected")
      ) {
        setState({
          kind: "refused",
          code: inspectedReceipt.state,
          details:
            typeof inspectedReceipt.receipt_id === "string" ? inspectedReceipt.receipt_id : "",
          reason: extractReceiptRefusalReason(inspectedReceipt),
        });
        return;
      }
      setState({
        ...state,
        check: inspection?.lineage_status === "historical" ? "historical" : "unconfirmed",
      });
    } catch (error) {
      const { code, reasonCode } = extractErrorDetails(error);
      setState({
        ...state,
        check:
          reasonCode === "IDEMPOTENCY_WINDOW_EXPIRED"
            ? "expired"
            : code === "NotFoundOrHidden"
              ? "unconfirmed"
              : "unavailable",
      });
    } finally {
      inFlight.current = false;
      setChecking(false);
    }
  }

  const reset = useCallback((options?: { readonly forceTerminalUnknown?: boolean }) => {
    if (!lockedRef.current) {
      setState({ kind: "idle" });
      return;
    }
    if (
      options?.forceTerminalUnknown &&
      !inFlight.current &&
      stateRef.current.kind === "unknown" &&
      (stateRef.current.check === "expired" || stateRef.current.check === "historical")
    ) {
      setState({ kind: "idle" });
    }
  }, []);

  return {
    state,
    locked,
    checking,
    submit,
    verify,
    retry() {
      if (state.kind === "retryable") void send(state.command, state.draftBinding);
    },
    reset,
  };
}

export type ChatSender = ReturnType<typeof useChatSend>;
