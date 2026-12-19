'use strict';

/**
 * Whether a runtime port comes from this extension's offscreen mesh document.
 * The mesh port receives key material derived from the master
 * (`SET_MESH_KEY`), so a content script (which runs inside a web page's
 * renderer), a tab, or any other context must never become it.
 * @param sender `port.sender` as Chrome reports it.
 * @param selfId `chrome.runtime.id`.
 * @param offscreenUrl `chrome.runtime.getURL(<offscreen path>)`.
 */
export function isOffscreenMeshSender (
  sender: { id?: string; url?: string; tab?: unknown } | null | undefined,
  selfId: string,
  offscreenUrl: string
): boolean {
  if (!sender || sender.tab || !selfId || sender.id !== selfId || typeof sender.url !== 'string') return false;
  try {
    const url = new URL(sender.url);
    const expected = new URL(offscreenUrl);
    return url.origin === expected.origin && url.pathname === expected.pathname;
  } catch (_) {
    return false;
  }
}
