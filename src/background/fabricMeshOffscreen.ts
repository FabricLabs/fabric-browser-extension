/**
 * Runs inside the offscreen document: WebSocket signaling + RTCPeerConnection mesh
 * for Fabric browser peers (RegisterWebRTCPeer / ListWebRTCPeers / SendWebRTCSignal /
 * RelayFromWebRTC). Prefers binary AMP on data channels — no HTTP for mesh traffic.
 */
import Message from '@fabric/core/types/message';
import {
  fabricSignalingWebSocketUrl,
  createFabricPeerConnection,
  attachFabricSignalMeta,
  FABRIC_WEBRTC_SIGNAL_PROTOCOL
} from '../fabric/fabricWebRTCPeering';
import { tryParseNotifiableFabricFrame } from '../fabric/fabricWireNotify';
import { swallowNonFatal } from '../utils/nonFatal';
import { PassportMeshPeer, type LocalContractSummary, type PassportMeshPeerStatus } from '../fabric/passportMeshPeer';

type MeshToBgMessage =
  | { type: 'MESH_READY' }
  | { type: 'MESH_SIGNALING'; event: 'open' | 'close' | 'error' | 'message'; hubAddress: string; detail?: string }
  | { type: 'MESH_PEER'; event: 'connected' | 'disconnected'; peerId: string; hubAddress: string }
  | { type: 'FABRIC_NODE_MESSAGE'; nodeAddress: string; messageType: string; payload: Record<string, unknown>; author: string | null }
  | { type: 'MESH_STATUS'; status: MeshStatus };

export type MeshStatus = PassportMeshPeerStatus & { peerId: string | null; hubAddress: string | null; open: number };

function notifyBg (msg: MeshToBgMessage): void {
  try {
    void chrome.runtime.sendMessage(msg);
  } catch (err: unknown) {
    swallowNonFatal('mesh-notify-bg', err);
  }
}

let ws: WebSocket | null = null;
let hubAddressActive: string | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let discoverTimer: ReturnType<typeof setInterval> | null = null;
let localPeerId: string | null = null;

interface PeerEntry {
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  initiator: boolean;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  localSessionId: string;
  remoteSessionId: string | null;
  localSignalRevision: number;
  remoteSignalRevision: number;
  signalQueue: Promise<void>;
}

const peers = new Map<string, PeerEntry>();
const MAX_MESH_PEERS = 5;

/** Passport's Fabric peer: the local contract's view of this mesh. */
const localPeer = new PassportMeshPeer();

function openChannels (): number {
  let n = 0;
  for (const [, entry] of peers) if (entry.dc && entry.dc.readyState === 'open') n += 1;
  return n;
}

function pushStatus (): void {
  notifyBg({ type: 'MESH_STATUS', status: meshStatus() });
}

function sendFrames (dc: RTCDataChannel, frames: Uint8Array[]): void {
  for (const frame of frames) {
    try {
      dc.send(new Uint8Array(frame));
    } catch (err: unknown) {
      swallowNonFatal('mesh-peer-send', err);
    }
  }
}

function newPeerId (): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function clearReconnect (): void {
  if (reconnectTimer != null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function clearDiscover (): void {
  if (discoverTimer != null) {
    clearInterval(discoverTimer);
    discoverTimer = null;
  }
}

function scheduleReconnect (): void {
  clearReconnect();
  if (!hubAddressActive) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (hubAddressActive) startMeshSignaling(hubAddressActive);
  }, 5000);
}

function sendJsonCall (method: string, params: unknown[]): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    const msg = Message.fromVector(['JSONCall', JSON.stringify({ method, params })]);
    const buf = msg.toBuffer();
    ws.send(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    return true;
  } catch (err: unknown) {
    swallowNonFatal('mesh-jsoncall', err);
    return false;
  }
}

function registerSelf (): void {
  if (!localPeerId) return;
  sendJsonCall('RegisterWebRTCPeer', [{
    peerId: localPeerId,
    timestamp: Date.now(),
    metadata: {
      client: 'fabric-passport-offscreen',
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'extension'
    }
  }]);
}

function discoverPeers (): void {
  if (!localPeerId) return;
  sendJsonCall('ListWebRTCPeers', [{
    peerId: localPeerId,
    excludeSelf: true
  }]);
}

function sendSignal (toPeerId: string, signal: object): void {
  if (!localPeerId) return;
  sendJsonCall('SendWebRTCSignal', [{
    fromPeerId: localPeerId,
    toPeerId,
    signal
  }]);
}

const MAX_SEEN_FRAMES = 512;
const seenFrames = new Set<string>();

function frameKey (b64: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < b64.length; i++) {
    const c = b64.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
  }
  return `${b64.length}:${a.toString(16)}:${b.toString(16)}`;
}

