# P6.1 Current Strategy Baselines

- Suite: `p6.1-current-default-strategies`
- Mode: `deterministic-mock`
- Generated: `2026-10-26T14:37:19.617Z`
- Source commit: `c87c2d6`
- Behavior fingerprint: `566e2d8d68081644fce683008745d8ae14ec7540d10854eac5b8e4a8c90e5b31`

These are deterministic local collector baselines, not live Google/API speed or coverage claims.

| Area | Strategy | Planned | Checked | Unique | Duplicates | Duplicate ratio | Requests | Duration ms | Requests/s | Coverage cells |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `melbourne-small` | `fast-geophoto` | 8383 | 8383 | 15 | 8165 | 0.998166 | 225 | 81 | 2777.78 | 13/100 |
| `melbourne-small` | `dense-rpc-grid` | 8383 | 8383 | 20 | 8363 | 0.997614 | 8383 | 113 | 74185.84 | 20/100 |
| `melbourne-small` | `hybrid` | 8436 | 8436 | 15 | 8218 | 0.998178 | 225 | 82 | 2743.9 | 13/100 |
| `new-york-medium` | `fast-geophoto` | 50290 | 50290 | 72 | 48392 | 0.998514 | 1296 | 362 | 3580.11 | 59/100 |
| `new-york-medium` | `dense-rpc-grid` | 50290 | 50290 | 72 | 50218 | 0.998568 | 50290 | 555 | 90612.61 | 59/100 |
| `new-york-medium` | `hybrid` | 50629 | 50629 | 72 | 48715 | 0.998524 | 1296 | 364 | 3560.44 | 59/100 |

Regenerate with `npm run record:area-strategy-baselines` after behavior-relevant source changes.
Validate with `npm run test:area-benchmarks`.
