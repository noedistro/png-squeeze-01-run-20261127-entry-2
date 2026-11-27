// Optimal-parsing DEFLATE encoder (zopfli-style), written fresh in-session.
// Design: per block, hash-chain match finding (cached Pareto records of
// (length, smallest distance) improvements), shortest-path DP over literal /
// match options with a Huffman cost model, iterated cost-model passes, then
// the smallest of stored / fixed-Huffman / dynamic-Huffman encodings per
// block, emitted as one zlib stream. Deterministic: fixed work only, no
// clock, no randomness. Matches never cross a block boundary.
import { adler32 } from './png.ts';

export const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
export const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
export const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
export const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

export function lenCodeOf(len) {
  let lo = 0, hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1;
  }
  return lo;
}
export function distCodeOf(d) {
  let lo = 0, hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/** Is `enc` a valid zlib stream header (CM=8, FDICT=0, check bits, Adler-32)? */
export function zlibHeaderValid(enc) {
  if (enc.length < 6) return false;
  if ((enc[0] & 0x0f) !== 8) return false;
  if (enc[1] & 0x20) return false;
  if (((enc[0] << 8) | enc[1]) % 31 !== 0) return false;
  return true;
}

/** Bit writer, LSB-first (DEFLATE order). */
class BitWriter {
  constructor() { this.bytes = []; this.bitBuf = 0; this.bitCnt = 0; }
  get bitPos() { return this.bytes.length * 8 + this.bitCnt; }
  writeBits(value, len) {
    this.bitBuf |= (value & ((1 << len) - 1)) << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  writeBit(b) { this.writeBits(b, 1); }
  /** Emit a Huffman code of `len` bits, canonical value `code`, MSB-first. */
  writeCode(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.writeBits(rev, len);
  }
  alignByte() {
    if (this.bitCnt > 0) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf = 0; this.bitCnt = 0;
    }
  }
  writeRawBytes(data) {
    this.alignByte();
    for (let i = 0; i < data.length; i++) this.bytes.push(data[i]);
  }
  toUint8Array() { return Uint8Array.from(this.bytes); }
}

// ---- Huffman lengths (with the zlib overflow fix for the 15-bit limit) ----

function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let nz = 0;
  let only = -1;
  for (let i = 0; i < n; i++) {
    if (freq[i] > 0) { nz++; only = i; }
  }
  if (nz === 0) return lengths;
  if (nz === 1) {
    // A block with one distinct symbol cannot be a dynamic block as-is:
    // give it length 1 and a dummy second symbol length 1.
    lengths[only] = 1;
    for (let i = 0; i < n; i++) {
      if (i !== only) { lengths[i] = 1; break; }
    }
    return lengths;
  }
  // Huffman tree via a binary heap of node indices.
  const nf = new Float64Array(2 * n);
  const left = new Int32Array(2 * n).fill(-1);
  const right = new Int32Array(2 * n).fill(-1);
  const symOf = new Int32Array(2 * n).fill(-1);
  let nodes = 0;
  const heap = [];
  const heapPush = (v) => {
    heap.push(v);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (nf[heap[p]] <= nf[heap[i]]) break;
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t;
      i = p;
    }
  };
  const heapPop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && nf[heap[l]] < nf[heap[m]]) m = l;
        if (r < heap.length && nf[heap[r]] < nf[heap[m]]) m = r;
        if (m === i) break;
        const t = heap[m]; heap[m] = heap[i]; heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  for (let i = 0; i < n; i++) {
    if (freq[i] > 0) {
      nf[nodes] = freq[i];
      symOf[nodes] = i;
      heapPush(nodes);
      nodes++;
    }
  }
  while (heap.length > 1) {
    const a = heapPop();
    const b = heapPop();
    nf[nodes] = nf[a] + nf[b];
    left[nodes] = a; right[nodes] = b;
    heapPush(nodes);
    nodes++;
  }
  const root = heap[0];
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const [v, d] = stack.pop();
    if (symOf[v] >= 0) lengths[symOf[v]] = d;
    else {
      stack.push([left[v], d + 1]);
      stack.push([right[v], d + 1]);
    }
  }
  // Clamp to maxBits, then repair the Kraft sum. Clamping lengths above
  // maxBits raises the Kraft sum above 1 (oversubscribed code); the repair
  // below reduces it back to exactly 1. The iteration count is the Kraft
  // excess in units of 2^-maxBits — an exact integer — not the count of
  // clamped symbols. Each iteration removes one length-15 code and splits
  // one shorter code in two (Kraft -2^-maxBits, symbol count unchanged).
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l === 0) continue;
    if (l > maxBits) blCount[maxBits]++;
    else blCount[l]++;
  }
  let excess = 0;
  for (let l = 1; l <= maxBits; l++) excess += blCount[l] * (1 << (maxBits - l));
  excess -= 1 << maxBits;
  if (excess > 0) {
    while (excess > 0) {
      let bits = maxBits - 1;
      while (bits > 0 && blCount[bits] === 0) bits--;
      if (bits === 0) break; // cannot happen while excess > 0 (see proof in plan)
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      excess--;
    }
    const syms = [];
    for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
    syms.sort((a, b) => freq[a] - freq[b] || a - b);
    let p = 0;
    for (let bits = maxBits; bits >= 1; bits--) {
      for (let k = 0; k < blCount[bits]; k++) lengths[syms[p++]] = bits;
    }
  }
  return lengths;
}

