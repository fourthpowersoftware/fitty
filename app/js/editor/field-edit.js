/**
 * editor/field-edit.js — the T13 targeted field-edit API (T37).
 *
 * Carved out of `app/js/editor.js`: `setField` / `deleteField`
 * (single-field dirty-mark edits) plus their exclusively-owned
 * `INTEGER_TOLERANCE`. Imports the shared wire kernel directly from
 * `./wire.js` (siblings never import the `../editor.js` facade); the
 * `../editor.js` facade re-exports both functions unchanged, so its
 * frozen 7-symbol surface (REFACTOR.md §6) is preserved.
 */

import {
  BT_ENUM, BT_UINT8, BT_SINT8, BT_SINT16, BT_UINT16, BT_SINT32, BT_UINT32,
  BT_STRING, BT_FLOAT32, BT_FLOAT64, BT_UINT8Z, BT_UINT16Z, BT_UINT32Z,
  BT_SINT64, BT_UINT64, BT_UINT64Z, TIMESTAMP_FIELD_NUMBER,
  writeWireValue, readBack, isInvalidSentinel, checkIntWireValue,
  check64WireValue, locateField, applyFieldEdit,
} from './wire.js';
import { firstMovedTime, timeBefore } from '../times.js';

/**
 * FP tolerance for the scale/offset inversion: the product (value + offset) ×
 * scale may carry double-precision error (e.g. 1499.8 × 5 ≈ 7498.9999999999998);
 * we accept it when it is within this RELATIVE distance of an integer.
 */
const INTEGER_TOLERANCE = 1e-9;

/** Width in bytes of a known fixed-width base type, or null if unknown. */
function baseTypeWidth(bt) {
  switch (bt) {
    case BT_ENUM:
    case BT_UINT8:
    case BT_SINT8:
    case BT_UINT8Z:
    case 0x0d: // byte
      return 1;
    case BT_SINT16:
    case BT_UINT16:
    case BT_UINT16Z:
      return 2;
    case BT_SINT32:
    case BT_UINT32:
    case BT_UINT32Z:
    case BT_FLOAT32:
      return 4;
    case BT_FLOAT64:
    case BT_SINT64:
    case BT_UINT64:
    case BT_UINT64Z:
      return 8;
    default:
      return null;
  }
}

/** Refuse edits to multi-element/array (or non-multiple-size) fixed-width fields. */
function assertNotMultiElement(op, fieldNumber, msgIndex, def, size) {
  if (def.baseType === BT_STRING) return;
  const width = baseTypeWidth(def.baseType);
  if (width!== null && size!== width) {
    throw new RangeError(
      `${op}: field ${fieldNumber} in message ${msgIndex} is a multi-element/array field (size ${size} is not the single-element width ${width} for base type 0x${def.baseType.toString(16).padStart(2, '0')}); refusing to edit multi-element fields`
    );
  }
}

/**
 * Refuse a change of a message's time that would move later ones. Records with a
 * compressed header take their time from the message before them (times.js).
 * @param {string} op for the error text.
 * @param {object} fitFile
 * @param {number} msgIndex
 * @param {number} fieldNumber the field about to change.
 * @param {number|null} time its new value; null when it is being cleared.
 */
function assertLaterTimesStay(op, fitFile, msgIndex, fieldNumber, time) {
  const { messages } = fitFile;
  if (fieldNumber !== TIMESTAMP_FIELD_NUMBER) return;
  const previous = typeof time === 'number' ? time : timeBefore(messages, msgIndex);
  const moved = firstMovedTime(messages, msgIndex + 1, previous);
  if (moved >= 0) {
    throw new RangeError(
      `${op}: changing this time would move later records, which count on from it (the first is message ${moved}); nothing was changed`
    );
  }
}

