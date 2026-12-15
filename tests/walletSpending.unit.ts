'use strict';

/**
 * Spending from a Passport wallet account, end to end on regtest keys:
 * coin selection, change, fees, signing, and the address hygiene around it
 * (fresh change every payment, no address used twice, coins of a pending
 * payment held, reused addresses emptied together).
 */

import assert from 'assert';
import * as bitcoin from 'bitcoinjs-lib';
import { deriveWalletAddress } from '../src/fabric/bitcoinService';
import {
  DUST_SATS,
  P2WPKH_INPUT_VBYTES,
  estimateVsize,
  groupByScript,
  isEconomical,
  parseSatsInput,
  planPayment,
  readWalletUtxos,
  selectExactMatch,
  signPayment,
  utxoId,
  type PaymentPlan,
  type WalletUtxo
} from '../src/fabric/bitcoinPayment';
import {
  addPendingSpend,
  claimChangeIndex,
  emptyAddressBook,
  peekChangeIndex,
  prunePendingSpends,
  reservedCoins,
  walletIdFor,
  type WalletAddressBook
} from '../src/utils/walletAddressBook';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('../src/utils/loadFabricPassport');

const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const NET = 'regtest';
const REGTEST = bitcoin.networks.regtest;
const PAY_TO = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
const P2WPKH = Buffer.alloc(22);

