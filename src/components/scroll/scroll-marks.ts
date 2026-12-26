// The editor owns selection and keyboard navigation. The overlay only projects its results.
type Search = { offsets: number[]; length: number; current: number; select: (index: number) => void };
const searches = new WeakMap<HTMLTextAreaElement, Search>();
export function registerFileSearch(editor: HTMLTextAreaElement, state: Search) {
  searches.set(editor, state);
  editor.dispatchEvent(new Event("pano-search", { bubbles: true }));
  return () => {
    searches.delete(editor);
    editor.dispatchEvent(new Event("pano-search", { bubbles: true }));
  };
}

export type ScrollMark = {
  top: number;
  label: () => string[];
  activate?: () => void;
  current?: boolean;
};

// Measure soft wrapping with one mirror, regardless of the number of matches.
// Unwrapped files just need a single pass over line breaks.
function positions(editor: HTMLTextAreaElement, offsets: number[]) {
  const style = getComputedStyle(editor);
  const text = editor.value;
  if (editor.wrap === "off") {
    const height = parseFloat(style.lineHeight);
    let line = 0, next = text.indexOf("\n");
    return offsets.map(offset => {
      while (next >= 0 && next < offset) {
        line++;
        next = text.indexOf("\n", next + 1);
      }
      return parseFloat(style.paddingTop) + (line + .5) * height;
    });
  }
  const mirror = document.createElement("div");
  mirror.dataset.scrollMirror = "";
  mirror.setAttribute("aria-hidden", "true");
  Object.assign(mirror.style, {
    position: "fixed", visibility: "hidden", left: "-100000px", top: "0", pointerEvents: "none",
    boxSizing: "border-box", width: editor.clientWidth + "px", padding: style.padding,
    font: style.font, lineHeight: style.lineHeight, tabSize: style.tabSize,
    whiteSpace: "pre-wrap", overflowWrap: "anywhere", wordBreak: style.wordBreak,
  });
  const node = document.createTextNode(text);
  mirror.append(node);
  document.body.append(mirror);
  try {
    const range = document.createRange();
    return offsets.map(offset => {
      range.setStart(node, Math.min(node.length, offset));
      range.setEnd(node, Math.min(node.length, offset + 1));
      const rect = range.getBoundingClientRect();
      return rect.top + rect.height / 2;
    });
  } finally {
    mirror.remove();
  }
}

const measured = new WeakMap<HTMLTextAreaElement, {
  key: string; offsets: number[]; rows: number[]; search?: Search; marks?: ScrollMark[];
}>();
function fileMarks(editor: HTMLTextAreaElement): ScrollMark[] {
  const find = searches.get(editor);
  if (!find?.offsets.length) return [];
  const key = [editor.clientWidth, editor.scrollHeight, editor.wrap, getComputedStyle(editor).lineHeight].join("/");
  let cache = measured.get(editor);
  if (cache?.key !== key || cache.offsets !== find.offsets) {
    cache = { key, offsets: find.offsets, rows: positions(editor, find.offsets) };
    measured.set(editor, cache);
  }
  if (cache.search === find && cache.marks) return cache.marks;
  cache.search = find;
  const text = editor.value;
  // A broad search can produce hundreds of thousands of matches. Only make
  // preview callbacks for distinguishable positions and the current result.
  const perPixel = new Map<number, number>();
  const scale = editor.clientHeight / editor.scrollHeight;
  cache.rows.forEach((row, index) => {
    const pixel = Math.round(row * scale);
    if (index === find.current || !perPixel.has(pixel)) perPixel.set(pixel, index);
  });
  const rows = cache.rows;
  cache.marks = Array.from(perPixel.values(), i => ({
    top: rows[i],
    current: i === find.current, activate: () => find.select(i),
    label: () => {
      const start = find.offsets[i], end = start + find.length;
      const left = text.slice(Math.max(0, start - 30), start);
      const right = text.slice(end, end + 44);
      return [
        start > 30 ? "…" + left.replace(/^\S+\s/, "") : left, text.slice(start, end),
        end + 44 < text.length ? right.replace(/\s\S+$/, "") + "…" : right,
      ];
    },
  }));
  return cache.marks;
}

function turnMarks(host: HTMLElement): ScrollMark[] {
  const origin = host.getBoundingClientRect().top + host.clientTop - host.scrollTop;
  const marks: ScrollMark[] = [];
  let answer: HTMLElement | undefined;
  const rows = host.querySelectorAll<HTMLElement>("[data-agent-row][data-role]:not([data-departing])");
  for (const row of rows) {
    if (row.dataset.role !== "user") {
      if (!answer && marks.length) {
        answer = row.querySelector<HTMLElement>("article") ?? undefined;
        if (answer) {
          const reply = answer.querySelector<HTMLElement>(".agent-message-text") ?? answer;
          const question = marks[marks.length - 1].label;
          marks[marks.length - 1].label = () => {
            const text = reply.innerText.trim();
            const ending = text.slice(40).search(/[。！？.!?](?:\s|$)|[。！？]/);
            const count = reply.querySelectorAll("table tbody tr").length;
            const tag = count ? ({ zh: "表格 · " + count + " 行", ja: "表 · " + count + " 行", es: "Tabla · " + count + " filas" } as Record<string, string>)[document.documentElement.lang.slice(0, 2)] ?? "Table · " + count + " rows" : "";
            return [question()[0], text.slice(0, ending < 0 ? 240 : 41 + ending), tag];
          };
        }
      }
      continue;
    }
    answer = undefined;
    const article = row.querySelector<HTMLElement>("article");
    if (!article) continue;
    const prompt = article.querySelector<HTMLElement>(".agent-message-text") ?? article;
    marks.push({ top: article.getBoundingClientRect().top - origin, label: () => [prompt.innerText.trim()] });
  }
  return marks;
}

export function scrollMarks(host: HTMLElement) {
  if (host instanceof HTMLTextAreaElement) return fileMarks(host);
  if (host.closest(".agent-thread-scroll")) return turnMarks(host);
  return [];
}
