---
"@ludovicm67/ogg-tools": minor
---

Fix `fix` so that its output is a valid, standalone Ogg stream and can be chained (`prev = fix(prev, next)`) without losing or duplicating audio packets:

- the incomplete trailing page of the previous chunk is no longer written twice, and the incomplete trailing page of the broken chunk is kept at the end of the output so that the next call can complete it;
- a packet started at the end of the previous chunk is carried over; a continued packet whose beginning is unknown is dropped;
- pages are renumbered and their CRC recomputed; Opus granule positions are rebased to start at 0, so that Chromium and ffmpeg report the right duration.

`parse` now verifies the version and CRC of every page, resynchronizes on the next `OggS` capture pattern after invalid bytes (reported in the new `skipped` property), handles truncation inside the segment table and pages without segments, and exposes the page header fields.

New exports: `merge` (validated concatenation of consecutive chunks of one recording, now used by the CLI, which rejects separate recordings) and `crc32`.

CLI: errors are printed on stderr with a non-zero exit code.
