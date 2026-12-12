import { Buffer, utils } from "@ludovicm67/media-tools-utils";

const OGG_FIXED_HEADER_SIZE = 27; // Fixed part of the OGG page header
const MAX_SEGMENTS_PER_PAGE = 255;
const CAPTURE_PATTERN = [0x4f, 0x67, 0x67, 0x53]; // "OggS"

const HEADER_TYPE_CONTINUED = 0x01;
const HEADER_TYPE_BOS = 0x02;

export type OGGPageType =
  | "Unknown"
  | "Opus Head"
  | "Opus Tags"
  | "Vorbis Identification Header"
  | "Vorbis Comment Header"
  | "Vorbis Setup Header"
  | "Theora Identification Header"
  | "Theora Comment Header"
  | "Theora Setup Header"
  | "Speex Audio";

/** Internal representation of a OGG page. */
export interface OGGPage {
  /**
   * The type of the page: the kind of codec header packet it carries,
   * or "Unknown" for data (audio/video) pages.
   */
  type: OGGPageType;
  /** Whether the page is a metadata (codec header) page or not. */
  isMetadata: boolean;
  /** The content of the page (header + segment table + body). */
  content: Buffer;
  /** The size of the page in bytes. */
  length: number;
  /** Byte offset of the page in the parsed buffer. */
  offset: number;
  /** Header type flags (0x01: continued packet, 0x02: BOS, 0x04: EOS). */
  headerType: number;
  /**
   * Granule position (codec specific, 64-bit signed).
   * `-1n` means that no packet finishes on this page.
   */
  granulePosition: bigint;
  /** Bitstream serial number of the logical stream the page belongs to. */
  serialNumber: number;
  /** Page sequence number. */
  sequenceNumber: number;
  /** CRC32 checksum stored in the page (already verified by `parse`). */
  checksum: number;
  /** Lacing values (segment table) of the page. */
  segmentTable: number[];
}

/** Why some bytes were ignored while parsing. */
export type OGGSkipReason =
  /** The bytes do not start with the "OggS" capture pattern. */
  | "invalid-capture-pattern"
  /** The page header has a stream structure version other than 0. */
  | "unsupported-version"
  /** The page CRC32 checksum does not match its content. */
  | "crc-mismatch";

/** A range of bytes that was ignored by `parse` (see `OGGParsedFile.skipped`). */
export interface OGGSkippedRange {
  /** Byte offset of the first ignored byte in the parsed buffer. */
  offset: number;
  /** Number of ignored bytes. */
  length: number;
  /** Why parsing failed at `offset`. */
  reason: OGGSkipReason;
}

/** Internal representation of a OGG file. */
export interface OGGParsedFile {
  /** The valid pages of the file (CRC verified), in order. */
  pages: OGGPage[];
  /**
   * The bytes at the end of the buffer that may be the beginning of a page
   * (an incomplete page, or a prefix of the "OggS" capture pattern).
   * Empty when the buffer ends exactly at a page boundary.
   */
  rest: Buffer;
  /** Whether the file is incomplete (`rest` is not empty) or not. */
  isIncomplete: boolean;
  /**
   * Byte ranges that were ignored because they are not valid Ogg pages
   * (garbage, wrong version, bad CRC). Parsing resynchronizes on the next
   * "OggS" capture pattern after each invalid range.
   */
  skipped: OGGSkippedRange[];
}

export interface BuildFileResult {
  filedata: Buffer;
  rest: Buffer;
}

export interface LibOptions {
  /** Whether to enable debug mode or not. */
  debug?: boolean;
}

// ---------------------------------------------------------------------------
// CRC32 (Ogg flavour: polynomial 0x04c11db7, no reflection, init 0, no final XOR)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) {
      r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    }
    table[i] = r >>> 0;
  }
  return table;
})();

const crcUpdate = (crc: number, byte: number): number =>
  ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]) >>> 0;

/**
 * Compute the CRC32 used by Ogg pages (polynomial 0x04c11db7, no reflection,
 * initial value 0, no final XOR) of `data[start:end]`.
 *
 * To compute the checksum of a page, its checksum field (bytes 22 to 25) must be zeroed.
 *
 * @param data The bytes to checksum.
 * @param start Offset of the first byte to checksum (default: 0).
 * @param end Offset after the last byte to checksum (default: `data.length`).
 * @returns The checksum, as an unsigned 32-bit integer.
 */
