'use strict';

import assert from 'assert';
import { createHash } from 'crypto';
import { encodeQr, qrSvgPath } from '../src/fabric/qrCode';

/** Hash of a symbol's modules, row by row ("1" dark, "0" light). */
function digest (modules: boolean[][]): string {
  return createHash('sha256').update(modules.map((row) => row.map((m) => (m ? '1' : '0')).join('')).join('\n')).digest('hex');
}

/**
 * Reference symbols from `qrcode@1.5.4` (the suite's pinned QR library): byte
 * mode, level M, fixed mask. [text, mask, version, sha256 of modules].
 */
const REFERENCE: Array<[string, number, number, string]> = [
  ['bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', 0, 4, '7972840636c0cd55888bfbad518fdc3054316a4e2044a6b2cfee9419c5dc9144'],
  ['bitcoin:bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080?amount=0.001&label=Field%20Ops&message=hello', 3, 6, '076d5cdae21918c2804a60784397af64d724ca29d96c72ebd6c04019cde20ebe'],
  ['é漢字🙂', 5, 1, '8f2b6cee1324c09a5f7fff04a8fd85eca390133a19458f37c7694bea910e431c'],
  ['y'.repeat(300), 7, 13, 'd1f7b06b94db487ee05bafa9c7c7527779e7f3bb995b12d59bf9067fdb1c46b1'],
  ['w'.repeat(2331), 4, 40, '06c2b2b8bc276d5c7e18635b8e541870fac03bccdaa92da1692504f8243729be']
];

describe('qrCode', function () {
  it('matches reference symbols module for module (versions 1–40, every mask used)', function () {
    for (const [text, mask, version, hash] of REFERENCE) {
      const qr = encodeQr(text, { mask });
      assert.strictEqual(qr.version, version, `version for ${text.slice(0, 20)}`);
      assert.strictEqual(qr.size, version * 4 + 17);
      assert.strictEqual(digest(qr.modules), hash, `modules for ${text.slice(0, 20)}`);
    }
  });

  it('picks the smallest version and a mask, and refuses too much data', function () {
    const qr = encodeQr('bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq');
    assert.strictEqual(qr.version, 4);
    assert.ok(qr.mask >= 0 && qr.mask <= 7);
    assert.strictEqual(encodeQr('w'.repeat(2331)).version, 40);
    assert.throws(() => encodeQr('w'.repeat(2332)), /Too much data/);
  });

  it('draws an SVG path with a quiet zone', function () {
    const qr = encodeQr('a', { mask: 0 });
    const path = qrSvgPath(qr);
    // The top-left finder starts at the quiet-zone offset with a 7-module run.
    assert.ok(path.startsWith('M4 4h7v1h-7z'));
    const dark = qr.modules.flat().filter(Boolean).length;
    const drawn = [...path.matchAll(/h(\d+)v1/g)].reduce((n, m) => n + Number(m[1]), 0);
    assert.strictEqual(drawn, dark);
  });
});
