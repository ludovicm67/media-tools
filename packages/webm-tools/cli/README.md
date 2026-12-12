# We provide a CLI to run some tools

## Getting Started

The CLI is published as the `webm-tools` executable of the `@ludovicm67/webm-tools` package:

```sh
npx @ludovicm67/webm-tools --help
```

To run it from this repository, install the dependencies and build the packages at the root of the repository:

```sh
# Install the dependencies
pnpm install
# Build the packages
pnpm run build
```

You can see if you are able to run the CLI by running (from the `packages/webm-tools` directory):

```sh
node dist/cli/index.js --help
```

You should get a similar output:

```
Usage: webm-tools [options] [command]

A set of tools for working with WebM files

Options:
  -V, --version                                                   output the version number
  -h, --help                                                      display help for command

Commands:
  fix [options] <chunks...>                                       Fix WebM chunks: a chunk alone (recovered without the first chunk of the recording), a chunk using the previous one, or all the chunks of a recording (--out-dir)
  merge [options] <first chunk> <second chunk> [other chunks...]  Merge the chunks of a WebM recording (raw chunks or outputs of fix, in order) into one file, with its duration and Cues. The first chunk should be the first chunk of the recording.
  display [options] <file name>                                   Display information about a WebM file
  help [command]                                                  display help for command
```

Replace `webm-tools` with `node dist/cli/index.js` in the `Usage` section to know how to run the commands.

In case of error, the error message is printed on stderr and the exit code is 1.

All commands accept `--debug` to show debug information.
Use `-V` (or `--version`) to show the version of the CLI.

## Fixing the chunks

```
Usage: webm-tools fix [options] <chunks...>

Fix WebM chunks: a chunk alone (recovered without the first chunk of the
recording), a chunk using the previous one, or all the chunks of a recording
(--out-dir)

Arguments:
  chunks                     paths to the WebM chunks, in order: a chunk alone,
                             the previous chunk (first chunk of the recording,
                             or previous output of fix) and the next raw chunk,
                             or all the chunks of the recording (with --out-dir)

Options:
  -o, --out <output path>    path to export the fixed WebM chunk to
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
webm-tools fix chunk-0.webm chunk-1.webm -o chunk-1-fixed.webm
webm-tools fix chunk-1-fixed.webm chunk-2.webm -o chunk-2-fixed.webm
```

To fix all the chunks of a recording at once, give them all, in order, with `-d` (or `--out-dir`): one file playable
on its own is written per chunk in the directory, with the name of the chunk (the first chunk is copied as is, then `fix` is chained over the next ones).
The directory is created if needed, and it can not be the directory of the chunks, so that they are not overwritten.

```sh
webm-tools fix chunk-0.webm chunk-1.webm chunk-2.webm -d fixed/
```

With a glob like `chunk-*.webm`, the shell sorts the names alphabetically: pad the numbers (`chunk-01`, `chunk-02`…) so that
`chunk-10` does not come before `chunk-2`.

### Without the first chunk

The first chunk of a recording contains the header that players need. If it is lost, a chunk alone can still be
turned into a playable file: give only this chunk to `fix`, and the header is rebuilt from what the chunk contains.
What could be read and what had to be guessed is printed, with warnings if something may go wrong:

```sh
webm-tools fix chunk-5.webm -o chunk-5-recovered.webm
```

If you have a recording made with the same browser and settings, its first chunk can be used as a header donor with
`--header`, instead of a rebuilt header. Without donor, `--channels` and `--sample-rate` set what can not be read from the
data. Opus audio and VP8/VP9 video can be recovered without donor (video starts at the first keyframe of the chunk).

```sh
webm-tools fix chunk-5.webm -o chunk-5-recovered.webm --header other-recording-chunk-0.webm
```

The other ways to call `fix` also work when the first chunk is lost, as soon as the first chunk given has no header:
each chunk is recovered on its own, and the header of the first one is used for the next ones (or the `--header` donor):

```sh
webm-tools fix chunk-4.webm chunk-5.webm -o chunk-5-recovered.webm
webm-tools fix chunk-03.webm chunk-04.webm chunk-05.webm -d recovered/
```

See the [README of the package](../README.md) for the details (`recover()`).

## Merging chunks

```
Usage: webm-tools merge [options] <first chunk> <second chunk> [other chunks...]

Merge the chunks of a WebM recording (raw chunks or outputs of fix, in order)
into one file, with its duration and Cues. The first chunk should be the first
chunk of the recording.

Arguments:
  first chunk              path to the first chunk of the file
  second chunk             path to the second chunk of the file
  other chunks             other chunks to merge together

Options:
  -o, --out <output path>  path to export the merged WebM file to
  --debug                  show debug information
  -h, --help               display help for command
```

The chunks are either the raw chunks of the recording, or the outputs of `fix` (starting with the first raw chunk), in
order; mixing both is refused. The merged file contains every frame of the recording exactly once (see `merge()` in the
[README of the package](../README.md)), and goes through `fixDuration()`: it has its duration and Cues, so that players
show its length and can seek in it.

```sh
webm-tools merge chunk-0.webm chunk-1.webm chunk-2.webm -o recording.webm
webm-tools fix chunk-0.webm chunk-1.webm chunk-2.webm -d fixed/
webm-tools merge fixed/chunk-0.webm fixed/chunk-1.webm fixed/chunk-2.webm -o recording.webm # the same recording
```

## Display information about a WebM file

```
Usage: webm-tools display [options] <file name>

Display information about a WebM file

Arguments:
  file name   path to the WebM file

Options:
  --json      output machine-readable JSON
  --debug     show debug information
  -h, --help  display help for command
```

It prints the decoded elements of the file, one per line (`start`/`end` for master elements, `tag` for the others),
with the timestamps of the clusters and blocks.

With `--json`, a JSON object is printed instead (debug information, if any, goes to stderr):

- `size`: the size of the file;
- `truncated`: whether the data ends in the middle of an element;
- `elements`: the element tree, each element with `name`, `id` (hex), `type` (EBML type), `start`, `end`, and if relevant
  `dataStart`, `dataSize`, `unknownSize`, `incomplete`, `value` (`bigint` values and dates as strings; the relative timestamp for blocks),
  `track`, `keyframe`, `discardable` (blocks) and `children` (master elements).
