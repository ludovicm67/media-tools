import { readBoxHeader, scanBoxes, type BoxHeader, type ScannedBox } from "./lib/base.js";

import { Buffer, utils } from "@ludovicm67/media-tools-utils";

export {
  InvalidBoxError,
  readBoxHeader,
  readBoxSize,
  readBoxType,
  scanBoxes,
  type BoxHeader,
  type ScanResult,
  type ScannedBox,
} from "./lib/base.js";
export {
  parseFtypBox,
  parseMoovBox,
  parseMoofBox,
  parseMdatBox,
  type FtypBox,
  type MdatBox,
  type MoofBox,
  type MoovBox,
  type SubBox,
} from "./lib/boxes.js";

export interface Chunk {
  type: string;
  data: Buffer;
}

/** Internal representation of a MP4 file. */
export interface MP4ParsedFile {
  /** The ftyp box (the first one found). */
  ftyp: Buffer | null;
  /** The moov box (the first one found). */
  moov: Buffer | null;
  /**
   * All the other complete top-level boxes, in order (usually `moof` and `mdat`, but also
   * `styp`, `sidx`, `emsg`, `free`, …, or an additional `ftyp`/`moov` if several files were concatenated).
   */
  chunks: Chunk[];
  /**
   * The trailing incomplete box, if any: the bytes that need the next chunk to be complete.
   * If the file ends with a rest box written by `fix()`, this is the content of that box.
   */
  rest: Buffer | null;
  /**
   * The trailing bytes that could not be parsed because of a malformed box header, if any.
   * They are never carried over to the next chunk.
   */
  invalid?: Buffer | null;
}

export interface BuildFileResult {
  filedata: Buffer;
  rest: Buffer;
}

export interface LibOptions {
  /** Whether to enable debug mode or not. */
  debug?: boolean;
}

/**
 * Extended type of the `uuid` box used by `fix()` to carry the incomplete trailing bytes
 * of a chunk over to the next call (see the README).
 */
const REST_BOX_USER_TYPE = "8a2fdd127ebe4fee827c138f66071283";

/** Top-level boxes that are not copied to the fixed output. */
const DROPPED_BOX_TYPES = new Set([
  // Only the init segment of the first chunk is used.
  "ftyp",
  "moov",
  // Movie fragment random access index: it contains absolute file offsets that are wrong once fixed.
  "mfra",
]);

const EMPTY = Buffer.alloc(0);

/** Get a `Buffer` view of the given bytes, without copying them. */
const toBuffer = (bytes: Uint8Array): Buffer =>
  bytes instanceof Buffer
    ? bytes
    : Buffer.from(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);

const isRestBox = (box: BoxHeader): boolean =>
  box.type === "uuid" && box.userType === REST_BOX_USER_TYPE;

/** Wrap the given bytes in a `uuid` box that players ignore. */
const createRestBox = (rest: Uint8Array): Buffer => {
  const userType = Buffer.from(REST_BOX_USER_TYPE, "hex");
  const size = 8 + 16 + rest.length;
  if (size <= 0xffffffff) {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(size, 0);
    header.write("uuid", 4, "latin1");
    return Buffer.concat([header, userType, rest]);
  }
  const header = Buffer.alloc(16);
  header.writeUInt32BE(1, 0);
  header.write("uuid", 4, "latin1");
  header.writeUInt32BE(Math.floor((size + 8) / 0x100000000), 8);
  header.writeUInt32BE((size + 8) % 0x100000000, 12);
  return Buffer.concat([header, userType, rest]);
};

const log = (debug: boolean | undefined, ...args: unknown[]): void => {
  if (debug) {
    console.log("[mp4-tools]", ...args);
  }
};

/**
 * Get the bytes of a box.
 * A box with a size field of 0 ("extends to the end of the file") gets an explicit size,
 * so that it stays valid if it is not the last box of an output.
 */
const getBoxData = (buffer: Uint8Array, box: ScannedBox): Buffer => {
  const data = buffer.subarray(box.start, box.end);
  if (!box.extendsToEnd || box.size > 0xffffffff) {
    return toBuffer(data);
  }
  const copy = Buffer.from(data);
  copy.writeUInt32BE(box.size, 0);
  return copy;
};

/**
 * Parse a MP4 file from a Buffer.
 *
 * This never throws on malformed data and never reads out of bounds:
 * - a truncated trailing box ends up in `rest`;
 * - a malformed box header (size smaller than the header, size larger than `Number.MAX_SAFE_INTEGER`,
 *   non-printable type) stops the parsing and the remaining bytes end up in `invalid`;
 * - a box with a size of 0 extends to the end of the buffer (its size field is set in the returned data).
 *
 * @param fileBuffer The file to parse as a Buffer.
 * @returns The parsed file.
 */
