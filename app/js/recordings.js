/**
 * The recordings of a parsed file (SPEC §6.8). A FIT file holds one recording,
 * or several joined end to end. `parse()` lists them under `recordings` only
 * when there are two or more, so a file with one keeps its plain shape; the
 * helpers here let callers treat both alike.
 *
 * Depends on: crc16.
 */

import { crc16 } from './crc16.js';

/**
 * Every recording of `fitFile`, in file order. Each has its own `header`,
 * `messages`, `fileCrc`, `warnings`, `incomplete` and `raw`.
 * @param {object} fitFile a parsed FitFile.
 * @returns {object[]} at least one entry; the file itself when it holds one.
 */
export function recordingsOf(fitFile) {
  return Array.isArray(fitFile.recordings) ? fitFile.recordings : [fitFile];
}

/**
 * Put `recording` in place of the one at `index`, as undo does.
 * @param {object} fitFile a parsed FitFile (changed in place when it is joined).
 * @param {number} index 0-based.
 * @param {object} recording
 * @returns {object} the file to go on with.
 */
export function replaceRecording(fitFile, index, recording) {
  if (!Array.isArray(fitFile.recordings)) return recording;
  fitFile.recordings[index] = recording;
  if (index === 0) {
    fitFile.header = recording.header;
    fitFile.messages = recording.messages;
    fitFile.fileCrc = recording.fileCrc;
  }
  return fitFile;
}

/**
 * The 1-based numbers of the recordings whose stored checksums were wrong when
 * the file was opened. A header checksum of 0x0000 means "not given", which is
 * legal. Saving writes correct ones, which would hide that the file was damaged,
 * so the page asks first.
 * @param {object} fitFile a parsed FitFile.
 * @returns {number[]}
 */
export function wrongChecksums(fitFile) {
  const wrong = [];
  recordingsOf(fitFile).forEach(({ raw, header, fileCrc }, i) => {
    if (!raw || !header) return;
    const end = Math.min(raw.length, header.size + header.dataSize + 2) - 2;
    const headerWrong = header.size >= 14 && header.dataCrc !== 0 && header.dataCrc !== crc16(raw, 0, 12);
    if (headerWrong || fileCrc !== crc16(raw, 0, end)) wrong.push(i + 1);
  });
  return wrong;
}