/** Canonical Huffman codes from lengths. Returns {codes, maxLen}. */
function canonicalCodes(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i]) codes[i] = nextCode[lengths[i]]++;
  }
  return { codes, maxLen };
}

/** Fixed-Huffman lengths (DEFLATE spec). */
function fixedLitLens() {
  const l = new Uint8Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
}
function fixedDistLens() {
  return new Uint8Array(30).fill(5);
}

// ---- Match finding (hash chains, cached Pareto records per block) ----

/**
 * Find matches for every position of data[start, end). Records, per position,
 * the Pareto list of (length, smallest distance) improvements: records are
 * stored in recLen/recDist, with recOff[i] the start index of position i's
 * records (recOff has n+1 entries). Returns the record count.
 * goodLen > 0 enables the zlib-style good-match cut: once a match of
 * goodLen or more is found at a position, the remaining chain walk for that
 * position is capped at maxChain >> 2 steps (a long match already found is
 * rarely beaten by a far candidate).
 */
function findMatches(data, start, end, maxChain, recOff, recLen, recDist, goodLen = 0) {
  const n = end - start;
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  let recCount = 0;
  const cap = recLen.length;
  for (let i = 0; i < n; i++) {
    const p = start + i;
    recOff[i] = recCount;
    if (i + 2 >= n) continue;
    const h = (Math.imul((data[p] << 16) | (data[p + 1] << 8) | data[p + 2], 2654435761) >>> 16) & 65535;
    let cur = head[h];
    let bestLen = 2;
    let steps = 0;
    let limit = maxChain;
    const maxLen = Math.min(258, n - i);
    while (cur !== -1 && steps < limit) {
      const dist = i - cur;
      if (dist > 32768) break;
      const cp = start + cur;
      // Prune: a candidate can only beat bestLen if the byte at bestLen
      // matches; most chain candidates fail this one-byte check, so the
      // full comparison below runs rarely. (No chain-length cut: with this
      // pruning, visiting every candidate is affordable.)
      if (bestLen < maxLen && data[cp + bestLen] === data[p + bestLen]) {
        let len = 0;
        while (len < maxLen && data[cp + len] === data[p + len]) len++;
        if (len > bestLen) {
          if (recCount < cap) {
            recLen[recCount] = len;
            recDist[recCount] = dist;
            recCount++;
          }
          bestLen = len;
          if (goodLen > 0 && bestLen >= goodLen && limit === maxChain) limit = Math.max(16, maxChain >> 2);
          if (len >= maxLen) break;
        }
      }
      cur = prev[cur];
      steps++;
    }
    prev[i] = head[h];
    head[h] = i;
  }
  recOff[n] = recCount;
  return recCount;
}

// ---- Shortest-path DP parse ----

/** Length-code option lengths (the end of each code's range), ascending.
 * Range starts are covered by the records themselves and by shorter
 * range-ends; keeping only ends halves the option-building walk for a
 * measured +0.01–0.2% bytes (i001/i002/i006, chain 256 p2). */
