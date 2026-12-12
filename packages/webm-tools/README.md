# WebM tools

## Install this library

```sh
npm install @ludovicm67/webm-tools
# or: pnpm add @ludovicm67/webm-tools
```

The following is exposed:

- `Buffer`: Buffer that works on both Node.js and browsers
- `utils.blobToBuffer`: a function to convert a Blob to a Buffer (`utils.blobToArrayBuffer` is a deprecated alias)
- `ebmlSchema`: the EBML schema (a `Map` from element IDs to their description)
- `decode`: decode a WebM file (or a chunk of it)
- `displayDecodedElements`: display the decoded elements using `console.log`
- `display`: decode and display a WebM file
- `fix`: the function to use to fix a chunk by using the previous one
- `fixDuration`: set the duration of a whole recording, and make it seekable
- `merge`: merge the raw chunks or the fixed outputs of a recording into one file
- `WebMDecodeError`: the error thrown for invalid data
- the TypeScript types `DecodeOptions`, `DecodeResult`, `EBMLEvent`, `TagObject`, `TagValue`, `SchemaInfo`, `LibOptions`, `FixOptions`, `FixDurationOptions` and `MergeOptions`

## Fixing chunks with `fix`

```js
import { fix } from "@ludovicm67/webm-tools";

let previous = null;
mediaRecorder.addEventListener("dataavailable", async (event) => {
  const chunk = new Uint8Array(await event.data.arrayBuffer());
  // The first chunk is playable as is, the next ones need to be fixed
  previous = previous === null ? chunk : fix(previous, chunk);
  upload(previous); // each value of `previous` can be played on its own
});
```

`fix(prevChunk, brokenChunk, options?)` returns a `Buffer`:

- `prevChunk` is either the first chunk of the recording, or the previous output of `fix`;
- `brokenChunk` is the next raw chunk of the recording.

The output is made of:

1. the header of `prevChunk`: the EBML header, the Segment (written with an "unknown" size) and the
   elements that come before the first Cluster (Info, Tracks…), without SeekHead and Cues, as their
   content would be wrong. The duration of the output is written in the Info element, and a Cues
   element indexes its Clusters (see below);
2. the trailing incomplete element of `prevChunk`, if any: its end is at the beginning of `brokenChunk`.
   If `prevChunk` ends inside a Cluster, a new Cluster is created to hold the blocks that belong to it.
   Nothing that is complete in `prevChunk` is copied again;
3. `brokenChunk` (without its complete SeekHead and Cues elements, if any).

Timestamps are rebased so that each output starts at 0, and the time between frames is kept.
When a chunk boundary falls inside a Cluster, the Timecode of the next Cluster is estimated from
the frame durations: it is exact for Opus audio (the duration of each frame is known), and
approximate (less than a frame) for video tracks whose frames have irregular durations.

Chaining `fix` over all the chunks of a recording (`previous = fix(previous, next)`) loses and
duplicates no frame: each frame is complete in exactly one of the outputs.
The last element of an output can be incomplete (it is completed in the next output); players
handle this fine.

Each output has a Duration and Cues, which MediaRecorder doesn't write, so that players show its
real duration instead of `Infinity` and can seek in it:

- `Info > Duration` is the end of the last complete frame (its timestamp plus its duration: read
  from the Opus packet for Opus audio, else the `BlockDuration` or `DefaultDuration`, else the time
  between the last two frames of the track, minus the `DiscardPadding`); the trailing incomplete
  element doesn't count. There is no Duration when the output has no complete frame.
- The Cues element (an index of the Clusters: one CuePoint per Cluster, for the first keyframe of the
  first video track, or else for the first frame of the first track) is put before the first
  Cluster: an output usually ends with an incomplete element, after which nothing can be added.
  Chromium needs it to seek in recordings whose blocks are not flagged as keyframes (Firefox's).

The media data is the same as without them. Use `fix(prev, next, { duration: false, cues: false })`
to get the previous behaviour (the Info element as is, no Cues).

`fix` throws an `Error` if `prevChunk` doesn't contain a complete header (EBML header, Segment and
Tracks), and a `WebMDecodeError` if the data is invalid.

## Duration and seeking for a whole recording with `fixDuration`

The WebM files written by MediaRecorder have no duration (players show `Infinity`) and no index.
`fixDuration` fixes a whole recording: all its chunks, concatenated (what `new Blob(chunks)` gives).

