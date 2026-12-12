import { readFile, writeFile } from "node:fs/promises";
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
 * @param firstChunkPath Path to the first chunk of the file.
 * @param secondChunkPath Path to the second chunk of the file.
 * @param otherChunksPaths Other chunks to merge together.
 * @param options Options from the CLI.
 */
const merge = async (
  firstChunkPath: string,
  secondChunkPath: string,
  otherChunksPaths: string[],
  options: Record<string, unknown>,
): Promise<void> => {
  const debug = options.debug as boolean | undefined;
  const outputPath = options.out as string;
  const paths = [firstChunkPath, secondChunkPath, ...otherChunksPaths];

  if (debug) {
    console.info("Debug mode enabled");
    console.log(`> First chunk path: ${firstChunkPath}`);
    console.log(`> Second chunk path: ${secondChunkPath}`);
    console.log(`> Other chunks paths: ${otherChunksPaths}`);
    console.log(`> Output path: ${outputPath}`);
    console.log("");
  }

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

  await writeFile(outputPath, Buffer.concat([header, ...parts]));
};

export default merge;
