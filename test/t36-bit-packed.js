import assert from "node:assert/strict";
import { parse } from "../app/js/parser.js";
import { encode } from "../app/js/encoder.js";
import { crc16 } from "../app/js/crc16.js";
import { getFieldInfo } from "../app/js/profile.js";
import { buildInspectorData, buildEditableRows } from "../app/js/ui.js";

let checks = 0;
function ok(cond, msg) {
  checks++;
  assert.ok(cond, msg);
}
function eq(actual, expected, msg) {
  checks++;
  assert.equal(actual, expected, msg);
}
function deepEq(actual, expected, msg) {
  checks++;
  assert.deepEqual(actual, expected, msg);
}

const FIELD_DEFS = [
  { num: 253, size: 4, base: 0x06 },
  { num: 8, size: 3, base: 0x0d },
  { num: 28, size: 2, base: 0x04 },
  { num: 5, size: 4, base: 0x06 },
  { num: 29, size: 4, base: 0x06 },
  { num: 7, size: 2, base: 0x04 },
  { num: 6, size: 2, base: 0x04 },
];

function pack8(speedRaw, distanceRaw) {
  return (speedRaw & 0xfff) | ((distanceRaw & 0xfff) << 12);
}

function concatUint8Arrays(chunks) {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function encodeInt(value, size) {
  if (value === null) return new Uint8Array(size).fill(0xff);
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    bytes[i] = Math.floor(value / 256 ** i) % 256;
  }
  return bytes;
}

function recordPayload(spec, index) {
  const valuesByNum = {
    253: spec.ts?? 1000 + index,
    8: spec.packed?? null,
    28: spec.cap?? null,
    5: spec.dist?? null,
    29: spec.capExplicit?? null,
    7: spec.power?? 250,
    6: spec.speedExplicit?? null,
  };
  return concatUint8Arrays(FIELD_DEFS.map((def) => encodeInt(valuesByNum[def.num], def.size)));
}

function buildFit(recordSpecs) {
  const definitionChunks = [
    new Uint8Array([0x40, 0x00, 0x00, 20 & 0xff, (20 >> 8) & 0xff, FIELD_DEFS.length]),
  ];
  for (const def of FIELD_DEFS) {
    definitionChunks.push(new Uint8Array([def.num, def.size, def.base]));
  }
  const definition = concatUint8Arrays(definitionChunks);
  const body = concatUint8Arrays([
    definition,
   ...recordSpecs.map((spec, i) => concatUint8Arrays([new Uint8Array([0x00]), recordPayload(spec, i)])),
  ]);

  const header = new Uint8Array(14);
  header[0] = 14;
  header[1] = 32;
  header[2] = 2322 & 0xff;
  header[3] = (2322 >> 8) & 0xff;
  for (let i = 0; i < 4; i++) header[4 + i] = Math.floor(body.length / 256 ** i) % 256;
  header.set([46, 70, 73, 84], 8);
  const headerCrc = crc16(header, 0, 12);
  header[12] = headerCrc & 0xff;
  header[13] = (headerCrc >> 8) & 0xff;

  const headerPlusBody = concatUint8Arrays([header, body]);
  const fileCrc = crc16(headerPlusBody, 0, headerPlusBody.length);
  return concatUint8Arrays([headerPlusBody, new Uint8Array([fileCrc & 0xff, (fileCrc >> 8) & 0xff])]);
}

function parseRecords(recordSpecs) {
  const bytes = buildFit(recordSpecs);
  const fit = parse(bytes);
  const data = fit.messages.filter((m) => m.kind === "data");
  return { bytes, fit, data };
}

function firstRow(rows, name) {
  return rows.find((r) => r.name === name);
}

function assertRow(rows, name, value, unit) {
  const row = firstRow(rows, name);
  ok(row, `row "${name}" exists`);
  if (value!== undefined) eq(row.value, value, `row "${name}" value`);
  if (unit!== undefined) eq(row.unit, unit, `row "${name}" unit`);
  return row;
}

function assertRoundTrip(bytes) {
  const encoded = encode(parse(bytes));
  deepEq(Buffer.from(encoded), Buffer.from(bytes), "encode(parse(fixture)) is byte-identical");
}

// Profile metadata.
deepEq(getFieldInfo(20, 8), {
  name: "compressedSpeedDistance",
  unit: "m/s",
  baseType: 0x0d,
  components: [6, 5],
  bits: [12, 12],
  scale: [100, 16],
  offset: [0, 0],
}, "getFieldInfo(20, 8)");
deepEq(getFieldInfo(20, 28), {
  name: "compressedAccumulatedPower",
  unit: "watts",
  baseType: 0x04,
  components: [29],
  bits: [16],
  scale: [1],
  offset: [0],
}, "getFieldInfo(20, 28)");
eq(getFieldInfo(20, 5).isAccumulated, true, "20.5 isAccumulated");
eq(getFieldInfo(20, 29).isAccumulated, true, "20.29 isAccumulated");
ok(!getFieldInfo(20, 6).isAccumulated, "20.6 is not accumulated");

