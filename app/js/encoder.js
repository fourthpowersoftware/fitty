/**
 * Lossless re-encoder (SPEC §5.1, §5.4, §6.7).
 *
 * T09 — lossless round-trip (no edits): `encode(fitFile)` reproduces the
 * original file byte-for-byte for an unedited file, i.e.
 *   `encode(parse(bytes)) === bytes`.
 * T14 — re-encoding dirty (edited) messages: a dirty DataMessage's `raw` bytes
 *   are replaced by a re-encoding from its decoded fields (see
 *   `reEncodeDataMessage` below). The result is byte-identical to the
 *   message's `raw` when the message was produced by `parse` and then edited
 *   via `editor.setField`/`deleteField`, because:
 *     (a) the in-message field layout is walked in the exact same order as
 *         the parser's `parseDataMessage`,
 *     (b) the source of truth for every field is its `rawBytes` (which, for
 *         an edited field, was spliced into `msg.raw` by T13's
 *         `applyFieldEdit`), and
 *     (c) the header byte of a compressed-timestamp message is rebuilt from
 *         its `localType` and `timeOffset`, as the parser read them.
 *
 * Strategy (mirrors the parser's lossless invariant):
 *   1. REBUILD the header (12 bytes, or 14 and up) from `header.{size,
 *      protocolVersion, profileVersion, extra}`, with `dataSize` = the SUM of
 *      every message's `raw` length (never the stored `header.dataSize`), and —
 *      not in 12-byte headers — `dataCrc` = FF01 over the 12 header bytes
 *      (0..11), unless the stored one is 0x0000 ("not given"), which stays.
 *   2. APPEND each message's bytes in file order:
 *        - non-dirty message → its `raw` unchanged (definitions and data
 *          interleaved, exactly as `parse` stored them);
 *        - dirty DataMessage → `reEncodeDataMessage(msg)` (T14).
 *   3. APPEND the recomputed file CRC-16 (FF01 over header + data, i.e.
 *      everything except the final 2 bytes) as u16 LE.
 *   A joined file repeats this for each recording, and stray bytes after the
 *   last one follow unchanged (SPEC §6.8).
 *
 * Why the rebuild is byte-for-byte identical for a well-formed file: the
 * rebuilt 12/14 header bytes equal the original (same size / protocolVersion /
 * profileVersion / dataSize), the recomputed `dataCrc` equals the stored one
 * (the original was correctly formed), and the recomputed file CRC equals the
 * stored one. A file whose stored CRCs are wrong is "corrected" — the output
 * is the canonical form, so a correct round-trip requires a well-formed input.
 *
 * Depends on: buffer (endianness-aware writes), crc16 (FF01 CRC-16), recordings.
 *
 * Protocol reference: the FIT file-header layout and the "recompute CRCs
 * on write" behaviour follow the FIT protocol's file-format definition (see
 * SPEC.md §5.3 and §6.7). For dirty DataMessages we rebuild bytes
 * field-by-field (the FIT profile reference has no lossless re-encoder — it
 * never re-encodes a message that was already parsed).
 */

import { writeU8, writeU16, writeU32 } from './buffer.js';
import { crc16 } from './crc16.js';
import { recordingsOf } from './recordings.js';

/** 14-byte header and longer = carries a 2-byte header CRC (dataCrc). */
const HEADER_SIZE_WITH_CRC = 14;
/** 12-byte header = no header CRC (dataCrc is null). */
const HEADER_SIZE_WITHOUT_CRC = 12;
/** The trailing file CRC is always 2 bytes, little-endian. */
const FILE_CRC_SIZE = 2;
/** The 12 header bytes that precede `dataCrc` (the range it is computed over). */
const HEADER_CRC_INPUT_SIZE = 12;
/** The 4-byte `dataType` marker ".FIT" (0x2E 0x46 0x49 0x54). */
const FIT_DATA_TYPE = [0x2e, 0x46, 0x49, 0x54];
/** Data-message header bit 7 (0x80): compressed-timestamp form. */
const DATA_COMPRESSED_TS_BIT = 0x80;

