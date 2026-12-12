# @ludovicm67/mp4-tools

## 1.1.0

### Minor Changes

- 33153bb: The `fix` command of the `mp4-tools`, `ogg-tools` and `webm-tools` CLIs can now fix all the chunks of a recording at once: `fix chunk-0 chunk-1 chunk-2 … --out-dir fixed/` writes one playable file per chunk in the directory (`-o` still fixes one chunk). For MP4, the chunks go through `createFixer`, so an incomplete fragment at the end of a chunk is completed by the next one instead of being written twice.
- 29895ba: The `fix` command of the `mp4-tools`, `ogg-tools` and `webm-tools` CLIs no longer needs the first chunk of the recording: `fix chunk-5 -o out` recovers a chunk alone (using `recover()`), and when the first chunk given has no header, `fix prev next -o out` and `fix … --out-dir` recover each chunk, reusing the header of the first recovered one. New options: `--header <file>` (header donor), `--channels` and `--sample-rate` (values of a synthesized header). What was recovered and guessed is printed, with the warnings.
- a443bbb: CLI: add a `display <file name> [--json]` command, printing the box tree of a MP4 file (type, offset, size and header size of each box, key fields of `ftyp`/`mvhd`/`tkhd`/`mdhd`/`hdlr`/`mfhd`/`tfhd`/`tfdt`/`trun`, trailing incomplete box, rest box written by `fix`, malformed data) as text or as JSON, and `-V, --version`.
  The CLI now uses the shared helper of `@ludovicm67/media-tools-utils` (same commands, options, outputs and exit codes).
- 00e4e0d: Add `merge(chunks, { debug?, onWarning? })`, the logic of the `merge` command of the CLI, to merge the raw chunks and/or the fixed outputs of a recording into one file (each fragment exactly once). The CLI now uses it.
- dae1132: Add `recover(chunk, { hints?, header?, debug? })`, to make a fragmented MP4 chunk playable without the first chunk of the recording: the chunk is resynchronized on its first valid `moof` box, the complete samples of a truncated `mdat` are kept, fragments are rebuilt with rebased decode times, and the `ftyp`/`moov` boxes come from the chunk, from a "header donor" (the first chunk of another recording; track IDs are checked and renumbered if needed), or are synthesized for an Opus or AAC track from the samples and the hints. It returns the recovered file and a report of what was inferred, guessed, skipped and dropped.
- ab3cfd5: Make `fix` robust and lossless when chaining (`prev = fix(prev, next)`):

  - a chunk boundary inside a `moof`/`mdat` box, or between a `moof` and its `mdat`, no longer drops the whole fragment: the incomplete fragment is completed by the next chunk;
  - the incomplete end of a chunk is no longer lost: it is kept in a trailing `uuid` box that players ignore, and the next call to `fix` completes it;
  - fix 64-bit box sizes (they were read from the wrong offset), support `uuid` box headers and boxes with a size of 0, reject malformed sizes, and never read out of bounds or loop forever on malformed data (malformed data is skipped up to the next `moof`);
  - keep unknown top-level boxes (`styp`, `sidx`, `emsg`, `free`, …), drop `mfra` (its absolute offsets are wrong once fixed);
  - harden `parseFtypBox`, `parseMoovBox`, `parseMoofBox` and `parseMdatBox` (they now take the header size into account and throw `InvalidBoxError`/`RangeError` on malformed input);
  - accept any `Uint8Array`, and do not require `@types/node` in the type declarations;
  - add `createFixer()`, a stateful fixer returning outputs without any incomplete box, and the `readBoxHeader`, `scanBoxes` and `InvalidBoxError` low-level helpers;
  - CLI: report errors on stderr with exit code 1, and make `merge` drop the repeated `ftyp`/`moov` boxes of fixed chunks (and reject chunks of different recordings) instead of concatenating the files.

### Patch Changes

- 059bddf: Leaner published packages: stop shipping the TypeScript build cache (`tsconfig.tsbuildinfo`) and declaration maps that pointed to unpublished sources, and mark packages as side-effect free for bundlers. `@ludovicm67/media-tools` no longer depends on the unused `buffer` package directly.
- Updated dependencies [33153bb]
- Updated dependencies [29895ba]
- Updated dependencies [059bddf]
- Updated dependencies [c7c77cf]
- Updated dependencies [8433799]
  - @ludovicm67/media-tools-utils@1.1.0

## 1.0.1

### Patch Changes

- 5ac05a1: Add a `#!/usr/bin/env node` shebang to the CLI entry points so the published `bin` executables run with Node instead of being interpreted as shell scripts (which caused `syntax error near unexpected token '('` and `import: unable to open X server` errors when run via `npx`).

## 1.0.0

### Major Changes

- b3897b9: Convert code base to TypeScript.

### Patch Changes

- Updated dependencies [b3897b9]
  - @ludovicm67/media-tools-utils@1.0.0

## 0.2.9

### Patch Changes

- 229b77d: Upgrade dependencies
- Updated dependencies [229b77d]
  - @ludovicm67/media-tools-utils@0.1.10

## 0.2.8

### Patch Changes

- e425a7f: Improve handling of optional types

## 0.2.7

### Patch Changes

- db5d22e: Improve the way types are generated
- Updated dependencies [db5d22e]
  - @ludovicm67/media-tools-utils@0.1.8

## 0.2.6

### Patch Changes

- 98d7fc9: Regenerate types
- Updated dependencies [98d7fc9]
  - @ludovicm67/media-tools-utils@0.1.7

## 0.2.5

### Patch Changes

- e4ce2ed: Improve typings
- Updated dependencies [e4ce2ed]
  - @ludovicm67/media-tools-utils@0.1.6

## 0.2.4

### Patch Changes

- 76084c1: Remove types
- Updated dependencies [76084c1]
  - @ludovicm67/media-tools-utils@0.1.5

## 0.2.3

### Patch Changes

- c0a4cea: Replace NPM with Yarn
- Updated dependencies [c0a4cea]
  - @ludovicm67/media-tools-utils@0.1.4

## 0.2.2

### Patch Changes

- 786fee9: Change how packages are built
- Updated dependencies [786fee9]
  - @ludovicm67/media-tools-utils@0.1.3

## 0.2.1

### Patch Changes

- 230dd15: Upgrade dependencies
- Updated dependencies [230dd15]
  - @ludovicm67/media-tools-utils@0.1.2

## 0.2.0

### Minor Changes

- 654c7ae: Export a `fix` function that can be used to fix a chunk using the previous chunk.

### Patch Changes

- e441529: Improve the CLI for fixes, so that it supports working with the rest of the previous chunk.

## 0.1.1

### Patch Changes

- c943838: Include types
- Updated dependencies [c943838]
  - @ludovicm67/media-tools-utils@0.1.1

## 0.1.0

### Minor Changes

- e86a78b: Initial release

### Patch Changes

- Updated dependencies [826791a]
  - @ludovicm67/media-tools-utils@0.1.0
