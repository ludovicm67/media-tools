/**
 * Malformed input: `parse` never throws, never hangs and accounts for every
 * input byte; `fix` only throws the documented "Missing metadata pages" error.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fix, parse } from "../dist/index.js";
import type { OGGParsedFile } from "../dist/index.js";
import { buildPage, firefoxChunks, isPagePrefix, random, readPages } from "./helpers/ogg.ts";

const TIMEOUT = 60_000;

/** Every byte is either in a valid page, in a skipped range or in `rest` (in that order). */
const assertParseInvariants = (
  data: Buffer,
  parsed: OGGParsedFile,
  label: string,
  checkPages = true,
): void => {
  const ranges = [
    ...parsed.pages.map((page) => ({ offset: page.offset, length: page.length, kind: "page" })),
    ...parsed.skipped.map((range) => ({ ...range, kind: range.reason })),
  ].sort((a, b) => a.offset - b.offset);
  let position = 0;
  for (const range of ranges) {
    assert.equal(range.offset, position, `${label}: gap or overlap at ${position}`);
    assert.ok(range.length > 0, `${label}: empty ${range.kind} range at ${position}`);
    position += range.length;
  }
  assert.equal(position + parsed.rest.length, data.length, `${label}: bytes not accounted for`);
  assert.ok(parsed.rest.equals(data.subarray(position)), `${label}: rest`);
  assert.equal(parsed.isIncomplete, parsed.rest.length > 0, `${label}: isIncomplete`);
  assert.ok(isPagePrefix(parsed.rest), `${label}: rest is not the beginning of a page`);
  for (const page of checkPages ? parsed.pages : []) {
    assert.ok(Number.isInteger(page.length), `${label}: page length`);
    assert.ok(page.content.equals(data.subarray(page.offset, page.offset + page.length)));
    const read = readPages(page.content);
    assert.equal(read.pages.length, 1, `${label}: page at ${page.offset} is not a page`);
    assert.ok(read.pages[0].crcOk, `${label}: page at ${page.offset} has a bad CRC`);
  }
};

/** `fix` either returns a Buffer or throws the documented error. */
const fixOrMissingMetadata = (prev: Buffer, broken: Buffer, label: string): Buffer | undefined => {
  try {
    const output = fix(prev, broken);
    assert.ok(output instanceof Uint8Array, label);
    return output;
  } catch (error) {
    assert.ok(error instanceof Error, label);
    assert.equal(error.message, "Missing metadata pages", `${label}: ${error.stack}`);
    return undefined;
  }
};

const randomBytes = (rand: () => number, length: number): Buffer => {
  const data = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    data[i] = Math.floor(rand() * 256);
  }
  return data;
};

