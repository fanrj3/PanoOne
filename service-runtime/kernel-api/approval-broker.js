// The approval broker (design §15.4): one kernel service decides privileged
// actions. Plugin installs are not among them; they have the install warning.
//
//   credential.share  share a credential with paired workers; asked every time
//   module.load       load an operation module or extension package; approved
//                     once per SHA-256, or allowed by a trusted directory in
//                     the policy file. A denial applies to its request only, so
//                     a mistaken one can be undone by asking again. A person
//                     can withdraw a recorded approval; the next request for
//                     that file asks again (F-034).
//
// Requests come from any principal with `approvals.request`. Only a principal
// with `approve` resolves one, and never the session that asked. The policy
// file (approvals.yml) is edited by the user only; an edit takes effect after
// someone with `policy.reload` confirms its diff.
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import yaml from "js-yaml";

import { hasScope } from "./principals.js";

export const ACTIONS = Object.freeze({
  "credential.share": { remember: false, subject: ["namespace", "credentialId"] },
  "module.load": { remember: true, subject: ["sha256", "path"] },
});
const DEFAULT_TTL_MS = 15 * 60_000;
const POLICY_KEYS = new Set(["trustedModuleDirs"]);

export class ApprovalError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function normalizeDir(path) {
  return resolve(path).replace(/[\\/]+$/, "");
}

function inside(dir, path) {
  const rel = relative(normalizeDir(dir), resolve(path));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes("..");
}

/** Parses approvals.yml. Throws ApprovalError with code `policy_invalid`. */
export function parsePolicy(text) {
  let value;
  try {
    value = yaml.load(text, { schema: yaml.JSON_SCHEMA }) ?? {};
  } catch (error) {
    throw new ApprovalError(`approvals.yml is not valid YAML: ${error.message}`, "policy_invalid");
  }
  if (typeof value !== "object" || Array.isArray(value)) throw new ApprovalError("approvals.yml must be a mapping", "policy_invalid");
  for (const key of Object.keys(value)) if (!POLICY_KEYS.has(key)) throw new ApprovalError(`approvals.yml has an unknown key ${key}`, "policy_invalid");
  const dirs = value.trustedModuleDirs ?? [];
  if (!Array.isArray(dirs) || dirs.some((dir) => typeof dir !== "string" || !isAbsolute(dir))) {
    throw new ApprovalError("trustedModuleDirs must be a list of absolute paths", "policy_invalid");
  }
  return { trustedModuleDirs: [...new Set(dirs.map(normalizeDir))].sort() };
}

/** What confirming a policy file would change, with the warnings to show. */
export function policyDiff(active, next) {
  const before = new Set(active.trustedModuleDirs);
  const after = new Set(next.trustedModuleDirs);
  const added = [...after].filter((dir) => !before.has(dir));
  const removed = [...before].filter((dir) => !after.has(dir));
  return {
    changed: added.length > 0 || removed.length > 0,
    trustedModuleDirs: { added, removed },
    warnings: added.map((dir) => `Every file in ${dir} will load without approval.`),
  };
}

export class ApprovalBroker extends EventEmitter {
  #approvals = new Map();
  #waiters = new Map();
  #decisions = new Map();
  #active = { trustedModuleDirs: [] };
  #confirmedDigest = null;
  #stateFile;
  #policyFile;
  #now;
  #ttlMs;

  /**
   * @param options.stateFile Where decisions and the confirmed policy are kept (JSON).
   * @param options.policyFile approvals.yml in the user's config directory.
   */
  constructor({ stateFile, policyFile, now = Date.now, ttlMs = DEFAULT_TTL_MS } = {}) {
    super();
    this.#stateFile = stateFile;
    this.#policyFile = policyFile;
    this.#now = now;
    this.#ttlMs = ttlMs;
    this.#load();
  }

  get policyFile() {
    return this.#policyFile;
  }

