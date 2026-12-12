#!/usr/bin/env node
import {
  addDisplayCommand,
  addFixCommand,
  addMergeCommand,
  createProgram,
  readPackageVersion,
  runProgram,
} from "@ludovicm67/media-tools-utils/dist/cli.js";
import { createFixer, fix, parse, recover } from "../index.js";
import { print, toJSON } from "./display.js";
import merge from "./merge.js";

const program = createProgram({
  name: "mp4-tools",
  description: "A set of tools for working with MP4 files",
  version: readPackageVersion(new URL("../../package.json", import.meta.url)),
});

addFixCommand(program, {
  description:
    "Fix MP4 chunks: a chunk alone (recovered without the first chunk of the recording), a chunk using the previous one, or all the chunks of a recording (--out-dir)",
  chunks:
    "paths to the MP4 chunks, in order: a chunk alone, the previous chunk (first chunk of the recording, or previous output of fix) and the next raw chunk, or all the chunks of the recording (with --out-dir)",
  out: "path to export the fixed MP4 chunk to",
  fix,
  // The outputs of the stateful fixer contain no incomplete box (and no rest box)
  fixRecording: (chunks, { debug }) => {
    const fixer = createFixer({ debug });
    return chunks.map((chunk) => {
      const output = fixer.push(chunk);
      return output.length > 0 ? output : null;
    });
  },
  recover: {
    hasHeader: (chunk) => {
      try {
        return parse(chunk).moov !== null;
      } catch {
        return false;
      }
    },
    recover: (chunk, { debug, header, hints }) => recover(chunk, { debug, header, hints }),
  },
});

addMergeCommand(program, {
  description:
    "Merge MP4 chunks of a single recording together (raw chunks and/or fixed chunks, in order). The first chunk should be a sane chunk.",
  out: "path to export the merged MP4 file to",
  merge,
});

addDisplayCommand(program, {
  description: "Display the boxes of a MP4 file",
  file: "path to the MP4 file",
  print,
  toJSON,
});

await runProgram(program);
