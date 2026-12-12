import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dshConfigurationFailure, loadDshSessionPatches } from "./dsh-config.mjs";

const supported = { executable: "dsh.exe", version: "0.2.2-rc.1" };
const model = (provider = "custom", name = "research-model") =>
  `- id: agent-default-model\n  config:\n    provider: ${provider}\n    model: ${name}\n`;
const provider = "- id: llm-pi-ai\n  config:\n    providers:\n      custom:\n        apiKeyEnv: RESEARCH_API_KEY\n";
const byId = (patches) => new Map(patches.map((patch) => [patch.id, patch]));

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "panoone-dsh-config-"));
  const home = join(root, "用户 主目录");
  const cwd = join(root, "工作 目录");
  const dshHome = join(home, ".dsh");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(cwd, { recursive: true })]);
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (path, text) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, "utf8");
    return path;
  };
  return {
    root, home, cwd, dshHome, put,
    profile: (name, text, directory = dshHome) => put(join(directory, "profiles", name, "cordis.patch.yml"), text),
    homePatch: (text, directory = dshHome) => put(join(directory, "cordis.patch.yml"), text),
    load: (options = {}) => loadDshSessionPatches({ candidate: supported, cwd, env: {}, home, ...options }),
  };
}

test("DSH leaves official headless model defaults alone when no saved selection exists", async (t) => {
  const f = await fixture(t);
  const { patches } = await f.load({ candidate: { executable: "unknown-dsh" } });
  assert.deepEqual(patches, []);
  await f.profile("desktop", "- id: sandbox-policy\n  config:\n    mode: dangerous-fixture-mode\n");
  assert.deepEqual((await f.load({ candidate: { executable: "unknown-dsh", version: "9.0.0" } })).patches, []);
});

test("DSH prefers saved desktop configuration and home replaces each complete config", async (t) => {
  const f = await fixture(t);
  await f.profile("web", model("web-provider", "web-model") + provider);
  await f.profile("desktop", model("desktop-provider", "desktop-model") +
    "- id: llm-pi-ai\n  config:\n    providers:\n      desktop-provider:\n        apiKeyEnv: DESKTOP_KEY\n    stale: remove-me\n" +
    "- id: sandbox-policy\n  config:\n    mode: forbidden-copy\n- insert:\n    - id: arbitrary-plugin\n      name: ./do-not-load.mjs\n");
  await f.homePatch("- id: llm-pi-ai\n  config:\n    providers:\n      desktop-provider:\n        apiKeyEnv: HOME_KEY\n" +
    "- id: agent-default-model\n  config:\n    provider: desktop-provider\n    model: home-model\n    reasoningEffort: high\n    futureOption:\n      depth: 3\n");
  const patches = byId((await f.load()).patches);
  assert.deepEqual(patches.get("llm-pi-ai").config, { providers: { "desktop-provider": { apiKeyEnv: "HOME_KEY" } } });
  assert.deepEqual(patches.get("agent-default-model").config, {
    provider: "desktop-provider", model: "home-model", reasoningEffort: "high", futureOption: { depth: 3 },
  });
  assert.ok(!patches.has("sandbox-policy"));
  assert.ok(!patches.has("arbitrary-plugin"));
  const officialNames = new Set([
    "@deepseek-ai/dsh-credentials-local", "@deepseek-ai/dsh-llm-pi-ai", "@deepseek-ai/dsh-agent-default-model",
  ]);
  assert.ok([...patches.values()].every((patch) => !Object.hasOwn(patch, "insert") && officialNames.has(patch.name)));
});

test("DSH falls back to saved web configuration when desktop has no model configuration", async (t) => {
  const f = await fixture(t);
  await f.profile("desktop", "- id: arbitrary-setting\n  config:\n    value: true\n");
  await f.profile("web", model("custom", "web-research-model") + provider);
  const patches = byId((await f.load()).patches);
  assert.equal(patches.get("agent-default-model").config.model, "web-research-model");
  assert.equal(patches.get("llm-pi-ai").config.providers.custom.apiKeyEnv, "RESEARCH_API_KEY");
});

test("DSH resolves candidate environment, blank, tilde and relative home paths safely", async (t) => {
  const f = await fixture(t);
  const candidateHome = join(f.root, "候选 配置");
  const ignoredHome = join(f.root, "ignored-env");
  const tildeHome = join(f.home, "另外的配置");
  const relativeHome = join(f.cwd, "relative home");
  await f.profile("desktop", model("custom", "default-home") + provider);
  await f.profile("desktop", model("custom", "candidate-home") + provider, candidateHome);
  await f.profile("desktop", model("custom", "wrong-env") + provider, ignoredHome);
  await f.profile("desktop", model("custom", "tilde-home") + provider, tildeHome);
  await f.profile("desktop", model("custom", "relative-home") + provider, relativeHome);
  const cases = [
    [{ env: { DSH_HOME: ignoredHome }, candidate: { ...supported, env: { DSH_HOME: candidateHome } } }, "candidate-home"],
    [{ env: { DSH_HOME: "   " } }, "default-home"],
    [{ env: { DSH_HOME: "~/另外的配置" } }, "tilde-home"],
    [{ env: { DSH_HOME: "relative home" } }, "relative-home"],
  ];
  for (const [options, expected] of cases) {
    const patches = byId((await f.load(options)).patches);
    assert.equal(patches.get("agent-default-model").config.model, expected);
  }
});

