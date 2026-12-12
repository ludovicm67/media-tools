import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decode, fix } from "../dist/index.js";
import {
  cluster,
  concat,
  ebmlHeader,
  el,
  ID,
  segmentInfoAndTracks,
  uint,
  webmFile,
} from "./helpers/ebml.ts";
import { chainFix, completeBlocks, splitAt } from "./helpers/webm.ts";

const SEGMENT_UNKNOWN_SIZE = [
  0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
];

const names = (bytes: Uint8Array): string[] =>
  decode(bytes)
    .decoded.filter(([kind]) => kind !== "end")
    .map(([, tag]) => tag.name);

const recording = webmFile([
  { timecode: 0, blocks: [{ timestamp: 0 }, { timestamp: 20 }, { timestamp: 40 }] },
  { timecode: 60, blocks: [{ timestamp: 0 }, { timestamp: 20 }, { timestamp: 40 }] },
  { timecode: 120, blocks: [{ timestamp: 0 }, { timestamp: 20 }] },
]);
const header = webmFile([]);
const blockKeys = (bytes: Uint8Array): string[] => completeBlocks(bytes).map((b) => b.key);

describe("fix()", () => {
  test("returns a Buffer starting with the header of the previous chunk", () => {
    const output = fix(recording.subarray(0, 100), recording.subarray(100));
    assert.ok(Buffer.isBuffer(output));
    assert.deepEqual(Buffer.from(output.subarray(0, header.length)), Buffer.from(header));
  });

  test("does not duplicate the last block when the previous chunk ends on an element boundary", () => {
    const blocks = decode(recording).decoded.filter(([, tag]) => tag.name === "SimpleBlock");
    for (const [, block] of blocks.slice(0, -1)) {
      const [prev, next] = splitAt(recording, [block.end]);
      const output = fix(prev, next);
      assert.deepEqual(
        [...blockKeys(prev), ...blockKeys(output)],
        blockKeys(recording),
        `split at ${block.end}`,
      );
    }
  });

  test("completes the trailing block of the previous chunk with the first bytes of the next one", () => {
    const blocks = decode(recording).decoded.filter(([, tag]) => tag.name === "SimpleBlock");
    const block = blocks[4][1];
    for (let offset = block.start + 1; offset < block.end; offset += 1) {
      const [prev, next] = splitAt(recording, [offset]);
      const output = fix(prev, next);
      assert.equal(decode(output).truncated, false);
      assert.deepEqual(
        [...blockKeys(prev), ...blockKeys(output)],
        blockKeys(recording),
        `split at ${offset}`,
      );
      // The carried-over block is put in a new Cluster
      assert.deepEqual(names(output).slice(names(header).length, names(header).length + 3), [
        "Cluster",
        "Timecode",
        "SimpleBlock",
      ]);
    }
  });

  test("does not create a Cluster when the next chunk starts with one", () => {
    const secondCluster = decode(recording).decoded.filter(
      ([kind, tag]) => kind === "start" && tag.name === "Cluster",
    )[1][1];
    const [prev, next] = splitAt(recording, [secondCluster.start]);
    const output = fix(prev, next);
    // Only the Timecodes change (60 -> 0, 120 -> 60)
    assert.equal(output.length, header.length + next.length);
    assert.deepEqual(names(output), [...names(header), ...names(next)]);
    assert.deepEqual(
      decode(output)
        .decoded.filter(([, tag]) => tag.name === "Timecode")
        .map(([, tag]) => tag.value),
      [0, 60],
    );
  });

  test("carries a Cluster whose Timecode is incomplete as a whole", () => {
    const secondCluster = decode(recording).decoded.filter(
      ([kind, tag]) => kind === "start" && tag.name === "Cluster",
    )[1][1];
    for (let offset = secondCluster.start + 1; offset < secondCluster.start + 15; offset += 1) {
      const [prev, next] = splitAt(recording, [offset]);
      const output = fix(prev, next);
      assert.equal(
        names(output).filter((name) => name === "Cluster").length,
        2,
        `split at ${offset}`,
      );
      assert.deepEqual([...blockKeys(prev), ...blockKeys(output)], blockKeys(recording));
    }
  });

  test("works when the previous chunk is only the header", () => {
    const [prev, next] = splitAt(recording, [header.length]);
    const output = fix(prev, next);
    assert.deepEqual(Buffer.from(output), Buffer.from(recording));
  });

  test("can be chained (prev = fix(prev, next))", () => {
    const offsets = [0, 1, 50, 51, 52, 110].map((offset) => header.length + offset);
    const chunks = splitAt(recording, offsets);
    const outputs = chainFix(chunks);
    assert.deepEqual(outputs.flatMap(blockKeys), blockKeys(recording));
  });

  test("rebuilds the header of known-size files: unknown-size Segment, no SeekHead / Cues", () => {
    const file = concat(
      ebmlHeader(),
      el(ID.Segment, [
        el(ID.SeekHead, [el(ID.Seek, [uint(ID.SeekID, ID.Info), uint(ID.SeekPosition, 1234)])]),
        segmentInfoAndTracks(),
        cluster({ timecode: 0, blocks: [{ timestamp: 0 }, { timestamp: 20 }], unknown: false }),
        cluster({ timecode: 40, blocks: [{ timestamp: 0 }, { timestamp: 20 }], unknown: false }),
        el(ID.Cues, []),
      ]),
    );
    const blocks = decode(file).decoded.filter(([, tag]) => tag.name === "SimpleBlock");
    const [prev, next] = splitAt(file, [blocks[2][1].start + 3]);
    const output = fix(prev, next);
    const expectedHeader = concat(ebmlHeader(), SEGMENT_UNKNOWN_SIZE, segmentInfoAndTracks());
    assert.deepEqual(
      Buffer.from(output.subarray(0, expectedHeader.length)),
      Buffer.from(expectedHeader),
    );
    assert.ok(!names(output).includes("SeekHead"));
    assert.deepEqual([...blockKeys(prev), ...blockKeys(output)], blockKeys(file));
  });

  test("throws when the previous chunk has no header", () => {
    const [, second, third] = splitAt(recording, [header.length, 120]);
    assert.throws(() => fix(second, third), /doesn't contain a complete WebM header/);
    assert.throws(() => fix(new Uint8Array(0), third), /doesn't contain a complete WebM header/);
    assert.throws(
      () => fix(header.subarray(0, header.length - 1), third),
      /doesn't contain a complete WebM header/,
    );
  });

  test("accepts an empty next chunk", () => {
    const [prev] = splitAt(recording, [100]);
    const output = fix(prev, new Uint8Array(0));
    assert.deepEqual(blockKeys(output), []);
  });

  test("accepts plain Uint8Arrays", () => {
    const output = fix(
      new Uint8Array(recording.subarray(0, 100)),
      new Uint8Array(recording.subarray(100)),
    );
    assert.ok(Buffer.isBuffer(output));
  });
});