export const parse = (fileBuffer: Uint8Array): MP4ParsedFile => {
  const data: MP4ParsedFile = {
    ftyp: null,
    moov: null,
    chunks: [],
    rest: null,
    invalid: null,
  };

  const { boxes, restStart, error } = scanBoxes(fileBuffer);
  let carriedRest: Buffer | null = null;

  boxes.forEach((box, i) => {
    const boxData = getBoxData(fileBuffer, box);

    if (box.type === "ftyp" && !data.ftyp) {
      data.ftyp = boxData;
    } else if (box.type === "moov" && !data.moov) {
      data.moov = boxData;
    } else if (isRestBox(box)) {
      // Only a rest box at the very end of the data is meaningful.
      if (i === boxes.length - 1 && restStart === fileBuffer.length) {
        carriedRest = toBuffer(fileBuffer.subarray(box.start + box.headerSize, box.end));
      }
    } else {
      data.chunks.push({ type: box.type, data: boxData });
    }
  });

  if (restStart < fileBuffer.length) {
    const remaining = toBuffer(fileBuffer.subarray(restStart));
    if (error) {
      data.invalid = remaining;
    } else {
      data.rest = remaining;
    }
  } else if (carriedRest) {
    data.rest = carriedRest;
  }

  return data;
};

/**
 * Split the chunks into the complete part and the trailing incomplete fragment:
 * a trailing `moof` that is not followed by its `mdat` yet needs the next chunk.
 */
const splitChunks = (chunks: Chunk[]): { complete: Chunk[]; incomplete: Chunk[] } => {
  let lastMoof = -1;
  for (let i = chunks.length - 1; i >= 0; i--) {
    if (chunks[i].type === "moof") {
      lastMoof = i;
      break;
    }
  }
  if (lastMoof === -1 || chunks.slice(lastMoof + 1).some((chunk) => chunk.type === "mdat")) {
    return { complete: chunks, incomplete: [] };
  }
  return { complete: chunks.slice(0, lastMoof), incomplete: chunks.slice(lastMoof) };
};

/**
 * Build a MP4 file from the given data.
 *
 * The output contains the `ftyp` and `moov` boxes followed by all the complete chunks, in order.
 * Additional `ftyp`/`moov` boxes and `mfra` boxes are dropped.
 * The trailing incomplete fragment (a `moof` whose `mdat` is missing or incomplete) is not part
 * of the output: it is returned in `rest`, followed by `data.rest`.
 * If the data is complete, the rest will be empty.
 *
 * @param data The data to build the file from.
 * @param context The context to use to build the file, usually the previous parsed chunk.
 * @returns The built file and the rest of the file.
 * @throws {Error} If no `ftyp` or `moov` box is available.
 */
export const buildFile = (
  data: MP4ParsedFile,
  context?: Partial<MP4ParsedFile>,
): BuildFileResult => {
  const { chunks, rest } = data;
  const ftyp = data.ftyp ?? context?.ftyp ?? null;
  const moov = data.moov ?? context?.moov ?? null;

  if (!ftyp || !moov || !chunks) {
    throw new Error("Missing required boxes");
  }

  if (!Array.isArray(chunks)) {
    throw new Error("Chunks should be an array");
  }

  const { complete, incomplete } = splitChunks(chunks);
  const kept = complete.filter((chunk) => !DROPPED_BOX_TYPES.has(chunk.type));

  return {
    filedata: Buffer.concat([ftyp, moov, ...kept.map((chunk) => chunk.data)]),
    rest: Buffer.concat([...incomplete.map((chunk) => chunk.data), rest ?? EMPTY]),
  };
};

/** Types of the first two boxes of the data (`null` if missing or malformed). */
const leadingBoxTypes = (data: Uint8Array): [string | null, string | null] => {
  try {
    const first = readBoxHeader(data, 0);
    if (!first) return [null, null];
    const second = first.size < data.length ? readBoxHeader(data, first.size) : null;
    return [first.type, second?.type ?? null];
  } catch {
    return [null, null];
  }
};

/** Whether the chunk starts with a `ftyp` box, meaning that it is the beginning of a new file. */
const startsWithFtyp = (chunk: Uint8Array): boolean => leadingBoxTypes(chunk)[0] === "ftyp";

/** Find the next plausible `moof` box (followed by its `mfhd` child) at or after `from`. */
const findNextMoof = (buffer: Uint8Array, from: number): number => {
  for (let i = from; i + 16 <= buffer.length; i++) {
    // "moof" at i + 4 and "mfhd" at i + 12
    if (
      buffer[i + 4] === 0x6d &&
      buffer[i + 5] === 0x6f &&
      buffer[i + 6] === 0x6f &&
      buffer[i + 7] === 0x66 &&
      buffer[i + 12] === 0x6d &&
      buffer[i + 13] === 0x66 &&
      buffer[i + 14] === 0x68 &&
      buffer[i + 15] === 0x64
    ) {
      return i;
    }
  }
  return -1;
};

