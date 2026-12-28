/**
 * The time of a message, wherever it is stored (SPEC §6.4).
 *
 * Most messages list a timestamp field (253). A message with a compressed header
 * instead carries the low 5 bits of its time in the header byte, and the rest
 * comes from the message before it that had a time. The parser works that out and
 * leaves two extra properties on such a message:
 *
 *   timeOffset  0..31, the 5 bits as stored;
 *   headerTime  the full time in seconds, or null when no earlier time is known.
 *
 * Everything that needs a time asks here, so both kinds plot, recalculate and
 * merge alike. Imports nothing.
 */

/** The wire number of the FIT `timestamp` field. */
export const TIMESTAMP_FIELD_NUMBER = 253;

const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/**
 * The full time behind a compressed header: `previous` with its low 5 bits
 * replaced, plus 32 when the new ones are smaller.
 * @param {number|null} previous the last time known before the message.
 * @param {number} timeOffset 0..31.
 * @returns {number|null}
 */
export function resolveTimeOffset(previous, timeOffset) {
  if (finite(previous) === null) return null;
  const low = previous % 32;
  return previous - low + timeOffset + (timeOffset < low ? 32 : 0);
}

/**
 * The time a message lists in field 253, or null.
 * @param {object} msg a data message.
 * @returns {number|null}
 */
export function listedTime(msg) {
  if (!msg || !Array.isArray(msg.fields)) return null;
  const field = msg.fields.find(
    (f) => f && f.def && f.def.number === TIMESTAMP_FIELD_NUMBER && !f.isDeveloper
  );
  return field ? finite(field.value) : null;
}

/**
 * The time of a message in seconds: the listed one, else the one from its
 * header, else null.
 * @param {object} msg any message; a definition has none.
 * @returns {number|null}
 */
export function messageTime(msg) {
  return listedTime(msg) ?? finite(msg?.headerTime);
}

/**
 * The last time known before `index`, or null.
 * @param {object[]} messages one recording's messages.
 * @param {number} index
 * @returns {number|null}
 */
export function timeBefore(messages, index) {
  for (let i = index - 1; i >= 0; i--) {
    const time = messageTime(messages[i]);
    if (time !== null) return time;
  }
  return null;
}

/**
 * The first message at or after `from` whose time would move if the last time
 * before it were `previous`; -1 when none would. Only times that come from a
 * header can move, and rewriting such a header can't help: its 5 bits are part
 * of the time itself. So an edit that moves one has to be refused. The search
 * ends at the first message with a time, since that one settles all after it.
 * @param {object[]} messages one recording's messages.
 * @param {number} from
 * @param {number|null} previous
 * @returns {number}
 */
export function firstMovedTime(messages, from, previous) {
  for (let i = from; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.compressedTimestamp === true && listedTime(msg) === null) {
      const resolved = resolveTimeOffset(previous, msg.timeOffset);
      if (resolved !== finite(msg.headerTime)) return i;
      if (resolved !== null) return -1;
    } else if (messageTime(msg) !== null) {
      return -1;
    }
  }
  return -1;
}
