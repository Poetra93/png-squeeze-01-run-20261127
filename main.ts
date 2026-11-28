// PNG squeeze compressor: lossless, deterministic, pure Node builtins.
// Strategy: decode to RGBA, reduce colour type (palette <=256 colours,
// grey, RGB, grey+alpha, RGBA), pick per-row PNG filters by an
// entropy-style cost, compress each candidate with zlib level 9 and keep
// the smallest valid PNG. Fixed candidate set, no clock reads, so two
// runs are byte-identical.
import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC-32 (PNG) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------- PNG writer ----------
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
function chunk(type, data, out, at) {
  out[at] = (data.length >>> 24) & 255; out[at + 1] = (data.length >>> 16) & 255;
  out[at + 2] = (data.length >>> 8) & 255; out[at + 3] = data.length & 255;
  out[at + 4] = type.charCodeAt(0); out[at + 5] = type.charCodeAt(1);
  out[at + 6] = type.charCodeAt(2); out[at + 7] = type.charCodeAt(3);
  out.set(data, at + 8);
  const crc = crc32(out, at + 4, at + 8 + data.length);
  out[at + 8 + data.length] = (crc >>> 24) & 255; out[at + 9 + data.length] = (crc >>> 16) & 255;
  out[at + 10 + data.length] = (crc >>> 8) & 255; out[at + 11 + data.length] = crc & 255;
  return at + 12 + data.length;
}
function writePng(width, height, colourType, plte, trns, idat) {
  const ihdr = new Uint8Array(13);
  ihdr[0] = (width >>> 24) & 255; ihdr[1] = (width >>> 16) & 255; ihdr[2] = (width >>> 8) & 255; ihdr[3] = width & 255;
  ihdr[4] = (height >>> 24) & 255; ihdr[5] = (height >>> 16) & 255; ihdr[6] = (height >>> 8) & 255; ihdr[7] = height & 255;
  ihdr[8] = 8; ihdr[9] = colourType;
  let size = 8 + 12 + 13 + 12 + idat.length + 12;
  if (plte) size += 12 + plte.length;
  if (trns) size += 12 + trns.length;
  const out = new Uint8Array(size);
  out.set(SIG, 0);
  let at = 8;
  at = chunk('IHDR', ihdr, out, at);
  if (plte) at = chunk('PLTE', plte, out, at);
  if (trns) at = chunk('tRNS', trns, out, at);
  at = chunk('IDAT', idat, out, at);
  at = chunk('IEND', new Uint8Array(0), out, at);
  return out;
}

// ---------- PNG decoder (to RGBA) ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0, height = 0, colourType = 6;
  let palette = null, trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0); height = dv.getUint32(4); colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const bpp = colourType === 0 || colourType === 3 ? 1 : colourType === 2 ? 3 : colourType === 4 ? 2 : 4;
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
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
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g; rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- Filters ----------
// Cost of one filtered byte: 0 for exact zero, then ~bits of |signed| value.
// This tracks deflate's Huffman cost far better than a plain abs-sum.
const BYTE_COST = new Float64Array(256);
for (let v = 0; v < 256; v++) {
  const s = v < 128 ? v : v - 256;
  const a = s < 0 ? -s : s;
  BYTE_COST[v] = a === 0 ? 0.15 : a === 1 ? 1.0 : 1.0 + Math.log2(a);
}
function filterInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
    return;
  }
  if (type === 2) {
    if (prev === null) { out.set(cur); return; }
    for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((a + b) >> 1);
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}
function rowCost(buf) {
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += BYTE_COST[buf[i]];
  return s;
}
// Build filtered raw for one strategy: 'mincost' (per-row best of 5 by
// BYTE_COST), 'minsum' (per-row best by plain abs sum), 'pairs' (per-row
// fewest distinct neighbouring byte pairs: a proxy for LZ77 matchability),
// or a fixed filter type 0..4 for every row. Fixed filters matter: a
// per-row cost estimate cannot see LZ77 runs, so all-None often beats
// adaptive on flat images.
function buildFiltered(samples, width, height, bpp, strategy) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  const absSum = (buf) => {
    let s = 0;
    for (let i = 0; i < buf.length; i++) { const v = buf[i]; s += v < 128 ? v : 256 - v; }
    return s;
  };
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const pairsOf = (buf) => {
    const st = ++stamp;
    let n = 0;
    for (let i = 1; i < buf.length; i++) {
      const pair = (buf[i - 1] << 8) | buf[i];
      if (seen[pair] !== st) { seen[pair] = st; n++; }
    }
    return n;
  };
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let type = 4;
    if (typeof strategy === 'number') {
      type = strategy;
      filterInto(strategy, cur, prev, bpp, trial[strategy]);
    } else if (strategy === 'minsum') {
      let best = Infinity;
      for (let t = 0; t < 5; t++) { filterInto(t, cur, prev, bpp, trial[t]); const s = absSum(trial[t]); if (s < best) { best = s; type = t; } }
    } else if (strategy === 'pairs') {
      let best = Infinity;
      for (let t = 0; t < 5; t++) { filterInto(t, cur, prev, bpp, trial[t]); const s = pairsOf(trial[t]); if (s < best) { best = s; type = t; } }
    } else {
      let best = Infinity;
      for (let t = 0; t < 5; t++) { filterInto(t, cur, prev, bpp, trial[t]); const s = rowCost(trial[t]); if (s < best) { best = s; type = t; } }
    }
    raw[y * (stride + 1)] = type;
    raw.set(trial[type], y * (stride + 1) + 1);
  }
  return raw;
}

