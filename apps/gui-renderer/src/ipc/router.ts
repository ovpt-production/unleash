// SPDX-License-Identifier: Apache-2.0
import type { Destination } from "../components/ShellNavigation";
import { readWebBasePath, sanitizeWebBasePath } from "./webBridge";

export type { Destination };

export type ParsedUnleashRoute = {
  readonly destination: Destination;
  readonly itemId: string | null;
  readonly subView: string | null;
  readonly query: URLSearchParams;
  readonly canonicalPath: string;
  readonly wasLegacy: boolean;
};

export type UnleashRouteInput = {
  readonly destination: Destination;
  readonly itemId?: string | null;
  readonly subView?: string | null;
  readonly query?: URLSearchParams | Readonly<Record<string, string | null | undefined>>;
};

export type ParseUnleashRouteOptions = {
  readonly basePath?: string;
  readonly defaultToChat?: boolean;
};

const VALID_DESTINATIONS: ReadonlySet<string> = new Set<Destination>([
  "chat",
  "overview",
  "workflows",
  "automations",
  "conversations",
  "agents",
  "knowledge",
  "activity",
  "reports",
  "skills",
  "connectors",
  "workspaces",
  "settings",
]);

const DESTINATION_TITLES: Readonly<Record<Destination, string>> = {
  chat: "Chat",
  overview: "Vue d'ensemble",
  workflows: "Workflows",
  automations: "Automatisations",
  conversations: "Missions & Échanges",
  agents: "Agents",
  knowledge: "Connaissances",
  activity: "Activité et terminaux",
  reports: "Rapports",
  skills: "Compétences",
  connectors: "Connecteurs",
  workspaces: "Espaces de travail",
  settings: "Paramètres",
};

const VALID_SETTINGS_SUBVIEWS: ReadonlySet<string> = new Set([
  "models",
  "security",
  "security/guard",
  "security/secrets",
  "security/connectors",
  "capacity",
  "system",
  "system/backups",
  "system/display",
  "system/maintenance",
]);

const SETTINGS_SUBVIEW_ALIASES: Readonly<Record<string, string>> = {
  profiles: "models",
  budgets: "capacity",
  guard: "security/guard",
  guard_isolation: "security/guard",
  secrets: "security/secrets",
  connectors: "security/connectors",
  backups: "system/backups",
  display: "system/display",
  appearance: "system/display",
  accessibility: "system/display",
  maintenance: "system/maintenance",
  "security/guard_isolation": "security/guard",
  "system/accessibility": "system/display",
  "system/appearance": "system/display",
};

function isDestination(value: string): value is Destination {
  return VALID_DESTINATIONS.has(value);
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment);
}

function normalizeSettingsSubView(raw: string | null | undefined): string | null {
  if (!raw) {
    return null;
  }
  const cleaned = raw
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase();
  if (cleaned.length === 0) {
    return null;
  }
  if (VALID_SETTINGS_SUBVIEWS.has(cleaned)) {
    return cleaned;
  }
  return SETTINGS_SUBVIEW_ALIASES[cleaned] ?? null;
}

function normalizeQuery(
  input?: URLSearchParams | Readonly<Record<string, string | null | undefined>>,
): URLSearchParams {
  const params = new URLSearchParams();
  if (!input) {
    return params;
  }
  if (input instanceof URLSearchParams) {
    input.forEach((value, key) => {
      if (key !== "view" && key !== "space") {
        params.append(key, value);
      }
    });
    return params;
  }
  for (const [key, value] of Object.entries(input)) {
    if (key === "view" || key === "space") {
      continue;
    }
    if (typeof value === "string" && value.length > 0) {
      params.set(key, value);
    }
  }
  return params;
}

function stripBasePath(pathname: string, basePath: string): string {
  const normalizedPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
  if (!basePath) {
    return normalizedPath;
  }
  if (normalizedPath === basePath) {
    return "/";
  }
  if (normalizedPath.startsWith(`${basePath}/`)) {
    return normalizedPath.slice(basePath.length);
  }
  return normalizedPath;
}

