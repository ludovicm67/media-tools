---
"@ludovicm67/webm-tools": minor
---

Make fixed WebM chunks and recordings report their duration, and be seekable:

- `fix()` now writes `Info > Duration` in its outputs (from the end of the last complete frame), so that players show their real duration instead of `Infinity` (MediaRecorder doesn't write it), and adds a Cues element (an index of the Clusters) before the first Cluster, so that Chromium can seek in Firefox recordings. The media data is not changed. The SeekHead and Cues elements of the next chunk are removed, as their content is wrong. Use `fix(prev, next, { duration: false, cues: false })` to keep the previous output.
- New `fixDuration(file, options?)` for a whole recording (for example `new Blob(chunks)`): writes the Duration and the Cues (`{ cues: false }` to skip them) and, for complete files, known Segment and Cluster sizes. It is idempotent.
- `merge()` of outputs of `fix` now writes the Duration of the whole merged file (not the one of the first output) and Cues for its own Clusters, with known sizes; raw chunks are still concatenated as they are.
- `recover()` outputs get a Duration (of the recovered frames) and Cues too, with known sizes; the Duration and Cues of a header donor are never copied. The CLI `fix` command gets the same outputs.
- New exported types: `FixOptions` and `FixDurationOptions`.