// Brute-force filter choice: each row's five filtered trials are really
// compressed (zlib level 4, the previous 32 KiB of already-chosen filtered
// data as dictionary) and the smallest kept. This measures the true
// deflate cost including LZ77 matches, which a byte-cost estimate cannot.
// It wins on smooth images and loses where all-None runs dominate, so it
// is one candidate among others and the final size decides.
function buildBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterInto(t, cur, prev, bpp, trial[t].subarray(1));
      const c = before.length === 0
        ? deflateSync(trial[t], { level: 4, memLevel: 9 }).length
        : deflateSync(trial[t], { level: 4, memLevel: 9, dictionary: before }).length;
      if (c < best) { best = c; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- Colour-type reduction ----------
function analyze(rgba) {
  const n = rgba.length / 4;
  const counts = new Map();
  let allOpaque = true, allGrey = true;
  let firstSeen = 0;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    const key = (r * 16777216 + g * 65536 + b * 256 + a) >>> 0;
    const e = counts.get(key);
    if (e === undefined) { counts.set(key, { count: 1, order: firstSeen++, r, g, b, a }); }
    else e.count++;
  }
  return { counts, allOpaque, allGrey, n };
}

// One candidate representation: { colourType, samples, bpp, plte, trns }
function representations(rgba, width, height) {
  const { counts, allOpaque, allGrey, n } = analyze(rgba);
  const out = [];
  if (counts.size <= 256) {
    // Palette, entries by descending frequency (ties: first seen).
    const entries = [...counts.values()].sort((x, y) => (y.count - x.count) || (x.order - y.order));
    const index = new Map();
    const plte = new Uint8Array(entries.length * 3);
    const alphas = new Uint8Array(entries.length);
    entries.forEach((e, k) => {
      index.set((e.r * 16777216 + e.g * 65536 + e.b * 256 + e.a) >>> 0, k);
      plte[k * 3] = e.r; plte[k * 3 + 1] = e.g; plte[k * 3 + 2] = e.b;
      alphas[k] = e.a;
    });
    const samples = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      samples[i] = index.get((rgba[i * 4] * 16777216 + rgba[i * 4 + 1] * 65536 + rgba[i * 4 + 2] * 256 + rgba[i * 4 + 3]) >>> 0);
    }
    let trns = null;
    if (!allOpaque) {
      let last = entries.length - 1;
      while (last > 0 && alphas[last] === 255) last--;
      trns = alphas.subarray(0, last + 1);
    }
    out.push({ colourType: 3, samples, bpp: 1, plte, trns, palette: true });
    // A second palette ordering, transparent entries first then by
    // luminance: with Sub/Paeth filters, neighbouring indices then hold
    // similar colours, so deltas stay small. (With filter None the order
    // is irrelevant; the smallest compressed size wins either way.)
    const lum = (e) => 299 * e.r + 587 * e.g + 114 * e.b;
    const entries2 = [...counts.values()].sort((x, y) => {
      const ta = x.a === 255 ? 1 : 0, tb = y.a === 255 ? 1 : 0;
      if (ta !== tb) return ta - tb;
      if (ta === 0 && x.a !== y.a) return x.a - y.a;
      return (lum(x) - lum(y)) || ((x.r * 16777216 + x.g * 65536 + x.b * 256 + x.a) - (y.r * 16777216 + y.g * 65536 + y.b * 256 + y.a));
    });
    const index2 = new Map();
    const plte2 = new Uint8Array(entries2.length * 3);
    const alphas2 = new Uint8Array(entries2.length);
    entries2.forEach((e, k) => {
      index2.set((e.r * 16777216 + e.g * 65536 + e.b * 256 + e.a) >>> 0, k);
      plte2[k * 3] = e.r; plte2[k * 3 + 1] = e.g; plte2[k * 3 + 2] = e.b;
      alphas2[k] = e.a;
    });
    const samples2 = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      samples2[i] = index2.get((rgba[i * 4] * 16777216 + rgba[i * 4 + 1] * 65536 + rgba[i * 4 + 2] * 256 + rgba[i * 4 + 3]) >>> 0);
    }
    let trns2 = null;
    if (!allOpaque) {
      let last = entries2.length - 1;
      while (last > 0 && alphas2[last] === 255) last--;
      trns2 = alphas2.subarray(0, last + 1);
    }
    out.push({ colourType: 3, samples: samples2, bpp: 1, plte: plte2, trns: trns2, palette: true });
    // Do NOT return: a palette ordered by frequency can be far worse than
    // the plain grey/RGB form on smooth images (e.g. 232 greys), so the
    // plain forms below are tried too and the smallest wins.
  }
  if (allGrey) {
    if (allOpaque) {
      const samples = new Uint8Array(n);
      for (let i = 0; i < n; i++) samples[i] = rgba[i * 4];
      out.push({ colourType: 0, samples, bpp: 1, plte: null, trns: null });
      return out;
    }
    // Grey with alpha: type 4, unless alpha is 0/255 with one transparent grey.
    let transGrey = -1, ok = true, hasTrans = false;
    for (let i = 0; i < n; i++) {
      const a = rgba[i * 4 + 3];
      if (a === 0) {
        hasTrans = true;
        if (transGrey === -1) transGrey = rgba[i * 4];
        else if (rgba[i * 4] !== transGrey) { ok = false; break; }
      } else if (a !== 255) { ok = false; break; }
    }
    // A tRNS key is only valid if no OPAQUE pixel uses that grey value too:
    // otherwise the key would turn opaque pixels transparent.
    if (ok && hasTrans) {
      for (let i = 0; i < n; i++) {
        if (rgba[i * 4 + 3] === 255 && rgba[i * 4] === transGrey) { ok = false; break; }
      }
    }
    if (ok && hasTrans) {
      const samples = new Uint8Array(n);
      for (let i = 0; i < n; i++) samples[i] = rgba[i * 4];
      const trns = new Uint8Array([0, transGrey]);
      out.push({ colourType: 0, samples, bpp: 1, plte: null, trns });
      return out;
    }
    const samples = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) { samples[i * 2] = rgba[i * 4]; samples[i * 2 + 1] = rgba[i * 4 + 3]; }
    out.push({ colourType: 4, samples, bpp: 2, plte: null, trns: null });
    return out;
  }
  if (allOpaque) {
    const samples = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) { samples[i * 3] = rgba[i * 4]; samples[i * 3 + 1] = rgba[i * 4 + 1]; samples[i * 3 + 2] = rgba[i * 4 + 2]; }
    out.push({ colourType: 2, samples, bpp: 3, plte: null, trns: null });
    return out;
  }
  // RGBA with transparency: type 2 + tRNS if exactly one transparent colour.
  let transKey = -1, ok = true, hasTrans = false;
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3];
    if (a === 0) {
      hasTrans = true;
      const k = (rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2];
      if (transKey === -1) transKey = k;
      else if (k !== transKey) { ok = false; break; }
    } else if (a !== 255) { ok = false; break; }
  }
  // As with grey: no opaque pixel may use the transparent colour.
  if (ok && hasTrans) {
    for (let i = 0; i < n; i++) {
      if (rgba[i * 4 + 3] === 255 && ((rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2]) === transKey) { ok = false; break; }
    }
  }
  if (ok && hasTrans) {
    const samples = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) { samples[i * 3] = rgba[i * 4]; samples[i * 3 + 1] = rgba[i * 4 + 1]; samples[i * 3 + 2] = rgba[i * 4 + 2]; }
    const trns = new Uint8Array([0, (transKey >>> 16) & 255, 0, (transKey >>> 8) & 255, 0, transKey & 255]);
    out.push({ colourType: 2, samples, bpp: 3, plte: null, trns });
    return out;
  }
  out.push({ colourType: 6, samples: rgba, bpp: 4, plte: null, trns: null });
  return out;
}

