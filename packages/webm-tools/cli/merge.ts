import { Buffer } from "node:buffer";
import { readFile, writeFile } from "node:fs/promises";
import { decode } from "../lib/decoder.js";
import { displayDecodedElements } from "../lib/tools.js";

/**
 * Merge WebM chunks together.
 * The first chunk should be a sane chunk.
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

  const chunks = await Promise.all(
    [firstChunkPath, secondChunkPath, ...otherChunksPaths].map((path) => readFile(path)),
  );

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

    console.info(`\nWriting merged chunk to file: '${outputPath}'`);
  }

  await writeFile(outputPath, newFile);
};

export default merge;
