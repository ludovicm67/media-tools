/**
 * Helpers to chain `fix()` / `createFixer()` over the pieces of a file and check the invariants:
 * every output is a valid standalone file starting with the init segment, and across the chain
 * every fragment of the original file is delivered exactly once, byte for byte.
 */
import assert from "node:assert/strict";

import { buildFile, createFixer, fix, parse } from "../dist/index.js";
import { fragmentsOf, splitRestBox, topLevelBoxes } from "./helpers.ts";

/** Fragments (as hex strings) that are complete in the first raw chunk, which is used as is. */
const fragmentsOfFirstChunk = (firstChunk: Buffer): string[] => {
  const parsed = parse(firstChunk);
  if (!parsed.ftyp || !parsed.moov) return [];
  return fragmentsOf(buildFile(parsed).filedata).fragments;
};

/** Check that an output is a valid standalone file: `header` followed by complete boxes only. */
const assertValidOutput = (output: Buffer, header: Buffer, context: string): void => {
  assert.ok(output.subarray(0, header.length).equals(header), `${context}: starts with ftyp+moov`);
  // Throws on any truncated or malformed top-level box
  const boxes = topLevelBoxes(output);
  assert.deepEqual(
    boxes.slice(0, 2).map((b) => b.type),
    ["ftyp", "moov"],
    context,
  );
  assert.ok(
    boxes.slice(2).every((b) => b.type !== "ftyp" && b.type !== "moov"),
    `${context}: no repeated ftyp/moov`,
  );
  assert.equal(parse(output).invalid, null, context);
};

export interface ChainExpectations {
  /** The `ftyp` + `moov` boxes of the original file. */
  header: Buffer;
  /** The fragments of the original file, as hex strings. */
  fragments: string[];
  /** The other boxes expected in the outputs (in order), e.g. `emsg`. */
  others?: string[];
}

/**
 * Chain `prev = fix(prev, piece)` like the demo does, and check the invariants.
 * Returns the outputs.
 */
export const checkFixChain = (pieces: Buffer[], expected: ChainExpectations): Buffer[] => {
  const context = `pieces=${pieces.map((p) => p.length).join(",")}`;
  const delivered = [...fragmentsOfFirstChunk(pieces[0])];
  const others: string[] = [];
  const outputs: Buffer[] = [];
  let prev = pieces[0];
  let rest: Buffer | null = null;

  for (const [i, piece] of pieces.slice(1).entries()) {
    prev = fix(prev, piece);
    outputs.push(prev);
    assertValidOutput(prev, expected.header, `${context} step ${i + 1}`);
    const split = splitRestBox(prev);
    rest = split.rest;
    const found = fragmentsOf(split.playable);
    delivered.push(...found.fragments);
    others.push(...found.others);
  }

  assert.equal(rest, null, `${context}: nothing left pending at the end`);
  assert.deepEqual(delivered, expected.fragments, `${context}: every fragment exactly once`);
  assert.deepEqual(others, expected.others ?? [], `${context}: other boxes`);
  return outputs;
};

/** Push all pieces to a fixer and check the invariants. Returns the non-empty outputs. */
export const checkFixer = (pieces: Buffer[], expected: ChainExpectations): Buffer[] => {
  const context = `pieces=${pieces.map((p) => p.length).join(",")}`;
  const fixer = createFixer();
  const delivered: string[] = [];
  const others: string[] = [];
  const outputs: Buffer[] = [];

  for (const [i, piece] of pieces.entries()) {
    const output = fixer.push(piece);
    if (output.length === 0) continue;
    outputs.push(output);
    assertValidOutput(output, expected.header, `${context} step ${i}`);
    assert.equal(splitRestBox(output).rest, null, `${context}: no rest box`);
    const found = fragmentsOf(output);
    assert.ok(found.fragments.length > 0, `${context}: non-empty outputs contain fragments`);
    delivered.push(...found.fragments);
    others.push(...found.others);
  }

  assert.equal(fixer.rest.length, 0, `${context}: nothing left pending at the end`);
  assert.ok(fixer.header?.equals(expected.header), context);
  assert.deepEqual(delivered, expected.fragments, `${context}: every fragment exactly once`);
  assert.deepEqual(others, expected.others ?? [], `${context}: other boxes`);
  return outputs;
};
