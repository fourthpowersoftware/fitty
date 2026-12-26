# Milestone 7 — 64-bit editor parity

Date: 2026-12-26

## Goal

Milestone 7 of 11 — 64-bit editor parity. Align the editor's 64-bit handling with the parse/decode path so sint64, uint64, and uint64z values are accepted, stored, displayed, and aggregated exactly, without Number-precision loss.

## What changed

1. `app/js/editor/wire.js` — `check64WireValue` now accepts a bigint, a decimal-integer string (via `BigInt`, no `Number` intermediate), or a safe-integer number, enforcing the full ranges sint64 [-2^63, 2^63-1] and uint64/uint64z [0, 2^64-1]. Unsafe `Number` inputs still throw `RangeError`.
2. `app/js/editor/field-edit.js` — `setField`'s 64-bit branch delegates to `check64WireValue` before any scale/offset math. Scale/offset are not applied to 64-bit values (parse parity); the decoded value is the exact bigint or `null` for sentinels.
3. `app/js/ui/editing.js` — `buildEditableRows` prefills bigint values as exact decimal strings; `trySetField` converts decimal text for 64-bit fields via `BigInt` without a `Number` intermediate.
4. `app/js/aggregator.js` — `recalcSummary` rejects non-finite record values, non-finite/non-number `accumulatedBaselines` entries, non-finite computed results, and summary `def.size` values that are not exactly the base-type width. The aggregator keeps its `Number`-domain `INT_BOUNDS` cap for 64-bit summary fields.
5. No signature changes; facades untouched.
6. `test/t13-edit-field.js` — two stale expectations updated to bigint literals (`field.value` is now bigint after `setField`).

## New tests

`test/t38-64bit-editor-parity.js` — 18 tests covering:

- `check64WireValue` boundaries and rejections.
- 64-bit `setField`/`deleteField` round-trips (LE and BE, sentinel and max-1 values).
- Parse/UI sentinel parity.
- `trySetField` exactness.
- `decodeFieldValue` scale alignment.
- Scaled-def alignment.
- Aggregator finite/baseline/size guards.

## Verification

All run 2026-12-26:

- `node test/run-all.js` — 34/34
- `node test/e2e/run-all-e2e.js` — 4/4
- Sample ride round-trips byte-for-byte (t09, 4,564 messages).

Commit pending at time of writing.

## Out of scope or next

- Milestone 8 (parse/display robustness)
- Milestone 9 (SPEC.md §6.2–6.4 drift, stale comments, fieldEditability multi-element disable, profile freeze/JSDoc)
- Milestone 10 (lap/dataprofile robustness)
- Milestone 11 (release hygiene)

This is Milestone 7 of 11.