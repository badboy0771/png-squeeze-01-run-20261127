// png-squeeze-01 entry: lossless PNG recompressor.
//
// Pipeline per screenshot (1280x720 RGBA, stored PNG in):
//   1. decode the input PNG to RGBA (decoder adapted from the kit's own
//      program/generator/subject/png.mjs, MIT, make.fun);
//   2. reduce the colour type: palette (<=256 colours, transparent entries
//      first, tried by count and by luminance), grey / grey+alpha when every
//      pixel is grey, RGB when opaque, RGBA otherwise; a single fully
//      transparent value becomes a tRNS key instead of an alpha channel
//      (forms adapted from the kit's generator/subject/scale.mjs, MIT);
//   3. choose filters per row: fixed 0/1/2/4, minimum-sum and fewest-pairs
//      heuristics; every candidate form+filter is screened by a full zlib
//      level 6 run and the smallest wins;
//   4. compress the winner's filtered data twice: zlib level 9 (default and
//      filtered strategies) and an optimal-parsing deflate (hash-chain LZ77
//      + dynamic-programming parse + dynamic Huffman, zopfli-style), and
//      keep the smaller stream.
//
// Deterministic: fixed iteration counts, fixed search limits, no clock,
// no environment reads for variation, no randomness.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------- PNG writing: CRC-32, chunks ----------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- PNG decoding (input is a stored RGBA PNG; general reader) ----------

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

interface Decoded { ok: true; width: number; height: number; rgba: Uint8Array }

