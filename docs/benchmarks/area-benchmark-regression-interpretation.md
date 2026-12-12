# Area Benchmark And Regression Interpretation

## Purpose

This document explains how to interpret PanoOn area-collection validation datasets, deterministic baselines, dedicated benchmarks, optional live measurements, and source-bound comparison reports. It provides a repeatable review method for developers and release operators without turning one pair of numbers into an automatic product decision.

The generic interpretation guidance has no universal pass/fail threshold and creates no release blocker. A dedicated benchmark may define its own workload-specific checks; those checks apply only to that documented benchmark and do not become global policy by implication.

## Evidence Classes

The evidence types answer different questions. They are complementary, not interchangeable.

| Evidence | What it can establish | What it cannot establish |
| --- | --- | --- |
| Mocked validation datasets | Deterministic counting, filtering, duplicate, failure, cancellation, coverage, and virtual-timing arithmetic | Live Google availability, production throughput, network behavior, or current PanoID density |
| Deterministic strategy baselines | Stable collector planning, parsing, deduplication, scheduler wiring, result shape, and business-output regression | Absolute production speed, current Street View inventory, quota safety, or cross-machine performance |
| Dedicated mocked benchmark | Performance behavior under its fixed workload, rounds, latency, failure input, and explicit benchmark-local thresholds | General production performance or behavior outside that benchmark configuration |
| Optional live baseline | Observed end-to-end behavior for one area, strategy, machine, network, service state, and time window | A timeless expected count, source-code causality, or reproducible results without repeated controls |
| JSON comparison report | Source-bound numeric deltas, workload identity, context changes, warnings, and metric availability | Statistical significance, root cause, quality acceptance, or a release decision |

A strong regression conclusion normally uses more than one class. Deterministic evidence isolates code behavior; repeated timing evidence measures performance; live evidence checks external realism.

## Vocabulary

- **Baseline**: the previously accepted observation used as the left side of a comparison. Accepted means reviewed for its intended purpose, not universally correct forever.
- **Candidate**: the newer or proposed observation used as the right side.
- **Delta**: `candidate - baseline`. Positive always means the number increased; it does not automatically mean the product improved.
- **Percent delta**: `100 * delta / abs(baseline)`. It is `null` when the baseline is zero and the candidate is nonzero, because an infinite percentage would be misleading.
- **Change**: `increase`, `decrease`, `unchanged`, or `unavailable`. This is arithmetic direction only.
- **Preference**: `higher`, `lower`, or `informational`. It is a reading hint, not an acceptance threshold.
- **Comparability status**: `comparable` or `caution`. It describes measurement context, not candidate quality.
- **Context change**: a source, algorithm, state, runtime, or machine difference preserved beside the metrics.
- **Regression**: a repeatable harmful change against an explicit user, quality, correctness, reliability, or performance expectation after plausible confounders have been examined.

## Start With Comparability

Run the source-bound comparator before interpreting deltas:

```powershell
npm run compare:area-baseline-reports -- `
  --baseline <accepted.json> `
  --candidate <candidate.json>
```

The comparator rejects different areas, bounds, crawl distances, baseline-spec versions, strategies, modes, probe limits, configured concurrency, coverage grids, strategy contracts, or live timeouts. Do not bypass a rejected match by editing JSON. Collect a matching candidate or state explicitly that the experiments answer different questions.

For an accepted comparison, inspect in this order:

1. Confirm both source hashes, source roles, strategy, area, mode, and run states.
2. Read every comparability warning before reading percentages.
3. Inspect quality and completion metrics.
4. Inspect request efficiency and throughput.
5. Inspect duration and memory only after workload and environment are credible.
6. Compare repeated observations when timing or live behavior matters.
7. Record a human interpretation with evidence and follow-up, not only a color or verdict word.

`comparable` means the tool found no defined caution condition. It does not mean the candidate passed. `caution` means interpretation needs context; it does not mean the candidate failed.

## Read Quality Before Speed

Performance gains are useful only when the result remains fit for the user's purpose. Review the metrics as a connected set.

### Unique PanoIDs

Higher `uniquePanoids` can indicate better discovery, but it can also result from more completed probes, external Street View changes, or different filtering outcomes. Read it with checked probes, spatial coverage, duplicate ratio, errors, source mode, and collection time.

A lower count is concerning when the workload is identical and repeated deterministic runs or closely timed live controls also show lower spatial coverage. A lower count alone is not enough to identify the cause.

### Checked Probes

`checkedProbes` is informational. More checked probes may mean better completion, but it may also mean extra work. Fewer may indicate efficiency, early sample completion, cancellation, an error budget, or incomplete execution.

