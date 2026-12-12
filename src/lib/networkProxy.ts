import { invoke, isTauri } from "./invoke";

export type NetworkConfig = { mode: "auto" | "manual" | "direct"; url: string };
export const defaultNetworkConfig: NetworkConfig = { mode: "auto", url: "" };

export async function resolveNetworkProxy(config: NetworkConfig | undefined): Promise<string | null> {
  const settings = config ?? defaultNetworkConfig;
  if (isTauri()) return (await invoke<{ proxyUrl: string | null }>("resolve_network_proxy", { config: settings })).proxyUrl;
  if (settings.mode === "direct") return null;
  if (settings.mode === "manual") {
    const url = new URL(settings.url);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("代理地址无效");
    return url.href.replace(/\/$/, "");
  }
  const response = await fetch("/v1/network/proxy");
  if (!response.ok) throw new Error("无法读取服务的自动代理配置");
  return (await response.json()).proxyUrl;
}
