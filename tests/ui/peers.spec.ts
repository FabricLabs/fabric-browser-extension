'use strict';

import { test, expect } from './extension.fixtures';
import { loginWithTestMnemonic } from './helpers/popupAuth';

test.describe('@fabric/passport Peers', () => {
  test.describe.configure({ timeout: 120000 });

  test('lists the relay and trusted Hubs by key or address, and asks before registering', async ({ context, extensionId }) => {
    const page = await context.newPage();
    try {
      await loginWithTestMnemonic(page, extensionId);
      await page.getByRole('button', { name: /^Network/ }).click();
      // The default relay is a built-in trusted Hub that never presented a key here:
      // it is listed apart, by address.
      const keyless = page.getByRole('list', { name: 'Sites without a key' });
      await expect(keyless).toBeVisible({ timeout: 20000 });
      const relay = keyless.getByRole('button', { name: 'Peer hub.fabric.pub' });
      await expect(relay).toBeVisible();
      await relay.click();
      const details = page.getByLabel('Details for hub.fabric.pub');
      await expect(details.getByText(/Built-in trusted Hub/)).toBeVisible();
      await expect(details.getByText(/has not signed in here yet/)).toBeVisible();
      await expect(details.getByRole('button', { name: 'Forget' })).toHaveCount(0);

      // Connect & register says what the relay will learn before sending anything.
      await page.getByRole('button', { name: /Connect & register/i }).click();
      const dialog = page.locator('.ui.modal');
      await expect(dialog.getByText(/main identity key/)).toBeVisible();
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(dialog).toHaveCount(0);
    } finally {
      await page.close();
    }
  });

  test('Home → Peers is one list by public key, filtered by identity and search', async ({ context, extensionId }) => {
    const page = await context.newPage();
    try {
      await loginWithTestMnemonic(page, extensionId);
      await page.getByRole('button', { name: 'Peers', exact: true }).click();
      await expect(page.getByLabel('Identity')).toBeVisible({ timeout: 20000 });
      await expect(page.getByLabel('Search peers and sites')).toBeVisible();
      await expect(page.getByLabel('Peers views')).toHaveCount(0);

      // Built-in Hubs never signed anything here: listed apart, by address.
      const keyless = page.getByRole('list', { name: 'Sites without a key' });
      await expect(keyless.getByRole('button', { name: 'Peer hub.fabric.pub' })).toBeVisible({ timeout: 20000 });

      // Search narrows the list; nothing matches a made-up name.
      await page.getByLabel('Search peers and sites').fill('no-such-peer-anywhere');
      await expect(page.getByText('Nothing matches your search.')).toBeVisible();
      await page.getByLabel('Search peers and sites').fill('hub.fabric');
      await expect(keyless.getByRole('button', { name: 'Peer hub.fabric.pub' })).toBeVisible();

      await page.getByRole('button', { name: 'Back' }).click();
      await expect(page.getByRole('button', { name: 'Peers', exact: true })).toBeVisible();
    } finally {
      await page.close();
    }
  });
});
