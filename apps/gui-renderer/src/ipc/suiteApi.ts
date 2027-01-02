// SPDX-License-Identifier: Apache-2.0
/**
 * M321 — Typed frontend helpers for Unleash inter-service BFF endpoints:
 * - GET /api/v1/suite/pending-summary (LEV-04)
 * - POST /api/v1/command/PublishArtifactToDam (LEV-01)
 * - POST /api/v1/command/PromoteSkillToAifm (LEV-18)
 */

import { readPublishedActiveWorkspaceSlug, readWebBasePath } from "./webBridge";

function attachActiveWorkspaceHeader(headers: Record<string, string>): Record<string, string> {
  const activeWorkspace = readPublishedActiveWorkspaceSlug();
  if (activeWorkspace !== null && activeWorkspace.length > 0) {
    headers["X-Unleash-Workspace"] = activeWorkspace;
  }
  return headers;
}

export type SuitePendingBucket = {
  readonly kind: string;
  readonly count: number;
  readonly target_path: string;
};

export type SuitePendingItem = {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly workspace: string;
  readonly priority: "high" | "normal" | "low";
  readonly created_at: string;
  readonly expires_at: string | null;
  readonly target_path: string;
  readonly actor: string;
};

export type SuitePendingSummary = {
  readonly app: string;
  readonly total_pending: number;
  readonly urgent_count: number;
  readonly buckets: readonly SuitePendingBucket[];
  readonly items: readonly SuitePendingItem[];
  readonly generated_at: string;
};

export type PublishArtifactToDamInput = {
  readonly dam_workspace_id: string;
  readonly folder_id?: string | null;
  readonly title: string;
  readonly format?: "md" | "docx" | "pdf";
  readonly content_markdown: string;
  readonly reindex_aifm?: boolean;
  readonly open_in_scribe?: boolean;
  readonly correlation_id?: string;
};

export type PublishArtifactToDamResult = {
  readonly status: "published" | "queued" | "deep_link_fallback";
  readonly mode: "server_bridge" | "deep_link_fallback";
  readonly asset_id: string | null;
  readonly dam_workspace_id: string;
  readonly title: string;
  readonly format: string;
  readonly scribe_params: {
    readonly from: string;
    readonly action: string;
    readonly q: string;
    readonly ws: string;
  };
  readonly correlation_id: string;
  readonly audited_at: string;
};

export type PromoteSkillContractPayload = {
  readonly skill_slug: string;
  readonly version: string;
  readonly source_app: "unleash";
  readonly manifest: Record<string, unknown>;
};

export type PromoteSkillToAifmResult = {
  readonly status: "promoted" | "deep_link_fallback";
  readonly mode: "server_bridge" | "deep_link_fallback";
  readonly contract: PromoteSkillContractPayload;
  readonly correlation_id: string;
  readonly audited_at: string;
};

export async function fetchSuitePendingSummary(
  fetchImpl: typeof fetch = fetch,
): Promise<SuitePendingSummary | null> {
  if (typeof window === "undefined" || typeof fetchImpl !== "function") {
    return null;
  }
  try {
    const basePath = readWebBasePath();
    const headers = attachActiveWorkspaceHeader({ Accept: "application/json" });
    const res = await fetchImpl(`${basePath}/api/v1/suite/pending-summary`, {
      method: "GET",
      credentials: "same-origin",
      headers,
    });
    if (!res.ok) return null;
    const parsed = (await res.json()) as SuitePendingSummary;
    if (typeof parsed.total_pending !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}

export class SuiteBridgeConflictError extends Error {
  readonly status = 409;
  readonly code = "Conflict";
  readonly detail: string;

  constructor(detail: string) {
    super(detail);
    this.name = "SuiteBridgeConflictError";
    this.detail = detail;
  }
}

async function readConflictDetail(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as Record<string, unknown>;
    if (typeof body.detail === "string" && body.detail.trim().length > 0) {
      return body.detail.trim();
    }
    if (typeof body.message === "string" && body.message.trim().length > 0) {
      return body.message.trim();
    }
  } catch {
    // Ignore unparseable conflict body.
  }
  return "Conflict";
}

export async function publishArtifactToDam(
  payload: PublishArtifactToDamInput,
  options?: { readonly csrfToken?: string | null; readonly fetchImpl?: typeof fetch },
): Promise<PublishArtifactToDamResult> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const fallback: PublishArtifactToDamResult = {
    status: "deep_link_fallback",
    mode: "deep_link_fallback",
    asset_id: null,
    dam_workspace_id: payload.dam_workspace_id,
    title: payload.title,
    format: payload.format ?? "md",
    scribe_params: {
      from: "unleash",
      action: "publish",
      q: payload.title,
      ws: payload.dam_workspace_id,
    },
    correlation_id: payload.correlation_id ?? `local-${String(Date.now())}`,
    audited_at: new Date().toISOString(),
  };

  if (typeof fetchImpl !== "function") {
    return fallback;
  }
  try {
    const basePath = readWebBasePath();
    const headers = attachActiveWorkspaceHeader({
      "Content-Type": "application/json",
      Accept: "application/json",
    });
    if (options?.csrfToken) {
      headers["X-Unleash-CSRF"] = options.csrfToken;
    }
    const res = await fetchImpl(`${basePath}/api/v1/command/PublishArtifactToDam`, {
      method: "POST",
      credentials: "same-origin",
      headers,
      body: JSON.stringify(payload),
    });
    if (res.status === 409) {
      throw new SuiteBridgeConflictError(await readConflictDetail(res));
    }
    if (!res.ok) {
      return fallback;
    }
    return (await res.json()) as PublishArtifactToDamResult;
  } catch (err) {
    if (err instanceof SuiteBridgeConflictError) {
      throw err;
    }
    return fallback;
  }
}

