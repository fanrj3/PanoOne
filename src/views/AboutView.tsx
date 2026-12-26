import { invoke, isTauri } from "../lib/invoke";
import { Activity, BookOpen, Bot, Check, ChevronDown, Copy, Download, Earth, FileJson, Github, RefreshCw, RotateCcw, Star, Tags, TriangleAlert, X } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import panoramaLogoUrl from "../assets/panorama-logo.png";
import type { I18nResource, Locale } from "../i18n";
import appPackage from "../../package.json";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Item, ItemActions, ItemContent, ItemDescription, ItemFooter, ItemGroup, ItemMedia, ItemSeparator, ItemTitle } from "@/components/ui/item";
import { Spinner } from "@/components/ui/spinner";
import { BusyIcon, TurningIcon } from "../components/feedback/LoadingStates";
import { useDelayedFlag } from "../hooks/useDelayedFlag";
import { Textarea } from "@/components/ui/textarea";
import { checkForUpdates, installAvailableUpdate, updateRuntimeStore } from "../controllers/updateController";
import { writeClipboardText } from "../lib/clipboard";
import { formatTemplate } from "../lib/uiFormatters";
import "./AboutView.css";
import { HelpFaq } from "./HelpFaq";
import { manualCopyStore } from "../lib/manualCopy";
import { beginFirstPanoramaTour, createTourProject } from "../lib/onboarding";
import { rememberRecentProject } from "../lib/recentProjects";
import { isWebRuntime } from "../lib/webRuntime";
import { openProjectLink, projectRepository, type ProjectLink } from "../lib/projectLinks";

const starDismissedKey = "panoone.about.starDismissed.v1";

type AppVersionInfo = { name: string; version: string; buildId: string };
let appVersionPromise: Promise<AppVersionInfo> | null = null;

function loadAppVersion() {
  if (!isTauri()) return Promise.resolve({ name: "PanoOne", version: appPackage.version, buildId: "" });
  if (!appVersionPromise) {
    appVersionPromise = invoke<AppVersionInfo>("get_app_version").then((version) => {
      if (!version.version) throw new Error("Installed version is missing");
      return version;
    }).catch((error) => {
      appVersionPromise = null;
      throw error;
    });
  }
  return appVersionPromise;
}

function currentPlatform() {
  if (navigator.userAgent.includes("Windows")) return "Windows";
  if (navigator.userAgent.includes("Macintosh")) return "macOS";
  if (navigator.userAgent.includes("Linux")) return "Linux";
  return navigator.platform;
}

const firstDownloadGuideText = {
  zh: { title: "首次下载引导", description: "在纽约一个街区走一遍采集、处理和下载。会新建一个示例项目。", action: "重新开始", failed: "无法开始引导" },
  en: { title: "First-download guide", description: "Walk through collection, processing and download for one block in New York. It creates a new sample project.", action: "Start again", failed: "Couldn't start the guide" },
  es: { title: "Guía de primera descarga", description: "Recorre la recopilación, el procesamiento y la descarga en una manzana de Nueva York. Crea un proyecto de ejemplo nuevo.", action: "Empezar de nuevo", failed: "No se pudo iniciar la guía" },
  ja: { title: "最初のダウンロードガイド", description: "ニューヨークの 1 街区で取得、処理、ダウンロードを一通り試します。新しいサンプルプロジェクトを作成します。", action: "もう一度始める", failed: "ガイドを開始できませんでした" },
} satisfies Record<Locale, { title: string; description: string; action: string; failed: string }>;

export type AboutViewProps = {
  aboutLabels: I18nResource["about"];
  commonLabels: I18nResource["common"];
  language: Locale;
  onShowToast: (tone: "success" | "error", title: string, description?: string) => void;
  onPreloadActivity: () => void;
  onOpenDiagnostics: () => void;
  onPreloadAIIntegration: () => void;
  onOpenAIIntegration: () => void;
};

