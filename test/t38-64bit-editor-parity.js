import assert from 'node:assert/strict';
import { setField, deleteField } from '../app/js/editor.js';
import { parse } from '../app/js/parser.js';
import { encode } from '../app/js/encoder.js';
import { check64WireValue, BT_SINT64, BT_UINT64, BT_UINT64Z } from '../app/js/editor/wire.js';
import { decodeFieldValue } from '../app/js/parser/values.js';
import { recalcSummary } from '../app/js/aggregator.js';
import { getFieldInfo } from '../app/js/profile.js';
import { buildEditableRows, trySetField } from '../app/js/ui/editing.js';
import { buildInspectorData } from '../app/js/ui/inspector.js';
import { crc16 } from '../app/js/crc16.js';
import { writeU16, writeU32 } from '../app/js/buffer.js';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// --- Synthetic FIT wire helpers (layout from t37) ---

function concat(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function definitionMessage(localType, globalType, fields, endian = 'le') {
  const bytes = new Uint8Array(6 + fields.length * 3);
  bytes[0] = 0x40 | localType;
  bytes[1] = 0;
  bytes[2] = endian === 'be'? 1 : 0;
  writeU16(bytes, 3, globalType, endian);
  bytes[5] = fields.length;
  fields.forEach((field, i) => {
    const offset = 6 + i * 3;
    bytes[offset] = field.number;
    bytes[offset + 1] = field.size;
    bytes[offset + 2] = field.baseType;
  });
  return bytes;
}

function dataMessage(localType, payload) {
  return concat(Uint8Array.from([localType]), payload);
}

function assembleFit(dataParts) {
  const data = concat(...dataParts);
  const header = new Uint8Array(14);
  header[0] = 14;
  header[1] = 32;
  writeU16(header, 2, 2132, 'le');
  writeU32(header, 4, data.length, 'le');
  header.set([0x2e, 0x46, 0x49, 0x54], 8);
  writeU16(header, 12, crc16(header, 0, 12), 'le');
  const body = concat(header, data);
  const out = new Uint8Array(body.length + 2);
  out.set(body, 0);
  writeU16(out, body.length, crc16(body, 0, body.length), 'le');
  return out;
}

function le64Bytes(value) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setBigUint64(0, BigInt(value), true);
  return new Uint8Array(buf);
}

function be64Bytes(value) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setBigUint64(0, BigInt(value), false);
  return new Uint8Array(buf);
}

function leInt64Bytes(value) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setBigInt64(0, BigInt(value), true);
  return new Uint8Array(buf);
}

function le32Bytes(value) {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setUint32(0, value, true);
  return new Uint8Array(buf);
}

function wireFit({ globalType = 20, number = 1, baseType, size = 8, payload, endian = 'le' }) {
  return assembleFit([
    definitionMessage(0, globalType, [{ number, size, baseType }], endian),
    dataMessage(0, payload),
  ]);
}

function findData(fitFile) {
  return fitFile.messages.find((m) => m.kind === 'data');
}

function dataIndex(fitFile) {
  return fitFile.messages.findIndex((m) => m.kind === 'data');
}

function fieldByNumber(msg, number) {
  return msg.fields.find((f) => f.def.number === number);
}

function rowsOf(result) {
  if (Array.isArray(result)) return result;
  if (result && Array.isArray(result.rows)) return result.rows;
  if (result && Array.isArray(result.fields)) return result.fields;
  if (result && Array.isArray(result.entries)) return result.entries;
  return [];
}

function findRow(rows, number) {
  return rows.find((r) =>
    r.fieldNumber === number || r.number === number ||
    r.def?.number === number || r.field?.number === number ||
    r.fieldDef?.number === number)?? rows[0];
}

// Hand-built single-field fitFile satisfying the setField fixture shape.
function handBuiltFitFile({ baseType, size = 8, number = 1, msgType = 20, endian = 'le', scale = null, offset = null, rawBytes, rawValue, value }) {
  const def = { number, size, baseType, baseTypeRaw: baseType, endianness: endian, scale, offset, devId: null };
  const field = { index: 0, def, rawBytes, rawValue, value };
  const msg = {
    kind: 'data',
    raw: concat(Uint8Array.from([0]), rawBytes),
    offset: 0,
    localType: 0,
    compressedTimestamp: false,
    definition: {
      raw: new Uint8Array(0), offset: 0, localType: 0, reserved: 0,
      architecture: endian === 'be'? 1 : 0, endianness: endian,
      messageType: msgType, numFields: 1, fields: [def], developerFields: [], size: 0,
    },
    fields: [field],
    dirty: false,
  };
  return { fitFile: { messages: [msg] }, msg, field };
}

