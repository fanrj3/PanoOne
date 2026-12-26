import semver from "semver";

import { SERVER_VERSION } from "../util/version.js";

export const DISTRIBUTED_PROTOCOL_VERSION = "p3.2";
export const DISTRIBUTED_MIN_WORKER_VERSION = "0.4.4";
export const DISTRIBUTED_MAX_WORKER_VERSION = "0.7.1";

export function distributedCompatibility() {
  return {
    groupedInputs: true,
    jobControl: { pauseResume: true, pauseMode: "graceful-current-image" },
    protocolVersion: DISTRIBUTED_PROTOCOL_VERSION,
    controllerVersion: SERVER_VERSION,
    minWorkerVersion: DISTRIBUTED_MIN_WORKER_VERSION,
    maxWorkerVersion: DISTRIBUTED_MAX_WORKER_VERSION,
    workerControl: {
      pauseResume: true,
      pauseMode: "graceful-current-task",
    },
    artifactTransport: {
      mode: "upload-back",
      finalPathOwner: "controller",
    },
  };
}

export function checkDistributedWorkerCompatibility(version, protocolVersion) {
  const workerVersion = String(version ?? "").trim();
  const workerProtocolVersion = String(protocolVersion ?? "");
  const compatible = semver.satisfies(workerVersion,
    `${DISTRIBUTED_MIN_WORKER_VERSION} - ${DISTRIBUTED_MAX_WORKER_VERSION}`, { includePrerelease: true })
    && workerProtocolVersion === DISTRIBUTED_PROTOCOL_VERSION;
  return {
    ...distributedCompatibility(),
    workerVersion: String(version ?? ""),
    workerProtocolVersion,
    compatible,
  };
}

export function distributedWorkerEndpoints(nodeId) {
  return {
    heartbeat: `/v1/distributed/workers/${nodeId}/heartbeat`,
    lease: `/v1/distributed/workers/${nodeId}/tasks/lease`,
    result: `/v1/distributed/workers/${nodeId}/tasks/{taskId}/result`,
  };
}
