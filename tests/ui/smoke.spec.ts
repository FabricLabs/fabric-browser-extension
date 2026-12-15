'use strict';

import { test, expect } from './extension.fixtures';
import { waitForPassport } from './helpers/passportHello';

test.describe('@fabric/passport UI smoke', () => {
  test('test.html shows the harness heading', async ({ context, baseURL }) => {
    const page = await context.newPage();
    try {
      await page.goto(`${baseURL}/test.html`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('h1')).toContainText('Fabric Extension Test Page');
    } finally {
      await page.close();
    }
  });

  test('popup document loads React root', async ({ context, extensionId }) => {
    const page = await context.newPage();
    try {
      await page.goto(`chrome-extension://${extensionId}/popup.html`, { waitUntil: 'domcontentloaded' });
      await expect(page).toHaveTitle(/fabric|passport/i);
      await expect(page.locator('#fabric-root')).toBeVisible({ timeout: 20000 });
    } finally {
      await page.close();
    }
  });

  test('content script answers PASSPORT_HELLO on a port and writes nothing into the page', async ({ context, baseURL, extensionId }) => {
    const page = await context.newPage();
    try {
      await page.goto(`${baseURL}/test.html`, { waitUntil: 'domcontentloaded' });
      const hello = await waitForPassport(page);
      expect(hello).toMatchObject({ type: 'PASSPORT_HELLO', v: 2 });
      // No marker for a page to fingerprint the install with.
      const marker = await page.evaluate(() => document.documentElement?.getAttribute('data-fabric-passport'));
      expect(marker).toBeNull();
      // A hello without a port gets no answer anywhere the page can read.
      const leaked = await page.evaluate(() => new Promise((resolve) => {
        const seen: unknown[] = [];
        const onMessage = (event: MessageEvent) => {
          if (event.data && event.data.type === 'PASSPORT_HELLO' && event.data.source !== 'fabric-site') seen.push(event.data);
        };
        window.addEventListener('message', onMessage);
        window.postMessage({ source: 'fabric-site', type: 'PASSPORT_HELLO', v: 2 }, window.location.origin);
        setTimeout(() => { window.removeEventListener('message', onMessage); resolve(seen.length); }, 500);
      }));
      expect(leaked).toBe(0);
    } finally {
      await page.close();
    }
  });
});
