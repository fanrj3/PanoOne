# PanoOn Version Alignment

更新日期：2026-12-12

This document records the version sources covered by P5.4 release polish.

## Version Sources

| Target | Source | Current value | Verification |
| --- | --- | --- | --- |
| App package version | `package.json` | `0.7.0` | `npm run test:release` |
| npm lockfile versions | `package-lock.json` root and package entry | `0.7.0` | `npm run test:release` |
| Tauri bundle version | `src-tauri/tauri.conf.json` | `0.7.0` | `npm run test:release` |
| Rust backend version | `src-tauri/Cargo.toml` package version / `env!("CARGO_PKG_VERSION")` | `0.7.0` | `npm run test:release`, Rust tests |
| Rust lockfile package version | `src-tauri/Cargo.lock` package entry | `0.7.0` | `npm run test:release` |
| Local service version | `service-runtime/package.json`，由 `service-runtime/util/version.js` 读取 | `0.7.0` | `npm run test:release`, `npm --prefix service-runtime test` |
| Local service npm lockfile versions | `service-runtime/package-lock.json` root and package entry | `0.7.0` | `npm run test:release` |
| 诊断日志模块 | `service-runtime/observability/package.json` | `0.6.2` | 日志及 MCP 打包验证 |
| Local service build id | `PANOON_SERVER_BUILD_ID` environment variable | `dev` by default | `/version` response and Docker runtime env |
| Docker image tag | `service-runtime/docker-compose.yml` image tag | `panoon-service:${PANOON_SERVER_VERSION:-0.7.0}` | `npm run test:release` |
| Docker image metadata | `service-runtime/Dockerfile` OCI labels | `org.opencontainers.image.version` 默认值为 `0.7.0`，`org.opencontainers.image.revision` 记录构建标识 | `npm run test:release`, local-service deployment tests |
| Distributed protocol | Rust Worker and local service constants | `p3.2` | `npm run test:release`, Worker/service tests |
| Worker compatibility range | `service-runtime/distributed/compat.js` | `0.4.4`–`0.6.6`，包含 prerelease | `npm run test:release`, Worker/service registration tests |
| Linux runtime ABI | `scripts/release/build-linux.mjs` | x86-64 GNU/Linux, glibc `<=2.31` | release manifest and `readelf` post-build gate |

## Rules

0.6.2 控制服务接受 `0.4.4` 至 `0.6.2` 的 Worker，使用 `includePrerelease: true`，支持范围内的 prerelease Worker 和 `0.4.4` 旧客户端。Worker 需要使用 `p3.2` 协议，以执行深度 PNG 与 JSON 的独立保存设置。完整 portable 包包含对应版本的 Worker。连接版本或协议不受支持的 Worker 时，服务返回 HTTP 426 并提供支持范围。

- App, Tauri, Rust, and local-service package versions must stay aligned.
- npm/Cargo lockfiles and Docker/Compose defaults must match the product version.
- The current Rust Worker version must always be accepted by the current local
  service. A rolling-upgrade release may also accept an older compatible Worker.
- Product versions, distributed protocol versions, and compatibility ranges are
  separate contracts. Do not rename protocol `p3.2` merely to match product version.
- The local service must return its version from `service-runtime/package.json`, not a hard-coded constant.
- Build IDs are allowed to differ by build, but must enter the server through `PANOON_SERVER_BUILD_ID`.
- Docker builds should pass both `PANOON_SERVER_VERSION` and `PANOON_SERVER_BUILD_ID` so `/version` and image metadata can be tied to a release.
- Official Windows and Linux release manifests must come from the same clean,
  exactly tagged commit and record `gitDirty: false`.
- Official Linux binaries must be linked through `cargo-zigbuild` for the declared
  glibc target and rejected when their detected symbol requirement exceeds 2.31.

Run:

```powershell
npm run test:release
```

For release verification, also query the deployed local service:

```powershell
Invoke-WebRequest http://127.0.0.1:8787/version -UseBasicParsing
```
