#!/usr/bin/env bash
# Build the terminal-only PanoOn CLI binaries for Linux.
#
# These binaries link zero GUI libraries: `tauri`/`tauri-plugin-dialog` are
# gated behind the `desktop` cargo feature and excluded here, so the build has
# no webkit2gtk/gtk dependency and runs on headless servers.
#
# Usage (inside WSL2 or a Linux machine):
#   npm run build:cli:linux
# The output binaries land in src-tauri/target/release/.
set -euo pipefail

cd "$(dirname "$0")/.."

if ! command -v cargo >/dev/null 2>&1; then
  echo "error: cargo not found — install Rust first: https://rustup.rs" >&2
  exit 1
fi

echo "==> Building panoon + panoon-tui + panoon-worker (--no-default-features, no GUI deps)"
cargo build --release --manifest-path src-tauri/Cargo.toml \
  --no-default-features \
  --bin panoon \
  --bin panoon-tui \
  --bin panoon-worker

echo
echo "==> Artifacts:"
ls -lh src-tauri/target/release/panoon src-tauri/target/release/panoon-tui src-tauri/target/release/panoon-worker

echo
echo "==> Linking check (should NOT reference webkit/gtk):"
ldd src-tauri/target/release/panoon 2>/dev/null | grep -iE 'webkit|gtk|soup|javascriptcore' && {
  echo "warning: unexpected GUI libraries linked" >&2
  exit 1
} || echo "clean: no webkit/gtk libraries linked"
