'use strict';

/**
 * For origins the user trusted via **Connect & register** (see IdentityManager + RegisterWebRTCPeer),
 * the service worker counts request and Content-Length bytes for those origins only.
 * The identity header is not attached: Chrome's initiatorDomains matches subdomains
 * and ignores the port, so a rule cannot be limited to the trusted origin.
 * No xprv; value mirrors public material already sent in RPC metadata. The trusted
 * origins are a list sealed with the unlocked master (`trustedLists`), so the
 * rules come down when Passport locks and go back up on unlock.
 */

import { FABRIC_STATE_STORAGE_KEY } from '../constants/fabricExtension';
import {
  DNR_IDENTITY_HEADER_RULE_ID_MAX,
  DNR_IDENTITY_HEADER_RULE_ID_MIN,
  FABRIC_TRUSTED_HTTP_ORIGINS_KEY
} from '../constants/identityOutband';
import { formatXFabricIdentityValue } from './identityOutbandValue';
import { swallowNonFatal } from '../utils/nonFatal';
import { privateGet } from '../utils/privateStore';
import { readTrustedList, writeTrustedList } from '../utils/trustedLists';
import { PASSPORT_MASTER_SESSION_KEY } from '../utils/passportVault';

type SimpleIdentity = { isCurrent?: boolean; publicKeyHex?: string; id?: string };

type Traffic = { requests: number; responseBytes: number; updated: number };
const trafficByOrigin: Record<string, Traffic> = {};
let trafficOrigins = new Set<string>();

function allReservedRuleIds (): number[] {
  const out: number[] = [];
  for (let id = DNR_IDENTITY_HEADER_RULE_ID_MIN; id <= DNR_IDENTITY_HEADER_RULE_ID_MAX; id++) {
    out.push(id);
  }
  return out;
}

function getHeader (headers: chrome.webRequest.HttpHeader[] | undefined, name: string): string | null {
  if (!headers) return null;
  const n = name.toLowerCase();
  for (const h of headers) {
    if (h && typeof h.name === 'string' && h.name.toLowerCase() === n) {
      return typeof h.value === 'string' ? h.value : null;
    }
  }
  return null;
}

export async function reapplyIdentityOutbandRules (): Promise<void> {
  const rawState = await privateGet(FABRIC_STATE_STORAGE_KEY);
  // Sealed with the master: locked, or written by anything else, means no header anywhere.
  const trustList = await readTrustedList(FABRIC_TRUSTED_HTTP_ORIGINS_KEY);
  const identities: SimpleIdentity[] =
    rawState && typeof rawState === 'object' && Array.isArray((rawState as { identities?: unknown }).identities)
      ? (rawState as { identities: SimpleIdentity[] }).identities
      : [];
  const cur = identities.find((i) => i.isCurrent) || identities[0];
  const headerValue = cur ? formatXFabricIdentityValue(cur) : null;
  const valid = Boolean(headerValue && headerValue !== 'unknown');

  trafficOrigins = new Set(
    valid ? trustList.filter((o) => {
      try {
        const u = new URL(o);
        return u.protocol === 'http:' || u.protocol === 'https:';
      } catch (err: unknown) {
        swallowNonFatal('identity-outband-trust-url', err);
        return false;
      }
    })
      : []
  );

  // Chrome's initiatorDomains matches every subdomain of the host and ignores
  // the port, so a header rule cannot be limited to the trusted origin. Do not
  // install one. Clearing the reserved ids drops any rule from an older build.
  if (typeof chrome !== 'undefined' && chrome.declarativeNetRequest?.updateDynamicRules) {
    try {
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: allReservedRuleIds(),
        addRules: []
      });
    } catch (e: unknown) {
      console.warn('[FABRIC:OUTBAND] updateDynamicRules failed', e);
    }
  }
  syncTrafficListeners([...trafficOrigins]);
}

function touchTraffic (origin: string, addBytes: number): void {
  if (!trafficOrigins.has(origin)) return;
  const t: Traffic = trafficByOrigin[origin] ?? { requests: 0, responseBytes: 0, updated: Date.now() };
  t.requests += 1;
  if (addBytes > 0) t.responseBytes += addBytes;
  t.updated = Date.now();
  trafficByOrigin[origin] = t;
}

