# PanoOn Release Checklist

Last updated: 2026-08-28

Use this checklist for every desktop and local-service release. It is written as an operator handoff: another engineer should be able to follow the steps, collect the evidence, and decide whether the release is ready.

This checklist does not store production endpoints, API keys, signing secrets, or customer paths. Keep those values in the release environment or secret manager only.

## Release Record

Fill this table before starting:

| Field | Value |
| --- | --- |
| Release version |  |
| Git commit |  |
| Desktop build id |  |
| Local service build id |  |
| Non-live area validation |  |
| Release operator |  |
| Build machine |  |
| Date |  |

## 1. Source And Version Gate

- [ ] Confirm the working tree is clean before release work:

```powershell
git status --short
git diff --exit-code
```

- [ ] Confirm app, Tauri, Rust, local-service, and Docker version metadata are aligned:

```powershell
npm run test:release
```

The version gate must also prove Worker/service self-compatibility: the current
Rust Worker version must fall inside the service's advertised compatibility
range and both sides must use the same distributed protocol version.

- [ ] Confirm icon source and target configuration are intact:

```powershell
npm run test:release
```

- [ ] Verify all plugin submodules are at the release pins and the selected
      GitHub releases contain matching package files and SHA-256 checksums.

- [ ] Record the commit used for the release:

```powershell
git rev-parse --short HEAD
```

- [ ] Create the immutable release tag and confirm it points at `HEAD`:

```powershell
git tag "v<release-version>"
git tag --points-at HEAD
```

Official release scripts reject an unclean tree or a commit that is not tagged
with the exact package version.

Expected evidence: clean `git status`, passing version/icon checks, and a recorded commit hash.

## 2. Full Test Gate

- [ ] Run the complete local test suite:

```powershell
npm test
```

- [ ] Run the stable P6 non-live area validation hook:

```powershell
npm run test:release-area-validation
```

This focused hook verifies the canonical deterministic strategy baselines, the mocked scheduler benchmark contract, the four P6.5 validation datasets, the source-bound JSON comparator, and the benchmark/report documentation contract. It does not invoke the live area runner or make live Google/API requests.

If the hook fails, retain its output and investigate the changed source, fixture, baseline, or contract. Do not regenerate or edit a baseline only to make the release gate pass. Interpret any benchmark delta with `docs/benchmarks/area-benchmark-regression-interpretation.md`.

- [ ] Run the production frontend build:

```powershell
npm run build
```

Expected evidence: the full suite, focused non-live area hook, and production build all exit successfully; record the area-hook result in the release record. Existing bundle-size warnings are acceptable only when no new functional failure appears.

## 3. Desktop Build Gate

- [ ] Stamp a desktop build id for traceability:

```powershell
$env:PANOON_BUILD_ID = "<release-version>-<short-commit>"
```

- [ ] Build the desktop executable without installer packaging:

```powershell
npm run tauri -- build --no-bundle
```

- [ ] Build the desktop installer or bundle:

```powershell
npm run tauri -- build
```

- [ ] Produce the official signed Windows release from the clean tagged commit:

```powershell
npm run release:windows
```

- [ ] Record the desktop artifacts under `src-tauri/target/release` and `src-tauri/target/release/bundle`.
- [ ] Verify generated desktop artifacts, installer names, release icon resources, and artifact hashes:

```powershell
npm run test:release-build
```

- [ ] Run the built executable and open About.
- [ ] Verify About shows:
  - app name `PanoOn`
  - expected release version
  - expected desktop build id when stamped
  - backend service version/build id after service check

Expected evidence: executable path, bundle path, About screenshot or written verification notes.

## 3A. Linux CLI Build Gate

- [ ] Install `cargo-zigbuild` and Zig, and keep the official Linux target at
  `x86_64-unknown-linux-gnu.2.31` so it remains runnable on the school server's
  Ubuntu 20.04 / glibc 2.31 baseline.
- [ ] On Linux or WSL, produce the official terminal release from the same clean
  tagged commit:

```bash
npm run release:linux
```

- [ ] Confirm `linux-x86_64/manifest.json` records the release version, tag,
  commit, build id, `gitDirty: false`, target triple, glibc ceiling, all three binary
  hashes and detected glibc requirements, and every bundled service-runtime file
  hash.
- [ ] Confirm all three terminal binaries report the release version and link no GUI libraries:

