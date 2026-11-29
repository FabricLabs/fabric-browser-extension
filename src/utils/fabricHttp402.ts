'use strict';

import { Buffer } from 'buffer';
import { swallowNonFatal } from './nonFatal';

/** Reject pathological header values before base64 decode / JSON parse. */
const MAX_PAYMENT_REQUEST_HEADER_CHARS = 16384;

/** Cap L402 param token passes so hostile `WWW-Authenticate` cannot spin the regex loop. */
const L402_WWW_AUTHENTICATE_PARAM_MAX = 64;

export interface FabricPaymentRequestPayload {
  v?: number;
  headerTransport?: string;
  scheme?: string;
  documentExchange?: {
    offerType?: string;
    responseType?: string;
    inventoryWireOpcodes?: { request?: string; response?: string };
    specification?: string;
  };
  invoice?: {
    id?: string;
    amount?: number | string;
    currency?: string;
    bolt11?: string;
    memo?: string;
  };
  documentOffer?: {
    documentId?: string;
    contentHashHex?: string;
    purchasePriceSats?: number;
    network?: string;
  };
  path?: string;
  detail?: string;
}

const BOLT11_MULTIPLIER: Record<string, number> = {
  m: 1e-3,
  u: 1e-6,
  n: 1e-9,
  p: 1e-12
};

/**
 * Satoshis named in a BOLT11 human-readable part (`lnbc10u1…`), or null when
 * the invoice names no amount. This is the invoice's own number, not a site's claim.
 */
export function bolt11AmountSats (invoice: string | null | undefined): number | null {
  const hrp = String(invoice || '').trim().toLowerCase().split('1')[0];
  const match = /^ln[a-z]+(\d+)([munp])?$/.exec(hrp);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 0) return null;
  const btc = value * (match[2] ? BOLT11_MULTIPLIER[match[2]] : 1);
  const sats = btc * 1e8;
  if (!Number.isFinite(sats) || sats < 0 || Math.abs(sats - Math.round(sats)) > 1e-4) return null;
  return Math.round(sats);
}

export function decodeFabricPaymentRequestHeader (encoded: string | null | undefined): FabricPaymentRequestPayload | null {
  if (!encoded || typeof encoded !== 'string') return null;
  const raw = encoded.trim();
  if (!raw || raw.length > MAX_PAYMENT_REQUEST_HEADER_CHARS) return null;
  try {
    // The browser `buffer` polyfill has no `base64url` encoding.
    const json = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const o = JSON.parse(json);
    return o && typeof o === 'object' && !Array.isArray(o) ? (o as FabricPaymentRequestPayload) : null;
  } catch (err: unknown) {
    swallowNonFatal('fabric-payment-request-decode', err);
    return null;
  }
}

/**
 * Parse Lightning L402 `WWW-Authenticate` challenge (RFC 7235-style `key="value"` params).
 * Stops after a bounded number of `key="value"` matches (see `L402_WWW_AUTHENTICATE_PARAM_MAX`).
 */
export function parseL402WWWAuthenticate (value: string | null | undefined): { invoice?: string; macaroon?: string } {
  const v = String(value || '').trim();
  if (!v || !/^L402\b/i.test(v)) return {};
  const out: { invoice?: string; macaroon?: string } = {};
  const re = /([A-Za-z0-9_]+)="((?:[^"\\]|\\.)*)"/g;
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = re.exec(v)) !== null && guard < L402_WWW_AUTHENTICATE_PARAM_MAX) {
    guard += 1;
    const key = m[1].toLowerCase();
    const val = m[2].replace(/\\(.)/g, '$1').trim();
    if (key === 'invoice') out.invoice = val;
    if (key === 'macaroon') out.macaroon = val;
  }
  return out;
}

export function resolveBolt11From402 (
  fabricHeaderUtf8Json: FabricPaymentRequestPayload | null,
  wwwAuthenticate: string | null | undefined
): string | undefined {
  const lnRaw = fabricHeaderUtf8Json?.invoice?.bolt11;
  if (typeof lnRaw === 'string') {
    const ln = lnRaw.trim();
    if (ln.startsWith('ln')) return ln;
  }
  const l402 = parseL402WWWAuthenticate(wwwAuthenticate);
  if (typeof l402.invoice === 'string') {
    const inv = l402.invoice.trim();
    if (inv.startsWith('ln')) return inv;
  }
  return undefined;
}
