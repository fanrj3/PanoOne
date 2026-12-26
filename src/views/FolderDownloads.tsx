import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Button } from "@/components/ui/button";
import { invoke } from "../lib/invoke";
import { downloadStateLabel } from "../lib/sessionDownloadPresentation";
import type { MetadataWorkspaceData, SessionDownload } from "../models/metadataSession";
import type { Text } from "./sessionWorkspaceText";

type Part = { relativePath: string; name: string; sha256: string; revisions: string[] };
type Scan = { folder: string; rows: Part[]; warnings: string[] };
type Props = {
  workspace: MetadataWorkspaceData;
  history: SessionDownload[];
  disabled: boolean;
  text: Text;
  execute: (operation: () => Promise<void>) => Promise<boolean>;
  queue: (folder: string, part: Part) => Promise<void>;
};

export function FolderDownloads({ workspace, history, disabled, text, execute, queue }: Props) {
  const [scan, setScan] = useState<Scan>();
  const folderKey = "panoon.download-folder." + workspace.manifest.id;
  const [lastFolder, setLastFolder] = useState(() => {
    try { return localStorage.getItem(folderKey) || ""; } catch { return ""; }
  });
  const [selected, setSelected] = useState<string[]>([]);
  const [preparing, setPreparing] = useState(false);
  const [activity, setActivity] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const stop = useRef(false);
  useEffect(() => () => { stop.current = true; }, []);

  // Include batches added since the last scan. Legacy jobs keep their real
  // raw revision even when their output folder was named after another part.
  const revisionsByHash = new Map<string, Set<string>>();
  for (const batch of workspace.manifest.batches) {
    const inputs = batch.source.inputs?.filter(input => !/[\\/]group-relations\.json$/.test(input.path));
    const hash = inputs?.length === 1 ? inputs[0].sha256 : undefined;
    if (batch.provider !== "mapillary" || !batch.rawRevision || !hash) continue;
    const revisions = revisionsByHash.get(hash) ?? new Set<string>();
    revisions.add(batch.rawRevision);
    revisionsByHash.set(hash, revisions);
  }
  function jobs(part: Part) {
    const revisions = revisionsByHash.get(part.sha256);
    return history.filter(job => part.revisions.includes(job.revision) || revisions?.has(job.revision));
  }
  const available = (scan?.rows ?? []).filter(part => jobs(part).length === 0);
  const chosen = available.filter(part => selected.includes(part.relativePath));

  async function inspect(folder?: string) {
    await execute(async () => {
      const path = folder ?? await open({ directory: true, multiple: false });
      if (typeof path !== "string") return;
      setActivity(text("正在扫描文件夹…", "Scanning folder…", "Analizando la carpeta…", "フォルダーをスキャン中…"));
      try {
        const result = await invoke<Scan>("metadata_request", { waitForIdle: true, request: {
          action: "session_scan_download_folder", workspaceDir: workspace.workspaceDir, folder: path,
        } });
        setScan(result);
        setLastFolder(result.folder);
        try { localStorage.setItem(folderKey, result.folder); } catch { /* Current scan remains available. */ }
        setErrors({});
        setSelected(result.rows.filter(part => !jobs(part).length).map(part => part.relativePath));
      } finally { setActivity(""); }
    });
  }
  async function enqueue() {
    if (!scan || !chosen.length) return;
    await execute(async () => {
      stop.current = false;
      setPreparing(true);
      setErrors({});
      try {
        for (const [i, part] of chosen.entries()) {
          if (stop.current) break;
          setActivity(`${i + 1}/${chosen.length} · ${part.relativePath}`);
          try {
            await queue(scan.folder, part);
            setSelected(previous => previous.filter(path => path !== part.relativePath));
          } catch (error) {
            const message = String(error);
            setErrors(previous => ({ ...previous, [part.relativePath]: message }));
            if (/ENOSPC|disk full|磁盘空间|空间不足|No space left/i.test(message)) break;
          }
        }
      } finally { setPreparing(false); setActivity(""); }
    });
  }
  // Its title is the Collapsible trigger that holds it in SessionWorkspace.
  return <div className="space-y-3 pt-1">
      <div className="session-actions">
        <Button variant="outline" disabled={disabled} onClick={() => void inspect()}>{text("选择元信息文件夹", "Choose metadata folder", "Elegir carpeta de metadatos", "メタデータフォルダーを選択")}</Button>
        {lastFolder && <Button variant="ghost" disabled={disabled} title={lastFolder} onClick={() => void inspect(lastFolder)}>
          {scan ? text("重新扫描", "Rescan", "Volver a analizar", "再スキャン") : text("扫描上次文件夹", "Scan previous folder", "Analizar la carpeta anterior", "前回のフォルダーをスキャン")}
        </Button>}
      </div>
      {scan && <>
        <p className="break-all text-sm text-muted-foreground">{scan.folder}</p>
        {scan.rows.length ? <div data-pano-scroll className="max-h-80 overflow-auto">
          <table className="w-full text-left text-sm"><thead><tr>
            <th className="p-2"><input type="checkbox" aria-label={text("全选可入队分片", "Select all available files", "Seleccionar todos los archivos disponibles", "追加できるファイルをすべて選択")} disabled={disabled || !available.length}
              checked={!!chosen.length && chosen.length === available.length} onChange={e => setSelected(e.target.checked ? available.map(p => p.relativePath) : [])} /></th>
            <th className="p-2">{text("来源文件", "Source file", "Archivo de origen", "元ファイル")}</th><th className="p-2">{text("任务名称与状态", "Task and status", "Tarea y estado", "タスクと状態")}</th>
          </tr></thead><tbody>{scan.rows.map(part => {
            const existing = jobs(part);
            return <tr key={part.relativePath} className="border-t">
              <td className="p-2"><input type="checkbox" aria-label={part.relativePath} disabled={disabled || !!existing.length}
                checked={!existing.length && selected.includes(part.relativePath)} onChange={e => setSelected(previous => e.target.checked ? [...previous, part.relativePath] : previous.filter(p => p !== part.relativePath))} /></td>
              <td className="break-all p-2">{part.relativePath}</td>
              <td className="p-2">{existing.length ? existing.map(job => <div key={job.id}><a className="underline" href={`#session-download-${job.id}`}>{job.name}</a> · {downloadStateLabel(job.state, text)}</div>)
                : <span>{part.name} · {text("待入队", "Available", "Disponible", "追加可能")}</span>}
                {errors[part.relativePath] && <div role="alert" className="text-destructive">{errors[part.relativePath]}</div>}
              </td>
            </tr>;
          })}</tbody></table>
        </div> : <p>{text("未找到包含 Mapillary 影像 ID 的元信息文件。", "No metadata files containing Mapillary image IDs were found.", "No se encontraron archivos de metadatos con ID de imágenes de Mapillary.", "Mapillary の画像 ID を含むメタデータファイルが見つかりませんでした。")}</p>}
        {!!scan.warnings.length && <details><summary>{text("未读取的文件", "Files that could not be read", "Archivos que no se pudieron leer", "読み込めなかったファイル")} ({scan.warnings.length})</summary>{scan.warnings.map((warning, i) => <p className="break-all text-sm" key={i}>{warning}</p>)}</details>}
        <div className="session-actions">
          <Button disabled={disabled || !chosen.length} onClick={() => void enqueue()}>{text("加入本机主控队列", "Queue on local controller", "Poner en la cola del controlador local", "ローカルのコントローラーのキューに追加")} ({chosen.length})</Button>
          {preparing && <Button variant="outline" onClick={() => { stop.current = true; }}>{text("当前文件后停止入队", "Stop after this file", "Detener tras este archivo", "このファイルの後で追加を停止")}</Button>}
        </div>
      </>}
      <div role="status" aria-live="polite" className="text-sm">{activity}</div>
  </div>;
}
