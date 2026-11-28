# png-squeeze-01-run-20261127

A lossless PNG compressor for 1280x720 RGBA screenshots, written in pure
TypeScript (Node 22, no dependencies beyond Node builtins). It reads
`/input/<id>/image.png` for `i001`..`i008` and writes the smallest PNG it
can find for each to `/output/<id>/image.png`.

## Approach

1. **Decode** the input PNG to RGBA with a small self-contained decoder
   (all five colour types, all five filters, tRNS/PLTE aware).
2. **Colour-type reduction.** The image is analysed once (unique colours,
   opaque?, grey?):
   - ≤ 256 distinct RGBA colours: two palette forms — entries by
     descending frequency, and transparent-first by luminance (with
     `tRNS` trimmed to the last non-opaque entry). The plain grey/RGB
     form is *also* tried, because a frequency-ordered palette can be
     far worse than the plain form on smooth images (e.g. 232 greys).
   - All grey: colour type 0 (or 4 with alpha), or type 0 + a `tRNS` key
     when alpha is only 0/255 with a single transparent grey that no
     opaque pixel uses.
   - All opaque: colour type 2; otherwise type 2 + `tRNS` key under the
     same single-transparent-colour condition, else type 6 (RGBA).
   - Every pixel, including fully transparent pixels' colours, is
     preserved exactly.
3. **Filter search.** For each form, several filtered versions are built:
   - per-row adaptive by an entropy-style byte cost (`mincost`),
   - per-row fewest distinct neighbouring byte pairs (`pairs`),
   - **brute force**: each row's five filtered trials are actually
     compressed (zlib level 4, the previous 32 KiB of filtered data as
     dictionary) and the smallest kept — this measures the true deflate
     cost, including LZ77 matches,
   - fixed filters 0 (None), 2 (Up), 4 (Paeth) for every row. Fixed
     None often beats every adaptive choice on flat images, because a
     per-row cost estimate cannot see the long LZ77 runs it preserves.
4. **Deflate.** Each filtered stream is compressed with Node's zlib at
   level 9, `memLevel` 9, with both the default and the filtered
   strategy; the smallest complete PNG (IHDR/PLTE/tRNS/IDAT/IEND, correct
   CRCs, one zlib stream) wins. The winner is always picked by actual
   compressed size, never by a cost estimate alone.
5. **Determinism.** The candidate set is fixed and the program never
   reads the clock, the environment, or anything outside
   `/bot`, `/input`, `/output`, `/tmp`, so two runs are byte-identical.

## Practice-set result

Kit scorer on the practice set: **703,048** (house baseline 420,399;
reference ≈ 770,000), 8/8 instances exact.

| instance | bytes | points |
|----------|-------|--------|
| i001 | 12,496 | 718 |
| i002 | 52,273 | 700 |
| i003 | 108,156 | 665 |
| i004 | 106,248 | 692 |
| i005 | 16,552 | 742 |
| i006 | 178,840 | 690 |
| i007 | 60,890 | 702 |
| i008 | 24,900 | 714 |

Runtime on the practice set is ~31 s on one CPU, inside the 60 s wall.
