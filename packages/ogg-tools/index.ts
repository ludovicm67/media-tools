import { Buffer, utils } from "@ludovicm67/media-tools-utils";

const OGG_FIXED_HEADER_SIZE = 27; // Fixed part of the OGG page header
const MAX_SEGMENTS_PER_PAGE = 255;
const CAPTURE_PATTERN = [0x4f, 0x67, 0x67, 0x53]; // "OggS"

const HEADER_TYPE_CONTINUED = 0x01;
const HEADER_TYPE_BOS = 0x02;
const HEADER_TYPE_EOS = 0x04;

/** Granule position meaning "no packet finishes on this page". */
const NO_GRANULE = -1n;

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

/**
 * A page as accepted by `buildFile`: like `OGGPage`, but its content can be any `Uint8Array`.
 */
export interface OGGPageInput extends Omit<OGGPage, "content"> {
  /** The content of the page (header + segment table + body). */
  content: Uint8Array;
}

/**
 * Parsed data as accepted by `buildFile`: like `OGGParsedFile` (the result of `parse`), but the
 * page contents and `rest` can be any `Uint8Array`.
 */
export interface OGGParsedFileInput extends Omit<OGGParsedFile, "pages" | "rest"> {
  /** The valid pages of the file, in order. */
  pages: OGGPageInput[];
  /** The bytes at the end of the buffer that may be the beginning of a page. */
  rest: Uint8Array;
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

/** Get a `Buffer` view of the given bytes, without copying them. */
const toBuffer = (bytes: Uint8Array): Buffer =>
  Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);

const readUInt32LE = (data: Uint8Array, offset: number): number =>
  (data[offset] | (data[offset + 1] << 8) | (data[offset + 2] << 16) | (data[offset + 3] << 24)) >>>
  0;

const writeUInt32LE = (data: Uint8Array, offset: number, value: number): void => {
  data[offset] = value & 0xff;
  data[offset + 1] = (value >>> 8) & 0xff;
  data[offset + 2] = (value >>> 16) & 0xff;
  data[offset + 3] = (value >>> 24) & 0xff;
};

const readInt64LE = (data: Uint8Array, offset: number): bigint =>
  BigInt.asIntN(
    64,
    (BigInt(readUInt32LE(data, offset + 4)) << 32n) | BigInt(readUInt32LE(data, offset)),
  );

const writeInt64LE = (data: Uint8Array, offset: number, value: bigint): void => {
  const unsigned = BigInt.asUintN(64, value);
  writeUInt32LE(data, offset, Number(unsigned & 0xffffffffn));
  writeUInt32LE(data, offset + 4, Number(unsigned >> 32n));
};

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
 * @param data The file to parse (a `Buffer` or any `Uint8Array`).
 * @returns The parsed file.
 */
