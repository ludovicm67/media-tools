---
"@ludovicm67/media-tools-utils": minor
"@ludovicm67/mp4-tools": minor
"@ludovicm67/ogg-tools": minor
"@ludovicm67/webm-tools": minor
---

The `fix` command of the `mp4-tools`, `ogg-tools` and `webm-tools` CLIs no longer needs the first chunk of the recording: `fix chunk-5 -o out` recovers a chunk alone (using `recover()`), and when the first chunk given has no header, `fix prev next -o out` and `fix … --out-dir` recover each chunk, reusing the header of the first recovered one. New options: `--header <file>` (header donor), `--channels` and `--sample-rate` (values of a synthesized header). What was recovered and guessed is printed, with the warnings.
