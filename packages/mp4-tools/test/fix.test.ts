import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Buffer as LibBuffer, createFixer, fix } from "../dist/index.js";
import { checkFixChain, checkFixer } from "./chain.ts";
import {
  REST_BOX_USER_TYPE,
  box,
  fragment,
  ftyp,
  moov,
  splitAt,
  splitRestBox,
  syntheticFile,
  topLevelBoxes,
  uuidBox,
} from "./helpers.ts";

const hex = (buffers: Buffer[]): string[] => buffers.map((b) => b.toString("hex"));

describe("fix", () => {
  const { file, header, fragments } = syntheticFile(3);
  const expected = { header, fragments: hex(fragments) };
  const fragmentStart = (i: number): number =>
    header.length + fragments.slice(0, i).reduce((sum, f) => sum + f.length, 0);
  const moofSize = fragment(1, Buffer.alloc(0)).moof.length;

  it("prepends ftyp+moov of the previous chunk to a chunk cut at a fragment boundary", () => {
    const [prev, broken] = splitAt(file, [fragmentStart(1)]);
    const output = fix(prev, broken);
    assert.ok(output.equals(Buffer.concat([header, fragments[1], fragments[2]])));
    assert.ok(output instanceof LibBuffer);
  });

  it("completes a fragment cut inside its mdat (bug 1)", () => {
    const cut = fragmentStart(1) + moofSize + 20;
    const [prev, broken] = splitAt(file, [cut]);
    const output = fix(prev, broken);
    assert.ok(output.equals(Buffer.concat([header, fragments[1], fragments[2]])));
  });

  it("completes a fragment cut between its moof and its mdat (bug 1)", () => {
    const [prev, broken] = splitAt(file, [fragmentStart(1) + moofSize]);
    assert.ok(fix(prev, broken).equals(Buffer.concat([header, fragments[1], fragments[2]])));
  });

  it("completes a fragment cut inside a box header (bugs 1 and 5)", () => {
    for (const offset of [1, 4, 7, moofSize + 3]) {
      const [prev, broken] = splitAt(file, [fragmentStart(1) + offset]);
      const output = fix(prev, broken);
      assert.ok(output.equals(Buffer.concat([header, fragments[1], fragments[2]])), `${offset}`);
    }
  });

  it("does not repeat fragments that were complete in the previous chunk", () => {
    const [prev, broken] = splitAt(file, [fragmentStart(2) + 5]);
    assert.ok(fix(prev, broken).equals(Buffer.concat([header, fragments[2]])));
  });

  it("keeps the incomplete end of the chunk in a trailing rest box (bug 2)", () => {
    const cut1 = fragmentStart(1) + 10;
    const cut2 = fragmentStart(2) + moofSize + 30;
    const [first, second, third] = splitAt(file, [cut1, cut2]);

    const output1 = fix(first, second);
    const { playable, rest } = splitRestBox(output1);
    assert.ok(playable.equals(Buffer.concat([header, fragments[1]])));
    assert.ok(rest?.equals(file.subarray(fragmentStart(2), cut2)));
    // The rest box is a regular, complete box that players ignore
    assert.deepEqual(
      topLevelBoxes(output1).map((b) => b.type),
      ["ftyp", "moov", "moof", "mdat", "uuid"],
    );

    // Chaining: the rest is completed by the next chunk instead of being lost
    const output2 = fix(output1, third);
    assert.ok(output2.equals(Buffer.concat([header, fragments[2]])));
  });

  it("chains over every two-way split of a synthetic file (bugs 1, 2 and 5)", () => {
    for (let cut = 1; cut < file.length; cut++) {
      checkFixChain(splitAt(file, [cut]), expected);
    }
  });

  it("chains over every three-way split of a synthetic file", { timeout: 60_000 }, () => {
    for (let cut1 = 1; cut1 < file.length; cut1 += 3) {
      // fix() needs the complete ftyp+moov after its first call
      for (let cut2 = Math.max(cut1 + 1, header.length); cut2 < file.length; cut2 += 5) {
        checkFixChain(splitAt(file, [cut1, cut2]), expected);
      }
    }
  });

  it("supports a largesize mdat (bug 3)", () => {
    const large = fragment(2, Buffer.from("samples of the large mdat"), { mdatType: "large" });
    const largeFragment = Buffer.concat([large.moof, large.mdat]);
    const data = Buffer.concat([header, fragments[0], largeFragment]);
    for (let cut = header.length + 1; cut < data.length; cut++) {
      checkFixChain(splitAt(data, [cut]), {
        header,
        fragments: hex([fragments[0], largeFragment]),
      });
    }
  });

  it("keeps unknown top-level boxes, drops mfra (bug 6)", () => {
    const styp = box("styp", "msdh");
    const emsg = box("emsg", "event");
    const free = box("free", "padding");
    const broken = Buffer.concat([styp, fragments[1], emsg, free, fragments[2], box("mfra")]);
    const output = fix(Buffer.concat([header, fragments[0]]), broken);
    assert.ok(output.equals(Buffer.concat([header, styp, fragments[1], emsg, free, fragments[2]])));
  });

  it("keeps the boxes between a moof and its mdat untouched", () => {
    const { moof, mdat } = fragment(2, Buffer.from("samples"));
    const free = box("free", "between");
    const data = Buffer.concat([header, fragments[0], moof, free, mdat]);
    for (let cut = header.length + 1; cut < data.length; cut++) {
      const [prev, broken] = splitAt(data, [cut]);
      const { playable } = splitRestBox(fix(prev, broken));
      assert.ok(
        playable
          .subarray(-(moof.length + free.length + mdat.length))
          .equals(Buffer.concat([moof, free, mdat])),
      );
    }
  });

  it("does not rewrite mfhd sequence numbers nor tfdt decode times (bug 7)", () => {
    const [prev, broken] = splitAt(file, [fragmentStart(2)]);
    const output = fix(prev, broken);
    // The moof is copied byte for byte
    assert.ok(output.subarray(header.length).equals(fragments[2]));
  });

  it("does not loop forever on a size 0 mdat (bug 4)", { timeout: 2000 }, () => {
    const { moof } = fragment(2, Buffer.alloc(0));
    const zeroSizeMdat = Buffer.concat([
      Buffer.from([0, 0, 0, 0]),
      Buffer.from("mdat"),
      Buffer.from("data"),
    ]);
    const output = fix(Buffer.concat([header, fragments[0]]), Buffer.concat([moof, zeroSizeMdat]));
    // The size field is set, so that the box stays valid if more boxes are appended
    assert.ok(output.equals(Buffer.concat([header, moof, box("mdat", "data")])));
  });

  it("drops an init segment found in the middle of the broken chunk", () => {
    const other = Buffer.concat([ftyp(), moov("other")]);
    const output = fix(
      Buffer.concat([header, fragments[0]]),
      Buffer.concat([fragments[1], other, fragments[2]]),
    );
    assert.ok(output.equals(Buffer.concat([header, fragments[1], fragments[2]])));
  });

  it("uses the init segment of a broken chunk that is a complete file", () => {
    const other = Buffer.concat([ftyp(), moov("other")]);
    const { moof, mdat } = fragment(1, Buffer.from("other recording"));
    const otherFile = Buffer.concat([other, moof, mdat]);
    // The incomplete end of the previous chunk cannot be completed by a new file: it is dropped
    const prev = file.subarray(0, fragmentStart(1) + 10);
    assert.ok(fix(prev, otherFile).equals(otherFile));
  });

  it("supports a previous chunk cut inside the init segment", () => {
    for (const cut of [1, 7, 8, 20, header.length - 1]) {
      checkFixChain(splitAt(file, [cut]), expected);
    }
  });

  it("throws when no ftyp/moov is available", () => {
    assert.throws(() => fix(fragments[0], fragments[1]), { message: "Missing required boxes" });
    assert.throws(() => fix(Buffer.alloc(0), Buffer.alloc(0)), {
      message: "Missing required boxes",
    });
  });

  it("drops malformed data and resynchronizes on the next moof", () => {
    const garbage = Buffer.concat([Buffer.from([0, 0, 0, 3]), Buffer.from("junk data")]);
    const output = fix(
      Buffer.concat([header, fragments[0]]),
      Buffer.concat([garbage, fragments[1]]),
    );
    assert.ok(output.equals(Buffer.concat([header, fragments[1]])));

    // Malformed data at the end of the previous chunk is never carried over
    const output2 = fix(Buffer.concat([header, fragments[0], garbage]), fragments[1]);
    assert.ok(output2.equals(Buffer.concat([header, fragments[1]])));
  });

  it("ignores a stale rest box that is not at the end of the previous chunk", () => {
    const stale = uuidBox(REST_BOX_USER_TYPE, "stale");
    const output = fix(Buffer.concat([header, stale, fragments[0]]), fragments[1]);
    assert.ok(output.equals(Buffer.concat([header, fragments[1]])));
  });

  it("accepts plain Uint8Array inputs", () => {
    const [prev, broken] = splitAt(file, [fragmentStart(1) + 3]);
    const output = fix(new Uint8Array(prev), new Uint8Array(broken));
    assert.ok(output.equals(Buffer.concat([header, fragments[1], fragments[2]])));
  });

  it("logs only in debug mode", (t) => {
    const logged = t.mock.method(console, "log", () => {});
    const [prev, broken] = splitAt(file, [fragmentStart(1) + 3, fragmentStart(2) + 3]);
    fix(prev, broken);
    assert.equal(logged.mock.callCount(), 0);
    fix(prev, broken, { debug: true });
    assert.ok(logged.mock.callCount() > 0);
  });
});

