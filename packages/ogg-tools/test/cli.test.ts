import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fix, parse, recover } from "../dist/index.js";
import {
  buildPage,
  FLAG_BOS,
  FLAG_CONTINUED,
  FLAG_EOS,
  firefoxChunks,
  fixturesDir,
  loadFixture,
} from "./helpers/ogg.ts";

const cli = fileURLToPath(new URL("../dist/cli/index.js", import.meta.url));
const run = async (...args: string[]) => {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, ...args]);
    return { code: 0, stdout, stderr };
  } catch (error) {
    const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string };
    return { code, stdout, stderr };
  }
};
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

describe("cli", { timeout: 30_000 }, () => {
  let dir = "";
  const chunk = (index: number) => join(fixturesDir, `firefox-chunk-0${index}.ogg`);

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "ogg-tools-cli-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("shows the help", async () => {
    const { code, stdout } = await run("--help");
    assert.equal(code, 0);
    assert.match(stdout, /fix \[options\] <chunks\.\.\.>/);
    assert.match(stdout, /merge \[options\]/);
  });

  it("fixes a chunk", async () => {
    const out = join(dir, "fixed.ogg");
    const { code, stderr } = await run("fix", chunk(0), chunk(1), "-o", out);
    assert.equal(code, 0, stderr);
    const [first, second] = firefoxChunks();
    assert.ok((await readFile(out)).equals(fix(first, second)));
  });

  it("merges consecutive chunks", async () => {
    const out = join(dir, "merged.ogg");
    const { code, stderr } = await run("merge", chunk(0), chunk(1), chunk(2), "-o", out);
    assert.equal(code, 0, stderr);
    assert.ok((await readFile(out)).equals(Buffer.concat(firefoxChunks().slice(0, 3))));
  });

  it("refuses to merge separate recordings", async () => {
    const out = join(dir, "separate.ogg");
    const { code, stderr } = await run(
      "merge",
      chunk(0),
      join(fixturesDir, "ffmpeg-sine.ogg"),
      "-o",
      out,
    );
    assert.equal(code, 1);
    assert.equal(
      stderr.trim(),
      "Error: Chunk 2 starts another logical stream: merging separate recordings is not supported",
    );
    assert.equal(await exists(out), false);
  });

  it("reports errors on stderr with a non-zero exit code", async () => {
    const out = join(dir, "error.ogg");
    const missing = join(dir, "missing.ogg");
    const notFound = await run("fix", missing, chunk(1), "-o", out);
    assert.equal(notFound.code, 1);
    assert.match(notFound.stderr, /^Error: ENOENT/);
    assert.doesNotMatch(notFound.stderr, /\n\s+at /, "no stack trace");

    const garbage = join(dir, "garbage.ogg");
    await writeFile(garbage, "not an ogg file");
    const invalid = await run("fix", garbage, "-o", out);
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, /^Error: /);
    assert.equal(await exists(out), false);
  });

  describe("fix without the first chunk", () => {
    const recording = firefoxChunks();

    it("recovers a chunk alone", async () => {
      const out = join(dir, "recovered.ogg");
      const { code, stdout, stderr } = await run("fix", chunk(2), "-o", out);
      assert.equal(code, 0, stderr);
      assert.ok((await readFile(out)).equals(recover(recording[2]).data));
      assert.match(
        stdout,
        /^Recovered '.*firefox-chunk-02\.ogg' \([\d.]+ s, \d+ frames.*\): header synthesized from the data, confidence: \w+\n$/,
      );
    });

    it("uses the --header donor", async () => {
      const donorPath = join(fixturesDir, "firefox-donor.ogg");
      const out = join(dir, "recovered-donor.ogg");
      const { code, stdout, stderr } = await run("fix", chunk(2), "-o", out, "--header", donorPath);
      assert.equal(code, 0, stderr);
      const header = await readFile(donorPath);
      assert.ok((await readFile(out)).equals(recover(recording[2], { header }).data));
      assert.match(stdout, /header copied from the donor/);
    });

    it("uses the recovered previous chunk as header donor with -o", async () => {
      const out = join(dir, "recovered-prev.ogg");
      const { code, stderr } = await run("fix", chunk(1), chunk(2), "-o", out);
      assert.equal(code, 0, stderr);
      const header = recover(recording[1]).data;
      assert.ok((await readFile(out)).equals(recover(recording[2], { header }).data));
    });

    it("recovers all the chunks with --out-dir", async () => {
      const outDir = join(dir, "lost-first-fixed");
      const indexes = [1, 2, 3, 4];
      const { code, stdout, stderr } = await run("fix", ...indexes.map(chunk), "-d", outDir);
      assert.equal(code, 0, stderr);
      const header = recover(recording[1]).data;
      for (const i of indexes) {
        const expected = i === 1 ? header : recover(recording[i], { header }).data;
        const written = await readFile(join(outDir, `firefox-chunk-0${i}.ogg`));
        assert.ok(written.equals(expected), `output ${i}`);
        assert.equal(parse(written).pages[0].sequenceNumber, 0);
      }
      assert.equal(stdout.match(/^Recovered /gm)?.length, indexes.length);
    });

    it("passes the hints", async () => {
      const out = join(dir, "recovered-mono.ogg");
      const { code, stderr } = await run("fix", chunk(2), "-o", out, "--channels", "1");
      assert.equal(code, 0, stderr);
      const expected = recover(recording[2], { hints: { channels: 1 } }).data;
      assert.ok((await readFile(out)).equals(expected));
    });

    it("rejects invalid hints", async () => {
      const { code, stderr } = await run(
        "fix",
        chunk(2),
        "-o",
        join(dir, "x.ogg"),
        "--channels",
        "0",
      );
      assert.equal(code, 1);
      assert.match(stderr, /'--channels <count>' argument '0' is invalid/);
    });
  });
});

