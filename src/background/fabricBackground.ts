'use strict';

import {
  FABRIC_MESH_HUB_REGISTRATION_KEY,
  FABRIC_MESH_LOCAL_CONTRACT_KEY,
  FABRIC_STATE_STORAGE_KEY
} from '../constants/fabricExtension';
import { privateGet } from '../utils/privateStore';
import { handleFabricRuntimeMessage } from './fabricBackgroundRuntimeMessages';
import { forgetParticipant, registerDelegationBackground } from './delegation';
import { readFabricActivityMs } from '../utils/fabricActivityStorage';
import { forgetMaster, PASSPORT_MASTER_SESSION_KEY } from '../utils/passportVault';
import { deriveMeshKey, meshHandshakeAvailable, type MeshKeyMaterial } from '../fabric/meshKey';
import { dropSignInsOnLock, dropTabPending } from './fabricSiteLoginRuntime';
import { initIdentityOutband } from './identityOutband';
import { swallowNonFatal } from '../utils/nonFatal';
import { isOffscreenMeshSender } from '../utils/meshPortSender';
import { startFileStorage, tickFileStorage } from '../features/fileStorage';

declare const __FABRIC_ACTION_DEBUG_URL__: string;
const FABRIC_ACTION_DEBUG_URL =
  typeof __FABRIC_ACTION_DEBUG_URL__ === 'string' && __FABRIC_ACTION_DEBUG_URL__.length
    ? __FABRIC_ACTION_DEBUG_URL__
    : 'http://localhost:3003/api/endpoint';

type ExtendableEvent = Event & { waitUntil (p: Promise<unknown>): void };

interface ExtensionServiceWorkerGlobal {
  skipWaiting (): Promise<void>;
  addEventListener (type: string, listener: (ev: Event) => void): void;
  clients: { claim (): Promise<unknown> };
}

const OFFSCREEN_PATH = 'background/offscreen.html';
const ALARM_MESH_KEEPALIVE = 'fabric_mesh_keepalive';

let meshPort: chrome.runtime.Port | null = null;
const pendingMeshMessages: object[] = [];

function flushMeshQueue (): void {
  while (meshPort && pendingMeshMessages.length > 0) {
    const next = pendingMeshMessages.shift();
    if (next) meshPort.postMessage(next);
  }
}

function postToMesh (msg: object): void {
  if (meshPort) meshPort.postMessage(msg);
  else pendingMeshMessages.push(msg);
}

function extractActiveFabricHub (state: unknown): string | null {
  if (!state || typeof state !== 'object') return null;
  const s = state as Record<string, unknown>;
  const settings = s.settings as Record<string, unknown> | undefined;
  const nodes = settings?.fabricNodes as Array<{ isActive?: boolean; hubAddress?: string }> | undefined;
  if (!Array.isArray(nodes)) return null;
  const active = nodes.find((n) => n && n.isActive && typeof n.hubAddress === 'string');
  return active?.hubAddress ?? null;
}

function registrationHubAddress (reg: unknown): string | null {
  if (!reg || typeof reg !== 'object') return null;
  const h = (reg as Record<string, unknown>).hubAddress;
  return typeof h === 'string' && h.trim() ? h.trim() : null;
}

/**
 * Hub-registered mesh (via postMessage or popup) overrides the active Fabric node for signaling only.
 */
async function extractMeshHubAddress (): Promise<string | null> {
  try {
    const fromReg = registrationHubAddress(await privateGet(FABRIC_MESH_HUB_REGISTRATION_KEY));
    if (fromReg) return fromReg;
  } catch (err: unknown) {
    swallowNonFatal('mesh-hub-storage', err);
  }
  try {
    return extractActiveFabricHub(await privateGet(FABRIC_STATE_STORAGE_KEY));
  } catch (err: unknown) {
    swallowNonFatal('fabric-state-storage', err);
    return null;
  }
}

