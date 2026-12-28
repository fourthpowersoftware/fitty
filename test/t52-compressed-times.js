/**
 * T52 — times that come from a compressed header (Milestone 10, SPEC §6.4).
 *
 * C1 is laid out like Garmin's example: the layout has no field 253. C2 lists it,
 * so the payload carries it too. fitdecode 0.11.0 and fitparse 1.2.0 give the
 * times asserted here.
 *
 * Convention (EXECUTION.md): stdlib only, no frameworks.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { parse, encode, setField, deleteField, recalcSession } from '../app/js/index.js';
import { applyLapMerge } from '../app/js/editor.js';
import { buildProfileData } from '../app/js/dataprofile.js';
import { firstMovedTime, messageTime, resolveTimeOffset } from '../app/js/times.js';
import { buildRows, recordMsgsWithTs } from '../app/js/ui/rows.js';
import { buildEditableRows, trySetField, tryDeleteField } from '../app/js/ui/editing.js';
import {
  C1, C1_TIMES, C2, C2_TIMES, T0, buildRecording, concat, differingOffsets, patch,
} from './harness/fixtures.mjs';

const data = (recording) => recording.messages.filter((m) => m.kind === 'data');
const times = (recording) => data(recording).map(messageTime);
const u32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
const u16 = (v) => [v & 0xff, v >> 8];
const definition = (local, type, fields) =>
  [0x40 | local, 0, 0, ...u16(type), fields.length, ...fields.flat()];
const compressed = (local, time, payload) => [0x80 | (local << 5) | (time % 32), ...payload];

for (const [name, bytes, expected] of [['C1', C1, C1_TIMES], ['C2', C2, C2_TIMES]]) {
  test(`${name}: times reach the table, the chart and the record list`, () => {
    const fitFile = parse(bytes);
    assert.deepEqual(times(fitFile), expected);
    assert.deepEqual(fitFile.warnings, []);
    const row = buildRows(fitFile).find((r) => r.type === 20);
    assert.deepEqual([row.count, row.first, row.last], [expected.length, expected[0], expected.at(-1)]);
    const { points } = buildProfileData(fitFile);
    assert.deepEqual(points.map((p) => [p.t, p.hr]), expected.map((t, i) => [t, 100 + i]));
    assert.equal(recordMsgsWithTs(fitFile).length, expected.length);
    assert.deepEqual(encode(fitFile), bytes);
  });
}

test('the inspector shows a header time first, read-only, with the reason', () => {
  const fitFile = parse(C1);
  const rows = buildEditableRows(data(fitFile)[3], fitFile);
  assert.deepEqual(rows.map((r) => [r.name, r.raw, r.value, r.unit, r.editable]), [
    ['timestamp', 'A2', String(T0 + 34), 's', false],
    ['heartRate', '67', '103', 'bpm', true],
  ]);
  assert.match(rows[0].reason, /comes from the message header/);
  // A listed time is a field already, so there is no second row for it.
  const listed = parse(C2);
  assert.equal(buildEditableRows(data(listed)[1], listed).filter((r) => r.name === 'timestamp').length, 1);
});

test('a compressed header with no earlier time gives no time, and one warning', () => {
  const body = [...definition(1, 20, [[3, 1, 2]]), ...compressed(1, 5, [60]), ...compressed(1, 9, [61])];
  const fitFile = parse(buildRecording(Uint8Array.from(body)));
  assert.deepEqual(times(fitFile), [null, null]);
  assert.equal(fitFile.warnings.length, 1);
  assert.match(fitFile.warnings[0], /at offset 23 .*no prior time/);
  // The time base starts again in each recording.
  const joined = parse(concat(C1, fitFile.raw));
  assert.deepEqual(joined.recordings.map(times), [C1_TIMES, [null, null]]);
});

test('a listed time that disagrees with the header is the one shown, with one warning', () => {
  // The second record lists T0 + 6; its header still says 5.
  const fitFile = parse(patch(C2, { 33: 6 }));
  assert.deepEqual(times(fitFile), [T0, T0 + 6, T0 + 9]);
  const warnings = fitFile.warnings.filter((w) => /but its header says/.test(w));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], new RegExp(`at offset 32 .*lists the time ${T0 + 6}, but its header says ${T0 + 5}`));
});

test('an earlier time can move only while later records stay put', () => {
  const edited = parse(C1);
  setField(edited, 1, 253, T0 + 3);
  const saved = encode(edited);
  assert.deepEqual(differingOffsets(saved, C1), [27, 47, 48]);
  assert.deepEqual(times(parse(saved)), [T0 + 3, ...C1_TIMES.slice(1)]);

  for (const [what, act] of [
    ['+20', (f) => trySetField(f, 1, 253, 'number', String(T0 + 20))],
    ['-32', (f) => trySetField(f, 1, 253, 'number', String(T0 - 32))],
    ['cleared', (f) => tryDeleteField(f, 1, 253)],
  ]) {
    const fitFile = parse(C1);
    const result = act(fitFile);
    assert.equal(result.ok, false, what);
    assert.match(result.error, /would move later records/, what);
    assert.deepEqual(encode(fitFile), C1, what);
    assert.equal(data(fitFile)[0].dirty, false, what);
  }
});

test('a listed time after the edited one ends the check', () => {
  // The next record of C2 lists its own time, so the first is free to move.
  const fitFile = parse(C2);
  setField(fitFile, 1, 253, T0 + 4);
  assert.deepEqual(times(parse(encode(fitFile))), [T0 + 4, T0 + 5, T0 + 9]);
  // Its own time is repeated in its header, so it can't be changed alone.
  assert.throws(() => setField(fitFile, 2, 253, T0 + 6), /repeats the low 5 bits/);
  assert.throws(() => deleteField(fitFile, 2, 253), /repeats the low 5 bits/);
});

test('other fields of a message with a compressed header stay editable', () => {
  const fitFile = parse(C1);
  setField(fitFile, fitFile.messages.indexOf(data(fitFile)[2]), 3, 150);
  const saved = encode(fitFile);
  assert.deepEqual(differingOffsets(saved, C1).filter((i) => i < 47), [44]);
  assert.deepEqual(times(parse(saved)), C1_TIMES);
});

test('a session is recalculated from records with header times', () => {
  const body = [
    ...definition(0, 20, [[253, 4, 0x86], [3, 1, 2]]), 0, ...u32(T0), 100,
    ...definition(1, 20, [[3, 1, 2]]), ...compressed(1, 5, [110]), ...compressed(1, 9, [120]),
    ...definition(2, 18, [[253, 4, 0x86], [16, 1, 2], [17, 1, 2]]), 2, ...u32(T0 + 9), 0, 0,
    ...compressed(1, 34, [200]), // after the session
  ];
  const fitFile = parse(buildRecording(Uint8Array.from(body)));
  const session = data(fitFile).find((m) => m.definition.messageType === 18);
  recalcSession(fitFile, fitFile.messages.indexOf(session));
  assert.deepEqual(session.fields.slice(1).map((f) => f.value), [110, 120]);
});

/** Records and two laps; `lapTime` says how each lap stores its time. */
function lapFile(lapFields, lap, after) {
  return parse(buildRecording(Uint8Array.from([
    ...definition(0, 20, [[253, 4, 0x86], [3, 1, 2]]), 0, ...u32(T0), 100,
    ...definition(1, 20, [[3, 1, 2]]), ...compressed(1, 5, [110]),
    ...definition(2, 19, lapFields), ...lap(T0 + 6), ...lap(T0 + 20),
    ...after.flatMap((s) => compressed(1, T0 + s, [120])),
  ])));
}
const merge = (fitFile) => {
  const laps = data(fitFile).filter((m) => m.definition.messageType === 19);
  return applyLapMerge(fitFile, laps, recordMsgsWithTs(fitFile).slice(0, 2));
};

