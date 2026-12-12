import { spawnSync } from "node:child_process";

export function assertDesktopNodeVersion(version) {
  if (!/^v?\d+\.\d+\.\d+/.test(String(version)) || Number(String(version).replace(/^v/, "").split(".")[0]) < 24) {
    throw new Error(`The bundled desktop Node.js runtime must be >=24; got ${version}.`);
  }
}

export function validateBundledNodeRuntime(binary) {
  const probe = spawnSync(binary, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 15_000 });
  if (probe.error || probe.status !== 0) {
    throw new Error(`Could not validate the bundled Node.js runtime (${binary}): ${probe.error?.message ?? probe.stderr ?? probe.status}`);
  }
  const version = probe.stdout.trim();
  assertDesktopNodeVersion(version);
  return version;
}
