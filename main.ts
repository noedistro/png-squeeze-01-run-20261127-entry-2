// png-squeeze-01 entry v2: squeeze 1280x720 RGBA screenshots into the
// smallest lossless PNG. Pipeline: decode the stored PNG, screen palette /
// grey / RGB / RGBA forms with fixed / minsum / pairs / brute-force filter
// choices at zlib level 6, then write the winner with the best final
// deflate stream.
// No clock, no randomness, no environment as a source of variation: the
// same input bytes always produce the same output bytes. Never removes the
// output directory (the grader mounts /output as a volume): only mkdir +
// write.
//
// v2 changes vs v1r2 (evidence: EXP1/EXP2/EXP3 + prototype, practice set):
// (1) The optimal parse now also runs on FIXED-filter winners (v1r2 skipped
//     it, wrongly assuming a fixed winner gains nothing; EXP1 measured
//     642-3,451 bytes gained per fixed winner from a strong parse).
// (2) Screening prefers 'brute' when its zlib-6 is within 3% of the best
//     choice: EXP2 showed zlib-6 picks the wrong filter on 3 of 6 channel
//     images (i002/i006/i008) while the optimal parse prefers brute on 5
//     of 6; brute's per-row deflate selection aligns with the parse.
// (3) Parse effort is allocated by data, never by instance id: small data
//     (<=1 MiB) gets chain 512 / 3 passes / no good-match cut / no seed;
//     large RGB gets chain 256 / 3 passes; large RGBA fixed winners keep
//     zlib-9 (the strong parse there costs ~9 s for ~12 points - the
//     worst points/second on the practice set, and the wall is 60 s).
//     Adaptive winners keep v1r2's settings (chain 256/4 or 128/3, goodLen
//     64, seeded): on i003/i004/i006 those beat the strong parse or match
//     it while being faster.
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { decodePng, pngOf, ihdrOf } from './src/png.ts';
import { formsOf, chunkBytes } from './src/analyse.ts';
import { filteredAll } from './src/filter.ts';
import { optimalDeflate } from './src/deflate.ts';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const SCREEN = { level: 6, memLevel: 8 };
const ADAPTIVE = new Set(['minsum', 'pairs', 'brute']);
const BRUTE_MARGIN = 1.03; // prefer brute if its zlib-6 is within 3% of the best
const SMALL = 1048576; // 1 MiB

/**
 * Screen one image: every form, every filter choice, weighed by zlib level 6.
 * Within each form, 'brute' is preferred when its zlib-6 is within 3% of
 * that form's best choice (EXP2: the optimal parse prefers brute on 5 of 6
 * channel images, while zlib-6 picks a fixed filter on 3 of them). Returns
 * the winning {form, choice, data, zlib, bytes}.
 */
export function screenImage(rgba, width, height, brute = true) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    // Fixed filter 3 (Average) whole-image never wins screening on practice
    // (it loses by 25–45% everywhere), so it is not tried at all.
    const choices = [...form.filters];
    const usable = brute ? choices : choices.filter((c) => c !== 'brute');
    // One shared pass over the rows for every choice of this form.
    const datas = filteredAll(form.samples, width, height, form.bpp, usable);
    const scored = usable.map((choice) => {
      const data = datas.get(choice);
      const zlib = deflateSync(data, SCREEN);
      return { choice, data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes: zlib.length + chunks };
    });
    let pick = scored.reduce((a, b) => (b.bytes < a.bytes ? b : a));
    const bruteCand = scored.find((s) => s.choice === 'brute');
    if (bruteCand && bruteCand.bytes <= pick.bytes * BRUTE_MARGIN) pick = bruteCand;
    if (best === null || pick.bytes < best.bytes) {
      best = { form, choice: pick.choice, data: pick.data, zlib: pick.zlib, bytes: pick.bytes };
    }
  }
  return best;
}

/** Screen one image and return its winner (brute-preference on). */
export function pickWinner(rgba, width, height) {
  return screenImage(rgba, width, height, true);
}

