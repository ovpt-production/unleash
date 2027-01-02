// SPDX-License-Identifier: Apache-2.0
/**
 * OVPT Suite Context & Dynamic URL Resolver (M318 SUITE-B01 + M321 Contracts)
 *
 * STRICT INVARIANTS:
 * - ZERO hardcoded domain/URL (every target URL is derived dynamically from current location/hostname
 *   or explicit runtime/env overrides).
 * - Strict lane isolation: Airgap never links to Cloud; Standalone only links DAM <-> Scribe (+ Portal).
 * - Public demo safety: Ops Console is NEVER exposed when running on a public demo domain (*.demo.*).
 * - Fail-closed anti-open-redirect validation for every inbound ?return= parameter.
 */

export type OvptAppId =
  "dam" | "scribe" | "aifm" | "hector" | "ai-guard" | "unleash" | "ops-console";

export type OvptDeploymentLane = "cloud" | "airgap" | "standalone";

export type OvptSuiteOverrides = Partial<Record<OvptAppId | "portal", string>>;

export type OvptSuiteAction =
  | "index"
  | "attach"
  | "review"
  | "quarantine"
  | "publish"
  | "escalate"
  | "approve"
  | "egress"
  | "quota"
  | "model"
  | "secret"
  | "simulate"
  | "kill"
  | "logs"
  | "health"
  | "compare"
  | "handoff"
  | "import"
  | "provision"
  | "revoke";

export type OvptSuiteBlockReason =
  "egress" | "approval" | "model" | "quota" | "secret" | "kill" | "policy";

export interface OvptSuiteAppLink {
  readonly id: OvptAppId;
  readonly url: string;
  readonly current: boolean;
  readonly category: "knowledge" | "governance" | "operations";
}

export interface OvptSuiteResolution {
  readonly lane: OvptDeploymentLane;
  readonly isPublicDemo: boolean;
  readonly isLocalhost: boolean;
  readonly portalUrl: string | null;
  readonly apps: readonly OvptSuiteAppLink[];
  readonly byId: Partial<Record<OvptAppId, string>>;
}

export interface OvptSuiteInboundContext {
  readonly from: OvptAppId | null;
  readonly returnUrl: string | null;
  readonly workspace: string | null;
  readonly query: string | null;
  readonly docId: string | null;
  readonly version: string | null;
  readonly draftId: string | null;
  readonly action: OvptSuiteAction | null;
  readonly inspect: string | null;
  readonly domain: string | null;
  readonly reason: OvptSuiteBlockReason | null;
  readonly autoReask: boolean;
  readonly fromTs: string | null;
  readonly toTs: string | null;
  readonly trace: string | null;
  readonly lang: string | null;
  readonly aiguardResolved: string | null;
  readonly aiguardRef: string | null;
}

const KNOWN_LANES = new Set<string>(["cloud", "airgap", "standalone"]);

const KNOWN_APP_IDS = new Set<string>([
  "dam",
  "scribe",
  "aifm",
  "hector",
  "ai-guard",
  "unleash",
  "ops-console",
]);

export const OVPT_ALLOWED_ACTIONS: ReadonlySet<string> = new Set<string>([
  "index",
  "attach",
  "review",
  "quarantine",
  "publish",
  "escalate",
  "approve",
  "egress",
  "quota",
  "model",
  "secret",
  "simulate",
  "kill",
  "logs",
  "health",
  "compare",
  "handoff",
  "import",
  "provision",
  "revoke",
]);

export const OVPT_ALLOWED_REASONS: ReadonlySet<string> = new Set<string>([
  "egress",
  "approval",
  "model",
  "quota",
  "secret",
  "kill",
  "policy",
]);

const ALLOWED_ACTIONS = OVPT_ALLOWED_ACTIONS;
const ALLOWED_REASONS = OVPT_ALLOWED_REASONS;

const MAX_RETURN_URL_LENGTH = 2048;

const KNOWN_APP_PREFIXES: readonly string[] = [
  "scribe-dam-standalone",
  "dam-standalone",
  "scribe-standalone",
  "ws-ai-guard-airgap",
  "ai-guard-airgap",
  "unleash-airgap",
  "aifm-airgap",
  "hector-airgap",
  "dam-airgap",
  "scribe-airgap",
  "models-hector",
  "insights-hector",
  "app-hector",
  "ops-console",
  "ws-ai-guard",
  "ai-guard",
  "unleash",
  "aifm",
  "hector",
  "scribe",
  "dam",
  "ops",
];

