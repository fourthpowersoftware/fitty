/**
 * T44 (REFACTOR.md §8.5 Phase B) — pure field-inspector leaf, extracted
 * UNCHANGED from ui.js (D1; comments travel): the T12 inspector data builder
 * plus its exclusively-owned private helpers (inspectorValue,
 * resolveDeveloperVendor, resolveDeveloperUnit — traced: their only callers
 * were inside buildInspectorData). Imports: getFieldInfo via the ../profile.js
 * facade (§9); bytesToHex/hex2 from sibling ./format.js (T43).
 * buildInspectorData is re-exported through the ui.js facade, which keeps the
 * frozen §6 surface unchanged (D3); the private helpers are NOT exported.
 */

import { getFieldInfo } from '../profile.js';
import { bytesToHex, hex2 } from './format.js';
import { expandBitPackedComponents } from '../parser.js';
import { readBits } from '../buffer.js';
import { TIMESTAMP_FIELD_NUMBER, listedTime } from '../times.js';


// --- T12: field inspector (pure, Node-testable) -----------------------------

/**
 * Display string for a decoded field value (T12).
 * - finite number → String(value);
 * - string → as-is (may be empty; the UI renders "" as "—");
 * - null/undefined (invalid sentinel, size-0 field) → "—";
 * - Uint8Array (base 0x0d byte, unknown base types, developer fields) →
 *   "—" ("raw only": only the Raw column carries the hex);
 * - anything else → "—".
 * @param {*} value
 * @returns {string}
 */
function inspectorValue(value) {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'bigint') return String(value);
  if (Array.isArray(value)) {
    return value.map((elem) => {
      if (typeof elem === 'bigint') return String(elem);
      if (typeof elem === 'number') return Number.isFinite(elem)? String(elem) : '—';
      if (typeof elem ==='string') return elem;
      return '—';
    }).join(', ');
  }
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '—';
  return '—';
}

/**
 * Resolve the vendor of a developer field (T12).
 *
 * Mirrors the FIT profile reference's #addDeveloperDataIdToProfile: developer-data-id
 * (207) DATA messages are keyed by their developerDataIndex (field 3); the
 * vendor is the u16 little-endian value of the developerId (field 0, 2
 * bytes) of the matching message. Unresolvable (no fitFile, no matching 207
 * message, or that message carries no developerId field) → 0x0000.
 *
 * @param {object|null} fitFile
 * @param {number} developerDataIndex
 * @returns {number} vendor, 0..0xFFFF
 */
function resolveDeveloperVendor(fitFile, developerDataIndex) {
  if (!fitFile || !Array.isArray(fitFile.messages) || !Number.isInteger(developerDataIndex)) {
    return 0x0000;
  }
  for (const msg of fitFile.messages) {
    if (!msg || msg.kind !== 'data' || !msg.definition || msg.definition.messageType !== 207) {
      continue;
    }
    const idxField = msg.fields.find((f) => f && f.def && f.def.number === 3 && !f.isDeveloper);
    if (!idxField || idxField.value !== developerDataIndex) continue;
    const idField = msg.fields.find((f) => f && f.def && f.def.number === 0 && !f.isDeveloper);
    if (idField && idField.rawBytes && idField.rawBytes.length >= 2) {
      return (idField.rawBytes[0] | (idField.rawBytes[1] << 8)) & 0xffff;
    }
    return 0x0000; // matching message found, but it declares no developerId
  }
  return 0x0000;
}

/**
 * Resolve the unit of a developer field from fieldDescription (206) data
 * messages (T12): the message whose developerDataIndex (field 0) equals the
 * dev field's index AND whose fieldDefinitionNumber (field 1) equals the dev
 * field's number provides its units (field 8, a string). No match → "".
 *
 * @param {object|null} fitFile
 * @param {number} developerDataIndex
 * @param {number} fieldNumber
 * @returns {string}
 */
function resolveDeveloperUnit(fitFile, developerDataIndex, fieldNumber) {
  if (!fitFile || !Array.isArray(fitFile.messages) || !Number.isInteger(developerDataIndex)) {
    return '';
  }
  for (const msg of fitFile.messages) {
    if (!msg || msg.kind !== 'data' || !msg.definition || msg.definition.messageType !== 206) {
      continue;
    }
    const get = (num) => {
      const f = msg.fields.find((x) => x && x.def && x.def.number === num && !x.isDeveloper);
      return f ? f.value : undefined;
    };
    if (get(0) !== developerDataIndex || get(1) !== fieldNumber) continue;
    const units = get(8);
    return typeof units === 'string' ? units : '';
  }
  return '';
}

