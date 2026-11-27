# png-squeeze-01-run-20261127

Entry for the make.fun bounty "Squeeze screenshots into the smallest PNG" ($100, deadline 29 Nov 2026 12:00 WIB).

[![png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/badboy0771/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/badboy0771/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)

## What it does

`main.ts` (Node 22, built-ins only, no network) reads the 8 screenshots
(`1280x720` RGBA) from `/input/<id>/image.png` and writes a lossless,
byte-minimal PNG to `/output/<id>/image.png` for each — in one run, in about
36 seconds, fully deterministic (two runs produce byte-identical output).

## How it works

1. **Decode** the input PNG to RGBA (own decoder: parse IHDR/IDAT, inflate
   with `node:zlib`).
2. **Colour-type reduction**: count unique colours — if ≤ 256, write a
   palette image (type 3, plus `tRNS` when any alpha < 255); if R = G = B
   everywhere, write grey (type 0) or grey+alpha (type 4); if all alpha is
   255, write RGB (type 2); otherwise RGBA (type 6). A single transparent
   colour value becomes a `tRNS` key. Colours of fully transparent pixels
   are preserved exactly.
3. **Filter choice**: per row, try fixed filters 0/1/2/4 plus
   minimum-sum and fewest-pairs heuristics; every candidate form+filter is
   screened by a full zlib level 6 run and the smallest wins.
4. **Compression**: the winner's filtered data is compressed twice — zlib
   level 9 (default and filtered strategies) and an optimal-parsing deflate
   (hash-chain LZ77 + dynamic-programming parse + dynamic Huffman, in the
   manner of zopfli) — and the smaller stream wins. The chain limit is
   adaptive by work size (768 for small filtered images, 512 for large
   ones), which keeps the whole run well under the 60 s wall.

The output PNG has bit depth 8, is not interlaced, and contains only IHDR,
PLTE (type 3 only), tRNS, IDAT and IEND chunks, with correct CRCs and a
single zlib stream in IDAT.

## Practice results (kit scorer, 8 instances)

| instance | theme | bytes | points |
|----------|-------|------:|-------:|
| i001 | flat  | 12,244 | 730.771 |
| i002 | rich  | 49,889 | 721.157 |
| i003 | alpha | 103,782 | 690.820 |
| i004 | grey  | 105,188 | 698.833 |
| i005 | flat  | 15,537 | 778.496 |
| i006 | rich  | 174,227 | 706.094 |
| i007 | alpha | 60,890 | 701.871 |
| i008 | grey  | 24,188 | 731.790 |

**Total: 719,979** (scale = 666,667; reference compressor ≈ 760–790).
All 8 instances exact (lossless), `passed: 1`. Runtime ~36 s for all 8,
deterministic across runs.
