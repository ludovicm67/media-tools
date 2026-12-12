# Media Tools Utils

This package contains utilities that are used in other packages.

## Install this library

```sh
npm install @ludovicm67/media-tools-utils
```

The following is exposed:

- `Buffer`: Buffer that works on both Node.js and browsers
- `utils.blobToBuffer(blob)` (also exported as `blobToBuffer`): convert a `Blob` (or anything with an
  `arrayBuffer()` method, like a `File` or a `Response`) to a `Buffer`
- `utils.blobToArrayBuffer(blob)`: deprecated alias of `blobToBuffer` (despite its name, it returns a `Buffer`),
  that will be removed in the next major version

## Command line tools helper (Node.js only)

The command line tools of the `mp4-tools`, `ogg-tools` and `webm-tools` packages share their plumbing,
which lives in a separate module that is **not** exported by the main entry point (so that browser bundles never include it):

```js
import {
  addDisplayCommand,
  addFixCommand,
  addMergeCommand,
  createProgram,
  readPackageVersion,
  runProgram,
} from "@ludovicm67/media-tools-utils/dist/cli.js";

const program = createProgram({
  name: "my-tools",
  description: "A set of tools for working with my files",
  version: readPackageVersion(new URL("../package.json", import.meta.url)),
});

addFixCommand(program, {
  description: "Fix a file using the previous chunk",
  previousChunk: "path to the previous chunk",
  brokenChunk: "path to the broken chunk",
  out: "path to export the fixed chunk to",
  fix: (prevChunk, brokenChunk, { debug }) => myFix(prevChunk, brokenChunk, { debug }),
});

await runProgram(program);
```

It exposes:

- `createProgram({ name, description, version })`: create a [commander](https://github.com/tj/commander.js) program (with `-V, --version` if a version is given);
- `runProgram(program)`: parse the arguments and run the command; errors are printed on stderr (`Error: <message>`, without stack trace) and set the exit code to 1;
- `addFixCommand`, `addMergeCommand` and `addDisplayCommand`: add the `fix <previous chunk> <broken chunk> -o <output path>`, `merge <first chunk> <second chunk> [other chunks...] -o <output path>` and `display <file name> [--json]` commands (all with `--debug`);
- `readInputs`, `writeOutput`, `logDebugInfo`, `readPackageVersion`, `formatError` and `jsonReplacer` (for `JSON.stringify`: `bigint` values as strings, binary data dropped).

## Angular

If you are using Angular, you might need to add `buffer` as an `allowedCommonJsDependencies` in your `angular.json` file, like this:

```json
{
  "projects": {
    "YOUR_PROJECT": {
      "architect": {
        "build": {
          "options": {
            "allowedCommonJsDependencies": ["buffer"]
          }
        }
      }
    }
  }
}
```

by replacing `YOUR_PROJECT` with the name of your project.

This will prevent the display of some warnings when building your project.
