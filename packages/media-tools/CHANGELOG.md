# @ludovicm67/media-tools

## 1.1.0

### Minor Changes

- 8e062de: Add `createFixer()`, a stateful fixer to push the raw chunks of a recording in order and get, for each of them, a file playable on its own (it uses `mp4.createFixer()` for MP4, so that MP4 outputs contain no incomplete box), and `detectMediaType()`, to detect the media type from the first bytes of a file.

  `fix()` now detects the media type from the previous chunk when the `mediaType` option is not set (it used to throw), and accepts any `Uint8Array`.

- de4d9b5: Add `recover(chunk, { mediaType?, hints?, header?, debug? })`, to make a chunk playable without the first chunk of the recording (it uses the `recover` function of each format), and `sniffMediaType(data)`, to detect the media type of data without a header (Ogg pages, WebM Clusters or blocks, MP4 `moof` boxes…). `detectMediaType(data, { headerless: true })` uses it when there is no header.
- 3708d41: Add `merge(chunks, { mediaType?, debug?, onWarning? })`, to turn the raw chunks or the fixed outputs (of `createFixer` / `fix`) of a recording into one complete file, for MP4, WebM and Ogg.

  Add a `@ludovicm67/media-tools/stream` entry point with WHATWG streams helpers: `createFixerStream(options?)`, a `TransformStream` that makes each raw chunk playable on its own (with an `objectMode` option to get `{ data, index, mediaType }` objects), and `recorderToStream(recorder)`, to get the raw chunks of a `MediaRecorder` as a `ReadableStream`. The package now has an `exports` map (deep imports keep working).

  The typings of the main entry point no longer need the DOM library or `@types/node`.

### Patch Changes

- 059bddf: Leaner published packages: stop shipping the TypeScript build cache (`tsconfig.tsbuildinfo`) and declaration maps that pointed to unpublished sources, and mark packages as side-effect free for bundlers. `@ludovicm67/media-tools` no longer depends on the unused `buffer` package directly.
- Updated dependencies [33153bb]
- Updated dependencies [29895ba]
- Updated dependencies [059bddf]
- Updated dependencies [c7c77cf]
- Updated dependencies [8433799]
- Updated dependencies [a443bbb]
- Updated dependencies [00e4e0d]
- Updated dependencies [dae1132]
- Updated dependencies [ab3cfd5]
- Updated dependencies [92b16f2]
- Updated dependencies [466d82d]
- Updated dependencies [b76b828]
- Updated dependencies [93efdb8]
- Updated dependencies [8433799]
- Updated dependencies [f39baa9]
- Updated dependencies [a595f82]
- Updated dependencies [5fdf070]
- Updated dependencies [4dc7468]
- Updated dependencies [169c3e1]
  - @ludovicm67/media-tools-utils@1.1.0
  - @ludovicm67/mp4-tools@1.1.0
  - @ludovicm67/ogg-tools@1.1.0
  - @ludovicm67/webm-tools@1.1.0

## 1.0.0

### Major Changes

- b3897b9: Convert code base to TypeScript.

### Patch Changes

- Updated dependencies [b3897b9]
  - @ludovicm67/media-tools-utils@1.0.0
  - @ludovicm67/webm-tools@1.0.0
  - @ludovicm67/mp4-tools@1.0.0
  - @ludovicm67/ogg-tools@1.0.0

## 0.3.7

### Patch Changes

- 229b77d: Upgrade dependencies
- Updated dependencies [229b77d]
  - @ludovicm67/media-tools-utils@0.1.10
  - @ludovicm67/webm-tools@0.4.1
  - @ludovicm67/mp4-tools@0.2.9
  - @ludovicm67/ogg-tools@0.1.4

## 0.3.6

### Patch Changes

- Updated dependencies [121731a]
- Updated dependencies [dc49223]
  - @ludovicm67/webm-tools@0.4.0

## 0.3.5

### Patch Changes

- e425a7f: Improve handling of optional types
- Updated dependencies [e425a7f]
  - @ludovicm67/webm-tools@0.3.8
  - @ludovicm67/mp4-tools@0.2.8
  - @ludovicm67/ogg-tools@0.1.3

## 0.3.4

### Patch Changes

- 5195bb8: Fix export of Buffer and utils

## 0.3.3

### Patch Changes

- 9ff6a94: Include @ludovicm67/ogg-tools package as dependency
- Updated dependencies [9ff6a94]
  - @ludovicm67/media-tools-utils@0.1.9

## 0.3.2

### Patch Changes

- db5d22e: Improve the way types are generated
- Updated dependencies [db5d22e]
  - @ludovicm67/media-tools-utils@0.1.8
  - @ludovicm67/webm-tools@0.3.7
  - @ludovicm67/mp4-tools@0.2.7

## 0.3.1

### Patch Changes

- 98d7fc9: Regenerate types
- Updated dependencies [98d7fc9]
  - @ludovicm67/media-tools-utils@0.1.7
  - @ludovicm67/mp4-tools@0.2.6
  - @ludovicm67/webm-tools@0.3.6

## 0.3.0

### Minor Changes

- e4ce2ed: Add support for OGG files

### Patch Changes

- e4ce2ed: Improve typings
- Updated dependencies [e4ce2ed]
  - @ludovicm67/media-tools-utils@0.1.6
  - @ludovicm67/webm-tools@0.3.5
  - @ludovicm67/mp4-tools@0.2.5

## 0.2.4

### Patch Changes

- 76084c1: Remove types
- Updated dependencies [76084c1]
  - @ludovicm67/media-tools-utils@0.1.5
  - @ludovicm67/webm-tools@0.3.4
  - @ludovicm67/mp4-tools@0.2.4

## 0.2.3

### Patch Changes

- c0a4cea: Replace NPM with Yarn
- Updated dependencies [c0a4cea]
  - @ludovicm67/media-tools-utils@0.1.4
  - @ludovicm67/webm-tools@0.3.3
  - @ludovicm67/mp4-tools@0.2.3

## 0.2.2

### Patch Changes

- 786fee9: Change how packages are built
- Updated dependencies [786fee9]
  - @ludovicm67/media-tools-utils@0.1.3
  - @ludovicm67/webm-tools@0.3.2
  - @ludovicm67/mp4-tools@0.2.2

## 0.2.1

### Patch Changes

- 230dd15: Upgrade dependencies
- Updated dependencies [230dd15]
  - @ludovicm67/media-tools-utils@0.1.2
  - @ludovicm67/webm-tools@0.3.1
  - @ludovicm67/mp4-tools@0.2.1

## 0.2.0

### Minor Changes

- a706f51: Expose a `fix` function that can be used to fix a chunk using the previous one.

### Patch Changes

- Updated dependencies [e441529]
- Updated dependencies [8fe8bb7]
- Updated dependencies [654c7ae]
  - @ludovicm67/mp4-tools@0.2.0
  - @ludovicm67/webm-tools@0.3.0

## 0.1.1

### Patch Changes

- c943838: Include types
- Updated dependencies [c943838]
  - @ludovicm67/media-tools-utils@0.1.1
  - @ludovicm67/mp4-tools@0.1.1
  - @ludovicm67/webm-tools@0.2.1

## 0.1.0

### Minor Changes

- 14436a2: Initial release
