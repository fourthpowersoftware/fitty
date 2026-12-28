/**
 * E2E: joined recordings, a zero header checksum and compressed times, from the
 * real file picker to the bytes offered for download (Milestone 10). Every file
 * is invented, so this one runs without the sample ride.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  A, JOINED, STRAY, ZERO_HEADER_CRC, C1, C2, T0, differingOffsets, patch,
} from '../harness/fixtures.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PORT = 8126;
const URL_ = `http://127.0.0.1:${PORT}/index.html`;

async function startServer() {
  const server = spawn(process.execPath, ['serve.js', String(PORT)], { cwd: ROOT, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(URL_)).ok) return server;
    } catch { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  server.kill();
  throw new Error(`serve.js did not answer on port ${PORT}`);
}

export default {
  name: 'e2e recordings: joined, stray, zero checksum, compressed times, wrong checksum',
  needsSample: false,
  async run(page) {
    const server = await startServer();
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));

    const open = async (name, bytes) => {
      await page.setInputFiles('#file-picker', {
        name: `${name}.fit`, mimeType: 'application/octet-stream', buffer: Buffer.from(bytes),
      });
      await page.waitForFunction(
        (n) => document.querySelector('#file-info').textContent.startsWith(`${n}.fit — `), name
      );
    };
    const downloaded = async (press) => {
      const [download] = await Promise.all([page.waitForEvent('download'), press()]);
      return new Uint8Array(await readFile(await download.path()));
    };
    const save = () => downloaded(() => page.click('#save-btn'));
    const openRecord = async (steps) => {
      await page.click('#message-table-body tr[data-type="20"]');
      for (let i = 0; i < steps; i++) await page.click('#inspector-next');
    };
    const input = (field) => page.locator('#inspector-table-body tr')
      .filter({ has: page.locator(`td:first-child:text-is("${field}")`) }).locator('input');
    const cell = (field) => page.locator('#inspector-table-body tr')
      .filter({ has: page.locator(`td:first-child:text-is("${field}")`) }).locator('td').nth(2);

    try {
      await page.goto(URL_, { waitUntil: 'networkidle' });
      // Nothing open: no arrows, no chips, no line, no picker, no question.
      for (const id of ['inspector-nav', 'lap-chips', 'file-info', 'file-warnings', 'recording-pick', 'checksum-ask']) {
        assert.equal(await page.isVisible(`#${id}`), false, `#${id} is hidden with no file open`);
      }

      // Joined: a line, a picker, an edit in the second that survives switching.
      await open('joined', JOINED);
      assert.equal(await page.textContent('#file-info'),
        'joined.fit — 2 recordings, 8 data messages, 240 bytes, no warnings');
      assert.equal(await page.isVisible('#file-info'), true);
      assert.deepEqual(await save(), JOINED);
      await page.selectOption('#recording-select', '1');
      await openRecord(1);
      assert.equal(await page.isVisible('#inspector-nav'), true);
      assert.equal(await input('heartRate').inputValue(), '151');
      await input('heartRate').fill('160');
      await input('heartRate').press('Enter');
      await page.selectOption('#recording-select', '0');
      assert.equal(await page.isVisible('#inspector-nav'), false, 'the inspector closes on a switch');
      await page.selectOption('#recording-select', '1');
      await openRecord(1);
      assert.equal(await input('heartRate').inputValue(), '160');
      assert.deepEqual(differingOffsets(await save(), JOINED), [211, 238, 239]);

      // Stray bytes: the warning opens in full.
      await open('stray', STRAY);
      assert.equal(await page.isVisible('#recording-pick'), false);
      await page.click('#file-warnings-count');
      assert.match(await page.innerText('#file-warnings-text'), /3 stray byte\(s\) at offset 120/);
      assert.deepEqual(await save(), STRAY);

      await open('zero', ZERO_HEADER_CRC);
      assert.deepEqual(await save(), ZERO_HEADER_CRC);

      // Compressed times: shown read-only, and an edit that would move them refused.
      await open('c1', C1);
      await openRecord(3);
      assert.match(await cell('timestamp').innerText(), new RegExp(`^${T0 + 34}\\s+comes from the message header`));
      assert.equal(await input('timestamp').count(), 0);
      await openRecord(0);
      await input('timestamp').fill(String(T0 + 20));
      await input('timestamp').press('Enter');
      assert.match(await page.innerText('#inspector-error'), /would move later records/);
      assert.deepEqual(await save(), C1);
      await open('c2', C2);
      await openRecord(2);
      assert.match(await cell('timestamp').innerText(), new RegExp(`^${T0 + 9}\\b`));
      assert.deepEqual(await save(), C2);

      // A wrong checksum: declining saves nothing, agreeing writes a right one.
      await open('damaged', patch(A, { 118: 0 }));
      await page.click('#save-btn');
      assert.match(await page.innerText('#checksum-ask-text'), /^The checksum of this file did not match/);
      await page.click('#checksum-cancel');
      assert.equal(await page.isVisible('#checksum-ask'), false);
      await page.click('#save-btn');
      assert.deepEqual(await downloaded(() => page.click('#checksum-fix')), A);

      assert.deepEqual(pageErrors, []);
    } finally {
      server.kill();
    }
  },
};
