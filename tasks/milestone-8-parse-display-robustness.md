# Milestone 8 — Parse/display robustness

Date: 2026-12-26

## Goal

Milestone 8 of 11 — parse/display robustness. Harden parse/display paths against large-timestamp, bit-packed overflow, post-try dereference, and non-multiple field-length cases so malformed or boundary inputs produce correct values or controlled warnings instead of silent corruption or crashes.

## What changed

1. `app/js/parser/data.js` — compressed-timestamp resolution is now arithmetic (`prevLow = prev % 32`, `base = prev - prevLow`) instead of signed 32-bit bitwise ops, so `prev >= 2^31` resolves to the correct unsigned timestamp; a non-finite prior yields `value === null` plus the existing warning.
2. `app/js/parser/data.js` — `parseDataMessage` now pushes a warning when a decoded regular or developer field has `rawValue === null && value === null` (non-multiple of base-type width), preserving raw bytes and walk alignment; subsequent fields/messages parse normally.
3. `app/js/parser/data.js` — `expandBitPackedComponents` rejects non-safe-integer parents and extracted values above `Number.MAX_SAFE_INTEGER` with `RangeError` instead of silently wrapping/truncating.
4. `app/js/ui/inspector.js` — `extractBytePacked` accumulates with `BigInt` instead of signed `<<`, and throws `RangeError` above `Number.MAX_SAFE_INTEGER`; existing callers fall back to normal rendering.
5. No signature changes; facades untouched; `decodeFieldValue` unchanged.

## New tests

`test/t39-parse-display-robustness.js` — 21 tests covering:

- Compressed-timestamp vectors at/above 2^31, NaN prior, and a full-file TFE chain.
- Bit-packed expansion at 32/33/53/64 bits and RangeError guards.
- Truncated header/definition/data/compressed boundaries, whole-file incomplete handling, and `checkIntegrity` malformed inputs.
- Non-multiple field lengths in decode, parse, and full-file paths, with warning, null value, and raw-byte preservation.
- Null display preservation: packed `'not set'`, regular `'—'`, sentinel scale/offset suppression.

## Verification

All run 2026-12-26:

- `node test/run-all.js` — 35/35
- `node test/e2e/run-all-e2e.js` — 4/4
- Sample ride round-trips byte-for-byte (t09, 4,564 messages).

Commit pending at time of writing.

## Out of scope or next

- Milestone 9 (SPEC.md §6.2–6.4 drift, stale comments, `fieldEditability` multi-element disable, profile freeze/JSDoc)
- Milestone 10 (lap/dataprofile robustness)
- Milestone 11 (release hygiene)

This is Milestone 8 of 11.