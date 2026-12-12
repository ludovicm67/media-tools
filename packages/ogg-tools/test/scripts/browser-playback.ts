/**
 * Manual check (not run by the test suite nor in CI): play the outputs of `fix`
 * in Firefox and Chromium (Playwright) and check `decodeAudioData` and `<audio>`.
 *
 * Run from the repository root after `pnpm run build`:
 *
 *   node packages/ogg-tools/test/scripts/browser-playback.ts
 *
 * Requires Playwright browsers:
 * `pnpm --filter @ludovicm67/media-tools-demo exec playwright install firefox chromium`.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chainFix } from "../helpers/chain.ts";
import {
  firefoxChunks,
  loadFixture,
  opusSamples,
  readOpus,
  repaginate,
  splitAt,
} from "../helpers/ogg.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const requireFromDemo = createRequire(join(repoRoot, "packages/media-tools-demo/package.json"));
const { firefox, chromium } = requireFromDemo("@playwright/test");

const files = new Map<string, Buffer>();
const addChain = (name: string, chunks: Buffer[]) => {
  chainFix(chunks)
    .slice(1)
    .forEach((output, i) => {
      if (readOpus(output).audioPackets.length > 0) {
        files.set(`${name}-${i + 1}.ogg`, output);
      }
    });
};
addChain("firefox-chunks", firefoxChunks());
for (const [name, data] of [
  ["ffmpeg", loadFixture("ffmpeg-sine.ogg")],
  ["ffmpeg-spanning", repaginate(loadFixture("ffmpeg-sine.ogg"), 3)],
  ["firefox-spanning", repaginate(Buffer.concat(firefoxChunks()), 5)],
] as const) {
  addChain(
    name,
    splitAt(
      data,
      [1, 2, 3, 4].map((i) => Math.floor((data.length / 5) * i) + 13),
    ),
  );
}

const server = createServer((request, response) => {
  const file = files.get((request.url ?? "/").slice(1));
  response.writeHead(200, { "content-type": file ? "audio/ogg" : "text/html" });
  response.end(file ?? "<!doctype html><title>playback</title>");
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

let failures = 0;
for (const [browserName, browserType] of [
  ["firefox", firefox],
  ["chromium", chromium],
] as const) {
  const browser = await browserType.launch({
    args: browserName === "chromium" ? ["--autoplay-policy=no-user-gesture-required"] : [],
    firefoxUserPrefs: browserName === "firefox" ? { "media.autoplay.default": 0 } : undefined,
  });
  const page = await browser.newPage();
  await page.goto(url);
  for (const [name, data] of files) {
    const expected =
      readOpus(data).audioPackets.reduce((total, packet) => total + opusSamples(packet.data), 0) /
      48000;
    const result = await page.evaluate(async (fileName: string) => {
      const buffer = await (await fetch(`/${fileName}`)).arrayBuffer();
      let decoded = -1;
      try {
        decoded = (await new OfflineAudioContext(1, 48000, 48000).decodeAudioData(buffer)).duration;
      } catch {
        // Reported below.
      }
      const audio = new Audio();
      audio.muted = true;
      const played = await new Promise<number>((resolve) => {
        const timeout = setTimeout(() => resolve(-1), 10_000);
        audio.onerror = () => resolve(-1);
        audio.onloadedmetadata = () => {
          audio.playbackRate = 4;
          audio.play().catch(() => resolve(-1));
        };
        audio.onended = () => {
          clearTimeout(timeout);
          resolve(audio.duration);
        };
        audio.src = `/${fileName}`;
      });
      return { decoded, played };
    }, name);
    const ok =
      Math.abs(result.decoded - expected) < 0.05 && Math.abs(result.played - expected) < 0.05;
    failures += ok ? 0 : 1;
    console.log(
      `${ok ? "ok  " : "FAIL"} ${browserName.padEnd(9)} ${name.padEnd(24)} expected ${expected.toFixed(3)} s,` +
        ` decodeAudioData ${result.decoded.toFixed(3)} s, <audio> ${result.played.toFixed(3)} s`,
    );
  }
  await browser.close();
}
server.close();
process.exitCode = failures > 0 ? 1 : 0;