```bash
panoon --self-test
panoon-tui --version
panoon-worker --version
ldd panoon | grep -iE 'webkit|gtk|soup' && exit 1 || true
ldd panoon-tui | grep -iE 'webkit|gtk|soup' && exit 1 || true
readelf -W --version-info --dyn-syms panoon | grep -oE 'GLIBC_[0-9.]+' | sort -Vu | tail -1
readelf -W --version-info --dyn-syms panoon-tui | grep -oE 'GLIBC_[0-9.]+' | sort -Vu | tail -1
readelf -W --version-info --dyn-syms panoon-worker | grep -oE 'GLIBC_[0-9.]+' | sort -Vu | tail -1
```

Expected evidence: clean tagged identity, Linux manifest, binary hashes, version
output, headless linkage result, and no required glibc symbol above 2.31.

## 4. Icon Verification Gate

- [ ] Verify the app window icon uses the panorama logo.
- [ ] Verify the taskbar icon uses the panorama logo.
- [ ] Verify the executable icon in Explorer uses the panorama logo.
- [ ] Verify installer/uninstaller icons use the panorama logo when those artifacts are produced.

Explorer can cache old icons. Use a fresh output filename, a clean install path, or clear Explorer icon cache before judging the result.

Expected evidence: screenshot or written note for window, taskbar, executable, and installer surfaces.

## 5. Local Service Build Gate

- [ ] Stamp the server build id and version tag:

```powershell
$env:PANOON_SERVER_VERSION = "<release-version>"
$env:PANOON_SERVER_BUILD_ID = "<release-version>-<short-commit>"
```

- [ ] Build the local-service Docker image:

```powershell
docker compose -f service-runtime/docker-compose.yml build
```

- [ ] Start the service in the intended release environment:

```powershell
docker compose -f service-runtime/docker-compose.yml up -d
```

- [ ] Check health:

```powershell
Invoke-WebRequest "<release-service-url>/health" -UseBasicParsing
```

- [ ] Check version metadata:

```powershell
Invoke-WebRequest "<release-service-url>/version" -UseBasicParsing
```

- [ ] Confirm `/version` returns the expected server version, build id, and capability flags.
- [ ] Confirm `/version` does not include secrets, API keys, private endpoint values, or local filesystem paths.

Expected evidence: image tag, `/health` status, `/version` JSON, and no-secret review note.

## 6. Smoke Gate

Run smoke tests against a disposable output folder:

- [ ] Launch the desktop app from the built executable.
- [ ] Parse a small PanoID input.
- [ ] Start a tiny image download or dry-run-compatible workflow.
- [ ] Stop a running image job and confirm stop feedback is responsive.
- [ ] Open Activity and confirm run progress, diagnostics, and recent run status render correctly.
- [ ] Export a diagnostics bundle and confirm it is redacted.
- [ ] If the metadata server is configured, run one small Area PanoID metadata request and save the output JSON.
- [ ] If distributed workers are in scope for this release, register one local worker and confirm compatibility status.
- [ ] For a Linux candidate, run `scripts/release/verify-linux-candidate.sh` with
  an acceptance-only controller pairing code and the operator's own loopback
  proxy port.
- [ ] Confirm the Linux acceptance uses isolated `PANOON_CLI_CONFIG`, all three
  XDG roots, a dedicated tmux socket/session, disposable output, and rejects an
  invalid pairing code before the real Worker test.
- [ ] Confirm the protected production/user CLI config fingerprint is identical
  before and after acceptance, including on a failed or interrupted run.
- [ ] Confirm direct real download, Worker pause/resume, distributed task
  completion, artifact upload-back, and tmux checks all pass before deployment.

Expected evidence: disposable output path, smoke notes, diagnostics bundle path, and any small area metadata artifact path.

## 7. Artifact Handoff

- [ ] Record artifact paths:
  - desktop executable
  - installer/bundle
  - local-service image tag
  - diagnostics smoke artifact if created
- [ ] Generate checksums for shipped desktop artifacts:

```powershell
Get-FileHash "<artifact-path>" -Algorithm SHA256
```

- [ ] Attach release notes or a short changelog.
- [ ] Confirm no debug logs, local secrets, `.env` files, private datasets, or temporary output folders are included in the release package.
- [ ] Keep the final `git status --short` output with the release record.
- [ ] Confirm every release manifest records `gitDirty: false`, the same Git
  commit, and the same `v<release-version>` tag.

Expected evidence: artifact list, checksums, release notes, and final clean status.

## Pass Criteria

A release is ready only when:

- all source/version, test, desktop, icon, server, smoke, and artifact gates are checked;
- the focused non-live area validation hook passed without invoking a live collector;
- failures have linked follow-up issues or are explicitly accepted by the release owner;
- About and `/version` agree on the intended app/server identity;
- no release artifact or support bundle exposes secrets or private paths.
- Windows and Linux artifacts come from the same clean tagged commit and contain
  enough manifest identity to reproduce and audit the build.