const ALL_SIX_APPS: readonly {
  readonly id: OvptAppId;
  readonly category: "knowledge" | "governance" | "operations";
}[] = [
  { id: "dam", category: "knowledge" },
  { id: "scribe", category: "knowledge" },
  { id: "aifm", category: "knowledge" },
  { id: "hector", category: "knowledge" },
  { id: "ai-guard", category: "governance" },
  { id: "unleash", category: "governance" },
];

const STANDALONE_APPS: readonly {
  readonly id: OvptAppId;
  readonly category: "knowledge" | "governance" | "operations";
}[] = [
  { id: "dam", category: "knowledge" },
  { id: "scribe", category: "knowledge" },
];

function isIpOrLocalhost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (!h || h === "localhost" || h.endsWith(".localhost")) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return true;
  if (h.includes(":") || h.startsWith("[")) return true;
  return false;
}

function isDemoRoot(rootDomain: string): boolean {
  const labels = rootDomain.toLowerCase().split(".");
  return labels.includes("demo");
}

function sanitizeOverrideUrl(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_RETURN_URL_LENGTH) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function detectLaneFromHostname(hostname: string): OvptDeploymentLane | null {
  const h = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!h || isIpOrLocalhost(h)) return null;
  const rawParts = h.split(".").filter(Boolean);
  const parts =
    rawParts.length >= 4 &&
    /^w-[0-9a-f]+$/i.test(rawParts[0] ?? "") &&
    rawParts[1] !== undefined &&
    (KNOWN_APP_PREFIXES.includes(rawParts[1]) || rawParts[1].startsWith("ws-ai-guard"))
      ? rawParts.slice(1)
      : rawParts;
  const second = parts[1];
  if (parts.length >= 4 && second !== undefined && KNOWN_LANES.has(second)) {
    return second as OvptDeploymentLane;
  }
  const first = parts[0];
  if (parts.length >= 3 && first !== undefined) {
    if (first.endsWith("-standalone")) return "standalone";
    if (first.endsWith("-airgap") || first.endsWith("-onprem")) return "airgap";
  }
  return null;
}

function sanitizeLaneOverrideUrl(
  raw: string | undefined,
  expectedLane: OvptDeploymentLane,
): string | null {
  const sanitized = sanitizeOverrideUrl(raw);
  if (!sanitized) return null;
  try {
    const detected = detectLaneFromHostname(new URL(sanitized).hostname);
    if (detected !== null && detected !== expectedLane) {
      return null;
    }
  } catch {
    return null;
  }
  return sanitized;
}

function clampParam(raw: string | null | undefined, maxLen: number): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length <= maxLen) return trimmed;
  let end = maxLen;
  if (end > 0) {
    const code = trimmed.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return end > 0 ? trimmed.slice(0, end) : null;
}

function buildOrigin(protocol: string, host: string, port: string): string {
  const cleanProto = protocol.endsWith(":") ? protocol : `${protocol}:`;
  const portSuffix = port ? `:${port}` : "";
  return `${cleanProto}//${host}${portSuffix}`;
}

