// Row filtering for png-squeeze-01: fixed, minsum, pairs and brute-force
// per-row filter choice. Brute force weighs each of the five filters by
// deflating the trial row (with its filter byte) after the previous 32 KiB
// of filtered data, at zlib level 4 — the reference's edge over the scale.
import { deflateSync } from 'node:zlib';
import { filterRow, signedSum } from './png.ts';

/** How many bytes written before a row brute force compresses its trials after. */
const BRUTE_CONTEXT = 32768;
/** The zlib level brute force weighs a row's trials at. */
const BRUTE_LEVEL = 4;

/** The fewest-distinct-pairs heuristic's cost: distinct pairs of neighbouring bytes in a filtered row. */
export function pairsOf(row, seen, stamp) {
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

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples),
 * each row behind its filter byte, by `choice`: a filter type (0 to 4) for
 * every row, or 'minsum', 'pairs' or 'brute' (the lower type on a tie);
 * written into `raw` when given.
 */
export function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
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
      let cost;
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

/**
 * All `choices` for one form in a single pass over the rows: the five trial
 * filterings are computed once per row and shared by every choice, instead
 * of re-filtering each row five times per heuristic choice. Identical
 * picks to calling filtered() once per choice (same trials, same costs,
 * same per-choice state); only the work is shared. Returns a Map choice->data.
 */
export function filteredAll(samples, width, height, bpp, choices) {
  const stride = width * bpp;
  const size = height * (stride + 1);
  const datas = new Map();
  for (const c of choices) datas.set(c, new Uint8Array(size));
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
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, trial[t].subarray(1));
    for (const choice of choices) {
      const raw = datas.get(choice);
      if (typeof choice === 'number') {
        raw.set(trial[choice], at);
        continue;
      }
      const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      let type = 0;
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        let cost;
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
  }
  return datas;
}
