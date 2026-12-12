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
import { print, toJSON } from "./display.js";
import merge from "./merge.js";

const program = createProgram({
  name: "webm-tools",
  description: "A set of tools for working with WebM files",
  version: readPackageVersion(new URL("../../package.json", import.meta.url)),
});

addFixCommand(program, {
  description: "Fix a WebM file using the previous chunk",
  previousChunk: "path to the WebM file (previous sane chunk)",
  brokenChunk: "path to the WebM file to fix (broken chunk)",
  out: "path to export the fixed WebM chunk to",
  fix,
});

addMergeCommand(program, {
  description: "Merge WebM chunks together. The first chunk should be a sane chunk.",
  out: "path to export the fixed WebM chunk to",
  merge,
});

addDisplayCommand(program, {
  description: "Display information about a WebM file",
  file: "path to the WebM file",
  print,
  toJSON,
});

await runProgram(program);
