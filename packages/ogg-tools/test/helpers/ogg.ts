/**
 * Test helpers to craft and inspect Ogg streams.
 *
 * Everything here is intentionally independent from the library under test
 * (own CRC implementation, own strict reader) so that the library output is
 * checked against a second implementation.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const FLAG_CONTINUED = 0x01;
export const FLAG_BOS = 0x02;
export const FLAG_EOS = 0x04;
export const NO_GRANULE = -1n;

/** Bitwise (table-less) Ogg CRC32: polynomial 0x04c11db7, no reflection, init 0. */
export const crc32Bitwise = (data: Uint8Array): number => {
  let crc = 0;
  for (const byte of data) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
    }
  }
  return crc >>> 0;
};

export interface PageSpec {
  /** Header type flags (FLAG_CONTINUED | FLAG_BOS | FLAG_EOS). */
  flags?: number;
  granule?: bigint;
  serial?: number;
  sequence?: number;
  /** Lacing values; defaults to the lacing of a single finished packet of `body`. */
  lacing?: number[];
  body?: Uint8Array;
  /** Stream structure version (must be 0 to be valid). */
  version?: number;
  /** Store a wrong checksum. */
  badCrc?: boolean;
}

/** Lacing values of a packet of `length` bytes (all 255 if the packet does not end here). */
export const packetLacing = (length: number, finished = true): number[] => {
  const lacing = Array.from({ length: Math.floor(length / 255) }, () => 255);
  if (finished) {
    lacing.push(length % 255);
  } else if (length % 255 !== 0) {
    throw new Error("An unfinished packet fragment must be a multiple of 255 bytes");
  }
  return lacing;
};

/** Build a single Ogg page. */
export const buildPage = (spec: PageSpec): Buffer => {
  const body = spec.body ?? new Uint8Array(0);
  const lacing = spec.lacing ?? packetLacing(body.length);
  if (lacing.length > 255) {
    throw new Error("Too many segments");
  }
  const page = Buffer.alloc(27 + lacing.length + body.length);
  page.write("OggS", 0, "latin1");
  page[4] = spec.version ?? 0;
  page[5] = spec.flags ?? 0;
  page.writeBigInt64LE(spec.granule ?? 0n, 6);
  page.writeUInt32LE(spec.serial ?? 0x1234abcd, 14);
  page.writeUInt32LE(spec.sequence ?? 0, 18);
  page[26] = lacing.length;
  Buffer.from(lacing).copy(page, 27);
  Buffer.from(body).copy(page, 27 + lacing.length);
  const crc = crc32Bitwise(page);
  page.writeUInt32LE(spec.badCrc ? (crc ^ 0xdeadbeef) >>> 0 : crc, 22);
  return page;
};

// ---------------------------------------------------------------------------
// Synthetic Opus streams
// ---------------------------------------------------------------------------

export const PRE_SKIP = 312;
/** Samples per synthetic audio packet (TOC 0xf8: CELT, 20 ms, 1 frame). */
export const SAMPLES_PER_PACKET = 960;

export const opusHead = (): Buffer => {
  const head = Buffer.alloc(19);
  head.write("OpusHead", 0, "latin1");
  head[8] = 1; // version
  head[9] = 1; // channels
  head.writeUInt16LE(PRE_SKIP, 10);
  head.writeUInt32LE(48000, 12);
  return head;
};

export const opusTags = (vendor = "ogg-tools tests", padding = 0): Buffer => {
  const tags = Buffer.alloc(8 + 4 + vendor.length + 4 + padding);
  tags.write("OpusTags", 0, "latin1");
  tags.writeUInt32LE(vendor.length, 8);
  tags.write(vendor, 12, "latin1");
  return tags;
};

