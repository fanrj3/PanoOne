# PanoOn Local Service

Local backend for API-free Area collection, background jobs, and distributed workers.

## Module layout

`server.js` is the process entry point: it only wires runtime options, the area
job queue drain loop, HTTP server creation, the process error guards, and the
exported test hooks.

```text
server.js          entry point, createServer(), process error guards, direct-run detection
http/              route table (router.js), /version payload (version.js), body/response IO (io.js)
area/              collector (metadata.js, streetview.js, geo.js), job lifecycle (job.js,
                   runner.js, queue.js, snapshot.js, journal.js, outputs.js, request.js)
distributed/       controller/worker registry (workers.js, tasks.js, jobs.js, compat.js),
                   artifact uploads (artifacts.js), request handler (handler.js),
                   integrated local worker launcher (worker-process.js)
util/              small version/env/path/value helpers shared by the modules above
```

The `area-*.js` files in this directory are pre-existing standalone Area modules
(tiler, checkpoint store, result merger, scheduler, QA) and keep their paths.

## Run locally

```bash
npm ci
npm test
npm start
```

`npm test` runs `node --test` and terminates on its own; do not add
`--test-force-exit` on Windows, where forcing the exit races libuv handle
teardown (`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`). If the
suite ever appears to hang, look for a test whose area job never reaches a
terminal state rather than for a leaked socket.

## Deploy with Docker

Run from the repository root. The image also needs the Node SDK toolkits, passed
as the named build context `sdk` (BuildKit); `docker compose -f
service-runtime/docker-compose.yml build` sets it for you.

```bash
docker build --build-context sdk=./sdk -t panoon-service ./service-runtime
docker run -p 8787:8787 panoon-service
```

Health endpoint:

```http
GET /health
```

## 服务访问与配对码

远程调用 `/v1/area/` 和 `/v1/network/proxy` 需要在 `X-PanoOn-Pairing-Code` 请求头中提供控制服务配对码。本机回环地址允许省略配对码。桌面项目使用保存的主控配对信息；CLI 和元信息进程可通过 `PANOON_SERVICE_URL` 与 `PANOON_SERVICE_PAIRING_CODE` 指定目标和凭据。携带凭据的请求关闭自动重定向。

控制服务可以通过 `PANOON_WORKER_PAIRING_CODE` 指定配对码。没有指定时，服务生成随机配对码，并保存到任务状态文件所在目录的 `controller-credentials.json`，后续启动继续使用该文件。

携带 `Origin` 的请求仅接受允许列表中的来源。默认允许 `localhost` 和 `127.0.0.1` 的 `1420`、`4173` 端口；其他页面通过 `PANOON_ALLOWED_ORIGINS` 配置，以逗号分隔完整 HTTP 或 HTTPS origin，例如 `https://panoon.example.com`。未允许的来源返回 HTTP 403。

## Area metadata tuning

Area PanoID collection is controlled by server-side environment variables:

```text
AREA_METADATA_SEARCH_MODE=geophoto
AREA_METADATA_CONCURRENCY=512
AREA_METADATA_FETCH_TIMEOUT_MS=6000
```

`geophoto` matches the fast Street View search path used by the earlier Python tool. `rpc` and `race` remain available for comparison or fallback, but `race` can be slower when one endpoint waits until timeout. No Google API key is required for the default hybrid workflow. The fetch timeout applies per probe; if you proxy Google traffic (Clash/VPN), keep it at 6s or higher to avoid spurious timeouts. The service targets Node.js 24+, and the Compose deployment enables Node's built-in `HTTP_PROXY`/`HTTPS_PROXY` support with `NODE_USE_ENV_PROXY=1`.

## 分组文件传输

发起端向 `POST /v1/distributed/inputs` 传送包含 `panoids`、`payload` 或 `tasks` 的 JSON 文件，取得 `inputFileId`。创建任务时向 `POST /v1/distributed/jobs` 传送文件编号及 `options`，其中 `nodeCount` 表示参与下载的电脑数量。

Worker 通过 `POST /v1/distributed/workers/{nodeId}/groups/lease` 取得分组文件地址，下载 `input.json` 后按本机并发设置处理影像。每张影像开始前向 `tasks/{taskId}/start` 提交 `leaseId`，回传图片和结果时携带相同编号。空闲节点可以领取其他节点尚未开始的部分；过期领取编号返回 HTTP 409。主控确认 JPEG 文件保存成功后接受完成结果，相同完成结果重复提交时返回 `duplicate: true`。

## 采集恢复与代理

GSV 在成功完成搜索点后保存 `probe`，暂时失败保存 `probe-failed`。恢复时继续未完成搜索点，包含正常返回零条影像的有效搜索点会重置恢复状态。等待间隔为 30 秒、1 分钟、2 分钟、4 分钟和 5 分钟；连续五次恢复失败或连续 15 分钟没有有效进展时停止。服务返回的限流等待时间会纳入等待计算。`snapshot.recovery` 保存失败次数、最近进展时间和下次重试时间。

批次通过 `options.proxyUrl` 保存已解析的 HTTP 或 HTTPS 代理地址，`null` 表示直连。每次采集使用该批次的连接配置。Node.js 使用 Undici 的 [ProxyAgent](https://undici.nodejs.org/api/ProxyAgent) 为批次建立连接。