/** True the first time a frame is seen; later copies (echoes, loops) are false. */
function markFrameSeen (b64: string): boolean {
  const key = frameKey(b64);
  if (seenFrames.has(key)) return false;
  seenFrames.add(key);
  if (seenFrames.size > MAX_SEEN_FRAMES) {
    const oldest = seenFrames.values().next().value;
    if (oldest !== undefined) seenFrames.delete(oldest);
  }
  return true;
}

function relayFromWebRTC (originalType: string, originalBase64: string): boolean {
  if (!localPeerId) return false;
  return sendJsonCall('RelayFromWebRTC', [{
    fromPeerId: localPeerId,
    envelope: {
      original: originalBase64,
      originalType,
      hops: [{ from: localPeerId, at: Date.now() }]
    }
  }]);
}

function bufferToBase64 (u8: Uint8Array): string {
  let s = '';
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
  return btoa(s);
}

function attachDataChannel (peerId: string, dc: RTCDataChannel, entry: PeerEntry): void {
  entry.dc = dc;
  dc.binaryType = 'arraybuffer';
  dc.onopen = () => {
    sendFrames(dc, localPeer.connect(peerId));
    pushStatus();
    notifyBg({
      type: 'MESH_PEER',
      event: 'connected',
      peerId,
      hubAddress: hubAddressActive || ''
    });
  };
  dc.onclose = () => {
    localPeer.disconnect(peerId);
    pushStatus();
    notifyBg({
      type: 'MESH_PEER',
      event: 'disconnected',
      peerId,
      hubAddress: hubAddressActive || ''
    });
  };
  dc.onmessage = (ev) => {
    try {
      const data = ev.data;
      if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
        const u8 = data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const b64 = bufferToBase64(u8);
        if (!markFrameSeen(b64)) return;
        if (localPeer.receive(peerId, u8).kind === 'alias') pushStatus();
        // Prefer CONTRACT_MESSAGE / fabric-message fan-out to Hub → Fabric TCP.
        relayFromWebRTC('fabric-message', b64);
        const parsed = tryParseNotifiableFabricFrame(data);
        if (parsed) {
          notifyBg({
            type: 'FABRIC_NODE_MESSAGE',
            nodeAddress: hubAddressActive || '',
            messageType: parsed.messageType,
            payload: parsed.payload,
            author: parsed.author ?? null
          });
        }
        return;
      }
      if (typeof data === 'string') {
        let payload: Record<string, unknown> | null = null;
        try {
          payload = JSON.parse(data) as Record<string, unknown>;
        } catch (_) {
          return;
        }
        if (payload && payload.type === 'fabric-message' && typeof payload.data === 'string' && markFrameSeen(payload.data)) {
          relayFromWebRTC('fabric-message', payload.data);
        }
      }
    } catch (err: unknown) {
      swallowNonFatal('mesh-dc-message', err);
    }
  };
}

function ensurePeer (peerId: string, initiator: boolean): PeerEntry | null {
  let entry = peers.get(peerId);
  if (entry) return entry;
  if (peers.size >= MAX_MESH_PEERS) return null;

  const pc = createFabricPeerConnection();
  entry = {
    pc,
    dc: null,
    initiator,
    polite: !!(localPeerId && localPeerId < peerId),
    makingOffer: false,
    ignoreOffer: false,
    localSessionId: `${localPeerId || 'ext'}:${peerId}:${Date.now().toString(36)}`,
    remoteSessionId: null,
    localSignalRevision: 0,
    remoteSignalRevision: 0,
    signalQueue: Promise.resolve()
  };
  peers.set(peerId, entry);

  pc.onicecandidate = (ev) => {
    if (!ev.candidate) return;
    const signal = attachFabricSignalMeta(entry!, {
      type: 'ice-candidate',
      candidate: ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate
    });
    sendSignal(peerId, signal);
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      peers.delete(peerId);
    }
  };

  pc.ondatachannel = (ev) => {
    attachDataChannel(peerId, ev.channel, entry!);
  };

  if (initiator) {
    const dc = pc.createDataChannel('fabric', { ordered: true });
    attachDataChannel(peerId, dc, entry);
    void (async () => {
      try {
        entry!.makingOffer = true;
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        const signal = attachFabricSignalMeta(entry!, {
          type: 'offer',
          sdp: pc.localDescription
        });
        sendSignal(peerId, signal);
      } catch (err: unknown) {
        swallowNonFatal('mesh-create-offer', err);
      } finally {
        entry!.makingOffer = false;
      }
    })();
  }

  return entry;
}

