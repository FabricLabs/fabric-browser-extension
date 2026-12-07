'use strict';

// Dependencies
import React from 'react';
import { createRoot } from 'react-dom/client';

// Fabric
import IdentityManager from '../IdentityManager';
import '@fabric/http/assets/semantic.min.css';

const container = document.getElementById('fabric-root');

/**
 * Chrome sizes the popup to the page, and a modal sits in a fixed dimmer that
 * adds no height. While one is open, make the page at least as tall as the
 * modal so the popup grows to show it (up to Chrome's 600px; past that the
 * dimmer scrolls).
 *
 * Semantic UI mounts each dimmer as a child of `body`, so only `body`'s own
 * children are watched, and each open modal's size; work runs once a frame.
 */
function watchModalHeight (): void {
  let frame = 0;
  const sized = new Set<HTMLElement>();
  const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => schedule()) : null;

  const fit = (): void => {
    frame = 0;
    let need = 0;
    const open = new Set<HTMLElement>();
    document.querySelectorAll<HTMLElement>('body > .ui.page.modals.dimmer .ui.modal').forEach((modal) => {
      open.add(modal);
      if (resize && !sized.has(modal)) {
        resize.observe(modal);
        sized.add(modal);
      }
      const style = window.getComputedStyle(modal);
      const margins = (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
      need = Math.max(need, Math.ceil(modal.offsetHeight + margins + 32));
    });
    for (const modal of sized) {
      if (!open.has(modal)) {
        if (resize) resize.unobserve(modal);
        sized.delete(modal);
      }
    }
    const next = need ? `${need}px` : '';
    if (document.body.style.minHeight !== next) document.body.style.minHeight = next;
  };

  function schedule (): void {
    if (!frame) frame = window.requestAnimationFrame(fit);
  }

  new MutationObserver(schedule).observe(document.body, { childList: true });
}

if (window.top === window && typeof MutationObserver !== 'undefined') watchModalHeight();

// Approvals happen here: never inside another page's frame.
if (window.top === window && container) {
  createRoot(container).render(
    <React.StrictMode>
      <IdentityManager />
    </React.StrictMode>
  );
}
