# Milestone 9 — Spec/code drift + UI editability

Date: 2026-12-26

## Goal

Milestone 9 of 11 — reconcile SPEC.md §6.2–6.4 and stale comments with the code as implemented, make `fieldEditability` disable multi-element fields in the UI, and freeze/document the profile exports — with no wire-format behavior change.

## What changed

1. `app/js/ui/editing.js` — `fieldEditability` now returns non-editable (`kind: 'none'`, reason containing `multi-element`) when a fixed-width field's `size` differs from its single-element width (1/2/4/8-byte widths per base type), after the existing dev/size-0/compressed-253/endianness/unknown/byte checks and exempting strings. `buildEditableRows` inherits this, so the inspector presents no editable control for multi-element fields; `setField`/`deleteField`/`prepareFieldWrite` guards are unchanged.
2. `app/js/profile.js` — `__messageNames`, `__baseTypeNames`, `__fieldInfo` are now deep-frozen via a local recursive helper in the facade only. `getFieldInfo` JSDoc now documents the scalar-or-packed return union. Table-module headers updated to match.
3. `SPEC.md` — §6.2 now distinguishes plain headers (bits 6–5 architecture, bits 0–3 local type) from compressed headers (bits 6–5 local type 0..3, bits 0–4 5-bit time offset, no architecture); §6.3 now describes reserved/architecture/messageType/numFields, 3-byte field definitions with no scale/offset bytes, and the bit-5 developer block of `(number, size, index)` triples; §6.4 now describes the header-only Garmin model (5-bit offset, 253 consumes 0 payload bytes, modulo-32 resolution against the previous timestamp, no-prior → `null` + warning, encoder header rebuild). §5.4 `FieldDef` typedef corrected (no `0x20` dev bit, profile-filled scale/offset, `devId` always null).
4. Stale-comment fixes (comment/error-message text only, no logic):
   - `app/js/ui/editing.js` — compressed-253 JSDoc: 1/2/3-byte → 5-bit header offset.
   - `app/js/parser/data.js` — header-byte comment and `parseDataMessage` JSDoc: header-only, 253 consumes 0 bytes.
   - `app/js/parser/definition.js` — divergence paragraph: layout now matches corrected SPEC §6.3.
   - `app/js/encoder.js` — `reEncodeDataMessage` JSDoc: header-byte reconstruction from `rawValue`, 0 bytes for 253.
   - `app/js/editor/wire.js` — `computeFieldOffsets` JSDoc: compressed 253 consumes 0 bytes.
   - `app/js/editor/merge-timestamps.js` — `packCompressedTimestamp` JSDoc: single header byte (return type corrected to `Uint8Array`).
   - `app/js/editor/merge.js` — "1/2/3-byte form" → "5-bit header form".
   - `app/js/editor/field-edit.js` — two compressed-timestamp error messages: 1/2/3-byte relative offset → 5-bit header offset.
   - `test/t06-definition.js`, `test/t07-data.js`, `test/t13-edit-field.js`, `test/t17-edges.js` — header/NOTE comments describing the old model. No test assertions changed.
   - `test/t19-ui-edit.js` — branch-matrix `num()` helper now defaults to each base's single-element width (previously a uniform size 2, incompatible with the new rule).
5. No public API signature or export-surface changes.

## New tests

`test/t40-spec62-64-editability-profile-freeze.js` — 12 checks, self-contained (no sample fixture, no reference-implementation references): header decode/predicates, definition BE pin, header-only compressed-timestamp read/resolution and full-parse chains, `fieldEditability` precedence/width matrix, parsed multi-element file with `buildEditableRows`/`trySetField`/`setField` refusal, profile static pins, and deep-freeze mutation resistance.

## Verification

All run 2026-12-26:

- `node test/run-all.js` — 36/36
- `node test/e2e/run-all-e2e.js` — 4/4
- Sample ride round-trips byte-for-byte (t09, 4,564 messages; in the 36/36 run).
- Frozen facade surfaces t48/t49 intact; zero `fit-profile-ref` references in tracked files.

## Out of scope or next

- Milestone 10 (lap/dataprofile robustness)
- Milestone 11 (release hygiene)

This is Milestone 9 of 11.