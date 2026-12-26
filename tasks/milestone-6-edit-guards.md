# Milestone 6 — Edit-path corruption guards

Date: 2026-12-26

## Goal

Milestone 6 of 11 — edit-path corruption guards. Harden the edit paths so invalid or mismatched field writes are refused before any mutation, instead of producing a corrupted file.

## What changed

1. `app/js/editor/wire.js` — `applyFieldEdit` now derives each field's wire size from the `computeFieldOffsets` walk and throws `RangeError` before mutation when it differs from the definition size. This refuses compressed-timestamp field 253 splices (wire size 0 vs. def size 4). Reachability was verified locally: `setField`/`deleteField` already guard compressed 253 up front, so the defect was reachable only via direct `applyFieldEdit`, which is where the regression test lives.
2. `app/js/editor/merge-fields.js` — `prepareFieldWrite` now refuses multi-element fields (def size differing from the single-element base-type width) with `RangeError` before writing, mirroring Milestone 2's edit refusal. `applyLapMerge` plan-phase rollback preserves source and target state.
3. `app/js/editor/wire.js` — `checkIntWireValue` now accepts `BT_BYTE` (0x0d) in [0, 255] and throws `RangeError` (never a destructuring `TypeError`) for unknown/float base types. `writeWireValue`/`readBack` gained a `BT_BYTE` case so `setField` succeeds in range on size-1 byte fields.
4. `app/js/editor/wire.js` — `isInvalidSentinel` 64-bit branch never throws on malformed input: it decodes bytes only when endian is exactly `'le'`/`'be'` and `rawBytes` is a well-formed `ArrayBuffer`-backed view spanning at least 8 bytes; otherwise it falls back to a `BigInt`/integer-number `rawValue` comparison, else `false` (omitted endian never guesses a byte order). `field-edit.js` got a JSDoc-only update (byte is no longer listed as non-editable for `setField`).

No public API signature changes; facade untouched.

## New tests

`test/t37-edit-guards.js` — 17 tests:

- Compressed-253 `applyFieldEdit`/`setField` refusal with byte-for-byte state preservation.
- Positive controls for field 1 and non-compressed 253.
- `prepareFieldWrite` multi-element/non-multiple rejection plus single-element success.
- `checkIntWireValue` byte/unknown/float cases.
- `BT_BYTE` write/read-back.
- 64-bit sentinel short/plain-array/missing-buffer and LE/BE endianness cases.
- Parsed byte and unknown-base-type `setField` behavior.
- An `applyLapMerge` integration test (multi-element `totalWork` field 41) asserting `RangeError` with both laps and all records preserved. The integration failure was confirmed to come from the new multi-element guard.

## Verification

All run 2026-12-26:

- `node test/run-all.js` — 33/33
- `node test/e2e/run-all-e2e.js` — 4/4
- Sample ride round-trips byte-for-byte (t09, 4,564 messages).

Commit pending at time of writing.

## Out of scope or next

- Milestone 7 (64-bit editor parity)
- Milestone 8 (parse/display robustness)
- Milestone 9 (spec/code drift + UI editability)
- Milestone 10 (lap/dataprofile robustness)
- Milestone 11 (release hygiene)

This is Milestone 6 of 11.