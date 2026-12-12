import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const repoRoot = process.cwd();
const schedulerPath = path.join(repoRoot, "src", "lib", "visiblePolling.ts");
const schedulerSource = fs.readFileSync(schedulerPath, "utf8");
const schedulerJavaScript = ts.transpileModule(schedulerSource, {
  compilerOptions: {
    module: ts.ModuleKind.ES2022,
    target: ts.ScriptTarget.ES2020,
  },
  fileName: schedulerPath,
}).outputText;
const schedulerModuleUrl = `data:text/javascript;base64,${Buffer.from(schedulerJavaScript).toString("base64")}`;
const { startVisiblePolling } = await import(schedulerModuleUrl);

class FakeClock {
  currentTime = 0;
  nextTimerId = 1;
  timers = new Map();

  setTimeout = (callback, delayMs) => {
    const timerId = this.nextTimerId;
    this.nextTimerId += 1;
    this.timers.set(timerId, { callback, dueAt: this.currentTime + delayMs });
    return timerId;
  };

  clearTimeout = (timerId) => {
    this.timers.delete(timerId);
  };

  advanceBy(delayMs) {
    const targetTime = this.currentTime + delayMs;
    while (true) {
      const nextTimer = [...this.timers.entries()]
        .filter(([, timer]) => timer.dueAt <= targetTime)
        .sort((left, right) => left[1].dueAt - right[1].dueAt || left[0] - right[0])[0];
      if (!nextTimer) break;
      const [timerId, timer] = nextTimer;
      this.timers.delete(timerId);
      this.currentTime = timer.dueAt;
      timer.callback();
    }
    this.currentTime = targetTime;
  }
}

class FakeVisibility {
  visibilityState;
  listeners = new Set();

  constructor(initialState = "visible") {
    this.visibilityState = initialState;
  }

  addEventListener = (type, listener) => {
    assert.equal(type, "visibilitychange");
    this.listeners.add(listener);
  };

  removeEventListener = (type, listener) => {
    assert.equal(type, "visibilitychange");
    this.listeners.delete(listener);
  };

  setVisibility(nextState) {
    this.visibilityState = nextState;
    for (const listener of [...this.listeners]) listener();
  }
}

function deferred() {
  let resolve;
  const promise = new Promise((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
}

function createEnvironment(initialState = "visible") {
  return {
    clock: new FakeClock(),
    visibility: new FakeVisibility(initialState),
  };
}

test("runs immediately and schedules the next task after settlement", async () => {
  const environment = createEnvironment();
  let calls = 0;
  const stop = startVisiblePolling({
    ...environment,
    intervalMs: 1000,
    task: async () => {
      calls += 1;
    },
  });

  assert.equal(calls, 1);
  assert.equal(environment.clock.timers.size, 0);
  await flushPromises();
  assert.equal(environment.clock.timers.size, 1);
  environment.clock.advanceBy(999);
  assert.equal(calls, 1);
  environment.clock.advanceBy(1);
  assert.equal(calls, 2);
  stop();
});

test("never overlaps tasks when a request exceeds the interval", async () => {
  const environment = createEnvironment();
  const firstRun = deferred();
  let calls = 0;
  const stop = startVisiblePolling({
    ...environment,
    intervalMs: 1000,
    task: () => {
      calls += 1;
      return calls === 1 ? firstRun.promise : false;
    },
  });

  assert.equal(calls, 1);
  environment.clock.advanceBy(10_000);
  assert.equal(calls, 1);
  assert.equal(environment.clock.timers.size, 0);
  firstRun.resolve();
  await flushPromises();
  assert.equal(environment.clock.timers.size, 1);
  environment.clock.advanceBy(1000);
  assert.equal(calls, 2);
  await flushPromises();
  assert.equal(environment.clock.timers.size, 0);
  stop();
});

test("pauses while hidden and refreshes immediately when visible", async () => {
  const environment = createEnvironment("hidden");
  let calls = 0;
  const stop = startVisiblePolling({
    ...environment,
    intervalMs: 1000,
    task: async () => {
      calls += 1;
    },
  });

  assert.equal(calls, 0);
  environment.clock.advanceBy(5000);
  assert.equal(calls, 0);
  environment.visibility.setVisibility("visible");
  assert.equal(calls, 1);
  await flushPromises();
  assert.equal(environment.clock.timers.size, 1);
  environment.visibility.setVisibility("hidden");
  assert.equal(environment.clock.timers.size, 0);
  environment.clock.advanceBy(5000);
  assert.equal(calls, 1);
  environment.visibility.setVisibility("visible");
  assert.equal(calls, 2);
  stop();
});

test("waits for an in-flight task before a visibility refresh", async () => {
  const environment = createEnvironment();
  const firstRun = deferred();
  let calls = 0;
  const stop = startVisiblePolling({
    ...environment,
    intervalMs: 1000,
    task: () => {
      calls += 1;
      return calls === 1 ? firstRun.promise : false;
    },
  });

  environment.visibility.setVisibility("hidden");
  environment.visibility.setVisibility("visible");
  assert.equal(calls, 1);
  firstRun.resolve();
  await flushPromises();
  assert.equal(calls, 2);
  stop();
});

test("terminal results and cleanup remove all scheduled work", async () => {
  const terminalEnvironment = createEnvironment();
  startVisiblePolling({
    ...terminalEnvironment,
    intervalMs: 1000,
    task: async () => false,
  });
  await flushPromises();
  assert.equal(terminalEnvironment.clock.timers.size, 0);
  assert.equal(terminalEnvironment.visibility.listeners.size, 0);

  const cleanupEnvironment = createEnvironment();
  const activeRun = deferred();
  let calls = 0;
  const stop = startVisiblePolling({
    ...cleanupEnvironment,
    intervalMs: 1000,
    task: () => {
      calls += 1;
      return activeRun.promise;
    },
  });
  stop();
  activeRun.resolve();
  await flushPromises();
  cleanupEnvironment.clock.advanceBy(5000);
  cleanupEnvironment.visibility.setVisibility("hidden");
  cleanupEnvironment.visibility.setVisibility("visible");
  assert.equal(calls, 1);
  assert.equal(cleanupEnvironment.clock.timers.size, 0);
  assert.equal(cleanupEnvironment.visibility.listeners.size, 0);
});

test("reports task errors and continues polling", async () => {
  const environment = createEnvironment();
  const errors = [];
  let calls = 0;
  const stop = startVisiblePolling({
    ...environment,
    intervalMs: 2000,
    task: async () => {
      calls += 1;
      if (calls === 1) throw new Error("offline");
      return false;
    },
    onError: (error) => errors.push(error),
  });

  await flushPromises();
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /offline/);
  assert.equal(environment.clock.timers.size, 1);
  environment.clock.advanceBy(2000);
  assert.equal(calls, 2);
  await flushPromises();
  assert.equal(environment.clock.timers.size, 0);
  stop();
});

test("rejects invalid intervals", () => {
  const environment = createEnvironment();
  for (const intervalMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => startVisiblePolling({ ...environment, intervalMs, task: async () => undefined }),
      /positive finite number/,
    );
  }
});

