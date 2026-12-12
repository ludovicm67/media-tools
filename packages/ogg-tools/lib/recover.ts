/**
 * Recover the audio of an Ogg chunk whose header pages are missing (for example a chunk of a
 * `MediaRecorder` recording whose first chunk was lost).
 */
import { Buffer } from "@ludovicm67/media-tools-utils";
import { crc32, parse, type OGGPage } from "../index.js";
import { readOpusPacket } from "./opus.js";

const FIXED_HEADER_SIZE = 27;
const FLAG_CONTINUED = 0x01;
const FLAG_BOS = 0x02;
const NO_GRANULE = -1n;
const OPUS_SAMPLE_RATE = 48000;

/** Default values used when an OpusHead has to be synthesized. */
const DEFAULT_PRE_SKIP = 312; // What Firefox (libopus) writes.
const DEFAULT_INPUT_SAMPLE_RATE = 48000;
const DEFAULT_VENDOR = "@ludovicm67/ogg-tools recover";

/** Values to use in a synthesized header, for what can not be read from the data. */
export interface RecoverHints {
  /**
   * Number of channels. Default: 2 if a packet is coded in stereo (TOC stereo flag),
   * 1 otherwise (a mono stream never has stereo packets, the reverse is not guaranteed).
   */
  channels?: number;
  /** OpusHead pre-skip, in 48 kHz samples. Default: 312 (like Firefox). */
  preSkip?: number;
  /** OpusHead input sample rate (informative only). Default: 48000. */
  inputSampleRate?: number;
  /** OpusHead output gain (Q7.8 dB). Default: 0. */
  outputGain?: number;
  /** OpusTags vendor string. */
  vendor?: string;
}

export interface RecoverOptions {
  /** Values to use in a synthesized header. */
  hints?: RecoverHints;
  /**
   * A "header donor": the first chunk (or any data starting with the header pages) of another
   * recording made with the same browser and settings. Its header pages are used instead of
   * synthesized ones; the pages of the chunk get the serial number of the donor.
   */
  header?: Uint8Array;
  /** Log what is done using `console.debug`. */
  debug?: boolean;
}

/** A logical stream (track) of the recovered file. */
export interface RecoveredTrack {
  /** Bitstream serial number (in the output). */
  id: number;
  type: "audio" | "video";
  /** "opus", or the codec of the header pages ("vorbis", …) when a header was found or given. */
  codec: string;
  channels?: number;
  /** Sample rate of the decoded audio (48000 for Opus). */
  sampleRate?: number;
  /** Number of recovered packets. */
  frames: number;
  /** Header fields that were read from the data of the chunk. */
  inferred: string[];
  /** Header fields that were guessed (defaults) or taken from the hints. */
  guessed: string[];
}

/** A logical stream of the chunk that is not in the output. */
export interface DroppedTrack {
  id: number;
  reason: string;
  /** Number of pages of the stream. */
  pages: number;
}

/** What `recover` did, and how much it had to guess. */
export interface RecoverReport {
  /** Where the header comes from: found in the chunk, taken from the donor, or synthesized. */
  header: "data" | "donor" | "synthesized";
  tracks: RecoveredTrack[];
  droppedTracks: DroppedTrack[];
  /** Bytes before the first usable page (resynchronization). */
  skippedBytes: number;
  /** Bytes after the first usable page that are not valid pages (garbage, bad CRC). */
  invalidBytes: number;
  /** Bytes of the incomplete page at the end of the chunk (dropped). */
  trailingBytes: number;
  /** Number of pages in the output, header pages included. */
  pages: number;
  /** Number of recovered packets (complete packets present in the chunk). */
  frames: number;
  /**
   * Number of packets that were dropped because they are incomplete: the end of a packet whose
   * beginning is in a previous chunk, a packet that continues in the next chunk, packets cut
   * by an invalid or missing page.
   */
  droppedFrames: number;
  /** Duration of the recovered packets, in seconds (Opus only, 0 otherwise). */
  duration: number;
  /** How likely the output is to play correctly. */
  confidence: "high" | "medium" | "low";
  /** What was done (informative). */
  notes: string[];
  /** What may go wrong. */
  warnings: string[];
}

