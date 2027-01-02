// SPDX-License-Identifier: Apache-2.0
// Exécuter depuis apps/gui-renderer avec node --test tests/m338c_theme.node.mjs.
// Chaque fenêtre et son stockage sont éphémères. Aucune ressource externe.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { JSDOM } from "jsdom";

const original = new URL("../public/theme-sync.js", import.meta.url);
const source = readFileSync(process.env.UNLEASH_THEME_ENTRY || original, "utf8");
const coverage = {};
after(() => {
  if (process.env.UNLEASH_THEME_MAP) {
    writeFileSync(process.env.UNLEASH_THEME_MAP, JSON.stringify(coverage));
  }
});
function load(t, configure, options = {}) {
  const page = new JSDOM(options.html || "<!doctype html><head></head><body></body>", {
    url: options.url || "https://unleash.demo.ovpt.ai/",
    referrer: "https://unleash.demo.ovpt.ai/",
    runScripts: "outside-only",
  });
  const w = page.window;
  t.after(() => w.close());
  w.__coverage__ = coverage;
  configure?.(w);
  w.eval(source);
  return { w, api: w.OvptTheme, doc: w.document };
}

function media(legacy = false) {
  let onChange;
  const query = { matches: true };
  if (legacy) query.addListener = (cb) => (onChange = cb);
  else
    query.addEventListener = (name, cb) => {
      assert.equal(name, "change");
      onChange = cb;
    };
  return {
    install(w) {
      w.matchMedia = (name) => {
        assert.equal(name, "(prefers-color-scheme: dark)");
        return query;
      };
    },
    set(matches) {
      query.matches = matches;
      onChange();
    },
  };
}

test("T01 · Le choix par défaut reste clair même avec un OS sombre", (t) => {
  const os = media();
  const { w, doc, api } = load(t, os.install);
  assert.equal(api.getPreference(), "light");
  assert.equal(doc.documentElement.dataset.theme, "light");
  assert.equal(doc.querySelector("meta[name=theme-color]").content, "#F8FAFC");
  assert.equal(w.localStorage.getItem("ovpt_theme"), null);
  os.set(false);
  os.set(true);
  assert.equal(api.getTheme(), "light");
});

test("T02 · Le stockage partagé prime sur une ancienne préférence locale", (t) => {
  const { api, doc } = load(t, (w) => {
    w.localStorage.setItem("ovpt_theme", "light");
    w.document.cookie = "ovpt_theme=dark";
  });
  assert.equal(api.getPreference(), "dark");
  assert.equal(doc.querySelector("meta[name=theme-color]").content, "#0B0F14");
  assert.equal(doc.querySelector("meta[name=color-scheme]").content, "dark");
  api.init();
  assert.equal(doc.querySelectorAll("meta[name=color-scheme]").length, 1);
});

for (const legacy of [false, true]) {
  test(
    (legacy ? "T04" : "T03") +
      " · Le mode système suit l’OS puis laisse la main au choix explicite",
    (t) => {
      const os = media(legacy);
      const { api, doc, w } = load(
        t,
        (w) => {
          os.install(w);
          w.localStorage.setItem("ovpt_theme", "system");
        },
        {
          html: '<head><meta name="theme-color" media="(prefers-color-scheme: light)"><meta name="theme-color" media="(prefers-color-scheme: dark)"><meta name="theme-color"></head>',
        },
      );
      const colors = () =>
        Array.from(doc.querySelectorAll("meta[name=theme-color]"), (m) => m.content);
      assert.deepEqual(colors(), ["#F8FAFC", "#0B0F14", "#0B0F14"]);
      assert.equal(doc.querySelector("meta[name=color-scheme]").content, "light dark");
      os.set(false);
      assert.deepEqual(colors(), ["#F8FAFC", "#0B0F14", "#F8FAFC"]);
      assert.equal(doc.documentElement.dataset.themePreference, "system");
      assert.equal(api.toggle().theme, "dark");
      assert.deepEqual(colors(), Array(3).fill("#0B0F14"));
      os.set(true);
      os.set(false);
      assert.equal(api.getTheme(), "dark");
      assert.equal(w.localStorage.getItem("ovpt_theme"), "dark");
      assert.equal(api.toggle().preference, "light");
      assert.match(doc.cookie, /ovpt_theme=light/);
    },
  );
}

