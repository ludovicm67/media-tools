/**
 * Test helpers: a tiny ISO-BMFF box builder, a seeded PRNG and fixture loaders.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const fixturesDir = join(import.meta.dirname, "fixtures");

/** Encode a big-endian unsigned 32-bit integer. */
export const u32 = (value: number): Buffer => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
};

/** Encode a big-endian unsigned 64-bit integer. */
export const u64 = (value: number | bigint): Buffer => {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(value));
  return buffer;
};

const fourCC = (type: string): Buffer => {
  const buffer = Buffer.from(type, "latin1");
  if (buffer.length !== 4) throw new Error(`Invalid box type '${type}'`);
  return buffer;
};

type Payload = Uint8Array | string;
const toBytes = (payload: Payload[]): Buffer =>
  Buffer.concat(payload.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : p)));

/** A box with a regular 32-bit size. */
export const box = (type: string, ...payload: Payload[]): Buffer => {
  const body = toBytes(payload);
  return Buffer.concat([u32(8 + body.length), fourCC(type), body]);
};

/** A box with a 64-bit largesize (size field set to 1). */
export const largeBox = (type: string, ...payload: Payload[]): Buffer => {
  const body = toBytes(payload);
  return Buffer.concat([u32(1), fourCC(type), u64(16 + body.length), body]);
};

/** A box with a size field of 0 ("extends to the end of the file"). */
export const zeroSizeBox = (type: string, ...payload: Payload[]): Buffer =>
  Buffer.concat([u32(0), fourCC(type), toBytes(payload)]);

/** A `uuid` box with the given 16-byte extended type (hex string). */
export const uuidBox = (userType: string, ...payload: Payload[]): Buffer =>
  box("uuid", Buffer.from(userType, "hex"), ...payload);

/** A raw box header with an arbitrary size field (to craft malformed boxes). */
export const rawHeader = (size: number, type: string): Buffer =>
  Buffer.concat([u32(size), fourCC(type)]);

/** A full box (version + flags). */
export const fullBox = (type: string, version: number, flags: number, ...payload: Payload[]) =>
  box(
    type,
    Buffer.from([version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]),
    ...payload,
  );

/** The `uuid` extended type of the rest box written by `fix()`. */
export const REST_BOX_USER_TYPE = "8a2fdd127ebe4fee827c138f66071283";

export const ftyp = (): Buffer => box("ftyp", "iso5", u32(1), "iso5", "isom", "mp41");

/** A minimal (empty) `moov` with a recognizable payload. */
export const moov = (tag = "test"): Buffer =>
  box("moov", fullBox("mvhd", 0, 0, Buffer.alloc(96)), box("udta", box("name", tag)));

/** A fragment: `moof` (with `mfhd` and a `traf` with `tfdt`) followed by its `mdat`. */
export const fragment = (
  sequenceNumber: number,
  samples: Uint8Array,
  { mdatType = "regular" }: { mdatType?: "regular" | "large" } = {},
): { moof: Buffer; mdat: Buffer } => {
  const moofBox = box(
    "moof",
    fullBox("mfhd", 0, 0, u32(sequenceNumber)),
    box(
      "traf",
      fullBox("tfhd", 0, 0x020000, u32(1)),
      fullBox("tfdt", 1, 0, u64(sequenceNumber * 1024)),
    ),
  );
  const mdatBox = mdatType === "large" ? largeBox("mdat", samples) : box("mdat", samples);
  return { moof: moofBox, mdat: mdatBox };
};

