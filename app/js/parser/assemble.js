/**
 * Whole-file assembly: `parse()` — the message state machine that threads
 * local-type definitions and the compressed-timestamp chain base — plus the
 * permissive-profile heuristics (`isKnownMessage`, `isKnownBaseType`,
 * `looksLikeFit`) and the TFE / signature / local-type-count constants.
 *
 * Carved out of `app/js/parser.js` in T35 (membership map:
 * REFACTOR.md §8.1); `parser.js` remains the permanent facade. Original
 * task history for this concern:
 *   T08 — full-file assembly: `parse(bytes) → FitFile` walks the data section
 *   in order, threading localType definitions, the compressed-timestamp chain
 *   base, and a permissive-warnings array; the lossless raw-preservation
 *   invariant is `header + every msg.raw + fileCrc === bytes`.
 *   T23 — the chain base is the PREVIOUS message's resolvable timestamp (FIT
 *   semantics): seeded by a time-from-epoch message's field 0 and advanced by
 *   every message carrying a resolvable timestamp. (T07 resolved every
 *   compressed timestamp against the EARLIEST TFE instead; T23's merge
 *   renormalization requires the true previous-message chain.)
 */

import { parseHeader, checkIntegrity, hasFitHeaderAt } from './header.js';
import { parseDefinitionMessage } from './definition.js';
import { parseDataMessage, TIMESTAMP_FIELD_NUMBER } from './data.js';
import { __messageNames, __baseTypeNames } from '../profile.js';

// Global message number of the time-from-epoch (TFE) message. T23: a TFE's
// field 0 SEEDS the compressed-timestamp chain base (FIT resolves relative
// seconds against the previous message's timestamp; a TFE is the canonical
// "previous timestamp" at a file start). (profile.js carries no global-129
// entry, so the sample ride has no TFE; only synthetic files exercise this.)
const TIME_FROM_EPOCH_MESG = 129;
// Within a TFE message, field 0 is the "local timestamp" (epoch seconds).
const TFE_FIELD = 0;
// The trailing checksum of every recording.
const FILE_CRC_SIZE = 2;
// Local types 0..15 (the low nibble of a message header byte).
const NUM_LOCAL_TYPES = 16;

/**
 * True when `messageType` is a known global message type per the T04 profile
 * (SPEC §8: an unknown global message type is a permissive case — warn, but
 * still parse and preserve raw).
 * @param {number} messageType
 * @returns {boolean}
 */
function isKnownMessage(messageType) {
  return Object.prototype.hasOwnProperty.call(__messageNames, messageType);
}

/**
 * True when `baseType` is a known base type per the T04 profile (SPEC §8: an
 * unknown / unsupported base type is a permissive case — decode as raw bytes,
 * warn, preserve raw).
 * @param {number} baseType
 * @returns {boolean}
 */
function isKnownBaseType(baseType) {
  return Object.prototype.hasOwnProperty.call(__baseTypeNames, baseType);
}

/**
 * True when the buffer looks like the start of a FIT file (SPEC §6.1).
 *
 * Checks, in order: length ≥ 16 (14-byte header + 2-byte file CRC floor),
 * headerSize (byte 0) 12, or 14 and up, and ".FIT" at offset 8.
 * Never throws; returns false for null / too-short / malformed input.
 *
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
function looksLikeFit(bytes) {
  if (!bytes || typeof bytes.length !== 'number') return false;
  return bytes.length >= 16 && hasFitHeaderAt(bytes);
}

/**
 * Parse a whole FIT file into the FitFile model (SPEC §5.2).
 *
 * A file holds one recording, or several joined end to end (SPEC §6.8). Each has
 * its own header, messages and checksum, and local types and the time chain start
 * again in each. After a recording ends, the rest is another recording when a
 * plausible header follows; anything else is kept as stray bytes.
 *
 * **Permissive (SPEC §8) — never throws** on a conforming-but-odd file:
 * unknown global message types, unknown base types, developer-data fields,
 * size-0 variable-length fields, missing TFE, and CRC mismatches are all
 * recorded as warnings; the message's `raw` bytes are always preserved so the
 * encoder can round-trip untouched. Only a structurally impossible input
 * (null / not a byte sequence) returns a partial result with a warning rather
 * than throwing, and a malformed header that defeats `parseHeader` is
 * surfaced as a warning too.
 *
 * **Lossless invariant (SPEC §5.1):** for each recording, its `header` bytes +
 * every `msg.raw` + its stored 2-byte `fileCrc`, one recording after the other
 * and then the stray bytes, reproduce the original `bytes` exactly.
 *
 * @param {Uint8Array} bytes the whole file.
 * @returns {object} FitFile per SPEC §5.2:
 *   { raw, header, messages, fileCrc, warnings, incomplete }, plus
 *   `strayBytes` ({ offset, bytes }) when something follows the last recording,
 *   and `recordings` when there are two or more. Then `header`, `messages` and
 *   `fileCrc` are the first recording's; `warnings` and `incomplete` speak for
 *   the whole file. Read recordings through `recordingsOf()`.
 */