interface DisplayedPage {
  offset: number;
  size: number;
  serialNumber: number;
  sequenceNumber: number;
  granulePosition: string;
  headerType: number;
  continued: boolean;
  bos: boolean;
  eos: boolean;
  type: string;
  isMetadata: boolean;
  segments: number;
  packets: number;
  continuesOnNextPage: boolean;
  checksum: number;
  crcOk: boolean;
}

interface DisplayedFile {
  size: number;
  pages: DisplayedPage[];
  skipped: { offset: number; length: number; reason: string }[];
  incomplete: { offset: number; length: number } | null;
}

describe("cli: general", { timeout: 30_000 }, () => {
  let dir = "";
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "ogg-tools-cli-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("lists the display command and the version option in the help", async () => {
    const { code, stdout } = await run("--help");
    assert.equal(code, 0);
    assert.match(stdout, /^Usage: ogg-tools \[options\] \[command\]/);
    assert.match(stdout, /-V, --version/);
    assert.match(stdout, /display \[options\] <file name>\s+Display the pages of a OGG file/);
    const display = await run("display", "--help");
    assert.equal(display.code, 0);
    assert.match(display.stdout, /--json\s+output machine-readable JSON/);
  });

  it("shows the version of the package", async () => {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    for (const flag of ["-V", "--version"]) {
      const { code, stdout } = await run(flag);
      assert.equal(code, 0);
      assert.equal(stdout.trim(), pkg.version);
    }
  });

  it("requires the output path", async () => {
    const chunk = join(fixturesDir, "firefox-chunk-00.ogg");
    const { code, stderr } = await run("merge", chunk, chunk);
    assert.equal(code, 1);
    assert.match(stderr, /required option '-o, --out <output path>' not specified/);
  });

  it("merge reports missing files", async () => {
    const out = join(dir, "merged.ogg");
    const missing = join(dir, "missing.ogg");
    const { code, stderr } = await run(
      "merge",
      join(fixturesDir, "firefox-chunk-00.ogg"),
      missing,
      "-o",
      out,
    );
    assert.equal(code, 1);
    assert.match(stderr, /^Error: ENOENT: .*missing\.ogg/);
    assert.equal(await exists(out), false);
  });

  it("fix --debug logs the arguments and the output path", async () => {
    const out = join(dir, "fixed-debug.ogg");
    const prev = join(fixturesDir, "firefox-chunk-00.ogg");
    const broken = join(fixturesDir, "firefox-chunk-01.ogg");
    const { code, stdout, stderr } = await run("fix", prev, broken, "-o", out, "--debug");
    assert.equal(code, 0, stderr);
    assert.ok(
      stdout.startsWith(
        `Debug mode enabled\n> Previous chunk path: ${prev}\n> Broken chunk path: ${broken}\n> Output path: ${out}\n`,
      ),
    );
    assert.ok(stdout.includes(`Writing fixed chunk to file: '${out}'`));
    const [first, second] = firefoxChunks();
    assert.ok((await readFile(out)).equals(fix(first, second)));
  });

  it("fix --out-dir chains fix over all the Firefox chunks", async () => {
    const recording = firefoxChunks();
    const names = recording.map((_, i) => `firefox-chunk-0${i}.ogg`);
    const outDir = join(dir, "firefox-fixed");
    const inputs = names.map((name) => join(fixturesDir, name));
    const { code, stderr } = await run("fix", ...inputs, "--out-dir", outDir);
    assert.equal(code, 0, stderr);
    assert.equal(stderr, "");
    assert.deepEqual((await readdir(outDir)).sort(), names);
    let prev = recording[0];
    assert.ok((await readFile(join(outDir, names[0]))).equals(prev));
    for (let i = 1; i < recording.length; i++) {
      prev = fix(prev, recording[i]);
      const written = await readFile(join(outDir, names[i]));
      assert.ok(written.equals(prev), `output ${i} matches the library chain`);
      // Each output is a complete stream: it starts with the headers, pages numbered from 0
      assert.equal(parse(written).pages[0].sequenceNumber, 0);
    }
  });

  it("fix with neither -o nor --out-dir fails", async () => {
    const { code, stderr } = await run(
      "fix",
      join(fixturesDir, "firefox-chunk-00.ogg"),
      join(fixturesDir, "firefox-chunk-01.ogg"),
    );
    assert.equal(code, 1);
    assert.match(
      stderr,
      /One of the '-o, --out <output path>' \(one chunk\) or '-d, --out-dir <directory>' \(all chunks\) options is required/,
    );
  });
});

