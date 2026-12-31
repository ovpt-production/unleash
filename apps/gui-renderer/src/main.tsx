// SPDX-License-Identifier: Apache-2.0
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ToastProvider } from "./components/ui/ToastProvider";
import { I18nProvider } from "./i18n";
import "./styles/tokens.css";
import "./styles/tailwind.css";
import "./styles/app.css";
import "./styles/shell.css";
import "./styles/ui2026.css";
import "./components/ovpt-ui/ovpt-ui.css";

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Root element #root not found in index.html");
}

createRoot(rootElement).render(
  <StrictMode>
    <I18nProvider>
      <ToastProvider>
        <App />
      </ToastProvider>
    </I18nProvider>
  </StrictMode>,
);