export interface RecoverResult {
  /** The recovered file (header pages followed by the recovered pages). */
  data: Buffer;
  report: RecoverReport;
}

interface EditablePage {
  headerType: number;
  granulePosition: bigint;
  sequenceNumber: number;
  segmentTable: number[];
  body: Uint8Array;
}

const toBuffer = (data: Uint8Array): Buffer =>
  Buffer.isBuffer(data) ? (data as Buffer) : Buffer.from(data.buffer, data.byteOffset, data.length);

const toEditable = (page: OGGPage): EditablePage => ({
  headerType: page.headerType,
  granulePosition: page.granulePosition,
  sequenceNumber: page.sequenceNumber,
  segmentTable: [...page.segmentTable],
  body: page.content.subarray(FIXED_HEADER_SIZE + page.segmentTable.length),
});

const writeUInt32LE = (data: Uint8Array, offset: number, value: number): void => {
  data[offset] = value & 0xff;
  data[offset + 1] = (value >>> 8) & 0xff;
  data[offset + 2] = (value >>> 16) & 0xff;
  data[offset + 3] = (value >>> 24) & 0xff;
};

const serializePage = (page: EditablePage, serialNumber: number): Buffer => {
  const headerSize = FIXED_HEADER_SIZE + page.segmentTable.length;
  const data = Buffer.alloc(headerSize + page.body.length);
  data.set([0x4f, 0x67, 0x67, 0x53], 0); // "OggS", version 0
  data[5] = page.headerType;
  const granule = BigInt.asUintN(64, page.granulePosition);
  writeUInt32LE(data, 6, Number(granule & 0xffffffffn));
  writeUInt32LE(data, 10, Number(granule >> 32n));
  writeUInt32LE(data, 14, serialNumber);
  writeUInt32LE(data, 18, page.sequenceNumber);
  data[26] = page.segmentTable.length;
  data.set(page.segmentTable, FIXED_HEADER_SIZE);
  data.set(page.body, headerSize);
  writeUInt32LE(data, 22, crc32(data));
  return data;
};

/** Lacing values of a packet that fits in one page. */
const lacingOf = (length: number): number[] => [
  ...Array.from({ length: Math.floor(length / 255) }, () => 255),
  length % 255,
];

/** Complete packets of pages that start and end on packet boundaries, with their page index. */
const packetsOf = (pages: EditablePage[]): { data: Uint8Array; page: number }[] => {
  const packets: { data: Uint8Array; page: number }[] = [];
  let current: Uint8Array[] = [];
  pages.forEach((page, index) => {
    let offset = 0;
    for (const lacing of page.segmentTable) {
      current.push(page.body.subarray(offset, offset + lacing));
      offset += lacing;
      if (lacing < 255) {
        packets.push({ data: Buffer.concat(current), page: index });
        current = [];
      }
    }
  });
  return packets;
};

/**
 * Remove the beginning of a run of pages that continues a packet whose beginning is missing.
 *
 * @returns Whether something was removed.
 */
const stripLeadingContinuation = (run: EditablePage[]): boolean => {
  let removed = false;
  while (run.length > 0 && run[0].headerType & FLAG_CONTINUED) {
    removed = true;
    const page = run[0];
    const end = page.segmentTable.findIndex((lacing) => lacing < 255);
    if (end === -1) {
      run.shift();
      continue;
    }
    const bytes = page.segmentTable.slice(0, end + 1).reduce((a, b) => a + b, 0);
    page.segmentTable = page.segmentTable.slice(end + 1);
    page.body = page.body.subarray(bytes);
    page.headerType &= ~FLAG_CONTINUED;
    if (page.segmentTable.length === 0) {
      run.shift();
    }
    break;
  }
  return removed;
};

/**
 * Remove the end of a run of pages that holds the beginning of an unfinished packet.
 *
 * @returns Whether something was removed.
 */