export function resolveOvptSuiteContext(options: {
  readonly currentApp: OvptAppId;
  readonly location?: Pick<Location, "protocol" | "hostname" | "port">;
  readonly overrides?: OvptSuiteOverrides;
  readonly forceLane?: OvptDeploymentLane;
}): OvptSuiteResolution {
  const loc =
    options.location ??
    (typeof window !== "undefined"
      ? window.location
      : { protocol: "https:", hostname: "localhost", port: "" });

  const protocol = loc.protocol || "https:";
  const hostname = (loc.hostname || "").toLowerCase();
  const port = loc.port || "";
  const overrides = options.overrides ?? {};

  const local = isIpOrLocalhost(hostname);
  const rawParts = hostname.split(".").filter(Boolean);
  // Strip optional per-workspace subdomain prefix `w-<hex>.` (e.g. `w-a1b2c3d4.ws-ai-guard.*`)
  const parts =
    rawParts.length >= 4 &&
    /^w-[0-9a-f]+$/i.test(rawParts[0] ?? "") &&
    rawParts[1] !== undefined &&
    (KNOWN_APP_PREFIXES.includes(rawParts[1]) || rawParts[1].startsWith("ws-ai-guard"))
      ? rawParts.slice(1)
      : rawParts;
  const first = parts[0];
  const second = parts[1];

  // Pattern A: <app>.<lane>.<rootDomain>
  if (!local && parts.length >= 4 && second !== undefined && KNOWN_LANES.has(second)) {
    const lane = (options.forceLane ?? second) as OvptDeploymentLane;
    const rootDomain = parts.slice(2).join(".");
    const publicDemo = isDemoRoot(rootDomain);
    const baseList = lane === "standalone" ? STANDALONE_APPS : ALL_SIX_APPS;

    const byId: Partial<Record<OvptAppId, string>> = {};
    const apps: OvptSuiteAppLink[] = [];

    for (const item of baseList) {
      const ov = sanitizeLaneOverrideUrl(overrides[item.id], lane);
      const url = ov ?? buildOrigin(protocol, `${item.id}.${lane}.${rootDomain}`, port);
      byId[item.id] = url;
      apps.push({
        id: item.id,
        url,
        current: item.id === options.currentApp,
        category: item.category,
      });
    }

    // Ops Console is strictly excluded from public demo domains (*.demo.*)
    if (!publicDemo && lane !== "standalone") {
      const opsUrl =
        sanitizeOverrideUrl(overrides["ops-console"]) ??
        buildOrigin(protocol, `ops.${rootDomain}`, port);
      byId["ops-console"] = opsUrl;
      apps.push({
        id: "ops-console",
        url: opsUrl,
        current: options.currentApp === "ops-console",
        category: "operations",
      });
    }

    const portalUrl =
      sanitizeOverrideUrl(overrides.portal) ?? buildOrigin(protocol, rootDomain, port);

    return { lane, isPublicDemo: publicDemo, isLocalhost: false, portalUrl, apps, byId };
  }

  // Pattern B: flat internal/custom domain <app>[-airgap|-standalone].<baseDomain>
  if (!local && parts.length >= 3 && first !== undefined) {
    const baseDomain = parts.slice(1).join(".");
    const publicDemo = isDemoRoot(baseDomain);

    let detectedLane: OvptDeploymentLane = "cloud";
    const isDamStandaloneScribe = first === "scribe-dam-standalone" || first === "dam-standalone";
    if (first.endsWith("-standalone")) {
      detectedLane = "standalone";
    } else if (first.endsWith("-airgap") || first.endsWith("-onprem")) {
      detectedLane = "airgap";
    }
    const lane = options.forceLane ?? detectedLane;

    const recognizedPrefix =
      KNOWN_APP_PREFIXES.includes(first) ||
      first.startsWith(`${options.currentApp}-`) ||
      first === options.currentApp;

    const byId: Partial<Record<OvptAppId, string>> = {};
    const apps: OvptSuiteAppLink[] = [];

    if (recognizedPrefix) {
      const baseList = lane === "standalone" ? STANDALONE_APPS : ALL_SIX_APPS;
      for (const item of baseList) {
        let hostPrefix: string = item.id;
        if (lane === "airgap") {
          hostPrefix = `${item.id}-airgap`;
        } else if (lane === "standalone") {
          hostPrefix =
            item.id === "scribe" && isDamStandaloneScribe
              ? "scribe-dam-standalone"
              : `${item.id}-standalone`;
        }
        const ov = sanitizeLaneOverrideUrl(overrides[item.id], lane);
        const url = ov ?? buildOrigin(protocol, `${hostPrefix}.${baseDomain}`, port);
        byId[item.id] = url;
        apps.push({
          id: item.id,
          url,
          current: item.id === options.currentApp,
          category: item.category,
        });
      }

      if (!publicDemo && lane !== "standalone") {
        const opsUrl =
          sanitizeOverrideUrl(overrides["ops-console"]) ??
          buildOrigin(protocol, `ops.${baseDomain}`, port);
        byId["ops-console"] = opsUrl;
        apps.push({
          id: "ops-console",
          url: opsUrl,
          current: options.currentApp === "ops-console",
          category: "operations",
        });
      }
    } else {
      for (const item of [
        ...ALL_SIX_APPS,
        { id: "ops-console" as const, category: "operations" as const },
      ]) {
        if (item.id === "ops-console" && (publicDemo || lane === "standalone")) continue;
        const ov = sanitizeOverrideUrl(overrides[item.id]);
        if (ov) {
          byId[item.id] = ov;
          apps.push({
            id: item.id,
            url: ov,
            current: item.id === options.currentApp,
            category: item.category,
          });
        }
      }
    }

    const portalUrl = sanitizeOverrideUrl(overrides.portal);
    return { lane, isPublicDemo: publicDemo, isLocalhost: false, portalUrl, apps, byId };
  }

  // Pattern C: localhost / IP / single-label host — strictly explicit overrides only
  const byId: Partial<Record<OvptAppId, string>> = {};
  const apps: OvptSuiteAppLink[] = [];
  for (const item of [
    ...ALL_SIX_APPS,
    { id: "ops-console" as const, category: "operations" as const },
  ]) {
    const ov = sanitizeOverrideUrl(overrides[item.id]);
    if (ov) {
      byId[item.id] = ov;
      apps.push({
        id: item.id,
        url: ov,
        current: item.id === options.currentApp,
        category: item.category,
      });
    }
  }
  const portalUrl = sanitizeOverrideUrl(overrides.portal);
  return {
    lane: options.forceLane ?? "cloud",
    isPublicDemo: false,
    isLocalhost: local,
    portalUrl,
    apps,
    byId,
  };
}

