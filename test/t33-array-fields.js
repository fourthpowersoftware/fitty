// Milestone 2 array fields — protocol test vectors / wire-format cases.
//
// Covers:
//   - numeric/enum arrays decoded element-wise with definition endianness
//   - float32 arrays decoded element-wise
//   - string blocks split on \0 into scalar or array of strings
//   - per-element invalid values becoming null in place, rawValue preserved
//   - non-multiple Size fields consuming exactly Size bytes with null values
//   - byte fields staying as Uint8Array without per-byte nulling
//   - BIG-ENDIAN uint16 arrays decoded per element
//   - byte-for-byte round-trip of unedited array files
//   - setField / deleteField refusing multi-element numeric/enum/byte fields
//
// Non-contract fallbacks documented here (protocol does not mandate them):
//   - a numeric array whose elements are ALL invalid decodes value === null
//     while rawValue remains the array of raw numbers;
//   - a byte array of length > 1 whose bytes are ALL 0xFF decodes
//     value === null while rawValue remains the Uint8Array of raw bytes.

import assert from 'node:assert/strict';
import { crc16 } from '../app/js/crc16.js';
import { writeU16, writeU32 } from '../app/js/buffer.js';
import { parse } from '../app/js/parser.js';
import { encode } from '../app/js/encoder.js';
import { setField, deleteField } from '../app/js/editor.js';

// ---------------------------------------------------------------------------
// Synthetic FIT construction helpers (definition + data byte arrays, CRCs).
// ---------------------------------------------------------------------------

function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function float32LE(value) {
  const view = new DataView(new ArrayBuffer(4));
  view.setFloat32(0, value, true);
  return Array.from(new Uint8Array(view.buffer));
}

// fields: [[fieldNumber, size, baseTypeByte],...]
function buildDefinition(localType, architecture, globalMessageNumber, fields) {
  const buf = new Uint8Array(6 + fields.length * 3);
  buf[0] = 0x40 | localType;
  buf[1] = 0x00;
  buf[2] = architecture;
  // Global message number uses the definition's architecture endianness.
  writeU16(buf, 3, globalMessageNumber, architecture === 1? 'be' : 'le');
  buf[5] = fields.length;
  fields.forEach(([fieldNumber, size, baseType], index) => {
    const offset = 6 + index * 3;
    buf[offset] = fieldNumber;
    buf[offset + 1] = size;
    buf[offset + 2] = baseType;
  });
  return buf;
}

function buildData(localType, dataBytes) {
  const buf = new Uint8Array(1 + dataBytes.length);
  buf[0] = localType;
  buf.set(dataBytes, 1);
  return buf;
}

function buildHeader(dataSize) {
  const header = new Uint8Array(14);
  header[0] = 14; // header size
  header[1] = 20; // protocol version
  writeU16(header, 2, 2000, 'le'); // profile version
  writeU32(header, 4, dataSize, 'le');
  header.set([0x2e, 0x46, 0x49, 0x54], 8); // ".FIT"
  writeU16(header, 12, crc16(header, 0, 12), 'le');
  return header;
}

function buildArrayFile() {
  const defLE = buildDefinition(0, 0, 0x0600, [
    [1, 4, 0x02],  // uint8   x4
    [2, 8, 0x08],  // float32 x2
    [3, 7, 0x07],  // string
    [4, 4, 0x07],  // string
    [5, 3, 0x02],  // uint8   x3, one invalid
    [6, 3, 0x02],  // uint8   x3, all invalid
    [7, 3, 0x0a],  // uint8z  x3, one invalid (0)
    [8, 3, 0x04],  // uint16  non-multiple Size (3)
    [9, 1, 0x02],  // uint8   scalar, proves field 8 consumed exactly 3 bytes
    [10, 4, 0x0d], // byte    x4, 0xFF bytes kept
    [11, 3, 0x0d], // byte    x3, all 0xFF
  ]);

  const dataLE = buildData(0, [
    10, 20, 30, 40,
   ...float32LE(1.5),
   ...float32LE(-2.25),
    0x61, 0x00, 0x62, 0x63, 0x00, 0x00, 0x00, // "a\0bc\0\0\0"
    0x61, 0x62, 0x00, 0x00, // "ab\0\0"
    10, 0xff, 30,
    0xff, 0xff, 0xff,
    5, 0, 7,
    0x01, 0x02, 0x03,
    42,
    1, 0xff, 3, 0xff,
    0xff, 0xff, 0xff,
  ]);

  const defBE = buildDefinition(1, 1, 0x0601, [
    [3, 6, 0x84], // uint16 x3, BIG-ENDIAN (0x04 | 0x80)
  ]);

  const dataBE = buildData(1, [
    0x12, 0x34, 0x00, 0xff, 0xff, 0xfe,
  ]);

  const body = concatBytes([defLE, defBE, dataLE, dataBE]);
  const file = new Uint8Array(14 + body.length + 2);
  file.set(buildHeader(body.length), 0);
  file.set(body, 14);
  writeU16(file, 14 + body.length, crc16(file, 0, 14 + body.length), 'le');
  return file;
}

