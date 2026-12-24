/**
 * Bounded raw DEFLATE inflate for inbound bitchat1 frames.
 * Never emits compressed bytes. Optional zlib wrapper is accepted on decode only.
 */

const WINDOW = 32768;
const RATIO_MAX = 1032;

const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83,
  99, 115, 131, 163, 195, 227, 258,
];
const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5,
  5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769,
  1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11,
  11, 12, 12, 13, 13,
];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

type Huff = { counts: number[]; symbols: number[] };

function buildHuff(lengths: number[]): Huff | null {
  const counts = new Array<number>(16).fill(0);
  for (const len of lengths) {
    if (len < 0 || len > 15) return null;
    if (len > 0) counts[len]! += 1;
  }
  const offsets = new Array<number>(16).fill(0);
  for (let i = 1; i < 15; i++) {
    offsets[i + 1] = offsets[i]! + counts[i]!;
  }
  const symbols = new Array<number>(lengths.length).fill(0);
  for (let sym = 0; sym < lengths.length; sym++) {
    const len = lengths[sym]!;
    if (len > 0) {
      symbols[offsets[len]!] = sym;
      offsets[len]! += 1;
    }
  }
  return { counts, symbols };
}

class BitReader {
  private bitBuf = 0;
  private bitCnt = 0;
  pos = 0;
  constructor(private readonly src: Uint8Array) {}

  bits(n: number): number | null {
    while (this.bitCnt < n) {
      if (this.pos >= this.src.length) return null;
      this.bitBuf |= this.src[this.pos]! << this.bitCnt;
      this.pos += 1;
      this.bitCnt += 8;
    }
    const v = this.bitBuf & ((1 << n) - 1);
    this.bitBuf >>= n;
    this.bitCnt -= n;
    return v;
  }

  align(): void {
    this.bitBuf = 0;
    this.bitCnt = 0;
  }

  decode(h: Huff): number | null {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= 15; len++) {
      const bit = this.bits(1);
      if (bit == null) return null;
      code |= bit;
      const count = h.counts[len]!;
      if (code - first < count) {
        return h.symbols[index + (code - first)] ?? null;
      }
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    return null;
  }
}

function fixedLitHuff(): Huff {
  const lengths = new Array<number>(288).fill(0);
  for (let i = 0; i <= 143; i++) lengths[i] = 8;
  for (let i = 144; i <= 255; i++) lengths[i] = 9;
  for (let i = 256; i <= 279; i++) lengths[i] = 7;
  for (let i = 280; i <= 287; i++) lengths[i] = 8;
  return buildHuff(lengths)!;
}

function fixedDistHuff(): Huff {
  return buildHuff(new Array<number>(32).fill(5))!;
}

