import assert from 'node:assert/strict';
import {
  parse,
  parseHeader,
  parseDefinitionMessage,
  parseDataMessage,
  readCompressedTimestamp,
  expandBitPackedComponents,
  checkIntegrity,
} from '../app/js/parser.js';
import { decodeFieldValue } from '../app/js/parser/values.js';
import { buildInspectorData } from '../app/js/ui.js';
import { crc16 } from '../app/js/crc16.js';
import { writeU16, writeU32 } from '../app/js/buffer.js';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function concatBytes(...parts) {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function uint32LEBytes(value) {
  const bytes = new Uint8Array(4);
  writeU32(bytes, 0, value, 'le');
  return bytes;
}

function buildHeader(dataSize) {
  const header = new Uint8Array(14);
  header[0] = 14;
  header[1] = 0x20;
  writeU16(header, 2, 214, 'le');
  writeU32(header, 4, dataSize, 'le');
  header.set([0x2e, 0x46, 0x49, 0x54], 8);
  const dataCrc = crc16(header, 0, 12);
  writeU16(header, 12, dataCrc, 'le');
  return header;
}

function buildFile(body) {
  const header = buildHeader(body.length);
  const withoutCrc = concatBytes(header, body);
  const file = new Uint8Array(withoutCrc.length + 2);
  file.set(withoutCrc);
  const fileCrc = crc16(withoutCrc, 0, withoutCrc.length);
  writeU16(file, withoutCrc.length, fileCrc, 'le');
  return file;
}

function definitionBytes(localType, messageType, fields, options = {}) {
  const developerFields = Array.isArray(options.developerFields)? options.developerFields : [];
  const hasDeveloper = developerFields.length > 0;
  const length = 6 + fields.length * 3 + (hasDeveloper? 1 + developerFields.length * 3 : 0);
  const bytes = new Uint8Array(length);
  bytes[0] = 0x40 | (hasDeveloper? 0x20 : 0) | localType;
  bytes[1] = 0;
  bytes[2] = 0;
  writeU16(bytes, 3, messageType, 'le');
  bytes[5] = fields.length;
  let offset = 6;
  for (const field of fields) {
    bytes[offset] = field.number;
    bytes[offset + 1] = field.size;
    bytes[offset + 2] = field.baseType;
    offset += 3;
  }
  if (hasDeveloper) {
    bytes[offset] = developerFields.length;
    offset += 1;
    for (const field of developerFields) {
      bytes[offset] = field.fieldNumber;
      bytes[offset + 1] = field.size;
      bytes[offset + 2] = field.developerDataIndex;
      offset += 3;
    }
  }
  return bytes;
}

function dataBytes(localType, payload) {
  return concatBytes(Uint8Array.of(localType), payload);
}

function compressedBytes(timeOffset, localType, payload) {
  return concatBytes(Uint8Array.of(0x80 | (localType << 5) | timeOffset), payload);
}

function dataMessages(fit) {
  return fit.messages.filter((message) => message.kind === 'data');
}

function fieldByNumber(message, number) {
  return message.fields.find((field) => {
    const fieldNumber = field.def?.number?? field.number?? field.fieldNumber;
    return fieldNumber === number;
  });
}

function rowsOf(result) {
  if (Array.isArray(result)) return result;
  if (result && Array.isArray(result.rows)) return result.rows;
  if (result && Array.isArray(result.fields)) return result.fields;
  if (result && Array.isArray(result.items)) return result.items;
  return [];
}

function rowRaw(row) {
  if (row.raw!== undefined) return String(row.raw);
  if (row.rawHex!== undefined) return String(row.rawHex);
  if (row.hex!== undefined) return String(row.hex);
  if (row.rawBytes instanceof Uint8Array) {
    return Array.from(row.rawBytes, (byte) => byte.toString(16).padStart(2, '0').toUpperCase()).join(' ');
  }
  return '';
}

function compressedDefinition() {
  return {
    localType: 3,
    messageType: 20,
    endianness: 'le',
    fields: [
      { number: 253, size: 4, baseType: 0x06, endianness: 'le' },
      { number: 3, size: 1, baseType: 0x02, endianness: 'le' },
    ],
  };
}

test('compressed timestamp resolution stays unsigned for large previous timestamps', () => {
  const vectors = [
    [2147483648, 5, 2147483653],
    [2147483648, 31, 2147483679],
    [2147483648, 0, 2147483648],
    [2147483650, 1, 2147483681],
    [2147483650, 2, 2147483650],
    [2147483650, 0, 2147483680],
    [3000000010, 3, 3000000035],
    [3000000010, 10, 3000000010],
    [3000000010, 31, 3000000031],
    [4294967295, 31, 4294967295],
    [4294967264, 31, 4294967295],
  ];
  for (const [prev, timeOffset, expected] of vectors) {
    const bytes = Uint8Array.of(0xe0 | timeOffset, 60);
    const ctx = { timeFromEpoch: prev, warnings: [] };
    const result = parseDataMessage(bytes, 0, compressedDefinition(), ctx);
    assert.equal(result.fields[0].value, expected);
    assert.ok(Number.isFinite(result.fields[0].value));
    assert.ok(result.fields[0].value >= 0);
    assert.equal(result.fields[1].value, 60);
    assert.deepEqual(ctx.warnings, []);
  }
});

test('compressed timestamp with NaN prior yields null and exactly one warning', () => {
  const bytes = Uint8Array.of(0xe0 | 5, 60);
  const ctx = { timeFromEpoch: NaN, warnings: [] };
  const result = parseDataMessage(bytes, 0, compressedDefinition(), ctx);
  assert.equal(result.fields[0].value, null);
  assert.equal(ctx.warnings.length, 1);
  assert.match(ctx.warnings[0], /no prior|compressed timestamp/i);
});

test('full-file compressed chain resolves record timestamp from prior data message', () => {
  const body = concatBytes(
    definitionBytes(0, 129, [{ number: 0, size: 4, baseType: 0x06 }]),
    dataBytes(0, uint32LEBytes(2147483648)),
    definitionBytes(1, 20, [
      { number: 253, size: 4, baseType: 0x06 },
      { number: 3, size: 1, baseType: 0x02 },
    ]),
    compressedBytes(5, 1, Uint8Array.of(60)),
  );
  const fit = parse(buildFile(body));
  const record = dataMessages(fit).find((message) => message.definition.messageType === 20);
  assert.ok(record);
  const timestamp = fieldByNumber(record, 253);
  const heartRate = fieldByNumber(record, 3);
  assert.ok(timestamp);
  assert.ok(heartRate);
  assert.equal(timestamp.value, 2147483653);
  assert.equal(timestamp.rawValue, 5);
  assert.equal(heartRate.value, 60);
});

test('bit-packed expansion handles 32-bit maximum and 33-bit values exactly', () => {
  const max32 = expandBitPackedComponents(4294967295, {
    components: [{ fieldNumber: 1, bits: 32 }],
  });
  assert.equal(max32[0].fieldNumber, 1);
  assert.equal(max32[0].bits, 32);
  assert.equal(max32[0].rawValue, 4294967295);
  assert.equal(max32[0].value, 4294967295);

  const bits33 = expandBitPackedComponents(8589934591, {
    components: [{ fieldNumber: 1, bits: 33 }],
  });
  assert.equal(bits33[0].rawValue, 8589934591);
  assert.equal(bits33[0].value, 8589934591);
});

test('bit-packed expansion is LSB-first for two 32-bit components', () => {
  const result = expandBitPackedComponents(0x0001234500000001, {
    components: [
      { fieldNumber: 1, bits: 32 },
      { fieldNumber: 2, bits: 32 },
    ],
  });
  assert.deepEqual(result.map((component) => component.rawValue), [1, 74565]);
  assert.deepEqual(result.map((component) => component.value), [1, 74565]);
});

test('bit-packed expansion handles 53-bit and 64-bit safe-integer parents', () => {
  const bits53 = expandBitPackedComponents(9007199254740991, {
    components: [{ fieldNumber: 1, bits: 53 }],
  });
  assert.equal(bits53[0].rawValue, 9007199254740991);
  assert.equal(bits53[0].value, 9007199254740991);

  const bits64 = expandBitPackedComponents(9007199254740991, {
    components: [{ fieldNumber: 1, bits: 64 }],
  });
  assert.equal(bits64[0].rawValue, 9007199254740991);
  assert.equal(bits64[0].value, 9007199254740991);
});

test('bit-packed expansion throws RangeError for unsafe, overflowing, and NaN parents', () => {
  assert.throws(
    () => expandBitPackedComponents(9007199254740992, {
      components: [{ fieldNumber: 1, bits: 64 }],
    }),
    RangeError,
  );
  assert.throws(
    () => expandBitPackedComponents(18446744073709551616, {
      components: [{ fieldNumber: 1, bits: 32 }],
    }),
    RangeError,
  );
  assert.throws(
    () => expandBitPackedComponents(0, {
      components: [
        { fieldNumber: 1, bits: 40 },
        { fieldNumber: 2, bits: 40 },
      ],
    }),
    RangeError,
  );
  assert.throws(
    () => expandBitPackedComponents(NaN, {
      components: [{ fieldNumber: 1, bits: 8 }],
    }),
    RangeError,
  );
});

test('bit-packed expansion applies scale and offset after extraction', () => {
  const scaled = expandBitPackedComponents(300, {
    components: [{ fieldNumber: 5, bits: 16, scale: 100, offset: 0 }],
  });
  assert.equal(scaled[0].rawValue, 300);
  assert.equal(scaled[0].value, 3);

  const offsetValue = expandBitPackedComponents(150, {
    components: [{ fieldNumber: 5, bits: 8, scale: 10, offset: 2 }],
  });
  assert.equal(offsetValue[0].rawValue, 150);
  assert.equal(offsetValue[0].value, 13);

  const defaulted = expandBitPackedComponents(42, {
    components: [{ fieldNumber: 1, bits: 8 }],
  });
  assert.equal(defaulted[0].rawValue, 42);
  assert.equal(defaulted[0].value, 42);
});

test('parseHeader throws RangeError for truncated or inconsistent headers', () => {
  assert.throws(() => parseHeader(new Uint8Array(0)), RangeError);
  assert.throws(() => parseHeader(new Uint8Array(5)), RangeError);
  assert.throws(() => parseHeader(new Uint8Array(11)), RangeError);

  const shortDeclared14 = new Uint8Array(13);
  shortDeclared14[0] = 14;
  assert.throws(() => parseHeader(shortDeclared14), RangeError);

  const declared13 = new Uint8Array(14);
  declared13[0] = 13;
  assert.throws(() => parseHeader(declared13), RangeError);
});

test('parseDefinitionMessage throws RangeError for truncated or non-definition bytes', () => {
  assert.throws(
    () => parseDefinitionMessage(Uint8Array.of(0x40, 0, 0, 20, 0), 0),
    RangeError,
  );
  assert.throws(
    () => parseDefinitionMessage(Uint8Array.of(0x40, 0, 0, 20, 0, 2, 253, 4), 0),
    RangeError,
  );
  assert.throws(
    () => parseDefinitionMessage(Uint8Array.of(0x60, 0, 0, 20, 0, 0), 0),
    RangeError,
  );
  assert.throws(
    () => parseDefinitionMessage(Uint8Array.of(0x00, 0, 0, 20, 0, 0), 0),
    RangeError,
  );
});

test('parseDataMessage throws RangeError for truncated normal and developer payloads', () => {
  const definition = parseDefinitionMessage(
    definitionBytes(0, 20, [{ number: 253, size: 4, baseType: 0x06 }]),
    0,
  );
  assert.throws(
    () => parseDataMessage(Uint8Array.of(0x00, 1, 2), 0, definition, { warnings: [] }),
    RangeError,
  );

  const developerDefinition = parseDefinitionMessage(
    definitionBytes(0, 20, [], {
      developerFields: [{ fieldNumber: 0, size: 2, developerDataIndex: 0 }],
    }),
    0,
  );
  assert.throws(
    () => parseDataMessage(Uint8Array.of(0x00, 0xaa), 0, developerDefinition, { warnings: [] }),
    RangeError,
  );
});

test('readCompressedTimestamp throws RangeError for bad offsets and non-compressed headers', () => {
  assert.throws(() => readCompressedTimestamp(Uint8Array.of(0x80), 1), RangeError);
  assert.throws(() => readCompressedTimestamp(Uint8Array.of(0x80), -1), RangeError);
  assert.throws(() => readCompressedTimestamp(Uint8Array.of(0x03), 0), RangeError);
});

test('whole-file parse reports incomplete for truncated header declarations', () => {
  const tiny = parse(Uint8Array.of(14));
  assert.equal(tiny.header, null);
  assert.equal(tiny.incomplete, true);
  assert.ok(tiny.warnings.length >= 1);
  assert.deepEqual(tiny.messages, []);

  const declared14 = new Uint8Array(13);
  declared14[0] = 14;
  const small = parse(declared14);
  assert.equal(small.header, null);
  assert.equal(small.incomplete, true);
  assert.ok(small.warnings.length >= 1);
  assert.deepEqual(small.messages, []);
});

test('whole-file parse reports incomplete without throwing when truncated mid-data-message', () => {
  const body = concatBytes(
    definitionBytes(0, 20, [{ number: 3, size: 1, baseType: 0x02 }]),
    dataBytes(0, Uint8Array.of(60)),
  );
  const full = buildFile(body);
  const truncated = full.slice(0, full.length - 3);
  let result;
  assert.doesNotThrow(() => {
    result = parse(truncated);
  });
  assert.equal(result.incomplete, true);
  assert.ok(result.warnings.length >= 1);
});

test('checkIntegrity warns without throwing for malformed inputs', () => {
  let result;
  assert.doesNotThrow(() => {
    result = checkIntegrity(null);
  });
  assert.ok(Array.isArray(result));
  assert.ok(result.length >= 1);

  assert.doesNotThrow(() => {
    result = checkIntegrity({
      raw: Uint8Array.of(14),
      header: { size: 14, dataCrc: 1, dataSize: 0 },
    });
  });
  assert.ok(Array.isArray(result));
  assert.ok(result.length >= 1);

  assert.doesNotThrow(() => {
    result = checkIntegrity({ raw: new Uint8Array(20), header: { size: 14 } });
  });
  assert.ok(Array.isArray(result));
  assert.ok(result.length >= 1);
});

test('decodeFieldValue returns nulls for non-multiple lengths and decodes aligned controls', () => {
  assert.deepEqual(
    decodeFieldValue(20, { number: 5, size: 3, baseType: 0x06, endianness: 'le' }, Uint8Array.of(1, 2, 3)),
    { rawValue: null, value: null },
  );
  assert.deepEqual(
    decodeFieldValue(20, { number: 5, size: 3, baseType: 0x04, endianness: 'le' }, Uint8Array.of(1, 2, 3)),
    { rawValue: null, value: null },
  );
  assert.deepEqual(
    decodeFieldValue(20, { number: 5, size: 4, baseType: 0x0f, endianness: 'le' }, Uint8Array.of(1, 2, 3, 4)),
    { rawValue: null, value: null },
  );

  const control = decodeFieldValue(
    20,
    { number: 5, size: 4, baseType: 0x06, endianness: 'le' },
    Uint8Array.of(44, 1, 0, 0),
  );
  assert.equal(control.rawValue, 300);
  assert.equal(control.value, 3);
});

test('parseDataMessage preserves raw bytes and alignment for a non-multiple field', () => {
  const definition = {
    localType: 0,
    messageType: 999,
    endianness: 'le',
    fields: [
      { number: 1, size: 3, baseType: 0x06, endianness: 'le' },
      { number: 2, size: 1, baseType: 0x02, endianness: 'le' },
    ],
  };
  const warnings = [];
  const result = parseDataMessage(Uint8Array.of(0x00, 1, 2, 3, 77), 0, definition, { warnings });
  assert.equal(result.fields[0].value, null);
  assert.deepEqual(result.fields[0].rawBytes, Uint8Array.of(1, 2, 3));
  assert.equal(result.fields[1].value, 77);
  assert.ok(warnings.some((warning) => String(warning).includes('1') && /multiple/i.test(warning)));
});

test('full-file parse keeps subsequent messages after a non-multiple field', () => {
  const body = concatBytes(
    definitionBytes(0, 999, [
      { number: 1, size: 3, baseType: 0x06 },
      { number: 2, size: 1, baseType: 0x02 },
    ]),
    definitionBytes(1, 999, [{ number: 2, size: 1, baseType: 0x02 }]),
    dataBytes(0, Uint8Array.of(9, 8, 7, 42)),
    dataBytes(1, Uint8Array.of(99)),
  );
  const fit = parse(buildFile(body));
  assert.ok(fit.warnings.some((warning) => /multiple/i.test(warning)));
  const messages = dataMessages(fit);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].fields[0].value, null);
  assert.deepEqual(messages[0].fields[0].rawBytes, Uint8Array.of(9, 8, 7));
  assert.equal(messages[0].fields[1].value, 42);
  assert.equal(messages[1].fields[0].value, 99);
});