/** Build a synthetic fragmented MP4 file: `ftyp moov (moof mdat)*`. */
export const syntheticFile = (
  fragmentCount: number,
  mdatSize = 100,
  seed = 1,
): { file: Buffer; header: Buffer; fragments: Buffer[] } => {
  const random = prng(seed);
  const header = Buffer.concat([ftyp(), moov()]);
  const fragments: Buffer[] = [];
  for (let i = 1; i <= fragmentCount; i++) {
    const { moof, mdat } = fragment(i, randomBytes(random, mdatSize));
    fragments.push(Buffer.concat([moof, mdat]));
  }
  return { file: Buffer.concat([header, ...fragments]), header, fragments };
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

export const randomInt = (random: () => number, min: number, max: number): number =>
  min + Math.floor(random() * (max - min + 1));

export const randomBytes = (random: () => number, length: number): Buffer => {
  const buffer = Buffer.alloc(length);
  for (let i = 0; i < length; i++) buffer[i] = Math.floor(random() * 256);
  return buffer;
};

/** Split `data` at the given (sorted, unique) offsets. */
export const splitAt = (data: Uint8Array, offsets: number[]): Buffer[] => {
  const pieces: Buffer[] = [];
  let previous = 0;
  for (const offset of [...offsets, data.length]) {
    pieces.push(Buffer.from(data.subarray(previous, offset)));
    previous = offset;
  }
  return pieces;
};

/** Top-level boxes of a file, as `{ type, start, end }`. Throws on malformed or truncated data. */
export const topLevelBoxes = (data: Uint8Array): { type: string; start: number; end: number }[] => {
  const view = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const boxes: { type: string; start: number; end: number }[] = [];
  let offset = 0;
  while (offset < view.length) {
    let size = view.readUInt32BE(offset);
    const type = view.toString("latin1", offset + 4, offset + 8);
    if (size === 1) size = Number(view.readBigUInt64BE(offset + 8));
    if (size === 0) size = view.length - offset;
    if (size < 8 || offset + size > view.length) throw new Error(`Bad box at ${offset}`);
    boxes.push({ type, start: offset, end: offset + size });
    offset += size;
  }
  return boxes;
};

/**
 * The media fragments of a file, as hex strings of `moof` + `mdat` (+ anything in between),
 * plus the other top-level boxes found after the init segment.
 */
export const fragmentsOf = (data: Uint8Array): { fragments: string[]; others: string[] } => {
  const view = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const fragments: string[] = [];
  const others: string[] = [];
  let pendingMoof: number | null = null;
  for (const { type, start, end } of topLevelBoxes(view)) {
    if (type === "moof") {
      if (pendingMoof !== null) throw new Error(`moof at ${pendingMoof} without mdat`);
      pendingMoof = start;
    } else if (type === "mdat" && pendingMoof !== null) {
      fragments.push(view.toString("hex", pendingMoof, end));
      pendingMoof = null;
    } else if (pendingMoof === null && type !== "ftyp" && type !== "moov") {
      others.push(type);
    }
  }
  if (pendingMoof !== null) throw new Error(`moof at ${pendingMoof} without mdat`);
  return { fragments, others };
};

/** The raw WebKit MediaRecorder chunks (see fixtures/generate.mjs). */
export const loadWebKitChunks = (): Buffer[] => {
  const dir = join(fixturesDir, "webkit");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".mp4"))
    .sort()
    .map((name) => readFileSync(join(dir, name)));
};

/** The ffmpeg-generated fragmented MP4 file (see fixtures/generate.mjs). */
export const loadFfmpegFile = (): Buffer => readFileSync(join(fixturesDir, "ffmpeg-sine.mp4"));

/** Split a `fix()` output into the playable part and the content of its trailing rest box, if any. */
export const splitRestBox = (output: Uint8Array): { playable: Buffer; rest: Buffer | null } => {
  const view = Buffer.from(output.buffer, output.byteOffset, output.byteLength);
  const boxes = topLevelBoxes(view);
  const last = boxes.at(-1);
  if (
    last &&
    last.type === "uuid" &&
    view.toString("hex", last.start + 8, last.start + 24) === REST_BOX_USER_TYPE
  ) {
    return {
      playable: view.subarray(0, last.start),
      rest: view.subarray(last.start + 24, last.end),
    };
  }
  return { playable: view, rest: null };
};
