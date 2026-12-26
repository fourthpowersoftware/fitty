# Milestone 5 — Bit-packed fields

Date: 2026-12-25

## Goal

Wire the existing, unit-tested bit-packed expansion helpers (`expandBitPackedComponents`, `buffer.readBits`) into the app so packed record fields display as their expanded components, and close the project with a full-repo conformance audit.

## What changed

- `app/js/profile/field-info.js` — record field 8 `compressedSpeedDistance` now carries components `[6, 5]`, bits `[12, 12]`, scale `[100, 16]`, offset `[0, 0]`; field 28 `compressedAccumulatedPower` carries components `[29]`, bits `[16]`, scale `[1]`, offset `[0]`. No other profile entries changed.
- `app/js/ui/inspector.js` — `buildInspectorData` now expands valid non-null packed fields in place via a new internal `buildInspectorGroups` helper (not re-exported through the `ui.js` facade): byte-type fields unpacked LSB-first with `readBits` chunked across bytes, numeric fields via `expandBitPackedComponents` (scale 1 / offset 0, then the inspector applies accumulation + per-component scale/offset). Accumulation is display-only, replayed in stream order from `fitFile.messages`: first packed occurrence sets the baseline, later occurrences add the delta modulo 2^bits (4096 distance, 65536 accumulatedPower); explicit non-null destination fields (5/29) reset the baseline. Null packed fields render a single 'not set' row and do not touch state. Malformed/missing data falls back to the old single-row rendering.
- `app/js/ui/editing.js` — `buildEditableRows` now iterates inspector groups so expanded rows stay aligned; packed component rows are non-editable display-only rows carrying the destination fieldNumber; non-packed behaviour unchanged.
- `app/js/parser/data.js` and `app/js/buffer.js` were NOT changed; the existing helpers were reused as-is.

## New tests

- `test/t36-bit-packed.js` — 149 checks through `parse()` + `buildInspectorData`/`buildEditableRows`: profile metadata, acceptance vectors (speed raw 2500 / distance raw 32 -> 25 m/s / 2 m; next distance raw 40 -> 2.5 m; wraparound 4090->10 -> 256.625 m; field 28 1000->1200, wraparound 65000->1000 -> 66536), null handling, explicit-field resets, no-fitFile baselines, round-trip byte identity.
- `test/e2e/t04-bit-packed.js` — real-browser check: loads a generated two-record fixture via `#file-picker` over HTTP, asserts speed 25 / distance 2 / accumulatedPower 1000, steps next and asserts distance 2.5 / accumulatedPower 1200.
- `test/t04-profile.js` and `test/t06-definition.js` pins updated for the parallel-array scale/offset on field 8 (and field 28 in t04).

## Verification

All run 2026-12-25:

- `node test/run-all.js` — 32/32.
- `node test/e2e/run-all-e2e.js` — 4/4.
- Sample ride round-trips byte-for-byte (t09, 4,564 messages); Milestone 3 adversarial fixture round-trips (t34).
- Tracked-file audits: zero references to the private reference implementation, zero SDK imports/vendored copies, no CLI component, frozen facade surfaces intact (t48/t49 pass), all Milestones 1–4 public APIs still exported at their established homes.

Commit pending at time of writing.

## Out of scope or next

This is Milestone 5 of 5 — the last milestone. No next milestone.