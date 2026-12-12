import {
  Buffer,
  crc32,
  parse,
  type OGGPage,
  type OGGPageType,
  type OGGSkippedRange,
} from "../index.js";

/** A page in the output of `display`. */
export interface DisplayedPage {
  /** Offset of the page in the file. */
  offset: number;
  /** Size of the page in bytes. */
  size: number;
  /** Bitstream serial number. */
  serialNumber: number;
  /** Page sequence number. */
  sequenceNumber: number;
  /** Granule position, as a string (it is a 64-bit signed integer); `"-1"` if no packet finishes on the page. */
  granulePosition: string;
  /** Header type flags. */
  headerType: number;
  /** The page starts with the continuation of a packet. */
  continued: boolean;
  /** Beginning of stream. */
  bos: boolean;
  /** End of stream. */
  eos: boolean;
  /** Kind of codec header packet carried by the page, or `"Unknown"` for data pages. */
  type: OGGPageType;
  /** Whether the page is a codec header page. */
  isMetadata: boolean;
  /** Number of segments (lacing values). */
  segments: number;
  /** Number of packets that end on this page. */
  packets: number;
  /** The last packet of the page continues on the next page. */
  continuesOnNextPage: boolean;
  /** CRC32 checksum stored in the page. */
  checksum: number;
  /** Whether the checksum matches the content of the page. */
  crcOk: boolean;
}

/** The output of `display --json`. */
export interface DisplayedFile {
  /** Size of the file in bytes. */
  size: number;
  /** Valid pages, in order. */
  pages: DisplayedPage[];
  /** Byte ranges that are not valid pages (garbage, unsupported version, bad CRC). */
  skipped: OGGSkippedRange[];
  /** Trailing bytes that may be the beginning of a page (it needs the next chunk), or `null`. */
  incomplete: { offset: number; length: number } | null;
}

const HEADER_TYPE_CONTINUED = 0x01;
const HEADER_TYPE_BOS = 0x02;
const HEADER_TYPE_EOS = 0x04;
const CHECKSUM_OFFSET = 22;

const checksumMatches = (page: OGGPage): boolean => {
  const copy = Buffer.from(page.content);
  copy.fill(0, CHECKSUM_OFFSET, CHECKSUM_OFFSET + 4);
  return crc32(copy) === page.checksum;
};

const describePage = (page: OGGPage): DisplayedPage => {
  const lastLacing = page.segmentTable[page.segmentTable.length - 1];
  return {
    offset: page.offset,
    size: page.length,
    serialNumber: page.serialNumber,
    sequenceNumber: page.sequenceNumber,
    granulePosition: page.granulePosition.toString(),
    headerType: page.headerType,
    continued: (page.headerType & HEADER_TYPE_CONTINUED) !== 0,
    bos: (page.headerType & HEADER_TYPE_BOS) !== 0,
    eos: (page.headerType & HEADER_TYPE_EOS) !== 0,
    type: page.type,
    isMetadata: page.isMetadata,
    segments: page.segmentTable.length,
    packets: page.segmentTable.filter((lacing) => lacing < 255).length,
    continuesOnNextPage: lastLacing === 255,
    checksum: page.checksum,
    crcOk: checksumMatches(page),
  };
};

/**
 * Describe the pages of a OGG file.
 *
 * @param data Content of the file.
 * @returns The description of the file.
 * @throws {Error} If no page is found (the file is not a OGG file).
 */
export const toJSON = (data: Uint8Array): DisplayedFile => {
  const parsed = parse(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  if (parsed.pages.length === 0 && parsed.rest.length === 0) {
    throw new Error(
      `No OGG page found${parsed.skipped.length > 0 ? ` (${parsed.skipped[0].reason})` : " (empty file)"}`,
    );
  }
  return {
    size: data.length,
    pages: parsed.pages.map(describePage),
    skipped: parsed.skipped,
    incomplete:
      parsed.rest.length > 0
        ? { offset: data.length - parsed.rest.length, length: parsed.rest.length }
        : null,
  };
};

const hex = (value: number): string => `0x${value.toString(16).padStart(8, "0")}`;

/**
 * Print the pages of a OGG file, and the byte ranges that were skipped.
 *
 * @param data Content of the file.
 */
export const print = (data: Uint8Array): void => {
  const { pages, skipped, incomplete } = toJSON(data);
  const lines: { offset: number; text: string }[] = [
    ...pages.map((page, index) => {
      const flags = [page.bos && "BOS", page.eos && "EOS", page.continued && "continued"].filter(
        Boolean,
      );
      return {
        offset: page.offset,
        text: [
          `page ${index} [offset ${page.offset}, size ${page.size}]`,
          `serial=${hex(page.serialNumber)}`,
          `seq=${page.sequenceNumber}`,
          `granule=${page.granulePosition}`,
          `flags=${flags.length > 0 ? flags.join(",") : "-"}`,
          `packets=${page.packets}${page.continuesOnNextPage ? "+" : ""}`,
          `type=${page.type}`,
          `crc=${page.crcOk ? "ok" : "mismatch"}`,
        ].join(" "),
      };
    }),
    ...skipped.map((range) => ({
      offset: range.offset,
      text: `skipped [offset ${range.offset}, ${range.length} bytes]: ${range.reason}`,
    })),
  ];
  lines.sort((a, b) => a.offset - b.offset);
  for (const { text } of lines) {
    console.log(text);
  }
  if (incomplete) {
    console.log(
      `incomplete page [offset ${incomplete.offset}, ${incomplete.length} bytes available]`,
    );
  }
};