/**
 * Fail-closed anti-open-redirect validator for `?return=` query parameters.
 * Accepts only origins present in `suiteCtx.apps` or `suiteCtx.portalUrl` (same deployment lane),
 * with http/https protocol, zero userinfo, and length <= 2048.
 */
export function validateSuiteReturnUrl(
  raw: string | null | undefined,
  suiteCtx: OvptSuiteResolution,
  fallbackApp?: OvptAppId | null,
): string | null {
  const fallback = fallbackApp ? (suiteCtx.byId[fallbackApp] ?? null) : null;
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_RETURN_URL_LENGTH) return fallback;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return fallback;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return fallback;
  }
  if (parsed.username || parsed.password) {
    return fallback;
  }

  const allowedOrigins = new Set<string>();
  for (const app of suiteCtx.apps) {
    try {
      allowedOrigins.add(new URL(app.url).origin);
    } catch {
      // Ignore malformed entry.
    }
  }
  if (suiteCtx.portalUrl) {
    try {
      allowedOrigins.add(new URL(suiteCtx.portalUrl).origin);
    } catch {
      // Ignore malformed entry.
    }
  }

  if (!allowedOrigins.has(parsed.origin)) {
    return fallback;
  }
  return parsed.toString();
}

export function buildSuiteDeepLink(
  baseUrl: string | undefined,
  params: {
    readonly path?: string;
    readonly tab?: string;
    readonly from?: OvptAppId;
    readonly workspace?: string;
    readonly query?: string;
    readonly docId?: string;
    readonly version?: string;
    readonly draftId?: string;
    readonly action?: OvptSuiteAction;
    readonly inspect?: string;
    readonly domain?: string;
    readonly reason?: OvptSuiteBlockReason;
    readonly autoReask?: boolean;
    readonly fromTs?: string;
    readonly toTs?: string;
    readonly trace?: string;
    readonly returnUrl?: string;
    readonly lang?: string;
  },
): string | null {
  const safeBase = sanitizeOverrideUrl(baseUrl);
  if (!safeBase) return null;
  const url = new URL(params.path ?? "/", safeBase);
  if (params.tab) url.searchParams.set("tab", params.tab);
  if (params.from) url.searchParams.set("from", params.from);
  const ws = clampParam(params.workspace, 128);
  if (ws) url.searchParams.set("ws", ws);
  const q = clampParam(params.query, 500);
  if (q) url.searchParams.set("q", q);
  const doc = clampParam(params.docId, 128);
  if (doc) url.searchParams.set("doc", doc);
  const ver = clampParam(params.version, 64);
  if (ver) url.searchParams.set("ver", ver);
  const draft = clampParam(params.draftId, 128);
  if (draft) url.searchParams.set("draft", draft);
  if (params.action && ALLOWED_ACTIONS.has(params.action)) {
    url.searchParams.set("action", params.action);
  }
  const inspect = clampParam(params.inspect, 128);
  if (inspect) url.searchParams.set("inspect", inspect);
  const domain = clampParam(params.domain, 253);
  if (domain) url.searchParams.set("domain", domain);
  if (params.reason && ALLOWED_REASONS.has(params.reason)) {
    url.searchParams.set("reason", params.reason);
  }
  if (params.autoReask) url.searchParams.set("auto_reask", "1");
  const fromTs = clampParam(params.fromTs, 64);
  if (fromTs) url.searchParams.set("from_ts", fromTs);
  const toTs = clampParam(params.toTs, 64);
  if (toTs) url.searchParams.set("to_ts", toTs);
  const trace = clampParam(params.trace, 128);
  if (trace) url.searchParams.set("trace", trace);
  const trimmedReturn = params.returnUrl?.trim() ?? "";
  if (trimmedReturn.length > 0 && trimmedReturn.length <= MAX_RETURN_URL_LENGTH) {
    url.searchParams.set("return", trimmedReturn);
  }
  const lang = clampParam(params.lang, 16);
  if (lang) url.searchParams.set("lang", lang);
  return url.toString();
}

