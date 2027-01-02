// SPDX-License-Identifier: Apache-2.0
import type { Destination } from "../components/ShellNavigation";
import type { NavigationTarget } from "./navigationTarget";
import { readWebBasePath, sanitizeWebBasePath } from "./webBridge";
import { t } from "../i18n";

export type { Destination };

export type ParsedUnleashRoute = {
  readonly destination: Destination;
  readonly itemId: string | null;
  readonly subView: string | null;
  readonly query: URLSearchParams;
  readonly canonicalPath: string;
  readonly wasLegacy: boolean;
  readonly notFound: boolean;
  readonly unknownPath: string | null;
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
  get overview() {
    return t("ui.ipc.router.vue_d_ensemble_23bca7");
  },
  workflows: "Workflows",
  get automations() {
    return t("nav.dest.automations");
  },
  get conversations() {
    return t("ui.ipc.router.missions_echanges_436dcd");
  },
  agents: "Agents",
  get knowledge() {
    return t("ui.ipc.router.connaissances_ca209b");
  },
  get activity() {
    return t("shell.activityHeading");
  },
  get reports() {
    return t("ui.ipc.router.rapports_db7d9f");
  },
  get skills() {
    return t("nav.enterprise.skills");
  },
  get connectors() {
    return t("nav.dest.connectors");
  },
  get workspaces() {
    return t("ui.ipc.router.espaces_de_travail_4ec862");
  },
  get settings() {
    return t("ui.ipc.router.parametres_ef8f01");
  },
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

const SETTINGS_SUBVIEW_ALIASES: ReadonlyMap<string, string> = new Map([
  ["profiles", "models"],
  ["budgets", "capacity"],
  ["guard", "security/guard"],
  ["guard_isolation", "security/guard"],
  ["secrets", "security/secrets"],
  ["connectors", "security/connectors"],
  ["backups", "system/backups"],
  ["display", "system/display"],
  ["appearance", "system/display"],
  ["accessibility", "system/display"],
  ["maintenance", "system/maintenance"],
  ["security/guard_isolation", "security/guard"],
  ["system/accessibility", "system/display"],
  ["system/appearance", "system/display"],
]);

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
  return SETTINGS_SUBVIEW_ALIASES.get(cleaned) ?? null;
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

const RESERVED_WORKFLOW_SEGMENTS: ReadonlySet<string> = new Set([
  "runs",
  "drafts",
  "automations",
  "new",
  "timeline",
  "item",
]);

const RESERVED_ITEM_MARKER: ReadonlySet<string> = new Set(["item"]);

function buildItemSegments(
  base: string,
  itemId: string,
  reservedSegments: ReadonlySet<string> = RESERVED_ITEM_MARKER,
): string {
  // AUI-3051 : isoler les identifiants portant un nom réservé de sous-vue (insensible à la casse) sous /item/.
  // AUI-3048 : les identifiants contenant des points (ex. wf.palier1.debutant, skill.audit-secu)
  // conservent le chemin canonique UX-30 grâce au fallback SPA d'assets.rs sur les préfixes applicatifs.
  if (reservedSegments.has(itemId.toLowerCase())) {
    return `${base}/item/${encodeSegment(itemId)}`;
  }
  return `${base}/${encodeSegment(itemId)}`;
}

function parseOptionalItemTail(tail: readonly string[]): string | null | undefined {
  if (tail.length === 0) {
    return null;
  }
  const first = tail[0];
  if (first === undefined) {
    return null;
  }
  if (first === "item") {
    const idSeg = tail[1];
    if (!idSeg) {
      return undefined;
    }
    if (tail.length === 2 || (tail.length === 3 && tail[2] === "view")) {
      return decodeSegment(idSeg);
    }
    return undefined;
  }
  if (tail.length === 1) {
    return decodeSegment(first);
  }
  return undefined;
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
      return itemId ? buildItemSegments("/chat", itemId) : "/chat";
    case "overview":
      return "/overview";
    case "workflows":
      if (subView === "runs") {
        return itemId ? buildItemSegments("/workflows/runs", itemId) : "/workflows/runs";
      }
      if (
        subView === "drafts" ||
        subView === "automations" ||
        subView === "new" ||
        subView === "timeline"
      ) {
        return `/workflows/${subView}`;
      }
      return itemId
        ? buildItemSegments("/workflows", itemId, RESERVED_WORKFLOW_SEGMENTS)
        : "/workflows";
    case "automations":
      return itemId ? buildItemSegments("/automations", itemId) : "/automations";
    case "conversations":
      return itemId ? buildItemSegments("/conversations", itemId) : "/conversations";
    case "agents":
      return itemId ? buildItemSegments("/agents", itemId) : "/agents";
    case "knowledge":
      return "/knowledge";
    case "activity":
      if (subView === "terminals") {
        return itemId ? buildItemSegments("/activity/terminals", itemId) : "/activity/terminals";
      }
      return "/activity";
    case "reports":
      return itemId ? buildItemSegments("/reports", itemId) : "/reports";
    case "skills":
      return itemId ? buildItemSegments("/skills", itemId) : "/skills";
    case "connectors":
      return itemId ? buildItemSegments("/connectors", itemId) : "/connectors";
    case "workspaces":
      return itemId ? buildItemSegments("/workspaces", itemId) : "/workspaces";
    case "settings": {
      const normalizedSubView = normalizeSettingsSubView(subView);
      return normalizedSubView ? `/settings/${normalizedSubView}` : "/settings";
    }
  }
}

