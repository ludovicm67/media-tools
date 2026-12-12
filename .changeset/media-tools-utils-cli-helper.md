---
"@ludovicm67/media-tools-utils": minor
---

Add a Node.js-only module with the shared plumbing of the command line tools (`createProgram`, `runProgram`, `addFixCommand`, `addMergeCommand`, `addDisplayCommand`, `readInputs`, `writeOutput`, …), to import from `@ludovicm67/media-tools-utils/dist/cli.js`.
It is not imported by the main entry point, which stays browser-friendly.
