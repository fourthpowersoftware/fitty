# Milestone 10.1 — Lap / dataprofile robustness

Date: 2026-12-29

Ported from the local `fit-file-editor` line, where it was Milestone 10 (commit `aa4750f`, 2026-12-26). It is 10.1 here because Milestone 10 is "never lose a byte" and the plan already gives 11 to "proof on a fresh clone".

## What changed

1. **`app/js/ui.js`, picker.** A load that finishes, or fails, after a newer pick is dropped. Before, the page could say `second.fit` and hold the data of `first.fit`.
2. **`app/js/ui.js`, save merge.** The selected message stays selected when the merge removes others before it.
3. **`app/js/ui/inspector-dom.js`.** An edit or clear looks up the message when it is made, and reports an error if the message has left the file.
4. **`app/js/dataprofile/merge.js`.** Extremes are found in a loop, since spreading a very long ride into `Math.min`/`Math.max` overflows the stack. Points and regions without a finite time are skipped.
5. **`app/js/dataprofile/laps.js`.** `startT`/`endT` are `null` when a point is missing or has no finite time. `buildProfileData` already leaves such points out, so this guards direct callers.

No wire-format or public API change.

## Tests

`test/t41-lap-dataprofile-robustness.js`, with two changes from the local version:

- The picker race uses two files that differ, and covers a late failure. The original loaded the same bytes twice and passed without the fix. It no longer needs the sample ride.
- New: save merge keeps the selected message.

Undoing any one of the five changes fails at least one check.

## Verification

With the sample ride in place: `node test/run-all.js` 41/41, `npm run test:e2e` 5/5. This also completes the runs that the Milestone 10 note lists as still to do.

## Out of scope or next

The local line's Milestones 11–17. Its timeline and lap tools read field 253 directly and have to use `messageTime()` from `app/js/times.js`, or they miss times held in compressed headers.
