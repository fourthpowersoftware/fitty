import assert from 'node:assert/strict';
import fs from 'node:fs';
import { lapRuns, lapRegions, spliceRuns, mergeRunAggregates } from '../app/js/dataprofile.js';
import { init, getFitFile, getSelection } from '../app/js/ui.js';
import { encode } from '../app/js/encoder.js';
import { createHarness } from './harness/dom-stub.mjs';
import { A, A2, buildRecording } from './harness/fixtures.mjs';

let passed = 0;
let total = 0;

function check(name, fn) {
  total += 1;
  try {
    fn();
    passed += 1;
    console.log(`ok ${total} — ${name}`);
  } catch (error) {
    process.exitCode = 1;
    console.log(`not ok ${total} — ${name}: ${error.message}`);
  }
}

async function asyncCheck(name, fn) {
  total += 1;
  try {
    await fn();
    passed += 1;
    console.log(`ok ${total} — ${name}`);
  } catch (error) {
    process.exitCode = 1;
    console.log(`not ok ${total} — ${name}: ${error.message}`);
  }
}

function fld(number, value) {
  return { def: { number }, value, isDeveloper: false };
}

function lapMsg(fieldMap, messageType = 19) {
  const fields = [];
  for (const [key, value] of Object.entries(fieldMap || {})) {
    fields.push(fld(Number(key), value));
  }
  return { kind: 'data', definition: { messageType }, fields };
}

function point(t, elev = 1, hr = 60, speed = 5) {
  return { t, elev, hr, speed };
}

function lap(t, label, fieldMap) {
  return { t, label, msg: lapMsg(fieldMap) };
}

check('lapRuns: null sport field and null lap entry form unknown singleton runs', () => {
  const points = [point(0), point(10), point(20), point(30)];
  const laps = [lap(10, 'Lap 1', { 25: null }), null];
  const runs = lapRuns(points, laps);
  assert.equal(runs.length, 2);
  assert.equal(runs[0].sportDisplay, 'unknown sport');
  assert.equal(runs[1].sportDisplay, 'unknown sport');
  assert.equal(runs[0].lapIdxs.length, 1);
  assert.equal(runs[1].lapIdxs.length, 1);
});

check('lapRuns: lap with null t does not throw', () => {
  const points = [point(0), point(10)];
  const runs = lapRuns(points, [{ t: null, label: 'Untimed', msg: lapMsg({ 25: 0 }) }]);
  assert.ok(Array.isArray(runs));
  assert.equal(runs.length, 1);
});

check('lapRuns: empty and invalid inputs return []', () => {
  const points = [point(0), point(10)];
  const laps = [lap(10, 'Lap 1', { 25: 0 })];
  assert.deepStrictEqual(lapRuns([], laps), []);
  assert.deepStrictEqual(lapRuns(points, []), []);
  assert.deepStrictEqual(lapRuns(null, null), []);
});

check('lapRegions: null and non-finite point entries yield null startT', () => {
  const points = [null, point(Number.NaN, 2, 61, 5), point(20, 3, 62, 5)];
  const regions = lapRegions(points, [lap(20, 'Lap 1', { 25: 0 })]);
  assert.equal(regions.length, 1);
  assert.equal(regions[0].startIdx, 0);
  assert.equal(regions[0].endIdx, 2);
  assert.strictEqual(regions[0].startT, null);
  assert.strictEqual(regions[0].endT, 20);
});

check('mergeRunAggregates: null lap fields stay null while finite calories sum', () => {
  const points = [point(0, null, null, null), point(10, null, null, null)];
  const run = {
    msgs: [
      lapMsg({ 7: null, 9: null, 16: null, 11: 100 }),
      lapMsg({ 7: null, 9: null, 16: null, 11: 150 })
    ],
    regions: [{ startIdx: 0, endIdx: 1, startT: 0, endT: 10 }]
  };
  const agg = mergeRunAggregates(points, run);
  assert.strictEqual(agg.durationS, null);
  assert.strictEqual(agg.distanceM, null);
  assert.strictEqual(agg.maxHr, null);
  const calories = 'calories' in agg ? agg.calories : agg.totalCalories;
  assert.strictEqual(calories, 250);
  for (const value of Object.values(agg)) {
    assert.ok(!Number.isNaN(value));
  }
});

