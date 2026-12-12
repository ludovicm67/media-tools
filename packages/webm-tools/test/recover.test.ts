/**
 * Tests of `recover`: making a WebM chunk playable without the first chunk of the recording.
 *
 * The expected frames are computed from the decoded complete recording: the blocks that are
 * entirely inside the input (plus the block whose ID byte is just before the input, which
 * `recover` restores: Chromium ends every chunk with the first byte of the next SimpleBlock).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { decode, fix, recover, type TagObject } from "../dist/index.js";
import { prng } from "./helpers/ebml.ts";
import { loadFixture, loadRecording } from "./helpers/webm.ts";
import { checkCues, checkOwnDuration, durationOf, structure } from "./helpers/duration.ts";

const TIMEOUT = 120_000;
const names = ["chromium-audio", "chromium-av", "firefox-audio"] as const;

interface Block {
  start: number;
  end: number;
  track: number;
  abs: number;
  payload: string;
  vp8Keyframe: boolean;
}

interface TrackInfo {
  number: number;
  codecId: string;
  type: number;
  channels?: number;
  width?: number;
  height?: number;
}

interface Described {
  blocks: Block[];
  tracks: TrackInfo[];
  /** Start of the first Cluster. */
  headerEnd: number;
  clusters: { start: number; timecodeEnd: number }[];
  elements: string[];
  timecodeScale: number;
}

/** Describe WebM data with the decoder: tracks, blocks (with absolute timestamps). */
const describeWebm = (bytes: Uint8Array): Described => {
  const result: Described = {
    blocks: [],
    tracks: [],
    headerEnd: -1,
    clusters: [],
    elements: [],
    timecodeScale: 1_000_000,
  };
  let timecode = 0;
  let track: Partial<TrackInfo> = {};
  const stack: TagObject[] = [];
  for (const [kind, tag] of decode(bytes).decoded) {
    if (kind === "start") {
      stack.push(tag);
      result.elements.push(tag.name);
      if (tag.name === "Cluster") {
        result.headerEnd = result.headerEnd === -1 ? tag.start : result.headerEnd;
        result.clusters.push({ start: tag.start, timecodeEnd: -1 });
      }
      if (tag.name === "TrackEntry") {
        track = {};
      }
      continue;
    }
    if (kind === "end") {
      stack.pop();
      if (tag.name === "TrackEntry") {
        result.tracks.push(track as TrackInfo);
      }
      continue;
    }
    switch (tag.name) {
      case "TimecodeScale":
        result.timecodeScale = Number(tag.value);
        break;
      case "TrackNumber":
        track.number = Number(tag.value);
        break;
      case "CodecID":
        track.codecId = String(tag.value);
        break;
      case "TrackType":
        track.type = Number(tag.value);
        break;
      case "Channels":
        track.channels = Number(tag.value);
        break;
      case "PixelWidth":
        track.width = Number(tag.value);
        break;
      case "PixelHeight":
        track.height = Number(tag.value);
        break;
      case "Timecode":
        timecode = Number(tag.value);
        result.clusters[result.clusters.length - 1].timecodeEnd = tag.end;
        break;
      case "SimpleBlock": {
        const payload = tag.payload as Buffer;
        result.blocks.push({
          start: tag.start,
          end: tag.end,
          track: tag.track as number,
          abs: timecode + Number(tag.value),
          payload: Buffer.from(payload).toString("hex"),
          vp8Keyframe:
            (payload[0] & 1) === 0 &&
            payload[3] === 0x9d &&
            payload[4] === 0x01 &&
            payload[5] === 0x2a,
        });
        break;
      }
      default:
        break;
    }
  }
  return result;
};

const recordings = Object.fromEntries(
  names.map((name) => {
    const { file, chunks } = loadRecording(name);
    return [name, { file, chunks, described: describeWebm(file) }];
  }),
);

/** The tracks that are recovered, and their expected frames, for `file[start:end]`. */
const expectedFrames = (name: (typeof names)[number], start: number, end: number) => {
  const { described } = recordings[name];
  const restored = described.blocks.find((b) => b.start === start - 1 && b.end <= end);
  const inside = described.blocks.filter(
    (b) => (b.start >= start && b.end <= end) || b === restored,
  );
  const hasHeader = start === 0;
  const frames: Block[] = [];
  const seenKeyframe = new Set<number>();
  for (const block of inside) {
    const track = described.tracks.find((t) => t.number === block.track) as TrackInfo;
    if (track.type === 1) {
      // Video: from the first keyframe on
      if (!seenKeyframe.has(block.track) && !block.vp8Keyframe) {
        continue;
      }
      seenKeyframe.add(block.track);
    }
    frames.push(block);
  }
  return { frames, restored: restored !== undefined, hasHeader, inside };
};

