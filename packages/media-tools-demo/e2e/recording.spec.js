// @ts-check
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test as base, expect } from "@playwright/test";
import { mp4, ogg, recover, webm } from "@ludovicm67/media-tools";
import { installReplayRecorder } from "./replay-recorder.js";

/**
 * @typedef {"webm" | "ogg" | "mp4"} Format
 * @typedef {"timeslice" | "requestData"} Chunking
 * @typedef {{ name: string, content: Buffer }} RecordedFile
 * @typedef {{ duration?: number, error?: string }} DecodeResult
 * @typedef {import("./replay-recorder.js").ReplayOptions} ReplayOptions
 */

const recordsDir = /** @type {string} */ (process.env.E2E_RECORDS_DIR);

// Interval between two chunks, and number of chunks to wait for before
// stopping the recording (the stop produces one more, usually non-empty, chunk).
const chunkInterval = 1000;
const minChunks = 3;
// Decoded durations of the fixed chunks may differ a bit from the full
// recording (codec frame alignment, encoder delay, partial frames carried over
// to the next chunk); allow this much per chunk.
const durationTolerancePerChunk = 0.1;

const test = base.extend(
  /** @type {import("@playwright/test").Fixtures<{ format: Format, chunking: Chunking, replay: ReplayOptions | undefined }>} */ ({
    format: ["webm", { option: true }],
    chunking: ["timeslice", { option: true }],
    // Replay the chunks of a real recording instead of recording (see replay-recorder.js)
    replay: [undefined, { option: true }],
  }),
);

/**
 * Check the structure of a fixed chunk, using the media-tools library.
 * Soft assertions report all the problems while still checking whether the
 * chunk is playable.
 *
 * @type {Record<Format, (content: Buffer, index: number) => void>}
 */
const structureChecks = {
  webm: (content, index) => {
    const { decoded } = webm.decode(content);
    const startedElements = decoded
      .filter(([type]) => type === "start")
      .map(([, element]) => element.name);
    expect.soft(startedElements[0], "starts with an EBML header").toBe("EBML");
    expect.soft(startedElements, "has a Tracks element").toContain("Tracks");
    expect.soft(startedElements, "has a Cluster").toContain("Cluster");
    // The outputs of fix() (all the chunks but the first one, which is uploaded as is) have a
    // Duration (MediaRecorder doesn't write it) and Cues, which players need to seek
    if (index > 0) {
      const duration = decoded.find(([, element]) => element.name === "Duration")?.[1].value;
      expect.soft(Number(duration), "has a Duration").toBeGreaterThan(0);
      expect.soft(startedElements, "has Cues").toContain("Cues");
    }

    // Absolute block times (Cluster Timecode + block timestamp, which is
    // relative to its Cluster) must start near 0 and increase without big
    // gaps, for each track.
    let clusterTimecode = 0;
    let blocks = 0;
    /** @type {Map<number, number>} */
    const lastTimeByTrack = new Map();
    for (const [type, element] of decoded) {
      if (type !== "tag") {
        continue;
      }
      if (element.name === "Timecode") {
        clusterTimecode = Number(element.value);
        continue;
      }
      if (element.name !== "SimpleBlock" && element.name !== "Block") {
        continue;
      }
      blocks += 1;
      const track = Number(element.track ?? 0);
      const time = clusterTimecode + Number(element.value);
      const previous = lastTimeByTrack.get(track) ?? 0;
      const difference = time - previous;
      const where = `track ${track}, block @ ${time} ms (previous: ${previous} ms)`;
      expect.soft(difference, `time goes backwards: ${where}`).toBeGreaterThanOrEqual(0);
      expect.soft(difference, `time gap: ${where}`).toBeLessThan(100);
      if (difference < 0 || difference >= 100) {
        break; // report only the first problem of the file
      }
      lastTimeByTrack.set(track, time);
    }
    expect.soft(blocks, "has blocks").toBeGreaterThan(0);
  },

  ogg: (content) => {
    const { pages, rest } = ogg.parse(content);
    expect
      .soft(
        pages.slice(0, 2).map((page) => page.type),
        "starts with OpusHead and OpusTags pages",
      )
      .toEqual(["Opus Head", "Opus Tags"]);
    const dataPages = pages.slice(2);
    expect.soft(dataPages.length, "has audio pages").toBeGreaterThan(0);
    expect
      .soft(
        dataPages.filter((page) => page.isMetadata).length,
        "no metadata pages after the headers",
      )
      .toBe(0);
    expect.soft(rest.length, "only contains complete pages").toBe(0);

    // Same logical bitstream, strictly increasing page sequence numbers
    // (no duplicated or reordered pages), non-decreasing granule positions.
    const issues = [];
    const serial = pages[0]?.content.readUInt32LE(14);
    let lastSequence = -1;
    let lastGranule = -1n;
    for (const page of pages) {
      const sequence = page.content.readUInt32LE(18);
      const granule = page.content.readBigInt64LE(6);
      if (page.content.readUInt32LE(14) !== serial) {
        issues.push(`page ${sequence}: other bitstream serial number`);
      }
      if (sequence <= lastSequence) {
        issues.push(`page ${sequence}: sequence number after page ${lastSequence}`);
      }
      if (granule !== -1n && granule < lastGranule) {
        issues.push(`page ${sequence}: granule position ${granule} < ${lastGranule}`);
      }
      lastSequence = sequence;
      lastGranule = granule === -1n ? lastGranule : granule;
    }
    expect.soft(issues, "pages are in order, without duplicates").toEqual([]);
  },

  mp4: (content) => {
    const { ftyp, moov, chunks, rest } = mp4.parse(content);
    expect.soft(ftyp, "has a ftyp box").toBeTruthy();
    expect.soft(moov, "has a moov box").toBeTruthy();
    expect.soft(content.subarray(4, 8).toString("latin1"), "starts with the ftyp box").toBe("ftyp");
    expect.soft(chunks.length, "has moof+mdat boxes").toBeGreaterThanOrEqual(2);
    expect
      .soft(chunks.map((chunk) => chunk.type).join(","), "moof and mdat boxes alternate")
      .toBe(Array.from({ length: chunks.length / 2 }, () => "moof,mdat").join(","));
    expect.soft(rest?.length ?? 0, "only contains complete boxes").toBe(0);
  },
};

