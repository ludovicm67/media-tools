---
"@ludovicm67/webm-tools": minor
---

Make fixed WebM chunks and recordings report their duration, and be seekable:

- `fix()` now writes `Info > Duration` in its outputs (from the end of the last complete frame), so that players show their real duration instead of `Infinity` (MediaRecorder doesn't write it), and adds a Cues element (an index of the Clusters) before the first Cluster, so that Chromium can seek in Firefox recordings. The media data is not changed. The SeekHead and Cues elements of the next chunk are removed, as their content is wrong. Use `fix(prev, next, { duration: false, cues: false })` to keep the previous output.
- New `fixDuration(file, options?)` for a whole recording (for example `new Blob(chunks)`): writes the Duration and the Cues (`{ cues: false }` to skip them) and, for complete files, known Segment and Cluster sizes. It is idempotent.
- New exported types: `FixOptions` and `FixDurationOptions`.