export function parse(bytes) {
  // --- input guard (the one case we do not attempt a full walk) ------------
  if (Array.isArray(bytes)) {
    bytes = Uint8Array.from(bytes);
  } else if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('parse: input must be a Uint8Array or a plain array of byte numbers');
  }
  if (bytes.length === 0) {
    return {
      raw: new Uint8Array(0),
      header: null,
      messages: [],
      fileCrc: null,
      warnings: ['parse: input is missing or not a non-empty byte sequence; returning an empty FitFile'],
      incomplete: false,
    };
  }

  const recordings = [];
  let pos = 0;
  do {
    const recording = parseRecording(bytes, pos, recordings.length > 0);
    recordings.push(recording);
    pos += recording.raw.length;
  } while (hasFitHeaderAt(bytes, pos));

  const joined = recordings.length > 1;
  const first = recordings[0];
  const fitFile = { ...first, raw: bytes };
  delete fitFile.offset;
  if (joined) {
    // An empty but whole recording loses nothing, so it doesn't hold up the rest.
    if (recordings.some((r) => r.messages.length > 0)) {
      for (const r of recordings) {
        if (r.header !== null && r.header.dataSize === 0) r.incomplete = r.raw.length < r.header.size + FILE_CRC_SIZE;
      }
    }
    fitFile.recordings = recordings;
    fitFile.warnings = recordings.flatMap(
      (r, i) => r.warnings.map((w) => `Recording ${i + 1}: ${w}`)
    );
    fitFile.incomplete = recordings.some((r) => r.incomplete);
  }
  if (pos < bytes.length) {
    fitFile.strayBytes = { offset: pos, bytes: bytes.slice(pos) };
    fitFile.warnings.push(
      `parse: ${bytes.length - pos} stray byte(s) at offset ${pos}, after the last recording; kept as they are`
    );
  }
  return fitFile;
}

/**
 * Parse the one recording that starts at `start`.
 *
 * Walks its data section in order, threading the active definition per local
 * type (0..15), the compressed-timestamp chain base (T23: the previous
 * message's resolvable timestamp, seeded by message-129 field 0), and a
 * permissive-warnings array. Definitions and data messages are kept
 * interleaved, in file order, in `messages[]`. Message offsets, and offsets
 * named in warnings, count from the start of the file.
 *
 * @param {Uint8Array} bytes the whole file.
 * @param {number} start where the recording's header begins.
 * @param {boolean} isLater true for the second recording on: one that is cut
 *   short anywhere is incomplete.
 * @returns {object} { offset, raw, header, messages, fileCrc, warnings, incomplete }
 *   where `raw` is the recording's own bytes.
 */
