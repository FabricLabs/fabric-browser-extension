'use strict';

/**
 * Stand-in for `@fabric/core/types/cli` in the extension bundles.
 *
 * Core's `DocumentBook` reaches the CLI only to list the Fabric shell's
 * document-exchange command packs. The real module pulls in the terminal UI
 * (blessed), the TCP `Peer`, and the bitcoind / Lightning / ZMQ services, none
 * of which can run in a browser. Here the catalog is empty.
 */
function findCliContract () {
  return null;
}

module.exports = {
  contracts: Object.freeze({ findCliContract })
};
