import assert from 'node:assert/strict';
import { parse } from '../app/js/parser.js';
import { setField, applyLapMerge } from '../app/js/editor.js';
import {
  applyFieldEdit,
  checkIntWireValue,
  isInvalidSentinel,
  writeWireValue,
  readBack,
  BT_BYTE,
  BT_SINT64,
  BT_UINT64,
  BT_UINT64Z,
  BT_UINT8,
  BT_SINT8,
} from '../app/js/editor/wire.js';
import { prepareFieldWrite } from '../app/js/editor/merge-fields.js';
import { crc16 } from '../app/js/crc16.js';
import { writeU16, writeU32 } from '../app/js/buffer.js';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ---------- helpers ----------

function copyBytes(bytes) {
  if (bytes === undefined || bytes === null) return bytes;
  if (typeof bytes.slice === 'function') return bytes.slice();
  return Uint8Array.from(bytes);
}

function snapField(field) {
  return {
    rawBytes: copyBytes(field.rawBytes),
    rawValue: field.rawValue,
    value: field.value,
  };
}

function assertFieldUnchanged(field, snap) {
  assert.deepStrictEqual(field.rawBytes, snap.rawBytes);
  assert.strictEqual(field.rawValue, snap.rawValue);
  assert.strictEqual(field.value, snap.value);
}

function snapMsg(msg) {
  return { raw: copyBytes(msg.raw), dirty: msg.dirty };
}

function assertMsgUnchanged(msg, snap) {
  assert.deepStrictEqual(msg.raw, snap.raw);
  assert.strictEqual(msg.dirty, snap.dirty);
}

function globalTypeOf(msg) {
  return (
    msg?.definition?.messageType??
    msg?.definition?.globalType??
    msg?.globalType??
    msg?.messageType
  );
}

function fieldNumberOf(field) {
  return field?.def?.number?? field?.number;
}

function findDataMessage(fit, globalType) {
  const msg = fit.messages.find(
    (m) => m.kind === 'data' && globalTypeOf(m) === globalType && Array.isArray(m.fields) && m.fields.length > 0,
  );
  assert.ok(msg, `expected a data message with global type ${globalType}`);
  return msg;
}

function findField(msg, number) {
  const field = msg.fields.find((f) => fieldNumberOf(f) === number);
  assert.ok(field, `expected field ${number} on message ${globalTypeOf(msg)}`);
  return field;
}

// Hand-constructed compressed-timestamp message whose layout lists field 253:
// its 4 bytes are in the payload, then field 1 (one byte). 1000 % 32 = 8.
function makeCompressedFit() {
  const def253 = { number: 253, size: 4, baseType: 0x06, endianness: 'le' };
  const def1 = { number: 1, size: 1, baseType: 0x02, endianness: 'le' };
  const definition = { messageType: 20, fields: [def253, def1] };
  const field253 = {
    def: def253,
    number: 253,
    rawBytes: Uint8Array.from([0xe8, 0x03, 0, 0]),
    rawValue: 1000,
    value: 1000,
  };
  const field1 = {
    def: def1,
    number: 1,
    rawBytes: Uint8Array.from([42]),
    rawValue: 42,
    value: 42,
  };
  const msg = {
    definition,
    fields: [field253, field1],
    compressedTimestamp: true,
    timeOffset: 8,
    headerTime: 1000,
    raw: Uint8Array.from([0x88, 0xe8, 0x03, 0, 0, 42]),
    dirty: false,
  };
  return { fitFile: { messages: [msg] }, msg, field253, field1 };
}

function makeNonCompressedFit() {
  const def253 = { number: 253, size: 4, baseType: 0x06, endianness: 'le' };
  const def1 = { number: 1, size: 1, baseType: 0x02, endianness: 'le' };
  const definition = { messageType: 20, fields: [def253, def1] };
  const field253 = {
    def: def253,
    number: 253,
    rawBytes: Uint8Array.from([1, 0, 0, 0]),
    rawValue: 1,
    value: 1,
  };
  const field1 = {
    def: def1,
    number: 1,
    rawBytes: Uint8Array.from([42]),
    rawValue: 42,
    value: 42,
  };
  const msg = {
    definition,
    fields: [field253, field1],
    compressedTimestamp: false,
    raw: Uint8Array.from([0x00, 1, 0, 0, 0, 42]),
    dirty: false,
  };
  return { fitFile: { messages: [msg] }, msg, field253, field1 };
}

// ---------- synthetic FIT byte construction ----------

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

function u16Bytes(value) {
  const bytes = new Uint8Array(2);
  writeU16(bytes, 0, value, 'le');
  return bytes;
}

