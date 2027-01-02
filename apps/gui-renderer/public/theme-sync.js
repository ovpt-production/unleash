/* OVPT Design System v2 — Cross-Subdomain Theme Synchronization (UX-05)
 * Default preference: "light" when neither cookie nor localStorage is set.
 * Supported preferences: "light" | "dark" | "system".
 * Syncs across *.qa.k8s.home.arpa, *.dev.k8s.home.arpa, *.demo.ovpt.ai, *.ovpt.test
 * via shared cookie `ovpt_theme`, localStorage + storage event, matchMedia listener,
 * and origin-validated postMessage bridge for iframes (Safari).
 * Airgap-safe: zero external URLs, UMD + window.OvptTheme global.
 */
(function (root, factory) {
  if (typeof module === "object" && typeof module.exports === "object") {
    module.exports = factory();
  } else if (typeof define === "function" && define.amd) {
    define([], factory);
  } else {
    root.OvptTheme = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : this, function () {
  "use strict";

  var COOKIE_NAME = "ovpt_theme";
  var STORAGE_KEY = "ovpt_theme";
  var MESSAGE_TYPE = "ovpt:theme";
  var MAX_AGE_SECONDS = 31536000;
  var DEFAULT_PREFERENCE = "light";

  var SHARED_COOKIE_SUFFIXES = [
    "qa.k8s.home.arpa",
    "dev.k8s.home.arpa",
    "demo.ovpt.ai",
    "ovpt.test"
  ];

  var ALLOWED_ORIGIN_HOST_RE = /^([a-z0-9-]+\.)*(qa\.k8s\.home\.arpa|dev\.k8s\.home\.arpa|demo\.ovpt\.ai|ovpt\.test)$/i;
  var IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;

  var listeners = [];
  var initialized = false;
  var currentPreference = DEFAULT_PREFERENCE;
  var currentTheme = "light";
  var mediaQueryList = null;

  function isValidPreference(value) {
    return value === "light" || value === "dark" || value === "system";
  }

  function resolveCookieDomain(hostname) {
    if (!hostname || typeof hostname !== "string") {
      return null;
    }
    var host = hostname.trim().toLowerCase().replace(/\.$/, "");
    if (!host || host === "localhost" || host.indexOf(":") !== -1 || IPV4_RE.test(host)) {
      return null;
    }
    for (var i = 0; i < SHARED_COOKIE_SUFFIXES.length; i += 1) {
      var suffix = SHARED_COOKIE_SUFFIXES[i];
      if (host === suffix || host.slice(-(suffix.length + 1)) === "." + suffix) {
        return "." + suffix;
      }
    }
    return null;
  }

  function isAllowedOrigin(origin) {
    if (!origin || typeof origin !== "string" || origin === "null") {
      return false;
    }
    if (typeof window !== "undefined" && window.location && origin === window.location.origin) {
      return true;
    }
    try {
      var parsed = new URL(origin);
      var host = parsed.hostname.toLowerCase();
      if (parsed.protocol === "https:") {
        return ALLOWED_ORIGIN_HOST_RE.test(host);
      }
      if (parsed.protocol === "http:") {
        return host === "localhost" || host === "127.0.0.1";
      }
      return false;
    } catch (_err) {
      return false;
    }
  }

  function readCookie() {
    if (typeof document === "undefined") {
      return null;
    }
    try {
      var raw = document.cookie;
      if (typeof raw !== "string") {
        return null;
      }
      var match = /(?:^|;\s*)ovpt_theme=(light|dark|system)(?:;|$)/.exec(raw);
      return match ? match[1] : null;
    } catch (_err) {
      return null;
    }
  }

  function writeCookie(preference) {
    if (typeof document === "undefined") {
      return;
    }
    try {
      var parts = [
        COOKIE_NAME + "=" + encodeURIComponent(preference),
        "Path=/",
        "SameSite=Lax",
        "Max-Age=" + String(MAX_AGE_SECONDS)
      ];
      if (typeof window !== "undefined" && window.location) {
        var domain = resolveCookieDomain(window.location.hostname);
        if (domain) {
          parts.push("Domain=" + domain);
        }
        if (window.location.protocol === "https:") {
          parts.push("Secure");
        }
      }
      document.cookie = parts.join("; ");
    } catch (_err) {
      // Ignore cookie write errors in restricted contexts.
    }
  }

  function readStorage() {
    if (typeof window === "undefined") {
      return null;
    }
    try {
      var value = window.localStorage.getItem(STORAGE_KEY);
      return isValidPreference(value) ? value : null;
    } catch (_err) {
      return null;
    }
  }

  function writeStorage(preference) {
    if (typeof window === "undefined") {
      return;
    }
    try {
      window.localStorage.setItem(STORAGE_KEY, preference);
    } catch (_err) {
      // Ignore storage quota or private-mode access errors.
    }
  }

  function getSystemTheme() {
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }
    return "light";
  }

  function resolveTheme(preference) {
    if (preference === "dark") {
      return "dark";
    }
    if (preference === "system") {
      return getSystemTheme();
    }
    return "light";
  }

  var THEME_COLOR_LIGHT = "#F8FAFC";
  var THEME_COLOR_DARK = "#0B0F14";

  function updateThemeColorMeta(preference, resolvedTheme) {
    if (typeof document === "undefined") {
      return;
    }
    var resolvedColor = resolvedTheme === "dark" ? THEME_COLOR_DARK : THEME_COLOR_LIGHT;
    var metas = document.querySelectorAll('meta[name="theme-color"]');
    if (metas.length === 0) {
      if (document.head) {
        var created = document.createElement("meta");
        created.setAttribute("name", "theme-color");
        created.setAttribute("content", resolvedColor);
        document.head.appendChild(created);
      }
      return;
    }
    for (var i = 0; i < metas.length; i += 1) {
      var tag = metas[i];
      var media = (tag.getAttribute("media") || "").trim();
      var targetColor = resolvedColor;
      if (preference === "system") {
        if (media.indexOf("prefers-color-scheme: dark") !== -1) {
          targetColor = THEME_COLOR_DARK;
        } else if (media.indexOf("prefers-color-scheme: light") !== -1) {
          targetColor = THEME_COLOR_LIGHT;
        }
      }
      if (tag.getAttribute("content") !== targetColor) {
        tag.setAttribute("content", targetColor);
      }
    }
  }

  function updateColorSchemeMeta(preference, resolvedTheme) {
    if (typeof document === "undefined") {
      return;
    }
    var content = preference === "system" ? "light dark" : resolvedTheme;
    var meta = document.querySelector('meta[name="color-scheme"]');
    if (!meta && document.head) {
      meta = document.createElement("meta");
      meta.setAttribute("name", "color-scheme");
      document.head.appendChild(meta);
    }
    if (meta && meta.getAttribute("content") !== content) {
      meta.setAttribute("content", content);
    }
    updateThemeColorMeta(preference, resolvedTheme);
  }

  function notifySubscribers() {
    var snapshot = { theme: currentTheme, preference: currentPreference };
    var activeListeners = listeners.slice();
    for (var i = 0; i < activeListeners.length; i += 1) {
      try {
        activeListeners[i](snapshot);
      } catch (_err) {
        // Isolate subscriber exceptions.
      }
    }
  }

  function broadcastFrames(preference, theme) {
    if (typeof window === "undefined") {
      return;
    }
    var payload = {
      type: MESSAGE_TYPE,
      theme: theme,
      preference: preference
    };

    try {
      if (window.parent && window.parent !== window && typeof document !== "undefined" && document.referrer) {
        var parentOrigin = new URL(document.referrer).origin;
        if (isAllowedOrigin(parentOrigin)) {
          window.parent.postMessage(payload, parentOrigin);
        }
      }
    } catch (_err) {
      // Ignore cross-origin parent inspection failures.
    }

    if (typeof document === "undefined") {
      return;
    }
    try {
      var frames = document.querySelectorAll("iframe[src]");
      for (var i = 0; i < frames.length; i += 1) {
        var frame = frames[i];
        if (!frame.contentWindow) {
          continue;
        }
        try {
          var targetOrigin = new URL(frame.src, window.location.href).origin;
          if (isAllowedOrigin(targetOrigin)) {
            frame.contentWindow.postMessage(payload, targetOrigin);
          }
        } catch (_frameErr) {
          // Ignore invalid iframe src URLs.
        }
      }
    } catch (_err) {
      // Ignore DOM access issues.
    }
  }

  function applyTheme(preference, options) {
    var opts = options || {};
    var nextPref = isValidPreference(preference) ? preference : DEFAULT_PREFERENCE;
    var nextTheme = resolveTheme(nextPref);
    var changed = nextPref !== currentPreference || nextTheme !== currentTheme;

    currentPreference = nextPref;
    currentTheme = nextTheme;

    if (typeof document !== "undefined" && document.documentElement) {
      var rootEl = document.documentElement;
      if (rootEl.dataset.theme !== nextTheme) {
        rootEl.dataset.theme = nextTheme;
      }
      if (rootEl.dataset.themePreference !== nextPref) {
        rootEl.dataset.themePreference = nextPref;
      }
      updateColorSchemeMeta(nextPref, nextTheme);
    }

    if (opts.persist) {
      writeCookie(nextPref);
      writeStorage(nextPref);
    }

    if (opts.broadcast) {
      broadcastFrames(nextPref, nextTheme);
    }

    if (changed || opts.forceNotify) {
      notifySubscribers();
    }

    return { theme: currentTheme, preference: currentPreference };
  }

  function detectStoredPreference() {
    var fromCookie = readCookie();
    if (isValidPreference(fromCookie)) {
      return fromCookie;
    }
    var fromStorage = readStorage();
    if (isValidPreference(fromStorage)) {
      return fromStorage;
    }
    return DEFAULT_PREFERENCE;
  }

  function handleStorageEvent(event) {
    if (!event || event.key !== STORAGE_KEY) {
      return;
    }
    var nextPref = isValidPreference(event.newValue) ? event.newValue : DEFAULT_PREFERENCE;
    writeCookie(nextPref);
    applyTheme(nextPref, { persist: false, broadcast: false });
  }

  function handleMediaChange() {
    // Only react to OS changes when preference is explicitly "system".
    // Never overwrite an explicit "light" or "dark" user choice.
    if (currentPreference === "system") {
      applyTheme("system", { persist: false, broadcast: true });
    }
  }

  function handlePostMessage(event) {
    if (!event || !isAllowedOrigin(event.origin)) {
      return;
    }
    var data = event.data;
    if (!data || typeof data !== "object" || data.type !== MESSAGE_TYPE) {
      return;
    }
    var nextPref = isValidPreference(data.preference)
      ? data.preference
      : isValidPreference(data.theme)
        ? data.theme
        : null;
    if (!nextPref) {
      return;
    }
    if (nextPref === currentPreference && resolveTheme(nextPref) === currentTheme) {
      return;
    }
    writeCookie(nextPref);
    writeStorage(nextPref);
    applyTheme(nextPref, { persist: false, broadcast: false });
  }

  function init() {
    var stored = detectStoredPreference();
    if (typeof window !== "undefined" && !initialized) {
      initialized = true;
      window.addEventListener("storage", handleStorageEvent);
      window.addEventListener("message", handlePostMessage);
      if (typeof window.matchMedia === "function") {
        mediaQueryList = window.matchMedia("(prefers-color-scheme: dark)");
        if (typeof mediaQueryList.addEventListener === "function") {
          mediaQueryList.addEventListener("change", handleMediaChange);
        } else if (typeof mediaQueryList.addListener === "function") {
          mediaQueryList.addListener(handleMediaChange);
        }
      }
    }
    return applyTheme(stored, { persist: false, broadcast: false, forceNotify: false });
  }

  function getPreference() {
    if (!initialized && typeof document !== "undefined") {
      currentPreference = detectStoredPreference();
      currentTheme = resolveTheme(currentPreference);
    }
    return currentPreference;
  }

  function getTheme() {
    if (!initialized && typeof document !== "undefined") {
      currentPreference = detectStoredPreference();
      currentTheme = resolveTheme(currentPreference);
    }
    return currentTheme;
  }

  function setPreference(preference) {
    if (!isValidPreference(preference)) {
      throw new RangeError('Invalid OVPT theme preference: expected "light", "dark", or "system".');
    }
    if (!initialized && typeof window !== "undefined") {
      init();
    }
    return applyTheme(preference, { persist: true, broadcast: true });
  }

  function toggle() {
    var next = getTheme() === "dark" ? "light" : "dark";
    return setPreference(next);
  }

  function subscribe(callback) {
    if (typeof callback !== "function") {
      throw new TypeError("OvptTheme.subscribe expects a function callback.");
    }
    listeners.push(callback);
    return function unsubscribe() {
      var idx = listeners.indexOf(callback);
      if (idx !== -1) {
        listeners.splice(idx, 1);
      }
    };
  }

  if (typeof document !== "undefined" && document.documentElement) {
    init();
  }

  return {
    COOKIE_NAME: COOKIE_NAME,
    STORAGE_KEY: STORAGE_KEY,
    MESSAGE_TYPE: MESSAGE_TYPE,
    init: init,
    getTheme: getTheme,
    getPreference: getPreference,
    setPreference: setPreference,
    toggle: toggle,
    subscribe: subscribe,
    resolveCookieDomain: resolveCookieDomain,
    isAllowedOrigin: isAllowedOrigin
  };
});