test('buildInspectorData preserves packed and regular null display forms', () => {
  const packed = {
    kind: 'data',
    definition: { localType: 0, messageType: 20, endianness: 'le', fields: [] },
    fields: [
      {
        def: { number: 8 },
        rawBytes: Uint8Array.of(0xff, 0xff, 0xff),
        rawValue: null,
        value: null,
      },
    ],
  };
  const packedRows = rowsOf(buildInspectorData(packed));
  assert.ok(packedRows.length >= 1);
  assert.equal(packedRows[0].value, 'not set');

  const regular = {
    kind: 'data',
    definition: { localType: 0, messageType: 20, endianness: 'le', fields: [] },
    fields: [
      {
        def: { number: 3 },
        rawBytes: Uint8Array.of(0xff),
        rawValue: null,
        value: null,
      },
    ],
  };
  const regularRows = rowsOf(buildInspectorData(regular));
  assert.ok(regularRows.length >= 1);
  assert.equal(regularRows[0].value, '—');
  assert.equal(rowRaw(regularRows[0]), 'FF');
});

test('decodeFieldValue does not apply scale or offset to invalid sentinels', () => {
  const sentinel = decodeFieldValue(
    20,
    { number: 5, size: 4, baseType: 0x06, endianness: 'le' },
    Uint8Array.of(0xff, 0xff, 0xff, 0xff),
  );
  assert.equal(sentinel.value, null);
  assert.equal(sentinel.rawValue, 4294967295);

  const zeroSentinel = decodeFieldValue(
    20,
    { number: 3, size: 1, baseType: 0x0a, endianness: 'le' },
    Uint8Array.of(0),
  );
  assert.equal(zeroSentinel.value, null);
});

test('non-multiple field displayed via buildInspectorData preserves raw hex', () => {
  const definition = {
    localType: 0,
    messageType: 20,
    endianness: 'le',
    fields: [
      { number: 1, size: 3, baseType: 0x06, endianness: 'le' },
      { number: 2, size: 1, baseType: 0x02, endianness: 'le' },
    ],
  };
  const parsed = parseDataMessage(Uint8Array.of(0x00, 1, 2, 3, 77), 0, definition, { warnings: [] });
  const rows = rowsOf(buildInspectorData(parsed));
  assert.ok(rows.length >= 1);
  assert.equal(rows[0].value, '—');
  const raw = rowRaw(rows[0]).toUpperCase();
  assert.ok(raw.includes('01'));
  assert.ok(raw.includes('02'));
  assert.ok(raw.includes('03'));
});

let failures = 0;
for (const { name, fn } of tests) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL - ${name}`);
    console.error(error);
  }
}
if (failures > 0) process.exit(1);