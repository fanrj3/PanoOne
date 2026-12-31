import { Fragment, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import {
  ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ChartNoAxesCombined, Copy, Database, FileOutput, Filter, GripVertical,
  Plus, Puzzle, Search, Shuffle, TriangleAlert, WandSparkles, X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DeleteButton } from "@/components/ui/delete-button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { metadataFlowLayout, nearestFlowGap } from "./metadataFlowLayout";
import { deleteConfirmLabels } from "../lib/deleteConfirmLabels";
import { metadataColumnLabel } from "../lib/metadataPresentation";
import type { MetadataOperation, MetadataStep, MetadataStepIssue } from "../models/metadataSession";
import { metadataOperationGroups } from "./metadataOperationGroups";
import { HelpTip } from "./SessionIndicators";
import { countText, recordForms, textLocale, type Text } from "./sessionWorkspaceText";
import "./MetadataFlowEditor.css";

const icons = { clean: WandSparkles, filter: Filter, sample: Shuffle, analyze: ChartNoAxesCombined, custom: Puzzle };

type Props = {
  text: Text;
  steps: MetadataStep[];
  operations: MetadataOperation[];
  quick: MetadataOperation[];
  label: (name: string) => string;
  issues: MetadataStepIssue[];
  disabled: boolean;
  inputName: string;
  inputCount: number;
  resultName: string;
  preview: { position: number; after: number } | null;
  editing: number | null;
  onEdit: (position: number | null) => void;
  onInsert: (item: MetadataOperation, position: number, keepOpen?: boolean) => void;
  onChange: (next: MetadataStep[], edit: number | null) => void;
  onPlugins: () => void;
  renderFields: (position: number) => ReactNode;
};

type Groups = ReturnType<typeof metadataOperationGroups>;

function OperationPicker({ groups, text, label, steps, onPick }: {
  groups: Groups; text: Text; label: Props["label"]; steps?: MetadataStep[];
  onPick: (item: MetadataOperation, position?: number, keepOpen?: boolean) => void;
}) {
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState<number | undefined>(steps?.length);
  const [continuous, setContinuous] = useState(false);
  const [lastAdded, setLastAdded] = useState("");
  const placement = text("插入位置", "Insert at", "Insertar en", "挿入位置");
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const term = query.trim().toLowerCase();
  const matches = groups.map(group => ({
    ...group,
    operations: group.operations.filter(op => !term ||
      [group.label, op.name, label(op.name), ...(op.labels ?? [])].join(" ").toLowerCase().includes(term)),
  })).filter(group => group.operations.length);
  const placeholder = text("搜索处理操作", "Search operations", "Buscar operaciones", "処理を検索");

  function choose(item: MetadataOperation) {
    onPick(item, position, continuous);
    if (continuous && position !== undefined) {
      setPosition(position + 1);
      setLastAdded(label(item.name));
      setQuery("");
      search.current?.focus({ preventScroll: true });
    }
  }

  function navigate(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing || (event.target !== search.current && !list.current?.contains(event.target as Node))) return;
    const buttons = Array.from(list.current?.querySelectorAll<HTMLButtonElement>("button") ?? []);
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Enter" && event.target === search.current) {
      event.preventDefault();
      buttons[0]?.click();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = event.key === "ArrowDown" ? index + 1 : index < 0 ? buttons.length - 1 : index - 1;
      (buttons[next] ?? search.current)?.focus();
    }
  }
  return <div className="flow-picker" onKeyDown={navigate}>
    <div className="flow-picker-search">
      <Search aria-hidden="true" />
      <Input ref={search} autoComplete="off" aria-label={placeholder} placeholder={placeholder} value={query}
        onChange={event => { setQuery(event.target.value); if (list.current) list.current.scrollTop = 0; }} />
    </div>
    {steps && <div className="flow-position">
      <span>{placement}</span>
      <Select value={String(position)} onValueChange={value => setPosition(Number(value))}>
        <SelectTrigger aria-label={placement} size="sm"><SelectValue /></SelectTrigger>
        <SelectContent position="popper" align="end" className="flow-position-options">
          <SelectGroup>
            <SelectItem value={String(steps.length)}>{text("流程末尾", "End of flow", "Al final", "末尾")}</SelectItem>
            <SelectItem value="0">{text("流程开头", "Start of flow", "Al inicio", "先頭")}</SelectItem>
            {steps.slice(0, -1).map((step, index) => <SelectItem key={index} value={String(index + 1)}>
              {text("在", "After", "Después de", "")} {String(index + 1).padStart(2, "0")} · {label(step.name)}{text(" 后", "", "", "の後")}
            </SelectItem>)}
          </SelectGroup>
        </SelectContent>
      </Select>
    </div>}
    <div ref={list} className="flow-picker-list">
      {matches.map(group => {
        const Icon = icons[group.kind];
        return <div key={group.kind} role="group" aria-label={group.label} data-kind={group.kind}>
          <strong>{group.label}</strong>
          {group.operations.map(item => <Button key={item.name} type="button" size="sm" variant="ghost"
            data-flow-operation={item.name} onClick={() => choose(item)}>
            <Icon aria-hidden="true" />{label(item.name)}
          </Button>)}
        </div>;
      })}
      {!matches.length && <p role="status">{text("没有匹配的操作", "No matching operations", "No hay coincidencias", "一致する処理がありません")}</p>}
    </div>
    {steps && <div className="flow-picker-footer">
      <label><Checkbox checked={continuous} onCheckedChange={checked => setContinuous(checked === true)} />
        {text("连续添加", "Keep adding", "Añadir varios", "連続追加")}
      </label>
      <span role="status" title={lastAdded}>{lastAdded && text("已添加 ", "Added ", "Añadido ", "追加済み ") + lastAdded}</span>
      <PopoverClose asChild><Button type="button" size="sm" variant="ghost">{text("完成", "Done", "Listo", "完了")}</Button></PopoverClose>
    </div>}
  </div>;
}

