import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { readFile } from "node:fs/promises";

import {
  createFixer,
  fix,
  recover,
  parse,
  parseFtypBox,
  parseMoofBox,
  parseMoovBox,
  scanBoxes,
} from "../dist/index.js";
import {
  box,
  fragment,
  fragmentsOf,
  ftyp,
  fullBox,
  loadFfmpegFile,
  loadWebKitChunks,
  moov,
  REST_BOX_USER_TYPE,
  splitAt,
  splitRestBox,
  u32,
  u64,
} from "./helpers.ts";

const cli = join(import.meta.dirname, "../dist/cli/index.js");
const dir = mkdtempSync(join(tmpdir(), "mp4-tools-cli-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const run = (...args: string[]) => {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};

let counter = 0;
const write = (data: Uint8Array): string => {
  const path = join(dir, `file-${counter++}.mp4`);
  writeFileSync(path, data);
  return path;
};

const chunks = loadWebKitChunks();
const file = Buffer.concat(chunks);
const { ftyp: fileFtyp, moov: fileMoov } = parse(file);
assert.ok(fileFtyp && fileMoov, "the WebKit fixture has ftyp and moov boxes");
const header = Buffer.concat([fileFtyp, fileMoov]);
const expectedFragments = fragmentsOf(file).fragments;

describe("CLI", () => {
  it("fix writes the fixed chunk", () => {
    const out = join(dir, "fixed.mp4");
    const result = run("fix", write(chunks[0]), write(chunks[1]), "-o", out);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(readFileSync(out).equals(Buffer.concat([header, chunks[1]])));
  });

  it("fix reports errors on stderr with a non-zero exit code", () => {
    const missing = run(
      "fix",
      join(dir, "missing.mp4"),
      write(chunks[1]),
      "-o",
      join(dir, "x.mp4"),
    );
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /^Error: .*missing\.mp4/m);
    assert.doesNotMatch(missing.stderr, /at .*\.js:\d+/);

    const garbage = run("fix", write(Buffer.from("not an mp4 file")), "-o", join(dir, "x.mp4"));
    assert.equal(garbage.status, 1);
    assert.match(garbage.stderr, /^Error: /m);
    assert.doesNotMatch(garbage.stderr, /at .*\.js:\d+/);
  });

  describe("fix without the first chunk", () => {
    // WebKit records AAC at 44.1 kHz, which can not be read from the frames
    const hints = { sampleRate: 44100 };
    const donorPath = join(import.meta.dirname, "fixtures/webkit-donor.mp4");
    const donor = readFileSync(donorPath);
    const lostFirst = chunks.slice(2).map((chunk, i) => {
      const path = join(dir, `lost-first-${i + 2}.mp4`);
      writeFileSync(path, chunk);
      return path;
    });

    it("recovers a chunk alone", () => {
      const out = join(dir, "recovered.mp4");
      const result = run("fix", lostFirst[1], "-o", out, "--sample-rate", "44100");
      assert.equal(result.status, 0, result.stderr);
      assert.ok(readFileSync(out).equals(recover(chunks[3], { hints }).data));
      assert.match(
        result.stdout,
        /^Recovered '.*lost-first-3\.mp4' \([\d.]+ s, \d+ frames.*\): header synthesized from the data, confidence: \w+\n$/,
      );
    });

    it("warns when the sample rate is guessed", () => {
      const out = join(dir, "recovered-48k.mp4");
      const result = run("fix", lostFirst[1], "-o", out);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /^Warning: .*48000/m);
      assert.ok(readFileSync(out).equals(recover(chunks[3]).data));
    });

    it("uses the --header donor", () => {
      const out = join(dir, "recovered-donor.mp4");
      const result = run("fix", lostFirst[1], "-o", out, "--header", donorPath);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(readFileSync(out).equals(recover(chunks[3], { header: donor }).data));
      assert.match(result.stdout, /header copied from the donor/);
    });

    it("uses the recovered previous chunk as header donor with -o", () => {
      const out = join(dir, "recovered-prev.mp4");
      const result = run("fix", lostFirst[0], lostFirst[1], "-o", out, "--sample-rate", "44100");
      assert.equal(result.status, 0, result.stderr);
      const header = recover(chunks[2], { hints }).data;
      assert.ok(readFileSync(out).equals(recover(chunks[3], { header, hints }).data));
    });

    it("recovers all the chunks with --out-dir", () => {
      const outDir = join(dir, "lost-first-fixed");
      const result = run("fix", ...lostFirst, "-d", outDir, "--sample-rate", "44100");
      assert.equal(result.status, 0, result.stderr);
      const header = recover(chunks[2], { hints }).data;
      lostFirst.forEach((path, i) => {
        const expected = i === 0 ? header : recover(chunks[i + 2], { header, hints }).data;
        const name = path.split("/").pop() as string;
        assert.ok(readFileSync(join(outDir, name)).equals(expected), `output ${name}`);
      });
      assert.equal(result.stdout.match(/^Recovered /gm)?.length, lostFirst.length);
    });

    it("rejects invalid hints", () => {
      const result = run("fix", lostFirst[0], "-o", join(dir, "x.mp4"), "--sample-rate", "fast");
      assert.equal(result.status, 1);
      assert.match(result.stderr, /'--sample-rate <hz>' argument 'fast' is invalid/);
    });
  });

  it("merge concatenates consecutive raw chunks", () => {
    const out = join(dir, "merged-raw.mp4");
    const result = run("merge", ...chunks.map(write), "-o", out);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(readFileSync(out).equals(file));
  });

  it("merge supports raw chunks cut anywhere", () => {
    const pieces = splitAt(file, [700, 701, 3000, 5555, 9000]);
    const out = join(dir, "merged-cut.mp4");
    const result = run("merge", ...pieces.map(write), "-o", out);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(readFileSync(out).equals(file));
  });

  it("merge supports fixed chunks (the first raw chunk followed by fix outputs)", () => {
    const pieces = splitAt(file, [1000, 3000, 3200, 7000, 10000]);
    const files = [pieces[0]];
    let prev = pieces[0];
    for (const piece of pieces.slice(1)) {
      prev = fix(prev, piece);
      files.push(prev);
    }
    // Sanity check: some outputs carry an incomplete fragment in a rest box
    assert.ok(files.some((f, i) => i > 0 && splitRestBox(f).rest !== null));

    const out = join(dir, "merged-fixed.mp4");
    const result = run("merge", ...files.map(write), "-o", out);
    assert.equal(result.status, 0, result.stderr);
    const merged = readFileSync(out);
    assert.ok(merged.equals(file));
    assert.deepEqual(fragmentsOf(merged).fragments, expectedFragments);
  });

  it("merge drops a trailing incomplete fragment with a warning", () => {
    const out = join(dir, "merged-truncated.mp4");
    const result = run(
      "merge",
      write(chunks[0]),
      write(file.subarray(chunks[0].length, -10)),
      "-o",
      out,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /Warning: dropping \d+ bytes/);
    assert.ok(readFileSync(out).equals(Buffer.concat(chunks.slice(0, -1))));
  });

  it("merge rejects files from different recordings", () => {
    const { moof, mdat } = fragment(1, Buffer.from("other"));
    const other = Buffer.concat([ftyp(), moov("other"), moof, mdat]);
    const result = run("merge", write(chunks[0]), write(other), "-o", join(dir, "x.mp4"));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Error: .*does not belong to the same recording/m);
  });
});

