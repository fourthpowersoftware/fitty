/**
 * Scalar-decode primitives: the local 64-bit/float64/sint8 readers, FIT
 * null-terminated string decoding, invalid-sentinel detection, and
 * `decodeFieldValue` (base-type switch + profile scale/offset).
 *
 * Carved out of `app/js/parser.js` in T35 (membership map:
 * REFACTOR.md §8.1); `parser.js` remains the permanent facade. Consumed by
 * `data.js` (`parseDataMessage`); only `decodeFieldValue` is exported — the
 * rest are module-private. Note: base-type ids appear here as literal switch
 * cases, so this module consumes none of the mask/arch constants (those stay
 * owned by `definition.js` per §8.1 — nothing duplicated).
 */

import { readU8, readU16, readI16, readU32, readI32, readFloat32 } from '../buffer.js';
import { getFieldInfo } from '../profile.js';

// --- local read helpers (64-bit / float64 / sint8) not in buffer.js -------
function readSInt8(bytes, offset) {
  const v = readU8(bytes, offset);
  return v >= 0x80 ? v - 0x100 : v;
}
function readFloat64(bytes, offset, endian) {
  if (!Number.isInteger(offset) || offset < 0 || offset + 8 > bytes.length) {
    throw new RangeError(`readFloat64: offset ${offset} + 8 exceeds buffer length ${bytes.length}`);
  }
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getFloat64(0, endian === 'le');
}
function readBigUint64(bytes, offset, endian) {
  if (!Number.isInteger(offset) || offset < 0 || offset + 8 > bytes.length) {
    throw new RangeError(`readBigUint64: offset ${offset} + 8 exceeds buffer length ${bytes.length}`);
  }
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getBigUint64(0, endian === 'le');
}
function readBigInt64(bytes, offset, endian) {
  if (!Number.isInteger(offset) || offset < 0 || offset + 8 > bytes.length) {
    throw new RangeError(`readBigInt64: offset ${offset} + 8 exceeds buffer length ${bytes.length}`);
  }
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getBigInt64(0, endian === 'le');
}

/**
 * Decode a base-type 0x07 (string) field from its whole raw byte block as
 * UTF-8, splitting on NUL (0x00) separators and discarding trailing empty
 * segments only. Zero remaining segments yield "", one yields a scalar
 * string, and multiple yield an array of strings.
 *
 * @param {Uint8Array} bytes
 * @returns {string|string[]}
 */
function decodeFitString(bytes) {
  const text = new TextDecoder('utf-8').decode(bytes);
  const parts = text.split('\0');
  while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0];
  return parts;
}

/** Width in bytes of a fixed-width base type, or null for string/unknown. */
function baseTypeWidth(bt) {
  switch (bt) {
    case 0x00: // enum
    case 0x01: // sint8
    case 0x02: // uint8
    case 0x0a: // uint8z
    case 0x0d: // byte
      return 1;
    case 0x03: // sint16
    case 0x04: // uint16
    case 0x0b: // uint16z
      return 2;
    case 0x05: // sint32
    case 0x06: // uint32
    case 0x0c: // uint32z
    case 0x08: // float32
      return 4;
    case 0x09: // float64
    case 0x0e: // sint64
    case 0x0f: // uint64
    case 0x10: // uint64z
      return 8;
    default:
      return null;
  }
}

/** Decode one numeric/enum element of base type `bt` at `offset` in `bytes`. */
function decodeElement(bt, bytes, offset, endian) {
  switch (bt) {
    case 0x00: // enum
    case 0x02: // uint8
    case 0x0a: // uint8z
      return readU8(bytes, offset);
    case 0x01: // sint8
      return readSInt8(bytes, offset);
    case 0x04: // uint16
    case 0x0b: // uint16z
      return readU16(bytes, offset, endian);
    case 0x03: // sint16
      return readI16(bytes, offset, endian);
    case 0x06: // uint32
    case 0x0c: // uint32z
      return readU32(bytes, offset, endian);
    case 0x05: // sint32
      return readI32(bytes, offset, endian);
    case 0x08: // float32
      return readFloat32(bytes, offset, endian);
    case 0x09: // float64
      return readFloat64(bytes, offset, endian);
    case 0x0f: // uint64
    case 0x10: // uint64z
      return readBigUint64(bytes, offset, endian);
    case 0x0e: // sint64
      return readBigInt64(bytes, offset, endian);
    default:
      return null;
  }
}

/**
 * True when `rawValue` is the FIT "invalid" sentinel for base type `bt`.
 *
 * The FIT spec assigns each base type an "invalid" value meaning "not set /
 * not measured": uint8 0xFF, sint8 0x7F, uint16 0xFFFF, sint16 0x7FFF,
 * uint32 0xFFFFFFFF, sint32 0x7FFFFFFF, float NaN, uint64 2^64-1,
 * sint64 2^63-1, enum 0xFF. The "z" (zero) variants — uint8z, uint16z,
 * uint32z, uint64z — use 0 as the invalid sentinel (a raw 0 means "not
 * set"), unlike their non-z siblings. The reference decoder maps an invalid
 * raw value to null and then skips the field in the emitted message; we
 * mirror that observable behaviour.
 *
 * 64-bit types are compared on `rawBytes` (as BigInt) because a Number cannot
 * hold them exactly.
 *
 * @param {number} bt the field's base type.
 * @param {number} rawValue the decoded (unsigned/signed) number.
 * @param {Uint8Array} rawBytes the field's raw bytes (for 64-bit compare).
 * @param {string} endian 'be' or 'le'.
 * @returns {boolean}
 */
