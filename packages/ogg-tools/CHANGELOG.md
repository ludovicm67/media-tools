# @ludovicm67/ogg-tools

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
