---
"@ludovicm67/ogg-tools": minor
---

CLI: add a `display <file name> [--json]` command, printing the pages of a OGG file (offset, size, serial and sequence numbers, granule position, BOS/EOS/continued flags, packets, codec header type, CRC check), the skipped byte ranges and the trailing incomplete page, as text or as JSON, and `-V, --version`.
The CLI now uses the shared helper of `@ludovicm67/media-tools-utils` (same commands, options, outputs and exit codes).
