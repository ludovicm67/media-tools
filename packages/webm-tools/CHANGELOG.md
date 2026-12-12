# @ludovicm67/webm-tools

## 1.1.0

### Minor Changes

- 33153bb: The `fix` command of the `mp4-tools`, `ogg-tools` and `webm-tools` CLIs can now fix all the chunks of a recording at once: `fix chunk-0 chunk-1 chunk-2 … --out-dir fixed/` writes one playable file per chunk in the directory (`-o` still fixes one chunk). For MP4, the chunks go through `createFixer`, so an incomplete fragment at the end of a chunk is completed by the next one instead of being written twice.
- 29895ba: The `fix` command of the `mp4-tools`, `ogg-tools` and `webm-tools` CLIs no longer needs the first chunk of the recording: `fix chunk-5 -o out` recovers a chunk alone (using `recover()`), and when the first chunk given has no header, `fix prev next -o out` and `fix … --out-dir` recover each chunk, reusing the header of the first recovered one. New options: `--header <file>` (header donor), `--channels` and `--sample-rate` (values of a synthesized header). What was recovered and guessed is printed, with the warnings.
- 8433799: CLI: add a `--json` option to the `display` command, printing the element tree as JSON, and `-V, --version`.
  The CLI now uses the shared helper of `@ludovicm67/media-tools-utils` (same commands, options, outputs and exit codes; `fix --debug` now also logs the output path).