async function handleIncomingSignal (fromPeerId: string, signal: Record<string, unknown>): Promise<void> {
  const meta = signal._fabric as { protocol?: string; sessionId?: string; targetSessionId?: string | null; revision?: number } | undefined;
  if (!meta || meta.protocol !== FABRIC_WEBRTC_SIGNAL_PROTOCOL || !meta.sessionId) return;

  const entry = ensurePeer(fromPeerId, false);
  if (!entry) return;
  if (meta.targetSessionId && meta.targetSessionId !== entry.localSessionId) return;

  entry.signalQueue = entry.signalQueue.then(async () => {
    const pc = entry.pc;
    if (signal.type === 'offer' && signal.sdp) {
      if (!entry.remoteSessionId || entry.remoteSessionId !== meta.sessionId) {
        entry.remoteSessionId = meta.sessionId || null;
        entry.remoteSignalRevision = 0;
      }
      if (Number.isFinite(meta.revision)) {
        entry.remoteSignalRevision = Math.max(entry.remoteSignalRevision || 0, Number(meta.revision));
      }
      const offerCollision = entry.makingOffer || pc.signalingState !== 'stable';
      entry.ignoreOffer = !entry.polite && offerCollision;
      if (entry.ignoreOffer) return;
      await pc.setRemoteDescription(signal.sdp as RTCSessionDescriptionInit);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      const answerSignal = attachFabricSignalMeta(entry, {
        type: 'answer',
        sdp: pc.localDescription
      });
      sendSignal(fromPeerId, answerSignal);
      return;
    }
    if (signal.type === 'answer' && signal.sdp) {
      await pc.setRemoteDescription(signal.sdp as RTCSessionDescriptionInit);
      return;
    }
    if (signal.type === 'ice-candidate' && signal.candidate) {
      try {
        await pc.addIceCandidate(signal.candidate as RTCIceCandidateInit);
      } catch (err: unknown) {
        swallowNonFatal('mesh-add-ice', err);
      }
    }
  }).catch((err) => swallowNonFatal('mesh-signal-queue', err));
}

function handleHubFrame (data: ArrayBuffer | string): void {
  let detail: string;
  if (typeof data === 'string') {
    detail = data.slice(0, 200);
  } else {
    detail = `binary:${data.byteLength}`;
  }
  notifyBg({
    type: 'MESH_SIGNALING',
    event: 'message',
    hubAddress: hubAddressActive || '',
    detail
  });

  try {
    let body: unknown = null;
    if (typeof data === 'string') {
      body = JSON.parse(data);
    } else {
      const msg = Message.fromBuffer(Buffer.from(data));
      if (!msg) return;
      if (msg.type === 'JSONCall' || msg.type === 'JSON_CALL') {
        body = JSON.parse(String(msg.body || ''));
      }
    }
    if (!body || typeof body !== 'object') return;
    const call = body as { method?: string; params?: unknown[]; result?: unknown };
    // Hub replies as JSONCall with method JSONCallResult, last param = result.
    let result: Record<string, unknown> | null = null;
    if (call.method === 'JSONCallResult' && Array.isArray(call.params) && call.params.length) {
      result = call.params[call.params.length - 1] as Record<string, unknown>;
    } else if (call.result && typeof call.result === 'object') {
      result = call.result as Record<string, unknown>;
    }
    if (!result) return;

    if (result.type === 'ListWebRTCPeersResult' && Array.isArray(result.peers)) {
      for (const row of result.peers as Array<{ id?: string; peerId?: string }>) {
        if (peers.size >= MAX_MESH_PEERS) break;
        const id = String(row.id || row.peerId || '');
        if (!id || id === localPeerId || peers.has(id)) continue;
        // Deterministic initiator: lower id offers.
        const initiator = !!(localPeerId && localPeerId < id);
        ensurePeer(id, initiator);
      }
      return;
    }
    if (result.type === 'WebRTCSignal' && result.fromPeerId && result.signal) {
      void handleIncomingSignal(String(result.fromPeerId), result.signal as Record<string, unknown>);
    }
  } catch (err: unknown) {
    swallowNonFatal('mesh-hub-frame', err);
  }

  const parsed = tryParseNotifiableFabricFrame(data);
  if (parsed) {
    notifyBg({
      type: 'FABRIC_NODE_MESSAGE',
      nodeAddress: hubAddressActive || '',
      messageType: parsed.messageType,
      payload: parsed.payload,
      author: parsed.author ?? null
    });
  }
}

export function stopMeshSignaling (): void {
  hubAddressActive = null;
  localPeerId = null;
  clearReconnect();
  clearDiscover();
  if (ws) {
    try {
      ws.onopen = null;
      ws.onclose = null;
      ws.onerror = null;
      ws.onmessage = null;
      ws.close();
    } catch (err: unknown) {
      swallowNonFatal('mesh-ws-close', err);
    }
    ws = null;
  }
  for (const [, entry] of peers) {
    try {
      entry.pc.close();
    } catch (err: unknown) {
      swallowNonFatal('mesh-pc-close', err);
    }
  }
  peers.clear();
  for (const peer of localPeer.status().peers) localPeer.disconnect(peer.peerId);
  pushStatus();
}

