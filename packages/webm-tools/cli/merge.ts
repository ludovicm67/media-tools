import { Buffer } from "node:buffer";
import { readInputs, type CommandOptions } from "@ludovicm67/media-tools-utils/dist/cli.js";
import { decode } from "../lib/decoder.js";
import { fixDuration } from "../lib/duration.js";
import { merge as mergeChunks } from "../lib/merge.js";
import { displayDecodedElements } from "../lib/tools.js";

/**
 * Merge the chunks of a WebM recording into one complete file, with its duration and Cues.
 *
 * The chunks are either the raw chunks of the recording, or the outputs of `fix` (starting with
 * the first raw chunk), in order: see `merge()`. The merged file then goes through `fixDuration()`,
 * so that players show its duration and can seek in it.
 *
 * @param paths Paths of the chunks to merge, in order.
 * @param options Options from the CLI.
 * @returns The merged file.
 */
const merge = async (paths: string[], options: CommandOptions): Promise<Buffer> => {
  const { debug } = options;
  const chunks = await readInputs(paths);

  if (debug) {
    console.info("\nDecoded first chunk:");
    displayDecodedElements(decode(chunks[0]).decoded);
    console.log("");
  }

  const merged = mergeChunks(chunks, {
    debug,
    onWarning: (message) => console.warn(`Warning: ${message}`),
  });
  const newFile = fixDuration(merged);

  if (debug) {
    console.info("\nDecoded merged chunk (if it looks great, the merge was successful):");
    displayDecodedElements(decode(newFile).decoded);
    console.log("");
  }

  return newFile;
};

export default merge;
