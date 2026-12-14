# Orchestrator performance evaluation — current-dev + Direct Build fix

Deterministic offline artifact. No live provider call was made.

- Clock: `real`; recorder: enabled; events: 23; dropped: 0; open: 0
- Active child intervals: 2 (11 ms)
- Repeated check signatures: 0; first-pass outcomes: 0

## Stages

| Stage | Events | Unknown | Exclusive ms |
| --- | ---: | ---: | ---: |
| dispatch | 1 | 0 | 8 ms |
| repair | 1 | 0 | 3 ms |
| report | 2 | 0 | 0 ms |
| tools | 4 | 0 | 2 ms |
| snapshots | 6 | 0 | 0 ms |
| stats | 5 | 0 | 0 ms |
| parent | 2 | 0 | 0 ms |
| outcome | 2 | 0 | 0 ms |

## Disposition

- Comparison: NOT RUN — no authorized real-recorder export.
- First-pass target (`<= 1.5x` median / `<= 2x` p90): unverified; a bounded pilot would be descriptive only.
- Row 25 bootstrap/Git/checkpoint gate: deferred (0 ms measured, below 5%); no change.
- No measured performance claim and no production readiness claim is made.
- No stage/commit/push and no installed-runtime edit were performed; no Director port.

## Data quality

- observed spans are wall-clock intervals, not proven provider compute