function inflateRaw(src: Uint8Array, out: Uint8Array): boolean {
  const br = new BitReader(src);
  let outPos = 0;
  let last = false;
  while (!last) {
    const bfinal = br.bits(1);
    const btype = br.bits(2);
    if (bfinal == null || btype == null) return false;
    last = bfinal === 1;
    if (btype === 0) {
      br.align();
      if (br.pos + 4 > src.length) return false;
      const len = src[br.pos]! | (src[br.pos + 1]! << 8);
      const nlen = src[br.pos + 2]! | (src[br.pos + 3]! << 8);
      br.pos += 4;
      if ((len ^ 0xffff) !== nlen) return false;
      if (br.pos + len > src.length) return false;
      if (outPos + len > out.length) return false;
      out.set(src.subarray(br.pos, br.pos + len), outPos);
      br.pos += len;
      outPos += len;
      continue;
    }
    let lit: Huff;
    let dist: Huff;
    if (btype === 1) {
      lit = fixedLitHuff();
      dist = fixedDistHuff();
    } else if (btype === 2) {
      const hlitBits = br.bits(5);
      const hdistBits = br.bits(5);
      const hclenBits = br.bits(4);
      if (hlitBits == null || hdistBits == null || hclenBits == null) return false;
      const hlit = hlitBits + 257;
      const hdist = hdistBits + 1;
      const hclen = hclenBits + 4;
      if (hlit > 286 || hdist > 32) return false;
      const clLens = new Array<number>(19).fill(0);
      for (let i = 0; i < hclen; i++) {
        const v = br.bits(3);
        if (v == null) return false;
        clLens[CL_ORDER[i]!] = v;
      }
      const clHuff = buildHuff(clLens);
      if (!clHuff) return false;
      const lens: number[] = [];
      while (lens.length < hlit + hdist) {
        const sym = br.decode(clHuff);
        if (sym == null) return false;
        if (sym <= 15) {
          lens.push(sym);
        } else if (sym === 16) {
          if (lens.length === 0) return false;
          const extra = br.bits(2);
          if (extra == null) return false;
          const repeat = extra + 3;
          const prev = lens[lens.length - 1]!;
          for (let i = 0; i < repeat; i++) lens.push(prev);
        } else if (sym === 17) {
          const extra = br.bits(3);
          if (extra == null) return false;
          const repeat = extra + 3;
          for (let i = 0; i < repeat; i++) lens.push(0);
        } else if (sym === 18) {
          const extra = br.bits(7);
          if (extra == null) return false;
          const repeat = extra + 11;
          for (let i = 0; i < repeat; i++) lens.push(0);
        } else {
          return false;
        }
        if (lens.length > hlit + hdist) return false;
      }
      const litH = buildHuff(lens.slice(0, hlit));
      const distH = buildHuff(lens.slice(hlit));
      if (!litH || !distH) return false;
      lit = litH;
      dist = distH;
    } else {
      return false;
    }

    while (true) {
      const sym = br.decode(lit);
      if (sym == null) return false;
      if (sym < 256) {
        if (outPos >= out.length) return false;
        out[outPos++] = sym;
        continue;
      }
      if (sym === 256) break;
      const lenIdx = sym - 257;
      if (lenIdx < 0 || lenIdx >= LENGTH_BASE.length) return false;
      const extraLen = LENGTH_EXTRA[lenIdx]!;
      const extraLenVal = extraLen ? br.bits(extraLen) : 0;
      if (extraLenVal == null) return false;
      const length = LENGTH_BASE[lenIdx]! + extraLenVal;
      const distSym = br.decode(dist);
      if (distSym == null || distSym >= DIST_BASE.length) return false;
      const extraDist = DIST_EXTRA[distSym]!;
      const extraDistVal = extraDist ? br.bits(extraDist) : 0;
      if (extraDistVal == null) return false;
      const distance = DIST_BASE[distSym]! + extraDistVal;
      if (distance < 1 || distance > WINDOW || distance > outPos) return false;
      if (outPos + length > out.length) return false;
      for (let i = 0; i < length; i++) {
        out[outPos] = out[outPos - distance]!;
        outPos += 1;
      }
    }
  }
  return outPos === out.length;
}

function stripZlibWrapper(stream: Uint8Array): Uint8Array {
  if (stream.length < 6) return stream;
  const cmf = stream[0]!;
  const flg = stream[1]!;
  if (cmf !== 0x78) return stream;
  if (((cmf << 8) + flg) % 31 !== 0) return stream;
  if ((cmf & 0x0f) !== 8) return stream;
  // Skip the 2-byte zlib header and ignore the trailing 4-byte Adler-32.
  if (stream.length < 6) return stream;
  return stream.subarray(2, stream.length - 4);
}

/**
 * Inflate a DEFLATE stream into exactly originalSize bytes.
 * Returns null on truncation, overflow, ratio, or ceiling failure.
 */
export function inflateRawDeflateBounded(
  stream: Uint8Array,
  originalSize: number,
  typeCeiling: number,
): Uint8Array | null {
  if (!(originalSize >= 1) || originalSize > typeCeiling) return null;
  if (stream.length <= 0) return null;
  if (originalSize > stream.length * RATIO_MAX) return null;
  const raw = stripZlibWrapper(stream);
  if (raw.length <= 0) return null;
  const out = new Uint8Array(originalSize);
  try {
    if (!inflateRaw(raw, out)) return null;
  } catch {
    return null;
  }
  return out;
}
