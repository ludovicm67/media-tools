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

## Exports

- `createFixer({ mediaType?, debug? })`: create a stateful fixer (see above)
- `fix(prevChunk, brokenChunk, { mediaType?, debug? })`: fix a chunk by using the previous one
- `detectMediaType(data)`: detect the media type (`"webm"`, `"ogg"` or `"mp4"`) from the first bytes of a file, or `undefined`
- `MediaTypes`: an enum with the different media types
- `mp4`: MP4 tools ([`@ludovicm67/mp4-tools`](https://www.npmjs.com/package/@ludovicm67/mp4-tools))
- `ogg`: OGG tools ([`@ludovicm67/ogg-tools`](https://www.npmjs.com/package/@ludovicm67/ogg-tools))
- `webm`: WebM tools ([`@ludovicm67/webm-tools`](https://www.npmjs.com/package/@ludovicm67/webm-tools))
- `Buffer`: Buffer that works on both Node.js and browsers
- `utils.blobToArrayBuffer`: a function to convert a Blob to a Buffer
