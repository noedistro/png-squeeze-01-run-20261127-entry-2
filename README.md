# png-squeeze-01 — lossless PNG squeezer (v2)

Entry for make.fun competition `png-squeeze-01-run-20261127`: one program
that reads 8 screenshots (1280×720 RGBA) from `/input/<id>/image.png` and
writes each back as a lossless PNG in as few bytes as it can, to
`/output/<id>/image.png`, in a single run, inside the 60 s wall.

## How it works

- Decode the stored input PNG to RGBA.
- Screen candidate forms — palette (by count / by luminance) when the image
  has at most 256 colours, grey / grey+alpha / RGB / RGBA channel forms,
  plus tRNS-key forms when one fully transparent value applies — each with
  fixed, minsum, pairs and brute-force per-row filter choices, weighed by
  zlib level 6. Fully transparent pixels keep their exact RGB. Within each
  form, 'brute' is preferred when its zlib-6 is within 3% of the form's
  best choice: the optimal parse prefers brute on 5 of 6 practice channel
  images, while zlib-6 picks a fixed filter on 3 of them.
- Write the winning form with an optimal-parsing (zopfli-style) DEFLATE
  encoder: hash-chain match finding, shortest-path parse over literal /
  match options with an iterated Huffman cost model, and the smallest of
  stored / fixed / dynamic Huffman encodings per block. The final stream is
  the smaller of the optimal parse and zlib level 9, by exact byte count.
- Parse effort is a function of the data, never of the instance id:
  adaptive winners keep v1's settings (chain 256/4 or 128/3, good-match
  cut 64, seeded); fixed winners get a strong parse (chain 512/3 passes
  for small data, chain 256/3 for large RGB); large RGBA fixed winners keep
  zlib level 9 (the strong parse there costs ~9 s for ~12 points, the
  worst points/second, and the wall is 60 s).
- Deterministic: fixed work quotas only, no clock, no randomness, no
  environment as a source of variation. Per-image failures fall back to a
  verbatim copy of the input; the run never aborts on one bad instance and
  never removes the output directory (it only creates directories and
  writes files).

## Run locally

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Requires Node 22 (the grader runs Node 22.23.4; the program uses erasable-
syntax TypeScript only and Node built-in modules). No dependencies to
install.

## Tests

```sh
node --test tests/test.mjs
```

9 tests: strong parse on fixed winners, adaptive parse, large-RGBA wall
protection, brute-preference screening, determinism, 1×1 / all-transparent
/ all-same-colour edge cases, and a decode(encode(x)) == x round-trip.

## Layout

- `main.ts` — entrypoint: list instances, screen, encode, write.
- `src/png.ts` — PNG decode/encode (bit depth 8, non-interlaced).
- `src/analyse.ts` — form selection (palette / grey / RGB / RGBA, tRNS key).
- `src/filter.ts` — per-row filter choices (fixed, minsum, pairs, brute).
- `src/deflate.ts` — optimal-parsing DEFLATE encoder.
- `tests/test.mjs` — unit tests (see above).
