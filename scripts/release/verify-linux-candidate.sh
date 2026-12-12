#!/usr/bin/env bash
set -euo pipefail

: "${PANOON_RELEASE_BIN_DIR:?set PANOON_RELEASE_BIN_DIR to the unpacked Linux candidate directory}"
: "${PANOON_ACCEPTANCE_PAIRING_CODE:?set an acceptance-only pairing code}"
: "${PANOON_ACCEPTANCE_PROXY_PORT:?set the operator-specific loopback proxy port}"

release_dir=$(readlink -f -- "$PANOON_RELEASE_BIN_DIR")
acceptance_port="${PANOON_ACCEPTANCE_PORT:-18788}"
server="http://127.0.0.1:${acceptance_port}"
panoid="${PANOON_ACCEPTANCE_PANOID:-zejgWxyCCsMVgWWREgArog}"
protected_config="${PANOON_PROTECTED_CONFIG:-${HOME}/.config/panoon/config.json}"
work_root=$(mktemp -d "${TMPDIR:-/tmp}/panoon-acceptance.XXXXXXXX")
controller_pid=""
worker_pid=""
tmux_socket="panoon-acceptance-$$"
tmux_session="panoon-acceptance-worker-$$"

fingerprint() {
  local path="$1"
  if [[ -f "$path" ]]; then
    sha256sum -- "$path" | awk '{print $1}'
  else
    printf 'absent\n'
  fi
}

protected_before=$(fingerprint "$protected_config")

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if command -v tmux >/dev/null 2>&1; then
    tmux -L "$tmux_socket" kill-session -t "$tmux_session" >/dev/null 2>&1 || true
  fi
  if [[ -n "$worker_pid" ]]; then
    kill "$worker_pid" >/dev/null 2>&1 || true
    wait "$worker_pid" >/dev/null 2>&1 || true
  fi
  if [[ -n "$controller_pid" ]]; then
    kill -- "-$controller_pid" >/dev/null 2>&1 || true
    wait "$controller_pid" >/dev/null 2>&1 || true
  fi
  local protected_after
  protected_after=$(fingerprint "$protected_config")
  if [[ "$protected_before" != "$protected_after" ]]; then
    printf 'ERROR: acceptance changed protected user config: %s\n' "$protected_config" >&2
    status=97
  fi
  case "$work_root" in
    "${TMPDIR:-/tmp}"/panoon-acceptance.*) rm -rf -- "$work_root" ;;
    *) printf 'ERROR: refusing to remove unexpected acceptance path: %s\n' "$work_root" >&2; status=98 ;;
  esac
  exit "$status"
}
trap cleanup EXIT INT TERM

for binary in panoon panoon-tui panoon-worker; do
  [[ -x "$release_dir/$binary" ]] || { printf 'missing executable: %s\n' "$release_dir/$binary" >&2; exit 2; }
done
[[ -f "$release_dir/service-runtime/server.js" ]] || { printf 'missing service runtime\n' >&2; exit 2; }
[[ -f "$release_dir/sdk/node/src/geo.mjs" ]] || { printf 'missing Node SDK toolkits\n' >&2; exit 2; }
command -v setsid >/dev/null 2>&1 || { printf 'setsid is required for isolated controller cleanup\n' >&2; exit 2; }

export PANOON_CLI_CONFIG="$work_root/config/config.json"
export XDG_CONFIG_HOME="$work_root/xdg-config"
export XDG_CACHE_HOME="$work_root/xdg-cache"
export XDG_STATE_HOME="$work_root/xdg-state"
export PANOON_TMUX_SOCKET="$tmux_socket"
export PANOON_WORKER_SESSION="$tmux_session"
mkdir -p "$work_root/direct" "$work_root/distributed" "$work_root/worker"

setsid "$release_dir/panoon-worker" controller \
  --port "$acceptance_port" \
  --pairing-code "$PANOON_ACCEPTANCE_PAIRING_CODE" \
  --node node \
  --service-script "$release_dir/service-runtime/server.js" \
  >"$work_root/controller.log" 2>&1 &
controller_pid=$!

healthy=0
for _attempt in $(seq 1 50); do
  if curl -fsS "$server/health" >/dev/null 2>&1; then
    healthy=1
    break
  fi
  sleep 0.2
done
[[ "$healthy" == 1 ]] || { tail -n 80 "$work_root/controller.log" >&2; exit 3; }

"$release_dir/panoon" --self-test
"$release_dir/panoon" --help >/dev/null
"$release_dir/panoon-tui" --version
"$release_dir/panoon-worker" --version
"$release_dir/panoon-tui" config set server-url "$server"
"$release_dir/panoon-tui" config set pairing-code "$PANOON_ACCEPTANCE_PAIRING_CODE"
"$release_dir/panoon-tui" config show | grep -F "config file: $PANOON_CLI_CONFIG" >/dev/null
"$release_dir/panoon-tui" config show | grep -F "pairing-code: ****" >/dev/null
"$release_dir/panoon-tui" status
"$release_dir/panoon-tui" parse --inline "$panoid" | grep -F "unique panoids: 1" >/dev/null