function isInvalidRawValue(bt, rawValue, rawBytes, endian) {
  switch (bt) {
    case 0x00: // enum (1 byte)
    case 0x02: // uint8
      return rawValue === 0xff;
    case 0x0a: // uint8z  — 0 is the "not set" sentinel (z = zero invalid)
      return rawValue === 0x00;
    case 0x01: // sint8
      return rawValue === 0x7f;
    case 0x03: // sint16
      return rawValue === 0x7fff;
    case 0x04: // uint16
      return rawValue === 0xffff;
    case 0x0b: // uint16z — 0 is the "not set" sentinel (z = zero invalid)
      return rawValue === 0x0000;
    case 0x05: // sint32
      return rawValue === 0x7fffffff;
    case 0x06: // uint32
      return rawValue === 0xffffffff;
    case 0x0c: // uint32z — 0 is the "not set" sentinel (z = zero invalid)
      return rawValue === 0x00000000;
    case 0x08: // float32
    case 0x09: // float64
      return typeof rawValue === 'number' && Number.isNaN(rawValue);
    case 0x0e: // sint64
      return big64(rawBytes, endian) === 0x7fffffffffffffffn;
    case 0x0f: // uint64
      return big64(rawBytes, endian) === 0xffffffffffffffffn;
    case 0x10: // uint64z — 0 is the "not set" sentinel (z = zero invalid)
      return big64(rawBytes, endian) === 0x0n;
    default:
      return false;
  }
}

/**
 * Read 8 bytes as an unsigned 64-bit BigInt, honouring endianness.
 * @param {Uint8Array} rawBytes exactly 8 bytes.
 * @param {string} endian 'be' or 'le'.
 * @returns {bigint}
 */
function big64(rawBytes, endian) {
  const b = endian === 'le' ? [...rawBytes].reverse() : [...rawBytes];
  let v = 0n;
  for (const byte of b) v = (v << 8n) | BigInt(byte);
  return v;
}

/**
 * Decode a single field's raw bytes into {rawValue, value} according to the
 * field's base type, endianness, and the profile's scale/offset.
 *
 * - `rawValue` = the value BEFORE scale/offset (the raw decoded number, or the
 *   raw byte array / decoded string for non-numeric types).
 * - `value` = the value AFTER scale/offset (for numeric fields): raw/scale −
 *   offset (the standard FIT scale/offset formula). For non-numeric
 *   fields, value === rawValue.
 *
 * @param {number} messageType the global message type (for profile lookup).
 * @param {object} def the field definition ({number, size, baseType, endianness, ...}).
 * @param {Uint8Array} rawBytes the field's raw bytes.
 * @returns {{rawValue: (number|string|Uint8Array|null), value: (number|string|Uint8Array|null)}}
 */
export function decodeFieldValue(messageType, def, rawBytes) {
  const endian = def.endianness;
  const bt = def.baseType;
  const len = rawBytes.length;

  if (bt === 0x07) { // string
    const decoded = decodeFitString(rawBytes);
    return { rawValue: decoded, value: decoded };
  }

  if (bt === 0x0d) { // byte (developer/byte data — keep raw)
    // [non-contract] fallback: a multi-byte all-0xFF byte field is treated
    // as unset (value null) while rawValue keeps the raw bytes; individual
    // 0xFF bytes are never nulled per element.
    const allFF = len > 1 && [...rawBytes].every((b) => b === 0xff);
    return { rawValue: rawBytes, value: allFF? null : rawBytes };
  }

  const width = baseTypeWidth(bt);
  if (width === null) {
    // Unknown base type → keep raw bytes (permissive, SPEC §8).
    return { rawValue: rawBytes, value: rawBytes };
  }

  // Numeric/enum types.
  if (len === 0 || len % width!== 0) {
    return { rawValue: null, value: null };
  }

  const info = getFieldInfo(messageType, def.number);
  const scale = info && typeof info.scale === 'number'? info.scale : 1;
  const off = info && typeof info.offset === 'number'? info.offset : 0;

  if (len === width) {
    const rawValue = decodeElement(bt, rawBytes, 0, endian);
    if (isInvalidRawValue(bt, rawValue, rawBytes, endian)) {
      // Raw value is the FIT "invalid" sentinel: the field is "not set".
      return { rawValue, value: null };
    }
    // 64-bit values stay exact bigints; scale/offset are never applied
    // via Number arithmetic.
    if (bt === 0x0e || bt === 0x0f || bt === 0x10) {
      return { rawValue, value: rawValue };
    }
    return { rawValue, value: (rawValue / scale) - off };
  }

  const count = len / width;
  const rawValue = new Array(count);
  const value = new Array(count);
  let anyValid = false;
  for (let i = 0; i < count; i++) {
    const slice = rawBytes.subarray(i * width, (i + 1) * width);
    const elemRaw = decodeElement(bt, rawBytes, i * width, endian);
    rawValue[i] = elemRaw;
    if (isInvalidRawValue(bt, elemRaw, slice, endian)) {
      value[i] = null;
    } else {
      anyValid = true;
      value[i] = (bt === 0x0e || bt === 0x0f || bt === 0x10)
       ? elemRaw
        : (elemRaw / scale) - off;
    }
  }
  // [non-contract] fallback: when every element is invalid, the whole field
  // is reported as unset (value null) while rawValue keeps the raw array.
  return { rawValue, value: anyValid? value : null };
}
