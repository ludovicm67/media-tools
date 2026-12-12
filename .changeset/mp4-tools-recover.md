---
"@ludovicm67/mp4-tools": minor
---

Add `recover(chunk, { hints?, header?, debug? })`, to make a fragmented MP4 chunk playable without the first chunk of the recording: the chunk is resynchronized on its first valid `moof` box, the complete samples of a truncated `mdat` are kept, fragments are rebuilt with rebased decode times, and the `ftyp`/`moov` boxes come from the chunk, from a "header donor" (the first chunk of another recording; track IDs are checked and renumbered if needed), or are synthesized for an Opus or AAC track from the samples and the hints. It returns the recovered file and a report of what was inferred, guessed, skipped and dropped.
