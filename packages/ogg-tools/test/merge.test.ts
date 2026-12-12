import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { merge } from "../dist/index.js";
import { buildPage, firefoxChunks, loadFixture, opusStream, splitAt } from "./helpers/ogg.ts";

describe("merge", () => {
  const chunks = firefoxChunks();
  const recording = Buffer.concat(chunks);

  it("concatenates consecutive chunks of a recording", () => {
    assert.ok(merge(chunks).equals(recording));
    const ffmpeg = loadFixture("ffmpeg-sine.ogg");
    assert.ok(merge(splitAt(ffmpeg, [10, 500, 7000, 7001])).equals(ffmpeg));
  });

  it("accepts a recording whose last chunk ends inside a page", () => {
    const data = recording.subarray(0, recording.length - 100);
    assert.ok(merge(splitAt(data, [5000])).equals(data));
  });

  it("rejects separate recordings", () => {
    assert.throws(() => merge([recording, loadFixture("ffmpeg-sine.ogg")]), {
      message:
        "Chunk 2 starts another logical stream: merging separate recordings is not supported",
    });
    // Same serial number, but a new BOS page (e.g. outputs of `fix`).
    const stream = opusStream({ eos: false });
    assert.throws(() => merge([stream.data, stream.data]), /Chunk 2 starts another logical stream/);
  });

  it("rejects missing or reordered chunks", () => {
    assert.throws(() => merge([chunks[0], chunks[2]]), {
      message: "Missing page(s) before chunk 2: chunks must be consecutive and in order",
    });
    assert.throws(
      () => merge([chunks[0], chunks[2], chunks[1]]),
      /Missing page\(s\) before chunk 2/,
    );
  });

  it("rejects a first chunk without header pages", () => {
    assert.throws(() => merge([chunks[1], chunks[2]]), {
      message: "The first chunk must start with the stream header pages",
    });
    assert.throws(() => merge([]), /must start with the stream header pages/);
  });

  it("rejects invalid data", () => {
    assert.throws(() => merge([chunks[0], Buffer.from("garbage"), chunks[1]]), {
      message: "Invalid data in chunk 2 (invalid-capture-pattern)",
    });
  });

  it("rejects data after the end of the stream", () => {
    const stream = opusStream();
    const extra = buildPage({ sequence: stream.pages.length, body: Buffer.alloc(10) });
    assert.throws(() => merge([stream.data, extra]), {
      message: "Chunk 2 comes after the end of the stream",
    });
  });
});