// --- check64WireValue ---

test('check64WireValue accepts bigint, trimmed decimal string, and safe-integer number at boundaries', () => {
  assert.equal(check64WireValue(BT_UINT64, 9007199254740993n), 9007199254740993n);
  assert.equal(check64WireValue(BT_UINT64,'9007199254740993 '), 9007199254740993n);
  assert.equal(check64WireValue(BT_UINT64, '+42'), 42n);
  assert.equal(check64WireValue(BT_UINT64, 42), 42n);
  assert.equal(check64WireValue(BT_UINT64, Number.MAX_SAFE_INTEGER), 9007199254740991n);
  assert.equal(check64WireValue(BT_UINT64, 0n), 0n);
  assert.equal(check64WireValue(BT_UINT64, 18446744073709551615n), 18446744073709551615n);
  assert.equal(check64WireValue(BT_UINT64Z, 0n), 0n);
  assert.equal(check64WireValue(BT_UINT64Z, '18446744073709551615'), 18446744073709551615n);
  assert.equal(check64WireValue(BT_SINT64, -9223372036854775808n), -9223372036854775808n);
  assert.equal(check64WireValue(BT_SINT64, '9223372036854775807'), 9223372036854775807n);
  assert.equal(check64WireValue(BT_SINT64, '-9223372036854775808'), -9223372036854775808n);
});

test('check64WireValue rejects unsafe numbers, non-integers, non-finite numbers, bad strings, other types, and unknown base types', () => {
  assert.throws(() => check64WireValue(BT_UINT64, 2 ** 53), RangeError);
  assert.throws(() => check64WireValue(BT_UINT64, 1.5), RangeError);
  assert.throws(() => check64WireValue(BT_UINT64, NaN), RangeError);
  assert.throws(() => check64WireValue(BT_UINT64, Infinity), RangeError);
  assert.throws(() => check64WireValue(BT_UINT64, -Infinity), RangeError);
  assert.throws(() => check64WireValue(BT_UINT64, '1.5'), RangeError);
  assert.throws(() => check64WireValue(BT_UINT64, ''), RangeError);
  assert.throws(() => check64WireValue(BT_UINT64, '12x'), RangeError);
  assert.throws(() => check64WireValue(BT_UINT64, true), RangeError);
  assert.throws(() => check64WireValue(BT_UINT64, null), RangeError);
  assert.throws(() => check64WireValue(BT_UINT64, {}), RangeError);
  assert.throws(() => check64WireValue(0x02, 1n), RangeError);
  assert.throws(() => check64WireValue(0x86, 1n), RangeError);
});

test('check64WireValue enforces full 64-bit ranges per base type', () => {
  assert.throws(() => check64WireValue(BT_UINT64, -1n), RangeError);
  assert.throws(() => check64WireValue(BT_UINT64, 18446744073709551616n), RangeError);
  assert.throws(() => check64WireValue(BT_UINT64Z, -1n), RangeError);
  assert.throws(() => check64WireValue(BT_UINT64Z, '18446744073709551616'), RangeError);
  assert.throws(() => check64WireValue(BT_SINT64, -9223372036854775809n), RangeError);
  assert.throws(() => check64WireValue(BT_SINT64, 9223372036854775808n), RangeError);
});

// --- setField 64-bit ---

test('setField uint64 above Number.MAX_SAFE_INTEGER round-trips exactly through parse(encode)', () => {
  const fitFile = parse(wireFit({ baseType: BT_UINT64, payload: le64Bytes(1n) }));
  const msg = findData(fitFile);
  const field = fieldByNumber(msg, 1);
  setField(fitFile, dataIndex(fitFile), 1, 9007199254740993n);
  assert.equal(typeof field.value, 'bigint');
  assert.equal(field.value, 9007199254740993n);
  assert.equal(field.rawValue, 9007199254740993n);
  assert.deepEqual(field.rawBytes, le64Bytes(9007199254740993n));
  assert.equal(msg.dirty, true);
  assert.equal(fieldByNumber(findData(parse(encode(fitFile))), 1).value, 9007199254740993n);

  setField(fitFile, dataIndex(fitFile), 1, '18446744073709551615');
  assert.equal(field.value, null);
  assert.equal(field.rawValue, 18446744073709551615n);
  assert.deepEqual(field.rawBytes, le64Bytes(18446744073709551615n));
  const reparsedMax = fieldByNumber(findData(parse(encode(fitFile))), 1);
  assert.equal(reparsedMax.value, null);
  assert.equal(reparsedMax.rawValue, 18446744073709551615n);

  setField(fitFile, dataIndex(fitFile), 1, 18446744073709551614n);
  assert.equal(field.value, 18446744073709551614n);
  assert.equal(fieldByNumber(findData(parse(encode(fitFile))), 1).value, 18446744073709551614n);

  setField(fitFile, dataIndex(fitFile), 1, Number.MAX_SAFE_INTEGER);
  assert.equal(field.value, 9007199254740991n);

  setField(fitFile, dataIndex(fitFile), 1, 0n);
  assert.equal(field.value, 0n);
  assert.equal(fieldByNumber(findData(parse(encode(fitFile))), 1).value, 0n);
});