- a595f82: Make fixed WebM chunks and recordings report their duration, and be seekable:

  - `fix()` now writes `Info > Duration` in its outputs (from the end of the last complete frame), so that players show their real duration instead of `Infinity` (MediaRecorder doesn't write it), and adds a Cues element (an index of the Clusters) before the first Cluster, so that Chromium can seek in Firefox recordings. The media data is not changed. The SeekHead and Cues elements of the next chunk are removed, as their content is wrong. Use `fix(prev, next, { duration: false, cues: false })` to keep the previous output.
  - New `fixDuration(file, options?)` for a whole recording (for example `new Blob(chunks)`): writes the Duration and the Cues (`{ cues: false }` to skip them) and, for complete files, known Segment and Cluster sizes. It is idempotent.
  - `merge()` of outputs of `fix` now writes the Duration of the whole merged file (not the one of the first output) and Cues for its own Clusters, with known sizes; raw chunks are still concatenated as they are.
  - `recover()` outputs get a Duration (of the recovered frames) and Cues too, with known sizes; the Duration and Cues of a header donor are never copied. The CLI `fix` command gets the same outputs.
  - New exported types: `FixOptions` and `FixDurationOptions`.

- 5fdf070: Add `merge(chunks, { debug?, onWarning? })`, to merge the raw chunks (validated concatenation) or the outputs of `fix` of a recording into one complete file: the repeated headers and trailing incomplete elements are dropped and the timestamps are made continuous, every frame being kept exactly once.
- 4dc7468: Add `recover(chunk, { hints?, header?, debug? })`, to make a WebM chunk playable without the first chunk of the recording: the chunk is resynchronized on the first valid Cluster or block, the incomplete end is dropped, timestamps are rebased, and the header comes from the chunk, from a "header donor" (the first chunk of another recording; tracks are checked and renumbered if needed), or is synthesized from the data (Opus tracks from their packets and timestamps, VP8/VP9 tracks from their keyframes) and the hints. It returns the recovered file and a report of what was inferred, guessed, skipped and dropped.
- 169c3e1: Make the WebM decoder and `fix()` correct and robust:

  - `fix()` no longer duplicates the last block of the previous chunk, puts the carried-over blocks in a new Cluster when needed, keeps the timing between Clusters (Clusters at 0, 1023 and 2046 ms were rewritten as 0, 1023, 1023), rebases each output to start at 0, and throws if the previous chunk has no complete header. Chaining `fix()` over all the chunks of a recording loses and duplicates no frame.
  - The decoder builds the real element tree (parents were closed after each child), supports unknown-size elements of any size length (as written by MediaRecorder), decodes zero-length elements at the end of the data, and throws a `WebMDecodeError` with a byte offset on invalid data instead of hanging, overflowing the stack or returning `NaN`. Truncated data is not an error.
  - Values: integers of any length (`bigint` beyond 2^53), 0-length floats, dates as signed nanoseconds since 2001-01-01, UTF-8 strings decoded with `TextDecoder` (they were `null` in browsers). `tag` is now the full EBML ID, as used by `ebmlSchema`.
  - Timestamps are written with the exact size of their field.
  - `decode` only copies the input when timestamps are rewritten, and is faster.
  - New exports: `display`, `WebMDecodeError`, and the `DecodeOptions`, `DecodeResult`, `EBMLEvent`, `TagObject`, `TagValue`, `SchemaInfo` and `LibOptions` types.
  - CLI: errors are printed on stderr with a non-zero exit code, `merge` only decodes the chunks with `--debug`.

### Patch Changes

- 059bddf: Leaner published packages: stop shipping the TypeScript build cache (`tsconfig.tsbuildinfo`) and declaration maps that pointed to unpublished sources, and mark packages as side-effect free for bundlers. `@ludovicm67/media-tools` no longer depends on the unused `buffer` package directly.
- f39baa9: CLI: the `merge` command now uses `merge()` and `fixDuration()`. Merging the outputs of `fix` gives the whole recording (they were concatenated with their repeated headers), and the merged file has its duration and Cues, so that players show its length and can seek in it. Mixing raw chunks and outputs of `fix` is refused.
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

## 0.4.1

### Patch Changes

- 229b77d: Upgrade dependencies
- Updated dependencies [229b77d]
  - @ludovicm67/media-tools-utils@0.1.10

## 0.4.0

### Minor Changes

- 121731a: Rewrite the parser, and fix the timestamps on the fly

### Patch Changes

- dc49223: Display timestamp for Block and SimpleBlock, and create a new `display` cli command

## 0.3.8

### Patch Changes

- e425a7f: Improve handling of optional types

## 0.3.7

### Patch Changes

- db5d22e: Improve the way types are generated
- Updated dependencies [db5d22e]
  - @ludovicm67/media-tools-utils@0.1.8

## 0.3.6

### Patch Changes

- 98d7fc9: Regenerate types
- Updated dependencies [98d7fc9]
  - @ludovicm67/media-tools-utils@0.1.7

## 0.3.5

### Patch Changes

- e4ce2ed: Improve typings
- Updated dependencies [e4ce2ed]
  - @ludovicm67/media-tools-utils@0.1.6

## 0.3.4

### Patch Changes

- 76084c1: Remove types
- Updated dependencies [76084c1]
  - @ludovicm67/media-tools-utils@0.1.5

## 0.3.3

### Patch Changes

- c0a4cea: Replace NPM with Yarn
- Updated dependencies [c0a4cea]
  - @ludovicm67/media-tools-utils@0.1.4

## 0.3.2

### Patch Changes

- 786fee9: Change how packages are built
- Updated dependencies [786fee9]
  - @ludovicm67/media-tools-utils@0.1.3

## 0.3.1

### Patch Changes

- 230dd15: Upgrade dependencies
- Updated dependencies [230dd15]
  - @ludovicm67/media-tools-utils@0.1.2

## 0.3.0

### Minor Changes

- 8fe8bb7: Export a `fix` function that can be used to fix a chunk using the previous chunk.

## 0.2.1

### Patch Changes

- c943838: Include types
- Updated dependencies [c943838]
  - @ludovicm67/media-tools-utils@0.1.1

## 0.2.0

### Minor Changes

- d83f005: Refactor the codebase to have something more clean and so that it can use the new `@ludovicm67/media-tools-utils` package.

### Patch Changes

- Updated dependencies [826791a]
  - @ludovicm67/media-tools-utils@0.1.0

## 0.1.0

### Minor Changes

- c5ac05c: Initial release