/**
 * Set one field's value in a data message and mark exactly that message
 * dirty.
 *
 * `value` is the DECODED value (what the UI shows / what parse() stored as
 * field.value), i.e. the wire raw after the profile's scale/offset:
 * value = raw/scale − offset. The inversion is raw = (value + offset) × scale;
 * `value` for strings is the string itself (NUL-terminated, 7-bit, padded to
 * the field size).
 *
 * The field is located by wire field NUMBER (`def.number`) — never by profile
 * name — so the call works identically for unknown message types. Only the
 * targeted DataMessage is mutated: its `raw` byte sequence (the field's byte
 * range is replaced, message length unchanged), the target FieldData
 * (rawBytes/rawValue/value — value is null when the new raw is the base
 * type's invalid sentinel, exactly as a re-parse would report), and `dirty =
 * true`. Every other message is untouched.
 *
 * @param {object} fitFile a parsed FitFile (SPEC §5.4).
 * @param {number} msgIndex index into fitFile.messages.
 * @param {number} fieldNumber wire field number (0..255).
 * @param {number|string} value decoded value (number for numeric base types,
 *   string for base type 0x07).
 * @returns {object} the mutated DataMessage.
 * @throws {TypeError} on a missing/malformed fitFile or a non-data message.
 * @throws {RangeError} on out-of-range msgIndex/fieldNumber, an absent
 *   field, a non-editable target (dev-block field, compressed-timestamp
 *   field 253, size-0 field, unknown base type), a non-integer wire
 *   value, a time that later records count on from (SPEC §6.4), an
 *   out-of-range wire value, a 64-bit value beyond safe
 *   integers, a non-finite number, or an over-long / non-7-bit string.
 */
export function setField(fitFile, msgIndex, fieldNumber, value) {
  const { msg, field } = locateField(fitFile, msgIndex, fieldNumber);
  const def = field.def;
  const size = Number.isInteger(def.size) && def.size >= 0 ? def.size : 0;
  if (size === 0) {
    throw new RangeError(`setField: field ${fieldNumber} in message ${msgIndex} has size 0 (variable-length); cannot write`);
  }
  if (msg.compressedTimestamp === true && def.number === TIMESTAMP_FIELD_NUMBER) {
    throw new RangeError(
      `setField: message ${msgIndex} repeats the low 5 bits of its time in its header, so field 253 can't be changed by itself`
    );
  }
  assertNotMultiElement('setField', fieldNumber, msgIndex, def, size);
  const endianness = def.endianness;
  if (endianness !== 'le' && endianness !== 'be') {
    throw new RangeError(`setField: field ${fieldNumber} in message ${msgIndex} has no usable endianness (${String(endianness)})`);
  }

  const bt = def.baseType;
  const scale = typeof def.scale === 'number' ? def.scale : 1;
  const offset = typeof def.offset === 'number' ? def.offset : 0;

  let raw; // wire value: number (8/16/32/float) | bigint (64) | string (0x07)
  if (bt === BT_STRING) {
    if (typeof value !== 'string') {
      throw new RangeError(`setField: field ${fieldNumber} (string) requires a string value, got ${typeof value}`);
    }
    raw = value;
  } else if (bt === BT_SINT64 || bt === BT_UINT64 || bt === BT_UINT64Z) {
    // 64-bit values are exact wire values: accept a bigint, decimal-integer
    // string, or safe-integer number; delegate validation/range to
    // check64WireValue before any scale/offset math. Scale/offset are NOT
    // applied to 64-bit values.
    raw = check64WireValue(bt, value);
  } else {
    if (typeof value!== 'number') {
      throw new RangeError(`setField: field ${fieldNumber} (base 0x${bt.toString(16).padStart(2, '0')}) requires a numeric value, got ${typeof value}`);
    }
    if (!Number.isFinite(value)) {
      throw new RangeError(`setField: field ${fieldNumber} requires a finite number (use deleteField to clear the field), got ${value}`);
    }
    const scaled = (value + offset) * scale;
    if (bt === BT_FLOAT32 || bt === BT_FLOAT64) {
      raw = scaled;
    } else {
      const rounded = Math.round(scaled);
      if (Math.abs(scaled - rounded) > INTEGER_TOLERANCE * Math.max(1, Math.abs(scaled))) {
        throw new RangeError(
          `setField: value ${value} does not map to an integer wire value for field ${fieldNumber} (raw would be ${scaled})`
        );
      }
      raw = checkIntWireValue(bt, rounded);
    }
  }

  const newRaw = new Uint8Array(size);
  writeWireValue(newRaw, 0, bt, raw, endianness, size);
  const newRawValue = readBack(bt, newRaw, endianness);
  const invalid = isInvalidSentinel(bt, newRawValue, newRaw, endianness);
  const decoded = invalid? null : bt === BT_STRING? newRawValue : (bt === BT_SINT64 || bt === BT_UINT64 || bt === BT_UINT64Z)? newRawValue : newRawValue / scale - offset;

  assertLaterTimesStay('setField', fitFile, msgIndex, fieldNumber, decoded);
  applyFieldEdit(fitFile, msgIndex, field, newRaw, newRawValue, decoded);
  return msg;
}

