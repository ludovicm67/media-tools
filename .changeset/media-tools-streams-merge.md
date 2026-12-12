---
"@ludovicm67/media-tools": minor
---

Add `merge(chunks, { mediaType?, debug?, onWarning? })`, to turn the raw chunks or the fixed outputs (of `createFixer` / `fix`) of a recording into one complete file, for MP4, WebM and Ogg.

Add a `@ludovicm67/media-tools/stream` entry point with WHATWG streams helpers: `createFixerStream(options?)`, a `TransformStream` that makes each raw chunk playable on its own (with an `objectMode` option to get `{ data, index, mediaType }` objects), and `recorderToStream(recorder)`, to get the raw chunks of a `MediaRecorder` as a `ReadableStream`. The package now has an `exports` map (deep imports keep working).

The typings of the main entry point no longer need the DOM library or `@types/node`.
