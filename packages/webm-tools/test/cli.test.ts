import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { decode, fix, fixDuration, merge, recover, type EBMLEvent } from "../dist/index.js";
import { checkCues, checkOwnDuration, durationOf } from "./helpers/duration.ts";
import { chainFix, completeBlocks, loadFixture, loadRecording } from "./helpers/webm.ts";

const cli = fileURLToPath(new URL("../dist/cli/index.js", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "webm-tools-cli-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const run = (...args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });

const { chunks } = loadRecording("chromium-audio");
const paths = chunks.slice(0, 3).map((chunk, i) => {
  const path = join(dir, `chunk-${i}.webm`);
  writeFileSync(path, chunk);
  return path;
});

describe("CLI", () => {
  test("fix writes the fixed chunk", () => {
    const out = join(dir, "fixed.webm");
    const result = run("fix", paths[0], paths[1], "-o", out);
    assert.equal(result.status, 0, result.stderr);
    const fixed = readFileSync(out);
    assert.ok(decode(fixed).decoded.some(([, tag]) => tag.name === "Tracks"));
    assert.deepEqual(fixed, Buffer.from(fix(chunks[0], chunks[1])), "same as the library");
    // With the Duration of the fixed chunk, and Cues
    checkOwnDuration(fixed);
    checkCues(fixed, true);
  });

  test("merge writes the raw chunks as one file, with its duration and Cues", () => {
    const out = join(dir, "merged.webm");
    const result = run("merge", ...paths, "-o", out);
    assert.equal(result.status, 0, result.stderr);
    const merged = readFileSync(out);
    assert.deepEqual(merged, fixDuration(merge(chunks.slice(0, 3))));
    // Same frames as the concatenation of the raw chunks
    assert.deepEqual(completeBlocks(merged), completeBlocks(Buffer.concat(chunks.slice(0, 3))));
    assert.ok(checkOwnDuration(merged, "merged") !== undefined);
    checkCues(merged, true);
    assert.equal(result.stdout, "", "nothing is decoded nor displayed without --debug");
  });

  /** Number of EBML headers (standalone files) in the data. */
  const ebmlHeaders = (bytes: Uint8Array) =>
    decode(bytes).decoded.filter(([kind, tag]) => kind === "start" && tag.name === "EBML").length;

  for (const name of ["chromium-audio", "chromium-av", "firefox-audio"]) {
    test(`merge of the outputs of fix rebuilds the whole ${name} recording`, () => {
      const recording = loadRecording(name).chunks;
      const outputDir = join(dir, `${name}-fix-outputs`);
      mkdirSync(outputDir);
      const outputs = chainFix(recording);
      const outputPaths = outputs.map((output, i) => {
        const path = join(outputDir, `output-${String(i).padStart(3, "0")}.webm`);
        writeFileSync(path, output);
        return path;
      });

      const out = join(dir, `${name}-merged-outputs.webm`);
      const result = run("merge", ...outputPaths, "-o", out);
      assert.equal(result.status, 0, result.stderr);
      const merged = readFileSync(out);
      assert.deepEqual(merged, fixDuration(merge(outputs)));
      // One file (the outputs were concatenated with their headers before), with every frame of
      // the recording exactly once, in order
      assert.equal(ebmlHeaders(merged), 1);
      assert.deepEqual(
        completeBlocks(merged).map(({ key }) => key),
        completeBlocks(Buffer.concat(recording)).map(({ key }) => key),
      );
      const duration = checkOwnDuration(merged, "merged");
      // The first output is the raw first chunk, without Duration
      const longestOutput = Math.max(...outputs.slice(1).map((output) => durationOf(output) ?? 0));
      assert.ok(
        duration !== undefined && duration > longestOutput,
        "the duration of the whole recording",
      );
      checkCues(merged, true);
    });
  }

  test("merge refuses to mix raw chunks and outputs of fix", () => {
    const fixed = join(dir, "fixed-for-mix.webm");
    writeFileSync(fixed, fix(chunks[0], chunks[1]));
    const result = run("merge", paths[0], fixed, paths[2], "-o", join(dir, "mixed.webm"));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Error: /);
    assert.doesNotMatch(result.stderr, /\n\s+at /, "no stack trace");
  });

  test("display prints the elements", () => {
    const result = run("display", paths[0]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /start: Segment/);
    assert.match(result.stdout, /tag: MuxingApp/);
  });

  test("errors are reported on stderr with a non-zero exit code", () => {
    const missing = run("display", join(dir, "missing.webm"));
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /^Error: ENOENT/);

    const garbagePath = join(dir, "garbage.webm");
    writeFileSync(garbagePath, "not a webm file");
    const garbage = run("fix", garbagePath, "-o", join(dir, "out.webm"));
    assert.equal(garbage.status, 1);
    assert.match(garbage.stderr, /^Error: Nothing to recover/);
  });

  describe("fix without the first chunk", () => {
    const recording = loadRecording("chromium-audio").chunks;
    const lostFirst = recording.slice(3, 8).map((chunk, i) => {
      const path = join(dir, `lost-first-${i + 3}.webm`);
      writeFileSync(path, chunk);
      return path;
    });

    test("recovers a chunk alone", () => {
      const out = join(dir, "recovered.webm");
      const result = run("fix", lostFirst[2], "-o", out);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(readFileSync(out), recover(recording[5]).data);
      checkOwnDuration(readFileSync(out));
      assert.match(
        result.stdout,
        /^Recovered '.*lost-first-5\.webm' \([\d.]+ s, \d+ frames.*\): header synthesized from the data, confidence: high\n$/,
      );
    });

    test("uses the --header donor", () => {
      const donorPath = fileURLToPath(
        new URL("fixtures/chromium-audio-donor.webm", import.meta.url),
      );
      const out = join(dir, "recovered-donor.webm");
      const result = run("fix", lostFirst[2], "-o", out, "--header", donorPath);
      assert.equal(result.status, 0, result.stderr);
      const header = readFileSync(donorPath);
      assert.deepEqual(readFileSync(out), recover(recording[5], { header }).data);
      checkOwnDuration(readFileSync(out));
      assert.match(result.stdout, /header copied from the donor/);
    });

    test("uses the recovered previous chunk as header donor with -o", () => {
      const out = join(dir, "recovered-prev.webm");
      const result = run("fix", lostFirst[1], lostFirst[2], "-o", out);
      assert.equal(result.status, 0, result.stderr);
      const header = recover(recording[4]).data;
      assert.deepEqual(readFileSync(out), recover(recording[5], { header }).data);
      // The Duration of the donor (the recovered previous chunk) is not copied
      checkOwnDuration(readFileSync(out));
      checkCues(readFileSync(out), true);
    });

    test("recovers all the chunks with --out-dir", () => {
      const outDir = join(dir, "lost-first-fixed");
      const result = run("fix", ...lostFirst, "-d", outDir);
      assert.equal(result.status, 0, result.stderr);
      const header = recover(recording[3]).data;
      lostFirst.forEach((path, i) => {
        const expected = i === 0 ? header : recover(recording[i + 3], { header }).data;
        const name = path.split("/").pop() as string;
        assert.deepEqual(readFileSync(join(outDir, name)), expected, `output ${name}`);
        checkOwnDuration(expected, name);
        checkCues(expected, true);
      });
      assert.equal(result.stdout.match(/^Recovered /gm)?.length, lostFirst.length);
    });

    test("rejects invalid hints", () => {
      const result = run("fix", lostFirst[0], "-o", join(dir, "x.webm"), "--channels", "two");
      assert.equal(result.status, 1);
      assert.match(result.stderr, /'--channels <count>' argument 'two' is invalid/);
    });
  });
});

