/**
 * Merge the outputs of `fix` / `createFixer` for Ogg into one complete file.
 *
 * `ogg.merge` only accepts the raw chunks of a recording; this reverses what the fixer did:
 * - the header pages repeated in each output are dropped;
 * - the pages that `fix` created to carry the beginning of a packet started in the previous
 *   output are dropped (the previous output already contains them, in their original pages);
 * - the page sequence numbers are made continuous, and the granule positions, that `fix` rebased
 *   so that each output starts at 0, are shifted back so that they follow each other.
 */
import { Buffer } from "@ludovicm67/media-tools-utils";
import * as ogg from "@ludovicm67/ogg-tools";

const HEADER_TYPE_CONTINUED = 0x01;
const HEADER_TYPE_BOS = 0x02;
const HEADER_TYPE_EOS = 0x04;
const NO_GRANULE = -1n;

/**
 * Whether some data starts with a BOS page: the first page of a logical stream, with which every
 * standalone Ogg file (and every output of `fix`) starts.
 */
export const startsWithOggBosPage = (data: Uint8Array): boolean =>
  data.length > 5 &&
  data[0] === 0x4f &&
  data[1] === 0x67 &&
  data[2] === 0x67 &&
  data[3] === 0x53 &&
  (data[5] & HEADER_TYPE_BOS) !== 0;

/**
 * Number of 48 kHz samples in an Opus packet (RFC 6716, section 3.1), or `undefined` if the
 * packet is invalid.
 */
const opusPacketSamples = (packet: Uint8Array): number | undefined => {
  if (packet.length < 1) {
    return undefined;
  }
  const toc = packet[0];
  const config = toc >> 3;
  const frameSize =
    config < 12
      ? [480, 960, 1920, 2880][config & 3] // SILK-only
      : config < 16
        ? [480, 960][config & 1] // Hybrid
        : [120, 240, 480, 960][config & 3]; // CELT-only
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
  return frames > 0 && samples <= 5760 ? samples : undefined;
};

/** Reassemble the packets of consecutive pages, like a decoder does. */
class PacketReader {
  /** The segments of the packet that is not finished yet. */
  private current: Uint8Array[] | null = null;

  /** The bytes of the packet that is not finished at the end of the last page, if any. */
  get pending(): Buffer | null {
    return this.current ? Buffer.concat(this.current) : null;
  }

  /**
   * Read a page.
   *
   * @param page The page.
   * @returns The packets that finish on this page.
   */
  read(page: ogg.OGGPage): Buffer[] {
    const packets: Buffer[] = [];
    const isContinued = (page.headerType & HEADER_TYPE_CONTINUED) !== 0;
    let skipOrphan = isContinued && this.current === null;
    if (!isContinued) {
      this.current = null;
    }
    let offset = page.content.length - page.segmentTable.reduce((sum, lacing) => sum + lacing, 0);
    for (const lacing of page.segmentTable) {
      const segment = page.content.subarray(offset, offset + lacing);
      offset += lacing;
      if (skipOrphan) {
        skipOrphan = lacing === 255;
        continue;
      }
      this.current ??= [];
      this.current.push(segment);
      if (lacing < 255) {
        packets.push(Buffer.concat(this.current));
        this.current = null;
      }
    }
    return packets;
  }
}

/** Copy a page with a new sequence number and granule position, and compute its CRC. */
const rewritePage = (page: ogg.OGGPage, sequenceNumber: number, granule: bigint): Buffer => {
  if (page.sequenceNumber === sequenceNumber && page.granulePosition === granule) {
    return page.content;
  }
  const content = Buffer.from(page.content);
  const view = new DataView(content.buffer, content.byteOffset, content.byteLength);
  view.setBigInt64(6, granule, true);
  view.setUint32(18, sequenceNumber, true);
  view.setUint32(22, 0, true);
  view.setUint32(22, ogg.crc32(content), true);
  return content;
};

/**
 * Number of leading pages of `pages` that `fix` created to carry `fragment` (the beginning of a
 * packet that started at the end of the previous output): pages without granule position, full
 * of 255-byte segments, whose bodies are `fragment`, followed by a page that continues the packet
 * (or by nothing: the end of the output).
 */
