/// <reference types="chrome"/>
'use strict';

import type { BrowserContext } from '@playwright/test';
import { FABRIC_MESH_HUB_REGISTRATION_KEY } from '../../../src/constants/fabricExtension';

export { FABRIC_MESH_HUB_REGISTRATION_KEY };

/**
 * Read `chrome.storage.local` from an extension page (popup has `chrome.storage` API).
 */
export async function readExtensionLocalStorage (extensionPage: {
  evaluate: <T>(fn: () => T | Promise<T>) => Promise<T>;
}): Promise<Record<string, unknown>> {
  return extensionPage.evaluate(
    () =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        try {
          chrome.storage.local.get(null, (data) => {
            const err = chrome.runtime.lastError;
            if (err) reject(new Error(err.message));
            else resolve(data as Record<string, unknown>);
          });
        } catch (e) {
          reject(e);
        }
      })
  );
}

/**
 * The extension's private key-value store (`src/utils/privateStore.ts`):
 * IndexedDB on the extension origin, where the mesh registration lives. Run
 * on an extension page; `op` is `get` or `delete`.
 */
async function privateStoreOp (
  context: BrowserContext,
  extensionId: string,
  op: 'get' | 'delete',
  key: string
): Promise<unknown> {
  const page = await context.newPage();
  try {
    await page.goto(`chrome-extension://${extensionId}/popup.html`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    return await page.evaluate(
      ({ op, key }) =>
        new Promise((resolve, reject) => {
          const open = indexedDB.open('fabric-passport-private', 1);
          open.onupgradeneeded = () => {
            if (!open.result.objectStoreNames.contains('kv')) open.result.createObjectStore('kv');
          };
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            const store = db.transaction('kv', op === 'get' ? 'readonly' : 'readwrite').objectStore('kv');
            const req = op === 'get' ? store.get(key) : store.delete(key);
            req.onsuccess = () => { db.close(); resolve(op === 'get' ? req.result : undefined); };
            req.onerror = () => { db.close(); reject(req.error); };
          };
        }),
      { op, key }
    );
  } finally {
    await page.close();
  }
}

export async function clearMeshHubRegistration (context: BrowserContext, extensionId: string): Promise<void> {
  await privateStoreOp(context, extensionId, 'delete', FABRIC_MESH_HUB_REGISTRATION_KEY);
}

/** The mesh Hub registration Passport keeps in its private store, or undefined. */
export async function readMeshHubRegistration (
  context: BrowserContext,
  extensionId: string
): Promise<Record<string, unknown> | undefined> {
  const raw = await privateStoreOp(context, extensionId, 'get', FABRIC_MESH_HUB_REGISTRATION_KEY);
  return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
}
