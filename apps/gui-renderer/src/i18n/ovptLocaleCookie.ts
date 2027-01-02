// SPDX-License-Identifier: Apache-2.0
/**
 * Dynamic Cross-Subdomain Locale Cookie Sync (M318 — SUITE-B02)
 *
 * ZERO hardcoded domains: computes the parent cookie domain dynamically from hostname:
 * - unleash.cloud.demo.ovpt.ai      -> .demo.ovpt.ai
 * - unleash.airgap.acme.corp        -> .acme.corp
 * - unleash.qa.k8s.home.arpa        -> .qa.k8s.home.arpa
 * - unleash-airgap.dev.k8s.home.arpa -> .dev.k8s.home.arpa
 * - localhost / 127.0.0.1 / IP / tauri.localhost -> host-only (no Domain attribute)
 */

export const OVPT_LOCALE_COOKIE = "ovpt_locale";
export const OVPT_LOCALE_STORAGE_KEY = "ovpt.locale";

const KNOWN_LANES = new Set<string>(["cloud", "airgap", "standalone"]);

export function resolveParentCookieDomain(hostname: string): string | null {
  const h = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!h || h === "localhost" || h.endsWith(".localhost")) {
    return null;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(":")) {
    return null;
  }

  const rawParts = h.split(".").filter(Boolean);
  const parts =
    rawParts.length >= 4 &&
    /^w-[0-9a-f]+$/i.test(rawParts[0] ?? "") &&
    rawParts[1] !== undefined &&
    (rawParts[1].startsWith("ws-ai-guard") || rawParts[1] === "unleash")
      ? rawParts.slice(1)
      : rawParts;
  const second = parts[1];
  // Pattern <app>.<lane>.<rootDomain> (e.g. unleash.cloud.demo.ovpt.ai -> .demo.ovpt.ai)
  if (parts.length >= 4 && second !== undefined && KNOWN_LANES.has(second)) {
    return `.${parts.slice(2).join(".")}`;
  }
  // Pattern <app>.<baseDomain> with >= 3 labels (e.g. unleash.qa.k8s.home.arpa -> .qa.k8s.home.arpa)
  if (parts.length >= 3) {
    return `.${parts.slice(1).join(".")}`;
  }
  return null;
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function readLocaleCookie(cookieString?: string): string | null {
  let raw = cookieString;
  if (raw === undefined) {
    if (typeof document === "undefined") {
      return null;
    }
    try {
      raw = document.cookie;
    } catch {
      return null;
    }
  }
  if (!raw) {
    return null;
  }
  const pairs = raw.split(";");
  let legacy: string | null = null;
  for (const part of pairs) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = safeDecode(part.slice(idx + 1).trim());
    if (name === OVPT_LOCALE_COOKIE && val) return val;
    if (name === "ovpt_lang" && val) legacy = val;
  }
  return legacy;
}

export function writeLocaleCookie(
  localeCode: string,
  loc?: Pick<Location, "hostname" | "protocol">,
): void {
  if (typeof document === "undefined" || !localeCode) {
    return;
  }
  const currentLoc = loc ?? (typeof window !== "undefined" ? window.location : undefined);
  const domain = currentLoc ? resolveParentCookieDomain(currentLoc.hostname) : null;
  const isHttps = currentLoc?.protocol === "https:";
  const attrs = [
    `${OVPT_LOCALE_COOKIE}=${encodeURIComponent(localeCode)}`,
    "Path=/",
    "Max-Age=31536000",
    "SameSite=Lax",
  ];
  if (domain) {
    attrs.push(`Domain=${domain}`);
  }
  if (isHttps) {
    attrs.push("Secure");
  }
  try {
    document.cookie = attrs.join("; ");
  } catch {
    // Ignore cookie write errors in restricted Tauri/sandboxed contexts.
  }
}

/**
 * Appends `ui_locales=<locale>` to an OIDC/Keycloak authorization URL without clobbering existing params,
 * preserving relative URLs and avoiding any hardcoded external URL literals (strict airgap hygiene).
 */
export function appendUiLocalesParam(authUrl: string, localeCode: string): string {
  if (!authUrl || !localeCode) {
    return authUrl;
  }
  const hashIndex = authUrl.indexOf("#");
  const withoutHash = hashIndex >= 0 ? authUrl.slice(0, hashIndex) : authUrl;
  const hashSuffix = hashIndex >= 0 ? authUrl.slice(hashIndex) : "";
  const queryIndex = withoutHash.indexOf("?");
  const basePath = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
  const existingQuery = queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : "";
  const params = new URLSearchParams(existingQuery);
  if (!params.has("ui_locales")) {
    params.set("ui_locales", localeCode);
  }
  const serialized = params.toString();
  return serialized ? `${basePath}?${serialized}${hashSuffix}` : `${basePath}${hashSuffix}`;
}