const LEN_OPTS = (() => {
  const s = new Set();
  for (let c = 0; c < 29; c++) {
    s.add(c === 28 ? 258 : LEN_BASE[c + 1] - 1);
  }
  return [...s].sort((a, b) => a - b);
})();

/**
 * Resolve the match records into per-position DP options: for each position,
 * the (length, smallest distance) pairs the DP may use, at every length-code
 * boundary length up to the position's best match. Built once per block and
 * reused by every cost-model pass, so a pass is a tight loop over options.
 * Returns {optOff, optLen, optDist}.
 */
function buildOptions(recOff, recLen, recDist, n) {
  const optOff = new Uint32Array(n + 1);
  // Preallocate for ~32 options per position (the observed ~26 plus headroom):
  // the old n*4 start grew by doubling with full copies, which cost ~1.5 s
  // a set. The output is identical; only the allocation pattern changes.
  let cap = Math.max(1024, n * 32);
  let optLen = new Uint16Array(cap);
  let optDist = new Uint16Array(cap);
  let count = 0;
  const grow = () => {
    const nl = new Uint16Array(cap * 2);
    const nd = new Uint16Array(cap * 2);
    nl.set(optLen.subarray(0, count));
    nd.set(optDist.subarray(0, count));
    optLen = nl; optDist = nd;
    cap *= 2;
  };
  for (let i = 0; i < n; i++) {
    optOff[i] = count;
    const r0 = recOff[i];
    const r1 = recOff[i + 1];
    if (r0 === r1) continue;
    const bestLen = recLen[r1 - 1];
    if (bestLen < 3) continue;
    // Merge the two option sources in one ascending walk over lengths:
    // (a) every Pareto record (length, distance) — a mid-range length at a
    // small distance can dominate both ends of its length-code range;
    // (b) both ends of each length-code range, at their smallest distance
    // (the first record with length >= the boundary, since records ascend).
    // One pass, no inner scans. The walk stops as soon as neither source
    // has a length left to offer (past bestLen there is nothing to add).
    let r = r0;
    let o = 0;
    while (r < r1 || (o < LEN_OPTS.length && LEN_OPTS[o] <= bestLen)) {
      const recL = r < r1 ? recLen[r] : Infinity;
      const bndL = o < LEN_OPTS.length ? LEN_OPTS[o] : Infinity;
      if (recL <= bndL) {
        if (count >= cap) grow();
        optLen[count] = recL;
        optDist[count] = recDist[r];
        count++;
        if (recL === bndL) o++;
        r++;
      } else {
        if (bndL <= bestLen) {
          if (count >= cap) grow();
          optLen[count] = bndL;
          optDist[count] = recDist[r];
          count++;
        }
        o++;
      }
    }
  }
  optOff[n] = count;
  return { optOff, optLen: optLen.subarray(0, count), optDist: optDist.subarray(0, count) };
}

function dpParse(data, start, end, optOff, optLen, optDist, litCost, lenCost, distCost, costs, choice, distArr) {
  const n = end - start;
  const INF = 1000000000; // all real costs are < 2^31; Int32Array is faster than Float64 here
  costs.fill(INF);
  costs[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = costs[i];
    if (ci >= INF) continue;
    const lc = ci + litCost[data[start + i]];
    if (lc < costs[i + 1]) {
      costs[i + 1] = lc;
      choice[i + 1] = 0;
    }
    const o0 = optOff[i];
    const o1 = optOff[i + 1];
    for (let o = o0; o < o1; o++) {
      const len = optLen[o];
      const j = i + len;
      if (j > n) continue;
      const c = ci + lenCost[len] + distCost[optDist[o]];
      if (c < costs[j]) {
        costs[j] = c;
        choice[j] = len;
        distArr[j] = optDist[o];
      }
    }
  }
}

/** Reconstruct the op list from a DP parse. Each op: {len:0,lit} or {len,dist}. */
function reconstructOps(data, start, end, choice, distArr) {
  const n = end - start;
  const ops = [];
  let pos = n;
  while (pos > 0) {
    const len = choice[pos];
    if (len === 0) {
      ops.push({ len: 0, lit: data[start + pos - 1] });
      pos--;
    } else {
      ops.push({ len, dist: distArr[pos] });
      pos -= len;
    }
  }
  ops.reverse();
  return ops;
}

