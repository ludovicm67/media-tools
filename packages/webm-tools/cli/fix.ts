import { readFile, writeFile } from "node:fs/promises";
import { fix as fixWebMChunk } from "../lib/index.js";

/**
 * Fix a WebM file using the previous chunk.
 * The previous chunk should be a sane chunk.
 * It should be the one that is right before the broken chunk.
 *
 * @param prevChunkPath The path to the previous (sane) chunk.
 * @param brokenChunkPath The path to the broken chunk.
 * @param options Options from the CLI.
 */
const fix = async (
  prevChunkPath: string,
  brokenChunkPath: string,
  options: Record<string, unknown>,
): Promise<void> => {
  const debug = options.debug as boolean | undefined;
  const outputPath = options.out as string;

  if (debug) {
    console.info("Debug mode enabled");
    console.log(`> Previous chunk path: ${prevChunkPath}`);
    console.log(`> Broken chunk path: ${brokenChunkPath}`);
    console.log(`> Output path: ${outputPath}`);
    console.log("");
  }

  const [prevChunk, brokenChunk] = await Promise.all([
    readFile(prevChunkPath),
    readFile(brokenChunkPath),
  ]);

  const newFile = fixWebMChunk(prevChunk, brokenChunk, { debug });

  await writeFile(outputPath, newFile);
};

export default fix;
