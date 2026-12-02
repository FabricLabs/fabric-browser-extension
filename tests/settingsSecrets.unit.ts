'use strict';

import assert from 'assert';
import {
  hasPlainSecrets,
  maskAuth,
  mergeSecrets,
  openSecrets,
  planSettingsWrite,
  sealSecrets,
  settingsSecretsKey,
  splitSecrets,
  withAuth,
  withoutAuth
} from '../src/utils/settingsSecrets';

const MASTER = 'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi';
const OTHER = 'xprv9s21ZrQH143K24Mfq5zL5MhWK9hUhhGbd45hLXo2Pq2oqzMMo63oStZzF93Y5wvzdUayhgkkFoicQZcP3y52uPPxFnfoLZB21Teqt1VvEHx';

function settings (overrides: Record<string, unknown> = {}) {
  return {
    autoLockTimer: 15,
    bitcoinNodes: [
      { id: 'local', connectionString: 'http://rpcuser:s3cr%40t@127.0.0.1:20444', isActive: true },
      { id: 'hub', connectionString: 'https://hub.fabric.pub/services/bitcoin', isActive: false }
    ],
    fabricNodes: [{ id: 'h', hubAddress: 'https://hub.fabric.pub', isActive: true }],
    xpubQueryToken: 'tok-123',
    ...overrides
  };
}

describe('settingsSecrets (M3)', function () {
  it('takes credentials out of a URL and puts them back', function () {
    const url = 'http://rpcuser:s3cr%40t@127.0.0.1:20444';
    const bare = withoutAuth(url);
    assert.strictEqual(bare, 'http://127.0.0.1:20444/');
    assert.strictEqual(withAuth(bare, { username: 'rpcuser', password: 's3cr%40t' }), 'http://rpcuser:s3cr%40t@127.0.0.1:20444/');
    assert.strictEqual(withoutAuth('https://hub.fabric.pub/services/bitcoin'), 'https://hub.fabric.pub/services/bitcoin', 'no credentials: unchanged');
    assert.strictEqual(withoutAuth('not a url'), 'not a url');
    assert.strictEqual(withAuth('http://a:b@h/', { username: 'x', password: 'y' }), 'http://a:b@h/', 'a URL keeps its own credentials');
  });

  it('masks the password for display', function () {
    assert.strictEqual(maskAuth('http://rpcuser:s3cr%40t@127.0.0.1:20444'), 'http://rpcuser:•••@127.0.0.1:20444/');
    assert.strictEqual(maskAuth('https://hub.fabric.pub/x'), 'https://hub.fabric.pub/x');
  });

  it('splits settings into plain settings and secrets, and merges them back', function () {
    const split = splitSecrets(settings());
    assert.strictEqual(split.settings.bitcoinNodes[0].connectionString, 'http://127.0.0.1:20444/');
    assert.strictEqual(split.settings.bitcoinNodes[1].connectionString, 'https://hub.fabric.pub/services/bitcoin');
    assert.strictEqual(split.settings.xpubQueryToken, '');
    assert.ok(!JSON.stringify(split.settings).includes('s3cr'));
    assert.ok(!JSON.stringify(split.settings).includes('tok-123'));
    assert.deepStrictEqual(split.secrets, { nodeAuth: { local: { username: 'rpcuser', password: 's3cr%40t' } }, xpubQueryToken: 'tok-123' });
    assert.strictEqual(hasPlainSecrets(split.settings), false);
    const merged = mergeSecrets(split.settings, split.secrets);
    assert.strictEqual(merged.bitcoinNodes[0].connectionString, 'http://rpcuser:s3cr%40t@127.0.0.1:20444/');
    assert.strictEqual(merged.xpubQueryToken, 'tok-123');
  });

  it('lets an in-memory edit win over stored secrets', function () {
    const split = splitSecrets(settings());
    const edited = { ...split.settings, xpubQueryToken: 'newer' };
    assert.strictEqual(mergeSecrets(edited, split.secrets).xpubQueryToken, 'newer');
    assert.strictEqual(mergeSecrets(edited, null), edited);
  });

  it('seals under the master and opens only under the same master', async function () {
    const { secrets } = splitSecrets(settings());
    const sealed = await sealSecrets(await settingsSecretsKey(MASTER), secrets);
    assert.ok(!JSON.stringify(sealed).includes('s3cr'));
    assert.ok(!JSON.stringify(sealed).includes('tok-123'));
    assert.deepStrictEqual(await openSecrets(await settingsSecretsKey(MASTER), sealed), secrets);
    assert.strictEqual(await openSecrets(await settingsSecretsKey(OTHER), sealed), null);
  });

  it('refuses a tampered or malformed record', async function () {
    const key = await settingsSecretsKey(MASTER);
    const sealed = await sealSecrets(key, splitSecrets(settings()).secrets);
    const ct = Buffer.from(sealed.ct, 'base64');
    ct[0] ^= 1;
    assert.strictEqual(await openSecrets(key, { ...sealed, ct: ct.toString('base64') }), null);
    assert.strictEqual(await openSecrets(key, null), null);
    assert.strictEqual(await openSecrets(key, { v: 2, iv: sealed.iv, ct: sealed.ct }), null);
    await assert.rejects(() => settingsSecretsKey(''));
  });

  describe('planSettingsWrite', function () {
    it('open: seals the secrets and stores settings without them', function () {
      const plan = planSettingsWrite(settings(), 'open', false);
      assert.ok(plan.secrets && plan.secrets !== 'keep');
      assert.strictEqual(hasPlainSecrets(plan.settings), false);
    });

    it('open with no secrets: removes the record', function () {
      const plan = planSettingsWrite(settings({ bitcoinNodes: [], xpubQueryToken: '' }), 'open', false);
      assert.strictEqual(plan.secrets, null);
    });

    it('locked just after a seal: stores settings without secrets, keeps the record', function () {
      const plan = planSettingsWrite(settings(), 'locked', true);
      assert.strictEqual(plan.secrets, 'keep');
      assert.strictEqual(hasPlainSecrets(plan.settings), false);
    });

    it('locked or opening with secrets never sealed: keeps them as they are rather than lose them', function () {
      for (const phase of ['locked', 'opening'] as const) {
        const plan = planSettingsWrite(settings(), phase, false);
        assert.strictEqual(plan.secrets, 'keep');
        assert.strictEqual(hasPlainSecrets(plan.settings), true);
      }
    });

    it('opening with settings already stripped: writes them stripped, keeps the record', function () {
      const plan = planSettingsWrite(splitSecrets(settings()).settings, 'opening', false);
      assert.strictEqual(plan.secrets, 'keep');
      assert.strictEqual(hasPlainSecrets(plan.settings), false);
    });
  });
});
