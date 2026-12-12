#!/usr/bin/env node
import { Command } from "commander";
import fix from "./fix.js";
import merge from "./merge.js";

const program = new Command();

program.name("ogg-tools").description("A set of tools for working with OGG files");

program
  .command("fix")
  .description("Fix a OGG file using the previous chunk")
  .argument(
    "<previous chunk>",
    "path to the previous chunk (first chunk of the recording or previous output of fix)",
  )
  .argument("<broken chunk>", "path to the OGG file to fix (broken chunk)")
  .requiredOption("-o, --out <output path>", "path to export the fixed OGG chunk to")
  .option("--debug", "show debug information")
  .action(fix);

program
  .command("merge")
  .description(
    "Merge consecutive OGG chunks of a single recording together. The first chunk should be the first chunk of the recording.",
  )
  .argument("<first chunk>", "path to the first chunk of the file")
  .argument("<second chunk>", "path to the second chunk of the file")
  .argument("[other chunks...]", "other chunks to merge together")
  .requiredOption("-o, --out <output path>", "path to export the merged OGG file to")
  .option("--debug", "show debug information")
  .action(merge);

try {
  await program.parseAsync(process.argv);
} catch (error) {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
