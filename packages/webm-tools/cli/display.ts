import { decode, type EBMLEvent, type TagObject, type TagValue } from "../lib/decoder.js";
import { display } from "../lib/index.js";

/** An element in the `--json` output of `display`. */
export interface DisplayedElement {
  /** Element name from the schema, or `"unknown"`. */
  name: string;
  /** EBML ID as a hex string. */
  id: string;
  /** EBML type (`m`, `u`, `i`, `f`, `s`, `8`, `d`, `b`), or `null` if unknown. */
  type: string | null;
  /** Offset of the element. */
  start: number;
  /** Offset right after the element (beyond the end of the data for truncated elements). */
  end: number;
  /** Offset of the content of the element. */
  dataStart?: number;
  /** Declared size of the content (-1 for unknown-size elements). */
  dataSize?: number;
  unknownSize?: boolean;
  incomplete?: boolean;
  /** Decoded value (`bigint` values as strings, dates as ISO strings). */
  value?: number | string | null;
  /** `SimpleBlock` / `Block` only. */
  track?: number | null;
  keyframe?: boolean;
  discardable?: boolean;
  /** Children of a master element. */
  children?: DisplayedElement[];
}

/** The `--json` output of `display`. */
export interface DisplayedFile {
  /** Size of the file in bytes. */
  size: number;
  /** Whether the data ended in the middle of an element. */
  truncated: boolean;
  /** Top-level elements. */
  elements: DisplayedElement[];
}

const toJSONValue = (value: TagValue | undefined): number | string | null | undefined => {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  return value;
};

/** Undefined properties are left out of the JSON output. */
const toElement = (tag: TagObject): DisplayedElement => ({
  name: tag.name,
  id: tag.tagStr,
  type: tag.type,
  start: tag.start,
  end: tag.end,
  dataStart: tag.dataStart,
  dataSize: tag.dataSize,
  unknownSize: tag.unknownSize,
  incomplete: tag.incomplete,
  value: toJSONValue(tag.value),
  track: tag.track,
  keyframe: tag.keyframe,
  discardable: tag.discardable,
});

/**
 * Build the element tree from the decoding events.
 *
 * @param events Decoding events (balanced `start`/`end` events).
 * @returns The top-level elements.
 */
export const buildElementTree = (events: EBMLEvent[]): DisplayedElement[] => {
  const root: DisplayedElement[] = [];
  const stack: DisplayedElement[][] = [root];
  for (const [kind, tag] of events) {
    if (kind === "end") {
      stack.pop();
      continue;
    }
    const element = toElement(tag);
    stack[stack.length - 1].push(element);
    if (kind === "start") {
      element.children = [];
      stack.push(element.children);
    }
  }
  return root;
};

/**
 * Print the decoded elements of a WebM file.
 *
 * @param data Content of the file.
 */
export const print = (data: Uint8Array): void => {
  display(data);
};

/**
 * Describe a WebM file for the `--json` output.
 *
 * @param data Content of the file.
 * @returns The description of the file.
 */
export const toJSON = (data: Uint8Array): DisplayedFile => {
  const { decoded, truncated } = decode(data);
  return { size: data.length, truncated, elements: buildElementTree(decoded) };
};
