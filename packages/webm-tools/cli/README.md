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
  -V, --version                                                    output the version number
  -h, --help                                                       display help for command

Commands:
  fix [options] <previous chunk> <broken chunk> [other chunks...]  Fix a WebM chunk using the previous one (-o), or all the chunks of a recording (--out-dir)
  merge [options] <first chunk> <second chunk> [other chunks...]   Merge WebM chunks together. The first chunk should be a sane chunk.
  display [options] <file name>                                    Display information about a WebM file
  help [command]                                                   display help for command
```

Replace `webm-tools` with `node dist/cli/index.js` in the `Usage` section to know how to run the commands.

In case of error, the error message is printed on stderr and the exit code is 1.

All commands accept `--debug` to show debug information.
Use `-V` (or `--version`) to show the version of the CLI.

## Fixing the chunks

```
Usage: webm-tools fix [options] <previous chunk> <broken chunk> [other chunks...]

Fix a WebM chunk using the previous one (-o), or all the chunks of a recording
(--out-dir)

Arguments:
  previous chunk             path to the previous chunk (first chunk of the
                             recording, or previous output of fix)
  broken chunk               path to the WebM chunk to fix (next raw chunk of
                             the recording)
  other chunks               next raw chunks of the recording, in order (with
                             --out-dir: all the chunks are fixed)

Options:
  -o, --out <output path>    path to export the fixed WebM chunk to
  -d, --out-dir <directory>  fix all the chunks of the recording, and write one
                             playable file per chunk in this directory (with the
                             name of the chunk)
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