async function ensureOffscreenDocument (): Promise<void> {
  try {
    if (chrome.offscreen.hasDocument) {
      const has = await chrome.offscreen.hasDocument();
      if (has) return;
    }
  } catch (err: unknown) {
    swallowNonFatal('offscreen-has-document', err);
  }
  try {
    await chrome.offscreen.createDocument({
      url: chrome.runtime.getURL(OFFSCREEN_PATH),
      reasons: [chrome.offscreen.Reason.WEB_RTC],
      justification: 'Maintain Fabric Protocol WebRTC signaling and peer mesh while the popup is closed.'
    });
  } catch (err: unknown) {
    swallowNonFatal('offscreen-create-document', err);
  }
}

/** The local contract summary the popup left in session storage, or null. */
async function readLocalContractSummary (): Promise<unknown> {
  try {
    if (!chrome.storage.session) return null;
    const got = await chrome.storage.session.get(FABRIC_MESH_LOCAL_CONTRACT_KEY);
    return got[FABRIC_MESH_LOCAL_CONTRACT_KEY] ?? null;
  } catch (err: unknown) {
    swallowNonFatal('mesh-local-contract', err);
    return null;
  }
}

/**
 * The mesh key of the unlocked master, or null while locked. It never leaves
 * the extension: the offscreen document keeps it in memory to sign the WebRTC
 * session handshake (`src/fabric/meshKey.ts`).
 */
async function readMeshKey (): Promise<MeshKeyMaterial | null> {
  try {
    if (!chrome.storage.session || !meshHandshakeAvailable()) return null;
    const got = await chrome.storage.session.get(PASSPORT_MASTER_SESSION_KEY);
    const master = got[PASSPORT_MASTER_SESSION_KEY];
    return typeof master === 'string' && master ? deriveMeshKey(master) : null;
  } catch (err: unknown) {
    swallowNonFatal('mesh-key', err);
    return null;
  }
}

async function syncMeshFromStorage (): Promise<void> {
  try {
    const hub = await extractMeshHubAddress();
    await ensureOffscreenDocument();
    postToMesh({ type: 'SET_MESH_KEY', key: await readMeshKey() });
    postToMesh({ type: 'SET_LOCAL_CONTRACT', summary: await readLocalContractSummary() });
    if (hub) postToMesh({ type: 'START_MESH', hubAddress: hub });
    else postToMesh({ type: 'STOP_MESH' });
  } catch (e: unknown) {
    console.warn('[FABRIC:BG] mesh sync failed', e);
  }
}

function registerMeshPort (port: chrome.runtime.Port): void {
  if (port.name !== 'fabric-mesh-runtime') return;
  if (!isOffscreenMeshSender(port.sender, chrome.runtime.id, chrome.runtime.getURL(OFFSCREEN_PATH))) {
    console.warn('[FABRIC:BG] refused a mesh port from outside the offscreen document');
    try { port.disconnect(); } catch (err: unknown) { swallowNonFatal('mesh-port-refuse', err); }
    return;
  }
  meshPort = port;
  port.onDisconnect.addListener(() => {
    meshPort = null;
  });
  port.onMessage.addListener((msg: unknown) => {
    void msg;
  });
  flushMeshQueue();
}

