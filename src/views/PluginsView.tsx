// The Plugins page (design §16.2, §15.4, §7.4): bundled and separately installed plugins with their
// state in the profile, the install warning, the installs and approvals that
// wait for a person, and the approvals PanoOne remembers (F-034).
import { open } from "@tauri-apps/plugin-dialog";
import { Download, MapPinned } from "lucide-react";
import { Check, ChevronDown, FolderOpen, PackageCheck, Power, PowerOff, Puzzle, RefreshCw, ShieldAlert, Trash2, TriangleAlert, Undo2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { I18nResource, Locale } from "../i18n";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemTitle } from "@/components/ui/item";
import { Spinner } from "@/components/ui/spinner";
import { BusyIcon } from "../components/feedback/LoadingStates";
import { useDelayedFlag } from "../hooks/useDelayedFlag";
import { invoke, isTauri } from "../lib/invoke";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { type CatalogEntry, bundledCatalog, matchesCatalogEntry, validRepository } from "../lib/pluginCatalog";
import { PluginMarket } from "./PluginMarket";
import { type Approval, type ApprovalPolicy, type InstalledPlugin, type InstallNotice, type InstallPermission, type InstallWarning, KernelApiError, kernelApi, localizedText, type PluginContribution, type PluginInstall, type PluginState, type RecordedApproval, sourceLabel } from "../lib/kernelApi";
import { formatTemplate } from "../lib/uiFormatters";
import { resolveNetworkProxy, type NetworkConfig } from "../lib/networkProxy";
import { hasPluginSettings } from "../lib/sourcePlugins";
import { startVisiblePolling } from "../lib/visiblePolling";
import { HelpTip } from "./SessionIndicators";
import "./PluginsView.css";

type Labels = I18nResource["plugins"];

export type PluginsViewProps = {
  language: Locale;
  controllerPort: number;
  network?: NetworkConfig;
  pluginsLabels: Labels;
  onEnsureService: () => Promise<void>;
  onPluginsChanged?: () => void;
  onOpenSettings?: (id: string) => void;
  onShowToast: (tone: "success" | "warning" | "error" | "info", title: string, description?: string) => void;
  onShowError: (error: unknown) => void;
};

type State = {
  installed: InstalledPlugin[];
  warnings: string[];
  installs: PluginInstall[];
  approvals: Approval[];
  /** Null when the service predates recorded approvals. */
  recorded: RecordedApproval[] | null;
  policy: ApprovalPolicy | null;
};

const POLL_MS = 4000;

type DownloadIssue = { reason: keyof Labels["downloadError"]; entry?: CatalogEntry };

const downloadErrors: Partial<Record<string, DownloadIssue["reason"]>> = {
  github_unreachable: "network",
  github_failed: "network",
  github_rate_limited: "limited",
  invalid_proxy: "proxy",
};

type BadgeVariant = "default" | "secondary" | "destructive" | "outline";

const STATE_BADGES: Record<PluginState, BadgeVariant> = {
  active: "default",
  resolved: "secondary",
  stopped: "secondary",
  restarting: "outline",
  draining: "outline",
  disabled: "outline",
  not_in_profile: "outline",
  inactive: "outline",
  suspended: "destructive",
  incompatible: "destructive",
};

/** States in which the version in use can be disabled from the app. */
const CAN_DISABLE = new Set<PluginState>(["active", "resolved", "stopped", "restarting", "suspended", "incompatible"]);

