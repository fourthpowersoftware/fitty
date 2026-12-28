import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc16 } from "../../app/js/crc16.js";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = 8125;
const BASE = `http://127.0.0.1:${PORT}`;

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
  for (let i = 0; i < size; i++) bytes[i] = Math.floor(value / 256 ** i) % 256;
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForServer() {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/index.html`);
      if (res.ok) return;
    } catch {
      // Server not up yet.
    }
    await sleep(100);
  }
  throw new Error(`server did not become ready on port ${PORT}`);
}

async function fieldValue(page, name) {
  return page.evaluate((n) => {
    const rows = [...document.querySelectorAll("#inspector-table-body tr")];
    const row = rows.find((tr) => tr.cells[0]?.textContent.trim() === n);
    if (!row) return null;
    const input = row.querySelector("input.field-input");
    if (input) return input.value;
    const cell = row.cells[2];
    if (!cell) return null;
    const first = cell.firstChild;
    if (first && first.nodeType === Node.TEXT_NODE) {
      return row.cells[2].firstChild.textContent.trim();
    }
    const reason = cell.querySelector(".edit-reason");
    if (reason) {
      return cell.textContent.split(reason.textContent)[0].trim();
    }
    return cell.textContent.trim();
  }, name);
}

async function waitForField(page, name, expected) {
  const deadline = Date.now() + 5000;
  let last = null;
  while (Date.now() < deadline) {
    last = await fieldValue(page, name);
    if (last === expected) return last;
    await sleep(50);
  }
  throw new Error(`field "${name}" did not become "${expected}" (last: ${JSON.stringify(last)})`);
}

async function run(page) {
  let tempDir;
  let server;
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err));
  try {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "t04-bit-packed-"));
    const fixturePath = path.join(tempDir, "activity.fit");
    await fs.writeFile(fixturePath, buildFit([
      { packed: pack8(2500, 32), cap: 1000, power: 250 },
      { packed: pack8(2500, 40), cap: 1200, power: 250 },
    ]));

    server = spawn(process.execPath, ["serve.js", String(PORT)], {
      cwd: rootDir,
      env: {...process.env, PORT: String(PORT) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitForServer();

    await page.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded" });
    await page.setInputFiles("#file-picker", fixturePath);
    await page.waitForSelector('#message-table-body tr[data-type="20"]');
    await page.locator('#message-table-body tr[data-type="20"]').first().click();

    await waitForField(page, "speed", "25");
    assert.equal(await fieldValue(page, "speed"), "25", "first record speed");
    assert.equal(await fieldValue(page, "distance"), "2", "first record distance");
    assert.equal(await fieldValue(page, "accumulatedPower"), "1000", "first record accumulatedPower");

    await page.click("#inspector-next");
    await page.waitForFunction(() => {
      const el = document.querySelector("#inspector-count");
      return el && el.textContent.includes("message 2 of 2");
    });

    await waitForField(page, "distance", "2.5");
    assert.equal(await fieldValue(page, "distance"), "2.5", "second record distance");
    assert.equal(await fieldValue(page, "accumulatedPower"), "1200", "second record accumulatedPower");
    assert.deepEqual(pageErrors, [], "no page errors");
  } finally {
    if (server) server.kill();
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
  }
}

export default { name: "t04-bit-packed (e2e)", needsSample: false, run };