const DESTINATION_ALIASES: ReadonlyMap<string, Destination> = new Map([
  ["studio", "skills"],
  ["projects", "workspaces"],
]);

function parseSegments(
  segments: readonly string[],
  defaultDestination: Destination,
): {
  readonly destination: Destination;
  readonly itemId: string | null;
  readonly subView: string | null;
  readonly usedAlias: boolean;
} | null {
  const rawHead = segments[0]?.toLowerCase();
  if (!rawHead) {
    return { destination: defaultDestination, itemId: null, subView: null, usedAlias: false };
  }
  const aliasTarget = DESTINATION_ALIASES.get(rawHead);
  const head = aliasTarget ?? rawHead;
  const usedAlias = aliasTarget !== undefined;
  if (!isDestination(head)) {
    return null;
  }

  const tail = segments.slice(1);
  const second = tail[0] ? decodeSegment(tail[0]) : null;

  switch (head) {
    case "chat":
    case "automations":
    case "conversations":
    case "agents":
    case "reports":
    case "skills":
    case "connectors":
    case "workspaces": {
      const itemId = parseOptionalItemTail(tail);
      if (itemId === undefined) {
        return null;
      }
      return { destination: head, itemId, subView: null, usedAlias };
    }
    case "overview":
    case "knowledge":
      if (tail.length > 0) {
        return null;
      }
      return { destination: head, itemId: null, subView: null, usedAlias };
    case "workflows": {
      if (tail.length === 0) {
        return { destination: "workflows", itemId: null, subView: null, usedAlias };
      }
      const secondLower = second?.toLowerCase() ?? null;
      if (secondLower === "runs") {
        const runId = parseOptionalItemTail(tail.slice(1));
        if (runId === undefined) {
          return null;
        }
        return { destination: "workflows", itemId: runId, subView: "runs", usedAlias };
      }
      if (
        secondLower === "drafts" ||
        secondLower === "automations" ||
        secondLower === "new" ||
        secondLower === "timeline"
      ) {
        if (tail.length > 1) {
          return null;
        }
        return { destination: "workflows", itemId: null, subView: secondLower, usedAlias };
      }
      const itemId = parseOptionalItemTail(tail);
      if (itemId === undefined) {
        return null;
      }
      return { destination: "workflows", itemId, subView: null, usedAlias };
    }
    case "activity": {
      if (tail.length === 0) {
        return { destination: "activity", itemId: null, subView: null, usedAlias };
      }
      if (second === "terminals") {
        const terminalId = parseOptionalItemTail(tail.slice(1));
        if (terminalId === undefined) {
          return null;
        }
        return { destination: "activity", itemId: terminalId, subView: "terminals", usedAlias };
      }
      return null;
    }
    case "settings": {
      if (tail.length === 0) {
        return { destination: "settings", itemId: null, subView: null, usedAlias };
      }
      const subParts = tail.map((segment) => decodeSegment(segment).toLowerCase());
      const normalizedSubView = normalizeSettingsSubView(subParts.join("/"));
      if (!normalizedSubView) {
        return null;
      }
      return { destination: "settings", itemId: null, subView: normalizedSubView, usedAlias };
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

  // AUI-3050 : séparer d'abord chemin et requête de fragment (ex. #skills/sk-1?filter=recent)
  // avant de tester le format historique clé=valeur (#view=...&q=...).
  const questionIdx = trimmedHash.indexOf("?");
  if (questionIdx === -1 && trimmedHash.includes("=")) {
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

  const hashPathOnly = questionIdx === -1 ? trimmedHash : trimmedHash.slice(0, questionIdx);
  const hashQueryRaw = questionIdx === -1 ? "" : trimmedHash.slice(questionIdx + 1);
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
      if (key !== "view" && key !== "space" && key !== "unleash_launch") {
        extraQuery.set(key, value);
      }
    });
  }
  return { ...parsed, extraQuery };
}

