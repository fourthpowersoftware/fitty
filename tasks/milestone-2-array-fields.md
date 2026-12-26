# Milestone 2 — Array fields

Date: 2026-12-25

## Goal

Decode and handle multi-element FIT array fields correctly on the Garmin FIT wire format, without breaking the frozen facade surfaces or the sample-ride round-trip.

## What changed

### parser/values.js — decodeFieldValue

- Multi-element fields are decoded element-wise, applying per-element endianness.
- UTF-8 string blocks are split on NUL.
- A per-element invalid value becomes null in place, preserving position.
- All-invalid elements fall back to value null (non-contract fallback).
- A byte field of length greater than 1 with all bytes 0xFF falls back to value null (non-contract fallback).
- A field whose Size is not a multiple of the element size decodes to null while consuming exactly Size bytes.

### editor/field-edit.js — setField / deleteField

- setField and deleteField refuse multi-element numeric, enum, and byte fields with a RangeError.
- Strings and scalar fields are unchanged.

## New test

- test/t33-array-fields.js — 11 cases covering the array-field decode and edit-refusal behaviour above.

## Verification

- node test/t33-array-fields.js — 11/11 pass.
- node test/run-all.js — 29/29 pass (previously 28/28).
- Sample ride round-trip, including its 4,564 messages, remains covered by t09.

## Out of scope / next

- Milestone 3: adversarial fixture. See TASKS.md.