export function parseSuiteInboundContext(
  search: string | URLSearchParams,
  suiteCtx: OvptSuiteResolution,
): OvptSuiteInboundContext {
  const params = typeof search === "string" ? new URLSearchParams(search) : search;
  const rawFrom = params.get("from")?.trim().toLowerCase() ?? null;
  const from: OvptAppId | null =
    rawFrom && KNOWN_APP_IDS.has(rawFrom) ? (rawFrom as OvptAppId) : null;
  const rawReturn = params.get("return");
  const returnUrl = validateSuiteReturnUrl(rawReturn, suiteCtx, null);
  const rawAction = params.get("action")?.trim().toLowerCase() ?? null;
  const action: OvptSuiteAction | null =
    rawAction && ALLOWED_ACTIONS.has(rawAction) ? (rawAction as OvptSuiteAction) : null;
  const rawReason = params.get("reason")?.trim().toLowerCase() ?? null;
  const reason: OvptSuiteBlockReason | null =
    rawReason && ALLOWED_REASONS.has(rawReason) ? (rawReason as OvptSuiteBlockReason) : null;

  return {
    from,
    returnUrl,
    workspace: clampParam(params.get("ws"), 128),
    query: clampParam(params.get("q"), 500),
    docId: clampParam(params.get("doc"), 128),
    version: clampParam(params.get("ver"), 64),
    draftId: clampParam(params.get("draft"), 128),
    action,
    inspect: clampParam(params.get("inspect"), 128),
    domain: clampParam(params.get("domain"), 253),
    reason,
    autoReask: params.get("auto_reask") === "1",
    fromTs: clampParam(params.get("from_ts"), 64),
    toTs: clampParam(params.get("to_ts"), 64),
    trace: clampParam(params.get("trace"), 128),
    lang: clampParam(params.get("lang"), 16),
    aiguardResolved: clampParam(params.get("aiguard_resolved"), 64),
    aiguardRef: clampParam(params.get("aiguard_ref"), 128),
  };
}

export type AiGuardBlockKind =
  "egress" | "approval" | "model" | "quota" | "secret" | "simulate" | "kill" | "confined";

/**
 * LEV-09 (CROSS-L03): Canonical Unleash -> AI-Guard contextual block deep-link builder.
 */
export function buildAiGuardBlockDeepLink(
  suiteCtx: OvptSuiteResolution,
  options: {
    readonly kind: AiGuardBlockKind;
    readonly aiGuardBaseOverride?: string | null;
    readonly workspaceId?: string | null;
    readonly domain?: string | null;
    readonly inspect?: string | null;
    readonly query?: string | null;
    readonly returnUrl?: string | null;
    readonly lang?: string | null;
  },
): string | null {
  const base =
    sanitizeLaneOverrideUrl(options.aiGuardBaseOverride ?? undefined, suiteCtx.lane) ??
    suiteCtx.byId["ai-guard"];
  if (!base) return null;

  const currentHref =
    options.returnUrl ?? (typeof window !== "undefined" ? window.location.href : undefined);
  const common = {
    from: "unleash" as const,
    ...(options.workspaceId ? { workspace: options.workspaceId } : {}),
    ...(currentHref ? { returnUrl: currentHref } : {}),
    ...(options.lang ? { lang: options.lang } : {}),
  };

  switch (options.kind) {
    case "egress":
      return buildSuiteDeepLink(base, {
        ...common,
        path: "/egress",
        tab: "requests",
        action: "egress",
        reason: "egress",
        ...(options.domain ? { domain: options.domain } : {}),
      });
    case "approval":
      return buildSuiteDeepLink(base, {
        ...common,
        path: "/approvals",
        action: "approve",
        reason: "approval",
        ...(options.inspect ? { inspect: options.inspect } : {}),
      });
    case "model":
      return buildSuiteDeepLink(base, {
        ...common,
        path: "/providers",
        action: "model",
        reason: "model",
        ...(options.query ? { query: options.query } : {}),
      });
    case "quota":
      return buildSuiteDeepLink(base, {
        ...common,
        path: "/usage",
        action: "quota",
        reason: "quota",
      });
    case "secret":
      return buildSuiteDeepLink(base, {
        ...common,
        path: "/workspaces",
        action: "secret",
        reason: "secret",
        ...(options.workspaceId ? { inspect: options.workspaceId } : {}),
        ...(options.query ? { query: options.query } : {}),
      });
    case "simulate":
      return buildSuiteDeepLink(base, {
        ...common,
        path: "/simulator",
        action: "simulate",
        ...(options.domain ? { domain: options.domain } : {}),
      });
    case "kill":
      return buildSuiteDeepLink(base, {
        ...common,
        path: "/overview",
        action: "kill",
        reason: "kill",
        ...(options.inspect ? { inspect: options.inspect } : {}),
      });
    case "confined":
      return buildSuiteDeepLink(base, {
        ...common,
        path: "/workspaces",
        ...(options.workspaceId ? { inspect: options.workspaceId } : {}),
      });
  }
}