/**
 * Decode audio data in the browser of the page.
 *
 * @param {import("@playwright/test").Page} page
 * @param {Buffer} content
 * @returns {Promise<DecodeResult>}
 */
const decodeInBrowser = (page, content) =>
  page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const audioContext = new AudioContext();
    try {
      const audioBuffer = await audioContext.decodeAudioData(bytes.buffer);
      return { duration: audioBuffer.duration };
    } catch (error) {
      return { error: String(error) };
    } finally {
      await audioContext.close();
    }
  }, content.toString("base64"));

/**
 * Read the files recorded by the backend for a user.
 *
 * @param {string} userId
 * @param {string} prefix
 * @returns {Promise<RecordedFile[]>} The files, in recording order.
 */
const readRecordedFiles = async (userId, prefix) => {
  const names = (await readdir(recordsDir))
    .filter((name) => name.startsWith(`${prefix}${userId}-`))
    .sort(); // file names end with a ULID: sorting by name sorts by upload time
  return Promise.all(
    names.map(async (name) => ({ name, content: await readFile(join(recordsDir, name)) })),
  );
};

test("records chunks that are fixed, stored and playable on their own", async ({
  page,
  format,
  chunking,
  replay,
}, testInfo) => {
  /** @type {string[]} */
  const pageErrors = [];
  /** @type {string[]} */
  const backendFailures = [];
  /** @type {string[]} */
  const consoleMessages = [];
  page.on("pageerror", (error) => pageErrors.push(error.stack || error.message));
  page.on("console", (message) => consoleMessages.push(`[${message.type()}] ${message.text()}`));
  page.on("response", async (response) => {
    if (response.url().includes("/backend/") && !response.ok()) {
      backendFailures.push(
        `HTTP ${response.status()} ${response.url()}: ${await response.text().catch(() => "")}`,
      );
    }
  });
  page.on("requestfailed", (request) => {
    if (request.url().includes("/backend/")) {
      backendFailures.push(`${request.failure()?.errorText} ${request.url()}`);
    }
  });

  const html = page.locator("html");
  const status = page.locator("#status");
  let userId = "";

  // A replayed recording comes with its own interval between chunks
  const interval = replay?.interval ?? chunkInterval;

  try {
    if (replay) {
      const replayedChunks = await installReplayRecorder(page, replay);
      // The recording is stopped after `minChunks` chunks, and gives one more
      expect(replayedChunks, "chunks to replay").toBeGreaterThan(minChunks + 1);
      testInfo.annotations.push({ type: "replay", description: replay.chunksDir });
    }
    await page.goto(`/?format=${format}&interval=${interval}&chunking=${chunking}`);
    await expect(html).toHaveAttribute("data-app-ready", "true");
    await expect(status).toBeEmpty();
    await expect(html).toHaveAttribute("data-format", format);
    await expect(page.locator("#formatInfo")).toContainText(`audio/${format}`);
    userId = /** @type {string} */ (await html.getAttribute("data-user-id"));
    expect(userId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);

    // Record through the UI
    await page.getByRole("button", { name: "Start" }).click();
    await expect(html).toHaveAttribute("data-recording-state", "recording");
    const mimeType = await html.getAttribute("data-mime-type");
    testInfo.annotations.push({ type: "mimeType", description: mimeType ?? "" });

    await expect(async () => {
      await expect(status).toBeEmpty(); // fail fast on errors
      expect(Number(await html.getAttribute("data-chunks-sent"))).toBeGreaterThanOrEqual(minChunks);
    }).toPass({ timeout: interval * (minChunks + 10), intervals: [100] });

    // Stop in the middle of a chunk: a final chunk of only one or two codec
    // frames can't be decoded on its own by some browsers (not a fix issue).
    await page.waitForTimeout(interval / 2);
    await page.getByRole("button", { name: "Stop" }).click();
    await expect(html).toHaveAttribute("data-recording-state", "stopped", { timeout: 15_000 });
    await expect(status).toBeEmpty();
    expect(await html.getAttribute("data-errors")).toBe("0");
    expect(pageErrors, "page errors").toEqual([]);
    expect(backendFailures, "failed backend requests").toEqual([]);

    const chunksSent = Number(await html.getAttribute("data-chunks-sent"));
    expect(chunksSent).toBeGreaterThanOrEqual(minChunks);
    // Raw chunks with only headers are not uploaded as fixed chunks
    const rawChunksSent = Number(await html.getAttribute("data-raw-chunks-sent"));
    expect(rawChunksSent).toBeGreaterThanOrEqual(chunksSent);
    expect(rawChunksSent).toBeLessThanOrEqual(chunksSent + 1);

    // Files stored by the backend
    const fixedFiles = await readRecordedFiles(userId, "");
    const debugFiles = await readRecordedFiles(userId, "debug-");
    for (const file of fixedFiles) {
      await testInfo.attach(file.name, { body: file.content, contentType: mimeType ?? undefined });
    }
    expect(fixedFiles.length, "number of fixed files").toBe(chunksSent);
    expect(debugFiles.length, "number of debug files").toBe(rawChunksSent);
    for (const file of [...fixedFiles, ...debugFiles]) {
      expect(file.name.endsWith(`.${format}`), `${file.name} extension`).toBe(true);
      expect(file.content.length, `${file.name} size`).toBeGreaterThan(0);
    }

    // The raw chunks, concatenated, form the complete recording
    const fullRecording = await decodeInBrowser(
      page,
      Buffer.concat(debugFiles.map((file) => file.content)),
    );
    expect(fullRecording.error, "decoding the full recording").toBeUndefined();
    const fullDuration = /** @type {number} */ (fullRecording.duration);
    expect(fullDuration).toBeGreaterThan((interval / 1000) * (minChunks - 1));

    // Each fixed chunk has a valid structure and is playable on its own
    let fixedDuration = 0;
    for (const [index, file] of fixedFiles.entries()) {
      await test.step(`chunk ${index}: ${file.name}`, async () => {
        structureChecks[format](file.content, index);
        const decoded = await decodeInBrowser(page, file.content);
        expect.soft(decoded.error, `decoding ${file.name}`).toBeUndefined();
        expect.soft(decoded.duration ?? 0, `duration of ${file.name}`).toBeGreaterThan(0);
        fixedDuration += decoded.duration ?? 0;
      });
    }

    // The raw chunks are recoverable without the first one (as if it was lost): what can be
    // saved from each of them plays on its own
    for (const [index, file] of debugFiles.entries()) {
      if (index === 0) {
        continue;
      }
      await test.step(`recover raw chunk ${index}: ${file.name}`, async () => {
        let result;
        try {
          result = recover(file.content);
        } catch (error) {
          // A tiny last chunk (one or two codec frames) may not be identifiable
          expect.soft(String(error), `recovering ${file.name}`).toMatch(/Nothing to recover/);
          expect
            .soft(index, `only the last chunk may be unrecoverable`)
            .toBe(debugFiles.length - 1);
          return;
        }
        expect.soft(result.mediaType, `media type of ${file.name}`).toBe(format);
        if (result.report.frames < 5) {
          return; // Too short to be decoded by some browsers
        }
        const decoded = await decodeInBrowser(page, result.data);
        expect.soft(decoded.error, `decoding the recovered ${file.name}`).toBeUndefined();
        expect
          .soft(decoded.duration ?? 0, `duration of the recovered ${file.name}`)
          .toBeGreaterThan(0);
      });
    }

    // No audio lost or duplicated by the fix
    const tolerance = durationTolerancePerChunk * fixedFiles.length;
    testInfo.annotations.push({
      type: "durations",
      description: `full recording: ${fullDuration.toFixed(3)}s, sum of fixed chunks: ${fixedDuration.toFixed(3)}s (${fixedFiles.length} chunks)`,
    });
    expect(fixedDuration, "sum of the durations of the fixed chunks").toBeGreaterThanOrEqual(
      fullDuration - tolerance,
    );
    expect(fixedDuration, "sum of the durations of the fixed chunks").toBeLessThanOrEqual(
      fullDuration + tolerance,
    );
  } finally {
    await testInfo.attach("console", {
      body: consoleMessages.join("\n"),
      contentType: "text/plain",
    });
    // Set E2E_KEEP_RECORDS=1 to keep the recorded files (in .e2e-records/)
    if (userId && process.env.E2E_KEEP_RECORDS !== "1") {
      for (const name of (await readdir(recordsDir)).filter((n) => n.includes(userId))) {
        await rm(join(recordsDir, name));
      }
    }
  }
});
