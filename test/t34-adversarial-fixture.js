import assert from 'node:assert/strict';
import { crc16 } from '../app/js/crc16.js';
import { writeU16, writeU32 } from '../app/js/buffer.js';
import { parse } from '../app/js/parser.js';
import { encode } from '../app/js/encoder.js';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function concatBytes(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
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
  header[1] = 20;
  writeU16(header, 2, 2000, 'le');
  writeU32(header, 4, dataSize, 'le');
  header[8] = 0x2e; // '.'
  header[9] = 0x46; // 'F'
  header[10] = 0x49; // 'I'
  header[11] = 0x54; // 'T'
  writeU16(header, 12, crc16(header, 0, 12), 'le');
  return header;
}

function buildFile(body) {
  const header = buildHeader(body.length);
  const out = new Uint8Array(header.length + body.length + 2);
  out.set(header, 0);
  out.set(body, header.length);
  writeU16(out, header.length + body.length, crc16(out, 0, header.length + body.length), 'le');
  return out;
}

// Hand-assembled literal message bytes: 5 definitions and 6 data messages.
const body = concatBytes(
  // 1) Definition LT0, LE, global 207.
  Uint8Array.from([
    0x40, 0x00, 0x00, 0xcf, 0x00, 0x02,
    0x00, 0x02, 0x0d,
    0x03, 0x01, 0x02,
  ]),
  // Data LT0.
  Uint8Array.from([0x00, 0x34, 0x12, 0x00]),
  // 2) Definition LT1, LE, global 206.
  Uint8Array.from([
    0x41, 0x00, 0x00, 0xce, 0x00, 0x07,
    0x00, 0x01, 0x02,
    0x01, 0x01, 0x02,
    0x02, 0x01, 0x02,
    0x03, 0x09, 0x07,
    0x06, 0x01, 0x02,
    0x07, 0x01, 0x01,
    0x08, 0x06, 0x07,
  ]),
  // Data LT1: devPower, fitBaseTypeId 0x84, scale 10, offset 5, watts.
  Uint8Array.from([
    0x01, 0x00, 0x00, 0x84,
    100, 101, 118, 80, 111, 119, 101, 114, 0x00,
    0x0a, 0x05,
    119, 97, 116, 116, 115, 0x00,
  ]),
  // 3) Definition LT4, LE, global 206.
  Uint8Array.from([
    0x44, 0x00, 0x00, 0xce, 0x00, 0x05,
    0x00, 0x01, 0x02,
    0x01, 0x01, 0x02,
    0x02, 0x01, 0x02,
    0x03, 0x09, 0x07,
    0x08, 0x04, 0x07,
  ]),
  // Data LT4: devArray, fitBaseTypeId 0x04, m/s.
  Uint8Array.from([
    0x04, 0x00, 0x01, 0x04,
    100, 101, 118, 65, 114, 114, 97, 121, 0x00,
    109, 47, 115, 0x00,
  ]),
  // 4) Definition LT2, LE, global 20, with developer fields.
  Uint8Array.from([
    0x62, 0x00, 0x00, 0x14, 0x00, 0x03,
    0xfd, 0x04, 0x06,
    0x03, 0x01, 0x02,
    0x06, 0x02, 0x04,
    0x03,
    0x00, 0x02, 0x00,
    0x01, 0x06, 0x00,
    0x02, 0x03, 0x00,
  ]),
  // Plain data LT2.
  Uint8Array.from([
    0x02,
    0xe8, 0x03, 0x00, 0x00,
    0x78,
    0xf4, 0x01,
    0x34, 0x12,
    0x64, 0x00, 0xff, 0xff, 0x2c, 0x01,
    0xaa, 0xbb, 0xcc,
  ]),
  // 5) Compressed data LT2, timeOffset 5. The layout lists 253, so the payload has it: 1029.
  Uint8Array.from([
    0xc5,
    0x05, 0x04, 0x00, 0x00,
    0x79,
    0xf5, 0x01,
    0x35, 0x12,
    0x65, 0x00, 0x66, 0x00, 0x67, 0x00,
    0xdd, 0xee, 0xff,
  ]),
  // 6) Definition LT3, BE, global 20.
  Uint8Array.from([
    0x43, 0x00, 0x01, 0x00, 0x14, 0x04,
    0xfd, 0x04, 0x86,
    0x02, 0x02, 0x84,
    0x03, 0x01, 0x02,
    0x06, 0x06, 0x84,
  ]),
  // Compressed data LT3, timeOffset 10, and 253 = 1034 in the payload (big-endian).
  Uint8Array.from([
    0xea,
    0x00, 0x00, 0x04, 0x0a,
    0x0a, 0x28,
    0x82,
    0x03, 0xe8, 0x07, 0xd0, 0xff, 0xff,
  ]),
);

