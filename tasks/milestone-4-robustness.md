# Milestone 4 — Robustness

Date: 2026-12-25

## Goal

Make the save path, parser entry point, 64-bit value handling, and derivations robust against partial parses, plain-array input, precision loss, and invalid time axes — without changing the wire format or the frozen facade surfaces.

## What changed

- `app/js/parser/assemble.js` — `parse()` normalizes plain `number[]` input to `Uint8Array` before `DataView` use, and throws `TypeError` for other input types. Empty input keeps its shape with `incomplete: false`. Every result carries a boolean `incomplete`: `true` on early walk termination, unconsumed declared data, or zero messages for non-empty input (with a warning); complete files stay `false` even when warnings are present.
- `app/js/ui/save.js` + `app/js/ui.js` — New leaf export `saveBlockReason(fitFile)`, which returns `null` only for complete non-empty parses; warnings alone never block. `save()` throws `RangeError` for blocked parses. `init()` disables Save and shows the reason on load, the click handler re-checks the gate, and undo-merge respects the gate.
- `app/js/parser/values.js` — `sint64`/`uint64`/`uint64z` decode as `bigint` via endian-aware `getBigInt64`/`getBigUint64`. Invalid sentinels are compared as `BigInt` before scale/offset and become `value === null` (per element in arrays). `rawValue` keeps the exact `bigint`, and scaled 64-bit values preserve the raw `bigint` instead of lossy `Number` arithmetic.
- `app/js/ui/inspector.js` — Display renders `bigint` via `String` and arrays element-wise, joined with `,`, with `null` shown as `—`.
- `app/js/editor/wire.js`, `field-edit.js`, `merge-fields.js` — `readBack` returns `bigint`; `setField`/`prepareFieldWrite` decode 64-bit values via `Number` only after the safe-integer cap (`check64WireValue`); the guard is unchanged.
- `app/js/derivations.js` — `totalWork` and `normalizedPower` throw `RangeError` for present-but-bad numeric power/timestamp values (non-finite or negative power) and for non-strictly-increasing retained timestamps. Validation precedes the `<30` null return; `null`/missing holes are still skipped, and valid baselines are unchanged.
- `test/t13-edit-field.js` — Two parse ground-truth assertions updated to `bigint` literals (`uint64`/`sint64`), reflecting the new decode contract; `setField` round-trip assertions are unchanged.

## New test

- `test/t35-robustness.js` — New, 22 cases, self-contained, with no sample-ride dependency.

## Verification

- `node test/t35-robustness.js` — 22/22.
- `node test/run-all.js` — 31/31 (was 30/30).
- `node test/e2e/run-all-e2e.js` — 3/3.
- Sample ride round-trip covered by `t09` (4,564 messages).

## Out of scope / next

Milestone 5 — wire `expandBitPackedComponents` / `buffer.readBits` into `app/`.