---
"@ludovicm67/webm-tools": minor
---

Make the WebM decoder and `fix()` correct and robust:

- `fix()` no longer duplicates the last block of the previous chunk, puts the carried-over blocks in a new Cluster when needed, keeps the timing between Clusters (Clusters at 0, 1023 and 2046 ms were rewritten as 0, 1023, 1023), rebases each output to start at 0, and throws if the previous chunk has no complete header. Chaining `fix()` over all the chunks of a recording loses and duplicates no frame.
- The decoder builds the real element tree (parents were closed after each child), supports unknown-size elements of any size length (as written by MediaRecorder), decodes zero-length elements at the end of the data, and throws a `WebMDecodeError` with a byte offset on invalid data instead of hanging, overflowing the stack or returning `NaN`. Truncated data is not an error.
- Values: integers of any length (`bigint` beyond 2^53), 0-length floats, dates as signed nanoseconds since 2001-01-01, UTF-8 strings decoded with `TextDecoder` (they were `null` in browsers). `tag` is now the full EBML ID, as used by `ebmlSchema`.
- Timestamps are written with the exact size of their field.
- `decode` only copies the input when timestamps are rewritten, and is faster.
- New exports: `display`, `WebMDecodeError`, and the `DecodeOptions`, `DecodeResult`, `EBMLEvent`, `TagObject`, `TagValue`, `SchemaInfo` and `LibOptions` types.
- CLI: errors are printed on stderr with a non-zero exit code, `merge` only decodes the chunks with `--debug`.
