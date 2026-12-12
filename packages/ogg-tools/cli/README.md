# We provide a CLI to run some tools

## Getting Started

Once the package is installed, the CLI is available as `ogg-tools`:

```sh
npx @ludovicm67/ogg-tools --help
```

To run it from this repository, install the dependencies and build the packages:

```sh
# From the root of the repository
pnpm install
pnpm run build
cd packages/ogg-tools
```

You can see if you are able to run the CLI by running:

```sh
node dist/cli/index.js --help
```

You should get a similar output:

```
Usage: ogg-tools [options] [command]

A set of tools for working with OGG files

Options:
  -V, --version                                                   output the version number
  -h, --help                                                      display help for command

Commands:
  fix [options] <chunks...>                                       Fix OGG chunks: a chunk alone (recovered without the first chunk of the recording), a chunk using the previous one, or all the chunks of a recording (--out-dir)
  merge [options] <first chunk> <second chunk> [other chunks...]  Merge consecutive OGG chunks of a single recording together. The first chunk should be the first chunk of the recording.
  display [options] <file name>                                   Display the pages of a OGG file
  help [command]                                                  display help for command
```

Replace `ogg-tools` with `node dist/cli/index.js` in the `Usage` section to know how to run the commands.

On error, the CLI prints the error message on stderr and exits with code 1.

All commands accept `--debug` to show debug information.
Use `-V` (or `--version`) to show the version of the CLI.

## Fixing the chunks

```
Usage: ogg-tools fix [options] <chunks...>

Fix OGG chunks: a chunk alone (recovered without the first chunk of the
recording), a chunk using the previous one, or all the chunks of a recording
(--out-dir)

Arguments:
  chunks                     paths to the OGG chunks, in order: a chunk alone,
                             the previous chunk (first chunk of the recording,
                             or previous output of fix) and the next raw chunk,
                             or all the chunks of the recording (with --out-dir)

Options:
  -o, --out <output path>    path to export the fixed OGG chunk to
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
ogg-tools fix chunk-0.ogg chunk-1.ogg -o chunk-1-fixed.ogg
ogg-tools fix chunk-1-fixed.ogg chunk-2.ogg -o chunk-2-fixed.ogg
```

To fix all the chunks of a recording at once, give them all, in order, with `-d` (or `--out-dir`): one file playable
on its own is written per chunk in the directory, with the name of the chunk (the first chunk is copied as is, then `fix` is chained over the next ones).
The directory is created if needed, and it can not be the directory of the chunks, so that they are not overwritten.

```sh
ogg-tools fix chunk-0.ogg chunk-1.ogg chunk-2.ogg -d fixed/
```

With a glob like `chunk-*.ogg`, the shell sorts the names alphabetically: pad the numbers (`chunk-01`, `chunk-02`…) so that
`chunk-10` does not come before `chunk-2`.

### Without the first chunk

The first chunk of a recording contains the header that players need. If it is lost, a chunk alone can still be
turned into a playable file: give only this chunk to `fix`, and the header is rebuilt from what the chunk contains.
What could be read and what had to be guessed is printed, with warnings if something may go wrong:

```sh
ogg-tools fix chunk-5.ogg -o chunk-5-recovered.ogg
```

If you have a recording made with the same browser and settings, its first chunk can be used as a header donor with
`--header`, instead of a rebuilt header. Without donor, `--channels` and `--sample-rate` set what can not be read from the
data. Only Opus can be recovered without donor; the pre-skip of the synthesized header is a guess.

```sh
ogg-tools fix chunk-5.ogg -o chunk-5-recovered.ogg --header other-recording-chunk-0.ogg
```

The other ways to call `fix` also work when the first chunk is lost, as soon as the first chunk given has no header:
each chunk is recovered on its own, and the header of the first one is used for the next ones (or the `--header` donor):

```sh
ogg-tools fix chunk-4.ogg chunk-5.ogg -o chunk-5-recovered.ogg
ogg-tools fix chunk-03.ogg chunk-04.ogg chunk-05.ogg -d recovered/
```

See the [README of the package](../README.md) for the details (`recover()`).

## Merging chunks

```
Usage: ogg-tools merge [options] <first chunk> <second chunk> [other chunks...]

Merge consecutive OGG chunks of a single recording together. The first chunk
should be the first chunk of the recording.

Arguments:
  first chunk              path to the first chunk of the file
  second chunk             path to the second chunk of the file
  other chunks             other chunks to merge together

Options:
  -o, --out <output path>  path to export the merged OGG file to
  --debug                  show debug information
  -h, --help               display help for command
```

## Displaying the pages of a file

```
Usage: ogg-tools display [options] <file name>

Display the pages of a OGG file

Arguments:
  file name   path to the OGG file

Options:
  --json      output machine-readable JSON
  --debug     show debug information
  -h, --help  display help for command
```

It prints the pages of the file (offset, size, serial number, sequence number, granule position, flags, number of packets
ending on the page — followed by `+` if the last packet continues on the next page —, type of codec header packet and
CRC check), the byte ranges that are not valid pages, and the trailing incomplete page:

```
$ ogg-tools display chunk.ogg
page 0 [offset 0, size 47] serial=0x5b144b4e seq=0 granule=0 flags=BOS packets=1 type=Opus Head crc=ok
page 1 [offset 47, size 83] serial=0x5b144b4e seq=1 granule=0 flags=- packets=1 type=Opus Tags crc=ok
page 2 [offset 130, size 4223] serial=0x5b144b4e seq=2 granule=11520 flags=- packets=12 type=Unknown crc=ok
skipped [offset 4353, 7 bytes]: invalid-capture-pattern
incomplete page [offset 4360, 3000 bytes available]
```

With `--json`, a JSON object is printed instead (debug information, if any, goes to stderr):

- `size`: the size of the file;
- `pages`: the valid pages, each with `offset`, `size`, `serialNumber`, `sequenceNumber`, `granulePosition` (a string, as it is a 64-bit integer; `"-1"` if no packet ends on the page),
  `headerType`, `continued`, `bos`, `eos`, `type`, `isMetadata`, `segments`, `packets`, `continuesOnNextPage`, `checksum` and `crcOk`;
- `skipped`: the byte ranges that are not valid pages (`offset`, `length`, `reason`: `invalid-capture-pattern`, `unsupported-version` or `crc-mismatch`);
- `incomplete`: the trailing bytes that may be the beginning of a page (`offset`, `length`), or `null`.

The command fails if the file contains no page at all.
