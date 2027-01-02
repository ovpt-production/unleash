// SPDX-License-Identifier: Apache-2.0

import { loginViaOidc, waitForDaemonConnected } from "./helpers/auth";
import { navigateToSpace } from "./helpers/navigation";
import { expect, test } from "./helpers/strictFixture";

async function readOptionalDownloadStream(
  stream: NodeJS.ReadableStream | null,
): Promise<string | null> {
  if (stream === null) {
    return null;
  }
  let content = "";
  for await (const chunk of stream) {
    content += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  }
  return content;
}

test.describe("03 — Chat, changement rapide de modèle (1–2 clics & ⌘K), export Markdown & modale structurée", () => {
  test("bascule modèle rapide dans la barre Chat, palette ⌘K, composer, export Markdown et F5", async ({
    page,
    strictGuard,
  }) => {
    const { user } = await loginViaOidc(page, "unleash-operator");
    await navigateToSpace(page, "chat");

    // 1) Sélecteur rapide de modèle en 1–2 clics dans la barre Chat (échoue si 0 option disponible).
    const quickModelTrigger = page.getByTestId("chat-quick-model-trigger");
    await expect(quickModelTrigger).toBeVisible({ timeout: 15_000 });
    await quickModelTrigger.click();

    const modelDialog = page
      .getByTestId("chat-model-picker-dialog-preference-de-modele-indispo")
      .or(page.getByTestId("chat-model-picker-dialog-actualisation-echouee-la-lis"));
    await expect(modelDialog).toBeVisible({ timeout: 10_000 });
    const modelOptions = modelDialog.locator('[data-testid^="model-combobox-option-"]');
    expect(await modelOptions.count()).toBeGreaterThan(0);
    const comboboxOption = modelOptions.first();
    await expect(comboboxOption).toBeVisible({ timeout: 5_000 });
    await comboboxOption.click();
    await expect(modelDialog).toBeHidden({ timeout: 10_000 });

    // 2) Palette de commandes (⌘K / bouton palette) avec entrée rapide "Changer de modèle".
    const paletteTrigger = page.getByTestId("topbar-command-palette-btn");
    await expect(paletteTrigger).toBeVisible();
    await paletteTrigger.click();

    const paletteDialog = page.getByTestId("command-palette-dialog");
    await expect(paletteDialog).toBeVisible();

    const paletteModelSwitch = page.getByTestId("command-palette-model-switch");
    await expect(paletteModelSwitch).toBeVisible();
    await paletteModelSwitch.click();
    await expect(paletteDialog).toBeHidden({ timeout: 10_000 });

    // Sélectionne un modèle réel dans le sélecteur ouvert par l'action ⌘K ("Changer de modèle").
    await expect(modelDialog).toBeVisible({ timeout: 10_000 });
    const quickOptions = modelDialog.locator('[data-testid^="model-combobox-option-"]');
    expect(await quickOptions.count()).toBeGreaterThan(0);
    const quickOption = quickOptions.first();
    await expect(quickOption).toBeVisible({ timeout: 5_000 });
    await quickOption.click();
    await expect(modelDialog).toBeHidden({ timeout: 10_000 });

    // 3) Interaction composer + soumission + export Markdown (.md) non vide.
    await navigateToSpace(page, "chat");
    const composer = page.getByTestId("chat-composer-input");
    await expect(composer).toBeVisible();
    await composer.fill("Résume les vérifications effectuées sur cet espace de travail.");
    const sendBtn = page.getByTestId("chat-composer-send");
    await expect(sendBtn).toBeVisible();
    await expect(sendBtn).toBeEnabled();
    await sendBtn.click();

    const exportMarkdown = page.getByTestId("chat-export-markdown");
    await expect(exportMarkdown).toBeVisible();
    const downloadPromise = page.waitForEvent("download", { timeout: 10_000 });
    await exportMarkdown.click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.md$/i);
    const exportedMarkdown = await readOptionalDownloadStream(await download.createReadStream());
    expect(exportedMarkdown !== null).toBe(true);
    expect((exportedMarkdown ?? "").trim().length).toBeGreaterThan(0);

    // 4) Persistance après rechargement F5 (sans réparation silencieuse de route).
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForDaemonConnected(page);
    await expect(page.getByTestId("space-panel-chat")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("chat-composer-input")).toBeVisible();

    await strictGuard.assertSurfaceClean({
      forbiddenSub: user.id,
      checkUuids: true,
      checkJargon: true,
      checkOverflow: true,
    });
    await strictGuard.assertZeroSecretsInBrowser([user.password]);
  });

  test("StructuredDetailModal : vue lisible sans JSON brut en façade, copie, tiroir technique replié par défaut", async ({
    page,
    strictGuard,
  }) => {
    const { user } = await loginViaOidc(page, "unleash-operator");

    // Ouvre la fiche structurée garantie dans Paramètres > Sécurité & Garde.
    await navigateToSpace(page, "settings");
    await page.getByTestId("settings-tab-security").click();

    const guardDetailBtn = page.getByTestId("structured-detail-open-guard");
    await expect(guardDetailBtn).toBeVisible({ timeout: 15_000 });
    await guardDetailBtn.click();

    const modal = page.getByTestId("structured-detail-modal");
    await expect(modal).toBeVisible();

    // Avant ouverture de "Source technique" : zéro JSON brut, zéro UUID, zéro jargon.
    const rawToggle = page.getByTestId("structured-detail-raw-toggle");
    await expect(rawToggle).toBeVisible();
    await expect(rawToggle).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId("structured-detail-raw")).toHaveCount(0);

    await strictGuard.assertSurfaceClean({
      forbiddenSub: user.id,
      checkUuids: true,
      checkJargon: true,
      checkOverflow: true,
    });

    // Ouvre l'accordéon "Source technique" puis vérifie Copier et Fermer.
    await rawToggle.click();
    await expect(rawToggle).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByTestId("structured-detail-raw")).toBeVisible();

    const copyBtn = page.getByTestId("structured-detail-copy");
    await expect(copyBtn).toBeVisible();
    await copyBtn.click();

    const closeBtn = page.getByTestId("structured-detail-close");
    await expect(closeBtn).toBeVisible();
    await closeBtn.click();
    await expect(modal).toBeHidden();
  });
});