function parseRecording(bytes, start, isLater) {
  const warnings = [];
  const rest = bytes.subarray(start);

  if (!looksLikeFit(rest)) {
    warnings.push('parse: does not look like a FIT file (headerSize/.FIT signature check failed); still attempting to parse');
  }

  // --- header (SPEC §5.3) ---------------------------------------------------
  let header;
  try {
    header = parseHeader(rest);
  } catch (err) {
    warnings.push(`parse: could not read the file header (${err.message}); stopping after a null header`);
    return { offset: start, raw: rest, header: null, messages: [], fileCrc: null, warnings, incomplete: true };
  }

  const dataStart = start + header.size;
  const dataEnd = dataStart + header.dataSize;
  // The recording's own bytes: up to its checksum, or all that is left.
  const cutShort = dataEnd + FILE_CRC_SIZE > bytes.length;
  const raw = cutShort ? rest : bytes.subarray(start, dataEnd + FILE_CRC_SIZE);

  // --- stored checksum (last 2 bytes, little-endian; SPEC §6.7) ------------
  const fileCrc = (raw[raw.length - 1] << 8) | raw[raw.length - 2];

  // --- message state machine (SPEC §5.2, §6.2, §6.3, §6.4) -----------------
  const messages = [];
  // Developer field descriptions seen so far, keyed by
  // `${developerDataIndex}:${fieldDefinitionNumber}`. Passed to every
  // parseDataMessage call so later messages can resolve their developer
  // fields against earlier field_description (206) messages. Registration
  // happens after a 206 message is parsed, so it only affects later data.
  const fieldDescriptions = new Map();
  const localDefs = new Array(NUM_LOCAL_TYPES).fill(null);
  // T23 — the compressed-timestamp chain base: the resolvable absolute
  // timestamp of the most recent message so far. A compressed timestamp
  // resolves against the PREVIOUS message's timestamp (FIT semantics), so the
  // base is seeded by a TFE's field 0 and advanced by every message with a
  // resolvable timestamp (a plain 253, a resolved compressed 253, or a TFE).
  // (T07 threaded the EARLIEST TFE for every message instead; with a single
  // TFE — the real-world case — the two models agree.)
  let chainBase = null;

  let pos = dataStart;
  // Guard: the walk may run to the data section's declared end, but never past
  // the actual buffer (a corrupt/short dataSize must not make us read OOB). The
  // readers get a view that ends there, so no message can reach into the
  // checksum or the next recording.
  const hardEnd = Math.min(dataEnd, bytes.length);
  const view = bytes.subarray(0, hardEnd);
  let walkIncomplete = false;

  while (pos < hardEnd) {
    const headerByte = view[pos];

    if ((headerByte & 0x80) === 0 && (headerByte & 0x40)) {
      // ---- definition message (bit 6 set, bit 7 clear) --------------------
      let def;
      try {
        def = parseDefinitionMessage(view, pos);
      } catch (err) {
        warnings.push(`parse: definition message at offset ${pos} failed to parse (${err.message}); stopping walk`);
        walkIncomplete = true;
        break;
      }
      localDefs[def.localType] = def;
      def.kind = 'definition'; // SPEC §5.4: FitMessage = Definition | Data
      messages.push(def);

      // SPEC §8: an unknown global message type (not in profile.js) is a
      // permissive case — the message is still parsed generically and its raw
      // bytes preserved (lossless), but we flag it.
      if (!isKnownMessage(def.messageType)) {
        warnings.push(
          `parse: unknown global message type 0x${def.messageType.toString(16)} (localType ${def.localType}); parsing generically, raw preserved`
        );
      }

      // Unknown base types on this definition (SPEC §8: permissive, warn).
      for (const f of def.fields) {
        if (!isKnownBaseType(f.baseType)) {
          warnings.push(
            `parse: unknown base type 0x${f.baseType.toString(16)} on field ${f.number} (message 0x${def.messageType.toString(16)}, localType ${def.localType}); decoding as raw bytes`
          );
        }
      }

      // Developer data fields (SPEC §8: parsed, raw kept, never re-derived; warn).
      if (Array.isArray(def.developerFields) && def.developerFields.length > 0) {
        warnings.push(
          `parse: developer data on message 0x${def.messageType.toString(16)} (localType ${def.localType}): ${def.developerFields.length} field(s); raw preserved`
        );
      }

      // Note: the TFE *value* lives in the corresponding data message (field 0);
      // it is captured in the data branch below, where it seeds/advances the
      // chain base (T23).
      pos += def.size;
      continue;
    }

    // ---- data message (bit 6 clear) ---------------------------------------
    const localType = (headerByte & 0x80)!== 0? ((headerByte >> 5) & 0x03) : (headerByte & 0x0f);
    const def = localDefs[localType];
    if (!def) {
      // A data message before any definition for its local type: we cannot size
      // it, so we cannot walk further reliably. Record a warning and stop.
      warnings.push(`parse: data message at offset ${pos} (localType ${localType}) has no preceding definition; stopping walk`);
      walkIncomplete = true;
      break;
    }

    let data;
    try {
      data = parseDataMessage(view, pos, def, { timeFromEpoch: chainBase, warnings, fieldDescriptions });
    } catch (err) {
      warnings.push(`parse: data message at offset ${pos} (localType ${localType}) failed to parse (${err.message}); stopping walk`);
      walkIncomplete = true;
      break;
    }
    data.kind = 'data'; // SPEC §5.4: FitMessage = Definition | Data
    messages.push(data);
    // Register a field_description (206) for later messages only. Read
    // non-developer fields, preferring field.value when not undefined,
    // else field.rawValue. Skip if any key field is not a finite number.
    if (def.messageType === 206) {
      const field206 = (number) => {
        const field = Array.isArray(data.fields)
       ? data.fields.find((candidate) =>!candidate.isDeveloper && candidate.def && candidate.def.number === number)
          : undefined;
        return field === undefined? undefined : (field.value!== undefined? field.value : field.rawValue);
      };
      const developerDataIndex = field206(0);
      const fieldDefinitionNumber = field206(1);
      const fitBaseTypeId = field206(2);
      const fieldName = field206(3);
      const scale = field206(6);
      const offset = field206(7);
      const units = field206(8);
      if (Number.isFinite(developerDataIndex) && Number.isFinite(fieldDefinitionNumber) && Number.isFinite(fitBaseTypeId)) {
        fieldDescriptions.set(`${developerDataIndex}:${fieldDefinitionNumber}`, {
          developerDataIndex,
          fieldDefinitionNumber,
          baseType: fitBaseTypeId & 0x1f,
          fieldName: typeof fieldName ==='string'? fieldName : null,
          units: typeof units ==='string'? units : null,
          scale: Number.isFinite(scale)? scale : null,
          offset: Number.isFinite(offset)? offset : null,
        });
      }
    }

    // T23 — advance the chain base: a TFE contributes its field 0; any other
    // data message contributes its own resolvable timestamp (field 253's
    // decoded value — absolute when plain, base+offset when the parser
    // resolved a compressed offset). Unresolvable/absent → the base stands.
    if (def.messageType === TIME_FROM_EPOCH_MESG) {
      const tfeField = (data.fields || []).find((f) => f.def.number === TFE_FIELD && !f.isDeveloper);
      if (tfeField && typeof tfeField.rawValue === 'number' && Number.isFinite(tfeField.rawValue)) {
        chainBase = tfeField.rawValue;
      }
    } else {
      const tsField = (data.fields || []).find((f) => f.def.number === TIMESTAMP_FIELD_NUMBER && !f.isDeveloper);
      if (tsField && typeof tsField.value === 'number' && Number.isFinite(tsField.value)) {
        chainBase = tsField.value;
      }
    }

    pos += data.raw.length;
  }

  // --- permissive integrity warnings (SPEC §8) -------------------------------
  // checkIntegrity returns a human-readable warning list (empty = consistent);
  // merge it so a single `warnings` array carries every non-fatal issue.
  warnings.push(...checkIntegrity({ raw, header, fileCrc }));

  if (messages.length === 0) {
    warnings.push('parse: file contains no messages');
  }
  const incomplete =
    walkIncomplete ||
    pos < dataEnd ||
    (isLater && cutShort) ||
    messages.length === 0;

  return { offset: start, raw, header, messages, fileCrc, warnings, incomplete };
}
