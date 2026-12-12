# PanoOn MCP + agent skills

Use an MCP-capable agent to create native PanoOne projects, collect and process
street-view metadata, download imagery, and inspect jobs and workers. The stdio
entry point is `mcp/panoon-mcp.mjs` (Node >=20.11). This reference describes the
current source; it does not announce a new published installer or npm version.

## Desktop integration (no extra downloads)

The desktop build bundles the MCP server, production dependencies, Node.js,
local service, download worker and native metadata engine. Open **Agent** in
PanoOne and copy the configuration generated for your client. For example:

```json
{
  "mcpServers": {
    "panoone": {
      "command": "C:\\path\\to\\PanoOne\\panoon.exe",
      "args": ["mcp"],
      "env": { "PANOON_SERVICE_URL": "http://127.0.0.1:8787" }
    }
  }
}
```

`panoon.exe mcp` starts or reuses the bundled service. A download starts the
bundled local worker when no worker is online. Project tools use the same native
`project.pano`/`session.json` format and metadata engine as the desktop app.
There is no system Node.js or Python installation step.

`panoon.exe mcp --check` checks installed resources and the MCP protocol. It
does **not** check Google/Mapillary connectivity. Call `panoon_network_status`
with `check: true` for an outgoing network check. A ready installation also does
not establish that an external AI client has enabled the server; check tools
and connection errors in that client.

For developers, `npm run prepare:mcp-dist` builds `mcp/dist/` with production
dependencies only. Tauri installs it as `mcp/`; `integration.json` derives its
version from `package.json` and tool names from the live registry.

## Standalone Node.js entry

```sh
node mcp/panoon-mcp.mjs
```

The standalone entry needs a running PanoOn local service at
`http://127.0.0.1:8787` for collection, network checks and downloads. Native
project operations additionally require `PANOON_METADATA_RUNTIME_BIN` to point
to the complete bundled metadata executable. The installed desktop launcher
sets this path; copying only the MCP JavaScript directory is insufficient for
project operations. Existing published standalone packages may expose an older
tool set; inspect `tools/list` rather than assuming they include this source.

| Variable | Meaning |
| --- | --- |
| `PANOON_SERVICE_URL` | Local service base URL; defaults to `http://127.0.0.1:8787`. |
| `PANOON_METADATA_RUNTIME_BIN` | Absolute path to the native metadata executable; supplied by the desktop launcher. |
| `PANOON_PROXY` | Explicit default HTTP(S) proxy for outgoing image/metadata requests. |
| `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` | Inherited proxy defaults, also accepting lowercase forms. Supported URLs are HTTP(S), without credentials, paths or query strings. |
| `NO_PROXY` / `no_proxy` | Comma-separated hosts that bypass the proxy. |
| `MAPILLARY_ACCESS_TOKEN` | Required when Mapillary metadata must be fetched from Graph. A native input file with complete URLs for the requested image size can be downloaded without an additional token. |
| `PANOON_ALLOWED_OUTPUT_ROOTS` | Optional allowed path roots for inputs/projects/outputs. Prefer a JSON string array, for example `["D:\\研究 项目","D:\\街景 数据"]`; semicolon/comma lists also preserve spaces inside paths. |
| `PANOON_CONTROLLER_ALLOWLIST` | Allowed remote controller origins. A remote controller also needs its pairing configuration. |

## Proxy and connectivity

`panoon_area_scan` and `panoon_download` accept `proxyUrl` and `noProxy`.
Omitting `proxyUrl` inherits configured defaults; `null` or an empty string
explicitly selects direct access. MCP environment defaults take precedence over
the local service default. The desktop launcher can supply the Windows system
proxy when there is no explicit proxy environment setting. Use the network
tool's reported `source` and `route` to verify which configuration was selected.
Clash global mode alone does not prove this process is using the proxy.

```js
panoon_network_status({ check: true, provider: "google" })
// Compare only when needed; this explicitly tests direct access:
panoon_network_status({ check: true, provider: "google", proxyUrl: null })
```

Without `check: true`, the tool only reads configuration. With it, the local
service probes fixed Google/Mapillary endpoints through the selected policy;
no collection or download is created. `provider` accepts `google`, `mapillary`
or `all`. A matching `noProxy`/`NO_PROXY` entry may bypass a configured proxy.

