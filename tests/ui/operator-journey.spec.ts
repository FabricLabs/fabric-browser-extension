'use strict';

/**
 * Single sequential journey: seed login → wallet strip → verify/sign sub-screens → settings →
 * identity detail → logout modal dismiss. Complements split specs by catching ordering/regression issues.
 * Requires extension context (same as other UI tests); does not replace static `popup.html` smoke.
 */

import { test, expect } from './extension.fixtures';
import { loginWithTestMnemonic, openExtensionPopup, openMessages } from './helpers/popupAuth';

test.describe('@fabric/passport operator journey (chained)', () => {
  test.describe.configure({ timeout: 180000 });

  test('logged-in dashboard: wallet, verify, sign, settings, identity detail, logout cancel', async ({
    context,
    extensionId
  }) => {
    const page = await context.newPage();
    try {
      await loginWithTestMnemonic(page, extensionId);
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' })).toBeVisible();

      await page.getByRole('button', { name: /^Transaction history/ }).click();
      await page.getByRole('button', { name: /^Receive$/ }).click();
      await expect(page.getByRole('heading', { name: /^Receive$/ })).toBeVisible();
      await expect(page.getByRole('img', { name: /^QR code for bitcoin:/ })).toBeVisible({ timeout: 15000 });
      await page.getByRole('button', { name: /^Back$/ }).click();
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' })).toBeVisible();

      // Messages live on the Settings page.
      await openMessages(page, extensionId);
      await page.getByRole('button', { name: /^Import$/ }).click();
      await expect(page.locator('.message .header').filter({ hasText: /^Import Message$/ })).toBeVisible();
      await page.getByRole('button', { name: /^Go back$/i }).click();
      await expect(page.locator('.message .header').filter({ hasText: /^Messages$/ })).toBeVisible();

      await page.getByRole('button', { name: /^Create$/ }).click();
      await expect(page.locator('.message .header').filter({ hasText: /^Create Message$/ })).toBeVisible();
      await page.getByRole('button', { name: /^Go back$/i }).click();
      await expect(page.locator('.message .header').filter({ hasText: /^Messages$/ })).toBeVisible();
      await page.getByRole('button', { name: /^Go back$/i }).click();
      await expect(page.getByRole('list', { name: 'Contracts' })).toBeVisible();
      await openExtensionPopup(page, extensionId);
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' })).toBeVisible({ timeout: 20000 });

      await page.getByRole('button', { name: /^Settings$/ }).click();
      await page.getByRole('button', { name: 'Fabric', exact: true }).click();
      await expect(page.getByRole('heading', { name: /Fabric Relay/i })).toBeVisible();
      await page.getByRole('button', { name: /^All settings$/ }).click();
      await page.getByRole('button', { name: /^Back$/ }).click();
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' })).toBeVisible();

      await page.getByLabel('Current account').click({ position: { x: 12, y: 12 } });
      await expect(page.getByRole('heading', { name: /Balance/i })).toBeVisible();
      await page.getByRole('button', { name: /^Back$/ }).click();
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' })).toBeVisible();

      await expect(page.getByRole('button', { name: /^Logout$/ })).toHaveCount(0);
    } finally {
      await page.close();
    }
  });
});