/**
 * LEV-16 (CROSS-L02): Canonical Unleash -> Scribe document deep-link builder.
 * Always passes ?from=unleash&doc=<id>&ws=<slug>&return=<href>&lang=<locale>.
 */
export function buildUnleashToScribeDeepLink(
  scribeBaseUrl: string | undefined | null,
  options: {
    readonly docId?: string | null;
    readonly workspace?: string | null;
    readonly query?: string | null;
    readonly action?: OvptSuiteAction;
    readonly returnUrl?: string | null;
    readonly lang?: string | null;
  },
): string | null {
  const safeBase = sanitizeOverrideUrl(scribeBaseUrl ?? undefined);
  if (!safeBase) return null;
  const docSegment = options.docId ? `/doc/${encodeURIComponent(options.docId)}` : "/";
  const currentHref =
    options.returnUrl ?? (typeof window !== "undefined" ? window.location.href : undefined);
  return buildSuiteDeepLink(safeBase, {
    path: docSegment,
    from: "unleash",
    ...(options.docId ? { docId: options.docId } : {}),
    ...(options.workspace ? { workspace: options.workspace } : {}),
    ...(options.query ? { query: options.query } : {}),
    ...(options.action ? { action: options.action } : {}),
    ...(currentHref ? { returnUrl: currentHref } : {}),
    ...(options.lang ? { lang: options.lang } : {}),
  });
}

/**
 * LEV-07 (CROSS-L06): Canonical Unleash -> Hector mission deliverable return deep-link.
 */
export function buildUnleashToHectorArtifactLink(
  suiteCtx: OvptSuiteResolution,
  options: {
    readonly missionId?: string | null;
    readonly workspace?: string | null;
    readonly title?: string | null;
    readonly returnUrl?: string | null;
    readonly lang?: string | null;
  },
): string | null {
  const base = suiteCtx.byId.hector;
  if (!base) return null;
  const currentHref =
    options.returnUrl ?? (typeof window !== "undefined" ? window.location.href : undefined);
  return buildSuiteDeepLink(base, {
    path: "/missions",
    from: "unleash",
    action: "attach",
    ...(options.missionId ? { inspect: options.missionId } : {}),
    ...(options.workspace ? { workspace: options.workspace } : {}),
    ...(options.title ? { query: options.title } : {}),
    ...(currentHref ? { returnUrl: currentHref } : {}),
    ...(options.lang ? { lang: options.lang } : {}),
  });
}

/**
 * LEV-18 (CROSS-L05): Canonical Unleash -> AIFM Skills Studio promotion deep-link.
 */
export function buildUnleashToAifmPromoteSkillLink(
  suiteCtx: OvptSuiteResolution,
  options: {
    readonly aifmBaseOverride?: string | null;
    readonly skillSlug: string;
    readonly version: string;
    readonly workspace?: string | null;
    readonly returnUrl?: string | null;
    readonly lang?: string | null;
  },
): string | null {
  const base =
    sanitizeLaneOverrideUrl(options.aifmBaseOverride ?? undefined, suiteCtx.lane) ??
    suiteCtx.byId.aifm;
  if (!base) return null;
  const currentHref =
    options.returnUrl ?? (typeof window !== "undefined" ? window.location.href : undefined);
  return buildSuiteDeepLink(base, {
    path: "/skills",
    from: "unleash",
    action: "publish",
    query: `${options.skillSlug}@${options.version}`,
    ...(options.workspace ? { workspace: options.workspace } : {}),
    ...(currentHref ? { returnUrl: currentHref } : {}),
    ...(options.lang ? { lang: options.lang } : {}),
  });
}
