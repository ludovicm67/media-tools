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
  -h, --help                                                      display help for command

Commands:
  fix [options] <previous chunk> <broken chunk>                   Fix a MP4 file using the previous chunk
  merge [options] <first chunk> <second chunk> [other chunks...]  Merge MP4 chunks of a single recording together (raw chunks and/or fixed chunks, in order). The first chunk should be a sane chunk.
  help [command]                                                  display help for command
```

Replace `mp4-tools` with `node dist/cli/index.js` in the `Usage` section to know how to run the commands.

In case of error, the error message is printed on stderr and the exit code is 1.

## Fixing the chunks

```
Usage: mp4-tools fix [options] <previous chunk> <broken chunk>

Fix a MP4 file using the previous chunk

Arguments:
  previous chunk           path to the previous chunk (first chunk or previous
                           fixed chunk)
  broken chunk             path to the MP4 file to fix (broken chunk)

Options:
  -o, --out <output path>  path to export the fixed MP4 chunk to
  --debug                  show debug information
  -h, --help               display help for command
```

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
