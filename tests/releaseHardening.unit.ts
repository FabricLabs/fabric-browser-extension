'use strict';

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { frameSharesTopOrigin } from '../src/utils/frameScope';

const ROOT = process.cwd();
const SRC = path.join(ROOT, 'src');

function sources (dir: string = SRC): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.(ts|tsx|js)$/.test(entry.name) ? [full] : [];
  });
}

/** The text of a call's arguments, from its opening parenthesis to the matching one. */
function callText (text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    if (text[i] === ')' && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}

function frame (origin: string, parent?: any, ancestorOrigins?: string[]): any {
  const win: any = { location: { origin, ancestorOrigins } };
  win.parent = parent || win;
  return win;
}

describe('Release hardening', function () {
  it('every request refuses redirects', function () {
    // A redirect can carry an xpub, RPC credentials, or a sign-in handshake to
    // a host the user never chose, including an app on this computer.
    const missing: string[] = [];
    let found = 0;
    for (const file of sources()) {
      const text = fs.readFileSync(file, 'utf8');
      const calls = /(?<![\w.])(?:fetch|run|fetchFn|fetchImpl)\(/g;
      for (let hit = calls.exec(text); hit; hit = calls.exec(text)) {
        const args = callText(text, hit.index + hit[0].length - 1);
        if (!/headers|signal|method|init/.test(args) && !/^fetch/.test(hit[0])) continue;
        found++;
        if (!/redirect: 'error'/.test(args)) {
          missing.push(`${path.relative(ROOT, file)}:${text.slice(0, hit.index).split('\n').length}`);
        }
      }
    }
    assert.ok(found >= 8, `found ${found} requests`);
    assert.deepStrictEqual(missing, []);
  });

  it('a sign-in handshake does not follow a redirect', async function () {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { requestPeerChallenge } = require('../src/background/passportPeerSessions');
    const g = globalThis as any;
    const before = g.fetch;
    const seen: any[] = [];
    g.fetch = async (_url: string, init: any) => { seen.push(init); throw new TypeError('redirected'); };
    try {
      const got = await requestPeerChallenge({ endpoints: ['https://peer.example/'], peer: null, origin: 'https://site.example', request: [] });
      assert.strictEqual(got.ok, false);
      assert.ok(seen.length >= 1);
      for (const init of seen) {
        assert.strictEqual(init.redirect, 'error');
        assert.strictEqual(init.credentials, 'omit');
      }
    } finally {
      g.fetch = before;
    }
  });

  it('nothing opens session storage to content scripts', function () {
    // The unlocked master key lives there; Chrome keeps it to extension pages by default.
    for (const file of sources()) {
      assert.ok(!fs.readFileSync(file, 'utf8').includes('setAccessLevel'), path.relative(ROOT, file));
    }
  });

  it('asks only for the permissions it uses', function () {
    const manifest = JSON.parse(fs.readFileSync(path.join(SRC, 'manifest.json'), 'utf8'));
    assert.deepStrictEqual([...manifest.permissions].sort(), [
      'alarms', 'idle', 'notifications', 'offscreen', 'storage', 'unlimitedStorage', 'webNavigation'
    ]);
    const text = sources().map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    for (const api of ['webRequest', 'declarativeNetRequest', 'scripting', 'cookies', 'history']) {
      assert.ok(!text.includes(`chrome.${api}`), `chrome.${api} is used without its permission`);
    }
  });

  it('the background takes no datastore, settings, or payment message', function () {
    const text = fs.readFileSync(path.join(SRC, 'background', 'fabricBackgroundRuntimeMessages.ts'), 'utf8');
    for (const type of ['STORE_SETTINGS', 'GET_SETTINGS', 'FABRIC_DS_', 'FABRIC_ACTION', 'GET_EXTENSION_ID', 'FABRIC_PAYMENT_PAY', 'FABRIC_RUNTIME_PAYMENT_REQUIRED']) {
      assert.ok(!text.includes(type), type);
    }
  });

  describe('frames that learn Passport is installed', function () {
    const site = 'https://site.example';

    it('answers the top frame and same-origin frames', function () {
      assert.strictEqual(frameSharesTopOrigin(frame(site)), true);
      assert.strictEqual(frameSharesTopOrigin(frame(site, frame(site), [site])), true);
      assert.strictEqual(frameSharesTopOrigin(frame(site, frame(site))), true);
    });

    it('stays quiet in a third-party frame, at any depth', function () {
      const ad = 'https://ads.example';
      assert.strictEqual(frameSharesTopOrigin(frame(ad, frame(site), [site])), false);
      assert.strictEqual(frameSharesTopOrigin(frame(ad, frame(ad, frame(site)), [ad, site])), false);
      assert.strictEqual(frameSharesTopOrigin(frame(site, frame(ad, frame(site)), [ad, site])), false);
      assert.strictEqual(frameSharesTopOrigin(frame('null', frame(site), [site])), false);
    });

    it('without ancestorOrigins, an unreadable parent is another site', function () {
      const parent: any = { get location () { throw new Error('cross-origin'); } };
      parent.parent = parent;
      assert.strictEqual(frameSharesTopOrigin(frame(site, parent)), false);
    });
  });
});