describe("createFixer", () => {
  const { file, header, fragments } = syntheticFile(4);
  const expected = { header, fragments: hex(fragments) };

  it("returns a playable file per chunk, without any incomplete box", () => {
    const fixer = createFixer();
    assert.equal(fixer.header, null);
    const cut = header.length + fragments[0].length + 10;
    const [first, second] = splitAt(file, [cut]);

    const output1 = fixer.push(first);
    assert.ok(output1.equals(Buffer.concat([header, fragments[0]])));
    assert.ok(fixer.rest.equals(file.subarray(header.length + fragments[0].length, cut)));
    assert.ok(fixer.header?.equals(header));

    const output2 = fixer.push(second);
    assert.ok(output2.equals(Buffer.concat([header, ...fragments.slice(1)])));
    assert.equal(fixer.rest.length, 0);
  });

  it("returns an empty buffer until a fragment is complete", () => {
    const fixer = createFixer();
    assert.equal(fixer.push(file.subarray(0, 10)).length, 0);
    assert.equal(fixer.header, null);
    assert.equal(fixer.push(file.subarray(10, header.length + 30)).length, 0);
    assert.ok(fixer.header?.equals(header));
    assert.equal(fixer.push(file.subarray(header.length + 30, header.length + 31)).length, 0);
    const output = fixer.push(file.subarray(header.length + 31));
    assert.ok(output.equals(file));
  });

  it("delivers every fragment exactly once for every two-way split", () => {
    for (let cut = 1; cut < file.length; cut++) {
      checkFixer(splitAt(file, [cut]), expected);
    }
  });

  it("delivers every fragment exactly once when fed byte by byte", () => {
    const pieces = splitAt(
      file,
      Array.from({ length: file.length - 1 }, (_, i) => i + 1),
    );
    checkFixer(pieces, expected);
  });

  it("produces the same fragments as chaining fix()", () => {
    const pieces = splitAt(file, [50, 300, 301, 302, 420]);
    const fixer = createFixer();
    fixer.push(pieces[0]);
    let prev = pieces[0];
    for (const piece of pieces.slice(1)) {
      prev = fix(prev, piece);
      const fromFixer = fixer.push(piece);
      const { playable, rest } = splitRestBox(prev);
      assert.ok(fromFixer.length === 0 ? playable.equals(header) : playable.equals(fromFixer));
      assert.ok((rest ?? Buffer.alloc(0)).equals(fixer.rest));
    }
  });

  it("starts over when a chunk starts with a new ftyp box", () => {
    const fixer = createFixer();
    fixer.push(file.subarray(0, header.length + 10));
    assert.equal(fixer.rest.length, 10);
    const otherHeader = Buffer.concat([ftyp(), moov("other")]);
    const { moof, mdat } = fragment(1, Buffer.from("x"));
    const output = fixer.push(Buffer.concat([otherHeader, moof, mdat]));
    assert.ok(output.equals(Buffer.concat([otherHeader, moof, mdat])));
    assert.ok(fixer.header?.equals(otherHeader));
    assert.equal(fixer.rest.length, 0);
  });

  it("keeps the whole incomplete fragment (moof included) as rest", () => {
    const fixer = createFixer();
    fixer.push(file.subarray(0, file.length - 5));
    assert.ok(fixer.rest.equals(fragments[3].subarray(0, -5)));
  });
});
