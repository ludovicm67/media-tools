---
"@ludovicm67/ogg-tools": minor
---

Add `recover(chunk, { hints?, header?, debug? })`, to make an Ogg/Opus chunk playable without the first chunk of the recording: the chunk is resynchronized on its first valid page, incomplete packets are dropped, pages are renumbered with rebased granule positions, and the `OpusHead`/`OpusTags` header comes from the chunk, from a "header donor" (the first chunk of another recording, whose serial number is rewritten), or is synthesized from the Opus packets and the hints. It returns the recovered file and a report of what was inferred, guessed, skipped and dropped.
