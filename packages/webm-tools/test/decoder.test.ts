import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decode, ebmlSchema, WebMDecodeError, type EBMLEvent } from "../dist/index.js";
import {
  cluster,
  concat,
  date,
  ebmlHeader,
  el,
  float,
  ID,
  int,
  segmentInfoAndTracks,
  simpleBlock,
  str,
  uint,
  webmFile,
} from "./helpers/ebml.ts";

/**
 * Describe the tree of decoded events as nested names, e.g. `EBML(EBMLVersion,DocType)`.
 *
 * @param decoded Decoded events.
 * @returns Tree representation.
 */
const tree = (decoded: EBMLEvent[]): string => {
  const parts: string[] = [];
  const needsComma = (): boolean => parts.length > 0 && !parts[parts.length - 1].endsWith("(");
  for (const [kind, tag] of decoded) {
    if (kind === "start") {
      parts.push(`${needsComma() ? "," : ""}${tag.name}(`);
    } else if (kind === "end") {
      parts.push(")");
    } else {
      parts.push(`${needsComma() ? "," : ""}${tag.name}`);
    }
  }
  return parts.join("");
};

const values = (decoded: EBMLEvent[], name: string): unknown[] =>
  decoded.filter(([kind, tag]) => kind === "tag" && tag.name === name).map(([, tag]) => tag.value);

describe("decode: tree structure", () => {
  test("children are nested in their parents (known sizes)", () => {
    const file = concat(
      ebmlHeader(),
      el(ID.Segment, [
        segmentInfoAndTracks(),
        cluster({ timecode: 0, blocks: [{ timestamp: 0 }, { timestamp: 20 }], unknown: false }),
      ]),
    );
    const { decoded, truncated } = decode(file);
    assert.equal(truncated, false);
    assert.equal(
      tree(decoded),
      "EBML(EBMLVersion,EBMLReadVersion,EBMLMaxIDLength,EBMLMaxSizeLength,DocType,DocTypeVersion,DocTypeReadVersion)," +
        "Segment(Info(TimecodeScale,MuxingApp,WritingApp),Tracks(TrackEntry(TrackNumber,TrackUID,TrackType,CodecID))," +
        "Cluster(Timecode,SimpleBlock,SimpleBlock))",
    );
  });

  test("start / end events are balanced and give the element boundaries", () => {
    const file = webmFile([{ timecode: 0, blocks: [{ timestamp: 0 }] }]);
    const { decoded } = decode(file);
    const stack: string[] = [];
    for (const [kind, tag] of decoded) {
      if (kind === "start") {
        stack.push(tag.name);
      } else if (kind === "end") {
        assert.equal(stack.pop(), tag.name);
        assert.ok(tag.end <= file.length && tag.end > tag.start);
      }
    }
    assert.equal(stack.length, 0);
  });

  test("tag IDs match the schema keys", () => {
    const { decoded } = decode(webmFile([{ timecode: 0, blocks: [{ timestamp: 0 }] }]));
    for (const [, tag] of decoded) {
      assert.equal(ebmlSchema.get(tag.tag)?.name, tag.name);
      assert.equal(tag.tag, Number.parseInt(tag.tagStr, 16));
    }
    const segment = decoded.find(([, tag]) => tag.name === "Segment");
    assert.equal(segment?.[1].tag, 0x18538067);
    assert.equal(segment?.[1].tagStr, "18538067");
  });

  test("a zero-length element at the very end is decoded", () => {
    const withLeaf = concat(ebmlHeader(), el(ID.Void, []));
    assert.deepEqual(decode(withLeaf).decoded.at(-1)?.[1].name, "Void");
    const withMaster = concat(ebmlHeader(), el(ID.Segment, []));
    const { decoded } = decode(withMaster);
    assert.deepEqual(
      decoded.slice(-2).map(([kind, tag]) => `${kind}:${tag.name}`),
      ["start:Segment", "end:Segment"],
    );
  });
});

