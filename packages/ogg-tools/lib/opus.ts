/**
 * Opus packet helpers (RFC 6716, section 3), used to validate and describe the packets of a
 * stream whose header is missing.
 *
 * @internal
 */

/** Information that can be read from an Opus packet without decoding it. */
export interface OpusPacketInfo {
  /** Number of 48 kHz samples in the packet. */
  samples: number;
  /** Whether the packet is coded in stereo (stereo flag of the TOC byte). */
  stereo: boolean;
}

/** Frame sizes, in 48 kHz samples, per configuration number (RFC 6716, section 3.1). */
const FRAME_SIZES = [
  480, 960, 1920, 2880, 480, 960, 1920, 2880, 480, 960, 1920, 2880, 480, 960, 480, 960, 120, 240,
  480, 960, 120, 240, 480, 960, 120, 240, 480, 960, 120, 240, 480, 960,
];

const MAX_FRAME_LENGTH = 1275;

/**
 * Read a frame length (1 or 2 bytes, RFC 6716, section 3.2.1).
 *
 * @returns The length and the number of bytes used, or `undefined` past the end.
 */
const readFrameLength = (
  packet: Uint8Array,
  offset: number,
): { length: number; size: number } | undefined => {
  if (offset >= packet.length) {
    return undefined;
  }
  const first = packet[offset];
  if (first < 252) {
    return { length: first, size: 1 };
  }
  if (offset + 1 >= packet.length) {
    return undefined;
  }
  return { length: first + 4 * packet[offset + 1], size: 2 };
};

/**
 * Validate an Opus packet against the requirements of RFC 6716 (section 3.4, R1 to R7),
 * and read its duration and stereo flag.
 *
 * Almost any byte is a valid TOC byte, so a single small packet proves little: the frame
 * count and length constraints of codes 1 to 3 reject most random data, and callers should
 * also check that the durations match the timestamps of the container when they can.
 *
 * @param packet The packet.
 * @returns The packet information, or `undefined` if the packet is not a valid Opus packet.
 */
export const readOpusPacket = (packet: Uint8Array): OpusPacketInfo | undefined => {
  const length = packet.length;
  if (length < 1) {
    return undefined; // R1
  }
  const toc = packet[0];
  const frameSize = FRAME_SIZES[toc >> 3];
  const stereo = (toc & 0x04) !== 0;
  const code = toc & 0x03;
  switch (code) {
    case 0:
      return length - 1 <= MAX_FRAME_LENGTH ? { samples: frameSize, stereo } : undefined; // R2
    case 1:
      // R3: two frames of the same size
      return (length - 1) % 2 === 0 && (length - 1) / 2 <= MAX_FRAME_LENGTH
        ? { samples: 2 * frameSize, stereo }
        : undefined;
    case 2: {
      // R4: the first frame length is coded, it must fit in the packet
      const first = readFrameLength(packet, 1);
      if (first === undefined) {
        return undefined;
      }
      const second = length - 1 - first.size - first.length;
      return first.length <= MAX_FRAME_LENGTH && second >= 0 && second <= MAX_FRAME_LENGTH
        ? { samples: 2 * frameSize, stereo }
        : undefined;
    }
    default: {
      // R5: frame count byte, at most 120 ms
      if (length < 2) {
        return undefined;
      }
      const countByte = packet[1];
      const count = countByte & 0x3f;
      const vbr = (countByte & 0x80) !== 0;
      const hasPadding = (countByte & 0x40) !== 0;
      if (count === 0 || count * frameSize > 5760) {
        return undefined;
      }
      let offset = 2;
      let padding = 0;
      if (hasPadding) {
        for (;;) {
          if (offset >= length) {
            return undefined;
          }
          const value = packet[offset++];
          padding += value === 255 ? 254 : value;
          if (value !== 255) {
            break;
          }
        }
      }
      let available = length - offset - padding;
      if (available < 0) {
        return undefined;
      }
      if (vbr) {
        // R7: M - 1 coded frame lengths, the last frame takes the rest
        let total = 0;
        for (let i = 0; i < count - 1; i++) {
          const frame = readFrameLength(packet, offset);
          if (frame === undefined || frame.length > MAX_FRAME_LENGTH) {
            return undefined;
          }
          offset += frame.size;
          total += frame.length;
        }
        available = length - offset - padding;
        const last = available - total;
        if (last < 0 || last > MAX_FRAME_LENGTH) {
          return undefined;
        }
      } else if (available % count !== 0 || available / count > MAX_FRAME_LENGTH) {
        return undefined; // R6
      }
      return { samples: count * frameSize, stereo };
    }
  }
};