export const parse = (data: Uint8Array): OGGParsedFile => {
  const fileBuffer = toBuffer(data);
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

// ---------------------------------------------------------------------------
// Page rewriting
// ---------------------------------------------------------------------------

/** A page that can be rewritten before being serialized. */
interface EditablePage {
  headerType: number;
  granulePosition: bigint;
  serialNumber: number;
  sequenceNumber: number;
  segmentTable: number[];
  body: Uint8Array;
}

const toEditable = (page: OGGPageInput): EditablePage => ({
  headerType: page.headerType,
  granulePosition: page.granulePosition,
  serialNumber: page.serialNumber,
  sequenceNumber: page.sequenceNumber,
  segmentTable: [...page.segmentTable],
  body: page.content.slice(OGG_FIXED_HEADER_SIZE + page.segmentTable.length),
});

const serializePage = (page: EditablePage): Buffer => {
  const headerSize = OGG_FIXED_HEADER_SIZE + page.segmentTable.length;
  const data = Buffer.alloc(headerSize + page.body.length);
  CAPTURE_PATTERN.forEach((byte, i) => {
    data[i] = byte;
  });
  data[4] = 0; // version
  data[5] = page.headerType;
  writeInt64LE(data, 6, page.granulePosition);
  writeUInt32LE(data, 14, page.serialNumber);
  writeUInt32LE(data, 18, page.sequenceNumber);
  data[26] = page.segmentTable.length;
  page.segmentTable.forEach((lacing, i) => {
    data[OGG_FIXED_HEADER_SIZE + i] = lacing;
  });
  data.set(page.body, headerSize);
  writeUInt32LE(data, 22, pageChecksum(data, 0, data.length));
  return data;
};

interface CollectedPackets {
  /** Complete packets, with the index of the page on which each one finishes. */
  packets: { data: Uint8Array; endPage: number }[];
  /** Bytes of the last packet if it is not finished at the end of the pages. */
  pending: Uint8Array | null;
}

/**
 * Reassemble packets like a decoder (libogg) would: a continued packet without
 * its beginning is ignored, and so is a packet interrupted by a page that is
 * not flagged as continued.
 */
const collectPackets = (pages: EditablePage[]): CollectedPackets => {
  const packets: CollectedPackets["packets"] = [];
  let current: Uint8Array[] | null = null;
  pages.forEach((page, pageIndex) => {
    const isContinued = (page.headerType & HEADER_TYPE_CONTINUED) !== 0;
    let skipOrphan = isContinued && current === null;
    if (!isContinued) {
      current = null;
    }
    let offset = 0;
    for (const lacing of page.segmentTable) {
      const segment = page.body.slice(offset, offset + lacing);
      offset += lacing;
      if (skipOrphan) {
        skipOrphan = lacing === 255;
        continue;
      }
      current = current ?? [];
      current.push(segment);
      if (lacing < 255) {
        packets.push({ data: Buffer.concat(current), endPage: pageIndex });
        current = null;
      }
    }
  });
  const pending = current as Uint8Array[] | null;
  return { packets, pending: pending ? Buffer.concat(pending) : null };
};

/**
 * Remove the leading segments of a packet whose beginning is missing:
 * decoders would ignore them anyway.
 *
 * @returns The number of removed bytes.
 */
const stripOrphanContinuation = (pages: EditablePage[]): number => {
  let removed = 0;
  while (pages.length > 0 && pages[0].headerType & HEADER_TYPE_CONTINUED) {
    const page = pages[0];
    const end = page.segmentTable.findIndex((lacing) => lacing < 255);
    if (end === -1) {
      removed += page.body.length;
      pages.shift();
      continue;
    }
    const bytes = page.segmentTable.slice(0, end + 1).reduce((a, b) => a + b, 0);
    removed += bytes;
    page.segmentTable = page.segmentTable.slice(end + 1);
    page.body = page.body.slice(bytes);
    page.headerType &= ~HEADER_TYPE_CONTINUED;
    if (!page.segmentTable.some((lacing) => lacing < 255)) {
      page.granulePosition = NO_GRANULE;
    }
    if (page.segmentTable.length === 0) {
      pages.shift();
    }
    break;
  }
  return removed;
};

/** Build pages carrying the beginning of an unfinished packet (a multiple of 255 bytes). */
const carryPages = (fragment: Uint8Array, serialNumber: number): EditablePage[] => {
  const pages: EditablePage[] = [];
  const maxPageBody = MAX_SEGMENTS_PER_PAGE * 255;
  for (let offset = 0; offset < fragment.length; offset += maxPageBody) {
    const body = fragment.slice(offset, offset + maxPageBody);
    pages.push({
      headerType: offset === 0 ? 0 : HEADER_TYPE_CONTINUED,
      granulePosition: NO_GRANULE,
      serialNumber,
      sequenceNumber: 0,
      segmentTable: Array.from({ length: Math.ceil(body.length / 255) }, () => 255),
      body,
    });
  }
  return pages;
};

/**
 * Number of 48 kHz samples in an Opus packet (RFC 6716, section 3.1),
 * or `undefined` if the packet is invalid.
 */
const opusPacketSamples = (packet: Uint8Array): number | undefined => {
  if (packet.length < 1) {
    return undefined;
  }
  const toc = packet[0];
  const config = toc >> 3;
  let frameSize: number;
  if (config < 12) {
    frameSize = [480, 960, 1920, 2880][config & 3]; // SILK-only
  } else if (config < 16) {
    frameSize = [480, 960][config & 1]; // Hybrid
  } else {
    frameSize = [120, 240, 480, 960][config & 3]; // CELT-only
  }
  let frames: number;
  switch (toc & 3) {
    case 0:
      frames = 1;
      break;
    case 1:
    case 2:
      frames = 2;
      break;
    default:
      if (packet.length < 2) {
        return undefined;
      }
      frames = packet[1] & 0x3f;
  }
  const samples = frames * frameSize;
  // A packet can not hold more than 120 ms of audio.
  return frames > 0 && samples <= 5760 ? samples : undefined;
};

/**
 * Rebase the granule positions of Opus pages so that the output starts at 0,
 * as if it was a new stream (RFC 7845, section 4).
 */
const rebaseOpusGranules = (pages: EditablePage[]): void => {
  const firstGranulePage = pages.findIndex((page) => page.granulePosition !== NO_GRANULE);
  if (firstGranulePage === -1) {
    return;
  }
  let samples = 0n;
  for (const { data, endPage } of collectPackets(pages).packets) {
    if (endPage > firstGranulePage) {
      break;
    }
    const packetSamples = opusPacketSamples(data);
    if (packetSamples === undefined) {
      return; // Not an Opus stream we can understand: keep the granule positions.
    }
    samples += BigInt(packetSamples);
  }
  const shift = pages[firstGranulePage].granulePosition - samples;
  if (shift <= 0n) {
    return;
  }
  const granules = pages.map((page) =>
    page.granulePosition === NO_GRANULE ? NO_GRANULE : page.granulePosition - shift,
  );
  if (granules.some((granule) => granule !== NO_GRANULE && granule < 0n)) {
    return; // Non monotonic granule positions: leave them alone.
  }
  pages.forEach((page, i) => {
    page.granulePosition = granules[i];
  });
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const createLogger =
  (debug?: boolean) =>
  (...args: unknown[]): void => {
    if (debug) {
      console.debug("[ogg-tools]", ...args);
    }
  };

/**
 * Build a playable OGG file from parsed data, using the header pages of a context.
 *
 * `data` should be the result of `parse(Buffer.concat([context.rest, chunk]))`, so that
 * the incomplete trailing page of the context is completed by the beginning of the chunk.
 *
 * The output contains, in order:
 * - the header pages (OpusHead, OpusTags…) of the last logical stream of `context`;
 * - if the first page of `data` continues a packet started at the end of `context`,
 *   pages carrying the beginning of that packet;
 * - the pages of `data` belonging to that stream, with page sequence numbers following
 *   the header pages and recomputed CRCs; for Opus, granule positions are rebased so
 *   that the output starts at 0;
 * - if `data` starts a new logical stream (BOS page), the pages from there on, unchanged.
 *
 * The incomplete trailing page of `data` is returned in `rest`, not in `filedata`.
 *
 * @param data The data to build the file from.
 * @param context The context to use to build the file, usually the previous parsed chunk.
 * @param options Options.
 * @returns The built file and the rest of the data (incomplete trailing page).
 */
export const buildFile = (
  data: OGGParsedFileInput,
  context?: OGGParsedFileInput,
  options?: LibOptions,
): BuildFileResult => {
  const log = createLogger(options?.debug);
  const contextPages = context?.pages ?? [];

  // Header pages of the last logical stream started in the context.
  let streamStart = -1;
  contextPages.forEach((page, i) => {
    if (page.headerType & HEADER_TYPE_BOS) {
      streamStart = i;
    }
  });
  const serialNumber =
    streamStart >= 0
      ? contextPages[streamStart].serialNumber
      : contextPages.find((page) => page.isMetadata)?.serialNumber;
  const streamPages = contextPages
    .slice(Math.max(streamStart, 0))
    .filter((page) => page.serialNumber === serialNumber);
  const headerPages = streamPages.filter((page) => page.isMetadata);
  const contextDataPages = streamPages.filter((page) => !page.isMetadata);

  // Pages of data that continue the stream of the context, and pages starting a new stream.
  const bosIndex = data.pages.findIndex((page) => page.headerType & HEADER_TYPE_BOS);
  const newStreamPages = bosIndex === -1 ? [] : data.pages.slice(bosIndex);
  let candidatePages = (bosIndex === -1 ? data.pages : data.pages.slice(0, bosIndex)).filter(
    (page) => page.serialNumber === serialNumber,
  );

  // If the context ends inside the header pages, complete them with the first pages of data.
  if (headerPages.length > 0 && contextDataPages.length === 0) {
    const firstPage = headerPages[0];
    const expected = headerPacketCount(
      packetType(firstPage.content, OGG_FIXED_HEADER_SIZE + firstPage.segmentTable.length),
      firstPage.content,
      OGG_FIXED_HEADER_SIZE + firstPage.segmentTable.length,
    );
    const countPackets = (pages: OGGPageInput[]) =>
      pages.reduce((count, page) => count + page.segmentTable.filter((l) => l < 255).length, 0);
    let completed = countPackets(headerPages);
    while (expected > 0 && completed < expected && candidatePages.length > 0) {
      const page = candidatePages[0];
      candidatePages = candidatePages.slice(1);
      headerPages.push(page);
      completed += countPackets([page]);
    }
  }

  const continuationPages = candidatePages.filter((page) => {
    if (page.isMetadata) {
      log(`Dropping duplicate header page at offset ${page.offset} (${page.type})`);
    }
    return !page.isMetadata;
  });
  for (const page of data.pages.slice(0, bosIndex === -1 ? undefined : bosIndex)) {
    if (page.serialNumber !== serialNumber && headerPages.length > 0) {
      log(`Dropping page at offset ${page.offset} of another stream (serial ${page.serialNumber})`);
    }
  }

  if (headerPages.length === 0 || (continuationPages.length === 0 && newStreamPages.length > 0)) {
    if (newStreamPages.length === 0) {
      throw new Error("Missing metadata pages");
    }
    // `data` starts a new logical stream: it does not need the context.
    if (continuationPages.length > 0) {
      log(`Dropping ${continuationPages.length} page(s) that can not be fixed (no header pages)`);
    }
    return {
      filedata: Buffer.concat(newStreamPages.map((page) => page.content)),
      rest: toBuffer(data.rest),
    };
  }

  const pages = continuationPages.map(toEditable);
  const fragment = collectPackets(contextDataPages.map(toEditable)).pending;
  const continuesFragment =
    pages.length === 0 || (pages[0].headerType & HEADER_TYPE_CONTINUED) !== 0;
  if (fragment && fragment.length > 0 && continuesFragment && serialNumber !== undefined) {
    log(`Carrying over ${fragment.length} bytes of an unfinished packet`);
    pages.unshift(...carryPages(fragment, serialNumber));
  } else {
    const removed = stripOrphanContinuation(pages);
    if (removed > 0) {
      log(`Dropping ${removed} bytes of a packet whose beginning is missing`);
    }
  }

  let sequenceNumber = headerPages[headerPages.length - 1].sequenceNumber;
  for (const page of pages) {
    sequenceNumber = (sequenceNumber + 1) >>> 0;
    page.sequenceNumber = sequenceNumber;
  }
  if (headerPages[0].type === "Opus Head") {
    rebaseOpusGranules(pages);
  }

  const filedata = Buffer.concat([
    ...headerPages.map((page) => page.content),
    ...pages.map(serializePage),
    ...newStreamPages.map((page) => page.content),
  ]);

  return { filedata, rest: toBuffer(data.rest) };
};

/**
 * Fix a OGG chunk using the previous chunk, so that it can be played on its own.
 *
 * `prevChunk` is either the first chunk of the recording (which contains the
 * header pages) or the previous output of this function; `brokenChunk` is the
 * next raw chunk. This allows chaining: `prev = fix(prev, next)`.
 *
 * The output starts with the header pages from `prevChunk`, followed by the
 * pages of `brokenChunk` (the incomplete trailing page of `prevChunk` is
 * completed by the beginning of `brokenChunk`). If the output ends with an
 * incomplete page, it is kept at the very end of the output (decoders ignore
 * it) so that the next call can complete it.
 *
 * @param prevChunk Content of the previous chunk (first chunk or previous output).
 * @param brokenChunk Content of the broken chunk.
 * @param options Options.
 * @returns The fixed chunk.
 */
export const fix = (
  prevChunk: Uint8Array,
  brokenChunk: Uint8Array,
  options?: LibOptions,
): Buffer => {
  const log = createLogger(options?.debug);

  const parsedPrevChunk = parse(prevChunk);
  const brokenChunkMerge = Buffer.concat([parsedPrevChunk.rest, brokenChunk]);
  const parsedBrokenChunk = parse(brokenChunkMerge);
  for (const [name, parsed] of [
    ["previous chunk", parsedPrevChunk],
    ["broken chunk", parsedBrokenChunk],
  ] as const) {
    for (const { offset, length, reason } of parsed.skipped) {
      log(`Skipped ${length} bytes at offset ${offset} in ${name}: ${reason}`);
    }
  }

  const { filedata, rest } = buildFile(parsedBrokenChunk, parsedPrevChunk, options);
  if (rest.length > 0) {
    log(`Keeping ${rest.length} bytes of an incomplete page at the end`);
  }

  return Buffer.concat([filedata, rest]);
};

/**
 * Concatenate consecutive chunks of a single recording (as emitted by MediaRecorder).
 *
 * The chunks are validated: the result must contain exactly one logical stream,
 * starting with its header pages, without invalid data nor missing pages.
 * Merging separate recordings (or outputs of `fix`) is not supported and throws.
 *
 * @param chunks The chunks, in order.
 * @returns The concatenation of the chunks.
 */
export const merge = (chunks: readonly Uint8Array[]): Buffer => {
  const data = Buffer.concat(chunks);
  const chunkOf = (offset: number): number => {
    let end = 0;
    for (let i = 0; i < chunks.length; i++) {
      end += chunks[i].length;
      if (offset < end) {
        return i + 1;
      }
    }
    return chunks.length;
  };

  const { pages, skipped } = parse(data);
  if (skipped.length > 0) {
    const { offset, reason } = skipped[0];
    throw new Error(`Invalid data in chunk ${chunkOf(offset)} (${reason})`);
  }
  if (pages.length === 0 || !(pages[0].headerType & HEADER_TYPE_BOS)) {
    throw new Error("The first chunk must start with the stream header pages");
  }
  let previous = pages[0];
  for (const page of pages.slice(1)) {
    if (page.headerType & HEADER_TYPE_BOS || page.serialNumber !== pages[0].serialNumber) {
      throw new Error(
        `Chunk ${chunkOf(page.offset)} starts another logical stream: merging separate recordings is not supported`,
      );
    }
    if (page.sequenceNumber !== (previous.sequenceNumber + 1) >>> 0) {
      throw new Error(
        `Missing page(s) before chunk ${chunkOf(page.offset)}: chunks must be consecutive and in order`,
      );
    }
    if (previous.headerType & HEADER_TYPE_EOS) {
      throw new Error(`Chunk ${chunkOf(page.offset)} comes after the end of the stream`);
    }
    previous = page;
  }

  return data;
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
