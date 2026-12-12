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
import { Command, InvalidArgumentError } from "commander";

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
/** Values to use in a header that has to be synthesized, from the command line options. */
export interface RecoverCommandHints {
  /** `--channels <count>`. */
  channels?: number;
  /** `--sample-rate <hz>`. */
  sampleRate?: number;
}

/** Options given to {@link FixRecoverConfig.recover}. */
export interface RecoverCommandOptions extends CommandOptions {
  /** A header donor: the `--header <file>` option, or a chunk that was already recovered. */
  header?: Buffer;
  hints: RecoverCommandHints;
}

/** What the `recover` function of a format reports (the fields used by the command). */
export interface RecoverCommandReport {
  /** Where the header comes from. */
  header: "data" | "donor" | "synthesized";
  /** Number of recovered frames. */
  frames: number;
  /** Number of dropped frames. */
  droppedFrames: number;
  /** Duration of the recovered audio, in seconds (0 if unknown). */
  duration: number;
  confidence: "high" | "medium" | "low";
  warnings: string[];
}

/** How to fix chunks without the first chunk of the recording. */
export interface FixRecoverConfig {
  /** Whether the chunk starts with the header of the recording (like a first chunk). */
  hasHeader: (chunk: Buffer) => boolean;
  /** Build a file playable on its own from a chunk alone. */
  recover: (
    chunk: Buffer,
    options: RecoverCommandOptions,
  ) => { data: Uint8Array; report: RecoverCommandReport };
}

/** Configuration of a `fix` command, see {@link addFixCommand}. */
export interface FixCommandConfig {
  /** Description of the command. */
  description: string;
  /** Description of the `<chunks...>` argument. */
  chunks: string;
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
  /**
   * Fix chunks without the first chunk of the recording: a chunk alone, or chunks that come after
   * a lost first chunk. Adds the `--header`, `--channels` and `--sample-rate` options.
   */
  recover?: FixRecoverConfig;
}

const toBuffer = (data: Uint8Array): Buffer =>
  Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);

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
    previous = toBuffer(fixed);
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
 * Parse a positive integer option value.
 *
 * @param value The value given on the command line.
 * @returns The integer.
 * @throws {InvalidArgumentError} If the value is not a positive integer.
 */
export const parsePositiveInteger = (value: string): number => {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number <= 0) {
    throw new InvalidArgumentError("Not a positive integer.");
  }
  return number;
};

const HEADER_SOURCES: Record<RecoverCommandReport["header"], string> = {
  data: "found in the chunk",
  donor: "copied from the donor",
  synthesized: "synthesized from the data",
};

/**
 * Describe what was recovered from a chunk, in one line.
 *
 * @param path Path of the chunk.
 * @param report Report of the recovery.
 * @returns The description.
 */
export const describeRecovery = (path: string, report: RecoverCommandReport): string => {
  const frames = `${report.frames} frame${report.frames === 1 ? "" : "s"}`;
  const dropped = report.droppedFrames > 0 ? `, ${report.droppedFrames} dropped` : "";
  const duration = report.duration > 0 ? `${report.duration.toFixed(2)} s, ` : "";
  return `Recovered '${path}' (${duration}${frames}${dropped}): header ${HEADER_SOURCES[report.header]}, confidence: ${report.confidence}`;
};

/** Options of a `fix` command. */
interface FixCommandOptions extends CommandOptions {
  out?: string;
  outDir?: string;
  header?: string;
  channels?: number;
  sampleRate?: number;
}

/**
 * Add a `fix` command:
 *
 * - `fix <broken chunk> -o <output path>`: recover a chunk alone, without the first chunk of the
 *   recording (if the format supports it, see {@link FixCommandConfig.recover});
 * - `fix <previous chunk> <broken chunk> -o <output path>`: fix one chunk using the previous one
 *   (the first chunk of the recording, or the previous output of `fix`);
 * - `fix <first chunk> <second chunk> [other chunks...] --out-dir <directory>`: fix all the raw
 *   chunks of a recording, in order, and write one playable file per chunk in the directory,
 *   with the file name of the chunk.
 *
 * When the first chunk given has no header (the first chunk of the recording is lost) and the
 * format supports it, each chunk is recovered on its own; the header of the first recovered
 * chunk (or the `--header` donor) is used for the next ones.
 *
 * @param program The program.
 * @param config Configuration of the command.
 * @returns The command.
 */
