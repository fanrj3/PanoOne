#!/usr/bin/env bash
set -euo pipefail

: "${PANOON_RELEASE_BIN_DIR:?set PANOON_RELEASE_BIN_DIR to the deployed Linux release directory}"
: "${PANOON_PRODUCTION_PAIRING_CODE:?set PANOON_PRODUCTION_PAIRING_CODE inside the controller host}"
: "${PANOON_ACCEPTANCE_PROXY_PORT:?set the operator-specific loopback proxy port}"

release_dir="$(readlink -f -- "${PANOON_RELEASE_BIN_DIR}")"
server="${PANOON_PRODUCTION_SERVER:-http://127.0.0.1:8000/panoon}"
expected_version="${PANOON_EXPECTED_VERSION:-0.2.8}"
expected_build_id="${PANOON_EXPECTED_BUILD_ID:-0.2.8-917fef1}"
panoid="${PANOON_ACCEPTANCE_PANOID:-zejgWxyCCsMVgWWREgArog}"
work_root="$(mktemp -d /data/frj/panoon-production-acceptance.XXXXXXXX)"
worker_pid=""

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ -n "${worker_pid}" ]]; then
    kill "${worker_pid}" >/dev/null 2>&1 || true
    wait "${worker_pid}" >/dev/null 2>&1 || true
  fi
  case "${work_root}" in
    /data/frj/panoon-production-acceptance.*) rm -rf -- "${work_root}" ;;
    *) printf 'ERROR: refusing to remove unexpected production acceptance path: %s\n' "${work_root}" >&2; status=98 ;;
  esac
  exit "${status}"
}
trap cleanup EXIT INT TERM

export PANOON_CLI_CONFIG="${work_root}/config/config.json"
export XDG_CONFIG_HOME="${work_root}/xdg-config"
export XDG_CACHE_HOME="${work_root}/xdg-cache"
export XDG_STATE_HOME="${work_root}/xdg-state"
mkdir -p "${work_root}/direct" "${work_root}/distributed" "${work_root}/worker"

version_payload="$(curl -fsS "${server}/version")"
python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["version"] == sys.argv[2]; assert d["buildId"] == sys.argv[3]; assert d["distributed"]["protocolVersion"] == "p3.2"' \
  "${version_payload}" "${expected_version}" "${expected_build_id}"

"${release_dir}/panoon" --self-test
"${release_dir}/panoon-tui" config set server-url "${server}"
"${release_dir}/panoon-tui" config set pairing-code "${PANOON_PRODUCTION_PAIRING_CODE}"
"${release_dir}/panoon-tui" status

if "${release_dir}/panoon-worker" register \
  --server "${server}" --pairing-code "definitely-wrong-production-acceptance-code" \
  --name "Rejected production acceptance Worker" --workers 1 \
  >"${work_root}/rejected-worker.log" 2>&1; then
  printf 'invalid pairing code was unexpectedly accepted\n' >&2
  exit 4
fi
grep -F "invalid_pairing_code" "${work_root}/rejected-worker.log" >/dev/null

"${release_dir}/panoon-worker" register \
  --server "${server}" --pairing-code "${PANOON_PRODUCTION_PAIRING_CODE}" \
  --name "Production 0.2.8 control acceptance" --workers 1 \
  >"${work_root}/registered-worker.log"
registration="$(<"${work_root}/registered-worker.log")"
node_id="$(printf '%s\n' "${registration}" | sed -n 's/^registered node=\([^ ]*\).*/\1/p')"
[[ -n "${node_id}" ]]
"${release_dir}/panoon-tui" workers pause "${node_id}"
"${release_dir}/panoon-tui" workers resume "${node_id}"

"${release_dir}/panoon-tui" download \
  --inline "${panoid}" --output "${work_root}/direct" \
  --zoom 0 --resize 512x256 --workers 1 --jpeg-quality 90 \
  --proxy-port "${PANOON_ACCEPTANCE_PROXY_PORT}"
find "${work_root}/direct" -type f -name '*.jpg' -print -quit | grep -q .

"${release_dir}/panoon-worker" run \
  --server "${server}" --pairing-code "${PANOON_PRODUCTION_PAIRING_CODE}" \
  --name "Production 0.2.8 real acceptance" --workers 1 --max-tasks 1 --real \
  --proxy-port "${PANOON_ACCEPTANCE_PROXY_PORT}" --temp-dir "${work_root}/worker" \
  >"${work_root}/worker.log" 2>&1 &
worker_pid=$!

"${release_dir}/panoon-tui" workers job create \
  --inline "${panoid}" --output "${work_root}/distributed" \
  --zoom 0 --resize 512x256 --jpeg-quality 90 \
  >"${work_root}/job-create.log"
job_output="$(<"${work_root}/job-create.log")"
job_id="$(printf '%s\n' "${job_output}" | sed -n 's/^created distributed job \([^ ]*\).*/\1/p')"
[[ -n "${job_id}" ]]
timeout 180 "${release_dir}/panoon-tui" workers job poll "${job_id}" --interval-ms 250
wait "${worker_pid}"
worker_pid=""
grep -F "proxy preflight passed" "${work_root}/worker.log" >/dev/null
grep -F "completed real" "${work_root}/worker.log" >/dev/null
distributed_file="$(find "${work_root}/distributed" -type f -name '*.jpg' -print -quit)"
[[ -n "${distributed_file}" ]]
distributed_hash="$(sha256sum "${distributed_file}" | cut -d ' ' -f 1)"

"${release_dir}/panoon-tui" workers job create \
  --inline "${panoid}" --output "${work_root}/distributed" \
  --zoom 0 --resize 512x256 --jpeg-quality 90 \
  >"${work_root}/job-skip-create.log"
skip_job_output="$(<"${work_root}/job-skip-create.log")"
skip_job_id="$(printf '%s\n' "${skip_job_output}" | sed -n 's/^created distributed job \([^ ]*\).*/\1/p')"
[[ -n "${skip_job_id}" ]]
timeout 30 "${release_dir}/panoon-tui" workers job poll "${skip_job_id}" --interval-ms 250 \
  >"${work_root}/job-skip-poll.log"
grep -F "state=completed" "${work_root}/job-skip-poll.log" >/dev/null
grep -F "skipped_existing=1" "${work_root}/job-skip-poll.log" >/dev/null
[[ "$(sha256sum "${distributed_file}" | cut -d ' ' -f 1)" == "${distributed_hash}" ]]

printf 'Production acceptance passed: LAN forwarding, pairing rejection, pause/resume, proxy, direct download, real Worker upload-back, and skip-existing.\n'
