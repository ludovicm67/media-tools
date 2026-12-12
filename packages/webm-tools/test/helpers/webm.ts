/**
 * Helpers to analyze WebM data in tests (they use the built package).
 */
import { readFileSync } from "node:fs";
import { decode, fix, type TagObject } from "../../dist/index.js";

const fixturesDir = new URL("../fixtures/", import.meta.url);

/**
 * Load a fixture file.
 *
 * @param name File name.
 * @returns Its content.
 */
export const loadFixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL(name, fixturesDir)));

/**
 * Load a MediaRecorder fixture and its raw chunks.
 *
 * @param name Fixture name (without extension).
 * @returns The whole recording and its chunks.
 */
export const loadRecording = (name: string): { file: Uint8Array; chunks: Uint8Array[] } => {
  const file = loadFixture(`${name}.webm`);
  const sizes = JSON.parse(
    readFileSync(new URL(`${name}.chunks.json`, fixturesDir), "utf8"),
  ) as number[];
  const offsets: number[] = [];
  let offset = 0;
  for (const size of sizes.slice(0, -1)) {
    offset += size;
    offsets.push(offset);
  }
  return { file, chunks: splitAt(file, offsets) };
};

/**
 * Split bytes at the given offsets.
 *
 * @param bytes Bytes to split.
 * @param offsets Offsets (sorted).
 * @returns Chunks (their concatenation is `bytes`).
 */
export const splitAt = (bytes: Uint8Array, offsets: number[]): Uint8Array[] => {
  const chunks: Uint8Array[] = [];
  let start = 0;
  for (const offset of offsets) {
    chunks.push(bytes.subarray(start, offset));
    start = offset;
  }
  chunks.push(bytes.subarray(start));
  return chunks;
};

/**
 * Chain `fix` over chunks, like the demo does: `prev = fix(prev, next)`.
 *
 * @param chunks Raw chunks.
 * @returns The playable outputs: the first chunk, then each output of `fix`.
 */
export const chainFix = (chunks: Uint8Array[]): Uint8Array[] => {
  const outputs = [chunks[0]];
  let prev = chunks[0];
  for (const chunk of chunks.slice(1)) {
    prev = fix(prev, chunk);
    outputs.push(prev);
  }
  return outputs;
};

const hex = (bytes: Uint8Array | null | undefined): string =>
  Buffer.from(bytes ?? []).toString("hex");

export interface BlockInfo {
  track: number;
  /** Absolute timestamp (cluster Timecode + relative timestamp). */
  abs: number;
  /** Identity of the frame: track and payload. */
  key: string;
}

/**
 * List the complete blocks (SimpleBlock, or Block in a complete BlockGroup) of some data.
 *
 * @param bytes Data.
 * @returns Blocks, in order.
 */
export const completeBlocks = (bytes: Uint8Array): BlockInfo[] => {
  const blocks: BlockInfo[] = [];
  const stack: TagObject[] = [];
  let timecode = 0;
  for (const [kind, tag] of decode(bytes).decoded) {
    if (kind === "start") {
      stack.push(tag);
      continue;
    }
    if (kind === "end") {
      stack.pop();
      continue;
    }
    const parent = stack[stack.length - 1];
    if (tag.name === "Timecode" && parent?.name === "Cluster") {
      timecode = Number(tag.value);
    }
    const isBlock =
      (tag.name === "SimpleBlock" && parent?.name === "Cluster") ||
      (tag.name === "Block" && parent?.name === "BlockGroup" && !parent.incomplete);
    if (isBlock && typeof tag.value === "number" && typeof tag.track === "number") {
      blocks.push({
        track: tag.track,
        abs: timecode + tag.value,
        key: `${tag.track}:${hex(tag.payload)}`,
      });
    }
  }
  return blocks;
};

/**
 * Offsets of all element boundaries (start and end of every element), excluding 0 and the end.
 *
 * @param bytes Data.
 * @returns Sorted offsets.
 */
export const elementBoundaries = (bytes: Uint8Array): number[] => {
  const offsets = new Set<number>();
  for (const [kind, tag] of decode(bytes).decoded) {
    if (kind !== "end") {
      offsets.add(tag.start);
      offsets.add(tag.end);
      if (tag.dataStart !== undefined) {
        offsets.add(tag.dataStart);
      }
    }
  }
  return [...offsets].filter((o) => o > 0 && o < bytes.length).sort((a, b) => a - b);
};

/**
 * Get the values of the Timecode / SimpleBlock / Block elements, in order (as checked by the demo e2e test).
 *
 * @param bytes Data.
 * @returns Values.
 */
export const timeValues = (bytes: Uint8Array): number[] =>
  decode(bytes)
    .decoded.filter(
      ([kind, tag]) => kind === "tag" && ["Timecode", "SimpleBlock", "Block"].includes(tag.name),
    )
    .map(([, tag]) => Number(tag.value));
