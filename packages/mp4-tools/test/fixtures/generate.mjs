#!/usr/bin/env node
/**
 * Generate the MP4 test fixtures. This script is NOT run by the tests or in CI:
 * the generated files are committed. Run it manually to refresh them:
 *
 *     node packages/mp4-tools/test/fixtures/generate.mjs
 *
 * Requirements: the Playwright WebKit browser (`pnpm --filter @ludovicm67/media-tools-demo exec
 * playwright install webkit`) and `ffmpeg` in the PATH.
 *
 * It generates:
 *
 * - `webkit/chunk-NN.mp4`: a real ~4s audio recording made by WebKit's MediaRecorder (`audio/mp4`)
 *   from the mock microphone that Playwright WebKit exposes, recorded with `start(500)` so that each
 *   file is one raw `dataavailable` chunk, exactly like Safari sends them to the demo:
 *   `chunk-00.mp4` is `ftyp moov moof mdat`, the next ones are `moof mdat`.
 *   The page is served from http://127.0.0.1 because `getUserMedia` requires a secure context.
 *   The `webkit-mp4` e2e project of the demo replays these chunks (its `interval` must match the
 *   500 ms timeslice).
 *
 * - `ffmpeg-sine.mp4`: a 3s 440Hz sine, fragmented like Safari does (`empty_moov`, `default_base_moof`,
 *   ~0.5s fragments), with additional `udta` (in `moov`) and a trailing `mfra` box.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const fixturesDir = dirname(fileURLToPath(import.meta.url));
const recordingDurationMs = 4000;
const timesliceMs = 500;

const recordWithWebKit = async () => {
  // Playwright (`@playwright/test`) is a dependency of the demo package, not of this package.
  const require = createRequire(join(fixturesDir, "../../../media-tools-demo/package.json"));
  const { webkit } = require("@playwright/test");

  const html = `<!doctype html><html><body><script>
    window.record = async (durationMs, timesliceMs) => {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream, { mimeType: "audio/mp4" });
      const chunks = [];
      recorder.ondataavailable = (event) => chunks.push(event.data);
      const stopped = new Promise((resolve) => (recorder.onstop = resolve));
      recorder.start(timesliceMs);
      await new Promise((resolve) => setTimeout(resolve, durationMs));
      recorder.stop();
      await stopped;
      const result = [];
      for (const chunk of chunks) {
        result.push(Array.from(new Uint8Array(await chunk.arrayBuffer())));
      }
      return { mimeType: recorder.mimeType, chunks: result };
    };
  </script></body></html>`;

  const server = http.createServer((_request, response) => {
    response.setHeader("content-type", "text/html");
    response.end(html);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await webkit.launch();
  try {
    const context = await browser.newContext({ permissions: ["microphone"] });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const { mimeType, chunks } = await page.evaluate(
      ([duration, timeslice]) => window.record(duration, timeslice),
      [recordingDurationMs, timesliceMs],
    );
    console.log(`WebKit ${browser.version()} recorded ${chunks.length} chunks (${mimeType})`);

    const outputDir = join(fixturesDir, "webkit");
    rmSync(outputDir, { recursive: true, force: true });
    mkdirSync(outputDir, { recursive: true });
    chunks
      .filter((chunk) => chunk.length > 0)
      .forEach((chunk, i) => {
        writeFileSync(
          join(outputDir, `chunk-${String(i).padStart(2, "0")}.mp4`),
          Buffer.from(chunk),
        );
      });
    console.log(readdirSync(outputDir).join(", "));
  } finally {
    await browser.close();
    server.close();
  }
};

const generateWithFfmpeg = () => {
  const output = join(fixturesDir, "ffmpeg-sine.mp4");
  const result = spawnSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=3",
      "-c:a",
      "aac",
      "-b:a",
      "32k",
      "-ac",
      "1",
      "-movflags",
      "frag_keyframe+empty_moov+default_base_moof",
      "-frag_duration",
      "500000",
      output,
    ],
    { stdio: "inherit" },
  );
  if (result.status !== 0) {
    throw new Error("ffmpeg failed");
  }
  console.log(`Generated ${output}`);
};

await recordWithWebKit();
generateWithFfmpeg();