describe("decode: unknown sizes", () => {
  for (let sizeLength = 1; sizeLength <= 8; sizeLength += 1) {
    test(`unknown-size Segment and Clusters (${sizeLength}-byte size)`, () => {
      const file = concat(
        ebmlHeader(),
        el(
          ID.Segment,
          [
            segmentInfoAndTracks(),
            el(
              ID.Cluster,
              [uint(ID.Timecode, 0), simpleBlock(1, 0, [1]), simpleBlock(1, 20, [2])],
              { unknown: true, sizeLength },
            ),
            el(ID.Cluster, [uint(ID.Timecode, 40), simpleBlock(1, 0, [3])], {
              unknown: true,
              sizeLength,
            }),
          ],
          { unknown: true, sizeLength },
        ),
      );
      const { decoded, truncated } = decode(file);
      assert.equal(truncated, false);
      assert.match(
        tree(decoded),
        /Segment\(Info\(.*\),Tracks\(.*\),Cluster\(Timecode,SimpleBlock,SimpleBlock\),Cluster\(Timecode,SimpleBlock\)\)$/,
      );
      const clusters = decoded
        .filter(([kind, tag]) => kind === "end" && tag.name === "Cluster")
        .map(([, tag]) => tag);
      assert.equal(clusters[0].unknownSize, true);
      assert.equal(clusters[0].dataSize, -1);
      assert.equal(
        clusters[0].end,
        clusters[1].start,
        "the first Cluster ends where the second starts",
      );
      assert.equal(clusters[1].end, file.length);
    });
  }

  test("an unknown-size element ends when a non-child element appears", () => {
    const file = concat(
      ebmlHeader(),
      el(
        ID.Segment,
        [
          segmentInfoAndTracks(),
          cluster({ timecode: 0, blocks: [{ timestamp: 0 }] }),
          el(ID.Cues, []),
        ],
        { unknown: true },
      ),
      // A second file: the EBML header (level 0) closes the unknown-size Segment
      ebmlHeader(),
    );
    const names = tree(decode(file).decoded);
    assert.match(names, /Cluster\(Timecode,SimpleBlock\),Cues\(\)\),EBML\(/);
  });

  test("global elements (Void) and unknown elements stay in an unknown-size Cluster", () => {
    const file = webmFile([]);
    const withExtra = concat(
      file,
      el(
        ID.Cluster,
        [uint(ID.Timecode, 0), el(ID.Void, [0, 0]), el(0x4fff, [1]), simpleBlock(1, 0, [1])],
        { unknown: true },
      ),
    );
    assert.match(
      tree(decode(withExtra).decoded),
      /Cluster\(Timecode,Void,unknown,SimpleBlock\)\)$/,
    );
  });

  test("an unknown-size element in a known-size parent ends with its parent", () => {
    const file = concat(
      ebmlHeader(),
      el(ID.Segment, [
        segmentInfoAndTracks(),
        cluster({ timecode: 0, blocks: [{ timestamp: 0 }] }),
      ]),
      el(ID.Void, []),
    );
    assert.match(tree(decode(file).decoded), /Cluster\(Timecode,SimpleBlock\)\),Void$/);
  });

  test("an unknown size on a leaf element is an error", () => {
    assert.throws(
      () => decode(concat(ebmlHeader(), el(ID.Void, [], { unknown: true }))),
      WebMDecodeError,
    );
  });
});

