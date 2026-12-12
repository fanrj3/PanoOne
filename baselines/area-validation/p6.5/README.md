# P6.5 Mocked Area Validation Datasets

- Suite: `p6.5-mocked-area-validation`
- Dataset version: `p6.5-mocked-area-validation-v1`
- Mode: `deterministic-mock`
- Network access: `forbidden`

These fixtures are deterministic synthetic inputs and expected oracles. They contain no live PanoIDs, credentials, server URLs, or local paths.

| Dataset | State | Planned | Checked | Failed | Unique | Coverage | Virtual ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `cancelled-partial-harvest` | cancelled | 16 | 6 | 2 | 2 | 0.1875 | 55 |
| `dense-urban-parity` | completed | 9 | 9 | 0 | 7 | 0.777778 | 45 |
| `filtered-sparse-boundary` | completed | 12 | 12 | 0 | 3 | 0.333333 | 47 |
| `transient-pressure-recovery` | completed | 12 | 12 | 3 | 5 | 0.583333 | 78 |

Regenerate with `npm run record:area-validation-datasets` after intentionally changing definitions or schema.
Validate with `npm run test:area-benchmarks`.
