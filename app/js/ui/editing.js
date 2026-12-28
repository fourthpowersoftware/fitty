/**
 * T44 (REFACTOR.md §8.5 Phase B) — pure field-editing leaf, extracted
 * UNCHANGED from ui.js (D1; comments travel): the T19 editing cluster
 * (fieldEditability, buildEditableRows, messageCursor, trySetField,
 * tryDeleteField, tryRecalc, typeHasDirty). buildEditableRows spreads the
 * inspector row base EXACTLY as before (t27 pins the `...base` text).
 * Imports: setField/deleteField/recalcSession/recalcLap/
 * recordsInScopeCount via the ../editor.js facade (§9); buildInspectorData
 * from sibling ./inspector.js. All seven symbols are re-exported through the
 * ui.js facade — the frozen §6 surface stays unchanged (D3).
 */

import { setField, deleteField, recalcSession, recalcLap, recordsInScopeCount } from '../editor.js';
import { buildInspectorGroups } from './inspector.js';


/** Why a time from a compressed header, or one it repeats, can't be edited. */
const HEADER_TIME_REASON = 'comes from the message header, which stores only the last 5 bits; the rest follows from the message before';
const COMPRESSED_FIELD_REASON = 'the message header repeats the last 5 bits of this time, so it can\'t be changed by itself';

// --- T19: field editing (pure, Node-testable) ---------------------------------

/**
 * Decide whether `field` of data message `msg` is writable via the UI and
 * how (T19). Mirrors `editor.setField`'s T13 limitations exactly so the UI
 * never offers an edit the library would reject:
 *   - developer (trailing dev-block) field → not editable (raw only, SPEC §8);
 *   - size-0 (variable-length) field → not editable;
 *   - field 253 of a compressed-timestamp message → not editable (the header
 *     byte repeats its low 5 bits, so the two would disagree);
 *   - base type 0x0d (byte) or unknown (≥ 0x11) → not editable (raw only);
 *   - no usable endianness ('le'/'be') → not editable;
 *   - base 0x07 (string) → kind 'string'; every other writable base → 'number'.
 * Does not mutate anything.
 *
 * @param {object} msg a data message (uses `compressedTimestamp`).
 * @param {object} field a FieldData ({ def, isDeveloper?, value })
 * @returns {{editable: boolean, reason: string|null, kind: 'number'|'string'|'none'}}
 */
export function fieldEditability(msg, field) {
  const def = field && field.def;
  if (!def || typeof def !== 'object') {
    return { editable: false, reason: 'field has no definition', kind: 'none' };
  }
  if (field.isDeveloper) {
    return { editable: false, reason: 'developer data is read-only (raw only)', kind: 'none' };
  }
  const size = Number.isInteger(def.size) ? def.size : 0;
  if (size === 0) {
    return { editable: false, reason: 'variable-length (size 0) field', kind: 'none' };
  }
  if (msg && msg.compressedTimestamp === true && def.number === 253) {
    return {
      editable: false,
      reason: COMPRESSED_FIELD_REASON,
      kind: 'none',
    };
  }
  if (def.endianness !== 'le' && def.endianness !== 'be') {
    return { editable: false, reason: 'no usable endianness', kind: 'none' };
  }
  const bt = def.baseType;
  if (typeof bt !== 'number' || bt >= 0x11) {
    return { editable: false, reason: 'unknown base type is raw-only', kind: 'none' };
  }
  if (bt === 0x0d) {
    return { editable: false, reason: 'byte (0x0d) field is raw-only', kind: 'none' };
  }
  if (bt!== 0x07) {
    const widths = {
      0x00: 1, 0x01: 1, 0x02: 1, 0x0a: 1,
      0x03: 2, 0x04: 2, 0x0b: 2,
      0x05: 4, 0x06: 4, 0x08: 4, 0x0c: 4,
      0x09: 8, 0x0e: 8, 0x0f: 8, 0x10: 8,
    };
    const width = widths[bt];
    if (width!== undefined && size!== width) {
      return {
        editable: false,
        reason:'multi-element/array field (size'+ size +'is not the single-element width'+ width +'for base type 0x' + bt.toString(16) + ')',
        kind: 'none',
      };
    }
  }
  if (bt === 0x07) return { editable: true, reason: null, kind: 'string' };
  return { editable: true, reason: null, kind: 'number' };
}

