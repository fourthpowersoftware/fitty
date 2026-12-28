# Milestone 10 — Never lose a byte

Date: 2026-12-28

## Goal

Save returns every byte that was opened, for every legal file shape, and the page says what was opened.

## What changed

1. **Freeze** (Vercel finding, denial of service, low). `ui/inspector.js` works out each message type's packed destinations once, and replays earlier messages only for a message that holds a packed field, over messages of its own type.
2. **Recordings.** `parse()` reads every recording of a joined file on its own. `recordings`, `strayBytes` and `incomplete` are in SPEC.md §5.2 and §6.8, helpers in `app/js/recordings.js`. A file with one recording keeps its shape. A header checksum of 0x0000 stays, and headers above 14 bytes are read and kept. No message can reach past its data section.
3. **Compressed times.** This replaces the model of Milestone 1. The time comes from the header and is no field; a listed field 253 is read from the payload. `app/js/times.js` answers what time a message has. An edit or a lap merge that would move a later time is refused. `renormalizeCompressedTimestamps` now only checks, since nothing can be rewritten. The special case for message 129, field 0, is gone: that is no time in the FIT profile, and outside readers don't use it.
4. **Page.** One status line, warnings in full, a picker for joined files, and a question before a wrong checksum is corrected. `[hidden]` now wins over a class that sets `display`, so the arrows and chip row no longer show with no file open.

No export was removed or renamed.

## Tests

- New: t50 (freeze), t51 (recordings), t52 (compressed times), t53 (page, over the DOM stub), e2e t05 (page, in a browser). Their files are in `test/harness/fixtures.mjs`, all invented.
- Rebuilt on layouts that outside readers accept: the compressed-time fixtures of t07, t13, t14, t17, t23, t34, t37, t39, t40. t40 and t07 used to expect a warning when a layout has no field 253; that is the normal shape, so they now expect none.
- t05 expects a 15-byte header to be accepted. t19 expects the new reason text for field 253.
- The e2e runner skips only the tests that need the sample ride, not the whole suite.

## Verification

- `node test/run-all.js` without the sample ride: every file that can run passes. The 24 that need it were compared with `main` over an invented ride, and fail at the same assertions about the real one, no more and no fewer.
- Garmin's SDK 21.223.0 reads one, two and three recordings and a zero header checksum without errors, before and after a save.
- fitdecode 0.11.0 and fitparse 1.2.0 give the times that the rebuilt fixtures and C1 and C2 assert. Where no earlier time exists they return the bare 5 bits; Fitty shows no time. Neither reader opens t34's developer fields, so its times were compared with those left out.
- 378,042 random files, made by joining, cutting and corrupting the test files: every one that Save doesn't refuse and whose checksums are right comes back byte for byte. After a time was edited, no other time had moved.
- Not yet seen in a real browser. `test/e2e/t05-recordings.js` is written but has not been run.

## Still to run, with the sample ride in place

- `node test/run-all.js` and `npm run test:e2e`.

## Out of scope or next

- Repairing damaged files, joining or splitting recordings.
- Milestone 11.
