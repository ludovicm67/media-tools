// Export some utils
export { Buffer, utils } from "@ludovicm67/media-tools-utils";

// EBML tools
export { default as ebmlSchema } from "./lib/ebml-schema.js";
export { displayDecodedElements } from "./lib/tools.js";
export { decode } from "./lib/decoder.js";
export type {
  DecodeOptions,
  DecodeResult,
  EBMLEvent,
  SchemaInfo,
  TagObject,
  TagValue,
} from "./lib/decoder.js";
export { WebMDecodeError } from "./lib/errors.js";

// Export functions that can be used to work with WebM files
export { display, fix } from "./lib/index.js";
export type { FixOptions, LibOptions } from "./lib/index.js";
export { fixDuration } from "./lib/duration.js";
export type { FixDurationOptions } from "./lib/duration.js";
export { merge } from "./lib/merge.js";
export type { MergeOptions } from "./lib/merge.js";
export { recover } from "./lib/recover.js";
export type {
  DroppedTrack,
  RecoverHints,
  RecoverOptions,
  RecoverReport,
  RecoverResult,
  RecoveredTrack,
} from "./lib/recover.js";