test('setField sint64 accepts min/max via string and bigint without Number coercion', () => {
  const fitFile = parse(wireFit({ baseType: BT_SINT64, payload: leInt64Bytes(0n) }));
  const field = fieldByNumber(findData(fitFile), 1);
  setField(fitFile, dataIndex(fitFile), 1, '-9223372036854775808');
  assert.equal(typeof field.value, 'bigint');
  assert.equal(field.value, -9223372036854775808n);
  assert.equal(fieldByNumber(findData(parse(encode(fitFile))), 1).value, -9223372036854775808n);
  setField(fitFile, dataIndex(fitFile), 1, 9223372036854775807n);
  assert.equal(field.value, null);
  assert.equal(field.rawValue, 9223372036854775807n);
  assert.deepEqual(field.rawBytes, leInt64Bytes(9223372036854775807n));
  const reparsedMax = fieldByNumber(findData(parse(encode(fitFile))), 1);
  assert.equal(reparsedMax.value, null);
  assert.equal(reparsedMax.rawValue, 9223372036854775807n);
  setField(fitFile, dataIndex(fitFile), 1, 9223372036854775806n);
  assert.equal(field.value, 9223372036854775806n);
  assert.equal(fieldByNumber(findData(parse(encode(fitFile))), 1).value, 9223372036854775806n);
});

test('setField out-of-range 64-bit edit throws RangeError and leaves field and message unchanged', () => {
  const fitFile = parse(wireFit({ baseType: BT_UINT64, payload: le64Bytes(42n) }));
  const msg = findData(fitFile);
  const field = fieldByNumber(msg, 1);
  const beforeBytes = new Uint8Array(field.rawBytes);
  const beforeRawValue = field.rawValue;
  const beforeValue = field.value;
  const beforeDirty = msg.dirty;
  assert.throws(() => setField(fitFile, dataIndex(fitFile), 1, 18446744073709551616n), RangeError);
  assert.throws(() => setField(fitFile, dataIndex(fitFile), 1, -1n), RangeError);
  assert.deepEqual(field.rawBytes, beforeBytes);
  assert.equal(field.rawValue, beforeRawValue);
  assert.equal(field.value, beforeValue);
  assert.equal(msg.dirty, beforeDirty);
});

test('editing a 64-bit invalid sentinel to a valid above-safe bigint works; deleteField restores sentinel null', () => {
  const fitFile = parse(wireFit({ baseType: BT_UINT64, payload: le64Bytes(18446744073709551615n) }));
  const msg = findData(fitFile);
  const field = fieldByNumber(msg, 1);
  assert.equal(field.value, null);
  assert.equal(field.rawValue, 18446744073709551615n);
  setField(fitFile, dataIndex(fitFile), 1, 9007199254740993n);
  assert.equal(field.value, 9007199254740993n);
  assert.equal(fieldByNumber(findData(parse(encode(fitFile))), 1).value, 9007199254740993n);

  deleteField(fitFile, dataIndex(fitFile), 1);
  assert.equal(field.value, null);
  assert.equal(field.rawValue, 18446744073709551615n);
  assert.deepEqual(field.rawBytes, le64Bytes(18446744073709551615n));
  assert.equal(fieldByNumber(findData(parse(encode(fitFile))), 1).value, null);
});

