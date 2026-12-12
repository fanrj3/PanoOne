---
name: panoon
description: Create native PanoOne projects, collect and process street-view metadata, download Google Street View or Mapillary imagery, inspect proxy connectivity, and monitor PanoOn jobs/workers. Requires the PanoOn MCP server (tools named panoon_*).
---

# PanoOne projects and street-view data

Use the PanoOn MCP tools for native projects, metadata processing, collection
and imagery downloads. Follow the user's authorized region, count, settings
and output paths. Ask only for missing essential details; do not repeat a
confirmation the user has already supplied.

## Readiness and network

- The installed `panoon.exe mcp` launcher includes the service, worker and native
  metadata engine; desktop users do not install Node.js or Python separately.
  Standalone MCP requires a running local service and, for project operations,
  an absolute `PANOON_METADATA_RUNTIME_BIN` pointing to the bundled engine.
- Start with `panoon_status`. For connectivity problems, call
  `panoon_network_status({check:true,provider:"google"})` (or `mapillary`/`all`).
  It probes fixed provider endpoints without starting collection or downloads.
  With `check` omitted/false it only reads configuration.
- `panoon.exe mcp --check` verifies installation/protocol resources. It does
  not verify outgoing provider connectivity or an external client's activation.
- `proxyUrl` omitted inherits MCP proxy environment/default service settings;
  `null` or `""` explicitly uses direct access. Inspect reported `source` and
  `route`. Clash global mode alone does not mean a process uses its proxy.
  `PANOON_PROXY` takes priority over standard HTTP proxy variables. Windows
  system proxy can be passed by the desktop launcher. `noProxy`/`NO_PROXY`
  contains comma-separated hosts that bypass the proxy.
- Loopback service/control requests remain direct. Remote workers do not
  inherit this computer's proxy. A remote worker cannot reach this computer's
  proxy at its own `127.0.0.1`; configure a route accessible from that worker.
- Mapillary Graph enrichment needs `MAPILLARY_ACCESS_TOKEN` in MCP's
  environment. A prepared input with complete image URLs for the selected size
  can download without another token. A Mapillary-capable worker is required.

## Tools

| Tool | Purpose |
| --- | --- |
| `panoon_status` | Service health, version and collection strategies. |
| `panoon_network_status` | Effective proxy configuration and optional provider checks. |
| `panoon_project_create` | Create a native project; existing directories are preserved. |
| `panoon_project_list` | List projects one level under `parentDir`, with `limit`/`cursor`. |
| `panoon_project_open` | Inspect a project and its batch/revision; page through rows. |
| `panoon_project_import` | Import explicit metadata files as a project batch. |
| `panoon_project_operations` | List actual provider-specific built-ins and parameter fields. |
| `panoon_project_process` | Run built-in steps and save a new revision. |
| `panoon_project_prepare_download` | Generate a download record/config/input file; does not submit a job. |
| `panoon_area_scan` | Start a polygon/GeoJSON scan; returns a `jobId`. |
| `panoon_area_status` | Inspect collection progress. |
| `panoon_area_result` | Counts, paged IDs (`view:"ids"`), or full JSON (`savePath`). |
| `panoon_area_cancel` | Cancel collection. |
| `panoon_download` | Submit exactly one of `panoids`, `sourceJobId` or `inputPath`. |
| `panoon_job_status` | Inspect download progress. |
| `panoon_jobs` | Recent download jobs. |
| `panoon_workers` | Worker nodes and throughput. |
| `panoon_cancel_job` | Cancel a download. |
| `panoon_wait` | Wait up to 30 seconds for `kind:"area"` or `kind:"download"`. |

## Native project workflow

1. Inspect service/network state before collection or downloads. For existing
   work use `panoon_project_list({parentDir})` and
   `panoon_project_open({workspaceDir})`.
2. Create a new project with `panoon_project_create({parentDir,name})` when
   requested. Keep the returned `workspaceDir`; paths must be absolute and may
   contain spaces/Chinese characters. Do not handwrite `session.json`.
3. If metadata is missing, start `panoon_area_scan({polygon:[...]})`, wait with
   `panoon_wait({jobId,kind:"area"})`, and report counts. Export complete
   metadata with `panoon_area_result({jobId,savePath})` to an explicit file
   outside the project. Existing files can skip this collection step.
4. `panoon_project_import({workspaceDir,provider:"google",inputPaths:[savePath]})`
   imports JSON/JSONL/GeoJSON/CSV files into a new batch. Choose the matching
   provider; do not pass a directory or raw ID text as metadata.
5. Query `panoon_project_operations({provider})`. Use the returned operation
   names and declared fields in `panoon_project_process({workspaceDir,steps})`.
   For example, the Google `random_sample` built-in takes
   `{name:"random_sample",mode:"count",count:1000,seed:42}`. Retain the new
   revision and inspect its resulting count. Never load custom code modules.
6. `panoon_project_prepare_download({workspaceDir,revision,imageSize:"2048x1024",zoom:3,jpegQuality:95})`
   creates the project's download inputs/config; it does not download images.
   Omit `revision` only when the active selection is the intended one.
7. Call `panoon_download` using the returned `download.inputPath`,
   `download.outputDir`, `download.provider`, and the same selected image
   settings. Track its returned job using `panoon_wait({jobId,kind:"download"})`.

Project functions use the desktop's native files but do not activate or switch
the GUI. `project_open` may synchronize results already written by interrupted
tasks. A configured `PANOON_ALLOWED_OUTPUT_ROOTS` applies to project paths,
import files and built-in file parameters; JSON string arrays preserve spaces.
Use the tool's reported `totals`, `truncatedHistory` and pagination rather than
assuming a single response contains every row or historical record.

## Direct download workflow

When project management is unnecessary, collect and inspect an area, then call
`panoon_download({sourceJobId,outputDir})`. For supplied IDs use `panoids`.
For a prepared native list use `inputPath`. These three sources are mutually
exclusive; use an explicit output directory within the authorized scope.

- Google: PanoID strings; `imageSize:"2048x1024"` is a width/height example,
  `zoom` is 1–5, and `jpegQuality` is 1–100. Native input is one ID per line.
- Mapillary: numeric image-ID strings, `provider:"mapillary"`, and
  `imageSize:"256"|"1024"|"2048"|"original"` (default `"2048"`). Native input
  is a normalized metadata JSON array; `zoom` does not control Mapillary size.
- Preserve the user's image/naming settings. When none are specified, use the
  tool defaults rather than inventing new values.

## Recovery

Collection and downloads contact external services, use storage and may consume
proxy quota. On failure, report the exact `panoonError` code and whether it is
retryable. Inspect `panoon_network_status` and existing jobs before retrying.
Do not automatically rerun a large failed workload, create duplicates, switch
to a different proxy, or expand the requested region to diagnose a connection.
Correct the identified route/configuration within the user's authorized scope,
then resume the intended work. Missing bundled runtime files require restoring
a complete app build, not downloading a separate Python runtime.