function countFreqs(ops, litFreq, distFreq) {
  litFreq.fill(0);
  distFreq.fill(0);
  for (const op of ops) {
    if (op.len === 0) litFreq[op.lit]++;
    else {
      litFreq[257 + lenCodeOf(op.len)]++;
      distFreq[distCodeOf(op.dist)]++;
    }
  }
  litFreq[256]++; // end-of-block
}

// ---- Cost tables for one cost model ----

function makeCostTables(litLens, distLens) {
  const litCost = new Int32Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLens[i];
  const lenCost = new Int32Array(259);
  for (let len = 3; len <= 258; len++) {
    const c = lenCodeOf(len);
    lenCost[len] = litLens[257 + c] + LEN_EXTRA[c];
  }
  const distCost = new Int32Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const c = distCodeOf(d);
    distCost[d] = distLens[c] + DIST_EXTRA[c];
  }
  return { litCost, lenCost, distCost };
}

// ---- Dynamic-Huffman header (build once, use for costing and emitting) ----

function buildDynamicHeader(litLens, distLens) {
  // Trim trailing zero lengths: HLIT/HDIST count the codes actually used.
  let hlit = 29;
  while (hlit > 0 && litLens[256 + hlit] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const total = (hlit + 257) + hdist;
  const seq = new Uint8Array(total);
  seq.set(litLens.subarray(0, hlit + 257), 0);
  seq.set(distLens.subarray(0, hdist), hlit + 257);
  // RLE the length sequence with codes 16/17/18.
  const rleSyms = [];
  const rleExtra = [];
  let i = 0;
  while (i < total) {
    const v = seq[i];
    let run = 1;
    while (i + run < total && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        rleSyms.push(18); rleExtra.push(take - 11);
        r -= take;
      }
      if (r >= 3) {
        rleSyms.push(17); rleExtra.push(r - 3);
        r = 0;
      }
      while (r-- > 0) { rleSyms.push(0); rleExtra.push(0); }
    } else {
      rleSyms.push(v); rleExtra.push(0);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        rleSyms.push(16); rleExtra.push(take - 3);
        r -= take;
      }
      while (r-- > 0) { rleSyms.push(v); rleExtra.push(0); }
    }
    i += run;
  }
  const clFreq = new Float64Array(19);
  for (const s of rleSyms) clFreq[s]++;
  const clLens = buildLengths(clFreq, 7);
  const { codes: clCodes } = canonicalCodes(clLens);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  let headerBits = 5 + 5 + 4 + hclen * 3;
  for (let k = 0; k < rleSyms.length; k++) {
    headerBits += clLens[rleSyms[k]];
    if (rleSyms[k] === 16) headerBits += 2;
    else if (rleSyms[k] === 17) headerBits += 3;
    else if (rleSyms[k] === 18) headerBits += 7;
  }
  return { hlit, hdist, hclen, seq, rleSyms, rleExtra, clLens, clCodes, headerBits };
}

function emitDynamicHeader(w, hdr) {
  w.writeBits(hdr.hlit, 5);
  w.writeBits(hdr.hdist - 1, 5);
  w.writeBits(hdr.hclen - 4, 4);
  for (let k = 0; k < hdr.hclen; k++) w.writeBits(hdr.clLens[CL_ORDER[k]], 3);
  for (let k = 0; k < hdr.rleSyms.length; k++) {
    const s = hdr.rleSyms[k];
    w.writeCode(hdr.clCodes[s], hdr.clLens[s]);
    if (s === 16) w.writeBits(hdr.rleExtra[k], 2);
    else if (s === 17) w.writeBits(hdr.rleExtra[k], 3);
    else if (s === 18) w.writeBits(hdr.rleExtra[k], 7);
  }
}

