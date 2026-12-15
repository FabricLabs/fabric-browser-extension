'use strict';

/// <reference path="../types/fabric.d.ts" />

/**
 * Identity and HD material align with hub.fabric.pub patterns: `@fabric/core/types/key` + `Identity`
 * use the same `tiny-secp256k1` + `bip32` stack.
 *
 * **Fabric concepts (do not conflate):**
 * - **`Actor`** (`@fabric/core/types/actor`) — stateful entity with JSON Patch, `commit()`, and
 *   content-derived **`id`** from `toGenericMessage()` (sorted `{ type, object }`), not arbitrary strings.
 * - **`Message`** — extends `Actor`; **AMP** wire envelope with opcodes and **BIP-340 Schnorr** on the
 *   **Fabric/Message** tagged hash (`signWithKey` / `verifyWithKey`). This is what peers and services exchange.
 * - **Bitcoin Signed Message** — ECDSA + Bitcoin Core’s message prefix; used here for **RPC** / wallet UX only.
 *
 * Passport’s saved Bitcoin node / hub rows use **`passportNodeListId`**
 * (`settings/nodeListId.ts`): a short stable **UI storage key**,
 * not `Actor#id` and not a Fabric **`Message`**.
 *
 * @see https://github.com/FabricLabs/hub.fabric.pub — components/IdentityManager.js, functions/fabricBrowserIdentityDev.js
 */

// Dependencies
import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { wordlists } from 'bip39';
import { BIP32Factory } from 'bip32';
import * as ecc from 'tiny-secp256k1';
import * as bitcoin from 'bitcoinjs-lib';
import { FABRIC_MESH_LOCAL_CONTRACT_KEY, FABRIC_STATE_STORAGE_KEY } from '../constants/fabricExtension';
import { shortAuthor } from '../background/meshNotifications';
import { privateGet, privateRemove, privateSet } from '../utils/privateStore';
import { eraseAddressBooks } from '../utils/walletAddressBook';
import {
  SETTINGS_SECRETS_KEY,
  mergeSecrets,
  openSecrets,
  planSettingsWrite,
  sealSecrets,
  settingsSecretsKey,
  splitSecrets,
  type SecretsPhase
} from '../utils/settingsSecrets';
import { swallowNonFatal } from '../utils/nonFatal';
import SiteLoginPrompt from './SiteLoginPrompt';
import DelegationRequestPrompt from './DelegationRequestPrompt';
import PaymentRequestPrompt from './PaymentRequestPrompt';
import FederationsPanel from './FederationsPanel';
import SettingsView from './settings/SettingsView';
import { DEFAULT_BITCOIN_NODES, DEFAULT_FABRIC_NODES, normalizeBitcoinNodes, type BitcoinNode, type FabricNode } from './settings/nodeCatalog';
import { DEFAULT_LIGHT_CLIENT_NODES, lightClientNetworksFor, normalizeLightClientNodes, verifyWithLightClients, type LightClientNode } from '../utils/spvClient';
import { normalizeRelayNodes } from './settings/fabricRelay';
import { localContractSummary } from '../fabric/passportMeshPeer';
import { clampAutoLockMinutes, DEFAULT_AUTO_LOCK_MINUTES } from './settings/lockTimer';
import crypto from 'crypto';

bitcoin.initEccLib(ecc);

// Semantic UI
import { Button, Message, Loader, Segment, Form, Input, TextArea, List, Icon, Modal, Popup, Table } from 'semantic-ui-react';
import { DEFAULT_FABRIC_HUB_ORIGINS } from '../utils/fabricHubAllowlist';
import {
  ACCOUNT_NETWORKS,
  LOCK_PASSWORD_MIN,
  type AccountVault,
  type VaultIdentity,
  type PublicIdentity,
  accountIndex,
  accountNetwork,
  assertLockPassword,
  cosignerPrivateKeyHex,
  createVault,
  currentView,
  lockPassport,
  generateSeedPhrase,
  isAccountVault,
  masterFromSeedPhrase,
  masterFromXprv,
  normalizeSeedPhrase,
  publicIdentities,
  readVaultBackup,
  recallMaster,
  PASSPORT_MASTER_SESSION_KEY,
  rememberMaster,
  renameAccount,
  switchAccount,
  resealVault,
  unlockVault,
  pairKey,
  vaultAccounts,
  vaultBackup,
  vaultIdentities
} from '../utils/passportVault';

// Services
import { touchFabricActivity, readFabricActivityMs } from '../utils/fabricActivityStorage';
import {
  fetchWalletBalance,
  fetchTransactionHistory,
  fetchBitcoinStatus,
  deriveReceiveAddress,
  formatSats,
  formatBtc,
  type WalletBalance,
  type WalletTransaction,
  type BitcoinStatus
} from '../fabric/bitcoinService';
import { requestHubRegtestFaucet } from '../utils/fabricHubFaucet';
import {
  createFabricMessage,
  fabricMessageBody,
  looksLikeFabricMessage,
  readFabricMessage,
  xOnlyPubkey,
  type CreatedFabricMessage,
  type FabricMessageCheck,
  type ReadFabricMessage
} from '../utils/fabricPasteMessage';
import { classifyFabricFrame, type ClassifiedFabricMessage } from '../utils/fabricMessageKinds';
import { buildContractIndex, fetchContractName, messageContractRefs, type MessageContractRefs } from '../utils/contractIndex';
import type { FederationMemberState } from '../services/federations';
import ContractsPanel from './ContractsPanel';
import {
  DEFAULT_IDENTITY,
  accountRecord,
  adoptMessage,
  auditTrail,
  entryBody,
  frameId,
  hasMessage,
  linkPeer,
  listMessages,
  passportContractAvailable,
  passportDigest,
  reconcileAccounts,
  recordCreatedMessage,
  removeMessage,
  unlinkPeer,
  verifyPassportContract,
  type PassportContractChain,
  type PeerLinkInput,
  type PassportFrameRecord,
  type StatechainMessageRecord
} from '../utils/passportContract';
import { loadPassportContract, updatePassportContract } from '../utils/statechainStore';
import BitcoinReceivePage from './BitcoinReceivePage';
import PeersPanel from './PeersPanel';
import { rememberRegistration } from '../utils/peerBook';
import BitcoinSendPage from './BitcoinSendPage';
import { loadFederationMember, saveFederationMember } from '../services/federations';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('../utils/loadFabricPassport');

const bip32 = BIP32Factory(ecc);

function hash256 (buf: Buffer): Buffer {
  return crypto.createHash('sha256').update(crypto.createHash('sha256').update(buf).digest()).digest();
}

/** Bitcoin Core message prefix + varint length + UTF-8 payload. */
function encodeBitcoinSignedMessagePayload (message: string): Buffer {
  const prefix = Buffer.from('\x18Bitcoin Signed Message:\n', 'utf8');
  const msgBuf = Buffer.from(message, 'utf8');
  const n = msgBuf.length;
  let lenEnc: Buffer;
  if (n < 253) {
    lenEnc = Buffer.from([n]);
  } else if (n <= 0xffff) {
    lenEnc = Buffer.allocUnsafe(3);
    lenEnc[0] = 0xfd;
    lenEnc.writeUInt16LE(n, 1);
  } else if (n <= 0xffffffff) {
    lenEnc = Buffer.allocUnsafe(5);
    lenEnc[0] = 0xfe;
    lenEnc.writeUInt32LE(n, 1);
  } else {
    throw new Error('Message too long');
  }
  return Buffer.concat([prefix, lenEnc, msgBuf]);
}

function bitcoinMessageHash (message: string): Buffer {
  return hash256(encodeBitcoinSignedMessagePayload(message));
}

function looksLikeCompressedPubHex (s: string): boolean {
  return /^0[23][0-9a-fA-F]{64}$/.test(String(s).trim());
}

function signBitcoinMessageLocal (message: string, privateKeyHex: string): { signature: string; publicKeyHex: string } {
  const d = Uint8Array.from(Buffer.from(privateKeyHex, 'hex'));
  if (!ecc.isPrivate(d)) {
    throw new Error('Invalid private key');
  }
  const pub = ecc.pointFromScalar(d, true);
  if (!pub) {
    throw new Error('Could not derive public key');
  }
  const hash = Uint8Array.from(bitcoinMessageHash(message));
  const rec = ecc.signRecoverable(hash, d);
  const flag = 27 + rec.recoveryId + 4;
  const sig = Buffer.concat([Buffer.from([flag]), Buffer.from(rec.signature)]);
  return {
    signature: sig.toString('base64'),
    publicKeyHex: Buffer.from(pub).toString('hex')
  };
}

function verifyBitcoinMessageLocal (message: string, signatureBase64: string, compressedPubHex: string): boolean {
  const sigBuf = Buffer.from(String(signatureBase64).trim(), 'base64');
  if (sigBuf.length !== 65) return false;
  let flag = sigBuf[0] - 27;
  let compressed = false;
  if (flag >= 4) {
    compressed = true;
    flag -= 4;
  }
  if (flag < 0 || flag > 3) return false;
  const recoveryId = flag as 0 | 1 | 2 | 3;
  const sig64 = Uint8Array.from(sigBuf.subarray(1, 65));
  const hash = Uint8Array.from(bitcoinMessageHash(message));
  const recovered = ecc.recover(hash, sig64, recoveryId, compressed);
  if (!recovered) return false;
  return Buffer.from(recovered).toString('hex').toLowerCase() === compressedPubHex.replace(/^0x/i, '').toLowerCase();
}

function bitcoinNetworkFromName (name: string): bitcoin.networks.Network {
  const n = String(name || 'regtest').toLowerCase();
  if (n === 'mainnet') return bitcoin.networks.bitcoin;
  if (n === 'testnet' || n === 'signet') return bitcoin.networks.testnet;
  return bitcoin.networks.regtest;
}

/** P2PKH (base58) or native P2WPKH (bech32 v0 keyhash); network must match the address. */
function verifyBitcoinMessageForAddress (
  message: string,
  signatureBase64: string,
  address: string,
  networkName: string
): boolean {
  const network = bitcoinNetworkFromName(networkName);
  const sigBuf = Buffer.from(String(signatureBase64).trim(), 'base64');
  if (sigBuf.length !== 65) return false;
  let flag = sigBuf[0] - 27;
  let compressed = false;
  if (flag >= 4) {
    compressed = true;
    flag -= 4;
  }
  if (flag < 0 || flag > 3) return false;
  const recoveryId = flag as 0 | 1 | 2 | 3;
  const sig64 = Uint8Array.from(sigBuf.subarray(1, 65));
  const hash = Uint8Array.from(bitcoinMessageHash(message));
  const recovered = ecc.recover(hash, sig64, recoveryId, compressed);
  if (!recovered) return false;
  const pub = Buffer.from(recovered);
  const pkh = bitcoin.crypto.hash160(pub);
  const addr = String(address).trim();
  try {
    if (addr.toLowerCase().startsWith(`${network.bech32}1`)) {
      const d = bitcoin.address.fromBech32(addr);
      if (d.prefix !== network.bech32) return false;
      if (d.version === 0 && d.data.length === 20) {
        return Buffer.compare(d.data, pkh) === 0;
      }
      return false;
    }
    const dec = bitcoin.address.fromBase58Check(addr);
    return dec.version === network.pubKeyHash && Buffer.compare(dec.hash, pkh) === 0;
  } catch (err: unknown) {
    swallowNonFatal('verify-btc-message-address', err);
    return false;
  }
}

function verifyBitcoinMessageAddressAcrossNetworks (message: string, signatureBase64: string, address: string): boolean {
  return ['regtest', 'mainnet', 'testnet'].some(net =>
    verifyBitcoinMessageForAddress(message, signatureBase64, address, net)
  );
}

function mightBeBitcoinP2pkhOrP2wpkhAddress (s: string): boolean {
  const t = String(s).trim();
  if (looksLikeCompressedPubHex(t)) return false;
  return /^(bc1|tb1|bcrt1|[13])[a-zA-HJ-NP-Z0-9]{14,}$/i.test(t);
}

// Utility function to truncate string in the middle
const truncateMiddle = (str: string | undefined, frontLen: number = 5, backLen: number = 5): string => {
  if (!str) return '';
  if (str.length <= frontLen + backLen) return str;
  return `${str.slice(0, frontLen)}...${str.slice(-backLen)}`;
};

/** Hub faucets only hand out coins on test networks. */
const FAUCET_NETWORKS = new Set(['regtest', 'signet']);

type KeyGenerationState = 'initial' | 'warning' | 'generating' | 'complete' | 'xprv_login' | 'logged_in' | 'wallet' | 'peers' | 'peer_browser' | 'add_identity' | 'confirmation' | 'settings' | 'derivation_password_warning' | 'identity_detail' | 'login_selection' | 'seed_phrase_login' | 'sign_message' | 'verify_message' | 'messages' | 'send' | 'receive' | 'derivation_password_entry';
type WalletSubView = 'history' | null;
type PasswordState = 'input' | 'verifying' | 'error';

/** One account + network of the Passport vault (keys only on the current one, while unlocked). */
type Identity = VaultIdentity;

const DEFAULT_SETTINGS = {
  autoLockTimer: DEFAULT_AUTO_LOCK_MINUTES,
  bitcoinNodes: DEFAULT_BITCOIN_NODES,
  /** Public Esplora servers Passport checks as a light client (SPV). */
  lightClientNodes: DEFAULT_LIGHT_CLIENT_NODES,
  fabricNodes: DEFAULT_FABRIC_NODES,
  /** Optional; must match Hub `FABRIC_BITCOIN_XPUB_QUERY_TOKEN` when the hub gates xpub scans. */
  xpubQueryToken: '',
  /** Offers `localhost` as a Fabric Relay. */
  developerMode: false,
  /** Send the default identity's signed nickname to connected mesh peers. */
  shareAlias: false
};

interface Settings {
  autoLockTimer: number;
  bitcoinNodes: BitcoinNode[];
  lightClientNodes: LightClientNode[];
  fabricNodes: FabricNode[];
  xpubQueryToken: string;
  developerMode: boolean;
  shareAlias: boolean;
}

function normalizeSettings (raw: Partial<Settings> | undefined): Settings {
  const rawTimer = raw?.autoLockTimer;
  const autoLockTimer = typeof rawTimer === 'number'
    ? clampAutoLockMinutes(rawTimer)
    : DEFAULT_AUTO_LOCK_MINUTES;
  return {
    autoLockTimer,
    bitcoinNodes: normalizeBitcoinNodes(raw?.bitcoinNodes),
    lightClientNodes: normalizeLightClientNodes(raw?.lightClientNodes),
    fabricNodes: normalizeRelayNodes(raw?.fabricNodes ?? DEFAULT_SETTINGS.fabricNodes, raw?.developerMode === true),
    xpubQueryToken:
      typeof raw?.xpubQueryToken === 'string' ? raw.xpubQueryToken : DEFAULT_SETTINGS.xpubQueryToken,
    developerMode: raw?.developerMode === true,
    shareAlias: raw?.shareAlias === true
  };
}

/**
 * What Passport keeps in extension storage: the sealed vault (master xprv under the lock
 * password, plus public views of the accounts used so far) and the current account's public
 * identity, which the background reads for the `X-Fabric-Identity` header. No private keys.
 */
interface StorageState {
  v: 2;
  vault: AccountVault | null;
  identities: PublicIdentity[];
  settings: Settings;
}

type IdentityDebugPanelState = StorageState | { error: string };

function readStorageState (raw: unknown): { vault: AccountVault | null; settings: Settings } {
  const o = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  return {
    vault: o.v === 2 && isAccountVault(o.vault) ? o.vault : null,
    settings: normalizeSettings(o.settings as Partial<Settings> | undefined)
  };
}

const STORAGE_KEY = FABRIC_STATE_STORAGE_KEY;

// Create the wordlist options once
const bip39Wordlist = wordlists.english;

// Add timeAgo formatter
const timeAgo = (date: string) => {
  const seconds = Math.floor((new Date().getTime() - new Date(date).getTime()) / 1000);
  let interval = seconds / 31536000;
  if (interval > 1) return Math.floor(interval) + ' years ago';
  interval = seconds / 2592000;
  if (interval > 1) return Math.floor(interval) + ' months ago';
  interval = seconds / 86400;
  if (interval > 1) return Math.floor(interval) + ' days ago';
  interval = seconds / 3600;
  if (interval > 1) return Math.floor(interval) + ' hours ago';
  interval = seconds / 60;
  if (interval > 1) return Math.floor(interval) + ' minutes ago';
  return Math.floor(seconds) + ' seconds ago';
};

/** POST target: bitcoind root, or Hub `.../services/bitcoin` JSON-RPC. */
function getBitcoinRpcPostUrl (connectionString: string): string {
  const base = new URL(connectionString);
  const path = (base.pathname || '').replace(/\/+$/, '');
  if (path && path !== '/') {
    return `${base.origin}${path}`;
  }
  return base.origin;
}

function buildBitcoinRpcHeaders (connectionString: string): Record<string, string> {
  const url = new URL(connectionString);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (url.username || url.password) {
    headers.Authorization = `Basic ${btoa(`${url.username}:${url.password}`)}`;
  }
  return headers;
}

function getActiveBitcoinNode (nodes: BitcoinNode[]): BitcoinNode | null {
  return nodes.find(n => n.isActive) ?? null;
}

// Add function to make RPC requests
const makeRPCRequest = async (node: BitcoinNode, method: string, params: unknown[]): Promise<unknown> => {
  const headers = buildBitcoinRpcHeaders(node.connectionString);
  const postUrl = getBitcoinRpcPostUrl(node.connectionString);

  try {
    const response = await fetch(postUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'test',
        method,
        params
      })
    });

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const data = await response.json();
    if (data.error) {
      throw new Error(data.error.message || 'RPC Error');
    }

    return data.result;
  } catch (error) {
    if (error instanceof Error && error.message.includes('Failed to fetch')) {
      throw new Error('Could not connect to Bitcoin node. Please ensure bitcoind is running.');
    }
    throw error;
  }
};

// Add wallet management functions
const ensureWalletLoaded = async (node: BitcoinNode): Promise<string> => {
  try {
    // Try to load the default wallet first
    try {
      await makeRPCRequest(node, 'loadwallet', ['default']);
      return 'default';
    } catch (error) {
      // If wallet doesn't exist, create it
      if (error instanceof Error && error.message.includes('not found')) {
        try {
          // Create a new descriptor wallet (default in newer versions)
          await makeRPCRequest(node, 'createwallet', [
            'default',     // wallet_name
            false,         // disable_private_keys
            false,         // blank
            '',           // passphrase
            true,         // avoid_reuse
            true,         // descriptors - use descriptor wallet (SQLite)
            true          // load_on_startup
          ]);
          return 'default';
        } catch (createError) {
          // If wallet already exists but couldn't be loaded, try unloading first
          if (createError instanceof Error && createError.message.includes('already exists')) {
            await makeRPCRequest(node, 'unloadwallet', ['default']);
            await makeRPCRequest(node, 'loadwallet', ['default']);
            return 'default';
          }
          throw createError;
        }
      }

      // If default wallet can't be loaded/created, try listing available wallets
      const walletsRaw = await makeRPCRequest(node, 'listwallets', []);
      if (Array.isArray(walletsRaw) && walletsRaw.length > 0) {
        const firstWallet = walletsRaw[0];
        if (typeof firstWallet === 'string') {
          return firstWallet;
        }
      }

      // If no wallets available, create a new one with timestamp
      const timestamp = new Date().getTime();
      const walletName = `wallet_${timestamp}`;
      await makeRPCRequest(node, 'createwallet', [
        walletName,    // wallet_name
        false,         // disable_private_keys
        false,         // blank
        '',           // passphrase
        true,         // avoid_reuse
        true,         // descriptors - use descriptor wallet (SQLite)
        true          // load_on_startup
      ]);
      return walletName;
    }
  } catch (error) {
    console.error('Wallet management error:', error);
    throw new Error('Failed to ensure wallet is loaded: ' + (error instanceof Error ? error.message : 'Unknown error'));
  }
};

/** Same JSON for the same data, whatever the key order. */
function stableJson (value: unknown): string {
  return JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, (v as Record<string, unknown>)[k]]))
    : v));
}

