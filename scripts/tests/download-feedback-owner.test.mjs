import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: [path.resolve("src/lib/downloadFeedbackOwner.ts")],
  bundle: true, write: false, platform: "node", format: "esm",
});
const { downloadFeedbackOwner } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

test("switching projects hides the prior project's completed run and actions", () => {
  assert.equal(downloadFeedbackOwner("project-a-run", null, null), null);
  assert.equal(downloadFeedbackOwner("project-a-run", "project-b-run", null), null);
});

test("starting a new run hides the prior snapshot until the matching snapshot arrives", () => {
  assert.equal(downloadFeedbackOwner("prior-run", "new-run", "older-external-run"), null);
  assert.equal(downloadFeedbackOwner("new-run", "new-run", "older-external-run"), "project");
});

test("an external run stays visible with its own identity while a project is open", () => {
  assert.equal(downloadFeedbackOwner("external-run", "project-run", "external-run"), "external");
  assert.equal(downloadFeedbackOwner("external-run", null, "external-run"), "external");
});

test("a followed remote project never admits a local project snapshot", () => {
  assert.equal(downloadFeedbackOwner("local-run", null, "external-run"), null);
});

test("unscoped standalone embedding retains its existing snapshot display", () => {
  assert.equal(downloadFeedbackOwner("standalone-run"), "unscoped");
});