/**
 * Pure field-inspector data builder (no DOM) (T12).
 *
 * One row per field of `dataMessage`, in wire order (developer fields last —
 * exactly the parser's `fields` order):
 *
 *   { name, raw, value, unit }   — all four are strings.
 *
 *   name   : regular field — the profile.js field name, or `field 0xNN`
 *            (field number as 2-digit uppercase hex) when not covered.
 *            developer field — `vendor:0x%04X index N` (see
 *            resolveDeveloperVendor), where N is the field's
 *            developerDataIndex.
 *   raw    : the field's rawBytes as space-separated uppercase hex
 *            (e.g. "45 6F 4D 54"); "" for a zero-length field.
 *   value  : the decoded value — numbers/strings as-is (see
 *            inspectorValue); "—" when the parser left it null (invalid
 *            sentinel / size-0) or when it is a raw byte sequence (base
 *            0x0d, unknown base types, and all developer fields — "raw only").
 *   unit   : regular field — the profile unit, or "" when there is none.
 *            developer field — from fieldDescription (206) (see
 *            resolveDeveloperUnit).
 *
 * A message whose time comes from its compressed header (SPEC §6.4) has one row
 * more, in front: that time, with the header byte as `raw`.
 *
 * `buildInspectorData(msg)` without a fitFile is still complete for regular
 * fields; developer-field vendors fall back to 0x0000 and their units to "".
 *
 * Does not mutate the input.
 *
 * @param {object} dataMessage a parsed data message (SPEC §5.4) with fields[].
 * @param {object} [fitFile] the FitFile the message came from (used for
 *   developer-field vendor + unit resolution).
 * @returns {object[]} rows, in wire order.
 * @throws {TypeError} when dataMessage is not an object with a fields array.
 */
function isValidComponentDefinition(info) {
  if (!info ||!Array.isArray(info.components) ||!Array.isArray(info.bits)
      ||!Array.isArray(info.scale) ||!Array.isArray(info.offset)) {
    return false;
  }
  const n = info.components.length;
  if (n === 0 || info.bits.length!== n || info.scale.length!== n || info.offset.length!== n) {
    return false;
  }
  return info.components.every((dest) => Number.isInteger(dest))
    && info.bits.every((bits) => Number.isInteger(bits) && bits > 0)
    && info.scale.every((scale) => typeof scale === 'number' && Number.isFinite(scale) && scale!== 0)
    && info.offset.every((offset) => typeof offset === 'number' && Number.isFinite(offset));
}

function extractBytePacked(rawBytes, bits) {
  const totalBits = bits.reduce((sum, value) => sum + value, 0);
  if (!rawBytes || typeof rawBytes.length!== 'number' || rawBytes.length < Math.ceil(totalBits / 8)) {
    throw new RangeError('inspector: insufficient bytes for bit-packed field');
  }
  const extracted = [];
  let bitPosition = 0;
  for (const chunkBits of bits) {
    let value = 0n;
    let taken = 0;
    while (taken < chunkBits) {
      const byteIndex = bitPosition >> 3;
      const bitOffset = bitPosition & 7;
      const take = Math.min(chunkBits - taken, 8 - bitOffset);
      const chunk = readBits(rawBytes[byteIndex], bitOffset, take, 'le');
      value = value | (BigInt(chunk) << BigInt(taken));
      taken += take;
      bitPosition += take;
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError('inspector: bit-packed field value exceeds Number.MAX_SAFE_INTEGER');
    }
    extracted.push(Number(value));
  }
  return extracted;
}

function extractPackedRawValues(f, info) {
  if (info.baseType === 0x0d) {
    return extractBytePacked(f.rawBytes, info.bits);
  }
  const parent = (typeof f.rawValue === 'number' && Number.isFinite(f.rawValue))
   ? f.rawValue
    : (typeof f.value === 'number' && Number.isFinite(f.value)? f.value : null);
  if (parent === null) throw new RangeError('inspector: no finite parent value for bit-packed field');
  const result = expandBitPackedComponents(parent, {
    components: info.components.map((dest, i) => ({ fieldNumber: dest, bits: info.bits[i], scale: 1, offset: 0 })),
  });
  if (!Array.isArray(result) || result.length!== info.components.length ||!result.every((entry) => entry && typeof entry.rawValue === 'number' && Number.isFinite(entry.rawValue))) {
    throw new RangeError('inspector: unexpected bit-packed expansion result');
  }
  return result.map((entry) => entry.rawValue);
}

