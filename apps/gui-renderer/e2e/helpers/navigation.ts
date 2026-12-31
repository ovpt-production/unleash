// SPDX-License-Identifier: Apache-2.0

import { expect, type Page } from "@playwright/test";

export type SpaceTabId =
  | "chat"
  | "overview"
  | "workflows"
  | "conversations"
  | "agents"
  | "knowledge"
  | "activity"
  | "reports"
  | "skills"
  | "connectors"
  | "workspaces"
  | "settings";

export const ALL_TWELVE_SPACES: readonly SpaceTabId[] = [
  "chat",
  "overview",
  "workflows",
  "conversations",
  "agents",
  "knowledge",
  "activity",
  "reports",
  "skills",
  "connectors",
  "workspaces",
  "settings",
];

/**
 * Navigates to one of the 12 primary spaces via the sidebar tab (opening the drawer automatically
 * on narrow viewports and waiting on the target panel since mobile drawers auto-close on selection).
 */
export async function navigateToSpace(page: Page, spaceId: SpaceTabId): Promise<void> {
  const panel = page.getByTestId(`space-panel-${spaceId}`);
  if ((await panel.count()) > 0 && (await panel.isVisible())) {
    return;
  }

  const tab = page.getByTestId(`shell-nav-tab-${spaceId}`);
  if ((await tab.count()) === 0 || !(await tab.isVisible())) {
    const menuButton = page.getByTestId("topbar-nav-menu-btn");
    await expect(menuButton).toBeVisible({ timeout: 15_000 });
    await menuButton.click();
  }
  await expect(tab).toBeVisible({ timeout: 15_000 });
  await tab.click();
  await expect(panel).toBeVisible({ timeout: 15_000 });
}

/**
 * Ensures at least one project exists in the live daemon and is selected in the top bar.
 * Uses a deterministic E2E project name so repeated runs stay idempotent.
 */
export async function ensureE2eProjectExists(
  page: Page,
  projectName = "E2E Qualification Workspace",
): Promise<void> {
  await navigateToSpace(page, "overview");
  const contextTrigger = page.getByTestId("shell-context-trigger");
  await expect(contextTrigger).toBeVisible({ timeout: 15_000 });
  await contextTrigger.click();
  await expect(page.getByTestId("shell-context-popover")).toBeVisible({ timeout: 10_000 });

  const createTrigger = page.getByTestId("topbar-new-project-trigger");
  const projectInput = page.getByTestId("top-bar-field-active-project-input");

  await expect(projectInput).toBeVisible({ timeout: 15_000 });
  const currentValue = (await projectInput.inputValue()).trim();
  if (currentValue.length > 0) {
    await page.keyboard.press("Escape");
    return;
  }

  await expect(createTrigger).toBeVisible({ timeout: 10_000 });
  await createTrigger.click();
  const nameField = page.getByTestId("overview-project-controls-input-item-l886");
  await expect(nameField).toBeVisible({ timeout: 10_000 });
  await nameField.fill(projectName);

  const submitBtn = page.getByTestId("overview-project-controls-btn-creer-le-projet");
  await expect(submitBtn).toBeVisible({ timeout: 10_000 });
  await submitBtn.click();

  await expect
    .poll(async () => (await projectInput.inputValue()).trim().length, {
      timeout: 15_000,
    })
    .toBeGreaterThan(0);
}