export function AboutView({
  aboutLabels,
  commonLabels,
  language,
  onShowToast,
  onPreloadActivity,
  onOpenDiagnostics,
  onPreloadAIIntegration,
  onOpenAIIntegration,
}: AboutViewProps) {
  const desktop = isTauri();
  // The first-download tour runs in a new sample project on the desktop Kernel
  // (docs/design/first-panorama-onboarding.md §8); the main window switches to it.
  const canRestartGuide = desktop && !isWebRuntime();
  const [restartingGuide, setRestartingGuide] = useState(false);
  async function restartFirstDownloadGuide() {
    if (restartingGuide) return;
    setRestartingGuide(true);
    try {
      const projectDir = await createTourProject(language);
      rememberRecentProject(projectDir);
      beginFirstPanoramaTour(projectDir);
      await invoke("show_main_window", { mode: "project", projectDir });
    } catch (reason) {
      onShowToast("error", firstDownloadGuideText[language].failed, reason instanceof Error ? reason.message : String(reason));
    } finally {
      setRestartingGuide(false);
    }
  }
  const [appVersion, setAppVersion] = useState<AppVersionInfo | null>(null);
  const [versionLoading, setVersionLoading] = useState(true);
  const versionLoadingShown = useDelayedFlag(versionLoading);
  const [versionFailed, setVersionFailed] = useState(false);
  const [versionRequest, setVersionRequest] = useState(0);
  const [copyState, setCopyState] = useState<"" | "copied" | "error">("");
  const [starDismissed, setStarDismissed] = useState(() => {
    try { return localStorage.getItem(starDismissedKey) === "1"; }
    catch { return false; }
  });
  const updateSnapshot = useSyncExternalStore(updateRuntimeStore.subscribe, updateRuntimeStore.getSnapshot);
  const updateState = updateSnapshot.state;
  const availableVersion = updateSnapshot.version;
  const updateBusy = updateState === "checking" || updateState === "installing";
  const platform = currentPlatform();

  function dismissStar() {
    setStarDismissed(true);
    try { localStorage.setItem(starDismissedKey, "1"); }
    catch { /* Storage may be unavailable in a private browser session. */ }
  }

  async function openLink(target: ProjectLink) {
    try { await openProjectLink(target, language); }
    catch { onShowToast("error", target === "documentation" ? aboutLabels.documentationFailed : aboutLabels.githubLinkFailed); }
  }

  useEffect(() => {
    let cancelled = false;
    setVersionLoading(true);
    setVersionFailed(false);
    setCopyState("");
    void loadAppVersion().then((version) => {
      if (!cancelled) setAppVersion(version);
    }).catch(() => {
      if (!cancelled) {
        setAppVersion(null);
        setVersionFailed(true);
      }
    }).finally(() => {
      if (!cancelled) setVersionLoading(false);
    });
    return () => { cancelled = true; };
  }, [versionRequest]);

  const updateStatus = !desktop
    ? aboutLabels.updateUnavailablePreview
    : updateState === "current" || updateState === "unpublished"
      ? (updateState === "unpublished" ? aboutLabels.noStableRelease : aboutLabels.upToDate)
      : updateState === "checking"
        ? aboutLabels.checkingForUpdates
        : updateState === "installing"
          ? updateSnapshot.phase === "installing"
            ? aboutLabels.installingUpdate
            : formatTemplate(aboutLabels.downloadingUpdate, { percent: String(updateSnapshot.percent) })
          : updateState !== "error" && availableVersion
            ? aboutLabels.updateAvailable + " " + availableVersion
            : "";
  const updateErrorTitle = updateSnapshot.errorStage === "downloading"
    ? aboutLabels.downloadFailed
    : updateSnapshot.errorStage === "installing" ? aboutLabels.installFailed : aboutLabels.updateFailed;
  const updateErrorHint = updateSnapshot.errorStage === "downloading"
    ? aboutLabels.updateDownloadHint
    : updateSnapshot.errorStage === "installing" ? aboutLabels.updateInstallHint : aboutLabels.updateCheckHint;
  const updateActionLabel = updateState === "checking"
    ? aboutLabels.checkingForUpdates
    : updateState === "installing"
      ? updateSnapshot.phase === "installing" ? aboutLabels.installingUpdate : formatTemplate(aboutLabels.downloadingUpdate, { percent: String(updateSnapshot.percent) })
      : updateState === "error"
        ? availableVersion && updateSnapshot.errorStage === "downloading"
          ? aboutLabels.retryDownload
          : availableVersion && updateSnapshot.errorStage === "installing" ? aboutLabels.retryInstall : aboutLabels.retryCheck
        : availableVersion ? aboutLabels.installUpdate : aboutLabels.checkForUpdates;
  const lastCheckedTime = updateSnapshot.checkedAtMillis > 0
    ? new Intl.DateTimeFormat(language === "zh" ? "zh-CN" : language, { dateStyle: "medium", timeStyle: "short" }).format(updateSnapshot.checkedAtMillis)
    : "";

  async function handleUpdate() {
    if (!desktop || updateBusy) return;
    if (availableVersion && updateSnapshot.errorStage !== "checking") await installAvailableUpdate();
    else await checkForUpdates("manual");
  }

  async function copyVersion() {
    if (!appVersion || versionLoading) return;
    setCopyState("");
    const versionText = [
      commonLabels.appName,
      (desktop ? aboutLabels.desktopVersion : aboutLabels.browserPreview) + ": " + appVersion.version,
      aboutLabels.buildId + ": " + (appVersion.buildId || aboutLabels.noBuildId),
      aboutLabels.platform + ": " + platform + (desktop ? "" : " (" + aboutLabels.browserPreview + ")"),
    ].join("\n");
    try {
      await writeClipboardText(versionText);
      setCopyState("copied");
      onShowToast("success", aboutLabels.versionCopied, aboutLabels.versionCopiedDescription);
    } catch {
      // The failure stays next to the button, and the text opens for manual copying.
      setCopyState("error");
      // Named for what it holds; the failure is already said beside the button.
      manualCopyStore.show({ title: aboutLabels.copyVersionInfo, value: versionText });
    }
  }

  return (
    <div className="about-workbench about-layout" data-view-transition>
      <section className="about-project" aria-labelledby="about-identity-title">
        <Item className="about-identity">
          <ItemMedia variant="image"><img src={panoramaLogoUrl} alt="" aria-hidden="true" /></ItemMedia>
          <ItemContent>
            <ItemTitle id="about-identity-title" role="heading" aria-level={2}>{commonLabels.appName}</ItemTitle>
            <ItemDescription>{aboutLabels.summary}</ItemDescription>
          </ItemContent>
          <ItemActions>
            <Button type="button" variant="ghost" size="sm" disabled={!appVersion || versionLoading} onClick={() => void copyVersion()}>
              {copyState === "copied" ? <Check aria-hidden="true" data-icon="inline-start" /> : <Copy aria-hidden="true" data-icon="inline-start" />}
              {aboutLabels.copyVersionInfo}
            </Button>
          </ItemActions>
          <span className="sr-only" role="status" aria-atomic="true">
            {copyState === "copied" ? aboutLabels.versionCopied : copyState === "error" ? aboutLabels.copyVersionFailedHint : ""}
          </span>
          <ItemFooter className="about-version-state">
            <dl className="about-version-details" aria-hidden={!appVersion || versionLoading}>
              <div><dt>{desktop ? aboutLabels.desktopVersion : aboutLabels.browserPreview}</dt><dd>{appVersion?.version || "—"}</dd></div>
              <div><dt>{aboutLabels.buildId}</dt><dd className="about-build-id">{appVersion?.buildId || aboutLabels.noBuildId}</dd></div>
              <div><dt>{aboutLabels.platform}</dt><dd>{platform}</dd></div>
            </dl>
            {versionLoadingShown && versionLoading ? <ItemDescription role="status"><Spinner aria-hidden="true" /> {aboutLabels.loadingVersion}</ItemDescription> : null}
            {desktop && <Alert variant="destructive" className="about-version-error" aria-hidden={!versionFailed}>
              <TriangleAlert aria-hidden="true" />
              <AlertTitle>{aboutLabels.versionReadFailed}</AlertTitle>
              <AlertDescription>
                <p>{aboutLabels.versionReadFailedHint}</p>
                <Button type="button" variant="outline" size="sm" disabled={!versionFailed} onClick={() => setVersionRequest((value) => value + 1)}>
                  <RefreshCw aria-hidden="true" data-icon="inline-start" />{aboutLabels.retryVersion}
                </Button>
              </AlertDescription>
            </Alert>}
          </ItemFooter>
          <div className="about-project-links">
            <Button type="button" size="sm" variant="ghost" onClick={() => void openLink("repository")}>
              <Github aria-hidden="true" data-icon="inline-start" />{projectRepository}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => void openLink("releases")}>
              <Tags aria-hidden="true" data-icon="inline-start" />{aboutLabels.releases}
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => void openLink("documentation")}>
              <BookOpen aria-hidden="true" data-icon="inline-start" />{aboutLabels.documentation}
            </Button>
          </div>
          {!starDismissed && (
            <div className="about-star">
              <Star className="about-star-icon" size={18} fill="currentColor" aria-hidden="true" />
              <span>{aboutLabels.starInvitation}</span>
              <Button type="button" size="sm" variant="outline" onClick={() => void openLink("repository")}>
                <Github aria-hidden="true" data-icon="inline-start" />{aboutLabels.starAction}
              </Button>
              <Button type="button" variant="ghost" size="icon-sm"
                aria-label={aboutLabels.dismissStar} title={aboutLabels.dismissStar} onClick={dismissStar}>
                <X aria-hidden="true" />
              </Button>
            </div>
          )}
        </Item>
      </section>

      <Item className="about-update" size="sm" aria-busy={updateBusy}>
        <ItemMedia variant="icon"><RefreshCw aria-hidden="true" /></ItemMedia>
        <ItemContent>
          <ItemTitle role="heading" aria-level={2}>{aboutLabels.updateTitle}</ItemTitle>
          {!desktop && <ItemDescription>{updateStatus}</ItemDescription>}
          {desktop ? (
            <ItemDescription>
              {lastCheckedTime ? (
                <time dateTime={new Date(updateSnapshot.checkedAtMillis).toISOString()}>
                  {formatTemplate(aboutLabels.lastChecked, { time: lastCheckedTime })}
                </time>
              ) : aboutLabels.neverChecked}
            </ItemDescription>
          ) : null}
        </ItemContent>
        <ItemActions>
          <Button type="button" size="sm" variant={availableVersion ? "default" : "outline"} disabled={!desktop || updateBusy} onClick={() => void handleUpdate()}>
            {availableVersion
              ? <BusyIcon busy={updateBusy} dataIcon="inline-start"><Download aria-hidden="true" data-icon="inline-start" /></BusyIcon>
              : <TurningIcon turning={updateBusy}><RefreshCw aria-hidden="true" data-icon="inline-start" /></TurningIcon>}
            {updateActionLabel}
          </Button>
        </ItemActions>
        {desktop && <ItemFooter className="about-update-feedback">
          <ItemDescription role="status" aria-atomic="true" data-state={updateState}>{updateStatus}</ItemDescription>
          <div className="about-update-problem" aria-hidden={updateState !== "error"}>
            <strong role={updateState === "error" ? "alert" : undefined}>{updateErrorTitle}</strong>
            <Popover key={updateState === "error" ? "error" : "idle"}>
              <PopoverTrigger asChild>
                <Button type="button" size="sm" variant="ghost" disabled={updateState !== "error"}>
                  {aboutLabels.updateDetails}<ChevronDown aria-hidden="true" data-icon="inline-end" />
                </Button>
              </PopoverTrigger>
              {updateState === "error" && <PopoverContent align="end" className="about-update-details" aria-label={aboutLabels.updateDetails}>
                <p>{updateErrorHint}</p>
                {updateSnapshot.error && <Textarea className="about-error-details" readOnly value={updateSnapshot.error} aria-label={aboutLabels.updateDetails} />}
                <Button type="button" size="sm" variant="outline" onPointerEnter={onPreloadActivity} onFocus={onPreloadActivity} onClick={onOpenDiagnostics}>
                  <Activity aria-hidden="true" data-icon="inline-start" />{aboutLabels.openDiagnostics}
                </Button>
              </PopoverContent>}
            </Popover>
          </div>
        </ItemFooter>}
      </Item>

      <ItemGroup className="about-links">
        <Item size="sm">
          <ItemMedia variant="icon"><FileJson aria-hidden="true" /></ItemMedia>
          <ItemContent>
            <ItemTitle role="heading" aria-level={2}>{aboutLabels.supportTitle}</ItemTitle>
            <ItemDescription>{aboutLabels.supportDescription}</ItemDescription>
          </ItemContent>
          <ItemActions>
            <Button type="button" variant="outline" size="sm" onPointerEnter={onPreloadActivity} onFocus={onPreloadActivity} onClick={onOpenDiagnostics}>
              <Activity aria-hidden="true" data-icon="inline-start" />{aboutLabels.openDiagnostics}
            </Button>
          </ItemActions>
        </Item>
        <ItemSeparator />
        <Item size="sm">
          <ItemMedia variant="icon"><Bot aria-hidden="true" /></ItemMedia>
          <ItemContent>
            <ItemTitle role="heading" aria-level={2}>{aboutLabels.mcpTitle}</ItemTitle>
            <ItemDescription>{aboutLabels.mcpDescription}</ItemDescription>
          </ItemContent>
          <ItemActions>
            <Button type="button" variant="outline" size="sm" onPointerEnter={onPreloadAIIntegration} onFocus={onPreloadAIIntegration} onClick={onOpenAIIntegration}>
              <Bot aria-hidden="true" data-icon="inline-start" />{aboutLabels.mcpLink}
            </Button>
          </ItemActions>
        </Item>
        {canRestartGuide ? <>
          <ItemSeparator />
          <Item size="sm">
            <ItemMedia variant="icon"><Earth aria-hidden="true" /></ItemMedia>
            <ItemContent>
              <ItemTitle role="heading" aria-level={2}>{firstDownloadGuideText[language].title}</ItemTitle>
              <ItemDescription>{firstDownloadGuideText[language].description}</ItemDescription>
            </ItemContent>
            <ItemActions>
              <Button type="button" variant="outline" size="sm" disabled={restartingGuide} onClick={() => void restartFirstDownloadGuide()}>
                {restartingGuide ? <Spinner data-icon="inline-start" aria-hidden="true" /> : <RotateCcw aria-hidden="true" data-icon="inline-start" />}{firstDownloadGuideText[language].action}
              </Button>
            </ItemActions>
          </Item>
        </> : null}
      </ItemGroup>
      <HelpFaq page="about" language={language} />
    </div>
  );
}