```js
import { fixDuration } from "@ludovicm67/webm-tools";

const chunks = [];
mediaRecorder.addEventListener("dataavailable", async (event) => {
  chunks.push(new Uint8Array(await event.data.arrayBuffer()));
});
mediaRecorder.addEventListener("stop", () => {
  const file = fixDuration(Buffer.concat(chunks));
  audio.src = URL.createObjectURL(new Blob([file], { type: "audio/webm" }));
});
```

`fixDuration(file, options?)` returns a new `Buffer` (the input is not modified):

- `Info > Duration` is written (or replaced), like `fix` does;
- unless the `cues` option is `false`, a Cues element is added before the first Cluster, like
  `fix` does;
- if the file is complete (it doesn't end in the middle of an element), the Segment and the
  Clusters get a known size (when their size field is long enough, which is the case for
  MediaRecorder files); otherwise, the Segment keeps an unknown size;
- the existing SeekHead and Cues are removed (their content would be wrong); the media data
  (Clusters and blocks) and the timestamps are not changed.

Applying it again gives the same result. The file is copied once (the header changes size).
It throws an `Error` if the file doesn't contain a complete header (EBML header, Segment and
Tracks), and a `WebMDecodeError` if the data is invalid.

### Browser support

Checked with `test/scripts/browser-duration.ts` (Playwright: Chromium, Firefox and WebKit), which
loads files in an `<audio>` element and reports their `duration`, their `seekable` ranges and
whether seeking and playing from there works. See [the results](#browser-results).

<a id="browser-results"></a>Results (Playwright 1.66 browsers, files loaded from a blob URL and
over HTTP with range requests; "duration / seek", ✓ when it works for every file):

| Recording            | Files                                                    | Chromium | Firefox | WebKit |
| -------------------- | -------------------------------------------------------- | -------- | ------- | ------ |
| Chromium audio       | raw recording                                            | ✗ / ✓    | ✓ / ✓   | ✗ / ✓  |
| Chromium audio       | `fixDuration` (with or without Cues), outputs of `fix`   | ✓ / ✓    | ✓ / ✓   | ✓ / ✓  |
| Chromium audio       | outputs of `fix` with `{ duration: false, cues: false }` | ✗ / ✓    | ✓ / ✓   | ✗ / ✓  |
| Chromium audio+video | raw recording                                            | ✗ / ✓    | ✓ / ✓   | ✗ / ✓  |
| Chromium audio+video | `fixDuration` (with or without Cues)                     | ✓ / ✓    | ✓ / ✓   | ✓ / ✓  |
| Chromium audio+video | outputs of `fix`                                         | ✓ / ✗    | ✓ / ✓   | ✓ / ✗  |
| Chromium audio+video | outputs of `fix` with `{ duration: false, cues: false }` | ✗ / ✗    | ✓ / ✓   | ✗ / ✗  |
| Firefox audio        | raw recording (Duration 0)                               | ✗ / ✗    | ✗ / ✗   | ✗ / ✓  |
| Firefox audio        | `fixDuration`                                            | ✓ / ✓    | ✓ / ✓   | ✓ / ✓  |
| Firefox audio        | `fixDuration` with `{ cues: false }`                     | ✓ / ✗    | ✓ / ✓   | ✓ / ✓  |
| Firefox audio        | outputs of `fix`                                         | ✓ / ✗ \* | ✓ / ✓   | ✓ / ✓  |
| Firefox audio        | outputs of `fix` with `{ cues: false }`                  | ✓ / ✗    | ✓ / ✓   | ✓ / ✓  |
| Firefox audio        | outputs of `fix` with `{ duration: false, cues: false }` | ✗ / ✗    | ✓ / ✓   | ✗ / ✓  |

The Duration works in the three browsers; Chromium and WebKit show `Infinity` (or `NaN`) without
it, and Firefox writes a Duration of 0. Chromium needs the Cues to seek in Firefox recordings
(their blocks are not flagged as keyframes). Known limits, with or without the Duration:

- the outputs of `fix` for a video recording start in the middle of a group of pictures (the
  only keyframe of the chunk is in an earlier output), and Chromium and WebKit can not seek in
  them (`fixDuration` on the whole recording is seekable);
- \* Chromium seeks in 4 of the 22 short outputs of `fix` of the Firefox recording: those made of
  a single Cluster are not seekable inside it.

## Merging chunks with `merge`

`merge(chunks, options?)` turns the chunks of a single recording into one complete file (a `Buffer`):

```js
import { merge } from "@ludovicm67/webm-tools";

const file = merge(chunks); // the raw chunks, or the outputs of `fix`, in order
```

- **Raw chunks** (as emitted by `MediaRecorder`): their concatenation already is the complete recording, so they are
  concatenated, after checking that the result starts with a complete header and that it can be decoded. The result
  is the recording as it was written, without Duration nor Cues: use `fixDuration(merge(chunks))` to add them.
- **Outputs of `fix`** (starting with the first raw chunk, as when chaining `previous = fix(previous, next)`): the
  header of the first output is kept (without SeekHead and Cues), then the Clusters of each output, without its
  trailing incomplete element (it is complete in the next output). SeekHead and Cues elements are dropped, as their
  positions would be wrong. Then the timestamps are rewritten so that the outputs follow each other, and the merged file
  starts at 0. Like `fixDuration` does, the merged file gets the Duration of the whole recording (not the one of the
  first output), Cues for its own Clusters, and known Segment and Cluster sizes.

Every frame of the recording is in the merged file exactly once, in order. When a chunk boundary falls inside a Cluster
(the usual case), the position of the next output is exact: its first frame is also at the end of the previous output,
where `fix` didn't rewrite its timestamp. Otherwise (a boundary between Clusters, or a frame spanning several chunks),
it is estimated from the frame durations like `fix` does: exact for Opus audio, approximate (less than a frame) for
video tracks whose frames have irregular durations. Merged outputs also keep the approximations made by `fix` itself.

- Empty chunks are ignored.
- An incomplete trailing element of the last output is dropped, and reported with the `onWarning(message)` option.
- It throws if there is no data, if the first chunk doesn't start with a complete header, if raw chunks and outputs of
  `fix` are mixed (other than the first chunk, which is both), or if an output belongs to another recording (different
  header); and a `WebMDecodeError` if the data is invalid.

## Recovering a chunk without the first one with `recover`

If the first chunk of a recording is lost, `fix` can not be used, but `recover` can still save
what can be saved from a later chunk:

```js
import { recover } from "@ludovicm67/webm-tools";

const { data, report } = recover(chunk, { hints, header, debug });
```

- The chunk is resynchronized on the first Cluster or block followed by a chain of valid
  elements (the bytes before it and garbage in the middle are skipped). The first byte of a
  SimpleBlock that Chromium writes at the end of the previous chunk is restored. The incomplete
  element at the end is dropped. Timestamps are rebased to start at 0.
- The header (EBML header, Info and Tracks) is taken from the chunk if it has one, else from the
  `header` option (a "header donor": the first chunk of another recording made with the same
  browser and settings; the track numbers and codecs of the chunk must match its tracks, a single
  track is renumbered if needed), else synthesized from the data: Opus tracks are identified by
  their packets (RFC 6716 framing) and by block timestamps matching the packet durations; VP8 and
  VP9 tracks by their keyframes, which give the frame size. `hints` (`channels`, `preSkip`,
  `sampleRate`, `timecodeScale`, `dropVideo`) override the defaults.
- Like the outputs of `fix`, the output has a Duration (the end of its last recovered frame) and
  Cues, and as it is complete, its Segment and Clusters have a known size (see `fixDuration`).
  The Duration and the Cues of a header donor (for example an output of `fix` or of `recover`)
  are never copied. An Info element that can not be read (an unknown-size child) is kept as it
  is, without Duration.
- `report` tells where the header comes from, the tracks with what was inferred or guessed, the
  dropped tracks (and why), the skipped, invalid and trailing bytes, the number of recovered and
  dropped frames, the duration, the warnings, and a `confidence` (`high`, `medium` or `low`).

`recover` throws an `Error` when nothing can be recovered, or when the chunk does not match the
header donor.

Limits:

- The data before the first resynchronization point is lost, and video frames are only kept from
  the first keyframe on (a chunk without any keyframe gives an audio-only file).
- Only Opus, VP8 and VP9 tracks can be synthesized; a track with a single frame can not be
  identified and is dropped. The TimecodeScale is assumed to be 1 ms when the timestamps can not
  check it. The Opus pre-skip (0 by default, like Chromium) and the sampling frequency are guesses.

## Decoding with `decode`

`decode(buffer, options?)` returns:

- `decoded`: the list of events: `["start", element]` and `["end", element]` for master elements
  (always balanced: elements that are still open at the end of the data are closed), and
  `["tag", element]` for the other elements;
- `headerBuffer`: the bytes before the first Cluster;
- `lastStartBuffer`: the bytes of the trailing incomplete element (empty if the data ends on an element boundary);
- `buffer`: the decoded bytes (a copy with rewritten timestamps when the `fixTimestamps` option is
  set: all timestamps are rebased so that the first block is at 0; the input is never modified);
- `truncated`: whether the data ends in the middle of an element.

Each element has a `tag` (its EBML ID, with the length marker, like the keys of `ebmlSchema`, e.g.
`0x1f43b675` for a Cluster), a `name`, `start` and `end` offsets, and for leaf elements its `data` and `value`:

- unsigned and signed integers: `number`, or `bigint` for values outside of the safe integer range;
- floats: `number`;
- strings: `string`;
- dates: `Date`;
- `SimpleBlock` and `Block`: the relative timestamp of the block, with `track`, `payload` (and
  `keyframe` and `discardable` for SimpleBlocks); these are `null` if the block header is invalid.

Elements with an unknown size (MediaRecorder writes the Segment and the Clusters this way) end when
an element that can't be one of their children appears, or at the end of the data.

Truncated data is not an error, as it is expected when working with chunks: everything that is
complete is decoded.
Invalid data (invalid element ID or size, element overflowing its parent, unknown size on a
non-master element) throws a `WebMDecodeError`, which has the byte `offset` of the faulty element.
The decoder never allocates memory based on declared sizes, and works without recursion.

## Tests

```sh
pnpm run build && pnpm run test
```

The tests use the fixtures in `test/fixtures`, generated by `test/fixtures/generate-fixtures.mjs`
(real MediaRecorder recordings from Chromium and Firefox, and a file made by ffmpeg).
When `ffprobe` and `mkvinfo` are installed, the fixed chunks are also validated with them.
The header donors used by the `recover` tests (`test/fixtures/*-donor.webm`) are generated by
`packages/media-tools/test/scripts/generate-recover-fixtures.ts`.

`test/scripts/browser-duration.ts` checks the duration and seeking in real browsers (it is not run by
the test suite: see the comment at its top).

## How the chunks are fixed

WebM is a media format which has become the standard today.
However, there's an issue while doing audio chunks because they lack crucial metadata.
This essential metadata is stored in the first chunk, so we need to replicate it in the other chunks.
The challenge here is that we can't simply extract the header bytes and append them to all other chunks, as each chunk is not an independent "block".
They are interconnected, which can confuse the audio player.

Since WebM is based on Matroska, we can use Matroska tools, available at [this link](https://www.bunkus.org/videotools/mkvtoolnix/), to examine the chunks and ensure they are structured correctly.
Specifically, the [`mkvinfo` tool](https://mkvtoolnix.download/doc/mkvinfo.html) is employed to inspect these chunks.

Matroska employs the EBML (Extensible Binary Meta Language) format, which is a binary format consisting of elements.
To address the issue, we must parse the EBML format to identify the specific elements that need to be transferred from the first chunk to the subsequent ones.
These elements include the header, which contains essential metadata such as the codec, sampling frequency, and track type.
Additionally, we need to transfer the last element of the first chunk if it's incomplete, as we will get its end in the next chunk.

The proposed solution is to concatenate the header and the incomplete last element of the first chunk with the next chunk.
This operation ensures that the structural integrity of the audio file is maintained, making it playable without causing confusion for the audio player.

## Command line tool

The package provides a `webm-tools` command line tool that can be used to fix or merge chunks, and to display the
elements of a file (as text, or as JSON with `--json`):

```sh
npx @ludovicm67/webm-tools --help
npx @ludovicm67/webm-tools fix first-chunk.webm second-chunk.webm -o second-chunk-fixed.webm
npx @ludovicm67/webm-tools fix chunk-*.webm --out-dir fixed/ # all the chunks, in order: one playable file each
npx @ludovicm67/webm-tools fix chunk-5.webm -o chunk-5-recovered.webm # without the first chunk (see recover)
npx @ludovicm67/webm-tools merge chunk-1.webm chunk-2.webm chunk-3.webm -o recording.webm # raw chunks or outputs of fix, with duration and Cues
npx @ludovicm67/webm-tools display recording.webm
```

Have a look at the [README of the CLI](./cli/README.md) for more information.