/**
 * Like `parse`, but if a malformed box header is found, skip to the next `moof` box
 * instead of giving up (the skipped bytes cannot be used anyway).
 */
const parseWithResync = (buffer: Uint8Array, debug?: boolean): MP4ParsedFile => {
  const result = parse(buffer);
  let parsed = result;
  while (parsed.invalid && parsed.invalid.length > 0) {
    const invalidStart = buffer.length - parsed.invalid.length;
    const next = findNextMoof(buffer, invalidStart + 1);
    log(
      debug,
      `Malformed data at offset ${invalidStart}, ${next === -1 ? "dropping the remaining bytes" : `skipping to the moof at offset ${next}`}`,
    );
    result.invalid = null;
    if (next === -1) {
      break;
    }
    parsed = parse(buffer.subarray(next));
    result.ftyp ??= parsed.ftyp;
    result.moov ??= parsed.moov;
    result.chunks.push(...parsed.chunks);
    result.rest = parsed.rest;
  }
  return result;
};

/** State shared by `fix()` and `createFixer()`. */
interface FixerState {
  ftyp: Buffer | null;
  moov: Buffer | null;
  /** Incomplete bytes waiting for the next chunk. */
  rest: Uint8Array;
}

/**
 * Process the next chunk: complete the pending rest with it and extract the complete boxes.
 * Updates the state and returns the boxes to append after `ftyp` + `moov`.
 */
const processChunk = (state: FixerState, chunk: Uint8Array, debug?: boolean): Chunk[] => {
  let pending = state.rest;
  if (pending.length > 0 && startsWithFtyp(chunk)) {
    // A new file starts: the pending bytes can never be completed.
    log(debug, `New file detected, dropping ${pending.length} pending bytes`);
    pending = EMPTY;
  }

  const merged = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
  const parsed = parseWithResync(merged, debug);

  // Data starting with its own init segment (a new file, or the end of an init segment
  // that was cut in the previous chunk) replaces the previous one.
  // An init segment in the middle of the data is dropped.
  const [first, second] = leadingBoxTypes(merged);
  if (first === "ftyp" && parsed.ftyp) state.ftyp = parsed.ftyp;
  if ((first === "moov" || (first === "ftyp" && second === "moov")) && parsed.moov) {
    state.moov = parsed.moov;
  }

  const { complete, incomplete } = splitChunks(parsed.chunks);
  state.rest = Buffer.concat([...incomplete.map((c) => c.data), parsed.rest ?? EMPTY]);
  if (state.rest.length > 0) {
    log(debug, `Keeping ${state.rest.length} incomplete bytes for the next chunk`);
  }

  return complete.filter((c) => !DROPPED_BOX_TYPES.has(c.type));
};

/** Get the initial state from a previous chunk (a raw chunk or a previous output of `fix()`). */
const stateFromPreviousChunk = (prevChunk: Uint8Array, debug?: boolean): FixerState => {
  const parsed = parseWithResync(prevChunk, debug);
  const { incomplete } = splitChunks(parsed.chunks);
  return {
    ftyp: parsed.ftyp,
    moov: parsed.moov,
    rest: Buffer.concat([...incomplete.map((c) => c.data), parsed.rest ?? EMPTY]),
  };
};

/**
 * Fix a MP4 chunk using the previous one.
 *
 * `prevChunk` is either the first chunk of the recording, or the previous output of this function:
 * it can be chained like `prev = fix(prev, next)`.
 *
 * The output starts with the `ftyp` and `moov` boxes of `prevChunk`, followed by the fragments that
 * are complete once the incomplete end of `prevChunk` is completed by the beginning of `brokenChunk`.
 * Fragments that were already complete in `prevChunk` are not repeated.
 * If the end of `brokenChunk` is incomplete, it is kept in a trailing `uuid` box that players ignore,
 * so that the next call can complete it: no data is lost when chaining.
 *
 * @param prevChunk Content of the previous chunk (first chunk or previous output of `fix`).
 * @param brokenChunk Content of the broken chunk (the next chunk of the recording).
 * @param options Options.
 * @returns The fixed chunk, playable on its own.
 * @throws {Error} If no `ftyp` and `moov` boxes are found.
 */