const countCarryPages = (pages: ogg.OGGPage[], fragment: Uint8Array | null): number => {
  if (fragment === null || fragment.length === 0) {
    return 0;
  }
  const bodies: Uint8Array[] = [];
  let length = 0;
  for (const [i, page] of pages.entries()) {
    if (length === fragment.length) {
      const matches =
        (page.headerType & HEADER_TYPE_CONTINUED) !== 0 && Buffer.concat(bodies).equals(fragment);
      return matches ? i : 0;
    }
    const isCarryPage =
      page.granulePosition === NO_GRANULE &&
      page.segmentTable.every((lacing) => lacing === 255) &&
      (page.headerType & HEADER_TYPE_CONTINUED) === (i === 0 ? 0 : HEADER_TYPE_CONTINUED);
    if (!isCarryPage) {
      return 0;
    }
    const bodySize = page.segmentTable.length * 255;
    bodies.push(page.content.subarray(page.content.length - bodySize));
    length += bodySize;
    if (length > fragment.length) {
      return 0;
    }
  }
  // The page that continues the packet can be in the next output (in the incomplete trailing page)
  return length === fragment.length && Buffer.concat(bodies).equals(fragment) ? pages.length : 0;
};

/**
 * Merge the outputs of `fix` (starting with the first raw chunk) of a single Ogg recording.
 *
 * @param outputs The outputs, in order (not empty).
 * @param onWarning Called when some data is dropped.
 * @returns The merged file.
 */
export const mergeOggOutputs = (
  outputs: readonly Uint8Array[],
  onWarning?: (message: string) => void,
): Buffer => {
  const pages: Buffer[] = [];
  const headers: Buffer[] = [];
  const reader = new PacketReader();
  let serialNumber: number | undefined;
  let isOpus = false;
  let sequenceNumber = -1;
  let lastGranule: bigint | undefined;
  let samplesSinceGranule = 0;
  let samplesKnown = true;
  let ended = false;

  for (const [index, output] of outputs.entries()) {
    const chunk = index + 1;
    const parsed = ogg.parse(output);
    if (parsed.skipped.length > 0) {
      throw new Error(`Invalid data in chunk ${chunk} (${parsed.skipped[0].reason})`);
    }
    if (
      index === 0 &&
      (parsed.pages.length === 0 || !(parsed.pages[0].headerType & HEADER_TYPE_BOS))
    ) {
      throw new Error("The first chunk must start with the stream header pages");
    }
    serialNumber ??= parsed.pages[0].serialNumber;

    // Header pages: only the first occurrence of each is kept
    const dataPages: ogg.OGGPage[] = [];
    for (const page of parsed.pages) {
      const isOtherRecording =
        page.serialNumber !== serialNumber ||
        (page.headerType & HEADER_TYPE_BOS &&
          headers.length > 0 &&
          !page.content.equals(headers[0]));
      if (isOtherRecording) {
        throw new Error(
          `Chunk ${chunk} does not belong to the same recording as the first chunk: merging separate recordings is not supported`,
        );
      }
      // The BOS page is a header page, even for a codec that `parse` doesn't know
      if (!page.isMetadata && !(page.headerType & HEADER_TYPE_BOS)) {
        dataPages.push(page);
      } else if (!headers.some((header) => header.equals(page.content))) {
        if (dataPages.length > 0 || pages.length > headers.length) {
          throw new Error(`Unexpected header page in chunk ${chunk}`);
        }
        headers.push(page.content);
        pages.push(page.content);
        sequenceNumber = page.sequenceNumber;
        isOpus ||= page.type === "Opus Head";
      }
    }

    // The pages created by `fix` to carry the beginning of a packet are already in the previous output
    const kept = dataPages.slice(index === 0 ? 0 : countCarryPages(dataPages, reader.pending));

    // Granule positions: `fix` rebased them so that each output starts at 0 (Opus only)
    let shift: bigint | undefined = index === 0 || !isOpus ? 0n : undefined;
    for (const page of kept) {
      if (ended) {
        throw new Error(`Chunk ${chunk} comes after the end of the stream`);
      }
      for (const packet of reader.read(page)) {
        const samples = opusPacketSamples(packet);
        samplesKnown &&= samples !== undefined;
        samplesSinceGranule += samples ?? 0;
      }
      let granule = page.granulePosition;
      if (granule !== NO_GRANULE) {
        shift ??=
          lastGranule !== undefined && samplesKnown
            ? granule - (lastGranule + BigInt(samplesSinceGranule))
            : 0n;
        granule -= shift;
        lastGranule = granule;
        samplesSinceGranule = 0;
        samplesKnown = true;
      }
      sequenceNumber = (sequenceNumber + 1) >>> 0;
      pages.push(rewritePage(page, sequenceNumber, granule));
      ended = (page.headerType & HEADER_TYPE_EOS) !== 0;
    }

    if (index === outputs.length - 1 && parsed.rest.length > 0) {
      onWarning?.(`dropping ${parsed.rest.length} bytes of an incomplete trailing page`);
    }
  }

  return Buffer.concat(pages);
};
