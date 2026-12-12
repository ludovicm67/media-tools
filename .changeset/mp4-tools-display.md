---
"@ludovicm67/mp4-tools": minor
---

CLI: add a `display <file name> [--json]` command, printing the box tree of a MP4 file (type, offset, size and header size of each box, key fields of `ftyp`/`mvhd`/`tkhd`/`mdhd`/`hdlr`/`mfhd`/`tfhd`/`tfdt`/`trun`, trailing incomplete box, rest box written by `fix`, malformed data) as text or as JSON, and `-V, --version`.
The CLI now uses the shared helper of `@ludovicm67/media-tools-utils` (same commands, options, outputs and exit codes).
