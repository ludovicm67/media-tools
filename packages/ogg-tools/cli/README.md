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
  fix [options] <previous chunk> <broken chunk>                   Fix a OGG file using the previous chunk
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
Usage: ogg-tools fix [options] <previous chunk> <broken chunk>

Fix a OGG file using the previous chunk

Arguments:
  previous chunk           path to the previous chunk (first chunk of the
                           recording or previous output of fix)
  broken chunk             path to the OGG file to fix (broken chunk)

Options:
  -o, --out <output path>  path to export the fixed OGG chunk to
  --debug                  show debug information
  -h, --help               display help for command
```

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