/** The element (block, Timecode or Cluster header) cut by `end`: its start, or `end`. */
const cutElementStart = (name: (typeof names)[number], end: number): number => {
  const { described, file } = recordings[name];
  if (end >= file.length) {
    return end;
  }
  const block = described.blocks.find((b) => b.start < end && end < b.end);
  if (block) {
    return block.start;
  }
  const cluster = described.clusters.find((c) => c.start < end && end < c.timecodeEnd);
  return cluster ? cluster.start : end;
};

/** Check that recovered output has a valid structure, and return its description. */
const checkStructure = (output: Uint8Array, label: string): Described => {
  const decoded = decode(output);
  assert.equal(decoded.truncated, false, `${label}: complete`);
  const described = describeWebm(output);
  assert.deepEqual(
    described.elements.slice(0, 5),
    ["EBML", "Segment", "Info", "Tracks", "TrackEntry"],
    label,
  );
  assert.ok(described.elements.includes("Cluster"), `${label}: has a Cluster`);
  // Absolute block times: start at 0 and never decrease, per track
  assert.equal(Math.min(...described.blocks.map((b) => b.abs)), 0, `${label}: starts at 0`);
  const last = new Map<number, number>();
  for (const block of described.blocks) {
    assert.ok(block.abs >= (last.get(block.track) ?? 0), `${label}: increasing times`);
    last.set(block.track, block.abs);
  }
  // Like the outputs of fix: the Duration of the recovered media, and Cues
  checkOwnDuration(output, label);
  checkCues(output, true);
  return described;
};

/** Distances between the frames of each track (in timestamp units). */
const distances = (blocks: Block[]): string =>
  [...new Set(blocks.map((b) => b.track))]
    .map((track) => {
      const times = blocks.filter((b) => b.track === track).map((b) => b.abs);
      return `${track}: ${times.map((t) => t - times[0]).join(",")}`;
    })
    .join(" | ");