function decodePng(bytes: Uint8Array): Decoded {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
      if (data[8] !== 8 || data[12] !== 0) throw new Error('bad IHDR');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error(`unexpected chunk ${type}`);
  }
  if (!header || !ended || idat.length === 0) throw new Error('truncated PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('inflate length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`bad filter ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    if (palette === null) throw new Error('palette PNG without PLTE');
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, rgba };
}

// ---------- Colour-type reduction ----------

interface Colour { rgba: number[]; word: number; count: number }

function wordsOf(rgba: Uint8Array): Uint32Array {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c)! };
  });
  return { opaque, grey, colours };
}

function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteOrder(colours: Colour[], order: string): Colour[] {
  const lum = (c: Colour) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

interface PaletteForm { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array }

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): PaletteForm {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i])!;
  return { plte, trns, indices };
}

// ---------- Filtering ----------

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

type Choice = number | 'minsum' | 'pairs' | 'brute';

function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: Choice, raw = new Uint8Array(height * (width * bpp + 1))): Uint8Array {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- Forms + screening ----------

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: Choice[];
}

const FILTERS = {
  palette: [0] as Choice[],
  // No 'brute' here: per-row brute-force filter weighing costs ~600 ms an
  // image for ~1 point, and that wall time is better spent on the
  // optimal-parsing deflate below.
  paletteByLuminance: [0, 'minsum'] as Choice[],
  channels: [0, 1, 2, 4, 'minsum', 'pairs'] as Choice[],
};

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', FILTERS.palette], ['luminance', FILTERS.paletteByLuminance]] as const) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function screen(rgba: Uint8Array, width: number, height: number): { form: Form; data: Uint8Array } {
  let best: { form: Form; data: Uint8Array; bytes: number } | null = null;
  let spare: Uint8Array | null = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, data, bytes };
      } else spare = data;
    }
  }
  return best!;
}

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- Optimal-parsing DEFLATE (zopfli-style, deterministic) ----------
//
// A from-scratch DEFLATE encoder: hash-chain LZ77 match finder, optimal
// parsing by dynamic programming over length-symbol buckets with iterative
// Huffman refinement, and dynamic-Huffman block emission. It beats zlib
// level 9 by ~4-5% on these screenshots. Fixed work limits only (chain
// length, iteration count, block count): no clock, no environment reads,
// no randomness, so the output is byte-identical across runs. The Huffman
// lengths come from package-merge (FFmpeg's mjpegenc_huffman_compute_bits,
// LGPL), optimal among codes with every length <= 15 bits.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const LEN_SYM = new Uint8Array(259);
const LEN_MAX = new Int32Array(29);
for (let s = 0; s < 29; s++) {
  const mx = s === 28 ? 258 : LEN_BASE[s] + (1 << LEN_EXTRA[s]) - 1;
  LEN_MAX[s] = mx;
  for (let l = LEN_BASE[s]; l <= mx; l++) LEN_SYM[l] = s;
}
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function distSym(d: number): number {
  let s = 0;
  while (s < 29 && DIST_BASE[s + 1] <= d) s++;
  return s;
}

function buildLengths(freq: Int32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms: number[] = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) syms.push(s);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  const table = [...syms].sort((a, b) => freq[a] - freq[b] || a - b);
  const size = table.length;
  interface Pkg { p: number; m: number[] }
  let from: Pkg[] = [];
  let to: Pkg[] = [];
  let i = 0;
  for (let times = 0; times <= maxBits; times++) {
    to = [];
    let j = 0;
    if (times < maxBits) i = 0;
    while (i < size || j + 1 < from.length) {
      if (i < size && (j + 1 >= from.length || freq[table[i]] < from[j].p + from[j + 1].p)) {
        to.push({ p: freq[table[i]], m: [table[i]] });
        i++;
      } else {
        to.push({ p: from[j].p + from[j + 1].p, m: from[j].m.concat(from[j + 1].m) });
        j += 2;
      }
    }
    const tmp = from; from = to; to = tmp;
  }
  const min = Math.min(size - 1, from.length);
  for (let k = 0; k < min; k++) {
    for (const s of from[k].m) lengths[s]++;
  }
  return lengths;
}

function canonicalCodes(lengths: Uint8Array): Int32Array {
  const maxBits = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxBits + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxBits + 2);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = nextCode[l]++;
  }
  return codes;
}

class BitWriter {
  bytes: number[] = [];
  acc = 0;
  nbits = 0;
  write(val: number, count: number): void {
    this.acc |= (val & ((1 << count) - 1)) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code: number, len: number): void {
    // DEFLATE emits Huffman codes most-significant-bit first; reverse the bits.
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.write(rev, len);
  }
  finish(): Uint8Array {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
    return new Uint8Array(this.bytes);
  }
}

const OPT_HASH_BITS = 15;
const OPT_HASH_SIZE = 1 << OPT_HASH_BITS;
const OPT_WINDOW = 32768;
const OPT_MAX_MATCH = 258;
const OPT_MIN_MATCH = 3;

function findMatches(data: Uint8Array, chainLimit: number): { mlen: Uint16Array; mdist: Uint16Array } {
  const n = data.length;
  const head = new Int32Array(OPT_HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const mlen = new Uint16Array(n);
  const mdist = new Uint16Array(n);
  const hash = (i: number): number => (((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2]) * 2654435761) >>> (32 - OPT_HASH_BITS);
  for (let i = 0; i < n; i++) {
    if (i + OPT_MIN_MATCH <= n) {
      const h = hash(i);
      let best = 0, bestDist = 0;
      let cand = head[h];
      let tried = 0;
      const maxLen = Math.min(OPT_MAX_MATCH, n - i);
      const lo = Math.max(0, i - OPT_WINDOW);
      while (cand >= lo && tried < chainLimit) {
        tried++;
        let l = 0;
        if (best < maxLen && data[cand + best] === data[i + best]) {
          while (l < maxLen && data[cand + l] === data[i + l]) l++;
          if (l > best) {
            best = l; bestDist = i - cand;
            if (l >= maxLen) break;
          }
        }
        cand = prev[cand];
      }
      if (best >= OPT_MIN_MATCH) { mlen[i] = best; mdist[i] = bestDist; }
      prev[i] = head[h];
      head[h] = i;
    }
  }
  return { mlen, mdist };
}

interface Token { lit?: number; len?: number; dist?: number }

function parseTokens(data: Uint8Array, mlen: Uint16Array, mdist: Uint16Array, litCost: Float64Array, lenCost: Float64Array, distCost: Float64Array): Token[] {
  const n = data.length;
  const dp = new Float64Array(n + 1).fill(Infinity);
  const choiceLen = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  dp[0] = 0;
  const lenCostByLen = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCostByLen[l] = lenCost[LEN_SYM[l]] + LEN_EXTRA[LEN_SYM[l]];
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (base === Infinity) continue;
    const litV = base + litCost[data[i]];
    if (litV < dp[i + 1]) { dp[i + 1] = litV; choiceLen[i + 1] = 0; choiceDist[i + 1] = data[i]; }
    const ml = mlen[i];
    if (ml >= 3) {
      const d = mdist[i];
      const ds = distSym(d);
      const dcost = base + distCost[ds] + DIST_EXTRA[ds];
      for (let s = 0; s < 29; s++) {
        if (LEN_BASE[s] > ml) break;
        const L = Math.min(ml, LEN_MAX[s]);
        if (L < 3) continue;
        const v = dcost + lenCostByLen[L];
        const j = i + L;
        if (v < dp[j]) { dp[j] = v; choiceLen[j] = L; choiceDist[j] = d; }
      }
    }
  }
  const tokens: Token[] = [];
  let j = n;
  while (j > 0) {
    const L = choiceLen[j];
    if (L === 0) tokens.push({ lit: choiceDist[j] });
    else tokens.push({ len: L, dist: choiceDist[j] });
    j -= L === 0 ? 1 : L;
  }
  tokens.reverse();
  return tokens;
}

function encodeBlock(tokens: Token[], litLen: Uint8Array, distLen: Uint8Array): Uint8Array {
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  const all = new Uint8Array(286 + 30);
  all.set(litLen, 0);
  all.set(distLen, 286);
  let hlit = 286, hdist = 30;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const total = hlit + hdist;
  const clSyms: number[] = [];
  const clExtra: number[] = [];
  const clFreq = new Int32Array(19);
  let p = 0;
  while (p < total) {
    const v = all[p];
    let run = 1;
    while (p + run < total && all[p + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const k = Math.min(138, r); clSyms.push(18); clExtra.push(k - 11); clFreq[18]++; r -= k; }
      if (r >= 3) { clSyms.push(17); clExtra.push(r - 3); clFreq[17]++; r = 0; }
      while (r > 0) { clSyms.push(0); clExtra.push(0); clFreq[0]++; r--; }
    } else {
      clSyms.push(v); clExtra.push(0); clFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const k = Math.min(6, r); clSyms.push(16); clExtra.push(k - 3); clFreq[16]++; r -= k; }
      while (r > 0) { clSyms.push(v); clExtra.push(0); clFreq[v]++; r--; }
    }
    p += run;
  }
  const clLen = buildLengths(clFreq, 7);
  const clCode = canonicalCodes(clLen);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[ORDER[hclen - 1]] === 0) hclen--;
  const w = new BitWriter();
  w.write(1, 1);
  w.write(2, 2);
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLen[ORDER[k]], 3);
  for (let k = 0; k < clSyms.length; k++) {
    const s = clSyms[k];
    w.writeCode(clCode[s], clLen[s]);
    if (s === 16) w.write(clExtra[k], 2);
    else if (s === 17) w.write(clExtra[k], 3);
    else if (s === 18) w.write(clExtra[k], 7);
  }
  for (const t of tokens) {
    if (t.lit !== undefined) w.writeCode(litCode[t.lit], litLen[t.lit]);
    else {
      const len = t.len!;
      const s = LEN_SYM[len];
      w.writeCode(litCode[257 + s], litLen[257 + s]);
      w.write(len - LEN_BASE[s], LEN_EXTRA[s]);
      const ds = distSym(t.dist!);
      w.writeCode(distCode[ds], distLen[ds]);
      w.write(t.dist! - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeCode(litCode[256], litLen[256]);
  return w.finish();
}

function adler32(bytes: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const FIXED_LIT = new Float64Array(288);
for (let s = 0; s < 288; s++) FIXED_LIT[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
const FIXED_DIST = new Float64Array(30).fill(5);

/** Optimal-parsing DEFLATE of `data` as one dynamic-Huffman block, zlib-wrapped. */
function deflateOptimal(data: Uint8Array, chain = 256, iterations = 2): Uint8Array {
  const { mlen, mdist } = findMatches(data, chain);
  let litCost: Float64Array = FIXED_LIT;
  let lenCost: Float64Array = FIXED_LIT.subarray(257, 286);
  let distCost: Float64Array = FIXED_DIST;
  let tokens: Token[] = [];
  let finalLitLen = new Uint8Array(288);
  let finalDistLen = new Uint8Array(30);
  for (let it = 0; it < iterations; it++) {
    tokens = parseTokens(data, mlen, mdist, litCost, lenCost, distCost);
    const litFreq = new Int32Array(288);
    const distFreq = new Int32Array(30);
    for (const t of tokens) {
      if (t.lit !== undefined) litFreq[t.lit]++;
      else {
        litFreq[257 + LEN_SYM[t.len!]]++;
        distFreq[distSym(t.dist!)]++;
      }
    }
    litFreq[256] = 1;
    finalLitLen = buildLengths(litFreq, 15);
    finalDistLen = buildLengths(distFreq, 15);
    litCost = Float64Array.from(finalLitLen);
    lenCost = Float64Array.from(finalLitLen.subarray(257, 286));
    distCost = Float64Array.from(finalDistLen);
  }
  const body = encodeBlock(tokens, finalLitLen, finalDistLen);
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}

// ---------- Entry ----------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const { form, data } = screen(image.rgba, image.width, image.height);
  // Final compression: the optimal-parsing deflate, kept only when it beats
  // zlib level 9 (default and filtered strategies); the zlib stream is the
  // fallback, so this never does worse than plain level 9. The chain limit
  // is adaptive by work size: small filtered images (palette/grey, ~0.9 MB)
  // need a deep chain to find their long matches, while large ones
  // (RGB/RGBA, ~2.7-3.7 MB) reach nearly the same gain with a shallow chain.
  const z9 = deflateSync(data, { level: 9, memLevel: 9 });
  const z9f = deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED });
  const zopt = deflateOptimal(data, data.length <= 1000000 ? 768 : 256);
  let idat: Uint8Array = z9.length <= z9f.length ? new Uint8Array(z9) : new Uint8Array(z9f);
  if (zopt.length < idat.length) idat = zopt;
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(image.width, image.height, form, new Uint8Array(idat)));
}

