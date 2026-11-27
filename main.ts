// png-squeeze: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
//
// One run answers all 8 instances in /input/<id>/image.png, writing
// /output/<id>/image.png (MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override).
// Node 22, builtins only, no network, no clock, no randomness: the same input
// always produces the same bytes.
//
// Method: decode each PNG, then screen several lossless forms of it
// (palette / grey / grey+alpha / RGB / RGBA, with a transparent-key tRNS form
// when the image has one) and several per-row filter schemes (fixed filters,
// minimum-sum, fewest-distinct-pairs, and brute-force by actual deflate cost
// with the preceding 32 KiB as dictionary). Each candidate is weighed by
// zlib level 6; the best few are re-encoded at level 9, memLevel 9, with the
// default and Z_FILTERED strategies, plus a streaming variant that forces a
// fresh deflate block every 24/45/90 rows (a new Huffman table where the picture
// changes character). The smallest file wins. Fully deterministic: fixed
// candidate order, fixed tie-breaks, no time or environment input.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, createDeflate, deflateSync, inflateSync } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/* ------------------------------------------------------------------ */
/* CRC-32 (PNG's ISO 3309) and PNG chunk assembly                      */
/* ------------------------------------------------------------------ */

const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end: number = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks: Array<[string, Uint8Array]>): Uint8Array {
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
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/* ------------------------------------------------------------------ */
/* PNG decoding (bit depth 8, non-interlaced, colour types 0/2/3/4/6)  */
/* ------------------------------------------------------------------ */

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(bytes: Uint8Array): Decoded {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG');
  }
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
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG (depth/interlace)');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    }
  }
  if (!header || !ended || idat.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  if (bpp === undefined) throw new Error('unsupported colour type ' + colourType);
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('IDAT inflates to the wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('bad filter type ' + ft);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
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
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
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
    if (palette === null) throw new Error('palette image without PLTE');
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

/* ------------------------------------------------------------------ */
/* Filters                                                             */
/* ------------------------------------------------------------------ */

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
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
    const p = (row[i - 1] << 8) | row[i];
    if (seen[p] !== stamp) {
      seen[p] = stamp;
      n++;
    }
  }
  return n;
}

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';
const BRUTE_CONTEXT = 32768;

/** Filtered rows of `samples`, one filter byte per row, by `choice`. */
function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice, bruteLevel = 4): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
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
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') cost = pairsOf(trial[t], seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: bruteLevel, memLevel: 9 }
            : { level: bruteLevel, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

/* ------------------------------------------------------------------ */
/* Image analysis: opaque / grey / distinct colours                    */
/* ------------------------------------------------------------------ */

interface Colour {
  rgba: [number, number, number, number];
  word: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 distinct colours
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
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
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]] as [number, number, number, number], word: c, count: counts.get(c) as number };
    });
  }
  return { opaque, grey, colours };
}

/** The one fully-transparent value the image may key by tRNS, or null. */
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
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Palette forms                                                       */
/* ------------------------------------------------------------------ */

type PaletteOrder = 'count' | 'luminance' | 'firstseen' | 'rgbsorted';

function paletteOrder(colours: Colour[], order: PaletteOrder): Colour[] {
  if (order === 'firstseen') return [...colours];
  const lum = (c: Colour): number => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'rgbsorted') return x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

interface PaletteForm {
  plte: Uint8Array;
  trns: Uint8Array | null;
  indices: Uint8Array;
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: PaletteOrder): PaletteForm {
  const entries = paletteOrder(colours, order);
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) as number;
  return { plte, trns, indices };
}

/* ------------------------------------------------------------------ */
/* Encoding: screen candidates at level 6, finish the best at level 9  */
/* ------------------------------------------------------------------ */

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

interface Candidate {
  colourType: number;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  data: Uint8Array;
  screenBytes: number;
}

function chunkOverhead(plte: Uint8Array | null, trns: Uint8Array | null): number {
  return (plte === null ? 0 : 12 + plte.length) + (trns === null ? 0 : 12 + trns.length);
}

/** File bytes of a PNG: 8 signature + 25 IHDR + PLTE/tRNS + 12 + zlib + 12 IEND. */
function fileBytes(zlibLen: number, plte: Uint8Array | null, trns: Uint8Array | null): number {
  return 57 + zlibLen + chunkOverhead(plte, trns);
}

function pngOfForm(width: number, height: number, colourType: number, plte: Uint8Array | null, trns: Uint8Array | null, zlibBytes: Uint8Array): Uint8Array {
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrOf(width, height, colourType)]];
  if (plte !== null) chunks.push(['PLTE', plte]);
  if (trns !== null) chunks.push(['tRNS', trns]);
  chunks.push(['IDAT', zlibBytes]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** Streaming deflate that forces a fresh deflate block every `everyRows` rows. */
function deflateFlush(data: Uint8Array, stride: number, rows: number, everyRows: number, strategy: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const d = createDeflate({ level: 9, memLevel: 9, strategy });
    const chunks: Buffer[] = [];
    d.on('data', (c: Buffer) => chunks.push(c));
    d.on('error', reject);
    d.on('end', () => resolve(Buffer.concat(chunks)));
    let y = 0;
    const step = (): void => {
      if (y >= rows) {
        d.end();
        return;
      }
      const n = Math.min(everyRows, rows - y);
      const chunk = data.subarray(y * (stride + 1), (y + n) * (stride + 1));
      y += n;
      if (y >= rows) d.end(chunk);
      else {
        d.write(chunk);
        d.flush(constants.Z_SYNC_FLUSH, step);
      }
    };
    step();
  });
}

