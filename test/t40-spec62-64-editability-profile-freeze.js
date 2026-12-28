import assert from 'node:assert/strict';
import {
  parse,
  parseDefinitionMessage,
  parseDataMessage,
  decodeMessageHeaderByte,
  isCompressedTimestampByte,
  isDefinitionMessageByte,
  readCompressedTimestamp,
} from '../app/js/parser.js';
import {
  fieldEditability,
  buildEditableRows,
  trySetField,
} from '../app/js/ui.js';
import { setField } from '../app/js/editor.js';
import {
  getMessageName,
  getBaseTypeName,
  getFieldInfo,
  __messageNames,
  __baseTypeNames,
  __fieldInfo,
} from '../app/js/profile.js';
import { crc16 } from '../app/js/crc16.js';
import { messageTime } from '../app/js/times.js';

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (err) {
    console.error(`not ok - ${name}`);
    throw err;
  }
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

function u16LE(value) {
  return Uint8Array.from([value & 0xff, (value >> 8) & 0xff]);
}

function u32LE(value) {
  return Uint8Array.from([
    value & 0xff,
    (value >> 8) & 0xff,
    (value >> 16) & 0xff,
    (value >> 24) & 0xff,
  ]);
}

function buildDefinitionMessage(localType, messageType, fields, devFields = [], arch = 0) {
  const bytes = [];
  bytes.push(0x40 | localType | (devFields.length? 0x20 : 0));
  bytes.push(0);
  bytes.push(arch);
  if (arch === 0) {
    bytes.push(messageType & 0xff, (messageType >> 8) & 0xff);
  } else {
    bytes.push((messageType >> 8) & 0xff, messageType & 0xff);
  }
  bytes.push(fields.length);
  for (const [number, size, baseType] of fields) {
    bytes.push(number, size, baseType);
  }
  if (devFields.length) {
    bytes.push(devFields.length);
    for (const [number, size, index] of devFields) {
      bytes.push(number, size, index);
    }
  }
  return Uint8Array.from(bytes);
}

function plainData(localType, payload) {
  return Uint8Array.from([localType,...payload]);
}

function compressedData(localType, offset, payload) {
  return Uint8Array.from([0x80 | ((localType & 3) << 5) | (offset & 0x1f),...payload]);
}

function buildFitFile(bodyChunks) {
  const body = concatBytes(...bodyChunks);
  const header = new Uint8Array(12);
  header[0] = 12;
  header[1] = 0x20;
  header[2] = 0x82;
  header[3] = 0x08;
  header.set(u32LE(body.length), 4);
  header[8] = 0x2e;
  header[9] = 0x46;
  header[10] = 0x49;
  header[11] = 0x54;
  const combined = concatBytes(header, body);
  const crc = crc16(combined, 0, combined.length);
  return concatBytes(combined, u16LE(crc));
}

function fieldOf(msg, num) {
  return msg.fields.find((f) => f && f.def && f.def.number === num &&!f.isDeveloper);
}

function findData(parsed, type) {
  return parsed.messages.find(
    (m) => m && m.kind === 'data' && m.definition && m.definition.messageType === type,
  );
}

function dataMessages(parsed, type) {
  return parsed.messages.filter(
    (m) => m && m.kind === 'data' && m.definition && m.definition.messageType === type,
  );
}

function buildMultiElementFile() {
  const definition = buildDefinitionMessage(0, 0x0200, [
    [5, 4, 0x04],
    [3, 1, 0x02],
  ]);
  const data = plainData(0, [0x01, 0x00, 0x02, 0x00, 69]);
  return buildFitFile([definition, data]);
}

function buildCompressedChainFile(offset, compressedPayload) {
  const plainDefinition = buildDefinitionMessage(0, 20, [
    [253, 4, 0x86],
    [3, 1, 0x02],
  ]);
  const plain = plainData(0, [...u32LE(1000), 70]);
  // As in Garmin's example: under a compressed header, the layout has no field 253.
  const definition = buildDefinitionMessage(1, 20, [[3, 1, 0x02]]);
  const compressed = compressedData(1, offset, compressedPayload);
  return buildFitFile([plainDefinition, plain, definition, compressed]);
}

check('message header decode: plain and compressed', () => {
  assert.deepEqual(decodeMessageHeaderByte(0x21), {
    compressedTimestamp: false,
    architecture: 1,
    localType: 1,
  });
  assert.deepEqual(decodeMessageHeaderByte(0x00), {
    compressedTimestamp: false,
    architecture: 0,
    localType: 0,
  });

  const compressed5 = decodeMessageHeaderByte(0xa5);
  assert.deepEqual(compressed5, { compressedTimestamp: true, localType: 1, timeOffset: 5 });
  assert.equal('architecture' in compressed5, false);

  assert.deepEqual(decodeMessageHeaderByte(0xc5), {
    compressedTimestamp: true,
    localType: 2,
    timeOffset: 5,
  });
  assert.deepEqual(decodeMessageHeaderByte(0xff), {
    compressedTimestamp: true,
    localType: 3,
    timeOffset: 31,
  });
});

