// @ts-check
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { ulid } from "ulid";

const recordsDir = /** @type {string} */ (process.env.E2E_RECORDS_DIR);

/**
 * @param {string} type
 * @param {string} [name]
 */
const audioPart = (type, name = "audio.bin") => ({
  audio: { name, mimeType: type, buffer: Buffer.from("not really audio") },
});

/** @param {string} userId */
const listFiles = async (userId) =>
  (await readdir(recordsDir)).filter((file) => file.includes(userId)).sort();

test.describe("backend", () => {
  test("stores uploads with an extension derived from the MIME type", async ({ request }) => {
    const userId = ulid();
    try {
      for (const [endpoint, type] of [
        ["audio", "audio/webm;codecs=opus"],
        ["audio", "audio/ogg; codecs=opus"],
        ["debug", "audio/mp4"],
      ]) {
        const response = await request.post(`/backend/${endpoint}/${userId}`, {
          // The client-provided file name must be ignored
          multipart: audioPart(type, "../../evil.sh"),
        });
        expect(response.status(), await response.text()).toBe(200);
      }
      // Sorted by name: the IDs are ULIDs, so this is the upload order
      const files = await listFiles(userId);
      expect(files.map((file) => file.replace(/[0-9A-HJKMNP-TV-Z]{26}/g, "ID"))).toEqual([
        "ID-ID.webm",
        "ID-ID.ogg",
        "debug-ID-ID.mp4",
      ]);
    } finally {
      for (const file of await listFiles(userId)) {
        await rm(join(recordsDir, file));
      }
    }
  });

  test("rejects invalid user IDs", async ({ request }) => {
    for (const badUserId of [
      "..%2F..%2Ftmp%2Fx",
      "not-a-ulid",
      `${ulid()}0`,
      ulid().toLowerCase(),
    ]) {
      const response = await request.post(`/backend/audio/${badUserId}`, {
        multipart: audioPart("audio/webm"),
      });
      expect(response.status(), badUserId).toBe(400);
    }
  });

  test("rejects unsupported or missing files", async ({ request }) => {
    const id = ulid();
    const unsupported = await request.post(`/backend/audio/${id}`, {
      multipart: audioPart("text/html"),
    });
    expect(unsupported.status()).toBe(415);

    const missing = await request.post(`/backend/audio/${id}`, {
      multipart: { other: "value" },
    });
    expect(missing.status()).toBe(400);
    expect(await listFiles(id)).toEqual([]);
  });
});
