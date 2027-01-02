// SPDX-License-Identifier: Apache-2.0

import {
  asOptionalRecord,
  asRecord,
  decodeRecordList,
  formatEnumLabel,
  isValidUuid,
  readNumber,
  readOptionalNumber,
  readOptionalString,
  readString,
} from "../shared";
import { t } from "../../i18n";

export type ProcessRow = {
  readonly terminalId: string | null;
  readonly processRunUuid: string;
  readonly worktree: string;
  readonly directory: string;
  readonly label: string | null;
  readonly leaseId: string | null;
  readonly fence: number;
  readonly controlRevision: number;
  readonly actionRevision: number | null;
  readonly nextInputSeq: number;
  readonly state: string;
  readonly lastObservedAtMs: number | null;
};

type LogPage = {
  readonly offset: number;
  readonly nextOffset: number | null;
  readonly headOffset?: number;
  readonly lines: string[];
};

type RecoveryItemRow = {
  readonly actionId: string;
  readonly projectId: string | null;
  readonly state: string;
  readonly classification: string;
  readonly reconcileStrategy: string;
  readonly lastDispatchId: string | null;
  readonly reason: string;
  readonly revision: number;
};

export type ReconcileOutcomeChoice =
  "confirmed_failure_no_effect" | "still_running" | "conflict" | "unknown" | "confirmed_success";

export type HumanDispositionChoice =
  "" | "abandon_effect" | "accept_risk_retry" | "external_effect_confirmed_by_evidence";

export function isActiveProcessState(state: string): boolean {
  return state === "live" || state === "running";
}

export function formatProcessState(state: string): string {
  switch (state) {
    case "live":
      return formatEnumLabel("running");
    case "exited":
      return "Terminé";
    case "prepared":
      return "Préparé";
    case "suspect":
      return "Identité à vérifier";
    case "unknown":
      return "État inconnu";
    default:
      return formatEnumLabel(state);
  }
}

export function formatProcessObservationTime(
  value: number | null,
): { iso: string; label: string } | null {
  if (value === null) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const iso = date.toISOString();
  return { iso, label: iso.replace("T", " ").replace("Z", " UTC") };
}

export function decodeProcesses(value: unknown): ProcessRow[] {
  return decodeRecordList(value, ["processes", "items"]).map((rec, idx) => {
    const terminalId = readOptionalString(rec, "terminal_id");
    const fence = readNumber(rec, "fence", readNumber(rec, "resource_fence", 1));
    const directory = readString(rec, "cwd_canonical", "");
    const worktree = readString(rec, "worktree", directory || "local");
    const path = directory || worktree;
    const directoryName = /[\\/]/u.test(path)
      ? path
          .replace(/[\\/]+$/u, "")
          .split(/[\\/]/u)
          .at(-1)
      : null;
    return {
      terminalId: terminalId && isValidUuid(terminalId) ? terminalId : null,
      processRunUuid: readString(rec, "process_run_uuid", `proc-${String(idx)}`),
      worktree,
      directory,
      label: directoryName && !isValidUuid(directoryName) ? directoryName : null,
      leaseId: readOptionalString(rec, "lease_id"),
      fence,
      controlRevision: readNumber(rec, "control_revision", readNumber(rec, "revision", fence)),
      actionRevision: readOptionalNumber(rec, "revision"),
      nextInputSeq: readNumber(rec, "next_input_seq", 1),
      state: readOptionalString(rec, "state") ?? "unknown",
      lastObservedAtMs: readOptionalNumber(rec, "last_observed_at_ms"),
    };
  });
}

function compactReference(id: string): string {
  return isValidUuid(id) ? id.trim().replaceAll("-", "").toLowerCase() : id;
}