test("Preview owners, Download, Workers, and the Session workspace use the shared scheduler for all asynchronous IPC monitors", () => {
  const appSource = fs.readFileSync(path.join(repoRoot, "src", "App.tsx"), "utf8");
  const previewSource = fs.readFileSync(path.join(repoRoot, "src", "lib", "previewLoading.ts"), "utf8");
  const downloadControllerSource = fs.readFileSync(path.join(repoRoot, "src", "controllers", "downloadController.ts"), "utf8");
  const workersSource = fs.readFileSync(path.join(repoRoot, "src", "views", "WorkersView.tsx"), "utf8");
  const workersControllerSource = fs.readFileSync(path.join(repoRoot, "src", "controllers", "workersController.ts"), "utf8");
  const sessionSource = fs.readFileSync(path.join(repoRoot, "src", "views", "SessionWorkspace.tsx"), "utf8");
  const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));

  assert.match(previewSource, /import \{ startVisiblePolling \} from "\.\/visiblePolling";/);
  assert.match(downloadControllerSource, /import \{ startVisiblePolling \} from "\.\.\/lib\/visiblePolling";/);
  assert.match(workersSource, /import \{ startVisiblePolling \} from "\.\.\/lib\/visiblePolling";/);
  assert.match(sessionSource, /import \{ startVisiblePolling \} from "\.\.\/lib\/visiblePolling";/);
  assert.equal((appSource.match(/startVisiblePolling\(/g) ?? []).length, 0);
  // The throttled data URL reader and the sticky panorama preview each own one poller.
  assert.equal((previewSource.match(/startVisiblePolling\(/g) ?? []).length, 2);
  assert.equal((downloadControllerSource.match(/startVisiblePolling\(/g) ?? []).length, 1);
  assert.equal((workersSource.match(/startVisiblePolling\(/g) ?? []).length, 1);
  assert.equal((sessionSource.match(/startVisiblePolling\(/g) ?? []).length, 1);
  assert.equal((appSource.match(/setInterval\(/g) ?? []).length, 0);
  assert.equal((previewSource.match(/setInterval\(/g) ?? []).length, 0);
  assert.equal((downloadControllerSource.match(/setInterval\(/g) ?? []).length, 0);
  assert.equal((workersSource.match(/setInterval\(/g) ?? []).length, 0);
  assert.equal((sessionSource.match(/setInterval\(/g) ?? []).length, 0);
  assert.doesNotMatch(sessionSource, /areaStartedAt|areaElapsedSeconds|setAreaStartedAt|setAreaElapsedSeconds/);
  assert.match(workersControllerSource, /WORKERS_POLL_INTERVAL_MS = 2_000/);
  assert.match(workersSource, /intervalMs: WORKERS_POLL_INTERVAL_MS,[\s\S]*?requestDistributedWorkers/);
  assert.match(downloadControllerSource, /intervalMs: DOWNLOAD_POLL_INTERVAL_MS,[\s\S]*?get_job_snapshot/);
  assert.match(previewSource, /function readPreviewDataUrl[\s\S]*?read_preview_image/);
  assert.match(previewSource, /intervalMs: 5_000,[\s\S]*?readPreviewDataUrl\(nextPath\)/);
  assert.match(previewSource, /const nextPath = pathRef\.current;[\s\S]*?nextPath !== lastRequestedPath/);
  assert.match(sessionSource, /get_node_runtime_status[\s\S]*?intervalMs: WORKERS_POLL_INTERVAL_MS/);
  assert.equal(packageJson.scripts?.["test:visible-polling"], "node --test scripts/tests/visible-polling.test.mjs");
  assert.match(packageJson.scripts?.test ?? "", /npm run test:visible-polling/);
});
