import assert from 'node:assert/strict';
import { parse, isFit } from '../app/js/parser.js';
import { encode } from '../app/js/encoder.js';
import { crc16 } from '../app/js/crc16.js';
import { writeU16, writeU32 } from '../app/js/buffer.js';
import { save, saveBlockReason } from '../app/js/ui/save.js';
import { buildInspectorData } from '../app/js/ui.js';
import { setField } from '../app/js/editor.js';
import { normalizedPower, totalWork } from '../app/js/derivations.js';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function concat(...parts) {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function buildHeader(dataSize) {
  const header = new Uint8Array(14);
  header[0] = 14;
  header[1] = 32;
  writeU16(header, 2, 2132, 'le');
  writeU32(header, 4, dataSize, 'le');
  header[8] = 0x2e;
  header[9] = 0x46;
  header[10] = 0x49;
  header[11] = 0x54;
  writeU16(header, 12, crc16(header, 0, 12), 'le');
  return header;
}

function buildFile(body) {
  const header = buildHeader(body.length);
  const combined = concat(header, body);
  const out = new Uint8Array(combined.length + 2);
  out.set(combined);
  writeU16(out, combined.length, crc16(combined, 0, combined.length), 'le');
  return out;
}

function buildDefinition(localType, arch, messageType, fields) {
  const out = new Uint8Array(6 + fields.length * 3);
  out[0] = 0x40 | localType;
  out[1] = 0;
  out[2] = arch;
  writeU16(out, 3, messageType, arch === 1? 'be' : 'le');
  out[5] = fields.length;
  fields.forEach((field, index) => {
    const offset = 6 + index * 3;
    out[offset] = field.number;
    out[offset + 1] = field.size;
    out[offset + 2] =
      arch === 1 && field.size > 1? field.baseType | 0x80 : field.baseType;
  });
  return out;
}

function encodeBig64(value, arch) {
  let v = BigInt(value);
  if (v < 0n) v = (1n << 64n) + v;
  const buffer = new ArrayBuffer(8);
  new DataView(buffer).setBigUint64(0, v, arch === 0);
  return new Uint8Array(buffer);
}

function buildDataMessage(localType, payload) {
  const out = new Uint8Array(1 + payload.length);
  out[0] = localType;
  out.set(payload, 1);
  return out;
}

function makeFixture(arch, baseType, values, size) {
  const payload = concat(...values.map((value) => encodeBig64(value, arch)));
  const definition = buildDefinition(0, arch, 999, [
    { number: 1, size: size?? payload.length, baseType },
  ]);
  return buildFile(concat(definition, buildDataMessage(0, payload)));
}

function firstDataField(fit) {
  const message = fit.messages.find((m) => m.kind === 'data');
  assert.ok(message, 'expected a data message');
  return message.fields[0];
}

function rec(power, ts) {
  return {
    kind: 'data',
    fields: [
      { isDeveloper: false, def: { number: 7 }, value: power },
      { isDeveloper: false, def: { number: 253 }, value: ts },
    ],
  };
}

const uint64LEFixture = makeFixture(0, 0x0f, [9223372036854775809n]);
const uint64BEFixture = makeFixture(1, 0x0f, [9223372036854775809n]);
const sint64LEFixture = makeFixture(0, 0x0e, [9007199254740993n]);
const sint64BEFixture = makeFixture(1, 0x0e, [9007199254740993n]);
const uint64SentinelFixture = makeFixture(0, 0x0f, [18446744073709551615n]);
const sint64SentinelFixture = makeFixture(0, 0x0e, [9223372036854775807n]);
const uint64zZeroFixture = makeFixture(0, 0x10, [0n]);
const uint64ArrayFixture = makeFixture(
  0,
  0x0f,
  [9223372036854775809n, 18446744073709551615n, 42n],
  24,
);

test('t35.01 parse accepts Uint8Array and plain array identically', () => {
  const fromBytes = parse(uint64LEFixture);
  const fromArray = parse(Array.from(uint64LEFixture));
  assert.deepStrictEqual(fromArray.header, fromBytes.header);
  assert.deepStrictEqual(fromArray.messages, fromBytes.messages);
  assert.deepStrictEqual(fromArray.warnings, fromBytes.warnings);
  assert.deepStrictEqual(fromArray.fileCrc, fromBytes.fileCrc);
  assert.strictEqual(fromBytes.incomplete, false);
  assert.strictEqual(fromArray.incomplete, false);
});

test('t35.02 isFit accepts plain arrays and rejects null/empty', () => {
  assert.strictEqual(isFit(uint64LEFixture), true);
  assert.strictEqual(isFit(Array.from(uint64LEFixture)), true);
  assert.strictEqual(isFit(Array.from(uint64LEFixture)), isFit(uint64LEFixture));
  assert.strictEqual(isFit(null), false);
  assert.strictEqual(isFit(new Uint8Array(0)), false);
});

test('t35.03 parse throws TypeError for non-byte-array inputs', () => {
  for (const bad of ['string', 42, null, undefined, {}, new ArrayBuffer(4)]) {
    assert.throws(() => parse(bad), TypeError);
  }
});

test('t35.04 empty input parses to an empty, non-incomplete result', () => {
  for (const input of [[], new Uint8Array(0)]) {
    const result = parse(input);
    assert.ok(result.raw instanceof Uint8Array);
    assert.strictEqual(result.raw.length, 0);
    assert.strictEqual(result.header, null);
    assert.deepStrictEqual(result.messages, []);
    assert.strictEqual(result.fileCrc, null);
    assert.ok(result.warnings.length >= 1);
    assert.strictEqual(result.incomplete, false);
  }
});

test('t35.05 truncated fixture is incomplete with warnings', () => {
  const result = parse(uint64LEFixture.slice(0, uint64LEFixture.length - 20));
  assert.strictEqual(result.incomplete, true);
  assert.ok(result.warnings.length >= 1);
});

test('t35.06 header+CRC only is incomplete with warnings and no messages', () => {
  const result = parse(buildFile(new Uint8Array(0)));
  assert.deepStrictEqual(result.messages, []);
  assert.strictEqual(result.incomplete, true);
  assert.ok(result.warnings.length >= 1);
});

test('t35.07 saveBlockReason gates only on incomplete/zero-message states', () => {
  const complete = parse(uint64LEFixture);
  assert.strictEqual(saveBlockReason(complete), null);

  const withExtraWarning = parse(uint64LEFixture);
  withExtraWarning.warnings.push('extra warning');
  assert.strictEqual(saveBlockReason(withExtraWarning), null);

  const assertBlocked = (value) => {
    const reason = saveBlockReason(value);
    assert.strictEqual(typeof reason,'string');
    assert.ok(reason.length > 0);
  };

  assertBlocked(parse(uint64LEFixture.slice(0, uint64LEFixture.length - 20)));
  assertBlocked(parse(buildFile(new Uint8Array(0))));
  assertBlocked({ messages: [] });
  assertBlocked(null);
  assertBlocked({});
});

test('t35.08 save round-trips complete files and rejects blocked inputs', () => {
  assert.deepStrictEqual(save(parse(uint64LEFixture)), uint64LEFixture);
  assert.throws(
    () => save(parse(uint64LEFixture.slice(0, uint64LEFixture.length - 20))),
    RangeError,
  );
  assert.throws(() => save(parse(buildFile(new Uint8Array(0)))), RangeError);
  assert.throws(() => save({}), TypeError);
});

test('t35.09 uint64 LE decodes to bigint', () => {
  const field = firstDataField(parse(uint64LEFixture));
  assert.strictEqual(field.rawValue, 9223372036854775809n);
  assert.strictEqual(field.value, 9223372036854775809n);
  assert.strictEqual(typeof field.value, 'bigint');
});

test('t35.10 uint64 BE decodes to the same bigint', () => {
  const field = firstDataField(parse(uint64BEFixture));
  assert.strictEqual(field.rawValue, 9223372036854775809n);
  assert.strictEqual(field.value, 9223372036854775809n);
  assert.strictEqual(typeof field.value, 'bigint');
});

test('t35.11 sint64 LE and BE decode to bigint', () => {
  for (const fixture of [sint64LEFixture, sint64BEFixture]) {
    const field = firstDataField(parse(fixture));
    assert.strictEqual(field.rawValue, 9007199254740993n);
    assert.strictEqual(field.value, 9007199254740993n);
    assert.strictEqual(typeof field.value, 'bigint');
  }
});

test('t35.12 uint64 sentinel becomes null but preserves raw value and bytes', () => {
  const field = firstDataField(parse(uint64SentinelFixture));
  assert.strictEqual(field.value, null);
  assert.strictEqual(field.rawValue, 18446744073709551615n);
  assert.deepStrictEqual(field.rawBytes, new Uint8Array(8).fill(0xff));
});

test('t35.13 sint64 sentinel becomes null', () => {
  const field = firstDataField(parse(sint64SentinelFixture));
  assert.strictEqual(field.value, null);
  assert.strictEqual(field.rawValue, 9223372036854775807n);
});

test('t35.14 uint64z zero becomes null', () => {
  const field = firstDataField(parse(uint64zZeroFixture));
  assert.strictEqual(field.value, null);
  assert.strictEqual(field.rawValue, 0n);
});

test('t35.15 multi-element uint64 array decodes element-wise', () => {
  const field = firstDataField(parse(uint64ArrayFixture));
  assert.deepStrictEqual(field.rawValue, [
    9223372036854775809n,
    18446744073709551615n,
    42n,
  ]);
  assert.deepStrictEqual(field.value, [9223372036854775809n, null, 42n]);
});

test('t35.16 encode(parse(fixture)) round-trips 64-bit fixtures byte-for-byte', () => {
  for (const fixture of [uint64LEFixture, uint64BEFixture, sint64LEFixture]) {
    assert.deepStrictEqual(encode(parse(fixture)), fixture);
  }
});

test('t35.17 buildInspectorData renders bigint, arrays, and null', () => {
  const rows = buildInspectorData({
    definition: { messageType: 999 },
    fields: [
      { def: { number: 1 }, rawBytes: new Uint8Array(8), value: 9223372036854775809n },
      {
        def: { number: 2 },
        rawBytes: new Uint8Array(24),
        value: [9223372036854775809n, null, 42n],
      },
      { def: { number: 3 }, rawBytes: new Uint8Array(8), value: null },
    ],
  });
  assert.deepStrictEqual(
    rows.map((row) => row.value),
    ['9223372036854775809', '9223372036854775809, —, 42', '—'],
  );
});

test('t35.18 setField accepts max safe integer and rejects the next value', () => {
  const fit = parse(uint64LEFixture);
  const dataMsgIndex = fit.messages.findIndex((m) => m.kind === 'data');
  assert.ok(dataMsgIndex >= 0);
  setField(fit, dataMsgIndex, 1, 9007199254740991);
  const field = fit.messages[dataMsgIndex].fields[0];
  assert.ok(
    field.value === 9007199254740991n || field.value === 9007199254740991,
    `unexpected value ${field.value}`,
  );

  const freshFit = parse(uint64LEFixture);
  const freshIndex = freshFit.messages.findIndex((m) => m.kind === 'data');
  assert.throws(
    () => setField(freshFit, freshIndex, 1, 9007199254740992),
    RangeError,
  );
});

test('t35.19 derivation valid baselines', () => {
  assert.strictEqual(
    totalWork(Array.from({ length: 60 }, (_, i) => rec(200, 1000 + i))),
    12000,
  );
  assert.strictEqual(
    totalWork([rec(100, 0), rec(200, 2), rec(300, 5)]),
    1100,
  );
  assert.strictEqual(totalWork([]), null);
  assert.strictEqual(
    normalizedPower(Array.from({ length: 60 }, (_, i) => rec(200, i))),
    200,
  );
  assert.strictEqual(
    normalizedPower(Array.from({ length: 29 }, (_, i) => rec(200, i))),
    null,
  );
  assert.strictEqual(normalizedPower([]), null);
});

test('t35.20 totalWork skips null holes', () => {
  assert.strictEqual(
    totalWork([rec(100, 0), rec(null, 1), rec(100, 2)]),
    300,
  );
});

test('t35.21 totalWork throws RangeError for invalid power or timestamps', () => {
  assert.throws(
    () => totalWork([rec(100, 2), rec(200, 1), rec(300, 3)]),
    RangeError,
  );
  assert.throws(
    () => totalWork([rec(100, 1), rec(200, 1), rec(300, 2)]),
    RangeError,
  );
  assert.throws(
    () => totalWork([rec(100, 0), rec(-1, 1), rec(100, 2)]),
    RangeError,
  );
  assert.throws(
    () => totalWork([rec(100, 0), rec(NaN, 1), rec(100, 2)]),
    RangeError,
  );
  assert.throws(
    () => totalWork([rec(100, 0), rec(Infinity, 1), rec(100, 2)]),
    RangeError,
  );
  assert.throws(
    () => totalWork([rec(100, 0), rec(100, NaN), rec(100, 2)]),
    RangeError,
  );
  assert.throws(
    () => totalWork([rec(100, 0), rec(100, Infinity), rec(100, 2)]),
    RangeError,
  );
});

test('t35.22 normalizedPower throws RangeError for invalid 30-sample sets', () => {
  const base30 = () =>
    Array.from({ length: 30 }, (_, i) => rec(200, i));

  const duplicate = base30();
  duplicate[29] = rec(200, 28);
  assert.throws(() => normalizedPower(duplicate), RangeError);

  const decreasing = base30();
  decreasing[29] = rec(200, 27);
  assert.throws(() => normalizedPower(decreasing), RangeError);

  const negative = base30();
  negative[15] = rec(-1, 15);
  assert.throws(() => normalizedPower(negative), RangeError);

  const nanPower = base30();
  nanPower[15] = rec(NaN, 15);
  assert.throws(() => normalizedPower(nanPower), RangeError);

  const infinityPower = base30();
  infinityPower[15] = rec(Infinity, 15);
  assert.throws(() => normalizedPower(infinityPower), RangeError);

  const nanTs = base30();
  nanTs[15] = rec(200, NaN);
  assert.throws(() => normalizedPower(nanTs), RangeError);

  const infinityTs = base30();
  infinityTs[15] = rec(200, Infinity);
  assert.throws(() => normalizedPower(infinityTs), RangeError);

  assert.throws(
    () => normalizedPower([rec(200, 5), rec(200, 5)]),
    RangeError,
  );
});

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

if (failures > 0) process.exit(1);