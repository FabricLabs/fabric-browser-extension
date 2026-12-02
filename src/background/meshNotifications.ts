'use strict';

/**
 * What Passport does with a notifiable frame from the Hub mesh
 * (`FABRIC_NODE_MESSAGE` from the offscreen document).
 *
 * Anyone in the Hub's mesh, and the Hub itself, can send these frames, so:
 *
 * - The OS notification never carries text from the frame. It names the kind
 *   of message, the Hub host, and whether the frame was signed (and by which
 *   key). The text stays in the popup, next to that author.
 * - Notifications are rate-limited: one per Hub and message type per
 *   {@link MESH_NOTIFY_GAP_MS}, and at most {@link MESH_NOTIFY_MAX_PER_WINDOW}
 *   per {@link MESH_NOTIFY_WINDOW_MS} overall. Frames over the limit are still
 *   stored for the popup.
 * - Stored rows live under their own prefix, so a frame can never overwrite a
 *   linked signer's request row. They are capped at {@link MAX_MESH_ROWS}.
 * - Types Passport only takes through a verified channel (a linked signer's
 *   `DelegationRequest`) are refused from the mesh.
 */

import { DELEGATION_REQUEST } from '../fabric/messageTypes';

/** Datastore prefix for rows from the mesh (listed with every `notification:` row). */
export const MESH_ROW_PREFIX = 'notification:mesh:';
/** Most mesh rows kept; older ones are removed. */
export const MAX_MESH_ROWS = 200;
/** Quiet time per Hub and message type. */
export const MESH_NOTIFY_GAP_MS = 30_000;
export const MESH_NOTIFY_WINDOW_MS = 60_000;
export const MESH_NOTIFY_MAX_PER_WINDOW = 5;

/** Types that never come from the mesh. */
export const MESH_REFUSED_TYPES: ReadonlySet<string> = new Set([DELEGATION_REQUEST]);

/** `abcd1234…wxyz` for a 64-hex x-only key, or ''. */
export function shortAuthor (author: string | null | undefined): string {
  const hex = typeof author === 'string' ? author.toLowerCase() : '';
  return /^[0-9a-f]{64}$/.test(hex) ? `${hex.slice(0, 8)}…${hex.slice(-4)}` : '';
}

/** The Hub's host for display, or a neutral name. Never page or frame text. */
export function meshHostLabel (nodeAddress: unknown): string {
  if (typeof nodeAddress !== 'string' || !nodeAddress.trim()) return 'your Fabric node';
  const raw = nodeAddress.trim();
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).host || 'your Fabric node';
  } catch {
    return 'your Fabric node';
  }
}

/**
 * OS notification text for a mesh frame. Built only from Passport's own label,
 * the Hub host, and the verified author, never from the frame's text.
 */
export function meshNotificationText (params: { label: string; nodeAddress: unknown; author: string | null | undefined }): string {
  const who = shortAuthor(params.author);
  const signed = who ? `Signed by ${who}.` : 'Not signed.';
  return `${params.label} on ${meshHostLabel(params.nodeAddress)}. ${signed} Open Passport to read it.`;
}

export type MeshNotifyLimiter = {
  /** True when a notification may show now; records it when so. */
  allow: (nodeAddress: string, messageType: string, now?: number) => boolean;
};

export function createMeshNotifyLimiter (opts: { gapMs?: number; windowMs?: number; maxPerWindow?: number } = {}): MeshNotifyLimiter {
  const gapMs = opts.gapMs ?? MESH_NOTIFY_GAP_MS;
  const windowMs = opts.windowMs ?? MESH_NOTIFY_WINDOW_MS;
  const maxPerWindow = opts.maxPerWindow ?? MESH_NOTIFY_MAX_PER_WINDOW;
  const last = new Map<string, number>();
  let shown: number[] = [];
  return {
    allow (nodeAddress: string, messageType: string, now: number = Date.now()): boolean {
      shown = shown.filter((t) => now - t < windowMs);
      const key = `${nodeAddress}\n${messageType}`;
      const prev = last.get(key);
      if (prev != null && now - prev < gapMs) return false;
      if (shown.length >= maxPerWindow) return false;
      last.set(key, now);
      shown.push(now);
      if (last.size > 512) {
        for (const [k, t] of last) if (now - t >= gapMs) last.delete(k);
      }
      return true;
    }
  };
}

function randomId (): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Datastore key for a mesh row. A payload id (`inviteId`, `proposalId`, `id`)
 * still folds repeats of the same item into one row, but only within the mesh
 * prefix, and only when it is a plain token.
 */
export function meshRowKey (messageType: string, payload: Record<string, unknown>, random: () => string = randomId): string {
  const type = String(messageType || 'unknown').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'unknown';
  const candidate = [payload.inviteId, payload.proposalId, payload.id].find((v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v));
  const id = typeof candidate === 'string' ? candidate.slice(0, 32) : random();
  return `${MESH_ROW_PREFIX}${type}:${id}`;
}

