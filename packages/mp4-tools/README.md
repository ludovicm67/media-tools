# MP4 tools

Fix the chunks of a fragmented MP4 recording, as produced by Safari's `MediaRecorder`
(`ftyp moov moof mdat moof mdat …`), so that each chunk is playable on its own.

## Install this library

```sh
npm install @ludovicm67/mp4-tools
```

The following is exposed:

- `fix(prevChunk, brokenChunk, options?)`: fix a chunk by using the previous one (see below)
- `createFixer(options?)`: a stateful alternative to `fix` (see below)
- `merge(chunks, options?)`: merge the chunks of a recording (raw chunks and/or fixed outputs) into one file (see below)
- `parse(buffer)` and `buildFile(parsed, context?)`: the parser used by `fix`
- `readBoxHeader`, `readBoxSize`, `readBoxType`, `scanBoxes`, `InvalidBoxError`: low-level box helpers
- `parseFtypBox`, `parseMoovBox`, `parseMoofBox`, `parseMdatBox`: parse a single box
- `Buffer`: Buffer that works on both Node.js and browsers
- `utils.blobToBuffer`: a function to convert a Blob to a Buffer (`utils.blobToArrayBuffer` is a deprecated alias)

All functions accept any `Uint8Array` (a Node.js `Buffer`, the exposed `Buffer`, …) and return the exposed `Buffer`.
They never read out of bounds and never loop forever on malformed data.

## Fixing chunks

When recording with `mediaRecorder.start(timeslice)` (or calling `requestData()`), only the first chunk contains
the `ftyp` and `moov` boxes that players need: the next chunks only contain `moof` + `mdat` fragments.

### `fix(prevChunk, brokenChunk, options?)`

```js
import { Buffer, fix } from "@ludovicm67/mp4-tools";

let prev = null;
recorder.ondataavailable = async (event) => {
  const chunk = Buffer.from(await event.data.arrayBuffer());
  prev = prev ? fix(prev, chunk) : chunk; // `prev` is playable on its own
  upload(prev);
};
```

- `prevChunk` is either the first chunk of the recording, or the previous output of `fix` (`prev = fix(prev, next)`).
- The output starts with the `ftyp` and `moov` boxes of `prevChunk`, followed by the boxes of `brokenChunk`.
- If `prevChunk` ends with an incomplete fragment (a chunk boundary inside a `moof` or `mdat`, or between a `moof` and
  its `mdat`), it is completed by the beginning of `brokenChunk`. Fragments that were complete in `prevChunk`
  are not repeated: chaining `fix` over all the chunks of a recording delivers every fragment exactly once.