/**
 * Re-encode one dirty DataMessage (SPEC §5.4, §6.4) from its parsed field
 * data into a fresh byte sequence, mirroring the parser's `parseDataMessage`
 * field walk byte-for-byte:
 *
 *   +0  header byte. Compressed: rebuilt from `localType` and `timeOffset`.
 *       Plain: PRESERVED from msg.raw[0]; its architecture bits are
 *       informational only (the parser reads endianness from the DEFINITION
 *       message), so rebuilding from def.endianness would corrupt the byte
 *       (BE + localType 0 → 0x40, a definition-header byte). A plain message
 *       without msg.raw falls back to its localType.
 *   +1  regular fields, in `definition.fields` order: `field.rawBytes`
 *       unchanged (size 0 emits 0 bytes — the variable-length form; the editor
 *       refuses to write such fields, so a dirty message with a size-0 field
 *       only arises via a pre-set dirty flag). Field 253 is no exception, also
 *       under a compressed header.
 *   +N  developer block (if `definition.developerFields` is non-empty):
 *         each dev field's `rawBytes` unchanged, in `developerFields` order.
 *
 * Why `rawBytes` (not `rawValue`) is the source of truth for every field:
 * 64-bit types have `rawValue` as a Number (lost precision) but `rawBytes`
 * holds the exact wire; developer fields, byte/unknown-base-type fields, and
 * bit-packed parents all store their wire bytes in `rawBytes`. A T13 edit
 * splices the new field raw into `msg.raw` AND sets `field.rawBytes` to the same
 * new bytes, so the rebuilt message is byte-identical to `msg.raw` for a
 * parse-then-edit flow.
 *
 * @param {object} msg a DataMessage (SPEC §5.4):
 *   `{ raw, offset, localType, compressedTimestamp, definition, fields, dirty }`
 *   (+ `timeOffset` when compressed) where `definition` is
 *   `{ endianness, fields, developerFields, ... }`.
 * @returns {Uint8Array} the re-encoded message bytes.
 * @throws {TypeError} when `msg`/`msg.definition`/`msg.fields` is missing.
 * @throws {RangeError} on a `timeOffset` outside [0, 31] or a localType above 3
 *   under a compressed header, or a missing/inconsistent `rawBytes` on any
 *   field (defensive; a parse-produced message never hits this, but a
 *   manually-constructed one may).
 */
export function reEncodeDataMessage(msg) {
  if (!msg || typeof msg !== 'object') {
    throw new TypeError('reEncodeDataMessage: msg is required');
  }
  const def = msg.definition;
  if (!def || !Array.isArray(def.fields)) {
    throw new TypeError('reEncodeDataMessage: msg.definition.fields (array) is required');
  }
  if (!Array.isArray(msg.fields)) {
    throw new TypeError('reEncodeDataMessage: msg.fields (array) is required');
  }
  if (typeof msg.localType !== 'number' || msg.localType < 0 || msg.localType > 0xf) {
    throw new RangeError(`reEncodeDataMessage: msg.localType must be 0..15, got ${msg.localType}`);
  }

  // --- header byte --------------------------------------------------------
  let headerByte;
  if (msg.compressedTimestamp === true) {
    const { localType, timeOffset } = msg;
    if (!Number.isInteger(localType) || localType > 3) {
      throw new RangeError(`reEncodeDataMessage: compressed timestamp localType must be an integer in [0,3], got ${localType}`);
    }
    if (!Number.isInteger(timeOffset) || timeOffset < 0 || timeOffset > 31) {
      throw new RangeError(`reEncodeDataMessage: compressed timestamp timeOffset must be an integer in [0,31], got ${timeOffset}`);
    }
    headerByte = DATA_COMPRESSED_TS_BIT | (localType << 5) | timeOffset;
  } else if (msg.raw && typeof msg.raw.length === 'number' && msg.raw.length >= 1) {
    headerByte = msg.raw[0];
  } else {
    headerByte = msg.localType & 0x0f;
  }

  // --- compute the total message length (walk, mirroring parseDataMessage)
  const sizeOf = (d) => (Number.isInteger(d.size) && d.size >= 0 ? d.size : 0);
  let totalLen = 1; // header byte
  for (const fdef of def.fields) totalLen += sizeOf(fdef);
  if (Array.isArray(def.developerFields)) {
    for (const ddef of def.developerFields) totalLen += sizeOf(ddef);
  }
  // Sanity: for a parse-produced message, this must equal msg.raw.length.
  // (The editor T13 keeps the message byte-length unchanged across an edit.)
  if (msg.raw && typeof msg.raw.length === 'number' && msg.raw.length !== totalLen) {
    throw new RangeError(
      `reEncodeDataMessage: field walk ends at ${totalLen} bytes but msg.raw is ${msg.raw.length}; message layout is inconsistent (refusing to emit)`
    );
  }

  // --- allocate and fill --------------------------------------------------
  const out = new Uint8Array(totalLen);
  out[0] = headerByte;
  let pos = 1;

  // The parser's parseDataMessage pushes regular fields in definition.fields
  // order (dev fields appended after), so the i-th regular def corresponds
  // to msg.fields[i] for i < def.fields.length, and the i-th dev def to
  // msg.fields[def.fields.length + i].
  for (let i = 0; i < def.fields.length; i++) {
    const fdef = def.fields[i];
    const field = msg.fields[i];
    if (!field || !field.rawBytes) {
      throw new RangeError(`reEncodeDataMessage: msg.fields[${i}] is missing or has no rawBytes (field ${fdef.number})`);
    }
    const size = sizeOf(fdef);
    if (size === 0) {
      // Variable-length field: emits no bytes (the parser stores rawBytes
      // empty and rawValue null for these; the editor T13 refuses to write
      // them, so a dirty message with a size-0 field only arises via a
      // pre-set dirty flag on an unedited field).
      continue;
    }
    // Emit `field.rawBytes` unchanged. The length must match `size`.
    const rb = field.rawBytes;
    if (typeof rb.length !== 'number' || rb.length !== size) {
      throw new RangeError(
        `reEncodeDataMessage: field ${fdef.number} rawBytes length ${rb.length} != definition size ${size}`
      );
    }
    out.set(rb, pos);
    pos += size;
  }

  // --- developer block (after the regular fields, in developerFields order)
  if (Array.isArray(def.developerFields)) {
    const devStartIdx = def.fields.length;
    for (let i = 0; i < def.developerFields.length; i++) {
      const ddef = def.developerFields[i];
      const field = msg.fields[devStartIdx + i];
      if (!field || !field.rawBytes) {
        throw new RangeError(`reEncodeDataMessage: dev field ${ddef.number} is missing rawBytes (msg.fields[${devStartIdx + i}])`);
      }
      const size = sizeOf(ddef);
      if (size === 0) continue;
      const rb = field.rawBytes;
      if (typeof rb.length !== 'number' || rb.length !== size) {
        throw new RangeError(
          `reEncodeDataMessage: dev field ${ddef.number} rawBytes length ${rb.length} != definition size ${size}`
        );
      }
      out.set(rb, pos);
      pos += size;
    }
  }

  // pos must equal totalLen (defensive; the walk is deterministic).
  if (pos !== totalLen) {
    throw new RangeError(`reEncodeDataMessage: internal: filled ${pos} bytes, expected ${totalLen}`);
  }
  return out;
}

