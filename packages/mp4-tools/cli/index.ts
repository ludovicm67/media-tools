#!/usr/bin/env node
import {
  addDisplayCommand,
  addFixCommand,
  addMergeCommand,
  createProgram,
  readPackageVersion,
  runProgram,
} from "@ludovicm67/media-tools-utils/dist/cli.js";
import { fix } from "../index.js";
import { print, toJSON } from "./display.js";
import merge from "./merge.js";

const program = createProgram({
  name: "mp4-tools",
  description: "A set of tools for working with MP4 files",
  version: readPackageVersion(new URL("../../package.json", import.meta.url)),
});

addFixCommand(program, {
  description: "Fix a MP4 file using the previous chunk",
  previousChunk: "path to the previous chunk (first chunk or previous fixed chunk)",
  brokenChunk: "path to the MP4 file to fix (broken chunk)",
  out: "path to export the fixed MP4 chunk to",
  fix,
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