function promoteLegacyWorkflowTab(
  parsed: {
    readonly destination: Destination;
    readonly itemId: string | null;
    readonly subView: string | null;
  },
  query: URLSearchParams,
): {
  readonly destination: Destination;
  readonly itemId: string | null;
  readonly subView: string | null;
  readonly promoted: boolean;
} {
  if (
    parsed.destination === "workflows" &&
    parsed.subView === null &&
    parsed.itemId === null &&
    query.get("tab") === "timeline"
  ) {
    query.delete("tab");
    return { destination: "workflows", itemId: null, subView: "timeline", promoted: true };
  }
  return { ...parsed, promoted: false };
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
    const promoted = promoteLegacyWorkflowTab(legacy, legacy.extraQuery);
    const canonicalPath = buildRelativeCanonicalPath(promoted);
    return {
      destination: promoted.destination,
      itemId: promoted.itemId,
      subView: promoted.subView,
      query: legacy.extraQuery,
      canonicalPath,
      wasLegacy: true,
      notFound: false,
      unknownPath: null,
    };
  }

  const relativePathname = stripBasePath(loc.pathname, resolvedBasePath);
  const segments = relativePathname
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean);

  const parsedMatch = parseSegments(segments, defaultDestination);
  const notFound = parsedMatch === null && segments.length > 0;
  const resolvedBase = parsedMatch ?? {
    destination: defaultDestination,
    itemId: null,
    subView: null,
  };

  const query = normalizeQuery(new URLSearchParams(loc.search));
  const promoted = promoteLegacyWorkflowTab(resolvedBase, query);
  const canonicalPath = buildRelativeCanonicalPath(promoted);

  return {
    destination: promoted.destination,
    itemId: promoted.itemId,
    subView: promoted.subView,
    query,
    canonicalPath,
    wasLegacy: promoted.promoted || (parsedMatch?.usedAlias ?? false),
    notFound,
    unknownPath: notFound ? relativePathname : null,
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

/**
 * AUI-3451 : préserve le paramètre `?demo=...` entre navigation ordinaire et liens `href` du rail.
 */
const PRESERVED_NAV_QUERY_KEYS = [
  "demo",
  "lang",
  "from",
  "action",
  "inspect",
  "ws",
  "return",
] as const;

export function readDemoPreserveQuery(search?: string | null): URLSearchParams | undefined {
  const rawSearch =
    search !== undefined && search !== null
      ? search
      : typeof window !== "undefined"
        ? window.location.search
        : "";
  if (!rawSearch) {
    return undefined;
  }
  const current = new URLSearchParams(rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch);
  const preserved = new URLSearchParams();
  let hasAny = false;
  for (const key of PRESERVED_NAV_QUERY_KEYS) {
    const value = current.get(key);
    if (value) {
      preserved.set(key, value);
      hasAny = true;
    }
  }
  return hasAny ? preserved : undefined;
}

export type RestoredRouteTarget = {
  readonly target: NavigationTarget;
  readonly fromRouteWithoutProject: boolean;
};

/**
 * AUI-3392 : convertit un identifiant issu d'un chemin canonique (`/workflows/runs/:id`,
 * `/workflows/:id`, `/conversations/:id`, `/reports/:id`, `/workspaces/:id`) en `NavigationTarget`
 * exploitable au montage comme lors d'un retour ou d'une avance navigateur (`popstate`).
 */
export function routeToNavigationTarget(
  route: ParsedUnleashRoute,
  options: {
    readonly fallbackProjectId: string | null;
    readonly nonce: number;
  },
): RestoredRouteTarget | null {
  if (route.notFound || route.itemId === null) {
    return null;
  }
  const trimmedItemId = route.itemId.trim();
  if (trimmedItemId.length === 0) {
    return null;
  }
  const rawProject =
    route.query.get("project") ?? route.query.get("runProject") ?? route.query.get("draftProject");
  const explicitProjectId =
    rawProject !== null && rawProject.trim().length > 0 ? rawProject.trim() : null;
  const projectId = explicitProjectId ?? options.fallbackProjectId;
  const fromRouteWithoutProject = explicitProjectId === null;

  switch (route.destination) {
    case "workflows":
      if (route.subView === "runs") {
        return {
          target: { kind: "run", id: trimmedItemId, projectId, nonce: options.nonce },
          fromRouteWithoutProject,
        };
      }
      if (route.subView === null) {
        const rawVersion = route.query.get("workflowVersion");
        const workflowVersionId =
          rawVersion !== null && rawVersion.trim().length > 0 ? rawVersion.trim() : null;
        return {
          target: {
            kind: "workflow",
            id: trimmedItemId,
            projectId,
            nonce: options.nonce,
            ...(workflowVersionId ? { workflowVersionId } : {}),
          },
          fromRouteWithoutProject,
        };
      }
      return null;
    case "conversations":
      return {
        target: { kind: "mission", id: trimmedItemId, projectId, nonce: options.nonce },
        fromRouteWithoutProject,
      };
    case "reports":
      return {
        target: { kind: "report", id: trimmedItemId, projectId, nonce: options.nonce },
        fromRouteWithoutProject,
      };
    case "workspaces":
      return {
        target: { kind: "workspace", id: trimmedItemId, projectId, nonce: options.nonce },
        fromRouteWithoutProject,
      };
    default:
      return null;
  }
}
