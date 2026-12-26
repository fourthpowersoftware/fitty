# Milestone 3 — Adversarial fixture: compressed + arrays + big-endian + dev fields

Date: 2026-12-25

## Goal

Add a second, tracked, self-contained fixture combining compressed timestamps, array fields, big-endian definitions, and developer fields in one file, and prove it parses field-correctly and round-trips byte-for-byte through encode().

## What changed

### parser/assemble.js — field_description registry

- parse() now maintains a `fieldDescriptions` Map keyed by `${developerDataIndex}:${fieldDefinitionNumber}` and passes it to every parseDataMessage call via ctx.
- After a field_description (206) data message is parsed, its fields 0/1/2/3/6/7/8 are registered (baseType = fitBaseTypeId & 0x1f), so only later messages resolve against it.

### parser/data.js — developer-field resolution

- When ctx.fieldDescriptions has a matching description, a developer field decodes via decodeFieldValue against a profile-less synthetic definition (masked baseType, host-definition endianness), element-wise by size / baseTypeSize, with per-element invalid -> null, and with no field_description scale/offset applied.
- Resolved developer fields expose baseType, fieldName, units, and a 7-key description object.
- Developer fields with no matching description keep the legacy raw-only shape (rawValue === value === rawBytes) and are skipped over exactly their size bytes.

## New test

- test/t34-adversarial-fixture.js — 13 cases over a hand-assembled static-bytes fixture (11 messages: developer_data_id 207, two field_description 206 messages, a little-endian record with a developer block, its compressed 0xC5 wraparound successor (1000 -> 1029), and a big-endian compressed 0xEA record (1029 -> 1034) with a big-endian uint16 array). Covers unscaled devPower (4660, despite description scale 10 / offset 5), multi-element devArray [100, null, 300], raw-only unmatched dev fields, big-endian array [1, 2, null], and byte-for-byte encode round-trip. No sample-ride dependency, so it runs on a fresh clone.

## Verification

- node test/t34-adversarial-fixture.js — 13/13 pass.
- node test/run-all.js — 30/30 pass (previously 29/29).
- Sample ride round-trip, including its 4,564 messages, remains covered by t09.

## Out of scope / next

- Milestone 4: save-path gating on partial parse / warnings, parse(number[]), 64-bit precision display, derivation time-axis validation. See TASKS.md.