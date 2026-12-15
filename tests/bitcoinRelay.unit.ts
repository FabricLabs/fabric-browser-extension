'use strict';

/**
 * Talking to the node about a signed payment: a refusal is told apart from a
 * relay whose outcome is unknown, and a node that stalls mid-answer is cut
 * off by the request deadline.
 */

import assert from 'assert';
import { fetchJson, relaySignedTransaction } from '../src/fabric/bitcoinService';

type FakeFetch = (url: string, init: RequestInit) => Promise<any>;

describe('bitcoin relay', function () {
  const realFetch = (globalThis as any).fetch;
  const useFetch = (fake: FakeFetch) => { (globalThis as any).fetch = fake; };
  const answer = (status: number, body: unknown) => async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (body === undefined) throw new SyntaxError('Unexpected end of JSON input');
      return body;
    }
  });

  afterEach(function () {
    (globalThis as any).fetch = realFetch;
  });

  it('reports a relayed payment with its txid', async function () {
    useFetch(answer(200, { jsonrpc: '2.0', result: { status: 'success', txid: 'ab'.repeat(32) } }));
    assert.deepStrictEqual(await relaySignedTransaction('http://node', '00'), { ok: true, txid: 'ab'.repeat(32) });
  });

  it('calls it rejected when the node answers no', async function () {
    useFetch(answer(200, { jsonrpc: '2.0', result: { status: 'error', message: 'bad-txns-inputs-missingorspent' } }));
    assert.deepStrictEqual(await relaySignedTransaction('http://node', '00'), { ok: false, outcome: 'rejected', error: 'bad-txns-inputs-missingorspent' });
    useFetch(answer(500, { jsonrpc: '2.0', error: { message: 'Broadcast requires an admin token' } }));
    const r = await relaySignedTransaction('http://node', '00');
    assert.ok(!r.ok && r.outcome === 'rejected' && /admin token/.test(r.error));
  });

  it('calls it unknown when no clear answer comes back', async function () {
    useFetch(async () => { throw new TypeError('Failed to fetch'); });
    const dropped = await relaySignedTransaction('http://node', '00');
    assert.ok(!dropped.ok && dropped.outcome === 'unknown');
    useFetch(answer(502, undefined));
    const gateway = await relaySignedTransaction('http://node', '00');
    assert.ok(!gateway.ok && gateway.outcome === 'unknown' && /HTTP 502/.test(gateway.error));
    useFetch(answer(200, { jsonrpc: '2.0', result: null }));
    const empty = await relaySignedTransaction('http://node', '00');
    assert.ok(!empty.ok && empty.outcome === 'unknown');
  });

  it('keeps the deadline running while the body is read', async function () {
    let aborted = false;
    useFetch(async (_url, init) => ({
      ok: true,
      status: 200,
      // Headers arrived; the body never finishes unless the request is aborted.
      json: () => new Promise((_resolve, reject) => {
        (init.signal as AbortSignal).addEventListener('abort', () => {
          aborted = true;
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      })
    }));
    const started = Date.now();
    await assert.rejects(fetchJson('http://node/slow', { method: 'POST' }, 50), /aborted/);
    assert.ok(aborted);
    assert.ok(Date.now() - started < 2000);
  });
});