describe("malformed input", { timeout: TIMEOUT }, () => {
  const recording = Buffer.concat(firefoxChunks());
  const [firstChunk] = firefoxChunks();

  it("handles empty buffers", () => {
    assertParseInvariants(Buffer.alloc(0), parse(Buffer.alloc(0)), "empty");
    assert.throws(() => fix(Buffer.alloc(0), Buffer.alloc(0)), {
      message: "Missing metadata pages",
    });
    assert.throws(() => fix(Buffer.alloc(0), recording.subarray(100)), {
      message: "Missing metadata pages",
    });
    // An empty broken chunk: the output is a valid stream without audio.
    const output = fix(firstChunk, Buffer.alloc(0));
    assert.ok(output.equals(firstChunk.subarray(0, readPages(firstChunk).pages[2].offset)));
  });

  it("handles random bytes", () => {
    const rand = random(1);
    for (let iteration = 0; iteration < 500; iteration++) {
      const data = randomBytes(rand, Math.floor(rand() * 3000));
      assertParseInvariants(data, parse(data), `iteration ${iteration}`);
      fixOrMissingMetadata(data, data, `iteration ${iteration}`);
      fixOrMissingMetadata(firstChunk, data, `iteration ${iteration}`);
    }
  });

  it("handles random bytes full of capture patterns and fake headers", () => {
    const rand = random(2);
    for (let iteration = 0; iteration < 500; iteration++) {
      const parts: Buffer[] = [];
      while (parts.length < 30) {
        const choice = rand();
        if (choice < 0.3) {
          parts.push(Buffer.from("OggS"));
        } else if (choice < 0.5) {
          // A fake header: right capture pattern and version, random fields.
          const header = randomBytes(rand, 27 + Math.floor(rand() * 40));
          header.write("OggS\0", 0, "latin1");
          header[26] = Math.floor(rand() * 8);
          parts.push(header);
        } else if (choice < 0.6) {
          parts.push(
            buildPage({
              flags: Math.floor(rand() * 8),
              sequence: iteration,
              body: randomBytes(rand, Math.floor(rand() * 600)),
            }),
          );
        } else {
          parts.push(randomBytes(rand, Math.floor(rand() * 50)));
        }
      }
      const data = Buffer.concat(parts);
      assertParseInvariants(data, parse(data), `iteration ${iteration}`);
      fixOrMissingMetadata(firstChunk, data, `iteration ${iteration}`);
    }
  });

  it("handles a real recording with random corrupted bytes", () => {
    const rand = random(3);
    for (let iteration = 0; iteration < 300; iteration++) {
      const data = Buffer.from(recording);
      const flips = 1 + Math.floor(rand() * 10);
      for (let i = 0; i < flips; i++) {
        data[Math.floor(rand() * data.length)] = Math.floor(rand() * 256);
      }
      const parsed = parse(data);
      assertParseInvariants(data, parsed, `iteration ${iteration}`);
      const cut = Math.floor(rand() * data.length);
      const output = fixOrMissingMetadata(
        data.subarray(0, cut),
        data.subarray(cut),
        `iteration ${iteration}`,
      );
      if (output) {
        const read = readPages(output);
        assert.ok(read.pages.every((page) => page.crcOk));
        assert.ok(read.end === output.length || read.trailingIsPagePrefix);
      }
    }
  });

  it("handles a real recording truncated at every offset", () => {
    const reference = parse(recording);
    for (let length = 0; length <= recording.length; length++) {
      const data = recording.subarray(0, length);
      const parsed = parse(data);
      // Pages are compared with the reference instead of being checked one by one.
      assertParseInvariants(data, parsed, `length ${length}`, false);
      assert.deepEqual(parsed.skipped, [], `length ${length}`);
      const complete = reference.pages.filter((page) => page.offset + page.length <= length);
      assert.deepEqual(
        parsed.pages.map((page) => [page.offset, page.length, page.checksum]),
        complete.map((page) => [page.offset, page.length, page.checksum]),
        `length ${length}`,
      );
    }
  });

  it("recovers every page of a real recording with garbage between pages", () => {
    const rand = random(4);
    const { pages } = parse(recording);
    const garbage = pages.map(() => {
      const bytes = randomBytes(rand, Math.floor(rand() * 40));
      return rand() < 0.3 ? Buffer.concat([bytes, Buffer.from("OggS")]) : bytes;
    });
    const data = Buffer.concat(pages.flatMap((page, i) => [garbage[i], page.content]));
    const parsed = parse(data);
    assertParseInvariants(data, parsed, "garbage");
    assert.deepEqual(
      parsed.pages.map((page) => page.content),
      pages.map((page) => page.content),
    );
    assert.equal(
      parsed.skipped.reduce((total, range) => total + range.length, 0),
      garbage.reduce((total, bytes) => total + bytes.length, 0),
    );

    // fix gives the same result as without garbage.
    const cut = pages[5].offset;
    const cleanOutput = fix(recording.subarray(0, cut), recording.subarray(cut));
    const dirtyCut = data.indexOf(pages[5].content);
    const dirtyOutput = fix(data.subarray(0, dirtyCut), data.subarray(dirtyCut));
    assert.ok(dirtyOutput.equals(cleanOutput));
  });

  it("handles huge segment counts and sizes claimed by a truncated header", () => {
    const header = Buffer.alloc(27 + 255, 255);
    header.write("OggS\0", 0, "latin1");
    const parsed = parse(header);
    assert.equal(parsed.isIncomplete, true);
    assert.equal(parsed.rest.length, header.length);
    assertParseInvariants(header, parsed, "huge");
  });
});