function buildRelativeCanonicalPath(route: {
  readonly destination: Destination;
  readonly itemId?: string | null;
  readonly subView?: string | null;
}): string {
  const itemId =
    typeof route.itemId === "string" && route.itemId.trim().length > 0 ? route.itemId.trim() : null;
  const subView =
    typeof route.subView === "string" && route.subView.trim().length > 0
      ? route.subView.trim()
      : null;

  switch (route.destination) {
    case "chat":
      return itemId ? `/chat/${encodeSegment(itemId)}` : "/chat";
    case "overview":
      return "/overview";
    case "workflows":
      if (subView === "runs") {
        return itemId ? `/workflows/runs/${encodeSegment(itemId)}` : "/workflows/runs";
      }
      if (subView === "drafts" || subView === "new") {
        return `/workflows/${subView}`;
      }
      return itemId ? `/workflows/${encodeSegment(itemId)}` : "/workflows";
    case "automations":
      return itemId ? `/automations/${encodeSegment(itemId)}` : "/automations";
    case "conversations":
      return itemId ? `/conversations/${encodeSegment(itemId)}` : "/conversations";
    case "agents":
      return itemId ? `/agents/${encodeSegment(itemId)}` : "/agents";
    case "knowledge":
      return "/knowledge";
    case "activity":
      if (subView === "terminals") {
        return itemId ? `/activity/terminals/${encodeSegment(itemId)}` : "/activity/terminals";
      }
      return "/activity";
    case "reports":
      return itemId ? `/reports/${encodeSegment(itemId)}` : "/reports";
    case "skills":
      return itemId ? `/skills/${encodeSegment(itemId)}` : "/skills";
    case "connectors":
      return itemId ? `/connectors/${encodeSegment(itemId)}` : "/connectors";
    case "workspaces":
      return itemId ? `/workspaces/${encodeSegment(itemId)}` : "/workspaces";
    case "settings": {
      const normalizedSubView = normalizeSettingsSubView(subView);
      return normalizedSubView ? `/settings/${normalizedSubView}` : "/settings";
    }
  }
}

const DESTINATION_ALIASES: Readonly<Record<string, Destination>> = {
  studio: "skills",
};

function parseSegments(
  segments: readonly string[],
  defaultDestination: Destination,
): {
  readonly destination: Destination;
  readonly itemId: string | null;
  readonly subView: string | null;
} | null {
  const rawHead = segments[0]?.toLowerCase();
  if (!rawHead) {
    return { destination: defaultDestination, itemId: null, subView: null };
  }
  const head = DESTINATION_ALIASES[rawHead] ?? rawHead;
  if (!isDestination(head)) {
    return null;
  }

  const second = segments[1] ? decodeSegment(segments[1]) : null;
  const third = segments[2] ? decodeSegment(segments[2]) : null;

  switch (head) {
    case "chat":
    case "automations":
    case "conversations":
    case "agents":
    case "reports":
    case "skills":
    case "connectors":
    case "workspaces":
      return { destination: head, itemId: second, subView: null };
    case "overview":
    case "knowledge":
      return { destination: head, itemId: null, subView: null };
    case "workflows":
      if (second === "runs") {
        return { destination: "workflows", itemId: third, subView: "runs" };
      }
      if (second === "drafts" || second === "new") {
        return { destination: "workflows", itemId: null, subView: second };
      }
      return { destination: "workflows", itemId: second, subView: null };
    case "activity":
      if (second === "terminals") {
        return { destination: "activity", itemId: third, subView: "terminals" };
      }
      return { destination: "activity", itemId: null, subView: null };
    case "settings": {
      const subParts = segments.slice(1).map((segment) => decodeSegment(segment).toLowerCase());
      const normalizedSubView = normalizeSettingsSubView(subParts.join("/"));
      return { destination: "settings", itemId: null, subView: normalizedSubView };
    }
  }
}

function extractLegacyTarget(
  rawSearch: string,
  rawHash: string,
  defaultDestination: Destination,
): {
  readonly destination: Destination;
  readonly itemId: string | null;
  readonly subView: string | null;
  readonly extraQuery: URLSearchParams;
} | null {
  const searchParams = new URLSearchParams(
    rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch,
  );
  const querySpace = searchParams.get("space") ?? searchParams.get("view");
  if (querySpace !== null && querySpace.trim().length > 0) {
    const cleanedSegments = querySpace
      .trim()
      .replace(/^\/+|\/+$/g, "")
      .split("/")
      .filter(Boolean);
    const parsed = parseSegments(cleanedSegments, defaultDestination);
    if (parsed) {
      const extraQuery = new URLSearchParams(searchParams);
      extraQuery.delete("space");
      extraQuery.delete("view");
      return { ...parsed, extraQuery };
    }
  }

  const trimmedHash = rawHash.startsWith("#") ? rawHash.slice(1).trim() : rawHash.trim();
  if (trimmedHash.length === 0) {
    return null;
  }

  // Ignore internal loopback launch token fragment managed by webBridge.ts.
  if (trimmedHash.startsWith("unleash_launch=")) {
    return null;
  }

  if (trimmedHash.includes("=")) {
    const hashParams = new URLSearchParams(trimmedHash);
    const hashTarget = hashParams.get("view") ?? hashParams.get("space");
    if (hashTarget !== null && hashTarget.trim().length > 0) {
      const cleanedSegments = hashTarget
        .trim()
        .replace(/^\/+|\/+$/g, "")
        .split("/")
        .filter(Boolean);
      const parsed = parseSegments(cleanedSegments, defaultDestination);
      if (parsed) {
        const extraQuery = new URLSearchParams(searchParams);
        extraQuery.delete("space");
        extraQuery.delete("view");
        hashParams.forEach((value, key) => {
          if (key !== "view" && key !== "space" && key !== "unleash_launch") {
            extraQuery.set(key, value);
          }
        });
        return { ...parsed, extraQuery };
      }
    }
    return null;
  }

  const hashPathOnly = trimmedHash.split("?")[0] ?? "";
  const hashQueryRaw = trimmedHash.includes("?")
    ? trimmedHash.slice(trimmedHash.indexOf("?") + 1)
    : "";
  const cleanedSegments = hashPathOnly
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean);
  const parsed = parseSegments(cleanedSegments, defaultDestination);
  if (!parsed) {
    return null;
  }
  const extraQuery = new URLSearchParams(searchParams);
  extraQuery.delete("space");
  extraQuery.delete("view");
  if (hashQueryRaw.length > 0) {
    const hashSearch = new URLSearchParams(hashQueryRaw);
    hashSearch.forEach((value, key) => {
      if (key !== "view" && key !== "space") {
        extraQuery.set(key, value);
      }
    });
  }
  return { ...parsed, extraQuery };
}