// Acceptance: packed speed/distance and compressed accumulated power.
{
  const { bytes, fit, data } = parseRecords([
    { packed: pack8(2500, 32), cap: 1000, power: 250 },
    { packed: pack8(2500, 40), cap: 1200, power: 250 },
  ]);
  eq(data.length, 2, "acceptance record count");
  const rows1 = buildInspectorData(data[0], fit);
  const speed = assertRow(rows1, "speed", "25", "m/s");
  const distance = assertRow(rows1, "distance", "2", "m");
  assertRow(rows1, "accumulatedPower", "1000", "watts");
  const power = assertRow(rows1, "power", "250", "watts");
  eq(speed.raw, "C4 09 02", "packed speed raw hex");
  eq(distance.raw, "C4 09 02", "packed distance raw hex");
  eq(power.raw, "FA 00", "power raw hex");
  ok(!rows1.some((r) => r.name === "compressedSpeedDistance"), "no compressedSpeedDistance row after expansion");
  ok(!rows1.some((r) => r.name === "compressedAccumulatedPower"), "no compressedAccumulatedPower row after expansion");
  ok(!rows1.some((r) => r.name === "enhancedSpeed"), "no enhancedSpeed recursion");
  const rows2 = buildInspectorData(data[1], fit);
  assertRow(rows2, "distance", "2.5", "m");
  assertRow(rows2, "accumulatedPower", "1200", "watts");
  assertRow(rows2, "speed", "25", "m/s");
  assertRoundTrip(bytes);
}

// Distance wraparound at 12 bits.
{
  const { fit, data } = parseRecords([
    { packed: pack8(2500, 4090), cap: 0 },
    { packed: pack8(2500, 10), cap: 0 },
  ]);
  assertRow(buildInspectorData(data[0], fit), "distance", "255.625", "m");
  assertRow(buildInspectorData(data[1], fit), "distance", "256.625", "m");
}

// Power wraparound at 16 bits.
{
  const { fit, data } = parseRecords([
    { packed: pack8(2500, 32), cap: 65000 },
    { packed: pack8(2500, 40), cap: 1000 },
  ]);
  assertRow(buildInspectorData(data[0], fit), "accumulatedPower", "65000", "watts");
  assertRow(buildInspectorData(data[1], fit), "accumulatedPower", "66536", "watts");
}

// Null field 28, then a valid packed power.
{
  const { fit, data } = parseRecords([
    { packed: pack8(2500, 32), cap: null },
    { packed: pack8(2500, 40), cap: 1000 },
  ]);
  const rows1 = buildInspectorData(data[0], fit);
  assertRow(rows1, "compressedAccumulatedPower", "not set", "watts");
  eq(firstRow(rows1, "accumulatedPower").value, "—", "null field 28 does not expand (explicit field 29 is null)");
  assertRow(buildInspectorData(data[1], fit), "accumulatedPower", "1000", "watts");
}

// Null field 8, then a valid packed speed/distance.
{
  const { fit, data } = parseRecords([
    { packed: null, cap: 1000 },
    { packed: pack8(2500, 32), cap: 1000 },
  ]);
  const rows1 = buildInspectorData(data[0], fit);
  assertRow(rows1, "compressedSpeedDistance", "not set", "m/s");
  eq(firstRow(rows1, "speed").value, "—", "null field 8 does not expand (explicit field 6 is null)");
  eq(firstRow(rows1, "distance").value, "—", "null field 8 does not expand (explicit field 5 is null)");
  const rows2 = buildInspectorData(data[1], fit);
  assertRow(rows2, "speed", "25", "m/s");
  assertRow(rows2, "distance", "2", "m");
}

// Explicit non-packed field 5 resets the packed distance baseline.
{
  const { fit, data } = parseRecords([
    { packed: pack8(2500, 32), cap: 0 },
    { packed: null, dist: 2600, cap: 0 },
    { packed: pack8(2500, 40), cap: 0 },
  ]);
  assertRow(buildInspectorData(data[0], fit), "distance", "2", "m");
  assertRow(buildInspectorData(data[1], fit), "distance", "26", "m");
  assertRow(buildInspectorData(data[2], fit), "distance", "2.5", "m");

  const second = parseRecords([
    { packed: null, dist: 9999, cap: 0 },
    { packed: pack8(2500, 48), cap: 0 },
  ]);
  assertRow(buildInspectorData(second.data[1], second.fit), "distance", "3", "m");
}

