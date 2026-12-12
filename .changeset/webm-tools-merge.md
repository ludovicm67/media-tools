---
"@ludovicm67/webm-tools": minor
---

Add `merge(chunks, { debug?, onWarning? })`, to merge the raw chunks (validated concatenation) or the outputs of `fix` of a recording into one complete file: the repeated headers and trailing incomplete elements are dropped and the timestamps are made continuous, every frame being kept exactly once.