check('large-array safety: 200000 points run, aggregates, and splice', () => {
  const points = new Array(200000);
  for (let i = 0; i < 200000; i += 1) {
    points[i] = { t: i, elev: i % 10, hr: i % 2 ? 70 : 60, speed: 5 };
  }
  const runs = lapRuns(points, [{ t: 199999, label: 'Lap 1', msg: lapMsg({ 25: 0 }) }]);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].endIdx, 199999);
  const agg = mergeRunAggregates(points, runs[0]);
  assert.strictEqual(agg.minElev, 0);
  assert.strictEqual(agg.maxElev, 9);
  assert.strictEqual(agg.maxHr, 70);
  assert.ok(Math.abs(agg.avgHr - 65) < 1e-9);
  const spliced = spliceRuns(points, runs);
  assert.equal(spliced.length, 200000);
  assert.strictEqual(spliced[0].t, 0);
  assert.strictEqual(spliced[199999].t, 199999);
});

check('mergeRunAggregates: null run and missing parts yield all-null aggregates', () => {
  const points = [point(0), point(10)];
  for (const agg of [
    mergeRunAggregates(points, null),
    mergeRunAggregates([], { msgs: [], regions: [] }),
    mergeRunAggregates(points, {})
  ]) {
    assert.ok(Object.keys(agg).length >= 5);
    for (const key of ['durationS', 'distanceM', 'maxHr', 'minElev', 'maxElev', 'avgHr']) {
      assert.ok(key in agg, `missing aggregate key ${key}`);
      assert.strictEqual(agg[key], null);
    }
    for (const value of Object.values(agg)) {
      assert.strictEqual(value, null);
    }
  }
});

check('spliceRuns: empty and invalid inputs return []', () => {
  const points = [point(0), point(10)];
  const runs = lapRuns(points, [lap(10, 'Lap 1', { 25: 0 })]);
  assert.deepStrictEqual(spliceRuns(points, []), []);
  assert.deepStrictEqual(spliceRuns([], runs), []);
  assert.deepStrictEqual(spliceRuns(null, null), []);
  assert.deepStrictEqual(spliceRuns(points, null), []);
});

check('spliceRuns: points with non-finite t are skipped', () => {
  const points = [point(0), point(Number.NaN), point(2), point(Number.POSITIVE_INFINITY)];
  const runs = lapRuns(points, [lap(2, 'Lap 1', { 25: 0 })]);
  const spliced = spliceRuns(points, runs);
  assert.equal(spliced.length, 2);
  assert.deepStrictEqual(spliced.map((entry) => entry.t), [0, 2]);
});

const samplePath = new URL('../sample-ride.fit', import.meta.url);
const hasSample = fs.existsSync(samplePath);
const sampleBytes = hasSample ? fs.readFileSync(samplePath) : null;

function sampleArrayBuffer() {
  const u = new Uint8Array(sampleBytes);
  return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fieldValue(message, number) {
  if (!message || !Array.isArray(message.fields)) return undefined;
  const field = message.fields.find(
    (entry) => (entry.def?.number ?? entry.number) === number && !entry.isDeveloper
  );
  return field?.value;
}

function lapCount() {
  const fitFile = getFitFile();
  if (!fitFile || !Array.isArray(fitFile.messages)) return 0;
  return fitFile.messages.filter((message) => {
    const type = message?.definition?.messageType ?? message?.messageType ?? message?.type;
    return type === 19 && (message?.kind === undefined || message?.kind === 'data');
  }).length;
}

function asBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value);
  return value;
}

