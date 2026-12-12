# @ludovicm67/webm-tools

## 1.0.2

### Patch Changes

- 059bddf: Leaner published packages: stop shipping the TypeScript build cache (`tsconfig.tsbuildinfo`) and declaration maps that pointed to unpublished sources, mark packages as side-effect free for bundlers, and declare the supported Node.js versions (`>=22.12.0`, required by `commander`). `@ludovicm67/media-tools` no longer depends on the unused `buffer` package directly.
- Updated dependencies [059bddf]
  - @ludovicm67/media-tools-utils@1.0.1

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
