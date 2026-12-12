import { memo, useMemo, useRef } from "react";
import Markdown, { type Components, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Element, Root, Text } from "hast";
import { useToast } from "@/controllers/toastContext";
import { Brain, Wrench } from "lucide-react";
import type { Locale } from "../../i18n";
import { invoke, isTauri } from "../../lib/invoke";
import type { BubbleMaterial } from "./AgentThread";
import { messageParts, useMessageReveal } from "./agent-message-reveal";
import { Checkbox } from "../ui/checkbox";
import { Separator } from "../ui/separator";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import "./agent-markdown.css";
import { insertProcessBreaks, processBreaks } from "./agent-process-breaks";
import { streamingCaret, useCaretGlide } from "./agent-streaming-caret";
import "./agent-process-breaks.css";

// Render remote/model-authored text as React nodes, never raw HTML. Images are
// represented by their alt text so a message cannot trigger tracking requests.
const components: Components = {
  img: ({ alt }) => alt ? <span>{alt}</span> : null,
  input: ({ checked, "aria-label": label }) => <Checkbox checked={Boolean(checked)} disabled aria-label={label} tabIndex={-1} />,
  table: ({ children }) => <Table>{children}</Table>,
  thead: ({ children }) => <TableHeader>{children}</TableHeader>,
  tbody: ({ children }) => <TableBody>{children}</TableBody>,
  tr: ({ children }) => <TableRow>{children}</TableRow>,
  th: ({ children, style }) => <TableHead style={style}>{children}</TableHead>,
  td: ({ children, style }) => <TableCell style={style}>{children}</TableCell>,
};
const gfm = [remarkGfm];
// HTTP(S) links are useful in research replies. Relative paths, file:, data:,
// javascript: and protocol-relative URLs stay readable text, without navigation.
function messageUrl(url: string) { return /^https?:\/\//i.test(url) ? url : undefined; }

function taskLabels() {
  return (tree: Root) => {
    const plain = (node: Root | Element | Text): string => node.type === "text" ? node.value : node.children.filter(child => child.type === "element" || child.type === "text").map(child => plain(child as Element | Text)).join("");
    const visit = (node: Root | Element, label?: string) => {
      const task = node.type === "element" && node.tagName === "li" && String(node.properties.className || "").includes("task-list-item") ? plain(node).trim() : label;
      if (node.type === "element" && node.tagName === "input" && task) node.properties["aria-label"] = task;
      for (const child of node.children) if (child.type === "element") visit(child, task);
    };
    visit(tree);
  };
}

function revealTail({ animate }: { animate: boolean }) {
  return (tree: Root) => {
    if (!animate) return;
    const leaves: { node: Text; parent: Root | Element; parts: string[] }[] = [];
    const visit = (parent: Root | Element) => {
      // Keep the accessible link name intact: inline-block CJK reveal spans
      // otherwise become separate words in Chromium's accessibility tree.
      if (parent.type === "element" && ["code", "pre", "a"].includes(parent.tagName)) return;
      for (const child of parent.children) {
        if (child.type === "text") leaves.push({ node: child, parent, parts: messageParts(child.value) });
        else if (child.type === "element") visit(child);
      }
    };
    visit(tree);
    const tail = Math.max(0, leaves.reduce((count, leaf) => count + leaf.parts.length, 0) - 64);
    let index = 0;
    for (const leaf of leaves) {
      const start = index; index += leaf.parts.length;
      if (index <= tail) continue;
      const children: (Element | Text)[] = [];
      let plain = "";
      leaf.parts.forEach((part, offset) => {
        if (start + offset < tail || /^\s/u.test(part)) { plain += part; return; }
        if (plain) { children.push({ type: "text", value: plain }); plain = ""; }
        children.push({ type: "element", tagName: "span", properties: { "data-agent-word": start + offset }, children: [{ type: "text", value: part }] });
      });
      if (plain) children.push({ type: "text", value: plain });
      const position = leaf.parent.children.indexOf(leaf.node);
      leaf.parent.children.splice(position, 1, ...children);
    }
  };
}

export const AgentMarkdown = memo(function AgentMarkdown({ text, material, animate, language, processBreaksKey, streaming = false }: { text: string; material: BubbleMaterial; animate: boolean; language: Locale; processBreaksKey?: string; streaming?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const feedback = useToast();
  const reveal = useMemo<Options["rehypePlugins"]>(() => [taskLabels, [insertProcessBreaks, { breaks: processBreaks(processBreaksKey, text), source: text }], [revealTail, { animate }], [streamingCaret, { on: streaming }]], [animate, processBreaksKey, text, streaming]);
  const renderers = useMemo<Components>(() => ({ ...components, pre: ({ children, className }) => <pre className={className} tabIndex={0} role="region" data-scroll-region aria-label={{ zh: '代码块', en: 'Code block', es: 'Bloque de código', ja: 'コードブロック' }[language]}>{children}</pre>, hr: ({ node, ...props }) => {
    if (!node?.properties.dataAgentProcessBreak) return <hr {...props} />;
    const thinking = Number(node.properties.dataThinkingCount) || 0, tools = Number(node.properties.dataToolCount) || 0;
    const thoughtText = { zh: `执行 ${thinking} 次思考`, en: `${thinking} thinking ${thinking === 1 ? 'step' : 'steps'}`, ja: `${thinking} 回の思考`, es: `${thinking} ${thinking === 1 ? 'paso' : 'pasos'} de reflexión` }[language];
    const toolText = { zh: `调用 ${tools} 次工具`, en: `${tools} tool ${tools === 1 ? 'call' : 'calls'}`, ja: `${tools} 回のツール呼出し`, es: `${tools} ${tools === 1 ? 'llamada' : 'llamadas'} a herramientas` }[language];
    const label = [thinking ? thoughtText : '', tools ? toolText : ''].filter(Boolean).join(language === 'zh' ? '，' : ' · ');
    return <div className="agent-response-process-divider" role="separator" aria-label={label} data-process-offset="recorded"><Separator /><span className="agent-response-process-count">{thinking ? <><Brain aria-hidden="true" /><span>{thoughtText}</span></> : null}{thinking && tools ? <span aria-hidden="true">·</span> : null}{tools ? <><Wrench aria-hidden="true" /><span>{toolText}</span></> : null}</span><Separator /></div>;
  }, a: ({ href, children }) => href ? <a href={href} title={href} target="_blank" rel="noopener noreferrer" onClick={event => {
    if (!isTauri()) return;
    event.preventDefault();
    void invoke("open_external_url", { url: href }).catch(() => feedback.showToast("error", { zh: "无法打开链接，请在浏览器中打开此网址。", en: "Could not open the link. Open this URL in your browser.", es: "No se pudo abrir el enlace. Abre esta URL en el navegador.", ja: "リンクを開けませんでした。ブラウザーでこの URL を開いてください。" }[language]));
  }}>{children}</a> : <span>{children}</span> }), [language]);
  useMessageReveal(ref, text, material, animate);
  useCaretGlide(ref, text, streaming);
  return <div ref={ref} className="agent-message-text agent-markdown"><Markdown remarkPlugins={gfm} rehypePlugins={reveal} components={renderers} skipHtml urlTransform={messageUrl}>{text}</Markdown></div>;
});
