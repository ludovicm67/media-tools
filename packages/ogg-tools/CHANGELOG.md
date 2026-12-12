# @ludovicm67/ogg-tools

## 1.1.0

### Minor Changes

- 33153bb: The `fix` command of the `mp4-tools`, `ogg-tools` and `webm-tools` CLIs can now fix all the chunks of a recording at once: `fix chunk-0 chunk-1 chunk-2 … --out-dir fixed/` writes one playable file per chunk in the directory (`-o` still fixes one chunk). For MP4, the chunks go through `createFixer`, so an incomplete fragment at the end of a chunk is completed by the next one instead of being written twice.
- 29895ba: The `fix` command of the `mp4-tools`, `ogg-tools` and `webm-tools` CLIs no longer needs the first chunk of the recording: `fix chunk-5 -o out` recovers a chunk alone (using `recover()`), and when the first chunk given has no header, `fix prev next -o out` and `fix … --out-dir` recover each chunk, reusing the header of the first recovered one. New options: `--header <file>` (header donor), `--channels` and `--sample-rate` (values of a synthesized header). What was recovered and guessed is printed, with the warnings.
- 92b16f2: CLI: add a `display <file name> [--json]` command, printing the pages of a OGG file (offset, size, serial and sequence numbers, granule position, BOS/EOS/continued flags, packets, codec header type, CRC check), the skipped byte ranges and the trailing incomplete page, as text or as JSON, and `-V, --version`.
  The CLI now uses the shared helper of `@ludovicm67/media-tools-utils` (same commands, options, outputs and exit codes).
- 466d82d: Fix `fix` so that its output is a valid, standalone Ogg stream and can be chained (`prev = fix(prev, next)`) without losing or duplicating audio packets:

  - the incomplete trailing page of the previous chunk is no longer written twice, and the incomplete trailing page of the broken chunk is kept at the end of the output so that the next call can complete it;
  - a packet started at the end of the previous chunk is carried over; a continued packet whose beginning is unknown is dropped;
  - pages are renumbered and their CRC recomputed; Opus granule positions are rebased to start at 0, so that Chromium and ffmpeg report the right duration.

  `parse` now verifies the version and CRC of every page, resynchronizes on the next `OggS` capture pattern after invalid bytes (reported in the new `skipped` property), handles truncation inside the segment table and pages without segments, and exposes the page header fields.

  New exports: `merge` (validated concatenation of consecutive chunks of one recording, now used by the CLI, which rejects separate recordings) and `crc32`.

  CLI: errors are printed on stderr with a non-zero exit code.

- b76b828: Add `recover(chunk, { hints?, header?, debug? })`, to make an Ogg/Opus chunk playable without the first chunk of the recording: the chunk is resynchronized on its first valid page, incomplete packets are dropped, pages are renumbered with rebased granule positions, and the `OpusHead`/`OpusTags` header comes from the chunk, from a "header donor" (the first chunk of another recording, whose serial number is rewritten), or is synthesized from the Opus packets and the hints. It returns the recovered file and a report of what was inferred, guessed, skipped and dropped.
- 93efdb8: `fix`, `merge`, `parse` and `buildFile` accept any `Uint8Array` (not only Buffers), like `mp4-tools` and `webm-tools`; they still return Buffers. New `OGGPageInput` and `OGGParsedFileInput` types describe the widened `buildFile` parameters.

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

## 0.1.4

### Patch Changes

- 229b77d: Upgrade dependencies
- Updated dependencies [229b77d]
  - @ludovicm67/media-tools-utils@0.1.10

## 0.1.3

### Patch Changes

- e425a7f: Improve handling of optional types

## 0.1.2

### Patch Changes

- db5d22e: Improve the way types are generated
- Updated dependencies [db5d22e]
  - @ludovicm67/media-tools-utils@0.1.8

## 0.1.1

### Patch Changes

- 98d7fc9: Regenerate types
- Updated dependencies [98d7fc9]
  - @ludovicm67/media-tools-utils@0.1.7

## 0.1.0

### Minor Changes

- e4ce2ed: Initial release

### Patch Changes

- e4ce2ed: Improve typings
- Updated dependencies [e4ce2ed]
  - @ludovicm67/media-tools-utils@0.1.6
