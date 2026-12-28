/**
 * What the page says about the open file as a whole (Milestone 10): the status
 * line, the recording picker's labels, and the question asked before a wrong
 * checksum is corrected. Pure and Node-testable; ui.js puts the text on the page.
 */

import { recordingsOf, wrongChecksums } from '../recordings.js';
import { messageTime } from '../times.js';
import { formatTs } from './format.js';

const count = (n, noun) => `${n.toLocaleString('en-US')} ${noun}${n === 1 ? '' : 's'}`;

/**
 * One line for an open file: name, recordings, messages, bytes, warnings.
 * @param {string} name the file's name.
 * @param {object} fitFile the whole parsed file.
 * @returns {string}
 */
export function fileStatus(name, fitFile) {
  const recordings = recordingsOf(fitFile);
  const messages = recordings.reduce(
    (sum, r) => sum + r.messages.filter((m) => m && m.kind === 'data').length, 0
  );
  const warnings = fitFile.warnings.length;
  return `${name} — ${[
    count(recordings.length, 'recording'),
    count(messages, 'data message'),
    count(fitFile.raw.length, 'byte'),
    warnings === 0 ? 'no warnings' : count(warnings, 'warning'),
  ].join(', ')}`;
}

/** The label of the folded list of warnings. */
export function warningsLabel(fitFile) {
  return `Read ${fitFile.warnings.length === 1 ? 'the warning' : `all ${count(fitFile.warnings.length, 'warning')}`}`;
}

/**
 * The picker's labels, one per recording: its number and when it starts.
 * @param {object} fitFile the whole parsed file.
 * @returns {string[]}
 */
export function recordingLabels(fitFile) {
  const recordings = recordingsOf(fitFile);
  return recordings.map((r, i) => {
    const first = r.messages.find((m) => messageTime(m) !== null);
    return `${i + 1} of ${recordings.length}` +
      (first ? `, from ${formatTs(messageTime(first))}` : '') +
      (r.incomplete ? ' (incomplete)' : '');
  });
}

/**
 * The question to ask before saving a file whose stored checksums were wrong when
 * it was opened, or null when they were right.
 * @param {object} fitFile the whole parsed file.
 * @returns {string|null}
 */
export function checksumQuestion(fitFile) {
  const wrong = wrongChecksums(fitFile);
  if (wrong.length === 0) return null;
  const total = recordingsOf(fitFile).length;
  const which = total === 1
    ? 'this file'
    : `recording${wrong.length > 1 ? 's' : ''} ${wrong.join(', ')} of ${total}`;
  return `The checksum of ${which} did not match the contents when it was opened, so it may be damaged. ` +
    'Save it with a corrected checksum? That hides the damage from other programs.';
}