export const crc32 = (data: Uint8Array, start = 0, end = data.length): number => {
  let crc = 0;
  for (let i = start; i < end; i++) {
    crc = crcUpdate(crc, data[i]);
  }
  return crc;
};

/** CRC of the page at `data[start:end]`, computed as if its checksum field was zero. */
const pageChecksum = (data: Uint8Array, start: number, end: number): number => {
  let crc = 0;
  for (let i = start; i < end; i++) {
    const offset = i - start;
    crc = crcUpdate(crc, offset >= 22 && offset < 26 ? 0 : data[i]);
  }
  return crc;
};

// ---------------------------------------------------------------------------
// Low level helpers (no Node.js specific Buffer methods: also works with the browser polyfill)
// ---------------------------------------------------------------------------

const readUInt32LE = (data: Uint8Array, offset: number): number =>
  (data[offset] | (data[offset + 1] << 8) | (data[offset + 2] << 16) | (data[offset + 3] << 24)) >>>
  0;

const readInt64LE = (data: Uint8Array, offset: number): bigint =>
  BigInt.asIntN(
    64,
    (BigInt(readUInt32LE(data, offset + 4)) << 32n) | BigInt(readUInt32LE(data, offset)),
  );

const hasCapturePattern = (data: Uint8Array, offset: number): boolean =>
  data[offset] === CAPTURE_PATTERN[0] &&
  data[offset + 1] === CAPTURE_PATTERN[1] &&
  data[offset + 2] === CAPTURE_PATTERN[2] &&
  data[offset + 3] === CAPTURE_PATTERN[3];

/** Whether `data[offset:]` (shorter than 4 bytes) is a prefix of the capture pattern. */
const isCapturePatternPrefix = (data: Uint8Array, offset: number): boolean => {
  for (let i = offset; i < data.length; i++) {
    if (data[i] !== CAPTURE_PATTERN[i - offset]) {
      return false;
    }
  }
  return true;
};

const latin1 = (data: Uint8Array, start: number, end: number): string => {
  let result = "";
  for (let i = start; i < Math.min(end, data.length); i++) {
    result += String.fromCharCode(data[i]);
  }
  return result;
};

// ---------------------------------------------------------------------------
// Codec header detection
// ---------------------------------------------------------------------------

const packetType = (data: Uint8Array, start: number): OGGPageType => {
  const signature = latin1(data, start, start + 8);
  if (signature.startsWith("OpusHead")) {
    return "Opus Head";
  } else if (signature.startsWith("OpusTags")) {
    return "Opus Tags";
  } else if (signature.startsWith("\x01vorbis")) {
    return "Vorbis Identification Header";
  } else if (signature.startsWith("\x03vorbis")) {
    return "Vorbis Comment Header";
  } else if (signature.startsWith("\x05vorbis")) {
    return "Vorbis Setup Header";
  } else if (signature.startsWith("\x80theora")) {
    return "Theora Identification Header";
  } else if (signature.startsWith("\x81theora")) {
    return "Theora Comment Header";
  } else if (signature.startsWith("\x82theora")) {
    return "Theora Setup Header";
  } else if (signature.startsWith("Speex   ")) {
    return "Speex Audio";
  }
  return "Unknown";
};

/**
 * Number of header packets of a logical stream, from its first packet.
 * Returns -1 for unknown codecs.
 */
const headerPacketCount = (type: OGGPageType, data: Uint8Array, start: number): number => {
  switch (type) {
    case "Opus Head":
      return 2;
    case "Vorbis Identification Header":
    case "Theora Identification Header":
      return 3;
    case "Speex Audio": {
      // Speex header packet: `extra_headers` is a uint32 at offset 76.
      const extraHeaders = start + 80 <= data.length ? readUInt32LE(data, start + 76) : 0;
      return 2 + (extraHeaders <= MAX_SEGMENTS_PER_PAGE ? extraHeaders : 0);
    }
    default:
      return -1;
  }
};

