import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, it, mock } from "node:test";

import {
  addDisplayCommand,
  addFixCommand,
  addMergeCommand,
  chainFix,
  createProgram,
  formatError,
  jsonReplacer,
  logDebugInfo,
  outputPaths,
  readInputs,
  readPackageVersion,
  runProgram,
  writeOutput,
  type CommandOptions,
} from "../dist/cli.js";

const packageJson = new URL("../package.json", import.meta.url);
const { version } = JSON.parse(await readFile(packageJson, "utf8")) as { version: string };

/** Capture what is logged by `console` while running `fn`. */
const capture = async (fn: () => Promise<void>) => {
  const logs: Record<"log" | "info" | "warn" | "error", string[]> = {
    log: [],
    info: [],
    warn: [],
    error: [],
  };
  for (const method of ["log", "info", "warn", "error"] as const) {
    mock.method(console, method, (...args: unknown[]) => {
      logs[method].push(args.map(String).join(" "));
    });
  }
  try {
    await fn();
  } finally {
    mock.restoreAll();
  }
  return logs;
};

const argv = (...args: string[]) => ["node", "cli", ...args];

describe("cli helper", () => {
  let dir = "";
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "media-tools-utils-cli-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  afterEach(() => {
    process.exitCode = undefined;
  });

  describe("readPackageVersion", () => {
    it("reads the version of a package.json file", () => {
      assert.equal(readPackageVersion(packageJson), version);
      assert.equal(readPackageVersion(packageJson.pathname), version);
    });

    it("returns undefined if the file cannot be read", () => {
      assert.equal(readPackageVersion(new URL("./missing.json", import.meta.url)), undefined);
    });
  });

  describe("createProgram", () => {
    it("sets the name, the description and the version", () => {
      const program = createProgram({ name: "x-tools", description: "Some tools", version });
      assert.equal(program.name(), "x-tools");
      assert.equal(program.description(), "Some tools");
      assert.equal(program.version(), version);
      assert.match(program.helpInformation(), /-V, --version/);
    });

    it("has no --version option without a version", () => {
      const program = createProgram({ name: "x-tools", description: "Some tools" });
      assert.equal(program.version(), undefined);
      assert.doesNotMatch(program.helpInformation(), /--version/);
    });
  });

  describe("runProgram", () => {
    it("prints errors on stderr, without stack trace, and sets the exit code to 1", async () => {
      const program = createProgram({ name: "x", description: "x" });
      program.command("boom").action(() => {
        throw new Error("Something went wrong");
      });
      const logs = await capture(() => runProgram(program, argv("boom")));
      assert.deepEqual(logs.error, ["Error: Something went wrong"]);
      assert.equal(process.exitCode, 1);
    });

    it("leaves the exit code unset on success", async () => {
      const program = createProgram({ name: "x", description: "x" });
      let called = false;
      program.command("ok").action(() => {
        called = true;
      });
      await runProgram(program, argv("ok"));
      assert.equal(called, true);
      assert.equal(process.exitCode, undefined);
    });
  });

  it("formatError formats errors and other values", () => {
    assert.equal(formatError(new Error("nope")), "Error: nope");
    assert.equal(formatError("nope"), "Error: nope");
  });

  it("readInputs and writeOutput read and write files", async () => {
    const a = join(dir, "a.bin");
    const b = join(dir, "b.bin");
    await writeOutput(a, new Uint8Array([1, 2]));
    const logs = await capture(() => writeOutput(b, new Uint8Array([3]), { debug: true }));
    assert.deepEqual(logs.info, [`\nWriting output to file: '${b}'`]);
    const inputs = await readInputs([a, b]);
    assert.deepEqual(
      inputs.map((input) => [...input]),
      [[1, 2], [3]],
    );
    await assert.rejects(readInputs([join(dir, "missing.bin")]), { code: "ENOENT" });
  });

  it("logDebugInfo only logs in debug mode", async () => {
    const quiet = await capture(async () => logDebugInfo({}, [["Path", "a"]]));
    assert.deepEqual(quiet, { log: [], info: [], warn: [], error: [] });

    const stdout = await capture(async () => logDebugInfo({ debug: true }, [["Path", "a"]]));
    assert.deepEqual(stdout, {
      log: ["> Path: a", ""],
      info: ["Debug mode enabled"],
      warn: [],
      error: [],
    });

    const stderr = await capture(async () =>
      logDebugInfo({ debug: true }, [["Path", "a"]], "stderr"),
    );
    assert.deepEqual(stderr, {
      log: [],
      info: [],
      warn: [],
      error: ["Debug mode enabled", "> Path: a", ""],
    });
  });

  it("jsonReplacer writes bigints as strings and drops binary data", () => {
    assert.equal(
      JSON.stringify({ a: 1n << 64n, b: new Uint8Array(2), c: "c" }, jsonReplacer),
      '{"a":"18446744073709551616","c":"c"}',
    );
  });

  describe("addFixCommand", () => {
    const setup = () => {
      const program = createProgram({ name: "x", description: "x" });
      const calls: { prev: number[]; broken: number[]; options: CommandOptions }[] = [];
      addFixCommand(program, {
        description: "Fix a chunk",
        previousChunk: "previous",
        brokenChunk: "broken",
        out: "output",
        fix: (prev, broken, options) => {
          calls.push({ prev: [...prev], broken: [...broken], options });
          return Buffer.concat([prev, broken]);
        },
      });
      return { program, calls };
    };

    it("reads the inputs, fixes and writes the output", async () => {
      const { program, calls } = setup();
      const prev = join(dir, "prev.bin");
      const broken = join(dir, "broken.bin");
      const out = join(dir, "fixed.bin");
      await writeFile(prev, Buffer.from([1]));
      await writeFile(broken, Buffer.from([2, 3]));

      const logs = await capture(() => runProgram(program, argv("fix", prev, broken, "-o", out)));
      assert.equal(process.exitCode, undefined, logs.error.join("\n"));
      assert.deepEqual(calls, [{ prev: [1], broken: [2, 3], options: { debug: undefined } }]);
      assert.deepEqual([...(await readFile(out))], [1, 2, 3]);
      assert.deepEqual(logs, { log: [], info: [], warn: [], error: [] });
    });

    it("logs the arguments with --debug", async () => {
      const { program, calls } = setup();
      const prev = join(dir, "prev.bin");
      const out = join(dir, "fixed-debug.bin");
      await writeFile(prev, Buffer.from([1]));
      const logs = await capture(() =>
        runProgram(program, argv("fix", prev, prev, "--out", out, "--debug")),
      );
      assert.equal(calls[0].options.debug, true);
      assert.deepEqual(logs.info, [
        "Debug mode enabled",
        `\nWriting fixed chunk to file: '${out}'`,
      ]);
      assert.deepEqual(logs.log, [
        `> Previous chunk path: ${prev}`,
        `> Broken chunk path: ${prev}`,
        `> Output path: ${out}`,
        "",
      ]);
    });

    it("reports missing files", async () => {
      const { program, calls } = setup();
      const missing = join(dir, "missing.bin");
      const logs = await capture(() =>
        runProgram(program, argv("fix", missing, missing, "-o", join(dir, "never.bin"))),
      );
      assert.equal(process.exitCode, 1);
      assert.equal(calls.length, 0);
      assert.match(logs.error[0], /^Error: ENOENT: .*missing\.bin/);
    });

    /** Write the given chunks in a new directory, and return their paths. */
    const writeChunks = async (name: string, chunks: number[][]): Promise<string[]> => {
      const chunksDir = join(dir, name);
      await mkdir(chunksDir, { recursive: true });
      return Promise.all(
        chunks.map(async (bytes, i) => {
          const path = join(chunksDir, `chunk-${i}.bin`);
          await writeFile(path, Buffer.from(bytes));
          return path;
        }),
      );
    };

    it("requires one of --out and --out-dir", async () => {
      const [prev, broken] = await writeChunks("no-output", [[1], [2]]);
      for (const extra of [[], ["-o", join(dir, "a.bin"), "-d", join(dir, "a")]]) {
        const { program, calls } = setup();
        const logs = await capture(() => runProgram(program, argv("fix", prev, broken, ...extra)));
        assert.equal(process.exitCode, 1);
        process.exitCode = undefined;
        assert.equal(calls.length, 0);
        assert.match(logs.error[0], /One of the '-o, --out <output path>' .* options is required/);
      }
    });

    it("requires --out-dir to fix more than one chunk", async () => {
      const { program, calls } = setup();
      const paths = await writeChunks("three-with-out", [[1], [2], [3]]);
      const logs = await capture(() =>
        runProgram(program, argv("fix", ...paths, "-o", join(dir, "never.bin"))),
      );
      assert.equal(process.exitCode, 1);
      assert.equal(calls.length, 0);
      assert.match(logs.error[0], /use '-d, --out-dir <directory>'/);
    });

    it("--out-dir chains fix over all the chunks and writes one file per chunk", async () => {
      const { program, calls } = setup();
      const paths = await writeChunks("recording", [[1], [2], [3, 4]]);
      const outDir = join(dir, "recording-fixed", "nested");
      const logs = await capture(() => runProgram(program, argv("fix", ...paths, "-d", outDir)));
      assert.equal(process.exitCode, undefined, logs.error.join("\n"));
      // The first chunk is kept as is, then each output is fix(previous output, next chunk)
      assert.deepEqual(
        calls.map(({ prev, broken }) => ({ prev, broken })),
        [
          { prev: [1], broken: [2] },
          { prev: [1, 2], broken: [3, 4] },
        ],
      );
      assert.deepEqual((await readdir(outDir)).sort(), [
        "chunk-0.bin",
        "chunk-1.bin",
        "chunk-2.bin",
      ]);
      assert.deepEqual([...(await readFile(join(outDir, "chunk-0.bin")))], [1]);
      assert.deepEqual([...(await readFile(join(outDir, "chunk-1.bin")))], [1, 2]);
      assert.deepEqual([...(await readFile(join(outDir, "chunk-2.bin")))], [1, 2, 3, 4]);
      assert.deepEqual(logs, { log: [], info: [], warn: [], error: [] });
    });

    it("--out-dir uses fixRecording when provided and skips chunks without output", async () => {
      const program = createProgram({ name: "x", description: "x" });
      let received: number[][] = [];
      addFixCommand(program, {
        description: "Fix a chunk",
        previousChunk: "previous",
        brokenChunk: "broken",
        out: "output",
        fix: () => {
          throw new Error("fix should not be called");
        },
        fixRecording: (chunks) => {
          received = chunks.map((chunk) => [...chunk]);
          return [null, Buffer.from([9]), new Uint8Array()];
        },
      });
      const paths = await writeChunks("custom", [[1], [2], [3]]);
      const outDir = join(dir, "custom-fixed");
      const logs = await capture(() => runProgram(program, argv("fix", ...paths, "-d", outDir)));
      assert.equal(process.exitCode, undefined, logs.error.join("\n"));
      assert.deepEqual(received, [[1], [2], [3]]);
      assert.deepEqual(await readdir(outDir), ["chunk-1.bin"]);
      assert.deepEqual([...(await readFile(join(outDir, "chunk-1.bin")))], [9]);
      assert.equal(logs.warn.length, 2);
      assert.match(logs.warn[0], /Skipping '.*chunk-0\.bin': it does not give a playable file/);
    });

    it("--out-dir refuses to overwrite the input chunks, before fixing anything", async () => {
      const { program, calls } = setup();
      const paths = await writeChunks("in-place", [[1], [2]]);
      const logs = await capture(() =>
        runProgram(program, argv("fix", ...paths, "-d", join(dir, "in-place"))),
      );
      assert.equal(process.exitCode, 1);
      assert.equal(calls.length, 0);
      assert.match(logs.error[0], /would be overwritten, choose another directory/);
      assert.deepEqual([...(await readFile(paths[0]))], [1]);
    });
  });

  describe("chainFix and outputPaths", () => {
    it("chainFix keeps the first chunk and chains the next ones", () => {
      const outputs = chainFix(
        [Buffer.from([1]), Buffer.from([2]), Buffer.from([3])],
        (prev, broken) => new Uint8Array([...prev, ...broken]),
      );
      assert.deepEqual(
        outputs.map((output) => [...output]),
        [[1], [1, 2], [1, 2, 3]],
      );
      assert.deepEqual(
        chainFix([], () => new Uint8Array()),
        [],
      );
    });

    it("outputPaths keeps the file names and rejects collisions", () => {
      assert.deepEqual(outputPaths(["a/x.webm", "b/y.webm"], "out"), [
        join("out", "x.webm"),
        join("out", "y.webm"),
      ]);
      assert.throws(() => outputPaths(["a/x.webm", "b/x.webm"], "out"), /same file name/);
      assert.throws(() => outputPaths(["a/x.webm"], "a"), /would be overwritten/);
    });
  });

  it("addMergeCommand passes all the paths in order and writes the output", async () => {
    const program = createProgram({ name: "x", description: "x" });
    let received: string[] = [];
    addMergeCommand(program, {
      description: "Merge chunks",
      out: "output",
      merge: async (paths) => {
        received = paths;
        return Buffer.concat(await readInputs(paths));
      },
    });
    const paths = await Promise.all(
      [10, 20, 30, 40].map(async (value) => {
        const path = join(dir, `chunk-${value}.bin`);
        await writeFile(path, Buffer.from([value]));
        return path;
      }),
    );
    const out = join(dir, "merged.bin");
    await runProgram(program, argv("merge", ...paths, "-o", out));
    assert.equal(process.exitCode, undefined);
    assert.deepEqual(received, paths);
    assert.deepEqual([...(await readFile(out))], [10, 20, 30, 40]);
    assert.match(program.commands[0].helpInformation(), /\[other chunks\.\.\.\]/);
  });

  describe("addDisplayCommand", () => {
    const setup = () => {
      const program = createProgram({ name: "x", description: "x" });
      addDisplayCommand(program, {
        description: "Display a file",
        file: "file",
        print: (data) => console.log(`${data.length} bytes`),
        toJSON: (data) => ({ size: data.length, big: 1n << 63n, data }),
      });
      return program;
    };

    it("prints a human-readable output", async () => {
      const file = join(dir, "display.bin");
      await writeFile(file, Buffer.from([1, 2, 3]));
      const logs = await capture(() => runProgram(setup(), argv("display", file)));
      assert.deepEqual(logs.log, ["3 bytes"]);
    });

    it("prints JSON with --json, and debug information on stderr", async () => {
      const file = join(dir, "display.bin");
      await writeFile(file, Buffer.from([1, 2, 3]));
      const logs = await capture(() =>
        runProgram(setup(), argv("display", file, "--json", "--debug")),
      );
      assert.equal(logs.log.length, 1);
      assert.deepEqual(JSON.parse(logs.log[0]), { size: 3, big: "9223372036854775808" });
      assert.deepEqual(logs.error, ["Debug mode enabled", `> File path: ${file}`, ""]);
    });

    it("reports errors of the display functions", async () => {
      const program = createProgram({ name: "x", description: "x" });
      addDisplayCommand(program, {
        description: "Display a file",
        file: "file",
        print: () => {
          throw new Error("Invalid file");
        },
        toJSON: () => {
          throw new Error("Invalid file");
        },
      });
      const file = join(dir, "display.bin");
      await writeFile(file, Buffer.from([1]));
      for (const args of [
        ["display", file],
        ["display", file, "--json"],
      ]) {
        process.exitCode = undefined;
        const logs = await capture(() => runProgram(program, argv(...args)));
        assert.equal(process.exitCode, 1);
        assert.deepEqual(logs, { log: [], info: [], warn: [], error: ["Error: Invalid file"] });
      }
    });
  });
});
