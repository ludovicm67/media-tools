# OGG tools

Tools to make the chunks of an Ogg recording (for example the chunks emitted by
Firefox's `MediaRecorder` with `audio/ogg;codecs=opus`) playable on their own.

## Install this library

```sh
npm install @ludovicm67/ogg-tools
```

The following is exposed:

- `Buffer`: Buffer that works on both Node.js and browsers
- `utils.blobToBuffer`: a function to convert a Blob to a Buffer (`utils.blobToArrayBuffer` is a deprecated alias)
- `fix(prevChunk, brokenChunk, options?)`: the function to use to fix a chunk by using the previous one
- `merge(chunks)`: concatenate consecutive chunks of a single recording, with validation
- `parse(buffer)`: parse the Ogg pages of a buffer
- `buildFile(data, context?, options?)`: the building block of `fix`
- `crc32(data, start?, end?)`: the CRC32 used by Ogg pages

`fix`, `merge`, `parse` and `buildFile` accept any `Uint8Array` (a Node.js `Buffer`, the exposed `Buffer`, a plain
`Uint8Array`…) and return the exposed `Buffer`.

## Fixing chunks

Only the first chunk emitted by `MediaRecorder` contains the header pages of the
stream (`OpusHead` and `OpusTags` for Opus): the other chunks can not be played
on their own. `fix` builds a playable file from a chunk by using the previous one:

```js
import { Buffer, fix } from "@ludovicm67/ogg-tools";

let previous = null;
mediaRecorder.ondataavailable = async (event) => {
  const chunk = Buffer.from(await event.data.arrayBuffer());
  previous = previous ? fix(previous, chunk) : chunk;
  // `previous` can be played on its own
};
```

`fix(prevChunk, brokenChunk)` where `prevChunk` is either the first chunk of the
recording or the previous output of `fix`, and `brokenChunk` is the next raw chunk:

- the output starts with the header pages of `prevChunk`;
- if `prevChunk` ends with an incomplete page, it is completed by the first bytes
  of `brokenChunk`; nothing that is complete in `prevChunk` is repeated;
- if a packet (lacing value of 255) started at the end of `prevChunk` continues in
  `brokenChunk`, its beginning is copied in a new page at the start of the output,
  so that the packet is complete; a continued packet whose beginning is unknown is
  dropped (decoders would drop it anyway);
- pages get consecutive sequence numbers and new CRCs; for Opus, granule positions
  are shifted so that the output starts at 0 (see below);
- if the output ends with an incomplete page, it is kept at the very end of the
  output, so that the next call of `fix` can complete it. Decoders ignore it;
- if `brokenChunk` starts a new logical stream (a page with the BOS flag), the pages
  from there on are kept unchanged.

Chaining `fix` over all the chunks of a recording loses and duplicates no audio
packet. `fix` throws `Error("Missing metadata pages")` if no header pages are found.

### What players need

The outputs were checked with Firefox and Chromium (`decodeAudioData` and `<audio>`),
`ffprobe` and `ffmpeg`:

- Firefox plays a chunk with the header pages prepended even with a gap in page
  sequence numbers and granule positions that do not start at 0.
- Chromium (`<audio>`) and `ffprobe` report a wrong duration (about the time elapsed
  since the start of the recording) when granule positions do not start at 0, which
  is why they are rebased: the first page with a granule position gets the number of
  samples of the packets that end on it (RFC 7845, the 48 kHz granules include the
  pre-skip). The decoder applies the pre-skip of `OpusHead` again at the start of
  every fixed chunk (312 samples, 6.5 ms, for Firefox and ffmpeg recordings), which
  hides the decoder warm-up.
- Page sequence numbers are renumbered so that libogg based players do not report a
  hole; this requires new CRCs.
- A trailing incomplete page is ignored by all of them.

Granule positions of other codecs (Vorbis…) are kept as is.

## Merging chunks

`merge(chunks)` concatenates consecutive chunks of a single recording, as emitted by
`MediaRecorder`, after validating them: the result must be a single logical stream
starting with its header pages, without invalid data, without missing pages.
Merging separate recordings (or outputs of `fix`, which all start with the header
pages) is not supported: it throws instead of producing a chained file.
To merge the outputs of `fix`, use `merge` from
[`@ludovicm67/media-tools`](https://www.npmjs.com/package/@ludovicm67/media-tools), which accepts both.

## Recovering a chunk without the first one

If the first chunk of a recording is lost, `fix` can not be used, but `recover` can still save
what can be saved from a later chunk:

```js
import { recover } from "@ludovicm67/ogg-tools";

const { data, report } = recover(chunk, { hints, header, debug });
```

- The chunk is resynchronized on its first valid page (the bytes before it and invalid pages are
  skipped), an incomplete packet at the start or the end is dropped, and the pages are renumbered,
  with rebased granule positions and new CRCs.
- The `OpusHead` and `OpusTags` header pages are taken from the chunk if it has them, else from
  the `header` option (a "header donor": the first chunk of another recording made with the same
  browser and settings; its serial number is rewritten), else synthesized. A synthesized header
  needs valid Opus packets (RFC 6716 framing): the number of channels is read from the packets
  (stereo flag), the rest comes from `hints` (`channels`, `preSkip`, `inputSampleRate`,
  `outputGain`, `vendor`) or defaults.
- `report` tells where the header comes from, what was inferred (from the data) or guessed
  (defaults or hints), the skipped and invalid bytes, the number of recovered and dropped
  packets, the duration, the warnings, and a `confidence` (`high`, `medium` or `low`).

`recover` throws an `Error` when nothing can be recovered (no valid page with a complete packet,
or packets that are not Opus without a header).

Limits:

- The audio before the first page that starts with a complete packet is lost.
- A synthesized pre-skip is a guess (312 samples by default, like Firefox): a wrong value only
  trims a few milliseconds more or less at the start. The input sample rate is informative.
- Only Opus streams can get a synthesized header; with several logical streams, only the one with
  the most pages is kept.

## Parsing

`parse(buffer)` returns:

- `pages`: the valid pages (structure, version 0 and CRC checked), with their header
  fields (`headerType`, `granulePosition` as a `bigint`, `serialNumber`,
  `sequenceNumber`, `segmentTable`…) and whether they are codec header pages
  (`isMetadata`);
- `skipped`: the byte ranges that were ignored (`offset`, `length` and `reason`:
  `invalid-capture-pattern`, `unsupported-version` or `crc-mismatch`); after an
  invalid byte, parsing continues at the next `OggS` capture pattern;
- `rest` and `isIncomplete`: the bytes at the end that may be the beginning of a page
  (an incomplete page or a prefix of `OggS`), to prepend to the next chunk.

`parse` never throws on malformed input.

## Command line tool

The package also provides an `ogg-tools` command line tool that can be used to fix or merge chunks, and to display
the pages of a file (as text, or as JSON with `--json`):

```sh
npx @ludovicm67/ogg-tools --help
npx @ludovicm67/ogg-tools fix first-chunk.ogg second-chunk.ogg -o second-chunk-fixed.ogg
npx @ludovicm67/ogg-tools fix chunk-*.ogg --out-dir fixed/ # all the chunks, in order: one playable file each
npx @ludovicm67/ogg-tools fix chunk-5.ogg -o chunk-5-recovered.ogg # without the first chunk (see recover)
npx @ludovicm67/ogg-tools merge chunk-1.ogg chunk-2.ogg chunk-3.ogg -o recording.ogg
npx @ludovicm67/ogg-tools display recording.ogg
```

Have a look at the [README of the CLI](https://github.com/ludovicm67/media-tools/blob/main/packages/ogg-tools/cli/README.md) for more information.