check('message header predicates', () => {
  assert.equal(isCompressedTimestampByte(0x80), true);
  assert.equal(isCompressedTimestampByte(0xc0), true);
  assert.equal(isCompressedTimestampByte(0xa5), true);
  assert.equal(isCompressedTimestampByte(0x40), false);
  assert.equal(isCompressedTimestampByte(0x00), false);

  assert.equal(isDefinitionMessageByte(0x40), true);
  assert.equal(isDefinitionMessageByte(0x4f), true);
  assert.equal(isDefinitionMessageByte(0x80), false);
  assert.equal(isDefinitionMessageByte(0xc0), false);
  assert.equal(isDefinitionMessageByte(0x00), false);
});

check('parseDefinitionMessage: BE pin and LE unknown message', () => {
  const beBytes = Uint8Array.from([
    0x60, 0x00, 0x01, 0x00, 0x14, 0x01, 0x03, 0x01, 0x82, 0x01, 0x00, 0x02, 0x01,
  ]);
  const be = parseDefinitionMessage(beBytes, 0);
  assert.equal(be.localType, 0);
  assert.equal(be.reserved, 0);
  assert.equal(be.architecture, 1);
  assert.equal(be.endianness, 'be');
  assert.equal(be.messageType, 20);
  assert.equal(be.numFields, 1);
  assert.equal(be.size, 13);
  assert.deepEqual(be.fields[0], {
    number: 3,
    size: 1,
    baseType: 0x02,
    baseTypeRaw: 0x82,
    scale: 1,
    offset: 0,
    endianness: 'be',
    devId: null,
  });
  assert.deepEqual(be.developerFields, [{ number: 0, size: 2, index: 1 }]);

  const leBytes = buildDefinitionMessage(0, 0x0200, [[99, 1, 0x02]]);
  const le = parseDefinitionMessage(leBytes, 0);
  assert.equal(le.messageType, 0x0200);
  assert.equal(le.endianness, 'le');
  assert.equal(le.size, 9);
  assert.equal(le.fields[0].number, 99);
  assert.equal(le.fields[0].scale, null);
  assert.equal(le.fields[0].offset, null);
});

check('readCompressedTimestamp ignores size and warnings', () => {
  const first = readCompressedTimestamp(Uint8Array.from([0xa5]), 0, 3, []);
  assert.equal(first.seconds, 5);
  assert.equal(first.size, 0);
  assert.equal(first.bits, 5);
  assert.equal(first.rawBytes.length, 0);
  assert.ok(first.rawBytes instanceof Uint8Array);
  assert.equal(first.localType, 1);
  assert.equal(first.timeOffset, 5);

  const second = readCompressedTimestamp(Uint8Array.from([0xa5, 0xff, 0xff]), 0, 3, []);
  assert.deepEqual(second, first);
});

check('parseDataMessage compressed time resolution', () => {
  const definition = parseDefinitionMessage(
    buildDefinitionMessage(1, 20, [[3, 1, 0x02]]),
    0,
  );

  let warnings = [];
  let msg = parseDataMessage(Uint8Array.from([0xa5, 71]), 0, definition, {
    timeFromEpoch: 1000,
    warnings,
  });
  assert.equal(messageTime(msg), 1029);
  assert.equal(fieldOf(msg, 3).value, 71);
  assert.deepEqual(warnings, []);

  warnings = [];
  msg = parseDataMessage(Uint8Array.from([0xa8, 72]), 0, definition, {
    timeFromEpoch: 1000,
    warnings,
  });
  assert.equal(messageTime(msg), 1000);
  assert.equal(fieldOf(msg, 3).value, 72);
  assert.deepEqual(warnings, []);

  warnings = [];
  msg = parseDataMessage(Uint8Array.from([0xa5, 71]), 0, definition, { warnings });
  assert.equal(messageTime(msg), null);
  assert.ok(warnings.some((w) => String(w).includes('no prior')));

  // A layout that lists 253 has it in the payload, like any other field.
  const listedDefinition = parseDefinitionMessage(
    buildDefinitionMessage(1, 20, [[253, 4, 0x06], [3, 1, 0x02]]),
    0,
  );
  warnings = [];
  msg = parseDataMessage(Uint8Array.from([0xa5, ...u32LE(1029), 77]), 0, listedDefinition, {
    timeFromEpoch: 1000,
    warnings,
  });
  assert.equal(fieldOf(msg, 253).value, 1029);
  assert.equal(fieldOf(msg, 3).value, 77);
  assert.deepEqual(warnings, []);
});