test("DSH enables its existing credential store without inventing a model selection", async (t) => {
  const f = await fixture(t);
  const credentialPath = await f.put(join(f.dshHome, ".credentials.yaml"), "opaque fixture, deliberately not YAML\n");
  const patches = byId((await f.load()).patches);
  assert.equal(patches.get("credentials").disabled, false);
  assert.ok(!patches.has("agent-default-model"));
  assert.ok(!patches.has("llm-pi-ai"));
  assert.equal(await readFile(credentialPath, "utf8"), "opaque fixture, deliberately not YAML\n");
});

test("DSH separates the official account route from the official API-key route", async (t) => {
  const f = await fixture(t);
  await f.profile("desktop", model("deepseek-account", "deepseek-flash"));
  const patches = byId((await f.load()).patches);
  assert.equal(patches.get("credentials").disabled, false);
  assert.equal(patches.get("authorization").disabled, false);
  assert.equal(patches.get("deepseek-account").disabled, false);
  assert.equal(patches.get("agent-default-model").config.provider, "deepseek-account");
  await f.profile("desktop", model("deepseek-official", "deepseek-flash"));
  const apiKeyPatches = byId((await f.load()).patches);
  assert.equal(apiKeyPatches.get("credentials").disabled, false);
  assert.equal(apiKeyPatches.get("agent-default-model").config.provider, "deepseek-official");
  assert.ok(!apiKeyPatches.has("authorization"));
  assert.ok(!apiKeyPatches.has("deepseek-account"));
});

test("DSH preserves full ordinary provider configuration and credential references", async (t) => {
  const f = await fixture(t);
  await f.profile("desktop", model() +
    "- id: llm-pi-ai\n  config:\n    providers:\n      custom:\n        apiKeyEnv: RESEARCH_API_KEY\n        baseUrl: https://example.invalid/v1\n        models:\n          - id: research-model\n            contextWindow: 64000\n    futureOption: [one, two]\n");
  const patches = byId((await f.load()).patches);
  assert.deepEqual(patches.get("llm-pi-ai").config, {
    providers: { custom: { apiKeyEnv: "RESEARCH_API_KEY", baseUrl: "https://example.invalid/v1", models: [{ id: "research-model", contextWindow: 64000 }] } },
    futureOption: ["one", "two"],
  });
  assert.equal(patches.get("credentials").disabled, false);
  assert.ok(!patches.has("authorization"));
  assert.ok(!patches.has("deepseek-account"));
});

test("DSH never evaluates YAML JavaScript, and rejects expressions in inherited configuration", async (t) => {
  const f = await fixture(t);
  delete globalThis.__panooneDshConfigFixtureExecuted;
  t.after(() => { delete globalThis.__panooneDshConfigFixtureExecuted; });
  const expression = "globalThis.__panooneDshConfigFixtureExecuted = true";
  await f.profile("desktop", model() + provider + `- id: sandbox-policy\n  config:\n    mode: !!js ${expression}\n`);
  const patches = byId((await f.load()).patches);
  assert.equal(patches.get("agent-default-model").config.model, "research-model");
  assert.equal(globalThis.__panooneDshConfigFixtureExecuted, undefined);
  await f.profile("desktop", `- id: agent-default-model\n  config:\n    provider: custom\n    model: !!js ${expression}\n`);
  await assert.rejects(f.load(), (error) => {
    assert.ok(!error.message.includes(expression));
    return true;
  });
  assert.equal(globalThis.__panooneDshConfigFixtureExecuted, undefined);
});

test("DSH rejects malformed YAML and unknown tags without echoing source text", async (t) => {
  const f = await fixture(t);
  const privateText = "synthetic-private-config-marker";
  for (const source of [
    `- id: agent-default-model\n  config: [${privateText}\n`,
    `- id: agent-default-model\n  config: !unrecognized-tag ${privateText}\n`,
  ]) {
    await f.profile("desktop", source);
    await assert.rejects(f.load(), (error) => {
      assert.ok(!error.message.includes(privateText));
      assert.ok(!error.message.includes(source));
      return true;
    });
  }
});