export const addFixCommand = (program: Command, config: FixCommandConfig): Command => {
  const command = program
    .command("fix")
    .description(config.description)
    .argument("<chunks...>", config.chunks)
    .option("-o, --out <output path>", config.out)
    .option(
      "-d, --out-dir <directory>",
      "fix all the chunks of the recording, and write one playable file per chunk in this directory (with the name of the chunk)",
    );
  const { recover } = config;
  if (recover) {
    command
      .option(
        "--header <file>",
        "header donor, to recover chunks without the first chunk of the recording: the first chunk of another recording made with the same browser and settings (default: a header is synthesized from the data)",
      )
      .option(
        "--channels <count>",
        "number of audio channels of a synthesized header (default: read from the data)",
        parsePositiveInteger,
      )
      .option(
        "--sample-rate <hz>",
        "audio sample rate of a synthesized header (default: 48000)",
        parsePositiveInteger,
      );
  }
  return command
    .option("--debug", "show debug information")
    .action(async (chunkPaths: string[], options: FixCommandOptions) => {
      const { debug, out, outDir } = options;
      if ((out === undefined) === (outDir === undefined)) {
        throw new Error(
          "One of the '-o, --out <output path>' (one chunk) or '-d, --out-dir <directory>' (all chunks) options is required",
        );
      }
      if (out !== undefined && chunkPaths.length > 2) {
        throw new Error(
          "To fix more than one chunk, use '-d, --out-dir <directory>' instead of '-o, --out <output path>'",
        );
      }
      if (!recover && chunkPaths.length < 2) {
        throw new Error(
          "The previous chunk is required: give the previous chunk (first chunk of the recording, or previous output of fix), then the chunk to fix",
        );
      }
      const outputs = outDir === undefined ? [] : outputPaths(chunkPaths, outDir);
      logDebugInfo(options, [
        ...(out === undefined
          ? [["Chunks", chunkPaths.join(", ")] as [string, string]]
          : chunkPaths.map((path, i): [string, string] => [
              i < chunkPaths.length - 1 ? "Previous chunk path" : "Broken chunk path",
              path,
            ])),
        out === undefined ? ["Output directory", outDir] : ["Output path", out],
        ...(options.header === undefined
          ? []
          : [["Header donor", options.header] as [string, string]]),
      ]);

      const [chunks, donor] = await Promise.all([
        readInputs(chunkPaths),
        options.header === undefined ? undefined : readFile(options.header),
      ]);
      const hints: RecoverCommandHints = {
        ...(options.channels === undefined ? {} : { channels: options.channels }),
        ...(options.sampleRate === undefined ? {} : { sampleRate: options.sampleRate }),
      };
      const recoveryOptionsGiven = donor !== undefined || Object.keys(hints).length > 0;

      // Without the first chunk of the recording: recover each chunk on its own
      if (recover && (chunks.length === 1 || !recover.hasHeader(chunks[0]))) {
        const warnings = new Set<string>();
        const recovered: ({ data: Uint8Array; report: RecoverCommandReport } | null)[] = [];
        let header: Buffer | undefined = donor;
        for (const [i, chunk] of chunks.entries()) {
          // With -o, the previous chunk is only used as a header donor
          if (outDir === undefined && i < chunks.length - 1 && header !== undefined) {
            recovered.push(null);
            continue;
          }
          try {
            const result = recover.recover(chunk, { debug, header, hints });
            recovered.push(result);
            header ??= toBuffer(result.data);
            for (const warning of result.report.warnings) warnings.add(warning);
          } catch (error) {
            // With -o, the last chunk is the one to fix: its failure is fatal
            if (outDir === undefined && i === chunks.length - 1) throw error;
            recovered.push(null);
            console.warn(
              `Skipping '${chunkPaths[i]}': ${error instanceof Error ? error.message : error}`,
            );
          }
        }

        if (outDir === undefined) {
          const result = recovered.at(-1) as { data: Uint8Array; report: RecoverCommandReport };
          console.log(describeRecovery(chunkPaths.at(-1) as string, result.report));
          for (const warning of result.report.warnings) console.warn(`Warning: ${warning}`);
          await writeOutput(out as string, result.data, { debug, label: "recovered chunk" });
          return;
        }
        if (recovered.every((result) => result === null)) {
          throw new Error("No chunk could be recovered");
        }
        await mkdir(outDir, { recursive: true });
        for (const [i, result] of recovered.entries()) {
          if (result === null) continue;
          console.log(describeRecovery(chunkPaths[i], result.report));
          await writeOutput(outputs[i], result.data, { debug, label: "recovered chunk" });
        }
        for (const warning of warnings) console.warn(`Warning: ${warning}`);
        return;
      }

      if (recoveryOptionsGiven) {
        console.warn(
          "Warning: the first chunk has a header: '--header', '--channels' and '--sample-rate' are ignored",
        );
      }

      if (outDir === undefined) {
        const output = config.fix(chunks[0], chunks[1], { debug });
        await writeOutput(out as string, output, { debug, label: "fixed chunk" });
        return;
      }

      const fixed = config.fixRecording
        ? config.fixRecording(chunks, { debug })
        : chainFix(chunks, config.fix, { debug });
      await mkdir(outDir, { recursive: true });
      for (const [i, data] of fixed.entries()) {
        if (data === null || data.length === 0) {
          console.warn(`Skipping '${chunkPaths[i]}': it does not give a playable file on its own`);
          continue;
        }
        await writeOutput(outputs[i], data, { debug, label: "fixed chunk" });
      }
    });
};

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
