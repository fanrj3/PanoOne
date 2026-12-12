import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const MAX_TASKS_PER_GROUP = 200;
// Leave space for the response envelope, IDs and separators within the client's cap.
const MAX_GROUP_DATA = 8 * 1024 * 1024 - 4096;

function requirements(templates) {
  const strategies = new Set();
  const postprocessors = new Set();
  const encoders = new Set();
  for (const template of Object.values(templates)) {
    if (template.fetch.strategy === "plugin" || template.credentials?.length) {
      throw new Error("this p4 plan requires the controller executor");
    }
    strategies.add(template.fetch.strategy);
    for (const step of template.postprocess ?? []) {
      if (step.op === "invoke") continue;
      postprocessors.add(step.op);
      if (step.op === "encode") encoders.add(step.format);
    }
  }
  return { strategies, postprocessors, encoders };
}

function matches(required, executor) {
  return Object.entries(required).every(([capability, values]) =>
    [...values].every((value) => executor[capability].includes(value)));
}

export function createNodeP4Groups({ now, leaseMillis, validateLease, discardArtifact }) {
  const jobs = new Map();
  const leasesByNode = new Map();
  const receipts = new Map();

  function release(nodeId) {
    const lease = leasesByNode.get(nodeId);
    if (!lease) return;
    leasesByNode.delete(nodeId);
    const unfinished = lease.tasks.filter((entry) => !receipts.has(entry.task.taskId));
    for (const entry of unfinished) {
      entry.started = false;
      for (const { path } of entry.uploads.values()) discardArtifact(path);
      entry.uploads.clear();
    }
    lease.job.pending.unshift(...unfinished);
  }

  function currentLease(nodeId) {
    const lease = leasesByNode.get(nodeId);
    if (lease && lease.expiresAt > now()) return lease;
    release(nodeId);
    return undefined;
  }

  function response(lease, nodeId) {
    const { groupId, leaseId, job } = lease;
    return {
      jobId: job.id, groupId, leaseId, templates: job.templates, settings: job.settings,
      inputUrl: `/v2/nodes/executors/${nodeId}/groups/${groupId}/input`,
    };
  }

  function leasedTask(nodeId, taskId, leaseId) {
    const lease = currentLease(nodeId);
    if (lease?.leaseId !== leaseId) return undefined;
    const entry = lease.tasks.find(({ task }) => task.taskId === taskId);
    if (entry) return { lease, entry };
  }

  return {
    enqueue({ templates, settings = {}, records, nodeCount = 1, execution }) {
      const id = randomUUID();
      if (!validateLease({ jobId: id, groupId: id, leaseId: id, templates, settings, inputUrl: "/" })
          || Object.entries(templates).some(([kind, template]) => template.asset.kind !== kind)) {
        throw new Error("invalid p4 group templates or settings");
      }
      if (Buffer.byteLength(JSON.stringify({ templates, settings })) > MAX_GROUP_DATA) {
        throw new Error("p4 group templates and settings are too large");
      }
      if (!Number.isSafeInteger(nodeCount) || nodeCount < 1 || !Array.isArray(records) || !records.length) {
        throw new Error("p4 jobs require records and a positive node count");
      }
      const required = requirements(templates);
      if (execution && (typeof execution.source !== "string" || !execution.source
          || !Array.isArray(execution.allowedHosts) || !execution.allowedHosts.length
          || !execution.allowedHosts.every((host) => typeof host === "string" && host.length > 0))) {
        throw new Error("invalid p4 transfer context");
      }
      const keys = new Set();
      const assets = Object.keys(templates);
      const pending = records.flatMap(({ key, record, resumeVariant }) => {
        if (typeof key !== "string" || !key || keys.has(key) || !record || Array.isArray(record)
            || typeof record !== "object" || typeof record.id !== "string" || !record.id) {
          throw new Error("p4 jobs require records with unique keys and a record ID");
        }
        keys.add(key);
        const stored = structuredClone(record);
        return assets.map((assetKind) => {
          const task = { taskId: randomUUID(), key, record: stored, assetKind,
            ...(typeof resumeVariant === "string" && { resumeVariant }) };
          const bytes = Buffer.byteLength(JSON.stringify(task)) + 1;
          if (bytes > MAX_GROUP_DATA) throw new Error("p4 group record is too large");
          return { task, bytes, started: false, uploads: new Map() };
        });
      });
      jobs.set(id, {
        id, pending, required, templates: structuredClone(templates), settings: structuredClone(settings),
        execution: execution && structuredClone(execution),
        results: new Map(),
        groupSize: Math.min(MAX_TASKS_PER_GROUP, Math.ceil(pending.length / nodeCount)),
      });
      return id;
    },
    lease(executor, capacity) {
      for (const nodeId of leasesByNode.keys()) currentLease(nodeId);
      const { nodeId, concurrency } = executor;
      const current = leasesByNode.get(nodeId);
      if (current && matches(current.job.required, executor)) return response(current, nodeId);
      release(nodeId);
      for (const job of jobs.values()) {
        if (!job.pending.length || !matches(job.required, executor)) continue;
        const maxCount = Math.min(job.pending.length, job.groupSize, capacity, concurrency);
        let count = 0;
        let bytes = 0;
        while (count < maxCount && bytes + job.pending[count].bytes <= MAX_GROUP_DATA) {
          bytes += job.pending[count].bytes;
          count += 1;
        }
        const lease = {
          job, groupId: randomUUID(), leaseId: randomUUID(), expiresAt: now() + leaseMillis,
          tasks: job.pending.splice(0, count),
        };
        leasesByNode.set(nodeId, lease);
        return response(lease, nodeId);
      }
      return undefined;
    },
    input(nodeId, groupId) {
      const lease = currentLease(nodeId);
      if (lease?.groupId === groupId) {
        return {
          tasks: lease.tasks.map(({ task }) => task).filter(({ taskId }) => !receipts.has(taskId)),
          ...(lease.job.execution && { execution: lease.job.execution }),
        };
      }
      return undefined;
    },
    renew(nodeId, activeLeases) {
      const lease = currentLease(nodeId);
      if (lease && activeLeases.includes(lease.leaseId)) lease.expiresAt = now() + leaseMillis;
    },
    start(nodeId, taskId, leaseId) {
      const receipt = receipts.get(taskId);
      if (receipt) return receipt.nodeId === nodeId && receipt.body.leaseId === leaseId;
      const active = leasedTask(nodeId, taskId, leaseId);
      if (!active) return false;
      active.entry.started = true;
      return true;
    },
    result(nodeId, taskId, body) {
      const receipt = receipts.get(taskId);
      if (receipt) return receipt.nodeId === nodeId && isDeepStrictEqual(receipt.body, body);
      const active = leasedTask(nodeId, taskId, body.leaseId);
      if (!active?.entry.started) return false;
      const { lease, entry } = active;
      const files = [];
      const declaredNames = new Set();
      for (const artifact of body.artifacts) {
        const file = entry.uploads.get(artifact.name);
        if (!file || file.sha256 !== artifact.sha256 || file.size !== artifact.size
            || declaredNames.has(artifact.name)) return false;
        declaredNames.add(artifact.name);
        files.push(file);
      }
      if (files.length !== entry.uploads.size) return false;
      receipts.set(taskId, { nodeId, body });
      lease.job.results.set(taskId, {
        key: entry.task.key, assetKind: entry.task.assetKind, result: body, ...(files.length ? { files } : {}),
      });
      if (lease.tasks.every(({ task }) => receipts.has(task.taskId))) leasesByNode.delete(nodeId);
      return true;
    },
    canUpload(nodeId, taskId, leaseId) {
      return Boolean(!receipts.has(taskId) && leasedTask(nodeId, taskId, leaseId)?.entry.started);
    },
    acceptArtifact(nodeId, taskId, leaseId, file) {
      const active = leasedTask(nodeId, taskId, leaseId);
      if (!active?.entry.started || receipts.has(taskId)) return false;
      const stored = active.entry.uploads.get(file.name);
      if (stored) {
        discardArtifact(file.path);
        return stored.sha256 === file.sha256 && stored.size === file.size;
      }
      active.entry.uploads.set(file.name, file);
      return true;
    },
    results(jobId) {
      const job = jobs.get(jobId);
      if (job) return structuredClone([...job.results.values()]);
    },
    discard(jobId) {
      const job = jobs.get(jobId);
      if (!job) return;
      for (const [nodeId, lease] of leasesByNode) {
        if (lease.job === job) release(nodeId);
      }
      for (const [taskId, result] of job.results) {
        receipts.delete(taskId);
        for (const { path } of result.files ?? []) discardArtifact(path);
      }
      jobs.delete(jobId);
    },
    release,
  };
}