interface StreamHeaderState {
  /** Number of header packets still expected (-1: unknown codec). */
  remaining: number;
  /** Type of the header packet that is currently being read. */
  currentType: OGGPageType;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

type ReadPageResult =
  | { status: "page"; size: number; headerSize: number }
  | { status: "incomplete" }
  | { status: "invalid"; reason: OGGSkipReason };

const readPageAt = (data: Uint8Array, position: number): ReadPageResult => {
  const available = data.length - position;
  if (available < 4) {
    return isCapturePatternPrefix(data, position)
      ? { status: "incomplete" }
      : { status: "invalid", reason: "invalid-capture-pattern" };
  }
  if (!hasCapturePattern(data, position)) {
    return { status: "invalid", reason: "invalid-capture-pattern" };
  }
  if (available > 4 && data[position + 4] !== 0) {
    return { status: "invalid", reason: "unsupported-version" };
  }
  if (available < OGG_FIXED_HEADER_SIZE) {
    return { status: "incomplete" };
  }

  // Last byte of the fixed header indicates the number of segments in the page
  const pageSegments = data[position + OGG_FIXED_HEADER_SIZE - 1];
  const headerSize = OGG_FIXED_HEADER_SIZE + pageSegments;
  if (available < headerSize) {
    // The buffer ends inside the segment table
    return { status: "incomplete" };
  }

  // Each entry in the segment table indicates the length of a segment in the page.
  let size = headerSize;
  for (let i = 0; i < pageSegments; i++) {
    size += data[position + OGG_FIXED_HEADER_SIZE + i];
  }
  if (available < size) {
    return { status: "incomplete" };
  }

  if (pageChecksum(data, position, position + size) !== readUInt32LE(data, position + 22)) {
    return { status: "invalid", reason: "crc-mismatch" };
  }

  return { status: "page", size, headerSize };
};

const findCapturePattern = (data: Uint8Array, from: number): number => {
  for (let i = from; i + 4 <= data.length; i++) {
    if (hasCapturePattern(data, i)) {
      return i;
    }
  }
  return -1;
};

/**
 * Parse a OGG file from a Buffer.
 *
 * Only pages with a valid structure and CRC are returned. Invalid bytes are
 * reported in `skipped` and parsing resumes at the next "OggS" capture
 * pattern. A possibly incomplete page at the end of the buffer is returned in
 * `rest` (and `isIncomplete` is set): it can be completed by prepending it to
 * the next chunk of data. This function never throws on malformed input.
 *
 * @param fileBuffer The file to parse as a Buffer.
 * @returns The parsed file.
 */
export const parse = (fileBuffer: Buffer): OGGParsedFile => {
  let position = 0;
  let isIncomplete = false;
  const oggPages: OGGPage[] = [];
  const skipped: OGGSkippedRange[] = [];
  const streams = new Map<number, StreamHeaderState>();

  while (position < fileBuffer.length) {
    const result = readPageAt(fileBuffer, position);

    if (result.status === "incomplete") {
      isIncomplete = true;
      break;
    }

    if (result.status === "invalid") {
      // Resynchronize on the next capture pattern.
      let next = findCapturePattern(fileBuffer, position + 1);
      if (next === -1) {
        // Keep a trailing prefix of the capture pattern: it may be completed by the next chunk.
        next = fileBuffer.length;
        for (let i = Math.max(position + 1, fileBuffer.length - 3); i < fileBuffer.length; i++) {
          if (isCapturePatternPrefix(fileBuffer, i)) {
            next = i;
            break;
          }
        }
      }
      skipped.push({ offset: position, length: next - position, reason: result.reason });
      position = next;
      continue;
    }

    const { size: pageSize, headerSize } = result;
    const pageData = fileBuffer.slice(position, position + pageSize);
    const headerType = pageData[5];
    const serialNumber = readUInt32LE(pageData, 14);
    const segmentTable = Array.from(pageData.slice(OGG_FIXED_HEADER_SIZE, headerSize));
    const isContinued = (headerType & HEADER_TYPE_CONTINUED) !== 0;

    let type: OGGPageType = "Unknown";
    let isMetadata = false;
    if (headerType & HEADER_TYPE_BOS) {
      const firstType = packetType(pageData, headerSize);
      streams.set(serialNumber, {
        remaining: headerPacketCount(firstType, pageData, headerSize),
        currentType: firstType,
      });
    }
    const stream = streams.get(serialNumber);

    if (stream && stream.remaining > 0) {
      // Header pages of a known codec: count the header packets.
      isMetadata = true;
      type = isContinued ? stream.currentType : packetType(pageData, headerSize);
      let packetStart = headerSize;
      let segmentOffset = headerSize;
      let inContinuedPacket = isContinued;
      for (const lacing of segmentTable) {
        segmentOffset += lacing;
        if (lacing < 255) {
          if (!inContinuedPacket) {
            stream.currentType = packetType(pageData, packetStart);
          }
          inContinuedPacket = false;
          stream.remaining -= 1;
          packetStart = segmentOffset;
        }
      }
      if (!inContinuedPacket && packetStart < pageSize) {
        // A header packet starts on this page and continues on the next one.
        stream.currentType = packetType(pageData, packetStart);
      }
      if (type === "Unknown") {
        type = stream.currentType;
      }
      stream.remaining = Math.max(stream.remaining, 0);
    } else if (!stream || stream.remaining < 0) {
      // Unknown stream (no BOS page seen) or codec: detect headers by their signature.
      type = isContinued ? "Unknown" : packetType(pageData, headerSize);
      isMetadata = type !== "Unknown";
    }

    oggPages.push({
      type,
      isMetadata,
      content: pageData,
      length: pageSize,
      offset: position,
      headerType,
      granulePosition: readInt64LE(pageData, 6),
      serialNumber,
      sequenceNumber: readUInt32LE(pageData, 18),
      checksum: readUInt32LE(pageData, 22),
      segmentTable,
    });

    position += pageSize;
  }

  return {
    pages: oggPages,
    rest: fileBuffer.slice(position),
    isIncomplete,
    skipped,
  };
};

/**
 * Build a OGG file from the given data.
 * If the data is not complete, the rest of the file will be returned in the `rest` property.
 * If the data is complete, the rest will be empty.
 *
 * `data` should be the result of `parse(Buffer.concat([context.rest, chunk]))`: the
 * incomplete trailing page of the context is not inserted again.
 *
 * @param data The data to build the file from.
 * @param context The context to use to build the file, usually the previous parsed chunk.
 * @returns The built file and the rest of the file.
 */
export const buildFile = (data: OGGParsedFile, context?: OGGParsedFile): BuildFileResult => {
  const { pages: currentPages, rest } = data;
  const { pages: firstPages } = context || {
    pages: [],
  };
  const currentMetadataPages = currentPages
    .filter((page) => page.isMetadata)
    .map((page) => page.content);
  const currentDataPages = currentPages
    .filter((page) => !page.isMetadata)
    .map((page) => page.content);
  const firstMetadataPages = firstPages
    .filter((page) => page.isMetadata)
    .map((page) => page.content);

  const metadataPages = Buffer.concat([...firstMetadataPages, ...currentMetadataPages]);

  if (metadataPages.length === 0) {
    throw new Error("Missing metadata pages");
  }

  const filedata = Buffer.concat([metadataPages, ...currentDataPages]);

  return { filedata, rest };
};

/**
 * Fix a OGG file using the previous chunk.
 * The previous chunk should be a sane chunk.
 * It should be the one that is right before the broken chunk.
 *
 * The incomplete trailing page of the output (if any) is kept at its end,
 * so that the output can be used as the previous chunk of the next call.
 *
 * @param prevChunk Content of the previous (sane) chunk.
 * @param brokenChunk Content of the broken chunk.
 * @param options Options.
 * @returns The fixed chunk.
 */
export const fix = (prevChunk: Buffer, brokenChunk: Buffer, options?: LibOptions): Buffer => {
  const { debug } = options || {};

  const parsedPrevChunk = parse(prevChunk);
  const prevChunkRest = parsedPrevChunk.rest || Buffer.from([]);
  const brokenChunkMerge = Buffer.concat([prevChunkRest, brokenChunk]);
  const parsedBrokenChunk = parse(brokenChunkMerge);
  const { filedata, rest } = buildFile(parsedBrokenChunk, parsedPrevChunk);

  if (debug) {
    for (const { offset, length, reason } of parsedBrokenChunk.skipped) {
      console.debug(`Skipped ${length} bytes at offset ${offset}: ${reason}`);
    }
  }

  return Buffer.concat([filedata, rest]);
};

export { utils, Buffer };
