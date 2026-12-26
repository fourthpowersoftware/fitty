/**
 * editor/merge-timestamps.js — T39: the T23 compressed-timestamp cluster
 * carved out of editor.js: FIT compressed-timestamp size maths,
 * packing, backward chain-base scans, and the save-merge renormalization
 * (`renormalizeCompressedTimestamps`). No behavior change; REFACTOR.md §3
 * D1–D3. `renormalizeCompressedTimestamps` is re-exported by ../editor.js
 * (the frozen §6 surface); the other exports are family-internal — the
 * residual merge code in editor.js imports them until T40 lands merge-fields.
 */

// Kernel (wire) symbols the moved code calls (import trace: T39).
import {
  TIMESTAMP_FIELD_NUMBER, isDataMessage, findRegularField,
} from './wire.js';

/** Global message type of time-from-epoch (129) + its local-timestamp field. */
const TFE_MESSAGE_TYPE = 129;
const TFE_LOCAL_TIMESTAMP_FIELD = 0;

/**
 * Build the single header byte for a compressed-timestamp data message:
 * `0x80 | ((localType & 3) << 5) | (timeOffset & 0x1f)`. The time offset is
 * the 5-bit value in header bits 0-4 (0..31) and the local type occupies
 * bits 6-5 (0..3); field 253 consumes 0 payload bytes.
 * @param {number} timeOffset 5-bit time offset, 0..31
 * @param {number} localType local message type, 0..3
 * @returns {Uint8Array} single-element array holding the header byte
 */
export function packCompressedTimestamp(timeOffset, localType) {
  if (!Number.isInteger(timeOffset) || timeOffset < 0 || timeOffset > 31) {
    throw new RangeError(`packCompressedTimestamp: timeOffset must be an integer in [0,31], got ${timeOffset}`);
  }
  if (!Number.isInteger(localType) || localType < 0 || localType > 3) {
    throw new RangeError(`packCompressedTimestamp: localType must be an integer in [0,3], got ${localType}`);
  }
  return Uint8Array.of(0x80 | ((localType & 0x03) << 5) | (timeOffset & 0x1f));
}

/**
 * The message's resolvable ABSOLUTE timestamp (epoch seconds), or null:
 * a TFE (129) contributes its field 0 (rawValue); any other data message
 * with a regular field 253 contributes that field's decoded `value` (the
 * absolute — a plain uint32 epoch, or the parser-resolved base+offset for a
 * compressed message; null when the parser could not resolve it). Definition
 * messages and messages without a timestamp contribute null. Mirrors the
 * chain-base advance in parser.parse() (T23).
 * @param {object} msg a FitMessage (SPEC §5.4)
 * @returns {number|null}
 */
export function messageTimestampOf(msg) {
  if (!isDataMessage(msg)) return null;
  const mt = typeof msg.definition.messageType === 'number' ? msg.definition.messageType : null;
  if (mt === TFE_MESSAGE_TYPE) {
    const f = findRegularField(msg, TFE_LOCAL_TIMESTAMP_FIELD);
    return f && typeof f.rawValue === 'number' && Number.isFinite(f.rawValue) ? f.rawValue : null;
  }
  const f = findRegularField(msg, TIMESTAMP_FIELD_NUMBER);
  return f && typeof f.value === 'number' && Number.isFinite(f.value) ? f.value : null;
}

/**
 * Scan backwards for the nearest resolvable absolute timestamp at or before
 * `fromIndex` (the chain base seed). Returns null when no message carries
 * one (a compressed offset then has no base — unresolvable).
 * @param {object} fitFile
 * @param {number} fromIndex
 * @returns {number|null}
 */
export function scanBackwardTimestamp(fitFile, fromIndex) {
  const end = Math.min(fromIndex, fitFile.messages.length - 1);
  for (let i = end; i >= 0; i--) {
    const ts = messageTimestampOf(fitFile.messages[i]);
    if (ts !== null) return ts;
  }
  return null;
}

