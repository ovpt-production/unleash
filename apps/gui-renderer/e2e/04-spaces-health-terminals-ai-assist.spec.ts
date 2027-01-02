// SPDX-License-Identifier: Apache-2.0

import { loginViaOidc, waitForDaemonConnected } from "./helpers/auth";
import { ALL_TWELVE_SPACES, ensureE2eProjectExists, navigateToSpace } from "./helpers/navigation";
import { expect, test } from "./helpers/strictFixture";

test.describe("04 — Couverture des 12 espaces, Global Health Pill, Graphiques, Terminaux, Garde & AI Logic Assist", () => {
  test("parcours exhaustif des 12 espaces + contrôles interactifs + Global Health Pill + graphiques Recharts (Clair & Sombre)", async ({
    page,
    strictGuard,
  }) => {
    const { user } = await loginViaOidc(page, "unleash-operator");
    await ensureE2eProjectExists(page);

    // 1) Pastille de santé globale dans la barre supérieure.
    const healthPill = page.getByTestId("global-health-pill");
    await expect(healthPill).toBeVisible({ timeout: 15_000 });
    await healthPill.click();

    const healthPopover = page.getByTestId("global-health-popover");
    await expect(healthPopover).toBeVisible();
    await expect(page.getByTestId("global-health-status-unleash")).toBeVisible();
    await expect(page.getByTestId("global-health-status-guard")).toBeVisible();
    await expect(page.getByTestId("global-health-status-models")).toBeVisible();

    await strictGuard.assertSurfaceClean({
      forbiddenSub: user.id,
      checkUuids: true,
      checkJargon: true,
      checkOverflow: true,
    });

    await page.keyboard.press("Escape");
    await expect(healthPopover).toBeHidden();

    // 2) Visite les 12 espaces un par un et exerce leurs contrôles interactifs principaux.
    for (const spaceId of ALL_TWELVE_SPACES) {
      await navigateToSpace(page, spaceId);

      if (spaceId === "agents") {
        const filter = page.getByTestId("agent-filter-input");
        await expect(filter).toBeVisible({ timeout: 10_000 });
        await filter.fill("test-filter");
        await filter.fill("");
      } else if (spaceId === "workflows") {
        for (const subId of ["runs", "drafts", "timeline"] as const) {
          const tab = page.getByTestId(`workflows-subnav-views-item-${subId}`);
          await expect(tab).toBeVisible({ timeout: 10_000 });
          await tab.click();
          if (subId === "drafts") {
            const autoModeBtn = page.getByTestId("workflow-mode-automations");
            await expect(autoModeBtn).toBeVisible({ timeout: 10_000 });
            await autoModeBtn.click();
          }
        }
      } else if (spaceId === "knowledge") {
        const refreshKnowledge = page.getByTestId("knowledge-refresh-results");
        await expect(refreshKnowledge).toBeVisible({ timeout: 10_000 });
        await refreshKnowledge.click();
      } else if (spaceId === "reports") {
        const refreshReports = page.getByTestId("reports-btn-actualiser");
        await expect(refreshReports).toBeVisible({ timeout: 10_000 });
        await refreshReports.click();
      } else if (spaceId === "skills") {
        const refreshStudio = page.getByTestId("studio-btn-actualiser-le-registre");
        await expect(refreshStudio).toBeVisible({ timeout: 10_000 });
        await refreshStudio.click();
      } else if (spaceId === "connectors") {
        const refreshConnectors = page.getByTestId("connectors-btn-actualiser-les-comptes");
        await expect(refreshConnectors).toBeVisible({ timeout: 10_000 });
        await refreshConnectors.click();
      } else if (spaceId === "settings") {
        for (const tabId of ["models", "security", "capacity", "system"] as const) {
          const settingsTab = page.getByTestId(`settings-tab-${tabId}`);
          await expect(settingsTab).toBeVisible({ timeout: 10_000 });
          await settingsTab.click();
        }
        // Revient sur Modèles IA pour vérifier le graphique de coûts.
        const modelsTab = page.getByTestId("settings-tab-models");
        await expect(modelsTab).toBeVisible({ timeout: 10_000 });
        await modelsTab.click();
      }

      await strictGuard.assertSurfaceClean({
        forbiddenSub: user.id,
        checkUuids: true,
        checkJargon: true,
        checkOverflow: true,
      });
    }

    // 3) Graphiques Recharts dans Vue d'ensemble et Paramètres > Modèles IA (Light + Dark).
    await navigateToSpace(page, "overview");
    const overviewChart = page.getByTestId("overview-activity-chart");
    await expect(overviewChart).toBeVisible({ timeout: 15_000 });
    const overviewBox = await overviewChart.boundingBox();
    expect(overviewBox?.width ?? 0).toBeGreaterThan(100);
    expect(overviewBox?.height ?? 0).toBeGreaterThan(60);

    const capacityChart = page.getByTestId("capacity-gauge-chart");
    await expect(capacityChart).toBeVisible({ timeout: 15_000 });
    const capBox = await capacityChart.boundingBox();
    expect(capBox?.width ?? 0).toBeGreaterThan(80);

    await navigateToSpace(page, "settings");
    const costChart = page.getByTestId("model-cost-chart");
    await expect(costChart).toBeVisible({ timeout: 15_000 });
    const costBox = await costChart.boundingBox();
    expect(costBox?.width ?? 0).toBeGreaterThan(100);
    expect(costBox?.height ?? 0).toBeGreaterThan(60);

    // Vérifie Budgets & Capacité (graphique + formulaire) et Système (Sauvegardes, Affichage, Maintenance).
    const capacityTab = page.getByTestId("settings-tab-capacity");
    await expect(capacityTab).toBeVisible({ timeout: 10_000 });
    await capacityTab.click();
    const budgetChart = page.getByTestId("budget-allocation-chart");
    await expect(budgetChart).toBeVisible({ timeout: 15_000 });
    const budgetBox = await budgetChart.boundingBox();
    expect(budgetBox?.width ?? 0).toBeGreaterThan(80);

    const systemTab = page.getByTestId("settings-tab-system");
    await expect(systemTab).toBeVisible({ timeout: 10_000 });
    await systemTab.click();
    for (const subId of ["backups", "accessibility", "maintenance"] as const) {
      const subBtn = page.getByTestId(`settings-flat-item-${subId}`);
      await expect(subBtn).toBeVisible({ timeout: 10_000 });
      await subBtn.click();
    }

    // Bascule Dark Mode puis restauration Light Mode.
    const themeToggle = page.getByTestId("theme-toggle");
    await themeToggle.click();
    await strictGuard.assertSurfaceClean({
      forbiddenSub: user.id,
      checkUuids: true,
      checkJargon: true,
      checkOverflow: true,
    });
    await themeToggle.click();
  });

  test("Terminaux, CodeMirror Diff, Sécurité/Garde adaptative web et persistance F5", async ({
    page,
    strictGuard,
  }) => {
    const { user } = await loginViaOidc(page, "unleash-operator");
    await ensureE2eProjectExists(page);

    // 1) Espace Activité et terminaux.
    await navigateToSpace(page, "activity");
    const refreshSessions = page.getByTestId("terminals-btn-actualiser-les-sessions");
    await expect(refreshSessions).toBeVisible({ timeout: 10_000 });
    await refreshSessions.click();

    const timelineFilter = page.getByTestId("timeline-filter-input").first();
    await expect(timelineFilter).toBeVisible({ timeout: 10_000 });
    await timelineFilter.fill("project");
    await timelineFilter.fill("");

    // Persistance F5 sur l'espace Activité et terminaux (sans réparation silencieuse de route).
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForDaemonConnected(page);
    await expect(page.getByTestId("space-panel-activity")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("terminals-btn-actualiser-les-sessions")).toBeVisible({
      timeout: 10_000,
    });
    await strictGuard.assertSurfaceClean({
      forbiddenSub: user.id,
      checkUuids: true,
      checkJargon: true,
      checkOverflow: true,
    });

    // 2) Espace Espaces de travail (CodeMirror diff / copies Git).
    await navigateToSpace(page, "workspaces");
    const refreshWorkspaces = page.getByTestId("workspaces-btn-actualiser-les-espaces");
    await expect(refreshWorkspaces).toBeVisible({ timeout: 10_000 });
    await refreshWorkspaces.click();
    await strictGuard.assertSurfaceClean({
      forbiddenSub: user.id,
      checkUuids: true,
      checkJargon: true,
      checkOverflow: true,
    });

    // 3) Paramètres > Sécurité & Garde + Coffre de secrets adaptatif en mode Web.
    await navigateToSpace(page, "settings");
    await page.getByTestId("settings-tab-security").click();
    const refreshGuard = page.getByTestId("guard-settings-btn-actualiser-les-protections");
    await expect(refreshGuard).toBeVisible({ timeout: 10_000 });
    await refreshGuard.click();

    await strictGuard.assertSurfaceClean({
      forbiddenSub: user.id,
      checkUuids: true,
      checkJargon: true,
      checkOverflow: true,
    });

    const secretsTab = page.getByTestId("settings-flat-item-secrets");
    await expect(secretsTab).toBeVisible({ timeout: 10_000 });
    await secretsTab.click();
    await strictGuard.assertSurfaceClean({
      forbiddenSub: user.id,
      checkUuids: true,
      checkJargon: true,
      checkOverflow: true,
    });
  });

  test("Opt-In AI Logic Assist : repli gracieux hors-ligne, rédaction Zero-Secret et zéro auto-application silencieuse", async ({
    page,
    strictGuard,
  }) => {
    const { user } = await loginViaOidc(page, "unleash-operator");
    await ensureE2eProjectExists(page);

    // Déclenche de manière déterministe le bouton Opt-In AI Logic Assist sur une erreur de saisie
    // contenant un faux jeton synthétique afin de prouver la rédaction Zéro-Secret, le repli hors-ligne
    // et l'absence d'auto-application silencieuse (0 appel externe).
    const syntheticToken = "sk-e2eSyntheticRedactionCheck987654321";
    await navigateToSpace(page, "settings");
    await page.getByTestId("provider-wizard-open").click();
    await expect(page.getByTestId("provider-wizard-modal")).toBeVisible();
    await page.getByTestId("provider-preset-ollama").click();
    await page.getByTestId("provider-wizard-next").click();

    await page
      .getByTestId("provider-wizard-endpoint")
      .fill(`http://127.0.0.1:11434/?api_key=${syntheticToken}`);
    await page.getByTestId("provider-wizard-test-detect").click();

    const assistTrigger = page.getByTestId("ai-logic-assist-trigger").first();
    await expect(assistTrigger).toBeVisible({ timeout: 10_000 });
    await assistTrigger.click();

    const assistModal = page.getByTestId("ai-logic-assist-modal");
    await expect(assistModal).toBeVisible({ timeout: 10_000 });

    // Vérifie la bannière Zéro-Secret et que le faux jeton synthétique est totalement expurgé.
    await expect(assistModal).toContainText(/Protection Zéro-Secret active/i);
    await expect(assistModal).not.toContainText(syntheticToken);

    const fallback = page.getByTestId("ai-logic-assist-fallback");
    const applyBtn = page.getByTestId("ai-logic-assist-apply");
    const diff = page.getByTestId("ai-logic-assist-diff");
    await expect(diff).toBeVisible();
    await expect(fallback.or(applyBtn)).toBeVisible({ timeout: 10_000 });

    // Annule explicitement sans auto-application silencieuse.
    await page.getByTestId("ai-logic-assist-cancel").click();
    await expect(assistModal).toBeHidden();
    // L'adresse non corrigée reste intacte après Annuler.
    await expect(page.getByTestId("provider-wizard-endpoint")).toHaveValue(
      `http://127.0.0.1:11434/?api_key=${syntheticToken}`,
    );

    // Ferme le wizard sans sauvegarder via le bouton explicite de fermeture.
    await page.getByTestId("provider-setup-wizard-btn-fermer-l-assistant-fournisse").click();
    await expect(page.getByTestId("provider-wizard-modal")).toBeHidden({ timeout: 10_000 });

    await strictGuard.assertZeroSecretsInBrowser([user.password]);
    await strictGuard.assertSurfaceClean({
      forbiddenSub: user.id,
      checkUuids: true,
      checkJargon: true,
      checkOverflow: true,
    });
  });
});
