import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decode } from "../dist/index.js";
import { concat, el, ID, simpleBlock, uint, webmFile } from "./helpers/ebml.ts";
import { completeBlocks, timeValues } from "./helpers/webm.ts";

const timecodes = (bytes: Uint8Array): number[] =>
  decode(bytes)
    .decoded.filter(([kind, tag]) => kind === "tag" && tag.name === "Timecode")
    .map(([, tag]) => Number(tag.value));

const blocksOf = (timestamps: number[]) => timestamps.map((timestamp) => ({ timestamp }));

describe("decode({ fixTimestamps: true })", () => {
  test("keeps the distance between clusters (0, 1023, 2046)", () => {
    const file = webmFile([
      { timecode: 0, blocks: blocksOf([0, 341, 682]) },
      { timecode: 1023, blocks: blocksOf([0, 341, 682]) },
      { timecode: 2046, blocks: blocksOf([0, 341, 682]) },
    ]);
    const { buffer } = decode(file, { fixTimestamps: true });
    assert.deepEqual(timecodes(buffer), [0, 1023, 2046]);
    assert.deepEqual(
      completeBlocks(buffer).map((b) => b.abs),
      [0, 341, 682, 1023, 1364, 1705, 2046, 2387, 2728],
    );
  });

  test("rebases the timestamps so that the first block is at 0", () => {
    const file = webmFile([
      { timecode: 5000, blocks: blocksOf([20, 40, 60]) },
      { timecode: 5080, blocks: blocksOf([0, 20]) },
    ]);
    const { buffer, decoded } = decode(file, { fixTimestamps: true });
    assert.deepEqual(timecodes(buffer), [0, 60]);
    assert.deepEqual(timeValues(buffer), [0, 0, 20, 40, 60, 0, 20]);
    // The decoded values are the rewritten ones
    assert.deepEqual(
      decoded
        .filter(([kind, tag]) => kind === "tag" && tag.name === "SimpleBlock")
        .map(([, tag]) => tag.value),
      [0, 20, 40, 0, 20],
    );
  });

  test("multiple tracks: the earliest block of the first cluster is at 0", () => {
    const file = webmFile(
      [
        {
          timecode: 1000,
          blocks: [
            { track: 1, timestamp: 30 },
            { track: 2, timestamp: 10 },
            { track: 1, timestamp: 60 },
          ],
        },
        { timecode: 1100, blocks: [{ track: 2, timestamp: 0 }] },
      ],
      [1, 2],
    );
    const { buffer } = decode(file, { fixTimestamps: true });
    assert.deepEqual(
      completeBlocks(buffer).map((b) => `${b.track}@${b.abs}`),
      ["1@20", "2@0", "1@50", "2@90"],
    );
  });

  test("writes exactly the size of the Timecode field (2-byte field, small value)", () => {
    // 1000 = 0x03e8: writing 0 on a single byte would leave 0x00e8 = 232
    const file = webmFile([
      { timecode: 1000, timecodeLength: 2, blocks: blocksOf([0]) },
      { timecode: 1300, timecodeLength: 2, blocks: blocksOf([0]) },
    ]);
    assert.deepEqual(timecodes(decode(file, { fixTimestamps: true }).buffer), [0, 300]);
  });

  test("works with Timecode values beyond 2^32 (8-byte field)", () => {
    const file = webmFile([
      { timecode: 2 ** 40, timecodeLength: 8, blocks: blocksOf([0]) },
      { timecode: 2 ** 40 + 2 ** 33, timecodeLength: 8, blocks: blocksOf([5]) },
    ]);
    const { buffer } = decode(file, { fixTimestamps: true });
    assert.deepEqual(timecodes(buffer), [0, 2 ** 33]);
    assert.deepEqual(
      completeBlocks(buffer).map((b) => b.abs),
      [0, 2 ** 33 + 5],
    );
  });

  test("clusters without blocks", () => {
    const file = webmFile([
      { timecode: 400, blocks: [] },
      { timecode: 500, blocks: blocksOf([0]) },
      { timecode: 600, blocks: [] },
      { timecode: 700, blocks: blocksOf([0]) },
    ]);
    assert.deepEqual(timecodes(decode(file, { fixTimestamps: true }).buffer), [0, 0, 100, 200]);
  });

  test("Blocks in BlockGroups are rewritten too", () => {
    const head = webmFile([]);
    const block = (timestamp: number) =>
      el(ID.BlockGroup, [el(ID.Block, simpleBlock(1, timestamp, [1]).subarray(2))]);
    const file = concat(
      head,
      el(ID.Cluster, [uint(ID.Timecode, 300), block(10), block(30)], { unknown: true }),
    );
    assert.deepEqual(timeValues(decode(file, { fixTimestamps: true }).buffer), [0, 0, 20]);
  });

  test("the trailing incomplete block is not modified", () => {
    const file = webmFile([{ timecode: 300, blocks: blocksOf([10, 30, 50]) }]);
    const truncated = file.subarray(0, file.length - 1);
    const { buffer } = decode(truncated, { fixTimestamps: true });
    assert.deepEqual(
      Buffer.from(buffer.subarray(buffer.length - 6)),
      Buffer.from(truncated.subarray(truncated.length - 6)),
    );
  });
});