test('setField handles one big-endian 64-bit edit', () => {
  const fitFile = parse(wireFit({ baseType: BT_UINT64, payload: be64Bytes(42n), endian: 'be' }));
  const field = fieldByNumber(findData(fitFile), 1);
  assert.equal(field.value, 42n);
  setField(fitFile, dataIndex(fitFile), 1, 9007199254740993n);
  assert.equal(field.value, 9007199254740993n);
  assert.deepEqual(field.rawBytes, be64Bytes(9007199254740993n));
  assert.equal(fieldByNumber(findData(parse(encode(fitFile))), 1).value, 9007199254740993n);
});

// --- Parse / display parity ---

test('parsing 64-bit invalid sentinels yields null value, exact rawValue, and empty/dash display', () => {
  const cases = [
    { baseType: BT_UINT64, payload: le64Bytes(18446744073709551615n), rawValue: 18446744073709551615n },
    { baseType: BT_SINT64, payload: leInt64Bytes(9223372036854775807n), rawValue: 9223372036854775807n },
    { baseType: BT_UINT64Z, payload: le64Bytes(0n), rawValue: 0n },
  ];
  for (const c of cases) {
    const fitFile = parse(wireFit({ baseType: c.baseType, payload: c.payload }));
    const msg = findData(fitFile);
    const field = fieldByNumber(msg, 1);
    assert.equal(field.rawValue, c.rawValue);
    assert.equal(field.value, null);
    const editRow = findRow(rowsOf(buildEditableRows(msg, fitFile)), 1);
    assert.equal(editRow.inputValue, '');
    const inspectorRow = findRow(rowsOf(buildInspectorData(msg, fitFile)), 1);
    assert.ok(JSON.stringify(inspectorRow).includes('—'));
  }
  // Valid extremes are not sentinels.
  const uint64Zero = parse(wireFit({ baseType: BT_UINT64, payload: le64Bytes(0n) }));
  assert.equal(fieldByNumber(findData(uint64Zero), 1).value, 0n);
  const uint64zLarge = parse(wireFit({ baseType: BT_UINT64Z, payload: le64Bytes(18446744073709551614n) }));
  assert.equal(fieldByNumber(findData(uint64zLarge), 1).value, 18446744073709551614n);
});

test('buildEditableRows prefills a 64-bit bigint value as its exact decimal string', () => {
  const fitFile = parse(wireFit({ baseType: BT_UINT64, payload: le64Bytes(9007199254740993n) }));
  const msg = findData(fitFile);
  const row = findRow(rowsOf(buildEditableRows(msg, fitFile)), 1);
  assert.equal(row.inputValue, '9007199254740993');
});

// --- trySetField ---

test('trySetField converts 64-bit decimal text exactly and rejects bad/out-of-range text without mutation', () => {
  const fitFile = parse(wireFit({ baseType: BT_UINT64, payload: le64Bytes(1n) }));
  const field = fieldByNumber(findData(fitFile), 1);
  const result = trySetField(fitFile, dataIndex(fitFile), 1, 'number', '9007199254740993');
  assert.equal(result.ok, true);
  assert.equal(typeof field.value, 'bigint');
  assert.equal(field.value, 9007199254740993n);

  const sintFit = parse(wireFit({ baseType: BT_SINT64, payload: leInt64Bytes(0n) }));
  const sintResult = trySetField(sintFit, dataIndex(sintFit), 1, 'number', '-9223372036854775808');
  assert.equal(sintResult.ok, true);
  assert.equal(fieldByNumber(findData(sintFit), 1).value, -9223372036854775808n);

  for (const text of ['1.5', 'abc', '']) {
    const before = field.value;
    const bad = trySetField(fitFile, dataIndex(fitFile), 1, 'number', text);
    assert.equal(bad.ok, false);
    assert.equal(typeof bad.error,'string');
    assert.equal(field.value, before);
  }
  const before = field.value;
  const overflow = trySetField(fitFile, dataIndex(fitFile), 1, 'number', '18446744073709551616');
  assert.equal(overflow.ok, false);
  assert.equal(field.value, before);
});

// --- decodeFieldValue / scale alignment ---

