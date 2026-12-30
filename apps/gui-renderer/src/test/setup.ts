// SPDX-License-Identifier: Apache-2.0
import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterEach } from "vitest";
import { resetTourMemoryForTests } from "../components/tour/tour-types";
import { resetLocaleForTests } from "../i18n";

// Les espaces et diagnostics sont montés via React.lazy() : sous charge CI
// parallèle, la première importation dynamique peut dépasser 1000 ms.
configure({ asyncUtilTimeout: 5_000 });

// jsdom runs automated unit/integration tests: mark webdriver true by default
// so the guided tour never pops up spontaneously during unrelated tests
// (configurable so tour tests can toggle webdriver false/true explicitly).
if (typeof navigator !== "undefined") {
  Object.defineProperty(navigator, "webdriver", {
    configurable: true,
    writable: true,
    value: true,
  });
}

afterEach(() => {
  cleanup();
  resetLocaleForTests();
  resetTourMemoryForTests();
  if (typeof navigator !== "undefined") {
    Object.defineProperty(navigator, "webdriver", {
      configurable: true,
      writable: true,
      value: true,
    });
  }
});

const proto = Element.prototype as { scrollIntoView?: () => void };
if (typeof proto.scrollIntoView !== "function") {
  proto.scrollIntoView = () => {};
}

const win = window as { matchMedia?: (query: string) => MediaQueryList };
if (typeof win.matchMedia !== "function") {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

if (typeof ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
}

if (typeof HTMLCanvasElement !== "undefined") {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => null,
  });
}
