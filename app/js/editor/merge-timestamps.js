/**
 * editor/merge-timestamps.js — the compressed-timestamp side of "Save merge":
 * writing the time of a message with a compressed header, and checking that the
 * times after a change of the message list still hold.
 * `renormalizeCompressedTimestamps` is re-exported by ../editor.js (the frozen
 * §6 surface); the rest is family-internal.
 */

import { isDataMessage, findRegularField, writeWireValue, computeFieldOffsets } from './wire.js';
import {
  TIMESTAMP_FIELD_NUMBER, messageTime, listedTime, resolveTimeOffset, timeBefore,
} from '../times.js';

/**
 * Build the single header byte for a compressed-timestamp data message:
 * `0x80 | ((localType & 3) << 5) | (timeOffset & 0x1f)`. The time offset is
 * the 5-bit value in header bits 0-4 (0..31) and the local type occupies
 * bits 6-5 (0..3).
 * @param {number} timeOffset 5-bit time offset, 0..31
 * @param {number} localType local message type, 0..3
 * @returns {number} the header byte
 */
export function packCompressedTimestamp(timeOffset, localType) {
  if (!Number.isInteger(timeOffset) || timeOffset < 0 || timeOffset > 31) {
    throw new RangeError(`packCompressedTimestamp: timeOffset must be an integer in [0,31], got ${timeOffset}`);
  }
  if (!Number.isInteger(localType) || localType < 0 || localType > 3) {
    throw new RangeError(`packCompressedTimestamp: localType must be an integer in [0,3], got ${localType}`);
  }
  return 0x80 | (localType << 5) | timeOffset;
}

/**
 * Give a message with a compressed header a new time, in the header and in
 * field 253 when it lists one. The caller has checked that the header can hold
 * it: at most 31 seconds after the time before the message.
 * @param {object} msg changed in place and marked dirty.
 * @param {number} time seconds.
 */
export function writeCompressedTime(msg, time) {
  const raw = Uint8Array.from(msg.raw);
  raw[0] = packCompressedTimestamp(time % 32, msg.localType);
  const field = findRegularField(msg, TIMESTAMP_FIELD_NUMBER);
  if (field) {
    const { offsets } = computeFieldOffsets(msg);
    const at = offsets[msg.fields.indexOf(field)];
    writeWireValue(raw, at, field.def.baseType, time, field.def.endianness, field.def.size);
    field.rawBytes = raw.slice(at, at + field.def.size);
    field.rawValue = time;
    field.value = time;
  }
  msg.raw = raw;
  msg.timeOffset = time % 32;
  msg.headerTime = time;
  msg.dirty = true;
}

/**
 * Check that every time that comes from a compressed header still resolves to
 * the same value, after a change of the message list or of an earlier time.
 *
 * Nothing is rewritten, because nothing can be: a header holds the low 5 bits of
 * its message's own time, and those don't change unless the time does. A time
 * that no longer resolves (32 seconds or more after the one now before it, or
 * earlier than it) can't be stored, so the caller must take its change back.
 *
 * @param {object} fitFile a recording (SPEC §5.2) with `messages[]`.
 * @param {number} fromIndex first message index to walk (typically the index
 *   right after the first changed message).
 * @returns {{changed: number, skipped: number, warnings: string[]}} `changed`
 *   is always 0 and stays for callers; `skipped` = messages that never had a
 *   time; `warnings` = a note for each of those.
 * @throws {TypeError} on a missing/malformed fitFile.
 * @throws {RangeError} on an out-of-range fromIndex, or a time that no longer
 *   resolves.
 */
export function renormalizeCompressedTimestamps(fitFile, fromIndex) {
  if (!fitFile || typeof fitFile !== 'object') {
    throw new TypeError('renormalizeCompressedTimestamps: fitFile is required (an object with a messages[] array)');
  }
  if (!Array.isArray(fitFile.messages)) {
    throw new TypeError('renormalizeCompressedTimestamps: fitFile.messages must be an array');
  }
  if (!Number.isInteger(fromIndex) || fromIndex < 0 || fromIndex > fitFile.messages.length) {
    throw new RangeError(`renormalizeCompressedTimestamps: fromIndex ${fromIndex} is out of range [0, ${fitFile.messages.length}]`);
  }

  const warnings = [];
  let skipped = 0;
  let previous = timeBefore(fitFile.messages, fromIndex);
  for (let i = fromIndex; i < fitFile.messages.length; i++) {
    const msg = fitFile.messages[i];
    if (!isDataMessage(msg)) continue; // definitions never carry a time
    if (msg.compressedTimestamp === true && listedTime(msg) === null) {
      if (typeof msg.headerTime !== 'number') {
        skipped++;
        warnings.push(`renormalizeCompressedTimestamps: message ${i} (localType ${msg.localType}) has an unresolvable compressed timestamp (no time before it when the file was read) — bytes left untouched`);
        continue;
      }
      const resolved = resolveTimeOffset(previous, msg.timeOffset);
      if (resolved !== msg.headerTime) {
        throw new RangeError(
          `renormalizeCompressedTimestamps: the time of message ${i} (${msg.headerTime}) can't be kept: its header stores 5 bits, and after ${previous} they would mean ${resolved}`
        );
      }
    }
    previous = messageTime(msg) ?? previous;
  }
  return { changed: 0, skipped, warnings };
}
