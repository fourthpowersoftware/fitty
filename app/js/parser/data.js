/**
 * Data-message framing concern: header-byte predicates, compressed-timestamp
 * reading, `parseDataMessage`, and bit-packed component expansion.
 *
 * Carved out of `app/js/parser.js` in T35 (membership map:
 * REFACTOR.md §8.1); `parser.js` remains the permanent facade. Original
 * task history for this concern:
 *   T07 — data messages (compressed timestamps, bit-packing) via
 *   `parseDataMessage`.
 *
 * Imports the shared framing bits from `definition.js` (DEF_HEADER_BIT,
 * LOCAL_TYPE_MASK) and the scalar decoder from `values.js`
 * (decodeFieldValue) — single-owner rule, REFACTOR.md §3 D1.
 */

import { DEF_HEADER_BIT, LOCAL_TYPE_MASK } from './definition.js';
import { decodeFieldValue } from './values.js';
import { TIMESTAMP_FIELD_NUMBER, resolveTimeOffset } from '../times.js';

// ===========================================================================
// Data message (SPEC §6.2, §6.4, §6.5, §8; FIT protocol data-message format —
// header framing, raw field values, component expansion, scale/offset application)
// ===========================================================================
// A data message header byte: bit 7 = compressed-timestamp, bits 6–5 =
// architecture (0 LE / 1 BE) for plain headers, bits 0–3 = local message
// type. For compressed headers (bit 7 set) bits 6–5 are the local type and
// bits 0–4 are the 5-bit time offset, with no architecture field. Bit 6 set
// with bit 7 clear is a definition message, handled by T06.
const COMPRESSED_TS_BIT = 0x80;
/** Right-shift to reach the architecture field (bits 6–5). */
const ARCH_SHIFT = 5;
/** Mask for the two-bit architecture field. */
const ARCH_MASK = 0x03;
/**
 * True when the byte is a data-message header (bit 6 clear). Covers BOTH
 * plain data (bit 7 clear) and compressed-timestamp data (bit 7 set) — both
 * are data messages. Bit 6 set is a definition message (NOT data).
 *
 * @param {number} byte
 * @returns {boolean}
 */
export function isDataMessageByte(byte) {
  return Number.isInteger(byte) && byte >= 0 && byte <= 0xff &&
    ((byte & COMPRESSED_TS_BIT)!== 0 || (byte & DEF_HEADER_BIT) === 0);
}

/**
 * True when the byte is a compressed-timestamp data-message header: bit 7 set
 * AND bit 6 clear. (Bit 7 set + bit 6 set is still compressed data, NOT a
 * definition — handled here and excluded from definitions in T06.)
 *
 * @param {number} byte
 * @returns {boolean}
 */
export function isCompressedTimestampByte(byte) {
  return Number.isInteger(byte) && byte >= 0 && byte <= 0xff &&
    (byte & COMPRESSED_TS_BIT) === COMPRESSED_TS_BIT;
}

/**
 * Decode a data-message header byte into its fields.
 *
 * @param {number} byte header byte (0..255).
 * @returns {{compressedTimestamp: boolean, architecture: number, localType: number}}
 *   compressedTimestamp = bit 7; architecture = bits 6–5 (0 LE / 1 BE);
 *   localType = bits 0–3.
 * @throws {RangeError} if byte is not an integer in [0,255].
 */
export function decodeMessageHeaderByte(byte) {
  if (!Number.isInteger(byte) || byte < 0 || byte > 0xff) {
    throw new RangeError(`decodeMessageHeaderByte: byte must be an integer in [0,255], got ${byte}`);
  }
  if ((byte & COMPRESSED_TS_BIT)!== 0) {
    return {
      compressedTimestamp: true,
      localType: (byte >> 5) & 0x03,
      timeOffset: byte & 0x1f,
    };
  }
  return {
    compressedTimestamp: false,
    architecture: (byte >> ARCH_SHIFT) & ARCH_MASK,
    localType: byte & LOCAL_TYPE_MASK,
  };
}

/**
 * Read a compressed timestamp header at `offset` (header-only Garmin wire
 * model): the 5-bit time offset lives in header bits 0-4 and the 2-bit
 * local message type in bits 6-5. No following timestamp bytes exist.
 * `tsFieldSize` and `warnings` are accepted for frozen-export compatibility
 * and ignored.
 *
 * @param {Uint8Array} bytes
 * @param {number} offset index of the header byte.
 * @returns {{seconds: number, size: number, bits: number, rawBytes: Uint8Array, localType: number, timeOffset: number}}
 * @throws {RangeError} on bad bytes/offset or a non-compressed header byte.
 */
