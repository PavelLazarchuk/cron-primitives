---
'cron-primitives': minor
---

Round-trippable years and scheduler signals.

- `stringify` always writes the seconds field for a schedule with a year, and `parseCron` reads seven fields as seconds, the five standard fields and a year even under `seconds: false`, so `parseCron(stringify(s))` works without the `seconds` flag. A `'0 0 1 1 * 2030'` written by an earlier `stringify` with `seconds: false` now comes out as `'0 0 0 1 1 * 2030'`.
- `scheduleCron` gains `onExhausted`, called once when nothing is left to arm (past years, an impossible date, or beyond `maxYears`). It runs on a microtask, after the last job's promise has settled, and a throw from it goes to `onError`.
- `scheduleCron` treats any thenable a handler returns as the job's promise, so `preventOverlap` and `onError` work with promises from other realms and libraries.
