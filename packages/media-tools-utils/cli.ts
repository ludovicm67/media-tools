/**
 * Shared plumbing for the command line tools of the media-tools packages.
 *
 * This module is Node.js only (it uses `node:fs` and `process`): it is not exported by the main
 * entry point of the package (which is also used in browsers), import it with
 * `import { … } from "@ludovicm67/media-tools-utils/dist/cli.js"`.
 *
 * @module
 */
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { Command } from "commander";

export { Command };

/** Options shared by all commands. */
export interface CommandOptions {
  /** Whether the `--debug` option is set. */
  debug?: boolean;
}

/** Options of a `display` command. */
export interface DisplayCommandOptions extends CommandOptions {
  /** Whether the `--json` option is set. */
  json?: boolean;
}

export interface ProgramInfo {
  /** Name of the executable. */
  name: string;
  /** Description shown in the help. */
  description: string;
  /** Version shown by `-V, --version`, see {@link readPackageVersion}. */
  version?: string;
}

/**
 * Read the version of a package from its `package.json` file.
 *
 * @param packageJsonUrl URL (or path) of the `package.json` file, for example
 *        `new URL("../../package.json", import.meta.url)` from `dist/cli/index.js`.
 * @returns The version, or `undefined` if it cannot be read.
 */
export const readPackageVersion = (packageJsonUrl: URL | string): string | undefined => {
  try {
    const { version } = JSON.parse(readFileSync(packageJsonUrl, "utf8")) as { version?: unknown };
    return typeof version === "string" ? version : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Create the program of a command line tool.
 *
 * @param info Name, description and version of the program.
 * @returns The program.
 */
export const createProgram = ({ name, description, version }: ProgramInfo): Command => {
  const program = new Command();
  program.name(name).description(description);
  if (version) {
    program.version(version);
  }
  return program;
};

/**
 * Format an error to be displayed to the user (without its stack trace).
 *
 * @param error The error.
 * @returns The message to display.
 */
export const formatError = (error: unknown): string =>
  `Error: ${error instanceof Error ? error.message : String(error)}`;

/**
 * Run a program: parse the arguments and run the matching command.
 * Errors are printed on stderr (without stack trace) and set the exit code to 1.
 *
 * @param program The program to run.
 * @param argv The arguments (defaults to `process.argv`).
 */
export const runProgram = async (
  program: Command,
  argv: readonly string[] = process.argv,
): Promise<void> => {
  try {
    await program.parseAsync([...argv]);
  } catch (error) {
    console.error(formatError(error));
    process.exitCode = 1;
  }
};

/**
 * Read input files.
 *
 * @param paths Paths of the files to read.
 * @returns The content of each file, in the same order.
 */
export const readInputs = (paths: readonly string[]): Promise<Buffer[]> =>
  Promise.all(paths.map((path) => readFile(path)));

/**
 * Write an output file.
 *
 * @param path Path of the file to write.
 * @param data Content of the file.
 * @param options If `debug` is set, the path of the file is logged before writing it.
 */
export const writeOutput = async (
  path: string,
  data: Uint8Array,
  options: CommandOptions & { label?: string } = {},
): Promise<void> => {
  if (options.debug) {
    console.info(`\nWriting ${options.label ?? "output"} to file: '${path}'`);
  }
  await writeFile(path, data);
};

/**
 * Log the arguments of a command when the `--debug` option is set.
 *
 * @param options Options of the command.
 * @param entries Labels and values to log.
 * @param stream Where to log: `stdout` (default) or `stderr` (to keep stdout machine-readable).
 */
export const logDebugInfo = (
  options: CommandOptions,
  entries: [label: string, value: unknown][],
  stream: "stdout" | "stderr" = "stdout",
): void => {
  if (!options.debug) {
    return;
  }
  const log = stream === "stderr" ? console.error : console.log;
  (stream === "stderr" ? console.error : console.info)("Debug mode enabled");
  for (const [label, value] of entries) {
    log(`> ${label}: ${value}`);
  }
  log("");
};

/** Configuration of a `fix` command, see {@link addFixCommand}. */
export interface FixCommandConfig {
  /** Description of the command. */
  description: string;
  /** Description of the `<previous chunk>` argument. */
  previousChunk: string;
  /** Description of the `<broken chunk>` argument. */
  brokenChunk: string;
  /** Description of the `--out` option. */
  out: string;
  /** Fix the broken chunk using the previous one. */
  fix: (prevChunk: Buffer, brokenChunk: Buffer, options: CommandOptions) => Uint8Array;
  /**
   * Fix all the raw chunks of a recording, in order (used with `--out-dir`).
   *
   * @returns One output per chunk: a file playable on its own, or `null` if the chunk does not
   *          give a playable file (for example if it only contains headers).
   *          Default: the first chunk as is, then chained calls to `fix` (`prev = fix(prev, next)`).
   */
  fixRecording?: (chunks: Buffer[], options: CommandOptions) => (Uint8Array | null)[];
}

/**
 * Fix all the raw chunks of a recording by chaining calls to `fix`: the first chunk is kept as is,
 * then each output is `fix(previous output, next chunk)`.
 *
 * @param chunks The raw chunks of the recording, in order.
 * @param fix The function fixing a chunk using the previous one.
 * @param options Options passed to `fix`.
 * @returns One playable file per chunk.
 */
export const chainFix = (
  chunks: readonly Buffer[],
  fix: FixCommandConfig["fix"],
  options: CommandOptions = {},
): Uint8Array[] => {
  const outputs: Uint8Array[] = [];
  let previous: Buffer | undefined;
  for (const chunk of chunks) {
    const fixed = previous ? fix(previous, chunk, options) : chunk;
    previous = Buffer.isBuffer(fixed)
      ? fixed
      : Buffer.from(fixed.buffer, fixed.byteOffset, fixed.byteLength);
    outputs.push(previous);
  }
  return outputs;
};

/**
 * Compute where each fixed chunk is written with `--out-dir`: the directory, with the file name
 * of the input. Throws if two inputs have the same file name, or if an output would overwrite
 * an input.
 *
 * @param inputs Paths of the input chunks.
 * @param outDir Output directory.
 * @returns The output path of each input, in the same order.
 */
export const outputPaths = (inputs: readonly string[], outDir: string): string[] => {
  const outputs = inputs.map((input) => join(outDir, basename(input)));
  const seen = new Set<string>();
  for (const output of outputs) {
    if (seen.has(output)) {
      throw new Error(
        `Several chunks have the same file name ('${basename(output)}'): they would be written to the same output file`,
      );
    }
    seen.add(output);
  }
  const resolvedInputs = new Set(inputs.map((input) => resolve(input)));
  const overwritten = outputs.find((output) => resolvedInputs.has(resolve(output)));
  if (overwritten) {
    throw new Error(
      `The output directory contains the input chunks: '${overwritten}' would be overwritten, choose another directory`,
    );
  }
  return outputs;
};

/**
 * Add a `fix` command:
 *
 * - `fix <previous chunk> <broken chunk> -o <output path>`: fix one chunk using the previous one
 *   (the first chunk of the recording, or the previous output of `fix`);
 * - `fix <first chunk> <second chunk> [other chunks...] --out-dir <directory>`: fix all the raw
 *   chunks of a recording, in order, and write one playable file per chunk in the directory,
 *   with the file name of the chunk.
 *
 * @param program The program.
 * @param config Configuration of the command.
 * @returns The command.
 */
export const addFixCommand = (program: Command, config: FixCommandConfig): Command =>
  program
    .command("fix")
    .description(config.description)
    .argument("<previous chunk>", config.previousChunk)
    .argument("<broken chunk>", config.brokenChunk)
    .argument(
      "[other chunks...]",
      "next raw chunks of the recording, in order (with --out-dir: all the chunks are fixed)",
    )
    .option("-o, --out <output path>", config.out)
    .option(
      "-d, --out-dir <directory>",
      "fix all the chunks of the recording, and write one playable file per chunk in this directory (with the name of the chunk)",
    )
    .option("--debug", "show debug information")
    .action(
      async (
        prevChunkPath: string,
        brokenChunkPath: string,
        otherChunksPaths: string[],
        options: CommandOptions & { out?: string; outDir?: string },
      ) => {
        const { debug, out, outDir } = options;
        if ((out === undefined) === (outDir === undefined)) {
          throw new Error(
            "One of the '-o, --out <output path>' (one chunk) or '-d, --out-dir <directory>' (all chunks) options is required",
          );
        }

        if (out !== undefined) {
          if (otherChunksPaths.length > 0) {
            throw new Error(
              "To fix more than one chunk, use '-d, --out-dir <directory>' instead of '-o, --out <output path>'",
            );
          }
          logDebugInfo(options, [
            ["Previous chunk path", prevChunkPath],
            ["Broken chunk path", brokenChunkPath],
            ["Output path", out],
          ]);
          const [prevChunk, brokenChunk] = await readInputs([prevChunkPath, brokenChunkPath]);
          const output = config.fix(prevChunk, brokenChunk, { debug });
          await writeOutput(out, output, { debug, label: "fixed chunk" });
          return;
        }

        const inputPaths = [prevChunkPath, brokenChunkPath, ...otherChunksPaths];
        const outputs = outputPaths(inputPaths, outDir as string);
        logDebugInfo(options, [
          ["Chunks", inputPaths.join(", ")],
          ["Output directory", outDir],
        ]);
        const chunks = await readInputs(inputPaths);
        const fixed = config.fixRecording
          ? config.fixRecording(chunks, { debug })
          : chainFix(chunks, config.fix, { debug });
        await mkdir(outDir as string, { recursive: true });
        for (const [i, data] of fixed.entries()) {
          if (data === null || data.length === 0) {
            console.warn(
              `Skipping '${inputPaths[i]}': it does not give a playable file on its own`,
            );
            continue;
          }
          await writeOutput(outputs[i], data, { debug, label: "fixed chunk" });
        }
      },
    );

/** Configuration of a `merge` command, see {@link addMergeCommand}. */
export interface MergeCommandConfig {
  /** Description of the command. */
  description: string;
  /** Description of the `--out` option. */
  out: string;
  /**
   * Merge the given files (use {@link readInputs} to read them).
   *
   * @returns The merged file.
   */
  merge: (paths: string[], options: CommandOptions) => Promise<Uint8Array>;
}

/**
 * Add a `merge <first chunk> <second chunk> [other chunks...] -o <output path> [--debug]` command.
 *
 * @param program The program.
 * @param config Configuration of the command.
 * @returns The command.
 */
export const addMergeCommand = (program: Command, config: MergeCommandConfig): Command =>
  program
    .command("merge")
    .description(config.description)
    .argument("<first chunk>", "path to the first chunk of the file")
    .argument("<second chunk>", "path to the second chunk of the file")
    .argument("[other chunks...]", "other chunks to merge together")
    .requiredOption("-o, --out <output path>", config.out)
    .option("--debug", "show debug information")
    .action(
      async (
        firstChunkPath: string,
        secondChunkPath: string,
        otherChunksPaths: string[],
        options: CommandOptions & { out: string },
      ) => {
        const { debug, out } = options;
        logDebugInfo(options, [
          ["First chunk path", firstChunkPath],
          ["Second chunk path", secondChunkPath],
          ["Other chunks paths", otherChunksPaths],
          ["Output path", out],
        ]);
        const output = await config.merge([firstChunkPath, secondChunkPath, ...otherChunksPaths], {
          debug,
        });
        await writeOutput(out, output, { debug, label: "merged file" });
      },
    );

/**
 * `JSON.stringify` replacer for the `--json` output: `bigint` values are written as strings,
 * binary data is dropped.
 */
export function jsonReplacer(this: unknown, key: string, value: unknown): unknown {
  // `value` is the output of `toJSON()` if there is one (as for `Buffer`): check the original value.
  const original = (this as Record<string, unknown>)[key];
  if (original instanceof Uint8Array) {
    return undefined;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  return value;
}

/** Configuration of a `display` command, see {@link addDisplayCommand}. */
export interface DisplayCommandConfig {
  /** Description of the command. */
  description: string;
  /** Description of the `<file name>` argument. */
  file: string;
  /** Print a human-readable description of the file on stdout. */
  print: (data: Buffer, options: CommandOptions) => void;
  /** Get a JSON-serializable description of the file (for `--json`). */
  toJSON: (data: Buffer, options: CommandOptions) => unknown;
}

/**
 * Add a `display <file name> [--json] [--debug]` command.
 * With `--json`, the output of `toJSON` is printed on stdout and debug information goes to stderr.
 *
 * @param program The program.
 * @param config Configuration of the command.
 * @returns The command.
 */
export const addDisplayCommand = (program: Command, config: DisplayCommandConfig): Command =>
  program
    .command("display")
    .description(config.description)
    .argument("<file name>", config.file)
    .option("--json", "output machine-readable JSON")
    .option("--debug", "show debug information")
    .action(async (fileName: string, options: DisplayCommandOptions) => {
      const { debug, json } = options;
      logDebugInfo(options, [["File path", fileName]], json ? "stderr" : "stdout");
      const [data] = await readInputs([fileName]);
      if (json) {
        console.log(JSON.stringify(config.toJSON(data, { debug }), jsonReplacer, 2));
      } else {
        config.print(data, { debug });
      }
    });
