'use strict';

import { test, expect } from './extension.fixtures';
import { loginWithTestMnemonic } from './helpers/popupAuth';

test.describe('@fabric/passport wallet & identity detail', () => {
  test.describe.configure({ timeout: 120000 });

  test('Wallet shows history and opens Send and Receive as their own screens', async ({ context, extensionId }) => {
    const page = await context.newPage();
    try {
      await loginWithTestMnemonic(page, extensionId);
      await page.getByRole('button', { name: /^Transaction history/ }).click();
      await expect(page.getByRole('heading', { name: /^Wallet$/i })).toBeVisible();
      await expect(page.getByText('No transactions yet.')).toBeVisible({ timeout: 20000 });
      await page.getByRole('button', { name: /^Send$/ }).click();
      await expect(page.getByRole('heading', { name: /^Send$/ })).toBeVisible();
      await page.getByRole('button', { name: /^Back$/ }).click();
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' })).toBeVisible();
    } finally {
      await page.close();
    }
  });

  test('Receive shows a QR code and keeps every address it hands out', async ({ context, extensionId }) => {
    const page = await context.newPage();
    try {
      await loginWithTestMnemonic(page, extensionId);
      await page.getByRole('button', { name: /^Receive$/ }).click();
      await expect(page.getByRole('heading', { name: /^Receive$/ })).toBeVisible();
      const qr = page.getByRole('img', { name: /^QR code for bitcoin:bc1q/ });
      await expect(qr).toBeVisible({ timeout: 15000 });
      const first = await page.getByTestId('receive-address').innerText();
      const list = page.getByRole('list', { name: 'Receive addresses' });
      await expect(list.getByText('#0')).toBeVisible();

      // An amount and label go into the payment request the QR code carries.
      await page.locator('.field').filter({ hasText: 'Amount (sats, optional)' }).locator('input').fill('150000');
      await page.locator('.field').filter({ hasText: 'Label (optional)' }).locator('input').fill('Field Ops');
      await expect(page.getByRole('img', { name: `QR code for bitcoin:${first}?amount=0.0015&label=Field%20Ops` })).toBeVisible();

      await page.getByRole('button', { name: /New address/ }).click();
      await expect(list.getByText('#1')).toBeVisible();
      const second = await page.getByTestId('receive-address').innerText();
      expect(second).not.toBe(first);
      await page.screenshot({ path: 'test-results/receive.png', fullPage: true });

      // The history survives leaving and coming back, and an old address can be shown again.
      await page.getByRole('button', { name: /^Back$/ }).click();
      await page.getByRole('button', { name: /^Receive$/ }).click();
      await expect(page.getByRole('list', { name: 'Receive addresses' }).getByText('#1')).toBeVisible({ timeout: 15000 });
      await page.getByRole('list', { name: 'Receive addresses' }).getByText('#0').click();
      await expect(page.getByTestId('receive-address')).toHaveText(first);
    } finally {
      await page.close();
    }
  });

  test('Send reads a bitcoin: payment request and refuses one for another network', async ({ context, extensionId }) => {
    const page = await context.newPage();
    try {
      await loginWithTestMnemonic(page, extensionId);
      await page.getByRole('button', { name: /^Send$/ }).click();
      await expect(page.getByRole('heading', { name: /^Send$/ })).toBeVisible();
      const payTo = page.getByPlaceholder('Address or bitcoin: payment request');
      await payTo.fill('bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq?amount=0.0015&label=Field%20Ops&message=Hull%20repairs');
      const req = page.getByLabel('Payment request');
      await expect(req.getByText('Field Ops')).toBeVisible();
      await expect(req.getByText('Hull repairs')).toBeVisible();
      await expect(page.locator('.field').filter({ hasText: 'Amount (sats)' }).locator('input')).toHaveValue('150000');
      await expect(page.getByLabel('Coins').or(page.getByText(/Choose a Fabric node|No confirmed coins|could not list coins/i)).first()).toBeVisible({ timeout: 20000 });
      await page.screenshot({ path: 'test-results/send.png', fullPage: true });

      await payTo.fill('bitcoin:bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080');
      await expect(page.getByText(/That address is for regtest, but this account is on mainnet/)).toBeVisible();
      await payTo.fill('bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq?req-future=1');
      await expect(page.getByText(/requires "future"/)).toBeVisible();
    } finally {
      await page.close();
    }
  });

  test('Identity detail shows Balance / keys and Back returns to dashboard', async ({ context, extensionId }) => {
    const page = await context.newPage();
    try {
      await loginWithTestMnemonic(page, extensionId);
      await page.getByLabel('Current account').click({ position: { x: 12, y: 12 } });
      await expect(page.getByRole('heading', { name: /Balance/i })).toBeVisible();
      await expect(page.getByRole('heading', { name: /^Identity$/i })).toBeVisible();
      await expect(page.getByRole('heading', { name: /^Public key$/i })).toBeVisible();
      await expect(page.getByRole('heading', { name: /^Escrow key \(cosigner\)$/i })).toBeVisible();
      await expect(page.getByRole('heading', { name: /^Wallet xpub \(SegWit/i })).toBeVisible();
      await page.getByRole('button', { name: /^Back$/ }).click();
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' })).toBeVisible();
    } finally {
      await page.close();
    }
  });

  test('Add Account opens another account from the same seed', async ({ context, extensionId }) => {
    const page = await context.newPage();
    try {
      await loginWithTestMnemonic(page, extensionId);
      await page.getByLabel('Current account').click({ position: { x: 12, y: 12 } });
      await page.getByRole('button', { name: 'Accounts', exact: true }).click();
      await page.getByRole('button', { name: /^Add Account$/ }).click();
      await page.locator('.field').filter({ hasText: 'Account number' }).locator('input').fill('1');
      await page.getByRole('button', { name: /^Open Account$/ }).click();
      await expect(page.getByRole('toolbar', { name: 'Wallet and peer shortcuts' })).toBeVisible();
      // Both accounts are listed on the account detail page.
      await page.getByLabel('Current account').click({ position: { x: 12, y: 12 } });
      await page.getByRole('button', { name: 'Accounts', exact: true }).click();
      await expect(page.getByText(/#1 · mainnet/).first()).toBeVisible();
      await expect(page.getByText(/#0 · mainnet/).first()).toBeVisible();
    } finally {
      await page.close();
    }
  });
});
