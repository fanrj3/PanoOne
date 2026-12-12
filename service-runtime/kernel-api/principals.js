// Kernel API principals and scopes (design §5.5).
//
// Every /v2 request carries a principal token. A principal's kind fixes its
// scopes: the desktop shell, the CLI and the browser UI get every scope; the
// MCP server gets everything except approving, reloading the policy and
// writing credentials. Plugin processes get no token at all.
//
// Tokens are random, kept only as SHA-256 digests, compared in constant time,
// never logged, and rotated at each Kernel Service start.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname } from "node:path";

export const SCOPES = Object.freeze([
  "read", "projects", "tasks", "discovery", "acquisition", "plugins.tools", "plugins.manage",
  "approvals.request", "approve", "policy.reload", "credentials.write", "tokens.issue", "nodes.pair",
]);

/** Scopes only a person at the desktop, an interactive terminal or the browser UI may use. */
export const PRIVILEGED_SCOPES = Object.freeze(["approve", "policy.reload", "credentials.write", "nodes.pair"]);

export const PRINCIPAL_SCOPES = Object.freeze({
  desktop: SCOPES,
  cli: SCOPES,
  browser: SCOPES.filter((scope) => scope !== "tokens.issue"),
  mcp: Object.freeze(["read", "projects", "tasks", "discovery", "acquisition", "plugins.tools", "approvals.request"]),
});

const BROWSER_CODE_TTL_MS = 60_000;
const digest = (secret) => createHash("sha256").update(String(secret)).digest();

export class PrincipalRegistry {
  #principals = new Map();
  #codes = new Map();
  #now;
  #registerSecret;

  /** @param options.registerSecret Called with every token, so log redaction knows it. */
  constructor({ now = Date.now, registerSecret } = {}) {
    this.#now = now;
    this.#registerSecret = registerSecret;
  }

  /**
   * Issues a token for a principal of `kind` (desktop, cli, browser or mcp), or
   * registers `token` when the caller already has one (the desktop shell
   * generates its own). Returns `{ token, principal }`.
   */
  issue(kind, { label = kind, token = null } = {}) {
    const scopes = PRINCIPAL_SCOPES[kind];
    if (!scopes) throw new TypeError(`unknown principal kind ${kind}`);
    const value = token ?? `pko_${kind}_${randomBytes(32).toString("base64url")}`;
    if (String(value).length < 32) throw new TypeError("a principal token needs at least 32 characters");
    const principal = Object.freeze({ id: randomUUID(), kind, label, scopes: Object.freeze(new Set(scopes)) });
    const key = digest(value);
    this.#principals.set(key.toString("hex"), { key, principal });
    this.#registerSecret?.(value);
    return { token: value, principal };
  }

  /** The principal for a token, or null. */
  authenticate(token) {
    if (typeof token !== "string" || !token) return null;
    const key = digest(token);
    const entry = this.#principals.get(key.toString("hex"));
    return entry && timingSafeEqual(entry.key, key) ? entry.principal : null;
  }

  /** Revokes every token of a principal. */
  revoke(principalId) {
    for (const [hex, entry] of this.#principals) if (entry.principal.id === principalId) this.#principals.delete(hex);
  }

  /** A one-time code for the browser launcher, valid for a minute. */
  issueBrowserCode() {
    for (const [hex, expires] of this.#codes) if (expires < this.#now()) this.#codes.delete(hex);
    const code = randomBytes(24).toString("base64url");
    this.#codes.set(digest(code).toString("hex"), this.#now() + BROWSER_CODE_TTL_MS);
    this.#registerSecret?.(code);
    return code;
  }

  /** Exchanges a browser code once for a browser session token, or returns null. */
  exchangeBrowserCode(code) {
    if (typeof code !== "string" || !code) return null;
    const hex = digest(code).toString("hex");
    const expires = this.#codes.get(hex);
    this.#codes.delete(hex);
    if (!expires || expires < this.#now()) return null;
    return this.issue("browser", { label: "browser UI" });
  }
}

/** Whether a principal has a scope. */
export function hasScope(principal, scope) {
  return Boolean(principal?.scopes.has(scope));
}

/** Replaces a Windows path's access list with one entry for the current user. */
function restrictToCurrentUser(path, rights) {
  execFileSync("icacls", [path, "/inheritance:r", "/grant:r", `${userInfo().username}:${rights}`], { stdio: "ignore", windowsHide: true });
}

/**
 * Writes a token file only the current user can read: mode 0600 on Unix, an
 * ACL with only the current user on Windows. The file is written under a
 * temporary name, restricted, then renamed over the old one.
 */
export function writeTokenFile(path, token) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // A new file takes its access list from its directory's inheritable entries,
  // or, when there are none, from the process's default list (SYSTEM,
  // Administrators). Those default entries are explicit, so removing
  // inheritance from the file does not remove them. The directory therefore
  // passes on only the current user, and the file then keeps only that entry.
  if (process.platform === "win32") restrictToCurrentUser(dirname(path), "(OI)(CI)F");
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${token}\n`, { mode: 0o600 });
  try {
    if (process.platform === "win32") {
      restrictToCurrentUser(temporary, "F");
    } else {
      chmodSync(temporary, 0o600);
    }
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
