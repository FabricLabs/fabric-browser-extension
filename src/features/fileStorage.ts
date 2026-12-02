'use strict';

/**
 * File Storage when `PASSPORT_FILE_STORAGE=1`: page index, budget agent, and
 * the Settings sections. The release build replaces this module with
 * `fileStorage.off.ts` before it is parsed, so none of these imports ship.
 */

import type React from 'react';
import { INVENTORY_RESPONSE } from '../fabric/messageTypes';
import { getPageIndex } from '../services/pageIndex';
import {
  configureMarketAgent,
  getMarketAgent,
  persistMarketAgent,
  setMarketMeshPoster,
  tickMarketAgent
} from '../services/marketRuntime';
import type { MarketAgentSettings } from '../services/market';
import { swallowNonFatal } from '../utils/nonFatal';
import type { SettingsMenuItem, SettingsSectionId } from '../UIElements/settings/SettingsMenu';

// Loaded only when a caller draws the Settings sections, so the service worker
// does not pull the panels in just by handling messages.
function ui (): typeof import('./fileStorageUi') {
  return require('./fileStorageUi');
}

export function fileStorageMenuItems (): SettingsMenuItem[] {
  return ui().fileStorageMenuItems();
}

export function FileStorageSection (props: { section: SettingsSectionId }): React.ReactElement | null {
  return ui().FileStorageSection(props);
}

export type FileStorageDisposition = 'ignore' | 'async' | 'swallow';

export function startFileStorage (postToMesh: (msg: object) => void): void {
  setMarketMeshPoster(postToMesh);
}

export function tickFileStorage (): Promise<{ planned: number; opened: number; skipped: number }> {
  return tickMarketAgent();
}

export function handleFileStorageMessage (
  m: Record<string, unknown>,
  sendResponse: (response?: unknown) => void
): FileStorageDisposition {
  if (m.type === 'FABRIC_PAGE_INDEX_LIST') {
    const limit = typeof m.limit === 'number' ? m.limit : 50;
    void (async () => {
      const index = getPageIndex();
      const pages = (await index.listPages()).slice(0, limit);
      const items = [];
      for (const page of pages) {
        const locations = await index.locatePage({ url: page.url, merkleRootHex: page.merkleRootHex });
        items.push({
          url: page.url,
          title: page.title || null,
          merkleRootHex: page.merkleRootHex,
          blobTotal: page.blobTotal,
          size: page.size,
          providers: locations.reduce((n, l) => n + (l.providers ? l.providers.length : 0), 0),
          blobs: page.blobs.map((b) => ({ index: b.index, blobHashHex: b.blobHashHex, size: b.size }))
        });
      }
      sendResponse({ ok: true, items });
    })().catch((e) => sendResponse({ ok: false, error: String(e) }));
    return 'async';
  }

  if (m.type === 'FABRIC_MARKET_STATUS') {
    void getMarketAgent()
      .then((agent) => sendResponse({ ok: true, status: agent.status() }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return 'async';
  }

  if (m.type === 'FABRIC_MARKET_CONFIGURE') {
    const patch = (m.settings && typeof m.settings === 'object') ? m.settings as MarketAgentSettings : {};
    void configureMarketAgent(patch)
      .then((agent) => sendResponse({ ok: true, status: agent.status() }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return 'async';
  }

  if (m.type === 'FABRIC_MARKET_WANT') {
    void getMarketAgent()
      .then(async (agent) => {
        const want = agent.want(String(m.merkleRootHex || ''), {
          documentId: typeof m.documentId === 'string' ? m.documentId : undefined,
          blobTotal: typeof m.blobTotal === 'number' ? m.blobTotal : undefined,
          maxSats: typeof m.maxSats === 'number' ? m.maxSats : undefined
        });
        const tick = agent.tick();
        await persistMarketAgent();
        sendResponse({ ok: true, want, tick, status: agent.status() });
      })
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return 'async';
  }

  if (m.type === 'FABRIC_MARKET_FORGET') {
    void getMarketAgent()
      .then(async (agent) => {
        const removed = agent.forget(String(m.merkleRootHex || ''));
        await persistMarketAgent();
        sendResponse({ ok: true, removed, status: agent.status() });
      })
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return 'async';
  }

  if (m.type === 'FABRIC_MARKET_TICK') {
    void tickMarketAgent()
      .then(async (tick) => sendResponse({ ok: true, tick, status: (await getMarketAgent()).status() }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return 'async';
  }

  if (m.type === 'FABRIC_NODE_MESSAGE' && m.messageType === INVENTORY_RESPONSE && m.payload && typeof m.payload === 'object') {
    const payload = m.payload as Record<string, unknown>;
    void getPageIndex().ingestInventoryResponse({
      origin: typeof m.nodeAddress === 'string' ? m.nodeAddress : undefined,
      payload,
      signerPubkeyHex: typeof payload.signerPubkeyHex === 'string' ? payload.signerPubkeyHex : null
    }).catch((err: unknown) => swallowNonFatal('page-index-inventory', err));
    return 'swallow';
  }

  return 'ignore';
}
