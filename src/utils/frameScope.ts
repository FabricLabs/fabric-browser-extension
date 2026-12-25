'use strict';

/**
 * Whether a frame belongs to the page the user is on: the top frame, or a
 * frame whose every ancestor has its own origin. These are the frames
 * Passport signs in for (the background checks again with the browser's frame
 * list), so a third-party frame is not told that Passport is here.
 */
export function frameSharesTopOrigin (win: Window): boolean {
  if (win.parent === win) return true;
  const own = win.location.origin;
  if (!own || own === 'null') return false;
  const listed = win.location.ancestorOrigins;
  if (listed && listed.length) return Array.from(listed).every((origin) => origin === own);
  try {
    let at: Window = win;
    while (at.parent !== at) {
      at = at.parent;
      // Reading a cross-origin parent's location throws.
      if (at.location.origin !== own) return false;
    }
    return true;
  } catch {
    return false;
  }
}
