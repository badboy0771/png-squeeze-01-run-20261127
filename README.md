# png-squeeze-01-run-20261127

Entry for the make.fun bounty "Squeeze screenshots into the smallest PNG" ($100, deadline 29 Nov 2026 12:00 WIB).

[![png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/badboy0771/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/badboy0771/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

## What it does

`main.ts` (Node 22, built-ins only, no network) reads the 8 screenshots
(`1280x720` RGBA) from `/input/<id>/image.png` and writes a lossless,
byte-minimal PNG to `/output/<id>/image.png` for each — in one run, in about
6 seconds, fully deterministic (two runs produce byte-identical output).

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
4. **Compression**: the winner's filtered data is compressed with zlib
   level 9 (default and filtered strategies) and the smaller stream wins.

Round 1 also ran a from-scratch optimal-parsing deflate here (hash-chain
LZ77 + dynamic-programming parse + dynamic Huffman, zopfli-style). It beat
zlib level 9 by ~4-5% but cost ~31 s of the 36 s round-1 runtime, and the
dev grade timed out at the 60 s wall — so round 1 was rejected on
`run_completes`. Round 2 deletes the optimal parser: profiling showed its
cheap form (short chain, one iteration, implied matches inside a match)
never beats zlib level 9 on these screenshots, so it only ever lost while
eating the wall.

The output PNG has bit depth 8, is not interlaced, and contains only IHDR,
PLTE (type 3 only), tRNS, IDAT and IEND chunks, with correct CRCs and a
single zlib stream in IDAT.

## Practice results (kit scorer, 8 instances)

| instance | theme | bytes | points |
|----------|-------|------:|-------:|
| i001 | flat  | 12,496 | 718.370 |
| i002 | rich  | 52,273 | 700.442 |
| i003 | alpha | 108,320 | 664.022 |
| i004 | grey  | 110,259 | 668.245 |
| i005 | flat  | 16,552 | 742.251 |
| i006 | rich  | 178,840 | 689.890 |
| i007 | alpha | 60,890 | 701.871 |
| i008 | grey  | 24,900 | 714.083 |

**Total: 699,897** (scale = 666,667; house baseline fixed-paeth = 420,399).
All 8 instances exact (lossless), `passed: 1`. Runtime ~6 s for all 8,
deterministic across runs. Round 1 scored 719,979 in ~36 s but timed out
in the dev grade; round 2 trades ~20,000 points for a 6x faster run that
fits the 60 s wall with room to spare.