/** Open the full-page Settings (the options page) in a tab, at a section when given. */
export function openSettingsTab (section?: string): void {
  if (typeof chrome === 'undefined' || !chrome.runtime) return;
  if (!section && typeof chrome.runtime.openOptionsPage === 'function') {
    void chrome.runtime.openOptionsPage();
    return;
  }
  const url = chrome.runtime.getURL(`options.html${section ? `#${section}` : ''}`);
  if (chrome.tabs && typeof chrome.tabs.create === 'function') void chrome.tabs.create({ url });
}

export type IdentityManagerProps = {
  /**
   * `popup`: the toolbar popup (default).
   * `options`: the Settings page in a tab; it opens on Settings, comes back to
   * Settings instead of Home, and leaves site approvals to the popup.
   */
  surface?: 'popup' | 'options';
};

const IdentityManager = ({ surface = 'popup' }: IdentityManagerProps = {}) => {
  const isOptionsPage = surface === 'options';
  const [state, setState] = useState<KeyGenerationState>('initial');
  const [seedPhrase, setSeedPhrase] = useState<string | null>(null);
  /** BIP39 passphrase (the derivation password): with the seed phrase it makes the master. */
  const [password, setPassword] = useState<string>('');
  const [passwordState, setPasswordState] = useState<PasswordState>('input');
  /** The sealed master plus public views of the accounts used so far. */
  const [vault, setVault] = useState<AccountVault | null>(null);
  /** The open master xprv: in memory (and session storage) only, until lock. */
  const [masterXprv, setMasterXprv] = useState<string | null>(null);
  const [lockPassword, setLockPassword] = useState<string>('');
  const [confirmLockPassword, setConfirmLockPassword] = useState<string>('');
  const [xprvInput, setXprvInput] = useState<string>('');
  const [vaultError, setVaultError] = useState<string | null>(null);
  const [accountForm, setAccountForm] = useState<{ account: string; network: string; label: string }>({
    account: '1',
    network: 'mainnet',
    label: ''
  });
  /** Balance per account pair (`network:account`), BTC. */
  const [balances, setBalances] = useState<Record<string, string>>({});
  const [debugInfo, setDebugInfo] = useState<IdentityDebugPanelState | null>(null);
  const [showDebug, setShowDebug] = useState<boolean>(false);
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [confirmationSeed, setConfirmationSeed] = useState<string>('');
  const [confirmationPassword, setConfirmationPassword] = useState<string>('');
  const [editingIdentity, setEditingIdentity] = useState<Identity | null>(null);
  const [newIdentityName, setNewIdentityName] = useState<string>('');
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  /** Same destructive action as footer Logout; modal copy differs for Settings "Clear Data". */
  const [eraseConfirmMode, setEraseConfirmMode] = useState<'logout' | 'erase_all'>('logout');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [showSensitiveInfo, setShowSensitiveInfo] = useState<boolean>(false);
  const [isValidPhrase, setIsValidPhrase] = useState<boolean>(true);
  const [messageToSign, setMessageToSign] = useState<string>('');
  const [signature, setSignature] = useState<string | null>(null);
  const [showSignature, setShowSignature] = useState<boolean>(false);
  const [verificationResult, setVerificationResult] = useState<string | null>(null);
  const [messageToVerify, setMessageToVerify] = useState<string>('');
  const [signatureToVerify, setSignatureToVerify] = useState<string>('');
  const [pubkeyToVerify, setPubkeyToVerify] = useState<string>('');
  const [signUnlockPassword, setSignUnlockPassword] = useState('');
  const [signUnlockError, setSignUnlockError] = useState<string | null>(null);
  const [isUnlocking, setIsUnlocking] = useState(false);
  const [isSigning, setIsSigning] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);
  /** Create Message / Import Message: a `fabric:` frame (default) or a Bitcoin signed message. */
  const [messageFormat, setMessageFormat] = useState<'fabric' | 'bitcoin'>('fabric');
  const [createdFabric, setCreatedFabric] = useState<CreatedFabricMessage | null>(null);
  /** Import Message: pubkey the reader expects to have signed (optional, like the address in a Bitcoin check). */
  const [expectedFabricSigner, setExpectedFabricSigner] = useState<string>('');
  const [fabricMessageError, setFabricMessageError] = useState<string | null>(null);
  const [pastedFabricMessage, setPastedFabricMessage] = useState<string>('');
  const [readFabricResult, setReadFabricResult] = useState<ReadFabricMessage | null>(null);
  const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);
  const [storageHydrated, setStorageHydrated] = useState(false);
  /** Settings secrets (RPC credentials, xpub token): sealed under the master; see `settingsSecrets.ts`. */
  const [secretsPhase, setSecretsPhase] = useState<SecretsPhase>('locked');
  /** True once this popup has sealed the in-memory secrets into the record. */
  const secretsSealedRef = useRef(false);
  const [nodeSigninBusy, setNodeSigninBusy] = useState(false);
  const [confirmRegister, setConfirmRegister] = useState(false);
  const [peersReload, setPeersReload] = useState(0);
  /** Peers browser (Home → Peers): which tab, and which peer row to open in "All peers". */
  const [nodeSigninResult, setNodeSigninResult] = useState<{ ok: boolean; fabricPeerId?: string; clock?: number; nodeAddress?: string; error?: string } | null>(null);
  const [arcNotifications, setArcNotifications] = useState<Array<{
    key: string;
    messageType: string;
    label: string;
    arc: boolean;
    summary: string;
    receivedAt: number | null;
    payload?: Record<string, unknown> | null;
    nodeAddress?: string | null;
    fromMesh?: boolean;
    author?: string | null;
  }>>([]);
  const [arcNotificationsBusy, setArcNotificationsBusy] = useState(false);
  const [federationsPending, setFederationsPending] = useState(0);

  const [walletBalance, setWalletBalance] = useState<WalletBalance | null>(null);
  const [walletBalanceLoading, setWalletBalanceLoading] = useState(false);
  const [walletTxs, setWalletTxs] = useState<WalletTransaction[]>([]);
  /** Light client (SPV) checks of history rows, by txid: checked here, not taken from the Hub. */
  const [spvChecks, setSpvChecks] = useState<Record<string, { state: 'checking' | 'ok' | 'failed'; text: string }>>({});
  const [walletTxsLoading, setWalletTxsLoading] = useState(false);
  const [walletView, setWalletView] = useState<WalletSubView>(null);
  const [btcStatus, setBtcStatus] = useState<BitcoinStatus | null>(null);
  const [receiveAddrIdx, setReceiveAddrIdx] = useState(0);
  const [faucetAddr, setFaucetAddr] = useState('');
  const [faucetAmountSats, setFaucetAmountSats] = useState('10000');
  const [faucetLoading, setFaucetLoading] = useState(false);
  const [faucetMsg, setFaucetMsg] = useState<{ type: 'ok' | 'err'; text: string; txid?: string } | null>(null);

  const [settings, setSettings] = useState<Settings>({
    autoLockTimer: DEFAULT_SETTINGS.autoLockTimer,
    bitcoinNodes: DEFAULT_SETTINGS.bitcoinNodes,
    lightClientNodes: DEFAULT_SETTINGS.lightClientNodes,
    fabricNodes: DEFAULT_SETTINGS.fabricNodes,
    xpubQueryToken: DEFAULT_SETTINGS.xpubQueryToken,
    developerMode: DEFAULT_SETTINGS.developerMode,
    shareAlias: DEFAULT_SETTINGS.shareAlias
  });

  // Create a memoized version of the wordlist
  const wordlist = useMemo(() => bip39Wordlist, []);

  // Add state for whether we should start editing on detail view
  const [startEditingOnDetail, setStartEditingOnDetail] = useState<boolean>(false);

  const lastUserActivityRef = useRef(Date.now());
  const lastActivityPersistedRef = useRef(0);
  const [showAutoLockBanner, setShowAutoLockBanner] = useState(false);

  const bumpUserActivity = useCallback(() => {
    const t = Date.now();
    lastUserActivityRef.current = t;
    if (t - lastActivityPersistedRef.current >= 4000) {
      lastActivityPersistedRef.current = t;
      void touchFabricActivity(t);
    }
  }, []);

  const identities: Identity[] = useMemo(() => {
    try {
      return vaultIdentities(vault, masterXprv);
    } catch (err) {
      console.error('Passport: cannot read accounts:', err);
      return [];
    }
  }, [vault, masterXprv]);
  const selectedIdentity: Identity | null = identities.find(i => pairKey(i) === selectedKey) ?? null;
  const vaultCurrent = currentView(vault);
  const locked = !!vault && !masterXprv;
  /** Wait until the session master is recalled so an open wallet does not flash the lock screen. */
  const showUnlockModal = storageHydrated && locked;

  /** The current account: the only pair whose keys are open while unlocked. */
  const signingIdentity: Identity | null = identities.find(i => i.isCurrent) ?? null;
  /** Federation (and escrow) signatures use the account's cosigner key, never the identity key. */
  const cosignerHex = useMemo(
    () => (signingIdentity && masterXprv ? cosignerPrivateKeyHex(masterXprv, signingIdentity) : null),
    [signingIdentity, masterXprv]
  );
  const hubNetwork = btcStatus && btcStatus.available ? accountNetwork(btcStatus.network) : '';
  const walletNetworkMismatch = !!(signingIdentity && hubNetwork && hubNetwork !== signingIdentity.network);

  /** Hubs this Passport may pair through: the active node first, then the defaults. */
  const pairingHubs = useMemo(() => {
    const active = settings.fabricNodes.find(n => n.isActive);
    const first = active && /^https:\/\//i.test(active.hubAddress || '') ? [active.hubAddress.replace(/\/+$/, '')] : [];
    return Array.from(new Set([...first, ...DEFAULT_FABRIC_HUB_ORIGINS]));
  }, [settings.fabricNodes]);
  const activeHubBase = useMemo(() => {
    const active = settings.fabricNodes.find(n => n.isActive);
    return active ? active.hubAddress.replace(/\/+$/, '') : null;
  }, [settings.fabricNodes]);

  /**
   * The Passport contract (local Statechain): this seed's signed chain of
   * accounts, nicknames, and messages. Open only while Passport is unlocked,
   * since every entry is signed by the default identity.
   */
  const [statechain, setStatechain] = useState<PassportContractChain | null>(null);
  /** Why the stored contract failed its replay, if it did: it is shown, never extended. */
  const [statechainProblem, setStatechainProblem] = useState<string | null>(null);
  const [adoptNotice, setAdoptNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [isAdopting, setIsAdopting] = useState(false);
  const [openMessageId, setOpenMessageId] = useState<string | null>(null);
  const [openFrameId, setOpenFrameId] = useState<string | null>(null);

  /**
   * Settings page only: saved federation member states (public data:
   * descriptors, answers) for this vault's cosigner keys. Records another seed
   * left behind are not this Passport's and are not listed.
   */
  const [federationStates, setFederationStates] = useState<FederationMemberState[]>([]);
  const cosignerKeys = useMemo(
    () => identities.map((i) => String(i.cosignerPubkey || '').toLowerCase()).filter(Boolean).sort().join(','),
    [identities]
  );
  /** Application contract names a Hub tracks, by id (labels only). */
  const [contractNames, setContractNames] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!isOptionsPage || typeof chrome === 'undefined' || !chrome.storage) return undefined;
    let live = true;
    const mine = new Set(cosignerKeys ? cosignerKeys.split(',') : []);
    const read = () => {
      if (!mine.size) {
        setFederationStates([]);
        return;
      }
      chrome.storage.local.get([...mine].map((k) => `fabric_federations:${k}`)).then((all) => {
        if (!live) return;
        setFederationStates(Object.keys(all || {})
          .filter((k) => k.startsWith('fabric_federations:') && mine.has(k.slice('fabric_federations:'.length)))
          .map((k) => all[k] as FederationMemberState)
          .filter((st) => st && st.type === 'PassportFederations'));
      }).catch((err: unknown) => swallowNonFatal('contracts-federations', err));
    };
    read();
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && Object.keys(changes).some((k) => k.startsWith('fabric_federations:'))) read();
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => {
      live = false;
      chrome.storage.onChanged.removeListener(onChanged);
    };
  }, [isOptionsPage, cosignerKeys]);

  /** What each held message names (contract or federation), read from its frame. */
  const messageRefs = useMemo(() => {
    if (!isOptionsPage || !statechain) return [];
    return listMessages(statechain).map((record) => {
      let refs: MessageContractRefs = { contractId: null, federationId: null, name: null };
      try {
        const parsed = core.fabricUri.parseFabricUriBytes(record.uri);
        if (parsed.ok) {
          const classified = classifyFabricFrame(parsed.buffer, record.author);
          refs = messageContractRefs(classified.body, classified.wireType);
          if (!refs.federationId && classified.federation) refs.federationId = classified.federation.federationId || null;
          const contractRow = classified.rows.find((r) => r.label === 'Contract');
          if (!refs.contractId && contractRow && /^[0-9a-f]{12,128}$/i.test(contractRow.value)) refs.contractId = contractRow.value.toLowerCase();
        }
      } catch (err: unknown) {
        swallowNonFatal('contracts-classify', err);
      }
      return { record, refs };
    });
  }, [isOptionsPage, statechain]);

  const contractEntries = useMemo(() => buildContractIndex({
    passport: statechain ? {
      id: statechain.contract,
      frames: statechain.frames.length,
      digest: passportDigest(statechain),
      messages: listMessages(statechain),
      created: Object.values(statechain.state.content.created || {})
    } : null,
    messages: messageRefs,
    federations: federationStates,
    names: contractNames
  }), [statechain, messageRefs, federationStates, contractNames]);

  // Name application contracts from the relay Hub, once each.
  useEffect(() => {
    if (!isOptionsPage || !activeHubBase) return;
    const missing = contractEntries.filter((e) => e.kind === 'application' && !e.name && !(e.id in contractNames));
    if (!missing.length) return;
    let live = true;
    void Promise.all(missing.map(async (e) => [e.id, await fetchContractName(activeHubBase, e.id)] as const)).then((rows) => {
      if (!live) return;
      setContractNames((prev) => {
        const next = { ...prev };
        for (const [id, name] of rows) next[id] = name || '';
        return next;
      });
    });
    return () => { live = false; };
  }, [isOptionsPage, activeHubBase, contractEntries, contractNames]);
  /** The Accounts panel on the account detail page, behind its toolbar button. */
  const [showAccountsPanel, setShowAccountsPanel] = useState(false);
  const chainRef = useRef<PassportContractChain | null>(null);
  const chainBrokenRef = useRef(false);
  const chainQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  /** Bumped on every unlock, lock, and seed change: a write started under an older one is not shown. */
  const chainGenRef = useRef(0);
  const chainMasterRef = useRef<string | null>(null);

  /**
   * Apply `change` to the latest stored chain (whichever page wrote it) and
   * save it in one transaction. A write that finishes after Passport locked
   * (or switched seed) stays stored but is not shown or published here.
   */
  const updateStatechain = (change: (chain: PassportContractChain) => PassportContractChain): Promise<PassportContractChain> => {
    const gen = chainGenRef.current;
    const master = chainMasterRef.current;
    const run = chainQueueRef.current.then(async () => {
      if (master && gen === chainGenRef.current && chainBrokenRef.current) throw new Error('Your Passport contract did not verify; it is read-only.');
      if (!master || !chainRef.current || gen !== chainGenRef.current) throw new Error('Unlock Passport to use Messages.');
      const { chain: next } = await updatePassportContract(master, change);
      if (gen !== chainGenRef.current) return next;
      chainRef.current = next;
      setStatechain(next);
      return next;
    });
    chainQueueRef.current = run.catch(() => undefined);
    return run;
  };

  /** `LINK_PEER`: a peer saw one of our identities (sign-in or registration). */
  const recordPeerLink = (link: PeerLinkInput) => {
    const master = masterXprv;
    setPeersReload((n) => n + 1);
    if (!master) return;
    void updateStatechain((chain) => linkPeer(chain, master, link))
      .catch((err: unknown) => swallowNonFatal('passport-contract-link-peer', err));
  };

  useEffect(() => {
    let cancelled = false;
    chainGenRef.current += 1;
    chainMasterRef.current = masterXprv;
    chainRef.current = null;
    chainBrokenRef.current = false;
    setStatechain(null);
    setStatechainProblem(null);
    if (!masterXprv || !passportContractAvailable()) return;
    const master = masterXprv;
    chainQueueRef.current = chainQueueRef.current.then(async () => {
      let loaded: PassportContractChain;
      try {
        loaded = (await loadPassportContract(master)).chain;
      } catch (err: unknown) {
        // A stored record that does not read is left alone, and nothing writes over it.
        if (cancelled) return;
        chainBrokenRef.current = true;
        setStatechainProblem(err instanceof Error ? err.message : String(err));
        return;
      }
      if (cancelled) return;
      const check = verifyPassportContract(loaded, master);
      chainBrokenRef.current = !check.ok;
      setStatechainProblem(check.ok ? null : `Entry ${check.index + 1}: ${check.error}`);
      chainRef.current = loaded;
      setStatechain(loaded);
    }).catch((err: unknown) => swallowNonFatal('passport-contract-load', err));
    return () => { cancelled = true; };
  }, [masterXprv]);

  // Accounts opened or renamed in the vault become REGISTER_ACCOUNT / SET_ALIAS entries.
  const statechainId = statechain ? statechain.contract : null;
  useEffect(() => {
    if (!masterXprv || !vault || !statechainId) return;
    const master = masterXprv;
    const views = vaultAccounts(vault).map(v => ({ account: v.account, network: v.network, label: v.label }));
    updateStatechain(chain => reconcileAccounts(chain, master, views))
      .catch((err: unknown) => swallowNonFatal('passport-contract-accounts', err));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [masterXprv, vault, statechainId]);

  // Passport's mesh peer runs with a summary of this contract (never the contract itself).
  const defaultAlias = statechain ? accountRecord(statechain, DEFAULT_IDENTITY)?.alias?.name ?? null : null;
  useEffect(() => {
    const session = typeof chrome !== 'undefined' && chrome.storage ? chrome.storage.session : undefined;
    if (!session) return;
    if (statechain && !statechainProblem && masterXprv) {
      void session.set({ [FABRIC_MESH_LOCAL_CONTRACT_KEY]: localContractSummary(statechain, settings.shareAlias) })
        .catch((err: unknown) => swallowNonFatal('mesh-local-contract', err));
    } else if (storageHydrated && !masterXprv) {
      void session.remove(FABRIC_MESH_LOCAL_CONTRACT_KEY)
        .catch((err: unknown) => swallowNonFatal('mesh-local-contract', err));
    }
  }, [statechain, statechainProblem, settings.shareAlias, storageHydrated, masterXprv]);

  const performAutoLock = useCallback((timedOut = false) => {
    setMasterXprv(prev => {
      if (prev && timedOut) setShowAutoLockBanner(true);
      return null;
    });
    void lockPassport();
    setSeedPhrase(sp => {
      if (sp) setShowAutoLockBanner(true);
      return null;
    });
    setPassword('');
    setLockPassword('');
    setConfirmLockPassword('');
    setXprvInput('');
    setConfirmationSeed('');
    setConfirmationPassword('');
    setSignUnlockPassword('');
    setSignUnlockError(null);
    setMessageToSign('');
    setSignature(null);
    setShowSignature(false);
    setPubkeyToVerify('');
    setVerificationResult(null);
    setClipboardNotice(null);

    setState(s => {
      if (s === 'sign_message' || s === 'verify_message' || s === 'messages' || s === 'identity_detail') return 'logged_in';
      if (s === 'settings') return 'logged_in';
      if (s === 'add_identity') return 'logged_in';
      const interrupted: KeyGenerationState[] = [
        'generating',
        'complete',
        'confirmation',
        'warning',
        'derivation_password_entry',
        'derivation_password_warning',
        'seed_phrase_login',
        'xprv_login'
      ];
      if (interrupted.includes(s)) return 'initial';
      return s;
    });

    const now = Date.now();
    lastUserActivityRef.current = now;
    lastActivityPersistedRef.current = now;
    void touchFabricActivity(now);
  }, []);
  /** Lock from another surface (the master left session storage there). */
  const performAutoLockRef = useRef<() => void>(() => {});
  performAutoLockRef.current = () => performAutoLock(false);

  useEffect(() => {
    if (!storageHydrated) return;
    let alive = true;
    void (async () => {
      const stored = await readFabricActivityMs();
      if (!alive) return;
      const minutes = settings.autoLockTimer;
      const shouldLock =
        minutes > 0 && stored != null && Date.now() - stored >= minutes * 60_000;
      if (shouldLock) {
        performAutoLock(true);
        lastUserActivityRef.current = Date.now();
      } else {
        lastUserActivityRef.current = stored || Date.now();
      }
    })();
    return () => {
      alive = false;
    };
  }, [storageHydrated, settings.autoLockTimer, performAutoLock]);

  useEffect(() => {
    if (!storageHydrated || settings.autoLockTimer <= 0) return;
    const hasSk = !!masterXprv || !!seedPhrase;
    if (!hasSk) return;
    const id = window.setInterval(() => {
      if (Date.now() - lastUserActivityRef.current >= settings.autoLockTimer * 60_000) {
        performAutoLock(true);
      }
    }, 8000);
    return () => window.clearInterval(id);
  }, [
    storageHydrated,
    settings.autoLockTimer,
    masterXprv,
    seedPhrase,
    performAutoLock
  ]);

  useEffect(() => {
    if (!storageHydrated || settings.autoLockTimer <= 0) return;
    const bump = () => bumpUserActivity();
    window.addEventListener('keydown', bump);
    window.addEventListener('mousedown', bump);
    window.addEventListener('touchstart', bump, { passive: true } as AddEventListenerOptions);
    return () => {
      window.removeEventListener('keydown', bump);
      window.removeEventListener('mousedown', bump);
      window.removeEventListener('touchstart', bump);
    };
  }, [storageHydrated, settings.autoLockTimer, bumpUserActivity]);

  // Each screen opens at its top (a tall screen scrolls the popup).
  useEffect(() => {
    if (typeof window !== 'undefined') window.scrollTo(0, 0);
  }, [state]);

  useEffect(() => {
    if (!showUnlockModal) return undefined;
    const root = document.documentElement;
    const app = document.getElementById('fabric-root');
    root.classList.add('passport-locked');
    if (app) app.setAttribute('inert', '');
    window.scrollTo(0, 0);
    const field = document.getElementById('passport-lock-password');
    if (field instanceof HTMLElement) field.focus();
    return () => {
      root.classList.remove('passport-locked');
      if (app) app.removeAttribute('inert');
    };
  }, [showUnlockModal]);

  useEffect(() => {
    const initializeStorage = async () => {
      try {
        const savedState = await privateGet(STORAGE_KEY);

        if (savedState) {
          try {
            const restored = readStorageState(savedState);
            setSettings(restored.settings);
            if (restored.vault) {
              setVault(restored.vault);
              const open = await recallMaster(restored.vault);
              if (open) setMasterXprv(open);
              setState('logged_in');
            }
          } catch (error) {
            console.error('Failed to parse saved state:', error);
            // Clear corrupted data
            await privateRemove(STORAGE_KEY);
          }
        }
      } catch (error) {
        console.error('Failed to initialize storage:', error);
      } finally {
        setStorageHydrated(true);
      }
    };
    initializeStorage();
  }, []);

  /** Unlock opens the sealed settings secrets into memory; lock drops them from memory. */
  useEffect(() => {
    if (!storageHydrated) return undefined;
    if (!masterXprv) {
      if (secretsSealedRef.current) {
        // They are in the sealed record; keep no plain copy while locked.
        setSettings((prev) => splitSecrets(prev).settings);
        secretsSealedRef.current = false;
      }
      setSecretsPhase('locked');
      return undefined;
    }
    let cancelled = false;
    setSecretsPhase('opening');
    void (async () => {
      let opened = null;
      try {
        opened = await openSecrets(await settingsSecretsKey(masterXprv), await privateGet(SETTINGS_SECRETS_KEY));
      } catch (err: unknown) {
        swallowNonFatal('settings-secrets-open', err);
      }
      if (cancelled) return;
      setSettings((prev) => mergeSecrets(prev, opened));
      setSecretsPhase('open');
    })();
    return () => { cancelled = true; };
  }, [masterXprv, storageHydrated]);

  /**
   * The popup and the Settings tab can be open together. Each notes what it
   * wrote; a write it did not make (`fabric.private.changed`) is read back,
   * and a lock or unlock elsewhere (the master in session storage) applies
   * here too.
   */
  const ownWritesRef = useRef<string[]>([]);
  const noteOwnWrite = (json: string) => {
    ownWritesRef.current = [json, ...ownWritesRef.current.filter((j) => j !== json)].slice(0, 16);
  };
  const syncRef = useRef({ vault, settings, masterXprv, secretsPhase, storageHydrated });
  syncRef.current = { vault, settings, masterXprv, secretsPhase, storageHydrated };

  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.onChanged) return undefined;
    let cancelled = false;

    const readBack = async () => {
      const cur = syncRef.current;
      if (!cur.storageHydrated) return;
      const raw = await privateGet(STORAGE_KEY);
      const sealed = await privateGet(SETTINGS_SECRETS_KEY);
      const rawJson = raw == null ? null : stableJson(raw);
      const sealedJson = sealed == null ? null : stableJson(sealed);
      const ours = (j: string | null) => j === null || ownWritesRef.current.includes(j);
      if (ours(rawJson) && ours(sealedJson)) return;
      if (raw == null) return; // erased elsewhere: the erase path reloads its own surface
      const restored = readStorageState(raw);
      let next = restored.settings;
      if (cur.masterXprv) {
        if (cur.secretsPhase !== 'open') return; // the unlock effect is still opening the secrets
        let opened = null;
        try {
          opened = await openSecrets(await settingsSecretsKey(cur.masterXprv), sealed);
        } catch (err: unknown) {
          swallowNonFatal('settings-secrets-sync', err);
        }
        next = mergeSecrets(next, opened);
      }
      if (cancelled) return;
      const latest = syncRef.current;
      if (!restored.vault && latest.vault) {
        // Erased (or logged out) on another surface: drop the vault here too, so
        // the next save from this page writes the erase instead of undoing it.
        setVault(null);
        setMasterXprv(null);
        setSelectedKey(null);
        setBalances({});
        setSettings(restored.settings);
        setState('initial');
        return;
      }
      if (stableJson(next) !== stableJson(latest.settings)) setSettings(next);
      if (restored.vault && stableJson(restored.vault) !== stableJson(latest.vault)) setVault(restored.vault);
    };

    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== 'session') return;
      const master = changes[PASSPORT_MASTER_SESSION_KEY];
      if (master) {
        const cur = syncRef.current;
        if (!master.newValue && cur.masterXprv) {
          performAutoLockRef.current();
        } else if (master.newValue && !cur.masterXprv && cur.vault) {
          void recallMaster(cur.vault).then((open) => { if (open && !cancelled) setMasterXprv(open); });
        }
      }
      const changed = changes['fabric.private.changed'];
      const what = changed && typeof changed.newValue === 'string' ? changed.newValue : '';
      if (what.startsWith(`${STORAGE_KEY}:`) || what.startsWith(`${SETTINGS_SECRETS_KEY}:`)) {
        void readBack().catch((err: unknown) => swallowNonFatal('passport-storage-sync', err));
      }
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => {
      cancelled = true;
      chrome.storage.onChanged.removeListener(onChanged);
    };
  }, []);

  useEffect(() => {
    const saveState = async () => {
      if (!storageHydrated) return;
      try {
        const phase: SecretsPhase = masterXprv ? secretsPhase : 'locked';
        const plan = planSettingsWrite(settings, phase, secretsSealedRef.current);
        // The secrets record first: a stop between the two writes never loses them.
        if (plan.secrets === null) {
          await privateRemove(SETTINGS_SECRETS_KEY);
        } else if (plan.secrets !== 'keep' && masterXprv) {
          const sealed = await sealSecrets(await settingsSecretsKey(masterXprv), plan.secrets);
          noteOwnWrite(stableJson(sealed));
          await privateSet(SETTINGS_SECRETS_KEY, sealed);
        }
        if (phase === 'open') secretsSealedRef.current = true;
        const state: StorageState = {
          v: 2,
          vault,
          identities: publicIdentities(vault),
          settings: plan.settings
        };

        noteOwnWrite(stableJson(state));
        await privateSet(STORAGE_KEY, state);
      } catch (error) {
        console.error('Failed to save state:', error);
      }
    };
    saveState();
  }, [vault, settings, storageHydrated, secretsPhase, masterXprv]);

  useEffect(() => {
    const loadDebugInfo = async () => {
      try {
        const savedState = await privateGet(STORAGE_KEY);

        if (savedState) {
          setDebugInfo(savedState);
        }
      } catch (error) {
        console.error('Failed to load debug info:', error);
        setDebugInfo({ error: 'Failed to load storage' });
      }
    };
    loadDebugInfo();
  }, []);

  const handleDerivationPasswordEntry = () => {
    // If password is empty, show warning
    if (!password.trim()) {
      setState('derivation_password_warning');
      return;
    }

    // Validate password strength
    if (password.length < 8) {
      setPasswordState('error');
      setVerificationResult('A passphrase must be at least 8 characters long (or leave it empty).');
      return;
    }

    setPasswordState('verifying');
    setState('generating');
    handleGenerateKey();
  };

  const handleGenerateKey = async () => {
    try {
      // Add artificial delay
      await new Promise(resolve => setTimeout(resolve, 1500));

      setSeedPhrase(generateSeedPhrase());
      setState('complete');
      setPasswordState('input');
    } catch (error) {
      console.error('Failed to generate key:', error);
      setState('derivation_password_entry');
      setPasswordState('error');
    }
  };

  /** Seal a new master under the lock password and open account 0. */
  const openNewVault = async (master: string, lock: string): Promise<void> => {
    const next = createVault({ master, lockPassword: lock, account: 0, network: 'mainnet' });
    setVault(next);
    setMasterXprv(master);
    setSelectedKey(null);
    setBalances({});
    await rememberMaster(master);
    setShowAutoLockBanner(false);
    bumpUserActivity();
  };

  const clearImportFields = () => {
    setSeedPhrase(null);
    setPassword('');
    setLockPassword('');
    setConfirmLockPassword('');
    setXprvInput('');
    setConfirmationSeed('');
    setConfirmationPassword('');
    setVaultError(null);
  };

  /** Lock password + confirmation, or an error to show. */
  const lockPasswordProblem = (): string | null => {
    try {
      assertLockPassword(lockPassword);
    } catch (err: unknown) {
      return err instanceof Error ? err.message : String(err);
    }
    if (lockPassword !== confirmLockPassword) return 'The lock passwords do not match.';
    return null;
  };

  const handleProceedToConfirmation = () => {
    setState('confirmation');
    setPasswordState('input');
  };

  const handleConfirmation = async () => {
    if (!seedPhrase || normalizeSeedPhrase(confirmationSeed) !== seedPhrase || confirmationPassword !== password) {
      setVaultError('The seed phrase or passphrase does not match what you wrote down.');
      setPasswordState('error');
      return;
    }
    const problem = lockPasswordProblem();
    if (problem) {
      setVaultError(problem);
      setPasswordState('error');
      return;
    }
    setPasswordState('verifying');
    try {
      await openNewVault(masterFromSeedPhrase(seedPhrase, password), lockPassword);
      clearImportFields();
      setState('logged_in');
      setPasswordState('input');
    } catch (error: unknown) {
      console.error('Failed to create Passport:', error);
      setVaultError(error instanceof Error ? error.message : 'Could not create your Passport.');
      setPasswordState('error');
    }
  };

  /** Import: seed phrase + optional passphrase, or a master xprv; sealed under a new lock password. */
  const handleImport = async (source: 'seed' | 'xprv') => {
    const problem = lockPasswordProblem();
    if (problem) {
      setVaultError(problem);
      return;
    }
    setPasswordState('verifying');
    try {
      const master = source === 'seed'
        ? masterFromSeedPhrase(seedPhrase || '', password)
        : masterFromXprv(xprvInput);
      await openNewVault(master, lockPassword);
      clearImportFields();
      setState('logged_in');
    } catch (error: unknown) {
      setVaultError(error instanceof Error ? error.message : 'Could not import that key.');
    } finally {
      setPasswordState('input');
    }
  };

  const handleLogout = async () => {
    try {
      setIsLoggingOut(true);
      // Show loading state
      setPasswordState('verifying');

      // Add artificial delay
      await new Promise(resolve => setTimeout(resolve, 1500));

      setVault(null);
      setMasterXprv(null);
      setSelectedKey(null);
      setBalances({});
      await lockPassport();

      const state: StorageState = {
        v: 2,
        vault: null,
        identities: [],
        settings: DEFAULT_SETTINGS
      };

      await privateSet(STORAGE_KEY, state);
      await privateRemove(SETTINGS_SECRETS_KEY);
      // The vault is gone, so are the addresses and pending spends it handed out.
      await eraseAddressBooks().catch((err: unknown) => swallowNonFatal('erase-address-books', err));
      secretsSealedRef.current = false;

      setState('initial');
      clearImportFields();
      setPasswordState('input');
      setShowLogoutConfirm(false);
      setShowAutoLockBanner(false);
    } catch (error) {
      console.error('Failed to logout:', error);
      setVault(null);
      setMasterXprv(null);
      setState('initial');
      setShowAutoLockBanner(false);
    } finally {
      setIsLoggingOut(false);
    }
  };

  const openEraseConfirm = (mode: 'logout' | 'erase_all') => {
    setEraseConfirmMode(mode);
    setShowLogoutConfirm(true);
  };

  const handleCancelLogout = () => {
    setShowLogoutConfirm(false);
    setEraseConfirmMode('logout');
  };

  const handleEditIdentity = (identity: Identity) => {
    setEditingIdentity(identity);
    setNewIdentityName(identity.name || '');
  };

  const handleSaveIdentityName = () => {
    if (editingIdentity && vault) {
      setVault(renameAccount(vault, editingIdentity, newIdentityName));
      setEditingIdentity(null);
      setNewIdentityName('');
    }
  };

  const handleStartOver = () => {
    setState('initial');
    clearImportFields();
    setPasswordState('input');
    setEditingIdentity(null);
    setNewIdentityName('');
  };

  const handleGoBack = () => {
    setVaultError(null);
    setState(vault ? 'logged_in' : 'initial');
  };

  const handleGoBackWithReset = () => {
    clearImportFields();
    setState(vault ? 'logged_in' : 'initial');
  };

  const handleGoBackWithConfirmationReset = () => {
    setState('initial');
    setConfirmationSeed('');
    setConfirmationPassword('');
    setLockPassword('');
    setConfirmLockPassword('');
    setVaultError(null);
    setPasswordState('input');
  };

  const handleGoBackFromDerivationPassword = () => {
    setState('initial');
    setPasswordState('input');
    setPassword('');
  };

  const handleIdentityClick = (identity: Identity) => {
    setSelectedKey(pairKey(identity));
    setState('identity_detail');
  };

  const handleBackFromDetail = () => {
    setSelectedKey(null);
    setShowAccountsPanel(false);
    setShowSensitiveInfo(false);
    setState('logged_in');
  };

  /** Switch accounts and/or networks. Locked, only accounts used before. */
  const selectAccount = (pair: { account: number; network: string }, label?: string): string | null => {
    if (!vault) return 'Create or import a Passport first.';
    try {
      setVault(switchAccount(vault, { ...pair, master: masterXprv, label }));
      setWalletBalance(null);
      setWalletTxs([]);
      setReceiveAddrIdx(0);
      bumpUserActivity();
      return null;
    } catch (err: unknown) {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'FABRIC_ACCOUNT_LOCKED') return 'Unlock Passport to open an account you have not used yet.';
      return err instanceof Error ? err.message : String(err);
    }
  };

  const handleMakeCurrent = (identity: Identity) => {
    const error = selectAccount(identity);
    if (error) setVaultError(error);
  };

  const handleAddAccount = () => {
    const account = accountIndex(accountForm.account);
    const network = accountNetwork(accountForm.network);
    if (account < 0) {
      setVaultError('The account number must be a whole number from 0 to 2147483647.');
      return;
    }
    if (!network) {
      setVaultError('Pick a network.');
      return;
    }
    const error = selectAccount({ account, network }, accountForm.label.trim() || undefined);
    if (error) {
      setVaultError(error);
      return;
    }
    setVaultError(null);
    setAccountForm({ account: String(account + 1), network, label: '' });
    setState('logged_in');
  };

  /** @returns error message, or null when Passport is now unlocked. */
  const unlockPassport = async (lockPwd: string): Promise<string | null> => {
    if (!vault) return 'Create or import a Passport first.';
    let master: string;
    try {
      master = unlockVault(vault, lockPwd);
    } catch (err: unknown) {
      if (err && typeof err === 'object' && (err as { code?: string }).code === 'FABRIC_ACCOUNT_VAULT_MISMATCH') {
        setMasterXprv(null);
        return 'This Passport’s saved accounts were changed outside Passport. Restore it from your backup or seed phrase.';
      }
      return 'Wrong lock password.';
    }
    try {
      const resealed = resealVault(vault, master, lockPwd);
      if (resealed !== vault) setVault(resealed);
    } catch (err: unknown) {
      console.warn('Passport: could not re-seal the vault:', err);
    }
    setMasterXprv(master);
    await rememberMaster(master);
    setShowAutoLockBanner(false);
    bumpUserActivity();
    return null;
  };

  const handleUnlockSigning = async () => {
    if (isUnlocking) return;
    if (!signUnlockPassword) {
      setSignUnlockError('Enter your lock password.');
      return;
    }
    setIsUnlocking(true);
    setSignUnlockError(null);
    await new Promise((resolve) => setTimeout(resolve, 30));
    try {
      const error = await unlockPassport(signUnlockPassword);
      setSignUnlockError(error);
      if (!error) setSignUnlockPassword('');
    } finally {
      setIsUnlocking(false);
    }
  };

  const copyWithNotice = (text: string, label: string) => {
    void navigator.clipboard.writeText(text).then(
      () => {
        setClipboardNotice(`${label} copied`);
        window.setTimeout(() => setClipboardNotice(null), 2000);
      },
      () => setClipboardNotice(null)
    );
  };

  const resetMessageForms = () => {
    setMessageFormat('fabric');
    setMessageToSign('');
    setSignature(null);
    setShowSignature(false);
    setVerificationResult(null);
    setMessageToVerify('');
    setSignatureToVerify('');
    setPubkeyToVerify('');
    setCreatedFabric(null);
    setFabricMessageError(null);
    setPastedFabricMessage('');
    setExpectedFabricSigner('');
    setAdoptNotice(null);
    setReadFabricResult(null);
    setSignUnlockPassword('');
    setSignUnlockError(null);
    setClipboardNotice(null);
  };

  const handleCreateFabricMessage = () => {
    setFabricMessageError(null);
    setCreatedFabric(null);
    try {
      const pk = signingIdentity && signingIdentity.privateKeyHex;
      if (!pk || !signingIdentity) throw new Error('Unlock Passport to create a message.');
      const created = createFabricMessage(messageToSign, pk);
      setCreatedFabric(created);
      const master = masterXprv;
      const by = { account: signingIdentity.account, network: signingIdentity.network };
      if (master) {
        updateStatechain(chain => recordCreatedMessage(chain, master, created, by))
          .catch((err: unknown) => swallowNonFatal('passport-contract-create', err));
      }
    } catch (err: unknown) {
      setFabricMessageError(err instanceof Error ? err.message : 'Could not create the message.');
    }
  };

  const handleReadFabricMessage = (text: string = pastedFabricMessage, expected: string = expectedFabricSigner) => {
    setAdoptNotice(null);
    setReadFabricResult(text.trim() ? readFabricMessage(text, { expectedSigner: expected }) : null);
  };

  /** What kind of message a verified read is (group invite, wallet invite, text, …). */
  const classifyRead = (r: ReadFabricMessage): ClassifiedFabricMessage | null => {
    if (!r.ok) return null;
    try {
      const parsed = core.fabricUri.parseFabricUriBytes(r.uri);
      return parsed.ok ? classifyFabricFrame(parsed.buffer, r.author) : null;
    } catch (err: unknown) {
      swallowNonFatal('fabric-classify', err);
      return null;
    }
  };

  const handleAdoptMessage = async (r: ReadFabricMessage) => {
    if (!r.ok || !statechain || !masterXprv || isAdopting) return;
    const master = masterXprv;
    const kind = classifyRead(r);
    if (!kind) return;
    setIsAdopting(true);
    setAdoptNotice(null);
    try {
      let adopted = false;
      const chain = await updateStatechain((current) => {
        const result = adoptMessage(current, master, r, kind);
        adopted = result.adopted;
        return result.chain;
      });
      // A multi-sig invitation for this account's cosigner key also goes to Federations, to accept or decline
      // there. Delivery is tried again when an adopted invitation is pasted again.
      let extra = '';
      if (kind.kind === 'FederationInvite' && signingIdentity && kind.invitees.includes(xOnlyPubkey(signingIdentity.cosignerPubkey || '') || '')) {
        if (cosignerHex && activeHubBase) {
          try {
            const member = await loadFederationMember(activeHubBase, cosignerHex);
            if (member.knowsInvite(r.uri)) {
              extra = ' The invitation is waiting in Wallet → Federations: accept or decline it there.';
            } else if (!member.receive(r.uri)) {
              extra = ' Federations did not take it: it does not name this account\'s cosigner key.';
            } else if (await saveFederationMember(member)) {
              extra = ' The invitation is waiting in Wallet → Federations: accept or decline it there.';
            } else {
              extra = ' Passport could not save it for Wallet → Federations; paste it again to retry.';
            }
          } catch (err: unknown) {
            extra = ` Federations could not take it: ${err instanceof Error ? err.message : String(err)}. Paste it again to retry.`;
          }
        } else {
          extra = ' Choose a Fabric node in Settings to answer it in Wallet → Federations.';
        }
      }
      if (!adopted) {
        setAdoptNotice({ ok: true, text: `This message is already in your Statechain.${extra}` });
        return;
      }
      setAdoptNotice({ ok: true, text: `Adopted into your Statechain (clock ${chain.state.clock}).${extra}` });
    } catch (err: unknown) {
      setAdoptNotice({ ok: false, text: err instanceof Error ? err.message : 'Could not adopt the message.' });
    } finally {
      setIsAdopting(false);
    }
  };

  const handleRemoveMessage = async (id: string) => {
    if (!statechain || !masterXprv) return;
    const master = masterXprv;
    try {
      await updateStatechain(chain => removeMessage(chain, master, id));
      setOpenMessageId(null);
    } catch (err: unknown) {
      swallowNonFatal('statechain-remove', err);
    }
  };

  const handleSignMessage = async () => {
    if (!selectedIdentity || !messageToSign.trim()) return;

    setVerificationResult(null);
    setSignature(null);
    setShowSignature(false);
    setIsSigning(true);

    try {
      const pkLocal = selectedIdentity.privateKeyHex;
      if (pkLocal) {
        const { signature, publicKeyHex } = signBitcoinMessageLocal(messageToSign, pkLocal);
        setSignature(signature);
        setPubkeyToVerify(publicKeyHex);
        setShowSignature(true);
        return;
      }

      try {
        const rpcNode = getActiveBitcoinNode(settings.bitcoinNodes);
        if (!rpcNode) {
          throw new Error('No active Bitcoin node. Open Settings and enable one under Bitcoin Nodes.');
        }
        const walletName = await ensureWalletLoaded(rpcNode);
        console.log('Using wallet:', walletName);

        const addressRaw = await makeRPCRequest(rpcNode, 'getnewaddress', ['message-signing', 'legacy']);
        if (typeof addressRaw !== 'string' || !addressRaw.trim()) {
          throw new Error('getnewaddress returned an unexpected response from the node.');
        }
        const address = addressRaw;

        const signatureRaw = await makeRPCRequest(rpcNode, 'signmessage', [address, messageToSign]);
        if (typeof signatureRaw !== 'string') {
          throw new Error('signmessage returned an unexpected response from the node.');
        }
        setSignature(signatureRaw);
        setPubkeyToVerify(address);
        setShowSignature(true);
        return;
      } catch (rpcErr) {
        console.warn('Bitcoin RPC signing failed:', rpcErr);
      }

      if (!selectedIdentity.isCurrent) {
        throw new Error('Only the current account signs. Switch to this account first.');
      }
      throw new Error('Unlock Passport with your lock password, then try again.');
    } catch (error: unknown) {
      console.error('Failed to sign message:', error);
      setSignature(null);
      setPubkeyToVerify('');
      setShowSignature(false);
      setVerificationResult(error instanceof Error ? error.message : 'Failed to sign message');
    } finally {
      setIsSigning(false);
    }
  };

  // Modify handleVerifyMessage to handle wallet errors
  const handleVerifyMessage = async () => {
    if (!messageToVerify.trim() || !signatureToVerify.trim() || !pubkeyToVerify.trim()) return;

    setIsVerifying(true);
    try {
      if (looksLikeCompressedPubHex(pubkeyToVerify)) {
        const ok = verifyBitcoinMessageLocal(messageToVerify, signatureToVerify, pubkeyToVerify);
        setVerificationResult(ok ? 'Signature is valid (verified locally).' : 'Signature is invalid.');
        return;
      }

      if (mightBeBitcoinP2pkhOrP2wpkhAddress(pubkeyToVerify)) {
        const ok = verifyBitcoinMessageAddressAcrossNetworks(
          messageToVerify,
          signatureToVerify,
          pubkeyToVerify
        );
        setVerificationResult(
          ok
            ? 'Signature is valid (verified locally for address).'
            : 'Signature is invalid (local address check).'
        );
        return;
      }

      try {
        const rpcNode = getActiveBitcoinNode(settings.bitcoinNodes);
        if (!rpcNode) {
          setVerificationResult(
            'No active Bitcoin node. Enable one in Settings, or use a legacy/bc1 address or compressed pubkey for local verify.'
          );
          return;
        }
        await ensureWalletLoaded(rpcNode);
        const verifyRaw = await makeRPCRequest(rpcNode, 'verifymessage', [
          pubkeyToVerify,
          signatureToVerify,
          messageToVerify
        ]);
        const isValid = verifyRaw === true;
        setVerificationResult(isValid ? 'Signature is valid (via RPC).' : 'Signature is invalid (via RPC).');
      } catch (error) {
        console.error('Failed to verify message via RPC:', error);
        setVerificationResult('Verification failed: ' + (error instanceof Error ? error.message : 'Unknown error'));
      }
    } catch (error) {
      console.error('Failed to verify message:', error);
      setVerificationResult('Verification failed: ' + (error instanceof Error ? error.message : 'Unknown error'));
    } finally {
      setIsVerifying(false);
    }
  };

  const handleSettingsChange = <K extends keyof Settings>(key: K, value: Settings[K]) => {
    setSettings(prev => ({
      ...prev,
      [key]: value
    }));
  };

  const handleExportWallet = async () => {
    try {
      if (!vault) return;
      const jsonString = JSON.stringify(vaultBackup(vault), null, 2);
      const blob = new Blob([jsonString], { type: 'application/json' });
      const url = URL.createObjectURL(blob);

      // Create download link and trigger download
      const a = document.createElement('a');
      a.href = url;
      a.download = `fabric-passport-backup-${new Date().toISOString().split('T')[0]}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (error) {
      console.error('Failed to export wallet:', error);
    }
  };

  const handleRestoreWallet = async (event: Event) => {
    try {
      const input = event.target as HTMLInputElement;
      const file = input.files?.[0];
      if (!file) return;

      const reader = new FileReader();
      reader.onload = async (e) => {
        try {
          const content = e.target?.result as string;
          const restored = readVaultBackup(JSON.parse(content));
          await lockPassport();
          setMasterXprv(null);
          setSelectedKey(null);
          setBalances({});
          setVault(restored);
          setVaultError(null);
          setState('logged_in');
        } catch (error: unknown) {
          console.error('Failed to restore Passport:', error);
          setVaultError(error instanceof Error ? error.message : 'Could not read that backup.');
        }
      };
      reader.readAsText(file);
    } catch (error) {
      console.error('Failed to read file:', error);
    }
  };

  const monoBox: React.CSSProperties = {
    fontFamily: 'monospace',
    fontSize: '0.85em',
    wordBreak: 'break-all'
  };

  /** Fabric message vs. Bitcoin signed message, shared by Create and Read. */
  const renderMessageFormatToggle = () => (
    <Button.Group size="mini" fluid style={{ marginBottom: '1em' }}>
      <Button
        type="button"
        active={messageFormat === 'fabric'}
        color={messageFormat === 'fabric' ? 'blue' : undefined}
        onClick={() => {
          setMessageFormat('fabric');
          setVerificationResult(null);
        }}
      >
        Fabric message
      </Button>
      <Button
        type="button"
        active={messageFormat === 'bitcoin'}
        color={messageFormat === 'bitcoin' ? 'blue' : undefined}
        onClick={() => {
          setMessageFormat('bitcoin');
          setFabricMessageError(null);
        }}
      >
        Bitcoin signed message
      </Button>
    </Button.Group>
  );

  const renderSignMessageState = () => {
    const fabric = messageFormat === 'fabric';
    return (
      <Message className="fade-in">
        <Message.Header>Create Message</Message.Header>
        <Message.Content>
          {renderMessageFormatToggle()}
          <p style={{ marginBottom: '1em', opacity: 0.85 }}>
            {fabric
              ? 'Write a message and Passport signs it with this account\'s Fabric identity. Copy the fabric: message and paste it anywhere: the recipient opens it with Import Message (in Passport, Hub, or GoonCitizen) to see who wrote it.'
              : 'Signs a Bitcoin signed message with this account\'s key, locally when Passport is unlocked. With no local key it uses the active Bitcoin node over RPC.'}
          </p>
          {clipboardNotice && (
            <Message size="tiny" positive onDismiss={() => setClipboardNotice(null)}>
              {clipboardNotice}
            </Message>
          )}
          {fabric ? (
            <Form>
              <Form.Field>
                <label>Message</label>
                <TextArea
                  placeholder="Write your message"
                  value={messageToSign}
                  onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => {
                    setMessageToSign(e.target.value);
                    setCreatedFabric(null);
                    setFabricMessageError(null);
                  }}
                  rows={4}
                />
              </Form.Field>
              {renderCreateFabricPreview()}
              {fabricMessageError && (
                <Message negative size="small">
                  <Message.Header>Could not create the message</Message.Header>
                  <p>{fabricMessageError}</p>
                </Message>
              )}
              {createdFabric && (
                <>
                  <Message positive size="small">
                    <Message.Header>Message created and verified</Message.Header>
                    <p>Copy it and send it any way you like. Anyone can read it with Import Message; only you could have signed it.</p>
                  </Message>
                  <Form.Field>
                    <label>Fabric message</label>
                    <TextArea
                      readOnly
                      value={createdFabric.uri}
                      rows={4}
                      onFocus={(e: React.FocusEvent<HTMLTextAreaElement>) => e.target.select()}
                      style={{ fontFamily: 'monospace', fontSize: '0.8em' }}
                    />
                  </Form.Field>
                </>
              )}
              <Button.Group vertical fluid style={{ marginTop: '1em' }}>
                {createdFabric ? (
                  <>
                    <Button
                      primary
                      type="button"
                      icon="copy outline"
                      content="Copy message"
                      onClick={() => copyWithNotice(createdFabric.uri, 'Message')}
                    />
                    <Button
                      type="button"
                      basic
                      icon="copy outline"
                      content="Copy message + key + signature"
                      onClick={() => {
                        const block = `Message:\n${messageToSign}\n\nPublic key (x-only hex):\n${createdFabric.author || ''}\n\nSignature (BIP340, hex):\n${createdFabric.signature || ''}\n\nFabric message:\n${createdFabric.uri}`;
                        copyWithNotice(block, 'Sign bundle');
                      }}
                    />
                  </>
                ) : (
                  <Button
                    primary
                    type="button"
                    content="Create message"
                    onClick={handleCreateFabricMessage}
                    disabled={!messageToSign.trim() || !signingIdentity?.privateKeyHex}
                  />
                )}
                <Button
                  type="button"
                  content="Go back"
                  onClick={() => {
                    resetMessageForms();
                    setState('messages');
                  }}
                />
              </Button.Group>
            </Form>
          ) : (
          <Form>
            <Form.Field>
              <label>Message to sign</label>
              <TextArea
                placeholder="Enter the exact message to sign"
                value={messageToSign}
                onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setMessageToSign(e.target.value)}
                rows={4}
                style={{ fontFamily: 'monospace', fontSize: '0.9em' }}
              />
              {!messageToSign.trim() && (
                <Message size="tiny" color="yellow">
                  Enter a message, then sign it.
                </Message>
              )}
            </Form.Field>
            {verificationResult && !signature && (
              <Message negative size="small">
                <Message.Header>Could not sign</Message.Header>
                <p>{verificationResult}</p>
              </Message>
            )}
            {signature && showSignature && (
              <>
                <Message positive size="small">
                  <Message.Header>Message signed</Message.Header>
                  <p>Copy the public key and signature for verification (local verify uses the compressed public key).</p>
                </Message>
                <Form.Field>
                  <label>Compressed public key (hex)</label>
                  <div style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: '0.5em',
                    fontFamily: 'monospace',
                    wordBreak: 'break-all',
                    fontSize: '0.85em'
                  }}>
                    <span style={{ flex: 1 }}>{pubkeyToVerify}</span>
                    <Icon
                      name="copy"
                      link
                      aria-label="Copy public key"
                      onClick={() => copyWithNotice(pubkeyToVerify, 'Public key')}
                      style={{ cursor: 'pointer', flexShrink: 0 }}
                    />
                  </div>
                </Form.Field>
                <Form.Field>
                  <label>Signature (base64)</label>
                  <div style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: '0.5em',
                    fontFamily: 'monospace',
                    wordBreak: 'break-all',
                    fontSize: '0.85em'
                  }}>
                    <span style={{ flex: 1 }}>{signature}</span>
                    <Icon
                      name="copy"
                      link
                      aria-label="Copy signature"
                      onClick={() => copyWithNotice(signature || '', 'Signature')}
                      style={{ cursor: 'pointer', flexShrink: 0 }}
                    />
                  </div>
                </Form.Field>
                <Button
                  type="button"
                  basic
                  content="Copy message + key + signature"
                  icon="copy outline"
                  onClick={() => {
                    const block = `Message:\n${messageToSign}\n\nPublic key (hex):\n${pubkeyToVerify}\n\nSignature (base64):\n${signature || ''}`;
                    copyWithNotice(block, 'Sign bundle');
                  }}
                />
              </>
            )}
            <Button.Group vertical fluid style={{ marginTop: '1em' }}>
              <Button
                primary
                content="Sign message"
                onClick={handleSignMessage}
                disabled={!messageToSign.trim() || isSigning}
                loading={isSigning}
              />
              <Button
                content="Go back"
                onClick={() => {
                  resetMessageForms();
                  setState('messages');
                }}
              />
            </Button.Group>
          </Form>
          )}
        </Message.Content>
      </Message>
    );
  };

  /** Which of this Passport's accounts holds `pubkey` (x-only or compressed), if any. */
  const accountForPubkey = (pubkey: string | null): Identity | null => {
    const x = pubkey ? xOnlyPubkey(pubkey) : null;
    if (!x) return null;
    return identities.find(i => xOnlyPubkey(i.publicKeyHex || '') === x) ?? null;
  };

  const formatWhen = (iso: string | null): string => {
    if (!iso) return '—';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
  };

  type FabricRow = { label: string; value: React.ReactNode; copy?: string | null; mono?: boolean; scroll?: boolean };

  /** One message laid out as label / value rows, with copy where it helps. */
  const renderFabricTable = (rows: FabricRow[], ariaLabel: string) => (
    <Table
      inverted
      compact
      definition
      unstackable
      size="small"
      aria-label={ariaLabel}
      style={{ background: '#2a2b2d', marginBottom: '0.75em', tableLayout: 'fixed' }}
    >
      <Table.Body>
        {rows.map((row) => (
          <Table.Row key={row.label}>
            <Table.Cell style={{ width: '30%', verticalAlign: 'top', fontSize: '0.85em' }}>{row.label}</Table.Cell>
            <Table.Cell style={{ verticalAlign: 'top' }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.4em' }}>
                <div style={{
                  flex: 1,
                  minWidth: 0,
                  whiteSpace: 'pre-wrap',
                  wordBreak: row.mono ? 'break-all' : 'break-word',
                  ...(row.scroll ? { maxHeight: '12em', overflow: 'auto' } : {}),
                  ...(row.mono ? { fontFamily: 'monospace', fontSize: '0.8em' } : {})
                }}
                >
                  {row.value}
                </div>
                {row.copy ? (
                  <Icon
                    name="copy"
                    link
                    aria-label={`Copy ${row.label.toLowerCase()}`}
                    onClick={() => copyWithNotice(row.copy || '', row.label)}
                    style={{ flexShrink: 0 }}
                  />
                ) : null}
              </div>
            </Table.Cell>
          </Table.Row>
        ))}
      </Table.Body>
    </Table>
  );

  const checkIcon = (c: FabricMessageCheck) => (
    <Icon
      name={c.ok === true ? 'check circle' : c.ok === false ? 'times circle' : 'minus circle'}
      color={c.ok === true ? 'green' : c.ok === false ? 'red' : 'grey'}
    />
  );

  /** Create Message: what will be signed, then what was signed. */
  const renderCreateFabricPreview = () => {
    const signer = signingIdentity;
    const c = createdFabric;
    const bodyBytes = c ? c.bodyLength : Buffer.byteLength(fabricMessageBody(messageToSign, new Date().toISOString()), 'utf8');
    const rows: FabricRow[] = [
      { label: 'Type', value: c ? c.type : 'ChatMessage' },
      {
        label: 'Signer',
        value: signer
          ? <>{signer.name} <span style={{ opacity: 0.65 }}>#{signer.account} · {signer.network}</span></>
          : 'Unlock Passport to sign'
      },
      {
        label: 'Public key',
        value: c ? c.author : (signer ? xOnlyPubkey(signer.publicKeyHex || '') || '—' : '—'),
        copy: c ? c.author : (signer ? xOnlyPubkey(signer.publicKeyHex || '') : null),
        mono: true
      },
      { label: 'Created', value: c ? formatWhen(c.created) : 'When you create it' },
      {
        label: 'Message',
        value: messageToSign.trim() ? messageToSign : <span style={{ opacity: 0.55 }}>Nothing yet</span>,
        scroll: true
      },
      { label: 'Size', value: `${bodyBytes} byte body · ${bodyBytes + 208} byte frame` },
      { label: 'Body hash', value: c ? c.hash : '—', copy: c ? c.hash : null, mono: !!c },
      { label: 'Signature', value: c ? c.signature : 'BIP340 Schnorr, made when you create it', copy: c ? c.signature : null, mono: !!c }
    ];
    if (c) {
      rows.push({
        label: 'Verified',
        value: (
          <>
            {c.checks.map((check) => (
              <div key={check.id}>{checkIcon(check)} {check.label}</div>
            ))}
          </>
        )
      });
    }
    return renderFabricTable(rows, c ? 'Created message' : 'Message preview');
  };

  const renderReadFabricResult = (r: ReadFabricMessage) => {
    if (!r.ok) {
      return (
        <Message negative size="small">
          <Message.Header>Cannot read this message</Message.Header>
          <p>{r.error}</p>
        </Message>
      );
    }
    const mine = accountForPubkey(r.author);
    const failed = r.checks.find(c => c.ok === false);
    const verdict = r.verified
      ? (mine ? `Valid signature by your account ${mine.name}.` : 'Valid signature by the author below.')
      : failed ? failed.detail : 'Not signed: anyone could have written it.';
    const message = r.content != null
      ? r.content
      : (r.body != null ? JSON.stringify(r.body, null, 2) : r.bodyText);
    const rows: FabricRow[] = [
      { label: 'Type', value: r.type },
      {
        label: 'Author',
        value: r.author
          ? <>{r.author}{mine ? <div style={{ fontFamily: 'inherit', opacity: 0.7 }}>Your account: {mine.name}</div> : null}</>
          : 'None (not signed)',
        copy: r.author,
        mono: !!r.author
      },
      { label: 'Created', value: formatWhen(r.created) },
      { label: 'Message', value: message, mono: r.content == null, scroll: true },
      { label: 'Size', value: `${r.bodyLength} byte body · ${r.byteLength} byte frame` },
      { label: 'Body hash', value: r.hash, copy: r.hash, mono: true },
      { label: 'Signature', value: r.signature || '—', copy: r.signature, mono: !!r.signature }
    ];
    if (r.parent) rows.push({ label: 'Parent', value: r.parent, copy: r.parent, mono: true });
    rows.push({
      label: 'Checks',
      value: (
        <>
          {r.checks.map((c) => (
            <div key={c.id} style={{ marginBottom: '0.2em' }}>
              {checkIcon(c)} <strong>{c.label}</strong>
              <div style={{ fontSize: '0.85em', opacity: 0.75, marginLeft: '1.6em' }}>{c.detail}</div>
            </div>
          ))}
        </>
      )
    });
    return (
      <>
        <Message positive={r.verified} negative={!r.verified} size="small">
          <Message.Header>{r.verified ? 'Verified' : 'Not verified'}</Message.Header>
          <p>{verdict}</p>
        </Message>
        {renderFabricTable(rows, 'Message details')}
      </>
    );
  };

  const KIND_ICONS: Record<string, string> = {
    Text: 'comment outline',
    GroupOffer: 'users',
    GroupPublish: 'users',
    GroupInvite: 'user plus',
    MissionBroadcast: 'rocket',
    FederationInvite: 'key',
    FederationMessage: 'key',
    Nickname: 'tag',
    Generic: 'envelope outline'
  };

  /** Which of this Passport's keys (identity or cosigner, any account) a message names. */
  const yourKeyIn = (pubkeys: string[]): string | null => {
    for (const i of identities) {
      const id = xOnlyPubkey(i.publicKeyHex || '');
      const co = xOnlyPubkey(i.cosignerPubkey || '');
      if (id && pubkeys.includes(id)) return `${i.name} (identity)`;
      if (co && pubkeys.includes(co)) return `${i.name} (cosigner)`;
    }
    return null;
  };

  /** The part of a message that depends on what it is: a group or wallet invitation, a mission, text. */
  const renderMessageKind = (kind: ClassifiedFabricMessage | null) => {
    if (!kind) return null;
    const forYou = kind.invitees.length ? yourKeyIn(kind.invitees) : null;
    const rows: Array<{ label: string; value: React.ReactNode; mono?: boolean; copy?: string | null }> =
      kind.rows.map((r) => ({ label: r.label, value: r.value, mono: r.mono, copy: r.mono ? r.value : null }));
    return (
      <Segment style={{ marginBottom: '0.75em' }} aria-label="Message kind">
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5em', marginBottom: rows.length ? '0.5em' : 0 }}>
          <Icon name={(KIND_ICONS[kind.kind] || 'envelope outline') as 'users'} size="large" />
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: '0.75em', textTransform: 'uppercase', opacity: 0.65 }}>{kind.label}</div>
            <div style={{ fontWeight: 'bold', wordBreak: 'break-word' }}>{kind.title}</div>
          </div>
        </div>
        {kind.invitees.length ? (
          <p style={{ fontSize: '0.85em', margin: '0 0 0.5em' }}>
            <Icon name={forYou ? 'check' : 'info circle'} color={forYou ? 'green' : 'grey'} />
            {forYou
              ? `Addressed to your account ${forYou}.`
              : 'None of your accounts is named in it.'}
          </p>
        ) : null}
        {kind.warnings.map((w) => (
          <Message key={w} warning size="tiny" style={{ margin: '0 0 0.5em' }}>
            <p>{w}</p>
          </Message>
        ))}
        {rows.length ? renderFabricTable(rows, `${kind.label} details`) : null}
      </Segment>
    );
  };

  const FRAME_ICONS: Record<string, string> = {
    PassportContract: 'id badge outline',
    REGISTER_ACCOUNT: 'user plus',
    SET_ALIAS: 'tag',
    CREATE_MESSAGE: 'pencil alternate',
    ADOPT_MESSAGE: 'download',
    REMOVE_MESSAGE: 'trash alternate outline',
    LINK_PEER: 'linkify',
    UNLINK_PEER: 'unlink'
  };

  const FRAME_LABELS: Record<string, string> = {
    PassportContract: 'Genesis',
    REGISTER_ACCOUNT: 'Register account',
    SET_ALIAS: 'Nickname',
    CREATE_MESSAGE: 'Created message',
    ADOPT_MESSAGE: 'Adopted message',
    REMOVE_MESSAGE: 'Removed message',
    LINK_PEER: 'Linked peer',
    UNLINK_PEER: 'Forgot peer'
  };

  /** One audit trail entry, opened: its signed frame and what it carries. */
  const renderFrameDetail = (f: PassportFrameRecord) => {
    const body = entryBody(f) as Record<string, any> | null;
    const rows: FabricRow[] = [
      { label: 'Entry', value: f.type === 'PassportContract' ? 'CONTRACT_PUBLISH (PassportContract)' : `CONTRACT_MESSAGE (${f.type})`, mono: true },
      { label: 'Frame id', value: f.id, copy: f.id, mono: true },
      { label: 'Clock', value: String(f.clock) },
      { label: 'State digest', value: f.digest, copy: f.digest, mono: true }
    ];
    if (f.type === 'PassportContract' && body) {
      rows.push({ label: 'Master key', value: `${body.master?.pubkey || ''} (${body.master?.fingerprint || ''})`, copy: body.master?.pubkey, mono: true });
      rows.push({ label: 'Default identity', value: `${body.identity?.id || ''} · ${body.identity?.path || ''}`, copy: body.identity?.id, mono: true });
    }
    let share: { uri: string; label: string } | null = null;
    if (f.type === 'SET_ALIAS' && body && body.alias) {
      share = { uri: String(body.alias.frame), label: 'Nickname' };
    } else if (f.type === 'CREATE_MESSAGE' && body && body.message) {
      share = { uri: String(body.message.uri), label: 'Message' };
    }
    return (
      <div style={{ marginTop: '0.75em', cursor: 'default' }} onClick={(e) => e.stopPropagation()}>
        {renderFabricTable(rows, 'Audit entry')}
        <Button.Group fluid size="mini" widths={share ? 2 : 1}>
          <Button type="button" icon="copy outline" content="Copy entry" onClick={() => copyWithNotice(f.uri, 'Entry')} />
          {share ? (
            <Button
              type="button"
              icon={f.type === 'SET_ALIAS' ? 'share alternate' : 'copy outline'}
              content={f.type === 'SET_ALIAS' ? 'Copy nickname for peers' : 'Copy message'}
              onClick={() => copyWithNotice(share!.uri, share!.label)}
            />
          ) : null}
        </Button.Group>
      </div>
    );
  };

  const renderMessagesState = () => {
    const messages = statechain ? listMessages(statechain) : [];
    const trail = statechain ? auditTrail(statechain) : [];
    const digest = statechain ? passportDigest(statechain) : '';
    return (
      <Message className="fade-in">
        <Message.Header>Messages</Message.Header>
        <Message.Content>
          <Button.Group widths={2} fluid style={{ margin: '1em 0' }}>
            <Button
              color="green"
              type="button"
              icon="pencil alternate"
              content="Create"
              disabled={!signingIdentity}
              onClick={() => {
                const currentIdentity = identities.find(id => id.isCurrent);
                if (currentIdentity) setSelectedKey(pairKey(currentIdentity));
                resetMessageForms();
                setState('sign_message');
              }}
            />
            <Button
              primary
              type="button"
              icon="download"
              content="Import"
              onClick={() => {
                resetMessageForms();
                setState('verify_message');
              }}
            />
          </Button.Group>
          <p style={{ margin: '0 0 1em', opacity: 0.85 }}>
            Your Passport contract keeps every message you create or adopt, and every account and nickname, as signed entries on this device. Nothing here is shared unless you copy it.
          </p>
          {clipboardNotice && (
            <Message size="tiny" positive onDismiss={() => setClipboardNotice(null)}>
              {clipboardNotice}
            </Message>
          )}
          {statechainProblem && (
            <Message negative size="small">
              <p>Your Passport contract did not verify ({statechainProblem}). It is read-only until you restore it.</p>
            </Message>
          )}
          {!passportContractAvailable() ? (
            <Message warning size="small"><p>The Passport contract needs a newer Fabric core in this build.</p></Message>
          ) : !masterXprv ? (
            <Message size="small"><p>Unlock Passport to open your messages.</p></Message>
          ) : !statechain ? (
            <Loader active inline="centered" size="small" />
          ) : (
            <>
              {renderFabricTable([
                { label: 'Contract', value: statechain.contract, copy: statechain.contract, mono: true },
                { label: 'Entries', value: String(statechain.frames.length) },
                { label: 'Clock', value: String(statechain.state.clock) },
                { label: 'State digest', value: digest, copy: digest, mono: true },
                { label: 'Integrity', value: statechainProblem ? 'Failed' : 'Verified from genesis' }
              ], 'Passport contract')}
              <h5 style={{ margin: '1em 0 0.5em' }}>Adopted</h5>
              {messages.length === 0 ? (
                <p style={{ textAlign: 'center', opacity: 0.7, margin: '1em 0' }}>
                  No messages yet. Import one and adopt it.
                </p>
              ) : (
                <List divided relaxed selection aria-label="Adopted messages">
                  {messages.map((m: StatechainMessageRecord) => {
                    const open = openMessageId === m.id;
                    const reread = open ? readFabricMessage(m.uri) : null;
                    return (
                      <List.Item
                        key={m.id}
                        active={open}
                        onClick={() => setOpenMessageId(open ? null : m.id)}
                      >
                        <List.Icon name={(KIND_ICONS[m.kind] || 'envelope outline') as 'users'} verticalAlign="top" />
                        <List.Content>
                          <List.Header style={{ wordBreak: 'break-word' }}>{m.title}</List.Header>
                          <List.Description style={{ fontSize: '0.8em' }}>
                            {m.label} · {m.author ? (accountForPubkey(m.author)?.name || truncateMiddle(m.author)) : 'unsigned'} · {formatWhen(m.adoptedAt)}
                          </List.Description>
                          {open && reread ? (
                            <div style={{ marginTop: '0.75em', cursor: 'default' }} onClick={(e) => e.stopPropagation()}>
                              {reread.ok ? renderMessageKind(classifyRead(reread)) : null}
                              {renderReadFabricResult(reread)}
                              <Button.Group fluid size="mini" widths={2}>
                                <Button
                                  type="button"
                                  icon="copy outline"
                                  content="Copy"
                                  onClick={() => copyWithNotice(m.uri, 'Message')}
                                />
                                <Button
                                  type="button"
                                  negative
                                  basic
                                  icon="trash alternate outline"
                                  content="Remove"
                                  disabled={!!statechainProblem}
                                  onClick={() => void handleRemoveMessage(m.id)}
                                />
                              </Button.Group>
                            </div>
                          ) : null}
                        </List.Content>
                      </List.Item>
                    );
                  })}
                </List>
              )}
              <h5 style={{ margin: '1em 0 0.5em' }}>Audit trail</h5>
              <List divided relaxed selection aria-label="Audit trail">
                {trail.map((f: PassportFrameRecord) => {
                  const open = openFrameId === f.id;
                  return (
                    <List.Item key={f.id} active={open} onClick={() => setOpenFrameId(open ? null : f.id)}>
                      <List.Icon name={(FRAME_ICONS[f.type] || 'file alternate outline') as 'tag'} verticalAlign="top" />
                      <List.Content>
                        <List.Header style={{ wordBreak: 'break-word', fontSize: '0.95em' }}>{f.summary}</List.Header>
                        <List.Description style={{ fontSize: '0.8em' }}>
                          {FRAME_LABELS[f.type] || f.type} · clock {f.clock} · {formatWhen(f.at)}
                        </List.Description>
                        {open ? renderFrameDetail(f) : null}
                      </List.Content>
                    </List.Item>
                  );
                })}
              </List>
            </>
          )}
          <Button
            fluid
            type="button"
            content="Go back"
            style={{ marginTop: '1em' }}
            onClick={() => {
              setOpenMessageId(null);
              setOpenFrameId(null);
              setClipboardNotice(null);
              setState('logged_in');
            }}
          />
        </Message.Content>
      </Message>
    );
  };

  const renderVerifyMessageState = () => {
    const vr = verificationResult || '';
    const verifyPositive = /\bvalid\b/i.test(vr) && !/\binvalid\b/i.test(vr) && !/^Verification failed/i.test(vr);
    const verifyNegative = vr.length > 0 && !verifyPositive;
    const fabric = messageFormat === 'fabric';

    return (
      <Message className="fade-in">
        <Message.Header>Import Message</Message.Header>
        <Message.Content>
          {renderMessageFormatToggle()}
          <p style={{ marginBottom: '1em', opacity: 0.85 }}>
            {fabric
              ? 'Paste a fabric: message: a group or multi-sig wallet invitation, a mission, or a note. Passport checks who signed it, shows what it is, and lets you adopt it into your Statechain.'
              : 'Paste the exact message, legacy or bc1 address, or compressed public key (02…/03…), and base64 signature. Address and pubkey checks run locally; RPC is only used for unusual verifier inputs.'}
          </p>
          {clipboardNotice && (
            <Message size="tiny" positive onDismiss={() => setClipboardNotice(null)}>
              {clipboardNotice}
            </Message>
          )}
          {fabric ? (
            <Form>
              <Form.Field>
                <label>Fabric message</label>
                <TextArea
                  placeholder="fabric:…"
                  value={pastedFabricMessage}
                  onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => {
                    const text = e.target.value;
                    setPastedFabricMessage(text);
                    // Verify as soon as a whole frame is pasted; otherwise wait for the button.
                    if (looksLikeFabricMessage(text)) {
                      const r = readFabricMessage(text, { expectedSigner: expectedFabricSigner });
                      setReadFabricResult(r.ok ? r : null);
                    } else {
                      setReadFabricResult(null);
                    }
                  }}
                  rows={4}
                  style={{ fontFamily: 'monospace', fontSize: '0.8em' }}
                />
              </Form.Field>
              <Form.Field>
                <label>Expected signer (optional)</label>
                <Input
                  type="text"
                  placeholder="Public key: 02…/03… or 64 hex"
                  value={expectedFabricSigner}
                  onChange={(e) => {
                    const v = e.target.value;
                    setExpectedFabricSigner(v);
                    if (readFabricResult) handleReadFabricMessage(pastedFabricMessage, v);
                  }}
                />
              </Form.Field>
              {readFabricResult && readFabricResult.ok && renderMessageKind(classifyRead(readFabricResult))}
              {readFabricResult && renderReadFabricResult(readFabricResult)}
              {adoptNotice && (
                <Message size="small" positive={adoptNotice.ok} negative={!adoptNotice.ok} onDismiss={() => setAdoptNotice(null)}>
                  <p>{adoptNotice.text}</p>
                </Message>
              )}
              <Button.Group vertical fluid style={{ marginTop: '1em' }}>
                {readFabricResult && readFabricResult.ok ? (() => {
                  const kind = classifyRead(readFabricResult);
                  const already = !!statechain && (() => {
                    try { return hasMessage(statechain, frameId(readFabricResult.uri)); } catch (_) { return false; }
                  })();
                  if (already) {
                    const open = (
                      <Button
                        color="teal"
                        type="button"
                        icon="inbox"
                        content="In your Statechain: open Messages"
                        onClick={() => {
                          try { setOpenMessageId(frameId(readFabricResult.uri)); } catch (_) { setOpenMessageId(null); }
                          setState('messages');
                        }}
                      />
                    );
                    if (!kind || kind.kind !== 'FederationInvite') return open;
                    // An invitation adopted earlier whose delivery to Federations failed can be delivered again.
                    return (
                      <>
                        {open}
                        <Button
                          color="green"
                          type="button"
                          icon="users"
                          content="Deliver to Wallet → Federations"
                          loading={isAdopting}
                          disabled={isAdopting || kind.expired}
                          onClick={() => void handleAdoptMessage(readFabricResult)}
                        />
                      </>
                    );
                  }
                  return (
                    <Button
                      color="green"
                      type="button"
                      icon="download"
                      content="Adopt to Statechain"
                      loading={isAdopting}
                      disabled={!readFabricResult.verified || !kind || kind.expired || !statechain || isAdopting}
                      title={!readFabricResult.verified ? 'Only a verified message can be adopted' : (kind && kind.expired ? 'This invitation has expired' : undefined)}
                      onClick={() => void handleAdoptMessage(readFabricResult)}
                    />
                  );
                })() : null}
                <Button
                  primary
                  type="button"
                  content="Verify message"
                  onClick={() => handleReadFabricMessage()}
                  disabled={!pastedFabricMessage.trim()}
                />
                <Button
                  type="button"
                  content="Go back"
                  onClick={() => {
                    resetMessageForms();
                    setState('messages');
                  }}
                />
              </Button.Group>
            </Form>
          ) : (
          <Form>
            <Form.Field>
              <label>Message</label>
              <TextArea
                placeholder="Exact signed message"
                value={messageToVerify}
                onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setMessageToVerify(e.target.value)}
                rows={4}
                style={{ fontFamily: 'monospace', fontSize: '0.9em' }}
              />
            </Form.Field>
            <Form.Field>
              <label>Bitcoin address (Core) or compressed public key (hex)</label>
              <Input
                type="text"
                placeholder="Legacy address for verifymessage, or 02/03… for local verify"
                value={pubkeyToVerify}
                onChange={(e) => setPubkeyToVerify(e.target.value)}
              />
            </Form.Field>
            <Form.Field>
              <label>Signature (base64)</label>
              <Input
                type="text"
                placeholder="Base64 signature from signer"
                value={signatureToVerify}
                onChange={(e) => setSignatureToVerify(e.target.value)}
              />
            </Form.Field>
            {verificationResult && (
              <Message positive={verifyPositive} negative={verifyNegative}>
                <Message.Header>{verifyPositive ? 'Verified' : 'Not verified'}</Message.Header>
                <p>{verificationResult}</p>
              </Message>
            )}
            <Button.Group vertical fluid style={{ marginTop: '1em' }}>
              <Button
                primary
                content="Verify signature"
                onClick={handleVerifyMessage}
                disabled={
                  !messageToVerify.trim() ||
                  !signatureToVerify.trim() ||
                  !pubkeyToVerify.trim() ||
                  isVerifying
                }
                loading={isVerifying}
              />
              <Button
                content="Go back"
                onClick={() => {
                  resetMessageForms();
                  setState('messages');
                }}
              />
            </Button.Group>
          </Form>
          )}
        </Message.Content>
      </Message>
    );
  };

  // Reusable form components
  const renderDerivationPasswordForm = (
    onSubmit: (e: React.FormEvent) => void,
    password: string,
    setPassword: (value: string) => void,
    passwordState: PasswordState,
    label: string,
    placeholder: string,
    isOptional: boolean = false,
    onBack?: () => void
  ) => (
    <Form onSubmit={onSubmit}>
      <Form.Field>
        <label>{label}</label>
        <Input
          type="password"
          placeholder={placeholder}
          value={password}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setPassword(e.target.value)}
          error={passwordState === 'error'}
        />
      </Form.Field>
      {passwordState === 'error' && (
        <Message negative>
          <Message.Header>Error</Message.Header>
          <p>Failed to generate key. Please try again.</p>
        </Message>
      )}
      <Button.Group vertical fluid style={{ marginTop: '1em' }}>
        <Button
          color={!password.trim() && isOptional ? 'green' : 'green'}
          content={!password.trim() && isOptional ? 'Skip' : 'Generate Identity'}
          onClick={onSubmit}
          loading={passwordState === 'verifying'}
          disabled={!password.trim() && !isOptional}
        />
        {onBack && (
          <Button
            color='black'
            content='Start Over'
            onClick={onBack}
          />
        )}
      </Button.Group>
    </Form>
  );

  const renderInitialState = () => (
    <div className="fade-in" style={{ textAlign: 'center', width: '100%' }}>
      <h3 style={{ color: 'white', fontSize: '1.2em' }}><code>@fabric/passport</code></h3>
      <p style={{ color: 'white', marginBottom: '1em' }}>You don't have an identity yet.</p>
      <Button.Group vertical fluid>
        <Button
          color='green'
          content='Create New &raquo;'
          onClick={() => setState('warning')}
        />
        <Button
          primary
          content='Use Existing &raquo;'
          onClick={() => setState('login_selection')}
        />
      </Button.Group>
    </div>
  );

  const renderIntroductionState = () => (
    <Message warning className="fade-in">
      <Message.Header>Important Security Information</Message.Header>
      <Message.Content>
        <p>A <strong>seed phrase</strong> and <strong>password</strong> can be used to recover your identity, including its funds.</p>
        <p>We will generate a new identity for you, but you are responsible for storing it securely.</p>
        <p><strong>Your seed phrase and password:</strong></p>
        <ul>
          <li>should never be shared with anyone</li>
          <li>must be stored securely (not on this device)</li>
          <li>should be tested regularly for the ability to restore from nothing</li>
        </ul>
        <p><strong>Your seed phrase will never be displayed again.</strong></p>
        <p>Are you ready to continue?</p>
        <Button.Group fluid style={{ marginTop: '1em' }}>
          <Button
            color='black'
            content='&laquo; Go Back'
            onClick={handleGoBack}
          />
          <Button
            color='green'
            content="Let's Go &raquo;"
            onClick={() => setState('derivation_password_entry')}
          />
        </Button.Group>
      </Message.Content>
    </Message>
  );

  const renderGeneratingState = () => (
    <Segment basic textAlign='center' className="fade-in">
      <Loader active inline='centered' size='large' />
      <p style={{ color: 'white', marginTop: '1em' }}>Generating your secure identity...</p>
      <p style={{ color: 'white', fontSize: '0.9em', opacity: 0.7 }}>This may take a few moments</p>
    </Segment>
  );

  const renderCompleteState = () => (
    <Message success className="fade-in">
      <Message.Header>Identity Generated Successfully</Message.Header>
      <Message.Content>
        <p>Your seed phrase is:</p>
        <Segment style={{ wordBreak: 'break-word', fontFamily: 'monospace' }}>
          {seedPhrase}
        </Segment>
        <p style={{ color: 'red' }}>
          IMPORTANT: Write down the seed phrase{password ? ' and keep your passphrase with it' : ''}.
        </p>
        <p>Together they recreate every account and its funds, and they cannot be recovered if lost. Passport never shows the seed phrase again.</p>
        <Button.Group fluid style={{ marginTop: '1em' }}>
          <Button
            color='black'
            content='Start Over'
            onClick={() => {
              setState(identities.length > 0 ? 'logged_in' : 'initial');
              setPassword('');
              setPasswordState('input');
              setSeedPhrase(null);
            }}
          />
          <Button
            color='green'
            content="I've stored these securely"
            onClick={handleProceedToConfirmation}
          />
        </Button.Group>
      </Message.Content>
    </Message>
  );

  /** The lock password seals the master on this device; it is not the passphrase. */
  const renderLockPasswordFields = () => (
    <>
      <Form.Field>
        <label>Lock password (unlocks Passport on this device)</label>
        <Input
          type="password"
          placeholder={`At least ${LOCK_PASSWORD_MIN} characters`}
          value={lockPassword}
          onChange={(e) => {
            setLockPassword(e.target.value);
            setVaultError(null);
          }}
          autoComplete="new-password"
        />
      </Form.Field>
      <Form.Field>
        <label>Confirm lock password</label>
        <Input
          type="password"
          placeholder="Type it again"
          value={confirmLockPassword}
          onChange={(e) => {
            setConfirmLockPassword(e.target.value);
            setVaultError(null);
          }}
          autoComplete="new-password"
        />
      </Form.Field>
      {vaultError && (
        <Message negative size="small">
          <p>{vaultError}</p>
        </Message>
      )}
    </>
  );

  const renderXprvLoginState = () => (
    <Message className="fade-in" style={{ width: '100%' }}>
      <Message.Header>Import a master key</Message.Header>
      <Message.Content>
        <p>Paste a master extended private key (xprv or tprv, depth 0). Account keys are not accepted: Passport derives every account from the master.</p>
        <Form onSubmit={(e) => { e.preventDefault(); void handleImport('xprv'); }}>
          <Form.Field>
            <label>Master xprv</label>
            <Input
              type="password"
              placeholder="xprv..."
              value={xprvInput}
              onChange={(e) => {
                setXprvInput(e.target.value);
                setVaultError(null);
              }}
              autoComplete="off"
              style={{ fontFamily: 'monospace', width: '100%', fontSize: '0.9em' }}
            />
          </Form.Field>
          {renderLockPasswordFields()}
          <Button.Group vertical fluid style={{ marginTop: '1em' }}>
            <Button
              type="submit"
              color='green'
              content='Import'
              disabled={!xprvInput.trim() || passwordState === 'verifying'}
              loading={passwordState === 'verifying'}
            />
            <Button
              type="button"
              color='black'
              content='Go Back'
              onClick={handleGoBackWithReset}
            />
          </Button.Group>
        </Form>
      </Message.Content>
    </Message>
  );

  const renderDerivationPasswordWarningState = () => (
    <Message warning className="fade-in">
      <Message.Header>Important Security Information</Message.Header>
      <Message.Content>
        <p>You have chosen not to use a passphrase. This means:</p>
        <ul>
          <li>Only your seed phrase will be needed to recreate your accounts</li>
          <li>Anyone with access to your seed phrase can control your funds</li>
          <li>You will still set a lock password for this device next</li>
        </ul>
        <p><strong>Are you sure you want to proceed without a passphrase?</strong></p>
        <Button.Group vertical fluid style={{ marginTop: '1em' }}>
          <Button
            color='black'
            content='Go Back'
            onClick={() => setState('derivation_password_entry')}
          />
          <Button
            color='green'
            content='Yes, Generate Identity'
            onClick={() => {
              setState('generating');
              handleGenerateKey();
            }}
          />
        </Button.Group>
      </Message.Content>
    </Message>
  );

  const renderDerivationPasswordEntry = () => (
    <Message className="fade-in">
      <Message.Header>Set a Passphrase</Message.Header>
      <Message.Content>
        <p>The passphrase (BIP39) is used with your <strong>seed phrase</strong> to derive your <strong>master key</strong>. A different passphrase makes different accounts.</p>
        <p><strong>Important:</strong> Store it with your seed phrase; you need both to recover. It is not your lock password, which you set after the seed phrase.</p>
        <Form>
          <Form.Field>
            <label>Passphrase (optional):</label>
            <Input
              type="password"
              placeholder="Passphrase"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                // Clear error state when user starts typing
                if (passwordState === 'error') {
                  setPasswordState('input');
                  setVerificationResult(null);
                }
              }}
              error={passwordState === 'error'}
            />
            {passwordState === 'error' && verificationResult && (
              <Message negative>
                <Message.Header>Password Error</Message.Header>
                <p>{verificationResult}</p>
              </Message>
            )}
          </Form.Field>
          <Button.Group vertical fluid style={{ marginTop: '1em' }}>
            <Button
              color='green'
              content='Generate Identity'
              onClick={handleDerivationPasswordEntry}
              loading={passwordState === 'verifying'}
            />
            <Button
              color='black'
              content='Start Over'
              onClick={() => {
                setState(identities.length > 0 ? 'logged_in' : 'initial');
                setPassword('');
                setPasswordState('input');
                setVerificationResult(null);
              }}
            />
          </Button.Group>
        </Form>
      </Message.Content>
    </Message>
  );

  /** Every account from this seed; the current one is ticked. Opening one shows its details. */
  const renderAccountsPanel = () => (
    <Message style={{ marginBottom: '1em' }} aria-label="Accounts">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <Message.Header>Accounts</Message.Header>
        <Popup
          inverted
          size="mini"
          position="top center"
          content="Add Account"
          trigger={(
            <Button
              icon="plus"
              size="mini"
              compact
              circular
              color="green"
              aria-label="Add Account"
              onClick={() => {
                setVaultError(null);
                setAccountForm(f => ({ ...f, network: signingIdentity ? signingIdentity.network : f.network }));
                setShowAccountsPanel(false);
                setState('add_identity');
              }}
            />
          )}
        />
      </div>
      <Message.Content style={{ marginTop: '1em' }}>
        <p style={{ fontSize: '0.8em', opacity: 0.75 }}>
          Every account comes from the same seed: its own Fabric identity, wallet, and escrow key. The network changes the keys too.
        </p>
        <List divided relaxed size='small'>
          {identities.map((identity) => (
            <List.Item
              key={pairKey(identity)}
              style={{ cursor: 'pointer' }}
              onClick={() => handleIdentityClick(identity)}
            >
              <List.Icon name={identity.isCurrent ? 'check circle' : 'circle outline'} color={identity.isCurrent ? 'green' : 'grey'} />
              <List.Content>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5em' }}>
                  <List.Header style={{ fontSize: '0.9em' }}>
                    {truncateMiddle(identity.name || `Account ${identity.account}`)}
                  </List.Header>
                  <Icon
                    name='pencil'
                    link
                    role='button'
                    aria-label={`Rename ${identity.name || `Account ${identity.account}`}`}
                    style={{ opacity: 0.5, transition: 'opacity 0.2s' }}
                    onClick={(e: React.MouseEvent) => {
                      e.stopPropagation();
                      handleEditIdentity(identity);
                    }}
                  />
                  <span style={{ fontSize: '0.75em', opacity: 0.7, marginLeft: 'auto', whiteSpace: 'nowrap' }}>
                    #{identity.account} · {identity.network}
                  </span>
                </div>
                <List.Description style={{ wordBreak: 'break-all', fontFamily: 'monospace', fontSize: '0.7em' }}>
                  {truncateMiddle(identity.id)}
                </List.Description>
              </List.Content>
            </List.Item>
          ))}
        </List>
      </Message.Content>
    </Message>
  );

  const renderIdentityDetail = () => {
    if (!selectedIdentity) return null;
    // Renaming another account (from the Accounts list) uses the dialog, not this page's title.
    const editingThis = !!editingIdentity &&
      editingIdentity.account === selectedIdentity.account &&
      editingIdentity.network === selectedIdentity.network;

    // Start editing if the flag is set
    if (startEditingOnDetail) {
      setEditingIdentity(selectedIdentity);
      setNewIdentityName(selectedIdentity.name || '');
      setStartEditingOnDetail(false); // Reset the flag
    }

    return (
      <div className="fade-in" style={{ width: '100%' }}>
        <Segment aria-label="Account details">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontWeight: 'bold', fontSize: '1.1em' }}>
              {editingThis ? (
                <Input
                  value={newIdentityName}
                  onChange={(e) => setNewIdentityName(e.target.value)}
                  placeholder="Enter identity name"
                  style={{ width: '100%' }}
                  autoFocus
                />
              ) : (
                <span>{truncateMiddle(selectedIdentity.name || 'Unnamed Identity')}</span>
              )}
              <Button.Group>
                {editingThis ? (
                  <>
                    <Button
                      icon='check'
                      link
                      aria-label='Save name'
                      onClick={handleSaveIdentityName}
                      size='small'
                      color='green'
                    />
                    <Button
                      icon='close'
                      link
                      aria-label='Cancel rename'
                      onClick={() => {
                        setEditingIdentity(null);
                        setNewIdentityName('');
                      }}
                      size='small'
                      color='red'
                    />
                  </>
                ) : (
                  <>
                    <Button
                      icon='pencil'
                      basic
                      aria-label='Rename account'
                      title='Rename account'
                      onClick={() => {
                        setEditingIdentity(selectedIdentity);
                        setNewIdentityName(selectedIdentity.name || '');
                      }}
                      size='small'
                    />
                    <Button
                      icon='users'
                      basic
                      toggle
                      active={showAccountsPanel}
                      aria-label='Accounts'
                      aria-pressed={showAccountsPanel}
                      title='Accounts'
                      onClick={() => setShowAccountsPanel(v => !v)}
                      size='small'
                    />
                  </>
                )}
              </Button.Group>
            </div>
          </div>
          <div style={{ marginTop: '1em' }}>
            {showAccountsPanel && renderAccountsPanel()}
            <div style={{ padding: '0.25em 0' }}>
              <div style={{ marginBottom: '1em' }}>
                <h5 style={{ marginBottom: '0.5em' }}>Balance</h5>
                <div style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.5em',
                  fontFamily: 'monospace',
                  wordBreak: 'break-all',
                  fontSize: '1.2em',
                  fontWeight: 'bold'
                }}>
                  <span>{balances[pairKey(selectedIdentity)] || '0.00'} BTC</span>
                </div>
              </div>

              <div style={{ marginBottom: '1em' }}>
                <h5 style={{ marginBottom: '0.5em' }}>Account</h5>
                <div style={{ fontFamily: 'monospace' }}>
                  #{selectedIdentity.account} on {selectedIdentity.network}
                </div>
              </div>

              {([
                ['Identity', selectedIdentity.id],
                ['Public key', selectedIdentity.publicKeyHex],
                ['Wallet xpub (SegWit, receives)', selectedIdentity.wallet.segwit.xpub],
                ['Wallet xpub (legacy, watched)', selectedIdentity.wallet.standard.xpub],
                ['Escrow key (cosigner)', selectedIdentity.cosignerPubkey]
              ] as Array<[string, string]>).filter(([, value]) => !!value).map(([title, value]) => (
                <div key={title} style={{ marginBottom: '1em' }}>
                  <h5 style={{ marginBottom: '0.5em' }}>{title}</h5>
                  <div style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '0.5em',
                    fontFamily: 'monospace',
                    wordBreak: 'break-all'
                  }}>
                    <span>{showSensitiveInfo ? value : truncateMiddle(value)}</span>
                    <Icon
                      name={showSensitiveInfo ? 'eye slash' : 'eye'}
                      link
                      onClick={() => setShowSensitiveInfo(!showSensitiveInfo)}
                      style={{ cursor: 'pointer' }}
                    />
                    <Icon
                      name="copy"
                      link
                      aria-label={`Copy ${title}`}
                      onClick={() => copyWithNotice(value, title)}
                      style={{ cursor: 'pointer' }}
                    />
                  </div>
                </div>
              ))}
            </div>
            {vaultError && (
              <Message negative size="small" onDismiss={() => setVaultError(null)}>
                <p>{vaultError}</p>
              </Message>
            )}
            <Button.Group vertical fluid style={{ marginTop: '1em' }}>
              <Button
                icon='check circle'
                content={selectedIdentity.isCurrent ? 'Current account' : 'Use this account'}
                onClick={() => handleMakeCurrent(selectedIdentity)}
                size='small'
                color={selectedIdentity.isCurrent ? 'green' : 'blue'}
                disabled={selectedIdentity.isCurrent}
              />
              <Button
                color='black'
                icon='arrow left'
                content='Back'
                onClick={handleBackFromDetail}
                size='small'
              />
            </Button.Group>
          </div>
        </Segment>
      </div>
    );
  };

  const openWalletPage = (view: WalletSubView = null) => {
    setWalletView(view);
    setFaucetMsg(null);
    if (view === 'history') void refreshWalletTxs();
    void refreshWalletBalance();
    setState('wallet');
  };

  /** Dark panels on the #1b1c1d shell — pairs with Semantic `inverted` + grey/blue buttons. */
  const darkPanelStyle: React.CSSProperties = {
    background: '#2a2b2d',
    border: '1px solid rgba(255,255,255,0.12)',
    color: 'rgba(255,255,255,0.92)'
  };

  /** Labelled tabs share a ~340px row in the 400px popup; Semantic's padding and `flex: 1 0 auto` overflow it. */
  const walletTabButtonStyle: React.CSSProperties = {
    flex: '1 1 0',
    minWidth: 0,
    paddingLeft: '0.4em',
    paddingRight: '0.4em',
    whiteSpace: 'nowrap'
  };

  const faucetNetwork = btcStatus?.available && btcStatus.network && FAUCET_NETWORKS.has(btcStatus.network.toLowerCase())
    ? btcStatus.network.toLowerCase()
    : null;

  /** Identity card stays a light Semantic Segment; icons must be dark, not inverted-white. */
  const cardActionBtnStyle: React.CSSProperties = {
    background: 'transparent',
    border: 'none',
    color: 'rgba(0, 0, 0, 0.58)',
    padding: '0.35em 0.45em',
    cursor: 'pointer',
    borderRadius: '4px'
  };

  const renderIdentityCardActionBar = () => {
    const peerOk = !!(nodeSigninResult && nodeSigninResult.ok);
    const actions: Array<{
      key: string;
      icon: string;
      tip: string;
      onClick: () => void;
      badge?: number;
      color?: string;
    }> = [
      {
        key: 'network',
        icon: 'sitemap',
        tip: peerOk ? 'Network (connected)' : 'Network',
        color: peerOk ? '#21ba45' : undefined,
        onClick: () => {
          void refreshArcNotifications();
          setState('peers');
        }
      },
      ...(faucetNetwork ? [{
        key: 'faucet',
        icon: 'tint',
        tip: `${faucetNetwork} faucet`,
        onClick: () => openWalletPage(null)
      }] : []),
      {
        key: 'history',
        icon: 'list',
        // Opens the wallet, so it also carries the federation items waiting for an answer.
        tip: federationsPending
          ? `Transaction history · ${federationsPending} federation item${federationsPending === 1 ? '' : 's'} to answer`
          : 'Transaction history',
        badge: federationsPending || undefined,
        onClick: () => openWalletPage('history')
      },
      // Last: the rightmost shortcut.
      {
        key: 'settings',
        icon: 'setting',
        tip: 'Settings',
        onClick: () => setState('settings')
      }
    ];
    return (
      <div
        role="toolbar"
        aria-label="Wallet and peer shortcuts"
        onClick={(e) => e.stopPropagation()}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.15em',
          marginTop: '0.65em',
          paddingTop: '0.55em',
          borderTop: '1px solid rgba(0, 0, 0, 0.12)'
        }}
      >
        {actions.map((a) => (
          <Popup
            key={a.key}
            inverted
            size="mini"
            position="top center"
            content={a.tip}
            trigger={(
              <button
                type="button"
                aria-label={a.tip}
                style={cardActionBtnStyle}
                onClick={(e) => {
                  e.stopPropagation();
                  a.onClick();
                }}
                onMouseEnter={(e) => {
                  (e.currentTarget as HTMLButtonElement).style.background = 'rgba(0, 0, 0, 0.06)';
                }}
                onMouseLeave={(e) => {
                  (e.currentTarget as HTMLButtonElement).style.background = 'transparent';
                }}
              >
                <span style={{ position: 'relative', display: 'inline-block' }}>
                  <Icon
                    name={a.icon as 'bitcoin'}
                    style={{ margin: 0, color: a.color || undefined }}
                  />
                  {a.badge ? (
                    <span style={{
                      position: 'absolute',
                      top: '-6px',
                      right: '-8px',
                      background: '#db2828',
                      color: '#fff',
                      borderRadius: '8px',
                      fontSize: '0.65em',
                      lineHeight: '1.2',
                      padding: '0 4px',
                      minWidth: '14px',
                      textAlign: 'center'
                    }}
                    >
                      {a.badge > 9 ? '9+' : a.badge}
                    </span>
                  ) : null}
                </span>
              </button>
            )}
          />
        ))}
      </div>
    );
  };

  const renderWalletPage = () => {
    const activeNode = settings.fabricNodes.find(n => n.isActive);
    const hubBase = activeNode ? activeNode.hubAddress.replace(/\/+$/, '') : null;
    const currentId = identities.find(id => id.isCurrent);
    const segwitXpub = currentId ? currentId.wallet.segwit.xpub : '';
    const faucetReceiveAddr = faucetNetwork && segwitXpub && accountNetwork(faucetNetwork) === currentId?.network
      ? deriveReceiveAddress(segwitXpub, faucetNetwork, receiveAddrIdx)
      : null;

    return (
      <div className="fade-in" style={{ width: '100%' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.75em' }}>
          <h3 style={{ margin: 0, color: 'white', fontSize: '1.05em' }}>
            <Icon name="bitcoin" style={{ color: '#f7931a', marginRight: '0.35em' }} />
            Wallet
          </h3>
          <Button
            size="mini"
            inverted
            color="grey"
            icon="refresh"
            loading={walletBalanceLoading}
            onClick={() => { void refreshWalletBalance(); void refreshWalletTxs(); }}
            title="Refresh balance and transactions"
          />
        </div>

        <Segment inverted style={darkPanelStyle}>
          {currentId ? (
            <p style={{ color: 'rgba(255,255,255,0.6)', fontSize: '0.8em', margin: '0 0 0.5em' }}>
              {currentId.name} · account #{currentId.account} on {currentId.network}
            </p>
          ) : null}
          {btcStatus && !btcStatus.available ? (
            <p style={{ color: 'rgba(255,255,255,0.65)', fontSize: '0.88em', margin: '0.25em 0' }}>
              Bitcoin service not available on the active Fabric node.
            </p>
          ) : walletNetworkMismatch ? (
            <p style={{ color: 'rgba(255,255,255,0.65)', fontSize: '0.88em', margin: '0.25em 0' }}>
              The active Fabric node runs {btcStatus?.network}, but this account is on {currentId?.network}.
              Switch networks for this account, or pick a node on {currentId?.network}.
            </p>
          ) : walletBalance ? (
            <div style={{ marginBottom: '0.5em' }}>
              <div style={{ fontSize: '1.4em', fontFamily: 'monospace', fontWeight: 'bold', color: '#fff' }}>
                {formatSats(walletBalance.balanceSats)}
              </div>
              <div style={{ fontSize: '0.82em', color: 'rgba(255,255,255,0.65)', marginTop: '0.15em' }}>
                {walletBalance.confirmedSats !== walletBalance.balanceSats ? (
                  <span>confirmed {formatSats(walletBalance.confirmedSats)} · unconfirmed {formatSats(walletBalance.unconfirmedSats)}</span>
                ) : null}
                {walletBalance.network ? <span>{walletBalance.confirmedSats !== walletBalance.balanceSats ? ' · ' : ''}{walletBalance.network}</span> : null}
                {walletBalance.height != null ? <span> · block {walletBalance.height}</span> : null}
              </div>
            </div>
          ) : (
            <p style={{ color: 'rgba(255,255,255,0.55)', fontSize: '0.88em', margin: '0.25em 0' }}>
              Connect to a Fabric node to see your balance.
            </p>
          )}
          <Button.Group size="small" fluid widths={3} style={{ marginTop: '0.5em' }}>
            <Button primary style={walletTabButtonStyle} onClick={() => setState('send')}>
              <Icon name="send" /> Send
            </Button>
            <Button color="green" style={walletTabButtonStyle} onClick={() => setState('receive')}>
              <Icon name="qrcode" /> Receive
            </Button>
            <Button
              inverted
              color={walletView === 'history' ? 'blue' : 'grey'}
              style={walletTabButtonStyle}
              onClick={() => {
                if (walletView === 'history') {
                  setWalletView(null);
                } else {
                  setWalletView('history');
                  void refreshWalletTxs();
                }
              }}
            >
              <Icon name="list" /> History
            </Button>
          </Button.Group>

          {walletView === 'history' && (
            <div style={{ marginTop: '0.75em' }}>
              {walletTxsLoading ? (
                <div style={{ textAlign: 'center', padding: '1em' }}>
                  <Loader active inline="centered" size="small" />
                </div>
              ) : walletTxs.length === 0 ? (
                <p style={{ color: 'rgba(255,255,255,0.45)', fontSize: '0.85em' }}>No transactions yet.</p>
              ) : (
                <List divided inverted size="small" style={{ maxHeight: '14em', overflowY: 'auto' }}>
                  {walletTxs.map((tx, idx) => (
                    <List.Item key={`${tx.txid}-${idx}`}>
                      <List.Content>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span style={{ color: tx.amount >= 0 ? '#21ba45' : '#db2828', fontFamily: 'monospace', fontWeight: 'bold' }}>
                            {tx.amount >= 0 ? '+' : ''}{formatSats(Math.round(tx.amount * 1e8))}
                          </span>
                          <span style={{ fontSize: '0.78em', color: 'rgba(255,255,255,0.45)', display: 'flex', alignItems: 'center', gap: '0.4em' }}>
                            {tx.confirmations > 0 ? `${tx.confirmations} conf` : 'unconfirmed'}
                            {tx.confirmations > 0 && lightClientNetworksFor(btcStatus?.network).length ? (() => {
                              const check = spvChecks[tx.txid];
                              if (check && check.state !== 'checking') {
                                return (
                                  <Icon
                                    name={check.state === 'ok' ? 'check circle' : 'warning circle'}
                                    color={check.state === 'ok' ? 'green' : 'red'}
                                    title={check.text}
                                    aria-label={check.text}
                                    style={{ margin: 0 }}
                                  />
                                );
                              }
                              return (
                                <Button
                                  size="mini"
                                  basic
                                  inverted
                                  compact
                                  loading={check?.state === 'checking'}
                                  content="Verify"
                                  title="Check this transaction's Merkle proof and block work with the light client servers"
                                  aria-label={`Verify ${tx.txid} with a light client`}
                                  onClick={() => {
                                    setSpvChecks((c) => ({ ...c, [tx.txid]: { state: 'checking', text: '' } }));
                                    void verifyWithLightClients(settings.lightClientNodes, btcStatus?.network, tx.txid).then((r) => {
                                      setSpvChecks((c) => ({
                                        ...c,
                                        [tx.txid]: r.ok
                                          ? { state: 'ok', text: `In block ${r.height}: proof and block work checked (${r.server})` }
                                          : { state: 'failed', text: `Not verified: ${r.error}` }
                                      }));
                                    });
                                  }}
                                />
                              );
                            })() : null}
                          </span>
                        </div>
                        <div style={{ fontSize: '0.75em', color: 'rgba(255,255,255,0.4)', marginTop: '0.15em' }}>
                          <code>{tx.txid.slice(0, 12)}…{tx.txid.slice(-8)}</code>
                          {tx.time ? <span> · {new Date(tx.time * 1000).toLocaleString()}</span> : null}
                        </div>
                      </List.Content>
                    </List.Item>
                  ))}
                </List>
              )}
            </div>
          )}

        </Segment>

        {faucetNetwork ? (
          <Segment inverted style={{ ...darkPanelStyle, marginTop: '1em' }}>
            <h4 style={{ margin: '0 0 0.5em', color: 'white', fontSize: '0.95em' }}>
              <Icon name="tint" style={{ marginRight: '0.35em' }} />
              Faucet <span style={{ color: 'rgba(255,255,255,0.55)', fontWeight: 'normal' }}>· {faucetNetwork}</span>
            </h4>
            <p style={{ color: 'rgba(255,255,255,0.65)', fontSize: '0.82em', marginBottom: '0.5em' }}>
              Request {faucetNetwork} coins from the Hub wallet on your active Fabric authority (
              <code style={{ wordBreak: 'break-all' }}>{hubBase || '—'}</code>
              ). Same contract as Fabric Hub:{' '}
              <code style={{ fontSize: '0.78em' }}>POST /services/bitcoin/faucet</code>.
            </p>
            <p style={{ fontSize: '0.78em', color: 'rgba(255,255,255,0.45)', margin: '0 0 0.5em' }}>
              Public operator faucet (same playnet style):{' '}
              <a href="https://hub.faucet.pub/" target="_blank" rel="noopener noreferrer">hub.faucet.pub</a>
              {' · '}
              <a href="https://hub.fabric.pub/services/bitcoin/faucet" target="_blank" rel="noopener noreferrer">hub.fabric.pub</a>
            </p>
            <Form inverted>
              <Form.Field>
                <label style={{ color: 'rgba(255,255,255,0.7)', fontSize: '0.85em' }}>Address</label>
                <Input
                  placeholder={faucetNetwork === 'signet' ? 'tb1…' : 'bcrt1…'}
                  value={faucetAddr}
                  onChange={e => setFaucetAddr(e.target.value)}
                  fluid
                  size="small"
                />
              </Form.Field>
              <Form.Field>
                <label style={{ color: 'rgba(255,255,255,0.7)', fontSize: '0.85em' }}>Amount (sats, max 1,000,000)</label>
                <Input
                  type="number"
                  min={1}
                  max={1_000_000}
                  value={faucetAmountSats}
                  onChange={e => setFaucetAmountSats(e.target.value)}
                  fluid
                  size="small"
                />
              </Form.Field>
              <Button.Group size="small" fluid>
                <Button
                  inverted
                  color="grey"
                  type="button"
                  disabled={!faucetReceiveAddr}
                  onClick={() => {
                    if (faucetReceiveAddr) setFaucetAddr(faucetReceiveAddr);
                  }}
                >
                  Use receive address
                </Button>
                <Button
                  primary
                  type="button"
                  loading={faucetLoading}
                  disabled={!hubBase || !faucetAddr.trim()}
                  onClick={() => { void handleFaucetRequest(); }}
                >
                  Request coins
                </Button>
              </Button.Group>
            </Form>
            {faucetMsg ? (
              <Message
                style={{ marginTop: '0.75em' }}
                positive={faucetMsg.type === 'ok'}
                negative={faucetMsg.type === 'err'}
                size="small"
                onDismiss={() => setFaucetMsg(null)}
              >
                <Message.Header>{faucetMsg.type === 'ok' ? 'Faucet' : 'Faucet failed'}</Message.Header>
                <p style={{ margin: '0.35em 0 0', wordBreak: 'break-word' }}>{faucetMsg.text}</p>
                {faucetMsg.txid ? (
                  <p style={{ margin: '0.35em 0 0', fontFamily: 'monospace', fontSize: '0.82em' }}>
                    txid: {faucetMsg.txid}
                  </p>
                ) : null}
              </Message>
            ) : null}
          </Segment>
        ) : null}

        <FederationsPanel
          hubBase={hubBase}
          privateKeyHex={cosignerHex}
          onPendingChange={setFederationsPending}
        />

        <Button.Group vertical fluid style={{ marginTop: '1em' }}>
          <Button
            inverted
            color="grey"
            content='Back'
            onClick={() => { setWalletView(null); setState('logged_in'); }}
          />
        </Button.Group>
      </div>
    );
  };

  /** Send and Receive: their own screens, signed and derived in Passport. */
  const renderPaymentPage = (which: 'send' | 'receive') => {
    const account = identities.find(id => id.isCurrent) || null;
    const nodeProblem = walletNetworkMismatch && account
      ? `The active Fabric node runs ${hubNetwork}, but this account is on ${account.network}.`
      : (btcStatus && !btcStatus.available ? 'The active Fabric node has no Bitcoin service.' : null);
    const common = {
      account,
      hubBase: getActiveFabricBase(),
      nodeProblem,
      httpOpts: { xpubQueryToken: settings.xpubQueryToken },
      onCopy: copyWithNotice,
      onBack: () => { setClipboardNotice(null); setState('logged_in'); }
    };
    return (
      <>
        {clipboardNotice && (
          <Message size="tiny" positive onDismiss={() => setClipboardNotice(null)}>
            {clipboardNotice}
          </Message>
        )}
        {which === 'send' ? (
          <BitcoinSendPage
            {...common}
            master={masterXprv}
            onSent={() => { void refreshWalletBalance(); void refreshWalletTxs(); }}
          />
        ) : (
          <BitcoinReceivePage {...common} unlocked={!!masterXprv} onIndexChange={setReceiveAddrIdx} />
        )}
      </>
    );
  };

  const renderPeersPage = () => {
    const otherArc = arcNotifications;

    return (
      <div className="fade-in" style={{ width: '100%' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.75em' }}>
          <h3 style={{ margin: 0, color: 'white', fontSize: '1.05em' }}>
            <Icon name="sitemap" style={{ marginRight: '0.35em' }} />
            Peers
          </h3>
          <Button
            size="mini"
            inverted
            color="grey"
            loading={arcNotificationsBusy}
            disabled={arcNotificationsBusy}
            onClick={() => { void refreshArcNotifications(); setPeersReload((n) => n + 1); }}
          >
            Refresh
          </Button>
        </div>

        <Segment inverted style={darkPanelStyle}>
          <h4 style={{ margin: '0 0 0.5em', color: 'white', fontSize: '0.95em' }}>
            <Icon name="plug" style={{ marginRight: '0.35em' }} />
            Fabric node
          </h4>
          {nodeSigninResult && nodeSigninResult.ok ? (
            <Message positive size="small" style={{ marginBottom: '0.65em' }} onDismiss={() => setNodeSigninResult(null)}>
              <p style={{ margin: 0 }}>
                Connected.
                {nodeSigninResult.fabricPeerId ? (
                  <span> Peer: <code style={{ fontSize: '0.85em' }}>{nodeSigninResult.fabricPeerId.slice(0, 14)}…</code></span>
                ) : null}
                {nodeSigninResult.clock != null ? ` · clock ${nodeSigninResult.clock}` : ''}
              </p>
            </Message>
          ) : null}
          {nodeSigninResult && !nodeSigninResult.ok ? (
            <Message negative size="small" style={{ marginBottom: '0.65em' }} onDismiss={() => setNodeSigninResult(null)}>
              <p style={{ margin: 0 }}>{nodeSigninResult.error || 'Connection failed'}</p>
            </Message>
          ) : null}
          <Button
            fluid
            primary
            size="small"
            loading={nodeSigninBusy}
            disabled={nodeSigninBusy}
            onClick={() => setConfirmRegister(true)}
          >
            <Icon name="sign-in" />
            Connect &amp; register
          </Button>
          <p style={{ fontSize: '0.8em', color: 'rgba(255,255,255,0.55)', marginTop: '0.5em', marginBottom: 0 }}>
            Registers this account&rsquo;s identity key with your Fabric Relay ({activeHubBase || 'none set'}), so it can
            send you group invitations, proposals, and chat. Choose the relay under Settings → Fabric.
          </p>
        </Segment>

        <Segment inverted style={{ marginTop: '1em', ...darkPanelStyle }}>
          <h4 style={{ margin: '0 0 0.5em', color: 'white', fontSize: '0.95em' }}>
            <Icon name="linkify" style={{ marginRight: '0.35em' }} />
            Linked peers
          </h4>
          <PeersPanel
            master={masterXprv}
            relay={activeHubBase}
            reload={peersReload}
            onCopy={copyWithNotice}
            onForgotten={(entry, title) => {
              const master = masterXprv;
              if (!master) return;
              void updateStatechain((chain) => unlinkPeer(chain, master, entry.id, title))
                .catch((err: unknown) => swallowNonFatal('passport-contract-unlink-peer', err));
            }}
          />
        </Segment>

        <Modal open={confirmRegister} size="tiny" aria-label="Register with relay" onClose={() => setConfirmRegister(false)}>
          <Modal.Header>Register with {(() => { try { return activeHubBase ? new URL(activeHubBase).host : 'your relay'; } catch { return 'your relay'; } })()}?</Modal.Header>
          <Modal.Content>
            <p>
              Passport will send this account&rsquo;s <strong>main identity key</strong>
              {vaultCurrent ? ` (${vaultCurrent.label || `Account ${vaultCurrent.account}`}, ${vaultCurrent.network})` : ''} to the
              relay so it can deliver invitations and chat to you.
            </p>
            <p>
              The relay can then tell that every site or peer you show this key to is you, and it sees your IP
              address. The registration is listed under Linked peers.
            </p>
          </Modal.Content>
          <Modal.Actions>
            <Button onClick={() => setConfirmRegister(false)} content="Cancel" />
            <Button
              primary
              onClick={() => { setConfirmRegister(false); void handleNodeSignin(); }}
              content="Register"
            />
          </Modal.Actions>
        </Modal>

        {federationsPending > 0 ? (
          <Message info size="small" style={{ marginTop: '1em' }}>
            <p style={{ margin: 0 }}>
              {federationsPending} federation invitation{federationsPending === 1 ? '' : 's'} or payment{federationsPending === 1 ? '' : 's'} waiting —{' '}
              <a
                href="#wallet"
                style={{ cursor: 'pointer' }}
                onClick={(e) => {
                  e.preventDefault();
                  openWalletPage(null);
                }}
              >
                open Wallet
              </a>
              {' '}to review.
            </p>
          </Message>
        ) : null}

        <Segment inverted style={{ marginTop: '1em', ...darkPanelStyle }}>
          <h4 style={{ margin: '0 0 0.5em', color: 'white', fontSize: '0.95em' }}>
            <Icon name='sitemap' style={{ marginRight: '0.35em' }} />
            Application contracts
          </h4>
          <p style={{ fontSize: '0.78em', color: 'rgba(255,255,255,0.5)', marginTop: 0 }}>
            ARC traffic from the mesh (group invitations, proposals, missions, chat-related notices). Federations live on the Wallet page.
          </p>
          {otherArc.length === 0 ? (
            <p style={{ fontSize: '0.8em', color: 'rgba(255,255,255,0.4)', marginBottom: 0 }}>
              No contract notifications yet.
            </p>
          ) : (
            <List divided inverted relaxed size='small' style={{ marginTop: '0.35em' }}>
              {otherArc.map((row) => (
                <List.Item key={row.key}>
                  <List.Content>
                    <List.Header style={{ color: 'rgba(255,255,255,0.9)', fontSize: '0.85em' }}>
                      {row.label}
                      {row.receivedAt ? (
                        <span style={{ fontWeight: 400, color: 'rgba(255,255,255,0.45)', marginLeft: '0.5em', fontSize: '0.85em' }}>
                          {timeAgo(new Date(row.receivedAt).toISOString())}
                        </span>
                      ) : null}
                    </List.Header>
                    <List.Description style={{ color: 'rgba(255,255,255,0.55)', fontSize: '0.78em', wordBreak: 'break-word' }}>
                      {row.summary}
                    </List.Description>
                    {row.fromMesh ? (
                      <List.Description style={{ color: 'rgba(255,255,255,0.45)', fontSize: '0.72em', marginTop: '0.2em' }}>
                        {shortAuthor(row.author)
                          ? <span title={String(row.author)}>Signed by <code>{shortAuthor(row.author)}</code></span>
                          : 'Not signed: anyone on this Hub could have sent it.'}
                      </List.Description>
                    ) : null}
                  </List.Content>
                </List.Item>
              ))}
            </List>
          )}
        </Segment>

        <Button.Group vertical fluid style={{ marginTop: '1em' }}>
          <Button
            inverted
            color="grey"
            content='Back'
            onClick={() => setState('logged_in')}
          />
        </Button.Group>
      </div>
    );
  };

  /** Home → Peers: every peer by public key, with the sites each one answered for. */
  const renderPeerBrowserPage = () => (
    <div className="fade-in" style={{ width: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.75em' }}>
        <h3 style={{ margin: 0, color: 'white', fontSize: '1.05em' }}>
          <Icon name="sitemap" style={{ marginRight: '0.35em' }} />
          Peers
        </h3>
        <Button size="mini" inverted color="grey" onClick={() => setPeersReload((n) => n + 1)}>
          Refresh
        </Button>
      </div>

      {renderPeerBrowserBody()}

      <Button.Group vertical fluid style={{ marginTop: '1em' }}>
        <Button inverted color="grey" content='Back' onClick={() => setState('logged_in')} />
      </Button.Group>
    </div>
  );

  /** Peers & sites, one row per public key: the Peers page, and Settings → Peers & sites. */
  const renderPeerBrowserBody = () => (
    <Segment inverted style={darkPanelStyle}>
      <PeersPanel
        master={masterXprv}
        relay={activeHubBase}
        reload={peersReload}
        identities={identities.map((i) => ({ account: i.account, network: i.network, name: i.name, isCurrent: i.isCurrent }))}
        onCopy={copyWithNotice}
        onForgotten={(entry, title) => {
          const master = masterXprv;
          if (!master) return;
          void updateStatechain((chain) => unlinkPeer(chain, master, entry.id, title))
            .catch((err: unknown) => swallowNonFatal('passport-contract-unlink-peer', err));
        }}
      />
    </Segment>
  );

  const renderUnlockScreen = () => {
    if (!showUnlockModal || typeof document === 'undefined') return null;

    const timeoutCopy = showAutoLockBanner
      ? `Session timed out${
        settings.autoLockTimer > 0
          ? ` after ${settings.autoLockTimer} minute${settings.autoLockTimer === 1 ? '' : 's'} without activity`
          : ''
      }. Passport locked and cleared its keys from memory.`
      : null;

    return createPortal(
      <div
        id="passport-unlock-screen"
        role="dialog"
        aria-modal="true"
        aria-labelledby="passport-unlock-title"
      >
        <style>{`
          /*
           * The lock screen replaces the app rather than covering it, so the
           * popup takes the lock screen's own height (a fixed overlay adds
           * none and was squeezed into the height of the screen below).
           */
          html.passport-locked #fabric-root {
            display: none !important;
          }
          #passport-unlock-screen {
            position: relative;
            min-height: 100vh;
            z-index: 20000;
            box-sizing: border-box;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 1.5rem;
            background: #1b1c1d;
            color: #fff;
            overflow: auto;
          }
          @media (max-width: 519px) {
            /* In the popup, the lock screen is as tall as its panel. */
            #passport-unlock-screen {
              min-height: 0;
            }
          }
          #passport-unlock-screen .passport-unlock-panel {
            width: 100%;
            max-width: 22rem;
          }
          #passport-unlock-screen .passport-unlock-forgot {
            display: block;
            width: 100%;
            margin-top: 1.25em;
            padding: 0;
            border: 0;
            background: none;
            color: rgba(255, 255, 255, 0.72);
            text-decoration: underline;
            cursor: pointer;
            font: inherit;
            text-align: center;
          }
          #passport-unlock-screen .passport-unlock-forgot:disabled {
            cursor: default;
            opacity: 0.5;
          }
        `}</style>
        <div className="passport-unlock-panel">
          {showLogoutConfirm ? (
            <>
              <h2 id="passport-unlock-title" style={{ textAlign: 'center', marginTop: 0 }}>
                Log out?
              </h2>
              <Message warning>
                <Message.Header>Important</Message.Header>
                <p>Logging out removes your Passport and every account from this device.</p>
                <p><strong>You will need your seed phrase (and passphrase, if you set one) to restore your accounts.</strong></p>
                <p>If you have not securely backed them up, you may permanently lose access to your funds.</p>
              </Message>
              <p>Are you sure you want to log out?</p>
              <Button.Group vertical fluid>
                <Button
                  negative
                  content="Log out"
                  onClick={() => void handleLogout()}
                  loading={isLoggingOut}
                  disabled={isLoggingOut}
                />
                <Button
                  type="button"
                  content="Cancel"
                  disabled={isLoggingOut}
                  onClick={handleCancelLogout}
                />
              </Button.Group>
            </>
          ) : (
            <>
              <div style={{ textAlign: 'center', marginBottom: '0.35em' }}>
                <Icon name="lock" size="huge" style={{ color: '#fff', margin: 0 }} />
              </div>
              <h2 id="passport-unlock-title" style={{ textAlign: 'center', margin: '0 0 0.75em', fontSize: '1.45em' }}>
                Unlock your wallet
              </h2>
              {timeoutCopy && (
                <Message warning size="small">
                  <p style={{ margin: 0 }}>{timeoutCopy}</p>
                </Message>
              )}
              <p style={{ textAlign: 'center', color: 'rgba(255,255,255,0.88)', marginTop: timeoutCopy ? '0.75em' : 0 }}>
                Passport is locked. Enter your lock password to sign in to sites, sign messages, or open new accounts.
              </p>
              <Form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleUnlockSigning();
                }}
              >
                <Form.Field>
                  <label htmlFor="passport-lock-password" style={{ color: 'rgba(255,255,255,0.92)' }}>
                    Lock password
                  </label>
                  <Input
                    id="passport-lock-password"
                    fluid
                    type="password"
                    placeholder="Lock password"
                    value={signUnlockPassword}
                    onChange={(e) => {
                      setSignUnlockPassword(e.target.value);
                      setSignUnlockError(null);
                    }}
                    autoComplete="current-password"
                    autoFocus
                    disabled={isUnlocking}
                  />
                </Form.Field>
                {signUnlockError && (
                  <Message negative size="small">
                    <p>{signUnlockError}</p>
                  </Message>
                )}
                <Button
                  type="submit"
                  fluid
                  primary
                  content={isUnlocking ? 'Unlocking…' : 'Unlock'}
                  loading={isUnlocking}
                  disabled={isUnlocking || !signUnlockPassword}
                />
              </Form>
              <button
                type="button"
                className="passport-unlock-forgot"
                disabled={isUnlocking}
                onClick={() => openEraseConfirm('logout')}
              >
                Forgot your lock password?
              </button>
            </>
          )}
        </div>
      </div>,
      document.body
    );
  };

  const renderLoggedInState = () => {
    const current = identities.find(id => id.isCurrent);
    const balanceLabel = walletBalance
      ? formatSats(walletBalance.balanceSats)
      : `${(current && balances[pairKey(current)]) || '0.00'} BTC`;

    return (
    <div className="fade-in" style={{ width: '100%' }}>
      {current && (
        <Segment
          aria-label="Current account"
          style={{
            cursor: 'pointer',
            position: 'relative'
          }}
          onClick={() => {
            setStartEditingOnDetail(false);
            handleIdentityClick(current);
          }}
        >
          <div style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between'
          }}>
            <div style={{ flex: 1 }}>
              <h4 style={{
                fontSize: '1.1em',
                marginBottom: '0.5em',
                display: 'flex',
                alignItems: 'center',
                gap: '0.5em'
              }}>
                {truncateMiddle(current.name || `Account ${current.account}`)}
                <Icon
                  name='pencil'
                  style={{
                    opacity: 0,
                    transition: 'opacity 0.2s',
                    cursor: 'pointer'
                  }}
                  className="edit-icon"
                  onClick={(e: React.MouseEvent) => {
                    e.stopPropagation();
                    setStartEditingOnDetail(true);
                    setSelectedKey(pairKey(current));
                    setState('identity_detail');
                  }}
                />
              </h4>
            </div>
            <span style={{ fontSize: '0.8em', opacity: 0.7 }}>
              #{current.account} · {current.network}
            </span>
          </div>
          <div style={{
            display: 'flex',
            alignItems: 'center',
            gap: '0.5em',
            fontFamily: 'monospace',
            fontSize: '1.2em',
            fontWeight: 'bold',
            marginBottom: '0.5em'
          }}>
            <span>{balanceLabel}</span>
          </div>
          <p style={{ wordBreak: 'break-all', fontFamily: 'monospace', fontSize: '0.8em', marginBottom: 0 }}>
            {truncateMiddle(current.id || '')}
          </p>
          {renderIdentityCardActionBar()}
        </Segment>
      )}

      <style>{`
        .ui.segment:hover .edit-icon {
          opacity: 0.5 !important;
        }
        .ui.segment .edit-icon:hover {
          opacity: 1 !important;
        }
      `}</style>

      {vaultError && (
        <Message negative size="small" onDismiss={() => setVaultError(null)}>
          <p>{vaultError}</p>
        </Message>
      )}

      <Button
        fluid
        icon='sitemap'
        style={{ marginTop: '1em' }}
        content='Peers'
        aria-label='Peers'
        onClick={() => {
          setPeersReload((n) => n + 1);
          setState('peer_browser');
        }}
      />
      <Button.Group widths={2} fluid style={{ marginTop: '0.5em' }}>
        <Button
          primary
          icon='send'
          content='Send'
          onClick={() => setState('send')}
        />
        <Button
          color='green'
          icon='qrcode'
          content='Receive'
          onClick={() => setState('receive')}
        />
      </Button.Group>
    </div>
    );
  };

  const renderAddIdentityState = () => (
    <div className="fade-in" style={{ width: '100%' }}>
      <Message info>
        <Message.Header>Add Account</Message.Header>
        <Message.Content>
          <p style={{ color: 'white' }}>
            Open another account from your seed. Each account number and network has its own Fabric identity, wallet, and escrow key; picking a different network for the same number gives different keys.
          </p>
          <Form
            onSubmit={(e) => {
              e.preventDefault();
              handleAddAccount();
            }}
            style={{ marginTop: '1em' }}
          >
            <Form.Field>
              <label>Account number</label>
              <Input
                type="number"
                min={0}
                value={accountForm.account}
                onChange={(e) => setAccountForm(f => ({ ...f, account: e.target.value }))}
              />
            </Form.Field>
            <Form.Field>
              <label>Network</label>
              <select
                value={accountForm.network}
                onChange={(e) => setAccountForm(f => ({ ...f, network: e.target.value }))}
              >
                {ACCOUNT_NETWORKS.map(network => (
                  <option key={network} value={network}>{network}</option>
                ))}
              </select>
            </Form.Field>
            <Form.Field>
              <label>Name (optional)</label>
              <Input
                value={accountForm.label}
                maxLength={64}
                placeholder={`Account ${accountIndex(accountForm.account) >= 0 ? accountIndex(accountForm.account) : ''}`}
                onChange={(e) => setAccountForm(f => ({ ...f, label: e.target.value }))}
              />
            </Form.Field>
            {vaultError && (
              <Message negative size="small">
                <p>{vaultError}</p>
              </Message>
            )}
            <Button.Group vertical fluid style={{ marginTop: '1em' }}>
              <Button type="submit" color='green' content='Open Account' />
              <Button
                type="button"
                color='black'
                content='Back to Dashboard'
                onClick={() => {
                  setVaultError(null);
                  setState('logged_in');
                }}
              />
            </Button.Group>
          </Form>
        </Message.Content>
      </Message>
    </div>
  );

  const renderDebugInfo = () => {
    if (process.env.NODE_ENV !== 'development') return null;

    const browserStorage = {
      current: vault ? vault.current : null,
      locked,
      accounts: publicIdentities(vault),
      settings: settings
    };

    return (
      <Message size="small" className="fade-in" style={{ marginBottom: '1em' }}>
        <Message.Header>
          Debug Info
          <Button
            size="mini"
            floated="right"
            icon={showDebug ? 'eye slash' : 'eye'}
            onClick={() => setShowDebug(!showDebug)}
            style={{ marginLeft: '1em' }}
          />
        </Message.Header>
        {showDebug && (
          <Message.Content>
            <p>Browser Storage:</p>
            <pre style={{
              fontSize: '0.8em',
              wordBreak: 'break-all',
              whiteSpace: 'pre-wrap',
              fontFamily: 'monospace',
              color: '#666'
            }}>
              {JSON.stringify(browserStorage, null, 2)}
            </pre>
          </Message.Content>
        )}
      </Message>
    );
  };

  const renderConfirmationState = () => (
    <Message className="fade-in">
      <Message.Header>Confirm and Lock</Message.Header>
      <Message.Content>
        <p>Type your seed phrase and passphrase to confirm you saved them, then choose the lock password Passport asks for on this device.</p>
        <Message info>
          <Message.Header>Two passwords</Message.Header>
          <p>The <strong>passphrase</strong> goes with your seed phrase and recreates your accounts anywhere. Leave it blank if you did not set one.</p>
          <p>The <strong>lock password</strong> only unlocks Passport on this device. Forgetting it means restoring from the seed phrase.</p>
        </Message>
        <Form onSubmit={(e) => { e.preventDefault(); void handleConfirmation(); }}>
          <Form.Field>
            <label>Seed phrase:</label>
            <Input
              type="text"
              placeholder="Seed phrase"
              value={confirmationSeed}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                setConfirmationSeed(e.target.value);
                setVaultError(null);
              }}
              error={passwordState === 'error'}
              disabled={passwordState === 'verifying'}
              autoComplete="off"
            />
          </Form.Field>
          <Form.Field>
            <label>Passphrase:</label>
            <Input
              autoComplete="new-password"
              type="password"
              placeholder="Leave blank if you did not set one"
              value={confirmationPassword}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                setConfirmationPassword(e.target.value);
                setVaultError(null);
              }}
              error={passwordState === 'error'}
              disabled={passwordState === 'verifying'}
            />
          </Form.Field>
          {renderLockPasswordFields()}
          <Button.Group vertical fluid style={{ marginTop: '1em' }}>
            <Button
              type="button"
              color='black'
              content='Go Back'
              onClick={handleGoBackWithConfirmationReset}
              disabled={passwordState === 'verifying'}
            />
            <Button
              type="submit"
              color='green'
              content='Create Passport'
              disabled={!confirmationSeed.trim() || !lockPassword || passwordState === 'verifying'}
              loading={passwordState === 'verifying'}
            />
          </Button.Group>
        </Form>
      </Message.Content>
    </Message>
  );

  const renderLoginSelection = () => (
    <Message className="fade-in">
      <Message.Header>Use an Existing Key</Message.Header>
      <Message.Content>
        <p>Bring in the seed behind your accounts:</p>
        <Button.Group vertical fluid style={{ marginTop: '1em' }}>
          <Button
            color='green'
            content='Seed Phrase'
            onClick={() => {
              clearImportFields();
              setState('seed_phrase_login');
            }}
          />
          <Button
            primary
            content='Master Extended Private Key (xprv)'
            onClick={() => {
              clearImportFields();
              setState('xprv_login');
            }}
          />
          <Button
            primary
            content='Passport Backup File'
            onClick={() => {
              const input = document.createElement('input');
              input.type = 'file';
              input.accept = '.json,application/json';
              input.onchange = (event) => { void handleRestoreWallet(event); };
              input.click();
            }}
          />
          <Button
            content='Go Back'
            onClick={handleGoBack}
          />
        </Button.Group>
        {vaultError && (
          <Message negative size="small">
            <p>{vaultError}</p>
          </Message>
        )}
      </Message.Content>
    </Message>
  );

  const renderSeedPhraseLogin = () => (
    <Message className="fade-in">
      <Message.Header>Import a Seed Phrase</Message.Header>
      <Message.Content>
        <p>Enter your seed phrase and its passphrase (if any), then choose the lock password for this device.</p>
        <Form onSubmit={(e) => { e.preventDefault(); void handleImport('seed'); }}>
          <Form.Field>
            <label>Seed Phrase</label>
            <Input
              type="text"
              placeholder="Enter your 12 or 24 word seed phrase"
              value={seedPhrase || ''}
              onChange={(e) => {
                const phrase = normalizeSeedPhrase(e.target.value);
                setSeedPhrase(phrase);
                const words = phrase.split(' ');
                const isValidLength = words.length === 12 || words.length === 24;
                const allWordsValid = words.every(word => wordlist.includes(word));
                setIsValidPhrase(isValidLength && allWordsValid);
                setVaultError(null);
              }}
              error={!isValidPhrase && seedPhrase !== null}
              style={{ fontFamily: 'monospace' }}
              autoComplete="off"
            />
            {!isValidPhrase && seedPhrase !== null && (
              <Message negative>
                <Message.Header>Invalid Seed Phrase</Message.Header>
                <p>Please ensure all words are from the BIP39 wordlist and the phrase contains exactly 12 or 24 words.</p>
              </Message>
            )}
          </Form.Field>
          <Form.Field>
            <label>Passphrase (optional)</label>
            <Input
              type="password"
              placeholder="Leave blank if you did not set one"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="off"
            />
          </Form.Field>
          {renderLockPasswordFields()}
          <Button.Group vertical fluid style={{ marginTop: '1em' }}>
            <Button
              type="submit"
              color='green'
              content='Import'
              disabled={!isValidPhrase || !seedPhrase || passwordState === 'verifying'}
              loading={passwordState === 'verifying'}
            />
            <Button
              type="button"
              color='black'
              content='Go Back'
              onClick={() => {
                clearImportFields();
                setState('login_selection');
              }}
            />
          </Button.Group>
        </Form>
      </Message.Content>
    </Message>
  );

  const renderSettings = () => (
    <SettingsView
      autoLockTimer={settings.autoLockTimer}
      onAutoLockTimer={(minutes) => handleSettingsChange('autoLockTimer', minutes)}
      unlocked={!!masterXprv}
      onLock={() => {
        performAutoLock();
        setShowAutoLockBanner(false);
      }}
      bitcoinNodes={settings.bitcoinNodes}
      onBitcoinNodes={(bitcoinNodes) => handleSettingsChange('bitcoinNodes', bitcoinNodes)}
      lightClientNodes={settings.lightClientNodes}
      onLightClientNodes={(lightClientNodes) => handleSettingsChange('lightClientNodes', lightClientNodes)}
      xpubQueryToken={settings.xpubQueryToken}
      onXpubQueryToken={(token) => handleSettingsChange('xpubQueryToken', token)}
      fabricNodes={settings.fabricNodes}
      onFabricNodes={(fabricNodes) => handleSettingsChange('fabricNodes', fabricNodes)}
      developerMode={settings.developerMode}
      onDeveloperMode={(on) => setSettings(prev => ({
        ...prev,
        developerMode: on,
        fabricNodes: normalizeRelayNodes(prev.fabricNodes, on)
      }))}
      shareAlias={settings.shareAlias}
      onShareAlias={(share) => handleSettingsChange('shareAlias', share)}
      alias={defaultAlias}
      pairingHubs={pairingHubs}
      signersDisabled={!signingIdentity?.privateKeyHex}
      canExport={!!vault}
      onExport={() => { void handleExportWallet(); }}
      onClearData={() => openEraseConfirm('erase_all')}
      onBack={() => setState('logged_in')}
      layout={isOptionsPage ? 'page' : 'popup'}
      onOpenInTab={isOptionsPage ? undefined : () => openSettingsTab()}
      accounts={isOptionsPage ? {
        rows: identities.map((i) => ({
          key: pairKey(i),
          name: i.name || `Account ${i.account}`,
          account: i.account,
          network: i.network,
          id: i.id || '',
          isCurrent: i.isCurrent
        })),
        hasPassport: !!vault,
        onRename: (key) => {
          const found = identities.find((i) => pairKey(i) === key);
          if (found) handleEditIdentity(found);
        },
        onDetails: (key) => {
          setSelectedKey(key);
          setState('identity_detail');
        },
        onAdd: () => {
          setVaultError(null);
          setAccountForm(f => ({ ...f, network: signingIdentity ? signingIdentity.network : f.network }));
          setShowAccountsPanel(false);
          setState('add_identity');
        }
      } : undefined}
      contracts={isOptionsPage ? (
        <ContractsPanel
          entries={contractEntries}
          messageCount={statechain ? listMessages(statechain).length : null}
          onOpenMessages={() => {
            setOpenMessageId(null);
            setOpenFrameId(null);
            setClipboardNotice(null);
            setState('messages');
          }}
          onOpenMessage={(id) => {
            setOpenMessageId(id);
            setOpenFrameId(null);
            setClipboardNotice(null);
            setState('messages');
          }}
          onCopy={(text) => { void navigator.clipboard.writeText(text).catch(() => undefined); }}
        />
      ) : undefined}
      peers={isOptionsPage && vault ? (
        <div style={{ background: '#1b1c1d', borderRadius: '0.3rem', padding: '0.75em' }}>
          {renderPeerBrowserBody()}
        </div>
      ) : undefined}
    />
  );

  const renderView = () => {
    switch (state) {
      case 'initial':
        // No Passport yet: the Settings tab still configures nodes; creating one happens in the popup.
        return isOptionsPage ? renderSettings() : renderInitialState();
      case 'warning':
        return renderIntroductionState();
      case 'generating':
        return renderGeneratingState();
      case 'complete':
        return renderCompleteState();
      case 'confirmation':
        return renderConfirmationState();
      case 'xprv_login':
        return renderXprvLoginState();
      case 'logged_in':
        // The Settings tab has no Home: Back lands on Settings.
        return isOptionsPage ? renderSettings() : renderLoggedInState();
      case 'wallet':
        return renderWalletPage();
      case 'peers':
        return renderPeersPage();
      case 'peer_browser':
        return renderPeerBrowserPage();
      case 'add_identity':
        return renderAddIdentityState();
      case 'derivation_password_warning':
        return renderDerivationPasswordWarningState();
      case 'derivation_password_entry':
        return renderDerivationPasswordEntry();
      case 'identity_detail':
        return renderIdentityDetail();
      case 'login_selection':
        return renderLoginSelection();
      case 'seed_phrase_login':
        return renderSeedPhraseLogin();
      case 'sign_message':
        return renderSignMessageState();
      case 'settings':
        return renderSettings();
      case 'messages':
        return renderMessagesState();
      case 'send':
      case 'receive':
        return renderPaymentPage(state);
      case 'verify_message':
        return renderVerifyMessageState();
      default:
        return null;
    }
  };

  const getActiveFabricBase = useCallback((): string | null => {
    const active = settings.fabricNodes.find(n => n.isActive);
    return active ? active.hubAddress.replace(/\/+$/, '') : null;
  }, [settings.fabricNodes]);

  const refreshWalletBalance = useCallback(async () => {
    const base = getActiveFabricBase();
    const cur = identities.find(id => id.isCurrent);
    if (!base || !cur) return;
    setWalletBalanceLoading(true);
    try {
      const status = await fetchBitcoinStatus(base);
      setBtcStatus(status);
      if (!status.available) {
        setWalletBalance(null);
        return;
      }
      // The account's keys belong to its network; a node on another chain would scan the wrong addresses.
      if (accountNetwork(status.network) !== cur.network) {
        setWalletBalance(null);
        return;
      }
      const bal = await fetchWalletBalance(base, cur.wallet.segwit.xpub, cur.network, {
        xpubQueryToken: settings.xpubQueryToken,
        standardXpub: cur.wallet.standard.xpub
      });
      setWalletBalance(bal);
      if (bal.balanceSats != null) {
        const key = pairKey(cur);
        setBalances(prev => ({ ...prev, [key]: formatBtc(bal.balanceSats) }));
      }
    } catch (err: unknown) {
      swallowNonFatal('identity-wallet-balance-refresh', err);
    } finally {
      setWalletBalanceLoading(false);
    }
  }, [getActiveFabricBase, identities, settings.xpubQueryToken]);

  const refreshWalletTxs = useCallback(async () => {
    const base = getActiveFabricBase();
    const cur = identities.find(id => id.isCurrent);
    if (!base || !cur || walletNetworkMismatch) {
      setWalletTxs([]);
      return;
    }
    setWalletTxsLoading(true);
    try {
      const txs = await fetchTransactionHistory(base, cur.wallet.segwit.xpub, cur.network, 25, {
        xpubQueryToken: settings.xpubQueryToken,
        standardXpub: cur.wallet.standard.xpub
      });
      setWalletTxs(txs);
    } catch (err: unknown) {
      swallowNonFatal('identity-wallet-tx-refresh', err);
      setWalletTxs([]);
    } finally {
      setWalletTxsLoading(false);
    }
  }, [getActiveFabricBase, identities, walletNetworkMismatch, settings.xpubQueryToken]);

  const handleFaucetRequest = useCallback(async () => {
    const base = getActiveFabricBase();
    if (!base) {
      setFaucetMsg({
        type: 'err',
        text: 'No Fabric Relay is set. Choose one in Settings → Fabric.'
      });
      return;
    }
    const address = faucetAddr.trim();
    if (!address) {
      setFaucetMsg({ type: 'err', text: 'Enter a receive address.' });
      return;
    }
    const raw = parseInt(faucetAmountSats, 10);
    const amountSats = Math.max(1, Math.min(1_000_000, Number.isFinite(raw) ? raw : 10_000));
    setFaucetLoading(true);
    setFaucetMsg(null);
    try {
      const r = await requestHubRegtestFaucet(base, { address, amountSats });
      if (!r.ok) {
        setFaucetMsg({ type: 'err', text: r.error });
      } else {
        setFaucetMsg({
          type: 'ok',
          text: `Hub accepted faucet send of ${r.faucet.amountSats.toLocaleString()} sats.`,
          txid: r.faucet.txid
        });
        void refreshWalletBalance();
      }
    } catch (err: unknown) {
      setFaucetMsg({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setFaucetLoading(false);
    }
  }, [getActiveFabricBase, faucetAddr, faucetAmountSats, refreshWalletBalance]);

  const faucetAutoAddrRef = useRef<string | null>(null);
  useEffect(() => {
    const cur = identities.find(id => id.isCurrent);
    const auto = masterXprv && faucetNetwork && cur && cur.wallet?.segwit?.xpub && accountNetwork(faucetNetwork) === cur.network
      ? deriveReceiveAddress(cur.wallet.segwit.xpub, cur.network, receiveAddrIdx)
      : null;
    const prevAuto = faucetAutoAddrRef.current;
    faucetAutoAddrRef.current = auto;
    if (!auto) {
      setFaucetAddr(prev => (prevAuto && prev === prevAuto ? '' : prev));
      return;
    }
    setFaucetAddr(prev => (!prev.trim() || prev === prevAuto ? auto : prev));
  }, [faucetNetwork, identities, receiveAddrIdx, masterXprv]);

  const refreshArcNotifications = useCallback(async () => {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
      setArcNotifications([]);
      return;
    }
    setArcNotificationsBusy(true);
    try {
      const res = await new Promise<{
        ok?: boolean;
        items?: Array<{
          key: string;
          messageType: string;
          label: string;
          arc: boolean;
          summary: string;
          receivedAt: number | null;
          payload?: Record<string, unknown> | null;
          nodeAddress?: string | null;
          fromMesh?: boolean;
          author?: string | null;
        }>;
      }>((resolve) => {
        chrome.runtime.sendMessage({ type: 'FABRIC_LIST_ARC_NOTIFICATIONS', limit: 20 }, (r) => {
          if (chrome.runtime.lastError) resolve({ ok: false, items: [] });
          else resolve(r || { ok: false, items: [] });
        });
      });
      const items = (res.items || []).filter((i) => i.arc === true);
      setArcNotifications(items.slice(0, 12));
    } catch (err: unknown) {
      swallowNonFatal('passport-arc-notifications', err);
      setArcNotifications([]);
    } finally {
      setArcNotificationsBusy(false);
    }
  }, []);

  useEffect(() => {
    if ((state === 'logged_in' || state === 'wallet' || state === 'peers' || state === 'identity_detail') && identities.some(id => id.isCurrent)) {
      if (state === 'logged_in' || state === 'wallet' || state === 'identity_detail') {
        refreshWalletBalance();
      }
      void refreshArcNotifications();
    }
  }, [state, refreshArcNotifications, vault?.current?.account, vault?.current?.network]);

  const currentIdentityId = identities.find(i => i.isCurrent)?.id ?? null;
  useEffect(() => {
    setWalletTxs([]);
  }, [currentIdentityId]);

  const handleNodeSignin = async () => {
    const activeNode = settings.fabricNodes.find(n => n.isActive);
    if (!activeNode) {
      setNodeSigninResult({ ok: false, error: 'No Fabric Relay is set. Choose one in Settings → Fabric.' });
      return;
    }
    setNodeSigninBusy(true);
    setNodeSigninResult(null);
    try {
      const base = activeNode.hubAddress.replace(/\/+$/, '');
      const res = await fetch(`${base}/services/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'GetNetworkStatus', params: [] })
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (body.error) throw new Error(body.error.message || 'RPC error');
      const r = body.result;
      const currentIdentity = identities.find(id => id.isCurrent);
      setNodeSigninResult({
        ok: true,
        fabricPeerId: r?.fabricPeerId || null,
        clock: r?.clock ?? null,
        nodeAddress: base,
        error: undefined
      });
      try {
        const trustedOrigin = new URL(`${base}/`).origin;
        if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
          void chrome.runtime.sendMessage({ type: 'FABRIC_TRUSTED_NODE_ORIGIN', origin: trustedOrigin });
        }
      } catch (err: unknown) {
        swallowNonFatal('identity-trusted-origin-message', err);
      }
      if (currentIdentity && currentIdentity.publicKeyHex && masterXprv && vaultCurrent) {
        const as = { account: vaultCurrent.account, network: vaultCurrent.network, identity: 'main' as const, pubkey: currentIdentity.publicKeyHex };
        await rememberRegistration(masterXprv, new URL(`${base}/`).origin, r?.fabricPeerId || null, as)
          .catch((err: unknown) => swallowNonFatal('node-registration-record', err));
        recordPeerLink({ key: r?.fabricPeerId || null, kind: 'relay', origin: new URL(`${base}/`).origin, ...as, label: new URL(`${base}/`).host });
      }
      if (currentIdentity && currentIdentity.publicKeyHex) {
        await fetch(`${base}/services/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: Date.now(),
            method: 'RegisterWebRTCPeer',
            params: [{ peerId: `passport-${currentIdentity.id.slice(0, 12)}`, metadata: { fabricPeerId: currentIdentity.publicKeyHex, source: 'passport' } }]
          })
        }).catch(() => {});
      }
    } catch (e) {
      setNodeSigninResult({ ok: false, error: e instanceof Error ? e.message : String(e) });
    } finally {
      setNodeSigninBusy(false);
    }
  };

  return (
    <div style={{
      width: '100%',
      minHeight: '100%'
    }}>
      <div style={{
        backgroundColor: '#1b1c1d',
        padding: '1em',
        boxSizing: 'border-box',
        minHeight: '100%'
      }}>
        {renderView()}
        {renderUnlockScreen()}
        <div style={{
          marginTop: '1em',
          paddingBottom: '1em',
          width: '100%'
        }}>
          {false && renderDebugInfo()}
        </div>
      </div>

      <Modal
        open={showLogoutConfirm && !showUnlockModal}
        onClose={handleCancelLogout}
        size='small'
      >
        <Modal.Header>
          {eraseConfirmMode === 'erase_all' ? 'Erase all extension data?' : 'Log out?'}
        </Modal.Header>
        <Modal.Content>
          <Message warning>
            <Message.Header>Important</Message.Header>
            {eraseConfirmMode === 'erase_all' ? (
              <>
                <p>This removes your Passport (the sealed master key and every account) and stored settings (including Bitcoin and Fabric nodes) from this device.</p>
                <p><strong>Export a backup first</strong> if you need to restore later, and keep your seed phrase.</p>
              </>
            ) : (
              <>
                <p>Logging out removes your Passport and every account from this device.</p>
                <p><strong>You will need your seed phrase (and passphrase, if you set one) to restore your accounts.</strong></p>
                <p>If you have not securely backed them up, you may permanently lose access to your funds.</p>
              </>
            )}
          </Message>
          <p>{eraseConfirmMode === 'erase_all' ? 'Erase everything on this device?' : 'Are you sure you want to log out?'}</p>
        </Modal.Content>
        <Modal.Actions>
          <Button onClick={handleCancelLogout}>
            Cancel
          </Button>
          <Button
            negative
            onClick={handleLogout}
            loading={isLoggingOut}
            disabled={isLoggingOut}
          >
            {eraseConfirmMode === 'erase_all' ? 'Erase everything' : 'Log out'}
          </Button>
        </Modal.Actions>
      </Modal>

      {editingIdentity && !showUnlockModal && !(
        // The detail page renames its own account inline.
        state === 'identity_detail' && selectedIdentity &&
        selectedIdentity.account === editingIdentity.account &&
        selectedIdentity.network === editingIdentity.network
      ) && (
        <Modal open={true} onClose={() => setEditingIdentity(null)}>
          <Modal.Header>Rename Account</Modal.Header>
          <Modal.Content>
            <Form>
              <Form.Field>
                <label>Account #{editingIdentity.account} on {editingIdentity.network}</label>
                <Input
                  value={newIdentityName}
                  maxLength={64}
                  onChange={(e) => setNewIdentityName(e.target.value)}
                  placeholder="Enter a name for this account"
                />
              </Form.Field>
            </Form>
          </Modal.Content>
          <Modal.Actions>
            <Button onClick={() => setEditingIdentity(null)}>Cancel</Button>
            <Button primary onClick={handleSaveIdentityName}>Save</Button>
          </Modal.Actions>
        </Modal>
      )}

      {/* Site, delegation, and payment approvals are answered in the popup only, never twice. */}
      {vaultCurrent && !showUnlockModal && !isOptionsPage ? (
        <SiteLoginPrompt
          masterXprv={masterXprv}
          current={{ account: vaultCurrent.account, network: vaultCurrent.network, label: vaultCurrent.label }}
          accounts={vaultAccounts(vault).map(v => ({ account: v.account, network: v.network, label: v.label }))}
          networks={ACCOUNT_NETWORKS}
          needsUnlock={locked}
          onUnlock={(lockPwd) => unlockPassport(lockPwd)}
          onLinked={recordPeerLink}
        />
      ) : null}
      {!showUnlockModal && !isOptionsPage ? <DelegationRequestPrompt hubBase={activeHubBase} cosignerHex={cosignerHex} /> : null}
      {!showUnlockModal && !isOptionsPage ? <PaymentRequestPrompt /> : null}
    </div>
  );
};

export default IdentityManager;