export function readCompressedTimestamp(bytes, offset, tsFieldSize, warnings) {
  if (!bytes || typeof bytes.length!== 'number') {
    throw new RangeError('readCompressedTimestamp: bytes (Uint8Array) is required');
  }
  if (!Number.isInteger(offset) || offset < 0 || offset >= bytes.length) {
    throw new RangeError(`readCompressedTimestamp: offset must be an integer in [0, ${bytes.length}), got ${offset}`);
  }
  const headerByte = bytes[offset];
  if (!Number.isInteger(headerByte) || (headerByte & COMPRESSED_TS_BIT) === 0) {
    throw new RangeError(`readCompressedTimestamp: header byte at offset ${offset} is not a compressed-timestamp header`);
  }
  const timeOffset = headerByte & 0x1f;
  return {
    seconds: timeOffset,
    size: 0,
    bits: 5,
    rawBytes: new Uint8Array(0),
    localType: (headerByte >> 5) & 0x03,
    timeOffset,
  };
}

/**
 * Parse ONE data message (plain or compressed-timestamp) located at `offset`.
 *
 * The caller must supply the matching `definition` (from T06
 * `parseDefinitionMessage`) for this message's localType. Fields are decoded in
 * wire order using the definition's field list. A compressed-timestamp message
 * carries the low 5 bits of its time in header bits 0–4, resolved here against
 * `ctx.timeFromEpoch` — the BASE timestamp for this message (see below). That
 * time is no field of the message: the payload holds exactly the fields its
 * definition lists, field 253 included when it is one of them (SPEC §6.4).
 *
 * Trailing developer-field data (when the definition carries a developer block)
 * is consumed so the caller's position stays aligned; it is kept as raw bytes
 * (SPEC §8: never re-derive developer data).
 *
 * @param {Uint8Array} bytes the buffer (whole file or a slice) containing the message.
 * @param {number} offset index of the message's header byte.
 * @param {object} definition a parsed DefinitionMessage (T06) with `fields[]`.
 * @param {object} [ctx] { timeFromEpoch?: number|null, warnings?: string[], seen?: object }.
 *   timeFromEpoch = the BASE timestamp (epoch seconds) this message's
 *   compressed offset resolves against. parse() threads the previous
 *   message's resolvable timestamp as the base (T23 chain semantics), so the
 *   name is historical — this function
 *   only ever sees "the base for THIS message". null = no base known yet →
 *   the resolved value is null (+ warning). warnings = a list to collect
 *   permissive-decode warnings into. seen = notes shared by the calls for one
 *   recording, so a problem with its header times is reported once, not per
 *   message.
 * @returns {object} the SPEC §5.4 DataMessage:
 *   { raw, offset, localType, compressedTimestamp, definition, fields, dirty },
 *   plus `timeOffset` and `headerTime` (see times.js) under a compressed header.
 *   `fields` is the array of FieldData {index, def, rawBytes, rawValue, value}
 *   in wire order (developer fields appended last, marked isDeveloper: true).
 *   `dirty` is always false (the parser never mutates a parsed message).
 * @throws {RangeError} on bad bytes/offset, a missing definition, or a
 *   short buffer (declared field/developer bytes run past the end).
 */
