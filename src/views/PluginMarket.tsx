import { useEffect, useState } from "react";
import { ArrowUpCircle, Check, CloudUpload, Cpu, Download, Github, Layers, MapPinned, PackageCheck, PowerOff, Puzzle, RefreshCw, Search, SearchX, TriangleAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import type { Locale } from "../i18n";
import { type InstalledPlugin, localizedText } from "../lib/kernelApi";
import { type CatalogEntry, bundledCatalog, catalogRepository, fetchCatalog } from "../lib/pluginCatalog";
import type { NetworkConfig } from "../lib/networkProxy";
import "./PluginMarket.css";

type PluginMarketProps = {
  language: Locale;
  network?: NetworkConfig;
  installed: InstalledPlugin[];
  pending: string | null;
  disabled: boolean;
  onInstall: (entry: CatalogEntry) => void;
  onOpenRepo: (repository: string) => void;
};

const categories = ["all", "source", "processing", "transfer", "other"] as const;
const icons = { source: MapPinned, processing: Layers, transfer: CloudUpload, other: Puzzle };

const labels = {
  zh: {
    search: "搜索插件", category: "分类", all: "全部分类", source: "数据源", processing: "数据处理", transfer: "传输", other: "其他",
    index: "插件索引", refresh: "刷新索引", failed: "无法刷新插件索引，当前显示本地清单。",
    empty: "没有匹配的插件", reset: "清除筛选", plugins: "插件",
    install: "安装", update: "更新", bundled: "内置", installed: "已安装", disabled: "已禁用", engine: "引擎组件",
  },
  en: {
    search: "Search plugins", category: "Category", all: "All categories", source: "Sources", processing: "Processing", transfer: "Transfers", other: "Other",
    index: "Plugin index", refresh: "Refresh index", failed: "Couldn't refresh the plugin index. Showing the local catalog.",
    empty: "No matching plugins", reset: "Clear filters", plugins: "Plugins",
    install: "Install", update: "Update", bundled: "Built-in", installed: "Installed", disabled: "Disabled", engine: "Engine",
  },
  es: {
    search: "Buscar complementos", category: "Categoría", all: "Todas las categorías", source: "Fuentes", processing: "Procesamiento", transfer: "Transferencias", other: "Otros",
    index: "Índice de complementos", refresh: "Actualizar índice", failed: "No se pudo actualizar el índice. Se muestra el catálogo local.",
    empty: "No hay coincidencias", reset: "Quitar filtros", plugins: "Complementos",
    install: "Instalar", update: "Actualizar", bundled: "Incluido", installed: "Instalado", disabled: "Desactivado", engine: "Motor",
  },
  ja: {
    search: "プラグインを検索", category: "カテゴリ", all: "すべてのカテゴリ", source: "データソース", processing: "データ処理", transfer: "転送", other: "その他",
    index: "プラグイン索引", refresh: "索引を更新", failed: "索引を更新できませんでした。ローカルの一覧を表示しています。",
    empty: "一致するプラグインがありません", reset: "絞り込みを解除", plugins: "プラグイン",
    install: "インストール", update: "更新", bundled: "組み込み", installed: "インストール済み", disabled: "無効", engine: "エンジン",
  },
} satisfies Record<Locale, Record<string, string>>;

// Never suggest a downgrade or guess how a non-stable build compares.
function newerRelease(version: string, current: string) {
  const stable = /^\d+\.\d+\.\d+$/;
  return stable.test(version) && stable.test(current) && version.localeCompare(current, "en", { numeric: true }) > 0;
}

export function PluginMarket({ language, network, installed, pending, disabled, onInstall, onOpenRepo }: PluginMarketProps) {
  const text = labels[language];
  const [entries, setEntries] = useState(bundledCatalog);
  const [refresh, setRefresh] = useState(0);
  const [sync, setSync] = useState<"pending" | "ready" | "failed">("pending");
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");

  useEffect(() => {
    let cancelled = false;
    setSync("pending");
    fetchCatalog(network).then((result) => {
      if (cancelled) return;
      setEntries(result);
      setSync("ready");
    }, () => {
      if (!cancelled) setSync("failed");
    });
    return () => { cancelled = true; };
  }, [refresh, network]);

  const search = query.trim().toLowerCase();
  const results = entries.filter((entry) => {
    if (category !== "all" && entry.category !== category) return false;
    const values = [entry.id, entry.repository, ...Object.values(entry.name), ...Object.values(entry.description)];
    return !search || values.some(value => value.toLowerCase().includes(search));
  }).sort((a,b) => Number(b.id === "panoone.gsv") - Number(a.id === "panoone.gsv"));
  const locale = language === "zh" ? "zh-CN" : language;

  return (
    <section className="plugin-market" aria-label={text.plugins}>
      <div className="market-toolbar">
        <InputGroup>
          <InputGroupInput type="search" data-catalog-search aria-label={text.search} placeholder={text.search}
            value={query} onChange={event => setQuery(event.target.value)} />
          <InputGroupAddon><Search aria-hidden="true" /></InputGroupAddon>
        </InputGroup>
        <Select value={category} onValueChange={setCategory}>
          <SelectTrigger data-catalog-category aria-label={text.category}><SelectValue /></SelectTrigger>
          <SelectContent>{categories.map(value => <SelectItem key={value} value={value}>{text[value]}</SelectItem>)}</SelectContent>
        </Select>
        <Button type="button" variant="outline" size="icon" data-catalog-refresh disabled={sync === "pending"}
          title={text.refresh} aria-label={text.refresh} onClick={() => setRefresh(value => value + 1)}>
          {sync === "pending" ? <Spinner aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
        </Button>
      </div>
      <div className="market-summary">
        <span role="status">{text.plugins} <span>{results.length} / {entries.length}</span></span>
        <Button type="button" variant="ghost" size="sm" data-catalog-index title={catalogRepository}
          onClick={() => onOpenRepo(catalogRepository)}>
          <Github aria-hidden="true" data-icon="inline-start" />{text.index}
        </Button>
      </div>
      {sync === "failed" && (
        <p className="market-warning" role="status" data-catalog-error>
          <TriangleAlert size={15} aria-hidden="true" />{text.failed}
        </p>
      )}
      {!results.length ? (
        <Empty>
          <EmptyHeader><EmptyMedia variant="icon"><SearchX aria-hidden="true" /></EmptyMedia><EmptyTitle>{text.empty}</EmptyTitle></EmptyHeader>
          {(category !== "all" || search) && (
            <Button type="button" variant="outline" size="sm" data-catalog-reset
              onClick={() => { setQuery(""); setCategory("all"); }}>{text.reset}</Button>
          )}
        </Empty>
      ) : (
        <ul className="market-list">
          {results.map(entry => {
            const Icon = icons[entry.category];
            const matches = installed.filter(plugin => plugin.id === entry.id);
            const current = matches.find(plugin => plugin.state !== "inactive") ?? matches[0];
            const inactive = current?.disabled || current?.state === "disabled";
            const engine = entry.id === "panoone.ops-core";
            const canInstall = !engine && !inactive && matches.every(plugin => newerRelease(entry.version, plugin.version));
            const StateIcon = engine ? Cpu : inactive ? PowerOff : current?.bundled ? PackageCheck : Check;
            const state = engine ? text.engine : inactive ? text.disabled : current?.bundled ? text.bundled : text.installed;
            return (
              <li key={entry.id} data-catalog-id={entry.id} data-category={entry.category}>
                <span className="market-icon"><Icon size={19} aria-hidden="true" /></span>
                <div className="market-info">
                  <div className="market-title">
                    <h3>{localizedText(entry.name, locale)}</h3>
                    <span className="market-version">v{entry.version}</span>
                    <Badge variant="outline">{text[entry.category]}</Badge>
                    {entry.id === "panoone.gsv" && !current && (
                      <Badge variant="secondary">{{ zh: "推荐", en: "Recommended", es: "Recomendado", ja: "おすすめ" }[language]}</Badge>
                    )}
                  </div>
                  <p>{localizedText(entry.description, locale)}</p>
                  <Button type="button" size="sm" variant="link" data-catalog-repo onClick={() => onOpenRepo(entry.repository)}>
                    <Github aria-hidden="true" data-icon="inline-start" /><span>{entry.repository}</span>
                  </Button>
                </div>
                <div className="market-actions">
                  {(engine || current) && (
                    <span className="market-state">
                      <StateIcon aria-hidden="true" size={15} />{state}
                      {current && current.version !== entry.version && <span className="market-version">v{current.version}</span>}
                    </span>
                  )}
                  {canInstall && (
                    <Button type="button" size="sm" data-catalog-install disabled={pending !== null || disabled}
                      aria-busy={pending === entry.id} onClick={() => onInstall(entry)}>
                      {pending === entry.id ? <Spinner data-icon="inline-start" aria-hidden="true" />
                        : current ? <ArrowUpCircle aria-hidden="true" data-icon="inline-start" /> : <Download aria-hidden="true" data-icon="inline-start" />}
                      {current ? text.update : text.install}
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
