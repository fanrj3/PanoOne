import { useId } from "react";
import { Faq, type FaqItem } from "@/components/ui/faq";
import panoramaLogoUrl from "../assets/panorama-logo.png";
import type { Locale } from "../i18n";
import "./HelpFaq.css";

type Text = (zh: string, en: string, es: string, ja: string) => string;
const pick = (language: Locale): Text => (zh, en, es, ja) => ({ zh, en, es, ja })[language];

// Answers restate what the settings and About pages already say, so they stay true as the UI does.
function preferencesItems(t: Text): FaqItem[] {
  return [
    {
      id: "profiles",
      question: t("档位是什么？", "What is a workflow profile?", "¿Qué es un perfil de flujo de trabajo?", "ワークフロープロファイルとは？"),
      answer: t(
        "档位把画质、速度、重试、深度图、覆盖和命名设置打包在一起，切换一次全部更新。内置快速预览、均衡、高质量、大批量和低带宽；手动调整后显示为“自定义”，也可以复制、导入或导出。",
        "A profile switches quality, throughput, retries, depth maps, overwrite and naming together. Built-in presets are Quick preview, Balanced, High quality, Large batch and Low bandwidth; manual changes show as Custom, and profiles can be duplicated, imported or exported.",
        "Un perfil cambia a la vez calidad, rendimiento, reintentos, mapas de profundidad, sobrescritura y nombres. Hay perfiles integrados (vista rápida, equilibrado, alta calidad, lote grande y poco ancho de banda); los cambios manuales aparecen como Personalizado y los perfiles se pueden duplicar, importar o exportar.",
        "プロファイルは画質・スループット・再試行・深度マップ・上書き・命名をまとめて切り替えます。組み込みはクイックプレビュー、バランス、高品質、大量処理、低帯域です。手動で変更すると「カスタム」になり、複製・インポート・エクスポートもできます。",
      ),
    },
    {
      id: "sources",
      question: t("不同来源的下载设置会互相影响吗？", "Do the download settings of different sources affect each other?", "¿Se afectan entre sí los ajustes de descarga de distintas fuentes?", "ソースごとのダウンロード設定は互いに影響しますか？"),
      answer: t(
        "不会。两个来源的设置分开保存，每次下载使用其元信息批次所属来源的设置。",
        "No. Each source keeps its own settings, and every download uses the settings for its metadata batch's source.",
        "No. Cada fuente guarda sus ajustes y cada descarga usa los de la fuente de su lote de metadatos.",
        "いいえ。ソースごとに設定を保存し、各ダウンロードはメタデータバッチのソースの設定を使います。",
      ),
    },
    {
      id: "token",
      question: t("来源的访问令牌保存在哪里？", "Where are source access tokens kept?", "¿Dónde se guardan los tokens de acceso de las fuentes?", "ソースのアクセストークンはどこに保存されますか？"),
      answer: t(
        "保存在系统凭据管理器中，可以在下载设置里对应来源的部分检查或更换。",
        "In the system credential manager. Check or replace a token in that source's part of the download settings.",
        "En el gestor de credenciales del sistema. Puedes comprobarlo o cambiarlo en la sección de esa fuente en los ajustes de descarga.",
        "システムの資格情報管理に保存されます。ダウンロード設定の該当ソースの項目で確認・変更できます。",
      ),
    },
    {
      id: "apply",
      question: t("修改语言、主题或代理后需要重启吗？", "Do language, theme or proxy changes need a restart?", "¿Hay que reiniciar tras cambiar idioma, tema o proxy?", "言語・テーマ・プロキシの変更に再起動は必要ですか？"),
      answer: t(
        "不需要。语言和主题会立即应用到相关窗口；代理改动立即生效，用于之后的连接。日志设置需要单独保存。",
        "No. Language and theme apply to the relevant windows right away; proxy changes take effect immediately for later connections. Logging settings are saved separately.",
        "No. El idioma y el tema se aplican al momento; los cambios de proxy rigen para las conexiones siguientes. Los ajustes de registro se guardan aparte.",
        "不要です。言語とテーマはすぐに各ウィンドウへ反映され、プロキシの変更は以降の接続に即時適用されます。ログ設定は別に保存します。",
      ),
    },
  ];
}

function aboutItems(t: Text): FaqItem[] {
  return [
    {
      id: "update",
      question: t("怎样更新 PanoOne？", "How do I update PanoOne?", "¿Cómo actualizo PanoOne?", "PanoOne を更新するには？"),
      answer: t(
        "在“软件更新”中检查更新，有新版本时可以直接下载并安装。检查或下载失败时，当前版本仍可继续使用。",
        "Check for updates under Software updates; when a new version is available you can download and install it there. If a check or download fails, your current version keeps working.",
        "Busca actualizaciones en «Actualizaciones de software»; si hay una versión nueva, puedes descargarla e instalarla ahí. Si la comprobación o la descarga falla, la versión actual sigue funcionando.",
        "「ソフトウェア更新」で確認し、新しいバージョンがあればそのままダウンロード・インストールできます。確認やダウンロードに失敗しても現在のバージョンは使えます。",
      ),
    },
    {
      id: "support",
      question: t("遇到问题时该提供什么信息？", "What should I include when reporting a problem?", "¿Qué incluyo al informar de un problema?", "問題を報告するときは何を添えればよいですか？"),
      answer: t(
        "先“复制版本信息”，再打开诊断，在活动页复制脱敏摘要或导出诊断包，和问题描述一起提交。",
        "Use Copy version information, then Open diagnostics and copy the redacted summary or export a diagnostics bundle from Activity, and send them with your description.",
        "Copia la información de versión, abre el diagnóstico y copia el resumen anonimizado o exporta el paquete desde Actividad, y envíalos con tu descripción.",
        "バージョン情報をコピーし、診断を開いてアクティビティから匿名化した概要をコピーするか診断パッケージを書き出し、説明と一緒に送ってください。",
      ),
    },
    {
      id: "mcp",
      question: t("可以让 AI 助手调用 PanoOne 吗？", "Can an AI assistant use PanoOne?", "¿Puede un asistente de IA usar PanoOne?", "AI アシスタントから PanoOne を使えますか？"),
      answer: t(
        "可以。通过 MCP 客户端调用 PanoOne 的区域采集和影像下载工具，在“配置 Agent”中设置连接。",
        "Yes. An MCP client can call PanoOne's area collection and imagery download tools; set up the connection under Configure Agent.",
        "Sí. Un cliente MCP puede llamar a las herramientas de recolección por área y descarga de imágenes; configura la conexión en «Configurar Agent».",
        "はい。MCP クライアントから範囲収集と画像ダウンロードのツールを呼び出せます。「Agent を設定」で接続を設定します。",
      ),
    },
  ];
}

/** A short FAQ for the Preferences or About page. */
export function HelpFaq({ page, language }: { page: "preferences" | "about"; language: Locale }) {
  const t = pick(language);
  const headingId = useId();
  const items = page === "preferences" ? preferencesItems(t) : aboutItems(t);
  return (
    <section className="help-faq" aria-labelledby={headingId} data-page={page}>
      <h2 id={headingId} className="help-faq-title">{t("常见问题", "Common questions", "Preguntas frecuentes", "よくある質問")}</h2>
      <Faq items={items} avatar={<img src={panoramaLogoUrl} alt="" />} />
    </section>
  );
}