const stripTrailingFragment = (run: EditablePage[]): boolean => {
  let removed = false;
  while (run.length > 0) {
    const page = run[run.length - 1];
    const table = page.segmentTable;
    if (table.length > 0 && table[table.length - 1] < 255) {
      break;
    }
    removed = true;
    let last = table.length - 1;
    while (last >= 0 && table[last] === 255) {
      last--;
    }
    if (last === -1) {
      run.pop();
      continue;
    }
    const bytes = table.slice(0, last + 1).reduce((a, b) => a + b, 0);
    page.segmentTable = table.slice(0, last + 1);
    page.body = page.body.subarray(0, bytes);
    break;
  }
  return removed;
};

interface HeaderSource {
  pages: OGGPage[];
  serialNumber: number;
  codec: string;
  channels?: number;
  preSkip?: number;
}

const CODEC_NAMES: Partial<Record<OGGPage["type"], string>> = {
  "Opus Head": "opus",
  "Vorbis Identification Header": "vorbis",
  "Theora Identification Header": "theora",
  "Speex Audio": "speex",
};

/** Number of header packets of a stream, from the type of its first header page. */
const HEADER_PACKETS: Partial<Record<OGGPage["type"], number>> = {
  "Opus Head": 2,
  "Vorbis Identification Header": 3,
  "Theora Identification Header": 3,
  "Speex Audio": 2,
};

/** Find the complete header pages of the first logical stream that starts in `pages`. */
const findHeader = (pages: OGGPage[]): HeaderSource | undefined => {
  for (const bos of pages.filter((page) => page.headerType & FLAG_BOS)) {
    const codec = CODEC_NAMES[bos.type];
    const expected = HEADER_PACKETS[bos.type];
    if (!codec || !expected) {
      continue;
    }
    const headerPages: OGGPage[] = [];
    let packets = 0;
    for (const page of pages.slice(pages.indexOf(bos))) {
      if (page.serialNumber !== bos.serialNumber) {
        continue;
      }
      if (packets >= expected || !page.isMetadata) {
        break;
      }
      headerPages.push(page);
      packets += page.segmentTable.filter((lacing) => lacing < 255).length;
    }
    if (packets < expected) {
      continue;
    }
    const head = bos.content.subarray(FIXED_HEADER_SIZE + bos.segmentTable.length);
    return {
      pages: headerPages,
      serialNumber: bos.serialNumber,
      codec,
      ...(codec === "opus" && head.length >= 19
        ? { channels: head[9], preSkip: head[10] | (head[11] << 8) }
        : {}),
    };
  }
  return undefined;
};

const opusHeadPacket = (channels: number, hints: RecoverHints): Buffer => {
  const head = Buffer.alloc(19);
  head.write("OpusHead", 0, "latin1");
  head[8] = 1; // version
  head[9] = channels;
  head.writeUInt16LE(hints.preSkip ?? DEFAULT_PRE_SKIP, 10);
  head.writeUInt32LE(hints.inputSampleRate ?? DEFAULT_INPUT_SAMPLE_RATE, 12);
  head.writeInt16LE(hints.outputGain ?? 0, 16);
  head[18] = 0; // channel mapping family 0: mono or stereo
  return head;
};

const opusTagsPacket = (vendor: string): Buffer => {
  const vendorBytes = Buffer.from(vendor, "utf8");
  const tags = Buffer.alloc(8 + 4 + vendorBytes.length + 4);
  tags.write("OpusTags", 0, "latin1");
  tags.writeUInt32LE(vendorBytes.length, 8);
  vendorBytes.copy(tags, 12);
  return tags; // no user comment
};

const validateHints = (hints: RecoverHints): void => {
  const check = (name: keyof RecoverHints, min: number, max: number) => {
    const value = hints[name];
    if (value !== undefined && (!Number.isInteger(value) || +value < min || +value > max)) {
      throw new RangeError(
        `Invalid hint ${name}: ${value} (expected an integer in [${min}, ${max}])`,
      );
    }
  };
  check("channels", 1, 2);
  check("preSkip", 0, 0xffff);
  check("inputSampleRate", 0, 0xffffffff);
  check("outputGain", -0x8000, 0x7fff);
};

