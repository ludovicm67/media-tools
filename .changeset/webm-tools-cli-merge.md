---
"@ludovicm67/webm-tools": patch
---

CLI: the `merge` command now uses `merge()` and `fixDuration()`. Merging the outputs of `fix` gives the whole recording (they were concatenated with their repeated headers), and the merged file has its duration and Cues, so that players show its length and can seek in it. Mixing raw chunks and outputs of `fix` is refused.
