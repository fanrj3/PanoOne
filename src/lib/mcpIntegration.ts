export type McpIntegrationStatus = {
  appVersion: string;
  mcpVersion: string;
  transport: "stdio";
  command: string;
  args: string[];
  platform: "windows" | "macos" | "linux";
  nodeVersion: string;
  ready: boolean;
  missing: string[];
  tools: string[];
  serviceUrl: string;
  resourceDir: string;
};

export type McpConfigurationFormat = "claude" | "cursor" | "codex" | "opencode" | "dsh" | "command";

type LaunchConfiguration = Pick<McpIntegrationStatus, "command" | "args" | "platform" | "serviceUrl">;

// TOML basic strings and JSON strings share these escapes. Keeping every
// path as a basic string also preserves Windows backslashes and Unicode.
function tomlString(value: string) {
  return JSON.stringify(value).replace(/\u007f/g, "\\u007f");
}

function powershellString(value: string) {
  return `'${value.replace(/'/g, "''")}'`;
}

function shellString(value: string) {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function createMcpConfiguration(status: LaunchConfiguration, format: McpConfigurationFormat): string {
  const { command, args, serviceUrl } = status;
  if (format === "claude" || format === "cursor") {
    return JSON.stringify({
      mcpServers: {
        panoone: { command, args, env: { PANOON_SERVICE_URL: serviceUrl } },
      },
    }, null, 2);
  }
  if (format === "codex") {
    return [
      "[mcp_servers.panoone]",
      `command = ${tomlString(command)}`,
      `args = [${args.map(tomlString).join(", ")}]`,
      `env = { PANOON_SERVICE_URL = ${tomlString(serviceUrl)} }`,
    ].join("\n");
  }
  if (format === "opencode") {
    return JSON.stringify({ mcp: { servers: { panoone: {
      type: "local", command: [command, ...args],
      environment: { PANOON_SERVICE_URL: serviceUrl },
    } } } }, null, 2);
  }
  if (format === "dsh") {
    return [
      "- insert:", "    - id: panoone-mcp",
      '      name: "@deepseek-ai/dsh-mcp-client"',
      "      config:", "        serverName: panoone", "        transport: stdio",
      `        command: ${JSON.stringify(command)}`, "        args:",
      ...args.map(arg => `          - ${JSON.stringify(arg)}`),
      "        env:", `          PANOON_SERVICE_URL: ${JSON.stringify(serviceUrl)}`,
    ].join("\n");
  }
  if (status.platform === "windows") {
    return [
      `$env:PANOON_SERVICE_URL = ${powershellString(serviceUrl)}`,
      `& ${[command, ...args].map(powershellString).join(" ")}`,
    ].join("\n");
  }
  return `PANOON_SERVICE_URL=${shellString(serviceUrl)} ${[command, ...args].map(shellString).join(" ")}`;
}

export function createMcpAgentPrompt(status: LaunchConfiguration, language: "zh" | "en" | "es" | "ja" = "en"): string {
  const text = (zh: string, en: string, es: string, ja: string) => ({ zh, en, es, ja }[language]);
  return [
    text("请帮我把当前 AI 客户端连接到本机 PanoOne MCP，使用 stdio。", "Connect the current AI client to the local PanoOne MCP server using stdio.", "Conecta el cliente de IA actual al servidor MCP local de PanoOne mediante stdio.", "現在の AI クライアントを stdio でこの端末の PanoOne MCP に接続してください。"),
    text("先识别当前客户端及其配置文件位置，备份原配置，再合并或更新名为 panoone 的 MCP 服务；保留其他服务和设置，不重复添加。", "Identify the current client and its configuration file, back it up, then merge or update the panoone MCP server; keep other servers and settings and do not add duplicates.", "Identifica el cliente y su archivo de configuración, crea una copia y combina o actualiza el servidor MCP panoone; conserva los demás servidores y ajustes sin duplicados.", "現在のクライアントと設定ファイルを確認してバックアップし、panoone MCP サーバーを追加または更新してください。他の設定を保持し、重複させないでください。"),
    text("PanoOne 已内置运行时，无需安装 Node.js、npm、npx 或其他 MCP 包。", "PanoOne includes the runtime. Do not install Node.js, npm, npx, or another MCP package.", "PanoOne incluye el entorno. No instales Node.js, npm, npx ni otro paquete MCP.", "ランタイムは PanoOne に内蔵されています。Node.js、npm、npx、別の MCP パッケージはインストールしません。"),
    "Server name: panoone",
    `Command: ${JSON.stringify(status.command)}`,
    `Arguments: ${JSON.stringify(status.args)}`,
    `Environment: ${JSON.stringify({ PANOON_SERVICE_URL: status.serviceUrl })}`,
    text("以上值为 JSON 字符串。请完整保留路径中的空格、中文和转义字符，不要将 command 拆成多个参数，也不要在值内再加引号。根据客户端支持的 JSON、TOML 或 DSH profile patch YAML 转换。", "The values above are JSON strings. Preserve spaces, Unicode, and escaping in the path. Do not split command into arguments or add quote characters inside the value. Convert to the client's supported JSON, TOML, or DSH profile patch YAML.", "Los valores son cadenas JSON. Conserva espacios, Unicode y escapes. No dividas command en argumentos ni añadas comillas dentro del valor. Adapta al JSON, TOML o YAML de perfil DSH admitido.", "上の値は JSON 文字列です。パス内の空白、Unicode、エスケープを保ち、command を分割したり値に引用符を追加したりしません。クライアントが対応する JSON、TOML、DSH profile patch YAML に変換してください。"),
    text("配置后先仅调用 panoon_status（只读）确认握手及服务状态，报告配置位置、实际可用工具与节点。若当前会话需重载或批准授权，明确告诉我操作步骤。未经我确认范围和输出目录，不启动采集或下载。", "After configuration, call panoon_status only (read-only) to verify the handshake and service status. Report the configuration file, available tools, and workers. If this session needs reloading or permission approval, give the exact steps. Do not start a scan or download until I confirm the scope and output directory.", "Tras configurar, llama solo a panoon_status (solo lectura) para verificar la conexión y el servicio. Informa del archivo, las herramientas y los nodos. Si hace falta recargar o aprobar permisos, indica los pasos. No recopiles ni descargues hasta que confirme el área y la salida.", "設定後は panoon_status だけを読み取り専用で呼び出し、接続とサービス状態を確認してください。設定ファイル、ツール、ワーカーを報告します。再読み込みや権限承認が必要なら手順を示してください。範囲と出力先を確認するまで収集やダウンロードは開始しません。"),
  ].join("\n");
}
