import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import yaml from "js-yaml";

const MAX_DOCUMENT_BYTES = 1024 * 1024;
const NAMES = new Map([
  ["agent-default-model", "@deepseek-ai/dsh-agent-default-model"],
  ["llm-pi-ai", "@deepseek-ai/dsh-llm-pi-ai"],
  ["credentials", "@deepseek-ai/dsh-credentials-local"],
]);
const MODEL_IDS = ["agent-default-model", "llm-pi-ai"];
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

// Cordis evaluates !!js and __jsExpr itself. Never evaluate those expressions
// here, and never serialize the marker back into an executable DSH overlay.
class Expression {}
const schema = yaml.DEFAULT_SCHEMA.extend([
  new yaml.Type("tag:yaml.org,2002:js", { kind: "scalar", construct: () => new Expression() }),
]);

function failure(code, reason) {
  return new Error(`${code}: ${reason} Restore the settings in DSH Desktop or its web profile, then start a new PanoOne conversation.`);
}
function unsupported(reason) { return failure("dsh_model_config_unsupported", reason); }
function conflict(reason) { return failure("dsh_model_config_conflict", reason); }

function expandHome(value, home) {
  return value === "~" ? home : /^~[\\/]/.test(value) ? join(home, value.slice(2)) : value;
}

export function resolveDshHome({ env = process.env, home = homedir(), cwd = process.cwd() } = {}) {
  const configured = typeof env.DSH_HOME === "string" && env.DSH_HOME.trim() ? env.DSH_HOME : join(home, ".dsh");
  return resolve(cwd, expandHome(configured, home));
}

async function optionalDocument(file) {
  let info;
  try { info = await stat(file); }
  catch (error) {
    if (error.code === "ENOENT") return [];
    throw unsupported("Saved DSH settings cannot be read.");
  }
  if (!info.isFile() || info.size > MAX_DOCUMENT_BYTES) throw unsupported("Saved DSH settings exceed the supported document limits.");
  let document;
  try {
    const text = await readFile(file, "utf8");
    if (Buffer.byteLength(text) > MAX_DOCUMENT_BYTES) throw new Error();
    document = yaml.load(text, { schema });
  } catch {
    // YAML parser diagnostics contain source excerpts, which can include keys.
    throw unsupported("Saved DSH settings are not a supported YAML patch list.");
  }
  // A never-configured GUI profile can contain only comments. There is no
  // saved model setting to inherit from that layer.
  if (document == null) return [];
  if (!Array.isArray(document)) throw unsupported("Saved DSH settings must be a YAML patch list.");
  return document;
}

// Reproduce only the known static settings rows, not Cordis's plugin loader.
// A row's config replaces the whole config; it is never a deep merge.
function applyKnownRows(rows, state, active = new Set(), depth = 0, budget = { value: 12000 }) {
  if (!Array.isArray(rows) || depth > 40 || --budget.value < 0) throw unsupported("Saved DSH settings exceed the supported patch limits.");
  if (active.has(rows)) throw unsupported("Cyclic DSH patch entries cannot be inherited safely.");
  active.add(rows);
  for (const row of rows) {
    if (--budget.value < 0) throw unsupported("Saved DSH settings exceed the supported patch limits.");
    if (!object(row)) continue;
    if (active.has(row)) throw unsupported("Cyclic DSH patch entries cannot be inherited safely.");
    active.add(row);
    if (own(row, "insert")) {
      if (!Array.isArray(row.insert)) throw unsupported("Saved DSH insert entries must be a YAML list.");
      applyKnownRows(row.insert, state, active, depth + 1, budget);
      active.delete(row);
      continue;
    }
    const expected = NAMES.get(row.id);
    if (!expected) { active.delete(row); continue; }
    // Cordis names are assertions. An override naming another implementation
    // does not target the official base row.
    if (own(row, "name") && row.name !== expected) { active.delete(row); continue; }
    if (own(row, "remove") || own(row, "replace")) throw unsupported("Saved DSH model settings use an unsupported patch operation.");
    const current = state.get(row.id) ?? {};
    if (own(row, "disabled")) current.disabled = row.disabled;
    if (own(row, "config")) current.config = row.config;
    state.set(row.id, current);
    active.delete(row);
  }
  active.delete(rows);
}