Loopback control requests always go directly to the service. Remote workers
do not inherit a local proxy: configure their own route, or explicitly provide
a proxy they can reach. A proxy at `127.0.0.1` on this computer is not reachable
as the same address from a remote worker. Controllers that do not advertise
`task-network-v1` reject explicit per-task proxy settings rather than silently
ignoring them.

## Tools

| Tool | Purpose |
| --- | --- |
| `panoon_status` | Service health, version and collection strategies. |
| `panoon_network_status` | Proxy configuration; optional outgoing provider checks. |
| `panoone_sources` | List source plugins and their capabilities through the local Kernel service. |
| `panoone_source_describe` | Read the selected source's fields, settings schemas, assets and terms. |
| `panoone_discover` | Collect records in a GeoJSON region and import them into a project. Put source settings in `options`. |
| `panoone_import` | Look up to 500 source IDs and import the records into a project batch. Returns missing IDs with reasons. |
| `panoone_acquire` | Queue assets from a saved project revision for download. Returns a task ID. |
| `panoone_tasks` | List project downloads or read progress and the final manifest for a `taskId`. |
| `panoon_project_create` | Create a native project with `parentDir` and `name`; refuses an existing directory. |
| `panoon_project_list` | List projects one level beneath `parentDir`, with `limit`/`cursor` pagination. |
| `panoon_project_open` | Inspect a project directory, `project.pano` or `session.json`, with batch/revision selection and paged rows. |
| `panoon_project_import` | Import explicit JSON/JSONL/GeoJSON/CSV metadata files as a new batch. |
| `panoon_project_operations` | Obtain the provider's built-in metadata operations and parameter definitions. |
| `panoon_project_process` | Run built-in steps and save a new native revision. |
| `panoon_project_prepare_download` | Save a download record/config/input file; returns `download.inputPath` and `download.outputDir`, without submitting a job. |
| `panoon_area_scan` | Start a Google polygon/GeoJSON collection job. |
| `panoon_mapillary_scan` | Collect Mapillary metadata for a polygon/GeoJSON with tile discovery, checkpoint resume, a token parameter, and an ID preview. |
| `panoon_scan_status` | Read a Mapillary scan job's state, progress and result. `panoon_job_status` and `panoon_area_status` also fall back to scan jobs, and `panoon_wait` accepts `kind: "scan"`. |
| `panoon_stop_worker` | Stop the bundled local Worker so `panoon_start_worker` can restart it with new workers/nodeName/proxy options. `panoon_jobs` also lists metadata/scan jobs. |
| `panoon_area_status` | Read collection progress. |
| `panoon_area_result` | Inspect counts, page IDs with `view: "ids"`, or export full metadata with `savePath`. |
| `panoon_area_cancel` | Cancel a collection job. |
| `panoon_download` | Submit images from exactly one of `panoids`, `sourceJobId` or `inputPath`; Mapillary accepts `accessToken` and `skipExisting` (cancel then re-run to fill only missing images). `namingTemplate` supports `{provider}`, `{source_id}`, `{panoid}`, `{lat}`, `{lon}`, `{year}`, `{month}`, `{heading}` and `{zoom}`; a template containing `/` is relative to `outputDir` and does not get the automatic `images/mapillary/<size>...` prefix. |
| `panoon_job_status` | Read download progress. |
| `panoon_jobs` | List recent download jobs. |
| `panoon_workers` | Inspect workers and throughput. |
| `panoon_start_worker` | Explicitly start the bundled local Worker and continue already queued jobs; never creates a new job. |
| `panoon_cancel_job` | Cancel a download job. |
| `panoon_wait` | Wait for a collection/download job, up to 30 seconds per call. |
| `metadata_catalog` | List metadata operations, parameters and defaults. |
| `metadata_inspect` | Read project fields, statistics and paged records. |
| `metadata_validate` | Validate steps or a flow against the selected input. |
| `metadata_preview` | Preview processed rows and group statistics. |
| `metadata_process` | Run steps asynchronously and save a new revision. |
| `metadata_import` | Import existing metadata files as a new batch. |
| `metadata_export` | Export a result and its group relations. |
| `metadata_flow_import` | 导入并验证 `.panoon-flow.json` 文件与依赖。 |
| `metadata_flow_export` | 导出完整处理方案和便携资源。 |
| `metadata_desktop_contexts` | 列出已连接的桌面项目窗口。 |
| `metadata_desktop_flow_get` | 读取指定窗口的当前方案、版本和编辑状态。 |
| `metadata_desktop_flow_apply` | 验证方案并填写指定桌面编辑器。 |
| `metadata_desktop_request_status` | 查询桌面写入结果及实际显示的方案。 |
| `metadata_extension_install` | Install a trusted local extension package. |
| `metadata_extension_list` | List installed extensions in a directory. |
| `metadata_extension_validate` | Validate an extension manifest and files. |
| `metadata_job_status` | Read metadata job progress and result. |
| `metadata_cancel` | Cancel a metadata job and wait for its process. |

