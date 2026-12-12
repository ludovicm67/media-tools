---
"@ludovicm67/media-tools": patch
"@ludovicm67/media-tools-utils": patch
"@ludovicm67/mp4-tools": patch
"@ludovicm67/ogg-tools": patch
"@ludovicm67/webm-tools": patch
---

Leaner published packages: stop shipping the TypeScript build cache (`tsconfig.tsbuildinfo`) and declaration maps that pointed to unpublished sources, and mark packages as side-effect free for bundlers. `@ludovicm67/media-tools` no longer depends on the unused `buffer` package directly.
