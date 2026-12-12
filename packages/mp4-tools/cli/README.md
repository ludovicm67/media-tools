# We provide a CLI to run some tools

## Getting Started

The CLI is published as the `mp4-tools` executable of the `@ludovicm67/mp4-tools` package:

```sh
npx @ludovicm67/mp4-tools --help
```

To run it from this repository, install the dependencies and build the packages at the root of the repository:

```sh
# Install the dependencies
pnpm install
# Build the packages
pnpm run build
```

You can see if you are able to run the CLI by running (from the `packages/mp4-tools` directory):

```sh
node dist/cli/index.js --help
```

You should get a similar output:

```
Usage: mp4-tools [options] [command]

A set of tools for working with MP4 files

Options:
  -V, --version                                                   output the version number
  -h, --help                                                      display help for command

Commands:
  fix [options] <chunks...>                                       Fix MP4 chunks: a chunk alone (recovered without the first chunk of the recording), a chunk using the previous one, or all the chunks of a recording (--out-dir)
  merge [options] <first chunk> <second chunk> [other chunks...]  Merge MP4 chunks of a single recording together (raw chunks and/or fixed chunks, in order). The first chunk should be a sane chunk.
  display [options] <file name>                                   Display the boxes of a MP4 file
  help [command]                                                  display help for command
```

Replace `mp4-tools` with `node dist/cli/index.js` in the `Usage` section to know how to run the commands.

In case of error, the error message is printed on stderr and the exit code is 1.

All commands accept `--debug` to show debug information.
Use `-V` (or `--version`) to show the version of the CLI.

## Fixing the chunks

```
Usage: mp4-tools fix [options] <chunks...>

Fix MP4 chunks: a chunk alone (recovered without the first chunk of the
recording), a chunk using the previous one, or all the chunks of a recording
(--out-dir)

Arguments:
  chunks                     paths to the MP4 chunks, in order: a chunk alone,
                             the previous chunk (first chunk of the recording,
                             or previous output of fix) and the next raw chunk,
                             or all the chunks of the recording (with --out-dir)

Options:
  -o, --out <output path>    path to export the fixed MP4 chunk to
  -d, --out-dir <directory>  fix all the chunks of the recording, and write one
                             playable file per chunk in this directory (with the
                             name of the chunk)
  --header <file>            header donor, to recover chunks without the first
                             chunk of the recording: the first chunk of another
                             recording made with the same browser and settings
                             (default: a header is synthesized from the data)
  --channels <count>         number of audio channels of a synthesized header
                             (default: read from the data)
  --sample-rate <hz>         audio sample rate of a synthesized header (default:
                             48000)
  --debug                    show debug information
  -h, --help                 display help for command
```

To fix one chunk, give the previous chunk (the first chunk of the recording, or the previous output of `fix`), the
next raw chunk and `-o`:

```sh
mp4-tools fix chunk-0.mp4 chunk-1.mp4 -o chunk-1-fixed.mp4
mp4-tools fix chunk-1-fixed.mp4 chunk-2.mp4 -o chunk-2-fixed.mp4
```

To fix all the chunks of a recording at once, give them all, in order, with `-d` (or `--out-dir`): one file playable
on its own is written per chunk in the directory, with the name of the chunk.
The chunks are fixed like `createFixer` does: the incomplete end of a chunk is kept for the next one instead of being
written, and a chunk that completes no fragment (a first chunk with only `ftyp` + `moov`) gives no file, with a warning.
The directory is created if needed, and it can not be the directory of the chunks, so that they are not overwritten.

```sh
mp4-tools fix chunk-0.mp4 chunk-1.mp4 chunk-2.mp4 -d fixed/
```

With a glob like `chunk-*.mp4`, the shell sorts the names alphabetically: pad the numbers (`chunk-01`, `chunk-02`…) so that
`chunk-10` does not come before `chunk-2`.

### Without the first chunk

The first chunk of a recording contains the header that players need. If it is lost, a chunk alone can still be
turned into a playable file: give only this chunk to `fix`, and the header is rebuilt from what the chunk contains.
What could be read and what had to be guessed is printed, with warnings if something may go wrong:

```sh
mp4-tools fix chunk-5.mp4 -o chunk-5-recovered.mp4
```

If you have a recording made with the same browser and settings, its first chunk can be used as a header donor with
`--header`, instead of a rebuilt header. Without donor, `--channels` and `--sample-rate` set what can not be read from the
data. Opus and AAC audio can be recovered without donor; video needs a donor. The sample rate of AAC can not be read from the data: give `--sample-rate` (WebKit records at 44100 Hz) or a donor, else 48000 is assumed (with a warning).