const fixtureBytes = buildFile(body);
const parsed = parse(fixtureBytes);

function allData(file = parsed) {
  return file.messages.filter((message) => message.kind === 'data');
}

function allDefinitions(file = parsed) {
  return file.messages.filter((message) => message.kind === 'definition');
}

function nthData(messageType, localType, nth = 0, file = parsed) {
  const matches = allData(file).filter(
    (message) => message.definition?.messageType === messageType && message.localType === localType,
  );
  assert.ok(matches[nth], `expected data message ${messageType}/${localType} at index ${nth}`);
  return matches[nth];
}

function nthDefinition(messageType, localType, nth = 0, file = parsed) {
  const matches = allDefinitions(file).filter(
    (message) => message.messageType === messageType && message.localType === localType,
  );
  assert.ok(matches[nth], `expected definition ${messageType}/${localType} at index ${nth}`);
  return matches[nth];
}

function regularField(message, number) {
  const field = message.fields.find((candidate) =>!candidate.isDeveloper && candidate.def.number === number);
  assert.ok(field, `expected regular field ${number}`);
  return field;
}

function developerField(message, number) {
  const field = message.fields.find((candidate) => candidate.isDeveloper && candidate.def.number === number);
  assert.ok(field, `expected developer field ${number}`);
  return field;
}

function assertRawOnlyDeveloperField(field, expectedBytes) {
  assert.strictEqual(field.isDeveloper, true);
  assert.deepStrictEqual(field.rawBytes, Uint8Array.from(expectedBytes));
  assert.ok(field.rawValue instanceof Uint8Array);
  assert.ok(field.value instanceof Uint8Array);
  assert.deepStrictEqual(field.rawValue, Uint8Array.from(expectedBytes));
  assert.deepStrictEqual(field.value, Uint8Array.from(expectedBytes));
  assert.strictEqual(field.description, undefined);
  assert.strictEqual(field.fieldName, undefined);
  assert.strictEqual(field.units, undefined);
  assert.strictEqual(field.baseType, undefined);
}

test('header and message sequence', () => {
  assert.strictEqual(fixtureBytes[0], 14);
  assert.strictEqual(fixtureBytes[1], 20);
  assert.deepStrictEqual([...fixtureBytes.subarray(8, 12)], [0x2e, 0x46, 0x49, 0x54]);
  assert.strictEqual(parsed.header.size, 14);
  assert.strictEqual(parsed.header.protocolVersion, 20);
  assert.strictEqual(parsed.header.profileVersion, 2000);
  assert.strictEqual(parsed.header.dataSize, body.length);
  assert.strictEqual(parsed.header.dataCrc, crc16(fixtureBytes, 0, 12));
  assert.strictEqual(parsed.fileCrc, crc16(fixtureBytes, 0, fixtureBytes.length - 2));
  assert.strictEqual(parsed.raw.length, fixtureBytes.length);
  assert.strictEqual(parsed.messages.length, 11);
  assert.deepStrictEqual(
    parsed.messages.map((message) => message.kind),
    [
      'definition', 'data',
      'definition', 'data',
      'definition', 'data',
      'definition', 'data', 'data',
      'definition', 'data',
    ],
  );
});

