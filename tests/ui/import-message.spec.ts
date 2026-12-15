'use strict';

import { test, expect } from './extension.fixtures';
import { loginWithTestMnemonic, openFabricSettings, openMessages } from './helpers/popupAuth';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('../../src/utils/loadFabricPassport');

/** A GoonCitizen GroupOffer share, signed by someone else (typed-field CONTRACT_MESSAGE). */
function groupOfferUri (): string {
  const key = new core.Key();
  const pub = key.public.encodeCompressed('hex');
  const msg = core.Message.fromLegacyBody('CONTRACT_MESSAGE', {
    contract: 'ff'.repeat(32),
    type: 'GroupShare',
    actor: { publicKey: pub, id: pub },
    object: {
      kind: 'GroupOffer',
      offerId: 'aa'.repeat(16),
      groupId: 'g-ironclad',
      contractId: 'ff'.repeat(32),
      definition: {
        name: 'GoonCitizenGroup',
        groupId: 'g-ironclad',
        proposedPolicy: { validators: [pub], threshold: 1 },
        meta: { name: 'Ironclad Haulers', visibility: 'public' }
      },
      meta: { name: 'Ironclad Haulers', visibility: 'public' },
      note: 'come haul with us',
      offeredAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
      offeredBy: pub
    }
  });
  msg.signWithKey(key);
  return core.fabricUri.encodeFabricUri(msg);
}

test.describe('@fabric/passport Import Message → Statechain', () => {
  test.describe.configure({ timeout: 120000 });

  test('imports a GoonCitizen group invitation, adopts it, and lists it in Messages', async ({ context, extensionId }) => {
    const page = await context.newPage();
    try {
      await loginWithTestMnemonic(page, extensionId);

      await openMessages(page, extensionId);
      await expect(page.getByText('No messages yet. Import one and adopt it.')).toBeVisible();
      // A new Passport's contract starts at its genesis.
      await expect(page.getByRole('list', { name: 'Audit trail' }).getByText(/Passport created/)).toBeVisible();

      await page.getByRole('button', { name: /^Import$/ }).click();
      await page.getByPlaceholder('fabric:…').fill(groupOfferUri());
      await expect(page.locator('.message .header').filter({ hasText: /^Verified$/ })).toBeVisible();
      const card = page.getByLabel('Message kind');
      await expect(card.getByText('Group invitation')).toBeVisible();
      await expect(card.getByText('Ironclad Haulers', { exact: true }).first()).toBeVisible();
      await expect(card.getByText('come haul with us')).toBeVisible();

      await page.getByRole('button', { name: /^Adopt to Statechain$/ }).click();
      await expect(page.getByText(/Adopted into your Statechain \(clock \d+\)/)).toBeVisible();
      await page.screenshot({ path: 'test-results/import-adopted.png', fullPage: true });
      await page.getByRole('button', { name: /In your Statechain: open Messages/ }).click();

      const list = page.getByRole('list', { name: 'Adopted messages' });
      await expect(list.getByText('Ironclad Haulers').first()).toBeVisible();
      await expect(page.getByRole('table', { name: 'Passport contract' }).getByText('Verified from genesis')).toBeVisible();
      await expect(page.getByRole('list', { name: 'Audit trail' }).getByText(/Adopted Group invitation: Ironclad Haulers/)).toBeVisible();
      await page.screenshot({ path: 'test-results/messages.png', fullPage: true });
      await page.getByRole('button', { name: /^Go back$/ }).click();
      await expect(page.getByRole('button', { name: /^Messages \(1\)$/ })).toBeVisible();

      // The group invitation names a GoonCitizen contract: it is listed under Contracts.
      const contracts = page.getByRole('list', { name: 'Contracts' });
      await expect(contracts.getByText('Passport contract')).toBeVisible();
      const goon = contracts.getByRole('button', { name: /^Application contract ffffffffffff/ });
      await expect(goon).toBeVisible();
      await goon.click();
      await expect(contracts.getByRole('list', { name: /^Messages of / }).getByText('Ironclad Haulers')).toBeVisible();

      // Survives reopening the page.
      await openFabricSettings(page, extensionId);
      await expect(page.getByRole('button', { name: /^Messages \(1\)$/ })).toBeVisible({ timeout: 15000 });
      await page.getByRole('button', { name: /^Messages \(1\)$/ }).click();
      await page.getByRole('list', { name: 'Adopted messages' }).getByText('Ironclad Haulers').first().click();
      await page.getByRole('button', { name: /^Remove$/ }).click();
      await expect(page.getByText('No messages yet. Import one and adopt it.')).toBeVisible();
      // Removing keeps the history: both entries stay in the audit trail.
      const trail = page.getByRole('list', { name: 'Audit trail' });
      await expect(trail.getByText(/Removed Group invitation: Ironclad Haulers/)).toBeVisible();
      await expect(trail.getByText(/Adopted Group invitation: Ironclad Haulers/)).toBeVisible();
    } finally {
      await page.close();
    }
  });

  test('renaming an account records a nickname with a P2P_PEER_ALIAS frame', async ({ context, extensionId }) => {
    const page = await context.newPage();
    try {
      await loginWithTestMnemonic(page, extensionId);
      await page.getByLabel('Current account').click({ position: { x: 12, y: 12 } });
      await page.getByRole('button', { name: 'Rename account' }).click();
      await page.getByPlaceholder('Enter identity name').fill('Field Ops');
      await page.getByRole('button', { name: 'Save name' }).click();
      await expect(page.getByLabel('Account details').getByText('Field Ops').first()).toBeVisible();
      await page.getByRole('button', { name: /^Back$/ }).click();

      await openMessages(page, extensionId);
      const trail = page.getByRole('list', { name: 'Audit trail' });
      const entry = trail.getByText(/nicknamed “Field Ops”/);
      await expect(entry).toBeVisible({ timeout: 15000 });
      await entry.click();
      await expect(page.getByRole('button', { name: /Copy nickname for peers/ })).toBeVisible();
      await page.screenshot({ path: 'test-results/messages-audit.png', fullPage: true });
    } finally {
      await page.close();
    }
  });
});