check('full-parse compressed chain and first-compressed no prior', () => {
  const parsed5 = parse(buildCompressedChainFile(5, [71]));
  const msgs5 = dataMessages(parsed5, 20);
  assert.equal(msgs5.length, 2);
  assert.equal(messageTime(msgs5[0]), 1000);
  assert.equal(fieldOf(msgs5[0], 3).value, 70);
  assert.equal(messageTime(msgs5[1]), 1029);
  assert.equal(fieldOf(msgs5[1], 3).value, 71);

  const parsed8 = parse(buildCompressedChainFile(8, [72]));
  const msgs8 = dataMessages(parsed8, 20);
  assert.equal(msgs8.length, 2);
  assert.equal(messageTime(msgs8[1]), 1000);
  assert.equal(fieldOf(msgs8[1], 3).value, 72);

  const firstOnly = buildFitFile([
    buildDefinitionMessage(1, 20, [[3, 1, 0x02]]),
    compressedData(1, 5, [71]),
  ]);
  const parsedFirst = parse(firstOnly);
  const firstMsg = findData(parsedFirst, 20);
  assert.equal(messageTime(firstMsg), null);
  assert.equal(fieldOf(firstMsg, 3).value, 71);
  assert.ok(parsedFirst.warnings.some((w) => String(w).includes('no prior')));
});

check('fieldEditability precedence checks', () => {
  assert.deepEqual(fieldEditability({}, {}), {
    editable: false,
    reason: 'field has no definition',
    kind: 'none',
  });

  const developer = fieldEditability({}, {
    def: { number: 1, size: 1, baseType: 0x02, endianness: 'le' },
    isDeveloper: true,
  });
  assert.equal(developer.editable, false);
  assert.equal(developer.reason, 'developer data is read-only (raw only)');

  const sizeZero = fieldEditability({}, {
    def: { number: 1, size: 0, baseType: 0x02, endianness: 'le' },
  });
  assert.equal(sizeZero.editable, false);
  assert.equal(sizeZero.reason, 'variable-length (size 0) field');

  const fractional = fieldEditability({}, {
    def: { number: 1, size: 1.5, baseType: 0x02, endianness: 'le' },
  });
  assert.equal(fractional.editable, false);
  assert.equal(fractional.reason, 'variable-length (size 0) field');

  const compressedTimestamp = fieldEditability({ compressedTimestamp: true }, {
    def: { number: 253, size: 4, baseType: 0x06, endianness: 'le' },
  });
  assert.equal(compressedTimestamp.editable, false);

  const badEndianness = fieldEditability({}, {
    def: { number: 1, size: 1, baseType: 0x02, endianness: 'xx' },
  });
  assert.equal(badEndianness.editable, false);
  assert.equal(badEndianness.reason, 'no usable endianness');

  for (const baseType of [0x11, 'not-a-number']) {
    const unknown = fieldEditability({}, {
      def: { number: 1, size: 1, baseType, endianness: 'le' },
    });
    assert.equal(unknown.editable, false);
    assert.equal(unknown.reason, 'unknown base type is raw-only');
  }

  const byteField = fieldEditability({}, {
    def: { number: 1, size: 1, baseType: 0x0d, endianness: 'le' },
  });
  assert.equal(byteField.editable, false);
  assert.equal(byteField.reason, 'byte (0x0d) field is raw-only');
});

check('fieldEditability width, multi-element, string, and exact-width numbers', () => {
  const multi = fieldEditability({}, {
    def: { number: 5, size: 4, baseType: 0x04, endianness: 'le' },
  });
  assert.equal(multi.editable, false);
  assert.match(multi.reason, /multi-element/);
  assert.equal(multi.kind, 'none');

  const narrow = fieldEditability({}, {
    def: { number: 5, size: 1, baseType: 0x04, endianness: 'le' },
  });
  assert.equal(narrow.editable, false);
  assert.match(narrow.reason, /multi-element/);

  for (const [baseType, width] of [
    [0x00, 1], [0x01, 1], [0x02, 1], [0x0a, 1],
    [0x03, 2], [0x04, 2], [0x0b, 2],
    [0x05, 4], [0x06, 4], [0x08, 4], [0x0c, 4],
    [0x09, 8], [0x0e, 8], [0x0f, 8], [0x10, 8],
  ]) {
    assert.deepEqual(
      fieldEditability({}, {
        def: { number: 1, size: width, baseType, endianness: 'le' },
      }),
      { editable: true, reason: null, kind: 'number' },
    );
  }

  for (const size of [1, 3]) {
    assert.deepEqual(
      fieldEditability({}, {
        def: { number: 1, size, baseType: 0x07, endianness: 'le' },
      }),
      { editable: true, reason: null, kind:'string' },
    );
  }
});