export function parseDataMessage(bytes, offset, definition, ctx) {
  if (!bytes || typeof bytes.length !== 'number') {
    throw new RangeError('parseDataMessage: bytes (Uint8Array) is required');
  }
  if (!Number.isInteger(offset) || offset < 0 || offset >= bytes.length) {
    throw new RangeError(`parseDataMessage: offset ${offset} is outside [0, ${bytes.length - 1}]`);
  }
  if (!definition || !Array.isArray(definition.fields)) {
    throw new RangeError('parseDataMessage: a parsed DefinitionMessage (with fields[]) is required');
  }
  const context = ctx || {};
  const warnings = Array.isArray(context.warnings) ? context.warnings : [];
  const timeFromEpoch = context.timeFromEpoch;

  const header = decodeMessageHeaderByte(bytes[offset]);
  const localType = header.localType;
  const compressed = header.compressedTimestamp;

  let pos = offset + 1; // skip the 1-byte header
  const fields = [];

  for (let i = 0; i < definition.fields.length; i++) {
    const def = definition.fields[i];
    let rawBytes;
    let rawValue;
    let value;

    const size = Number.isInteger(def.size) && def.size >= 0 ? def.size : 0;
    if (size === 0) {
      rawBytes = new Uint8Array(0);
      rawValue = null;
      value = null;
      warnings.push(`parseDataMessage: field ${def.number} (localType ${localType}) has size 0 (variable-length); stored as empty raw bytes (offset ${offset})`);
    } else {
      if (pos + size > bytes.length) {
        throw new RangeError(`parseDataMessage: field ${def.number} at offset ${pos} needs ${size} bytes but buffer ends at ${bytes.length}`);
      }
      rawBytes = bytes.slice(pos, pos + size);
      const decoded = decodeFieldValue(definition.messageType, def, rawBytes);
      rawValue = decoded.rawValue;
      value = decoded.value;
      if (size > 0 && decoded.rawValue === null && decoded.value === null) {
        warnings.push(`parseDataMessage: field ${def.number} (localType ${localType}) size ${size} is not a multiple of base type 0x${def.baseType.toString(16)} width; stored as null, raw bytes preserved (offset ${offset})`);
      }
    }
    pos += size;

    fields.push({ index: i, def, rawBytes, rawValue, value });
  }

  // Consume trailing developer-field data (keeps the walk aligned; resolved
  // via ctx.fieldDescriptions when a matching 206 description was seen).
  if (Array.isArray(definition.developerFields) && definition.developerFields.length > 0) {
    for (const devDef of definition.developerFields) {
      const size = Number.isInteger(devDef.size) && devDef.size >= 0 ? devDef.size : 0;
      if (pos + size > bytes.length) {
        throw new RangeError(`parseDataMessage: developer field ${devDef.number} at offset ${pos} needs ${size} bytes but buffer ends at ${bytes.length}`);
      }
      const devRaw = bytes.slice(pos, pos + size);
      const descriptions = ctx && ctx.fieldDescriptions;
      const developerDataIndex = devDef.developerDataIndex!== undefined && devDef.developerDataIndex!== null? devDef.developerDataIndex : devDef.index;
      const description = size > 0 && descriptions instanceof Map && developerDataIndex!== undefined && developerDataIndex!== null
      ? descriptions.get(`${developerDataIndex}:${devDef.number}`)
        : undefined;
      if (description && Number.isFinite(description.baseType)) {
        const decoded = decodeFieldValue(-1, {
          number: devDef.number,
          size: devDef.size,
          baseType: description.baseType,
          endianness: definition.endianness,
        }, devRaw);
        if (size > 0 && decoded.rawValue === null && decoded.value === null) {
          warnings.push(`parseDataMessage: developer field ${devDef.number} (localType ${localType}) size ${size} is not a multiple of base type 0x${description.baseType.toString(16)} width; stored as null, raw bytes preserved (offset ${offset})`);
        }
        fields.push({
          index: fields.length,
          def: devDef,
          rawBytes: devRaw,
          rawValue: decoded.rawValue,
          value: decoded.value,
          isDeveloper: true,
          baseType: description.baseType,
          fieldName: description.fieldName!== undefined && description.fieldName!== null? description.fieldName : null,
          units: description.units!== undefined && description.units!== null? description.units : null,
          description: {
            developerDataIndex: description.developerDataIndex,
            fieldDefinitionNumber: description.fieldDefinitionNumber,
            baseType: description.baseType,
            fieldName: description.fieldName!== undefined && description.fieldName!== null? description.fieldName : null,
            units: description.units!== undefined && description.units!== null? description.units : null,
            scale: description.scale!== undefined && description.scale!== null? description.scale : null,
            offset: description.offset!== undefined && description.offset!== null? description.offset : null,
          },
        });
      } else {
        fields.push({ index: fields.length, def: devDef, rawBytes: devRaw, rawValue: devRaw, value: devRaw, isDeveloper: true });
      }
      pos += size;
    }
  }

  const raw = bytes.slice(offset, pos);
  const msg = {
    raw,
    offset,
    localType,
    compressedTimestamp: compressed,
    definition,
    fields,
    dirty: false,
  };
  if (compressed) {
    msg.timeOffset = header.timeOffset;
    msg.headerTime = resolveTimeOffset(timeFromEpoch, header.timeOffset);
    warnAboutHeaderTime(msg, warnings, context.seen || {});
  }
  return msg;
}

