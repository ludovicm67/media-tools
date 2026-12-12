#!/usr/bin/env node
import {
  addFixCommand,
  addMergeCommand,
  createProgram,
  readInputs,
  readPackageVersion,
  runProgram,
} from "@ludovicm67/media-tools-utils/dist/cli.js";
import { fix, merge } from "../index.js";

const program = createProgram({
  name: "ogg-tools",
  description: "A set of tools for working with OGG files",
  version: readPackageVersion(new URL("../../package.json", import.meta.url)),
});

addFixCommand(program, {
  description: "Fix a OGG file using the previous chunk",
  previousChunk:
    "path to the previous chunk (first chunk of the recording or previous output of fix)",
  brokenChunk: "path to the OGG file to fix (broken chunk)",
  out: "path to export the fixed OGG chunk to",
  fix,
});

addMergeCommand(program, {
  description:
    "Merge consecutive OGG chunks of a single recording together. The first chunk should be the first chunk of the recording.",
  out: "path to export the merged OGG file to",
  // The chunks are validated: merging separate recordings is rejected.
  merge: async (paths) => merge(await readInputs(paths)),
});

await runProgram(program);