/**
 * Encode a parsed FitFile back into file bytes (SPEC §5.1, §5.4).
 *
 * For an unedited file (`encode(parse(bytes))`) the result is `bytes`
 * byte-for-byte: the header is rebuilt from its fields (with `dataSize`
 * recomputed as the sum of message raw lengths, and `dataCrc` recomputed for
 * 14-byte headers), every non-dirty message's `raw` is emitted unchanged in
 * file order, and the file CRC-16 is recomputed and appended.
 *
 * For a file with dirty DataMessages (T14), each dirty message is re-encoded
 * from its decoded fields via `reEncodeDataMessage`; the header's `dataSize`
 * is still the sum of the (re-encoded) message lengths. The result equals
 * the original file with each dirty message's byte range replaced by its
 * re-encoding, and the trailing file CRC recomputed. For a parse-then-edit
 * flow (T13), the re-encoding is byte-identical to the message's `raw`, so
 * the output equals `buildEditedFileBytes(original, msg)` from the T13 test.
 *
 * @param {object} fitFile a parsed FitFile (SPEC §5.4):
 *   `{ raw, header, messages, fileCrc, warnings }` where `header` is
 *   `{ size, protocolVersion, profileVersion, dataSize, dataCrc, extra? }` and
 *   `messages` is the in-order array of Definition/Data messages, each carrying
 *   its exact `raw` bytes and a (possibly absent) `dirty` flag.
 * @returns {Uint8Array} the encoded file bytes (header + data + file CRC).
 * @throws {TypeError} on a missing/malformed `fitFile`, `header`, or `messages`,
 *   a message without a usable `raw` byte sequence, or a dirty message whose
 *   re-encoding fails input validation (reEncodeDataMessage).
 * @throws {RangeError} on an invalid `header.size` (not 12, nor 14 and up), an
 *   out-of-range `protocolVersion`/`profileVersion`, a dirty message that is
 *   not a DataMessage, or a dirty message with an inconsistent field layout
 *   (from reEncodeDataMessage).
 */
