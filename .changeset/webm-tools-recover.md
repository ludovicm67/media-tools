---
"@ludovicm67/webm-tools": minor
---

Add `recover(chunk, { hints?, header?, debug? })`, to make a WebM chunk playable without the first chunk of the recording: the chunk is resynchronized on the first valid Cluster or block, the incomplete end is dropped, timestamps are rebased, and the header comes from the chunk, from a "header donor" (the first chunk of another recording; tracks are checked and renumbered if needed), or is synthesized from the data (Opus tracks from their packets and timestamps, VP8/VP9 tracks from their keyframes) and the hints. It returns the recovered file and a report of what was inferred, guessed, skipped and dropped.