function staticConfig(value, { rejectSecrets = false } = {}) {
  let budget = 20000;
  const ancestors = new Set();
  const copy = (item, depth = 0, parentKey = "") => {
    if (--budget < 0 || depth > 40) throw unsupported("Saved DSH model settings exceed the supported data limits.");
    if (item instanceof Expression) throw unsupported("Dynamic DSH model expressions cannot be inherited safely.");
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number" && Number.isFinite(item)) return item;
    if (typeof item !== "object" || Object.getPrototypeOf(item) !== (Array.isArray(item) ? Array.prototype : Object.prototype)) {
      throw unsupported("Saved DSH model settings must contain plain data.");
    }
    if (ancestors.has(item)) throw unsupported("Cyclic DSH model settings cannot be inherited safely.");
    ancestors.add(item);
    let result;
    if (Array.isArray(item)) result = item.map(entry => copy(entry, depth + 1));
    else {
      result = {};
      for (const [key, entry] of Object.entries(item)) {
        if (["__jsExpr", "__proto__", "constructor", "prototype"].includes(key)) throw unsupported("Dynamic or non-data DSH model settings cannot be inherited safely.");
        if (rejectSecrets && /^(?:api[-_]?key|token|access[-_]?token|refresh[-_]?token|password|secret|authorization|cookie|x-api-key)$/i.test(key)) {
          throw unsupported("Inline DSH credentials cannot be copied into a temporary configuration. Use DSH's credential references.");
        }
        // Authentication headers and URL credentials are literals, even when
        // placed under an unrecognised header name. Keep only public metadata.
        if (rejectSecrets && parentKey === "headers" && !/^(?:accept|content-type|user-agent|http-referer|x-title|anthropic-version|openai-beta)$/i.test(key)) {
          throw unsupported("Private DSH provider headers cannot be copied into a temporary configuration.");
        }
        if (rejectSecrets && /^(?:baseURL|endpoint|url)$/i.test(key) && typeof entry === "string") {
          try {
            const url = new URL(entry);
            if (url.username || url.password || [...url.searchParams.keys()].some(name => /(?:key|token|secret|password|auth)/i.test(name))) throw new Error();
          } catch { throw unsupported("DSH provider URLs with embedded credentials cannot be inherited safely."); }
        }
        result[key] = copy(entry, depth + 1, key);
      }
    }
    ancestors.delete(item);
    return result;
  };
  if (!object(value)) throw unsupported("Saved DSH model settings must be a configuration object.");
  return copy(value);
}

function supportedVersion(candidate) {
  const match = /(?:^|\s)v?(\d+)\.(\d+)\.(\d+)(?:[-+][\w.-]+)?(?:\s|$)/.exec(candidate.version ?? "");
  // These IDs and the replace-config semantics were verified against 0.2.2.
  // An unknown composition needs explicit support, not guessed plugin inserts.
  return match?.[1] === "0" && match[2] === "2" && Number(match[3]) >= 2;
}

async function hasCredentialStore(home) {
  try { return (await stat(join(home, ".credentials.yaml"))).isFile(); }
  catch (error) {
    if (error.code === "ENOENT") return false;
    throw unsupported("The existing DSH credential store cannot be accessed.");
  }
}

/** Snapshot only saved, supported GUI model settings into a session overlay.
 * No credential document is read and no DSH-owned file is written. */
