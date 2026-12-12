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
  -h, --help                                                      display help for command

Commands:
  fix [options] <previous chunk> <broken chunk>                   Fix a OGG file using the previous chunk
  merge [options] <first chunk> <second chunk> [other chunks...]  Merge consecutive OGG chunks of a single recording together. The first chunk should be the first chunk of the recording.
  help [command]                                                  display help for command
```

Replace `ogg-tools` with `node dist/cli/index.js` in the `Usage` section to know how to run the commands.

On error, the CLI prints the error message on stderr and exits with a non-zero code.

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