### Plugin tools

The tools of installed PanoOne plugins are listed after these, named
`<namespace>__<tool>`: a plugin's `fake.echo` is `fake__echo`. The server reads
them from the service's Kernel API (`GET /v2/tools`) with the MCP token the
service writes for its port (`<kernel dir>/tokens/<port>/mcp.token`; the
kernel directory is `PANOONE_KERNEL_DIR` or the per-user default), and calls
them through `POST /v2/tools/{name}/call`, which starts the plugin when it is
not running. Installing, disabling or enabling a plugin, or a plugin adding
tools when it starts, sends `notifications/tools/list_changed`. Each plugin
tool's description names its plugin, and `_meta` carries `panoone/pluginId`
and `panoone/tool`.

Without the token file (the service is not running, or is older) the server
lists no plugin tools and keeps trying. A tool whose name would take a
`panoon_`, `panoone_` or `metadata_` prefix, clash with another, or is not a
valid MCP name is left out with a warning on stderr.

Project tools act on local disk and do not activate or switch the desktop
window. `project_open` may synchronize already-written results from interrupted
tasks. They do not accept custom executable modules or arbitrary engine actions.
Keep paths absolute; spaces and Chinese characters are supported. A configured
path allowlist also applies to import files and built-in file parameters.


## Metadata processing and extension development

The local service accepts request bodies up to 64 MiB (`PANOON_MAX_BODY_BYTES`), so a 10,000-image Mapillary batch with inline metadata is accepted. `panoon_download` estimates the target size (768 KiB per image), checks free space, and returns `estimatedBytes`/`freeBytes`; pass `allowInsufficientSpace: true` only when you have verified the target.

The local service exposes `GET /v1/capabilities` with the available endpoint families, including the `mapillary-scan` metadata route, so clients can discover routes without guessing.


`metadata_catalog` returns operations and parameters; `metadata_inspect` reads
project fields; `metadata_validate` checks steps; `metadata_preview` previews
results; `metadata_process` returns a jobId that `metadata_job_status` tracks and
`metadata_cancel` cancels. `metadata_import` imports existing metadata and
`metadata_export` exports a selected result. The `metadata_extension_*` tools
manage trusted local extension packages. Loading Python modules or extensions
executes their code.

The metadata API accepts loopback connections only and validates the controller
pairing code on every request. MCP reads the code from the environment or the
local credentials file. In development set `PANOON_MAPILLARY_PYTHON` in the
controller environment; installed builds run `fetch.py` on the bundled CPython (`python-runtime/`) or
`PANOON_MAPILLARY_RUNTIME`.

MCP resources provide the full development material:

- `panoon://metadata/development`: extension development guide.
- `panoon://metadata/extension-schema`: extension manifest JSON Schema.
- `panoon://metadata/skill`: agent development steps.

HTTP endpoints are `POST /v1/metadata/{catalog,inspect,validate,preview,process,import,export}`
with the same fields as the MCP tools (without `serverUrl`); extension endpoints
are `extension-install`, `extension-list` and `extension-validate`. Requests use
the `x-panoon-pairing-code` header. `process` returns 202 with a job snapshot
and supports `GET /v1/metadata/jobs/{jobId}` and `POST .../cancel`. Jobs are kept
in the service process (32 retained, 8 concurrent); results are capped at 4 MiB
and a job runs for at most 30 minutes. Restarting the service drops unfinished
jobs.

```json
{
  "workspaceDir": "D:\\StreetView\\Melbourne",
  "revision": "raw",
  "steps": [{"name": "filter_capture_type", "capture_type": "current"}]
}
```

The request can be passed to `metadata_validate`, `metadata_preview` or
`metadata_process`.

## Project workflow

