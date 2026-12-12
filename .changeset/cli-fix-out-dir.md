---
"@ludovicm67/media-tools-utils": minor
"@ludovicm67/mp4-tools": minor
"@ludovicm67/ogg-tools": minor
"@ludovicm67/webm-tools": minor
---

The `fix` command of the `mp4-tools`, `ogg-tools` and `webm-tools` CLIs can now fix all the chunks of a recording at once: `fix chunk-0 chunk-1 chunk-2 … --out-dir fixed/` writes one playable file per chunk in the directory (`-o` still fixes one chunk). For MP4, the chunks go through `createFixer`, so an incomplete fragment at the end of a chunk is completed by the next one instead of being written twice.
