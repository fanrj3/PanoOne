# Plugin host (kernel)

The kernel side of the all-in-plugin architecture
([design §7](../../docs/architecture/all-in-plugin.md#7-plugin-model)). M1 work
in progress. The service runs installed plugins through `PluginService`
(below), and the Kernel API serves them (`/v2/plugins`, `/v2/tools`). Every
module the service imports is listed in the resources of
`src-tauri/tauri.conf.json`; `scripts/tests/service-runtime-bundle.test.mjs`
checks that.

| Module | Does |
| --- | --- |
| `ppp-connection.js` | PPP: JSON-RPC 2.0, one message per line, with the protocol limits, cancellation and protocol-violation handling (§7.6) |
| `plugin-process.js` | One supervised process per plugin: minimal environment, `initialize` handshake, idle stop, crash backoff, suspension (§7.3) |
| `plugin-host.js` | The running plugins: soft cap, record streaming with acknowledgements, kernel methods |
| `plugin-package.js` | Reads `plugin.json` and verifies a package: schema, every file's SHA-256, no unlisted files, no links (§7.1) |
| `profiles.js` | Profiles: `insert`, override by `id`, `remove`; built-in → user → project pins → flags (§7.5) |
| `resolver.js` | Which profile entries can run: versions, engines, platform, pinned hashes, dependencies, services, namespaces (§7.4) |
| `contributions.js` | The contribution registry and activation scopes; every registration can be released (P3, S6) |
| `plugin-manager.js` | The lifecycle: resolve, activation events, runtime contributions, draining, disable and enable (§7.4) |
| `egress-gateway.js`, `egress-gateway-worker.js` | The egress gateway: plugin HTTP through loopback servers in up to four worker threads, with host allow-lists, secret injection, proxy routing, politeness and `Retry-After` (§7.7, F-033) |
| `conformance.js` | The plugin conformance kit (§20.2), also `npm run plugin:test` |
| `panoplugin.js` | `.panoplugin` files: unpacking with size, name and CRC checks, and reproducible packing (§7.1) |
| `minisign.js` | Minisign signature verification for publisher keys (§15.2) |
| `plugin-installer.js` | Community plugin installs from GitHub releases and files: the install warning, acceptance, `installed.json`, uninstall (§16.2) |
| `versions.js` | The kernel and plugin API versions packages are checked against |
| `plugin-service.js` | The above put together for the service: installed packages and the profile into the manager, the gateway started when a plugin needs it, enable, disable, uninstall with draining, and plugin tools |

## In the service

`createServer` makes a `PluginService` when it has a plugin directory (the
same condition as the installer) and starts it without waiting; Kernel API
routes wait until its first reload. It stops every plugin process and the
gateway when the service closes.

- **Profile.** Each installed plugin gets an entry in the `installed` layer:
  id `<plugin id with dots as underscores>` (`test.fake-source` →
  `test_fake-source`), version `*`, so the newest installed version that
  resolves runs, and `disabled` from `installed.json`. The user overlay
  `<config dir>/profiles/user.yml` comes next and can override those entries
  by id, or insert its own entry for the plugin instead. An overlay that does
  not parse or apply is left out, with a warning in `GET /v2/plugins`
  (F-037).
- **Packages** are read and verified once per installed version. A package
  whose files no longer match their hashes is `incompatible`
  (`plugin_modified`). Installing or uninstalling a plugin reloads without
  restarting the others.
- **Runtimes.** Node.js plugins run on the service's own `node`
  (`process.execPath`); Python plugins on `PANOONE_PYTHON`, else `python`,
  until the bundled CPython (M1 step 8).
- **Plugin data** is under `<plugin dir>/plugin-data/<id>/{scratch,cache,data}`.
- **Logs.** Host, manager and gateway events go to the service's runtime log;
  gateway request lines are debug events.
- **Not yet:** secret values (the credential broker), the user's proxy for
  the gateway (it routes directly), and activation events other than
  `onTool` (sources, projects and operations arrive with their engines).

## Behaviour worth knowing

- **Package hash.** It is the SHA-256 of `plugin.json`. The manifest lists
  every other file with its SHA-256, so this one hash covers the package.
  `node scripts/plugins/update-files.mjs <dir>` rewrites the list.
- **Contributions.** Declarative ones are registered when a plugin resolves,
  so they are listed without starting it. The ones a plugin returns from
  `initialize` are registered when it starts, and stay through idle stops.
  They are replaced only when a restart returns a different set.
- A controller postprocessor can declare `parallelByRecord: true` if its
  calls only write files derived from that record's output name. Local
  acquisition also requires unique output names before running multiple
  records at once.
- **Names.** Sources (`namespace`), operations, tools, prompts (`name`),
  resources (`uri`) and commands (`id`) share one namespace across plugins;
  a collision makes the later plugin incompatible. Other points are named
  per plugin.
- **Disabling.** Disabling drains the plugin: new calls fail with
  `plugin_disabled`. Running calls either finish (`mode: "finish"`) or are
  cancelled (`mode: "pause"`). Then the activation scope is released, newest
  registration first, and the process stops. Plugins that require it become
  incompatible until it is enabled again.
- **Network.** A plugin with `network.mode: "gateway"` is registered with
  the gateway while it is resolved. Each of its processes gets the URLs of
  the gateway threads it uses in `PANOONE_EGRESS_URLS` (comma-separated;
  `PANOONE_EGRESS_URL` is the first) and a fresh `PANOONE_EGRESS_TOKEN`, and
  spreads its requests across the URLs; its politeness limits are split
  across those threads. Disabling it
  revokes them. A `direct` plugin gets the proxy settings instead, and a
  plugin without a network permission gets neither. Construct the host with
  `extraEnv: (descriptor) => manager.environment(descriptor)`.
- **Gateway requests.** The request is sent to the gateway with
  `X-PanoOne-Token`, `X-PanoOne-Target` (an https URL) and optional
  `X-PanoOne-Inject: Header=template` headers. The gateway refuses loopback
  targets and hosts the manifest does not list. A request line logs the
  plugin, method, host, status, duration and size, never the URL or the
  headers.
- **Kernel methods.** The host answers `kernel.storage.path` itself. The
  others (checkpoints, secret reads, services) answer `unsupported` unless
  the host is given them as `kernelMethods: { "kernel.secrets.read": (params, { pluginId }) => result }`.
- **Configuration.** A plugin's configuration is checked against the union of
  its settings pages' schemas. Keys named after one of its credentials are
  refused: credentials live in the broker, never in profiles.

## Installing community plugins

`PluginInstaller` keeps community plugins in the plugin directory
(`PANOONE_PLUGINS_DIR`, or `%LOCALAPPDATA%\PanoOne\plugins`,
`~/Library/Application Support/PanoOne/plugins`,
`$XDG_DATA_HOME/panoone/plugins`):

```
installed.json                  {version, plugins: [records], publisherKeys: {id: key}}
packages/<id>/<version>/        one verified package per installed version
staging/<install id>/           a pending install; removed when it is decided or expires
```

- **Request.** `request(source, origin)` takes `github:<owner>/<repo>[@<tag>]`
  or an absolute `.panoplugin` path. From GitHub it picks this platform's
  asset (`<id>-<version>-<platform>.panoplugin`, else `-any`), and requires
  its `.sha256`; a file's `.sha256` is checked when present. The package is
  unpacked into staging and verified (schema, file hashes, compatibility,
  signature) before anything is shown, so a bad package never reaches the
  warning. The result is a pending install with its warning
  (`status: "confirmation_required"`), which expires after an hour.
- **Accept.** `accept(id)` checks the staged files against the hash the
  warning showed, moves the package into `packages/` and records it. The
  Kernel API lets only person-backed principals (desktop, browser, CLI)
  accept; an MCP client can request and reject.
- **Publisher keys.** A manifest with `publisherKey` must ship
  `plugin.json.minisig`, a minisign signature of `plugin.json`; since
  `plugin.json` lists every file's hash, it covers the package. The first
  key seen for a plugin ID is remembered, also after uninstalling. A later
  package signed by another key, or unsigned after being signed, gets the
  `strong` warning (F-036).
- **Updates.** A newer version of an installed plugin shows its permission
  changes; added high-risk permissions are marked. Both versions stay
  installed until one is uninstalled.
- **Packing.** `node scripts/plugins/pack.mjs <dir> [--out <dir>] [--platform <p>]`
  writes the release asset and its `.sha256`.
- **The Plugins page** (`src/views/PluginsView.tsx`) and `panoon-tui plugin`
  are the two places a person accepts an install
  ([Kernel API README](../kernel-api/README.md#the-plugins-page)).

## Tests

`npm run test:plugins` runs everything here with real plugin processes. The
plugins are `scripts/fixtures/plugins/fake-source` (through `@panoone/sdk`),
its Python twin `fake-source-py` (through `panoone-sdk`, with `python` on the
path or `PANOONE_TEST_PYTHON`), and fixtures that break the protocol on
purpose.

`npm run bench:plugins` measures the plugin budgets of design §18 (cold start,
idle memory, record streaming) for both SDKs, and `npm run bench:gateway` the
egress gateway's. Both print JSON and never fail.

## Conformance kit

```
npm run plugin:test -- <plugin directory> [--scenario file.json] [--first-party] [--python exe] [--json report.json]
```

The kit verifies the package and runs the plugin through the real plugin
manager, plugin host and egress gateway. The gateway's targets go to a fixture
server, never to the network. It exits with 1 when a check fails.

| Check | Passes when |
| --- | --- |
| `package` | The manifest is valid, every file matches its hash, nothing is unlisted, and the plugin resolves (engines, platform). The kit pins the hash it verified, as installation will |
| `signature` | Skipped until installation brings signed packages |
| `handshake` | `initialize` answers protocol 1.0, and runtime contributions are accepted |
| `methods` | Every method the manifest implies answers: `source.*` per source capability, `source.checkCredential` per credential, `tool.call` per tool (runtime ones included), `command.run` per command, `postprocess.run` per post-processor. An answer is a valid result or an error with a category, but not `unsupported`, an uncaught exception, a crash or a timeout. Results are checked against `ppp-1.json`, records against `record-1.json`, and plan templates against `fetch-plan-1.json` |
| `cancellation` | A running call answers `cancelled` within 2 s of `$/cancelRequest` |
| `resume` | `source.discover` is killed after a batch and resumed from the last cursor it sent; no record of a complete run is missing. Duplicates are allowed |
| `errors` | With every request answering 401, 403, 429 (with `Retry-After: 2`), 500 and 503, the call fails with `auth`, `forbidden`/`auth`/`expired`, `rate_limited` with `retryAfterMs`, `network`/`timeout`, and `network`/`rate_limited`/`timeout` |
| `plans` | With `--plan-validator <panoon-tui>`, the Rust validator accepts every fetch plan returned by the plugin |
| `i18n` | First-party only: every localized string in the manifest and its JSON files has `en`, `zh-CN`, `ja` and `es`, and the `i18n` bundle has those four files with the same keys |
| `network` | The gateway refused no request (a host outside the allow-list, a loopback or http target, an undeclared secret) |
| `secrets` | Each credential gets a random value, both injected by the gateway and returned by `kernel.secrets.read`. None appears in stderr, `kernel.log`, errors, results, records or progress |
| `protocol` | Every message in both directions is valid against `ppp-1.json` |

The manifest cannot say everything a call needs, so a scenario file supplies
the rest. Every field is optional:

```json
{
  "config": {},
  "calls": {
    "source.discover": { "params": { "settings": { "count": 25 } } },
    "command.run:fake.sleep": { "arguments": { "ms": 10 } },
    "command.run:fake.crash": { "skip": "exits on purpose" }
  },
  "cancellation": { "call": "source.discover", "params": { "settings": { "delayMs": 50 } }, "afterMs": 300 },
  "resume": { "call": "source.discover", "params": { "settings": { "count": 2500 } }, "killAfterBatches": 2 },
  "errors": { "call": "command.run:fake.fetch", "arguments": { "url": "https://api.fake.test/check" }, "expect": { "404": ["not_found"] } },
  "http": [{ "url": "https://api.fake.test/items", "status": 200, "body": { "items": [] } }]
}
```

- `calls` is keyed `method:name` (the source namespace, credential, tool,
  command or post-processor) or by method alone. `params` is merged over the
  defaults, `arguments` over a tool's or command's arguments, and `skip` gives a
  reason not to call it.
- `cancellation`, `resume` and `errors` name a call and may override its
  `params` or `arguments`. Without them, the kit uses `source.discover`.
- `errors.expect` adds or replaces statuses and the categories each may map to.
- `http` lists fixture responses by URL (`"prefix": true` matches the URLs
  that start with it). Other URLs answer 404.

`scripts/fixtures/plugins/fake-source.conformance.json` and
`fake-source-py.conformance.json` are complete examples.
`scripts/fixtures/plugins/nonconforming` fails every check it can, which is
how `conformance.test.js` shows that each check can fail.