interface DisplayedElement {
  name: string;
  id: string;
  type: string | null;
  start: number;
  end: number;
  dataStart?: number;
  dataSize?: number;
  unknownSize?: boolean;
  incomplete?: boolean;
  value?: number | string | null;
  track?: number | null;
  keyframe?: boolean;
  children?: DisplayedElement[];
}

interface DisplayedFile {
  size: number;
  truncated: boolean;
  elements: DisplayedElement[];
}

/** Rebuild the decoding events from the element tree. */
const toEvents = (elements: DisplayedElement[]): [string, DisplayedElement][] =>
  elements.flatMap((element): [string, DisplayedElement][] =>
    element.children
      ? [["start", element], ...toEvents(element.children), ["end", element]]
      : [["tag", element]],
  );

const summarize = ([kind, tag]: EBMLEvent) => {
  const value =
    typeof tag.value === "bigint"
      ? tag.value.toString()
      : tag.value instanceof Date
        ? tag.value.toISOString()
        : tag.value;
  return {
    kind,
    name: tag.name,
    id: tag.tagStr,
    start: tag.start,
    end: tag.end,
    ...(value === undefined ? {} : { value }),
    ...(tag.track === undefined ? {} : { track: tag.track }),
  };
};

const displayJSON = (path: string): DisplayedFile => {
  const result = run("display", path, "--json");
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as DisplayedFile;
};