export default function registerFabricBackground (): void {
  startFileStorage(postToMesh);
  const sw = globalThis as unknown as ExtensionServiceWorkerGlobal;

  sw.addEventListener('install', () => {
    void sw.skipWaiting();
  });

  sw.addEventListener('activate', (event: Event) => {
    (event as ExtendableEvent).waitUntil(sw.clients.claim());
  });

  chrome.runtime.onConnect.addListener((port) => {
    registerMeshPort(port);
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    return handleFabricRuntimeMessage(message, sender, sendResponse, {
      fabricActionDebugUrl: FABRIC_ACTION_DEBUG_URL,
      syncMeshFromStorage
    });
  });

  registerDelegationBackground();
  const AUTO_LOCK_ALARM = 'fabric_passport_autolock';
  // The popup's own timer only runs while it is open; this one locks a master
  // left open in session storage after the popup closed. 0 minutes = never.
  const autoLockMinutes = async (): Promise<number> => {
    const state = await privateGet(FABRIC_STATE_STORAGE_KEY) as { settings?: { autoLockTimer?: unknown } } | undefined;
    const minutes = Number(state && state.settings && state.settings.autoLockTimer);
    return Number.isFinite(minutes) && minutes >= 0 ? minutes : 15;
  };
  try {
    chrome.alarms.get(AUTO_LOCK_ALARM, (existing) => {
      if (!existing) chrome.alarms.create(AUTO_LOCK_ALARM, { periodInMinutes: 1 });
    });
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name !== AUTO_LOCK_ALARM) return;
      void (async () => {
        const minutes = await autoLockMinutes();
        if (minutes <= 0) return;
        const last = await readFabricActivityMs();
        if (last != null && Date.now() - last < minutes * 60_000) return;
        await forgetMaster();
        await dropSignInsOnLock();
        forgetParticipant();
      })().catch((err: unknown) => swallowNonFatal('passport-autolock', err));
    });
  } catch (err: unknown) {
    swallowNonFatal('passport-autolock-alarm', err);
  }

  try {
    const idle = (chrome as { idle?: { onStateChanged?: { addListener: (cb: (state: string) => void) => void } } }).idle;
    if (idle && idle.onStateChanged) {
      idle.onStateChanged.addListener((state) => {
        if (state !== 'locked') return;
        void forgetMaster()
          .then(() => dropSignInsOnLock())
          .catch((err: unknown) => swallowNonFatal('passport-idle-lock', err));
        forgetParticipant();
      });
    }
  } catch (err: unknown) {
    swallowNonFatal('passport-idle-lock', err);
  }

  if (chrome.storage.session && chrome.storage.session.onChanged) {
    chrome.storage.session.onChanged.addListener((changes) => {
      const summary = changes[FABRIC_MESH_LOCAL_CONTRACT_KEY];
      if (summary) postToMesh({ type: 'SET_LOCAL_CONTRACT', summary: summary.newValue ?? null });
      const master = changes[PASSPORT_MASTER_SESSION_KEY];
      if (master) void readMeshKey().then((key) => postToMesh({ type: 'SET_MESH_KEY', key }));
      if (!master || (typeof master.newValue === 'string' && master.newValue)) return;
      void chrome.storage.session.remove(FABRIC_MESH_LOCAL_CONTRACT_KEY)
        .catch((err: unknown) => swallowNonFatal('mesh-local-contract-lock', err));
      void dropSignInsOnLock().catch((err: unknown) => swallowNonFatal('passport-lock-sessions', err));
    });
  }

  chrome.tabs.onRemoved.addListener((tabId) => {
    void dropTabPending(tabId).catch((err: unknown) => swallowNonFatal('passport-drop-tab', err));
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes['fabric.private.changed']) void syncMeshFromStorage();
    if (area !== 'local') return;
    if (!changes[FABRIC_STATE_STORAGE_KEY] && !changes[FABRIC_MESH_HUB_REGISTRATION_KEY]) return;
    void syncMeshFromStorage();
  });

  chrome.runtime.onInstalled.addListener(() => {
    void syncMeshFromStorage();
    try {
      chrome.alarms.create(ALARM_MESH_KEEPALIVE, { periodInMinutes: 5 });
    } catch (e: unknown) {
      console.warn('[FABRIC:BG] alarms not available', e);
    }
  });

  try {
    chrome.alarms.get(ALARM_MESH_KEEPALIVE, (existing) => {
      if (!existing) {
        chrome.alarms.create(ALARM_MESH_KEEPALIVE, { periodInMinutes: 5 });
      }
    });
  } catch (e: unknown) {
    console.warn('[FABRIC:BG] alarms get/create', e);
  }

  chrome.runtime.onStartup.addListener(() => {
    void syncMeshFromStorage();
  });

  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== ALARM_MESH_KEEPALIVE) return;
    postToMesh({ type: 'PING' });
    void syncMeshFromStorage();
    tickFileStorage().catch((err: unknown) => swallowNonFatal('market-agent-tick', err));
  });

  void syncMeshFromStorage();
  initIdentityOutband();
}