// ---------------------------------------------------------------------------
// Access helpers (public parse result shape only).
// ---------------------------------------------------------------------------

const fieldByNum = (msg, num) =>
  msg.fields.find((f) =>!f.isDeveloper && f.def && f.def.number === num);

function leDataIndex(fit) {
  return fit.messages.findIndex(
    (m) => m.kind === 'data' && m.definition && m.definition.messageType === 0x0600,
  );
}

function beDataIndex(fit) {
  return fit.messages.findIndex(
    (m) => m.kind === 'data' && m.definition && m.definition.messageType === 0x0601,
  );
}

function leMessage(fit) {
  return fit.messages[leDataIndex(fit)];
}

function beMessage(fit) {
  return fit.messages[beDataIndex(fit)];
}

function toBytes(value) {
  assert.ok(value instanceof Uint8Array || Array.isArray(value), 'expected byte array');
  return Array.from(value);
}

function cloneValue(value) {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (Array.isArray(value)) return value.map(cloneValue);
  return value;
}

function snapshot(message, field) {
  return {
    raw: Array.from(message.raw),
    value: cloneValue(field.value),
    rawValue: cloneValue(field.rawValue),
    rawBytes: Array.from(field.rawBytes),
    dirty: message.dirty,
  };
}

function assertMatchesSnapshot(message, field, before) {
  assert.deepStrictEqual(Array.from(message.raw), before.raw,'msg.raw changed');
  assert.deepStrictEqual(field.value, before.value, 'field.value changed');
  assert.deepStrictEqual(field.rawValue, before.rawValue, 'field.rawValue changed');
  assert.deepStrictEqual(Array.from(field.rawBytes), before.rawBytes, 'field.rawBytes changed');
  assert.strictEqual(message.dirty, false,'msg.dirty changed');
}

// ---------------------------------------------------------------------------
// Tests.
// ---------------------------------------------------------------------------

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('LE numeric arrays decode element-wise (uint8 x4, float32 x2)', () => {
  const fit = parse(buildArrayFile());
  const msg = leMessage(fit);

  const f1 = fieldByNum(msg, 1);
  assert.deepStrictEqual(f1.value, [10, 20, 30, 40]);
  assert.deepStrictEqual(f1.rawValue, [10, 20, 30, 40]);
  assert.deepStrictEqual(toBytes(f1.rawBytes), [10, 20, 30, 40]);

  const f2 = fieldByNum(msg, 2);
  assert.deepStrictEqual(f2.value, [1.5, -2.25]);
  assert.deepStrictEqual(f2.rawValue, [1.5, -2.25]);
  assert.deepStrictEqual(toBytes(f2.rawBytes), [0x00, 0x00, 0xc0, 0x3f, 0x00, 0x00, 0x10, 0xc0]);
});

test('string blocks split on NUL into array or scalar', () => {
  const fit = parse(buildArrayFile());
  const msg = leMessage(fit);

  assert.deepStrictEqual(fieldByNum(msg, 3).value, ['a', 'bc']);
  assert.strictEqual(fieldByNum(msg, 4).value, 'ab');
});

test('per-element invalid values become null in place, rawValue preserved', () => {
  const fit = parse(buildArrayFile());
  const msg = leMessage(fit);

  const f5 = fieldByNum(msg, 5);
  assert.deepStrictEqual(f5.value, [10, null, 30]);
  assert.deepStrictEqual(f5.rawValue, [10, 255, 30]);

  const f7 = fieldByNum(msg, 7);
  assert.deepStrictEqual(f7.value, [5, null, 7]);
  assert.deepStrictEqual(f7.rawValue, [5, 0, 7]);
});

test('all-invalid numeric array falls back to value null, rawValue preserved', () => {
  // Non-contract fallback: protocol does not mandate value null for an
  // all-invalid numeric array; this project uses null while rawValue stays
  // the array of raw numbers and rawBytes is preserved.
  const fit = parse(buildArrayFile());
  const msg = leMessage(fit);

  const f6 = fieldByNum(msg, 6);
  assert.strictEqual(f6.value, null);
  assert.deepStrictEqual(f6.rawValue, [255, 255, 255]);
  assert.deepStrictEqual(toBytes(f6.rawBytes), [255, 255, 255]);
});