// Explicit non-packed field 29 resets the compressed power baseline.
{
  const { fit, data } = parseRecords([
    { packed: pack8(2500, 32), cap: 1000 },
    { packed: null, cap: null, capExplicit: 5000 },
    { packed: pack8(2500, 40), cap: 900 },
  ]);
  assertRow(buildInspectorData(data[0], fit), "accumulatedPower", "1000", "watts");
  assertRow(buildInspectorData(data[1], fit), "accumulatedPower", "5000", "watts");
  assertRow(buildInspectorData(data[2], fit), "accumulatedPower", "900", "watts");
}

// Without fitFile, each call starts a fresh baseline.
{
  const { data } = parseRecords([
    { packed: pack8(2500, 32), cap: 0 },
    { packed: pack8(2500, 10), cap: 0 },
  ]);
  assertRow(buildInspectorData(data[1]), "distance", "0.625", "m");
}

// Non-packed record: explicit fields only; packed fields stay as 'not set'.
{
  const { bytes, fit, data } = parseRecords([
    { packed: null, cap: null, dist: 2500, capExplicit: 1000, power: 250 },
  ]);
  const rows = buildInspectorData(data[0], fit);
  assertRow(rows, "distance", "25", "m");
  assertRow(rows, "accumulatedPower", "1000", "watts");
  assertRow(rows, "power", "250", "watts");
  assertRow(rows, "compressedSpeedDistance", "not set", "m/s");
  assertRow(rows, "compressedAccumulatedPower", "not set", "watts");
  assertRoundTrip(bytes);
}

function assertNonEditableByField(rows, fieldNumber) {
  const row = rows.find((r) => r.fieldNumber === fieldNumber);
  ok(row, `editable row for field ${fieldNumber} exists`);
  eq(row.editable, false, `field ${fieldNumber} is non-editable`);
  eq(row.inputKind, null, `field ${fieldNumber} inputKind is null`);
  eq(row.inputValue, null, `field ${fieldNumber} inputValue is null`);
  ok(typeof row.reason === "string" && row.reason.length > 0, `field ${fieldNumber} has a non-empty reason`);
  return row;
}

function assertEditableByField(rows, fieldNumber, inputValue) {
  const row = rows.find((r) => r.fieldNumber === fieldNumber);
  ok(row, `editable row for field ${fieldNumber} exists`);
  eq(row.editable, true, `field ${fieldNumber} is editable`);
  eq(row.inputValue, inputValue, `field ${fieldNumber} inputValue`);
  return row;
}

// buildEditableRows: expanded rows are non-editable; normal fields stay editable.
{
  const { fit, data } = parseRecords([
    { packed: pack8(2500, 32), cap: 1000, power: 250 },
    { packed: pack8(2500, 40), cap: 1200, power: 250 },
  ]);
  const erows = buildEditableRows(data[0], fit);
  assertNonEditableByField(erows, 6);
  assertNonEditableByField(erows, 5);
  assertNonEditableByField(erows, 29);
  assertEditableByField(erows, 7, "250");

  const nullFit = parseRecords([{ packed: null, cap: null, power: 250 }]);
  const nullRows = buildEditableRows(nullFit.data[0], nullFit.fit);
  assertNonEditableByField(nullRows, 8);
  assertNonEditableByField(nullRows, 28);
  assertEditableByField(nullRows, 7, "250");
}

// Zeros are valid values, distinct from invalid 0xFF bytes.
{
  const { bytes, fit, data } = parseRecords([{ packed: pack8(0, 0), cap: 0, power: 250 }]);
  const rows = buildInspectorData(data[0], fit);
  assertRow(rows, "speed", "0", "m/s");
  assertRow(rows, "distance", "0", "m");
  assertRow(rows, "accumulatedPower", "0", "watts");
  assertRoundTrip(bytes);
}

// Determinism and no mutation.
{
  const { bytes, fit, data } = parseRecords([
    { packed: pack8(2500, 32), cap: 1000, power: 250 },
    { packed: pack8(2500, 40), cap: 1200, power: 250 },
  ]);
  const snapshotBefore = JSON.stringify(fit);
  const rowsA = buildInspectorData(data[0], fit);
  const rowsB = buildInspectorData(data[0], fit);
  deepEq(rowsA, rowsB, "repeated buildInspectorData calls are identical");
  eq(JSON.stringify(fit), snapshotBefore, "buildInspectorData does not mutate fitFile");
  const fit2 = parse(bytes);
  eq(JSON.stringify(fit2), JSON.stringify(fit), "re-parse is identical");
  deepEq(buildInspectorData(fit2.messages.filter((m) => m.kind === "data")[0], fit2), rowsA, "rows from re-parse are identical");
}

console.log(`t36-bit-packed: ok (${checks} checks)`);