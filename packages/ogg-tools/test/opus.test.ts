/**
 * Unit tests of the Opus packet validation (RFC 6716, section 3.4) used by `recover`.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readOpusPacket } from "../dist/lib/opus.js";

/** A packet: TOC byte (configuration, stereo flag, code), then the given bytes. */
const packet = (config: number, code: number, rest: number[] = [], stereo = false) =>
  Uint8Array.from([(config << 3) | (stereo ? 0x04 : 0) | code, ...rest]);

const zeros = (count: number): number[] => Array.from({ length: count }, () => 0);

describe("readOpusPacket", () => {
  it("rejects an empty packet (R1)", () => {
    assert.equal(readOpusPacket(new Uint8Array()), undefined);
  });

  it("reads the frame size of every configuration, and the stereo flag", () => {
    // SILK 10/20/40/60 ms, hybrid 10/20 ms, CELT 2.5/5/10/20 ms
    assert.deepEqual(readOpusPacket(packet(0, 0, [1])), { samples: 480, stereo: false });
    assert.deepEqual(readOpusPacket(packet(3, 0, [1])), { samples: 2880, stereo: false });
    assert.deepEqual(readOpusPacket(packet(13, 0, [1])), { samples: 960, stereo: false });
    assert.deepEqual(readOpusPacket(packet(16, 0, [1])), { samples: 120, stereo: false });
    assert.deepEqual(readOpusPacket(packet(31, 0, [1], true)), { samples: 960, stereo: true });
    // A packet with only a TOC byte (DTX) is valid
    assert.deepEqual(readOpusPacket(packet(31, 0)), { samples: 960, stereo: false });
  });

  it("checks the size of a single frame (code 0, R2)", () => {
    assert.ok(readOpusPacket(packet(31, 0, zeros(1275))));
    assert.equal(readOpusPacket(packet(31, 0, zeros(1276))), undefined);
  });

  it("checks two frames of the same size (code 1, R3)", () => {
    assert.deepEqual(readOpusPacket(packet(31, 1, zeros(10))), { samples: 1920, stereo: false });
    assert.equal(readOpusPacket(packet(31, 1, zeros(11))), undefined);
    assert.equal(readOpusPacket(packet(31, 1, zeros(2 * 1276))), undefined);
  });

  it("checks two frames of different sizes (code 2, R4)", () => {
    assert.deepEqual(readOpusPacket(packet(31, 2, [3, ...zeros(5)])), {
      samples: 1920,
      stereo: false,
    });
    // Two-byte length: 252 + 4 * 1 = 256 bytes, then a second frame of 4 bytes
    assert.ok(readOpusPacket(packet(31, 2, [252, 1, ...zeros(260)])));
    assert.equal(readOpusPacket(packet(31, 2)), undefined, "no length");
    assert.equal(readOpusPacket(packet(31, 2, [252])), undefined, "truncated length");
    assert.equal(readOpusPacket(packet(31, 2, [10, ...zeros(5)])), undefined, "first too long");
    assert.equal(readOpusPacket(packet(31, 2, [0, ...zeros(1276)])), undefined, "second too long");
  });

  it("checks the frame count of code 3 packets (R5)", () => {
    assert.equal(readOpusPacket(packet(31, 3)), undefined, "no frame count byte");
    assert.equal(readOpusPacket(packet(31, 3, [0])), undefined, "no frame");
    // 3 frames of 60 ms: 180 ms > 120 ms
    assert.equal(readOpusPacket(packet(3, 3, [3, ...zeros(3)])), undefined);
    assert.deepEqual(readOpusPacket(packet(3, 3, [2, ...zeros(4)])), {
      samples: 5760,
      stereo: false,
    });
  });

  it("checks constant bitrate code 3 packets (R6)", () => {
    assert.deepEqual(readOpusPacket(packet(31, 3, [3, ...zeros(9)])), {
      samples: 2880,
      stereo: false,
    });
    assert.equal(readOpusPacket(packet(31, 3, [3, ...zeros(10)])), undefined, "not a multiple");
    assert.equal(readOpusPacket(packet(31, 3, [1, ...zeros(1276)])), undefined, "frame too long");
  });

  it("reads the padding of code 3 packets", () => {
    // Padding of 2 bytes, then 2 frames of 3 bytes
    assert.ok(readOpusPacket(packet(31, 3, [0x42, 2, ...zeros(6), 0, 0])));
    // Padding of 254 + 1 bytes (255 continues the padding length)
    assert.ok(readOpusPacket(packet(31, 3, [0x41, 255, 1, ...zeros(4), ...zeros(255)])));
    assert.equal(readOpusPacket(packet(31, 3, [0x41])), undefined, "missing padding length");
    assert.equal(readOpusPacket(packet(31, 3, [0x41, 255])), undefined, "truncated padding length");
    assert.equal(readOpusPacket(packet(31, 3, [0x41, 10, 0])), undefined, "padding too long");
  });

  it("checks variable bitrate code 3 packets (R7)", () => {
    // 3 frames: 2 and 4 bytes coded, the last one takes the rest (1 byte)
    assert.deepEqual(readOpusPacket(packet(31, 3, [0x83, 2, 4, ...zeros(7)])), {
      samples: 2880,
      stereo: false,
    });
    assert.equal(readOpusPacket(packet(31, 3, [0x83, 2])), undefined, "missing frame length");
    assert.equal(readOpusPacket(packet(31, 3, [0x83, 2, 4, 0])), undefined, "frames too long");
    assert.equal(
      readOpusPacket(packet(31, 3, [0x82, 0, ...zeros(1276)])),
      undefined,
      "last frame too long",
    );
  });
});
