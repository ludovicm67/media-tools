/**
 * Tiny EBML builder used to craft WebM data in tests.
 * Only erasable TypeScript syntax is used, so that Node.js can run it with type stripping.
 */

export type Bytes = Uint8Array | number[];

/** Element IDs used in the tests (with their length-marker bits, as in the specification). */
export const ID = {
  EBML: 0x1a45dfa3,
  EBMLVersion: 0x4286,
  EBMLReadVersion: 0x42f7,
  EBMLMaxIDLength: 0x42f2,
  EBMLMaxSizeLength: 0x42f3,
  DocType: 0x4282,
  DocTypeVersion: 0x4287,
  DocTypeReadVersion: 0x4285,
  Void: 0xec,
  Segment: 0x18538067,
  SeekHead: 0x114d9b74,
  Seek: 0x4dbb,
  SeekID: 0x53ab,
  SeekPosition: 0x53ac,
  Info: 0x1549a966,
  TimecodeScale: 0x2ad7b1,
  Duration: 0x4489,
  DateUTC: 0x4461,
  Title: 0x7ba9,
  MuxingApp: 0x4d80,
  WritingApp: 0x5741,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackUID: 0x73c5,
  TrackType: 0x83,
  CodecID: 0x86,
  CodecDelay: 0x56aa,
  Cluster: 0x1f43b675,
  Timecode: 0xe7,
  SimpleBlock: 0xa3,
  BlockGroup: 0xa0,
  Block: 0xa1,
  DiscardPadding: 0x75a2,
  Cues: 0x1c53bb6b,
  CuePoint: 0xbb,
  CueTime: 0xb3,
  CueTrackPositions: 0xb7,
  CueTrack: 0xf7,
  CueClusterPosition: 0xf1,
  Tags: 0x1254c367,
  DefaultDuration: 0x23e383,
  BlockDuration: 0x9b,
  ReferenceBlock: 0xfb,
  CRC32: 0xbf,
} as const;

/**
 * Concatenate byte arrays.
 *
 * @param parts Parts to concatenate.
 * @returns The concatenation.
 */
export const concat = (...parts: Bytes[]): Uint8Array => concatAll(parts);

/**
 * Concatenate a (possibly very long) list of byte arrays.
 *
 * @param parts Parts to concatenate.
 * @returns The concatenation.
 */
export const concatAll = (parts: Bytes[]): Uint8Array => {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
};

/**
 * Big-endian bytes of a non-negative integer.
 *
 * @param value Value.
 * @param length Number of bytes (default: minimal, at least 1).
 * @returns Bytes.
 */