- If `brokenChunk` ends with an incomplete fragment, it is not lost: it is stored at the end of the output in a
  `uuid` box (extended type `8a2fdd12-7ebe-4fee-827c-138f66071283`) that players ignore, and the next call to `fix`
  completes it (players do not tolerate a truncated box at the end of a file, see
  [Playback of fixed chunks](#playback-of-fixed-chunks)).
- Top-level boxes other than `moof`/`mdat` (`styp`, `sidx`, `emsg`, `free`, …) are kept in order.
  `mfra` boxes are dropped, as they contain absolute offsets that are wrong once fixed. A `ftyp`/`moov` found
  after the beginning of `brokenChunk` is dropped too.
- If `brokenChunk` starts with a `ftyp` box, it is considered to be a new file: its own `ftyp`/`moov` boxes are used
  and the incomplete end of `prevChunk` is dropped.
- Malformed data is skipped up to the next `moof` box.
- It throws `Error("Missing required boxes")` if no `ftyp` + `moov` boxes can be found.
- The fragments are copied byte for byte: `mfhd` sequence numbers and `tfdt` decode times are not rewritten
  (see [Playback of fixed chunks](#playback-of-fixed-chunks)).

### `createFixer(options?)`

A stateful alternative that keeps the incomplete end of a chunk in memory instead of in the output,
so that each output only contains complete boxes:

```js
import { Buffer, createFixer } from "@ludovicm67/mp4-tools";

const fixer = createFixer();
recorder.ondataavailable = async (event) => {
  const output = fixer.push(Buffer.from(await event.data.arrayBuffer()));
  if (output.length > 0) upload(output); // ftyp + moov + the fragments completed by this chunk
};
```

- `push(chunk)` returns `ftyp` + `moov` + the fragments completed by this chunk (the first output contains the
  fragments of the first chunk), or an empty buffer if no fragment was completed.
  Note that a file without any fragment is not playable (WebKit's `decodeAudioData` never settles on it).
- `rest` is the incomplete trailing data waiting for the next chunk, `header` is the `ftyp` + `moov` in use.

### `merge(chunks, options?)`

Merge the chunks of a single recording into one complete file:

```js
import { merge } from "@ludovicm67/mp4-tools";

const file = merge(outputs); // raw chunks, outputs of `fix` / `createFixer`, or a mix of both
```

- The chunks can be consecutive raw chunks (the first one containing the `ftyp` and `moov` boxes), outputs of `fix` or
  `createFixer`, or a mix of both (the first raw chunk followed by `fix` outputs), in order.
- The output contains the `ftyp` and `moov` boxes of the first file, followed by each fragment exactly once: the
  repeated `ftyp`/`moov` boxes are dropped, and so are the `uuid` boxes written by `fix`. Merging raw chunks gives their
  concatenation (without `mfra` boxes).
- An incomplete trailing fragment that no later chunk completes is dropped, and reported with the `onWarning(message)`
  option (nothing is reported by default).
- It throws if no `ftyp` + `moov` boxes are found, or if a chunk belongs to another recording (different
  `ftyp`/`moov` boxes).

This is what the `merge` command of the command line tool does.

### Playback of fixed chunks

Tested with Playwright (Chromium 159, Firefox 159, WebKit 27.2) on recordings made by WebKit's `MediaRecorder`,
using `decodeAudioData` and an `<audio>` element, and with `ffprobe`:

- A fixed chunk (the `ftyp` + `moov` of the first chunk followed by later fragments) decodes and plays in all of them,
  with or without the trailing `uuid` box written by `fix`.
- The `mfhd` sequence numbers do not need to start at 1.
- The `tfdt` decode time of the first fragment does not need to be 0: `decodeAudioData`, Firefox and WebKit ignore it.
  Only Chromium's `<audio>` element reports a `duration` that includes this offset (it still plays only the actual
  audio), and `ffprobe` reports it as `start_time`. Rewriting it is not needed, so `fix` does not do it.
- A truncated box at the end of the file breaks decoding (in all browsers for a truncated `mdat`, in Firefox for any
  truncated box, and in Chromium and ffmpeg a truncated `moof` makes the whole file unreadable): this is why the
  incomplete end of a chunk is wrapped in a `uuid` box.

## MP4 structure

MP4 files are structured into several different box types, each serving a specific purpose:

- **`ftyp` (File Type Box):** The first box in the file, declaring file type, compatibility, and specifications.
- **`moov` (Movie Box):** Contains all metadata about the video, like tracks, duration, etc. It includes sub-boxes:
  - `mvhd` (Movie Header Box): Global information about the movie.
  - `trak` (Track Box): A container for a single track (audio, video, etc.), with sub-boxes like `tkhd` (Track Header) and `mdia` (Media).
- **`moof` (Movie Fragment Box):** Contains all metadata about a single fragment of the movie, with sub-boxes like `mfhd` (Movie Fragment Header) and `traf` (Track Fragment).
- **`mdat` (Media Data Box):** Contains the actual media data, such as video frames and audio samples.

## Command line tool

The package provides a `mp4-tools` command line tool to fix or merge chunks, and to display the box tree of a file
(as text, or as JSON with `--json`):

```sh
npx @ludovicm67/mp4-tools --help
npx @ludovicm67/mp4-tools fix first-chunk.mp4 second-chunk.mp4 -o second-chunk-fixed.mp4
npx @ludovicm67/mp4-tools fix chunk-*.mp4 --out-dir fixed/ # all the chunks, in order: one playable file each
npx @ludovicm67/mp4-tools merge chunk-1.mp4 chunk-2.mp4 chunk-3.mp4 -o recording.mp4
npx @ludovicm67/mp4-tools display recording.mp4
```

Have a look at the [README of the CLI](https://github.com/ludovicm67/media-tools/blob/main/packages/mp4-tools/cli/README.md) for more information.

## Tests

```sh
pnpm run build
pnpm --filter @ludovicm67/mp4-tools test
```

The fixtures in `test/fixtures` are committed; `test/fixtures/generate.mjs` documents how to regenerate them.