/**
 * Rows to delete so that at most `keep` remain, oldest first. Rows without a
 * time sort as oldest.
 * @param rows `{ key, receivedAt }` for every row under the prefix.
 */
export function rowsToPrune (rows: Array<{ key: string; receivedAt?: unknown }>, keep: number = MAX_MESH_ROWS): string[] {
  if (rows.length <= keep) return [];
  const sorted = [...rows].sort((a, b) => (Number(b.receivedAt) || 0) - (Number(a.receivedAt) || 0));
  return sorted.slice(Math.max(0, keep)).map((r) => r.key);
}

/** When over the cap, prune down to this many so the next frames don't each trigger a prune. */
export const MESH_ROWS_AFTER_PRUNE = MAX_MESH_ROWS - 20;

export type MeshRow = {
  nodeAddress: string | null;
  messageType: string;
  payload: Record<string, unknown>;
  /** Verified x-only author, or null (unsigned or not verified). */
  author: string | null;
  receivedAt: number;
  arc: boolean;
};

export type MeshStore = {
  set: (key: string, value: unknown) => Promise<void>;
  get: (key: string) => Promise<unknown>;
  remove: (key: string) => Promise<void>;
  /** Logical keys under `prefix` (no decryption). */
  keys: (prefix: string) => Promise<string[]>;
};

export type MeshFrame = {
  nodeAddress: unknown;
  messageType: string;
  payload: Record<string, unknown>;
  author?: unknown;
};

export type MeshDescriptor = { label: string; arc?: boolean; notificationPriority: 'high' | 'normal' | 'low' | 'silent' };

/**
 * Remove rows over the cap, and rows from builds before the mesh prefix
 * (`notification:<Type>:<id>` that is not a linked signer's request): those
 * carried a frame's own id and text with no author.
 */
export async function pruneMeshRows (store: MeshStore): Promise<number> {
  const all = await store.keys('notification:');
  const legacy = all.filter((k) => !k.startsWith(MESH_ROW_PREFIX) && !k.startsWith(`notification:${DELEGATION_REQUEST}:`));
  const mesh = all.filter((k) => k.startsWith(MESH_ROW_PREFIX));
  let drop: string[] = [];
  if (mesh.length > MAX_MESH_ROWS) {
    const rows = await Promise.all(mesh.map(async (key) => {
      const value = await store.get(key).catch(() => null) as { receivedAt?: unknown } | null;
      return { key, receivedAt: value ? value.receivedAt : 0 };
    }));
    drop = rowsToPrune(rows, MESH_ROWS_AFTER_PRUNE);
  }
  for (const key of [...legacy, ...drop]) await store.remove(key);
  return legacy.length + drop.length;
}

let meshQueue: Promise<unknown> = Promise.resolve();

/**
 * Store a mesh frame for the popup and, within the limits, show a
 * notification built from Passport's own words.
 * @returns what happened, for tests and logs.
 */
export async function receiveMeshFrame (
  frame: MeshFrame,
  descriptor: MeshDescriptor | null,
  deps: {
    store: MeshStore;
    limiter: MeshNotifyLimiter;
    notify: (id: string, title: string, message: string, priority: number) => void;
    now?: number;
  }
): Promise<'refused' | 'silent' | 'stored' | 'notified' | 'dropped'> {
  if (!descriptor || descriptor.notificationPriority === 'silent') return 'silent';
  if (MESH_REFUSED_TYPES.has(frame.messageType)) return 'refused';
  const now = deps.now ?? Date.now();
  const author = typeof frame.author === 'string' && /^[0-9a-f]{64}$/i.test(frame.author) ? frame.author.toLowerCase() : null;
  const nodeAddress = typeof frame.nodeAddress === 'string' ? frame.nodeAddress : null;
  const key = meshRowKey(frame.messageType, frame.payload);
  const row: MeshRow = {
    nodeAddress,
    messageType: frame.messageType,
    payload: frame.payload,
    author,
    receivedAt: now,
    arc: descriptor.arc === true
  };
  const run = meshQueue.then(async () => {
    await deps.store.set(key, row);
    await pruneMeshRows(deps.store);
  });
  meshQueue = run.catch(() => undefined);
  let stored = true;
  try {
    await run;
  } catch {
    // Locked (no datastore key): the notification can still say something came.
    stored = false;
  }
  if (!deps.limiter.allow(nodeAddress || '', frame.messageType, now)) return stored ? 'stored' : 'dropped';
  const priority = { high: 2, normal: 1, low: 0, silent: 0 }[descriptor.notificationPriority] ?? 1;
  deps.notify(key, descriptor.label, meshNotificationText({ label: descriptor.label, nodeAddress, author }), priority);
  return 'notified';
}