/**
 * Hands the peer the local contract summary (or clears it). When sharing
 * just turned on, the alias frame goes to peers that are already connected.
 */
export function meshSetLocalContract (summary: LocalContractSummary | null): void {
  const frames = localPeer.setLocalContract(summary);
  if (frames.length) {
    for (const [, entry] of peers) {
      if (entry.dc && entry.dc.readyState === 'open') sendFrames(entry.dc, frames);
    }
  }
  pushStatus();
}

export function startMeshSignaling (hubAddress: string): void {
  stopMeshSignaling();
  hubAddressActive = hubAddress;
  localPeerId = newPeerId();
  const url = fabricSignalingWebSocketUrl(hubAddress, '/');
  if (!url) {
    notifyBg({ type: 'MESH_SIGNALING', event: 'error', hubAddress, detail: 'Invalid hub address' });
    return;
  }

  try {
    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    ws = socket;

    socket.onopen = () => {
      notifyBg({ type: 'MESH_SIGNALING', event: 'open', hubAddress });
      registerSelf();
      discoverPeers();
      clearDiscover();
      discoverTimer = setInterval(() => {
        registerSelf();
        discoverPeers();
      }, 15000);
    };

    socket.onclose = () => {
      notifyBg({ type: 'MESH_SIGNALING', event: 'close', hubAddress });
      ws = null;
      clearDiscover();
      if (hubAddressActive === hubAddress) scheduleReconnect();
    };

    socket.onerror = () => {
      notifyBg({ type: 'MESH_SIGNALING', event: 'error', hubAddress });
    };

    socket.onmessage = (ev) => {
      handleHubFrame(ev.data as ArrayBuffer | string);
    };
  } catch (e: unknown) {
    notifyBg({
      type: 'MESH_SIGNALING',
      event: 'error',
      hubAddress,
      detail: e instanceof Error ? e.message : 'WebSocket error'
    });
    scheduleReconnect();
  }
}

/** @deprecated use ensurePeer via discovery; kept for PEER_ENSURE IPC */
export function meshEnsurePeerConnection (peerId: string): RTCPeerConnection | null {
  const entry = ensurePeer(peerId, !!(localPeerId && localPeerId < peerId));
  return entry ? entry.pc : null;
}

export function meshDropPeerConnection (peerId: string): void {
  const entry = peers.get(peerId);
  if (entry) {
    try {
      entry.pc.close();
    } catch (err: unknown) {
      swallowNonFatal('mesh-drop-pc', err);
    }
    peers.delete(peerId);
  }
}

/**
 * Publish author-signed AMP bytes onto mesh + Hub RelayFromWebRTC (no HTTP).
 */
export function meshPublishFabricWire (wireBase64: string, originalType = 'fabric-message'): boolean {
  if (!wireBase64) return false;
  markFrameSeen(wireBase64);
  let sent = 0;
  try {
    const raw = Uint8Array.from(atob(wireBase64), (c) => c.charCodeAt(0));
    for (const [, entry] of peers) {
      if (entry.dc && entry.dc.readyState === 'open') {
        entry.dc.send(raw);
        sent += 1;
      }
    }
  } catch (err: unknown) {
    swallowNonFatal('mesh-publish-dc', err);
  }
  const hubSent = relayFromWebRTC(originalType, wireBase64);
  return sent > 0 || hubSent;
}

/**
 * Flood a `P2P_INVENTORY_REQUEST` (existing wire type) selecting on a Tree
 * root so nearby peers answer with per-blob offers the page index ingests.
 */
export function meshPublishInventoryRequest (body: { offerBtc?: boolean; merkleRootHex?: string; blobHashHex?: string; maxSats?: number }): boolean {
  try {
    const msg = Message.fromVector(['P2P_INVENTORY_REQUEST', JSON.stringify(body)]);
    const buf = msg.toBuffer() as Uint8Array;
    let b64 = '';
    for (let i = 0; i < buf.length; i++) b64 += String.fromCharCode(buf[i]);
    return meshPublishFabricWire(btoa(b64), 'P2P_INVENTORY_REQUEST');
  } catch (err: unknown) {
    swallowNonFatal('mesh-inventory-request', err);
    return false;
  }
}

export function meshStatus (): MeshStatus {
  return {
    ...localPeer.status(),
    peerId: localPeerId,
    hubAddress: hubAddressActive,
    open: openChannels()
  };
}