/** Stays next to the flow heading even when the last gap is outside the visible rows. */
export function MetadataFlowAdd({ steps, operations, text, label, disabled, onInsert }:
  Pick<Props, "steps" | "operations" | "text" | "label" | "disabled" | "onInsert">) {
  const [open, setOpen] = useState(false);
  const title = text("添加节点", "Add node", "Añadir nodo", "ノードを追加");
  if (!steps.length || !operations.length) return null;
  return <Popover modal={false} open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <Button type="button" variant="outline" size="sm" data-flow-append disabled={disabled}
        onKeyDown={event => { if (event.key === "Escape") setOpen(false); }}>
        <Plus aria-hidden="true" />{title}
      </Button>
    </PopoverTrigger>
    {open && <PopoverContent className="flow-picker-surface" aria-label={title} align="end" sideOffset={6} collisionPadding={12}
      onCloseAutoFocus={event => { if (document.activeElement !== document.body) event.preventDefault(); }}>
      <OperationPicker groups={metadataOperationGroups(operations, text)}
        text={text} label={label} steps={steps} onPick={(item, position, continuous) => {
          if (!continuous) setOpen(false);
          if (!disabled) onInsert(item, position ?? steps.length, continuous);
        }} />
    </PopoverContent>}
  </Popover>;
}

function settingsSummary(step: MetadataStep, text: Text) {
  const locale = textLocale(text);
  switch (step.name) {
    case "random_sample":
      if (step.mode === "count" && Number(step.count) > 0) return countText(text, Number(step.count), recordForms);
      if (step.mode === "fraction" && Number(step.frac) > 0) return Number(step.frac).toLocaleString(locale, { style: "percent", maximumFractionDigits: 2 });
      break;
    case "filter_by_interval":
      if (Number(step.interval) > 0) return Number(step.interval).toLocaleString(locale) + " m";
      break;
    case "filter_date_range":
      if (step.from && step.to) {
        const from = String(step.from).slice(0, 4), to = String(step.to).slice(0, 4);
        return from === to ? from : from + "–" + to;
      }
      break;
    case "filter_year":
      if (Array.isArray(step.years)) return step.years.join(", ");
      break;
  }
  return "";
}

