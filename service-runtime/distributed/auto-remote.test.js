import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createAutoRemote } from "./auto-remote.js";
import { writeDistributedArtifact } from "./artifacts.js";

const sha = value => createHash("sha256").update(value).digest("hex");
const unchanged = path => readFile(path, "utf8");
const missing = path => assert.rejects(stat(path), { code: "ENOENT" });
const acknowledge = files => ({ receipts: files.map(({ id, sha }) => ({ id, sha })) });

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), "panoone-autoremote-test-"));
  const config = { enabled: true, host: "nas", remoteRoot: "/photos", cacheRoot: directory };
  const manager = {
    status: () => ({ bundled: true, state: "resolved" }),
    settings: () => ({ config }),
    call: async (_id, _method, { files }) => acknowledge(files),
  };
  const start = () => createAutoRemote({ directory, plugins: { manager }, interval: 3600000 });
  const fixture = { directory, config, manager, start, queue: start() };
  t.after(async () => {
    await fixture.queue.close();
    await rm(directory, { recursive: true, force: true });
  });
  return fixture;
}

test("persists failures across restart and requires a matching receipt before cleaning", async t => {
  const f = await setup(t);
  const binding = await f.queue.bind(join(f.directory, "part24", "images"));
  assert.equal(binding.root, "/photos/part24");
  const path = join(binding.cache, "image.jpg");
  const file = { relativePath: "image.jpg", byteCount: 5, sha256: sha("image") };
  await writeFile(path, "image");
  f.queue.enqueue(binding, file);
  f.manager.call = async () => { throw new Error("SSH offline"); };
  await f.queue.tick();
  assert.match(f.queue.status().error, /SSH offline/);
  assert.equal(await unchanged(path), "image");
  await f.queue.close();
  f.queue = f.start();
  assert.equal(f.queue.status().pending, 1);
  const db = new DatabaseSync(join(f.directory, "autoremote.sqlite"));
  const retry = () => db.exec("UPDATE files SET next=0");
  retry();
  f.manager.call = async (_id, _method, { files }) => ({ receipts: [{ id: files[0].id, sha: sha("wrong") }] });
  await f.queue.tick();
  assert.equal(f.queue.verified(binding, file), false);
  assert.equal(await unchanged(path), "image");
  retry();
  f.config.enabled = false;
  assert.equal(await f.queue.bind(f.directory), null);
  await f.queue.tick();
  assert.equal(await unchanged(path), "image");
  f.config.enabled = true;
  f.config.remoteRoot = "/new-destination";
  f.manager.call = async (_id, _method, { root, files }) => {
    assert.equal(root, "/photos/part24");
    return acknowledge(files);
  };
  await f.queue.tick();
  assert.equal(f.queue.verified(binding, file), true);
  await f.queue.close();
  f.queue = f.start();
  await f.queue.tick();
  await missing(path);
  assert.equal(f.queue.status().completed, 1);
  db.close();
});

test("keeps a replacement written between remote verification and cleanup", async t => {
  const { queue, directory } = await setup(t);
  const binding = await queue.bind(directory, "part25");
  const path = join(binding.cache, "photo.jpg");
  await writeFile(path, "first");
  queue.enqueue(binding, { relativePath: "photo.jpg", byteCount: 5, sha256: sha("first") });
  await queue.tick();
  await writeFile(path, "other");
  await queue.tick();
  assert.equal(await unchanged(path), "other");
  assert.equal(queue.status().completed, 1);
});

test("two worker uploads with the same relative name keep separate cache entries", async t => {
  const { directory, queue, manager } = await setup(t);
  const binding = await queue.bind(directory, "part26");
  const job = { options: { outputDir: directory, autoRemote: binding } };
  const [first, second] = await Promise.all(["first", "other"].map((value, i) =>
    writeDistributedArtifact(job, { taskId: String(i) }, "images/photo.jpg", Buffer.from(value), sha(value), 1)));
  for (const artifact of [first, second]) {
    assert.equal(relative(binding.cache, artifact.path).replaceAll("\\", "/"), artifact.cacheName);
    queue.enqueue(binding, { relativePath: artifact.name, cacheName: artifact.cacheName, sha256: artifact.sha256, byteCount: artifact.bytes });
  }
  manager.call = async (_id, _method, { files }) => {
    assert.deepEqual(await Promise.all(files.map(file => unchanged(file.path))), ["first", "other"]);
    assert.deepEqual(files.map(file => file.name), ["images/photo.jpg", "images/photo.jpg"]);
    return { receipts: [{ id: files[0].id, sha: files[0].sha }, { id: files[1].id, error: "Different file already exists" }] };
  };
  await queue.tick();
  await queue.tick();
  await missing(first.path);
  assert.equal(await unchanged(second.path), "other");
  assert.equal(queue.status().pending, 1);
  assert.match(queue.status().error, /already exists/);
});