async function encodeImage(img: Decoded): Promise<Uint8Array> {
  const { width, height, rgba } = img;
  const a = analyse(rgba);
  const top: Candidate[] = [];
  const consider = (colourType: number, plte: Uint8Array | null, trns: Uint8Array | null, data: Uint8Array): void => {
    const screenBytes = deflateSync(data, SCREEN).length + 57 + chunkOverhead(plte, trns);
    const cand: Candidate = { colourType, plte, trns, data, screenBytes };
    top.push(cand);
    top.sort((x, y) => x.screenBytes - y.screenBytes || x.colourType - y.colourType);
    if (top.length > 4) top.length = 4;
  };

  if (a.colours !== null) {
    // Palette forms: four entry orders, each with four filter schemes.
    for (const order of ['count', 'luminance', 'firstseen', 'rgbsorted'] as PaletteOrder[]) {
      const p = paletteForm(rgba, a.colours, order);
      for (const f of [0, 'minsum', 'pairs', 'brute'] as FilterChoice[]) {
        consider(3, p.plte, p.trns, filtered(p.indices, width, height, 1, f));
      }
    }
    // A grey image with few colours can also be smaller as grey.
    if (a.grey) {
      const s = samplesOf(rgba, 0);
      for (const f of [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] as FilterChoice[]) {
        consider(0, null, null, filtered(s, width, height, 1, f));
      }
    }
  } else {
    const key = a.opaque ? null : transparentKey(rgba, a.grey);
    let ct: number;
    let trns: Uint8Array | null = null;
    if (a.grey) {
      ct = a.opaque || key !== null ? 0 : 4;
      if (key !== null) trns = Uint8Array.of(0, key);
    } else {
      ct = a.opaque || key !== null ? 2 : 6;
      if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
    const bpp = CHANNELS[ct];
    const s = samplesOf(rgba, ct);
    for (const f of [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] as FilterChoice[]) {
      consider(ct, null, trns, filtered(s, width, height, bpp, f));
    }
  }

  // Finish the best few at level 9, both strategies, and keep the smallest.
  let best: { bytes: number; zlib: Uint8Array; cand: Candidate } | null = null;
  for (const cand of top) {
    for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
      const z = deflateSync(cand.data, { level: 9, memLevel: 9, strategy });
      const bytes = fileBytes(z.length, cand.plte, cand.trns);
      if (best === null || bytes < best.bytes) best = { bytes, zlib: new Uint8Array(z.buffer, z.byteOffset, z.length), cand };
    }
  }
  // memLevel 8 hashes differently and sometimes finds a better parse than
  // memLevel 9 on this data; try it on the best two candidates as well.
  for (const cand of top.slice(0, 2)) {
    for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
      const z = deflateSync(cand.data, { level: 9, memLevel: 8, strategy });
      const bytes = fileBytes(z.length, cand.plte, cand.trns);
      if (best === null || bytes < best.bytes) best = { bytes, zlib: new Uint8Array(z.buffer, z.byteOffset, z.length), cand };
    }
  }
  if (best === null) throw new Error('no candidate');

  // Fresh Huffman tables where the picture changes character: force a new
  // deflate block every 24 / 45 / 90 rows. Keep it only when it wins.
  try {
    const stride = width * CHANNELS[best.cand.colourType];
    for (const [every, strategy] of [
      [90, constants.Z_DEFAULT_STRATEGY],
      [45, constants.Z_DEFAULT_STRATEGY],
      [90, constants.Z_FILTERED],
      [24, constants.Z_FILTERED],
      [45, constants.Z_FILTERED],
    ] as Array<[number, number]>) {
      const z = await deflateFlush(best.cand.data, stride, height, every, strategy);
      const bytes = fileBytes(z.length, best.cand.plte, best.cand.trns);
      if (bytes < best.bytes) best = { bytes, zlib: new Uint8Array(z.buffer, z.byteOffset, z.length), cand: best.cand };
    }
  } catch {
    // Streaming is only an optimisation; the plain level-9 stream stands.
  }

  return pngOfForm(width, height, best.cand.colourType, best.cand.plte, best.cand.trns, best.zlib);
}

/* ------------------------------------------------------------------ */
/* Main: one run over every instance directory                         */
/* ------------------------------------------------------------------ */

async function run(): Promise<void> {
  for (const id of readdirSync(INPUT_DIR).sort()) {
    const dir = join(INPUT_DIR, id);
    let st;
    try {
      st = statSync(dir);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    const image = decodePng(new Uint8Array(readFileSync(join(dir, 'image.png'))));
    const out = await encodeImage(image);
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
  }
}

run().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