describe("decode: values", () => {
  const segmentWith = (...elements: Uint8Array[]): EBMLEvent[] =>
    decode(concat(ebmlHeader(), el(ID.Segment, [el(ID.Info, elements)]))).decoded;

  test("unsigned integers of every length, bigint beyond 2^53", () => {
    for (let length = 1; length <= 8; length += 1) {
      assert.deepEqual(
        values(segmentWith(uint(ID.TimecodeScale, 1000, Math.max(2, length))), "TimecodeScale"),
        [1000],
      );
    }
    assert.deepEqual(values(segmentWith(uint(ID.TimecodeScale, 2n ** 60n, 8)), "TimecodeScale"), [
      2n ** 60n,
    ]);
    assert.deepEqual(values(segmentWith(el(ID.TimecodeScale, [])), "TimecodeScale"), [0]);
  });

  test("signed integers of every length", () => {
    // CodecDelay is unsigned in the schema, use a signed element: a block group's ReferenceBlock
    for (let length = 1; length <= 8; length += 1) {
      const file = concat(
        ebmlHeader(),
        el(ID.Segment, [el(ID.Cluster, [el(ID.BlockGroup, [int(0xfb, -3, length)])])]),
      );
      assert.deepEqual(values(decode(file).decoded, "ReferenceBlock"), [-3], `length ${length}`);
    }
  });

  test("floats (0, 4 and 8 bytes)", () => {
    assert.deepEqual(values(segmentWith(float(ID.Duration, 1234.5, 8)), "Duration"), [1234.5]);
    assert.deepEqual(values(segmentWith(float(ID.Duration, 1.5, 4)), "Duration"), [1.5]);
    assert.deepEqual(values(segmentWith(float(ID.Duration, 0, 0)), "Duration"), [0]);
  });

  test("dates", () => {
    const [value] = values(segmentWith(date(ID.DateUTC, 86_400_000_000_000n)), "DateUTC");
    assert.ok(value instanceof Date);
    assert.equal(value.toISOString(), "2001-01-02T00:00:00.000Z");
  });

  test("strings (ASCII and UTF-8), even when very long", () => {
    assert.deepEqual(values(segmentWith(str(ID.MuxingApp, "Chrome")), "MuxingApp"), ["Chrome"]);
    assert.deepEqual(values(segmentWith(str(ID.Title, "Enregistrement été")), "Title"), [
      "Enregistrement été",
    ]);
    const long = "x".repeat(5_000_000);
    assert.deepEqual(values(segmentWith(str(ID.MuxingApp, long)), "MuxingApp"), [long]);
    assert.deepEqual(values(segmentWith(str(ID.WritingApp, long)), "WritingApp"), [long]);
  });

  test("strings are decoded without Node's global Buffer (browsers)", () => {
    const file = webmFile([]);
    const saved = globalThis.Buffer;
    // @ts-expect-error: simulate a browser
    delete globalThis.Buffer;
    try {
      const { decoded } = decode(file);
      assert.deepEqual(values(decoded, "MuxingApp"), ["test"]);
      assert.deepEqual(values(decoded, "WritingApp"), ["test"]);
      assert.deepEqual(values(decoded, "DocType"), ["webm"]);
    } finally {
      globalThis.Buffer = saved;
    }
  });

  test("SimpleBlock fields", () => {
    const file = webmFile([]);
    const block = el(ID.SimpleBlock, [0x82, 0xff, 0xfe, 0x81, 9, 8, 7]);
    const { decoded } = decode(
      concat(file, el(ID.Cluster, [uint(ID.Timecode, 100), block], { unknown: true })),
    );
    const tag = decoded.find(([, t]) => t.name === "SimpleBlock")?.[1];
    assert.equal(tag?.track, 2);
    assert.equal(tag?.value, -2);
    assert.equal(tag?.keyframe, true);
    assert.equal(tag?.discardable, true);
    assert.deepEqual([...(tag?.payload ?? [])], [9, 8, 7]);
  });

  test("a SimpleBlock that is too short has null values", () => {
    const file = concat(
      webmFile([]),
      el(ID.Cluster, [uint(ID.Timecode, 0), el(ID.SimpleBlock, [0x81, 0])], { unknown: true }),
    );
    for (const fixTimestamps of [false, true]) {
      const tag = decode(file, { fixTimestamps }).decoded.find(
        ([, t]) => t.name === "SimpleBlock",
      )?.[1];
      assert.equal(tag?.value, null);
      assert.equal(tag?.track, null);
      assert.equal(tag?.payload, null);
    }
  });
});