function u32Bytes(value) {
  const bytes = new Uint8Array(4);
  writeU32(bytes, 0, value, 'le');
  return bytes;
}

function definitionMessage(localType, globalType, fields) {
  const bytes = new Uint8Array(6 + fields.length * 3);
  bytes[0] = 0x40 | localType;
  bytes[1] = 0;
  bytes[2] = 0;
  writeU16(bytes, 3, globalType, 'le');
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

function buildByteFieldFit(baseType, initialByte) {
  const bytes = assembleFit([
    definitionMessage(0, 20, [{ number: 1, size: 1, baseType }]),
    dataMessage(0, Uint8Array.from([initialByte])),
  ]);
  return parse(bytes);
}

function buildLapMergeFit() {
  const lapDefinition = definitionMessage(1, 19, [
    { number: 2, size: 4, baseType: 0x06 },
    { number: 253, size: 4, baseType: 0x06 },
    { number: 41, size: 4, baseType: 0x04 },
  ]);
  const lap1 = dataMessage(1, concat(u32Bytes(990), u32Bytes(1040), new Uint8Array(4)));
  const lap2 = dataMessage(1, concat(u32Bytes(1040), u32Bytes(2000), new Uint8Array(4)));
  const recordDefinition = definitionMessage(0, 20, [
    { number: 253, size: 4, baseType: 0x06 },
    { number: 7, size: 2, baseType: 0x04 },
  ]);
  const records = [1000, 1010, 1020, 1030].map((timestamp) =>
    dataMessage(0, concat(u32Bytes(timestamp), u16Bytes(200))),
  );
  return parse(assembleFit([lapDefinition, lap1, lap2, recordDefinition,...records]));
}

// ---------- compressed-timestamp splice guards ----------

test('applyFieldEdit rejects field 253 on a compressed-timestamp message', () => {
  const { fitFile, msg, field253, field1 } = makeCompressedFit();
  const msgSnap = snapMsg(msg);
  const field253Snap = snapField(field253);
  const field1Snap = snapField(field1);

  assert.throws(
    () => applyFieldEdit(fitFile, 0, field253, new Uint8Array(4), 1234, 1234),
    RangeError,
  );

  assertMsgUnchanged(msg, msgSnap);
  assertFieldUnchanged(field253, field253Snap);
  assertFieldUnchanged(field1, field1Snap);
});

test('applyFieldEdit splices field 1 on a compressed-timestamp message', () => {
  const { fitFile, msg, field253, field1 } = makeCompressedFit();

  applyFieldEdit(fitFile, 0, field1, Uint8Array.from([99]), 99, 99);

  assert.deepStrictEqual(msg.raw, Uint8Array.from([0x88, 0xe8, 0x03, 0, 0, 99]));
  assert.deepStrictEqual(field1.rawBytes, Uint8Array.from([99]));
  assert.strictEqual(field1.rawValue, 99);
  assert.strictEqual(field1.value, 99);
  assert.strictEqual(msg.dirty, true);
  assert.strictEqual(field253.rawValue, 1000);
});

test('applyFieldEdit accepts field 253 on a non-compressed message', () => {
  const { fitFile, msg, field253 } = makeNonCompressedFit();

  applyFieldEdit(
    fitFile,
    0,
    field253,
    Uint8Array.from([0xd2, 0x04, 0x00, 0x00]),
    1234,
    1234,
  );

  assert.deepStrictEqual(
    msg.raw,
    Uint8Array.from([0x00, 0xd2, 0x04, 0x00, 0x00, 42]),
  );
  assert.deepStrictEqual(field253.rawBytes, Uint8Array.from([0xd2, 0x04, 0x00, 0x00]));
  assert.strictEqual(field253.rawValue, 1234);
  assert.strictEqual(field253.value, 1234);
  assert.strictEqual(msg.dirty, true);
});

test('setField rejects field 253 on a compressed-timestamp message', () => {
  const { fitFile, msg, field253, field1 } = makeCompressedFit();
  const msgSnap = snapMsg(msg);
  const field253Snap = snapField(field253);
  const field1Snap = snapField(field1);

  assert.throws(() => setField(fitFile, 0, 253, 1234), RangeError);

  assertMsgUnchanged(msg, msgSnap);
  assertFieldUnchanged(field253, field253Snap);
  assertFieldUnchanged(field1, field1Snap);
});

// ---------- prepareFieldWrite multi-element guards ----------

test('prepareFieldWrite rejects a uint32 field declared x2', () => {
  const msg = { definition: { messageType: 19 } };
  const field = { def: { number: 9, size: 8, baseType: 0x06, endianness: 'le' } };

  assert.throws(() => prepareFieldWrite(msg, 0, field, 1234), RangeError);

  assert.deepStrictEqual(field, {
    def: { number: 9, size: 8, baseType: 0x06, endianness: 'le' },
  });
  assert.deepStrictEqual(msg, { definition: { messageType: 19 } });
});

test('prepareFieldWrite rejects uint16 sizes 4 and 3', () => {
  for (const size of [4, 3]) {
    const msg = { definition: { messageType: 19 } };
    const field = { def: { number: 9, size, baseType: 0x04, endianness: 'le' } };

    assert.throws(() => prepareFieldWrite(msg, 0, field, 1234), RangeError);

    assert.deepStrictEqual(field, {
      def: { number: 9, size, baseType: 0x04, endianness: 'le' },
    });
    assert.deepStrictEqual(msg, { definition: { messageType: 19 } });
  }
});

test('prepareFieldWrite accepts a single-element uint32', () => {
  const msg = { definition: { messageType: 19 } };
  const field = { def: { number: 99, size: 4, baseType: 0x06, endianness: 'le' } };

  const result = prepareFieldWrite(msg, 0, field, 123456);

  assert.strictEqual(result.newRaw.length, 4);
  assert.strictEqual(result.newRawValue, 123456);
  assert.deepStrictEqual(Array.from(result.newRaw), [0x40, 0xe2, 0x01, 0x00]);
});

// ---------- integer wire validation ----------

test('checkIntWireValue enforces byte, uint8, and sint8 ranges', () => {
  assert.strictEqual(checkIntWireValue(BT_BYTE, 0), 0);
  assert.strictEqual(checkIntWireValue(BT_BYTE, 255), 255);
  assert.strictEqual(checkIntWireValue(BT_BYTE, 200), 200);
  assert.throws(() => checkIntWireValue(BT_BYTE, 256), RangeError);
  assert.throws(() => checkIntWireValue(BT_BYTE, -1), RangeError);
  assert.throws(() => checkIntWireValue(BT_BYTE, 1.5), RangeError);

  assert.strictEqual(checkIntWireValue(BT_UINT8, 255), 255);
  assert.throws(() => checkIntWireValue(BT_UINT8, 256), RangeError);

  assert.strictEqual(checkIntWireValue(BT_SINT8, -128), -128);
  assert.strictEqual(checkIntWireValue(BT_SINT8, 127), 127);
  assert.throws(() => checkIntWireValue(BT_SINT8, 128), RangeError);
  assert.throws(() => checkIntWireValue(BT_SINT8, -129), RangeError);
});

test('checkIntWireValue rejects unknown and float base types with RangeError', () => {
  for (const baseType of [0x11, 0x77, 0x99]) {
    assert.throws(() => checkIntWireValue(baseType, 1), RangeError);
    assert.throws(() => checkIntWireValue(baseType, 0), RangeError);
  }
  assert.throws(() => checkIntWireValue(0x08, 1), RangeError);
  assert.throws(() => checkIntWireValue(0x08, 1.5), RangeError);
});

test('writeWireValue and readBack handle BT_BYTE', () => {
  const buf = new Uint8Array(1);
  writeWireValue(buf, 0, BT_BYTE, 200, 'le', 1);
  assert.strictEqual(buf[0], 200);
  assert.strictEqual(readBack(BT_BYTE, buf, 'le'), 200);
});

// ---------- 64-bit sentinel robustness ----------

test('isInvalidSentinel handles short, plain-array, and missing buffers', () => {
  assert.strictEqual(
    isInvalidSentinel(BT_UINT64, 0xffffffffffffffffn, new Uint8Array(4).fill(0xff), 'le'),
    true,
  );
  assert.strictEqual(
    isInvalidSentinel(BT_UINT64, 42n, new Uint8Array(4).fill(0xff), 'le'),
    false,
  );

  assert.strictEqual(
    isInvalidSentinel(BT_UINT64, 0xffffffffffffffffn, Array(8).fill(0xff), 'le'),
    true,
  );
  assert.strictEqual(
    isInvalidSentinel(BT_UINT64, 42n, Array(8).fill(0xff), 'le'),
    false,
  );

  assert.strictEqual(isInvalidSentinel(BT_UINT64, 0xffffffffffffffffn, undefined, 'le'), true);
  assert.strictEqual(isInvalidSentinel(BT_UINT64, 42n, undefined, 'le'), false);
  assert.strictEqual(isInvalidSentinel(BT_UINT64, undefined, undefined, 'le'), false);
  assert.strictEqual(isInvalidSentinel(BT_UINT64, undefined, null, 'le'), false);
});

test('isInvalidSentinel honors endianness and the rawValue fallback', () => {
  const leBytes = Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f]);
  const beBytes = Uint8Array.from([0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);

  assert.strictEqual(isInvalidSentinel(BT_SINT64, 0n, leBytes, 'le'), true);
  assert.strictEqual(isInvalidSentinel(BT_SINT64, 0n, leBytes, 'be'), false);
  assert.strictEqual(isInvalidSentinel(BT_SINT64, 0n, beBytes, 'be'), true);
  assert.strictEqual(isInvalidSentinel(BT_SINT64, 0n, beBytes, 'le'), false);

  assert.strictEqual(isInvalidSentinel(BT_SINT64, 0n, leBytes, undefined), false);
  assert.strictEqual(
    isInvalidSentinel(BT_SINT64, 0x7fffffffffffffffn, leBytes, undefined),
    true,
  );
});

