# Media Tools

This package contains various tools to work with media files of different format.

Its main use case is to make each chunk of a [`MediaRecorder`](https://developer.mozilla.org/en-US/docs/Web/API/MediaRecorder) recording playable on its own: only the first chunk contains the header of the recording (and a chunk can even start in the middle of an element, as Chromium does for WebM), so the other chunks can't be played as they are.

Supported formats: WebM, Ogg (Opus) and MP4 (fragmented, as recorded by browsers).

## Install this library

```sh
npm install @ludovicm67/media-tools
```

## Fix the chunks of a recording

The simplest way is to use a fixer, and to push the raw chunks in order:

```js
import { createFixer } from "@ludovicm67/media-tools";

const fixer = createFixer(); // the media type is detected from the first chunk

recorder.addEventListener("dataavailable", async (event) => {
  const chunk = new Uint8Array(await event.data.arrayBuffer());
  const playable = fixer.push(chunk);
  if (playable.length > 0) {
    // `playable` can be played on its own: upload it, decode it, …
  }
});
recorder.start(1000);
```

`push` returns an empty buffer when a chunk did not complete any media data yet (for example the first MP4 chunk of Chromium, which only contains the `ftyp` and `moov` boxes).

You can also use `fix` directly, by chaining the calls: `prev = fix(prev, next, { mediaType })`, where `prev` is the first chunk of the recording or the previous output of `fix`, and `next` is the next raw chunk.
For MP4, `createFixer` gives cleaner outputs: `fix` has to keep the incomplete end of a chunk in a trailing `uuid` box (ignored by players), while the fixer keeps it in memory.

If the `mediaType` option is not set, it is detected from the first bytes of the first chunk (see `detectMediaType`).

## Streams

The `@ludovicm67/media-tools/stream` entry point provides [WHATWG streams](https://developer.mozilla.org/en-US/docs/Web/API/Streams_API) helpers (available in browsers and in Node.js ≥ 18):

```js
import { createFixerStream, recorderToStream } from "@ludovicm67/media-tools/stream";

recorderToStream(recorder) // ReadableStream of the raw chunks of the recorder
  .pipeThrough(createFixerStream()) // each raw chunk becomes a file playable on its own
  .pipeTo(new WritableStream({ write: (file) => upload(file) }));
recorder.start(1000);
```

- `createFixerStream({ mediaType?, debug?, objectMode? })` returns a `TransformStream<Uint8Array, Uint8Array>` built on
  `createFixer`: write the raw chunks in order, read one playable file per chunk (empty outputs are skipped).
  With `objectMode: true`, it emits `{ data, index, mediaType }` objects instead, where `index` is the index (from 0) of
  the raw chunk that completed the file: useful to name or order uploads, and to know the media type that was detected.
  If the media type can't be detected from the first chunk (or the data is invalid), the stream errors: the pending
  writes and reads reject, and a piped source is canceled.
- `recorderToStream(recorder)` returns a `ReadableStream<Uint8Array>` of the data of the `dataavailable` events of a
  `MediaRecorder` (empty blobs are skipped, the order is kept), that closes after the `stop` event and errors on an
  `error` event. Call it before `recorder.start()`. Canceling the stream stops listening to the recorder (it does not
  stop the recorder). A recorder can't be paused: chunks are queued until they are read.

These helpers are in a separate entry point because their typings use the global `ReadableStream` and
`TransformStream` types, which come from the DOM library or from `@types/node`: the main entry point needs neither of
them (nor any DOM type). The recorder is typed structurally (`MediaRecorderLike`): a `MediaRecorder` is accepted, but
the DOM library is not required.

## Merge the chunks of a recording

`merge(chunks, { mediaType?, debug?, onWarning? })` turns the chunks of a single recording into one complete file:

```js
import { createFixer, merge } from "@ludovicm67/media-tools";

const fixer = createFixer();
const outputs = rawChunks.map((chunk) => fixer.push(chunk)).filter((output) => output.length > 0);

merge(rawChunks); // the complete recording (the raw chunks are validated and concatenated)
merge(outputs); // the complete recording again, from the playable files
```

The chunks are either the raw chunks of the recording, or the outputs of `createFixer` (or of chained `fix` calls,
starting with the first raw chunk), in order. Empty chunks are ignored.

- **MP4** (`mp4.merge`): the `ftyp` and `moov` boxes of the first chunk, followed by each fragment exactly once. Raw
  chunks and fixed outputs can be mixed.
- **WebM** (`webm.merge`): raw chunks are concatenated (they already are the recording). For fixed outputs, the
  repeated headers and the trailing incomplete elements are dropped and the timestamps are made continuous: every frame
  is kept exactly once, at its original timestamp when a chunk boundary falls inside a Cluster (the usual case),
  otherwise at a position estimated from the frame durations (exact for Opus audio, less than a frame off for video).
- **Ogg**: raw chunks go through `ogg.merge` (validated concatenation). For fixed outputs, the repeated header pages
  and the pages created by `fix` to carry a packet are dropped, the page sequence numbers are made continuous, and the
  granule positions (rebased to 0 by `fix`) are shifted back: the merged file has the pages of the original recording.
  Only the end trimming of the last page can be lost (when it is the only page of an output with a granule position).

For WebM and Ogg, mixing raw chunks and fixed outputs (other than the first chunk, which is both) throws.
Data dropped because nothing completes it (an incomplete trailing element, page or fragment of the last chunk) is
reported with `onWarning(message)`. Merging chunks of different recordings throws.

## Recover a chunk when the first one is lost

Without the first chunk, `fix` can not be used. `recover` saves what can be saved from a later chunk: it resynchronizes on the first usable page, element or box, drops what is incomplete, and adds a header, either taken from another recording made with the same browser and settings (a "header donor"), or synthesized from what the data tells (codec, channels, frame size…) and from hints.
Some audio is always lost (the data before the first usable point), but the rest plays.

```js
import { recover } from "@ludovicm67/media-tools";

const { data, report, mediaType } = recover(chunk, {
  mediaType, // optional: detected from the chunk (see `sniffMediaType`)
  header, // optional: the first chunk of another recording, with the same browser and settings
  hints, // optional: values for a synthesized header, e.g. `{ sampleRate: 44100 }` for AAC
});
```

`report` tells where the header comes from (`"data"`, `"donor"` or `"synthesized"`), what was inferred from the data or guessed, the skipped, invalid and trailing bytes, the recovered and dropped frames, the duration, the warnings, and a `confidence`.
`recover` throws an `Error` when the media type can not be detected or when nothing can be recovered.

Limits, in short (see the README of each format for the details):

- Ogg: only Opus can get a synthesized header; its pre-skip is a guess (312 samples).
- WebM: Opus, VP8 and VP9 tracks can be synthesized; video is kept from its first keyframe on; a track with a single frame can not be identified.
- MP4: Opus and AAC tracks can be synthesized; the AAC sampling rate can not be read from the data (48000 Hz is assumed, WebKit records at 44100 Hz: set `hints.sampleRate`); the samples of a `mdat` box without its `moof` box are lost.

Tested in Chromium, Firefox and WebKit: every recovered chunk of real recordings made by these browsers decodes and plays, with a synthesized header and with a header donor.

## Exports

- `createFixer({ mediaType?, debug? })`: create a stateful fixer (see above)
- `merge(chunks, { mediaType?, debug?, onWarning? })`: merge the chunks of a recording into one file (see above)
- `fix(prevChunk, brokenChunk, { mediaType?, debug? })`: fix a chunk by using the previous one
- `detectMediaType(data, { headerless? })`: detect the media type (`"webm"`, `"ogg"` or `"mp4"`) from the first bytes of a file, or `undefined`; with `headerless: true`, also look for media structures anywhere in the data (see `sniffMediaType`)
- `recover(chunk, { mediaType?, header?, hints?, debug? })`: make a chunk playable without the first chunk of the recording (see above)
- `sniffMediaType(data, { limit? })`: find the first media structure in data without a header (an Ogg page with a valid CRC, a WebM Cluster or blocks, a MP4 `moof` box…): `{ mediaType, offset, confidence, evidence }`, or `undefined`
- `MediaTypes`: an enum with the different media types
- `mp4`: MP4 tools ([`@ludovicm67/mp4-tools`](https://www.npmjs.com/package/@ludovicm67/mp4-tools))
- `ogg`: OGG tools ([`@ludovicm67/ogg-tools`](https://www.npmjs.com/package/@ludovicm67/ogg-tools))
- `webm`: WebM tools ([`@ludovicm67/webm-tools`](https://www.npmjs.com/package/@ludovicm67/webm-tools))
- `Buffer`: Buffer that works on both Node.js and browsers
- `utils.blobToBuffer`: a function to convert a Blob to a Buffer (`utils.blobToArrayBuffer` is a deprecated alias)

From `@ludovicm67/media-tools/stream`:

- `createFixerStream({ mediaType?, debug?, objectMode? })`: a `TransformStream` that fixes each raw chunk (see above)
- `recorderToStream(recorder)`: a `ReadableStream` of the raw chunks of a `MediaRecorder` (see above)