describe("decode: truncated data", () => {
  test("returns what is complete, closes open elements and sets `truncated`", () => {
    const file = webmFile([{ timecode: 0, blocks: [{ timestamp: 0 }, { timestamp: 20 }] }]);
    const truncatedFile = file.subarray(0, file.length - 2);
    const { decoded, truncated, lastStartBuffer } = decode(truncatedFile);
    assert.equal(truncated, true);
    assert.equal(values(decoded, "SimpleBlock").length, 1);
    assert.equal(decoded.at(-1)?.[0], "end");
    assert.equal(decoded.at(-1)?.[1].name, "Segment");
    // The incomplete SimpleBlock is the trailing element
    assert.equal(
      lastStartBuffer.length,
      file.length - 2 - (file.length - simpleBlock(1, 20, [0, 1, 0xaa, 0x55]).length),
    );
  });

  test("lastStartBuffer is empty when the data ends on an element boundary", () => {
    const file = webmFile([{ timecode: 0, blocks: [{ timestamp: 0 }, { timestamp: 20 }] }]);
    const result = decode(file);
    assert.equal(result.truncated, false);
    assert.equal(result.lastStartBuffer.length, 0);
  });

  test("lastStartBuffer is the whole Cluster when its Timecode is incomplete", () => {
    const head = webmFile([]);
    const file = concat(head, el(ID.Cluster, [uint(ID.Timecode, 1000)], { unknown: true }));
    const { lastStartBuffer } = decode(file.subarray(0, file.length - 1));
    assert.equal(lastStartBuffer.length, file.length - 1 - head.length);
  });

  test("headerBuffer ends at the first Cluster", () => {
    const head = webmFile([]);
    const file = webmFile([{ timecode: 0, blocks: [{ timestamp: 0 }] }]);
    assert.deepEqual(Buffer.from(decode(file).headerBuffer), Buffer.from(head));
    assert.deepEqual(
      Buffer.from(decode(head).headerBuffer),
      Buffer.from(head),
      "no Cluster: everything",
    );
  });

  test("a huge declared size is not allocated", () => {
    const file = concat(
      ebmlHeader(),
      el(ID.Segment, [el(ID.Void, [1, 2, 3], { declaredSize: 2n ** 56n - 2n })], { unknown: true }),
    );
    const result = decode(file);
    assert.equal(result.truncated, true);
  });
});

describe("decode: invalid data", () => {
  test("a 0x00 ID byte is a WebMDecodeError with its offset", () => {
    const file = concat(ebmlHeader(), [0x00, 0x81, 0x00]);
    assert.throws(
      () => decode(file),
      (error: unknown) =>
        error instanceof WebMDecodeError &&
        error.offset === ebmlHeader().length &&
        /Invalid element ID/.test(error.message),
    );
  });

  test("an invalid size (0x00 first byte) is a WebMDecodeError", () => {
    assert.throws(() => decode(Uint8Array.from([0xec, 0x00, 0x81])), WebMDecodeError);
  });

  test("a child overflowing its parent is a WebMDecodeError", () => {
    const info = el(ID.Info, [uint(ID.TimecodeScale, 1000000)]);
    info[4] -= 1; // the Info size is one byte too small
    assert.throws(
      () => decode(concat(ebmlHeader(), el(ID.Segment, [info]))),
      /overflows its parent/,
    );
  });
});

describe("decode: buffers", () => {
  test("the input is not copied when timestamps are not rewritten", () => {
    const file = webmFile([{ timecode: 0, blocks: [{ timestamp: 0 }] }]);
    const result = decode(file);
    assert.equal(result.buffer.buffer, file.buffer);
    assert.equal(result.buffer.byteOffset, file.byteOffset);
  });

  test("the input is never modified when timestamps are rewritten", () => {
    const file = webmFile([{ timecode: 500, blocks: [{ timestamp: 10 }] }]);
    const copy = Uint8Array.from(file);
    const result = decode(file, { fixTimestamps: true });
    assert.deepEqual(file, copy);
    assert.notEqual(result.buffer.buffer, file.buffer);
  });

  test("accepts a plain Uint8Array and returns Buffers", () => {
    const result = decode(new Uint8Array(webmFile([{ timecode: 0, blocks: [{ timestamp: 0 }] }])));
    assert.ok(Buffer.isBuffer(result.buffer));
    assert.ok(Buffer.isBuffer(result.headerBuffer));
    assert.ok(Buffer.isBuffer(result.lastStartBuffer));
  });
});
