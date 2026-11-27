// Tests for PNG Squeeze v2 (TDD, derived from RULES.txt + evidence).
// Run: node --test tests/test.mjs  (from the entry-2 repo root)
import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { decodePng, pngOf, ihdrOf } from '../src/png.ts';
import { formsOf, chunkBytes } from '../src/analyse.ts';
import { filteredAll } from '../src/filter.ts';
import { finalDeflate, screenImage, pickWinner } from '../main.ts';

const W = 1280, H = 720;

// Build a synthetic RGBA image: flat colour blocks (compressible, palette-able).
function flatRgba(colours, w = 64, h = 64) {
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const c = colours[(Math.floor(y / 8) + Math.floor(x / 8)) % colours.length];
    const i = (y * w + x) * 4;
    rgba[i] = c[0]; rgba[i + 1] = c[1]; rgba[i + 2] = c[2]; rgba[i + 3] = c[3];
  }
  return rgba;
}
// Build a synthetic RGBA image with noisy alpha (RGBA, large, low parse ROI).
function noisyAlphaRgba(w = 128, h = 128) {
  const rgba = new Uint8Array(w * h * 4);
  let s = 12345;
  for (let i = 0; i < rgba.length; i += 4) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    rgba[i] = (s >> 8) & 255; rgba[i + 1] = (s >> 16) & 255; rgba[i + 2] = (s >> 24) & 255;
    rgba[i + 3] = 128 + ((s >> 4) & 127);
  }
  return rgba;
}

test('fixed winner, small data: strong parse beats zlib-9', () => {
  const rgba = flatRgba([[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [255, 255, 0, 255]]);
  const best = screenImage(rgba, 64, 64, true);
  // flat palette image: winner should be a fixed filter (0, a number) on palette form
  assert.equal(best.choice, 0);
  const z9 = deflateSync(best.data, { level: 9 });
  const out = finalDeflate(best.data, best.form, best.choice);
  assert.ok(out.length <= z9.length, `parse ${out.length} should be <= zlib-9 ${z9.length}`);
  assert.ok(out.length < z9.length, 'strong parse should strictly beat zlib-9 on flat palette data');
});

test('adaptive winner: parse is applied and beats zlib-9', () => {
  const rgba = flatRgba([[10, 20, 30, 255], [200, 210, 220, 255], [5, 5, 5, 255]]);
  const best = screenImage(rgba, 64, 64, true);
  const z9 = deflateSync(best.data, { level: 9 });
  const out = finalDeflate(best.data, best.form, best.choice);
  assert.ok(out.length <= z9.length, `parse ${out.length} should be <= zlib-9 ${z9.length}`);
});

test('large RGBA fixed winner: zlib-9 kept (no strong parse, wall protection)', () => {
  // Direct test of finalDeflate's rule: a large (>1 MiB) RGBA fixed winner
  // must skip the expensive strong parse and keep zlib-9 exactly.
  const n = 1280 * 720 * 4 + 720; // 3,686,400 filtered bytes (RGBA 1280x720)
  const data = new Uint8Array(n);
  let s = 987654321;
  for (let i = 0; i < n; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; data[i] = (s >> 16) & 255; }
  const form = { colourType: 6 };
  const z9 = deflateSync(data, { level: 9 });
  const out = finalDeflate(data, form, 0);
  assert.equal(out.length, z9.length, 'large RGBA fixed winner must keep zlib-9 (skip strong parse)');
  assert.ok(Buffer.from(out).equals(Buffer.from(z9)), 'output bytes must equal zlib-9 bytes');
});

test('screening: brute preferred when within 3% of best zlib-6', () => {
  // Synthetic RGB channel image (r=x, g=y, b=(x+y)%256): brute's zlib-6 is
  // 702 vs best 701 (+0.14%, within 3%), so the brute-preference must pick it.
  const W = 256, H = 256;
  const rgba = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    rgba[i] = x; rgba[i + 1] = y; rgba[i + 2] = (x + y) % 256; rgba[i + 3] = 255;
  }
  const w = pickWinner(rgba, W, H);
  assert.equal(w.choice, 'brute');
});

test('determinism: same input gives identical output', () => {
  const rgba = flatRgba([[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [255, 255, 0, 255]]);
  const a = screenImage(rgba, 64, 64, true);
  const b = screenImage(rgba, 64, 64, true);
  assert.equal(a.choice, b.choice);
  assert.ok(Buffer.from(a.data).equals(Buffer.from(b.data)));
  const fa = finalDeflate(a.data, a.form, a.choice);
  const fb = finalDeflate(b.data, b.form, b.choice);
  assert.ok(Buffer.from(fa).equals(Buffer.from(fb)));
});

test('edge: 1x1 image', () => {
  const rgba = new Uint8Array([9, 8, 7, 255]);
  const best = screenImage(rgba, 1, 1, true);
  const out = finalDeflate(best.data, best.form, best.choice);
  assert.ok(out.length > 0);
});

test('edge: all-transparent image', () => {
  const rgba = new Uint8Array(64 * 64 * 4); // all zeros (transparent black)
  const best = screenImage(rgba, 64, 64, true);
  const out = finalDeflate(best.data, best.form, best.choice);
  assert.ok(out.length > 0);
  // all-transparent must compress to something tiny
  assert.ok(out.length < 500, `all-transparent should be tiny, got ${out.length}`);
});

test('edge: all-same-colour image', () => {
  const rgba = new Uint8Array(64 * 64 * 4);
  for (let i = 0; i < rgba.length; i += 4) { rgba[i] = 42; rgba[i + 1] = 43; rgba[i + 2] = 44; rgba[i + 3] = 255; }
  const best = screenImage(rgba, 64, 64, true);
  const out = finalDeflate(best.data, best.form, best.choice);
  assert.ok(out.length < 500, `all-same-colour should be tiny, got ${out.length}`);
});

test('round-trip: decode(encode(x)) == x', () => {
  const rgba = flatRgba([[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [255, 255, 0, 255]]);
  const best = screenImage(rgba, 64, 64, true);
  const stream = finalDeflate(best.data, best.form, best.choice);
  const chunks = [['IHDR', ihdrOf(64, 64, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', stream]);
  chunks.push(['IEND', new Uint8Array(0)]);
  const png = pngOf(chunks);
  const dec = decodePng(png, { width: 64, height: 64 });
  assert.ok(Buffer.from(dec.rgba).equals(Buffer.from(rgba)), 'round-trip must reproduce the RGBA pixels');
});
