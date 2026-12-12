# @ludovicm67/media-tools

## 1.0.1

### Patch Changes

- 059bddf: Leaner published packages: stop shipping the TypeScript build cache (`tsconfig.tsbuildinfo`) and declaration maps that pointed to unpublished sources, mark packages as side-effect free for bundlers, and declare the supported Node.js versions (`>=22.12.0`, required by `commander`). `@ludovicm67/media-tools` no longer depends on the unused `buffer` package directly.
- Updated dependencies [059bddf]
  - @ludovicm67/media-tools-utils@1.0.1
  - @ludovicm67/mp4-tools@1.0.2
  - @ludovicm67/ogg-tools@1.0.2
  - @ludovicm67/webm-tools@1.0.2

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