  /** The policy in force: the last confirmed version of approvals.yml. */
  get policy() {
    return structuredClone(this.#active);
  }

  /**
   * Asks for an approval. Remembered decisions and trusted directories decide
   * at once; otherwise the approval is pending until someone resolves it.
   * `request: { action, summary, origin, subject }`.
   */
  request({ action, summary, origin, subject = {} } = {}, principal) {
    if (!hasScope(principal, "approvals.request")) throw new ApprovalError("this principal cannot request approvals", "forbidden", 403);
    const spec = ACTIONS[action];
    if (!spec) throw new ApprovalError(`unknown action ${action}`, "unknown_action");
    for (const field of spec.subject) {
      if (typeof subject[field] !== "string" || !subject[field]) throw new ApprovalError(`${action} needs subject.${field}`, "invalid_subject");
    }
    if (action === "module.load" && !/^[0-9a-f]{64}$/.test(subject.sha256)) throw new ApprovalError("subject.sha256 must be a SHA-256 in hex", "invalid_subject");
    const now = this.#now();
    const approval = {
      id: randomUUID(),
      action,
      summary: String(summary ?? action).slice(0, 500),
      origin: { kind: principal.kind, label: String(origin ?? principal.label).slice(0, 200) },
      subject: Object.fromEntries(Object.entries(subject).map(([key, value]) => [key, String(value).slice(0, 1000)])),
      state: "pending",
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.#ttlMs).toISOString(),
      requestedBy: principal.id,
    };
    const remembered = spec.remember ? this.#decisions.get(`${action}:${subject.sha256}`) : null;
    const trusted = action === "module.load" && this.#active.trustedModuleDirs.find((dir) => inside(dir, subject.path));
    if (remembered) Object.assign(approval, { state: remembered.decision, decidedBy: "recorded", decidedAt: remembered.decidedAt });
    else if (trusted) Object.assign(approval, { state: "approved", decidedBy: "policy", decidedAt: approval.createdAt, reason: `${trusted} is a trusted module directory` });
    this.#approvals.set(approval.id, approval);
    this.emit("approval", { type: approval.state === "pending" ? "approval.requested" : "approval.resolved", approval: this.#view(approval) });
    return this.#view(approval);
  }

  get(id) {
    const approval = this.#approvals.get(id);
    if (approval) this.#expire(approval);
    return approval ? this.#view(approval) : null;
  }

  list({ state } = {}) {
    for (const approval of this.#approvals.values()) this.#expire(approval);
    return [...this.#approvals.values()].filter((approval) => !state || approval.state === state).map((approval) => this.#view(approval));
  }

  approve(id, principal) {
    return this.#resolve(id, principal, "approved");
  }

  deny(id, principal) {
    return this.#resolve(id, principal, "denied");
  }

  /** The approvals kept across requests (`module.load` per SHA-256), newest first. */
  recorded() {
    return [...this.#decisions]
      .map(([key, value]) => {
        const split = key.indexOf(":");
        return {
          action: key.slice(0, split),
          sha256: key.slice(split + 1),
          path: value.path ?? null,
          summary: value.summary ?? null,
          decidedBy: value.decidedBy ?? null,
          decidedAt: value.decidedAt,
        };
      })
      .sort((a, b) => String(b.decidedAt).localeCompare(String(a.decidedAt)));
  }

  /**
   * Forgets a recorded approval, so the next request for that file asks a
   * person again. Only a principal with `approve` withdraws one.
   */
  withdraw({ action, sha256 } = {}, principal) {
    if (!hasScope(principal, "approve")) throw new ApprovalError("this principal cannot withdraw approvals", "forbidden", 403);
    if (!ACTIONS[action]?.remember) throw new ApprovalError(`${action} approvals are not recorded`, "unknown_action");
    const key = `${action}:${sha256}`;
    const record = this.#decisions.get(key);
    if (!record) throw new ApprovalError(`no recorded approval for ${action} ${sha256}`, "not_found", 404);
    this.#decisions.delete(key);
    this.#save();
    const withdrawn = { action, sha256, path: record.path ?? null, withdrawnBy: principal.kind, withdrawnAt: new Date(this.#now()).toISOString() };
    this.emit("approval", { type: "approval.withdrawn", approval: withdrawn });
    return withdrawn;
  }

  /** Resolves when the approval is no longer pending. */
  wait(id, { signal } = {}) {
    const approval = this.#approvals.get(id);
    if (!approval) return Promise.reject(new ApprovalError(`no approval ${id}`, "not_found", 404));
    this.#expire(approval);
    if (approval.state !== "pending") return Promise.resolve(this.#view(approval));
    return new Promise((done, fail) => {
      const waiters = this.#waiters.get(id) ?? new Set();
      const waiter = (view) => {
        signal?.removeEventListener("abort", onAbort);
        clearTimeout(timer);
        done(view);
      };
      const onAbort = () => {
        waiters.delete(waiter);
        clearTimeout(timer);
        fail(new ApprovalError("stopped waiting", "cancelled", 499));
      };
      const timer = setTimeout(() => {
        this.#expire(approval);
      }, Math.max(0, Date.parse(approval.expiresAt) - this.#now()) + 5);
      timer.unref?.();
      waiters.add(waiter);
      this.#waiters.set(id, waiters);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** approvals.yml as it is on disk, against the policy in force. */
  policyStatus() {
    if (!this.#policyFile || !existsSync(this.#policyFile)) {
      const diff = policyDiff(this.#active, { trustedModuleDirs: [] });
      return { path: this.#policyFile ?? null, exists: false, digest: null, diff };
    }
    const text = readFileSync(this.#policyFile, "utf8");
    const digest = sha256(text);
    try {
      return { path: this.#policyFile, exists: true, digest, diff: policyDiff(this.#active, parsePolicy(text)), confirmed: digest === this.#confirmedDigest };
    } catch (error) {
      return { path: this.#policyFile, exists: true, digest, error: error.message };
    }
  }

  /**
   * Puts approvals.yml in force. `digest` must be the digest of the file whose
   * diff the person confirmed, so a later edit is not applied unseen.
   */
  reloadPolicy(principal, { digest } = {}) {
    if (!hasScope(principal, "policy.reload")) throw new ApprovalError("this principal cannot reload the policy", "forbidden", 403);
    const status = this.policyStatus();
    if (status.error) throw new ApprovalError(status.error, "policy_invalid");
    if (digest !== status.digest) throw new ApprovalError("approvals.yml changed after its diff was shown; show the diff again", "policy_changed", 409);
    const before = this.#active;
    this.#active = status.exists ? parsePolicy(readFileSync(this.#policyFile, "utf8")) : { trustedModuleDirs: [] };
    this.#confirmedDigest = status.digest;
    this.#save();
    const diff = policyDiff(before, this.#active);
    this.emit("policy", { type: "policy.changed", policy: this.policy, diff });
    return { policy: this.policy, diff };
  }

  #resolve(id, principal, state) {
    if (!hasScope(principal, "approve")) throw new ApprovalError("this principal cannot approve", "forbidden", 403);
    const approval = this.#approvals.get(id);
    if (!approval) throw new ApprovalError(`no approval ${id}`, "not_found", 404);
    this.#expire(approval);
    if (approval.state !== "pending") throw new ApprovalError(`approval ${id} is already ${approval.state}`, "not_pending", 409);
    if (approval.requestedBy === principal.id) throw new ApprovalError("an approval cannot be resolved by the session that requested it", "self_approval", 403);
    Object.assign(approval, { state, decidedBy: principal.kind, decidedAt: new Date(this.#now()).toISOString() });
    if (ACTIONS[approval.action].remember && state === "approved") {
      this.#decisions.set(`${approval.action}:${approval.subject.sha256}`, {
        decision: state, decidedAt: approval.decidedAt, decidedBy: approval.decidedBy, path: approval.subject.path, summary: approval.summary,
      });
      this.#save();
    }
    this.#settle(approval);
    return this.#view(approval);
  }

  #expire(approval) {
    if (approval.state === "pending" && Date.parse(approval.expiresAt) <= this.#now()) {
      approval.state = "expired";
      this.#settle(approval);
    }
  }

  #settle(approval) {
    const view = this.#view(approval);
    for (const waiter of this.#waiters.get(approval.id) ?? []) waiter(view);
    this.#waiters.delete(approval.id);
    this.emit("approval", { type: "approval.resolved", approval: view });
  }

  #view({ requestedBy, ...approval }) {
    return structuredClone(approval);
  }

  #load() {
    if (!this.#stateFile || !existsSync(this.#stateFile)) return;
    const state = JSON.parse(readFileSync(this.#stateFile, "utf8"));
    for (const entry of state.decisions ?? []) {
      this.#decisions.set(entry.key, { decision: entry.decision, decidedAt: entry.decidedAt, decidedBy: entry.decidedBy, path: entry.path, summary: entry.summary });
    }
    if (state.policy) {
      this.#active = { trustedModuleDirs: [...(state.policy.trustedModuleDirs ?? [])] };
      this.#confirmedDigest = state.policy.digest ?? null;
    }
  }

  #save() {
    if (!this.#stateFile) return;
    const state = {
      version: 1,
      decisions: [...this.#decisions].map(([key, value]) => ({ key, ...value })),
      policy: { ...this.#active, digest: this.#confirmedDigest },
    };
    mkdirSync(dirname(this.#stateFile), { recursive: true });
    const temporary = `${this.#stateFile}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`);
    renameSync(temporary, this.#stateFile);
  }
}
