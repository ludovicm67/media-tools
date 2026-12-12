---
"@ludovicm67/mp4-tools": minor
---

Make `fix` robust and lossless when chaining (`prev = fix(prev, next)`):

- a chunk boundary inside a `moof`/`mdat` box, or between a `moof` and its `mdat`, no longer drops the whole fragment: the incomplete fragment is completed by the next chunk;
- the incomplete end of a chunk is no longer lost: it is kept in a trailing `uuid` box that players ignore, and the next call to `fix` completes it;
- fix 64-bit box sizes (they were read from the wrong offset), support `uuid` box headers and boxes with a size of 0, reject malformed sizes, and never read out of bounds or loop forever on malformed data (malformed data is skipped up to the next `moof`);
- keep unknown top-level boxes (`styp`, `sidx`, `emsg`, `free`, …), drop `mfra` (its absolute offsets are wrong once fixed);
- harden `parseFtypBox`, `parseMoovBox`, `parseMoofBox` and `parseMdatBox` (they now take the header size into account and throw `InvalidBoxError`/`RangeError` on malformed input);
- accept any `Uint8Array`, and do not require `@types/node` in the type declarations;
- add `createFixer()`, a stateful fixer returning outputs without any incomplete box, and the `readBoxHeader`, `scanBoxes` and `InvalidBoxError` low-level helpers;
- CLI: report errors on stderr with exit code 1, and make `merge` drop the repeated `ftyp`/`moov` boxes of fixed chunks (and reject chunks of different recordings) instead of concatenating the files.