function updateAccumulationFromRawValues(state, messageType, info, rawValues) {
  info.components.forEach((dest, i) => {
    const destInfo = getFieldInfo(messageType, dest);
    if (!destInfo || destInfo.isAccumulated!== true) return;
    const extracted = rawValues[i];
    if (typeof extracted!== 'number' ||!Number.isFinite(extracted)) return;
    const key = `${messageType}:${dest}`;
    const entry = state.get(key);
    if (!entry) {
      state.set(key, { prevExtracted: extracted, accumulatedRaw: extracted });
      return;
    }
    const modulus = 2 ** info.bits[i];
    const delta = (((extracted - entry.prevExtracted) % modulus) + modulus) % modulus;
    entry.accumulatedRaw += delta;
    entry.prevExtracted = extracted;
  });
}

/**
 * Packed-field layout of one message type, worked out from the profile once and
 * kept: `sources` = field numbers that hold bit-packed components, and
 * `destinations` = field numbers those components expand into. The profile is
 * deep-frozen, so an entry can never go stale. Only types whose messages are
 * opened in the inspector are ever looked up, one entry each.
 */
const packedLayouts = new Map();
function packedLayout(messageType) {
  let layout = packedLayouts.get(messageType);
  if (layout === undefined) {
    layout = { sources: new Set(), destinations: new Set() };
    for (let candidate = 0; candidate <= 0xff; candidate++) {
      const info = getFieldInfo(messageType, candidate);
      if (!isValidComponentDefinition(info)) continue;
      layout.sources.add(candidate);
      for (const dest of info.components) layout.destinations.add(dest);
    }
    packedLayouts.set(messageType, layout);
  }
  return layout;
}

function applyFieldToAccumulationState(state, messageType, f) {
  if (!f || typeof f!== 'object' ||!f.def || f.isDeveloper || messageType == null) return;
  const info = getFieldInfo(messageType, f.def.number);
  if (isValidComponentDefinition(info) && f.value!== null) {
    let rawValues;
    try {
      rawValues = extractPackedRawValues(f, info);
    } catch {
      return;
    }
    if (Array.isArray(rawValues) && rawValues.length === info.components.length) {
      updateAccumulationFromRawValues(state, messageType, info, rawValues);
    }
    return;
  }
  if (f.value!== null && packedLayout(messageType).destinations.has(f.def.number)) {
    state.delete(`${messageType}:${f.def.number}`);
  }
}

/**
 * Accumulated totals just before `dataMessage`, replayed from the messages in
 * front of it. Only a message that holds a packed field shows these totals, and
 * only messages of its own type can feed them, so everything else is skipped:
 * a crafted file of many small messages used to freeze the tab here.
 */
function buildAccumulationState(dataMessage, fitFile) {
  const state = new Map();
  if (!fitFile || typeof fitFile!== 'object' ||!Array.isArray(fitFile.messages)) return state;
  const messageType = dataMessage.definition && Number.isInteger(dataMessage.definition.messageType)
   ? dataMessage.definition.messageType : null;
  if (messageType === null) return state;
  const { sources } = packedLayout(messageType);
  const showsTotals = sources.size > 0 && dataMessage.fields.some(
    (f) => f && typeof f === 'object' && f.def && !f.isDeveloper && sources.has(f.def.number)
  );
  if (!showsTotals) return state;
  const targetIndex = fitFile.messages.indexOf(dataMessage);
  for (let i = 0; i < targetIndex; i++) {
    const msg = fitFile.messages[i];
    if (!msg || typeof msg!== 'object' ||!Array.isArray(msg.fields)) continue;
    if (!msg.definition || msg.definition.messageType!== messageType) continue;
    for (const field of msg.fields) applyFieldToAccumulationState(state, messageType, field);
  }
  return state;
}