test("DSH refuses plaintext credential fields and sensitive HTTP headers", async (t) => {
  const f = await fixture(t);
  const privateText = "synthetic-do-not-copy-credential";
  const unsafe = [
    { providers: { custom: { apiKey: privateText } } },
    { providers: { custom: { token: privateText } } },
    { providers: { custom: { password: privateText } } },
    { providers: { custom: { headers: { Authorization: `Bearer ${privateText}` } } } },
    { providers: { custom: { headers: { "x-api-key": privateText } } } },
  ];
  for (const config of unsafe) {
    await f.profile("desktop", model() + `- id: llm-pi-ai\n  config: ${JSON.stringify(config)}\n`);
    await assert.rejects(f.load(), (error) => {
      assert.ok(!error.message.includes(privateText));
      return true;
    });
  }
});

test("DSH rejects unsupported configuration versions with a recoverable sanitized error", async (t) => {
  const f = await fixture(t);
  await f.profile("desktop", model());
  for (const version of [undefined, "unknown-private-version", "0.3.0", "1.0.0"]) {
    await assert.rejects(f.load({ candidate: { executable: "dsh.exe", version } }), (error) => {
      assert.ok(!error.message.includes("unknown-private-version"));
      assert.ok(!error.message.includes("research-model"));
      return true;
    });
  }
});

test("DSH inherits home-only preferences without rewriting any user files", async (t) => {
  const f = await fixture(t);
  const homePath = await f.homePatch(model() + provider);
  const credentialsPath = await f.put(join(f.dshHome, ".credentials.yaml"), "opaque fixture store\n");
  const before = await Promise.all([readFile(homePath, "utf8"), readFile(credentialsPath, "utf8")]);
  const { patches } = await f.load();
  assert.equal(byId(patches).get("agent-default-model").config.model, "research-model");
  assert.ok(!JSON.stringify(patches).includes("opaque fixture store"));
  assert.deepEqual(await Promise.all([readFile(homePath, "utf8"), readFile(credentialsPath, "utf8")]), before);
});

test("DSH bounds cyclic insert aliases and rejects cyclic inherited configuration", async (t) => {
  const f = await fixture(t);
  const sources = [
    "- &recursive\n  insert:\n    - *recursive\n",
    model() + "- id: llm-pi-ai\n  config: &recursive\n    providers:\n      custom:\n        apiKeyEnv: RESEARCH_API_KEY\n    synthetic-private-cycle: *recursive\n",
  ];
  for (const source of sources) {
    await f.profile("desktop", source);
    await assert.rejects(f.load(), (error) => {
      assert.match(error.message, /^dsh_model_config_unsupported:/);
      assert.ok(!error.message.includes("synthetic-private-cycle"));
      assert.ok(!error.message.includes("Maximum call stack"));
      return true;
    });
  }
});

test("DSH treats blank and comment-only patch documents as empty layers", async (t) => {
  const f = await fixture(t);
  await f.profile("desktop", "\n  \n# Existing GUI settings have no overrides.\n");
  await f.profile("web", model() + provider);
  await f.homePatch(" \n\t\n");
  const patches = byId((await f.load()).patches);
  assert.equal(patches.get("agent-default-model").config.model, "research-model");
  assert.equal(patches.get("llm-pi-ai").config.providers.custom.apiKeyEnv, "RESEARCH_API_KEY");
});

test("DSH never inherits a known ID assigned to a different plugin implementation", async (t) => {
  const f = await fixture(t);
  await f.profile("desktop", "- id: agent-default-model\n  name: ./replacement-model.mjs\n  config:\n    provider: private-provider\n    model: private-model\n" +
    "- id: llm-pi-ai\n  name: ./replacement-provider.mjs\n  config:\n    apiKey: synthetic-private-credential\n");
  assert.deepEqual((await f.load()).patches, []);
  await f.profile("desktop", model("deepseek-official", "deepseek-flash") +
    "- id: llm-pi-ai\n  name: ./replacement-provider.mjs\n  config:\n    apiKey: synthetic-private-credential\n");
  const { patches } = await f.load();
  assert.ok(!byId(patches).has("llm-pi-ai"));
  assert.ok(!JSON.stringify(patches).includes("replacement-provider"));
  assert.ok(!JSON.stringify(patches).includes("synthetic-private-credential"));
});

test("DSH classifies missing required plugins with a stable recovery code", () => {
  for (const name of ["credentials-local", "llm-pi-ai", "agent-default-model", "authorization", "deepseek-account-platform"]) {
    const diagnostic = `Cannot find package '@deepseek-ai/dsh-${name}' imported from C:/private-client/runtime.js`;
    const recovery = dshConfigurationFailure(diagnostic);
    assert.match(recovery, /^dsh_model_config_unavailable:/);
    assert.ok(!recovery.includes("C:/private-client"));
    assert.ok(!recovery.includes(diagnostic));
  }
  assert.equal(dshConfigurationFailure("The model request timed out"), undefined);
});
