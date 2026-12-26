'use strict';

import assert from 'assert';
import * as bitcoin from 'bitcoinjs-lib';
import { deriveReceiveAddress, deriveWalletAddress } from '../src/fabric/bitcoinService';
import {
  DUST_SATS,
  btcAmount,
  buildBitcoinUri,
  descriptorPath,
  estimateVsize,
  parseBitcoinUri,
  parseBtcAmount,
  planPayment,
  readWalletUtxos,
  signPayment,
  utxoId
} from '../src/fabric/bitcoinPayment';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('../src/utils/loadFabricPassport');

const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const NET = 'regtest';
const PAY_TO = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';

describe('bitcoinPayment', function () {
  describe('bitcoin: URIs (BIP21)', function () {
    it('reads address, amount, label, message, and offers', function () {
      const r = parseBitcoinUri(`bitcoin:${PAY_TO}?amount=0.0015&label=Field%20Ops&message=Hull+repairs&pj=https://hub.example/pj&lightning=lnbcrt1x&foo=bar`, NET);
      assert.ok(r.ok, r.ok ? '' : r.error);
      if (!r.ok) return;
      assert.strictEqual(r.address, PAY_TO);
      assert.strictEqual(r.amountSats, 150000);
      assert.strictEqual(r.label, 'Field Ops');
      assert.strictEqual(r.message, 'Hull repairs');
      assert.strictEqual(r.payjoin, 'https://hub.example/pj');
      assert.strictEqual(r.lightning, 'lnbcrt1x');
      assert.deepStrictEqual(r.extra, { foo: 'bar' });
    });

    it('takes a bare address, upper-case bech32, and any scheme case', function () {
      const bare = parseBitcoinUri(PAY_TO, NET);
      assert.ok(bare.ok && bare.amountSats === null);
      const upper = parseBitcoinUri(`BITCOIN:${PAY_TO.toUpperCase()}?AMOUNT=1`, NET);
      assert.ok(upper.ok);
      assert.strictEqual(upper.ok && upper.address, PAY_TO);
      assert.strictEqual(upper.ok && upper.amountSats, 100000000);
    });

    it('refuses required parameters, bad amounts, repeats, and other networks', function () {
      assert.match((parseBitcoinUri(`bitcoin:${PAY_TO}?req-somethingnew=1`, NET) as any).error, /requires "somethingnew"/);
      for (const amount of ['1e-3', '-1', '0', '0.000000001', 'abc', '21000001']) {
        assert.strictEqual(parseBitcoinUri(`bitcoin:${PAY_TO}?amount=${amount}`, NET).ok, false, amount);
      }
      assert.match((parseBitcoinUri(`bitcoin:${PAY_TO}?amount=1&amount=2`, NET) as any).error, /repeats/);
      assert.match((parseBitcoinUri('bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', NET) as any).error, /mainnet/);
      assert.match((parseBitcoinUri('bitcoin:nope', NET) as any).error, /not a valid/);
      assert.strictEqual(parseBitcoinUri('', NET).ok, false);
    });

    it('writes receive URIs and amounts', function () {
      assert.strictEqual(buildBitcoinUri({ address: PAY_TO }), `bitcoin:${PAY_TO}`);
      assert.strictEqual(
        buildBitcoinUri({ address: PAY_TO, amountSats: 150000, label: 'Field Ops', message: 'a&b' }),
        `bitcoin:${PAY_TO}?amount=0.0015&label=Field%20Ops&message=a%26b`
      );
      assert.strictEqual(btcAmount(100000000), '1');
      assert.strictEqual(btcAmount(1), '0.00000001');
      assert.strictEqual(parseBtcAmount('0.00000001'), 1);
      const round = parseBitcoinUri(buildBitcoinUri({ address: PAY_TO, amountSats: 12345, label: 'x y' }), NET);
      assert.ok(round.ok && round.amountSats === 12345 && round.label === 'x y');
    });
  });

  describe('coins, plans, and signing', function () {
    let master: string;
    let segwitPath: string;
    let xpub: string;
    let utxos: ReturnType<typeof readWalletUtxos>;

    before(function () {
      if (!core.accountKeys) this.skip();
      master = core.accountKeys.importSeed(PHRASE);
      const account = core.accountKeys.deriveAccount(master, { account: 0, network: NET });
      segwitPath = account.wallet.segwit.path;
      xpub = account.wallet.segwit.xpub;
      const coin = (chain: number, index: number, sats: number, height: number | null, n: number) => {
        const address = deriveWalletAddress(xpub, NET, chain, index) as string;
        return {
          txid: String(n).repeat(64).slice(0, 64),
          vout: n,
          amountSats: sats,
          scriptPubKey: Buffer.from(bitcoin.address.toOutputScript(address, bitcoin.networks.regtest)).toString('hex'),
          desc: `wpkh([deadbeef/${chain}/${index}]02${'00'.repeat(32)})#abcd`,
          height,
          account: 'segwit',
          script: 'wpkh'
        };
      };
      // The descriptor pubkey above is a placeholder; real rows name the key, so drop it here.
      const rows = [coin(0, 0, 50000, 101, 1), coin(0, 3, 120000, 102, 2), coin(1, 0, 8000, null, 3)]
        .map((r) => ({ ...r, desc: r.desc.replace(/02(00)+/, '') }));
      rows.push({ ...rows[0], txid: 'f'.repeat(64), vout: 9, script: 'pkh', desc: 'pkh([deadbeef/0/1])', scriptPubKey: '76a914' + '00'.repeat(20) + '88ac' } as any);
      utxos = readWalletUtxos(rows, NET);
    });

    it('reads key origins from descriptors', function () {
      assert.deepStrictEqual(descriptorPath(`wpkh([73c5da0a/0/5]02${'ab'.repeat(32)})#x`), { chain: 0, index: 5, pubkey: '02' + 'ab'.repeat(32) });
      assert.deepStrictEqual(descriptorPath("wpkh([73c5da0a/84'/1'/0'/1/7]03" + 'cd'.repeat(32) + ')'), { chain: 1, index: 7, pubkey: '03' + 'cd'.repeat(32) });
      assert.strictEqual(descriptorPath('wpkh(xpub/0/*)'), null);
      assert.strictEqual(descriptorPath("wpkh([73c5da0a/0'/5'])"), null);
    });

    it('lists coins largest first and marks what can be spent', function () {
      assert.deepStrictEqual(utxos.map((u) => u.amountSats), [120000, 50000, 50000, 8000]);
      assert.strictEqual(utxos.filter((u) => u.spendable).length, 3);
      assert.strictEqual(utxos.find((u) => u.script === 'pkh')!.spendable, false);
      assert.strictEqual(utxos[0].address, deriveReceiveAddress(xpub, NET, 3));
      assert.deepStrictEqual(readWalletUtxos([{ txid: 'zz' }, null, { txid: 'a'.repeat(64), vout: 0, amountSats: 0, scriptPubKey: '00' }], NET), []);
    });

    it('plans automatically (largest first) with change, and signs it', function () {
      const change = deriveWalletAddress(xpub, NET, 1, 4) as string;
      const r = planPayment({ network: NET, utxos, address: PAY_TO, amountSats: 100000, feeRate: 2, changeAddress: change });
      assert.ok(r.ok, r.ok ? '' : r.error);
      if (!r.ok) return;
      const { plan } = r;
      assert.deepStrictEqual(plan.inputs.map((u) => u.amountSats), [120000]);
      assert.strictEqual(plan.outputs.length, 2);
      assert.strictEqual(plan.feeSats, Math.ceil(estimateVsize(1, [Buffer.alloc(22), Buffer.alloc(22)]) * 2));
      assert.strictEqual(plan.inputSats, plan.sendSats + plan.changeSats + plan.feeSats);

      const signed = signPayment(plan, master, { segwit: segwitPath });
      const tx = bitcoin.Transaction.fromHex(signed.hex);
      assert.strictEqual(tx.getId(), signed.txid);
      assert.strictEqual(tx.ins.length, 1);
      assert.strictEqual(tx.ins[0].sequence, 0xfffffffd);
      assert.strictEqual(bitcoin.address.fromOutputScript(tx.outs[0].script, bitcoin.networks.regtest), PAY_TO);
      assert.strictEqual(Number(tx.outs[0].value), 100000);
      assert.strictEqual(bitcoin.address.fromOutputScript(tx.outs[1].script, bitcoin.networks.regtest), change);
      // The estimate never under-prices the real size.
      assert.ok(signed.vsize <= plan.vsize, `${signed.vsize} <= ${plan.vsize}`);
      assert.ok(signed.feeRate >= 2);
    });

    it('honours coin control, send max, and dust change', function () {
      const change = deriveWalletAddress(xpub, NET, 1, 4) as string;
      const picked = [utxos[1], utxos[3]].map(utxoId);
      const cc = planPayment({ network: NET, utxos, selected: picked, address: PAY_TO, amountSats: 10000, feeRate: 1, changeAddress: change });
      assert.ok(cc.ok && cc.plan.coinControl && cc.plan.inputs.length === 2);
      assert.ok(cc.ok && cc.plan.warnings.some((w) => /not confirmed/.test(w)));

      const max = planPayment({ network: NET, utxos, address: PAY_TO, amountSats: null, sendMax: true, feeRate: 1, changeAddress: change });
      assert.ok(max.ok);
      if (!max.ok) return;
      assert.strictEqual(max.plan.outputs.length, 1);
      assert.strictEqual(max.plan.inputs.length, 3);
      assert.strictEqual(max.plan.sendSats + max.plan.feeSats, 178000);
      const signedMax = signPayment(max.plan, master, { segwit: segwitPath });
      assert.strictEqual(bitcoin.Transaction.fromHex(signedMax.hex).ins.length, 3);

      // Change below the dust limit goes to the fee instead.
      const noChangeFee = Math.ceil(estimateVsize(1, [Buffer.alloc(22)]) * 1);
      const dusty = planPayment({ network: NET, utxos, selected: [utxoId(utxos[0])], address: PAY_TO, amountSats: 120000 - noChangeFee - 100, feeRate: 1, changeAddress: change });
      assert.ok(dusty.ok);
      if (!dusty.ok) return;
      assert.strictEqual(dusty.plan.outputs.length, 1);
      assert.strictEqual(dusty.plan.dustToFee, 100);
      assert.ok(dusty.plan.warnings.some((w) => /too small to keep/.test(w)));
      assert.ok(100 < DUST_SATS);
    });

    it('refuses bad plans, and coins that are not this account\'s', function () {
      const change = deriveWalletAddress(xpub, NET, 1, 4) as string;
      const base = { network: NET, utxos, address: PAY_TO, feeRate: 1, changeAddress: change };
      assert.match((planPayment({ ...base, amountSats: 10_000_000 }) as any).error, /Not enough funds/);
      assert.match((planPayment({ ...base, amountSats: 100 }) as any).error, /dust/);
      assert.match((planPayment({ ...base, amountSats: 1000, feeRate: 0 }) as any).error, /at least 1/);
      assert.match((planPayment({ ...base, amountSats: 1000, address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' }) as any).error, /valid address/);
      assert.match((planPayment({ ...base, amountSats: 1000, selected: ['f'.repeat(64) + ':9'] }) as any).error, /cannot be spent/);

      const r = planPayment({ ...base, amountSats: 1000 });
      assert.ok(r.ok);
      if (!r.ok) return;
      const other = core.accountKeys.importSeed(core.accountKeys.generateMnemonic(128));
      assert.throws(() => signPayment(r.plan, other, { segwit: segwitPath }), /does not belong/);
    });
  });
});