function bytesEqual(left, right) {
  const a = asBytes(left);
  const b = asBytes(right);
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function findInput(root, predicate) {
  if (!root) return null;
  if (String(root.tagName || '').toLowerCase() === 'input' && predicate(root)) {
    return root;
  }
  for (const child of root.children || []) {
    const found = findInput(child, predicate);
    if (found) return found;
  }
  return null;
}

// The picker race, over two files that differ: with the same bytes twice, the
// wrong one winning would go unnoticed. Needs no sample ride.
{
  const heartRates = () => getFitFile().messages
    .filter((m) => m.kind === 'data' && m.definition.messageType === 20)
    .map((m) => fieldValue(m, 3));
  const h = createHarness();
  try {
    h.install();
    init();
    await h.flush();
    const picker = h.byId('file-picker');

    // Pick first.fit, then second.fit; second finishes, then `finishFirst` runs.
    const race = async (finishFirst) => {
      const first = deferred();
      const second = deferred();
      picker.files = [{ name: 'first.fit', arrayBuffer: () => first.promise }];
      const firstDispatch = h.dispatch(picker, 'change');
      picker.files = [{ name: 'second.fit', arrayBuffer: () => second.promise }];
      const secondDispatch = h.dispatch(picker, 'change');
      second.resolve(A2.slice().buffer);
      await secondDispatch;
      finishFirst(first);
      await firstDispatch;
      await h.flush();
      assert.ok(getFitFile(), 'the second file stays open');
      assert.deepEqual(heartRates(), [150, 151, 152]);
      assert.ok(h.byId('file-info').textContent.startsWith('second.fit —'));
      assert.notEqual(h.byId('load-error').hidden, false);
      assert.strictEqual(h.byId('save-btn').disabled, false);
    };

    await asyncCheck('picker race: a slow first file does not replace the second', () =>
      race((first) => first.resolve(A.slice().buffer)));
    await asyncCheck('picker race: a slow first failure does not close the second', () =>
      race((first) => first.reject(new Error('read failed'))));
  } finally {
    h.uninstall();
  }
}

// Four laps, two running then two cycling. With lap 3 selected, merging laps 1-2
// takes lap 2 out of the list, and lap 3 must stay the selected one.
{
  const lapMessage = (time, sport) => [0x01, time, 0, 0, 0x40, sport];
  const record = (time) => [0x00, time, 0, 0, 0x40, 100];
  const body = Uint8Array.from([
    0x40, 0, 0, 20, 0, 2, 253, 4, 0x86, 3, 1, 2,
    0x41, 0, 0, 19, 0, 2, 253, 4, 0x86, 25, 1, 0,
    ...[0, 5, 10].flatMap(record), ...lapMessage(10, 1),
    ...[15, 20].flatMap(record), ...lapMessage(20, 1),
    ...[25, 30].flatMap(record), ...lapMessage(30, 2),
    ...[35, 40].flatMap(record), ...lapMessage(40, 2),
  ]);
  const h = createHarness();
  try {
    h.install();
    init();
    await h.flush();
    await asyncCheck('save merge keeps the selected message selected', async () => {
      const picker = h.byId('file-picker');
      picker.files = [h.makeFile('laps.fit', buildRecording(body))];
      await h.dispatch(picker, 'change');
      await h.flush();
      h.byId('message-table-body').querySelectorAll('tr').find((tr) => Number(tr.dataset.type) === 19).click();
      const sel = getSelection();
      assert.equal(sel.messages.length, 4);
      sel.index = 2; // not the last one, where clamping would land by luck
      const selected = sel.messages[2];
      h.byId('merge-laps-btn').click();
      await h.flush();
      h.byId('lap-chips').children[0].click();
      await h.flush();
      h.byId('save-merge-btn').click();
      await h.flush();
      assert.equal(getSelection().messages.length, 3);
      assert.strictEqual(getSelection().messages[getSelection().index], selected);
    });
  } finally {
    h.uninstall();
  }
}

if (hasSample) {
  const h = createHarness();
  try {
    for (const id of ['save-btn', 'merge-laps-btn', 'save-merge-btn']) {
      const el = h.byId(id);
      if (el) el.disabled = true;
    }
    for (const id of ['undo-merge-btn', 'save-merge-error', 'merge-caveat', 'lap-chips', 'data-profile-info', 'load-error']) {
      const el = h.byId(id);
      if (el) el.hidden = true;
    }
    h.install();
    init();
    await h.flush();

    await asyncCheck('harness: stale render index edits the selected message', async () => {
      const picker = h.byId('file-picker');
      picker.files = [h.makeFile('sample-ride.fit', sampleBytes)];
      await h.dispatch(picker, 'change');
      await h.flush();
      const fitFile = getFitFile();
      assert.ok(fitFile && Array.isArray(fitFile.messages));
      const tableBody = h.byId('message-table-body');
      const row = tableBody.querySelectorAll('tr').find((tr) => Number(tr.dataset.type) === 20);
      assert.ok(row, 'type-20 row must exist');
      row.click();
      await h.flush();

      const sel = getSelection();
      assert.ok(sel && Array.isArray(sel.messages) && sel.messages.length > 0);
      const targetMsg = sel.messages[0];
      const originalIndex = fitFile.messages.indexOf(targetMsg);
      assert.ok(originalIndex >= 0);

      const inspectorBody = h.byId('inspector-table-body');
      assert.ok(inspectorBody, 'inspector table body must exist');
      const input = findInput(inspectorBody, (el) => String(el.value) === '69');
      assert.ok(input, 'heartRate input with value 69 must exist');

      const shiftedMsg = fitFile.messages[originalIndex + 1];
      assert.ok(shiftedMsg, 'message after the target must exist');
      const shiftedBefore = fieldValue(shiftedMsg, 3);

      fitFile.messages.splice(0, 1);
      input.value = '71';
      await h.dispatch(input, 'change');
      await h.flush();

      assert.strictEqual(fieldValue(targetMsg, 3), 71);
      assert.strictEqual(fieldValue(shiftedMsg, 3), shiftedBefore);
    });

    await asyncCheck('harness: undo restores pre-merge bytes exactly', async () => {
      const picker = h.byId('file-picker');
      const mergeBtn = h.byId('merge-laps-btn');
      const chipsEl = h.byId('lap-chips');
      const saveMergeBtn = h.byId('save-merge-btn');
      const undoMergeBtn = h.byId('undo-merge-btn');
      assert.ok(picker && mergeBtn && chipsEl && saveMergeBtn && undoMergeBtn);

      picker.files = [h.makeFile('sample-ride.fit', sampleBytes)];
      await h.dispatch(picker, 'change');
      await h.flush();

      const preBytes = encode(getFitFile());
      assert.ok(preBytes && preBytes.length > 0);

      mergeBtn.click();
      await h.flush();
      assert.ok(chipsEl.children.length >= 1, 'merge mode must render a run chip');
      chipsEl.children[0].click();
      await h.flush();
      saveMergeBtn.click();
      await h.flush();

      assert.equal(lapCount(), 1);
      assert.strictEqual(undoMergeBtn.hidden, false);

      undoMergeBtn.click();
      await h.flush();
      assert.ok(bytesEqual(encode(getFitFile()), preBytes), 'undo must restore pre-merge bytes');
      assert.equal(lapCount(), 2);
    });

    await asyncCheck('harness: loading a new file invalidates undo', async () => {
      const picker = h.byId('file-picker');
      const mergeBtn = h.byId('merge-laps-btn');
      const chipsEl = h.byId('lap-chips');
      const saveMergeBtn = h.byId('save-merge-btn');
      const undoMergeBtn = h.byId('undo-merge-btn');
      assert.ok(picker && mergeBtn && chipsEl && saveMergeBtn && undoMergeBtn);

      if (chipsEl.children.length === 0) mergeBtn.click();
      await h.flush();
      assert.ok(chipsEl.children.length >= 1, 'merge mode must render a run chip');
      chipsEl.children[0].click();
      await h.flush();
      saveMergeBtn.click();
      await h.flush();
      assert.equal(lapCount(), 1);
      assert.strictEqual(undoMergeBtn.hidden, false);

      picker.files = [h.makeFile('other.fit', sampleBytes)];
      await h.dispatch(picker, 'change');
      await h.flush();

      assert.strictEqual(undoMergeBtn.hidden, true);
      assert.equal(lapCount(), 2);

      const beforeBytes = encode(getFitFile());
      undoMergeBtn.click();
      await h.flush();
      assert.ok(bytesEqual(encode(getFitFile()), beforeBytes), 'stale undo must not resurrect the previous file');
    });
  } finally {
    h.uninstall();
  }
} else {
  console.log('skip harness section: ../sample-ride.fit missing');
}

console.log(`${passed}/${total} checks passed`);
if (passed !== total) process.exitCode = 1;