export function processSessionOptions(processes: readonly ProcessRow[]) {
  const options = processes.map((process, index) => ({
    label:
      process.label ??
      t("ui.spaces.terminals.terminalReads.session_p0_958a00", { p0: String(index + 1) }),
    description: t("ui.spaces.terminals.terminalReads.dernier_etat_observe_p0_6b8aa5", {
      p0: formatProcessState(process.state),
    }),
    value: process.processRunUuid,
    keywords: [process.worktree, process.processRunUuid, process.directory],
    reference: compactReference(process.terminalId ?? process.processRunUuid),
  }));
  const byLabel = new Map<string, typeof options>();
  for (const option of options) {
    const peers = byLabel.get(option.label);
    if (peers) peers.push(option);
    else byLabel.set(option.label, [option]);
  }
  for (const peers of byLabel.values()) {
    if (peers.length < 2) continue;
    // A terminal UUID and a process UUID may share a value. The selection key is unique.
    if (new Set(peers.map(({ reference }) => reference)).size !== peers.length) {
      for (const peer of peers) peer.reference = compactReference(peer.value);
    }
    for (const peer of peers) {
      let length = 8;
      while (
        length < peer.reference.length &&
        peers.some(
          (other) => other !== peer && other.reference.startsWith(peer.reference.slice(0, length)),
        )
      ) {
        length += 1;
      }
      peer.label = `${peer.label} · ${peer.reference.slice(0, length)}`;
    }
  }
  return options.map(({ label, description, value, keywords }) => ({
    label,
    description,
    value,
    keywords,
  }));
}

/**
 * Nettoie les séquences d'échappement ANSI (OSC, CSI, ESC 2 octets) et les
 * octets de contrôle C0/DEL pour un rendu lisible dans les aperçus texte (`<pre>`),
 * tout en préservant les octets bruts dans `decodeTerminalLog` pour `xterm.js`.
 */