check('parsed multi-element file and buildEditableRows', () => {
  const parsed = parse(buildMultiElementFile());
  const msg = findData(parsed, 0x0200);
  assert.deepEqual(fieldOf(msg, 5).value, [1, 2]);
  assert.equal(fieldOf(msg, 3).value, 69);

  const rows = buildEditableRows(msg, parsed);
  assert.equal(rows[0].fieldNumber, 5);
  assert.equal(rows[1].fieldNumber, 3);
  const row5 = rows.find((row) => row.fieldNumber === 5);
  const row3 = rows.find((row) => row.fieldNumber === 3);
  assert.equal(row5.editable, false);
  assert.match(row5.reason, /multi-element/);
  assert.equal(row5.inputKind, null);
  assert.equal(row5.inputValue, null);
  assert.equal(row3.editable, true);
  assert.equal(row3.inputKind, 'number');
  assert.equal(row3.inputValue, '69');
});

check('trySetField and setField refuse multi-element without mutation', () => {
  const parsed = parse(buildMultiElementFile());
  const msg = findData(parsed, 0x0200);
  const msgIndex = parsed.messages.indexOf(msg);
  const field5 = fieldOf(msg, 5);
  const beforeValue = field5.value;
  const beforeRawValue = field5.rawValue;

  const result = trySetField(parsed, msgIndex, 5, 'number', '999');
  assert.equal(result.ok, false);
  assert.match(result.error, /multi-element/);

  let thrown = null;
  try {
    setField(parsed, msgIndex, 5, 999);
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof RangeError);
  assert.match(thrown.message, /multi-element/);

  assert.equal(msg.dirty, false);
  assert.deepEqual(fieldOf(msg, 5).value, beforeValue);
  assert.equal(fieldOf(msg, 5).rawValue, beforeRawValue);
  assert.equal(fieldOf(msg, 3).value, 69);
});

check('profile static pins', () => {
  assert.equal(getMessageName(20),'record');
  assert.equal(getBaseTypeName(0x10), 'uint64z');
  assert.deepEqual(getFieldInfo(20, 3), {
    name: 'heartRate',
    unit: 'bpm',
    scale: 1,
    offset: 0,
    baseType: 0x02,
  });
  assert.deepEqual(getFieldInfo(20, 5), {
    name: 'distance',
    unit:'m',
    scale: 100,
    offset: 0,
    baseType: 0x06,
    isAccumulated: true,
  });
  assert.deepEqual(getFieldInfo(20, 8), {
    name: 'compressedSpeedDistance',
    unit:'m/s',
    baseType: 0x0d,
    components: [6, 5],
    bits: [12, 12],
    scale: [100, 16],
    offset: [0, 0],
  });
  assert.deepEqual(getFieldInfo(20, 28), {
    name: 'compressedAccumulatedPower',
    unit: 'watts',
    baseType: 0x04,
    components: [29],
    bits: [16],
    scale: [1],
    offset: [0],
  });
  assert.equal(getFieldInfo(9999, 1), null);
  assert.equal(getFieldInfo(20, 9999), null);
});

check('profile tables are deeply frozen', () => {
  assert.equal(Object.isFrozen(__messageNames), true);
  assert.equal(Object.isFrozen(__baseTypeNames), true);
  assert.equal(Object.isFrozen(__fieldInfo), true);
  assert.equal(Object.isFrozen(__fieldInfo[20]), true);
  assert.equal(Object.isFrozen(__fieldInfo[20][3]), true);
  assert.equal(Object.isFrozen(__fieldInfo[20][8]), true);
  assert.equal(Object.isFrozen(__fieldInfo[20][8].components), true);
  assert.equal(Object.isFrozen(__fieldInfo[20][8].bits), true);
  assert.equal(Object.isFrozen(__fieldInfo[20][8].scale), true);
  assert.equal(Object.isFrozen(__fieldInfo[20][8].offset), true);

  try { __fieldInfo[20][3].name ='mutated'; } catch {}
  try { __fieldInfo[20][8].components[0] = 999; } catch {}
  try { __fieldInfo[20].extra ='mutated'; } catch {}
  try { __messageNames[20] ='mutated'; } catch {}

  assert.equal(getFieldInfo(20, 3).name, 'heartRate');
  assert.deepEqual(getFieldInfo(20, 8).components, [6, 5]);
  assert.equal(getMessageName(20),'record');
  assert.equal(Object.isFrozen(__fieldInfo[20][3]), true);
  assert.equal(Object.isFrozen(__fieldInfo[20][8].components), true);
});

console.log(`${passed} tests passed`);