/**
 * T19 inspector rows: `buildInspectorData` rows extended, per field (same
 * wire order), with the edit affordance metadata:
 *   fieldNumber — the wire field number (developer fields carry their
 *                 dev-block number); null when the field has no def.
 *   editable    — from fieldEditability.
 *   reason      — why not (null when editable).
 *   inputKind   — 'number' | 'string' when editable, else null.
 *   inputValue  — prefill text for the edit input: String(value) for finite
 *                 numbers, '' when value is null (invalid sentinel) or a
 *                 non-finite number, the string itself for base 0x07;
 *                 null for non-editable rows.
 * @param {object} dataMessage a parsed data message (SPEC §5.4).
 * @param {object} [fitFile] the FitFile (developer-field vendor/unit lookup).
 * @returns {object[]} rows, wire order.
 * @throws {TypeError} when dataMessage is not an object with a fields array.
 */
export function buildEditableRows(dataMessage, fitFile = null) {
  if (!dataMessage || typeof dataMessage!== 'object' ||!Array.isArray(dataMessage.fields)) {
    throw new TypeError('buildEditableRows: a data message (object with a fields[] array) is required');
  }
  const groups = buildInspectorGroups(dataMessage, fitFile);
  const output = [];
  for (const group of groups) {
    const f = group.field;
    if (group.packed) {
      const isNullPackedRow = group.rows.length === 1 && group.rows[0].value === 'not set';
      group.rows.forEach((row, j) => {
        output.push({
        ...row,
          fieldNumber: group.fieldNumbers[j],
          editable: false,
          reason: isNullPackedRow? 'bit-packed field (display only)' : 'bit-packed component (display only)',
          inputKind: null,
          inputValue: null,
        });
      });
      continue;
    }
    if (group.headerTime) {
      output.push({
       ...group.rows[0],
        fieldNumber: null,
        editable: false,
        reason: HEADER_TIME_REASON,
        inputKind: null,
        inputValue: null,
      });
      continue;
    }
    const base = group.rows[0] || { name: 'field 0x??', raw: '', value: '—', unit: '' };
    const edit = fieldEditability(dataMessage, f || { def: null });
    const fieldNumber = f && f.def && Number.isInteger(f.def.number)? f.def.number : null;
    let inputValue = null;
    if (edit.editable) {
      if (edit.kind ==='string') {
        inputValue = f && typeof f.value ==='string'? f.value : '';
      } else {
        inputValue = f && typeof f.value === 'bigint'? String(f.value) : f && typeof f.value === 'number' && Number.isFinite(f.value)? String(f.value) : '';
      }
    }
    output.push({
   ...base,
      fieldNumber,
      editable: edit.editable,
      reason: edit.reason,
      inputKind: edit.editable? edit.kind : null,
      inputValue,
    });
  }
  return output;
}
/**
 * Pure cursor clamp/step for the inspector's message navigation (T19).
 * `current` is clamped to [0, total−1] (non-integer → 0), moved by `dir`
 * (−1 | +1; anything else → 0) and clamped again; canPrev/canNext reflect
 * the resulting position.
 * @param {number} total number of data messages of the selected type.
 * @param {number} current the current cursor (0-based).
 * @param {-1|1|0} dir the requested step.
 * @returns {{index: number, canPrev: boolean, canNext: boolean}}
 */
export function messageCursor(total, current, dir) {
  if (!Number.isInteger(total) || total <= 0) {
    return { index: 0, canPrev: false, canNext: false };
  }
  const step = dir === -1 ? -1 : dir === 1 ? 1 : 0;
  const clamped = Number.isInteger(current) ? Math.min(Math.max(current, 0), total - 1) : 0;
  const index = Math.min(Math.max(clamped + step, 0), total - 1);
  return { index, canPrev: index > 0, canNext: index < total - 1 };
}

/**
 * UI wrapper around `editor.setField` (T19): parses the user's input text
 * and reports failures as `{ ok: false, error }` instead of throwing, so
 * the DOM can show the message in the inspector error line.
 *   - kind 'number': `text` must be non-empty (trimmed) and parse to a
 *     finite number (else `enter a value first` / `not a number: "…"`);
 *   - kind 'string': the text is used as-is (non-string → '').
 * All setField RangeError/TypeError messages pass through as `error`.
 *
 * @param {object} fitFile a parsed FitFile.
 * @param {number} msgIndex index into fitFile.messages.
 * @param {number} fieldNumber wire field number (0..255).
 * @param {'number'|'string'} kind the field's input kind.
 * @param {string} text the input text.
 * @returns {{ok: true}|{ok: false, error: string}}
 */