/** The PNG of an image of `form` whose IDAT holds the zlib stream `idat`. */
export function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/**
 * Final deflate for a screened winner: the smaller of the optimal-parse
 * stream and zlib level 9, by exact byte count — so the entry is never
 * worse than the level-9 pipeline on any image. Parse effort is a function
 * of the data (size, colour type, filter choice), never of the instance id:
 * - Adaptive winner (minsum / pairs / brute): v1r2's settings. Small data
 *   gets chain 256, 4 passes, good-match cut 64, seeded; large data gets
 *   chain 128, 3 passes, good-match cut 64, seeded. Measured on i003 /
 *   i004 / i006 these beat or match the strong parse while being faster.
 * - Fixed winner (0 / 1 / 2 / 4), small data (<=1 MiB): strong parse,
 *   chain 512, 3 passes, no good-match cut, unseeded. EXP3: this keeps
 *   ~98% of the strongest parse's gain (i001/i005/i008: 566/1,158/1,230
 *   bytes over zlib-9) at the lowest time that still gains.
 * - Fixed winner, large RGB data: strong parse, chain 256, 3 passes, no
 *   good-match cut, unseeded (i002: 3,446 bytes over zlib-9).
 * - Fixed winner, large RGBA data: keep zlib-9. The strong parse there
 *   costs ~9 s for ~12 points on the practice set (the worst
 *   points/second) and the wall is 60 s for all 8 images.
 */
export function finalDeflate(data, form, choice) {
  const l9 = deflateSync(data, { level: 9 });
  if (typeof choice === 'number') {
    const small = data.length <= SMALL;
    if (!small && form.colourType !== 2) return l9; // large non-RGB fixed: keep zlib-9
    const chain = small ? 512 : 256;
    const blockSize = form.colourType === 3 ? data.length : 1048576;
    const opt = optimalDeflate(data, chain, blockSize, 3, 0, false);
    return opt.length <= l9.length ? opt : l9;
  }
  // Adaptive winner: v1r2's settings (unchanged).
  const small = data.length <= SMALL;
  const chain = small ? 256 : 128;
  const passes = small ? 4 : 3;
  const goodLen = 64;
  const blockSize = form.colourType === 3 ? data.length : 1048576;
  const opt = optimalDeflate(data, chain, blockSize, passes, goodLen, true);
  return opt.length <= l9.length ? opt : l9;
}

/** Encode one RGBA image (1280x720) to its smallest PNG bytes. */
export function encodeImage(rgba, width, height) {
  const best = screenImage(rgba, width, height, true);
  const stream = finalDeflate(best.data, best.form, best.choice);
  const out = pngOfForm(width, height, best.form, stream);
  if (out.length > 4194304) return null;
  return out;
}

/** Process one instance: decode, encode, write. Falls back to a verbatim copy on any failure. */
function processInstance(id) {
  const inPath = join(I, id, 'image.png');
  const outDir = join(O, id);
  const outPath = join(outDir, 'image.png');
  let input = null;
  try {
    const st = statSync(inPath);
    if (!st.isFile()) return;
    input = readFileSync(inPath);
  } catch {
    return; // input cannot be read at all: skip the instance, keep the run alive
  }
  try {
    mkdirSync(outDir, { recursive: true });
    const dec = decodePng(input, { width: 1280, height: 720 });
    if (!dec.ok) throw new Error(dec.why);
    const out = encodeImage(dec.rgba, dec.width, dec.height);
    if (out === null) throw new Error('encoded answer over 4 MiB');
    writeFileSync(outPath, out);
  } catch (err) {
    // Any failure: write the input bytes verbatim if readable (a valid stored
    // PNG stays a valid 0-point answer; a malformed one stays unanswered),
    // never leave the instance unwritten, never abort the run.
    try {
      mkdirSync(outDir, { recursive: true });
      writeFileSync(outPath, input);
    } catch {
      // nothing more can be done for this instance
    }
    process.stderr.write(`png-squeeze: ${id}: ${err && err.message ? err.message : err}\n`);
  }
}

let ids = [];
try {
  ids = readdirSync(I).sort();
} catch {
  ids = [];
}
for (const id of ids) {
  try {
    if (!existsSync(join(I, id, 'image.png'))) continue;
    processInstance(id);
  } catch {
    // never let one instance kill the run
  }
}