test('isInvalidSentinel recognizes uint64z zero and full uint64 sentinel', () => {
  assert.strictEqual(isInvalidSentinel(BT_UINT64Z, 0n, new Uint8Array(8), 'le'), true);
  assert.strictEqual(isInvalidSentinel(BT_UINT64Z, 0n, new Uint8Array(2), 'le'), true);
  assert.strictEqual(
    isInvalidSentinel(BT_UINT64, 0n, new Uint8Array(8).fill(0xff), 'le'),
    true,
  );
});

// ---------- parsed setField guards ----------

test('setField writes a parsed size-1 byte field', () => {
  const fit = buildByteFieldFit(0x0d, 10);
  const msg = findDataMessage(fit, 20);
  const field = findField(msg, 1);

  setField(fit, fit.messages.indexOf(msg), 1, 200);

  assert.strictEqual(msg.raw.length, 2);
  assert.strictEqual(msg.raw[1], 200);
  assert.strictEqual(field.rawValue, 200);
  assert.strictEqual(field.value, 200);
  assert.strictEqual(msg.dirty, true);
});

test('setField rejects out-of-range values for a parsed byte field', () => {
  for (const bad of [256, -1]) {
    const fit = buildByteFieldFit(0x0d, 10);
    const msg = findDataMessage(fit, 20);
    const field = findField(msg, 1);
    const msgSnap = snapMsg(msg);
    const fieldSnap = snapField(field);

    assert.throws(() => setField(fit, fit.messages.indexOf(msg), 1, bad), RangeError);

    assertMsgUnchanged(msg, msgSnap);
    assertFieldUnchanged(field, fieldSnap);
  }
});

