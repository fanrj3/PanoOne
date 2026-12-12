import type { Locale } from "../i18n";

export type StartFailureKind = "missing" | "invalid" | "permission" | "runtime" | "desktop" | "unknown";
export type StartProjectFailure = {
  kind: StartFailureKind;
  operation: "open" | "create";
  path?: string;
};

/** Classify known runtime failures without placing raw diagnostics in the launcher. */
export function startProjectFailure(reason: unknown, operation: "open" | "create", path?: string): StartProjectFailure {
  const message = reason instanceof Error ? reason.message : String(reason);
  let kind: StartFailureKind = "unknown";
  if (/desktop operation unavailable|requires the desktop|需要桌面应用|请使用桌面应用/i.test(message)) kind = "desktop";
  else if (/EACCES|EPERM|PermissionError|permission denied|access (?:is )?denied|拒绝访问|权限不足/i.test(message)) kind = "permission";
  else if (/不是 PanoOne 项目|缺少 session\.json|项目路径不是文件夹|invalid project|not a (?:valid )?(?:PanoOne )?project/i.test(message)) kind = "invalid";
  else if (/项目文件夹不存在|ENOENT|no such file or directory|(?:project|directory|folder).*(?:not found|does not exist)/i.test(message)) kind = "missing";
  else if (/runtime|sidecar|Service unavailable|启动.*(?:失败|超时)|元信息程序|运行日志无法保存|timed? ?out|connection refused/i.test(message)) kind = "runtime";
  return { kind, operation, ...(path ? { path } : {}) };
}

const messages: Record<Locale, Record<StartFailureKind, readonly [string, string]>> = {
  zh: {
    missing: ["找不到项目文件夹", "项目可能已移动，或所在磁盘尚未连接。请重新选择项目位置，或连接磁盘后重试。"],
    invalid: ["所选位置不是 PanoOne 项目", "请选择包含 session.json 的项目文件夹，或选择项目内的 .pano 文件。"],
    permission: ["无法访问项目文件夹", "请检查文件夹的读写权限，或选择其他可访问的位置。"],
    runtime: ["项目操作未能完成", "本地程序未能完成操作。请重试；如果仍然失败，请查看运行诊断。"],
    desktop: ["请使用桌面应用打开本地项目", "浏览器预览无法选择本机文件夹。请在 PanoOne 桌面应用中打开项目。"],
    unknown: ["项目操作未能完成", "请重新选择项目位置，或重试。运行诊断中保留了操作详情。"],
  },
  en: {
    missing: ["Project folder not found", "The project may have moved or its drive may be disconnected. Choose its location again, or reconnect the drive and retry."],
    invalid: ["This location is not a PanoOne project", "Choose a project folder containing session.json, or a .pano file inside the project."],
    permission: ["Cannot access the project folder", "Check the folder's read and write permissions, or choose another accessible location."],
    runtime: ["The project operation could not finish", "The local runtime could not complete the operation. Retry, then check runtime diagnostics if it still fails."],
    desktop: ["Open local projects in the desktop app", "The browser preview cannot choose local folders. Open the project in the PanoOne desktop app."],
    unknown: ["The project operation could not finish", "Choose the project location again, or retry. Operation details are available in runtime diagnostics."],
  },
  es: {
    missing: ["No se encuentra la carpeta del proyecto", "El proyecto puede haberse movido o la unidad puede estar desconectada. Selecciona su ubicación o conecta la unidad y reintenta."],
    invalid: ["Esta ubicación no es un proyecto de PanoOne", "Selecciona una carpeta de proyecto con session.json, o un archivo .pano dentro del proyecto."],
    permission: ["No se puede acceder a la carpeta", "Comprueba los permisos de lectura y escritura, o selecciona otra ubicación accesible."],
    runtime: ["No se pudo completar la operación", "El motor local no pudo completar la operación. Reintenta y consulta el diagnóstico si el problema continúa."],
    desktop: ["Abre los proyectos locales en la aplicación de escritorio", "La vista del navegador no puede seleccionar carpetas locales. Abre el proyecto en PanoOne para escritorio."],
    unknown: ["No se pudo completar la operación", "Selecciona la ubicación del proyecto o reintenta. El diagnóstico contiene los detalles de la operación."],
  },
  ja: {
    missing: ["プロジェクトフォルダーが見つかりません", "移動されたか、ドライブが接続されていない可能性があります。場所を選び直すか、ドライブを接続して再試行してください。"],
    invalid: ["PanoOne プロジェクトではありません", "session.json を含むプロジェクトフォルダー、またはその中の .pano ファイルを選択してください。"],
    permission: ["フォルダーにアクセスできません", "読み書きの権限を確認するか、アクセスできる別の場所を選択してください。"],
    runtime: ["プロジェクト操作を完了できませんでした", "ローカル処理を完了できませんでした。再試行し、解決しない場合は実行診断を確認してください。"],
    desktop: ["デスクトップアプリで開いてください", "ブラウザープレビューではローカルフォルダーを選択できません。PanoOne デスクトップアプリで開いてください。"],
    unknown: ["プロジェクト操作を完了できませんでした", "場所を選び直すか、再試行してください。操作の詳細は実行診断で確認できます。"],
  },
};

export function startProjectFailureCopy(failure: StartProjectFailure, language: Locale) {
  const [title, description] = messages[language][failure.kind];
  return {
    title,
    description,
    canRetry: failure.operation === "open" && !!failure.path && failure.kind !== "invalid" && failure.kind !== "desktop",
  };
}
