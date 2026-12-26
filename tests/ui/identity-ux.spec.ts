'use strict';

import { test, expect } from './extension.fixtures';
import { ensureHarnessFabricNodeActive, harnessPort } from './helpers/fabricNodeSettings';
import { TEST_LOCK_PASSWORD } from './constants';
import { loginWithTestMnemonic, openMessages } from './helpers/popupAuth';

test.describe('@fabric/passport logged-in UX', () => {
  test.describe.configure({ timeout: 120000 });
  test('seed login reaches dashboard with account shortcuts and footer actions', async ({ context, extensionId }) => {
    const page = await context.newPage();
    try {
      await loginWithTestMnemonic(page, extensionId);
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' })).toBeVisible();
      await expect(page.getByRole('button', { name: /^Transaction history/ })).toBeVisible();
      // No Bitcoin (Wallet) shortcut on the card any more.
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' }).getByRole('button', { name: /^Wallet/ })).toHaveCount(0);
      await expect(page.getByRole('button', { name: /^Network/ })).toBeVisible();
      await expect(page.getByRole('button', { name: /^Settings$/ })).toBeVisible();
      await expect(page.getByRole('button', { name: /^Logout$/ })).toHaveCount(0);
      const shortcuts = page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' }).getByRole('button');
      await expect(shortcuts.first()).toHaveAccessibleName(/^Network/);
      // Settings is the rightmost shortcut.
      await expect(shortcuts.last()).toHaveAccessibleName('Settings');
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' }).getByRole('button', { name: /^(Send|Receive)$/ })).toHaveCount(0);
      // Accounts live on the account detail page now, not on home.
      await expect(page.getByRole('button', { name: /^Add Account$/ })).toHaveCount(0);
      await expect(page.getByRole('button', { name: /^Send$/ })).toBeVisible();
      await expect(page.getByRole('button', { name: /^Receive$/ })).toBeVisible();
      // Messages (Create, Import) live on the Settings page, not in the popup.
      await expect(page.getByRole('button', { name: /^Messages/ })).toHaveCount(0);
      await expect(page.getByRole('button', { name: /^Create$/ })).toHaveCount(0);
      await expect(page.getByRole('button', { name: /^Import$/ })).toHaveCount(0);
      await expect(page.getByRole('button', { name: /Refresh balance/i })).toHaveCount(0);
    } finally {
      await page.close();
    }
  });

  test('Import Message screen (Fabric + Bitcoin) and return to dashboard', async ({ context, extensionId }) => {
    const page = await context.newPage();
    try {
      await loginWithTestMnemonic(page, extensionId);
      await openMessages(page, extensionId);
      await page.getByRole('button', { name: /^Import$/ }).click();
      await expect(page.locator('.message .header').filter({ hasText: /^Import Message$/ })).toBeVisible();
      await expect(page.getByPlaceholder('fabric:…')).toBeVisible();
      await page.getByRole('button', { name: /^Bitcoin signed message$/ }).click();
      await expect(page.getByPlaceholder(/Exact signed message/i)).toBeVisible();
      await page.getByRole('button', { name: /^Go back$/i }).click();
      await expect(page.locator('.message .header').filter({ hasText: /^Messages$/ })).toBeVisible();
      await page.getByRole('button', { name: /^Go back$/i }).click();
      await expect(page.getByRole('list', { name: 'Contracts' })).toBeVisible();
    } finally {
      await page.close();
    }
  });

  test('Create Message makes a fabric: message that Import Message opens', async ({ context, extensionId }) => {
    const page = await context.newPage();
    try {
      await loginWithTestMnemonic(page, extensionId);
      await openMessages(page, extensionId);
      await page.getByRole('button', { name: /^Create$/ }).click();
      await expect(page.locator('.message .header').filter({ hasText: /^Create Message$/ })).toBeVisible();
      await page.getByPlaceholder(/Write your message/i).fill('hello from Passport');
      await expect(page.getByRole('table', { name: 'Message preview' }).getByText('hello from Passport')).toBeVisible();
      await page.getByRole('button', { name: /^Create message$/ }).click();
      await expect(page.locator('.message .header').filter({ hasText: /^Message created and verified$/ })).toBeVisible();
      const out = page.locator('textarea[readonly]');
      await expect(out).toHaveValue(/^fabric:/, { timeout: 15000 });
      const uri = await out.inputValue();
      await page.getByRole('button', { name: /^Go back$/i }).click();
      // The created message is an entry in the audit trail.
      await expect(page.getByRole('list', { name: 'Audit trail' }).getByText('Created a ChatMessage')).toBeVisible();
      await page.getByRole('button', { name: /^Import$/ }).click();
      await page.getByPlaceholder('fabric:…').fill(uri);
      await expect(page.locator('.message .header').filter({ hasText: /^Verified$/ })).toBeVisible();
      await expect(page.getByText(/Valid signature by your account/)).toBeVisible();
      await expect(page.getByRole('table', { name: 'Message details' }).getByText('hello from Passport')).toBeVisible();
      // A different expected signer fails the check.
      await page.getByPlaceholder(/Public key: 02/).fill('02' + '11'.repeat(32));
      await expect(page.locator('.message .header').filter({ hasText: /^Not verified$/ })).toBeVisible();
      await expect(page.getByText('The author is not the signer you expected.').first()).toBeVisible();
      await page.getByRole('button', { name: /^Bitcoin signed message$/ }).click();
      await page.getByRole('button', { name: /^Go back$/i }).click();
      await page.getByRole('button', { name: /^Create$/ }).click();
      await page.getByRole('button', { name: /^Bitcoin signed message$/ }).click();
      await expect(page.getByPlaceholder(/Enter the exact message/i)).toBeVisible();
    } finally {
      await page.close();
    }
  });

  test('Settings: Developer Mode, localhost Fabric Relay on the harness port, mesh register, back', async ({ context, extensionId, baseURL }) => {
    const page = await context.newPage();
    try {
      await loginWithTestMnemonic(page, extensionId);
      const harness = baseURL ?? 'http://localhost:3044';
      await ensureHarnessFabricNodeActive(page, harness);
      await page.getByRole('button', { name: /^Settings$/ }).click();
      await expect(page.getByText(`Relay: localhost:${harnessPort(harness)}`)).toBeVisible();
      await page.getByRole('button', { name: 'Fabric', exact: true }).click();
      await expect(page.getByRole('heading', { name: /Fabric Relay/i })).toBeVisible();
      await page.getByRole('button', { name: /Register background mesh/i }).click();
      await expect(page.getByText(/Background mesh registered/i)).toBeVisible({ timeout: 20000 });
      await page.getByRole('button', { name: /^All settings$/ }).click();
      await page.getByRole('button', { name: /^Back$/ }).click();
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' })).toBeVisible();
    } finally {
      await page.close();
    }
  });

  test('Connect & register shows RPC outcome when active node is local harness', async ({ context, extensionId, baseURL }) => {
    const page = await context.newPage();
    try {
      await loginWithTestMnemonic(page, extensionId);
      await ensureHarnessFabricNodeActive(page, baseURL);
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' })).toBeVisible();
      await page.getByRole('button', { name: /^Network/ }).click();
      await page.getByRole('button', { name: /Connect & register/i }).click();
      await page.locator('.ui.modal').getByRole('button', { name: 'Register' }).click();
      await expect(page.getByText(/Connected\.|HTTP \d+|Unexpected token|JSON|Failed to fetch/i)).toBeVisible({
        timeout: 20000
      });
    } finally {
      await page.close();
    }
  });

  test('Settings Clear Data confirm can be dismissed and dashboard remains', async ({ context, extensionId }) => {
    const page = await context.newPage();
    try {
      await loginWithTestMnemonic(page, extensionId);
      await page.getByRole('button', { name: /^Settings$/ }).click();
      await page.getByRole('button', { name: /Security/ }).first().click();
      await page.getByRole('button', { name: /^Clear Data$/ }).click();
      await expect(page.getByText('Erase all extension data?', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: /^Cancel$/ }).click();
      await page.getByRole('button', { name: /^All settings$/ }).click();
      await page.getByRole('button', { name: /^Back$/ }).click();
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' })).toBeVisible();
    } finally {
      await page.close();
    }
  });

  test('Add Account shows the account form and returns to dashboard', async ({ context, extensionId }) => {
    const page = await context.newPage();
    try {
      await loginWithTestMnemonic(page, extensionId);
      await page.getByLabel('Current account').click({ position: { x: 12, y: 12 } });
      await expect(page.locator('.message .header').filter({ hasText: /^Accounts$/ })).toHaveCount(0);
      await page.getByRole('button', { name: 'Accounts', exact: true }).click();
      await expect(page.locator('.message .header').filter({ hasText: /^Accounts$/ })).toBeVisible();
      await page.getByRole('button', { name: /^Add Account$/ }).click();
      await expect(page.locator('.message .header').filter({ hasText: /^Add Account$/ })).toBeVisible();
      await expect(page.getByRole('button', { name: /^Open Account$/ })).toBeVisible();
      await page.getByRole('button', { name: /Back to Dashboard/i }).click();
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' })).toBeVisible();
    } finally {
      await page.close();
    }
  });

  test('a locked wallet covers the window until the lock password is entered', async ({ context, extensionId }) => {
    test.setTimeout(180000);
    const page = await context.newPage();
    try {
      await loginWithTestMnemonic(page, extensionId);
      await page.getByRole('button', { name: /^Settings$/ }).click();
      await page.getByRole('button', { name: 'Lock', exact: true }).click();
      await page.getByRole('button', { name: /^Lock Passport$/ }).click();

      const dialog = page.locator('#passport-unlock-screen');
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('heading', { name: /Unlock your wallet/i })).toBeVisible();
      const covered = await page.evaluate(() => {
        const el = document.getElementById('passport-unlock-screen');
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return {
          top: rect.top,
          left: rect.left,
          width: rect.width,
          height: rect.height,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight
        };
      });
      expect(covered).not.toBeNull();
      expect(Math.abs(covered!.top)).toBeLessThanOrEqual(1);
      expect(Math.abs(covered!.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(covered!.width - covered!.innerWidth)).toBeLessThanOrEqual(1);
      expect(Math.abs(covered!.height - covered!.innerHeight)).toBeLessThanOrEqual(1);

      await dialog.getByRole('button', { name: /Forgot your lock password/i }).click();
      await expect(dialog.getByRole('heading', { name: 'Log out?' })).toBeVisible();
      await dialog.getByRole('button', { name: /^Cancel$/ }).click();
      await expect(dialog.getByRole('heading', { name: /Unlock your wallet/i })).toBeVisible();

      await page.reload({ waitUntil: 'domcontentloaded' });
      const lockedAgain = page.locator('#passport-unlock-screen');
      await expect(lockedAgain.getByRole('heading', { name: /Unlock your wallet/i })).toBeVisible({ timeout: 20000 });
      await lockedAgain.getByLabel('Lock password').fill('not-the-lock-password');
      await lockedAgain.getByRole('button', { name: /^Unlock$/ }).click();
      await expect(lockedAgain.getByText('Wrong lock password.')).toBeVisible({ timeout: 30000 });
      await lockedAgain.getByLabel('Lock password').fill(TEST_LOCK_PASSWORD);
      await lockedAgain.getByRole('button', { name: /^Unlock$/ }).click();
      await expect(page.locator('#passport-unlock-screen')).toBeHidden({ timeout: 30000 });
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' })).toBeVisible();
    } finally {
      await page.close();
    }
  });
});