export function formatPlainTerminalLog(lines: readonly string[]): string {
  const raw = lines.join("\n").replaceAll("\r\n", "\n");
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const code = raw.charCodeAt(i);
    if (code === 0x1b) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : -1;
      if (next === 0x5b) {
        // CSI: ESC [ params intermediates final (0x40..0x7e)
        i += 2;
        while (i < raw.length) {
          const c = raw.charCodeAt(i);
          i += 1;
          if (c >= 0x40 && c <= 0x7e) break;
        }
        continue;
      }
      if (next === 0x5d) {
        // OSC: ESC ] ... BEL (0x07) ou ST (ESC \)
        i += 2;
        while (i < raw.length) {
          const c = raw.charCodeAt(i);
          if (c === 0x07) {
            i += 1;
            break;
          }
          if (c === 0x1b && i + 1 < raw.length && raw.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      // Autre séquence ESC 2 octets
      i += next >= 0 ? 2 : 1;
      continue;
    }
    if (code === 0x0a || code === 0x09 || (code >= 0x20 && code !== 0x7f)) {
      out += raw[i] ?? "";
    }
    i += 1;
  }
  return out;
}

const MAX_UTF8_BOUNDARY_CARRY_ENTRIES = 64;
const pendingUtf8TailByOffset = new Map<number, Uint8Array>();

function splitTrailingIncompleteUtf8(bytes: Uint8Array): {
  readonly complete: Uint8Array;
  readonly trailing: Uint8Array;
} {
  const len = bytes.length;
  if (len === 0) {
    return { complete: bytes, trailing: new Uint8Array(0) };
  }
  let cont = 0;
  while (cont < 3 && cont < len && ((bytes[len - 1 - cont] ?? 0) & 0xc0) === 0x80) {
    cont += 1;
  }
  if (cont === len) {
    return { complete: bytes, trailing: new Uint8Array(0) };
  }
  const leadIdx = len - 1 - cont;
  const lead = bytes[leadIdx] ?? 0;
  let expectedLen = 1;
  if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  else return { complete: bytes, trailing: new Uint8Array(0) };
  const available = len - leadIdx;
  if (available < expectedLen) {
    return {
      complete: bytes.subarray(0, leadIdx),
      trailing: bytes.slice(leadIdx),
    };
  }
  return { complete: bytes, trailing: new Uint8Array(0) };
}

function storePendingUtf8Tail(nextOffset: number, trailing: Uint8Array): void {
  if (trailing.length === 0) {
    pendingUtf8TailByOffset.delete(nextOffset);
    return;
  }
  if (pendingUtf8TailByOffset.size >= MAX_UTF8_BOUNDARY_CARRY_ENTRIES) {
    const oldest = pendingUtf8TailByOffset.keys().next().value;
    if (oldest !== undefined) pendingUtf8TailByOffset.delete(oldest);
  }
  pendingUtf8TailByOffset.set(nextOffset, trailing);
}

export function decodeTerminalLog(value: unknown): LogPage {
  const rec = asRecord(value);
  const logObj = asOptionalRecord(rec.log);
  const segments = logObj && Array.isArray(logObj.segments) ? logObj.segments : [];
  const firstSegment = asOptionalRecord(segments[0]);
  const lastSegment = asOptionalRecord(segments.at(-1));
  const nextOffset =
    typeof rec.next_offset === "number"
      ? rec.next_offset
      : logObj && typeof logObj.next_offset === "number"
        ? logObj.next_offset
        : lastSegment && typeof lastSegment.end_offset === "number"
          ? logObj &&
            typeof logObj.volatile_head_offset === "number" &&
            lastSegment.end_offset >= logObj.volatile_head_offset
            ? null
            : lastSegment.end_offset
          : null;
  const headOffset =
    logObj && typeof logObj.volatile_head_offset === "number" ? logObj.volatile_head_offset : null;

  const hasRawSegmentBytes = segments.some((seg) => Array.isArray(asOptionalRecord(seg)?.bytes));
  let lines: string[] | null = null;

  if (hasRawSegmentBytes) {
    const chunks: Uint8Array[] = [];
    let totalLength = 0;
    for (const seg of segments) {
      const s = asOptionalRecord(seg);
      if (!s || !Array.isArray(s.bytes)) continue;
      const bytes = new Uint8Array(
        s.bytes.filter((b): b is number => typeof b === "number" && Number.isInteger(b)),
      );
      if (bytes.length > 0) {
        chunks.push(bytes);
        totalLength += bytes.length;
      }
    }
    const startOffset =
      firstSegment && typeof firstSegment.start_offset === "number"
        ? firstSegment.start_offset
        : null;
    const carried =
      startOffset !== null ? (pendingUtf8TailByOffset.get(startOffset) ?? null) : null;
    let combined = new Uint8Array(totalLength);
    let cursor = 0;
    for (const chunk of chunks) {
      combined.set(chunk, cursor);
      cursor += chunk.length;
    }
    if (
      carried &&
      carried.length > 0 &&
      combined.length > 0 &&
      ((combined[0] ?? 0) & 0xc0) === 0x80
    ) {
      pendingUtf8TailByOffset.delete(startOffset as number);
      const joined = new Uint8Array(carried.length + combined.length);
      joined.set(carried, 0);
      joined.set(combined, carried.length);
      combined = joined;
    }
    let bytesToDecode: Uint8Array = combined;
    if (nextOffset !== null) {
      const { complete, trailing } = splitTrailingIncompleteUtf8(combined);
      storePendingUtf8Tail(nextOffset, trailing);
      bytesToDecode = complete;
    }
    const text = new TextDecoder().decode(bytesToDecode);
    lines = text.length > 0 ? text.split("\n") : [];
  } else if (typeof rec.text === "string") {
    lines = rec.text.length > 0 ? rec.text.split("\n") : [];
  } else if (Array.isArray(rec.lines)) {
    lines = rec.lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line)));
  } else if (logObj && Array.isArray(logObj.segments)) {
    lines = [];
  }

  if (lines === null) {
    throw new Error(t("ui.spaces.terminals.terminalReads.journal_terminal_illisible_15222a"));
  }

  return {
    offset: readNumber(rec, "offset", readNumber(rec, "after_offset", 0)),
    nextOffset,
    ...(headOffset === null ? {} : { headOffset }),
    lines,
  };
}

export function decodeRecovery(value: unknown): RecoveryItemRow[] {
  return decodeRecordList(value, ["items", "pending_unknown_actions"]).flatMap((rec) => {
    const actionId = readOptionalString(rec, "action_id");
    const state = readString(rec, "state", "");
    // `A04-015` / `A04-109` : ne lister dans la console de reprise que les actions
    // véritablement en `outcome_unknown`, jamais l'historique observé résolu.
    if (!actionId || state !== "outcome_unknown") {
      return [];
    }
    return [
      {
        actionId,
        projectId: readOptionalString(rec, "project_id"),
        state,
        classification: readString(rec, "classification", "unknown"),
        reconcileStrategy: readString(rec, "reconcile_strategy", "observe_then_decide"),
        lastDispatchId: readOptionalString(rec, "last_dispatch_id"),
        reason: readString(rec, "reason", "Issue externe incertaine"),
        revision: readNumber(rec, "revision", 1),
      },
    ];
  });
}
