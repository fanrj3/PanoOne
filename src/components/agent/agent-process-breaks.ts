import type { Element, Root, RootContent, Text } from 'hast';

export type AgentProcessBreak = { offset: number; thinkingCount: number; toolCount: number };

export function processBreaks(key: string | undefined, text: string): AgentProcessBreak[] {
  if (!key) return [];
  let input: unknown; try { input = JSON.parse(key); } catch { return []; }
  if (!Array.isArray(input)) return [];
  let previous = 0;
  return input.slice(0, 300).flatMap((record: unknown) => {
    if (!record || typeof record !== 'object') return [];
    const { offset, thinkingCount, toolCount } = record as AgentProcessBreak;
    if (!Number.isSafeInteger(offset) || offset <= previous || offset >= text.length || !Number.isSafeInteger(thinkingCount) || thinkingCount < 0 || thinkingCount > 4096 || !Number.isSafeInteger(toolCount) || toolCount < 0 || toolCount > 4096 || !thinkingCount && !toolCount) return [];
    previous = offset;
    return [{ offset, thinkingCount, toolCount }];
  });
}

type Inline = Element | Text;
function sidePosition(node: Inline, offset: number, side: 'left' | 'right') {
  if (!node.position) return undefined;
  return side === 'left' ? { ...node.position, end: { ...node.position.end, offset } } : { ...node.position, start: { ...node.position.start, offset } };
}
// Split only ordinary paragraph content. Code, tables, lists and escaped source
// remain whole, so a process boundary never turns a valid fence into prose.
function splitInline(node: Inline, offset: number, source: string): [Inline | undefined, Inline | undefined] {
  const start = node.position?.start.offset, end = node.position?.end.offset;
  if (start === undefined || end === undefined || end <= offset) return [node, undefined];
  if (start >= offset) return [undefined, node];
  if (node.type === 'text') {
    if (source.slice(start, end) !== node.value) return [node, undefined];
    const cut = offset - start;
    return [{ ...node, value: node.value.slice(0, cut), position: sidePosition(node, offset, 'left') }, { ...node, value: node.value.slice(cut), position: sidePosition(node, offset, 'right') }];
  }
  if (['code', 'pre'].includes(node.tagName)) return [node, undefined];
  const left: Inline[] = [], right: Inline[] = [];
  for (const child of node.children) {
    if (child.type !== 'element' && child.type !== 'text') continue;
    const [before, after] = splitInline(child, offset, source);
    if (before) left.push(before); if (after) right.push(after);
  }
  return [left.length ? { ...node, children: left, position: sidePosition(node, offset, 'left') } : undefined, right.length ? { ...node, children: right, position: sidePosition(node, offset, 'right') } : undefined];
}

export function insertProcessBreaks({ breaks, source }: { breaks: AgentProcessBreak[]; source: string }) {
  return (tree: Root) => {
    if (!breaks.length) return;
    const result: RootContent[] = [];
    let index = 0;
    const divider = (record: AgentProcessBreak): Element => ({ type: 'element', tagName: 'hr', properties: { 'dataAgentProcessBreak': true, 'dataThinkingCount': record.thinkingCount, 'dataToolCount': record.toolCount }, children: [] });
    for (const node of tree.children) {
      const start = node.position?.start.offset, end = node.position?.end.offset;
      while (index < breaks.length && start !== undefined && breaks[index].offset <= start) result.push(divider(breaks[index++]));
      const within: AgentProcessBreak[] = [];
      while (index < breaks.length && end !== undefined && breaks[index].offset < end) within.push(breaks[index++]);
      if (!within.length) { result.push(node); continue; }
      if (node.type === 'element' && node.tagName === 'p') {
        let remainder: Inline | undefined = node;
        for (const record of within) {
          if (!remainder) { result.push(divider(record)); continue; }
          const [before, after] = splitInline(remainder, record.offset, source);
          if (before) result.push(before);
          result.push(divider(record)); remainder = after;
        }
        if (remainder) result.push(remainder);
      } else {
        result.push(node);
        // Structural Markdown is indivisible. Place its factual process marker
        // immediately after the block, preserving the original render/source.
        for (const record of within) result.push(divider(record));
      }
    }
    while (index < breaks.length) result.push(divider(breaks[index++]));
    tree.children = result;
  };
}
