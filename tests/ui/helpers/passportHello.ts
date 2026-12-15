'use strict';

import type { Page } from '@playwright/test';

export interface PassportHelloAnswer {
  type: string;
  v: number;
  peer?: number;
}

/**
 * Wait until Passport's content script answers on `page`, the way sites find
 * it: `{ source: 'fabric-site', type: 'PASSPORT_HELLO' }` posted with a
 * transferred `MessagePort`, answered on that port only. Passport writes
 * nothing into the page's DOM, so there is no marker to look for.
 */
export async function waitForPassport (page: Page, timeoutMs = 20000): Promise<PassportHelloAnswer> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown = null;
  while (Date.now() < deadline) {
    last = await page.evaluate(() => new Promise((resolve) => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => { channel.port1.close(); resolve(null); }, 500);
      channel.port1.onmessage = (event) => {
        clearTimeout(timer);
        channel.port1.close();
        resolve(event.data);
      };
      window.postMessage({ source: 'fabric-site', type: 'PASSPORT_HELLO', v: 2 }, window.location.origin, [channel.port2]);
    }));
    if (last && typeof last === 'object' && (last as PassportHelloAnswer).type === 'PASSPORT_HELLO') return last as PassportHelloAnswer;
  }
  throw new Error(`Passport did not answer PASSPORT_HELLO within ${timeoutMs} ms`);
}
