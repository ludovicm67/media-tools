# @ludovicm67/media-tools-utils

## 1.1.0

### Minor Changes

- 33153bb: The `fix` command of the `mp4-tools`, `ogg-tools` and `webm-tools` CLIs can now fix all the chunks of a recording at once: `fix chunk-0 chunk-1 chunk-2 … --out-dir fixed/` writes one playable file per chunk in the directory (`-o` still fixes one chunk). For MP4, the chunks go through `createFixer`, so an incomplete fragment at the end of a chunk is completed by the next one instead of being written twice.
- 29895ba: The `fix` command of the `mp4-tools`, `ogg-tools` and `webm-tools` CLIs no longer needs the first chunk of the recording: `fix chunk-5 -o out` recovers a chunk alone (using `recover()`), and when the first chunk given has no header, `fix prev next -o out` and `fix … --out-dir` recover each chunk, reusing the header of the first recovered one. New options: `--header <file>` (header donor), `--channels` and `--sample-rate` (values of a synthesized header). What was recovered and guessed is printed, with the warnings.
- c7c77cf: Add `utils.blobToBuffer` (also exported as `blobToBuffer`), which accepts anything with an `arrayBuffer()` method (a `Blob`, a `File`, a `Response`…), so that the typings don't need the DOM library. `blobToArrayBuffer` is deprecated: it is now an alias of `blobToBuffer` (despite its name, it always returned a `Buffer`).
- 8433799: Add a Node.js-only module with the shared plumbing of the command line tools (`createProgram`, `runProgram`, `addFixCommand`, `addMergeCommand`, `addDisplayCommand`, `readInputs`, `writeOutput`, …), to import from `@ludovicm67/media-tools-utils/dist/cli.js`.
  It is not imported by the main entry point, which stays browser-friendly.

### Patch Changes

- 059bddf: Leaner published packages: stop shipping the TypeScript build cache (`tsconfig.tsbuildinfo`) and declaration maps that pointed to unpublished sources, and mark packages as side-effect free for bundlers. `@ludovicm67/media-tools` no longer depends on the unused `buffer` package directly.

## 1.0.0

### Major Changes

- b3897b9: Convert code base to TypeScript.

## 0.1.10

### Patch Changes

- 229b77d: Upgrade dependencies

## 0.1.9

### Patch Changes

- 9ff6a94: Improve build

## 0.1.8

### Patch Changes

- db5d22e: Improve the way types are generated

## 0.1.7

### Patch Changes

- 98d7fc9: Regenerate types

## 0.1.6

### Patch Changes

- e4ce2ed: Improve typings

## 0.1.5

### Patch Changes

- 76084c1: Remove types

## 0.1.4

### Patch Changes

- c0a4cea: Replace NPM with Yarn

## 0.1.3

### Patch Changes

- 786fee9: Change how packages are built

## 0.1.2

### Patch Changes

- 230dd15: Upgrade dependencies

## 0.1.1

### Patch Changes

- c943838: Include types

## 0.1.0

### Minor Changes

- 826791a: Initial release
