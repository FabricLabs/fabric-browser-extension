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
      const peers = page.getByRole('list', { name: 'Peers' });
      await expect(peers).toBeVisible({ timeout: 20000 });

      // The default relay is a built-in trusted Hub that never presented a key here.
      const relay = peers.getByRole('button', { name: 'Peer hub.fabric.pub' });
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
});