if "$release_dir/panoon-worker" register \
  --server "$server" --pairing-code "definitely-wrong-acceptance-code" \
  --name "Rejected acceptance Worker" --workers 1 \
  >"$work_root/rejected-worker.log" 2>&1; then
  printf 'invalid pairing code was unexpectedly accepted\n' >&2
  exit 4
fi
grep -F "invalid_pairing_code" "$work_root/rejected-worker.log" >/dev/null

"$release_dir/panoon-worker" register \
  --server "$server" --pairing-code "$PANOON_ACCEPTANCE_PAIRING_CODE" \
  --name "Acceptance control Worker" --workers 1 \
  >"$work_root/registered-worker.log"
registration=$(<"$work_root/registered-worker.log")
node_id=$(printf '%s\n' "$registration" | sed -n 's/^registered node=\([^ ]*\).*/\1/p')
[[ -n "$node_id" ]] || { printf 'could not parse registered node id\n' >&2; exit 5; }
"$release_dir/panoon-tui" workers list | grep -F "$node_id" >/dev/null
"$release_dir/panoon-tui" workers pause "$node_id"
"$release_dir/panoon-tui" workers resume "$node_id"

"$release_dir/panoon-tui" download \
  --inline "$panoid" --output "$work_root/direct" \
  --zoom 0 --resize 512x256 --workers 1 --jpeg-quality 90 \
  --proxy-port "$PANOON_ACCEPTANCE_PROXY_PORT"
find "$work_root/direct" -type f -name '*.jpg' -print -quit | grep -q .

"$release_dir/panoon-worker" run \
  --server "$server" --pairing-code "$PANOON_ACCEPTANCE_PAIRING_CODE" \
  --name "Acceptance real Worker" --workers 1 --max-tasks 1 --real \
  --proxy-port "$PANOON_ACCEPTANCE_PROXY_PORT" --temp-dir "$work_root/worker" \
  >"$work_root/worker.log" 2>&1 &
worker_pid=$!

"$release_dir/panoon-tui" workers job create \
  --inline "$panoid" --output "$work_root/distributed" \
  --zoom 0 --resize 512x256 --jpeg-quality 90 \
  >"$work_root/job-create.log"
job_output=$(<"$work_root/job-create.log")
job_id=$(printf '%s\n' "$job_output" | sed -n 's/^created distributed job \([^ ]*\).*/\1/p')
[[ -n "$job_id" ]] || { printf 'could not parse distributed job id\n' >&2; exit 6; }
timeout 180 "$release_dir/panoon-tui" workers job poll "$job_id" --interval-ms 250
wait "$worker_pid"
worker_pid=""
grep -F "proxy preflight passed" "$work_root/worker.log" >/dev/null
grep -F "completed real" "$work_root/worker.log" >/dev/null
distributed_file=$(find "$work_root/distributed" -type f -name '*.jpg' -print -quit)
[[ -n "$distributed_file" ]] || { printf 'distributed Worker did not upload a JPEG\n' >&2; exit 7; }
distributed_hash_before=$(fingerprint "$distributed_file")

"$release_dir/panoon-tui" workers job create \
  --inline "$panoid" --output "$work_root/distributed" \
  --zoom 0 --resize 512x256 --jpeg-quality 90 \
  >"$work_root/job-skip-create.log"
skip_job_output=$(<"$work_root/job-skip-create.log")
skip_job_id=$(printf '%s\n' "$skip_job_output" | sed -n 's/^created distributed job \([^ ]*\).*/\1/p')
[[ -n "$skip_job_id" ]] || { printf 'could not parse skip-existing job id\n' >&2; exit 8; }
timeout 30 "$release_dir/panoon-tui" workers job poll "$skip_job_id" --interval-ms 250 \
  >"$work_root/job-skip-poll.log"
grep -F "state=completed" "$work_root/job-skip-poll.log" >/dev/null
grep -F "skipped_existing=1" "$work_root/job-skip-poll.log" >/dev/null
[[ "$(fingerprint "$distributed_file")" == "$distributed_hash_before" ]] || {
  printf 'skip-existing acceptance unexpectedly changed the downloaded JPEG\n' >&2
  exit 9
}

if command -v tmux >/dev/null 2>&1; then
  tmux -L "$tmux_socket" new-session -d -s "$tmux_session" "sleep 2"
  tmux -L "$tmux_socket" has-session -t "$tmux_session"
  tmux -L "$tmux_socket" kill-session -t "$tmux_session"
fi

protected_now=$(fingerprint "$protected_config")
[[ "$protected_now" == "$protected_before" ]] || {
  printf 'protected user config changed during acceptance\n' >&2
  exit 97
}

printf 'Linux candidate acceptance passed: commands, pairing rejection, proxy, direct download, Worker controls, upload-back, skip-existing, tmux, and config isolation.\n'
