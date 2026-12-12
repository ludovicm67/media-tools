import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, it, mock } from "node:test";

import {
  addDisplayCommand,
  addFixCommand,
  addMergeCommand,
  createProgram,
  formatError,
  jsonReplacer,
  logDebugInfo,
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
  const logs: Record<"log" | "info" | "error", string[]> = { log: [], info: [], error: [] };
  for (const method of ["log", "info", "error"] as const) {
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
    assert.deepEqual(quiet, { log: [], info: [], error: [] });

    const stdout = await capture(async () => logDebugInfo({ debug: true }, [["Path", "a"]]));
    assert.deepEqual(stdout, { log: ["> Path: a", ""], info: ["Debug mode enabled"], error: [] });

    const stderr = await capture(async () =>
      logDebugInfo({ debug: true }, [["Path", "a"]], "stderr"),
    );
    assert.deepEqual(stderr, {
      log: [],
      info: [],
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
      assert.deepEqual(logs, { log: [], info: [], error: [] });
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
        assert.deepEqual(logs, { log: [], info: [], error: ["Error: Invalid file"] });
      }
    });
  });
});