test('decodeFieldValue reads scale/offset from the profile, not def.scale/def.offset, and handles unknown types', () => {
  const scaled = decodeFieldValue(20, { number: 5, size: 4, baseType: 0x06, endianness: 'le', scale: 999, offset: 999 }, le32Bytes(123450));
  assert.equal(scaled.rawValue, 123450);
  assert.equal(scaled.value, 1234.5);
  const sentinel = decodeFieldValue(20, { number: 5, size: 4, baseType: 0x06, endianness: 'le', scale: 999, offset: 999 }, le32Bytes(0xffffffff));
  assert.equal(sentinel.value, null);

  const unknown = decodeFieldValue(999, { number: 1, size: 8, baseType: BT_UINT64, endianness: 'le' }, le64Bytes(9007199254740993n));
  assert.equal(unknown.rawValue, 9007199254740993n);
  assert.equal(unknown.value, 9007199254740993n);
  const unknownSentinel = decodeFieldValue(999, { number: 1, size: 8, baseType: BT_UINT64, endianness: 'le' }, le64Bytes(18446744073709551615n));
  assert.equal(unknownSentinel.rawValue, 18446744073709551615n);
  assert.equal(unknownSentinel.value, null);
});

test('setField does not apply scale/offset to 64-bit defs, and scaled uint32 edits re-read the same raw value', () => {
  const { fitFile, field } = handBuiltFitFile({
    baseType: BT_UINT64, scale: 100, offset: 5,
    rawBytes: le64Bytes(0n), rawValue: 0n, value: 0n,
  });
  setField(fitFile, 0, 1, 9007199254740993n);
  assert.equal(typeof field.value, 'bigint');
  assert.equal(field.value, 9007199254740993n);
  assert.equal(field.rawValue, 9007199254740993n);
  assert.deepEqual(field.rawBytes, le64Bytes(9007199254740993n));

  const scaled = handBuiltFitFile({
    baseType: 0x06, size: 4, scale: 100, offset: 0,
    rawBytes: le32Bytes(1234), rawValue: 1234, value: 12.34,
  });
  setField(scaled.fitFile, 0, 1, 12.34);
  assert.equal(scaled.field.rawValue, 1234);
  assert.deepEqual(scaled.field.rawBytes, le32Bytes(1234));
});

// --- Aggregator fixtures (t15 pattern, self-contained) ---

function sizeForBaseType(bt) {
  if (bt === 0x00 || bt === 0x01 || bt === 0x02 || bt === 0x0a || bt === 0x0d) return 1;
  if (bt === 0x03 || bt === 0x04 || bt === 0x0b) return 2;
  if (bt === 0x05 || bt === 0x06 || bt === 0x0c || bt === 0x08) return 4;
  if (bt === 0x09 || bt === 0x0e || bt === 0x0f || bt === 0x10) return 8;
  return 0;
}

function encodeRaw(bt, raw, endian, size) {
  const buf = new ArrayBuffer(size);
  const dv = new DataView(buf);
  if (size === 1) dv.setUint8(0, raw);
  else if (size === 2) dv.setUint16(0, raw, endian === 'be');
  else if (size === 4) dv.setUint32(0, raw, endian === 'be');
  else if (size === 8) dv.setBigUint64(0, BigInt(raw), endian === 'be');
  return new Uint8Array(buf);
}

function isSentinel(bt, raw) {
  if (bt === 0x00 || bt === 0x01 || bt === 0x02 || bt === 0x07) return raw === 0xff;
  if (bt === 0x03 || bt === 0x04 || bt === 0x08) return raw === 0xffff;
  if (bt === 0x05 || bt === 0x06 || bt === 0x09 || bt === 0x0a) return raw === 0xffffffff;
  return false;
}

function makeField(msgType, number, raw, endian = 'le') {
  const info = getFieldInfo(msgType, number);
  const bt = info.baseType;
  const size = sizeForBaseType(bt);
  const scale = typeof info.scale === 'number'? info.scale : 1;
  const offset = typeof info.offset === 'number'? info.offset : 0;
  return {
    index: 0,
    def: { number, size, baseType: bt, baseTypeRaw: bt, scale: typeof info.scale === 'number'? info.scale : null, offset: typeof info.offset === 'number'? info.offset : null, endianness: endian, devId: null },
    rawBytes: encodeRaw(bt, raw, endian, size),
    rawValue: raw,
    value: isSentinel(bt, raw)? null : raw / scale - offset,
  };
}

function makeMessage(msgType, fields, endian = 'le') {
  return {
    kind: 'data',
    raw: new Uint8Array(0),
    offset: 0,
    localType: 0,
    compressedTimestamp: false,
    definition: {
      raw: new Uint8Array(0), offset: 0, localType: 0, reserved: 0,
      architecture: endian === 'le'? 0 : 1,
      endianness: endian,
      messageType: msgType,
      numFields: fields.length,
      fields: fields.map((f) => f.def),
      developerFields: [],
      size: 0,
    },
    fields,
    dirty: false,
  };
}