test("T05 · Le changement dans un autre onglet et la suppression sont reflétés une seule fois", (t) => {
  const { api, w, doc } = load(t);
  const seen = [];
  api.init();
  api.subscribe((s) => seen.push(s.theme));
  const emit = (key, newValue) => w.dispatchEvent(new w.StorageEvent("storage", { key, newValue }));
  emit("lang", "dark");
  assert.equal(api.getTheme(), "light");
  emit("ovpt_theme", "dark");
  emit("ovpt_theme", "dark");
  assert.match(doc.cookie, /ovpt_theme=dark/);
  emit("ovpt_theme", null);
  assert.deepEqual(seen, ["dark", "light"]);
  assert.match(doc.cookie, /ovpt_theme=light/);
});

test("T06 · L’intégration dans une page synchronise le choix et accepte l’ancien champ theme", (t) => {
  const { api, w } = load(t);
  const send = (data) =>
    w.dispatchEvent(new w.MessageEvent("message", { data, origin: w.location.origin }));
  const seen = [];
  api.subscribe((s) => seen.push(s.preference));
  send({ type: "resize" });
  send({ type: "ovpt:theme" });
  send({ type: "ovpt:theme", theme: "dark" });
  send({ type: "ovpt:theme", preference: "dark" });
  send({ type: "ovpt:theme", preference: "system", theme: "dark" });
  assert.deepEqual(seen, ["dark", "system"]);
  assert.equal(api.getTheme(), "light");
  assert.equal(w.localStorage.getItem("ovpt_theme"), "system");
});

test("T07 · Une page transmet la préférence au parent et au cadre intégré de la même application", (t) => {
  const sent = [];
  const { api } = load(t, (w) => {
    Object.defineProperty(w, "parent", {
      configurable: true,
      value: {
        postMessage(msg) {
          sent.push(["parent", msg.type, msg.preference]);
        },
      },
    });
    const frame = w.document.createElement("iframe");
    frame.src = "/projet";
    w.document.body.appendChild(frame);
    frame.contentWindow.postMessage = (msg) => sent.push(["child", msg.type, msg.preference]);
  });
  api.setPreference("dark");
  assert.deepEqual(sent, [
    ["parent", "ovpt:theme", "dark"],
    ["child", "ovpt:theme", "dark"],
  ]);
});

test("T08 · L’écriture du choix reste utilisable quand les deux supports locaux refusent l’écriture", (t) => {
  const { api, doc } = load(t, (w) => {
    Object.defineProperty(w, "localStorage", {
      get() {
        throw new Error("storage unavailable");
      },
    });
    Object.defineProperty(w.document, "cookie", {
      get() {
        return "";
      },
      set() {
        throw new Error("persistence unavailable");
      },
    });
  });
  api.setPreference("dark");
  assert.equal(doc.documentElement.dataset.theme, "dark");
  assert.equal(api.getPreference(), "dark");
});

test("T09 · Une erreur d’abonné n’empêche ni les autres abonnés ni leur désinscription", (t) => {
  const { api } = load(t);
  const seen = [];
  api.subscribe(() => {
    throw new Error("observer disconnected");
  });
  const off = api.subscribe((s) => seen.push(s.theme));
  api.toggle();
  off();
  off();
  api.toggle();
  assert.deepEqual(seen, ["dark"]);
  assert.throws(() => api.subscribe("dark"), { name: "TypeError" });
  assert.throws(() => api.setPreference("unknown"), { name: "RangeError" });
  assert.equal(api.getPreference(), "light");
});

test("T10 · La désinscription pendant une notification préserve le second abonné actif", (t) => {
  const { api } = load(t);
  const seen = [];
  const off = api.subscribe(() => off());
  api.subscribe((s) => seen.push(s.theme));
  api.toggle();
  api.toggle();
  assert.deepEqual(seen, ["dark", "light"]);
});

test("T11 · Une lecture de préférences indisponible laisse démarrer le sélecteur avec le stockage restant", (t) => {
  const { api, doc } = load(t, (w) => {
    w.localStorage.setItem("ovpt_theme", "dark");
    Object.defineProperty(w.document, "cookie", {
      get() {
        throw new Error("preference store unavailable");
      },
    });
  });
  assert.equal(api.getPreference(), "dark");
  assert.equal(doc.documentElement.dataset.theme, "dark");
});

