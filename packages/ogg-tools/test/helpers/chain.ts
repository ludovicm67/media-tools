import assert from "node:assert/strict";
import { fix } from "../../dist/index.js";
import { FLAG_BOS, FLAG_CONTINUED, FLAG_EOS, NO_GRANULE, opusSamples, readOpus } from "./ogg.ts";

/**
 * Chain `fix` over the chunks of a recording, like the demo does:
 * `outputs[0]` is the first raw chunk, `outputs[i] = fix(outputs[i - 1], chunks[i])`.
 */
export const chainFix = (chunks: Buffer[]): Buffer[] => {
  const outputs = [chunks[0]];
  for (const chunk of chunks.slice(1)) {
    outputs.push(fix(outputs[outputs.length - 1], chunk));
  }
  return outputs;
};

const references = new WeakMap<Buffer, ReturnType<typeof readOpus>>();
const readReference = (original: Buffer) => {
  let reference = references.get(original);
  if (!reference) {
    reference = readOpus(original);
    references.set(original, reference);
  }
  return reference;
};

/**
 * Check that a `fix` output is a valid Ogg Opus stream on its own:
 * - only valid pages (CRC, version 0), optionally followed by one incomplete page;
 * - it starts with the header pages of the original (BOS, OpusHead, OpusTags);
 * - a single logical stream with contiguous page sequence numbers from 0;
 * - granule positions start from 0 and match the packets durations.
 */
export const assertStandaloneOutput = (output: Buffer, original: Buffer, label: string): void => {
  const reference = readReference(original);
  const { read, headerPackets, audioPackets } = readOpus(output);
  const { pages } = read;

  assert.ok(
    read.end === output.length || read.trailingIsPagePrefix,
    `${label}: unexpected bytes at offset ${read.end} (not an incomplete page)`,
  );
  assert.ok(pages.length >= 2, `${label}: missing header pages`);
  for (const page of pages) {
    assert.ok(page.crcOk, `${label}: bad CRC for page at offset ${page.offset}`);
    assert.equal(page.version, 0, `${label}: bad version at offset ${page.offset}`);
    assert.equal(page.serial, reference.read.pages[0].serial, `${label}: wrong serial`);
  }
  assert.deepEqual(
    pages.map((page) => page.sequence),
    pages.map((_, i) => i),
    `${label}: page sequence numbers are not contiguous`,
  );
  assert.equal(pages[0].flags & FLAG_BOS, FLAG_BOS, `${label}: first page is not BOS`);
  assert.ok(
    pages.slice(1).every((page) => (page.flags & FLAG_BOS) === 0),
    `${label}: several BOS pages`,
  );
  assert.equal(headerPackets.length, 2, `${label}: incomplete headers`);
  assert.deepEqual(headerPackets[0].data, reference.headerPackets[0].data, `${label}: OpusHead`);
  assert.deepEqual(headerPackets[1].data, reference.headerPackets[1].data, `${label}: OpusTags`);
  assert.equal(headerPackets[0].data.toString("latin1", 0, 8), "OpusHead");

  // The first audio page must not continue a packet whose beginning is missing.
  const firstAudioPage = headerPackets[1].page + 1;
  if (pages[firstAudioPage]) {
    assert.equal(
      pages[firstAudioPage].flags & FLAG_CONTINUED,
      0,
      `${label}: first audio page continues a missing packet`,
    );
  }

  // Granule positions: 0-based, consistent with the packets.
  let samples = 0n;
  let previousGranule: bigint | undefined;
  let packetIndex = 0;
  for (let index = firstAudioPage; index < pages.length; index++) {
    while (packetIndex < audioPackets.length && audioPackets[packetIndex].page <= index) {
      samples += BigInt(opusSamples(audioPackets[packetIndex].data));
      packetIndex++;
    }
    const { granule, flags } = pages[index];
    if (granule === NO_GRANULE) {
      continue;
    }
    if (flags & FLAG_EOS) {
      // End trimming: the last page may hold less samples than decoded.
      assert.ok(granule <= samples, `${label}: EOS granule ${granule} > ${samples}`);
      assert.ok(previousGranule === undefined || granule >= previousGranule);
    } else {
      assert.equal(granule, samples, `${label}: granule of page ${index}`);
    }
    previousGranule = granule;
  }
};

/**
 * Chain `fix` over `chunks` and check that every output is standalone and that
 * every audio packet of `original` appears exactly once across the chain.
 */
export const assertChain = (original: Buffer, chunks: Buffer[], label = ""): Buffer[] => {
  assert.deepEqual(Buffer.concat(chunks), original, "chunks must be a split of the original");
  const outputs = chainFix(chunks);
  const reference = readReference(original);
  const headersEnd =
    reference.read.pages[reference.headerPackets[1].page + 1]?.offset ?? original.length;
  const expected = reference.audioPackets.map((packet) => packet.data);
  const actual = readOpus(outputs[0]).audioPackets.map((packet) => packet.data);
  let received = chunks[0].length;
  outputs.slice(1).forEach((output, i) => {
    received += chunks[i + 1].length;
    if (received < headersEnd) {
      // The header pages are not complete yet: nothing can be fixed.
      assert.ok(output.equals(original.subarray(0, received)), `${label} output ${i + 1}`);
      return;
    }
    assertStandaloneOutput(output, original, `${label} output ${i + 1}`);
    actual.push(...readOpus(output).audioPackets.map((packet) => packet.data));
  });
  assert.equal(actual.length, expected.length, `${label}: number of audio packets`);
  actual.forEach((packet, i) => {
    assert.ok(packet.equals(expected[i]), `${label}: audio packet ${i} differs`);
  });
  return outputs;
};
