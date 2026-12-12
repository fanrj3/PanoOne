# P6.2 Area Scheduler Baseline

This directory stores the accepted deterministic mocked comparison between the conservative fixed scheduler and the P6.2 adaptive scheduler.

Regenerate the JSON on a quiet machine with:

```powershell
npm run record:area-scheduler-baseline
```

The recorded report contains all three raw rounds for both modes and both profiles. Its absolute requests/sec values are machine-specific. Compare the speedup ratio, completed work, deterministic failure equality, and error-budget checks before accepting a later result.

The acceptance configuration and interpretation rules live in `docs/area-scheduler-benchmark.md`.
