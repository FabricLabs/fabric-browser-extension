'use strict';

/**
 * Stand-in for `@fabric/core/types/peer` (TCP + NOISE) in the extension
 * bundles. Only core's `FabricShell` constructs one, and Passport never builds
 * a shell. Passport reaches peers over WebSocket / HTTP
 * (`src/background/passportPeerSessions.ts`) and WebRTC instead.
 */
class Peer {
  constructor () {
    throw new Error('Fabric TCP Peer is not available in Passport');
  }
}

module.exports = Peer;