/** Deterministic pseudo random generator (mulberry32). */
export const random = (seed: number) => {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** A distinct synthetic Opus packet (20 ms CELT frame) of `size` bytes. */
export const audioPacket = (index: number, size: number): Buffer => {
  const rand = random(index + 1);
  const packet = Buffer.alloc(size);
  for (let i = 0; i < size; i++) {
    packet[i] = Math.floor(rand() * 256);
  }
  packet[0] = 0xf8;
  if (size >= 3) {
    packet.writeUInt16BE(index & 0xffff, 1);
  }
  return packet;
};

export interface PaginateOptions {
  serial?: number;
  firstSequence?: number;
  /** Maximum number of segments per page (small values force packets to span pages). */
  maxSegments?: number;
  /** Granule position before the first packet. */
  granuleStart?: bigint;
  /** Samples of each packet (for granule positions). */
  samplesPerPacket?: number;
  bos?: boolean;
  eos?: boolean;
}

/** Split packets into pages, like an Ogg muxer would (packets may span pages). */
export const paginate = (packets: Uint8Array[], options: PaginateOptions = {}): Buffer[] => {
  const maxSegments = options.maxSegments ?? 255;
  const samplesPerPacket = BigInt(options.samplesPerPacket ?? SAMPLES_PER_PACKET);
  const segments: { data: Uint8Array; lacing: number; endsPacket: boolean }[] = [];
  for (const packet of packets) {
    const lacing = packetLacing(packet.length);
    let offset = 0;
    lacing.forEach((value, i) => {
      segments.push({
        data: packet.subarray(offset, offset + value),
        lacing: value,
        endsPacket: i === lacing.length - 1,
      });
      offset += value;
    });
  }

  const pages: Buffer[] = [];
  let granule = options.granuleStart ?? 0n;
  let continued = false;
  for (let start = 0; start < segments.length; start += maxSegments) {
    const pageSegments = segments.slice(start, start + maxSegments);
    const finished = pageSegments.filter((segment) => segment.endsPacket).length;
    granule += BigInt(finished) * samplesPerPacket;
    const isFirst = start === 0;
    const isLast = start + maxSegments >= segments.length;
    pages.push(
      buildPage({
        flags:
          (continued ? FLAG_CONTINUED : 0) |
          (isFirst && options.bos ? FLAG_BOS : 0) |
          (isLast && options.eos ? FLAG_EOS : 0),
        granule: finished > 0 ? granule : NO_GRANULE,
        serial: options.serial,
        sequence: (options.firstSequence ?? 0) + pages.length,
        lacing: pageSegments.map((segment) => segment.lacing),
        body: Buffer.concat(pageSegments.map((segment) => segment.data)),
      }),
    );
    continued = !pageSegments[pageSegments.length - 1].endsPacket;
  }
  return pages;
};

export interface SyntheticStream {
  data: Buffer;
  pages: Buffer[];
  headerPages: Buffer[];
  audioPackets: Buffer[];
}

/** A complete synthetic Ogg Opus stream. */
export const opusStream = (
  options: {
    packets?: number;
    /** Size of each packet; defaults to sizes between 1 and 700 bytes. */
    packetSize?: (index: number) => number;
    maxSegments?: number;
    serial?: number;
    tagsPadding?: number;
    /** Maximum number of segments per OpusTags page. */
    tagsMaxSegments?: number;
    eos?: boolean;
  } = {},
): SyntheticStream => {
  const serial = options.serial ?? 0x1234abcd;
  const count = options.packets ?? 40;
  const packetSize = options.packetSize ?? ((i: number) => 1 + ((i * 97) % 700));
  const audioPackets = Array.from({ length: count }, (_, i) => audioPacket(i, packetSize(i)));
  const headerPages = [
    buildPage({ flags: FLAG_BOS, serial, sequence: 0, body: opusHead() }),
    ...paginate([opusTags("ogg-tools tests", options.tagsPadding ?? 0)], {
      serial,
      firstSequence: 1,
      maxSegments: options.tagsMaxSegments ?? 255,
      granuleStart: 0n,
      samplesPerPacket: 0,
    }),
  ];
  const audioPages = paginate(audioPackets, {
    serial,
    firstSequence: headerPages.length,
    maxSegments: options.maxSegments ?? 12,
    eos: options.eos ?? true,
  });
  const pages = [...headerPages, ...audioPages];
  return { data: Buffer.concat(pages), pages, headerPages, audioPackets };
};

// ---------------------------------------------------------------------------
// Strict reader
// ---------------------------------------------------------------------------

export interface ReadPage {
  offset: number;
  length: number;
  version: number;
  flags: number;
  granule: bigint;
  serial: number;
  sequence: number;
  lacing: number[];
  body: Buffer;
  crcOk: boolean;
}

export interface ReadResult {
  pages: ReadPage[];
  /** Offset of the first byte that is not part of a complete page. */
  end: number;
  /** Whether the bytes after `end` are a strict prefix of a page (an incomplete page). */
  trailingIsPagePrefix: boolean;
}

/**
 * Read consecutive pages from the start of `data`, stopping at the first
 * position that does not hold a complete page. Never resynchronizes.
 */
export const readPages = (data: Buffer): ReadResult => {
  const pages: ReadPage[] = [];
  let offset = 0;
  while (offset + 27 <= data.length && data.toString("latin1", offset, offset + 4) === "OggS") {
    const count = data[offset + 26];
    if (offset + 27 + count > data.length) {
      break;
    }
    const lacing = Array.from(data.subarray(offset + 27, offset + 27 + count));
    const length = 27 + count + lacing.reduce((a, b) => a + b, 0);
    if (offset + length > data.length) {
      break;
    }
    const raw = Buffer.from(data.subarray(offset, offset + length));
    const stored = raw.readUInt32LE(22);
    raw.writeUInt32LE(0, 22);
    pages.push({
      offset,
      length,
      version: raw[4],
      flags: raw[5],
      granule: raw.readBigInt64LE(6),
      serial: raw.readUInt32LE(14),
      sequence: raw.readUInt32LE(18),
      lacing,
      body: raw.subarray(27 + count),
      crcOk: crc32Bitwise(raw) === stored,
    });
    offset += length;
  }
  const trailing = data.subarray(offset);
  return { pages, end: offset, trailingIsPagePrefix: isPagePrefix(trailing) };
};

/** Whether `data` could be the beginning of an Ogg page (but not a complete one). */
export const isPagePrefix = (data: Uint8Array): boolean => {
  const capture = Buffer.from("OggS", "latin1");
  for (let i = 0; i < Math.min(4, data.length); i++) {
    if (data[i] !== capture[i]) {
      return false;
    }
  }
  return data.length === 0 || data.length < 27 || data[4] === 0;
};

export interface Packet {
  data: Buffer;
  /** Index of the page on which the packet ends. */
  page: number;
}

/**
 * Reassemble packets like libogg: a continued packet whose beginning is missing
 * is dropped, as is a packet interrupted by a non-continued page, and a packet
 * not finished at the end.
 */
export const readPackets = (pages: ReadPage[]): Packet[] => {
  const packets: Packet[] = [];
  let current: Buffer[] | null = null;
  pages.forEach((page, index) => {
    const continued = (page.flags & FLAG_CONTINUED) !== 0;
    let orphan = continued && current === null;
    if (!continued) {
      current = null;
    }
    let offset = 0;
    for (const value of page.lacing) {
      const segment = page.body.subarray(offset, offset + value);
      offset += value;
      if (orphan) {
        orphan = value === 255;
        continue;
      }
      current = current ?? [];
      current.push(segment);
      if (value < 255) {
        packets.push({ data: Buffer.concat(current), page: index });
        current = null;
      }
    }
  });
  return packets;
};

/** Number of 48 kHz samples of an Opus packet (RFC 6716 section 3.1). */
export const opusSamples = (packet: Uint8Array): number => {
  const config = packet[0] >> 3;
  const frameSize =
    config < 12
      ? [480, 960, 1920, 2880][config & 3]
      : config < 16
        ? [480, 960][config & 1]
        : [120, 240, 480, 960][config & 3];
  const code = packet[0] & 3;
  const frames = code === 0 ? 1 : code === 3 ? packet[1] & 0x3f : 2;
  return frames * frameSize;
};

export interface OpusFile {
  read: ReadResult;
  headerPackets: Packet[];
  audioPackets: Packet[];
}

/** Read an Ogg Opus buffer: the first two packets are the headers. */
export const readOpus = (data: Buffer): OpusFile => {
  const read = readPages(data);
  const packets = readPackets(read.pages);
  return { read, headerPackets: packets.slice(0, 2), audioPackets: packets.slice(2) };
};

/** Re-paginate a real stream with tiny pages, so that packets span pages. */
export const repaginate = (data: Buffer, maxSegments: number): Buffer => {
  const { read, headerPackets, audioPackets } = readOpus(data);
  const headersEnd = read.pages[headerPackets[1].page + 1].offset;
  const samples = audioPackets.map((packet) => opusSamples(packet.data));
  if (!samples.every((value) => value === samples[0])) {
    throw new Error("Constant packet duration expected");
  }
  const pages = paginate(
    audioPackets.map((packet) => packet.data),
    {
      serial: read.pages[0].serial,
      firstSequence: headerPackets[1].page + 1,
      maxSegments,
      samplesPerPacket: samples[0],
      eos: true,
    },
  );
  return Buffer.concat([data.subarray(0, headersEnd), ...pages]);
};

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

export const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");

export const loadFixture = (name: string): Buffer => readFileSync(join(fixturesDir, name));

/** Raw chunks emitted by Firefox's MediaRecorder, in order. */
export const firefoxChunks = (): Buffer[] =>
  readdirSync(fixturesDir)
    .filter((name) => name.startsWith("firefox-chunk-") && name.endsWith(".ogg"))
    .sort()
    .map(loadFixture);

/** Split `data` at the given offsets (sorted, duplicates and out of range values ignored). */
export const splitAt = (data: Buffer, offsets: number[]): Buffer[] => {
  const cuts = [...new Set(offsets.filter((o) => o > 0 && o < data.length))].sort((a, b) => a - b);
  const chunks: Buffer[] = [];
  let start = 0;
  for (const cut of [...cuts, data.length]) {
    chunks.push(data.subarray(start, cut));
    start = cut;
  }
  return chunks;
};