export function parseUnleashRoute(
  locationLike?: Pick<Location, "pathname" | "search" | "hash"> | null,
  options?: ParseUnleashRouteOptions,
): ParsedUnleashRoute {
  const loc =
    locationLike ??
    (typeof window !== "undefined" ? window.location : { pathname: "/", search: "", hash: "" });
  const resolvedBasePath =
    options?.basePath !== undefined ? sanitizeWebBasePath(options.basePath) : readWebBasePath();
  const defaultDestination: Destination = options?.defaultToChat ? "chat" : "overview";

  const legacy = extractLegacyTarget(loc.search, loc.hash, defaultDestination);
  if (legacy) {
    const canonicalPath = buildRelativeCanonicalPath(legacy);
    return {
      destination: legacy.destination,
      itemId: legacy.itemId,
      subView: legacy.subView,
      query: legacy.extraQuery,
      canonicalPath,
      wasLegacy: true,
    };
  }

  const relativePathname = stripBasePath(loc.pathname, resolvedBasePath);
  const segments = relativePathname
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean);

  const parsed = parseSegments(segments, defaultDestination) ?? {
    destination: defaultDestination,
    itemId: null,
    subView: null,
  };

  const query = normalizeQuery(new URLSearchParams(loc.search));
  const canonicalPath = buildRelativeCanonicalPath(parsed);

  return {
    destination: parsed.destination,
    itemId: parsed.itemId,
    subView: parsed.subView,
    query,
    canonicalPath,
    wasLegacy: false,
  };
}

export function buildCanonicalUrl(route: UnleashRouteInput, basePath?: string): string {
  const resolvedBasePath =
    basePath !== undefined ? sanitizeWebBasePath(basePath) : readWebBasePath();
  const canonicalPath = buildRelativeCanonicalPath(route);
  const query = normalizeQuery(route.query);
  const queryString = query.toString();
  const fullPath = `${resolvedBasePath}${canonicalPath}`;
  return queryString.length > 0 ? `${fullPath}?${queryString}` : fullPath;
}

export function pushUnleashRoute(
  route: UnleashRouteInput,
  basePath?: string,
  historyLike: Pick<History, "pushState"> | null = typeof window !== "undefined"
    ? window.history
    : null,
  locationLike: Pick<Location, "pathname" | "search" | "hash"> | null = typeof window !==
  "undefined"
    ? window.location
    : null,
): string {
  const url = buildCanonicalUrl(route, basePath);
  const currentUrl = locationLike
    ? `${locationLike.pathname}${locationLike.search}${locationLike.hash}`
    : null;
  if (historyLike && currentUrl !== url) {
    historyLike.pushState(null, "", url);
  }
  return url;
}

export function replaceUnleashRoute(
  route: UnleashRouteInput,
  basePath?: string,
  historyLike: Pick<History, "replaceState"> | null = typeof window !== "undefined"
    ? window.history
    : null,
): string {
  const url = buildCanonicalUrl(route, basePath);
  if (historyLike) {
    historyLike.replaceState(null, "", url);
  }
  return url;
}

export function formatUnleashPageTitle(destination?: Destination | null): string {
  if (!destination) {
    return "OVPT · Unleash";
  }
  const label = DESTINATION_TITLES[destination];
  return `OVPT · Unleash — ${label}`;
}
