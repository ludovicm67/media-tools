import { readFile, writeFile } from "node:fs/promises";
import { Buffer, merge as mergeOggChunks } from "../index.js";

/**
 * Merge consecutive OGG chunks of a single recording together.
 * The first chunk should be the first chunk of the recording (with the header pages).
 * The chunks are validated: merging separate recordings is rejected.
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

  if (debug) {
    console.info("Debug mode enabled");
    console.log(`> First chunk path: ${firstChunkPath}`);
    console.log(`> Second chunk path: ${secondChunkPath}`);
    console.log(`> Other chunks paths: ${otherChunksPaths}`);
    console.log(`> Output path: ${outputPath}`);
    console.log("");
  }

  const paths = [firstChunkPath, secondChunkPath, ...otherChunksPaths];
  const chunks = await Promise.all(paths.map(async (path) => Buffer.from(await readFile(path))));

  await writeFile(outputPath, mergeOggChunks(chunks));
};

export default merge;