describe("CLI: general", () => {
  test("shows the help with all the commands", () => {
    const result = run("--help");
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^Usage: webm-tools \[options\] \[command\]/);
    assert.match(result.stdout, /-V, --version/);
    assert.match(result.stdout, /fix \[options\] <chunks\.\.\.>/);
    assert.match(
      result.stdout,
      /merge \[options\] <first chunk> <second chunk> \[other chunks\.\.\.\]/,
    );
    assert.match(result.stdout, /display \[options\] <file name>/);
    const display = run("display", "--help");
    assert.match(display.stdout, /--json\s+output machine-readable JSON/);
  });

  test("shows the version of the package", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    for (const flag of ["-V", "--version"]) {
      const result = run(flag);
      assert.equal(result.status, 0);
      assert.equal(result.stdout.trim(), pkg.version);
    }
  });

  test("requires the output path", () => {
    const result = run("fix", paths[0], paths[1]);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /One of the '-o, --out <output path>' \(one chunk\) or '-d, --out-dir <directory>' \(all chunks\) options is required/,
    );
  });

  for (const name of ["chromium-audio", "chromium-av", "firefox-audio"]) {
    test(`fix --out-dir chains fix over the whole ${name} recording`, () => {
      const recording = loadRecording(name).chunks;
      const inputDir = join(dir, `${name}-chunks`);
      const outDir = join(dir, `${name}-fixed`);
      mkdirSync(inputDir);
      const inputs = recording.map((chunk, i) => {
        const path = join(inputDir, `chunk-${String(i).padStart(3, "0")}.webm`);
        writeFileSync(path, chunk);
        return path;
      });
      const result = run("fix", ...inputs, "-d", outDir);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      const expected = chainFix(recording);
      assert.equal(readdirSync(outDir).length, recording.length);
      expected.forEach((output, i) => {
        const written = readFileSync(join(outDir, `chunk-${String(i).padStart(3, "0")}.webm`));
        assert.deepEqual(written, Buffer.from(output), `output ${i} matches the library chain`);
        if (i > 0) {
          checkOwnDuration(written, `output ${i}`);
          checkCues(written, true);
        }
      });
    });
  }

  test("fix --out-dir refuses to overwrite the input chunks", () => {
    const result = run("fix", ...paths, "-d", dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /would be overwritten, choose another directory/);
    assert.deepEqual(readFileSync(paths[0]), Buffer.from(chunks[0]));
  });

  test("merge --debug displays the decoded chunks", () => {
    const out = join(dir, "merged-debug.webm");
    const result = run("merge", ...paths, "-o", out, "--debug");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Debug mode enabled\n> First chunk path: /);
    assert.match(result.stdout, /Decoded merged chunk/);
    assert.ok(result.stdout.includes(`Writing merged file to file: '${out}'`));
    assert.deepEqual(readFileSync(out), fixDuration(merge(chunks.slice(0, 3))));
  });

  test("merge reports missing files", () => {
    const result = run("merge", paths[0], join(dir, "missing.webm"), "-o", join(dir, "x.webm"));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Error: ENOENT: .*missing\.webm/);
  });
});

describe("CLI: display", () => {
  test("prints one line per element, indented", () => {
    const result = run("display", paths[0]);
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trimEnd().split("\n");
    assert.equal(lines[0], "start: EBML");
    assert.equal(lines[1], "  tag: EBMLVersion");
    assert.ok(lines.includes("end: EBML"));
    assert.ok(
      lines.some((line) => /^ {4}tag: SimpleBlock - track number 1, timestamp /.test(line)),
    );
    assert.equal(lines.length, decode(chunks[0]).decoded.length, "one line per decoding event");
  });

  test("--json matches the decode results of the library", () => {
    for (const name of [
      "chromium-audio.webm",
      "chromium-av.webm",
      "firefox-audio.webm",
      "ffmpeg-multicluster.webm",
    ]) {
      const data = loadFixture(name);
      const path = join(dir, name);
      writeFileSync(path, data);
      const json = displayJSON(path);
      const decoded = decode(data);
      assert.equal(json.size, data.length);
      assert.equal(json.truncated, decoded.truncated);
      assert.deepEqual(
        toEvents(json.elements).map(([kind, element]) => ({
          kind,
          name: element.name,
          id: element.id,
          start: element.start,
          end: element.end,
          ...(element.value === undefined ? {} : { value: element.value }),
          ...(element.track === undefined ? {} : { track: element.track }),
        })),
        decoded.decoded.map(summarize),
      );
    }
  });

  test("--json flags truncated data and incomplete elements", () => {
    const json = displayJSON(paths[1]);
    const decoded = decode(chunks[1]);
    assert.equal(json.truncated, decoded.truncated);

    const truncatedPath = join(dir, "truncated.webm");
    writeFileSync(truncatedPath, chunks[0].subarray(0, chunks[0].length - 5));
    const truncated = displayJSON(truncatedPath);
    assert.equal(truncated.truncated, true);
    const segment = truncated.elements.find((element) => element.name === "Segment");
    assert.ok(segment);
    assert.equal(segment.unknownSize, true);
    assert.equal(segment.incomplete, true);
  });

  test("--debug keeps stdout machine-readable with --json", () => {
    const result = run("display", paths[0], "--json", "--debug");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), displayJSON(paths[0]));
    assert.equal(result.stderr, `Debug mode enabled\n> File path: ${paths[0]}\n\n`);
  });

  test("reports malformed data on stderr with a non-zero exit code", () => {
    const garbage = join(dir, "garbage.webm");
    writeFileSync(garbage, Buffer.from([0, 0, 0, 0, 1, 2, 3]));
    for (const args of [[], ["--json"]]) {
      const result = run("display", garbage, ...args);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /^Error: Invalid element ID/);
    }
  });
});
