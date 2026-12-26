'use strict';

/**
 * QR code encoder (ISO/IEC 18004) for the Receive screen: byte mode,
 * error-correction level M, versions 1–40. Self-contained so Passport, a
 * wallet, takes on no QR dependency; `tests/qrCode.unit.ts` checks it module
 * for module against reference symbols.
 *
 * Follows the structure of Project Nayuki's QR Code generator (MIT).
 */

/** Error-correction blocks per version at level M (index = version - 1). */
const M_BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49];
/** Error-correction codewords in total per version at level M. */
const M_EC_CODEWORDS = [10, 16, 26, 36, 48, 64, 72, 88, 110, 130, 150, 176, 198, 216, 240, 280, 308, 338, 364, 416, 442, 476, 504, 560, 588, 644, 700, 728, 784, 812, 868, 924, 980, 1036, 1064, 1120, 1204, 1260, 1316, 1372];
/** Format bits for level M. */
const M_FORMAT_BITS = 0;

export type QrMatrix = boolean[][];

export interface QrCode {
  version: number;
  mask: number;
  size: number;
  /** `modules[y][x]`, true = dark. */
  modules: QrMatrix;
}

/** Codewords (data + EC) a version holds. */
function rawCodewords (version: number): number {
  let bits = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    bits -= (25 * align - 10) * align - 55;
    if (version >= 7) bits -= 36;
  }
  return Math.floor(bits / 8);
}

function dataCodewords (version: number): number {
  return rawCodewords(version) - M_EC_CODEWORDS[version - 1];
}

function alignmentPositions (version: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const out = [6];
  for (let pos = version * 4 + 10; out.length < count; pos -= step) out.splice(1, 0, pos);
  return out;
}

// GF(256) with the QR polynomial 0x11D.
function gfMul (x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11D);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xFF;
}

