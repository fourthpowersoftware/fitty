/**
 * T50 — opening a message must stay fast in a file built to be slow (Milestone 10).
 *
 * The inspector used to replay every earlier message, and for each of their
 * fields scan 256 profile entries. A 1.1 MB file of 100,000 small records froze
 * the tab for seconds. The fixture is that file, built here.
 *
 * Convention (EXECUTION.md): stdlib node:assert/strict only, no frameworks.
 */

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { parse } from '../app/js/parser.js';
import { crc16 } from '../app/js/crc16.js';
import { buildEditableRows } from '../app/js/ui/editing.js';

/** Wrap a data section in a 14-byte header and both checksums. */
function wrap(body) {
  const out = new Uint8Array(14 + body.length + 2);
  const view = new DataView(out.buffer);
  out[0] = 14;
  out[1] = 0x20;
  view.setUint16(2, 2195, true);
  view.setUint32(4, body.length, true);
  out.set([0x2e, 0x46, 0x49, 0x54], 8);
  view.setUint16(12, crc16(out, 0, 12), true);
  out.set(body, 14);
  view.setUint16(out.length - 2, crc16(out, 0, out.length - 2), true);
  return out;
}

const LIMIT_MS = 500; // about 1 ms on a laptop; loose, so a slow machine passes
function timeOpening(fitFile, msg) {
  const t0 = performance.now();
  const rows = buildEditableRows(msg, fitFile);
  return { rows, ms: performance.now() - t0 };
}

// 1. 100,000 records of ten one-byte fields, then a session. ------------------
{
  const RECORDS = 100000;
  const numbers = [3, 4, 13, 30, 42, 100, 101, 102, 103, 104];
  const recordDef = [0x40, 0, 0, 20, 0, numbers.length, ...numbers.flatMap((n) => [n, 1, 2])];
  const sessionDef = [0x41, 0, 0, 18, 0, 1, 16, 1, 2];
  const body = new Uint8Array(recordDef.length + RECORDS * 11 + sessionDef.length + 2);
  body.set(recordDef, 0);
  let pos = recordDef.length;
  for (let i = 0; i < RECORDS; i++) {
    pos += 1; // header byte 0x00
    body.fill(100, pos, pos + 10);
    pos += 10;
  }
  body.set([...sessionDef, 1, 120], pos);

  const fitFile = parse(wrap(body));
  assert.equal(fitFile.messages.length, RECORDS + 3);
  const session = fitFile.messages[fitFile.messages.length - 1];
  const opened = timeOpening(fitFile, session);
  assert.equal(opened.rows[0].value, '120');
  assert.ok(opened.ms < LIMIT_MS, `opening the session took ${opened.ms.toFixed(0)} ms`);

  const record = fitFile.messages[fitFile.messages.length - 3];
  const openedRecord = timeOpening(fitFile, record);
  assert.equal(openedRecord.rows.length, 10);
  assert.ok(openedRecord.ms < LIMIT_MS, `opening the last record took ${openedRecord.ms.toFixed(0)} ms`);
  console.log(`t50: ${RECORDS} records, session ${opened.ms.toFixed(1)} ms, record ${openedRecord.ms.toFixed(1)} ms`);
}

console.log('t50: PASS');