describe("recover", { timeout: TIMEOUT }, () => {
  for (const name of names) {
    test(`recovers every chunk of ${name} but the first, with a synthesized header`, () => {
      const { chunks, described: original } = recordings[name];
      let start = chunks[0].length;
      for (const [i, chunk] of chunks.slice(1).entries()) {
        const label = `${name} chunk ${i + 1}`;
        const end = start + chunk.length;
        const { frames, restored } = expectedFrames(name, start, end);
        const { data, report } = recover(chunk);
        const out = checkStructure(data, label);

        // Exactly the complete frames of the chunk, in order
        assert.deepEqual(
          out.blocks.map((b) => `${b.track}:${b.payload}`),
          frames.map((b) => `${b.track}:${b.payload}`),
          `${label}: frames`,
        );
        // The time between the frames of each track is preserved
        assert.equal(distances(out.blocks), distances(frames), `${label}: timing`);

        // Header: the inferable fields match the real header of the recording
        for (const track of out.tracks) {
          const real = original.tracks.find((t) => t.number === track.number) as TrackInfo;
          assert.equal(track.codecId, real.codecId, `${label}: codec`);
          assert.equal(track.type, real.type, `${label}: type`);
          assert.equal(track.channels, real.channels, `${label}: channels`);
          assert.equal(track.width, real.width, `${label}: width`);
          assert.equal(track.height, real.height, `${label}: height`);
        }
        assert.equal(out.timecodeScale, original.timecodeScale);

        // Report
        const tracks = [...new Set(frames.map((b) => b.track))].sort();
        assert.equal(report.header, "synthesized");
        assert.deepEqual(
          report.tracks.map((t) => t.id),
          tracks,
        );
        assert.equal(report.frames, frames.length, `${label}: frames`);
        assert.equal(report.skippedBytes, 0, `${label}: skipped`);
        assert.equal(report.trailingBytes, end - cutElementStart(name, end), `${label}: trailing`);
        assert.equal(report.invalidBytes, 0);
        assert.equal(
          report.notes.includes("Restored the missing ID byte of the first SimpleBlock"),
          restored,
          `${label}: restored`,
        );
        const blocksIn = recordings[name].described.blocks.filter(
          (b) =>
            (b.start >= start - (restored ? 1 : 0) && b.end <= end) ||
            (b.start < end && b.end > end && b.start >= start),
        );
        assert.equal(report.droppedFrames, blocksIn.length - frames.length, `${label}: dropped`);
        assert.equal(
          report.droppedTracks.reduce((t, d) => t + d.frames, 0),
          blocksIn.filter((b) => b.end <= end && !tracks.includes(b.track)).length,
        );
        start = end;
      }
    });
  }

  test("recovers arbitrary byte ranges of the recordings", () => {
    const random = prng(1234);
    for (const name of names) {
      const { file } = recordings[name];
      for (let n = 0; n < 80; n++) {
        const start = 1 + Math.floor(random() * (file.length - 100));
        const end = Math.min(file.length, start + 50 + Math.floor(random() * 3000));
        const label = `${name} [${start}, ${end})`;
        const { frames } = expectedFrames(name, start, end);
        if (frames.filter((f) => f.track === frames[0]?.track).length === 0) {
          assert.throws(() => recover(file.subarray(start, end)), /Nothing to recover/, label);
          continue;
        }
        let result;
        try {
          result = recover(file.subarray(start, end));
        } catch (error) {
          // Only acceptable when no track can be identified (a lone frame, for example)
          assert.match((error as Error).message, /Nothing to recover/, label);
          assert.ok(frames.length <= 2, `${label}: ${(error as Error).message}`);
          continue;
        }
        const { data, report } = result;
        const out = checkStructure(data, label);
        const recovered = out.blocks.map((b) => `${b.track}:${b.payload}`);
        const kept = frames.filter((b) => report.tracks.some((t) => t.id === b.track));
        assert.deepEqual(
          recovered,
          kept.map((b) => `${b.track}:${b.payload}`),
          `${label}: frames`,
        );
        assert.equal(distances(out.blocks), distances(kept), `${label}: timing`);
        assert.equal(report.frames, kept.length);
        assert.equal(report.trailingBytes, end - cutElementStart(name, end), `${label}: trailing`);
        // The dropped tracks are the ones that can not be identified from these frames
        for (const dropped of report.droppedTracks) {
          assert.ok(
            !kept.some((b) => b.track === dropped.id),
            `${label}: track ${dropped.id} dropped`,
          );
        }
      }
    }
  });

  test("synthesizes a VP8 track from a keyframe (frame size), with the audio track", () => {
    const { file, described } = recordings["chromium-av"];
    // From the first Cluster on: the first video frame is a keyframe
    const { data, report } = recover(file.subarray(described.headerEnd));
    const out = checkStructure(data, "av");
    assert.deepEqual(
      out.tracks.map((t) => [t.number, t.codecId, t.width, t.height, t.channels]),
      described.tracks.map((t) => [t.number, t.codecId, t.width, t.height, t.channels]),
    );
    assert.equal(out.blocks.length, described.blocks.length);
    assert.deepEqual(report.tracks.find((t) => t.type === "video")?.inferred, [
      "codec",
      "timecodeScale",
      "width",
      "height",
    ]);
    // Starting after the keyframe: video frames are dropped until the next keyframe (none)
    const second = described.blocks.find((b) => b.track === 1 && !b.vp8Keyframe) as Block;
    const later = recover(file.subarray(second.start));
    assert.deepEqual(
      later.report.tracks.map((t) => t.codec),
      ["opus"],
    );
    assert.equal(later.report.droppedTracks[0].id, 1);
    assert.match(later.report.droppedTracks[0].reason, /VP8/);
    // dropVideo hint
    const audioOnly = recover(file.subarray(described.headerEnd), { hints: { dropVideo: true } });
    assert.deepEqual(
      audioOnly.report.tracks.map((t) => t.codec),
      ["opus"],
    );
  });

  test("uses the header found in the chunk (with the Duration of the recovered data)", () => {
    for (const name of names) {
      const { chunks, file } = recordings[name];
      const { data, report } = recover(chunks[0]);
      assert.equal(report.header, "data");
      const out = checkStructure(data, name);
      assert.deepEqual(out.tracks, recordings[name].described.tracks);
      assert.ok(!out.elements.includes("SeekHead"));
      // A single Duration (checked by checkStructure): the one of the recovered data
      assert.equal(decode(data).decoded.filter(([, tag]) => tag.name === "Duration").length, 1);
      assert.equal(report.skippedBytes, recordings[name].described.headerEnd);
      void file;
    }
  });

  for (const name of names) {
    test(`grafts the header of another ${name} recording (donor)`, () => {
      const donor = loadFixture(`${name}-donor.webm`);
      const donorDescribed = describeWebm(donor);
      const { chunks } = recordings[name];
      let start = chunks[0].length;
      for (const [i, chunk] of chunks.slice(1).entries()) {
        const label = `${name} chunk ${i + 1} with a donor`;
        const end = start + chunk.length;
        start = end;
        const { data, report } = recover(chunk, { header: donor });
        const out = checkStructure(data, label);
        assert.equal(report.header, "donor");
        const kept = donorDescribed.tracks.filter((t) =>
          report.tracks.some((r) => r.id === t.number),
        );
        assert.deepEqual(out.tracks, kept, `${label}: the donor's tracks`);
        // The EBML header is the donor's
        const ebmlEnd = decode(donor).decoded.find(([, tag]) => tag.name === "EBML")?.[1].end;
        assert.deepEqual(
          Buffer.from(data.subarray(0, ebmlEnd)),
          Buffer.from(donor.subarray(0, ebmlEnd)),
        );
        const { frames } = expectedFrames(name, end - chunk.length, end);
        assert.deepEqual(
          out.blocks.map((b) => b.payload),
          frames.filter((b) => report.tracks.some((t) => t.id === b.track)).map((b) => b.payload),
          label,
        );
      }
    });
  }

  for (const name of names) {
    test(`a ${name} donor that is an output of fix or of recover gives its header only`, () => {
      const { chunks } = recordings[name];
      // An output of fix with the Duration of almost the whole recording (and Cues for audio)
      const fixDonor = fix(chunks[0], Buffer.concat(chunks.slice(1)));
      // A recovered output, with a Duration and Cues (the CLI uses it as donor for the next chunks)
      const recoveredDonor = recover(chunks[3], { header: fixDonor }).data;
      assert.ok(structure(fixDonor).cuePoints.length > 0 || name === "chromium-av");
      assert.ok(structure(recoveredDonor).cuePoints.length > 0);
      const donors = [
        ["fix", fixDonor],
        ["recover", recoveredDonor],
      ] as const;
      // The video frames of chromium-av chunk 3 can not be identified (no keyframe), so its
      // recovered output only has the audio track: it is no donor for chunks with video frames
      for (const [kind, header] of name === "chromium-av" ? donors.slice(0, 1) : donors) {
        for (const index of [2, chunks.length - 2]) {
          const label = `${name} chunk ${index} with an output of ${kind} as donor`;
          const { data, report } = recover(chunks[index], { header });
          assert.equal(report.header, "donor");
          // The Duration (checked against the recovered frames) and the Cues are not the donor's
          const out = checkStructure(data, label);
          if (kind === "fix") {
            assert.ok((durationOf(data) as number) < (durationOf(header) as number) / 4, label);
          }
          // The complete frames of the chunk
          const end = chunks.slice(0, index + 1).reduce((total, c) => total + c.length, 0);
          const { frames } = expectedFrames(name, end - chunks[index].length, end);
          assert.deepEqual(
            out.blocks.map((b) => b.payload),
            frames.filter((b) => report.tracks.some((t) => t.id === b.track)).map((b) => b.payload),
            label,
          );
        }
      }
    });
  }

  test("renumbers a single track to match the donor, and rejects mismatching tracks", () => {
    const firefox = recordings["firefox-audio"].chunks[3]; // track 2
    const chromiumDonor = loadFixture("chromium-audio-donor.webm"); // track 1
    const { data, report } = recover(firefox, { header: chromiumDonor });
    const out = checkStructure(data, "renumbered");
    assert.deepEqual([...new Set(out.blocks.map((b) => b.track))], [1]);
    assert.deepEqual(
      out.blocks.map((b) => b.payload),
      describeWebm(recover(firefox).data).blocks.map((b) => b.payload),
    );
    assert.ok(report.notes.includes("Renumbered track 2 to the header's track 1"));

    // Chromium audio track 1 is Opus, but track 1 of the audio+video donor is VP8
    const avDonor = loadFixture("chromium-av-donor.webm");
    assert.throws(
      () => recover(recordings["chromium-audio"].chunks[3], { header: avDonor }),
      /looks like opus, but it is V_VP8/,
    );
    assert.throws(
      () => recover(recordings["chromium-audio"].chunks[3], { header: Buffer.from("nothing") }),
      /header donor/,
    );
  });

  test("skips garbage before and in the middle of the data", () => {
    const { file, described } = recordings["firefox-audio"];
    const second = described.clusters[1].start;
    const garbage = Buffer.alloc(300, 0x1f);
    const input = Buffer.concat([
      Buffer.from([0xa3, 0x85, 0x81]),
      file.subarray(described.headerEnd + 40, second - 10),
      garbage,
      file.subarray(second, second + 2000),
    ]);
    const { data, report } = recover(input);
    const out = checkStructure(data, "garbage");
    assert.ok(report.skippedBytes > 0);
    assert.ok(report.invalidBytes >= garbage.length);
    const expected = described.blocks.filter(
      (b) =>
        (b.start >= described.headerEnd + 40 && b.end <= second - 10) ||
        (b.start >= second && b.end <= second + 2000),
    );
    assert.deepEqual(
      out.blocks.map((b) => b.payload),
      expected.map((b) => b.payload),
    );
    assert.equal(report.confidence, "medium");
  });

  test("uses the hints", () => {
    const chunk = recordings["chromium-audio"].chunks[5];
    const { data, report } = recover(chunk, {
      hints: { channels: 2, preSkip: 312, sampleRate: 44100, timecodeScale: 1_000_000 },
    });
    const decoded = decode(data).decoded;
    const value = (name: string) => decoded.find(([, tag]) => tag.name === name)?.[1];
    assert.equal(value("Channels")?.value, 2);
    assert.equal(value("SamplingFrequency")?.value, 44100);
    assert.equal(value("CodecDelay")?.value, 6_500_000);
    const head = value("CodecPrivate")?.data as Buffer;
    assert.equal(head.toString("latin1", 0, 8), "OpusHead");
    assert.equal(head.readUInt16LE(10), 312);
    assert.deepEqual(report.tracks[0].guessed, [
      "timecodeScale",
      "channels",
      "preSkip",
      "sampleRate",
    ]);
    assert.throws(() => recover(chunk, { hints: { channels: 0 } }), RangeError);
  });

  test("fails clearly on garbage, empty and truncated input, without hanging", () => {
    const random = prng(99);
    for (let n = 0; n < 30; n++) {
      const garbage = Buffer.from(
        Array.from({ length: 1 + Math.floor(random() * 30000) }, () => Math.floor(random() * 256)),
      );
      assert.throws(() => recover(garbage), /Nothing to recover/);
    }
    assert.throws(() => recover(new Uint8Array(0)), /Nothing to recover/);
    const { file, described } = recordings["chromium-audio"];
    // A lone truncated block
    const block = described.blocks[20];
    assert.throws(() => recover(file.subarray(block.start, block.end - 1)), /Nothing to recover/);
    // A header without any Cluster
    assert.throws(() => recover(file.subarray(0, described.headerEnd)), /Nothing to recover/);
  });
});