Never praise a lower duration when checked probes also fell unexpectedly. First determine whether the candidate completed equivalent useful work.

### Duplicate Ratio

A lower `duplicateRatio` often indicates less repeated observation work. It is favorable only when unique yield and spatial coverage remain healthy. Reduced overlap can also remove corroborating coverage or expose gaps.

A higher duplicate ratio with stable coverage may indicate inefficient probe overlap. A higher ratio accompanied by materially broader coverage may be a deliberate tradeoff rather than a defect.

### Error Rate

`errorRate` is failed probes divided by checked probes. It is unavailable when checked probes are zero. Inspect `errorsByCategory` in the source report to distinguish timeout, HTTP 429, HTTP 5xx, quota, parse, cancellation, and unknown failures.

Zero errors are not automatically good if the run checked less work. Increased 429 or quota failures alongside higher concurrency or request rate suggest source pressure, not merely slower code.

### Spatial Coverage

`spatialCellsTotal` is informational and should remain fixed for a valid comparison. `spatialCellsWithPanoids` and `spatialCoverageRatio` describe how broadly accepted results occupy the fixed summary grid.

Coverage ratio is a summary, not a proof that every road or neighborhood was sampled. Use P6 coverage and gap-classification layers when investigating local holes, filtered areas, expected emptiness, or low-confidence cells.

## Read Efficiency And Performance Together

### Requests Per Second

Higher `requestsPerSecond` means requests completed faster under that run's conditions. It says nothing by itself about useful yield. Read it with error rate, duplicate ratio, unique PanoIDs per second, checked probes, and source pressure.

### Unique PanoIDs Per Second

`uniquePanoidsPerSecond` is closer to useful collection yield than raw request rate. It can still rise by sacrificing coverage balance or accepting a different live inventory, so quality metrics remain primary.

### Total Duration

Lower `durationMillis` is meaningful only for equivalent work. Timer resolution, CPU load, storage state, power mode, process startup, cache state, and network conditions can move it without a code regression.

Prefer median duration across paired rounds. Never select the single fastest run from each side.

### Memory Footprint

Interpret `memoryFootprintBytes` only when availability is `both` and the source measurement has the same meaning on both sides. `none`, `baseline-only`, or `candidate-only` means no memory delta can be claimed.

RSS is process- and allocator-sensitive. Repeat large-memory observations and retain the exact measurement field and workload before treating an increase as persistent.

## Repetition And Noise

One deterministic correctness mismatch can be actionable because the inputs and transport are fixed. One wall-clock or live delta usually is not enough.

For generic timing investigation when no dedicated method overrides this guidance:

1. Warm each path once outside the measured set.
2. Run at least five paired measured rounds when practical.
3. Alternate order (`baseline`, `candidate`; then `candidate`, `baseline`) to reduce drift and thermal/order bias.
4. Keep machine, Node version, CPU power mode, background load, network, output storage, concurrency, probe limit, and timeout stable.
5. Compare medians, not minima or maxima.
6. Retain every source JSON and comparison JSON.

For a series `x`, use:

```text
median = middle value after sorting
MAD = median(abs(x - median))
relative spread (%) = 100 * MAD / abs(median)
```

If the median is zero, report the absolute spread instead of dividing. Treat a single candidate delta that sits inside ordinary baseline run-to-run spread as inconclusive. When historical spread is missing, collect it rather than inventing confidence from one pair.

The dedicated scheduler benchmark intentionally uses its own warm-up, alternating order, three measured rounds, median, controlled failures, and explicit local thresholds. Follow that benchmark's method exactly; do not silently replace it with the generic five-pair suggestion.

## Deterministic Interpretation

For mocked datasets and deterministic strategy baselines:

- Count, state, filter, error, duplicate, date, and coverage changes are expected to be reproducible.
- Virtual timing validates arithmetic and scheduler inputs, not wall-clock throughput.
- Machine-dependent fixture duration and throughput should not be used as production claims.
- An unchanged business structure with small wall-clock movement is normally timing noise, not a functional regression.
- A changed deterministic count or coverage result deserves source-level investigation even if the candidate is faster.

Use the mocked degraded and partial scenarios to isolate behavior before attributing a live anomaly to production code.

## Live Interpretation

Live measurements add external variables:

- Street View panoramas can be added, removed, replaced, or re-dated.
- Network routing, congestion, DNS, TLS setup, and service latency vary.
- Quota, throttling, HTTP 429, HTTP 5xx, and undocumented endpoint behavior can change independently of PanoOn.
- Time of day and geographic density affect observed yield and duration.