/**
 * Recover the audio of an Ogg chunk without the first chunk of the recording (which holds the
 * header pages), so that what can be saved plays on its own.
 *
 * - The chunk is resynchronized on the first page with a valid CRC; invalid bytes are skipped.
 * - The pages of the logical stream with the most pages are kept (others are reported in
 *   `droppedTracks`); the end of a packet whose beginning is missing, a packet that is not
 *   finished at the end of the chunk, and packets cut by a missing or invalid page are dropped.
 * - The header pages are, in order of preference: the ones found in the chunk, the ones of the
 *   `header` donor (the pages of the chunk then get the serial number of the donor), or
 *   synthesized ones (Opus only): OpusHead with the channel count read from the TOC bytes of
 *   the packets, the pre-skip, input sample rate and output gain from the hints or the defaults
 *   (312, 48000, 0); OpusTags with a vendor string.
 * - Pages are renumbered, CRCs recomputed, and for Opus granule positions are rebased so that the
 *   output starts at 0.
 *
 * @param chunk The chunk to recover.
 * @param options Options.
 * @returns The recovered file and a report of what was inferred, guessed and dropped.
 * @throws {Error} If nothing can be recovered (no valid page, no complete packet), if the
 *   packets are not Opus packets and no header is available, or if the donor has no header.
 */