interface DisplayedBox {
  type: string;
  offset: number;
  size: number;
  headerSize: number;
  userType?: string;
  restBox?: boolean;
  fields?: Record<string, number | string | string[]>;
  children?: DisplayedBox[];
  error?: string;
}

interface DisplayedFile {
  size: number;
  boxes: DisplayedBox[];
  incomplete: {
    offset: number;
    length: number;
    type?: string;
    size?: number;
    headerSize?: number;
  } | null;
  invalid: { offset: number; length: number; error: string } | null;
}

const displayJSON = (path: string): DisplayedFile => {
  const result = run("display", path, "--json");
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as DisplayedFile;
};

const findAll = (boxes: DisplayedBox[], type: string): DisplayedBox[] =>
  boxes.flatMap((b) => [...(b.type === type ? [b] : []), ...findAll(b.children ?? [], type)]);

describe("CLI: general", () => {
  it("shows the help with all the commands", () => {
    const result = run("--help");
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^Usage: mp4-tools \[options\] \[command\]/);
    assert.match(result.stdout, /-V, --version/);
    assert.match(result.stdout, /fix \[options\] <chunks\.\.\.>/);
    assert.match(
      result.stdout,
      /merge \[options\] <first chunk> <second chunk> \[other chunks\.\.\.\]/,
    );
    assert.match(result.stdout, /display \[options\] <file name>/);

    const display = run("display", "--help");
    assert.equal(display.status, 0);
    assert.match(display.stdout, /--json\s+output machine-readable JSON/);
    assert.match(display.stdout, /--debug\s+show debug information/);
  });

  it("shows the version of the package", async () => {
    const pkg = JSON.parse(await readFile(join(import.meta.dirname, "../package.json"), "utf8"));
    for (const flag of ["-V", "--version"]) {
      const result = run(flag);
      assert.equal(result.status, 0);
      assert.equal(result.stdout.trim(), pkg.version);
    }
  });

  it("requires the output path", () => {
    const result = run("fix", write(chunks[0]), write(chunks[1]));
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /One of the '-o, --out <output path>' \(one chunk\) or '-d, --out-dir <directory>' \(all chunks\) options is required/,
    );
  });

  it("fix --out-dir writes the createFixer output of each chunk of the recording", () => {
    const inputs = chunks.map((chunk, i) => {
      const path = join(dir, `recording-${String(i).padStart(2, "0")}.mp4`);
      writeFileSync(path, chunk);
      return path;
    });
    const outDir = join(dir, "recording-fixed");
    const result = run("fix", ...inputs, "--out-dir", outDir);
    assert.equal(result.status, 0, result.stderr);

    const fixer = createFixer();
    const expected = chunks.map((chunk) => fixer.push(chunk));
    const skipped = expected.filter((output) => output.length === 0).length;
    assert.ok(expected.length - skipped >= 2, "most chunks give a playable file");
    assert.equal(result.stderr.match(/does not give a playable file/g)?.length ?? 0, skipped);
    assert.equal(readdirSync(outDir).length, expected.length - skipped);
    expected.forEach((output, i) => {
      if (output.length === 0) return;
      const written = readFileSync(join(outDir, `recording-${String(i).padStart(2, "0")}.mp4`));
      assert.ok(written.equals(output), `output ${i} matches createFixer`);
      // Each output is playable on its own: ftyp + moov + complete fragments, nothing left over
      assert.ok(written.subarray(0, header.length).equals(header));
      assert.equal(splitRestBox(written).rest, null);
    });
  });

  it("fix -o refuses more than two chunks", () => {
    const result = run(
      "fix",
      write(chunks[0]),
      write(chunks[1]),
      write(chunks[2]),
      "-o",
      join(dir, "x.mp4"),
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /To fix more than one chunk, use '-d, --out-dir <directory>'/);
  });

  it("fix --debug logs the arguments and the output path", () => {
    const out = join(dir, "fixed-debug.mp4");
    const result = run("fix", write(chunks[0]), write(chunks[1]), "-o", out, "--debug");
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /^Debug mode enabled\n> Previous chunk path: .*\n> Broken chunk path: /,
    );
    assert.match(
      result.stdout,
      new RegExp(`Writing fixed chunk to file: '${out.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}'`),
    );
    assert.ok(readFileSync(out).equals(Buffer.concat([header, chunks[1]])));
  });

  it("merge reports missing files", () => {
    const out = join(dir, "merged-missing.mp4");
    const result = run("merge", write(chunks[0]), join(dir, "missing.mp4"), "-o", out);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Error: ENOENT: .*missing\.mp4/m);
  });
});

