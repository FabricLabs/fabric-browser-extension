'use strict';

import { test, expect } from './extension.fixtures';
import { loginWithTestMnemonic, openExtensionPopup } from './helpers/popupAuth';

test.describe('@fabric/passport Settings page (options)', () => {
  test.describe.configure({ timeout: 120000 });

  test('opens in a tab with every section, and stays in step with the popup', async ({ context, extensionId }) => {
    const popup = await context.newPage();
    const options = await context.newPage();
    try {
      await loginWithTestMnemonic(popup, extensionId);

      await options.goto(`chrome-extension://${extensionId}/options.html`, { waitUntil: 'domcontentloaded' });
      await expect(options.getByRole('heading', { name: 'Passport Settings' })).toBeVisible({ timeout: 20000 });

      const nav = options.getByRole('navigation', { name: 'Settings sections' });
      for (const name of ['Accounts', 'Peers & sites', 'Lock', 'Security', 'Bitcoin', 'Fabric', 'Developer', 'About']) {
        await expect(nav.getByRole('button', { name, exact: true })).toBeVisible();
      }

      // Accounts is first: the imported account is listed and current.
      const accounts = options.getByRole('list', { name: 'Accounts' });
      await expect(accounts.getByText('Current')).toBeVisible();
      await expect(options.getByRole('button', { name: 'Add account' })).toBeVisible();

      // Peers & sites: the same one list as the popup.
      await nav.getByRole('button', { name: 'Peers & sites', exact: true }).click();
      await expect(options).toHaveURL(/#peers$/);
      await expect(options.getByLabel('Search peers and sites')).toBeVisible();

      // A deep link opens its section.
      await options.goto(`chrome-extension://${extensionId}/options.html#developer`);
      await expect(options.locator('.ui.toggle.checkbox').filter({ hasText: 'Developer Mode' })).toBeVisible({ timeout: 20000 });

      // Turn Developer Mode on here; the popup, opened afterwards, sees it.
      await options.locator('.ui.toggle.checkbox').filter({ hasText: 'Developer Mode' }).click();
      await expect(options.getByRole('button', { name: 'Developer', exact: true })).toContainText('Developer Mode on');
      await options.waitForTimeout(500);
      await openExtensionPopup(popup, extensionId);
      await popup.getByRole('button', { name: 'Settings' }).first().click();
      await expect(popup.getByRole('button', { name: 'Developer', exact: true })).toContainText('Developer Mode on', { timeout: 20000 });

      // Change it back in the open popup: the open Settings tab follows.
      await popup.getByRole('button', { name: 'Developer', exact: true }).click();
      await popup.locator('.ui.toggle.checkbox').filter({ hasText: 'Developer Mode' }).click();
      await expect(options.getByRole('button', { name: 'Developer', exact: true })).toContainText('Developer Mode off', { timeout: 20000 });

      // Locking in the popup locks the Settings tab too.
      await openExtensionPopup(popup, extensionId);
      await popup.getByRole('button', { name: 'Settings' }).first().click();
      await popup.getByRole('button', { name: 'Lock', exact: true }).click();
      await popup.getByRole('button', { name: 'Lock Passport' }).click();
      await expect(options.locator('#passport-lock-password')).toBeVisible({ timeout: 20000 });
    } finally {
      await options.close();
      await popup.close();
    }
  });
});
