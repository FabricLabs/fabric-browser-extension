'use strict';

import type { Page } from '@playwright/test';
import { test, expect } from './extension.fixtures';
import { loginWithTestMnemonic } from './helpers/popupAuth';

const SHOTS = process.env.PASSPORT_POPUP_SHOTS || '';
/** Chrome's tallest popup; taller pages scroll inside it. */
const MAX_POPUP = 600;

/**
 * Chrome sizes a popup to its page: 400px wide, as tall as the document's
 * own height (capped at 600). Measure that height, then size the window as
 * Chrome would, so a page pinned to the window's height shows up here.
 */
async function fitPopup (page: Page): Promise<number> {
  const height = await page.evaluate(() => Math.ceil(document.documentElement.getBoundingClientRect().height));
  await page.setViewportSize({ width: 400, height: Math.min(MAX_POPUP, Math.max(height, 1)) });
  return page.evaluate(() => Math.ceil(document.documentElement.getBoundingClientRect().height));
}

async function shot (page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

test.describe('@fabric/passport popup size', () => {
  test.describe.configure({ timeout: 180000 });

  test('the popup is as tall as each screen, and the lock screen and modals bring their own height', async ({ context, extensionId }) => {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 400, height: MAX_POPUP });
      await loginWithTestMnemonic(page, extensionId);
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' })).toBeVisible();
      const home = await fitPopup(page);
      expect(home).toBeLessThan(400);
      await shot(page, 'home');

      // A taller screen grows the popup to Chrome's limit (and scrolls past it)…
      await page.getByRole('button', { name: /^Network/ }).click();
      await expect(page.getByRole('list', { name: 'Sites without a key' })).toBeVisible({ timeout: 20000 });
      expect(await fitPopup(page)).toBeGreaterThan(MAX_POPUP);
      await shot(page, 'peers');

      // …and going back shrinks it to Home again, with no empty space below.
      await page.getByRole('button', { name: /^Back$/ }).click();
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' })).toBeVisible();
      expect(Math.abs(await fitPopup(page) - home)).toBeLessThanOrEqual(2);

      // A modal grows the popup to fit it: rename another account from this one's page.
      await page.getByLabel('Current account').click({ position: { x: 12, y: 12 } });
      await page.getByRole('button', { name: 'Accounts', exact: true }).click();
      await page.getByRole('button', { name: /^Add Account$/ }).click();
      await page.locator('.field').filter({ hasText: 'Account number' }).locator('input').fill('1');
      await page.getByRole('button', { name: /^Open Account$/ }).click();
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' })).toBeVisible();
      await page.getByLabel('Current account').click({ position: { x: 12, y: 12 } });
      await page.getByRole('button', { name: 'Accounts', exact: true }).click();
      await page.getByRole('button', { name: 'Rename Account 0' }).click();
      const modal = page.locator('.ui.modal').filter({ hasText: 'Rename Account' });
      await expect(modal).toBeVisible();
      // The page keeps its own title; only the dialog edits Account 0.
      await expect(page.getByPlaceholder('Enter identity name')).toHaveCount(0);
      const withModal = await fitPopup(page);
      const box = await modal.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.y).toBeGreaterThanOrEqual(0);
      expect(box!.y + box!.height).toBeLessThanOrEqual(withModal);
      await shot(page, 'modal');
      await modal.getByRole('button', { name: 'Cancel' }).click();
      await expect(modal).toHaveCount(0);
      await page.getByRole('button', { name: /^Back$/ }).click();
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' })).toBeVisible();

      await page.getByRole('button', { name: /^Settings$/ }).click();
      await page.getByRole('button', { name: 'Lock', exact: true }).click();
      await page.getByRole('button', { name: /^Lock Passport$/ }).click();

      // The lock screen takes its own height, not the height of the screen it replaced.
      const dialog = page.locator('#passport-unlock-screen');
      await expect(dialog.getByRole('heading', { name: /Unlock your wallet/i })).toBeVisible();
      const locked = await fitPopup(page);
      const panel = await page.evaluate(() => {
        const el = document.querySelector('#passport-unlock-screen .passport-unlock-panel');
        return el ? el.getBoundingClientRect().height : 0;
      });
      expect(panel).toBeGreaterThan(200);
      expect(locked).toBeGreaterThanOrEqual(Math.floor(panel));
      expect(locked).toBeLessThanOrEqual(MAX_POPUP);
      const bottom = await page.evaluate(() => {
        const el = document.querySelector('#passport-unlock-screen .passport-unlock-panel');
        return el ? el.getBoundingClientRect().bottom : Infinity;
      });
      expect(bottom).toBeLessThanOrEqual(locked);
      await shot(page, 'locked');
    } finally {
      await page.close();
    }
  });
});