export const uintBytes = (value: number | bigint, length?: number): Uint8Array => {
  let v = BigInt(value);
  if (v < 0n) {
    throw new RangeError("negative value");
  }
  let len = length ?? 1;
  if (length === undefined) {
    while (v >= 1n << BigInt(len * 8)) {
      len += 1;
    }
  }
  const bytes = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i -= 1) {
    bytes[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  if (v !== 0n) {
    throw new RangeError(`${value} does not fit in ${len} bytes`);
  }
  return bytes;
};

/**
 * Two's complement big-endian bytes of an integer.
 *
 * @param value Value.
 * @param length Number of bytes.
 * @returns Bytes.
 */
export const intBytes = (value: number | bigint, length: number): Uint8Array =>
  uintBytes(BigInt.asUintN(length * 8, BigInt(value)), length);

/**
 * Encode an element size as a variable-length integer.
 *
 * @param value Size.
 * @param length Length of the vint (1 to 8, default: minimal).
 * @returns Bytes.
 */
export const vint = (value: number | bigint, length?: number): Uint8Array => {
  const v = BigInt(value);
  let len = length ?? 1;
  // All-ones values mean "unknown", so the maximum for a length is 2^(7*len) - 2
  if (length === undefined) {
    while (v > (1n << BigInt(7 * len)) - 2n) {
      len += 1;
    }
  }
  if (len < 1 || len > 8 || v > (1n << BigInt(7 * len)) - 2n) {
    throw new RangeError(`${value} can't be encoded as a ${len}-byte vint`);
  }
  const bytes = uintBytes(v, len);
  bytes[0] |= 0x80 >> (len - 1);
  return bytes;
};

/**
 * Encode an "unknown" size.
 *
 * @param length Length of the vint (1 to 8).
 * @returns Bytes.
 */
export const unknownSize = (length = 8): Uint8Array => {
  const bytes = new Uint8Array(length).fill(0xff);
  bytes[0] = (0xff >> (length - 1)) & 0xff;
  return bytes;
};

/**
 * Bytes of an element ID.
 *
 * @param id Element ID (with marker bits).
 * @returns Bytes.
 */
export const idBytes = (id: number): Uint8Array => uintBytes(id);

export interface ElementOptions {
  /** Length of the size vint. */
  sizeLength?: number;
  /** Write an unknown size (vint of `sizeLength` bytes, default 8). */
  unknown?: boolean;
  /** Override the declared size. */
  declaredSize?: number | bigint;
}

/**
 * Build an element.
 *
 * @param id Element ID.
 * @param content Content (several parts are concatenated).
 * @param options Options.
 * @returns Bytes.
 */
export const el = (
  id: number,
  content: Bytes | Bytes[] = [],
  options: ElementOptions = {},
): Uint8Array => {
  const parts: Bytes[] =
    Array.isArray(content) && content.length > 0 && typeof content[0] !== "number"
      ? (content as Bytes[])
      : [content as Bytes];
  const data = concat(...parts);
  const size = options.unknown
    ? unknownSize(options.sizeLength ?? 8)
    : vint(options.declaredSize ?? data.length, options.sizeLength);
  return concat(idBytes(id), size, data);
};

export const uint = (id: number, value: number | bigint, length?: number): Uint8Array =>
  el(id, uintBytes(value, length));
export const int = (id: number, value: number | bigint, length: number): Uint8Array =>
  el(id, intBytes(value, length));
export const str = (id: number, value: string): Uint8Array =>
  el(id, new TextEncoder().encode(value));

/**
 * Float element.
 *
 * @param id Element ID.
 * @param value Value.
 * @param length 0, 4 or 8.
 * @returns Bytes.
 */
export const float = (id: number, value: number, length: 0 | 4 | 8 = 8): Uint8Array => {
  const data = new Uint8Array(length);
  const view = new DataView(data.buffer);
  if (length === 4) {
    view.setFloat32(0, value);
  } else if (length === 8) {
    view.setFloat64(0, value);
  }
  return el(id, data);
};

/**
 * Date element: nanoseconds since 2001-01-01T00:00:00Z.
 *
 * @param id Element ID.
 * @param nanoseconds Value.
 * @returns Bytes.
 */
export const date = (id: number, nanoseconds: bigint): Uint8Array =>
  el(id, intBytes(nanoseconds, 8));

/**
 * SimpleBlock (or Block) content.
 *
 * @param track Track number.
 * @param timestamp Relative timestamp.
 * @param payload Frame data.
 * @param flags Flags byte (default: keyframe).
 * @returns Content bytes.
 */
export const blockContent = (
  track: number,
  timestamp: number,
  payload: Bytes,
  flags = 0x80,
): Uint8Array => concat(vint(track), intBytes(timestamp, 2), [flags], payload);

export const simpleBlock = (
  track: number,
  timestamp: number,
  payload: Bytes,
  flags = 0x80,
): Uint8Array => el(ID.SimpleBlock, blockContent(track, timestamp, payload, flags));

/**
 * EBML header of a WebM file.
 *
 * @returns Bytes.
 */
export const ebmlHeader = (): Uint8Array =>
  el(ID.EBML, [
    uint(ID.EBMLVersion, 1),
    uint(ID.EBMLReadVersion, 1),
    uint(ID.EBMLMaxIDLength, 4),
    uint(ID.EBMLMaxSizeLength, 8),
    str(ID.DocType, "webm"),
    uint(ID.DocTypeVersion, 4),
    uint(ID.DocTypeReadVersion, 2),
  ]);

/**
 * Info + Tracks elements (one Opus audio track per track number).
 *
 * @param trackNumbers Track numbers.
 * @param duration Duration to write at the end of the Info element (8-byte float), if any.
 * @returns Bytes.
 */
export const segmentInfoAndTracks = (trackNumbers: number[] = [1], duration?: number): Uint8Array =>
  concat(
    el(ID.Info, [
      uint(ID.TimecodeScale, 1000000),
      str(ID.MuxingApp, "test"),
      str(ID.WritingApp, "test"),
      ...(duration === undefined ? [] : [float(ID.Duration, duration)]),
    ]),
    el(
      ID.Tracks,
      trackNumbers.map((n) =>
        el(ID.TrackEntry, [
          uint(ID.TrackNumber, n),
          uint(ID.TrackUID, n),
          uint(ID.TrackType, 2),
          str(ID.CodecID, "A_OPUS"),
        ]),
      ),
    ),
  );

export interface TestBlock {
  track?: number;
  timestamp: number;
  payload?: Bytes;
}

export interface TestCluster {
  timecode: number;
  /** Byte length of the Timecode field (default: minimal). */
  timecodeLength?: number;
  blocks: TestBlock[];
  /** Use an unknown size for the Cluster (default: true, like MediaRecorder). */
  unknown?: boolean;
}

/**
 * Build a cluster.
 *
 * @param cluster Cluster description.
 * @returns Bytes.
 */
export const cluster = ({
  timecode,
  timecodeLength,
  blocks,
  unknown = true,
}: TestCluster): Uint8Array =>
  el(
    ID.Cluster,
    [
      uint(ID.Timecode, timecode, timecodeLength),
      ...blocks.map((b, i) =>
        simpleBlock(b.track ?? 1, b.timestamp, b.payload ?? [timecode & 0xff, i, 0xaa, 0x55]),
      ),
    ],
    { unknown },
  );

/**
 * Build a whole WebM file, with an unknown-size Segment (like MediaRecorder).
 *
 * @param clusters Clusters.
 * @param trackNumbers Track numbers.
 * @returns Bytes.
 */
export const webmFile = (clusters: TestCluster[], trackNumbers: number[] = [1]): Uint8Array =>
  concat(
    ebmlHeader(),
    el(ID.Segment, [segmentInfoAndTracks(trackNumbers), ...clusters.map(cluster)], {
      unknown: true,
    }),
  );

/**
 * Deterministic pseudo-random number generator (mulberry32).
 *
 * @param seed Seed.
 * @returns A function returning numbers in [0, 1).
 */
export const prng = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
