'use strict';

import type { Page } from '@playwright/test';
import { expect } from '@playwright/test';

/** Port of a harness base URL (default port for its scheme when absent). */
export function harnessPort (harnessUrl: string): string {
  const u = new URL(harnessUrl);
  return u.port || (u.protocol === 'https:' ? '443' : '80');
}

/** From the dashboard: Settings → Developer, with Developer Mode on. Ends on the settings menu. */
export async function enableDeveloperMode (page: Page): Promise<void> {
  await page.getByRole('button', { name: /^Settings$/ }).click();
  await expect(page.locator('.message .header').filter({ hasText: /^Settings$/ })).toBeVisible();
  await page.getByRole('button', { name: 'Developer', exact: true }).click();
  await expect(page.getByRole('heading', { name: /^Developer$/i, level: 4 })).toBeVisible();
  const toggle = page.locator('.ui.toggle.checkbox').filter({ hasText: 'Developer Mode' });
  if (!(await toggle.evaluate((el) => el.classList.contains('checked')))) await toggle.click();
  await expect(toggle).toHaveClass(/checked/);
  await page.getByRole('button', { name: /^All settings$/ }).click();
}

/**
 * Settings → Fabric: make the Playwright harness (`localhost:<port>`) the Fabric Relay.
 * Turns on Developer Mode first, since localhost is offered only there. Returns to the dashboard.
 */
export async function ensureHarnessFabricNodeActive (page: Page, baseURL?: string): Promise<void> {
  const url = baseURL ?? 'http://localhost:3044';
  const port = harnessPort(url);
  await enableDeveloperMode(page);
  await page.getByRole('button', { name: 'Fabric', exact: true }).click();
  await expect(page.getByRole('heading', { name: /^Fabric Relay$/i })).toBeVisible();
  await page.getByLabel('Localhost relay port').fill(port);
  await page.locator('.ui.radio.checkbox').filter({ hasText: /^localhost$/ }).click();
  await page.getByLabel('Localhost relay port').press('Enter');
  await expect(page.getByText(`http://localhost:${port}`, { exact: true })).toBeVisible({ timeout: 15000 });
  await page.getByRole('button', { name: /^All settings$/ }).click();
  await page.getByRole('button', { name: /^Back$/ }).click();
}