export function trySetField(fitFile, msgIndex, fieldNumber, kind, text) {
  let value;
  if (kind === 'string') {
    value = typeof text === 'string' ? text : '';
  } else {
    if (typeof text!=='string' || text.trim() === '') {
      return { ok: false, error: 'enter a value first' };
    }
    let target = null;
    try {
      const msg = fitFile && fitFile.messages? fitFile.messages[msgIndex] : undefined;
      if (msg && Array.isArray(msg.fields)) {
        target = msg.fields.find((f) =>!f.developer && f.def && f.def.number === fieldNumber)?? null;
      }
    } catch {
      target = null;
    }
    if (target && (target.def.baseType === 0x0e || target.def.baseType === 0x0f || target.def.baseType === 0x10)) {
      const trimmed = text.trim();
      if (!/^[+-]?\d+$/.test(trimmed)) {
        return { ok: false, error: `not a number: "${text}"` };
      }
      value = BigInt(trimmed);
    } else {
      const n = Number(text);
      if (!Number.isFinite(n)) {
        return { ok: false, error: `not a number: "${text}"` };
      }
      value = n;
    }
  }
  try {
    setField(fitFile, msgIndex, fieldNumber, value);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

/**
 * UI wrapper around `editor.deleteField` (T19) — sets the field to its
 * base type's invalid sentinel and marks the message dirty.
 * @returns {{ok: true}|{ok: false, error: string}}
 */
export function tryDeleteField(fitFile, msgIndex, fieldNumber) {
  try {
    deleteField(fitFile, msgIndex, fieldNumber);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

/**
 * UI wrapper around `editor.recalcSession` / `recalcLap` (T19): recalculates
 * the session (18) or lap (19) data message `msg` from the records in its
 * BOUNDED scope (T29 — SPEC §7 "Record scope"). The global index is resolved
 * via fitFile.messages.indexOf.
 *
 * T29: an EMPTY scope (no records in the summary's bounded scope) returns a
 * friendly error instead of the old silent no-op — the same anti-hostile-UX
 * principle as the accumulation-aware total fix (a button that does nothing,
 * silently, is what DEBT.md D-01/D-02 were about).
 *
 * @param {object} fitFile a parsed FitFile.
 * @param {object} msg a data message (the summary to recalculate).
 * @returns {{ok: true}|{ok: false, error: string}} error for non-session/lap
 *   messages, a message not found in the file, an empty scope, and any
 *   aggregator overflow.
 */
export function tryRecalc(fitFile, msg) {
  if (!fitFile || !Array.isArray(fitFile.messages)) {
    return { ok: false, error: 'no file loaded' };
  }
  const msgIndex = fitFile.messages.indexOf(msg);
  if (msgIndex < 0) return { ok: false, error: 'message not found in file' };
  const type = msg && msg.definition && Number.isInteger(msg.definition.messageType)
    ? msg.definition.messageType
    : null;
  try {
    if (type === 18 || type === 19) {
      // T29: bounded scope — surface the empty case instead of a silent no-op.
      if (recordsInScopeCount(fitFile, msgIndex) === 0) {
        return { ok: false, error: 'no records in scope for this summary — nothing to recalculate' };
      }
    }
    if (type === 18) {
      recalcSession(fitFile, msgIndex);
    } else if (type === 19) {
      recalcLap(fitFile, msgIndex);
    } else {
      return { ok: false, error: 'only session and lap summaries can be recalculated from records' };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

/**
 * True when any data message of global type `type` is dirty (T19) — drives
 * the message table's "edited" dot.
 * @param {object} fitFile a parsed FitFile.
 * @param {number} type the u16 global message type.
 * @returns {boolean}
 */
export function typeHasDirty(fitFile, type) {
  if (!fitFile || !Array.isArray(fitFile.messages)) return false;
  return fitFile.messages.some(
    (m) => m && m.kind === 'data' && m.definition && m.definition.messageType === type && m.dirty === true
  );
}