describe("CLI: display", () => {
  it("prints the box tree", () => {
    const result = run("display", write(chunks[0]));
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trimEnd().split("\n");
    assert.match(
      lines[0],
      /^ftyp \[offset 0, size 32, header 8\] majorBrand=iso5 minorVersion=1 compatibleBrands=isom,iso5,hlsf,cmfc$/,
    );
    assert.ok(lines.includes("moov [offset 32, size 620, header 8]"));
    assert.ok(
      lines.includes("  mvhd [offset 40, size 108, header 8] version=0 timescale=600 duration=0"),
    );
    assert.ok(lines.some((line) => /^ {6}mdhd .* timescale=44100 .* language=und$/.test(line)));
    assert.ok(lines.some((line) => /^ {6}hdlr .* handlerType=soun$/.test(line)));
    assert.ok(lines.includes("  mfhd [offset 660, size 16, header 8] sequenceNumber=1"));
    assert.ok(lines.some((line) => /^ {4}trun .* sampleCount=5$/.test(line)));
    assert.equal(lines.at(-1), "mdat [offset 788, size 805, header 8]");
  });

  it("flags the trailing incomplete box and the rest box written by fix", () => {
    const truncated = run("display", write(chunks[0].subarray(0, 1000)));
    assert.equal(truncated.status, 0, truncated.stderr);
    assert.match(
      truncated.stdout,
      /\nmdat \[offset 788, size 805, header 8\] \(incomplete: 212 of 805 bytes available\)\n$/,
    );

    const fixed = fix(file.subarray(0, 900), file.subarray(900, 2000));
    const rest = splitRestBox(fixed).rest;
    assert.ok(rest);
    const result = run("display", write(fixed));
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      new RegExp(
        `\\nuuid \\[offset \\d+, size ${rest.length + 24}, header 24\\] \\(rest box: ${rest.length} incomplete bytes kept by fix\\)\\n$`,
      ),
    );
  });

  it("--json matches the parse results of the library", () => {
    for (const data of [file, loadFfmpegFile(), ...chunks]) {
      const json = displayJSON(write(data));
      const scanned = scanBoxes(data);
      assert.equal(json.size, data.length);
      assert.deepEqual(
        json.boxes.map(({ type, offset, size, headerSize }) => ({
          type,
          offset,
          size,
          headerSize,
        })),
        scanned.boxes.map(({ type, start, size, headerSize }) => ({
          type,
          offset: start,
          size,
          headerSize,
        })),
      );
      assert.equal(json.incomplete, null);
      assert.equal(json.invalid, null);

      for (const b of json.boxes) {
        if (b.type === "ftyp") {
          assert.deepEqual(b.fields, { ...parseFtypBox(data, b.offset) });
        }
        if (b.type === "moov" || b.type === "moof") {
          const parsed = (b.type === "moov" ? parseMoovBox : parseMoofBox)(data, b.offset);
          assert.deepEqual(
            b.children?.map(({ type, size }) => ({ type, size })),
            parsed.subBoxes,
          );
        }
      }
    }

    const json = displayJSON(write(file));
    const sequenceNumbers = findAll(json.boxes, "mfhd").map((b) => b.fields?.sequenceNumber);
    assert.equal(sequenceNumbers.length, fragmentsOf(file).fragments.length);
    assert.deepEqual(
      sequenceNumbers,
      sequenceNumbers.map((_, i) => i + 1),
    );
    assert.ok(findAll(json.boxes, "trun").every((b) => typeof b.fields?.sampleCount === "number"));
    assert.equal(findAll(json.boxes, "tkhd")[0].fields?.trackId, 1);
  });

  it("--json reports the incomplete box like parse() does", () => {
    for (const end of [1000, 790, 655, 20]) {
      const data = chunks[0].subarray(0, end);
      const json = displayJSON(write(data));
      const { rest } = parse(data);
      assert.ok(json.incomplete);
      assert.equal(json.incomplete.length, rest?.length);
      assert.equal(json.incomplete.offset, data.length - (rest?.length ?? 0));
    }
    const json = displayJSON(write(chunks[0].subarray(0, 1000)));
    assert.deepEqual(json.incomplete, {
      offset: 788,
      length: 212,
      type: "mdat",
      size: 805,
      headerSize: 8,
    });
    // Not enough bytes to read the header
    assert.deepEqual(displayJSON(write(chunks[0].subarray(0, 4))).incomplete, {
      offset: 0,
      length: 4,
    });

    const fixed = fix(file.subarray(0, 900), file.subarray(900, 2000));
    const restBoxes = displayJSON(write(fixed)).boxes.filter((b) => b.restBox);
    assert.equal(restBoxes.length, 1);
    assert.equal(restBoxes[0].userType, REST_BOX_USER_TYPE);
    assert.equal(restBoxes[0].size - restBoxes[0].headerSize, splitRestBox(fixed).rest?.length);
  });

  it("--json reports malformed data", () => {
    const data = Buffer.concat([chunks[0], u32(4), Buffer.from("moof")]);
    const json = displayJSON(write(data));
    assert.deepEqual(json.invalid, {
      offset: chunks[0].length,
      length: 8,
      error: `Invalid size 4 for box 'moof' (header is 8 bytes) (at offset ${chunks[0].length})`,
    });
    assert.ok(parse(data).invalid?.equals(data.subarray(chunks[0].length)));

    // A malformed child box
    const broken = box("moof", fullBox("mfhd", 0, 0, u32(7)), u32(3), Buffer.from("traf"));
    const moofJSON = displayJSON(write(broken)).boxes[0];
    assert.equal(moofJSON.children?.length, 1);
    assert.match(moofJSON.error ?? "", /Invalid size 3 for box 'traf'/);
    const textResult = run("display", write(broken));
    assert.match(textResult.stdout, /^ {2}! Invalid size 3 for box 'traf'/m);
  });

  it("--json writes 64-bit values that are not safe integers as strings", () => {
    const big = 2n ** 60n;
    const data = box(
      "moof",
      box("traf", fullBox("tfdt", 1, 0, u64(big)), fullBox("tfdt", 1, 0, u64(5))),
    );
    const tfdts = findAll(displayJSON(write(data)).boxes, "tfdt");
    assert.deepEqual(
      tfdts.map((b) => b.fields),
      [
        { version: 1, baseMediaDecodeTime: big.toString() },
        { version: 1, baseMediaDecodeTime: 5 },
      ],
    );
  });

  it("--debug keeps stdout machine-readable with --json", () => {
    const path = write(chunks[0]);
    const result = run("display", path, "--json", "--debug");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), displayJSON(path));
    assert.match(result.stderr, /^Debug mode enabled\n> File path: /);
  });

  it("reports errors on stderr with a non-zero exit code", () => {
    const missing = run("display", join(dir, "missing.mp4"));
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /^Error: ENOENT: .*missing\.mp4/m);

    for (const args of [[], ["--json"]]) {
      const garbage = run("display", write(Buffer.from([0, 0, 0, 16, 0, 1, 2, 3])), ...args);
      assert.equal(garbage.status, 1);
      assert.equal(garbage.stdout, "");
      assert.equal(
        garbage.stderr.trim(),
        "Error: No MP4 box found: Invalid box type (at offset 0)",
      );
    }

    const empty = run("display", write(Buffer.alloc(0)));
    assert.equal(empty.status, 1);
    assert.equal(empty.stderr.trim(), "Error: No MP4 box found (empty file)");
  });
});