type Drag = {
  from: number;
  pointerId: number;
  originX: number;
  originY: number;
  startScroll: number;
  gaps: { x: number; y: number }[];
  maxScroll: number;
  x: number;
  y: number;
  frame?: number;
};

// A slot is a gap in the original chain. Moving a node across its own gap removes one earlier position.
export function MetadataFlowEditor(props: Props) {
  const { steps, operations, quick, label, issues, disabled, text, editing, onEdit, onInsert, onChange, preview } = props;
  const groups = useMemo(() => metadataOperationGroups(operations, text), [operations, text]);
  const [picker, setPicker] = useState<number | null>(null);
  const lane = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const viewport = lane.current!;
    const measure = () => setWidth(viewport.clientWidth);
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    measure();
    return () => observer.disconnect();
  }, []);
  const layout = metadataFlowLayout(steps.length, width);
  const [dropSlot, setDropSlot] = useState<number | null>(null);
  const focusNext = useRef<number | null>(null);
  const lastSteps = useRef(steps);
  const add = text("添加节点", "Add node", "Añadir nodo", "ノードを追加");
  const close = text("关闭", "Close", "Cerrar", "閉じる");
  const input = text("输入数据", "Input", "Entrada", "入力");
  const output = text("处理结果", "Output", "Salida", "出力");
  const completePreview = preview && preview.position === steps.length - 1;

  function reveal(button: HTMLElement | null) {
    const viewport = lane.current;
    if (!viewport || !button) return;
    const bounds = viewport.getBoundingClientRect(), rect = button.getBoundingClientRect();
    const pad = 18;
    if (rect.bottom > bounds.bottom - pad) viewport.scrollTop += rect.bottom - bounds.bottom + pad;
    else if (rect.top < bounds.top + pad) viewport.scrollTop -= bounds.top - rect.top + pad;
  }

  useLayoutEffect(() => {
    const previous = lastSteps.current;
    lastSteps.current = steps;
    const inserted = steps.length === previous.length + 1 ? steps.findIndex((step, index) => step !== previous[index]) : null;
    const position = editing ?? focusNext.current ?? inserted;
    if (position === null) return;
    const target = lane.current?.querySelector<HTMLElement>('[data-flow-node="' + position + '"]')
      ?? lane.current?.querySelector<HTMLElement>("[data-flow-insert]");
    reveal(target ?? null);
    if (focusNext.current !== null && editing === null) target?.focus({ preventScroll: true });
    focusNext.current = null;
  }, [editing, steps, width]);

  function move(from: number, to: number, stayOpen: boolean) {
    if (disabled || from === to || to < 0 || to >= steps.length) return;
    const next = [...steps];
    next.splice(to, 0, ...next.splice(from, 1));
    if (!stayOpen) focusNext.current = to;
    onChange(next, stayOpen ? to : null);
  }

  function cancelDrag() {
    const current = drag.current;
    if (!current) return;
    if (current.frame !== undefined) cancelAnimationFrame(current.frame);
    lane.current?.style.removeProperty("--flow-shift-x");
    lane.current?.style.removeProperty("--flow-shift-y");
    drag.current = null;
    setDropSlot(null);
  }
  useLayoutEffect(() => {
    if (disabled) setPicker(null);
    return cancelDrag;
  }, [disabled, steps, width]);

  function startDrag(event: PointerEvent<HTMLSpanElement>, from: number) {
    const viewport = lane.current;
    if (disabled || !event.isPrimary || event.button !== 0 || !viewport) return;
    event.preventDefault();
    event.currentTarget.closest("[data-flow-item]")?.querySelector<HTMLElement>("[data-flow-node]")?.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    // The track stays in place during a drag. Only the grabbed tile moves.
    const gaps = Array.from(viewport.querySelectorAll<HTMLElement>("[data-flow-gap]"), node => {
      const box = node.getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    });
    const state: Drag = { from, pointerId: event.pointerId, originX: event.clientX, originY: event.clientY,
      x: event.clientX, y: event.clientY, gaps, startScroll: viewport.scrollTop,
      maxScroll: viewport.scrollHeight - viewport.clientHeight };
    drag.current = state;
    const tick = () => {
      if (drag.current !== state) return;
      const bounds = viewport.getBoundingClientRect();
      const dx = state.x - state.originX, dy = state.y - state.originY;
      if (Math.hypot(dx, dy) >= 4 || state.startScroll !== viewport.scrollTop) {
        if (state.y < bounds.top + 32) viewport.scrollTop -= 9;
        else if (state.y > bounds.bottom - 32) viewport.scrollTop = Math.min(state.maxScroll, viewport.scrollTop + 9);
        const scrolled = viewport.scrollTop - state.startScroll;
        viewport.style.setProperty("--flow-shift-x", dx + "px");
        viewport.style.setProperty("--flow-shift-y", (dy + scrolled) + "px");
        setDropSlot(nearestFlowGap(gaps, state.x, state.y + scrolled));
      }
      state.frame = requestAnimationFrame(tick);
    };
    tick();
  }

  function finishDrag(event: PointerEvent<HTMLSpanElement>) {
    const current = drag.current, viewport = lane.current;
    if (!current || !viewport || event.pointerId !== current.pointerId) return;
    const { from, gaps, startScroll, originX, originY } = current;
    const slot = nearestFlowGap(gaps, event.clientX, event.clientY + viewport.scrollTop - startScroll);
    const bounds = viewport.getBoundingClientRect();
    cancelDrag();
    if (Math.hypot(event.clientX - originX, event.clientY - originY) < 4) return;
    if (event.clientY >= bounds.top - 32 && event.clientY <= bounds.bottom + 32 &&
        event.clientX >= bounds.left - 32 && event.clientX <= bounds.right + 32) {
      move(from, slot > from ? slot - 1 : slot, false);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Escape" || event.nativeEvent.isComposing || event.defaultPrevented) return;
    if (picker !== null) setPicker(null);
    else if (drag.current) cancelDrag();
    else if (editing !== null) onEdit(null);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }

  function connector(position: number) {
    const edge = layout.edge(position);
    const title = !steps.length ? add : position === steps.length
      ? text("在末尾添加节点", "Append node", "Añadir al final", "末尾に追加") : text(
      `在第 ${position + 1} 步前插入节点`, `Insert node before step ${position + 1}`,
      `Insertar antes del paso ${position + 1}`, `ステップ ${position + 1} の前に挿入`);
    return <div className="flow-connector" data-flow-gap={position} style={steps.length ? edge.position : undefined}
      data-direction={steps.length ? edge.direction : "right"} data-drop={dropSlot === position || undefined}>
      {operations.length > 0 && <Popover modal={false} open={picker === position} onOpenChange={open => {
        if (open) { onEdit(null); setPicker(position); }
        else setPicker(value => value === position ? null : value);
      }}>
        <PopoverTrigger asChild>
          <Button type="button" size={steps.length ? "icon-sm" : "sm"} variant="outline" className="flow-add"
            aria-label={title} title={title} disabled={disabled} data-flow-insert={position}>
            <Plus aria-hidden="true" />{!steps.length && add}
          </Button>
        </PopoverTrigger>
        {picker === position && <PopoverContent className="flow-picker-surface" aria-label={title} align="center" sideOffset={8} collisionPadding={12}
          onCloseAutoFocus={event => { if (document.activeElement !== document.body) event.preventDefault(); }}>
          <OperationPicker groups={groups} label={label} text={text} onPick={item => {
            setPicker(null);
            if (!disabled) onInsert(item, position);
          }} />
        </PopoverContent>}
      </Popover>}
    </div>;
  }

  function node(step: MetadataStep, position: number) {
    const group = groups.find(group => group.operations.some(operation => operation.name === step.name));
    const kind = group?.kind ?? "custom";
    const Icon = icons[kind];
    const name = label(step.name);
    const definition = operations.find(operation => operation.name === step.name);
    const required = definition?.requiredFields?.map(key => metadataColumnLabel(key, textLocale(text))).join(", ");
    const help = [definition?.description, required && text("所需字段", "Required fields", "Campos obligatorios", "必須フィールド") + " · " + required].filter(Boolean).join("\n");
    const invalid = issues.some(issue => issue.position === position);
    const index = position + 1;
    const incoming = layout.edge(position).direction;
    const outgoing = layout.edge(index).direction;
    const PreviousIcon = incoming === "down" ? ArrowUp : incoming === "left" ? ArrowRight : ArrowLeft;
    const NextIcon = outgoing === "down" ? ArrowDown : outgoing === "left" ? ArrowLeft : ArrowRight;
    const previous = text(`向前移动节点 ${index}`, `Move node ${index} earlier`, `Adelantar nodo ${index}`, `ノード ${index} を前へ`);
    const next = text(`向后移动节点 ${index}`, `Move node ${index} later`, `Retrasar nodo ${index}`, `ノード ${index} を後ろへ`);
    const duplicate = text("复制节点", "Duplicate node", "Duplicar nodo", "ノードを複製");
    const description = invalid ? text("检查参数", "Check settings", "Revisar ajustes", "設定を確認")
      : preview?.position === position ? countText(text, preview.after, recordForms) : settingsSummary(step, text) || group?.label;
    const wide = step.name === "filter_by_shape" || step.name === "filter_by_keyvalue";
    return <div data-flow-item="" style={layout.node(index)} data-kind={kind} data-dragging={dropSlot !== null && drag.current?.from === position || undefined}>
      <Popover modal={false} open={editing === position} onOpenChange={open => {
        if (open) { setPicker(null); onEdit(position); }
        else if (editing === position) onEdit(null);
      }}>
        <div className="flow-node" data-selected={editing === position || undefined} data-invalid={invalid || undefined}>
          {steps.length > 1 && <span data-flow-grip="" aria-hidden="true" title={text("拖动排序", "Drag to reorder", "Arrastra para reordenar", "ドラッグで並べ替え")}
            onPointerDown={event => startDrag(event, position)}
            onPointerMove={event => { if (drag.current?.pointerId === event.pointerId) { drag.current.x = event.clientX; drag.current.y = event.clientY; } }}
            onPointerUp={finishDrag} onLostPointerCapture={cancelDrag}><GripVertical /></span>}
          <PopoverTrigger asChild>
            <button type="button" data-flow-node={position} data-operation={step.name} disabled={disabled} aria-invalid={invalid} title={name}
              onKeyDown={event => {
                if (!event.altKey || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
                event.preventDefault();
                // Previous/next follow the direction of the row, including its turns.
                const reversed = incoming === "left" || outgoing === "left";
                const forward = event.key === "ArrowDown" || event.key === (reversed ? "ArrowLeft" : "ArrowRight");
                move(position, position + (forward ? 1 : -1), false);
              }} aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown">
              {invalid ? <TriangleAlert aria-hidden="true" /> : <Icon aria-hidden="true" />}
              <span><small>{String(index).padStart(2, "0")} · {description}</small><strong>{name}</strong></span>
            </button>
          </PopoverTrigger>
        </div>
        {editing === position && <PopoverContent className="flow-inspector" data-wide={wide || undefined} sideOffset={9}
          collisionPadding={12} aria-label={name} onCloseAutoFocus={event => {
            // Keep focus on an outside control or a newly opened node.
            if (document.activeElement !== document.body) event.preventDefault();
          }}
          onOpenAutoFocus={event => {
            event.preventDefault();
            const panel = event.target as HTMLElement;
            if (!panel.contains(document.activeElement)) {
              const focus = panel.querySelector<HTMLElement>("input:not([disabled]), textarea, [role=combobox]")
                ?? panel.querySelector<HTMLElement>("[data-node-close]");
              focus?.focus({ preventScroll: true });
            }
          }}>
          <div className="flow-inspector-header">
            <strong>{index}. {name}</strong>
            {help && <HelpTip name={name} label={help} />}
            <PopoverClose asChild><Button type="button" data-node-close variant="ghost" size="icon-sm" aria-label={close}><X /></Button></PopoverClose>
          </div>
          <fieldset className="session-disabled-fieldset flow-inspector-body" disabled={disabled} id={"metadata-step-" + position} tabIndex={-1}>
            {definition && !definition.fields.length && !wide && <p className="session-description">{text("此操作无需设置参数。", "No settings required.", "No requiere ajustes.", "パラメーターは不要です。")}</p>}
            {props.renderFields(position)}
          </fieldset>
          <div className="flow-inspector-actions">
            <Button type="button" size="icon-sm" variant="ghost" disabled={disabled || !position} aria-label={previous} title={previous} onClick={() => move(position, position - 1, true)}><PreviousIcon /></Button>
            <Button type="button" size="icon-sm" variant="ghost" disabled={disabled || index === steps.length} aria-label={next} title={next} onClick={() => move(position, position + 1, true)}><NextIcon /></Button>
            <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => {
              const copy = [...steps];
              copy.splice(index, 0, structuredClone(step));
              onChange(copy, index);
            }}><Copy />{duplicate}</Button>
            <DeleteButton size="sm" disabled={disabled} labels={{ delete: text(`移除步骤 ${index}`, `Remove step ${index}`, `Eliminar paso ${index}`, `ステップ ${index} を削除`), ...deleteConfirmLabels(text) }}
              onConfirm={() => {
                focusNext.current = Math.max(0, Math.min(position, steps.length - 2));
                onChange(steps.filter((_, i) => i !== position), null);
              }} />
          </div>
        </PopoverContent>}
      </Popover>
    </div>;
  }

  return <div data-metadata-operations="" className="metadata-flow-editor" onKeyDown={onKeyDown}>
    <div className="flow-viewport" ref={lane} data-empty={!steps.length} data-wrapped={layout.rows > 1 || undefined} role="group"
      aria-label={text("处理流程", "Processing flow", "Flujo de procesamiento", "処理フロー")}>
      <div className="flow-track" style={steps.length ? { gridTemplateColumns: layout.gridTemplateColumns, paddingInline: layout.paddingInline } : undefined}>
        <div className="flow-endpoint" style={layout.node(0)} title={props.inputName}><Database aria-hidden="true" />
          <span><strong>{input}</strong><small>{countText(text, props.inputCount, recordForms)}</small></span>
        </div>
        {steps.map((step, index) => <Fragment key={index + ":" + step.name}>
          {connector(index)}{node(step, index)}
        </Fragment>)}
        {connector(steps.length)}
        <div className="flow-endpoint flow-output" style={layout.node(steps.length + 1)} title={props.resultName || output}><FileOutput aria-hidden="true" />
          <span><strong>{output}</strong><small>{completePreview ? countText(text, preview.after, recordForms)
            : props.resultName.trim() || text("自动命名", "Auto", "Auto", "自動命名")}</small></span>
        </div>
      </div>
    </div>
    {!steps.length && !!quick.length && <div className="flow-quick" role="group" aria-label={text("快捷添加", "Quick add", "Añadir rápidamente", "クイック追加")}>
      {quick.map(item => <Button key={item.name} type="button" size="sm" variant="ghost" onClick={() => onInsert(item, 0)}><Plus />{label(item.name)}</Button>)}
    </div>}
    {!operations.length && <div className="session-actions">
      <span className="session-description">{text("可直接规范化。筛选和抽样需要核心操作插件。", "Enable Core operations for filters and sampling.", "Activa Operaciones básicas para filtrar y muestrear.", "絞り込みと抽出にはコア操作が必要です。")}</span>
      <Button type="button" variant="outline" size="sm" onClick={props.onPlugins}>{text("管理插件", "Manage plugins", "Gestionar complementos", "プラグインを管理")}</Button>
    </div>}
  </div>;
}
