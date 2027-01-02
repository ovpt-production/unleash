// SPDX-License-Identifier: Apache-2.0
// Contrat unifié OVPT-VERSION-1 (API /api/version + repli build-time/manifeste, zéro secret).

import { readWebBasePath } from "./webBridge";

export type ProductVersionInfo = {
  readonly product: string;
  readonly release: string;
  readonly version: string;
  readonly revision: string;
};

export type VersionEnvOverrides = {
  readonly releaseTag?: string | undefined;
  readonly buildVersion?: string | undefined;
  readonly gitSha?: string | undefined;
  readonly pkgVersion?: string | undefined;
};

export const UNLEASH_PRODUCT_ID = "unleash";
export const UNLEASH_PRODUCT_DISPLAY = "OVPT · Unleash";
export const UNKNOWN_REVISION = "unknown";

const MAX_VERSION_LEN = 64;
const MIN_REVISION_LEN = 7;
const SHORT_REVISION_LEN = 12;

function isThreeNumericSegments(value: string): boolean {
  const parts = value.split(".");
  return parts.length === 3 && parts.every((part) => /^\d+$/.test(part));
}

function normalizeCalverSegments(version: string): string {
  const plusIndex = version.indexOf("+");
  if (plusIndex > 0) {
    const base = version.slice(0, plusIndex);
    const meta = version.slice(plusIndex + 1);
    if (isThreeNumericSegments(base) && /^\d+$/.test(meta)) {
      return `${base}.${meta}`;
    }
  }
  if (isThreeNumericSegments(version)) {
    return `${version}.0`;
  }
  return version;
}

export function normalizeReleaseCandidate(
  raw: string | undefined | null,
): { readonly release: string; readonly version: string } | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_VERSION_LEN) {
    return null;
  }
  if (!/^[\x21-\x7e]+$/.test(trimmed)) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (
    lower === "dev" ||
    lower === "unknown" ||
    lower === "none" ||
    lower === "null" ||
    lower.startsWith("sha-")
  ) {
    return null;
  }
  const stripped = trimmed.startsWith("v") || trimmed.startsWith("V") ? trimmed.slice(1) : trimmed;
  if (stripped.length === 0 || !/^\d/.test(stripped)) {
    return null;
  }
  const version = normalizeCalverSegments(stripped);
  return { release: `v${version}`, version };
}

export function normalizeGitRevision(raw: string | undefined | null): string {
  if (typeof raw !== "string") {
    return UNKNOWN_REVISION;
  }
  const trimmed = raw.trim();
  const stripped = trimmed.replace(/^sha-/i, "");
  if (
    stripped.length < MIN_REVISION_LEN ||
    stripped.length > 64 ||
    !/^[0-9a-fA-F]+$/.test(stripped)
  ) {
    return UNKNOWN_REVISION;
  }
  return stripped.slice(0, SHORT_REVISION_LEN).toLowerCase();
}

function readRuntimeMetaContent(name: string): string | undefined {
  if (typeof document === "undefined") {
    return undefined;
  }
  const meta = document.querySelector(`meta[name="${name}"]`);
  const content = meta?.getAttribute("content")?.trim();
  return content && content.length > 0 ? content : undefined;
}

export function buildFallbackProductVersion(overrides?: VersionEnvOverrides): ProductVersionInfo {
  const env = import.meta.env;
  const metaReleaseTag = readRuntimeMetaContent("ovpt-release-tag");
  const metaGitSha = readRuntimeMetaContent("ovpt-git-sha");
  const pkgFallback =
    overrides?.pkgVersion ??
    (typeof __OVPT_PKG_VERSION__ === "string" ? __OVPT_PKG_VERSION__ : "26.12.29");
  const candidates = [
    overrides?.releaseTag,
    metaReleaseTag,
    env.VITE_OVPT_RELEASE_TAG,
    overrides?.buildVersion,
    env.VITE_OVPT_BUILD_VERSION,
    pkgFallback,
  ];
  let resolved: { readonly release: string; readonly version: string } | null = null;
  for (const candidate of candidates) {
    resolved = normalizeReleaseCandidate(candidate);
    if (resolved !== null) {
      break;
    }
  }
  const finalVersion = resolved ?? { release: "v26.12.29.0", version: "26.12.29.0" };
  const revisionCandidates = [overrides?.gitSha, metaGitSha, env.VITE_OVPT_GIT_SHA];
  let revision = UNKNOWN_REVISION;
  for (const candidate of revisionCandidates) {
    const normalized = normalizeGitRevision(candidate);
    if (normalized !== UNKNOWN_REVISION) {
      revision = normalized;
      break;
    }
  }
  return {
    product: UNLEASH_PRODUCT_ID,
    release: finalVersion.release,
    version: finalVersion.version,
    revision,
  };
}

export function parseProductVersionResponse(
  raw: unknown,
  fallback: ProductVersionInfo,
): ProductVersionInfo | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const releaseCandidate =
    typeof rec.release === "string"
      ? normalizeReleaseCandidate(rec.release)
      : typeof rec.version === "string"
        ? normalizeReleaseCandidate(rec.version)
        : null;
  if (releaseCandidate === null) {
    return null;
  }
  const rawProduct =
    typeof rec.product === "string" && /^[\w-]{1,40}$/.test(rec.product.trim())
      ? rec.product.trim()
      : null;
  if (rawProduct !== null && rawProduct.toLowerCase() !== fallback.product.toLowerCase()) {
    return null;
  }
  const product = rawProduct ?? fallback.product;
  const parsedRev =
    typeof rec.revision === "string" ? normalizeGitRevision(rec.revision) : UNKNOWN_REVISION;
  return {
    product,
    release: releaseCandidate.release,
    version: releaseCandidate.version,
    revision: parsedRev !== UNKNOWN_REVISION ? parsedRev : fallback.revision,
  };
}

export async function fetchProductVersion(options?: {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly fallback?: ProductVersionInfo;
}): Promise<ProductVersionInfo> {
  const fallback = options?.fallback ?? buildFallbackProductVersion();
  const fetchFn =
    options?.fetchImpl ??
    (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null);
  if (!fetchFn) {
    return fallback;
  }
  const baseUrl = (options?.baseUrl ?? readWebBasePath()).replace(/\/+$/, "");
  try {
    const response = await fetchFn(`${baseUrl}/api/v1/version`, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    if (response.status !== 200) {
      return fallback;
    }
    const raw: unknown = await response.json();
    return parseProductVersionResponse(raw, fallback) ?? fallback;
  } catch {
    return fallback;
  }
}

export function formatRevisionDisplay(revision: string): string {
  const normalized = normalizeGitRevision(revision);
  return normalized === UNKNOWN_REVISION ? "Non renseignée" : `sha-${normalized}`;
}

export function formatVersionClipboardText(info: ProductVersionInfo): string {
  const normalizedRev = normalizeGitRevision(info.revision);
  return normalizedRev === UNKNOWN_REVISION
    ? `${UNLEASH_PRODUCT_DISPLAY} · ${info.release}`
    : `${UNLEASH_PRODUCT_DISPLAY} · ${info.release} (sha-${normalizedRev})`;
}