test('a lap merge keeps every time, whichever way the laps store theirs', () => {
  const elapsed = u32(5000);
  for (const [name, fields, lap] of [
    ['full', [[253, 4, 0x86], [7, 4, 0x86]], (t) => [2, ...u32(t), ...elapsed]],
    ['header only', [[7, 4, 0x86]], (t) => compressed(2, t, elapsed)],
    ['header and field', [[253, 4, 0x86], [7, 4, 0x86]], (t) => compressed(2, t, [...u32(t), ...elapsed])],
  ]) {
    const fitFile = lapFile(fields, lap, [25, 40]);
    assert.deepEqual(times(fitFile), [0, 5, 6, 20, 25, 40].map((s) => T0 + s), name);
    merge(fitFile);
    const reread = parse(encode(fitFile));
    assert.deepEqual(times(reread), [0, 5, 20, 25, 40].map((s) => T0 + s), name);
    assert.deepEqual(reread.warnings, [], name);
  }
});

test('a lap merge that a header could not hold is refused whole', () => {
  const lap = (t) => compressed(2, t, u32(5000));
  const fitFile = lapFile([[7, 4, 0x86]], lap, []);
  // The run would end 40 seconds after the time before its first lap.
  const last = data(fitFile).at(-1);
  last.headerTime = T0 + 45;
  const before = encode(fitFile);
  const target = data(fitFile)[2];
  assert.throws(() => merge(fitFile), RangeError);
  assert.deepEqual(encode(fitFile), before);
  assert.deepEqual([target.headerTime, target.timeOffset, target.dirty], [T0 + 6, 6, false]);
});

test('resolving and checking times', () => {
  assert.equal(resolveTimeOffset(null, 5), null);
  assert.equal(resolveTimeOffset(T0, 0), T0);
  assert.equal(resolveTimeOffset(T0 + 9, 2), T0 + 34);
  assert.equal(resolveTimeOffset(0xffffffe0, 31), 0xffffffff);
  const { messages } = parse(C1);
  assert.equal(firstMovedTime(messages, 2, T0 + 5), -1);
  assert.equal(firstMovedTime(messages, 2, T0 + 6), 3, 'message 2 is a definition');
});