/**
 * Set a field to the FIT reserved (invalid) value for its base type and mark
 * exactly that message dirty:
 *   enum/uint8 0xFF, sint8 0x7F, uint16 0xFFFF, sint16 0x7FFF, uint32
 *   0xFFFFFFFF, sint32 0x7FFFFFFF, uint64 0xFFFFFFFFFFFFFFFF, sint64
 *   0x7FFFFFFFFFFFFFFF, z-types 0, float32/float64 NaN, string → "" (the
 *   field becomes NUL-filled; FIT defines no reserved value for strings —
 *   judgment call, documented in the scratch note).
 *
 * After the edit field.value is null for every numeric base type (the
 * sentinel is invalid per the parser's rule) and "" for strings.
 *
 * @param {object} fitFile a parsed FitFile (SPEC §5.4).
 * @param {number} msgIndex index into fitFile.messages.
 * @param {number} fieldNumber wire field number (0..255).
 * @returns {object} the mutated DataMessage.
 * @throws {TypeError} on a missing/malformed fitFile or a non-data message.
 * @throws {RangeError} on out-of-range msgIndex/fieldNumber, an absent
 *   field, a non-editable target (dev-block field, compressed-timestamp
 *   field 253, size-0 field, byte/unknown base type), or a time that later
 *   records count on from (SPEC §6.4).
 */
export function deleteField(fitFile, msgIndex, fieldNumber) {
  const { msg, field } = locateField(fitFile, msgIndex, fieldNumber);
  const def = field.def;
  const size = Number.isInteger(def.size) && def.size >= 0 ? def.size : 0;
  if (size === 0) {
    throw new RangeError(`deleteField: field ${fieldNumber} in message ${msgIndex} has size 0 (variable-length); cannot write`);
  }
  if (msg.compressedTimestamp === true && def.number === TIMESTAMP_FIELD_NUMBER) {
    throw new RangeError(
      `deleteField: message ${msgIndex} repeats the low 5 bits of its time in its header, so field 253 can't be changed by itself`
    );
  }
  assertNotMultiElement('deleteField', fieldNumber, msgIndex, def, size);
  const endianness = def.endianness;
  if (endianness !== 'le' && endianness !== 'be') {
    throw new RangeError(`deleteField: field ${fieldNumber} in message ${msgIndex} has no usable endianness (${String(endianness)})`);
  }

  const bt = def.baseType;
  let sentinel;
  switch (bt) {
    case BT_ENUM:
    case BT_UINT8:
      sentinel = 0xff;
      break;
    case BT_SINT8:
      sentinel = 0x7f;
      break;
    case BT_SINT16:
      sentinel = 0x7fff;
      break;
    case BT_UINT16:
      sentinel = 0xffff;
      break;
    case BT_SINT32:
      sentinel = 0x7fffffff;
      break;
    case BT_UINT32:
      sentinel = 0xffffffff;
      break;
    case BT_UINT8Z:
    case BT_UINT16Z:
    case BT_UINT32Z:
      sentinel = 0;
      break;
    case BT_SINT64:
      sentinel = 0x7fffffffffffffffn;
      break;
    case BT_UINT64:
      sentinel = 0xffffffffffffffffn;
      break;
    case BT_UINT64Z:
      sentinel = 0n;
      break;
    case BT_FLOAT32:
    case BT_FLOAT64:
      sentinel = NaN;
      break;
    case BT_STRING:
      sentinel = '';
      break;
    default:
      throw new RangeError(
        `deleteField: base type 0x${bt.toString(16).padStart(2, '0')} has no FIT reserved value (byte 0x0d and unknown base types are raw-only, SPEC §8)`
      );
  }

  const newRaw = new Uint8Array(size);
  writeWireValue(newRaw, 0, bt, sentinel, endianness, size);
  const newRawValue = readBack(bt, newRaw, endianness);
  const decoded = isInvalidSentinel(bt, newRawValue, newRaw, endianness) ? null : newRawValue;

  assertLaterTimesStay('deleteField', fitFile, msgIndex, fieldNumber, decoded);
  applyFieldEdit(fitFile, msgIndex, field, newRaw, newRawValue, decoded);
  return msg;
}
