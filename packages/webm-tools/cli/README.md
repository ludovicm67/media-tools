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
  fix [options] <previous chunk> <broken chunk>                   Fix a WebM file using the previous chunk
  merge [options] <first chunk> <second chunk> [other chunks...]  Merge WebM chunks together. The first chunk should be a sane chunk.
  display [options] <file name>                                   Display information about a WebM file
  help [command]                                                  display help for command
```

Replace `webm-tools` with `node dist/cli/index.js` in the `Usage` section to know how to run the commands.

In case of error, the error message is printed on stderr and the exit code is 1.

All commands accept `--debug` to show debug information.
Use `-V` (or `--version`) to show the version of the CLI.

## Fixing the chunks

```
Usage: webm-tools fix [options] <previous chunk> <broken chunk>

Fix a WebM file using the previous chunk

Arguments:
  previous chunk           path to the WebM file (previous sane chunk)
  broken chunk             path to the WebM file to fix (broken chunk)

Options:
  -o, --out <output path>  path to export the fixed WebM chunk to
  --debug                  show debug information
  -h, --help               display help for command
```

## Merging chunks

```
Usage: webm-tools merge [options] <first chunk> <second chunk> [other chunks...]

Merge WebM chunks together. The first chunk should be a sane chunk.

Arguments:
  first chunk              path to the first chunk of the file
  second chunk             path to the second chunk of the file
  other chunks             other chunks to merge together

Options:
  -o, --out <output path>  path to export the fixed WebM chunk to
  --debug                  show debug information
  -h, --help               display help for command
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