describe("cli: display", { timeout: 30_000 }, () => {
  let dir = "";
  let counter = 0;
  const write = async (data: Uint8Array) => {
    const path = join(dir, `file-${counter++}.ogg`);
    await writeFile(path, data);
    return path;
  };
  const displayJSON = async (path: string): Promise<DisplayedFile> => {
    const { code, stdout, stderr } = await run("display", path, "--json");
    assert.equal(code, 0, stderr);
    return JSON.parse(stdout) as DisplayedFile;
  };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "ogg-tools-cli-display-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("prints the pages", async () => {
    const { code, stdout, stderr } = await run(
      "display",
      join(fixturesDir, "firefox-chunk-00.ogg"),
    );
    assert.equal(code, 0, stderr);
    assert.deepEqual(stdout.trimEnd().split("\n"), [
      "page 0 [offset 0, size 47] serial=0x5b144b4e seq=0 granule=0 flags=BOS packets=1 type=Opus Head crc=ok",
      "page 1 [offset 47, size 83] serial=0x5b144b4e seq=1 granule=0 flags=- packets=1 type=Opus Tags crc=ok",
      "page 2 [offset 130, size 4223] serial=0x5b144b4e seq=2 granule=11520 flags=- packets=12 type=Unknown crc=ok",
    ]);
  });

  it("--json matches the parse results of the library", async () => {
    const files = [
      "ffmpeg-sine.ogg",
      ...Array.from({ length: 5 }, (_, i) => `firefox-chunk-0${i}.ogg`),
    ];
    for (const name of files) {
      const data = loadFixture(name);
      const json = await displayJSON(join(fixturesDir, name));
      const parsed = parse(data);
      assert.equal(json.size, data.length);
      assert.deepEqual(
        json.pages.map((page) => ({
          offset: page.offset,
          length: page.size,
          serialNumber: page.serialNumber,
          sequenceNumber: page.sequenceNumber,
          granulePosition: BigInt(page.granulePosition),
          headerType: page.headerType,
          type: page.type,
          isMetadata: page.isMetadata,
          checksum: page.checksum,
          segments: page.segments,
        })),
        parsed.pages.map((page) => ({
          offset: page.offset,
          length: page.length,
          serialNumber: page.serialNumber,
          sequenceNumber: page.sequenceNumber,
          granulePosition: page.granulePosition,
          headerType: page.headerType,
          type: page.type,
          isMetadata: page.isMetadata,
          checksum: page.checksum,
          segments: page.segmentTable.length,
        })),
      );
      assert.ok(json.pages.every((page) => page.crcOk));
      assert.deepEqual(json.skipped, parsed.skipped);
      assert.equal(json.incomplete, null);
    }
  });

  it("--json describes flags, packets, skipped ranges and the incomplete page", async () => {
    const body = Buffer.alloc(600, 1);
    const pages = [
      buildPage({ flags: FLAG_BOS, granule: 0n, serial: 7, sequence: 0, body: Buffer.alloc(10) }),
      // A packet that continues on the next page
      buildPage({
        granule: -1n,
        serial: 7,
        sequence: 1,
        lacing: [255, 255],
        body: body.subarray(0, 510),
      }),
      buildPage({
        flags: FLAG_CONTINUED | FLAG_EOS,
        granule: 960n,
        serial: 7,
        sequence: 2,
        lacing: [90, 3],
        body: Buffer.alloc(93),
      }),
    ];
    const badCrc = buildPage({ serial: 7, sequence: 3, badCrc: true, body: Buffer.alloc(5) });
    const garbage = Buffer.from("garbage");
    const data = Buffer.concat([
      pages[0],
      garbage,
      pages[1],
      badCrc,
      pages[2],
      pages[0].subarray(0, 20),
    ]);

    const json = await displayJSON(await write(data));
    const parsed = parse(data);
    assert.deepEqual(json.skipped, parsed.skipped);
    assert.deepEqual(
      json.skipped.map(({ reason }) => reason),
      ["invalid-capture-pattern", "crc-mismatch"],
    );
    assert.deepEqual(json.incomplete, { offset: data.length - 20, length: 20 });
    assert.equal(json.incomplete?.length, parsed.rest.length);
    assert.deepEqual(
      json.pages.map(
        ({ bos, eos, continued, packets, continuesOnNextPage, granulePosition, serialNumber }) => ({
          bos,
          eos,
          continued,
          packets,
          continuesOnNextPage,
          granulePosition,
          serialNumber,
        }),
      ),
      [
        {
          bos: true,
          eos: false,
          continued: false,
          packets: 1,
          continuesOnNextPage: false,
          granulePosition: "0",
          serialNumber: 7,
        },
        {
          bos: false,
          eos: false,
          continued: false,
          packets: 0,
          continuesOnNextPage: true,
          granulePosition: "-1",
          serialNumber: 7,
        },
        {
          bos: false,
          eos: true,
          continued: true,
          packets: 2,
          continuesOnNextPage: false,
          granulePosition: "960",
          serialNumber: 7,
        },
      ],
    );

    const { code, stdout } = await run("display", await write(data));
    assert.equal(code, 0);
    const lines = stdout.trimEnd().split("\n");
    assert.equal(lines.length, 6);
    assert.match(
      lines[0],
      /^page 0 \[offset 0, size 38\] serial=0x00000007 seq=0 granule=0 flags=BOS packets=1 /,
    );
    assert.equal(lines[1], "skipped [offset 38, 7 bytes]: invalid-capture-pattern");
    assert.match(lines[2], /^page 1 .* granule=-1 flags=- packets=0\+ type=Unknown crc=ok$/);
    assert.match(lines[3], /^skipped \[offset \d+, \d+ bytes\]: crc-mismatch$/);
    assert.match(lines[4], /^page 2 .* flags=EOS,continued packets=2 /);
    assert.equal(lines[5], `incomplete page [offset ${data.length - 20}, 20 bytes available]`);
  });

  it("--debug keeps stdout machine-readable with --json", async () => {
    const path = join(fixturesDir, "firefox-chunk-01.ogg");
    const { code, stdout, stderr } = await run("display", path, "--json", "--debug");
    assert.equal(code, 0, stderr);
    assert.deepEqual(JSON.parse(stdout), await displayJSON(path));
    assert.equal(stderr, `Debug mode enabled\n> File path: ${path}\n\n`);
  });

  it("reports errors on stderr with a non-zero exit code", async () => {
    const missing = await run("display", join(dir, "missing.ogg"));
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /^Error: ENOENT: .*missing\.ogg/);

    const garbage = await write(Buffer.from("not an ogg file"));
    for (const args of [[], ["--json"]]) {
      const invalid = await run("display", garbage, ...args);
      assert.equal(invalid.code, 1);
      assert.equal(invalid.stdout, "");
      assert.equal(invalid.stderr.trim(), "Error: No OGG page found (invalid-capture-pattern)");
    }

    const empty = await run("display", await write(Buffer.alloc(0)));
    assert.equal(empty.code, 1);
    assert.equal(empty.stderr.trim(), "Error: No OGG page found (empty file)");
  });
});
