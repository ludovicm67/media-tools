/**
 * The real MediaRecorder recordings committed as fixtures of the format packages.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const packagesDir = new URL("../../../", import.meta.url);

export const read = (path: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL(path, packagesDir)));

/** Firefox MediaRecorder Ogg/Opus chunks (cut on page boundaries). */
export const oggChunks = (): Uint8Array[] =>
  [0, 1, 2, 3, 4].map((i) => read(`ogg-tools/test/fixtures/firefox-chunk-0${i}.ogg`));

/** WebKit MediaRecorder fragmented MP4 chunks (ftyp moov moof mdat, then moof mdat). */
export const mp4Chunks = (): Uint8Array[] =>
  [0, 1, 2, 3, 4, 5, 6].map((i) => read(`mp4-tools/test/fixtures/webkit/chunk-0${i}.mp4`));

/** Chromium / Firefox MediaRecorder WebM recordings and their chunks. */
export const webmRecording = (
  name: "chromium-audio" | "chromium-av" | "firefox-audio",
): { file: Uint8Array; chunks: Uint8Array[] } => {
  const file = read(`webm-tools/test/fixtures/${name}.webm`);
  const sizes = JSON.parse(
    readFileSync(new URL(`webm-tools/test/fixtures/${name}.chunks.json`, packagesDir), "utf8"),
  ) as number[];
  const chunks: Uint8Array[] = [];
  let offset = 0;
  for (const size of sizes) {
    chunks.push(file.subarray(offset, offset + size));
    offset += size;
  }
  assert.equal(offset, file.length);
  return { file, chunks };
};

export const concat = (chunks: Uint8Array[]): Uint8Array => {
  const result = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
};

/** Split `data` at the given offsets (sorted, unique). */
export const splitAt = (data: Uint8Array, offsets: number[]): Uint8Array[] => {
  const pieces: Uint8Array[] = [];
  let start = 0;
  for (const offset of [...offsets, data.length]) {
    pieces.push(data.subarray(start, offset));
    start = offset;
  }
  return pieces;
};

/** Seeded pseudo-random number generator (mulberry32), returns floats in [0, 1). */
export const prng = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** Between 1 and `max` random cut offsets in `[min, length - 1]`, sorted and unique. */
export const randomCuts = (
  random: () => number,
  min: number,
  length: number,
  max = 12,
): number[] => {
  const count = 1 + Math.floor(random() * max);
  const cuts = Array.from({ length: count }, () => min + Math.floor(random() * (length - min)));
  return [...new Set(cuts)].filter((cut) => cut > 0 && cut < length).sort((a, b) => a - b);
};
