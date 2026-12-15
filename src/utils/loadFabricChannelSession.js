'use strict';

/**
 * Load `@fabric/core` `functions/channelSession` (the signed, channel-bound
 * session handshake Fabric peers run on WebRTC data channels) with the
 * `types/key` of the same tree: FABRIC_CORE when set, else this package's
 * `node_modules`, else a sibling `../fabric-clean` checkout.
 *
 * Webpack aliases this file to `fabricChannelSessionCore.browser.js` for the bundle.
 */

const fs = require('fs');
const path = require('path');

function coreRoots () {
  const roots = [];
  const env = (typeof process !== 'undefined' && process.env) || {};
  if (env.FABRIC_CORE) roots.push(path.resolve(env.FABRIC_CORE));
  roots.push(path.resolve(__dirname, '../../node_modules/@fabric/core'));
  roots.push(path.resolve(__dirname, '../../../fabric-clean'));
  return roots;
}

function loadFabricChannelSession () {
  for (const root of coreRoots()) {
    const file = path.join(root, 'functions', 'channelSession.js');
    if (!fs.existsSync(file)) continue;
    return {
      channelSession: require(file),
      Key: require(path.join(root, 'types', 'key.js'))
    };
  }
  return { channelSession: null, Key: null };
}

module.exports = loadFabricChannelSession();
