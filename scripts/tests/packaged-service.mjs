import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// 从测试目录中的安装资源加载服务及其依赖。
const entry = pathToFileURL(resolve("service-runtime/server.js"));
const { request } = createRequire(entry)("undici");
const { createServer } = await import(entry);
const token = randomBytes(32).toString("hex");
const server = createServer({
  desktopToken: token,
  configDir: resolve("user-config"),
  pluginsDir: resolve("user-plugins"),
  areaJobStateFile: "area-fixture.json",
  distributedStateFile: "jobs-fixture.json",
  nodeP4RelayBase: "",
});

async function get(route) {
  const { statusCode, body } = await request("http://127.0.0.1:" + server.address().port + route, {
    headers: { authorization: "Bearer " + token },
  });
  assert.equal(statusCode, 200, route);
  return body.json();
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  assert.deepEqual(await get("/v2/credentials/mapillary/accessToken"), { status: "present" });
  const { plugins } = await get("/v2/plugins");
  const core = plugins.find(plugin => plugin.id === "panoone.ops-core");
  assert.ok(core, "Missing bundled panoone.ops-core");
  assert.equal(core.bundled, true);
  assert.equal(core.disabled, false);
  assert.deepEqual(core.problems, []);
  assert.equal(core.state, "resolved");
  assert.ok(core.contributions.some(({ point, name }) => point === "operations" && name === "only_pano"));
  console.log("packaged credentials and core operations ok");
} finally {
  await server.shutdownAreaJobs();
  await server.shutdownPlugins();
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
