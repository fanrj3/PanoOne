import { invoke, isTauri } from "../lib/invoke";
import { ArrowUpRight, CheckCircle2, Globe2, LoaderCircle, Monitor, Network, RefreshCcw, Settings2, XCircle } from "lucide-react";
import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { TurningIcon } from "../components/feedback/LoadingStates";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemFooter, ItemGroup, ItemMedia, ItemTitle } from "@/components/ui/item";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { Locale } from "../i18n";
import type { JobConfig } from "../lib/appStorage";
import { defaultNetworkConfig, resolveNetworkProxy, type NetworkConfig } from "../lib/networkProxy";
import "./NetworkProxySettings.css";

type NetworkResult = { provider: string; ok: boolean; status?: number; error?: string };
type ProxyResolution = { key: string; url: string | null; error: string };

export function NetworkProxySettings({ config, language, onSetConfig }: {
  config: JobConfig;
  language: Locale;
  onSetConfig: Dispatch<SetStateAction<JobConfig>>;
}) {
  const network = config.network ?? defaultNetworkConfig;
  const networkKey = JSON.stringify([network.mode, network.url]);
  const [resolvedProxy, setResolvedProxy] = useState<ProxyResolution | null>(null);
  const [networkError, setNetworkError] = useState("");
  const [networkBusy, setNetworkBusy] = useState(false);
  const [networkResults, setNetworkResults] = useState<NetworkResult[]>([]);
  const networkText = (zh: string, en: string, es: string, ja: string) => ({ zh, en, es, ja })[language];
  const resolution = resolvedProxy?.key === networkKey ? resolvedProxy : null;
  const resolving = resolution === null;
  const modes = [
    {
      value: "auto", icon: Monitor,
      label: networkText("自动检测", "Automatic", "Automático", "自動検出"),
      description: networkText("使用系统或环境中的代理配置。", "Use the system or environment proxy configuration.", "Usa el proxy del sistema o del entorno.", "システムまたは環境のプロキシ設定を使用します。"),
    },
    {
      value: "manual", icon: Settings2,
      label: networkText("手动设置", "Manual", "Manual", "手動設定"),
      description: networkText("使用指定的 HTTP 或 HTTPS 代理地址。", "Use a specified HTTP or HTTPS proxy URL.", "Usa una dirección de proxy HTTP o HTTPS.", "指定した HTTP または HTTPS プロキシを使用します。"),
    },
    {
      value: "direct", icon: ArrowUpRight,
      label: networkText("直接连接", "Direct", "Conexión directa", "直接接続"),
      description: networkText("直接连接 Google、Mapillary 等来源。", "Connect directly to providers such as Google and Mapillary.", "Conecta directamente con Google, Mapillary y otros proveedores.", "Google、Mapillary などの取得元に直接接続します。"),
    },
  ] as const;

  useEffect(() => {
    let disposed = false;
    setNetworkResults([]);
    setNetworkError("");
    resolveNetworkProxy({ mode: network.mode, url: network.url }).then(
      (url) => { if (!disposed) setResolvedProxy({ key: networkKey, url, error: "" }); },
      (error) => { if (!disposed) setResolvedProxy({ key: networkKey, url: null, error: String(error) }); },
    );
    return () => { disposed = true; };
  }, [network.mode, network.url, networkKey]);

  function updateNetwork(patch: Partial<NetworkConfig>) {
    setNetworkResults([]);
    setNetworkError("");
    onSetConfig((current) => ({ ...current, network: { ...(current.network ?? defaultNetworkConfig), ...patch } }));
  }

  async function checkNetwork() {
    setNetworkBusy(true);
    setNetworkResults([]);
    setNetworkError("");
    try {
      const result = await invoke<{ proxyUrl: string | null; results: NetworkResult[] }>("check_network_connections", { config: network });
      setResolvedProxy({ key: networkKey, url: result.proxyUrl, error: "" });
      setNetworkResults(result.results);
    } catch (error) {
      setNetworkError(String(error));
    } finally {
      setNetworkBusy(false);
    }
  }

  return (
    <section className="network-proxy-panel" aria-labelledby="network-proxy-heading">
      <div className="profile-selector-head">
        <span aria-hidden="true"><Network size={16} /></span>
        <div>
          <h2 id="network-proxy-heading">{networkText("网络代理", "Network proxy", "Proxy de red", "ネットワークプロキシ")}</h2>
          <p>{networkText("插件市场、Google、Mapillary 和本机工作节点共用此配置。", "Shared by the plugin marketplace, Google, Mapillary and local workers.", "El mercado de complementos, Google, Mapillary y los trabajadores locales usan esta configuración.", "プラグインマーケット、Google、Mapillary、ローカル Worker 共通の設定です。")}</p>
        </div>
      </div>
      <div className="network-proxy-controls">
        <ToggleGroup type="single" variant="outline" className="network-proxy-modes"
          aria-label={networkText("代理模式", "Proxy mode", "Modo de proxy", "プロキシモード")}
          value={network.mode} disabled={networkBusy}
          onValueChange={(value) => { if (value) updateNetwork({ mode: value as NetworkConfig["mode"] }); }}>
          {modes.map(({ value, icon: Icon, label }) => (
            <ToggleGroupItem key={value} value={value}><Icon size={15} aria-hidden="true" />{label}</ToggleGroupItem>
          ))}
        </ToggleGroup>
        <p className="network-proxy-description">{modes.find((mode) => mode.value === network.mode)?.description}</p>
        {network.mode === "manual" && (
          <Field className="network-proxy-address" data-invalid={!!resolution?.error} data-disabled={networkBusy}>
            <FieldLabel htmlFor="network-proxy-url">{networkText("代理地址", "Proxy URL", "Dirección del proxy", "プロキシ URL")}</FieldLabel>
            <Input id="network-proxy-url" type="url" value={network.url} placeholder={"http://127.0.0.1:7897"}
              autoComplete="off" spellCheck={false} disabled={networkBusy}
              aria-invalid={!!resolution?.error} aria-describedby="network-proxy-url-help"
              onChange={(event) => updateNetwork({ url: event.target.value })} />
            <FieldDescription id="network-proxy-url-help">
              {networkText("填写完整地址，包括协议、主机和端口。", "Enter the full URL, including protocol, host and port.", "Incluye el protocolo, el servidor y el puerto.", "プロトコル、ホスト、ポートを含む完全な URL を入力してください。")}
            </FieldDescription>
          </Field>
        )}
        <Item className="network-proxy-status" aria-live="polite" aria-busy={resolving || networkBusy}>
            <ItemMedia variant="icon">
              {resolving ? <LoaderCircle className="animate-spin" size={16} aria-hidden="true" />
                : resolution.error ? <XCircle size={16} aria-hidden="true" /> : <Globe2 size={16} aria-hidden="true" />}
            </ItemMedia>
            <ItemContent className="network-proxy-route">
                <ItemTitle>{networkText("当前连接", "Current connection", "Conexión actual", "現在の接続")}</ItemTitle>
                <ItemDescription className="network-proxy-value">{resolving
                  ? networkText("正在读取代理配置…", "Resolving proxy…", "Consultando el proxy…", "プロキシ設定を確認中…")
                  : resolution.error || resolution.url || networkText("直接连接", "Direct connection", "Conexión directa", "直接接続")}</ItemDescription>
            </ItemContent>
            <ItemActions>
            <Button type="button" variant="outline" size="sm" disabled={networkBusy || resolving || !isTauri() || !!resolution?.error}
              onClick={() => void checkNetwork()}>
              <TurningIcon turning={networkBusy}><RefreshCcw size={14} /></TurningIcon>
              {networkText("检查连接", "Check connections", "Comprobar conexión", "接続を確認")}
            </Button>
            </ItemActions>
          {(networkError || networkResults.length > 0) && <ItemFooter className="network-proxy-feedback">
          {networkError && <FieldError className="network-proxy-error"><XCircle size={15} aria-hidden="true" /><span>
            <span className="block">{networkText("无法执行连接检查。请检查代理设置后重试。", "Connection check could not run. Check the proxy settings and try again.", "No se pudo comprobar la conexión. Revisa el proxy y vuelve a intentarlo.", "接続を確認できませんでした。プロキシ設定を確認して再試行してください。")}</span>
            <span className="block text-muted-foreground">{networkError}</span>
          </span></FieldError>}
          {networkResults.length > 0 && (
            <ItemGroup className="network-proxy-results">
              {networkResults.map((result) => (
                <Item role="listitem" key={result.provider} size="sm" data-state={result.ok ? "success" : "error"}>
                  <ItemMedia variant="icon">
                  {result.ok ? <CheckCircle2 size={15} aria-hidden="true" /> : <XCircle size={15} aria-hidden="true" />}
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>{result.provider === "google" ? "Google" : result.provider === "mapillary" ? "Mapillary" : result.provider}</ItemTitle>
                    {(result.status || result.error) && <ItemDescription className="network-proxy-result-detail">{result.status ? `HTTP ${result.status}` : result.error}</ItemDescription>}
                  </ItemContent>
                  <ItemActions><Badge variant={result.ok ? "secondary" : "destructive"}>{result.ok ? networkText("连接成功", "Connected", "Conectado", "接続成功") : networkText("连接失败", "Failed", "Error de conexión", "接続失敗")}</Badge></ItemActions>
                </Item>
              ))}
            </ItemGroup>
          )}
          </ItemFooter>}
        </Item>
        <p className="network-proxy-description">{isTauri()
          ? networkText("新批次会保存当前代理地址。", "New batches save the current proxy URL.", "Los lotes nuevos guardan la dirección del proxy actual.", "新しいバッチに現在のプロキシ URL が保存されます。")
          : networkText("连接检查可在桌面应用中使用。", "Connection checks are available in the desktop app.", "La comprobación de conexión está disponible en la aplicación de escritorio.", "接続確認はデスクトップアプリで利用できます。")}</p>
      </div>
    </section>
  );
}
