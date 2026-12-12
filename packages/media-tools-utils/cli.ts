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
import { readFile, writeFile } from "node:fs/promises";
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
}

/**
 * Add a `fix <previous chunk> <broken chunk> -o <output path> [--debug]` command.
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
    .requiredOption("-o, --out <output path>", config.out)
    .option("--debug", "show debug information")
    .action(
      async (
        prevChunkPath: string,
        brokenChunkPath: string,
        options: CommandOptions & { out: string },
      ) => {
        const { debug, out } = options;
        logDebugInfo(options, [
          ["Previous chunk path", prevChunkPath],
          ["Broken chunk path", brokenChunkPath],
          ["Output path", out],
        ]);
        const [prevChunk, brokenChunk] = await readInputs([prevChunkPath, brokenChunkPath]);
        const output = config.fix(prevChunk, brokenChunk, { debug });
        await writeOutput(out, output, { debug, label: "fixed chunk" });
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
