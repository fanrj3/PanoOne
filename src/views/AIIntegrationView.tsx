import { Fragment, useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Bot, Check, ChevronDown, ClipboardCheck, Copy, Download, FolderKanban, ListChecks, Network, RefreshCw, ScanLine, Terminal, TriangleAlert, Wrench } from "lucide-react";
import type { Locale } from "../i18n";
import { invoke, isTauri } from "../lib/invoke";
import { writeClipboardText } from "../lib/clipboard";
import { createMcpAgentPrompt, createMcpConfiguration, type McpConfigurationFormat, type McpIntegrationStatus } from "../lib/mcpIntegration";
import type { AgentWorkspaceContext } from "../lib/agentChat";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemSeparator, ItemTitle } from "@/components/ui/item";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AgentChatView, AgentSettingsView } from "./AgentChatView";

export type AIIntegrationViewProps = { language: Locale; workspaceContext?: AgentWorkspaceContext; navigation?: ReactNode; onOpenActivity?: () => void };

const clientNames = { claude: "Claude", cursor: "Cursor", codex: "Codex", opencode: "OpenCode", dsh: "DSH" } as const;
const claudeClientNames = { desktop: "Claude Desktop", code: "Claude Code" } as const;

export function AIIntegrationView({ language, workspaceContext, navigation, onOpenActivity }: AIIntegrationViewProps) {
  const text = (zh: string, en: string, es: string, ja: string) => ({ zh, en, es, ja }[language]);
  const pageId = useId();
  const [tab, setTab] = useState(() => { try { const value = sessionStorage.getItem("panoone.agent.tab"); return value === "chat" || value === "connection" || value === "settings" ? value : "chat"; } catch { return "chat"; } });
  const [visited, setVisited] = useState<Set<string>>(() => new Set([tab]));
  const changeTab = useCallback((value: string) => {
    setTab(value);
    try { sessionStorage.setItem("panoone.agent.tab", value); } catch {}
    setVisited(previous => new Set([...previous, value]));
  }, []);
  const openTab = (value: "chat" | "settings" | "connection") => {
    changeTab(value);
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-agent-page-id="${pageId}"] ${value === "chat" ? "#agent-draft" : `[data-agent-destination="${value}"]`}`)?.focus());
  };
  return <Tabs value={tab} onValueChange={changeTab} className="agent-page min-w-0" data-agent-page-id={pageId}>
    {tab !== "chat" ? <div className="agent-page-navigation">{navigation}<TabsList variant="line" aria-label={text("Agent 页面", "Agent pages", "Páginas del agente", "エージェントのページ")} className="agent-page-tabs">
      <TabsTrigger value="chat" data-agent-destination="chat">{text("对话", "Chat", "Chat", "チャット")}</TabsTrigger>
      <TabsTrigger value="connection" data-agent-destination="connection">{text("MCP 接入", "MCP connection", "Conexión MCP", "MCP 接続")}</TabsTrigger>
      <TabsTrigger value="settings" data-agent-destination="settings">{text("设置", "Settings", "Ajustes", "設定")}</TabsTrigger>
    </TabsList></div> : null}
    <TabsContent value="connection" forceMount className="agent-page-content agent-page-scroll min-w-0 data-[state=inactive]:hidden">{visited.has("connection") ? <McpConnectionView language={language} onOpenChat={() => openTab("chat")} /> : null}</TabsContent>
    <TabsContent value="chat" forceMount role="region" aria-labelledby={undefined} aria-label={text("Agent 对话", "Agent conversation", "Conversación con el agente", "エージェントとの会話")} className="agent-page-content min-w-0 data-[state=inactive]:hidden">{visited.has("chat") ? <AgentChatView active={tab === "chat"} language={language} navigation={navigation} workspaceContext={workspaceContext} onOpenActivity={onOpenActivity} onOpenConnection={() => openTab("connection")} onOpenSettings={() => openTab("settings")} /> : null}</TabsContent>
    <TabsContent value="settings" forceMount className="agent-page-content agent-page-scroll min-w-0 data-[state=inactive]:hidden">{visited.has("settings") ? <AgentSettingsView language={language} onOpenChat={() => openTab("chat")} /> : null}</TabsContent>
  </Tabs>;
}

function McpConnectionView({ language, onOpenChat }: { language: Locale; onOpenChat: () => void }) {
  const text = (zh: string, en: string, es: string, ja: string) => ({ zh, en, es, ja }[language]);
  const desktop = isTauri();
  const [status, setStatus] = useState<McpIntegrationStatus | null>(null);
  const [loading, setLoading] = useState(desktop);
  const [error, setError] = useState("");
  const [format, setFormat] = useState<McpConfigurationFormat>("claude");
  const [copyResult, setCopyResult] = useState<{ value: string; state: "copied" | "error" } | null>(null);
  const requestId = useRef(0);
  const copyId = useRef(0);

  const refresh = useCallback(async () => {
    if (!desktop) return;
    const id = ++requestId.current;
    ++copyId.current;
    setLoading(true);
    setError("");
    setCopyResult(null);
    try {
      const next = await invoke<McpIntegrationStatus>("get_mcp_integration_status");
      if (id === requestId.current) setStatus(next);
    } catch (reason) {
      if (id === requestId.current) {
        setStatus(null);
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [desktop]);

  useEffect(() => {
    void refresh();
    return () => {
      ++requestId.current;
      ++copyId.current;
    };
  }, [refresh]);

  async function copy(value: string) {
    const id = ++copyId.current;
    setCopyResult(null);
    try {
      await writeClipboardText(value);
      if (id === copyId.current) setCopyResult({ value, state: "copied" });
    } catch {
      if (id === copyId.current) setCopyResult({ value, state: "error" });
    }
  }

  const canCopy = !!status?.ready && !loading && !error;
  const configuration = canCopy ? createMcpConfiguration(status, format) : "";
  const commandLabel = status?.platform === "windows" ? "PowerShell" : text("Shell 命令", "Shell command", "Comando de shell", "シェルコマンド");
  const formatLabel = { ...clientNames, command: commandLabel }[format];
  const copyFeedback = copyResult?.state === "copied"
    ? text("已复制", "Copied", "Copiado", "コピーしました")
    : copyResult?.state === "error"
      ? text("复制失败。请选中文本手动复制，或重试。", "Copy failed. Select the text to copy manually, or try again.", "No se pudo copiar. Selecciona el texto para copiarlo manualmente, o inténtalo de nuevo.", "コピーできませんでした。テキストを選択して手動でコピーするか、再試行してください。")
      : "";
  const configHint = format === "claude"
    ? text("Claude Desktop：在设置 → 开发者中编辑 claude_desktop_config.json。Claude Code：项目根目录的 .mcp.json。均使用 mcpServers JSON。", "Claude Desktop: edit claude_desktop_config.json from Settings → Developer. Claude Code: .mcp.json in your project root. Both use mcpServers JSON.", "Claude Desktop: edita claude_desktop_config.json desde Ajustes → Desarrollador. Claude Code: .mcp.json en la raíz del proyecto. Ambos usan JSON mcpServers.", "Claude Desktop：設定 → 開発者から claude_desktop_config.json を編集。Claude Code：プロジェクト直下の .mcp.json。どちらも mcpServers JSON を使います。")
    : format === "cursor"
      ? text("合并到 .cursor/mcp.json 或 Cursor 的全局 MCP 配置。", "Merge into .cursor/mcp.json or Cursor's global MCP configuration.", "Combina esto con .cursor/mcp.json o la configuración MCP global de Cursor.", ".cursor/mcp.json または Cursor のグローバル MCP 設定に追加します。")
      : format === "codex"
        ? text("合并到 ~/.codex/config.toml。", "Merge into ~/.codex/config.toml.", "Combina esto con ~/.codex/config.toml.", "~/.codex/config.toml に追加します。")
        : format === "opencode"
          ? text("OpenCode 2.x 使用 ~/.config/opencode/opencode.json；这是官方 `opencode mcp add` 生成的 mcp.servers 结构。", "OpenCode 2.x uses ~/.config/opencode/opencode.json; this is the mcp.servers shape produced by the official `opencode mcp add` command.", "OpenCode 2.x usa ~/.config/opencode/opencode.json; es la estructura mcp.servers que genera el comando oficial `opencode mcp add`.", "OpenCode 2.x は ~/.config/opencode/opencode.json を使います。公式 `opencode mcp add` が生成する mcp.servers 形式です。")
          : format === "dsh"
            ? text("DSH 使用 profile 的 patch YAML；将此段放入你的 profile patch（默认 ~/.dsh/cordis.patch.yml），然后重启 profile。", "DSH uses a profile patch YAML; place this block in your profile patch (usually ~/.dsh/cordis.patch.yml), then restart the profile.", "DSH usa un YAML de parche del perfil; coloca este bloque en el parche del perfil (normalmente ~/.dsh/cordis.patch.yml) y reinicia el perfil.", "DSH はプロファイル patch YAML を使います。通常は ~/.dsh/cordis.patch.yml に追加してプロファイルを再起動します。")
        : text("这是内置 stdio 服务的启动命令。通常由 MCP 客户端管理这个进程。", "This launches the bundled stdio server. The MCP client normally manages this process.", "Esto inicia el servidor stdio incluido. Normalmente el cliente MCP administra este proceso.", "内蔵 stdio サーバーの起動コマンドです。通常、このプロセスは MCP クライアントが管理します。");
  const statusLabel = !desktop
    ? text("需要桌面应用", "Desktop app required", "Requiere la aplicación de escritorio", "デスクトップアプリが必要です")
    : loading
      ? text("检查中", "Checking", "Comprobando", "確認中")
      : error
        ? text("检查失败", "Check failed", "Error al comprobar", "確認に失敗しました")
        : status?.ready
          ? text("内置资源就绪", "Bundled resources ready", "Recursos incluidos disponibles", "内蔵リソースの準備完了")
          : text("内置资源缺失", "Bundled resources missing", "Faltan recursos incluidos", "内蔵リソースが見つかりません");
  const toolGroups = [
    { icon: FolderKanban, title: text("项目与元信息", "Projects and metadata", "Proyectos y metadatos", "プロジェクトとメタデータ"), description: text("项目、元信息和下载清单。", "Projects, metadata, and download inputs.", "Proyectos, metadatos y listas de descarga.", "プロジェクト、メタデータ、ダウンロード一覧。"), names: ["panoon_project_create", "panoon_project_list", "panoon_project_open", "panoon_project_import", "panoon_project_operations", "panoon_project_process", "panoon_project_prepare_download"] },
    { icon: Network, title: text("网络与代理", "Network and proxy", "Red y proxy", "ネットワークとプロキシ"), description: text("出站代理和 Google / Mapillary 连接。", "Outbound proxy and Google / Mapillary connectivity.", "Proxy de salida y conexión con Google / Mapillary.", "送信プロキシと Google / Mapillary 接続。"), names: ["panoon_network_status"] },
    { icon: ListChecks, title: text("状态与节点", "Status and workers", "Estado y nodos", "状態とワーカー"), description: text("服务、任务和工作节点。", "Services, jobs, and workers.", "Servicios, tareas y nodos.", "サービス、ジョブ、ワーカー。"), names: ["panoon_status", "panoon_jobs", "panoon_workers", "panoon_start_worker", "panoon_stop_worker"] },
    { icon: ScanLine, title: text("区域采集", "Area collection", "Recopilación por área", "エリア収集"), description: text("多边形内的 PanoID 采集。", "PanoID collection inside polygons.", "Recopilación de PanoID en polígonos.", "ポリゴン内の PanoID 収集。"), names: ["panoon_area_scan", "panoon_mapillary_scan", "panoon_scan_status", "panoon_area_status", "panoon_area_result", "panoon_area_cancel"] },
    { icon: Download, title: text("图像下载", "Image downloads", "Descarga de imágenes", "画像のダウンロード"), description: text("提交、跟踪、暂停和继续图像任务。", "Queue, track, pause, and resume image jobs.", "Inicia, sigue, pausa y reanuda las descargas.", "画像ジョブの開始・追跡・一時停止・再開。"), names: ["panoon_download", "panoon_job_status", "panoon_pause_job", "panoon_resume_job", "panoon_cancel_job", "panoon_wait"] },
    {
      icon: Wrench,
      title: text("元信息处理", "Metadata processing", "Procesamiento de metadatos", "メタデータ処理"),
      description: text(
        "读取已有处理模块，根据需求组织和执行处理流程。支持让 Agent 读取内置开发指引，编写自定义模块、验证参数、预览结果并保存新的结果版本。",
        "Read existing processing modules and organize and run workflows for your requirements. An agent can read the bundled development guides, write custom modules, validate parameters, preview results, and save a new result revision.",
        "Consulta los módulos existentes y organiza y ejecuta flujos según tus necesidades. Un agente puede leer las guías de desarrollo incluidas, escribir módulos personalizados, validar parámetros, previsualizar resultados y guardar una nueva revisión.",
        "既存の処理モジュールを確認し、要件に応じて処理フローを構成・実行します。Agent は内蔵の開発ガイドを読み、カスタムモジュールの作成、パラメーター検証、結果のプレビュー、新しい結果リビジョンの保存を行えます。",
      ),
      names: [
        "metadata_catalog", "metadata_inspect", "metadata_validate", "metadata_preview",
        "metadata_process", "metadata_import", "metadata_export", "metadata_extension_install",
        "metadata_extension_list", "metadata_extension_validate", "metadata_job_status", "metadata_cancel",
        "metadata_flow_import", "metadata_flow_export", "metadata_desktop_contexts", "metadata_desktop_flow_get",
        "metadata_desktop_flow_apply", "metadata_desktop_request_status",
      ],
    },
  ];
  const knownTools = new Set(toolGroups.flatMap(group => group.names));
  const tools = status?.tools ?? [];
  const otherTools = tools.filter(name => !knownTools.has(name));
  const readinessPrompt = { title: text("先检查运行状态", "Check readiness first", "Comprueba el estado primero", "最初に実行状態を確認"), value: text("使用 PanoOne 检查服务状态、可用节点和最近下载任务。先汇报当前可用的能力，不要启动新任务。", "Use PanoOne to check service status, available workers, and recent download jobs. Report what is available without starting a new task.", "Usa PanoOne para comprobar el servicio, los nodos disponibles y las descargas recientes. Informa de lo disponible sin iniciar una tarea nueva.", "PanoOne でサービスの状態、利用可能なワーカー、最近のダウンロードジョブを確認してください。新しいタスクを開始せず、利用できる機能を報告してください。") };
  const agentConnectionPrompt = canCopy ? createMcpAgentPrompt(status, language) : "";
  const prompts = [
    { title: text("创建研究项目", "Create a research project", "Crea un proyecto de investigación", "研究プロジェクトを作成"), value: text("使用 PanoOne 创建原生研究项目。先确定项目目录、名称与数据来源，检查实际代理连接，再按我提供的范围采集元信息并导入项目。查询内置处理操作，完成我要求的筛选和抽样，生成下载清单；确认输出目录和图片规格后提交下载并跟踪结果。", "Use PanoOne to create a native research project. Establish its directory, name, and provider, check the effective network route, then collect metadata in the area I supply and import it. Query built-in operations, apply my filters and sample, and prepare a download input. Confirm the output and image settings before downloading and tracking results.", "Crea un proyecto nativo de PanoOne. Define su carpeta, nombre y proveedor, comprueba la red y recopila e importa los metadatos del área indicada. Consulta las operaciones, aplica los filtros y la muestra solicitados y prepara la lista. Confirma la salida y los ajustes antes de descargar y seguir los resultados.", "PanoOne の研究プロジェクトを作成してください。保存先・名前・データ元を決めて実際の接続を確認し、指定範囲のメタデータを収集して取り込みます。組込み操作を確認し、指定した絞込みと抽出後に一覧を準備してください。出力先と画像設定を確認して取得し、結果を追跡してください。") },
    { title: text("按区域采集 PanoID", "Collect PanoIDs by area", "Recopila PanoID por área", "エリアごとに PanoID を収集"), value: text("使用 PanoOne 采集我提供的多边形内的 Google 街景 PanoID。先与我确认范围，完成后汇报数量和结果。", "Use PanoOne to collect Google Street View PanoIDs inside the polygon I provide. Confirm the area with me first, then report the count and results when complete.", "Usa PanoOne para recopilar PanoID de Google Street View dentro del polígono que proporcione. Confirma primero el área conmigo y luego informa de la cantidad y los resultados.", "指定するポリゴン内の Google ストリートビュー PanoID を PanoOne で収集してください。最初に範囲を確認し、完了後に件数と結果を報告してください。") },
    { title: text("下载并跟踪进度", "Download and track progress", "Descarga y sigue el progreso", "ダウンロードと進捗確認"), value: text("使用 PanoOne 下载我提供的 PanoID。提交前与我确认数量、输出目录和图片规格，再跟踪任务进度并汇报失败项。", "Use PanoOne to download the PanoIDs I provide. Confirm the count, output directory, and image settings with me before submitting, then track progress and report failures.", "Usa PanoOne para descargar los PanoID que proporcione. Confirma conmigo la cantidad, la carpeta de salida y los ajustes antes de iniciar; después sigue el progreso e informa de los errores.", "指定する PanoID の画像を PanoOne で取得してください。開始前に件数、出力先、画像設定を確認し、その後は進捗を追跡して失敗した項目を報告してください。") },
  ];

  return (
    <div className="ai-integration-workbench grid min-w-0 gap-6 py-2" data-view-transition>
      <Item variant="outline" className="min-w-0 items-start">
        <ItemMedia variant="icon"><Bot aria-hidden="true" /></ItemMedia>
        <ItemContent className="min-w-0">
          <ItemTitle role="heading" aria-level={2} className="line-clamp-none">{text("在外部客户端使用 PanoOne", "Use PanoOne in an external client", "Usa PanoOne en un cliente externo", "外部クライアントで PanoOne を使う")}</ItemTitle>
          <ItemDescription>{text("PanoOne 内对话会自动接入 MCP；外部客户端在此连接。", "Built-in chat connects to MCP automatically. Connect external clients here.", "El chat integrado usa MCP automáticamente. Conecta clientes externos aquí.", "内蔵チャットは MCP に自動接続します。外部クライアントはここで設定します。")}</ItemDescription>
          <div><Button type="button" variant="outline" size="sm" onClick={onOpenChat}>{text("去内置对话", "Open built-in chat", "Abrir chat integrado", "内蔵チャットを開く")}</Button></div>
          <div role="status" aria-live="polite" className="flex flex-wrap items-center gap-2 pt-1">
            <Badge variant={error || status && !status.ready ? "destructive" : "secondary"} className="text-[12px]">
              {loading ? <Spinner data-icon="inline-start" aria-hidden="true" /> : status?.ready ? <Check data-icon="inline-start" aria-hidden="true" /> : null}{statusLabel}
            </Badge>
            {status ? <Badge variant="outline" className="text-[12px]">{status.transport} · MCP {status.mcpVersion}</Badge> : null}
          </div>
          {!desktop ? <ItemDescription>{text("请在桌面应用中查看本机配置。浏览器预览无法读取安装路径。", "Open the desktop app to view this machine's configuration. Browser previews cannot read the installation path.", "Abre la aplicación de escritorio para ver la configuración de este equipo. La vista del navegador no puede leer la ruta de instalación.", "この端末の設定はデスクトップアプリで確認してください。ブラウザーではインストール先を取得できません。")}</ItemDescription> : null}
          {error ? <ItemDescription role="alert" className="line-clamp-none break-words">{text("无法检查内置资源，请重试。", "Could not check bundled resources. Try again.", "No se pudieron comprobar los recursos incluidos. Inténtalo de nuevo.", "内蔵リソースを確認できませんでした。再試行してください。")} {error}</ItemDescription> : null}
          {status && !status.ready ? <ItemDescription role="alert" className="line-clamp-none break-words"><TriangleAlert className="mr-1 inline size-4" aria-hidden="true" />{text("缺少资源：", "Missing resources: ", "Faltan recursos: ", "不足しているリソース: ")}{status.missing.join(" · ") || text("请重新安装完整的 PanoOne。", "Reinstall the complete PanoOne app.", "Reinstala la aplicación completa de PanoOne.", "PanoOne の完全版を再インストールしてください。")}</ItemDescription> : null}
        </ItemContent>
        <ItemActions className="basis-full sm:basis-auto">
          <Button type="button" variant="outline" size="sm" disabled={!desktop || loading} onClick={() => void refresh()}><RefreshCw aria-hidden="true" />{error ? text("重试", "Retry", "Reintentar", "再試行") : text("刷新", "Refresh", "Actualizar", "更新")}</Button>
        </ItemActions>
      </Item>

      <Card className="min-w-0" data-mcp-connection>
        <CardHeader>
          <CardTitle role="heading" aria-level={2}>{text("连接外部 Agent", "Connect an external agent", "Conecta un agente externo", "外部エージェントを接続")}</CardTitle>
          <CardDescription>{text("复制给 Claude、Codex、OpenCode 或 DSH，按提示完成配置与只读检查。", "Copy to Claude, Codex, OpenCode, or DSH for setup and a read-only check.", "Copia en Claude, Codex, OpenCode o DSH para configurar y comprobar la conexión.", "Claude、Codex、OpenCode、DSH に貼り付け、設定と読み取りチェックを行います。")}</CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup>
            <section className="grid min-w-0 gap-3" aria-label={text("连接提示词", "Connection prompt", "Instrucción de conexión", "接続プロンプト")}>
              <div className="flex flex-wrap items-center gap-3">
                <Button type="button" className="max-w-full whitespace-normal" disabled={!canCopy} onClick={() => void copy(agentConnectionPrompt)}><Copy aria-hidden="true" />{text("复制连接提示词", "Copy connection prompt", "Copiar instrucción de conexión", "接続プロンプトをコピー")}</Button>
                <p className="text-sm text-muted-foreground empty:sr-only" role="status" aria-live="polite">{copyResult?.value === agentConnectionPrompt && agentConnectionPrompt ? copyFeedback : null}</p>
              </div>
            </section>
            <Collapsible data-mcp-details>
<CollapsibleTrigger asChild><Button type="button" variant="outline" size="sm"><ChevronDown aria-hidden="true" />{text("配置与帮助", "Setup and help", "Configuración y ayuda", "設定とヘルプ")}</Button></CollapsibleTrigger>
<CollapsibleContent className="pt-4"><Tabs defaultValue="manual" className="min-w-0">
<TabsList variant="line" aria-label={text("MCP 配置详情", "MCP setup details", "Detalles de MCP", "MCP 設定の詳細")} className="max-w-full flex-wrap h-auto">
<TabsTrigger value="manual"><Terminal aria-hidden="true" />{text("配置", "Setup", "Configurar", "設定")}</TabsTrigger>
<TabsTrigger value="check"><ClipboardCheck aria-hidden="true" />{text("检查", "Check", "Comprobar", "確認")}</TabsTrigger>
<TabsTrigger value="help"><Wrench aria-hidden="true" />{text("帮助", "Help", "Ayuda", "ヘルプ")}</TabsTrigger>
<TabsTrigger value="prompt"><Copy aria-hidden="true" />{text("提示词", "Prompt", "Instrucción", "プロンプト")}</TabsTrigger>
</TabsList>
<TabsContent value="prompt" className="min-w-0 pt-3"><Textarea id="mcp-agent-connection-prompt" aria-label={text("连接提示词", "Connection prompt", "Instrucción de conexión", "接続プロンプト")} readOnly spellCheck={false} value={agentConnectionPrompt} rows={6} className="max-h-56 min-w-0 resize-y font-mono text-[12px]" placeholder={loading ? text("正在读取本机配置…", "Reading this machine’s configuration…", "Leyendo la configuración del equipo…", "この端末の設定を読み込み中…") : text("内置资源就绪后显示连接提示词。", "The connection prompt appears when bundled resources are ready.", "La instrucción aparece cuando los recursos incluidos están disponibles.", "内蔵リソースの準備ができると接続プロンプトを表示します。")} /></TabsContent>
<TabsContent value="manual" className="min-w-0 pt-3"><FieldGroup>
            <ol className="grid list-decimal gap-1 pl-5 text-sm sm:grid-cols-2 sm:gap-x-8">
              <li>{text("选择客户端格式。", "Choose your client format.", "Elige el formato de tu cliente.", "クライアントの形式を選びます。")}</li>
              <li>{text("复制并合并配置，保留已有内容。", "Copy and merge; keep existing settings.", "Copia y combina; conserva los ajustes existentes.", "既存の設定を残して追加します。")}</li>
              <li>{text("在客户端中启用或重新加载 PanoOne。", "Enable or reload PanoOne in the client.", "Activa o recarga PanoOne en el cliente.", "クライアントで PanoOne を有効化・再読み込みします。")}</li>
              <li>{text("在客户端运行下方的只读检查。", "Run the read-only check below in the client.", "Ejecuta la comprobación de solo lectura en el cliente.", "下の読み取り専用チェックをクライアントで実行します。")}</li>
            </ol>
            <Field>
              <FieldLabel htmlFor="mcp-configuration-format">{text("配置格式", "Configuration format", "Formato de configuración", "設定形式")}</FieldLabel>
              <Select value={String(format)} onValueChange={(value) => { setFormat(value as McpConfigurationFormat); ++copyId.current; setCopyResult(null); }}><SelectTrigger id="mcp-configuration-format" className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>
                {Object.entries(clientNames).map(([value, label]) => <SelectItem key={value} value={String(value)}>{label}</SelectItem>)}
                <SelectItem value={"command"}>{commandLabel}</SelectItem>
              </SelectGroup></SelectContent></Select>
              <FieldDescription>{configHint}</FieldDescription>
            </Field>
            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" disabled={!canCopy} onClick={() => void copy(configuration)}><Copy aria-hidden="true" />{text("复制配置", "Copy configuration", "Copiar configuración", "設定をコピー")}</Button>
              <p className="text-sm text-muted-foreground" role="status" aria-live="polite">{copyResult?.value === configuration ? copyFeedback : ""}</p>
            </div>
            <Field>
              <FieldLabel htmlFor="mcp-client-configuration">{text(`${formatLabel} 配置`, `${formatLabel} configuration`, `Configuración de ${formatLabel}`, `${formatLabel} の設定`)}</FieldLabel>
              <Textarea id="mcp-client-configuration" readOnly spellCheck={false} value={configuration} rows={4} className="max-h-48 min-w-0 resize-y font-mono text-[12px]" placeholder={loading ? text("正在读取本机配置…", "Reading this machine's configuration…", "Leyendo la configuración del equipo…", "この端末の設定を読み込み中…") : text("内置资源就绪后显示本机配置。", "This machine's configuration appears when bundled resources are ready.", "La configuración aparecerá cuando los recursos incluidos estén disponibles.", "内蔵リソースの準備ができると、この端末の設定が表示されます。")} />
              <FieldDescription>{text("客户端使用内置运行时，不需要安装 Node.js。本地服务会自动启动或复用。路径来自当前可执行文件；空格和中文属于真实目录名，请保留，不要额外添加引号。移动软件后请重新复制配置。", "The client uses the bundled runtime; Node.js does not need to be installed. The local service starts or is reused automatically. The path comes from the running executable; keep spaces and Unicode intact without adding quotes. Copy the configuration again after moving the app.", "El cliente usa el entorno incluido; no necesitas instalar Node.js. El servicio local se inicia o reutiliza automáticamente. La ruta procede del ejecutable actual; conserva espacios y Unicode sin añadir comillas. Vuelve a copiar la configuración si mueves la aplicación.", "内蔵ランタイムを使うため、Node.js は不要です。ローカルサービスは自動起動・再利用されます。パスは実行中のファイルから取得されます。空白と Unicode を保持し、引用符を追加しません。アプリ移動後は設定を再コピーしてください。")}</FieldDescription>
            </Field>

              </FieldGroup></TabsContent>
<TabsContent value="check" className="min-w-0 pt-3">
                <Item className="min-w-0 flex-col items-stretch sm:flex-row sm:items-start">
                  <ItemContent className="min-w-0">
                    <ItemTitle className="line-clamp-none">{readinessPrompt.title}</ItemTitle>
                    <ItemDescription className="line-clamp-none break-words">{text("客户端启用后，粘贴此提示词确认工具可用。只读取状态，不启动任务；本页无法检测客户端连接。", "After enabling PanoOne, paste this prompt in the client to check its tools. It reads status without starting a task; this page cannot detect the client connection.", "Tras activar PanoOne, pega esta instrucción en el cliente para comprobar las herramientas. Solo consulta el estado; esta página no detecta la conexión del cliente.", "有効化後、このプロンプトをクライアントに貼り付けてツールを確認します。状態の読み取りだけでタスクを開始しません。このページでは接続を検出できません。")}</ItemDescription>
                    <ItemDescription className="line-clamp-none break-words">{readinessPrompt.value}</ItemDescription>
                    <ItemDescription role="status" aria-live="polite" className="empty:sr-only">{copyResult?.value === readinessPrompt.value ? copyFeedback : null}</ItemDescription>
                  </ItemContent>
                  <ItemActions className="flex-wrap"><Button type="button" variant="outline" size="sm" disabled={!canCopy} aria-label={text("复制只读检查", "Copy read-only check", "Copiar comprobación", "読み取りチェックをコピー")} onClick={() => void copy(readinessPrompt.value)}><Copy aria-hidden="true" />{text("复制只读检查", "Copy read-only check", "Copiar comprobación", "読み取りチェックをコピー")}</Button></ItemActions>
                </Item>
              </TabsContent>
<TabsContent value="help" className="min-w-0 pt-3 [&_[data-slot=item-description]]:line-clamp-none">
                <ItemGroup className="pt-3">
                  <Item size="sm"><ItemContent className="min-w-0"><ItemTitle>{claudeClientNames.desktop}</ItemTitle><ItemDescription>{text("从设置 → 开发者 → 编辑配置打开文件。Windows：", "Open Settings → Developer → Edit Config. Windows: ", "Abre Ajustes → Desarrollador → Editar configuración. Windows: ", "設定 → 開発者 → 設定を編集から開きます。Windows：")}<code className="break-all text-[12px]">%APPDATA%\Claude\claude_desktop_config.json</code>{text("；macOS：", "; macOS: ", "; macOS: ", "、macOS：")}<code className="break-all text-[12px]">~/Library/Application Support/Claude/claude_desktop_config.json</code>{text("。保存后重启 Claude Desktop。", ". Save, then restart Claude Desktop.", ". Guarda y reinicia Claude Desktop.", "。保存後、Claude Desktop を再起動します。")}</ItemDescription></ItemContent></Item>
                  <Item size="sm"><ItemContent className="min-w-0"><ItemTitle>{claudeClientNames.code}</ItemTitle><ItemDescription>{text("在项目根目录的 .mcp.json 中合并 mcpServers 下的 panoone 条目。在该项目重开 Claude Code，按客户端提示批准此项目的 MCP 配置，并用 /mcp 确认 PanoOne。", "Merge the panoone entry under mcpServers in your project-root .mcp.json. Reopen Claude Code in that project, approve the project MCP configuration when prompted, and check PanoOne with /mcp.", "Combina la entrada panoone en mcpServers del .mcp.json de la raíz del proyecto. Reabre Claude Code allí, aprueba la configuración MCP del proyecto cuando se solicite y comprueba PanoOne con /mcp.", "プロジェクト直下の .mcp.json の mcpServers に panoone を追加します。そのプロジェクトで Claude Code を開き直し、表示される MCP 設定の承認後、/mcp で PanoOne を確認します。")}</ItemDescription></ItemContent></Item>
                  <Item size="sm"><ItemContent className="min-w-0"><ItemTitle>{clientNames.cursor}</ItemTitle><ItemDescription>{text("项目配置使用 .cursor/mcp.json；全局配置使用 ~/.cursor/mcp.json。在已有 mcpServers 中合并 panoone，保存后在 Cursor 的 MCP 设置中启用或重新加载 PanoOne。", "Use .cursor/mcp.json for the project or ~/.cursor/mcp.json globally. Merge panoone into the existing mcpServers object, save, then enable or reload PanoOne in Cursor's MCP settings.", "Usa .cursor/mcp.json para el proyecto o ~/.cursor/mcp.json globalmente. Combina panoone en el objeto mcpServers existente, guarda y activa o recarga PanoOne en los ajustes MCP de Cursor.", "プロジェクトは .cursor/mcp.json、全体設定は ~/.cursor/mcp.json を使います。既存の mcpServers に panoone を追加して保存し、Cursor の MCP 設定で有効化・再読み込みします。")}</ItemDescription></ItemContent></Item>
                  <Item size="sm"><ItemContent className="min-w-0"><ItemTitle>{clientNames.codex}</ItemTitle><ItemDescription>{text("在 ~/.codex/config.toml 中合并 [mcp_servers.panoone] TOML 段，保留其它设置；如果该段已存在，更新该段，不要重复添加。重新打开 Codex，并在客户端检查 PanoOne 工具与授权。", "Merge the [mcp_servers.panoone] TOML section into ~/.codex/config.toml, preserving other settings. Update an existing section instead of adding it twice. Reopen Codex and check the PanoOne tools and permissions in the client.", "Combina la sección TOML [mcp_servers.panoone] en ~/.codex/config.toml y conserva los demás ajustes. Actualiza la sección existente en vez de duplicarla. Reabre Codex y comprueba las herramientas y los permisos de PanoOne en el cliente.", "~/.codex/config.toml に [mcp_servers.panoone] TOML セクションを追加し、他の設定を残します。既存のセクションは重複追加せず更新します。Codex を開き直し、ツールと権限を確認します。")}</ItemDescription></ItemContent></Item>
                  <Item size="sm"><ItemContent className="min-w-0"><ItemTitle>{clientNames.opencode}</ItemTitle><ItemDescription>{text("使用 OpenCode 2.x 的 `opencode mcp add panoone --global -- <命令> <参数>`，或将 OpenCode 配置格式复制到 ~/.config/opencode/opencode.json。Windows 路径包含空格时保留 JSON 字符串，不要手动再加一层引号。", "Use OpenCode 2.x with `opencode mcp add panoone --global -- <command> <args>`, or merge the OpenCode format into ~/.config/opencode/opencode.json. Keep Windows paths as JSON strings; do not add another layer of quotes.", "Usa OpenCode 2.x con `opencode mcp add panoone --global -- <comando> <args>` o combina el formato OpenCode en ~/.config/opencode/opencode.json. Conserva las rutas de Windows como cadenas JSON; no añadas otra capa de comillas.", "OpenCode 2.x では `opencode mcp add panoone --global -- <command> <args>` を使うか、OpenCode 形式を ~/.config/opencode/opencode.json に統合します。Windows パスは JSON 文字列のままにし、さらに引用符を追加しません。")}</ItemDescription></ItemContent></Item>
                  <Item size="sm"><ItemContent className="min-w-0"><ItemTitle>{clientNames.dsh}</ItemTitle><ItemDescription>{text("DSH（DeepSeek Harness）使用 dsh-mcp-client 的 profile patch YAML。将 DSH 配置格式复制到 profile patch（通常 ~/.dsh/cordis.patch.yml），不要把 YAML 粘贴到 JSON 文件；保持 command、args 和 env 的原始字符串。", "DSH (DeepSeek Harness) uses the dsh-mcp-client profile patch YAML. Put the DSH format in your profile patch (usually ~/.dsh/cordis.patch.yml), not in a JSON file; preserve command, args, and env strings exactly.", "DSH (DeepSeek Harness) usa YAML de parche de perfil con dsh-mcp-client. Coloca el formato DSH en el parche del perfil (normalmente ~/.dsh/cordis.patch.yml), no en un archivo JSON; conserva exactamente command, args y env.", "DSH（DeepSeek Harness）は dsh-mcp-client のプロファイル patch YAML を使います。DSH 形式は通常 ~/.dsh/cordis.patch.yml に置き、JSON ファイルには貼り付けません。command、args、env の文字列をそのまま保持します。")}</ItemDescription></ItemContent></Item>
                  <Item size="sm"><ItemContent className="min-w-0"><ItemTitle>{text("合并配置与连接排错", "Merge settings and recover a connection", "Combinar ajustes y recuperar la conexión", "設定の追加と接続の問題解決")}</ItemTitle><ItemDescription>{text("按所选格式合并配置：Claude/Cursor 使用 mcpServers，OpenCode 使用 mcp.servers，DSH 使用 profile patch YAML。保留其他服务器及设置，检查语法和路径转义。PowerShell / Shell 仅为 stdio 启动命令，通常由客户端管理进程。", "Merge using the selected format: Claude/Cursor use mcpServers, OpenCode uses mcp.servers, and DSH uses profile patch YAML. Keep other servers and settings, and check syntax and path escaping. PowerShell / Shell is the stdio launch command; the client normally manages that process.", "Combina el formato elegido: Claude/Cursor usan mcpServers, OpenCode usa mcp.servers y DSH usa YAML de parche de perfil. Conserva otros servidores y ajustes, y revisa la sintaxis y los escapes. PowerShell / Shell es el comando stdio; el cliente gestiona ese proceso.", "選択した形式で統合します。Claude/Cursor は mcpServers、OpenCode は mcp.servers、DSH は profile patch YAML を使います。他の設定を保持し、構文とパスのエスケープを確認します。PowerShell / Shell は stdio 起動コマンドで、通常はクライアントが管理します。")}</ItemDescription><ItemDescription>{text("资源就绪只说明内置文件与运行时可用。客户端连接失败时，在客户端检查配置文件、可执行文件路径和错误输出。无需另外安装 Node.js；客户端负责模型及凭据。", "Resources ready means the bundled files and runtime are available. If the client fails to connect, check its configuration file, executable path and error output there. No separate Node.js installation is required; the client supplies the model and credentials.", "Los recursos disponibles indican que los archivos y el entorno incluidos están listos. Si el cliente no conecta, revisa allí su archivo de configuración, la ruta ejecutable y los errores. No se necesita instalar Node.js; el cliente aporta el modelo y las credenciales.", "リソースの準備完了は、内蔵ファイルとランタイムが利用可能という意味です。接続に失敗した場合は、クライアントの設定ファイル、実行パス、エラーを確認してください。Node.js の追加インストールは不要で、モデルと認証情報はクライアントが提供します。")}</ItemDescription></ItemContent></Item>
                </ItemGroup>
              </TabsContent>
            {status ? <div className="grid min-w-0 gap-4 sm:grid-cols-2">
              <Field><FieldLabel htmlFor="mcp-service-url">{text("本地服务地址", "Local service address", "Dirección del servicio local", "ローカルサービスのアドレス")}</FieldLabel><Input id="mcp-service-url" readOnly value={status.serviceUrl} /></Field>
              <Field><FieldLabel htmlFor="mcp-bundled-runtime">{text("内置运行时", "Bundled runtime", "Entorno incluido", "内蔵ランタイム")}</FieldLabel><Input id="mcp-bundled-runtime" readOnly value={`Node.js ${status.nodeVersion} · PanoOne ${status.appVersion}`} /></Field>
            </div> : null}
</Tabs></CollapsibleContent></Collapsible>
          </FieldGroup>
        </CardContent>
      </Card>

      <section className="min-w-0" aria-labelledby="mcp-tools-title">
        <Item size="sm"><ItemMedia variant="icon"><Wrench aria-hidden="true" /></ItemMedia><ItemContent><ItemTitle id="mcp-tools-title" role="heading" aria-level={2}>{text("可用工具", "Available tools", "Herramientas disponibles", "利用可能なツール")}</ItemTitle><ItemDescription>{text("以下能力来自内置 MCP。此页面只展示配置和示例。", "These capabilities come from the bundled MCP. This page shows configuration and examples.", "Estas capacidades pertenecen al MCP incluido. Esta página muestra configuración y ejemplos.", "内蔵 MCP が提供する機能です。このページには設定と使用例を表示します。")}</ItemDescription></ItemContent></Item>
        <ItemGroup>
          {toolGroups.map((group, index) => {
            const names = tools.filter(name => group.names.includes(name));
            const GroupIcon = group.icon;
            return names.length ? <Fragment key={group.names[0]}>{index > 0 ? <ItemSeparator /> : null}<Item size="sm" data-mcp-tool-group><ItemMedia variant="icon"><GroupIcon aria-hidden="true" /></ItemMedia><ItemContent className="min-w-0"><ItemTitle>{group.title}</ItemTitle><ItemDescription className="line-clamp-none break-words">{group.description}</ItemDescription></ItemContent><ItemActions><Badge variant="outline">{names.length}</Badge></ItemActions></Item></Fragment> : null;
          })}
          {otherTools.length ? <Item size="sm"><ItemMedia variant="icon"><Terminal aria-hidden="true" /></ItemMedia><ItemContent className="min-w-0"><ItemTitle>{text("其他工具", "Other tools", "Otras herramientas", "その他のツール")}</ItemTitle></ItemContent><ItemActions><Badge variant="outline">{otherTools.length}</Badge></ItemActions></Item> : null}
          {!tools.length ? <Item size="sm"><ItemContent><ItemDescription>{status && !loading ? text("内置 MCP 未报告工具。", "The bundled MCP reported no tools.", "El MCP incluido no ha informado de herramientas.", "内蔵 MCP からツールが報告されませんでした。") : text("完成内置资源检查后，将显示工具列表。", "The tool list appears after bundled resources are checked.", "La lista aparecerá tras comprobar los recursos incluidos.", "内蔵リソースの確認後にツール一覧を表示します。")}</ItemDescription></ItemContent></Item> : null}
        </ItemGroup>
        <Collapsible data-mcp-identifiers>
          <CollapsibleTrigger asChild><Button type="button" variant="ghost" size="sm"><ChevronDown aria-hidden="true" />{text("查看工具标识", "View tool identifiers", "Ver identificadores", "ツール識別子を表示")} ({tools.length})</Button></CollapsibleTrigger>
          <CollapsibleContent className="grid min-w-0 gap-2 px-3 py-2">
            {toolGroups.map(group => { const names = tools.filter(name => group.names.includes(name)); return names.length ? <div key={group.names[0]} className="min-w-0"><h3 className="text-sm font-medium">{group.title}</h3><p className="break-words text-xs text-muted-foreground">{names.map((name, index) => <Fragment key={name}>{index > 0 ? " · " : null}<code className="break-all">{name}</code></Fragment>)}</p></div> : null; })}
            {otherTools.length ? <p className="break-words text-xs text-muted-foreground">{otherTools.map((name, index) => <Fragment key={name}>{index > 0 ? " · " : null}<code className="break-all">{name}</code></Fragment>)}</p> : null}
          </CollapsibleContent>
        </Collapsible>
      </section>

      <section className="min-w-0" aria-labelledby="mcp-prompts-title">
        <Item size="sm"><ItemContent><ItemTitle id="mcp-prompts-title" role="heading" aria-level={2}>{text("任务示例提示词", "Task example prompts", "Ejemplos de instrucciones para tareas", "タスク用プロンプトの例")}</ItemTitle><ItemDescription className="line-clamp-none break-words">{text("复制到已启用 PanoOne MCP 的客户端后使用。这些提示词会请求采集或下载；在客户端确认范围和输出后再执行。", "Copy into a client with PanoOne MCP enabled. These prompts request collection or downloads; confirm the area and output in the client before running.", "Copia en un cliente con PanoOne MCP activado. Estas instrucciones solicitan recopilaciones o descargas; confirma el área y la salida en el cliente antes de ejecutarlas.", "PanoOne MCP を有効化したクライアントで使います。収集やダウンロードを依頼するため、範囲や出力を確認してから実行してください。")}</ItemDescription></ItemContent></Item>
        <ItemGroup>
          {prompts.map((prompt, index) => <Fragment key={index}>
            {index > 0 ? <ItemSeparator /> : null}
            <Item size="sm" className="flex-col items-stretch sm:flex-row sm:items-start"><ItemContent className="min-w-0"><ItemTitle>{prompt.title}</ItemTitle><ItemDescription className="line-clamp-2">{prompt.value}</ItemDescription><ItemDescription role="status" aria-live="polite" className="empty:sr-only">{copyResult?.value === prompt.value ? copyFeedback : null}</ItemDescription></ItemContent><ItemActions><Button type="button" variant="outline" size="sm" disabled={!canCopy} aria-label={`${text("复制", "Copy", "Copiar", "コピー")} ${prompt.title}`} onClick={() => void copy(prompt.value)}><Copy aria-hidden="true" />{text("复制", "Copy", "Copiar", "コピー")}</Button></ItemActions></Item>
          </Fragment>)}
        </ItemGroup>
      </section>
    </div>
  );
}
