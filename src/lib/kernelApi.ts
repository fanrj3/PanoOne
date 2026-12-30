// The Kernel API v2 (design §5.5), reached through the shell's
// `kernel_request` command, which holds the desktop token and enforces the
// UI route allowlist (src-tauri/src/commands/kernel.rs).
import { invoke } from "./invoke";
import type { RegionGeometry } from "./regionGeometry";
import type { AcquisitionExecutionMode, MetadataWorkspaceData } from "../models/metadataSession";

export type Localized = string | Record<string, string>;

export type PluginSettingSchema = boolean | {
  type?: string | string[];
  title?: Localized;
  description?: Localized;
  enum?: unknown[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
};

export type PluginSettings = {
  revision: string;
  version: string;
  readOnly: boolean;
  needsRepair: boolean;
  properties: Record<string, PluginSettingSchema>;
  config: Record<string, unknown>;
};

export type SourceSettingsSchema = {
  properties?: PluginSettings["properties"];
  required?: string[];
  additionalProperties?: boolean | object;
};

export type KernelSource = {
  namespace: string;
  pluginId: string;
  version?: string;
  displayName: Localized;
  capabilities: {
    discover?: { region?: string[] }; assets?: string[]; estimate?: boolean;
    ids?: false | { lookup: boolean };
    acquire?: { idsWithoutLookup?: boolean; strategies?: string[]; distributable?: boolean };
  };
};

export type DiscoveryJob = {
  jobId: string;
  state: string;
  error?: { message: string };
  progress?: { stage?: string; done?: number; total?: number | null; records?: number | null };
  result?: { workspace: MetadataWorkspaceData | null; records: number; result?: { summary?: { completeness?: string } } };
};

export type InstallProblem = { code: string; path?: string; detail?: string; message?: string };

export class KernelApiError extends Error {
  constructor(message: string, readonly code: string, readonly status: number, readonly problems: InstallProblem[] = []) {
    super(message);
    this.name = "KernelApiError";
  }
}

export type NodePairing = { open: false } | {
  open: true;
  code: string;
  joinUrl?: string;
  localOnly?: boolean;
  remainingMs?: number;
};

export type ExecutorDirective = "pause" | "resume" | "drain" | "stop";

export type P4Executor = {
  nodeId: string;
  nodeName: string;
  concurrency: number;
  activeLeases: string[];
  lastSeenAt: number;
  directive?: ExecutorDirective;
};

export type InstallSource =
  | { kind: "github"; repository: string; url: string; tag: string; releaseDate?: string | null; releaseUrl?: string; asset?: string }
  | { kind: "file"; path: string; checksumFile?: boolean };

export type InstallPermission = { permission: string; value: unknown; highRisk: boolean };

export type InstallNotice = { code: string; message: string; from?: string; to?: string; permissions?: string[] };

export type PermissionChange = { permission: string; added?: string[]; from?: unknown; to?: unknown };

export type InstallWarning = {
  level: "standard" | "strong";
  plugin: { id: string; version: string; displayName: Localized; publisher: string; license?: string };
  source: InstallSource;
  packageHash: string;
  permissions: InstallPermission[];
  terms: Array<{ namespace: string; url: string | null; attribution: string | null }>;
  publisherKey: { fingerprint: string; known: boolean } | null;
  reviewed: false;
  update: { from: string; direction: "upgrade" | "downgrade"; permissionChanges: PermissionChange[] } | null;
  notices: InstallNotice[];
};

export type PluginInstall = {
  id: string;
  state: "pending" | "installed" | "rejected" | "expired" | "failed";
  plugin: { id: string; version: string; displayName: Localized; publisher: string };
  origin: { kind: string; label: string };
  source: InstallSource;
  packageHash: string;
  createdAt: string;
  expiresAt: string;
  warning: InstallWarning;
  decidedBy?: string;
  error?: { code: string; message: string };
};

/**
 * Where an installed version stands in the profile (design §7.4): the manager's
 * states, plus `not_in_profile` (the profile leaves it out) and `inactive`
 * (another version of the plugin is in use).
 */
export type PluginState =
  | "resolved" | "active" | "stopped" | "restarting" | "suspended" | "draining" | "disabled" | "incompatible"
  | "not_in_profile" | "inactive";

export type PluginProblem = { code: string; detail?: string; message?: string };

export type PluginContribution = { point: string; name: string; origin: "declared" | "runtime" };

export type InstalledPlugin = {
  id: string;
  version: string;
  packageHash: string;
  bundled?: boolean;
  displayName?: Localized;
  source?: InstallSource;
  publisherKey?: string | null;
  permissions: InstallPermission[];
  installedAt?: string;
  acceptedBy?: string;
  /** Disabled from the app or panoone-tui; kept in installed.json. The user's profile can also disable it. */
  disabled: boolean;
  hasSettings?: boolean;
  entryId: string | null;
  /** Missing when the service runs no plugin host (an embedder that only installs). */
  state?: PluginState;
  problems: PluginProblem[];
  /** What the version in use adds: tools, sources, settings and so on. */
  contributions: PluginContribution[];
};

export type DrainMode = "finish" | "pause";

export type Approval = {
  id: string;
  action: string;
  summary: string;
  origin: { kind: string; label: string };
  subject: Record<string, string>;
  state: "pending" | "approved" | "denied" | "expired";
  createdAt: string;
  expiresAt: string;
};

/** An approval kept across requests: a code module approved once by its SHA-256 (design §15.4, F-034). */
export type RecordedApproval = {
  action: string;
  sha256: string;
  path: string | null;
  summary: string | null;
  /** The principal kind that approved it; missing for approvals recorded before it was kept. */
  decidedBy: string | null;
  decidedAt: string;
};

/** The approvals policy in force, and approvals.yml on disk against it. */
export type ApprovalPolicy = {
  active: { trustedModuleDirs: string[] };
  file: {
    path: string | null;
    exists: boolean;
    digest: string | null;
    diff?: { changed: boolean; trustedModuleDirs: { added: string[]; removed: string[] }; warnings: string[] };
    confirmed?: boolean;
    error?: string;
  };
};

type Method = "GET" | "POST" | "DELETE";

export type AcquisitionTask = {
  id: string;
  type: "acquisition";
  state: string;
  outputDir?: string;
  startedAtMillis?: number;
  finishedAtMillis?: number;
  progress: {
    total: number | null; completed: number; success?: number; failed?: number; exists?: number;
    noMetadata?: number; noStreetview?: number; bytesPerSecond?: number; bytesWritten?: number;
    previewImagePath?: string;
  };
  result?: { manifestPath: string; failed: number; failedListPath?: string; failedRetryPath?: string };
  error?: { code: string; message: string };
};

export type AcquisitionRequest = {
  taskId: string;
  workspaceDir: string;
  revision: string;
  assets: { kind: string }[];
  acquireSettings: Record<string, unknown>;
  output: { directory: string; overwrite: boolean; legacyIndexSpec?: string };
  execution: { mode: AcquisitionExecutionMode; network?: { mode: string; url?: string }; requestTimeoutSecs: number };
};

export type CredentialCheckStatus = "absent" | "valid" | "invalid" | "unknown";
export type StandaloneAcquisitionRequest = Omit<AcquisitionRequest, "taskId" | "workspaceDir" | "revision">
  & { namespace: string; ids: string[] };

async function kernelRequest<T>(controllerPort: number, method: Method, path: string, body?: unknown): Promise<T> {
  const response = await invoke<{ status: number; body: unknown }>("kernel_request", { controllerPort, method, path, body: body ?? null });
  if (response.status >= 200 && response.status < 300) return response.body as T;
  const error = (response.body as { error?: { code?: string; message?: string; problems?: InstallProblem[] } } | null)?.error;
  throw new KernelApiError(error?.message ?? `HTTP ${response.status}`, error?.code ?? "http_error", response.status, error?.problems ?? []);
}

export type AutoRemoteDestination = { host: string; remoteRoot: string; cacheRoot: string };

export const kernelApi = {
  checkCredential: async (port: number, namespace: string, id: string) =>
    (await kernelRequest<{ status: CredentialCheckStatus }>(port, "POST", `/v2/credentials/${encodeURIComponent(namespace)}/${encodeURIComponent(id)}/check`)).status,
  sources: async (port: number) =>
    (await kernelRequest<{ sources: KernelSource[] }>(port, "GET", "/v2/sources")).sources,
  sourceDetail: (port: number, namespace: string) => kernelRequest<KernelSource & {
    settingsSchema: SourceSettingsSchema | null;
    acquireSettingsSchema: SourceSettingsSchema | null;
  }>(port, "GET", `/v2/sources/${encodeURIComponent(namespace)}`),
  startDiscovery: (port: number, namespace: string, body: Record<string, unknown>) =>
    kernelRequest<DiscoveryJob>(port, "POST", `/v2/sources/${encodeURIComponent(namespace)}/discover`, { ...body, background: true }),
  discoveryJob: (port: number, id: string) =>
    kernelRequest<DiscoveryJob>(port, "GET", `/v2/discovery/jobs/${encodeURIComponent(id)}`),
  cancelDiscovery: (port: number, id: string) =>
    kernelRequest<DiscoveryJob>(port, "POST", `/v2/discovery/jobs/${encodeURIComponent(id)}/cancel`, {}),
  estimateSource: async (port: number, namespace: string, region: RegionGeometry, settings: Record<string, unknown>) =>
    (await kernelRequest<{ estimate: { requests?: number; records?: number; bytes?: number; duration?: number } }>(
      port, "POST", `/v2/sources/${encodeURIComponent(namespace)}/estimate`, { region, settings })).estimate,
  estimateGsvCollection: async <Preview>(port: number, region: RegionGeometry, settings: Record<string, unknown>) =>
    (await kernelRequest<{ estimate: { preview: Preview } }>(port, "POST", "/v2/sources/gsv/estimate", { region, settings })).estimate.preview,
  postprocessors: async (port: number) =>
    (await kernelRequest<{ postprocessors: { pluginId: string; name: string }[] }>(port, "GET", "/v2/postprocessors")).postprocessors,
  credentialStatus: async (port: number, namespace: string, id: string) =>
    (await kernelRequest<{ status: "present" | "absent" }>(port, "GET", `/v2/credentials/${encodeURIComponent(namespace)}/${encodeURIComponent(id)}`)).status,
  nodePairing: (port: number) => kernelRequest<NodePairing>(port, "GET", "/v2/nodes/pairing"),
  setNodePairing: (port: number, action: "open" | "close") =>
    kernelRequest<NodePairing>(port, "POST", `/v2/nodes/pairing/${action}`),
  nodeExecutors: async (port: number) =>
    (await kernelRequest<{ executors: P4Executor[] }>(port, "GET", "/v2/nodes/executors")).executors,
  controlExecutor: (port: number, nodeId: string, directive: ExecutorDirective) =>
    kernelRequest<{ nodeId: string; directive: ExecutorDirective }>(port, "POST", `/v2/nodes/executors/${encodeURIComponent(nodeId)}/${directive}`),
  startAcquisition: (port: number, projectId: string, body: AcquisitionRequest) =>
    kernelRequest<AcquisitionTask>(port, "POST", `/v2/projects/${encodeURIComponent(projectId)}/acquisitions`, body),
  findStandaloneAcquisition: async (port: number, body: StandaloneAcquisitionRequest) =>
    (await kernelRequest<{ task: AcquisitionTask | null }>(port, "POST", "/v2/acquisitions/find", body)).task,
  startStandaloneAcquisition: (port: number, body: StandaloneAcquisitionRequest & { taskId: string }) =>
    kernelRequest<AcquisitionTask>(port, "POST", "/v2/acquisitions", body),
  acquisition: (port: number, id: string) =>
    kernelRequest<AcquisitionTask>(port, "GET", `/v2/tasks/${encodeURIComponent(id)}`),
  controlAcquisition: (port: number, id: string, action: "pause" | "resume" | "retry" | "cancel", categories?: string[]) =>
    kernelRequest<AcquisitionTask>(port, "POST", `/v2/tasks/${encodeURIComponent(id)}/${action}`, categories ? { categories } : {}),
  /** Installed plugins, and the warnings about the user's profile (a profile that cannot be read is left out). */
  installedPlugins: async (port: number) => {
    const body = await kernelRequest<{ plugins: Array<Partial<InstalledPlugin> & Pick<InstalledPlugin, "id" | "version">>; warnings?: string[] }>(port, "GET", "/v2/plugins");
    const plugins = body.plugins.map((plugin) => ({ entryId: null, ...plugin, disabled: plugin.disabled === true, problems: plugin.problems ?? [], contributions: plugin.contributions ?? [] }) as InstalledPlugin);
    return { plugins, warnings: body.warnings ?? [] };
  },
  enable: async (port: number, id: string) =>
    (await kernelRequest<{ plugins: InstalledPlugin[] }>(port, "POST", `/v2/plugins/${encodeURIComponent(id)}/enable`, {})).plugins,
  autoRemoteTransfers: (port: number) =>
    kernelRequest<{ pending: number; completed: number; error: string | null; destination?: AutoRemoteDestination | null }>(port, "GET", "/v2/plugins/panoone.autoremote/transfers"),
  pluginSettings: (port: number, id: string) =>
    kernelRequest<PluginSettings>(port, "GET", `/v2/plugins/${encodeURIComponent(id)}/settings`),
  savePluginSettings: (port: number, id: string, revision: string, config: Record<string, unknown>) =>
    kernelRequest<PluginSettings>(port, "POST", `/v2/plugins/${encodeURIComponent(id)}/settings`, { revision, config }),
  /** `finish` lets running calls end; `pause` cancels them. */
  disable: async (port: number, id: string, mode: DrainMode = "finish") =>
    (await kernelRequest<{ plugins: InstalledPlugin[] }>(port, "POST", `/v2/plugins/${encodeURIComponent(id)}/disable`, { mode })).plugins,
  pendingInstalls: async (port: number) => (await kernelRequest<{ installs: PluginInstall[] }>(port, "GET", "/v2/plugins/installs?state=pending")).installs,
  requestInstall: (port: number, source: string, proxyUrl?: string | null) =>
    kernelRequest<PluginInstall>(port, "POST", "/v2/plugins/installs", proxyUrl === undefined ? { source } : { source, proxyUrl }),
  acceptInstall: (port: number, id: string) => kernelRequest<PluginInstall>(port, "POST", `/v2/plugins/installs/${encodeURIComponent(id)}/accept`, {}),
  rejectInstall: (port: number, id: string) => kernelRequest<PluginInstall>(port, "POST", `/v2/plugins/installs/${encodeURIComponent(id)}/reject`, {}),
  uninstall: (port: number, id: string, version?: string) =>
    kernelRequest<{ id: string; removed: string[] }>(port, "DELETE", `/v2/plugins/${encodeURIComponent(id)}${version ? `?version=${encodeURIComponent(version)}` : ""}`),
  pendingApprovals: async (port: number) => (await kernelRequest<{ approvals: Approval[] }>(port, "GET", "/v2/approvals?state=pending")).approvals,
  recordedApprovals: async (port: number) => (await kernelRequest<{ recorded: RecordedApproval[] }>(port, "GET", "/v2/approvals/recorded")).recorded,
  /** Withdraws a recorded approval; the next request for that file asks a person again. */
  withdrawApproval: (port: number, action: string, sha256: string) =>
    kernelRequest<{ action: string; sha256: string; path: string | null }>(port, "DELETE", `/v2/approvals/recorded/${encodeURIComponent(action)}/${encodeURIComponent(sha256)}`),
  policy: (port: number) => kernelRequest<ApprovalPolicy>(port, "GET", "/v2/policy"),
  approve: (port: number, id: string) => kernelRequest<Approval>(port, "POST", `/v2/approvals/${encodeURIComponent(id)}/approve`, {}),
  deny: (port: number, id: string) => kernelRequest<Approval>(port, "POST", `/v2/approvals/${encodeURIComponent(id)}/deny`, {}),
};

/** A localized manifest string in the UI language, falling back to English or the first one given. */
export function localizedText(value: Localized | undefined, language: string): string {
  if (!value) return "";
  if (typeof value === "string") return value;
  return value[language] ?? value[language.split("-")[0]] ?? value.en ?? Object.values(value)[0] ?? "";
}

/** `github:owner/repo@tag`, or the file path. */
export function sourceLabel(source: InstallSource): string {
  return source.kind === "github" ? `github:${source.repository}@${source.tag}` : source.path;
}