/** Report a header time that can't be worked out, or that the message contradicts. */
function warnAboutHeaderTime(msg, warnings, seen) {
  const field = msg.fields.find((f) => !f.isDeveloper && f.def.number === TIMESTAMP_FIELD_NUMBER);
  const listed = field && Number.isFinite(field.value) ? field.value : null;
  if (listed === null) {
    if (msg.headerTime === null && !seen.noTime) {
      seen.noTime = true;
      warnings.push(`parseDataMessage: compressed timestamp at offset ${msg.offset} (localType ${msg.localType}) but no prior time is known; such messages have no time`);
    }
    return;
  }
  const agrees = msg.headerTime === null ? listed % 32 === msg.timeOffset : listed === msg.headerTime;
  if (!agrees && !seen.disagree) {
    seen.disagree = true;
    warnings.push(`parseDataMessage: the message at offset ${msg.offset} (localType ${msg.localType}) lists the time ${listed}, but its header says ${msg.headerTime ?? `one ending in ${msg.timeOffset}`}; the listed time is used`);
  }
}

/**
 * Expand a bit-packed parent field's value into its component sub-fields.
 *
 * Component expansion per the FIT protocol: the parent's decoded numeric
 * value is read LSB-first (bit 0 = LSB of the value)
 * and each component j takes `components[j].bits` bits starting at the running
 * bit offset. Each component's value is then scaled by the PARENT's
 * per-component scale/offset: value = extracted/scale − offset (defaults
 * scale 1, offset 0).
 *
 * This is the generic, spec-agnostic form: the caller supplies the component
 * spec (our minimal T04 profile carries no components/bits arrays, so real
 * files must pass the spec explicitly — see the scratch note in
 * scratch/t07-data.md).
 *
 * @param {number} parentValue the parent field's decoded numeric value.
 * @param {object} componentSpec { components: [{ fieldNumber, bits, scale, offset }] }
 *   `bits` is the width in bits (1..64); `scale`/`offset` are the parent's
 *   per-component scale/offset (default 1/0 when omitted).
 * @returns {Array<{fieldNumber, bits, rawValue, value}>} one entry per
 *   component, in spec order. `rawValue` = the extracted bits (before the
 *   parent's scale/offset), `value` = rawValue/scale − offset.
 * @throws {RangeError} on a non-finite parent, a bad/empty component spec,
 *   or components exceeding 64 bits.
 */
export function expandBitPackedComponents(parentValue, componentSpec) {
  if (typeof parentValue !== 'number' || !Number.isFinite(parentValue)) {
    throw new RangeError(`expandBitPackedComponents: parentValue must be a finite number, got ${parentValue}`);
  }
  if (!componentSpec || !Array.isArray(componentSpec.components) || componentSpec.components.length === 0) {
    throw new RangeError('expandBitPackedComponents: componentSpec.components (non-empty array) is required');
  }
  const truncated = Math.trunc(parentValue);
  if (!Number.isSafeInteger(truncated)) {
    throw new RangeError(`expandBitPackedComponents: parentValue must be a safe integer, got ${parentValue}`);
  }
  const parentBits = BigInt.asUintN(64, BigInt(truncated));
  const out = [];
  let startBit = 0n;
  for (const comp of componentSpec.components) {
    const bits = comp.bits;
    if (!Number.isInteger(bits) || bits < 1 || bits > 64) {
      throw new RangeError(`expandBitPackedComponents: component.bits must be an integer in [1,64], got ${bits}`);
    }
    if (startBit + BigInt(bits) > 64n) {
      throw new RangeError(`expandBitPackedComponents: components exceed 64 bits (startBit ${startBit}, bits ${bits})`);
    }
    const mask = (1n << BigInt(bits)) - 1n;
    const extractedBigInt = (parentBits >> startBit) & mask;
    if (extractedBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError(`expandBitPackedComponents: component ${comp.fieldNumber} value exceeds Number.MAX_SAFE_INTEGER`);
    }
    const extracted = Number(extractedBigInt);
    const scale = Number.isFinite(comp.scale) ? comp.scale : 1;
    const off = Number.isFinite(comp.offset) ? comp.offset : 0;
    const value = (extracted / scale) - off;
    out.push({ fieldNumber: comp.fieldNumber, bits, rawValue: extracted, value });
    startBit += BigInt(bits);
  }
  return out;
}