test('non-multiple Size field yields nulls, consumes exactly Size bytes', () => {
  const fit = parse(buildArrayFile());
  const msg = leMessage(fit);

  const f8 = fieldByNum(msg, 8);
  assert.strictEqual(f8.value, null);
  assert.strictEqual(f8.rawValue, null);
  assert.deepStrictEqual(toBytes(f8.rawBytes), [0x01, 0x02, 0x03]);

  const f9 = fieldByNum(msg, 9);
  assert.strictEqual(f9.value, 42);
  assert.deepStrictEqual(toBytes(f9.rawBytes), [42]);
});

test('byte fields stay Uint8Array; all-0xFF length>1 falls back to value null', () => {
  const fit = parse(buildArrayFile());
  const msg = leMessage(fit);

  const f10 = fieldByNum(msg, 10);
  assert.ok(f10.value instanceof Uint8Array);
  assert.deepStrictEqual(f10.value, new Uint8Array([1, 255, 3, 255]));
  assert.ok(f10.rawValue instanceof Uint8Array);
  assert.deepStrictEqual(f10.rawValue, new Uint8Array([1, 255, 3, 255]));

  // Non-contract fallback: a byte array of length > 1 whose bytes are ALL
  // 0xFF decodes value === null while rawValue stays the Uint8Array.
  const f11 = fieldByNum(msg, 11);
  assert.strictEqual(f11.value, null);
  assert.ok(f11.rawValue instanceof Uint8Array);
  assert.deepStrictEqual(f11.rawValue, new Uint8Array([255, 255, 255]));
});

test('BIG-ENDIAN uint16 array decodes per element', () => {
  const fit = parse(buildArrayFile());
  const msg = beMessage(fit);

  const f3 = fieldByNum(msg, 3);
  assert.deepStrictEqual(f3.value, [4660, 255, 65534]);
  assert.deepStrictEqual(f3.rawValue, [4660, 255, 65534]);
  assert.deepStrictEqual(toBytes(f3.rawBytes), [0x12, 0x34, 0x00, 0xff, 0xff, 0xfe]);
});

test('unedited round-trip is byte-for-byte identical and re-decodes arrays', () => {
  const built = buildArrayFile();
  const encoded = encode(parse(built));

  assert.strictEqual(encoded.length, built.length);
  assert.deepStrictEqual(Array.from(encoded), Array.from(built));

  const reparsed = parse(encoded);
  const le = leMessage(reparsed);
  const be = beMessage(reparsed);
  assert.deepStrictEqual(fieldByNum(le, 1).value, [10, 20, 30, 40]);
  assert.deepStrictEqual(fieldByNum(le, 3).value, ['a', 'bc']);
  assert.deepStrictEqual(fieldByNum(be, 3).value, [4660, 255, 65534]);
  assert.deepStrictEqual(fieldByNum(le, 5).value, [10, null, 30]);
  assert.strictEqual(fieldByNum(le, 8).value, null);
  assert.strictEqual(fieldByNum(le, 9).value, 42);
});

test('setField with scalar on multi-element field throws RangeError, unchanged', () => {
  const fit = parse(buildArrayFile());
  const msg = leMessage(fit);
  const dataIndex = leDataIndex(fit);
  const field = fieldByNum(msg, 1);
  const before = snapshot(msg, field);

  assert.throws(() => setField(fit, dataIndex, 1, 99), RangeError);
  assertMatchesSnapshot(msg, field, before);
});

test('setField with array on multi-element field throws RangeError, unchanged', () => {
  const fit = parse(buildArrayFile());
  const msg = leMessage(fit);
  const dataIndex = leDataIndex(fit);
  const field = fieldByNum(msg, 1);
  const before = snapshot(msg, field);

  assert.throws(() => setField(fit, dataIndex, 1, [1, 2, 3, 4]), RangeError);
  assertMatchesSnapshot(msg, field, before);
});

test('deleteField on multi-element field throws RangeError, unchanged', () => {
  const fit = parse(buildArrayFile());
  const msg = leMessage(fit);
  const dataIndex = leDataIndex(fit);
  const field = fieldByNum(msg, 1);
  const before = snapshot(msg, field);

  assert.throws(() => deleteField(fit, dataIndex, 1), RangeError);
  assertMatchesSnapshot(msg, field, before);
});

// ---------------------------------------------------------------------------
// Runner: exit non-zero on any failure.
// ---------------------------------------------------------------------------

let failures = 0;
for (const { name, fn } of tests) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL - ${name}`);
    console.error(error);
  }
}

if (failures > 0) {
  console.error(`${failures} of ${tests.length} tests failed`);
  process.exitCode = 1;
} else {
  console.log(`${tests.length}/${tests.length} tests passed`);
}