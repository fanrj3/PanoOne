import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "../lib/invoke";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import type { MetadataOperation, MetadataProvider } from "../models/metadataSession";
import type { Text } from "./sessionWorkspaceText";

export type ExtensionSettings = { extensions?: string[]; extensionsDir?: string; extensionPython?: string };

export function MetadataExtensionInstaller({ workspaceDir, provider, operationModules, settings, disabled, execute, onChange, text }: {
  workspaceDir: string;
  provider: MetadataProvider;
  operationModules: string[];
  settings: ExtensionSettings;
  disabled: boolean;
  execute: (operation: () => Promise<void>) => Promise<boolean>;
  onChange: (settings: ExtensionSettings, operations: MetadataOperation[]) => void;
  text: Text;
}) {
  const [packagePath, setPackagePath] = useState("");
  const [python, setPython] = useState("");
  const [environment, setEnvironment] = useState(false);

  async function update(references: string[], changes: ExtensionSettings = {}) {
    const next = { ...settings, ...changes, extensions: references };
    const result = await invoke<{ operations: MetadataOperation[] }>("metadata_request", {
      request: { action: "operations", provider, operationModules, ...next },
    });
    onChange(next, result.operations);
  }

  return <details className="session-external">
    <summary>{text("安装和管理扩展包", "Install and manage extensions", "Instalar y gestionar extensiones", "拡張機能のインストールと管理")}</summary>
    <p className="session-description">{text("选择包含 panoon-extension.json 的扩展目录。安装时检查文件、版本和依赖。", "Choose an extension folder that contains panoon-extension.json. Installation checks files, versions and dependencies.", "Elige una carpeta de extensión que contenga panoon-extension.json. La instalación comprueba archivos, versiones y dependencias.", "panoon-extension.json を含む拡張機能フォルダーを選択します。インストール時にファイル、バージョン、依存関係を確認します。")}</p>
    <Alert variant="destructive" className="metadata-security-warning">
      <AlertTitle>{text("只安装受信任的扩展", "Only install trusted extensions", "Instala solo extensiones de confianza", "信頼できる拡張だけをインストールしてください")}</AlertTitle>
      <AlertDescription>{text(
        "扩展包含的 Python 代码会在本机安装并执行，安装依赖时还会联网下载软件包，效果类似启用宏。请只安装你信任来源的扩展，并在安装前检查包内文件和依赖声明。",
        "Extension Python code runs on this machine and dependency installation downloads packages from the network, similar to enabling macros. Only install extensions from trusted sources and review their files and declared dependencies first.",
        "El código Python de la extensión se ejecuta en este equipo y la instalación de dependencias descarga paquetes de la red, como habilitar macros. Instala solo extensiones de confianza y revisa sus archivos y dependencias.",
        "拡張の Python コードはこの端末で実行され、依存関係のインストール時にネットワークからパッケージを取得します。マクロを有効にするのと同様です。信頼できる拡張だけをインストールし、事前にファイルと依存関係を確認してください。",
      )}</AlertDescription>
    </Alert>
    <div className="session-fields">
      <label>{text("扩展目录", "Extension folder", "Carpeta de la extensión", "拡張機能フォルダー")}<div className="session-path"><Input value={packagePath} onChange={(event) => setPackagePath(event.target.value)} />
        <Button variant="outline" disabled={disabled} onClick={() => void execute(async () => {
          const path = await open({ directory: true, multiple: false }); if (typeof path === "string") setPackagePath(path);
        })}>{text("选择目录", "Choose folder", "Elegir carpeta", "フォルダーを選択")}</Button></div></label>
      <label>{text("Python 程序（需要额外依赖时填写）", "Python executable (for additional dependencies)", "Ejecutable de Python (si necesitas dependencias adicionales)", "Python 実行ファイル（追加の依存関係が必要な場合）")}<Input value={python} onChange={(event) => setPython(event.target.value)} /></label>
      <label><input type="checkbox" checked={environment} onChange={(event) => setEnvironment(event.target.checked)} />{text("创建独立环境并安装依赖", "Create an environment and install dependencies", "Crear un entorno propio e instalar dependencias", "専用の環境を作成して依存関係をインストール")}</label>
    </div>
    <Button variant="outline" disabled={disabled || !packagePath.trim() || environment && !python.trim()} onClick={() => void execute(async () => {
      const extensionsDir = settings.extensionsDir || `${workspaceDir}/extensions`;
      const installed = await invoke<{ extension: { id: string; version: string }; python: string | null }>("metadata_request", {
        request: { action: "extension_install", extensionPath: packagePath.trim(), extensionsDir,
          extensionPython: python.trim() || undefined, createEnvironment: environment, installDependencies: environment },
      });
      const reference = `${installed.extension.id}@${installed.extension.version}`;
      await update(Array.from(new Set([...(settings.extensions ?? []), reference])),
        { extensionsDir, extensionPython: installed.python ?? undefined });
      setPackagePath("");
    })}>{text("安装并加载扩展", "Install and load extension", "Instalar y cargar la extensión", "拡張機能をインストールして読み込む")}</Button>
    {(settings.extensions ?? []).map((reference) => <div className="session-heading" key={reference}>
      <span>{reference}</span><Button variant="outline" disabled={disabled} onClick={() => void execute(() => update((settings.extensions ?? []).filter((item) => item !== reference)))}>{text("停止使用此扩展", "Remove from flow", "Quitar del flujo", "フローから外す")}</Button>
    </div>)}
  </details>;
}
