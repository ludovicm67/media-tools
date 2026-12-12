/**
 * Regenerate the Ogg/Opus fixtures used by the tests.
 *
 * This script is NOT run by the test suite (nor in CI): the generated files are
 * committed. Run it manually from the repository root after `pnpm install`:
 *
 *   node packages/ogg-tools/test/fixtures/generate-fixtures.ts
 *
 * Requirements:
 * - `ffmpeg` with libopus in the PATH;
 * - Playwright Firefox (`pnpm --filter @ludovicm67/media-tools-demo exec playwright install firefox`).
 *
 * Generated files (in this directory):
 * - `ffmpeg-sine.ogg`: 3 s 440 Hz sine encoded by ffmpeg/libopus (32 kbit/s).
 * - `firefox-chunk-NN.ogg`: the raw chunks emitted by Firefox's MediaRecorder
 *   (`audio/ogg;codecs=opus`, timeslice of 500 ms) while recording ~2.5 s of the
 *   fake microphone stream. Only the first chunk carries the header pages; the
 *   concatenation of all chunks is the full recording.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const fixturesDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(fixturesDir, "..", "..", "..", "..");

const TIMESLICE_MS = 500;
const RECORD_MS = 2500;

const generateFfmpegFixture = () => {
  execFileSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=3",
      "-c:a",
      "libopus",
      "-b:a",
      "32k",
      "-map_metadata",
      "-1",
      "-fflags",
      "+bitexact",
      "-flags:a",
      "+bitexact",
      join(fixturesDir, "ffmpeg-sine.ogg"),
    ],
    { stdio: "inherit" },
  );
};

const page = `<!doctype html>
<html><body><script>
window.record = async (timeslice, duration) => {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const recorder = new MediaRecorder(stream, { mimeType: "audio/ogg;codecs=opus" });
  const chunks = [];
  recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
  const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
  recorder.start(timeslice);
  await new Promise((resolve) => setTimeout(resolve, duration));
  recorder.stop();
  await stopped;
  stream.getTracks().forEach((t) => t.stop());
  const out = [];
  for (const chunk of chunks) {
    out.push(Array.from(new Uint8Array(await chunk.arrayBuffer())));
  }
  return out;
};
</script></body></html>`;

const generateFirefoxFixtures = async () => {
  // Playwright (`@playwright/test`) is a dependency of the demo package, not of ogg-tools.
  const requireFromDemo = createRequire(join(repoRoot, "packages/media-tools-demo/package.json"));
  const { firefox } = requireFromDemo("@playwright/test");

  // getUserMedia needs a secure context: http://127.0.0.1 qualifies.
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(page);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  const browser = await firefox.launch({
    firefoxUserPrefs: {
      "media.navigator.streams.fake": true,
      "media.navigator.permission.disabled": true,
    },
  });
  try {
    const browserPage = await browser.newPage();
    await browserPage.goto(`http://127.0.0.1:${port}/`);
    const chunks: number[][] = await browserPage.evaluate(
      ([timeslice, duration]: number[]) =>
        (window as unknown as { record: (t: number, d: number) => Promise<number[][]> }).record(
          timeslice,
          duration,
        ),
      [TIMESLICE_MS, RECORD_MS],
    );

    for (const file of readdirSync(fixturesDir)) {
      if (file.startsWith("firefox-chunk-")) {
        unlinkSync(join(fixturesDir, file));
      }
    }
    chunks.forEach((chunk, index) => {
      const name = `firefox-chunk-${String(index).padStart(2, "0")}.ogg`;
      writeFileSync(join(fixturesDir, name), Uint8Array.from(chunk));
      console.log(`${name}: ${chunk.length} bytes`);
    });
  } finally {
    await browser.close();
    server.close();
  }
};

generateFfmpegFixture();
await generateFirefoxFixtures();
