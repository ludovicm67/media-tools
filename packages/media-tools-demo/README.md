# Audio recorder

## About the Proof of Concept

This is a proof of concept for a simple audio recorder using current web technologies.

It consists of two parts:

- **Client** (`main.js`): The web page that records audio using a [`MediaRecorder`](https://developer.mozilla.org/en-US/docs/Web/API/MediaRecorder) when manually initiated by the user. The recorded audio data is then sent to the backend in POST requests, transmitted in chunks.
- **Server** (`server.js`): A basic NodeJS server that receives audio data and saves it to multiple files.

To ensure a consistent flow of audio data to the backend, the client periodically sends small audio chunks.
However, this segmentation creates an issue where the first chunk is playable, but subsequent ones are not.

Here are some potential solutions to address this issue:

1. The client sends audio data as one large chunk, but this approach risks data loss if the client disconnects or encounters data size issues.

2. The client sends audio data in chunks, and the backend combines them into a single file. While this approach works, it may require waiting for the recording to finish for "live" audio data operations like transcription.

3. Similarly, the backend can "fix" the chunked files, enabling individual playability. However, this method may consume substantial backend resources when handling large data volumes.

4. Alternatively, the client can "fix" the chunked files directly, resulting in slightly higher resource usage on the client side but allowing for individual playability and functionality.

These options offer different trade-offs in terms of data management and resource utilization for the audio recording proof of concept.

## Start the demo

```sh
# Install required dependencies (from the root of the repository)
pnpm install
pnpm run build
# Start the demo: client and server
pnpm start

# If you want to support transcriptions, you can start a Whisper instance
docker compose up -d
```

Then open https://localhost:5173/ in your browser.

The backend will be available at http://127.0.0.1:3000/, and will be proxied here: https://localhost:5173/backend/

Both servers only listen on localhost.
To test from another device of your network, start the dev server with `pnpm run dev --host` (and `pnpm run server` in another terminal).

Once you start the recording, the audio data will be sent to the backend, and you will be able to get the files in the `records` folder.
They are named in a way that will allow you to play them in the correct order by sorting them.
For each chunk, two files are stored: `<userId>-<id>.<ext>` is the fixed chunk (playable on its own), and `debug-<userId>-<id>.<ext>` is the raw chunk, as emitted by the browser.

### Options

The page supports the following query parameters:

| Parameter  | Values                                   | Description                                                                                                                                                              |
| ---------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `format`   | `webm`, `ogg`, `mp4`                     | Recording format; can also be selected in the page. Default: the first one supported by the browser, in this order.                                                      |
| `interval` | number of milliseconds (default: `5000`) | Duration of each chunk.                                                                                                                                                  |
| `chunking` | `timeslice` (default), `requestData`     | How chunks are produced: `MediaRecorder.start(interval)`, or calling `MediaRecorder.requestData()` periodically. Chromium only emits MP4 audio data in `timeslice` mode. |
| `debug`    | `1`                                      | Log debug information from the media-tools library.                                                                                                                      |

### Formats

| Format | MIME type                | Recorded by                         |
| ------ | ------------------------ | ----------------------------------- |
| WebM   | `audio/webm;codecs=opus` | Chromium-based browsers, Firefox    |
| Ogg    | `audio/ogg;codecs=opus`  | Firefox                             |
| MP4    | `audio/mp4`              | Safari (AAC), Chromium-based (Opus) |

### Backend configuration

The backend (`server.js`) can be configured using the following environment variables:

- `HOST` (default: `127.0.0.1`) and `BACKEND_PORT` (default: `3000`)
- `RECORDS_DIR`: where to store the files (default: the `records` folder of this package)
- `MAX_FILE_SIZE`: maximum size of an uploaded file, in bytes (default: 25 MiB)
- `WHISPER_URL` (default: `http://127.0.0.1:9000`) and `WHISPER_TIMEOUT_MS` (default: `60000`)

## Tests

The end-to-end tests use [Playwright](https://playwright.dev/).
They start the backend and the app, record a few seconds of audio through the page with a fake microphone, and check the files stored by the backend:

- one fixed and one raw file per chunk;
- each fixed chunk has the expected structure (parsed with the library);
- each fixed chunk can be decoded on its own by the browser that recorded it;
- the fixed chunks contain all the recorded audio, without big overlaps.

There is one Playwright project per browser and format:

| Project                     | Browser  | Format | Notes                                                                                        |
| --------------------------- | -------- | ------ | -------------------------------------------------------------------------------------------- |
| `chromium-webm`             | Chromium | WebM   |                                                                                              |
| `chromium-webm-requestdata` | Chromium | WebM   | Chunks produced with `requestData()`                                                         |
| `chromium-mp4`              | Chromium | MP4    | Covers MP4 on Linux                                                                          |
| `firefox-ogg`               | Firefox  | Ogg    |                                                                                              |
| `firefox-webm`              | Firefox  | WebM   |                                                                                              |
| `webkit-mp4`                | WebKit   | MP4    | Replays a real WebKit recording, see below                                                   |
| `webkit-mp4-recording`      | WebKit   | MP4    | Only on macOS: Playwright's WebKit has no `MediaRecorder` on Linux (`E2E_WEBKIT=1` to force) |
| `backend`                   | none     |        | Backend API tests                                                                            |

```sh
# Install the browsers (once)
pnpm exec playwright install chromium firefox webkit

# Run all the tests (from this package, after `pnpm run build` at the root)
pnpm test
# Run a single project
pnpm test --project firefox-ogg
# Keep the recorded files (in `.e2e-records/`) for inspection
E2E_KEEP_RECORDS=1 pnpm test --project chromium-mp4
```

Playwright's WebKit can only record on macOS, and macOS CI runners are often unavailable. So `webkit-mp4` runs
everywhere by replacing `MediaRecorder` in the page with a stand-in ([`e2e/replay-recorder.js`](./e2e/replay-recorder.js))
that replays the chunks of a real WebKit recording: the
[`mp4-tools` fixtures](../mp4-tools/test/fixtures/generate.mjs), recorded with `start(500)`. Everything else is real:
the mock microphone, the demo, the fix, the uploads, the backend, the decoding by WebKit and `recover`. In CI, it runs
on Linux with the other projects, and `webkit-mp4-recording` (the same test, recording with WebKit) runs on macOS every
week and on demand, in the [WebKit recording](../../.github/workflows/webkit-recording.yaml) workflow.

## How the chunks are fixed

The audio formats currently in use are WebM, Ogg and MP4, which have become the standard today.
However, there's an issue with these audio chunks because they lack crucial metadata.
This essential metadata is stored in the first chunk, so we need to replicate it in the other chunks.
The challenge here is that we can't simply extract the header bytes and append them to all other chunks, as each chunk is not an independent "block".
They are interconnected, which can confuse the audio player.

The demo uses `createFixer()` from `@ludovicm67/media-tools`: each raw chunk emitted by the `MediaRecorder` is pushed to the fixer, which returns a file playable on its own (or nothing, when a chunk only contains headers).

### WebM

WebM is supported on Firefox and Chrome-based browsers.

Since WebM is based on Matroska, we can use Matroska tools, available at [this link](https://www.bunkus.org/videotools/mkvtoolnix/), to examine the chunks and ensure they are structured correctly.
Specifically, the [`mkvinfo` tool](https://mkvtoolnix.download/doc/mkvinfo.html) is employed to inspect these chunks.

Matroska employs the EBML (Extensible Binary Meta Language) format, which is a binary format consisting of elements.
To address the issue, we must parse the EBML format to identify the specific elements that need to be transferred from the first chunk to the subsequent ones.
These elements include the header, which contains essential metadata such as the codec, sampling frequency, and track type.
Additionally, we need to transfer the last block of the first chunk, even if it's incomplete, as we will get the end of the block in the next chunk.
This really happens with Chromium: each chunk ends with the first byte of the next block, and the rest of that block is at the beginning of the next chunk.
The timestamps of the Clusters are also rewritten, so that each fixed chunk starts at 0.

The proposed solution is to concatenate the header and the last block of the first chunk with the next chunk.
This operation ensures that the structural integrity of the audio file is maintained, making it playable without causing confusion for the audio player.

### Ogg

Ogg is supported on Firefox.

An Ogg file is a sequence of pages.
With Opus, the first two pages are the `OpusHead` and `OpusTags` headers, and the next ones contain the audio data.
The library copies the header pages of the first chunk at the beginning of the next chunks, as well as an incomplete page at the end of the previous chunk.
It also renumbers the pages and rebases the granule positions, so that players report the right duration.
Firefox cuts its chunks on page boundaries.

### MP4

MP4 is supported on Safari and Chromium-based browsers.

MP4 is based on the ISO Base Media File Format (ISOBMFF), which is a binary format consisting of boxes.

For recordings, Safari is creating MP4 files with the following boxes:

- **`ftyp` (File Type Box):** The first box in the file, declaring file type, compatibility, and specifications.
- **`moov` (Movie Box):** Contains all metadata about the media, like tracks, duration, etc. It includes sub-boxes:
  - `mvhd` (Movie Header Box): Global information about the movie.
  - `trak` (Track Box): A container for a single track (audio, video, etc.), with sub-boxes like `tkhd` (Track Header) and `mdia` (Media).
- **`moof` (Movie Fragment Box):** Contains all metadata about a single fragment of the movie, with sub-boxes like `mfhd` (Movie Fragment Header) and `traf` (Track Fragment).
- **`mdat` (Media Data Box):** Contains the actual media data, such as video frames and audio samples.

And this is the structure of a file: `ftyp` `moov` `moof` `mdat` `moof` `mdat` `moof` `mdat` ...

You can see the `moof` and `mdat` boxes are repeated, and each `moof` box contains the metadata for the following `mdat` box.

The library is able to fix the next chunk by copying the `ftyp` and `moov` boxes from the first chunk to the next chunk.

It is also able to fix the `moof` and `mdat` boxes in case they are cut in the middle (the fixer keeps the incomplete end of a chunk until the next one), but browsers (Safari/WebKit and Chromium) cut their chunks on box boundaries.
Chromium's first MP4 chunk only contains the `ftyp` and `moov` boxes: the fixer returns nothing for it, and uses it for the next chunks.
