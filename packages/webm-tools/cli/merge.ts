import { Buffer } from "node:buffer";
import { readInputs, type CommandOptions } from "@ludovicm67/media-tools-utils/dist/cli.js";
import { decode } from "../lib/decoder.js";
import { displayDecodedElements } from "../lib/tools.js";

/**
 * Merge WebM chunks together.
 * The first chunk should be a sane chunk.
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

  const newFile = Buffer.concat(chunks);

  if (debug) {
    console.info("\nDecoded merged chunk (if it looks great, the merge was successful):");
    displayDecodedElements(decode(newFile).decoded);
    console.log("");
  }

  return newFile;
};

export default merge;
