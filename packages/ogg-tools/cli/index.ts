#!/usr/bin/env node
import {
  addDisplayCommand,
  addFixCommand,
  addMergeCommand,
  createProgram,
  readInputs,
  readPackageVersion,
  runProgram,
} from "@ludovicm67/media-tools-utils/dist/cli.js";
import { fix, merge, recover } from "../index.js";
import { print, toJSON } from "./display.js";

const program = createProgram({
  name: "ogg-tools",
  description: "A set of tools for working with OGG files",
  version: readPackageVersion(new URL("../../package.json", import.meta.url)),
});

addFixCommand(program, {
  description:
    "Fix OGG chunks: a chunk alone (recovered without the first chunk of the recording), a chunk using the previous one, or all the chunks of a recording (--out-dir)",
  chunks:
    "paths to the OGG chunks, in order: a chunk alone, the previous chunk (first chunk of the recording, or previous output of fix) and the next raw chunk, or all the chunks of the recording (with --out-dir)",
  out: "path to export the fixed OGG chunk to",
  fix,
  recover: {
    // First page of a logical stream ("OggS" capture pattern, beginning of stream flag)
    hasHeader: (chunk) => chunk.toString("latin1", 0, 4) === "OggS" && (chunk[5] & 0x02) !== 0,
    recover: (chunk, { debug, header, hints }) =>
      recover(chunk, {
        debug,
        header,
        hints: { channels: hints.channels, inputSampleRate: hints.sampleRate },
      }),
  },
});

addMergeCommand(program, {
  description:
    "Merge consecutive OGG chunks of a single recording together. The first chunk should be the first chunk of the recording.",
  out: "path to export the merged OGG file to",
  // The chunks are validated: merging separate recordings is rejected.
  merge: async (paths) => merge(await readInputs(paths)),
});

addDisplayCommand(program, {
  description: "Display the pages of a OGG file",
  file: "path to the OGG file",
  print,
  toJSON,
});

await runProgram(program);