桌面方案写入使用 `metadata_desktop_contexts` 选择窗口，通过 `metadata_desktop_flow_get` 读取 `workspaceDir`、`revision` 和 `draftRevision`，然后调用 `metadata_desktop_flow_apply`，提供这些值、两个窗口标识、唯一 `requestId` 和 `flow` 或 `flowPath`。替换未保存编辑时明确设置 `replaceExisting=true`。使用 `metadata_desktop_request_status` 等待完成并检查 `result`。正式数据处理通过 `metadata_process` 或桌面执行按钮启动。Python 模块加载会执行代码，流程文件和模块应来自受信任的来源。

Use the scope and locations the user has authorized; ask for missing essential
information before creating a project or starting collection/downloads.

1. Call `panoon_status`, then `panoon_network_status({check:true,provider:"google"})`.
2. Call `panoon_project_create({parentDir:"D:\\研究 项目",name:"纽约中心区"})`,
   or list/open the user's existing project.
3. Collect with `panoon_area_scan`, wait with `panoon_wait({jobId,kind:"area"})`,
   then export full metadata using `panoon_area_result({jobId,savePath})`.
   Choose an explicit export file outside the project; existing metadata files
   can skip collection.
4. Call `panoon_project_import({workspaceDir,provider:"google",inputPaths:[savePath]})`.
5. Get `panoon_project_operations({provider:"google"})`, then use its actual
   operation names/fields in `panoon_project_process({workspaceDir,steps})`.
   For example, `[{name:"random_sample",mode:"count",count:1000,seed:42}]`
   selects up to 1,000 rows when that built-in is available. Inspect the result
   count and revision before continuing.
6. Call `panoon_project_prepare_download({workspaceDir,imageSize:"2048x1024",zoom:3,jpegQuality:95})`.
   Use the selected `revision`/`batchId` when needed; this step does not download.
7. Pass the returned `download.inputPath`, `download.outputDir` and
   `download.provider` to `panoon_download`, together with the same image
   settings. Track the returned job using `panoon_wait({jobId,kind:"download"})`.

For a direct collection-to-download workflow, use `sourceJobId` and an explicit
`outputDir` without creating a project. `panoids`, `sourceJobId` and `inputPath`
are mutually exclusive. Google input files contain one PanoID per line;
Mapillary input files contain the native metadata JSON array. Mapillary accepts
`imageSize` of `"256"`, `"1024"`, `"2048"` or `"original"`, and requires a
Mapillary-capable worker. Google uses `"widthxheight"` (e.g. `"2048x1024"`)
and `zoom` 1–5. Mapillary sizing does not use Google tile zoom.

Scans and downloads contact external services and consume resources. On route
failure, retain the error and check the effective network policy before
retrying. Do not repeatedly submit the same job or expand its scope while
diagnosing connectivity.

## Pause and resume a download

`panoon_pause_job({jobId,serverUrl})` stops assigning new images for that job.
In-flight images finish and commit their results; the task moves through
`pausing` to `paused`. Downloaded files, progress and the original job ID stay
intact. `panoon_wait` returns immediately with `paused: true` for these states.

Use `panoon_resume_job({jobId,serverUrl})` to continue the same task. Keep the
original `serverUrl` when it was explicit. Do not cancel and recreate the task
to pause it. Resume does not start a Worker; if none is online, explicitly call
`panoon_start_worker` for the existing local controller. Completed or cancelled
tasks cannot be resumed with this command.

## Client setup and skill

Use **Agent → Copy configuration** or the verified client formats in the
[client setup guide](../docs/guides/ai-integration.md). Claude/Cursor use
`mcpServers`; Codex uses `[mcp_servers.panoone]`; OpenCode uses
`mcp.servers.panoone`. DSH uses a profile insertion block for
`@deepseek-ai/dsh-mcp-client`, not a presumed `deepseek mcp add` command:

```yaml
- insert:
    - id: panoone-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: panoone
        transport: stdio
        command: 'D:\应用 程序\PanoOne\panoon.exe'
        args: ['mcp']
        env:
          PANOON_SERVICE_URL: 'http://127.0.0.1:8787'
```

Merge into existing client settings and reload/enable the server there. Use
the generated path for this installation and preserve escaping. The optional
agent workflow skill is in `mcp/skills/panoon/SKILL.md`; install it using the
receiving client's documented skill mechanism. It supplements MCP tools and
does not install or start a model.