test('developer_data_id (207) decodes developerId rawBytes and index', () => {
  const message = nthData(207, 0);
  assert.strictEqual(message.localType, 0);
  assert.deepStrictEqual(regularField(message, 0).rawBytes, Uint8Array.from([0x34, 0x12]));
  assert.strictEqual(regularField(message, 3).value, 0);
});

test('first field_description (206) decodes devPower with scale and offset', () => {
  const message = nthData(206, 1);
  assert.strictEqual(regularField(message, 0).value, 0);
  assert.strictEqual(regularField(message, 1).value, 0);
  assert.strictEqual(regularField(message, 2).value, 0x84);
  assert.strictEqual(regularField(message, 2).rawValue, 0x84);
  assert.strictEqual(regularField(message, 3).value, 'devPower');
  assert.strictEqual(regularField(message, 6).value, 10);
  assert.strictEqual(regularField(message, 7).value, 5);
  assert.strictEqual(regularField(message, 8).value, 'watts');
});

test('second field_description (206) decodes devArray without scale/offset', () => {
  const message = nthData(206, 4);
  assert.strictEqual(regularField(message, 0).value, 0);
  assert.strictEqual(regularField(message, 1).value, 1);
  assert.strictEqual(regularField(message, 2).value, 0x04);
  assert.strictEqual(regularField(message, 3).value, 'devArray');
  assert.strictEqual(regularField(message, 8).value,'m/s');
});

test('LT2 plain record decodes regular fields', () => {
  const definition = nthDefinition(20, 2);
  assert.strictEqual(definition.raw[0], 0x62);
  assert.strictEqual(definition.developerFields.length, 3);
  assert.strictEqual(definition.fields.length, 3);

  const message = nthData(20, 2, 0);
  assert.strictEqual(message.compressedTimestamp, false);
  assert.strictEqual(regularField(message, 253).rawValue, 1000);
  assert.strictEqual(regularField(message, 253).value, 1000);
  assert.strictEqual(regularField(message, 3).value, 120);
  assert.strictEqual(regularField(message, 6).rawValue, 500);
  assert.strictEqual(regularField(message, 6).value, 0.5);
});

test('LT2 plain record resolves developer fields from earlier descriptions', () => {
  const message = nthData(20, 2, 0);

  const dev0 = developerField(message, 0);
  assert.strictEqual(dev0.def.number, 0);
  assert.strictEqual(dev0.def.size, 2);
  assert.strictEqual(dev0.def.index, 0);
  assert.strictEqual(dev0.rawValue, 4660);
  assert.strictEqual(dev0.value, 4660);
  assert.strictEqual(dev0.baseType, 4);
  assert.strictEqual(dev0.fieldName, 'devPower');
  assert.strictEqual(dev0.units, 'watts');
  assert.deepStrictEqual(dev0.description, {
    developerDataIndex: 0,
    fieldDefinitionNumber: 0,
    baseType: 4,
    fieldName: 'devPower',
    units: 'watts',
    scale: 10,
    offset: 5,
  });

  const dev1 = developerField(message, 1);
  assert.deepStrictEqual(dev1.rawBytes, Uint8Array.from([0x64, 0x00, 0xff, 0xff, 0x2c, 0x01]));
  assert.deepStrictEqual(dev1.rawValue, [100, 65535, 300]);
  assert.deepStrictEqual(dev1.value, [100, null, 300]);
  assert.strictEqual(dev1.baseType, 4);
  assert.strictEqual(dev1.fieldName, 'devArray');
  assert.strictEqual(dev1.units,'m/s');
  assert.deepStrictEqual(dev1.description, {
    developerDataIndex: 0,
    fieldDefinitionNumber: 1,
    baseType: 4,
    fieldName: 'devArray',
    units:'m/s',
    scale: null,
    offset: null,
  });
});

test('LT2 plain record keeps unmatched developer field raw-only', () => {
  const field = developerField(nthData(20, 2, 0), 2);
  assert.strictEqual(field.def.number, 2);
  assert.strictEqual(field.def.size, 3);
  assert.strictEqual(field.def.index, 0);
  assertRawOnlyDeveloperField(field, [0xaa, 0xbb, 0xcc]);
});

