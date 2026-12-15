'use strict';

/**
 * The Settings page (manifest `options_ui`, opened in a tab): Passport itself
 * on the `options` surface, so it shares the popup's storage, lock, and
 * sealed settings, and stays in step with an open popup.
 */

import React from 'react';
import { createRoot } from 'react-dom/client';
import IdentityManager from '../IdentityManager';
import '@fabric/http/assets/semantic.min.css';

const container = document.getElementById('fabric-root');

// Never inside another page's frame.
if (window.top === window && container) {
  createRoot(container).render(
    <React.StrictMode>
      <IdentityManager surface="options" />
    </React.StrictMode>
  );
}
