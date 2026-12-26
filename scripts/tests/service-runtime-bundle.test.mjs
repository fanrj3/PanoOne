import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import {
  checkServiceLayoutImports, checkServiceRuntimeResourceImports, dockerServiceFiles, linuxServiceTrees,
  serviceRuntimeResources, stageServiceRuntimeResources, treeResolver,
} from "../lib/service-runtime-resources.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../..");

test("only Mapillary ships with the application; GSV is installed separately", () => {
  for (const entries of [serviceRuntimeResources(repoRoot), linuxServiceTrees(repoRoot)]) {
    assert.deepEqual(entries.map(({ target }) => target).filter(target => target.startsWith("plugins/")).sort(),
      ["plugins/panoone.mapillary"]);
  }
});

test("Tauri resources cover every relative service module import", () => {
  assert.ok(checkServiceRuntimeResourceImports(repoRoot) > 0);
});

// The schemas the desktop bundle ships; the service also reads some by computed name.
const desktopSchemas = () => serviceRuntimeResources(repoRoot, "linux")
  .map(({ target }) => target).filter(target => target.startsWith("schemas/")).sort();

test("the Docker service loads without a bundled GSV plugin", () => {
  const files = dockerServiceFiles(repoRoot);
  assert.ok(![...files.keys()].some(target => target.startsWith("plugins/panoone.gsv/")));
  assert.ok(checkServiceLayoutImports(target => files.get(target), "The Docker image") > 0);
  assert.deepEqual([...files.keys()].filter(target => target.startsWith("schemas/")).sort(), desktopSchemas());
  assert.ok(![...files.keys()].some(target => /\.test\.js$/.test(target)), "the image leaves the tests out");
});

test("the Linux package ships every service module without bundled GSV", () => {
  const trees = linuxServiceTrees(repoRoot);
  assert.ok(checkServiceLayoutImports(treeResolver(trees), "The Linux package") > 0);
  assert.deepEqual(trees.map(({ target }) => target).filter(target => target.startsWith("schemas/")).sort(), desktopSchemas());
});

test("Tauri's isolated service-runtime serves credential status without the checkout", { timeout: 60_000 }, () => {
  // An OS temporary directory prevents missing dependencies from resolving
  // against the checkout's node_modules and hiding an incomplete bundle.
  const scratch = mkdtempSync(path.join(tmpdir(), "panoone-service-bundle-"));
  try {
    const runtime = stageServiceRuntimeResources(repoRoot, scratch);
    const entry = pathToFileURL(path.join(runtime, "server.js")).href;
    const source = `
      import assert from "node:assert/strict";
      import { randomBytes } from "node:crypto";
      import { once } from "node:events";
      import { createRequire } from "node:module";
      const require = createRequire(${JSON.stringify(entry)});
      const { request } = require("undici");
      const { createServer } = await import(${JSON.stringify(entry)});
      const token = randomBytes(32).toString("hex");
      const server = createServer({
        desktopToken: token,
        areaJobStateFile: "area-fixture.json",
        distributedStateFile: "jobs-fixture.json",
        nodeP4RelayBase: "",
      });
      try {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const { statusCode, body } = await request(
          "http://127.0.0.1:" + server.address().port + "/v2/credentials/mapillary/accessToken",
          { headers: { authorization: "Bearer " + token } },
        );
        assert.equal(statusCode, 200);
        assert.deepEqual(await body.json(), { status: "present" });
        console.log("packaged credential status ok");
      } finally {
        await server.shutdownAreaJobs();
        server.closeAllConnections();
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    `;
    const env = { ...process.env, NODE_PATH: "", PANOON_DIAGNOSTICS_DIR: path.join(scratch, "diagnostics"),
      MAPILLARY_ACCESS_TOKEN: "packaged-mapillary-fixture", PANOONE_DESKTOP_CREDENTIAL_BROKER: "",
      PANOONE_KERNEL_DIR: "", PANOONE_PLUGINS_DIR: "" };
    const output = execFileSync(process.env.PANOON_TEST_NODE_BIN || process.execPath, ["--input-type=module", "-e", source], {
      cwd: scratch, encoding: "utf8", timeout: 30_000, windowsHide: true,
      env,
    });
    assert.match(output, /packaged credential status ok/);
    // Prove the smoke test really exercises the package, not source fallback.
    rmSync(path.join(runtime, "kernel-api", "credentials.js"));
    assert.throws(() => execFileSync(process.env.PANOON_TEST_NODE_BIN || process.execPath,
      ["--input-type=module", "-e", source], { cwd: scratch, encoding: "utf8", timeout: 30_000, windowsHide: true, stdio: "pipe", env }),
    error => error.stderr?.includes("ERR_MODULE_NOT_FOUND") && error.stderr.includes("credentials.js"));
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
