import http from "node:http";

export async function startFakeService({ features = ["area-region-geometry-v2", "service-network-proxy-v1", "task-network-v1"], workerStartError = null, workerRegisters = true } = {}) {
  const jobs = new Map();
  let seq = 0;
  let workersOnline = 0;
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const send = (status, body) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(body));
    };
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8");
    const body = text ? JSON.parse(text) : {};
    const url = new URL(req.url, "http://127.0.0.1");
    requests.push({ method: req.method, path: url.pathname, body });
    if (url.pathname === "/health") return send(200, { ok: true, service: "panoon" });
    if (url.pathname === "/version") return send(200, { name: "panoon-service", version: "0.5.5", buildId: "fake", areaMetadata: true, features, strategies: ["spiral"], collectionModes: ["tile", "sample"], regionGeometryTypes: ["Polygon", "MultiPolygon", "Feature", "FeatureCollection"] });
    if (url.pathname === "/v1/network/proxy") return send(200, { proxyUrl: null, source: "none", route: "direct", noProxy: "", proxyConfigured: false });
    if (url.pathname === "/v1/network/check") return send(200, { proxyUrl: body.proxyUrl || null, source: "explicit", route: body.proxyUrl ? "proxy" : "direct", noProxy: body.noProxy || "", proxyConfigured: !!body.proxyUrl, results: [{ provider: body.provider || "google", ok: true, status: 204 }] });
    if (url.pathname === "/v1/network/mapillary-metadata") return send(200, { records: body.panoids.map(id => ({ id, thumb_2048_url: `https://scontent.example/${id}.jpg` })) });
    if (url.pathname === "/v1/area/jobs" && req.method === "POST") {
      const jobId = `job-${++seq}`;
      const snapshot = {
        jobId, state: "running", stage: "probing", executionId: `exec-${seq}`, revision: 1,
        progress: { checkedLocations: 3, totalLocations: 3, uniquePanoIds: 3, errorCount: 0, elapsedMillis: 20 },
        queue: { position: 0, length: 1 },
        request: body,
      };
      jobs.set(jobId, snapshot);
      return send(202, { jobId, snapshot });
    }
    const areaMatch = url.pathname.match(/^\/v1\/area\/jobs\/([^/]+)(\/result|\/cancel)?$/);
    if (areaMatch) {
      const id = decodeURIComponent(areaMatch[1]);
      const job = jobs.get(id);
      if (!job) return send(404, { error: "area_job_not_found", message: "not found" });
      if (areaMatch[2] === "/cancel") return send(202, { ...job, state: "cancelled" });
      if (areaMatch[2] === "/result") {
        const ids = ["pano-a", "pano-b", "pano-c"];
        if (url.searchParams.get("view") === "preview") {
          return send(200, { jobId: id, state: "completed", executionId: job.executionId, revision: 2, checkedLocations: 3, successCount: 3, errorCount: 0, uniquePanoIdCount: 3, successResults: ids.map((panoId) => ({ panoId })), errorResults: [] });
        }
        return send(200, { jobId: id, state: "completed", executionId: job.executionId, revision: 2, checkedLocations: 3, uniquePanoIds: ids, successResults: ids.map((panoId) => ({ panoId })), errorResults: [] });
      }
      return send(200, job);
    }
    if (url.pathname === "/v1/distributed/jobs" && req.method === "POST") {
      const id = `dl-${++seq}`;
      const job = { jobId: id, state: "running", progress: { total: body.tasks?.length || body.panoids?.length || 0, completed: 0, failed: 0, skippedExisting: 0, percent: 0 }, options: body.options || {}, tasks: body.tasks };
      jobs.set(id, job);
      return send(201, { job });
    }
    if (url.pathname === "/v1/distributed/jobs") return send(200, { jobs: [...jobs.values()].filter((j) => String(j.jobId).startsWith("dl-")) });
    if (url.pathname === "/v1/distributed/local-worker/start" && req.method === "POST") {
      if (workerStartError) return send(400, { error: workerStartError });
      workersOnline = workerRegisters ? 1 : 0;
      return send(202, { ok: true, alreadyRunning: false, pid: 1234 });
    }
    if (url.pathname === "/v1/distributed/workers") return send(200, { summary: { online: workersOnline }, workers: workersOnline ? [{ name: "w1", state: "online", imagesPerMinute: 100, success: 1, failed: 0 }] : [] });
    const distMatch = url.pathname.match(/^\/v1\/distributed\/jobs\/([^/]+)(\/cancel|\/pause|\/resume)?$/);
    if (distMatch) {
      const job = jobs.get(decodeURIComponent(distMatch[1]));
      if (!job) return send(404, { error: "distributed_job_not_found", message: "not found" });
      if (["/pause", "/resume"].includes(distMatch[2])) {
        if (["cancelled", "completed", "completed_with_errors"].includes(job.state)) return send(409, {error:"distributed_job_terminal"});
        job.pauseRequested = distMatch[2] === "/pause";
        job.state = job.pauseRequested ? "paused" : "running";
        return send(202, { ...job, changed: true });
      }
      if (distMatch[2] === "/cancel") return send(202, { ...job, state: "cancelled" });
      return send(200, job);
    }
    return send(404, { error: "not_found", message: `no route ${url.pathname}` });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    jobs,
    requests,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}