Prefer baseline and candidate live runs in the same short observation window with alternating order. Repeat the pair, keep the external-only source files, and compare the deterministic path from the same commits. A live count change with unchanged deterministic behavior is evidence of drift or environment first, not proof of a code regression.

Do not promote a live observation into a timeless expected PanoID count. Do not commit credentials, request URLs, server locations, or local paths with interpretation notes.

## Common Multi-Metric Patterns

| Pattern | Responsible interpretation |
| --- | --- |
| Requests/sec rises; unique PanoIDs/sec, coverage, errors, and duplicates remain stable | Evidence of a likely performance improvement; confirm across paired medians |
| Duration falls while checked probes or coverage also fall | Work changed or quality regressed; do not call it a speedup |
| Requests/sec rises; unique PanoIDs/sec is flat; duplicate ratio rises | More request activity without proportional yield; investigate overlap and scheduling |
| Duplicate ratio falls; unique yield and coverage remain stable | Evidence of improved probe efficiency |
| Unique count rises; checked probes and coverage also rise | Possible completion or coverage improvement; inspect why more work completed |
| Error rate rises with HTTP 429/quota categories | Source-pressure regression or environment limit; inspect concurrency and backoff |
| Same commit shows a small duration delta within historical spread | Run-to-run noise until repeated evidence says otherwise |
| Live unique count falls while deterministic outputs remain identical | External inventory/environment drift is plausible; repeat live controls |
| Memory is present on only one side | Memory comparison is unavailable, not zero and not unchanged |

## Human Interpretation Labels

These labels are for review notes, not fields emitted by the generic comparator:

- **No material evidence of regression**: required behavior is preserved and repeated changes remain within known noise or are too small to matter for the stated user requirement.
- **Candidate tradeoff**: one dimension improves while another relevant quality, reliability, performance, or resource dimension worsens.
- **Suspected regression**: a harmful delta is visible, but repetition, context control, or root-cause evidence is incomplete.
- **Confirmed regression**: the harmful change is repeatable under controlled comparable conditions, exceeds ordinary variation or violates an explicit feature/benchmark requirement, and plausible confounders have been checked.
- **Inconclusive**: sources are partial, context differs materially, data is unavailable, live drift dominates, or the sample is too small.

Do not convert these labels into automatic release policy without a separately reviewed metric, workload, threshold, repetition rule, owner, and override/audit process.

## Dedicated Benchmark Results

Some dedicated benchmark reports include `passed` because their methods already define named checks and thresholds. Interpret that field only within the benchmark's documented scope.

For example, the P6.2 scheduler benchmark's speedup and error-budget checks establish scheduler scaling under deterministic mocked latency. They do not establish live API safety, current PanoID coverage, image-download speed, or release readiness for unrelated features.

A generic area comparison cannot override a failed dedicated check. Conversely, a passing dedicated benchmark cannot erase a deterministic correctness mismatch or live coverage problem.

## Baseline Acceptance And Retention

Choose an accepted baseline deliberately:

- use a known clean source commit and a complete run;
- verify the intended workload and evidence class;
- preserve the original JSON unchanged;
- retain source hashes, comparison ID, environment context, warnings, and repeated rounds;
- record why the baseline was accepted and which user requirement it represents;
- replace it only through an explicit review, not because a newer file exists.

Do not hand-edit a source or comparison report to make it comparable. Regenerate it. Hash changes are evidence that the source changed.

## Review Record Template

Keep this note beside release evidence or an investigation record:

```text
Comparison ID:
Baseline source hash / commit:
Candidate source hash / commit:
Evidence class and workload:
Comparability status and warnings:
Measured rounds and order:
Baseline median / spread:
Candidate median / spread:
Quality and completion findings:
Efficiency and performance findings:
Memory finding or availability:
Human interpretation label:
Confounders checked:
Follow-up evidence required:
Reviewer and date:
```

The note should explain the user's impact in plain language. A percentage without workload, spread, and quality context is not a complete regression assessment.

## Related Commands And Contracts

```powershell
npm run test:area-benchmarks
npm run compare:area-strategy -- --help
npm run compare:area-strategy:live -- --help
npm run compare:area-baseline-reports -- --help
npm run bench:area-scheduler
npm run test:area-benchmarks
```

See:

- `docs/area/area-validation-dataset-schema.md`;
- `docs/area/area-strategy-runner.md`;
- `docs/benchmarks/live-area-baseline-runner.md`;
- `docs/benchmarks/area-baseline-comparison-report.md`;
- `docs/benchmarks/area-scheduler-benchmark.md`;
- `docs/benchmarks/benchmark-usage.md`.