/**
 * T23 — re-derive every effective-compressed timestamp offset at/after
 * `fromIndex` against the CURRENT previous-message chain, so a message-list
 * change (T23 merge deletions; callable on any edit) keeps every resolved
 * absolute timestamp intact through encode → re-parse.
 *
 * Why: the T14 encoder re-encodes a dirty compressed 253 from its stored
 * RELATIVE `rawValue`, while clean messages copy their original bytes — and
 * FIT resolves a compressed timestamp against the PREVIOUS message's
 * timestamp (parser.js T23 chain semantics). Deleting a message that was
 * somebody's chain base therefore invalidates every later effective-compressed
 * offset. This helper walks `fitFile.messages` from `fromIndex`, threading the
 * chain base (seeded by scanning backwards for the nearest resolvable
 * timestamp at/before `fromIndex − 1` — a plain 253 value, a resolved
 * compressed value, or a TFE field 0), and for each effective-compressed
 * message:
 *   - the parser could not resolve its 253 (value null) or no base exists →
 *     bytes left untouched, counted in `skipped`, warned;
 *   - newOffset = (resolved absolute − base); when it differs from the stored
 *     `rawValue` the message is re-written through applyFieldEdit (new packed
 *     bytes + rawValue + dirty flag) so the encoder re-encodes it;
 *   - newOffset negative or wider than the form's unsigned width (e.g. a
 *     compressed record left BETWEEN an earlier message and a later base after
 *     deletions) → RangeError: FIT compressed offsets are unsigned and the
 *     configuration is unrepresentable — the caller must reject the edit.
 * Plain 253 messages (absolute values) and TFEs only advance the base; they
 * are never rewritten. Uncompressed files are untouched by construction.
 *
 * Two-phase and atomic: PHASE 1 walks and validates everything (including
 * each planned message's layout) without mutating; PHASE 2 applies. A throw
 * therefore always happens before any mutation.
 *
 * @param {object} fitFile a parsed FitFile (SPEC §5.4) with `messages[]`.
 * @param {number} fromIndex first message index to walk (typically the index
 *   right after the target/first changed message).
 * @returns {{changed: number, skipped: number, warnings: string[]}} `changed`
 *   = messages re-written (dirty); `skipped` = unresolvable (warned, bytes
 *   untouched); `warnings` = the per-message notes.
 * @throws {TypeError} on a missing/malformed fitFile.
 * @throws {RangeError} on an out-of-range fromIndex, an inconsistent message
 *   layout, or an unrepresentable (negative / too-wide) compressed offset.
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

  // --- PHASE 1: walk + validate (pure; nothing is mutated here) -------------
  let base = scanBackwardTimestamp(fitFile, fromIndex - 1);
  const plan = [];
  for (let i = fromIndex; i < fitFile.messages.length; i++) {
    const msg = fitFile.messages[i];
    if (!isDataMessage(msg)) continue; // definitions never carry a chain timestamp
    const tsField = findRegularField(msg, TIMESTAMP_FIELD_NUMBER);
    const effectiveCompressed = msg.compressedTimestamp === true && tsField !== null;
    if (!effectiveCompressed) {
      const ts = messageTimestampOf(msg);
      if (ts !== null) base = ts; // plain 253 / TFE: advance the chain, never rewrite
      continue;
    }
    const absolute = typeof tsField.value === 'number' && Number.isFinite(tsField.value)? tsField.value : null;
    if (absolute === null) {
      skipped++;
      warnings.push(`renormalizeCompressedTimestamps: message ${i} (localType ${msg.localType}) has an unresolvable compressed timestamp (the parser could not resolve it) — bytes left untouched`);
      continue;
    }
    if (base === null) {
      skipped++;
      warnings.push(`renormalizeCompressedTimestamps: message ${i} (localType ${msg.localType}) — no chain base before it; bytes left untouched`);
      continue;
    }
    const delta = absolute - base;
    if (delta < 0 || delta > 31) {
      throw new RangeError(
        `renormalizeCompressedTimestamps: message ${i} (localType ${msg.localType}) would need a compressed timestamp delta of ${delta} (absolute ${absolute}, chain base ${base}) — outside [0, 31]; FIT compressed offsets are unsigned, so this message list is unrepresentable`
      );
    }
    const newOffset = absolute & 0x1f;
    if (newOffset!== tsField.rawValue) {
      plan.push({ index: i, msg, field: tsField, newOffset, decoded: absolute });
    }
    base = absolute; // the resolved absolute becomes the next message's base
  }

  // --- PHASE 2: apply (validated in phase 1; applyFieldEdit cannot throw) ---
  for (const p of plan) {
    p.msg.raw[0] = 0x80 | ((p.msg.localType & 0x03) << 5) | (p.newOffset & 0x1f);
    p.field.rawValue = p.newOffset;
    p.field.rawBytes = new Uint8Array(0);
    p.msg.dirty = true;
  }

  return { changed: plan.length, skipped, warnings };
}