describe('wallet spending', function () {
  let master: string;
  let segwitPath: string;
  let xpub: string;
  let txSeq = 0;

  /** A coin this account holds at `chain/index`, as the node's scan reports it. */
  const coin = (chain: number, index: number, sats: number, height: number | null = 200): Record<string, unknown> => {
    const address = deriveWalletAddress(xpub, NET, chain, index) as string;
    txSeq += 1;
    return {
      txid: txSeq.toString(16).padStart(64, '0'),
      vout: txSeq % 4,
      amountSats: sats,
      scriptPubKey: Buffer.from(bitcoin.address.toOutputScript(address, REGTEST)).toString('hex'),
      desc: `wpkh([deadbeef/${chain}/${index}])`,
      height,
      account: 'segwit',
      script: 'wpkh'
    };
  };
  const wallet = (...rows: Array<Record<string, unknown>>): WalletUtxo[] => readWalletUtxos(rows, NET);
  const change = (index: number) => deriveWalletAddress(xpub, NET, 1, index) as string;
  const sign = (plan: PaymentPlan) => signPayment(plan, master, { segwit: segwitPath });
  const outAddress = (out: { script: Uint8Array }) => bitcoin.address.fromOutputScript(Buffer.from(out.script), REGTEST);

  before(function () {
    if (!core.accountKeys) this.skip();
    master = core.accountKeys.importSeed(PHRASE);
    const account = core.accountKeys.deriveAccount(master, { account: 0, network: NET });
    segwitPath = account.wallet.segwit.path;
    xpub = account.wallet.segwit.xpub;
  });

  describe('amounts typed into the form', function () {
    it('takes whole sats only, so exponent input never changes the amount', function () {
      assert.deepStrictEqual(parseSatsInput(''), { ok: true, sats: null });
      assert.deepStrictEqual(parseSatsInput(' 10000 '), { ok: true, sats: 10000 });
      for (const bad of ['1e3', '1000e1', '1.5', '-5', '0', '0x10', '1,000', 'abc']) {
        assert.strictEqual(parseSatsInput(bad).ok, false, bad);
      }
      assert.strictEqual(parseSatsInput(String(21_000_000 * 1e8)).ok, true);
      assert.match((parseSatsInput(String(21_000_000 * 1e8 + 1)) as any).error, /21 million/);
    });
  });

  describe('coin selection', function () {
    it('keeps a funded no-change set when one more coin would cost more than it adds', function () {
      // 11,200 + 500 at 10 sat/vB paying 10,000: the 500-sat coin costs 680 to spend.
      const coins = wallet(coin(0, 0, 11_200), coin(0, 1, 500));
      const r = planPayment({ network: NET, utxos: coins, address: PAY_TO, amountSats: 10_000, feeRate: 10, changeAddress: change(0) });
      assert.ok(r.ok, r.ok ? '' : r.error);
      if (!r.ok) return;
      assert.deepStrictEqual(r.plan.inputs.map((u) => u.amountSats), [11_200]);
      assert.strictEqual(r.plan.outputs.length, 1);
      assert.strictEqual(r.plan.feeSats, 1_200);
      assert.ok(r.plan.warnings.some((w) => /worth less than the fee/.test(w)));
      assert.ok(!isEconomical({ amountSats: 500 }, 10));
      // The signed transaction pays what the plan says.
      const tx = bitcoin.Transaction.fromHex(sign(r.plan).hex);
      assert.strictEqual(tx.outs.length, 1);
      assert.strictEqual(Number(tx.outs[0].value), 10_000);
    });

    it('prefers a set that pays exactly, with no change output', function () {
      // The largest coin alone would need change; 30,000 + 20,000 pays 49,800 with almost nothing over.
      const coins = wallet(coin(0, 0, 80_000), coin(0, 1, 30_000), coin(0, 2, 20_000), coin(0, 3, 5_000));
      const feeRate = 1;
      const amount = 50_000 - Math.ceil(estimateVsize(2, [P2WPKH]) * feeRate) - 20;
      const r = planPayment({ network: NET, utxos: coins, address: PAY_TO, amountSats: amount, feeRate, changeAddress: change(0) });
      assert.ok(r.ok, r.ok ? '' : r.error);
      if (!r.ok) return;
      assert.strictEqual(r.plan.strategy, 'exact');
      assert.deepStrictEqual(r.plan.inputs.map((u) => u.amountSats).sort((a, b) => b - a), [30_000, 20_000]);
      assert.strictEqual(r.plan.changeSats, 0);
      assert.ok(r.plan.dustToFee < DUST_SATS);
    });

    it('finds the lowest-excess exact match and gives up past the window', function () {
      const groups = groupByScript(wallet(coin(0, 0, 10_068), coin(0, 1, 6_068), coin(0, 2, 4_078)));
      const exact = selectExactMatch(groups, 10_000, 50, 1);
      assert.ok(exact);
      assert.deepStrictEqual(exact!.map((g) => g.valueSats), [10_068]);
      assert.strictEqual(selectExactMatch(groups, 10_100, 5, 1), null);
    });

    it('spends every coin at an address together, emptying a reused address', function () {
      const reused = coin(0, 4, 40_000);
      const again = { ...coin(0, 4, 3_000) };
      const coins = wallet(reused, again, coin(0, 5, 35_000));
      const r = planPayment({ network: NET, utxos: coins, address: PAY_TO, amountSats: 38_000, feeRate: 1, changeAddress: change(0) });
      assert.ok(r.ok, r.ok ? '' : r.error);
      if (!r.ok) return;
      const spent = new Set(r.plan.inputs.map((u) => u.scriptPubKey));
      const atReused = coins.filter((u) => u.scriptPubKey === reused.scriptPubKey);
      assert.ok(atReused.every((u) => r.plan.inputs.includes(u)), 'both coins at the reused address are spent');
      assert.strictEqual(spent.size, 1);
    });

    it('warns when chosen coins leave others behind at the same address', function () {
      const a = coin(0, 6, 40_000);
      const coins = wallet(a, { ...coin(0, 6, 9_000) });
      const first = coins.find((u) => u.amountSats === 40_000)!;
      const r = planPayment({ network: NET, utxos: coins, selected: [utxoId(first)], address: PAY_TO, amountSats: 10_000, feeRate: 1, changeAddress: change(0) });
      assert.ok(r.ok && r.plan.warnings.some((w) => /links the two payments/.test(w)));
    });

    it('spends confirmed coins first and unconfirmed ones only when it must', function () {
      const coins = wallet(coin(0, 0, 60_000, null), coin(0, 1, 30_000, 150), coin(0, 2, 25_000, 151));
      const small = planPayment({ network: NET, utxos: coins, address: PAY_TO, amountSats: 40_000, feeRate: 1, changeAddress: change(0) });
      assert.ok(small.ok && small.plan.inputs.every((u) => u.height != null));
      const big = planPayment({ network: NET, utxos: coins, address: PAY_TO, amountSats: 80_000, feeRate: 1, changeAddress: change(0) });
      assert.ok(big.ok && big.plan.inputs.some((u) => u.height == null));
      assert.ok(big.ok && big.plan.warnings.some((w) => /not confirmed/.test(w)));
    });

    it('never spends coins a pending payment holds', function () {
      const coins = wallet(coin(0, 0, 70_000), coin(0, 1, 20_000));
      const held = [utxoId(coins[0])];
      const r = planPayment({ network: NET, utxos: coins, address: PAY_TO, amountSats: 10_000, feeRate: 1, changeAddress: change(0), reserved: held });
      assert.ok(r.ok, r.ok ? '' : r.error);
      assert.ok(r.ok && r.plan.inputs.every((u) => !held.includes(utxoId(u))));
      assert.ok(r.ok && r.plan.warnings.some((w) => /held for a payment/.test(w)));
      assert.match((planPayment({ network: NET, utxos: coins, address: PAY_TO, amountSats: 30_000, feeRate: 1, changeAddress: change(0), reserved: held }) as any).error, /Not enough funds/);
      assert.match((planPayment({ network: NET, utxos: coins, selected: held, address: PAY_TO, amountSats: 10_000, feeRate: 1, changeAddress: change(0), reserved: held }) as any).error, /already spent by a payment/);
      assert.match((planPayment({ network: NET, utxos: coins, address: PAY_TO, amountSats: 10_000, feeRate: 1, changeAddress: change(0), reserved: coins.map(utxoId) }) as any).error, /Every coin is held/);
      // Send max leaves held coins out too.
      const max = planPayment({ network: NET, utxos: coins, address: PAY_TO, amountSats: null, sendMax: true, feeRate: 1, changeAddress: change(0), reserved: held });
      assert.ok(max.ok && max.plan.inputs.length === 1 && max.plan.inputSats === 20_000);
    });

    it('reports when every coin is worth less than its fee', function () {
      const coins = wallet(coin(0, 0, 600), coin(0, 1, 650));
      assert.match((planPayment({ network: NET, utxos: coins, address: PAY_TO, amountSats: 300, feeRate: 10, changeAddress: change(0) }) as any).error, /worth less than the fee/);
      assert.strictEqual(P2WPKH_INPUT_VBYTES * 10, 680);
    });
  });

  describe('addresses are never reused', function () {
    it('refuses a change address that is the recipient or already holds coins', function () {
      const coins = wallet(coin(1, 2, 50_000), coin(0, 0, 50_000));
      const same = planPayment({ network: NET, utxos: coins, address: change(3), amountSats: 10_000, feeRate: 1, changeAddress: change(3) });
      assert.match((same as any).error, /change address is the address you are paying/);
      const held = planPayment({ network: NET, utxos: coins, selected: [utxoId(coins.find((u) => u.chain === 1)!)], address: PAY_TO, amountSats: 10_000, feeRate: 1, changeAddress: change(2) });
      assert.match((held as any).error, /change address already holds coins/);
    });

    it('warns when paying an address of the same account', function () {
      const coins = wallet(coin(0, 0, 50_000));
      const own = deriveWalletAddress(xpub, NET, 0, 7) as string;
      const r = planPayment({ network: NET, utxos: coins, address: own, amountSats: 10_000, feeRate: 1, changeAddress: change(0), ownAddresses: [own] });
      assert.ok(r.ok && r.plan.warnings.some((w) => /same account/.test(w)));
    });

    it('sends two payments with two fresh change addresses and keeps the first one\'s coins out of the second', function () {
      const coins = wallet(coin(0, 0, 100_000), coin(0, 1, 90_000), coin(1, 0, 4_000));
      let book: WalletAddressBook = emptyAddressBook(`${NET}:0`, walletIdFor(xpub));
      const usedChange = coins.filter((u) => u.chain === 1).reduce((n, u) => Math.max(n, (u.index as number) + 1), 0);
      const seen = new Set<string>(coins.map((u) => u.address as string));

      const pay = (amountSats: number) => {
        const index = peekChangeIndex(book, usedChange);
        const r = planPayment({
          network: NET, utxos: coins, address: PAY_TO, amountSats, feeRate: 2, changeAddress: change(index), reserved: reservedCoins(book)
        });
        if (!r.ok) throw new Error(r.error);
        const claimed = claimChangeIndex(book, index, usedChange);
        assert.ok(claimed, 'the reviewed change index is still free');
        book = claimed!;
        const signed = sign(r.plan);
        book = addPendingSpend(book, { txid: signed.txid, inputs: r.plan.inputs.map(utxoId), outcome: 'sent' });
        return { plan: r.plan, signed, index };
      };

      const first = pay(60_000);
      const second = pay(50_000);
      // Change index 0 held coins already, so both payments go past it, each to its own index.
      assert.deepStrictEqual([first.index, second.index], [1, 2]);
      for (const { plan, signed } of [first, second]) {
        const tx = bitcoin.Transaction.fromHex(signed.hex);
        const changeOut = tx.outs.map(outAddress).find((a) => a !== PAY_TO);
        assert.ok(changeOut, 'pays change');
        assert.ok(!seen.has(changeOut!), `change ${changeOut} is a fresh address`);
        seen.add(changeOut!);
        assert.strictEqual(Number(tx.outs.reduce((n, o) => n + Number(o.value), 0)) + plan.feeSats, plan.inputSats);
      }
      const firstIns = new Set(first.plan.inputs.map(utxoId));
      assert.ok(second.plan.inputs.every((u) => !firstIns.has(utxoId(u))), 'no coin is spent twice');
      // A page holding the first review cannot sign with a change index already claimed.
      assert.strictEqual(claimChangeIndex(book, first.index, usedChange), null);
    });

    it('lets held coins go once the chain shows them spent, or after two weeks', function () {
      let book = emptyAddressBook(`${NET}:0`, 'w');
      const a = 'a'.repeat(64);
      const b = 'b'.repeat(64);
      book = addPendingSpend(book, { txid: a, inputs: [`${'1'.repeat(64)}:0`], outcome: 'sent' }, Date.UTC(2026, 11, 1));
      book = addPendingSpend(book, { txid: b, inputs: [`${'2'.repeat(64)}:1`], outcome: 'unknown' }, Date.UTC(2026, 11, 10));
      assert.strictEqual(reservedCoins(book).length, 2);
      // Coin 1… is no longer unspent: payment a confirmed.
      const settled = prunePendingSpends(book, new Set([`${'2'.repeat(64)}:1`]), Date.UTC(2026, 11, 11));
      assert.deepStrictEqual(settled.pending.map((p) => p.txid), [b]);
      // No coin list: only age lets go.
      assert.strictEqual(prunePendingSpends(book, null, Date.UTC(2026, 11, 11)), book);
      assert.deepStrictEqual(prunePendingSpends(book, null, Date.UTC(2026, 11, 20)).pending.map((p) => p.txid), [b]);
    });
  });

  describe('signing', function () {
    it('signs every input with its own key, signals replace-by-fee, and never under-prices the fee', function () {
      const coins = wallet(coin(0, 0, 20_000), coin(0, 9, 15_000), coin(1, 3, 12_000), coin(0, 2, 9_000));
      const r = planPayment({ network: NET, utxos: coins, address: PAY_TO, amountSats: 50_000, feeRate: 3, changeAddress: change(4) });
      assert.ok(r.ok, r.ok ? '' : r.error);
      if (!r.ok) return;
      const signed = sign(r.plan);
      const tx = bitcoin.Transaction.fromHex(signed.hex);
      assert.strictEqual(tx.ins.length, r.plan.inputs.length);
      tx.ins.forEach((input, i) => {
        assert.strictEqual(input.sequence, 0xfffffffd);
        assert.strictEqual(Buffer.from(input.hash).reverse().toString('hex'), r.plan.inputs[i].txid);
        assert.strictEqual(input.witness.length, 2, 'P2WPKH witness: signature + key');
      });
      assert.ok(signed.vsize <= r.plan.vsize);
      assert.ok(signed.feeRate >= 3, `${signed.feeRate} sat/vB`);
      assert.strictEqual(signed.feeSats, r.plan.feeSats);
    });

    it('refuses a coin whose script is not at its claimed path', function () {
      const row = coin(0, 0, 50_000);
      const lying = wallet({ ...row, desc: 'wpkh([deadbeef/0/1])' });
      const r = planPayment({ network: NET, utxos: lying, address: PAY_TO, amountSats: 10_000, feeRate: 1, changeAddress: change(0) });
      assert.ok(r.ok);
      if (!r.ok) return;
      assert.throws(() => sign(r.plan), /does not belong/);
    });
  });
});