export async function promoteSkillToAifm(
  contract: PromoteSkillContractPayload,
  options?: { readonly csrfToken?: string | null; readonly fetchImpl?: typeof fetch },
): Promise<PromoteSkillToAifmResult> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const fallback: PromoteSkillToAifmResult = {
    status: "deep_link_fallback",
    mode: "deep_link_fallback",
    contract,
    correlation_id: `local-${String(Date.now())}`,
    audited_at: new Date().toISOString(),
  };

  if (typeof fetchImpl !== "function") {
    return fallback;
  }
  try {
    const basePath = readWebBasePath();
    const headers = attachActiveWorkspaceHeader({
      "Content-Type": "application/json",
      Accept: "application/json",
    });
    if (options?.csrfToken) {
      headers["X-Unleash-CSRF"] = options.csrfToken;
    }
    const res = await fetchImpl(`${basePath}/api/v1/command/PromoteSkillToAifm`, {
      method: "POST",
      credentials: "same-origin",
      headers,
      body: JSON.stringify(contract),
    });
    if (res.status === 409) {
      throw new SuiteBridgeConflictError(await readConflictDetail(res));
    }
    if (!res.ok) {
      return fallback;
    }
    return (await res.json()) as PromoteSkillToAifmResult;
  } catch (err) {
    if (err instanceof SuiteBridgeConflictError) {
      throw err;
    }
    return fallback;
  }
}

export type SendArtifactToHectorInput = {
  readonly mission_id: string;
  readonly title: string;
  readonly content_markdown: string;
  readonly artifact_kind?: "report" | "diff" | "summary";
  readonly workspace?: string | null;
  readonly correlation_id?: string;
};

export type SendArtifactToHectorResult = {
  readonly status: "ingested" | "deep_link_fallback";
  readonly mode: "server_bridge" | "deep_link_fallback";
  readonly mission_id: string;
  readonly artifact_id: string | null;
  readonly title: string;
  readonly hector_params: {
    readonly from: string;
    readonly action: string;
    readonly inspect: string;
    readonly q: string;
    readonly ws: string;
  };
  readonly correlation_id: string;
  readonly audited_at: string;
};

export async function sendArtifactToHector(
  payload: SendArtifactToHectorInput,
  options?: { readonly csrfToken?: string | null; readonly fetchImpl?: typeof fetch },
): Promise<SendArtifactToHectorResult> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const ws = payload.workspace?.trim() || "default";
  const fallback: SendArtifactToHectorResult = {
    status: "deep_link_fallback",
    mode: "deep_link_fallback",
    mission_id: payload.mission_id,
    artifact_id: null,
    title: payload.title,
    hector_params: {
      from: "unleash",
      action: "attach",
      inspect: payload.mission_id,
      q: payload.title,
      ws,
    },
    correlation_id: payload.correlation_id ?? `local-${String(Date.now())}`,
    audited_at: new Date().toISOString(),
  };

  if (typeof fetchImpl !== "function") {
    return fallback;
  }
  try {
    const basePath = readWebBasePath();
    const headers = attachActiveWorkspaceHeader({
      "Content-Type": "application/json",
      Accept: "application/json",
    });
    if (options?.csrfToken) {
      headers["X-Unleash-CSRF"] = options.csrfToken;
    }
    const res = await fetchImpl(`${basePath}/api/v1/command/SendArtifactToHector`, {
      method: "POST",
      credentials: "same-origin",
      headers,
      body: JSON.stringify(payload),
    });
    if (res.status === 409) {
      throw new SuiteBridgeConflictError(await readConflictDetail(res));
    }
    if (!res.ok) {
      return fallback;
    }
    return (await res.json()) as SendArtifactToHectorResult;
  } catch (err) {
    if (err instanceof SuiteBridgeConflictError) {
      throw err;
    }
    return fallback;
  }
}