export const recover = (chunk: Uint8Array, options: RecoverOptions = {}): RecoverResult => {
  const log = (...args: unknown[]) => {
    if (options.debug) {
      console.debug("[ogg-tools] recover:", ...args);
    }
  };
  const hints = options.hints ?? {};
  validateHints(hints);
  const notes: string[] = [];
  const warnings: string[] = [];

  const parsed = parse(toBuffer(chunk));
  const ownHeader = findHeader(parsed.pages);
  let header: HeaderSource | undefined = ownHeader;
  let source: RecoverReport["header"] = "data";
  if (!header && options.header) {
    header = findHeader(parse(toBuffer(options.header)).pages);
    if (!header) {
      throw new Error(
        "The header donor does not contain the complete header pages of an Ogg stream",
      );
    }
    source = "donor";
  }

  // Choose the logical stream to recover.
  const candidates = parsed.pages.filter((page) =>
    ownHeader
      ? page.serialNumber === ownHeader.serialNumber &&
        page.offset >= ownHeader.pages[0].offset &&
        !ownHeader.pages.includes(page)
      : !page.isMetadata,
  );
  const pagesBySerial = new Map<number, OGGPage[]>();
  for (const page of candidates) {
    pagesBySerial.set(page.serialNumber, [...(pagesBySerial.get(page.serialNumber) ?? []), page]);
  }
  let streamSerial: number | undefined = ownHeader?.serialNumber;
  for (const [serial, pages] of pagesBySerial) {
    if (
      streamSerial === undefined ||
      pages.length > (pagesBySerial.get(streamSerial)?.length ?? 0)
    ) {
      streamSerial = serial;
    }
  }
  if (parsed.pages.length === 0) {
    throw new Error("Nothing to recover: no valid Ogg page found in the chunk");
  }
  const streamPages = streamSerial === undefined ? [] : (pagesBySerial.get(streamSerial) ?? []);
  const droppedTracks: DroppedTrack[] = [...pagesBySerial]
    .filter(([serial]) => serial !== streamSerial)
    .map(([id, pages]) => ({ id, pages: pages.length, reason: "another logical stream" }));

  // Byte accounting.
  const firstUsed = ownHeader?.pages[0] ?? streamPages[0];
  const skippedBytes = firstUsed ? firstUsed.offset : chunk.length - parsed.rest.length;
  const invalidBytes = parsed.skipped
    .filter((range) => range.offset >= skippedBytes)
    .reduce((total, range) => total + range.length, 0);
  const trailingBytes = parsed.rest.length;
  if (skippedBytes > 0) {
    notes.push(`Skipped ${skippedBytes} bytes before the first usable page`);
  }
  if (invalidBytes > 0) {
    warnings.push(`Ignored ${invalidBytes} bytes of invalid pages (garbage or bad CRC)`);
  }
  if (trailingBytes > 0) {
    notes.push(`Dropped the incomplete page at the end of the chunk (${trailingBytes} bytes)`);
  }

  // Split the pages into runs of consecutive pages, and drop the incomplete packets at the
  // boundaries of each run (a missing page breaks the packets that span it).
  const runs: EditablePage[][] = [];
  for (const page of streamPages) {
    const previous = runs.at(-1)?.at(-1);
    if (!previous || page.sequenceNumber !== (previous.sequenceNumber + 1) >>> 0) {
      if (previous) {
        warnings.push(`Missing page(s) before page ${page.sequenceNumber}: there is a gap`);
      }
      runs.push([]);
    }
    runs[runs.length - 1].push(toEditable(page));
  }
  let droppedFrames = 0;
  for (const run of runs) {
    if (stripLeadingContinuation(run)) {
      droppedFrames++;
    }
    if (stripTrailingFragment(run)) {
      droppedFrames++;
    }
  }
  if (droppedFrames > 0) {
    notes.push(`Dropped ${droppedFrames} incomplete packet(s)`);
  }
  const pages = runs.flat().filter((page) => page.segmentTable.length > 0);
  const packets = packetsOf(pages);
  if (packets.length === 0) {
    throw new Error("Nothing to recover: no complete packet found in the chunk");
  }

  // Describe the packets (Opus).
  const infos = packets.map((packet) => readOpusPacket(packet.data));
  const validOpus = infos.filter((info) => info !== undefined).length;
  const looksLikeOpus = validOpus === packets.length;
  const codec = header?.codec ?? "opus";
  if (!header && validOpus < packets.length) {
    throw new Error(
      `Can not synthesize a header: ${packets.length - validOpus} of ${packets.length} packets are not valid Opus packets (pass the \`header\` option with the header of another recording)`,
    );
  }
  if (codec === "opus" && !looksLikeOpus) {
    warnings.push(
      `${packets.length - validOpus} of ${packets.length} packets are not valid Opus packets`,
    );
  }
  const anyStereo = infos.some((info) => info?.stereo);
  const samples = infos.reduce((total, info) => total + (info?.samples ?? 0), 0);

  // Header pages.
  let headerPages: Buffer[];
  let serialNumber: number;
  let channels: number | undefined;
  let preSkip = 0;
  const inferred: string[] = [];
  const guessed: string[] = [];
  if (header) {
    serialNumber = header.serialNumber;
    headerPages = header.pages.map((page) => page.content);
    channels = header.channels;
    preSkip = header.preSkip ?? 0;
    if (source === "donor") {
      notes.push(`Used the ${headerPages.length} header page(s) of the donor`);
      if (streamSerial !== undefined && streamSerial !== serialNumber) {
        notes.push(
          `Rewrote the serial number of the pages from ${streamSerial} to the donor's ${serialNumber}`,
        );
      }
      if (codec === "opus" && channels === 1 && anyStereo) {
        warnings.push("The donor header is mono, but the chunk has stereo packets");
      }
    } else {
      notes.push("The chunk contains the header pages of the stream");
    }
  } else {
    serialNumber = streamSerial as number;
    channels = hints.channels ?? (anyStereo ? 2 : 1);
    preSkip = hints.preSkip ?? DEFAULT_PRE_SKIP;
    (hints.channels === undefined ? inferred : guessed).push("channels");
    inferred.push("codec", "serialNumber");
    guessed.push("preSkip", "inputSampleRate", "outputGain");
    const head = opusHeadPacket(channels, hints);
    const tags = opusTagsPacket(hints.vendor ?? DEFAULT_VENDOR);
    headerPages = [
      serializePage(
        {
          headerType: FLAG_BOS,
          granulePosition: 0n,
          sequenceNumber: 0,
          segmentTable: lacingOf(head.length),
          body: head,
        },
        serialNumber,
      ),
      serializePage(
        {
          headerType: 0,
          granulePosition: 0n,
          sequenceNumber: 1,
          segmentTable: lacingOf(tags.length),
          body: tags,
        },
        serialNumber,
      ),
    ];
    notes.push(
      `Synthesized the OpusHead (${channels} channel(s), pre-skip ${preSkip}) and OpusTags pages`,
    );
  }
  log(notes.join("; "));

  // Rebase the granule positions of Opus streams so that the output starts at 0.
  if (codec === "opus" && looksLikeOpus) {
    const firstGranulePage = pages.findIndex((page) => page.granulePosition !== NO_GRANULE);
    let before = 0n;
    for (let i = 0; i < packets.length && packets[i].page <= firstGranulePage; i++) {
      before += BigInt(infos[i]?.samples ?? 0);
    }
    const shift = firstGranulePage === -1 ? 0n : pages[firstGranulePage].granulePosition - before;
    let previous = 0n;
    const shifted = pages.map((page) => {
      if (page.granulePosition === NO_GRANULE) {
        return NO_GRANULE;
      }
      const granule = page.granulePosition - shift;
      const ok = granule >= previous;
      previous = granule;
      return ok ? granule : null;
    });
    if (shifted.every((granule) => granule !== null)) {
      pages.forEach((page, i) => {
        page.granulePosition = shifted[i] as bigint;
      });
    } else {
      // Not monotonic: recompute them from the packet durations.
      warnings.push("The granule positions were not monotonic: recomputed from the packets");
      let total = 0n;
      pages.forEach((page, index) => {
        const ending = packets.filter((packet) => packet.page === index);
        ending.forEach((packet) => {
          total += BigInt(readOpusPacket(packet.data)?.samples ?? 0);
        });
        page.granulePosition = ending.length > 0 ? total : NO_GRANULE;
      });
    }
    // RFC 7845: the granule position of the first page must not be smaller than the pre-skip.
    const first = pages.find((page) => page.granulePosition !== NO_GRANULE);
    if (first && first.granulePosition < BigInt(preSkip)) {
      const delta = BigInt(preSkip) - first.granulePosition;
      pages.forEach((page) => {
        if (page.granulePosition !== NO_GRANULE) {
          page.granulePosition += delta;
        }
      });
    }
  } else if (codec !== "opus") {
    warnings.push(`Granule positions of ${codec} streams are kept as is`);
  }

  // Renumber the pages after the header pages.
  const firstSequence = header ? header.pages[header.pages.length - 1].sequenceNumber + 1 : 2;
  const output = pages.map((page, i) => {
    page.sequenceNumber = (firstSequence + i) >>> 0;
    page.headerType &= ~FLAG_BOS;
    return serializePage(page, serialNumber);
  });

  if (droppedTracks.length > 0) {
    warnings.push(`Dropped ${droppedTracks.length} other logical stream(s)`);
  }
  // A synthesized OpusHead is fully determined by valid Opus packets (except for the pre-skip).
  let confidence: RecoverReport["confidence"] = warnings.length > 0 ? "medium" : "high";
  if (packets.length < 3 || (codec === "opus" && !looksLikeOpus)) {
    confidence = "low";
  }

  const report: RecoverReport = {
    header: header ? source : "synthesized",
    tracks: [
      {
        id: serialNumber,
        type: codec === "theora" ? "video" : "audio",
        codec,
        ...(channels !== undefined ? { channels } : {}),
        ...(codec === "opus" ? { sampleRate: OPUS_SAMPLE_RATE } : {}),
        frames: packets.length,
        inferred,
        guessed,
      },
    ],
    droppedTracks,
    skippedBytes,
    invalidBytes,
    trailingBytes,
    pages: headerPages.length + output.length,
    frames: packets.length,
    droppedFrames,
    duration: codec === "opus" ? samples / OPUS_SAMPLE_RATE : 0,
    confidence,
    notes,
    warnings,
  };
  return { data: Buffer.concat([...headerPages, ...output]), report };
};
