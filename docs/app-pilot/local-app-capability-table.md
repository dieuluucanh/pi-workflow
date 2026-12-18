# Local existing-window capability table (offline build)

Updated: 2026-12-18. This is an **offline capability table**, not a live qualification.
A row may claim existing-window support only when every required column is `qualified`.

| App / version | target-only read | exclusion | continued provider access | literal set-empty-text | real keyboard typing | final verification | recovery | unsaved indicator |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| cooperative-fixture / fixture-1 | qualified (offline) | qualified (cooperative fixture channel) | qualified (offline) | qualified (offline) | unavailable — no target-addressed event facility | qualified (offline) | qualified (offline) | qualified (fixture status) |
| Notepad / Windows 11 26300 packaged | not-run | not-run | not-run | not-run | unavailable | not-run | not-run | not-run |
| Notepad / classic Win32 | unqualified | unqualified | unqualified | unqualified | unavailable | unqualified | unqualified | unqualified |

## Interpretation

- The cooperative fixture demonstrates the adapter contract only and **never enables a third-party app**.
- Stock local Notepad remains **unqualified** until an authorized live trial on the actual installed build proves exclusion, continued UI Automation provider access, one target-addressed literal set on a confirmed-empty editor, complete-value verification, open/unsaved state, operator input rejection and recovery.
- Actual keyboard/typing semantics are refused with `TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING`; a value assignment is never presented as physical keyboard input.
- The first failed predicate is returned as a bounded code (for example `LOCAL_EXCLUSION_UNQUALIFIED`, `PROVIDER_UNAVAILABLE_WHILE_EXCLUDED`, `UNSAVED_INDICATOR_UNAVAILABLE`) together with the available facilities list.
- Per-window `EnableWindow` exclusion is implemented by `ReservationWatchdog` with saved previous state, independent read-back, recovery on release/fence/expiry/pipe-close and a refusal when the app had already disabled the window. Watchdog-crash and modal/owner-change limits still require live qualification.
