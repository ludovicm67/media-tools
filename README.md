# Media Tools

Tools to work with media files, and especially to make each chunk of a [`MediaRecorder`](https://developer.mozilla.org/en-US/docs/Web/API/MediaRecorder) recording playable on its own.

When a browser records audio (or video) with a timeslice, only the first chunk contains the header of the recording, and a chunk can even start in the middle of an element.
Sending the chunks to a server as they are recorded (for live transcription, or to avoid losing a long recording) therefore gives files that can't be played, except the first one.
These packages fix that, in the browser or in Node.js:

```js
import { createFixer } from "@ludovicm67/media-tools";

const fixer = createFixer(); // the format is detected from the first chunk

recorder.addEventListener("dataavailable", async (event) => {
  const playable = fixer.push(new Uint8Array(await event.data.arrayBuffer()));
  if (playable.length > 0) {
    // upload, decode or play `playable`: it is a complete file
  }
});
recorder.start(1000);
```

## Supported formats

| Format | Recorded by                                                 | How the browser cuts the chunks                                         |
| ------ | ----------------------------------------------------------- | ----------------------------------------------------------------------- |
| WebM   | Chromium-based browsers, Firefox (`audio/webm;codecs=opus`) | Chromium: inside a block (each chunk needs the end of the previous one) |
| Ogg    | Firefox (`audio/ogg;codecs=opus`)                           | On page boundaries                                                      |
| MP4    | Safari (AAC), Chromium-based browsers (Opus)                | On box boundaries                                                       |

The libraries also handle chunks cut anywhere (for example by a streaming transport), and are tested against real recordings of each browser.

## Packages

| Package                                                         | Latest version                                                                                                    | Description                                                                |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| [`@ludovicm67/media-tools`](./packages/media-tools)             | [![](https://badge.fury.io/js/@ludovicm67%2Fmedia-tools.svg)](https://npm.im/@ludovicm67/media-tools)             | All the tools, with a single API for all formats (`createFixer`, `fix`, …) |
| [`@ludovicm67/webm-tools`](./packages/webm-tools)               | [![](https://badge.fury.io/js/@ludovicm67%2Fwebm-tools.svg)](https://npm.im/@ludovicm67/webm-tools)               | WebM (EBML) decoder and tools, with a CLI                                  |
| [`@ludovicm67/ogg-tools`](./packages/ogg-tools)                 | [![](https://badge.fury.io/js/@ludovicm67%2Fogg-tools.svg)](https://npm.im/@ludovicm67/ogg-tools)                 | Ogg tools, with a CLI                                                      |
| [`@ludovicm67/mp4-tools`](./packages/mp4-tools)                 | [![](https://badge.fury.io/js/@ludovicm67%2Fmp4-tools.svg)](https://npm.im/@ludovicm67/mp4-tools)                 | MP4 (ISO BMFF) tools, with a CLI                                           |
| [`@ludovicm67/media-tools-utils`](./packages/media-tools-utils) | [![](https://badge.fury.io/js/@ludovicm67%2Fmedia-tools-utils.svg)](https://npm.im/@ludovicm67/media-tools-utils) | Common utils for the other packages                                        |

## Demo

The [`packages/media-tools-demo`](./packages/media-tools-demo) folder contains a demo app: it records audio in the browser, fixes each chunk with the library, and uploads it to a small backend.
It is also used by the end-to-end tests, which record audio in Chromium, Firefox and WebKit and check that every fixed chunk can be decoded on its own by the browser that recorded it.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) to set up the repository, run the tests and release new versions.

## License

[MIT](./LICENSE)