export const fix = (
  prevChunk: Uint8Array,
  brokenChunk: Uint8Array,
  options?: LibOptions,
): Buffer => {
  const { debug } = options || {};

  const state = stateFromPreviousChunk(prevChunk, debug);
  const boxes = processChunk(state, brokenChunk, debug);

  if (!state.ftyp || !state.moov) {
    throw new Error("Missing required boxes");
  }

  return Buffer.concat([
    state.ftyp,
    state.moov,
    ...boxes.map((box) => box.data),
    ...(state.rest.length > 0 ? [createRestBox(state.rest)] : []),
  ]);
};

/** A stateful MP4 fixer, see {@link createFixer}. */
export interface MP4Fixer {
  /**
   * Add the next chunk of the recording.
   *
   * @param chunk The next chunk (the first one must contain the `ftyp` and `moov` boxes).
   * @returns A file playable on its own (`ftyp` + `moov` + the fragments completed by this chunk),
   *          or an empty buffer if no fragment was completed by this chunk.
   */
  push(chunk: Uint8Array): Buffer;
  /** The incomplete trailing bytes waiting for the next chunk. */
  readonly rest: Buffer;
  /** The `ftyp` + `moov` boxes used for the output, or `null` if they were not found yet. */
  readonly header: Buffer | null;
}

/**
 * Create a stateful fixer: push the chunks of a recording in order, and get, for each of them,
 * a file that is playable on its own and that contains no incomplete box.
 *
 * Unlike `fix()`, the incomplete trailing bytes are kept in memory instead of in the output.
 *
 * @param options Options.
 * @returns The fixer.
 */
export const createFixer = (options?: LibOptions): MP4Fixer => {
  const { debug } = options || {};
  const state: FixerState = { ftyp: null, moov: null, rest: EMPTY };

  return {
    push(chunk: Uint8Array): Buffer {
      const boxes = processChunk(state, chunk, debug);
      if (!state.ftyp || !state.moov) {
        log(debug, "No ftyp/moov boxes yet");
        return Buffer.alloc(0);
      }
      if (!boxes.some((box) => box.type === "moof")) {
        log(debug, "No complete fragment in this chunk");
        return Buffer.alloc(0);
      }
      return Buffer.concat([state.ftyp, state.moov, ...boxes.map((box) => box.data)]);
    },
    get rest(): Buffer {
      return toBuffer(state.rest);
    },
    get header(): Buffer | null {
      return state.ftyp && state.moov ? Buffer.concat([state.ftyp, state.moov]) : null;
    },
  };
};

export interface MergeOptions extends LibOptions {
  /**
   * Called with a message when some data is dropped (an incomplete trailing fragment that no
   * later chunk completes). Nothing is reported by default.
   */
  onWarning?: (message: string) => void;
}

/**
 * Merge the chunks of a single recording into one complete file.
 *
 * The inputs can be consecutive raw chunks of a recording (the first one containing the `ftyp`
 * and `moov` boxes), outputs of `fix` or `createFixer`, or a mix of both (the first raw chunk
 * followed by `fix` outputs). The output contains the `ftyp` and `moov` boxes of the first file,
 * followed by each fragment exactly once: repeated `ftyp`/`moov` boxes of later files are dropped,
 * and so are the incomplete fragments that are completed by a later `fix` output or that are never
 * completed (reported with `onWarning`). Merging consecutive raw chunks gives their concatenation.
 *
 * @param chunks The chunks, in order.
 * @param options Options.
 * @returns The merged file.
 * @throws {Error} If no `ftyp` and `moov` boxes are found, or if a chunk belongs to another
 *         recording (different `ftyp`/`moov` boxes).
 */
export const merge = (chunks: readonly Uint8Array[], options?: MergeOptions): Buffer => {
  const { debug, onWarning } = options || {};
  const fixer = createFixer({ debug });
  let header: Buffer | null = null;
  const parts: Uint8Array[] = [];

  for (const [index, chunk] of chunks.entries()) {
    const output = fixer.push(chunk);
    const currentHeader = fixer.header;
    if (header && currentHeader && !header.equals(currentHeader)) {
      throw new Error(
        `Chunk ${index + 1} does not belong to the same recording as the first chunk (different 'ftyp'/'moov' boxes)`,
      );
    }
    header ??= currentHeader;
    if (output.length > 0 && currentHeader) {
      parts.push(output.subarray(currentHeader.length));
    }
  }

  if (!header) {
    throw new Error("No 'ftyp'/'moov' boxes found in the chunks");
  }

  if (fixer.rest.length > 0) {
    onWarning?.(`dropping ${fixer.rest.length} bytes of an incomplete trailing fragment`);
  }

  return Buffer.concat([header, ...parts]);
};

export { utils, Buffer };
export {
  recover,
  type DroppedTrack,
  type RecoverHints,
  type RecoverOptions,
  type RecoverReport,
  type RecoverResult,
  type RecoveredTrack,
} from "./lib/recover.js";
