'use strict';

/**
 * Settings secrets: the RPC credentials in Bitcoin node URLs
 * (`http://user:pass@host:port`) and the Hub xpub query token.
 *
 * `fabric_state.settings` holds the node URLs with their credentials removed.
 * The credentials live in their own private-store record, encrypted with
 * AES-GCM under a key derived from the unlocked master, so they are
 * unreadable on disk and lock with the vault. The record's name is the
 * AES-GCM additional data, so a record cannot be replayed under another name.
 *
 * Node lists (which Hub, which bitcoind) stay unencrypted: the service worker
 * reads the active Hub while Passport is locked (mesh, loopback Hub checks).
 */

/** Private-store key of the sealed secrets record. */
export const SETTINGS_SECRETS_KEY = 'fabric.settings.secrets';
const KEY_LABEL = 'fabric-passport:settings-secrets:1';

/** Credentials of one Bitcoin node, as they appear in its URL (percent-encoded). */
export type NodeAuth = { username: string; password: string };

export type SettingsSecrets = {
  /** By node id. */
  nodeAuth: Record<string, NodeAuth>;
  xpubQueryToken: string;
};

export type SealedSecrets = { v: 1; iv: string; ct: string };

type NodeLike = { id: string; connectionString: string };
type SettingsLike = { bitcoinNodes: NodeLike[]; xpubQueryToken: string };

export const EMPTY_SECRETS: SettingsSecrets = Object.freeze({ nodeAuth: Object.freeze({}) as Record<string, NodeAuth>, xpubQueryToken: '' });

function parse (connectionString: string): URL | null {
  try {
    return new URL(String(connectionString || ''));
  } catch {
    return null;
  }
}

/** The URL's credentials, or null when it has none (or is not a URL). */
export function urlAuth (connectionString: string): NodeAuth | null {
  const url = parse(connectionString);
  if (!url || (!url.username && !url.password)) return null;
  return { username: url.username, password: url.password };
}

/** `connectionString` without credentials. Strings without any come back unchanged. */
export function withoutAuth (connectionString: string): string {
  const url = parse(connectionString);
  if (!url || (!url.username && !url.password)) return connectionString;
  url.username = '';
  url.password = '';
  return url.href;
}

/** `connectionString` with `auth` put back. A URL that already has credentials keeps its own. */
export function withAuth (connectionString: string, auth: NodeAuth | null | undefined): string {
  if (!auth || (!auth.username && !auth.password)) return connectionString;
  const url = parse(connectionString);
  if (!url || url.username || url.password) return connectionString;
  url.username = auth.username;
  url.password = auth.password;
  return url.href;
}

/** For display: `http://user:•••@host/` (the password never shows). */
export function maskAuth (connectionString: string): string {
  const url = parse(connectionString);
  if (!url || !url.password) return connectionString;
  url.password = 'xxx';
  return url.href.replace(':xxx@', ':•••@');
}

/** Split settings into what may sit in plain storage and the secrets. */
export function splitSecrets<T extends SettingsLike> (settings: T): { settings: T; secrets: SettingsSecrets } {
  const nodeAuth: Record<string, NodeAuth> = {};
  const bitcoinNodes = settings.bitcoinNodes.map((node) => {
    const auth = urlAuth(node.connectionString);
    if (!auth) return node;
    nodeAuth[node.id] = auth;
    return { ...node, connectionString: withoutAuth(node.connectionString) };
  });
  return {
    settings: { ...settings, bitcoinNodes, xpubQueryToken: '' },
    secrets: { nodeAuth, xpubQueryToken: String(settings.xpubQueryToken || '') }
  };
}

/**
 * Put stored secrets back into settings. What is already in `settings` wins
 * (an edit made before the secrets were opened is not overwritten).
 */
export function mergeSecrets<T extends SettingsLike> (settings: T, secrets: SettingsSecrets | null): T {
  if (!secrets) return settings;
  return {
    ...settings,
    bitcoinNodes: settings.bitcoinNodes.map((node) => ({ ...node, connectionString: withAuth(node.connectionString, secrets.nodeAuth[node.id]) })),
    xpubQueryToken: settings.xpubQueryToken || secrets.xpubQueryToken || ''
  };
}