const isInstalled = (command: string, ...args: string[]): boolean =>
  spawnSync(command, args, { stdio: "ignore" }).status === 0;

describe("recover outputs with ffprobe and mkvinfo (local only)", { timeout: TIMEOUT }, () => {
  const hasTools = isInstalled("ffprobe", "-version") && isInstalled("mkvinfo", "--version");
  test(
    "are read without any error",
    { skip: !hasTools && "ffprobe/mkvinfo are not installed" },
    () => {
      const dir = mkdtempSync(join(tmpdir(), "webm-tools-recover-"));
      try {
        for (const name of names) {
          const { chunks, file } = recordings[name];
          const donor = loadFixture(`${name}-donor.webm`);
          const third = Math.floor(file.length / 3);
          const inputs = [...chunks.slice(1), file.subarray(third + 5, 2 * third + 9)];
          for (const [i, input] of inputs.entries()) {
            for (const options of [{}, { header: donor }]) {
              const { data, report } = recover(input, options);
              const path = join(dir, `${name}-${i}.webm`);
              writeFileSync(path, data);
              const probe = spawnSync(
                "ffprobe",
                ["-v", "error", "-show_entries", "packet=stream_index", "-of", "csv=p=0", path],
                { encoding: "utf8" },
              );
              assert.equal(probe.status, 0, probe.stderr);
              assert.equal(probe.stderr, "", `${name} ${i}: ${probe.stderr}`);
              assert.equal(probe.stdout.trim().split("\n").length, report.frames, `${name} ${i}`);
              const mkvinfo = spawnSync("mkvinfo", [path], { encoding: "utf8" });
              assert.equal(mkvinfo.status, 0, mkvinfo.stdout);
              assert.doesNotMatch(mkvinfo.stdout, /error|warning/i, `${name} ${i}`);
            }
          }
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