function rsDivisor (degree: number): number[] {
  const result = new Array(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = gfMul(result[j], root);
      if (j + 1 < result.length) result[j] ^= result[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return result;
}

function rsRemainder (data: number[], divisor: number[]): number[] {
  const result = new Array(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ (result.shift() as number);
    result.push(0);
    divisor.forEach((coef, i) => { result[i] ^= gfMul(coef, factor); });
  }
  return result;
}

/** Data codewords split into blocks, EC added, interleaved. */
function addEcAndInterleave (data: number[], version: number): number[] {
  const numBlocks = M_BLOCKS[version - 1];
  const ecLen = M_EC_CODEWORDS[version - 1] / numBlocks;
  const raw = rawCodewords(version);
  const numShort = numBlocks - (raw % numBlocks);
  const shortLen = Math.floor(raw / numBlocks);
  const divisor = rsDivisor(ecLen);
  const blocks: number[][] = [];
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const len = shortLen - ecLen + (i < numShort ? 0 : 1);
    const dat = data.slice(k, k + len);
    k += len;
    const ec = rsRemainder(dat, divisor);
    if (i < numShort) dat.push(0); // placeholder so every block has the same length
    blocks.push(dat.concat(ec));
  }
  const out: number[] = [];
  for (let i = 0; i < blocks[0].length; i++) {
    blocks.forEach((block, j) => {
      if (i !== shortLen - ecLen || j >= numShort) out.push(block[i]);
    });
  }
  return out;
}

function encodeData (bytes: Uint8Array, version: number): number[] {
  const bits: number[] = [];
  const put = (value: number, len: number) => { for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
  put(0x4, 4); // byte mode
  put(bytes.length, version <= 9 ? 8 : 16);
  bytes.forEach((b) => put(b, 8));
  const capacity = dataCodewords(version) * 8;
  put(0, Math.min(4, capacity - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xEC; bits.length < capacity; pad ^= 0xEC ^ 0x11) put(pad, 8);
  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  return out;
}

function chooseVersion (length: number): number {
  for (let v = 1; v <= 40; v++) {
    const needed = 4 + (v <= 9 ? 8 : 16) + 8 * length;
    if (needed <= dataCodewords(v) * 8) return v;
  }
  throw new RangeError('Too much data for a QR code.');
}

function maskBit (mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: throw new RangeError('mask must be 0–7');
  }
}

class Symbol {
  readonly size: number;
  readonly modules: boolean[][];
  readonly fn: boolean[][];

  constructor (readonly version: number) {
    this.size = version * 4 + 17;
    this.modules = Array.from({ length: this.size }, () => new Array(this.size).fill(false));
    this.fn = Array.from({ length: this.size }, () => new Array(this.size).fill(false));
  }

  set (x: number, y: number, dark: boolean) {
    this.modules[y][x] = dark;
    this.fn[y][x] = true;
  }

  drawFunctionPatterns () {
    const { size } = this;
    for (let i = 0; i < size; i++) {
      this.set(6, i, i % 2 === 0);
      this.set(i, 6, i % 2 === 0);
    }
    this.finder(3, 3);
    this.finder(size - 4, 3);
    this.finder(3, size - 4);
    const align = alignmentPositions(this.version);
    const n = align.length;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        if (!((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0))) this.alignment(align[i], align[j]);
      }
    }
    this.drawFormat(0); // reserve; drawn again with the real mask
    this.drawVersion();
  }

  finder (x: number, y: number) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        const xx = x + dx;
        const yy = y + dy;
        if (xx >= 0 && xx < this.size && yy >= 0 && yy < this.size) this.set(xx, yy, dist !== 2 && dist !== 4);
      }
    }
  }

  alignment (x: number, y: number) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) this.set(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }

  drawFormat (mask: number) {
    const data = (M_FORMAT_BITS << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((data << 10) | rem) ^ 0x5412;
    const bit = (i: number) => ((bits >>> i) & 1) !== 0;
    const { size } = this;
    for (let i = 0; i <= 5; i++) this.set(8, i, bit(i));
    this.set(8, 7, bit(6));
    this.set(8, 8, bit(7));
    this.set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) this.set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) this.set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) this.set(8, size - 15 + i, bit(i));
    this.set(8, size - 8, true); // dark module
  }

  drawVersion () {
    if (this.version < 7) return;
    let rem = this.version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
    const bits = (this.version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0;
      const a = this.size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      this.set(a, b, dark);
      this.set(b, a, dark);
    }
  }

  drawCodewords (codewords: number[]) {
    let i = 0;
    const { size } = this;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? size - 1 - vert : vert;
          if (!this.fn[y][x] && i < codewords.length * 8) {
            this.modules[y][x] = ((codewords[i >>> 3] >>> (7 - (i & 7))) & 1) !== 0;
            i++;
          }
        }
      }
    }
  }

  applyMask (mask: number) {
    for (let y = 0; y < this.size; y++) {
      for (let x = 0; x < this.size; x++) {
        if (!this.fn[y][x] && maskBit(mask, x, y)) this.modules[y][x] = !this.modules[y][x];
      }
    }
  }

  /** Penalty score (ISO/IEC 18004 §7.8.3). */
  penalty (): number {
    const { size, modules } = this;
    let result = 0;
    const lineRuns = (get: (i: number) => boolean) => {
      let score = 0;
      let run = 1;
      for (let i = 1; i <= size; i++) {
        if (i < size && get(i) === get(i - 1)) {
          run++;
        } else {
          if (run >= 5) score += 3 + (run - 5);
          run = 1;
        }
      }
      return score;
    };
    const finderLike = (get: (i: number) => boolean) => {
      let score = 0;
      const pattern = [true, false, true, true, true, false, true];
      for (let i = 0; i + 7 <= size; i++) {
        if (!pattern.every((p, k) => get(i + k) === p)) continue;
        const lightBefore = i >= 4 && [1, 2, 3, 4].every((k) => !get(i - k));
        const lightAfter = i + 11 <= size && [7, 8, 9, 10].every((k) => !get(i + k));
        const edgeBefore = i < 4 && Array.from({ length: i }, (_, k) => k).every((k) => !get(k));
        const edgeAfter = i + 11 > size && Array.from({ length: size - i - 7 }, (_, k) => i + 7 + k).every((k) => !get(k));
        if (lightBefore || lightAfter || edgeBefore || edgeAfter) score += 40;
      }
      return score;
    };
    for (let y = 0; y < size; y++) {
      result += lineRuns((x) => modules[y][x]);
      result += finderLike((x) => modules[y][x]);
    }
    for (let x = 0; x < size; x++) {
      result += lineRuns((y) => modules[y][x]);
      result += finderLike((y) => modules[y][x]);
    }
    for (let y = 0; y < size - 1; y++) {
      for (let x = 0; x < size - 1; x++) {
        const c = modules[y][x];
        if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) result += 3;
      }
    }
    let dark = 0;
    modules.forEach((row) => row.forEach((m) => { if (m) dark++; }));
    const total = size * size;
    result += Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10;
    return result;
  }
}

/**
 * Encode `text` (UTF-8) as a QR code at level M.
 * @param options.mask Force a mask (0–7); by default the lowest-penalty one.
 */
export function encodeQr (text: string, options: { mask?: number; minVersion?: number } = {}): QrCode {
  const bytes = new TextEncoder().encode(String(text));
  const version = Math.max(chooseVersion(bytes.length), options.minVersion || 1);
  const codewords = addEcAndInterleave(encodeData(bytes, version), version);

  const build = (mask: number) => {
    const s = new Symbol(version);
    s.drawFunctionPatterns();
    s.drawCodewords(codewords);
    s.applyMask(mask);
    s.drawFormat(mask);
    return s;
  };

  let best: Symbol | null = null;
  let bestMask = 0;
  if (options.mask != null) {
    bestMask = options.mask;
    best = build(bestMask);
  } else {
    let bestScore = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      const s = build(mask);
      const score = s.penalty();
      if (score < bestScore) {
        bestScore = score;
        best = s;
        bestMask = mask;
      }
    }
  }
  const symbol = best as Symbol;
  return {
    version, mask: bestMask, size: symbol.size, modules: symbol.modules
  };
}

/**
 * SVG path data for the dark modules, one unit per module, offset by a
 * `quiet`-module border (the spec asks for 4).
 */
export function qrSvgPath (qr: QrCode, quiet = 4): string {
  const parts: string[] = [];
  qr.modules.forEach((row, y) => {
    let x = 0;
    while (x < qr.size) {
      if (!row[x]) { x++; continue; }
      let run = 1;
      while (x + run < qr.size && row[x + run]) run++;
      parts.push(`M${x + quiet} ${y + quiet}h${run}v1h-${run}z`);
      x += run;
    }
  });
  return parts.join('');
}