function addResponseBytes (origin: string, n: number): void {
  if (!trafficOrigins.has(origin) || n <= 0) return;
  const t: Traffic = trafficByOrigin[origin] ?? { requests: 0, responseBytes: 0, updated: Date.now() };
  t.responseBytes += n;
  t.updated = Date.now();
  trafficByOrigin[origin] = t;
}

export function getFabricTrafficSnapshot (): { origins: string[]; byOrigin: Record<string, Traffic> } {
  const byOrigin: Record<string, Traffic> = {};
  for (const o of trafficOrigins) {
    if (trafficByOrigin[o]) byOrigin[o] = { ...trafficByOrigin[o] };
  }
  return { origins: Array.from(trafficOrigins), byOrigin };
}

/** Serialize read-modify-write on trusted origins to avoid concurrent drops. */
let mergeTrustedChain: Promise<void> = Promise.resolve();

export async function mergeTrustedNodeOrigin (origin: string): Promise<void> {
  const job = mergeTrustedChain.then(() => mergeTrustedNodeOriginImpl(origin));
  mergeTrustedChain = job.catch((err: unknown) => {
    swallowNonFatal('merge-trusted-node-origin', err);
  });
  await job;
}

async function mergeTrustedNodeOriginImpl (origin: string): Promise<void> {
  let u: URL;
  try {
    u = new URL(origin);
  } catch (err: unknown) {
    swallowNonFatal('merge-trusted-node-parse', err);
    return;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
  const o = u.origin;
  const cur = await readTrustedList(FABRIC_TRUSTED_HTTP_ORIGINS_KEY);
  if (cur.includes(o)) {
    return;
  }
  const next = [...cur, o].slice(-32);
  await writeTrustedList(FABRIC_TRUSTED_HTTP_ORIGINS_KEY, next);
}

export function initIdentityOutband (): void {
  void reapplyIdentityOutbandRules();

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[FABRIC_STATE_STORAGE_KEY] || changes[FABRIC_TRUSTED_HTTP_ORIGINS_KEY]) {
      void reapplyIdentityOutbandRules();
    }
  });
  if (chrome.storage.session && chrome.storage.session.onChanged) {
    // Unlocking or locking opens or closes the sealed list.
    chrome.storage.session.onChanged.addListener((changes) => {
      if (changes[PASSPORT_MASTER_SESSION_KEY] || changes['fabric.private.changed']) void reapplyIdentityOutbandRules();
    });
  }

}

type TrafficDetails = { url: string; responseHeaders?: chrome.webRequest.HttpHeader[] };

let requestListener: ((details: TrafficDetails) => void) | null = null;
let headersListener: ((details: TrafficDetails) => void) | null = null;

/** Count traffic only for the trusted origins, not every URL. */
function syncTrafficListeners (origins: string[]): void {
  const wr = typeof chrome !== 'undefined' ? chrome.webRequest : undefined;
  if (!wr?.onBeforeRequest || !wr.onHeadersReceived) return;
  if (requestListener) {
    wr.onBeforeRequest.removeListener(requestListener);
    requestListener = null;
  }
  if (headersListener) {
    wr.onHeadersReceived.removeListener(headersListener);
    headersListener = null;
  }
  const urls = origins.filter((origin) => {
    try {
      const u = new URL(origin);
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch (err: unknown) {
      swallowNonFatal('identity-traffic-url', err);
      return false;
    }
  }).map((origin) => `${origin}/*`);
  if (!urls.length) return;
  requestListener = (d) => {
    try {
      const origin = new URL(d.url).origin;
      if (!trafficOrigins.has(origin)) return;
      touchTraffic(origin, 0);
    } catch (err: unknown) {
      swallowNonFatal('identity-traffic-on-before', err);
    }
  };
  headersListener = (d) => {
    try {
      const origin = new URL(d.url).origin;
      if (!trafficOrigins.has(origin)) return;
      const cl = getHeader(d.responseHeaders, 'content-length');
      if (cl) {
        const n = parseInt(cl, 10);
        if (Number.isFinite(n) && n > 0) addResponseBytes(origin, n);
      }
    } catch (err: unknown) {
      swallowNonFatal('identity-traffic-on-headers', err);
    }
  };
  wr.onBeforeRequest.addListener(requestListener, { urls });
  wr.onHeadersReceived.addListener(headersListener, { urls }, ['responseHeaders']);
}
