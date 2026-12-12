# Goldens

Recorded behaviour of PanoOne 0.6.6, used as the parity oracle for the
all-in-plugin refactor ([design §20.1](../../docs/architecture/all-in-plugin.md#201-characterization-before-extraction)).
Each file is one scenario from `scripts/goldens/scenarios/`: for every step it
holds the exit code, the summary line, the requests the run made, and every
output file (images by SHA-256, CSV rows, list lines, JSON with run-specific
values masked).

The fixture server (`scripts/fixtures/`) answers every source request with
synthetic responses, so no recorded imagery is stored here and no run reaches
the internet. A request without a fixture route fails the scenario.

Since M5 step 4c the GSV ID scenarios (`gsv-standalone`, `gsv-modes`) run
through Kernel acquisition: `panoon-tui` hands the IDs to the local service.
Their files were recorded again on that path after a comparison with the
0.6.6 recordings. The differences that stay are in the dev notes (M5) and in
findings F-019, F-066, F-067 and F-068.

## Running

Build `panoon-tui` with the `test-fixtures` feature. Only that feature honours
`PANOONE_TEST_FIXTURE_ORIGIN`; release builds never redirect requests.

```sh
cargo build --manifest-path src-tauri/Cargo.toml --no-default-features --features test-fixtures --bin panoon-tui --bin panoon-worker
npm run goldens                      # compare with the recorded files
npm run goldens -- --update          # record them again
npm run goldens -- gsv-standalone    # one scenario
```

`--tui <path>` (or `PANOONE_GOLDEN_TUI`) picks another binary, and `--keep`
keeps the run's folder and logs. Mapillary area discovery runs
`mapillary-runtime/fetch.py` from the checkout with `PANOONE_GOLDEN_PYTHON`
(default `python`), which needs `mapillary-runtime/requirements.txt`.

The runner gives every run its own diagnostics folder, its own CLI config
(`PANOON_CLI_CONFIG`; `panoon-tui` records each download in its history), and an empty
`MAPILLARY_ACCESS_TOKEN`; scenarios set a fake token where they need one, so a
real token never reaches a run or a golden. The `Goldens` workflow runs all
scenarios on PRs into `all-in-plugin`.

## What is masked

Paths of the temporary workspace become `<workspace>` (written with `/`), the
fixture server's address becomes `<fixture>`, UUIDs become `<uuid>`, and fields
named `…At`, `…AtMillis`, `elapsed…` or `…duration` become `<volatile>`. A
scenario can mask more keys (`volatileKeys`) and sort JSON arrays whose order
0.6.6 does not fix (`unorderedJson`), and leave out requests that 0.6.6 sends or
not depending on timing (`unstableRequests`). SQLite databases and locks (the download
index under `.panoon/`, discovery checkpoints) are recorded as present only;
reruns show their effect. A failed run records the message of its last error.

## Scenarios

| Scenario | Covers |
| --- | --- |
| `gsv-standalone` | GSV by pano ID in standalone mode: successes, a missing date, metadata and tile retries, 404, short and unparseable metadata, a missing location, a tile that stays 404, an invalid ID; a rerun over existing output; `--retry-failed` |
| `gsv-modes` | GSV zoom 2 stitched from 8 tiles and resized, levels that are not multiples of the tile size, automatic zoom for a resize target, the source size, depth previews and descriptions (valid, undecodable and missing payloads), depth descriptions alone |
| `gsv-area` | GSV area collection as the desktop app runs it (the Python runtime's `quick_fetch` against the local service): tile mode and sample mode, each with planner v1 (region boundary) and v2 (query-unit boundary); a panorama outside the region in a tile it touches, an earlier capture, a linked panorama near one and another far away, no capture date, a row without a location, a tile retried after 500, a SingleImageSearch retry after 500; a tile that keeps failing (five recoveries, then `failed`) |
| `gsv-area-cli` | GSV area collection through `panoon-tui area start/poll/result` and `area strategy list`: the default strategy (fast-geophoto with StreetViewDownload compatibility), `--strategy dense-rpc-grid` alone (F-023), the RPC search mode with SingleImageSearch answering 404 and coverage tiles as the fallback, a tile that keeps failing |
| `mapillary-ids` | Mapillary by image ID through the Graph API: panorama and perspective images, computed geometry and compass, metadata and thumbnail retries, Graph 404, a response for another ID, missing `is_pano`, size link, date, compass or geometry; rerun; `--retry-failed`; an invalid ID; no token |
| `mapillary-saved` | Mapillary from saved metadata with automatic size selection: escalation past a too-small response, an original below the target, expired links without and with a token, a refused refreshed link, a missing width, no large-enough link; `--retry-failed`; rerun |
| `mapillary-area` | Mapillary area discovery through the Python runtime and download: two zoom-14 tiles, a tile retry after 429, a sequence over two Graph pages, images outside the box or with a computed point outside it, an empty sequence; a rerun from the discovery cache |

The area scenarios start `service-runtime/server.js` on a free loopback port with
its job state in the run's folder (`scripts/goldens/area-service.mjs`), and set
`AREA_COLLECTION_RETRY_BASE_MS=200`: 0.6.6 retries a job with failed probes after
30 s, 60 s and so on, and the setting starts the same schedule at 200 ms. Both
scenarios share one synthetic world (`scripts/fixtures/cassettes/gsv-area.mjs`)
that answers coverage tiles and SingleImageSearch. Not recorded: the
`official-metadata` strategy, which needs a Google Maps API key, and the `hybrid`
and `custom` strategies.

Scenarios can also mask text with regular expressions (`masks`, for clock-based
job IDs and request timing), and record requests that 0.6.6 repeats a
timing-dependent number of times only once (`uncountedRequests`). JSON lines
(`.ndjson`, `.jsonl`) are compared as sorted sets of lines.

The service scenarios need `panoon-worker` built with the same feature, next
to `panoon-tui`: the local service runs acquisition tasks in it (F-061). They
also need `service-runtime` packages installed (`npm ci --prefix
service-runtime`). Every process a scenario starts is stopped with its
children when the scenario ends.

The run's folder is the resolved long path of its temporary folder. 0.6.6
records paths differently when an output folder's path and its resolved form
differ (F-022), and the CI runner's temporary folder is an 8.3 short path. The
junction steps of `gsv-node-mode` recorded that case until the scenario was
retired (F-069).

The goldens are recorded on Windows, and the `Goldens` workflow runs there too:
some messages carry the operating system's error text.

## Retired scenarios

`gsv-node-mode` recorded GSV downloads in 0.6.6 Node mode: a controller and two
workers on the legacy LAN protocol. M5 step 4c retired that protocol for GSV
(workers refuse GSV tasks), so the scenario and its file were removed; git
history keeps them. F-069 tracks the golden that replaces it.

## Built-in operations

`operations.json` pins every built-in operation (design §9.2, M2): each one
with its defaults and fixture inputs, once per value of each choice parameter,
and in three chains, on synthetic GSV and Mapillary records, with and without
records whose time is missing or invalid. It holds the validation report, the
output's record count and SHA-256, the step reports, or the error. Changing an
operation's code must leave it identical.

```sh
src-tauri/binaries/python-runtime/python/python.exe scripts/goldens/operations.py            # compare
src-tauri/binaries/python-runtime/python/python.exe scripts/goldens/operations.py --update   # record again
src-tauri/binaries/python-runtime/python/python.exe scripts/goldens/operations.py --dump out  # every output, to diff
```