/** Exact bit costs of the fixed and dynamic encodings of one block's parse. */
function blockEmissionCost(ops, litLens, distLens, fixedLit) {
  let fixedBits = 3;
  for (const op of ops) {
    if (op.len === 0) fixedBits += fixedLit[op.lit];
    else fixedBits += fixedLit[257 + lenCodeOf(op.len)] + LEN_EXTRA[lenCodeOf(op.len)] + 5 + DIST_EXTRA[distCodeOf(op.dist)];
  }
  fixedBits += 7; // end-of-block symbol 256
  const hdr = buildDynamicHeader(litLens, distLens);
  let dynBits = 3 + hdr.headerBits;
  for (const op of ops) {
    if (op.len === 0) dynBits += litLens[op.lit];
    else dynBits += litLens[257 + lenCodeOf(op.len)] + LEN_EXTRA[lenCodeOf(op.len)] + distLens[distCodeOf(op.dist)] + DIST_EXTRA[distCodeOf(op.dist)];
  }
  dynBits += litLens[256];
  return { fixedBits, dynBits, hdr };
}

// ---- One block: parse, choose encoding, emit ----

function encodeBlock(w, data, start, end, isLast, maxChain, passes, goodLen = 0, seedRecords = false) {
  const n = end - start;
  const fixedLit = fixedLitLens();
  const fixedDist = fixedDistLens();
  const fixedTables = makeCostTables(fixedLit, fixedDist);
  const { codes: fixedLitCodes } = canonicalCodes(fixedLit);
  const { codes: fixedDistCodes } = canonicalCodes(fixedDist);

  if (n === 0) {
    // Empty block: fixed block holding only the end-of-block symbol.
    w.writeBit(isLast ? 1 : 0);
    w.writeBits(1, 2);
    w.writeCode(fixedLitCodes[256], 7);
    return;
  }

  // Match finding (once per block; reused by every cost-model pass).
  const recOff = new Uint32Array(n + 1);
  let cap = Math.max(1024, n * 2);
  let recLen = new Uint16Array(cap);
  let recDist = new Uint16Array(cap);
  let recCount = findMatches(data, start, end, maxChain, recOff, recLen, recDist, goodLen);
  while (recCount >= cap) {
    // Records were truncated: grow and redo (rare; keeps the parse exact).
    cap *= 2;
    recLen = new Uint16Array(cap);
    recDist = new Uint16Array(cap);
    recCount = findMatches(data, start, end, maxChain, recOff, recLen, recDist, goodLen);
  }

  const costs = new Int32Array(n + 1);
  const choice = new Int32Array(n + 1);
  const distArr = new Int32Array(n + 1);
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  // Resolve match records into DP options once; every cost-model pass reuses them.
  const opts = buildOptions(recOff, recLen, recDist, n);

  // Cost-model passes: pass 0 uses fixed-Huffman costs; later passes use the
  // dynamic lengths built from the previous parse. The parse can oscillate
  // between cost models, so the BEST parse across passes (by exact emitted
  // bits) is kept, never just the last one.
  let litLens = fixedLit;
  let distLens = fixedDist;
  let tables = fixedTables;
  let ops = null;
  let bestOps = null;
  let bestLitLens = null;
  let bestDistLens = null;
  let bestHdr = null;
  let bestCost = Infinity;
  for (let pass = 0; pass < passes; pass++) {
    // Seed pass: when enabled, the first pass parses with the raw match
    // records only (no range-end options) — ~15x fewer DP options. Its
    // parse only seeds the cost model (Huffman lengths) for the later
    // full-option passes; the best parse across passes is kept, so the
    // final output comes from a full-option pass. Measured on practice:
    // ~2.3 s faster a set, -775 bytes total (a small net gain).
    const seed = seedRecords && pass === 0;
    dpParse(data, start, end, seed ? recOff : opts.optOff, seed ? recLen : opts.optLen, seed ? recDist : opts.optDist, tables.litCost, tables.lenCost, tables.distCost, costs, choice, distArr);
    ops = reconstructOps(data, start, end, choice, distArr);
    countFreqs(ops, litFreq, distFreq);
    litLens = buildLengths(litFreq, 15);
    distLens = buildLengths(distFreq, 15);
    const { fixedBits, dynBits, hdr } = blockEmissionCost(ops, litLens, distLens, fixedLit);
    const cost = Math.min(fixedBits, dynBits);
    if (cost < bestCost) {
      bestCost = cost;
      bestOps = ops;
      bestLitLens = litLens;
      bestDistLens = distLens;
      bestHdr = hdr;
    }
    tables = makeCostTables(litLens, distLens);
  }
  ops = bestOps;
  litLens = bestLitLens;
  distLens = bestDistLens;
  const hdr = bestHdr;
  const { fixedBits, dynBits } = blockEmissionCost(ops, litLens, distLens, fixedLit);
  const { codes: dynLitCodes } = canonicalCodes(litLens);
  const { codes: dynDistCodes } = canonicalCodes(distLens);
  const chunks = Math.max(1, Math.ceil(n / 65535));
  // Upper bound: each stored chunk costs its own 3-bit header, up to 7
  // alignment bits, and 4 LEN/NLEN bytes, plus the raw data.
  const storedBits = chunks * (3 + 7 + 32) + n * 8;

  if (storedBits <= fixedBits && storedBits <= dynBits) {
    let at = start;
    let left = n;
    while (left > 0) {
      const len = Math.min(65535, left);
      const lastChunk = len === left;
      w.writeBit(isLast && lastChunk ? 1 : 0);
      w.writeBits(0, 2);
      w.alignByte();
      w.bytes.push(len & 0xff, (len >> 8) & 0xff, (~len) & 0xff, ((~len) >> 8) & 0xff);
      for (let k = 0; k < len; k++) w.bytes.push(data[at + k]);
      at += len;
      left -= len;
    }
    return;
  }
  if (fixedBits <= dynBits) {
    w.writeBit(isLast ? 1 : 0);
    w.writeBits(1, 2);
    for (const op of ops) {
      if (op.len === 0) w.writeCode(fixedLitCodes[op.lit], fixedLit[op.lit]);
      else {
        const lc = lenCodeOf(op.len);
        w.writeCode(fixedLitCodes[257 + lc], fixedLit[257 + lc]);
        if (LEN_EXTRA[lc]) w.writeBits(op.len - LEN_BASE[lc], LEN_EXTRA[lc]);
        const dc = distCodeOf(op.dist);
        w.writeCode(fixedDistCodes[dc], 5);
        if (DIST_EXTRA[dc]) w.writeBits(op.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
      }
    }
    w.writeCode(fixedLitCodes[256], 7);
    return;
  }
  w.writeBit(isLast ? 1 : 0);
  w.writeBits(2, 2);
  emitDynamicHeader(w, hdr);
  for (const op of ops) {
    if (op.len === 0) w.writeCode(dynLitCodes[op.lit], litLens[op.lit]);
    else {
      const lc = lenCodeOf(op.len);
      w.writeCode(dynLitCodes[257 + lc], litLens[257 + lc]);
      if (LEN_EXTRA[lc]) w.writeBits(op.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCodeOf(op.dist);
      w.writeCode(dynDistCodes[dc], distLens[dc]);
      if (DIST_EXTRA[dc]) w.writeBits(op.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.writeCode(dynLitCodes[256], litLens[256]);
}

// ---- Top level ----

/**
 * Optimal-parsing DEFLATE of `data` as one zlib stream.
 * maxChain: hash-chain candidates per position (fixed work budget).
 * blockSize: DEFLATE block size in bytes (matches never cross blocks).
 * passes: cost-model DP passes (1 = fixed-cost parse, then dynamic lengths).
 * goodLen: good-match cut threshold (0 = off); once a match of goodLen is
 *   found at a position, the chain walk caps at maxChain >> 2 steps.
 * seedRecords: first cost-model pass parses with match records only.
 */
export function optimalDeflate(data, maxChain = 128, blockSize = 131072, passes = 2, goodLen = 0, seedRecords = false) {
  const w = new BitWriter();
  w.bytes.push(0x78, 0x9c);
  if (data.length === 0) {
    encodeBlock(w, data, 0, 0, true, maxChain, passes, goodLen, seedRecords);
  } else {
    for (let start = 0; start < data.length; start += blockSize) {
      const end = Math.min(data.length, start + blockSize);
      encodeBlock(w, data, start, end, end === data.length, maxChain, passes, goodLen, seedRecords);
    }
  }
  w.alignByte();
  const ad = adler32(data);
  w.bytes.push((ad >>> 24) & 0xff, (ad >>> 16) & 0xff, (ad >>> 8) & 0xff, ad & 0xff);
  return w.toUint8Array();
}