test('setField rejects an unknown-base-type parsed field with RangeError', () => {
  const fit = buildByteFieldFit(0x11, 7);
  const msg = findDataMessage(fit, 20);
  const field = findField(msg, 1);
  const msgSnap = snapMsg(msg);
  const fieldSnap = snapField(field);

  assert.throws(() => setField(fit, fit.messages.indexOf(msg), 1, 123), RangeError);

  assertMsgUnchanged(msg, msgSnap);
  assertFieldUnchanged(field, fieldSnap);
});

// ---------- lap merge integration ----------

test('applyLapMerge rejects a multi-element totalWork write and preserves state', () => {
  const fit = buildLapMergeFit();
  const laps = fit.messages.filter(
    (m) => m.kind === 'data' && globalTypeOf(m) === 19 && Array.isArray(m.fields) && m.fields.length > 0,
  );
  const records = fit.messages.filter(
    (m) => m.kind === 'data' && globalTypeOf(m) === 20 && Array.isArray(m.fields) && m.fields.length > 0,
  );
  assert.strictEqual(laps.length, 2);
  assert.strictEqual(records.length, 4);

  const [lap1, lap2] = laps;
  const lap1Field41 = findField(lap1, 41);
  const lap2Field41 = findField(lap2, 41);
  const lap1Snap = snapMsg(lap1);
  const lap2Snap = snapMsg(lap2);
  const lap1FieldSnap = snapField(lap1Field41);
  const lap2FieldSnap = snapField(lap2Field41);
  const messageCount = fit.messages.length;

  assert.throws(() => applyLapMerge(fit, [lap1, lap2], records), RangeError);

  assert.strictEqual(fit.messages.length, messageCount);
  assert.ok(fit.messages.includes(lap1));
  assert.ok(fit.messages.includes(lap2));
  for (const record of records) assert.ok(fit.messages.includes(record));
  assertMsgUnchanged(lap1, lap1Snap);
  assertMsgUnchanged(lap2, lap2Snap);
  assertFieldUnchanged(lap1Field41, lap1FieldSnap);
  assertFieldUnchanged(lap2Field41, lap2FieldSnap);
});

// ---------- runner ----------

for (const { name, fn } of tests) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    process.exitCode = 1;
    console.log(`FAIL - ${name}`);
    console.error(err);
  }
}