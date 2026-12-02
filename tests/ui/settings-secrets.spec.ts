'use strict';

import { expect } from '@playwright/test';
import { test } from './extension.fixtures';
import { loginWithTestMnemonic } from './helpers/popupAuth';
import { TEST_LOCK_PASSWORD } from './constants';

/** The default playnet node's RPC user and password (`nodeCatalog.ts`). */
const PLAYNET_USER = 'ahp7iuGhae8mooBahFaYieyaixei6too';
const PLAYNET_PASS = 'naiRe9wo5vieFayohje5aegheenoh4ee';

type Stored = { state: unknown; secrets: { v?: number; iv?: string; ct?: string } | null };

async function readPrivateStore (page: import('@playwright/test').Page): Promise<Stored> {
  return page.evaluate(() => new Promise<Stored>((resolve, reject) => {
    const req = indexedDB.open('fabric-passport-private', 1);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const store = req.result.transaction('kv', 'readonly').objectStore('kv');
      const a = store.get('fabric_state');
      const b = store.get('fabric.settings.secrets');
      b.onsuccess = () => resolve({ state: a.result ?? null, secrets: b.result ?? null });
      b.onerror = () => reject(b.error);
    };
  }));
}

test.describe('Settings secrets (audit M3)', () => {
  test('RPC credentials are sealed under the master, never stored in plain form', async ({ context, extensionId }) => {
    const page = await context.newPage();
    await loginWithTestMnemonic(page, extensionId);

    // Unlocked: the default playnet node's credentials move into the sealed record.
    await expect.poll(async () => !!(await readPrivateStore(page)).secrets, { timeout: 15000 }).toBe(true);
    const unlocked = await readPrivateStore(page);
    const plainState = JSON.stringify(unlocked.state);
    expect(plainState).not.toContain(PLAYNET_PASS);
    expect(plainState).not.toContain(PLAYNET_USER);
    expect(plainState).toContain('127.0.0.1:20444');
    expect(unlocked.secrets && unlocked.secrets.v).toBe(1);
    expect(JSON.stringify(unlocked.secrets)).not.toContain(PLAYNET_PASS);

    // Lock (drop the open master) and reopen: nothing plain comes back, and the record is untouched.
    await page.evaluate(() => chrome.storage.session.remove('fabric.passport.master'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('#passport-lock-password')).toBeVisible({ timeout: 20000 });
    await page.waitForTimeout(1000);
    const locked = await readPrivateStore(page);
    expect(JSON.stringify(locked.state)).not.toContain(PLAYNET_PASS);
    expect(locked.secrets).toEqual(unlocked.secrets);

    // Unlock: the record opens and is sealed again (a record that failed to
    // open would merge nothing, and the next write would remove it).
    await page.locator('#passport-lock-password').fill(TEST_LOCK_PASSWORD);
    await page.locator('#passport-lock-password').press('Enter');
    await expect(page.locator('#passport-lock-password')).toBeHidden({ timeout: 30000 });
    await expect.poll(async () => {
      const s = (await readPrivateStore(page)).secrets;
      return !!s && s.iv !== (unlocked.secrets && unlocked.secrets.iv);
    }, { timeout: 15000 }).toBe(true);
    const reopened = await readPrivateStore(page);
    expect(JSON.stringify(reopened.state)).not.toContain(PLAYNET_PASS);
  });
});