// ---------- Compress one image ----------
function compressImage(rgba, width, height) {
  let best = null;
  const consider = (rep, raw) => {
    for (const zs of [0, 1]) {
      const comp = deflateSync(raw, { level: 9, memLevel: 9, strategy: zs });
      const png = writePng(width, height, rep.colourType, rep.plte, rep.trns, new Uint8Array(comp));
      if (best === null || png.length < best.length) best = png;
    }
  };
  for (const rep of representations(rgba, width, height)) {
    // Palette forms: unfiltered, adaptive, and brute force (the screen the
    // kit's scale uses for them). Channel forms get adaptive, brute force
    // (grey/RGBA only: on rich RGB images brute force loses to fixed
    // filters, measured on the practice set) and fixed filters.
    const strategies = rep.palette
      ? ['mincost', 'brute', 0]
      : rep.colourType === 2
        ? ['mincost', 'pairs', 0, 2, 4]
        : ['mincost', 'pairs', 'brute', 0, 2, 4];
    for (const strategy of strategies) {
      const raw = strategy === 'brute'
        ? buildBrute(rep.samples, width, height, rep.bpp)
        : buildFiltered(rep.samples, width, height, rep.bpp, strategy);
      consider(rep, raw);
    }
  }
  return best;
}

// ---------- Main ----------
for (const id of readdirSync(INPUT).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), compressImage(image.rgba, image.width, image.height));
}