/** True when `secrets` holds nothing worth storing. */
export function isEmptySecrets (secrets: SettingsSecrets): boolean {
  return !secrets.xpubQueryToken && Object.keys(secrets.nodeAuth).length === 0;
}

/** True when any setting still carries a secret in plain form. */
export function hasPlainSecrets (settings: SettingsLike): boolean {
  return !isEmptySecrets(splitSecrets(settings).secrets);
}

function subtle (): SubtleCrypto {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (!c || !c.subtle) throw new Error('WebCrypto unavailable');
  return c.subtle;
}

function toB64 (bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function fromB64 (text: string): Uint8Array<ArrayBuffer> {
  const buf = Buffer.from(text, 'base64');
  const out = new Uint8Array(new ArrayBuffer(buf.length));
  out.set(buf);
  return out;
}

/** AES-GCM key for settings secrets, derived from the master xprv (never stored). */
export async function settingsSecretsKey (master: string): Promise<CryptoKey> {
  if (!master) throw new Error('unlock Passport first');
  const raw = await subtle().digest('SHA-256', new TextEncoder().encode(`${KEY_LABEL}\n${master}`));
  return subtle().importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

const AAD = new TextEncoder().encode(SETTINGS_SECRETS_KEY);

export async function sealSecrets (key: CryptoKey, secrets: SettingsSecrets): Promise<SealedSecrets> {
  const iv = new Uint8Array(new ArrayBuffer(12));
  crypto.getRandomValues(iv);
  const plain = new TextEncoder().encode(JSON.stringify({ nodeAuth: secrets.nodeAuth, xpubQueryToken: secrets.xpubQueryToken }));
  const ct = await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: AAD }, key, plain);
  return { v: 1, iv: toB64(iv), ct: toB64(new Uint8Array(ct)) };
}

/** The secrets in `record`, or null when it is missing, malformed, or not sealed under `key`. */
export async function openSecrets (key: CryptoKey, record: unknown): Promise<SettingsSecrets | null> {
  const r = record as SealedSecrets | null;
  if (!r || typeof r !== 'object' || r.v !== 1 || typeof r.iv !== 'string' || typeof r.ct !== 'string') return null;
  try {
    const plain = await subtle().decrypt({ name: 'AES-GCM', iv: fromB64(r.iv), additionalData: AAD }, key, fromB64(r.ct));
    const data = JSON.parse(new TextDecoder().decode(plain)) as Partial<SettingsSecrets>;
    const nodeAuth: Record<string, NodeAuth> = {};
    for (const [id, auth] of Object.entries(data.nodeAuth || {})) {
      if (auth && typeof auth.username === 'string' && typeof auth.password === 'string') nodeAuth[id] = { username: auth.username, password: auth.password };
    }
    return { nodeAuth, xpubQueryToken: typeof data.xpubQueryToken === 'string' ? data.xpubQueryToken : '' };
  } catch {
    return null;
  }
}

export type SecretsPhase = 'locked' | 'opening' | 'open';

/**
 * What to write, given where the popup stands. Pure.
 * - `open` (master in hand, stored secrets merged): seal the secrets, store
 *   the settings without them (`secrets: null` when there are none: remove the record).
 * - `locked` or `opening` with secrets that came from the sealed record:
 *   store the settings without them and leave the record alone.
 * - otherwise (a store from before this change, or an edit made while locked):
 *   the secrets cannot be sealed yet; store the settings as they are until
 *   the next unlock seals them, rather than lose them.
 */
export function planSettingsWrite<T extends SettingsLike> (
  settings: T,
  phase: SecretsPhase,
  secretsCameFromRecord: boolean
): { settings: T; secrets: SettingsSecrets | null | 'keep' } {
  const split = splitSecrets(settings);
  if (phase === 'open') return { settings: split.settings, secrets: isEmptySecrets(split.secrets) ? null : split.secrets };
  if (isEmptySecrets(split.secrets) || secretsCameFromRecord) return { settings: split.settings, secrets: 'keep' };
  return { settings, secrets: 'keep' };
}
