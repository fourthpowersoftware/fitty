/**
 * T53 — the page says what was opened (Milestone 10): one status line, warnings in
 * full, a picker for joined recordings, and a question before a wrong checksum is
 * corrected. Drives the real init() over the DOM stub, up to the bytes offered for
 * download; test/e2e/t05-recordings.js does the same in a browser.
 *
 * Convention (EXECUTION.md): stdlib only, no frameworks.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { parse } from '../app/js/index.js';
import { checksumQuestion, fileStatus, recordingLabels } from '../app/js/ui/file-status.js';
import { createHarness } from './harness/dom-stub.mjs';
import {
  A, A2, JOINED, STRAY, ZERO_HEADER_CRC, C1, C2, buildRecording, concat, differingOffsets, patch,
} from './harness/fixtures.mjs';

test('status line', () => {
  const line = (bytes) => fileStatus('ride.fit', parse(bytes));
  assert.equal(line(A), 'ride.fit — 1 recording, 4 data messages, 120 bytes, no warnings');
  assert.equal(line(JOINED), 'ride.fit — 2 recordings, 8 data messages, 240 bytes, no warnings');
  assert.equal(line(STRAY), 'ride.fit — 1 recording, 4 data messages, 123 bytes, 1 warning');
  assert.match(line(buildRecording(new Uint8Array(12345))), /12,361 bytes/);
});

test('picker labels', () => {
  const labels = recordingLabels(parse(JOINED.subarray(0, 215)));
  assert.match(labels[0], /^1 of 2, from \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.match(labels[1], /^2 of 2, from .* \(incomplete\)$/);
});

test('checksum question', () => {
  assert.equal(checksumQuestion(parse(JOINED)), null);
  assert.equal(checksumQuestion(parse(ZERO_HEADER_CRC)), null);
  assert.match(checksumQuestion(parse(patch(A, { 118: 0 }))), /^The checksum of this file did not match/);
  assert.match(checksumQuestion(parse(patch(JOINED, { 238: 0 }))), /^The checksum of recording 2 of 2 /);
  assert.match(checksumQuestion(parse(patch(JOINED, { 118: 0, 238: 0 }))), /^The checksum of recordings 1, 2 of 2 /);
});

test('the page', async (t) => {
  const h = createHarness();
  h.install();
  const saved = [];
  globalThis.URL.createObjectURL = (blob) => { saved.push(Uint8Array.from(blob.parts[0])); return 'blob:x'; };
  t.after(() => h.uninstall());
  const { init, getFitFile } = await import('../app/js/ui.js');
  init();

  const el = (id) => h.byId(id);
  const open = async (bytes, name = 'ride.fit') => {
    el('file-picker').files = [h.makeFile(name, Uint8Array.from(bytes))];
    await h.dispatch(el('file-picker'), 'change');
  };
  const pick = (i) => {
    el('recording-select').value = String(i);
    h.dispatch(el('recording-select'), 'change');
  };
  const openType = (name) => el('message-table-body').children
    .find((tr) => tr.children[0].textContent === name).click();
  const rowOf = (name) => el('inspector-table-body').children
    .find((tr) => tr.children[0].textContent === name);
  const edit = (name, value) => {
    const input = rowOf(name).children[2].children[0];
    input.value = value;
    h.dispatch(input, 'change');
  };
  const save = () => { el('save-btn').click(); return saved.pop(); };

  await t.test('one recording: a line, no picker, no warnings', async () => {
    await open(A);
    assert.equal(el('file-info').hidden, false);
    assert.equal(el('file-info').textContent, 'ride.fit — 1 recording, 4 data messages, 120 bytes, no warnings');
    assert.equal(el('recording-pick').hidden, true);
    assert.equal(el('file-warnings').hidden, true);
    assert.deepEqual(save(), A);
  });

  await t.test('joined: both recordings, and edits that survive switching', async () => {
    await open(JOINED);
    assert.equal(el('recording-pick').hidden, false);
    assert.equal(el('recording-select').children.length, 2);
    assert.deepEqual(save(), JOINED);

    pick(1);
    assert.equal(getFitFile().offset, 120);
    openType('record');
    el('inspector-next').click();
    assert.equal(rowOf('heartRate').children[2].children[0].value, '151');
    edit('heartRate', '160');
    pick(0);
    assert.equal(el('inspector-table').hidden, true, 'the inspector closes on a switch');
    openType('record');
    assert.equal(rowOf('heartRate').children[2].children[0].value, '140');
    pick(1);
    openType('record');
    el('inspector-next').click();
    assert.equal(rowOf('heartRate').children[2].children[0].value, '160');
    pick(0);
    assert.deepEqual(differingOffsets(save(), JOINED), [211, 238, 239], 'whichever is on screen');
  });

  await t.test('stray bytes: the warning reads in full, with its offset', async () => {
    await open(STRAY);
    assert.equal(el('file-warnings').hidden, false);
    assert.equal(el('file-warnings-count').textContent, 'Read the warning');
    assert.match(el('file-warnings-text').textContent, /3 stray byte\(s\) at offset 120/);
    assert.deepEqual(save(), STRAY);
  });

  await t.test('zero header checksum, C1 and C2 save unchanged and unasked', async () => {
    for (const bytes of [ZERO_HEADER_CRC, C1, C2]) {
      await open(bytes);
      assert.deepEqual(save(), bytes);
      assert.equal(el('checksum-ask').hidden, true);
    }
  });

  await t.test('a refused time says why, and changes nothing', async () => {
    await open(C1);
    openType('record');
    edit('timestamp', String(0x40000000 + 20));
    assert.equal(el('inspector-error').hidden, false);
    assert.match(el('inspector-error').textContent, /would move later records/);
    assert.deepEqual(save(), C1);
  });

  await t.test('a wrong checksum: asked, declined, asked again, corrected', async () => {
    const damaged = patch(JOINED, { 238: 0 });
    await open(damaged);
    assert.equal(save(), undefined, 'nothing is saved before the answer');
    assert.equal(el('checksum-ask').hidden, false);
    assert.match(el('checksum-ask-text').textContent, /recording 2 of 2/);
    el('checksum-cancel').click();
    assert.equal(el('checksum-ask').hidden, true);
    el('checksum-fix').click();
    assert.equal(saved.length, 0, 'declining saves nothing');
    assert.equal(save(), undefined);
    el('checksum-fix').click();
    assert.deepEqual(saved.pop(), JOINED);
    assert.equal(el('checksum-ask').hidden, true);
    // The next file starts without the question.
    assert.equal(save(), undefined);
    await open(A);
    assert.equal(el('checksum-ask').hidden, true);
  });

  await t.test('cut short: no save, and the recording is named', async () => {
    await open(JOINED.subarray(0, 200));
    assert.equal(el('save-btn').disabled, true);
    assert.equal(el('save-error').textContent, 'Cannot save: recording 2 of 2 is incomplete.');
  });

  await t.test('merge undo belongs to its recording', async () => {
    const lap = (time) => [0x01, time, 0, 0, 0x40, 100];
    const record = (time) => [0x00, time, 0, 0, 0x40, 90];
    const ride = buildRecording(Uint8Array.from([
      0x40, 0, 0, 20, 0, 2, 253, 4, 0x86, 3, 1, 2,
      0x41, 0, 0, 19, 0, 2, 253, 4, 0x86, 16, 1, 2,
      0x42, 0, 0, 18, 0, 2, 253, 4, 0x86, 5, 1, 0,
      ...record(1), ...record(5), ...lap(5), ...record(9), ...lap(9), 0x02, 9, 0, 0, 0x40, 2,
    ]));
    const joined = concat(ride, A2, ride);
    await open(joined);
    pick(2);
    el('merge-laps-btn').click();
    el('lap-chips').children[0].click();
    el('save-merge-btn').click();
    assert.equal(el('undo-merge-btn').hidden, false);
    const merged = save();
    assert.equal(merged.length, joined.length - 6);
    assert.deepEqual(merged.subarray(0, ride.length + A2.length), joined.subarray(0, ride.length + A2.length));
    pick(0);
    assert.equal(el('undo-merge-btn').hidden, true);
    pick(2);
    assert.equal(el('undo-merge-btn').hidden, false);
    el('undo-merge-btn').click();
    assert.deepEqual(save(), joined);
  });

  await t.test('a file that cannot be read leaves no line behind', async () => {
    el('file-picker').files = [{ name: 'gone.fit', arrayBuffer: async () => { throw new Error('gone'); } }];
    await h.dispatch(el('file-picker'), 'change');
    assert.equal(el('file-info').hidden, true);
    assert.match(el('load-error').textContent, /Could not load gone\.fit/);
  });
});
