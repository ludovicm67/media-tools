import { readFile } from "node:fs/promises";
import type { CommandOptions } from "@ludovicm67/media-tools-utils/dist/cli.js";
import { Buffer, createFixer } from "../index.js";

/**
 * Merge MP4 chunks of a single recording together.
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
  const [firstChunkPath] = paths;

  const fixer = createFixer({ debug });
  let header: Buffer | null = null;
  const parts: Uint8Array[] = [];

  for (const path of paths) {
    const output = fixer.push(await readFile(path));
    const currentHeader = fixer.header;
    if (header && currentHeader && !header.equals(currentHeader)) {
      throw new Error(
        `'${path}' does not belong to the same recording as '${firstChunkPath}' (different 'ftyp'/'moov' boxes)`,
      );
    }
    header ??= currentHeader;
    if (output.length > 0 && currentHeader) {
      parts.push(output.subarray(currentHeader.length));
    }
  }

  if (!header) {
    throw new Error(`No 'ftyp'/'moov' boxes found in '${firstChunkPath}'`);
  }

  if (fixer.rest.length > 0) {
    console.warn(`Warning: dropping ${fixer.rest.length} bytes of an incomplete trailing fragment`);
  }

  return Buffer.concat([header, ...parts]);
};

export default merge;