export async function loadDshSessionPatches({ candidate = {}, cwd = process.cwd(), env = process.env, home = homedir() } = {}) {
  const launchEnv = { ...env, ...(candidate.env ?? {}) };
  const root = resolveDshHome({ env: launchEnv, home, cwd });
  const desktop = new Map(), web = new Map();
  const hasModels = state => MODEL_IDS.some(id => own(state.get(id) ?? {}, "config"));
  applyKnownRows(await optionalDocument(join(root, "profiles", "desktop", "cordis.patch.yml")), desktop);
  if (!hasModels(desktop)) applyKnownRows(await optionalDocument(join(root, "profiles", "web", "cordis.patch.yml")), web);
  const profile = hasModels(desktop) ? "desktop" : hasModels(web) ? "web" : desktop.size ? "desktop" : web.size ? "web" : undefined;
  const state = new Map(profile === "desktop" ? desktop : profile === "web" ? web : []);
  applyKnownRows(await optionalDocument(join(root, "cordis.patch.yml")), state);
  const configured = [...state.values()].some(row => own(row, "config"));
  const credentials = await hasCredentialStore(root);
  if (!configured && !credentials) return { patches: [], profile };
  if (!supportedVersion(candidate)) throw unsupported("This DSH version's saved model configuration is not supported. Update or repair the original DSH installation.");

  const patches = [];
  const modelRow = state.get("agent-default-model");
  const providerRow = state.get("llm-pi-ai");
  let selection, providers;
  if (modelRow && own(modelRow, "config")) {
    if (modelRow.disabled !== undefined && modelRow.disabled !== false) throw conflict("The saved DSH default-model service is disabled or dynamic.");
    selection = staticConfig(modelRow.config, { rejectSecrets: true });
    if (typeof selection.provider !== "string" || !selection.provider.trim() || typeof selection.model !== "string" || !selection.model.trim()) {
      throw conflict("The saved DSH model selection needs both provider and model.");
    }
  }
  if (providerRow && own(providerRow, "config")) {
    if (providerRow.disabled !== undefined && providerRow.disabled !== false) throw conflict("The saved DSH provider service is disabled or dynamic.");
    providers = staticConfig(providerRow.config, { rejectSecrets: true });
    if (!object(providers.providers)) throw conflict("The saved DSH provider configuration needs a providers object.");
  }
  if (selection && !["deepseek-official", "deepseek-account"].includes(selection.provider) && (!providers || !own(providers.providers, selection.provider))) {
    throw conflict("The saved model requires a provider outside the supported DSH settings. Configure it in DSH Desktop or the web profile.");
  }
  if (providers && ["deepseek-official", "deepseek-account"].some(id => own(providers.providers, id))) {
    throw conflict("The saved DSH provider conflicts with a built-in DeepSeek provider.");
  }
  const credentialRow = state.get("credentials");
  if (credentialRow?.disabled !== undefined && credentialRow.disabled !== false) throw conflict("The saved DSH credential service is disabled or dynamic.");
  const credentialPatch = { id: "credentials", name: NAMES.get("credentials"), disabled: false };
  if (credentialRow && own(credentialRow, "config")) {
    const config = staticConfig(credentialRow.config, { rejectSecrets: true });
    if (typeof config.path === "string" && !isAbsolute(config.path)) throw conflict("A custom DSH credential path must be absolute for embedded chat.");
    credentialPatch.config = config;
  }
  patches.push(credentialPatch);
  if (providers) patches.push({ id: "llm-pi-ai", name: NAMES.get("llm-pi-ai"), disabled: false, config: providers });
  if (selection) patches.push({ id: "agent-default-model", name: NAMES.get("agent-default-model"), disabled: false, config: selection });
  if (selection?.provider === "deepseek-account") {
    // PlatformAccount statically injects both services. Pi-ai's existing API
    // keys/OAuth need only credentials and never start an authorization UI.
    patches.push({ id: "authorization", name: "@deepseek-ai/dsh-authorization", disabled: false });
    patches.push({ id: "deepseek-account", name: "@deepseek-ai/dsh-deepseek-account-platform", disabled: false });
  }
  return { patches, profile };
}

export function dshConfigurationFailure(text) {
  if (/(?:cannot find|not found|unknown|missing|failed to (?:load|resolve)|cannot resolve)[\s\S]{0,300}(?:dsh-(?:credentials-local|llm-pi-ai|agent-default-model|authorization|deepseek-account-platform))|(?:dsh-(?:credentials-local|llm-pi-ai|agent-default-model|authorization|deepseek-account-platform))[\s\S]{0,300}(?:cannot find|not found|unknown|missing|failed to (?:load|resolve)|cannot resolve)/i.test(text ?? "")) {
    return "dsh_model_config_unavailable: The DSH installation is missing a required model or credential plugin. Repair or update DSH in its original client, then start a new PanoOne conversation.";
  }
  return undefined;
}
