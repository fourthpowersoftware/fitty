/**
 * Small invented FIT files, one per legal shape that a save must return byte for
 * byte (Milestone 10). No real ride is in here, and none may be added.
 *
 * Each was checked against outside readers: Garmin's SDK for A, JOINED and
 * ZERO_HEADER_CRC, fitparse for LONG_HEADER, fitdecode and fitparse for C1 and C2.
 */

import { crc16 } from '../../app/js/crc16.js';

export const hex = (text) => Uint8Array.from(text.match(/../g), (pair) => parseInt(pair, 16));

export const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
};

/** A copy of `bytes` with some bytes replaced: `{ offset: value }`. */
export const patch = (bytes, changes) => {
  const out = Uint8Array.from(bytes);
  for (const [offset, value] of Object.entries(changes)) out[offset] = value;
  return out;
};

/** Offsets at which two byte sequences of one length differ. */
export const differingOffsets = (a, b) => {
  const out = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) out.push(i);
  return out;
};

/** Wrap a data section in a header of `headerSize` bytes and correct checksums. */
export function buildRecording(body, { headerSize = 14, headerCrc = null } = {}) {
  const out = new Uint8Array(headerSize + body.length + 2);
  const view = new DataView(out.buffer);
  out[0] = headerSize;
  out[1] = 0x20;
  view.setUint16(2, 2195, true);
  view.setUint32(4, body.length, true);
  out.set([0x2e, 0x46, 0x49, 0x54], 8);
  if (headerSize >= 14) view.setUint16(12, headerCrc ?? crc16(out, 0, 12), true);
  for (let i = 14; i < headerSize; i++) out[i] = 0xa0 + i;
  out.set(body, headerSize);
  view.setUint16(out.length - 2, crc16(out, 0, out.length - 2), true);
  return out;
}

/** One recording: file_id, then records with heart rates 140, 141, 142. */
export const A = hex(
  '0e02e752680000002e4649546b9c40000000000500010201028402028403048c0404860004ff00' +
  '0100d2040000006db843410000140005fd048603010207028400048501048501006db8438cc800' +
  '00ac8f1c606943b501016db8438dc90000ac8f1c606943b501026db8438eca0000ac8f1c606943b569e2'
);
/** The same with heart rates 150, 151, 152. */
export const A2 = patch(A, { 75: 150, 91: 151, 107: 152, 118: 0x60, 119: 0x46 });
/** Two recordings, end to end. */
export const JOINED = concat(A, A2);
/** A header checksum of 0x0000, which means "not given". */
export const ZERO_HEADER_CRC = patch(A, { 12: 0, 13: 0, 118: 0x51, 119: 0xd4 });
/** A 16-byte header. */
export const LONG_HEADER = patch(
  concat(A.subarray(0, 14), hex('a0a1'), A.subarray(14)),
  { 0: 0x10, 12: 0x43, 13: 0xb4, 120: 0x7f, 121: 0xe7 }
);
/** Three bytes that belong to nothing after the recording. */
export const STRAY = concat(A, hex('010203'));

/** The time base of C1 and C2. */
export const T0 = 0x40000000;
/** Compressed times as in Garmin's example: the second layout has no field 253. */
export const C1 = hex(
  '0e200000210000002e4649545f51400000140002fd0486030102000000004064410000140001030102a565a966a2677d3f'
);
export const C1_TIMES = [0, 5, 9, 34].map((s) => T0 + s);
/** Compressed headers over a layout that lists field 253, so the payload has it too. */
export const C2 = hex(
  '0e2000001e0000002e4649541c05400000140002fd0486030102000000004064850500004065890900004066ab8e'
);
export const C2_TIMES = [0, 5, 9].map((s) => T0 + s);

export const FIXTURES = { A, A2, JOINED, ZERO_HEADER_CRC, LONG_HEADER, STRAY, C1, C2 };