export function encode(fitFile) {
  if (!fitFile || typeof fitFile !== 'object') {
    throw new TypeError('encode: fitFile is required');
  }
  const parts = recordingsOf(fitFile).map(encodeRecording);
  if (fitFile.strayBytes) parts.push(fitFile.strayBytes.bytes);
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

/** Encode one recording: its header, messages and checksum. */
function encodeRecording(recording) {
  // --- input guard ---------------------------------------------------------
  const { header, messages } = recording;
  if (!header || typeof header.size !== 'number') {
    throw new TypeError('encode: fitFile.header (with a numeric .size) is required');
  }
  if (!Array.isArray(messages)) {
    throw new TypeError('encode: fitFile.messages must be an array');
  }

  const headerSize = header.size;
  if (headerSize !== HEADER_SIZE_WITHOUT_CRC && !(Number.isInteger(headerSize) && headerSize >= HEADER_SIZE_WITH_CRC && headerSize <= 255)) {
    throw new RangeError(
      `encode: invalid headerSize ${headerSize} (must be ${HEADER_SIZE_WITHOUT_CRC}, or ${HEADER_SIZE_WITH_CRC} and up)`
    );
  }
  if (!Number.isInteger(header.protocolVersion) || header.protocolVersion < 0 || header.protocolVersion > 255) {
    throw new RangeError(`encode: header.protocolVersion must be 0..255, got ${header.protocolVersion}`);
  }
  if (!Number.isInteger(header.profileVersion) || header.profileVersion < 0 || header.profileVersion > 65535) {
    throw new RangeError(
      `encode: header.profileVersion must be 0..65535, got ${header.profileVersion}`
    );
  }

  // --- gather the data section: every non-dirty message's raw, in file order
  // `dataSize` is the SUM of the emitted raw lengths — this is the value the
  // rebuilt header carries (SPEC §6.1: dataSize = bytes between header and CRC).
  const body = [];
  let dataBytes = 0;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') {
      throw new TypeError(`encode: messages[${i}] is missing or not an object`);
    }
    let raw;
    if (msg.dirty) {
      // T14: re-encode the dirty DataMessage from its decoded fields.
      // The result is byte-identical to msg.raw for a parse-then-edit flow
      // (T13 splices the new field raw into msg.raw AND updates rawBytes).
      const kind = msg.kind || (Array.isArray(msg.fields) ? 'data' : 'definition');
      if (kind !== 'data') {
        throw new RangeError(
          `encode: messages[${i}] is dirty but is not a DataMessage (kind=${kind}); only data messages are editable (T13/T14)`
        );
      }
      raw = reEncodeDataMessage(msg);
    } else {
      raw = msg.raw;
    }
    if (!raw || typeof raw.length !== 'number') {
      throw new TypeError(`encode: messages[${i}].raw is missing or not a byte sequence`);
    }
    body.push(raw);
    dataBytes += raw.length;
  }

  // --- allocate: header + data + 2-byte file CRC ---------------------------
  const totalSize = headerSize + dataBytes + FILE_CRC_SIZE;
  const out = new Uint8Array(totalSize);

  // --- rebuild the header (12, or 14 and up) --------------------------------------
  writeU8(out, 0, headerSize); //                 +0  headerSize
  writeU8(out, 1, header.protocolVersion); //      +1  protocolVersion
  writeU16(out, 2, header.profileVersion, 'le'); // +2  profileVersion (u16 LE)
  writeU32(out, 4, dataBytes, 'le'); //            +4  dataSize (u32 LE, recomputed)
  for (let i = 0; i < FIT_DATA_TYPE.length; i++) { // +8  ".FIT"
    out[8 + i] = FIT_DATA_TYPE[i];
  }
  if (headerSize >= HEADER_SIZE_WITH_CRC) {
    // +12 dataCrc = FF01 over the 12 header bytes (0..11), u16 LE. A stored
    // 0x0000 means "not given" and stays, whatever was edited.
    const dataCrc = header.dataCrc === 0 ? 0 : crc16(out, 0, HEADER_CRC_INPUT_SIZE);
    writeU16(out, 12, dataCrc, 'le');
    // +14 whatever a longer header carries, unchanged.
    if (header.extra) out.set(header.extra, HEADER_SIZE_WITH_CRC);
  }

  // --- append each message's raw unchanged, in file order -------------------
  let pos = headerSize;
  for (const raw of body) {
    out.set(raw, pos);
    pos += raw.length;
  }

  // --- append the recomputed file CRC (FF01 over header + data) ------------
  // Everything except the final 2 bytes. (crc16 is computed over the same range
  // the reference `crc16File` uses, so a correct input round-trips byte-for-byte.)
  const fileCrc = crc16(out, 0, totalSize - FILE_CRC_SIZE);
  writeU16(out, totalSize - FILE_CRC_SIZE, fileCrc, 'le');

  return out;
}