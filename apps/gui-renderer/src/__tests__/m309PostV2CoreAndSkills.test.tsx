// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SmartField } from "../components/SmartField";
import { fetchSyncedSkills } from "../ipc/enterpriseCatalog";
import { parseUnleashRoute } from "../ipc/router";
import { InlineConfirmDialog } from "../spaces/shared";

const rendererRoot = resolve(__dirname, "..", "..");

afterEach(() => {
  cleanup();
});

describe("M309 Post-V2 Final — Core, Dialogues, Routes In-AI-Guard & 3 Skills UI", () => {
  it("AUI-4626 : SmartField applique .smart-field-popover (React Aria 1.22.1) avec largeur lisible bornée au viewport", async () => {
    const user = userEvent.setup();
    render(
      <SmartField
        label="Projet actif"
        value="p1"
        onValueChange={vi.fn()}
        options={[
          { value: "p1", label: "OVPT · Infrastructure Plateforme — Production A" },
          { value: "p2", label: "OVPT · Infrastructure Plateforme — Production B" },
          { value: "p3", label: "OVPT · Infrastructure Plateforme — Production C" },
        ]}
      />,
    );

    const toggle = screen.getByRole("button", { name: /Afficher les choix/ });
    await user.click(toggle);

    const listbox = await screen.findByRole("listbox");
    const popover = listbox.closest(".smart-field-popover");
    expect(popover).not.toBeNull();
    expect(popover?.classList.contains("smart-field-popover")).toBe(true);

    const smartFieldCss = readFileSync(
      resolve(rendererRoot, "src/components/smartField.css"),
      "utf8",
    );
    const shellCss = readFileSync(resolve(rendererRoot, "src/styles/shell.css"), "utf8");
    expect(smartFieldCss).toMatch(
      /\.smart-field-popover\s*\{[^}]*inline-size:\s*max\(var\(--trigger-width,\s*0px\),\s*min\(24rem,\s*calc\(100vw - 24px\)\)\);/,
    );
    expect(shellCss).toMatch(
      /\.smart-field-popover,\s*\.react-aria-Popover\.smart-field-popover\s*\{[^}]*24rem[^}]*calc\(100vw - 24px\)/,
    );
  });

  it("AUI-3068 (temoin-unleash-confirmation) : InlineConfirmDialog isole le texte long dans un corps défilant et garde Annuler/Confirmer visibles et focalisables", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const longDescription = "Vérification de commande critique avec contexte étendu — ".repeat(60);

    render(
      <InlineConfirmDialog
        open
        title="Confirmer l'action irréversible ?"
        description={longDescription}
        confirmLabel="Confirmer l'action"
        cancelLabel="Annuler"
        tone="danger"
        testId="confirm-long-dialog"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    const dialog = await screen.findByTestId("confirm-long-dialog");
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    expect(dialog.classList.contains("ovpt-dialog")).toBe(true);
    expect(dialog.classList.contains("ui-modal-dialog")).toBe(true);

    const layout = dialog.querySelector(".ovpt-confirm-layout");
    const body = dialog.querySelector(".ovpt-confirm-body");
    const actions = dialog.querySelector(".ovpt-confirm-actions");
    expect(layout).not.toBeNull();
    expect(body).not.toBeNull();
    expect(actions).not.toBeNull();
    expect(body?.textContent).toContain("Vérification de commande critique");
    expect(body?.contains(actions)).toBe(false);

    const cancelBtn = screen.getByRole("button", { name: "Annuler" });
    const confirmBtn = screen.getByRole("button", { name: "Confirmer l'action" });
    expect(actions?.contains(cancelBtn)).toBe(true);
    expect(actions?.contains(confirmBtn)).toBe(true);

    await waitFor(() => {
      expect(document.activeElement).toBe(cancelBtn);
    });
    await user.tab();
    expect(document.activeElement).toBe(confirmBtn);
    await user.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledTimes(1);

    const ui2026Css = readFileSync(resolve(rendererRoot, "src/styles/ui2026.css"), "utf8");
    expect(ui2026Css).toMatch(
      /section\.ovpt-dialog\.ui-modal-dialog,\s*\.ovpt-dialog\.ui-modal-dialog\s*\{[^}]*flex-direction:\s*column;[^}]*overflow:\s*hidden;/,
    );
    expect(ui2026Css).toMatch(
      /\.ovpt-confirm-body\s*\{[^}]*min-block-size:\s*0;[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/,
    );
    expect(ui2026Css).toMatch(
      /\.ovpt-confirm-title,\s*\.ovpt-confirm-actions\s*\{\s*flex-shrink:\s*0;/,
    );
  });

  it("Routes In-AI-Guard /ui-proxy/workspaces/<id>/projects et /skills : résolution directe sans avertissement de route ni retour à overview", async () => {
    const basePath = "/ui-proxy/workspaces/ws-alpha-01";
    const projectsRoute = parseUnleashRoute(
      { pathname: `${basePath}/projects`, search: "", hash: "" },
      { basePath, defaultToChat: true },
    );
    expect(projectsRoute.destination).toBe("workspaces");
    expect(projectsRoute.notFound).toBe(false);
    expect(projectsRoute.unknownPath).toBeNull();
    expect(projectsRoute.canonicalPath).toBe("/workspaces");

    const projectItemRoute = parseUnleashRoute(
      { pathname: `${basePath}/projects/proj.alpha.1`, search: "", hash: "" },
      { basePath, defaultToChat: true },
    );
    expect(projectItemRoute.destination).toBe("workspaces");
    expect(projectItemRoute.itemId).toBe("proj.alpha.1");
    expect(projectItemRoute.notFound).toBe(false);

    const skillsRoute = parseUnleashRoute(
      { pathname: `${basePath}/skills`, search: "", hash: "" },
      { basePath, defaultToChat: true },
    );
    expect(skillsRoute.destination).toBe("skills");
    expect(skillsRoute.notFound).toBe(false);
    expect(skillsRoute.unknownPath).toBeNull();

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          skills: [
            {
              id: "skill.aifm.audit",
              name: "Audit conformité AIFM",
              description: "Contrôle structuré",
              version: "1.2.0",
              triggers: ["audit"],
              markdown: "# Audit",
              source: "aifm_synced",
            },
          ],
          count: 1,
          source: "pvc_cache",
          synced_at: "2026-12-28T00:00:00Z",
          enterprise_managed: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const catalog = await fetchSyncedSkills({ basePath, fetchImpl: fetchMock });
    expect(fetchMock).toHaveBeenCalledWith(
      `${basePath}/api/v1/skills/synced`,
      expect.objectContaining({ method: "GET", credentials: "same-origin" }),
    );
    expect(catalog.count).toBe(1);
    expect(catalog.skills[0]?.id).toBe("skill.aifm.audit");
  });

  it("Audit 3 Skills UI (impeccable / craft-floor) : suppression des side-tab accent stripes sur catalog/provider/space-list/health-row", () => {
    const catalogCss = readFileSync(
      resolve(rendererRoot, "src/spaces/catalogPresentation.css"),
      "utf8",
    );
    const appCss = readFileSync(resolve(rendererRoot, "src/styles/app.css"), "utf8");
    const shellCss = readFileSync(resolve(rendererRoot, "src/styles/shell.css"), "utf8");
    const wfSpacesCss = readFileSync(
      resolve(rendererRoot, "src/components/workflows/workflowSpaces.css"),
      "utf8",
    );

    expect(catalogCss).not.toMatch(
      /button\.catalog-row\[aria-pressed="true"\]\s*\{[^}]*inset 3px 0/,
    );
    expect(appCss).not.toMatch(/\.provider-row\[aria-pressed="true"\]\s*\{[^}]*inset 3px 0/);
    expect(appCss).not.toMatch(/\.space-list-row\[data-selected="true"\]\s*\{[^}]*inset 3px 0/);
    expect(shellCss).not.toMatch(
      /\.ui-health-row\[data-tone="(?:warn|error|ok)"\]\s*\{[^}]*border-inline-start:/,
    );
    expect(wfSpacesCss).not.toMatch(
      /\.workflow-template-card\[data-selected="true"\]\s*\{[^}]*border-inline-start:/,
    );
  });
});