```sh
mp4-tools fix chunk-5.mp4 -o chunk-5-recovered.mp4 --header other-recording-chunk-0.mp4
```

The other ways to call `fix` also work when the first chunk is lost, as soon as the first chunk given has no header:
each chunk is recovered on its own, and the header of the first one is used for the next ones (or the `--header` donor):

```sh
mp4-tools fix chunk-4.mp4 chunk-5.mp4 -o chunk-5-recovered.mp4
mp4-tools fix chunk-03.mp4 chunk-04.mp4 chunk-05.mp4 -d recovered/
```

See the [README of the package](../README.md) for the details (`recover()`).

The output can be used as the previous chunk to fix the next chunk.
See the [README of the package](../README.md#fixing-chunks) for the details.

## Merging chunks

```
Usage: mp4-tools merge [options] <first chunk> <second chunk> [other chunks...]

Merge MP4 chunks of a single recording together (raw chunks and/or fixed chunks,
in order). The first chunk should be a sane chunk.

Arguments:
  first chunk              path to the first chunk of the file
  second chunk             path to the second chunk of the file
  other chunks             other chunks to merge together

Options:
  -o, --out <output path>  path to export the merged MP4 file to
  --debug                  show debug information
  -h, --help               display help for command
```

The chunks must belong to the same recording and be given in order. They can be:

- consecutive raw chunks of the recording (the first one containing the `ftyp` and `moov` boxes), cut anywhere;
- outputs of `fix`, or the first raw chunk followed by outputs of `fix` (what the demo uploads).

The output contains the `ftyp` and `moov` boxes of the first chunk followed by every fragment exactly once:
the repeated `ftyp`/`moov` boxes of the fixed chunks are dropped, and so is an incomplete fragment at the end.
Chunks from another recording (with different `ftyp`/`moov` boxes) are rejected.

## Displaying the boxes of a file

```
Usage: mp4-tools display [options] <file name>

Display the boxes of a MP4 file

Arguments:
  file name   path to the MP4 file

Options:
  --json      output machine-readable JSON
  --debug     show debug information
  -h, --help  display help for command
```

It prints the box tree of the file: for each box, its type, offset, size and header size, and the key fields of some boxes
(`ftyp`, `mvhd`, `tkhd`, `mdhd`, `hdlr`, `mfhd`, `tfhd`, `tfdt`, and the sample count of `trun`).
The trailing incomplete box (that needs the next chunk), the rest box written by `fix`, and malformed data are flagged:

```
$ mp4-tools display chunk.mp4
ftyp [offset 0, size 32, header 8] majorBrand=iso5 minorVersion=1 compatibleBrands=isom,iso5,hlsf,cmfc
moov [offset 32, size 620, header 8]
  mvhd [offset 40, size 108, header 8] version=0 timescale=600 duration=0
  trak [offset 148, size 464, header 8]
    tkhd [offset 156, size 92, header 8] version=0 flags=0x000001 trackId=1 duration=0
    …
moof [offset 652, size 136, header 8]
  mfhd [offset 660, size 16, header 8] sequenceNumber=1
  traf [offset 676, size 112, header 8]
    tfhd [offset 684, size 24, header 8] flags=0x020018 trackId=1
    tfdt [offset 708, size 20, header 8] version=1 baseMediaDecodeTime=2112
    trun [offset 728, size 60, header 8] flags=0x000301 sampleCount=5
mdat [offset 788, size 805, header 8] (incomplete: 212 of 805 bytes available)
```

With `--json`, a JSON object is printed instead (debug information, if any, goes to stderr):

- `size`: the size of the file;
- `boxes`: the complete top-level boxes, each with `type`, `offset`, `size`, `headerSize`, and if relevant
  `userType` (`uuid` boxes), `extendsToEnd` (size field of 0), `restBox` (rest box written by `fix`),
  `fields` (key fields; 64-bit values that are not safe integers are strings), `children` (container boxes)
  and `error` (malformed or truncated child box);
- `incomplete`: the trailing incomplete box (`offset`, `length` of the available bytes, and `type`, `size` and `headerSize` if its header is complete), or `null`;
- `invalid`: the trailing bytes starting with a malformed box header (`offset`, `length`, `error`), or `null`.

The command fails if the file contains no box at all.
