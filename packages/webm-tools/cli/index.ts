#!/usr/bin/env node
import {
  addDisplayCommand,
  addFixCommand,
  addMergeCommand,
  createProgram,
  readPackageVersion,
  runProgram,
} from "@ludovicm67/media-tools-utils/dist/cli.js";
import { fix } from "../lib/index.js";
import { recover } from "../lib/recover.js";
import { print, toJSON } from "./display.js";
import merge from "./merge.js";

const program = createProgram({
  name: "webm-tools",
  description: "A set of tools for working with WebM files",
  version: readPackageVersion(new URL("../../package.json", import.meta.url)),
});

addFixCommand(program, {
  description:
    "Fix WebM chunks: a chunk alone (recovered without the first chunk of the recording), a chunk using the previous one, or all the chunks of a recording (--out-dir)",
  chunks:
    "paths to the WebM chunks, in order: a chunk alone, the previous chunk (first chunk of the recording, or previous output of fix) and the next raw chunk, or all the chunks of the recording (with --out-dir)",
  out: "path to export the fixed WebM chunk to",
  fix,
  recover: {
    // EBML header (ID 0x1A45DFA3)
    hasHeader: (chunk) =>
      chunk[0] === 0x1a && chunk[1] === 0x45 && chunk[2] === 0xdf && chunk[3] === 0xa3,
    recover: (chunk, { debug, header, hints }) => recover(chunk, { debug, header, hints }),
  },
});

addMergeCommand(program, {
  description:
    "Merge the chunks of a WebM recording (raw chunks or outputs of fix, in order) into one file, with its duration and Cues. The first chunk should be the first chunk of the recording.",
  out: "path to export the merged WebM file to",
  merge,
});

addDisplayCommand(program, {
  description: "Display information about a WebM file",
  file: "path to the WebM file",
  print,
  toJSON,
});

await runProgram(program);