test("T12 · La préférence locale fonctionne dans une installation autonome", (t) => {
  const { api, doc } = load(t, undefined, { url: "http://localhost:3000/" });
  api.toggle();
  assert.match(doc.cookie, /ovpt_theme=dark/);
  for (const name of ["localhost", "127.0.0.1", "::1", "workstation", "", null]) {
    assert.equal(api.resolveCookieDomain(name), null);
  }
  for (const suffix of ["qa.k8s.home.arpa", "dev.k8s.home.arpa", "demo.ovpt.ai", "ovpt.test"]) {
    assert.equal(api.resolveCookieDomain(suffix), "." + suffix);
    assert.equal(api.resolveCookieDomain("Unleash." + suffix + "."), "." + suffix);
  }
});

test("T13 · CommonJS et AMD exposent le même sélecteur sans fenêtre", () => {
  const mod = { exports: {} };
  runInNewContext(source, { module: mod, __coverage__: coverage });
  let amd;
  const define = (_deps, factory) => {
    amd = factory();
  };
  define.amd = true;
  runInNewContext(source, { define, __coverage__: coverage });
  for (const api of [mod.exports, amd]) {
    assert.equal(api.init().preference, "light");
    assert.equal(api.getTheme(), "light");
    assert.equal(api.setPreference("system").theme, "light");
    assert.equal(api.toggle().preference, "dark");
    assert.equal(api.getPreference(), "dark");
  }
});

test("T14 · Une insertion avant documentElement retrouve le choix et initialise le DOM ultérieur", (t) => {
  const dom = new JSDOM("<!doctype html><html></html>", {
    url: "https://unleash.demo.ovpt.ai/",
    runScripts: "outside-only",
  });
  const w = dom.window;
  t.after(() => w.close());
  w.document.cookie = "ovpt_theme=dark";
  const root = w.document.documentElement;
  root.remove();
  w.__coverage__ = coverage;
  w.eval(source);
  assert.equal(w.OvptTheme.getTheme(), "dark");
  assert.equal(w.OvptTheme.getPreference(), "dark");
  w.document.append(root);
  w.OvptTheme.setPreference("light");
  assert.equal(root.dataset.theme, "light");
});

test("T15 · Une page dépourvue de head garde le choix puis restaure les métadonnées", (t) => {
  const { api, doc } = load(t, (w) => w.document.head.remove());
  api.toggle();
  assert.equal(doc.documentElement.dataset.theme, "dark");
  assert.equal(doc.querySelectorAll("meta").length, 0);
  doc.documentElement.prepend(doc.createElement("head"));
  api.init();
  assert.equal(doc.querySelector("meta[name=color-scheme]").content, "dark");
});

test("T16 · Un média en lecture seule permet de résoudre le choix système", (t) => {
  const { api, doc } = load(t, (w) => {
    w.matchMedia = () => ({ matches: true });
  });
  assert.equal(api.setPreference("system").theme, "dark");
  assert.equal(doc.documentElement.dataset.themePreference, "system");
});

test("T17 · Un cadre démonté ne bloque pas la notification du sélecteur actif", (t) => {
  const { api, w } = load(t, (w) => {
    const frame = w.document.createElement("iframe");
    frame.src = "/projet";
    w.document.body.appendChild(frame);
    Object.defineProperty(frame, "contentWindow", { configurable: true, value: null });
  });
  const seen = [];
  api.subscribe((s) => seen.push(s.theme));
  api.toggle();
  assert.deepEqual(seen, ["dark"]);
  w.document.querySelector("iframe").remove();
});

test("T18 · Un sélecteur intégré transmet le choix aux autres vues de la suite", (t) => {
  const events = [];
  const { api } = load(t, (w) => {
    const frame = w.document.createElement("iframe");
    frame.src = "https://scribe.demo.ovpt.ai/";
    w.document.body.appendChild(frame);
    frame.contentWindow.postMessage = (msg) => events.push(msg.theme);
  });
  api.toggle();
  api.toggle();
  assert.deepEqual(events, ["dark", "light"]);
});

test("T19 · Les anciens environnements UMD sans globalThis exposent le sélecteur", () => {
  const scope = { globalThis: undefined, __coverage__: coverage };
  runInNewContext(source, scope);
  assert.equal(scope.OvptTheme.getTheme(), "light");
  const w = {};
  runInNewContext(source, { globalThis: undefined, window: w, __coverage__: coverage });
  assert.equal(w.OvptTheme.getPreference(), "light");
});
