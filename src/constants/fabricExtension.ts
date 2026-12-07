/** Primary wallet + settings blob in chrome.storage.local / localStorage (popup + background must match). */
export const FABRIC_STATE_STORAGE_KEY = 'fabric_state';

/**
 * When set, the background service keeps WebSocket signaling (and offscreen WebRTC) on this node
 * even if no Fabric node is marked active in settings — set by application `postMessage` bridge or popup.
 * Key name kept for backward compatibility with existing stored registrations.
 */
export const FABRIC_MESH_HUB_REGISTRATION_KEY = 'fabric_mesh_hub_registration';

/**
 * `chrome.storage.session`: the summary of the local Passport contract the popup hands Passport's
 * mesh peer while unlocked (`LocalContractSummary`). Cleared on lock. Never the contract itself.
 */
export const FABRIC_MESH_LOCAL_CONTRACT_KEY = 'fabric.mesh.localContract';

/** `chrome.storage.session`: the mesh peer's latest status (`MeshStatus`), for the popup. */
export const FABRIC_MESH_STATUS_KEY = 'fabric.mesh.status';