test('LT2 compressed record wraps timestamp and resolves developer fields', () => {
  const message = nthData(20, 2, 1);
  assert.strictEqual(message.raw[0], 0xc5);
  assert.strictEqual(message.compressedTimestamp, true);
  assert.strictEqual(message.localType, 2);
  assert.strictEqual(message.timeOffset, 5);
  assert.strictEqual(message.headerTime, 1029);
  assert.strictEqual(regularField(message, 253).value, 1029);
  assert.strictEqual(regularField(message, 3).value, 121);
  assert.strictEqual(regularField(message, 6).rawValue, 501);
  assert.strictEqual(regularField(message, 6).value, 0.501);
  assert.strictEqual(developerField(message, 0).value, 4661);
  assert.deepStrictEqual(developerField(message, 1).value, [101, 102, 103]);
});

test('LT2 compressed record keeps unmatched developer field raw-only', () => {
  assertRawOnlyDeveloperField(developerField(nthData(20, 2, 1), 2), [0xdd, 0xee, 0xff]);
});

test('LT3 big-endian definition and compressed record decode arrays', () => {
  const definition = nthDefinition(20, 3);
  assert.strictEqual(definition.raw[0], 0x43);
  assert.strictEqual(definition.architecture, 1);
  assert.strictEqual(definition.endianness, 'be');
  assert.strictEqual(definition.messageType, 20);
  assert.strictEqual(definition.fields.length, 4);

  const message = nthData(20, 3, 0);
  assert.strictEqual(message.raw[0], 0xea);
  assert.strictEqual(message.compressedTimestamp, true);
  assert.strictEqual(message.localType, 3);
  assert.strictEqual(message.timeOffset, 10);
  assert.strictEqual(message.headerTime, 1034);
  assert.strictEqual(regularField(message, 253).value, 1034);
  assert.strictEqual(regularField(message, 2).rawValue, 2600);
  assert.strictEqual(regularField(message, 2).value, 20);
  assert.strictEqual(regularField(message, 3).value, 130);

  const speed = regularField(message, 6);
  assert.deepStrictEqual(speed.rawBytes, Uint8Array.from([0x03, 0xe8, 0x07, 0xd0, 0xff, 0xff]));
  assert.deepStrictEqual(speed.rawValue, [1000, 2000, 65535]);
  assert.deepStrictEqual(speed.value, [1, 2, null]);
});

test('parsing continues after unknown developer field', () => {
  const data = allData();
  assert.strictEqual(data.length, 6);
  assert.strictEqual(data[4].localType, 2);
  assert.strictEqual(data[5].localType, 3);
  assert.strictEqual(data[5].definition.messageType, 20);
  assert.strictEqual(regularField(data[5], 253).value, 1034);
});

test('encode(parse(fixture)) reproduces fixture byte-for-byte', () => {
  const encoded = encode(parse(fixtureBytes));
  assert.strictEqual(encoded.length, fixtureBytes.length);
  assert.deepStrictEqual(encoded, fixtureBytes);
});

test('re-parsing encoded bytes preserves chained timestamps and developer values', () => {
  const reparsed = parse(encode(parse(fixtureBytes)));
  assert.strictEqual(regularField(nthData(20, 2, 0, reparsed), 253).value, 1000);
  assert.strictEqual(regularField(nthData(20, 2, 1, reparsed), 253).value, 1029);
  assert.strictEqual(regularField(nthData(20, 3, 0, reparsed), 253).value, 1034);
  assert.strictEqual(developerField(nthData(20, 2, 0, reparsed), 0).value, 4660);
  assert.deepStrictEqual(developerField(nthData(20, 2, 0, reparsed), 1).value, [100, null, 300]);
});

let passed = 0;
for (const { name, fn } of tests) {
  try {
    fn();
    passed += 1;
  } catch (error) {
    console.error(`FAIL ${name}`);
    console.error(error);
  }
}
console.log(`${passed}/${tests.length} tests passed`);
if (passed!== tests.length) {
  process.exit(1);
}