export function buildInspectorGroups(dataMessage, fitFile = null) {
  if (!dataMessage || typeof dataMessage!== 'object' ||!Array.isArray(dataMessage.fields)) {
    throw new TypeError('buildInspectorData: a data message (object with a fields[] array) is required');
  }
  const messageType =
    dataMessage.definition && Number.isInteger(dataMessage.definition.messageType)
     ? dataMessage.definition.messageType
      : null;
  const state = buildAccumulationState(dataMessage, fitFile);

  const groups = dataMessage.fields.map((f) => {
    if (!f || typeof f!== 'object' ||!f.def) {
      return {
        field: f || null,
        rows: [{ name: 'field 0x??', raw: '', value: '—', unit: '' }],
        fieldNumbers: [null],
        packed: false,
      };
    }

    const raw = bytesToHex(f.rawBytes);

    if (f.isDeveloper) {
      const vendor = resolveDeveloperVendor(fitFile, f.def.index);
      return {
        field: f,
        rows: [{
          name: `vendor:0x${vendor.toString(16).toUpperCase().padStart(4, '0')} index ${f.def.index}`,
          raw,
          value: '—', // developer data is never decoded (raw only)
          unit: resolveDeveloperUnit(fitFile, f.def.index, f.def.number),
        }],
        fieldNumbers: [Number.isInteger(f.def.number)? f.def.number : null],
        packed: false,
      };
    }

    const info = messageType!= null? getFieldInfo(messageType, f.def.number) : null;

    if (isValidComponentDefinition(info)) {
      if (f.value === null) {
        const name = info.name? info.name : `field 0x${hex2(f.def.number)}`;
        const unit = typeof info.unit ==='string'? info.unit : '';
        return {
          field: f,
          rows: [{ name, raw, value: 'not set', unit }],
          fieldNumbers: [f.def.number],
          packed: true,
        };
      }
      let rawValues = null;
      try {
        const extracted = extractPackedRawValues(f, info);
        if (Array.isArray(extracted) && extracted.length === info.components.length
            && extracted.every((value) => typeof value === 'number' && Number.isFinite(value))) {
          rawValues = extracted;
        }
      } catch {
        rawValues = null;
      }
      if (rawValues) {
        updateAccumulationFromRawValues(state, messageType, info, rawValues);
        const rows = info.components.map((dest, i) => {
          const destInfo = getFieldInfo(messageType, dest);
          const name = destInfo && destInfo.name? destInfo.name : `field 0x${hex2(dest)}`;
          const unit = destInfo && typeof destInfo.unit ==='string'? destInfo.unit : '';
          let base = rawValues[i];
          if (destInfo && destInfo.isAccumulated === true) {
            const entry = state.get(`${messageType}:${dest}`);
            if (entry) base = entry.accumulatedRaw;
          }
          const displayValue = base / info.scale[i] - info.offset[i];
          if (!Number.isFinite(displayValue)) {
            throw new RangeError('inspector: non-finite packed component value');
          }
          return { name, raw, value: inspectorValue(displayValue), unit };
        });
        return { field: f, rows, fieldNumbers: [...info.components], packed: true };
      }
      // Fall through to the normal single-row rendering on any extraction problem.
    } else if (messageType!= null) {
      applyFieldToAccumulationState(state, messageType, f);
    }

    const name = info && info.name? info.name : `field 0x${hex2(f.def.number)}`;
    const unit = info && typeof info.unit ==='string'? info.unit : '';
    return {
      field: f,
      rows: [{ name, raw, value: inspectorValue(f.value), unit }],
      fieldNumbers: [f.def.number],
      packed: false,
    };
  });

  // SPEC §6.4 — a time that comes from the header is no field, but it is the
  // time everything else goes by, so it leads the list, marked as such.
  if (dataMessage.compressedTimestamp === true && listedTime(dataMessage) === null) {
    const info = messageType!= null? getFieldInfo(messageType, TIMESTAMP_FIELD_NUMBER) : null;
    groups.unshift({
      field: null,
      rows: [{
        name: info && info.name? info.name : 'timestamp',
        raw: dataMessage.raw && dataMessage.raw.length? bytesToHex(dataMessage.raw.subarray(0, 1)) : '',
        value: inspectorValue(dataMessage.headerTime),
        unit: info && info.unit? info.unit : 's',
      }],
      fieldNumbers: [null],
      packed: false,
      headerTime: true,
    });
  }
  return groups;
}

export function buildInspectorData(dataMessage, fitFile = null) {
  return buildInspectorGroups(dataMessage, fitFile).flatMap((group) => group.rows);
}