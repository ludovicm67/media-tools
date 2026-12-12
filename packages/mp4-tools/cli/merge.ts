import { readFile } from "node:fs/promises";
import type { CommandOptions } from "@ludovicm67/media-tools-utils/dist/cli.js";
import { Buffer, merge as mergeChunks } from "../index.js";

/**
 * Merge MP4 chunks of a single recording together (see `merge` in the library).
 *
 * The inputs can be consecutive raw chunks of a recording (the first one containing the `ftyp` and `moov`
 * boxes), outputs of `fix`, or a mix of both (the first raw chunk followed by `fix` outputs).
 * The output contains the `ftyp` and `moov` boxes of the first file, followed by each fragment exactly once:
 * repeated `ftyp`/`moov` boxes of later files are dropped, and so are the incomplete fragments
 * that are completed by a later `fix` output or that are never completed.
 *
 * Merging files from different recordings (with a different `moov` box) is rejected.
 *
 * @param paths Paths of the chunks to merge, in order.
 * @param options Options from the CLI.
 * @returns The merged file.
 */
const merge = async (paths: string[], options: CommandOptions): Promise<Buffer> => {
  const { debug } = options;
  const chunks = await Promise.all(paths.map((path) => readFile(path)));
  return mergeChunks(chunks, {
    debug,
    onWarning: (message) => console.warn(`Warning: ${message}`),
  });
};

export default merge;