export function PluginsView({ language, controllerPort, network, pluginsLabels: labels, onEnsureService, onPluginsChanged, onOpenSettings, onShowToast, onShowError }: PluginsViewProps) {
  const [state, setState] = useState<State | null>(null);
  const [profileBlocked, setProfileBlocked] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [source, setSource] = useState("");
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const checking = checkingId !== null;
  const [downloadIssue, setDownloadIssue] = useState<DownloadIssue | null>(null);
  const [problems, setProblems] = useState<{ message: string; items: string[] } | null>(null);
  const [review, setReview] = useState<PluginInstall | null>(null);
  const [deciding, setDeciding] = useState<string | null>(null);
  const [uninstallTarget, setUninstallTarget] = useState<InstalledPlugin | null>(null);
  // The target (and the dialog's title) stays while the dialog fades out; only this closes it.
  const [uninstallOpen, setUninstallOpen] = useState(false);
  // The dialog has no Radix trigger, so it returns focus itself: to Uninstall after Cancel, or to the list once the row goes.
  const uninstallReturn = useRef<HTMLButtonElement | null>(null);
  const installedHeading = useRef<HTMLHeadingElement | null>(null);
  const [confirmWithdraw, setConfirmWithdraw] = useState<string | null>(null);
  const loadingShown = useDelayedFlag(loading && !state);
  const started = useRef(false);

  const refresh = useCallback(async () => {
    try {
      const [{ plugins: installed, warnings }, installs, approvals, recorded, policy] = await Promise.all([
        kernelApi.installedPlugins(controllerPort),
        kernelApi.pendingInstalls(controllerPort),
        kernelApi.pendingApprovals(controllerPort),
        kernelApi.recordedApprovals(controllerPort).catch(() => null),
        kernelApi.policy(controllerPort).catch(() => null),
      ]);
      setState({ installed, warnings, installs, approvals, recorded, policy });
      setUnavailable(null);
    } catch (error) {
      setUnavailable(error instanceof KernelApiError && error.code === "plugins_unavailable" ? labels.noPluginDirectory : messageOf(error));
    } finally {
      setLoading(false);
    }
  }, [controllerPort, labels.noPluginDirectory]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      try { await onEnsureService(); } catch { /* refresh shows what is wrong */ }
      await refresh();
    })();
  }, [onEnsureService, refresh]);
  useEffect(() => startVisiblePolling({ intervalMs: POLL_MS, task: refresh, onError: () => undefined }), [refresh]);

  async function chooseFile() {
    const path = await open({ multiple: false, directory: false, filters: [{ name: labels.packageFiles, extensions: ["panoplugin"] }] });
    if (typeof path === "string") { setDownloadIssue(null); setSource(path); }
  }

  function openRepo(repository: string) {
    if (!validRepository(repository)) return;
    const url = `https://github.com/${repository}`;
    if (isTauri()) void invoke("open_external_url", { url }).catch(onShowError);
    else window.open(url, "_blank", "noopener,noreferrer");
  }

  async function check(entry?: CatalogEntry) {
    const value = entry ? `github:${entry.repository}@v${entry.version}` : source.trim();
    if (!value || checking) return;
    setDownloadIssue(null);
    const previous = entry && state?.installs.find(install => matchesCatalogEntry(entry, install));
    if (previous) return setReview(previous);
    setCheckingId(entry?.id ?? "");
    setProblems(null);
    try {
      let proxyUrl: string | null | undefined;
      if (network && value.startsWith("github:")) {
        try {
          proxyUrl = await resolveNetworkProxy(network);
        } catch {
          setDownloadIssue({ reason: "proxy", entry });
          return;
        }
      }
      const install = await kernelApi.requestInstall(controllerPort, value, proxyUrl);
      if (entry && !matchesCatalogEntry(entry, install)) {
        await kernelApi.rejectInstall(controllerPort, install.id);
        void refresh();
        onShowToast("error", labels.checkFailed, marketLabels.mismatch);
        return;
      }
      setReview(install);
      void refresh();
    } catch (error) {
      const reason = error instanceof KernelApiError ? downloadErrors[error.code] : undefined;
      if (reason) {
        setDownloadIssue({ reason, entry });
      } else if (entry) onShowError(error);
      else if (error instanceof KernelApiError) {
        setProblems({ message: error.message, items: error.problems.map((problem) => [problem.code, problem.path, problem.detail ?? problem.message].filter(Boolean).join(" · ")) });
      } else onShowError(error);
    } finally {
      setCheckingId(null);
    }
  }

  async function decide(install: PluginInstall, accept: boolean) {
    setDeciding(install.id);
    try {
      const result = accept ? await kernelApi.acceptInstall(controllerPort, install.id) : await kernelApi.rejectInstall(controllerPort, install.id);
      if (accept && result.state === "installed") {
        onPluginsChanged?.();
        onShowToast("success", formatTemplate(labels.installedToast, { name: localizedText(install.plugin.displayName, language) || install.plugin.id, version: install.plugin.version }));
        setSource("");
      }
      setReview(null);
    } catch (error) {
      onShowError(error);
    } finally {
      setDeciding(null);
      void refresh();
    }
  }

  async function decideApproval(approval: Approval, approve: boolean) {
    setDeciding(approval.id);
    try {
      await (approve ? kernelApi.approve(controllerPort, approval.id) : kernelApi.deny(controllerPort, approval.id));
    } catch (error) {
      onShowError(error);
    } finally {
      setDeciding(null);
      void refresh();
    }
  }

  async function uninstall(plugin: InstalledPlugin) {
    const key = `${plugin.id}@${plugin.version}`;
    setUninstallOpen(false);
    setDeciding(key);
    try {
      await kernelApi.uninstall(controllerPort, plugin.id, plugin.version);
      onPluginsChanged?.();
      onShowToast("success", formatTemplate(labels.uninstalledToast, { id: plugin.id, version: plugin.version }));
    } catch (error) {
      onShowError(error);
    } finally {
      setDeciding(null);
      void refresh();
    }
  }

  async function withdraw(record: RecordedApproval) {
    const key = `${record.action}:${record.sha256}`;
    if (confirmWithdraw !== key) { setConfirmWithdraw(key); return; }
    setConfirmWithdraw(null);
    setDeciding(key);
    try {
      await kernelApi.withdrawApproval(controllerPort, record.action, record.sha256);
      onShowToast("success", formatTemplate(labels.withdrawnToast, { name: recordName(record) }));
    } catch (error) {
      onShowError(error);
    } finally {
      setDeciding(null);
      void refresh();
    }
  }

  /** Enabling or disabling applies to every installed version of the plugin; disabling lets running calls finish. */
  async function toggle(plugin: InstalledPlugin) {
    const key = `${plugin.id}@${plugin.version}`;
    setDeciding(key);
    try {
      setProfileBlocked(null);
      if (plugin.disabled || plugin.state === "not_in_profile") {
        // Enable also reloads the package list. A user profile can still exclude it.
        const updated = await kernelApi.enable(controllerPort, plugin.id);
        const enabled = updated.find(item => item.id === plugin.id && !item.disabled &&
          ["active", "resolved", "stopped"].includes(item.state ?? ""));
        if (!enabled) {
          const failed = updated.find(item => item.version === plugin.version);
          if (failed?.state === "not_in_profile") setProfileBlocked(key);
          onShowToast("warning", failed ? stateName(labels, failed) : labels.states.inactive,
            failed?.problems?.[0]?.detail || (failed ? stateNote(labels, failed) ?? undefined : undefined));
        } else {
          onShowToast("success", formatTemplate(labels.enabledToast, { id: plugin.id }));
        }
      } else {
        await kernelApi.disable(controllerPort, plugin.id);
        onShowToast("success", formatTemplate(labels.disabledToast, { id: plugin.id }));
      }
      onPluginsChanged?.();
    } catch (error) {
      onShowError(error);
    } finally {
      setDeciding(null);
      void refresh();
    }
  }

  const waiting = (state?.installs.length ?? 0) + (state?.approvals.length ?? 0);
  const recommended = state && !state.installed.some(plugin => plugin.id === "panoone.gsv")
    ? bundledCatalog.find(entry => entry.id === "panoone.gsv") : null;
  const recommendLabel = { zh: "推荐", en: "Recommended", es: "Recomendado", ja: "おすすめ" }[language];
  const installLabel = { zh: "安装", en: "Install", es: "Instalar", ja: "インストール" }[language];
  const marketLabels = {
    zh: { manage: "插件管理", market: "插件市场", mismatch: "插件包与市场索引不一致，已取消安装。" },
    en: { manage: "Manage", market: "Marketplace", mismatch: "Installation cancelled: the package does not match the catalog." },
    ja: { manage: "プラグイン管理", market: "マーケット", mismatch: "パッケージがカタログと一致しないため、インストールを中止しました。" },
    es: { manage: "Gestionar", market: "Mercado", mismatch: "Instalación cancelada: el paquete no coincide con el catálogo." },
  }[language];
  const detailsLabel = { zh: "详情", en: "Details", es: "Detalles", ja: "詳細" }[language];

  return (
    <Tabs defaultValue="manage" className="plugins-workbench" data-view-transition>
      <TabsList>
        <TabsTrigger data-plugin-manager-tab value="manage">{marketLabels.manage}{waiting > 0 && <Badge variant="secondary">{waiting}</Badge>}</TabsTrigger>
        <TabsTrigger data-plugin-market-tab value="market">{marketLabels.market}</TabsTrigger>
      </TabsList>
      {unavailable ? (
        <Alert variant="destructive">
          <ShieldAlert aria-hidden="true" />
          <AlertTitle>{labels.serviceUnavailable}</AlertTitle>
          <AlertDescription>
            <p>{unavailable}</p>
            <Button type="button" variant="outline" size="sm" onClick={() => void (async () => { try { await onEnsureService(); } catch (error) { onShowError(error); } await refresh(); })()}>
              <RefreshCw aria-hidden="true" data-icon="inline-start" />{labels.retry}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {downloadIssue && !unavailable && (
        <Alert data-plugin-download-error>
          <TriangleAlert aria-hidden="true" />
          <AlertTitle>{labels.downloadFailed}{downloadIssue.entry ? " · " + downloadIssue.entry.id : ""}</AlertTitle>
          <AlertDescription>
            <p>{labels.downloadError[downloadIssue.reason]}</p>
            <Button type="button" variant="outline" size="sm" disabled={checking || Boolean(deciding)}
              onClick={() => void check(downloadIssue.entry)}>
              <RefreshCw aria-hidden="true" data-icon="inline-start" />{labels.retry}
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {loadingShown ? <p className="plugins-status" role="status"><Spinner aria-hidden="true" /> {labels.loading}</p> : null}

      <TabsContent value="market" className="min-w-0">
        <PluginMarket language={language} network={network} installed={state?.installed ?? []} pending={checkingId}
          disabled={!state || Boolean(unavailable || deciding)} onInstall={entry => void check(entry)} onOpenRepo={openRepo} />
      </TabsContent>
      <TabsContent value="manage" className="plugins-manager">
      {recommended && (
        <Item variant="muted" className="plugins-recommended" data-recommended-plugin={recommended.id}>
          <MapPinned size={20} className="text-primary" aria-hidden="true" />
          <ItemContent>
            <ItemTitle>{localizedText(recommended.name, language === "zh" ? "zh-CN" : language)} <Badge variant="secondary">{recommendLabel}</Badge></ItemTitle>
            <ItemDescription>{localizedText(recommended.description, language === "zh" ? "zh-CN" : language)}</ItemDescription>
            <button type="button" className="plugins-link w-fit" onClick={() => openRepo(recommended.repository)}>
              GitHub: {recommended.repository}@v{recommended.version}
            </button>
          </ItemContent>
          <ItemActions>
            <Button type="button" size="sm" disabled={checking || Boolean(unavailable || deciding)} onClick={() => void check(recommended)}>
              <BusyIcon busy={checkingId === recommended.id} dataIcon="inline-start"><Download aria-hidden="true" data-icon="inline-start" /></BusyIcon>
              {installLabel}
            </Button>
          </ItemActions>
        </Item>
      )}
      <section aria-labelledby="plugins-waiting-title" className="plugins-section">
        <header className="plugins-waiting-header">
          <h2 id="plugins-waiting-title">{labels.waitingTitle}{waiting ? <Badge variant="destructive">{waiting}</Badge> : null}</h2>
          <HelpTip label={labels.waitingHint} name={labels.waitingTitle} />
          {state && waiting === 0 && <p className="plugins-muted">{labels.waitingEmpty}</p>}
        </header>
        {waiting > 0 && <ItemGroup>
          {state?.installs.map((install) => (
            <Item key={install.id}>
              <ItemContent>
                <ItemTitle>{formatTemplate(labels.installRequestTitle, { name: localizedText(install.plugin.displayName, language) || install.plugin.id, version: install.plugin.version })}</ItemTitle>
                <ItemDescription>{formatTemplate(labels.requestedBy, { label: install.origin.label, kind: install.origin.kind })} · {sourceLabel(install.source)}</ItemDescription>
              </ItemContent>
              <ItemActions>
                <Button type="button" size="sm" onClick={() => setReview(install)}>{labels.review}</Button>
              </ItemActions>
            </Item>
          ))}
          {state?.approvals.map((approval) => (
            <Item key={approval.id}>
              <ItemContent>
                <ItemTitle>{actionLabel(labels, approval.action)}</ItemTitle>
                <ItemDescription>{approval.summary}</ItemDescription>
                <ItemDescription>{formatTemplate(labels.requestedBy, { label: approval.origin.label, kind: approval.origin.kind })}</ItemDescription>
                {Object.entries(approval.subject).length ? (
                  <dl className="plugins-details">
                    {Object.entries(approval.subject).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}
                  </dl>
                ) : null}
              </ItemContent>
              <ItemActions>
                <Button type="button" size="sm" variant="outline" disabled={deciding === approval.id} onClick={() => void decideApproval(approval, false)}>
                  <X aria-hidden="true" data-icon="inline-start" />{labels.deny}
                </Button>
                <Button type="button" size="sm" disabled={deciding === approval.id} onClick={() => void decideApproval(approval, true)}>
                  <BusyIcon busy={deciding === approval.id} dataIcon="inline-start"><Check aria-hidden="true" data-icon="inline-start" /></BusyIcon>{labels.approve}
                </Button>
              </ItemActions>
            </Item>
          ))}
        </ItemGroup>}
      </section>

      <section aria-labelledby="plugins-install-title" className="plugins-section">
        <header>
          <h2 id="plugins-install-title">{labels.installTitle}</h2>
          <HelpTip label={labels.installHint} name={labels.installTitle} />
        </header>
        <Field>
          <div className="plugins-field-label">
            <FieldLabel htmlFor="plugins-source">{labels.sourceLabel}</FieldLabel>
            <HelpTip label={labels.sourceHint} name={labels.sourceLabel} />
          </div>
          <div className="plugins-source-row">
            <Input id="plugins-source" aria-describedby="plugins-source-hint" value={source} placeholder={labels.sourcePlaceholder} spellCheck={false} disabled={checking}
              onChange={(event) => { setDownloadIssue(null); setSource(event.target.value); }} onKeyDown={(event) => { if (event.key === "Enter") void check(); }} />
            {isTauri() ? (
              <Button type="button" variant="outline" disabled={checking} onClick={() => void chooseFile()}>
                <FolderOpen aria-hidden="true" data-icon="inline-start" />{labels.chooseFile}
              </Button>
            ) : null}
            <Button type="button" disabled={checking || !source.trim() || Boolean(unavailable)} onClick={() => void check()}>
              <BusyIcon busy={checking} dataIcon="inline-start"><PackageCheck aria-hidden="true" data-icon="inline-start" /></BusyIcon>{checking ? labels.checking : labels.check}
            </Button>
          </div>
          <FieldDescription hidden id="plugins-source-hint">{labels.sourceHint}</FieldDescription>
        </Field>
        {problems ? (
          <Alert variant="destructive">
            <AlertTitle>{labels.checkFailed}</AlertTitle>
            <AlertDescription>
              <p>{problems.message}</p>
              {problems.items.length ? <ul>{problems.items.map((item) => <li key={item}>{item}</li>)}</ul> : null}
            </AlertDescription>
          </Alert>
        ) : null}
      </section>

      <section aria-labelledby="plugins-installed-title" className="plugins-section">
        <header>
          <h2 id="plugins-installed-title" ref={installedHeading} tabIndex={-1}>{labels.installedTitle}</h2>
          <HelpTip label={labels.installedHint} name={labels.installedTitle} />
        </header>
        {state?.warnings.length ? (
          <Alert>
            <TriangleAlert aria-hidden="true" />
            <AlertTitle>{labels.profileWarningsTitle}</AlertTitle>
            <AlertDescription>
              <p>{labels.profileWarningsHint}</p>
              <ul>{state.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
            </AlertDescription>
          </Alert>
        ) : null}
        {state && state.installed.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon"><Puzzle aria-hidden="true" /></EmptyMedia>
              <EmptyTitle>{labels.installedEmpty}</EmptyTitle>
              <EmptyDescription>{labels.installedEmptyHint}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : null}
        <ItemGroup>
          {state?.installed.map((plugin) => {
            const key = `${plugin.id}@${plugin.version}`;
            const note = plugin.state === "not_in_profile"
              ? (profileBlocked === key ? {
                zh: "仍未载入。请检查 profiles/user.yml 的 remove 规则，移除对此插件的排除后再次启用。",
                en: "Still unavailable. Check the remove rules in profiles/user.yml and enable again after removing the exclusion.",
                es: "Revisa las reglas remove en profiles/user.yml y vuelve a activar el complemento tras quitar la exclusión.",
                ja: "profiles/user.yml の remove 設定を確認し、このプラグインの除外を解除してから有効にしてください。",
              } : {
                zh: "启用时会重新加载插件配置。", en: "Enabling reloads the plugin profile.",
                es: "Al activar se recarga el perfil.", ja: "有効にすると設定が再読み込みされます。",
              })[language] : stateNote(labels, plugin);
            const name = localizedText(plugin.displayName, language) || plugin.id;
            const canEnable = plugin.disabled || plugin.state === "not_in_profile";
            const canToggle = canEnable || (plugin.state !== undefined && CAN_DISABLE.has(plugin.state));
            const showSettings = hasPluginSettings(plugin.id)
              ? !plugin.disabled && ["active", "resolved", "stopped"].includes(plugin.state ?? "")
              : plugin.hasSettings;
            return (
              <Collapsible key={key} asChild>
              <Item size="xs" className="plugins-installed-item" data-plugin-id={plugin.id} data-plugin-state={plugin.state}>
                <ItemContent>
                  <ItemTitle>
                    <span>{name}</span> <span className="plugins-version">{plugin.version}</span>
                  </ItemTitle>
                  {plugin.source?.kind === "github" && (
                    <ItemDescription>
                      {plugin.bundled ? `${labels.bundled} · ` : null}
                      <a className="plugins-link" href={plugin.source.url} target="_blank" rel="noreferrer"
                        onClick={event => {
                          if (isTauri() && plugin.source?.kind === "github") {
                            event.preventDefault();
                            openRepo(plugin.source.repository);
                          }
                        }}>
                        GitHub: {plugin.source.repository}@{plugin.source.tag}
                      </a>
                    </ItemDescription>
                  )}
                  {note ? <ItemDescription>{note}</ItemDescription> : null}
                  {plugin.problems.length ? (
                    <ul className="plugins-problems" aria-label={labels.problems}>
                      {plugin.problems.map((problem, index) => (
                        <li key={`${problem.code}-${index}`}><code>{problem.code}</code> {problem.detail ?? problem.message ?? ""}</li>
                      ))}
                    </ul>
                  ) : null}
                </ItemContent>
                {plugin.state ? <Badge variant={STATE_BADGES[plugin.state] ?? "outline"}>{stateName(labels, plugin)}</Badge> : null}
                <ItemActions>
                  {showSettings && onOpenSettings && <Button type="button" size="sm" variant="ghost" onClick={() => onOpenSettings(plugin.id)}>
                    {{ zh: "设置", en: "Settings", es: "Ajustes", ja: "設定" }[language]}
                  </Button>}
                  {canToggle ? (
                    <Button type="button" size="sm" variant="outline" disabled={deciding === key || plugin.state === "draining"} onClick={() => void toggle(plugin)}>
                      <BusyIcon busy={deciding === key} dataIcon="inline-start">
                        {canEnable ? <Power aria-hidden="true" data-icon="inline-start" /> : <PowerOff aria-hidden="true" data-icon="inline-start" />}
                      </BusyIcon>
                      {canEnable ? labels.enable : labels.disable}
                    </Button>
                  ) : null}
                  {/* Last, so it lines up across rows whichever actions a plugin has. */}
                  <CollapsibleTrigger asChild>
                    <Button type="button" size="sm" variant="ghost">
                      {detailsLabel}<ChevronDown size={14} aria-hidden="true" data-icon="inline-end" />
                    </Button>
                  </CollapsibleTrigger>
                </ItemActions>
                <CollapsibleContent className="plugins-installed-details">
                  <ItemDescription>{plugin.bundled ? `${labels.bundled} · ${plugin.id}` : plugin.id}</ItemDescription>
                  {plugin.source?.kind === "file" && <ItemDescription>{sourceLabel(plugin.source)}</ItemDescription>}
                  <dl className="plugins-details">
                    {plugin.installedAt ? <div><dt>{labels.installedAt}</dt><dd>{formatDate(plugin.installedAt, language)}</dd></div> : null}
                    {!plugin.bundled ? <div><dt>{labels.signedBy}</dt><dd>{plugin.publisherKey ?? labels.unsigned}</dd></div> : null}
                    {plugin.permissions.length ? <div className="plugins-full-row"><dt>{labels.permissions}</dt><dd>{plugin.permissions.map((item) => permissionName(labels, item.permission)).join(", ")}</dd></div> : null}
                    {contributionGroups(plugin.contributions).map(([point, names]) => (
                      <div key={point}><dt>{contributionName(labels, point)}</dt><dd>{names.join(", ")}</dd></div>
                    ))}
                  </dl>
                  <ItemActions>
                    <Button type="button" size="sm" variant="outline" disabled={deciding === key} onClick={(event) => { uninstallReturn.current = event.currentTarget; setUninstallTarget(plugin); setUninstallOpen(true); }}>
                      <BusyIcon busy={deciding === key} dataIcon="inline-start"><Trash2 aria-hidden="true" data-icon="inline-start" /></BusyIcon>{labels.uninstall}
                    </Button>
                  </ItemActions>
                </CollapsibleContent>
              </Item>
              </Collapsible>
            );
          })}
        </ItemGroup>
      </section>

      {state?.recorded && state.policy ? (
        <section aria-labelledby="plugins-recorded-title" className="plugins-section">
          <header>
            <h2 id="plugins-recorded-title">{labels.recordedTitle}</h2>
            <HelpTip label={labels.recordedHint} name={labels.recordedTitle} />
          </header>
          {state.recorded.length === 0 ? <p className="plugins-muted">{labels.recordedEmpty}</p> : null}
          <ItemGroup>
            {state.recorded.map((record) => {
              const key = `${record.action}:${record.sha256}`;
              return (
                <Item key={key} data-recorded-approval={record.sha256}>
                  <ItemContent>
                    <ItemTitle>{recordName(record)} <Badge variant="secondary">{actionLabel(labels, record.action)}</Badge></ItemTitle>
                    {record.path ? <ItemDescription>{record.path}</ItemDescription> : null}
                    <dl className="plugins-details">
                      <div><dt>{labels.approvedAt}</dt><dd>{formatDate(record.decidedAt, language)}</dd></div>
                      <div><dt>{labels.approvedBy}</dt><dd>{principalName(labels, record.decidedBy)}</dd></div>
                      <div className="plugins-full-row"><dt>{labels.fileHash}</dt><dd className="plugins-hash">{record.sha256}</dd></div>
                    </dl>
                  </ItemContent>
                  <ItemActions>
                    <Button type="button" size="sm" variant={confirmWithdraw === key ? "destructive" : "outline"} disabled={deciding === key}
                      onClick={() => void withdraw(record)} onBlur={() => setConfirmWithdraw((current) => current === key ? null : current)}>
                      <BusyIcon busy={deciding === key} dataIcon="inline-start"><Undo2 aria-hidden="true" data-icon="inline-start" /></BusyIcon>
                      {confirmWithdraw === key ? labels.confirmWithdraw : labels.withdraw}
                    </Button>
                  </ItemActions>
                </Item>
              );
            })}
          </ItemGroup>
          <div className="plugins-trusted">
            <h3>{labels.trustedTitle}<HelpTip label={formatTemplate(labels.trustedHint, { path: state.policy.file.path ?? "approvals.yml" })} name={labels.trustedTitle} /></h3>
            {state.policy.active.trustedModuleDirs.length ? (
              <ul className="plugins-permissions">
                {state.policy.active.trustedModuleDirs.map((dir) => <li key={dir}><span>{dir}</span></li>)}
              </ul>
            ) : <p className="plugins-muted">{labels.trustedEmpty}</p>}
            {state.policy.file.error ? (
              <Alert variant="destructive">
                <TriangleAlert aria-hidden="true" />
                <AlertDescription>{formatTemplate(labels.policyInvalid, { error: state.policy.file.error })}</AlertDescription>
              </Alert>
            ) : state.policy.file.diff?.changed ? (
              <Alert>
                <TriangleAlert aria-hidden="true" />
                <AlertDescription>{labels.policyPending}</AlertDescription>
              </Alert>
            ) : null}
          </div>
        </section>
      ) : null}

      </TabsContent>
      {review ? (
        <InstallWarningDialog
          onOpenRepo={openRepo}
          install={review}
          labels={labels}
          language={language}
          busy={deciding === review.id}
          onAccept={() => void decide(review, true)}
          onReject={() => void decide(review, false)}
          onClose={() => setReview(null)}
        />
      ) : null}

      {/* Uninstalling deletes the package, and a built-in plugin stays removed, so it is confirmed here. */}
      <AlertDialog open={uninstallOpen} onOpenChange={setUninstallOpen}>
        <AlertDialogContent onCloseAutoFocus={(event) => {
          event.preventDefault();
          const back = uninstallReturn.current;
          (back?.isConnected && !back.disabled ? back : installedHeading.current)?.focus();
        }}>
          <AlertDialogHeader>
            <AlertDialogTitle className="[overflow-wrap:anywhere]">{uninstallTarget ? formatTemplate(labels.uninstallConfirmTitle, { name: localizedText(uninstallTarget.displayName, language) || uninstallTarget.id, version: uninstallTarget.version }) : null}</AlertDialogTitle>
            <AlertDialogDescription>{labels.uninstallConfirmBody}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{labels.cancel}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => { if (uninstallTarget) void uninstall(uninstallTarget); }}>{labels.confirmUninstall}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Tabs>
  );
}

/** The install warning (design §16.2). Closing it leaves the install pending. */
function InstallWarningDialog({ install, labels, language, busy, onAccept, onReject, onClose, onOpenRepo }: {
  onOpenRepo: (repository: string) => void;
  install: PluginInstall;
  labels: Labels;
  language: Locale;
  busy: boolean;
  onAccept: () => void;
  onReject: () => void;
  onClose: () => void;
}) {
  const warning: InstallWarning = install.warning;
  const name = localizedText(warning.plugin.displayName, language) || warning.plugin.id;
  const strong = warning.level === "strong";
  const source = warning.source;
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="plugins-warning" data-level={warning.level}>
        <DialogHeader>
          <DialogTitle>{formatTemplate(strong ? labels.warningStrongTitle : labels.warningTitle, { name, version: warning.plugin.version })}</DialogTitle>
          <DialogDescription>{labels.notReviewed}</DialogDescription>
        </DialogHeader>
        <div className="plugins-warning-body" role="region" aria-label={labels.review} tabIndex={0}>
          {warning.notices.filter((notice) => notice.code !== "not_reviewed").map((notice) => (
            <Alert key={notice.code} variant={strong || notice.code === "high_risk" ? "destructive" : "default"}>
              <ShieldAlert aria-hidden="true" />
              <AlertDescription>{noticeText(labels, notice)}</AlertDescription>
            </Alert>
          ))}
          <dl className="plugins-details plugins-warning-details">
            <div><dt>{labels.pluginId}</dt><dd>{warning.plugin.id}</dd></div>
            <div><dt>{labels.version}</dt><dd>{warning.plugin.version}{warning.update ? ` (${formatTemplate(warning.update.direction === "upgrade" ? labels.upgradeFrom : labels.downgradeFrom, { from: warning.update.from })})` : ""}</dd></div>
            <div><dt>{labels.publisher}</dt><dd>{warning.plugin.publisher}</dd></div>
            {warning.plugin.license ? <div><dt>{labels.license}</dt><dd>{warning.plugin.license}</dd></div> : null}
            <div className="plugins-full-row"><dt>{labels.source}</dt><dd>{source.kind === "github" ? (
              <a className="plugins-link" href={source.url} target="_blank" rel="noreferrer"
                onClick={event => {
                  if (isTauri()) {
                    event.preventDefault();
                    onOpenRepo(source.repository);
                  }
                }}>{sourceLabel(source)}</a>
            ) : sourceLabel(source)}</dd></div>
            {source.kind === "github" && source.releaseDate ? <div><dt>{labels.released}</dt><dd>{formatDate(source.releaseDate, language)}</dd></div> : null}
            <div><dt>{labels.signedBy}</dt><dd>{warning.publisherKey ? `${warning.publisherKey.fingerprint} · ${warning.publisherKey.known ? labels.keyKnown : labels.keyNew}` : labels.unsigned}</dd></div>
            <div className="plugins-full-row"><dt>{labels.packageHash}</dt><dd className="plugins-hash">{warning.packageHash}</dd></div>
            {install.origin.kind !== "desktop" ? <div><dt>{labels.requestedByLabel}</dt><dd>{install.origin.label} ({install.origin.kind})</dd></div> : null}
          </dl>
          <h3>{labels.permissions}</h3>
          <ul className="plugins-permissions">
            {warning.permissions.map((item) => (
              <li key={item.permission} data-high-risk={item.highRisk ? "true" : undefined}>
                <span>{permissionName(labels, item.permission)}{item.highRisk ? <Badge variant="destructive">{labels.highRisk}</Badge> : null}</span>
                <span className="plugins-muted">{permissionValue(labels, item)}</span>
              </li>
            ))}
          </ul>
          {warning.terms.some((term) => term.url) ? (
            <>
              <h3>{labels.terms}</h3>
              <ul className="plugins-permissions">
                {warning.terms.filter((term) => term.url).map((term) => (
                  <li key={term.namespace}><span>{term.namespace}</span><a className="plugins-link" href={term.url ?? undefined} target="_blank" rel="noreferrer">{term.url}</a></li>
                ))}
              </ul>
            </>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onReject}>{labels.reject}</Button>
          <Button type="button" variant={strong ? "destructive" : "default"} disabled={busy} onClick={onAccept}>
            <BusyIcon busy={busy} dataIcon="inline-start"><PackageCheck aria-hidden="true" data-icon="inline-start" /></BusyIcon>{labels.accept}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatDate(value: string, language: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(language);
}

function permissionName(labels: Labels, permission: string): string {
  return (labels.permissionNames as Record<string, string>)[permission] ?? permission;
}

function permissionValue(labels: Labels, item: InstallPermission): string {
  const { value } = item;
  if (item.permission === "filesystem") return value === "read-any" ? labels.filesystemReadAny : labels.filesystemScoped;
  if (value === true) return labels.yes;
  if (Array.isArray(value)) return value.map((entry) => typeof entry === "object" && entry ? String((entry as { id?: unknown }).id ?? JSON.stringify(entry)) : String(entry)).join(", ");
  return String(value ?? "");
}

function stateName(labels: Labels, plugin: InstalledPlugin): string {
  if (plugin.state === "disabled" && !plugin.disabled) return labels.states.disabledInProfile;
  return (labels.states as Record<string, string>)[plugin.state ?? ""] ?? plugin.state ?? "";
}

/** Why a plugin is in its state, when the badge alone does not say what to do. */
function stateNote(labels: Labels, plugin: InstalledPlugin): string | null {
  if (plugin.state === "disabled") return plugin.disabled ? null : labels.stateNotes.disabledInProfile;
  if (plugin.state === "incompatible" && plugin.problems.some((problem) => problem.code === "plugin_modified")) return labels.stateNotes.pluginModified;
  return (labels.stateNotes as Record<string, string>)[plugin.state ?? ""] ?? null;
}

/** Contributions by point, in the order they were registered. */
function contributionGroups(contributions: PluginContribution[]): Array<[string, string[]]> {
  const groups = new Map<string, string[]>();
  for (const item of contributions) {
    const names = groups.get(item.point) ?? [];
    names.push(item.name);
    groups.set(item.point, names);
  }
  return [...groups];
}

function contributionName(labels: Labels, point: string): string {
  return (labels.contributionPoints as Record<string, string>)[point] ?? point;
}

/** A recorded approval's file name, or the start of its SHA-256 when no path was kept. */
function recordName(record: RecordedApproval): string {
  return record.path ? record.path.split(/[\\/]/).filter(Boolean).pop() ?? record.path : record.sha256.slice(0, 12);
}

function principalName(labels: Labels, kind: string | null): string {
  if (!kind) return labels.unknownPrincipal;
  return (labels.principals as Record<string, string>)[kind] ?? kind;
}

function actionLabel(labels: Labels, action: string): string {
  return (labels.actions as Record<string, string>)[action] ?? action;
}

function noticeText(labels: Labels, notice: InstallNotice): string {
  const values = { from: notice.from ?? "", to: notice.to ?? "", permissions: (notice.permissions ?? []).join(", ") };
  const template = (labels.notices as Record<string, string>)[notice.code];
  return template ? formatTemplate(template, values) : notice.message;
}
