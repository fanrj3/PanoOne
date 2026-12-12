# Benchmark baselines

Benchmarks for the performance budgets of
[design §18](../../docs/architecture/all-in-plugin.md#18-performance-and-resource-budgets),
measured on 0.6.6 code in M0. Later milestones run the same workloads on the new code
and compare its medians with 0.6.6's: for example, GSV ID-list acquisition must take
at most 105% of 0.6.6's time.

| File | Machine |
| --- | --- |
| `ci-windows-2022.json` | GitHub Actions `windows-2022` (Intel Xeon Platinum 8370C, 2 cores), from the `Benchmarks` run of PR #38 |
| `installer-size-windows.json` | [Installer size](#installer-size) with the bundled CPython, from the 0.6.6 Windows installer (sizes do not depend on the machine) |

## Comparing

Compare the new code with 0.6.6 measured on the same machine in the same job, not with this file. GitHub's `windows-2022` runners don't all have the same CPU:

| Workload | AMD EPYC 9V45 | Intel Xeon Platinum 8370C |
| --- | --- | --- |
| `gsv-ids-standalone` | 33.3 s | 86.9 s |
| `gsv-depth-standalone` | 17.8 s | 45.0 s |

Both runs were on the same day, both runners had 2 cores, and each run's five timings were within 2% of one another. A later milestone's workflow should build 0.6.6 from the end of M0 (which has the fixture hooks) as well as the new code. It runs each workload for both in one job and checks the ratio of the medians against §18. This file records what 0.6.6 does and how much its timings vary; it is not a pass mark.

## Running

Build release binaries with fixture redirection, then run every workload:

```sh
cargo build --release --manifest-path src-tauri/Cargo.toml --no-default-features --features test-fixtures --bin panoon-tui --bin panoon-worker
npm ci --prefix service-runtime
node scripts/benchmarks/run.mjs --label <machine>
```

Options:

- `--runs N`: timed runs per workload (default 5).
- `--warmup N`: unrecorded runs before them (default 1).
- `--tui <path>`: the `panoon-tui` binary (default `src-tauri/target/release`).
- `--out <file>`: where to write the results (default `baselines/benchmarks/<label>.json`).
- `--keep`: keep each run's folder.
- Workload names: run only those workloads.

Each run starts from scratch: its own folder, fixture server, local service and workers. Only `measure` is timed. Setup, such as starting the controller and workers or writing saved metadata, is not. A file records:

- the median, minimum, maximum and every run's wall time;
- the requests per host from the first timed run;
- tiles per second for GSV acquisition;
- the machine, the commit, and the hash of the `panoon-tui` binary;
- the latency profile.

A full run takes about half an hour. The numbers are wall times, so don't run anything else heavy at the same time. On an 8 GiB machine, close other large programs first: one local run on the development VM was stopped for low memory. The results file is written after each workload, so a stopped run keeps what it finished.

The `Benchmarks` workflow runs every workload on `windows-2022` and uploads the file as an artifact. It runs for pull requests into `all-in-plugin` that change `scripts/benchmarks`, and on manual dispatch.

## Workloads

| Workload | Budget (§18) | What runs |
| --- | --- | --- |
| `gsv-ids-standalone` | GSV ID-list acquisition, standalone (≤ 105%); GSV tile throughput (≥ 95%) | `panoon-tui download --provider google`, 100 panoramas at the default zoom 3 (32 tiles each), resized to 2048x1024, 16 workers |
| `gsv-ids-node-2` | GSV ID-list acquisition, Node mode with 2 workers (≤ 105%) | `panoon-worker controller`, two `panoon-worker run` processes with their default 8 tasks, `panoon-tui workers job create/poll`, the same 100 panoramas |
| `gsv-depth-standalone` | GSV acquisition with depth maps, standalone (≤ 115%) | 50 panoramas at zoom 3 with `--depth-maps` |
| `gsv-depth-kernel-standalone` | GSV acquisition with depth maps, standalone (≤ 115%) | Kernel acquisition of the same 50 panoramas with JPEG, depth PNG and depth JSON |
| `gsv-depth-node-4` | GSV acquisition with depth maps, Node mode with 4 workers (≤ 115%) | The same 50 panoramas through a controller and four workers |
| `gsv-area-tile` | GSV area collection (≤ 110%) | The desktop path (Python `quick_fetch` and the local service), tile mode, planner v2, over 8x8 coverage tiles |
| `gsv-area-sample` | GSV area collection (≤ 110%) | The same path in sample mode over 4x4 tiles, 100 m spacing |
| `mapillary-discovery` | Mapillary discovery (≤ 110%) | `mapillary-runtime/fetch.py` with the request the download job sends: 60 sequences of 25 images over a box of zoom-14 tiles, 16 workers |
| `mapillary-acquisition` | Mapillary acquisition with one forced URL expiry (≤ 105%) | `panoon-tui download --provider mapillary` from saved metadata, 200 images at size 2048; one saved link answers 403 and is refreshed through the Graph API |
| `mapillary-acquisition-kernel` | Mapillary acquisition with one forced URL expiry (≤ 105%) | `panoon-tui acquisition start` on a saved Mapillary project, using the same 200 images, thumbnail delays, 16 workers and one expired link |

Pass `gsv-ids-standalone gsv-ids-kernel-standalone` to compare the current
legacy and Kernel v2 paths on the same 100 GSV panoramas. The Kernel
workload imports a saved project and starts its loopback controller before
timing. Set `PANOONE_GOLDEN_PYTHON` to the local data engine interpreter
and `PANOONE_BENCH_WORKER` if the matching Worker binary lives outside
the TUI directory.

Pass `gsv-depth-standalone gsv-depth-kernel-standalone` to compare both
GSV depth download paths. The fixture checks that every panorama has an
image, a depth PNG and a depth JSON sidecar. Pass
`gsv-depth-kernel-standalone gsv-depth-kernel-node-4` to compare local
Kernel acquisition with four P4 executors on the same fixture.

Pass `gsv-area-tile gsv-area-kernel-tile` or `gsv-area-sample gsv-area-kernel-sample`
to measure area collection on the same fixture. The legacy entry writes
a metadata JSON export. Kernel discovery includes importing the results
into a saved project.

Pass `mapillary-acquisition mapillary-acquisition-kernel` to measure both
Mapillary download paths on the same machine. The opt-in Kernel workload
uses the same Python and Worker overrides. It imports the fixture records
and starts the controller before timing. Each run checks that all 200
images were saved and that the expired link triggered one successful Graph
request. The report contains both local timings for comparison with the
0.6.6 reference run on that machine.

Not measured here:
- desktop start-up, which has its own bundle checks;
- budgets for parts that don't exist in 0.6.6: the egress gateway, PPP streaming, plugin start-up and memory, and TLS on the LAN.

## Node mode in 0.6.6

The Node-mode references include two 0.6.6 bugs in [the findings log](../../docs/plugins/findings.md):

- **F-027:** heartbeats and uploads fail because the controller's keep-alive is shorter than the worker's connection pool, so leases run out and tasks run again.
- **F-028:** with depth maps, tile requests time out.

On the two CI runners above, 50 panoramas with depth maps took 4.7 times (213.0 s against 45.0 s) and 11 times (200.8 s against 17.8 s) as long through four workers as standalone. Staying within 115% of 0.6.6 there would be easy and say little. So, by the product owner's decision D18, Node mode is compared with standalone instead. It should be close to the standalone time on the same machine; a run over 1.5 times standalone is flagged for a look, but this is not a gate.

Each benchmark worker gets its own diagnostics folder, as a worker on its own machine has. Workers sharing one folder collide on its files (F-030).

## Fixtures and latency

The workloads use the synthetic fixtures of the goldens (`scripts/fixtures`).

- **Latency.** §18 asks for latency drawn from recorded timings. No real responses are recorded, so `scripts/benchmarks/latency.mjs` stands in: each host and path gets a log-normal delay with a chosen median and 95th percentile (for example, tiles 60 ms and 180 ms, metadata 120 ms and 300 ms, the Mapillary Graph API 180 ms and 450 ms). Delays are a deterministic function of each request and its repeat count, so two implementations that make the same requests wait the same time.
- **Images.** Images are PNGs from a small pool of prebuilt images per size. Real GSV tiles and Mapillary thumbnails are JPEGs, so decode costs differ from production; the comparison stays like for like.

When real timings are recorded, the profile and these baselines should be measured again together.

## Installer size

§18 asks for the installer-size change when the bundled CPython replaces the PyInstaller-frozen data engine (§7.3 K3), with a decision point above 25% growth. No installer has been built with the bundled CPython yet, so `scripts/benchmarks/installer-size.py` estimates it from the 0.6.6 Windows installer and the built `python-runtime` resource:

```sh
npm run build:python-runtime
python -I scripts/benchmarks/installer-size.py --installer PanoOne_0.6.6_x64-setup.exe --out baselines/benchmarks/installer-size-windows.json
```

The script unpacks the installer (NSIS, solid LZMA), finds the frozen runtime's files, and compresses the installer's whole payload, the frozen runtime and the bundled runtime with NSIS's encoder settings (LZMA1, 8 MiB dictionary). The recompressed payload comes within 0.01% of the real installer, so these settings match NSIS's. The estimate is the installer, minus the frozen runtime, plus the bundled runtime. It takes about six minutes on 8 cores.

0.6.6's frozen runtime was built from a conda environment (Python 3.13), so it carries MKL, Tk, matplotlib, lxml, pydantic and other packages the data engine never imports. "Lock only" removes every package that isn't in `scripts/python-runtime/lock.json`, plus conda's Intel and Tk libraries. That leaves less than a clean PyInstaller build would, so growth measured against it is an upper bound.

| | Installed | Compressed | Installer | Change |
| --- | --- | --- | --- | --- |
| 0.6.6, frozen runtime as shipped | 286.3 MiB, 5,034 files | 82.8 MiB | 142.8 MiB | |
| Frozen runtime, lock only | 195.8 MiB | 63.9 MiB | 123.9 MiB | −13.3% |
| Bundled CPython 3.12.16, 42 packages | 309.1 MiB, 8,408 files | 63.9 MiB | 123.9 MiB | −13.3% (0.0% against lock only) |
| Bundled, without pip | 298.0 MiB | 61.7 MiB | 121.7 MiB | −14.8% |
| Bundled, bytecode only where a `.pyc` exists | 256.3 MiB | 57.4 MiB | 117.4 MiB | −17.8% |

The bundled runtime is larger on disk, but it compresses better. PyInstaller keeps the pure-Python modules zlib-compressed inside `panoon-mapillary.exe`: 28.1 MiB that LZMA shrinks by only 0.4%. The bundled runtime ships them as plain files: its 52.8 MiB of `.py` sources add only 6.5 MiB to the installer. Dropping pip or the sources is left open. Plugin environments get their own pip from `ensurepip`. Without the sources, tracebacks lose their source lines.

macOS and Linux are not measured: their bundled runtimes have not been built.
