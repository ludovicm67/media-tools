/**
 * `parse`, `fix`, `buildFile` and `merge` accept any `Uint8Array`, not only Buffers,
 * and still return Buffers.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Buffer, buildFile, fix, merge, parse } from "../dist/index.js";
import { firefoxChunks, opusStream, splitAt } from "./helpers/ogg.ts";

/** A plain Uint8Array copy of `data`, as a view in the middle of a larger ArrayBuffer. */
const plain = (data: Uint8Array): Uint8Array => {
  const backing = new Uint8Array(data.length + 16);
  backing.set(data, 7);
  const view = backing.subarray(7, 7 + data.length);
  assert.ok(!Buffer.isBuffer(view));
  return view;
};

const chunks = firefoxChunks();

describe("Uint8Array inputs", () => {
  it("parse", () => {
    for (const data of [chunks[0], chunks[1], Buffer.concat(chunks).subarray(0, 5000)]) {
      const fromBuffer = parse(data);
      const fromPlain = parse(plain(data));
      assert.deepEqual(fromPlain, fromBuffer);
      assert.ok(Buffer.isBuffer(fromPlain.rest));
      assert.ok(fromPlain.pages.every((page) => Buffer.isBuffer(page.content)));
    }
  });

  it("fix", () => {
    const stream = opusStream({ packets: 60, packetSize: (i) => 200 + ((i * 131) % 900) });
    const pieces = splitAt(stream.data, [700, 3000, 3001, 9000]);
    let prev: Buffer = pieces[0];
    let prevPlain: Uint8Array = plain(pieces[0]);
    for (const piece of [...chunks.slice(1), ...pieces.slice(1)]) {
      const expected = fix(prev, piece);
      const actual = fix(prevPlain, plain(piece));
      assert.ok(Buffer.isBuffer(actual));
      assert.ok(actual.equals(expected));
      prev = expected;
      prevPlain = plain(actual);
    }
    assert.ok(fix(plain(chunks[0]), plain(chunks[1])).equals(fix(chunks[0], chunks[1])));
  });

  it("buildFile", () => {
    const context = parse(chunks[0]);
    const data = parse(Buffer.concat([context.rest, chunks[1]]));
    const expected = buildFile(data, context);
    const toPlain = (parsed: ReturnType<typeof parse>) => ({
      ...parsed,
      rest: plain(parsed.rest),
      pages: parsed.pages.map((page) => ({ ...page, content: plain(page.content) })),
    });
    const actual = buildFile(toPlain(data), toPlain(context));
    assert.ok(Buffer.isBuffer(actual.filedata));
    assert.ok(Buffer.isBuffer(actual.rest));
    assert.ok(actual.filedata.equals(expected.filedata));
    assert.ok(actual.rest.equals(expected.rest));

    // The rest is returned as a Buffer too
    const cut = parse(plain(Buffer.concat(chunks).subarray(0, 6000)));
    assert.ok(cut.rest.length > 0);
    const built = buildFile(toPlain(cut), toPlain(context));
    assert.ok(Buffer.isBuffer(built.rest));
    assert.ok(built.rest.equals(cut.rest));
  });

  it("merge", () => {
    const merged = merge(chunks.map(plain));
    assert.ok(Buffer.isBuffer(merged));
    assert.ok(merged.equals(Buffer.concat(chunks)));
  });
});