function summaryMessage(order = [9, 16, 17]) {
  return makeMessage(18, order.map((n) => makeField(18, n, 0)));
}

function recordMessage(distanceRaw, heartRate) {
  return makeMessage(20, [makeField(20, 5, distanceRaw), makeField(20, 3, heartRate)]);
}

test('recalcSummary produces unchanged results for valid inputs', () => {
  const summary = summaryMessage();
  recalcSummary(summary, [recordMessage(10000, 100), recordMessage(20000, 120)], {});
  assert.equal(fieldByNumber(summary, 9).value, 200);
  assert.equal(fieldByNumber(summary, 9).rawValue, 20000);
  assert.equal(fieldByNumber(summary, 16).value, 110);
  assert.equal(fieldByNumber(summary, 16).rawValue, 110);
  assert.equal(fieldByNumber(summary, 17).value, 120);
  assert.equal(fieldByNumber(summary, 17).rawValue, 120);
});

test('recalcSummary throws RangeError on non-finite record values but still skips null/non-number values', () => {
  const summary = summaryMessage();
  const nanRecord = recordMessage(10000, 100);
  fieldByNumber(nanRecord, 5).value = NaN;
  assert.throws(() => recalcSummary(summary, [nanRecord], {}), RangeError);
  assert.equal(fieldByNumber(summary, 9).rawValue, 0);

  const hrSummary = summaryMessage([16, 17, 9]);
  const infRecord = recordMessage(10000, 100);
  fieldByNumber(infRecord, 3).value = Infinity;
  assert.throws(() => recalcSummary(hrSummary, [infRecord], {}), RangeError);
  assert.equal(fieldByNumber(hrSummary, 16).rawValue, 0);

  const skippedSummary = summaryMessage();
  const r1 = recordMessage(10000, 100);
  fieldByNumber(r1, 3).value = null;
  const r2 = recordMessage(20000, 120);
  fieldByNumber(r2, 5).value = null;
  const r3 = recordMessage(30000, 120);
  fieldByNumber(r3, 5).value = 'not-a-number';
  recalcSummary(skippedSummary, [r1, r2, r3], {});
  assert.equal(fieldByNumber(skippedSummary, 9).value, 100);
  assert.equal(fieldByNumber(skippedSummary, 16).value, 120);
  assert.equal(fieldByNumber(skippedSummary, 17).value, 120);
});

test('recalcSummary throws RangeError for non-finite or non-number accumulatedBaselines entries', () => {
  for (const baseline of [NaN, Infinity, '100']) {
    const summary = summaryMessage();
    assert.throws(
      () => recalcSummary(summary, [recordMessage(10000, 100)], { accumulatedBaselines: { 5: baseline } }),
      RangeError,
    );
    assert.equal(fieldByNumber(summary, 9).rawValue, 0);
  }
});

test('recalcSummary throws RangeError when a computed result is non-finite', () => {
  const summary = summaryMessage();
  const r1 = recordMessage(10000, 100);
  fieldByNumber(r1, 5).value = 1e308;
  const r2 = recordMessage(20000, 110);
  fieldByNumber(r2, 5).value = 1e308;
  assert.throws(() => recalcSummary(summary, [r1, r2], {}), RangeError);
  assert.equal(fieldByNumber(summary, 9).rawValue, 0);
});

test('recalcSummary throws RangeError for summary def.size that is not the exact base-type width', () => {
  const oversized = makeMessage(18, [
    (() => { const f = makeField(18, 9, 0); f.def.size = 16; return f; })(),
    makeField(18, 16, 0),
    makeField(18, 17, 0),
  ]);
  assert.throws(() => recalcSummary(oversized, [recordMessage(10000, 100)], {}), RangeError);
  assert.equal(fieldByNumber(oversized, 9).rawValue, 0);

  const fractional = makeMessage(18, [
    (() => { const f = makeField(18, 9, 0); f.def.size = 4.5; return f; })(),
    makeField(18, 16, 0),
    makeField(18, 17, 0),
  ]);
  assert.throws(() => recalcSummary(fractional, [recordMessage(10000, 100)], {}), RangeError);
  assert.equal(fieldByNumber(fractional, 9).rawValue, 0);
});

// --- Runner ---

let failures = 0;
for (const t of tests) {
  try {
    t.fn();
    console.log(`ok - ${t.name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL - ${t.name}`);
    console.error(error);
  }
}
if (failures > 0) process.exit(1);