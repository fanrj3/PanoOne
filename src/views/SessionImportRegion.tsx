import type { Dispatch, SetStateAction } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { IMPORT_TARGETS } from "../lib/importMapping";
import type { MetadataProvider } from "../models/metadataSession";
import type { ImportPanelState } from "./sessionWorkspaceTypes";
import type { Text } from "./sessionWorkspaceText";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem } from "@/components/ui/select";

export type SessionImportRegionProps = {
  importPanel: ImportPanelState;
  setImportPanel: Dispatch<SetStateAction<ImportPanelState | null>>;
  busy: boolean;
  execute: (operation: () => Promise<void>) => Promise<boolean>;
  applyInputImport: () => Promise<void>;
  text: Text;
};

export function SessionImportRegion(props: SessionImportRegionProps) {
  const {
    importPanel,
    setImportPanel,
    busy,
    execute,
    applyInputImport,
    text,
  } = props;
  return (
    <>
  <Card className="session-card">
        <CardHeader className="session-card-header"><CardTitle className="session-card-title" role="heading" aria-level={2}>{text("导入文件并下载", "Import files and download", "Importar archivos y descargar", "ファイルを取り込んでダウンロード")}</CardTitle><CardAction><Button variant="ghost" disabled={busy} onClick={() => setImportPanel(null)}>{text("取消", "Cancel", "Cancelar", "キャンセル")}</Button></CardAction></CardHeader>
        <CardContent className="session-card-content">
        <p className="session-description">{importPanel.kind ? `${importPanel.kind.toUpperCase()} · ` : ""}{importPanel.paths.join(" · ")}</p>
        <div className="session-fields">
          <label>{text("数据源", "Provider", "Fuente", "データソース")}<Select value={String(importPanel.provider)} onValueChange={(value) => setImportPanel((panel) => panel && { ...panel, provider: value as MetadataProvider })}><SelectTrigger className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup><SelectItem value={"google"}>{"Google Street View"}</SelectItem><SelectItem value={"mapillary"}>{"Mapillary"}</SelectItem></SelectGroup></SelectContent></Select></label>
          <label>{text("保存目录", "Save directory", "Carpeta de guardado", "保存先")}<div className="session-path"><Input value={importPanel.parentDir} onChange={(event) => setImportPanel((panel) => panel && { ...panel, parentDir: event.target.value })} /><Button variant="outline" onClick={() => void execute(async () => { const path = await open({ directory: true, multiple: false }); if (typeof path === "string") setImportPanel((panel) => panel && { ...panel, parentDir: path }); })}>{text("选择目录", "Choose folder", "Elegir carpeta", "フォルダーを選択")}</Button></div></label>
          <label>{text("任务名称", "Task name", "Nombre de la tarea", "タスク名")}<Input value={importPanel.name} onChange={(event) => setImportPanel((panel) => panel && { ...panel, name: event.target.value })} /></label>
        </div>
        <div className="session-fields">
          {IMPORT_TARGETS.map((target) => <label key={target.key}>{text(...target.label)}{target.required ? " *" : ""}<Select value={"value:" + String(importPanel.map[target.key] ?? "")} onValueChange={(value) => { const selectedValue = value.slice(6); setImportPanel((panel) => panel && { ...panel, map: { ...panel.map, [target.key]: selectedValue } }); }}><SelectTrigger className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup><SelectItem value={"value:" + ""}>—</SelectItem>{importPanel.columns.map((column) => <SelectItem key={column} value={"value:" + String(column)}>{column}</SelectItem>)}</SelectGroup></SelectContent></Select></label>)}
        </div>
        {!importPanel.columns.length && <p className="session-description">{text("没有识别到列名，请确认文件内容。", "No columns detected; check the file content.", "No se detectaron columnas; revisa el archivo.", "列名を検出できません。ファイル内容を確認してください。")}</p>}
        <div className="session-actions"><Button disabled={busy} onClick={() => void execute(applyInputImport)}>{text("导入并继续", "Import and continue", "Importar y continuar", "取り込んで続行")}</Button></div>
        </CardContent>
  </Card>
    </>
  );
}
