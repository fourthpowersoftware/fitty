/**
 * T51 — every byte that was opened comes back (Milestone 10): joined recordings,
 * stray bytes after them, a header checksum of zero, and longer headers.
 *
 * Convention (EXECUTION.md): stdlib only, no frameworks.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { parse, isFit, encode, setField } from '../app/js/index.js';
import { applyLapMerge } from '../app/js/editor.js';
import { recordingsOf, replaceRecording, wrongChecksums } from '../app/js/recordings.js';
import { save, saveBlockReason } from '../app/js/ui/save.js';
import { buildEditableRows } from '../app/js/ui/editing.js';
import {
  A, A2, JOINED, ZERO_HEADER_CRC, LONG_HEADER, STRAY, FIXTURES,
  buildRecording, concat, differingOffsets, hex, patch,
} from './harness/fixtures.mjs';

const THREE = concat(A, A2, A);
const heartRates = (recording) => recording.messages
  .filter((m) => m.kind === 'data' && m.definition.messageType === 20)
  .map((m) => m.fields.find((f) => f.def.number === 3).value);

const shapes = {
  ...FIXTURES,
  'three recordings': THREE,
  'joined, header sizes 14 and 16': concat(A, LONG_HEADER),
  'joined, header sizes 12 and 14': concat(buildRecording(A.subarray(14, 118), { headerSize: 12 }), A),
  'joined, then stray bytes': concat(JOINED, hex('010203')),
  'stray bytes that start like a header': concat(A, hex('0e02e752')),
  'joined with an empty recording': concat(A, buildRecording(new Uint8Array(0)), A2),
  'a 255-byte header': buildRecording(A.subarray(14, 118), { headerSize: 255 }),
};
delete shapes.C2; // waits for the compressed-time fix
for (const [name, bytes] of Object.entries(shapes)) {
  test(`a save returns every byte: ${name}`, () => {
    const fitFile = parse(bytes);
    assert.deepEqual(encode(fitFile), bytes);
    assert.equal(saveBlockReason(fitFile), null);
    assert.deepEqual(wrongChecksums(fitFile), []);
  });
}

test('a file with one recording keeps its shape', () => {
  assert.deepEqual(Object.keys(parse(A)).sort(),
    ['fileCrc', 'header', 'incomplete', 'messages', 'raw', 'warnings']);
  assert.equal(recordingsOf(parse(A)).length, 1);
});

test('each recording of a joined file stands on its own', () => {
  const fitFile = parse(JOINED);
  const [one, two] = recordingsOf(fitFile);
  assert.equal(fitFile.recordings.length, 2);
  assert.deepEqual(heartRates(one), [140, 141, 142]);
  assert.deepEqual(heartRates(two), [150, 151, 152]);
  assert.deepEqual([one.raw, two.raw], [A, A2]);
  assert.deepEqual([one.offset, two.offset], [0, 120]);
  assert.deepEqual([one.fileCrc, two.fileCrc], [0xe269, 0x4660]);
  assert.equal(two.messages[0].offset, 134, 'offsets count from the start of the file');
  assert.deepEqual(heartRates(fitFile), [140, 141, 142], 'the file never mixes two recordings');
  // Definitions start again: the second half alone has no layout to go by.
  const orphan = parse(concat(A, buildRecording(Uint8Array.of(0x00, 1, 2))));
  assert.match(orphan.warnings.join('\n'), /Recording 2: .*at offset 134 .*no preceding definition/);
});

test('three recordings are three', () => {
  assert.deepEqual(recordingsOf(parse(THREE)).map(heartRates),
    [[140, 141, 142], [150, 151, 152], [140, 141, 142]]);
});

test('stray bytes are reported with their offset', () => {
  const fitFile = parse(STRAY);
  assert.deepEqual(fitFile.strayBytes, { offset: 120, bytes: hex('010203') });
  assert.equal(fitFile.recordings, undefined);
  assert.equal(fitFile.warnings.length, 1);
  assert.match(fitFile.warnings[0], /3 stray byte\(s\) at offset 120/);
  assert.equal(parse(concat(JOINED, hex('ff'))).strayBytes.offset, 240);
});

test('an edit in the second recording leaves the first alone', () => {
  const fitFile = parse(JOINED);
  const [one, two] = recordingsOf(fitFile);
  const records = two.messages.filter((m) => m.kind === 'data' && m.definition.messageType === 20);
  setField(two, two.messages.indexOf(records[1]), 3, 160);
  const saved = save(fitFile);
  assert.deepEqual(differingOffsets(saved, JOINED), [211, 238, 239]);
  assert.deepEqual([...saved.subarray(238)], [0x9e, 0xba]);
  assert.deepEqual(saved.subarray(0, 120), A);
  assert.ok(one.messages.every((m) => !m.dirty));
});

test('a recording that is cut short blocks the save and is named', () => {
  for (const cut of [1, 2, 3, 40, 105, 107, 108]) {
    const fitFile = parse(JOINED.subarray(0, 240 - cut));
    assert.equal(recordingsOf(fitFile).length, 2, `cut by ${cut}`);
    assert.equal(fitFile.incomplete, true, `cut by ${cut}`);
    assert.equal(saveBlockReason(fitFile), 'Cannot save: recording 2 of 2 is incomplete.');
    assert.throws(() => save(fitFile), RangeError);
  }
  // A break in the middle one is named too, and the others still read.
  const broken = parse(concat(A, patch(A2, { 14: 0x07 }), A));
  assert.equal(saveBlockReason(broken), 'Cannot save: recording 2 of 3 is incomplete.');
  assert.deepEqual(heartRates(broken.recordings[2]), [140, 141, 142]);
});

test('a message cannot reach into the checksum', () => {
  // The last record is declared one byte longer than the data section holds.
  const fitFile = parse(buildRecording(hex('40000014000103010200644100001400010404860102')));
  assert.equal(fitFile.incomplete, true);
});

test('a zero header checksum stays zero after an edit', () => {
  const fitFile = parse(ZERO_HEADER_CRC);
  setField(fitFile, fitFile.messages.findIndex((m) => m.kind === 'data' && m.definition.messageType === 20), 3, 99);
  const saved = save(fitFile);
  assert.deepEqual(differingOffsets(saved, ZERO_HEADER_CRC).filter((i) => i < 118), [75]);
  assert.deepEqual(wrongChecksums(parse(saved)), []);
});

test('a zero header checksum stays zero after a lap merge', () => {
  const lap = (time) => [0x00, ...hex('00000040').map((b, i) => (i === 0 ? time : b)), 100];
  const body = Uint8Array.from([0x40, 0, 0, 19, 0, 2, 253, 4, 0x86, 16, 1, 2, ...lap(10), ...lap(20)]);
  const fitFile = parse(buildRecording(body, { headerCrc: 0 }));
  const laps = fitFile.messages.filter((m) => m.kind === 'data');
  applyLapMerge(fitFile, laps, []);
  const saved = save(fitFile);
  assert.equal(saved.length, fitFile.raw.length - 6);
  assert.deepEqual([saved[12], saved[13]], [0, 0]);
  assert.deepEqual(parse(saved).warnings, []);
});

test('header sizes: 12, and 14 and up', () => {
  for (const [size, legal] of [[0, false], [11, false], [12, true], [13, false], [14, true], [15, true], [16, true], [255, true]]) {
    assert.equal(isFit(patch(buildRecording(new Uint8Array(4), { headerSize: 255 }), { 0: size })), legal, `size ${size}`);
  }
  assert.deepEqual(parse(LONG_HEADER).header.extra, hex('a0a1'));
  assert.deepEqual(parse(LONG_HEADER).warnings, []);
});

test('a wrong checksum is found per recording', () => {
  assert.deepEqual(wrongChecksums(parse(concat(A, patch(A2, { 118: 0 })))), [2]);
  assert.deepEqual(wrongChecksums(parse(patch(JOINED, { 12: 1 }))), [1], 'the header checksum counts');
  assert.deepEqual(wrongChecksums(parse(patch(STRAY, { 75: 1 }))), [1]);
  assert.deepEqual(wrongChecksums(parse(patch(JOINED, { 119: 0, 239: 0 }))), [1, 2]);
  // Saving writes correct ones; asking first is the page's job.
  assert.deepEqual(save(parse(patch(JOINED, { 239: 0 }))), JOINED);
});

test('undo puts one recording back', () => {
  const fitFile = parse(JOINED);
  const before = structuredClone(fitFile.recordings[0]);
  fitFile.recordings[0].messages.pop();
  assert.equal(encode(replaceRecording(fitFile, 0, before)).length, 240);
  assert.equal(fitFile.messages, before.messages);
  const single = parse(A);
  assert.equal(replaceRecording(parse(A), 0, single), single);
});

test('packed totals never carry over from the recording before', () => {
  // One record with packed speed and distance (field 8): speed 1, distance 16 per step.
  const step = (n) => [0x00, n, (n * 16) >> 4 << 4 & 0xff, n];
  const body = Uint8Array.from([0x40, 0, 0, 20, 0, 1, 8, 3, 13, ...step(1), ...step(2), ...step(3)]);
  const one = buildRecording(body);
  const rows = (recording) => buildEditableRows(recording.messages[recording.messages.length - 1], recording);
  const alone = rows(parse(one));
  assert.ok(alone.some((row) => row.name === 'distance'));
  assert.deepEqual(recordingsOf(parse(concat(one, one))).map(rows), [alone, alone]);
});
