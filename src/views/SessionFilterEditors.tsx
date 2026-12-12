import { ChevronDown, Plus } from "lucide-react";
import { DeleteButton } from "@/components/ui/delete-button";
import { deleteConfirmLabels } from "@/lib/deleteConfirmLabels";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Slider } from "@/components/ui/slider";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  KEYVALUE_OPS,
  fieldCoverage,
  fieldKind,
  keyvalueConditionsReady,
  keyvalueValueVisible,
  type KeyvalueCondition,
  type KeyvalueOp,
} from "../lib/keyvalueFilter";
import { SHAPE_BUFFER_SLIDER_MAX, shapeBufferMeters, shapeStepReady, type ShapeLoadResult } from "../lib/shapeFilter";
import type { MetadataField, MetadataStep } from "../models/metadataSession";
import { textLocale, type Text } from "./sessionWorkspaceText";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";

function keyvalueOperatorLabel(op: KeyvalueOp, text: Text) {
  const label = {
    "==": text("等于", "Equals", "Igual a", "等しい"),
    "!=": text("不等于", "Does not equal", "Distinto de", "等しくない"),
    ">": text("大于", "Greater than", "Mayor que", "より大きい"),
    ">=": text("大于或等于", "At least", "Mayor o igual que", "以上"),
    "<": text("小于", "Less than", "Menor que", "より小さい"),
    "<=": text("小于或等于", "At most", "Menor o igual que", "以下"),
    contains: text("包含", "Contains", "Contiene", "含む"),
    not_contains: text("不包含", "Does not contain", "No contiene", "含まない"),
    empty: text("为空", "Is empty", "Está vacío", "空である"),
    not_empty: text("不为空", "Is not empty", "No está vacío", "空ではない"),
  }[op];
  return label ? `${op} · ${label}` : op;
}

function FilterPreview({ ready, notReadyLabel, disabled, preview, previewPending, previewError, highlight, onHighlight, text }: {
  ready: boolean;
  notReadyLabel: string;
  disabled: boolean;
  preview: { after: number; elapsedMs: number } | null;
  previewPending: boolean;
  previewError: string;
  highlight: boolean;
  onHighlight: (value: boolean) => void;
  text: Text;
}) {
  const highlightId = useId();
  return <div className="session-filter-preview">
    <div className="session-actions">
      <span role="status" aria-live="polite" aria-atomic="true">
        {!ready ? <Badge className="text-[12px]" variant="outline">{notReadyLabel}</Badge>
          : previewPending ? <Badge className="text-[12px]" variant="secondary">{text("正在计算命中数…", "Counting matches…", "Calculando coincidencias…", "命中数を計算中…")}</Badge>
            : preview ? <Badge className="text-[12px]" variant="default">{text("命中", "Matches", "Coincidencias", "命中")}: {preview.after.toLocaleString(textLocale(text))} · {preview.elapsedMs} ms</Badge>
              : <Badge className="text-[12px]" variant="outline">{text("尚未预览", "No preview yet", "Sin vista previa", "プレビュー未実行")}</Badge>}
      </span>
      <Field orientation="horizontal" className="w-auto">
        <Checkbox id={highlightId} checked={highlight} disabled={disabled || !preview} onCheckedChange={(checked) => onHighlight(checked === true)} />
        <FieldLabel htmlFor={highlightId}>{text("在地图高亮命中点", "Highlight matches on map", "Resaltar coincidencias en el mapa", "地図で命中点を強調")}</FieldLabel>
      </Field>
    </div>
    {previewError && <FieldError>{previewError}</FieldError>}
  </div>;
}

export function KeyvalueFilterEditor({ conditions, logic, fields, disabled, previewTarget, preview, previewPending, previewError, highlight, onHighlight, onChange, validationError, focusTargetId, text }: {
  conditions: KeyvalueCondition[];
  logic: string;
  fields: MetadataField[];
  disabled: boolean;
  previewTarget: boolean;
  preview: { after: number; elapsedMs: number } | null;
  previewPending: boolean;
  previewError: string;
  highlight: boolean;
  onHighlight: (value: boolean) => void;
  onChange: (conditions: KeyvalueCondition[], logic: string) => void;
  validationError?: string;
  focusTargetId?: string;
  text: Text;
}) {
  const editorId = useId();
  const validationErrorId = `${focusTargetId ?? editorId}-error`;
  const complete = keyvalueConditionsReady(conditions);
  const update = (index: number, patch: Partial<KeyvalueCondition>) => {
    onChange(conditions.map((condition, current) => (current === index ? { ...condition, ...patch } : condition)), logic);
  };
  return <div className="session-filter-editor" role="group" aria-label={text("字段筛选条件", "Field filter conditions", "Condiciones del filtro", "フィールド絞り込み条件")} aria-describedby={validationError ? validationErrorId : undefined}>
    <FieldDescription id={`${editorId}-instructions`}>{text("选择字段、比较方式和比较值，再选择全部或任一条件满足。", "Choose a field, comparison and value, then match all or any conditions.", "Elige campo, comparación y valor; combina todas o cualquiera de las condiciones.", "フィールド、比較方法、値を選び、すべてまたはいずれかの条件で絞り込みます。")}</FieldDescription>
    <div className="session-actions">
      <ToggleGroup type="single" variant="outline" value={logic} aria-label={text("条件组合方式", "Combine conditions", "Combinar condiciones", "条件の組み合わせ")} aria-describedby={`${editorId}-instructions`} onValueChange={(value) => { if (value) onChange(conditions, value); }} disabled={disabled}>
        <ToggleGroupItem value="and">{text("全部满足", "Match all", "Todas", "すべて一致")}</ToggleGroupItem>
        <ToggleGroupItem value="or">{text("任一满足", "Match any", "Cualquiera", "いずれか一致")}</ToggleGroupItem>
      </ToggleGroup>
      <Button id={conditions.length ? undefined : focusTargetId} type="button" variant="outline" disabled={disabled} aria-describedby={validationError ? validationErrorId : undefined} onClick={() => onChange([...conditions, { key: "", op: "==", value: "" }], logic)}><Plus size={15} aria-hidden="true" />{text("添加条件", "Add condition", "Añadir condición", "条件を追加")}</Button>
    </div>
    {!fields.length && <FieldDescription>{text("当前输入没有可选字段。请选择输入元信息，并刷新结果检查。", "No fields are available. Select input metadata and refresh the result inspection.", "No hay campos disponibles. Selecciona los metadatos de entrada y actualiza la inspección.", "選択できるフィールドがありません。入力メタデータを選び、結果確認を更新してください。")}</FieldDescription>}
    {conditions.map((condition, index) => {
      const field = fields.find((item) => item.key === condition.key);
      const kind = fieldKind(field);
      const conditionId = `${editorId}-${index}`;
      const fieldId = index === 0 && focusTargetId ? focusTargetId : `${conditionId}-field`;
      const valueMissing = condition.value === undefined || condition.value === null;
      const name = (zh: string, en: string, es: string, ja: string) => text(`条件 ${index + 1}：${zh}`, `Condition ${index + 1}: ${en}`, `Condición ${index + 1}: ${es}`, `条件 ${index + 1}：${ja}`);
      return <div className="session-actions session-filter-condition" key={index}>
        <Field className="min-w-0 flex-1">
        <FieldLabel htmlFor={fieldId}>{text("字段", "Field", "Campo", "フィールド")}</FieldLabel>
        <Select value={"value:" + String(condition.key)} disabled={disabled} onValueChange={(value) => { const selectedValue = value.slice(6);
            const key = selectedValue;
            const nextField = fields.find((item) => item.key === key);
            const needsBoolean = fieldKind(nextField) === "boolean" && keyvalueValueVisible(condition.op);
            update(index, { key, ...(needsBoolean && typeof condition.value !== "boolean" ? { value: false } : {}) });
          }}><SelectTrigger id={fieldId} aria-label={name("字段", "Field", "Campo", "フィールド")} aria-required="true" aria-invalid={!!validationError && !condition.key.trim()} aria-describedby={`${editorId}-coverage${validationError ? ` ${validationErrorId}` : ""}`} className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>
          <SelectItem value={"value:" + ""}>{text("选择字段", "Select field", "Elegir campo", "フィールドを選択")}</SelectItem>
          {fields.map((item) => {
            const label = item.label && text(item.label["zh-CN"] || item.label.en, item.label.en, item.label.es || item.label.en, item.label.ja || item.label.en);
            return <SelectItem key={item.key} value={"value:" + item.key}>{`${label ? `${label} (${item.key})` : item.key} · ${Math.round(fieldCoverage(item) * 100)}%`}</SelectItem>;
          })}
        </SelectGroup></SelectContent></Select>
        </Field>
        <Field className="min-w-0 flex-1">
        <FieldLabel htmlFor={`${conditionId}-operator`}>{text("比较方式", "Comparison", "Comparación", "比較方法")}</FieldLabel>
        <Select value={String(condition.op)} disabled={disabled} onValueChange={(value) => {
            const op = value;
            const visible = keyvalueValueVisible(op);
            const nextValue = visible ? (kind === "boolean" ? typeof condition.value === "boolean" ? condition.value : false : condition.value ?? "") : undefined;
            update(index, { op, value: nextValue });
          }}><SelectTrigger id={`${conditionId}-operator`} aria-label={name("比较方式", "Comparison", "Comparación", "比較方法")} aria-invalid={!!validationError && !(KEYVALUE_OPS as readonly string[]).includes(condition.op)} aria-describedby={validationError ? validationErrorId : undefined} className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>
          {KEYVALUE_OPS.map((op) => <SelectItem key={op} value={String(op)}>{keyvalueOperatorLabel(op, text)}</SelectItem>)}
        </SelectGroup></SelectContent></Select>
        </Field>
        {keyvalueValueVisible(condition.op) && <Field className="min-w-0 flex-1">
        <FieldLabel htmlFor={`${conditionId}-value`}>{text("比较值", "Value", "Valor", "比較値")}</FieldLabel>
        {kind === "boolean"
          ? <Select value={String(condition.value === true ? "true" : "false")} disabled={disabled} onValueChange={(value) => update(index, { value: value === "true" })}><SelectTrigger id={`${conditionId}-value`} aria-label={name("比较值", "Value", "Valor", "比較値")} aria-required="true" aria-invalid={!!validationError && valueMissing} aria-describedby={validationError ? validationErrorId : undefined} className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>
              <SelectItem value={"true"}>{text("是", "true", "sí", "はい")}</SelectItem>
              <SelectItem value={"false"}>{text("否", "false", "no", "いいえ")}</SelectItem>
            </SelectGroup></SelectContent></Select>
          : <Input id={`${conditionId}-value`} aria-label={name("比较值", "Value", "Valor", "比較値")} aria-required="true" aria-invalid={!!validationError && valueMissing} aria-describedby={validationError ? validationErrorId : undefined} value={condition.value === undefined || condition.value === null ? "" : String(condition.value)} disabled={disabled}
              onChange={(event) => update(index, { value: event.target.value })} />}
        </Field>}
        <DeleteButton size="sm" disabled={disabled} labels={{ delete: text(`删除条件 ${index + 1}`, `Remove condition ${index + 1}`, `Eliminar condición ${index + 1}`, `条件 ${index + 1} を削除`), ...deleteConfirmLabels(text) }} onConfirm={() => onChange(conditions.filter((_, current) => current !== index), logic)} />
      </div>;
    })}
    <FieldDescription id={`${editorId}-coverage`}>{text("字段占比 = 字段存在且非 null 的记录数 ÷ 当前输入记录数。", "Field coverage = records with a non-null field ÷ current input records.", "Cobertura = registros con el campo no null ÷ registros de la entrada actual.", "フィールドの割合 = 値が存在し null ではない件数 ÷ 現在の入力件数。")}</FieldDescription>
    <Collapsible>
      <CollapsibleTrigger asChild><Button type="button" variant="ghost" size="sm">{text("比较规则与空值说明", "Comparison and empty-value rules", "Reglas de comparación y valores vacíos", "比較と空値のルール")}<ChevronDown size={14} aria-hidden="true" /></Button></CollapsibleTrigger>
      <CollapsibleContent>
        <FieldDescription>{text("contains / not_contains 忽略大小写，按子串匹配。empty 匹配缺失字段、null、空字符串、空数组和空对象；not_empty 相反。其他比较需要字段存在。", "contains / not_contains uses case-insensitive substring matching. empty matches missing fields, null, empty strings, arrays and objects; not_empty is the reverse. Other comparisons require the field to exist.", "contains / not_contains busca subcadenas sin distinguir mayúsculas. empty incluye campos ausentes, null y cadenas, listas y objetos vacíos; not_empty es lo contrario. Las demás comparaciones requieren el campo.", "contains / not_contains は大文字と小文字を区別しない部分一致です。empty は欠落フィールド、null、空文字列、空配列、空オブジェクトに一致し、not_empty はその逆です。他の比較はフィールドの存在が必要です。")}</FieldDescription>
        <FieldDescription>{text("两侧都是数字或数字文本时按数值比较；否则 == / != 按字符串比较，范围比较不匹配。字段占比仍计入空字符串和空数组。", "Compare numerically when both sides are numbers or numeric text. Otherwise, == / != compares strings, and range comparisons do not match. Coverage still counts empty strings and arrays.", "Si ambos lados son números o texto numérico, se comparan como números. Si no, == / != compara cadenas y los rangos no coinciden. La cobertura incluye cadenas y listas vacías.", "両辺が数値または数値の文字列なら数値として比較します。それ以外は == / != を文字列として比較し、大小の比較には一致しません。割合には空文字列と空配列も含みます。")}</FieldDescription>
      </CollapsibleContent>
    </Collapsible>
    {validationError && <FieldError id={validationErrorId}>{validationError}</FieldError>}
    {previewTarget && <FilterPreview ready={complete} notReadyLabel={text("请完善筛选条件", "Complete the conditions", "Completa las condiciones", "条件を入力してください")} disabled={disabled} preview={preview} previewPending={previewPending} previewError={previewError} highlight={highlight} onHighlight={onHighlight} text={text} />}
  </div>;
}

export function ShapeFilterEditor({ step, shape, disabled, previewTarget, preview, previewPending, previewError, highlight, onHighlight, onChooseFile, onBufferChange, onModeChange, validationError, focusTargetId, text }: {
  step: MetadataStep;
  shape: ShapeLoadResult | null;
  disabled: boolean;
  previewTarget: boolean;
  preview: { after: number; elapsedMs: number } | null;
  previewPending: boolean;
  previewError: string;
  highlight: boolean;
  onHighlight: (value: boolean) => void;
  onChooseFile: () => void;
  onBufferChange: (meters: number) => void;
  onModeChange: (mode: string) => void;
  validationError?: string;
  focusTargetId?: string;
  text: Text;
}) {
  const editorId = useId();
  const validationErrorId = `${focusTargetId ?? editorId}-error`;
  const buffer = shapeBufferMeters(step);
  const [draft, setDraft] = useState<string | null>(null);
  const draftInvalid = draft !== null && (draft.trim() === "" || !Number.isFinite(Number(draft)) || Number(draft) < 0);
  const mode = step.mode === "exclude" ? "exclude" : "include";
  const updateDraft = (raw: string) => {
    setDraft(raw);
    const parsed = Number(raw);
    if (raw !== "" && Number.isFinite(parsed) && parsed >= 0) onBufferChange(parsed);
  };
  return <div className="session-filter-editor" role="group" aria-label={text("形状筛选", "Shape filter", "Filtro de forma", "シェイプ絞り込み")} aria-describedby={validationError ? validationErrorId : undefined}>
    <Field>
      <FieldLabel htmlFor={`${editorId}-path`}>{text("形状文件", "Shape file", "Archivo de forma", "シェイプファイル")}</FieldLabel>
      <div className="session-path">
        <Input id={`${editorId}-path`} readOnly value={typeof step.shape_path === "string" ? step.shape_path : ""} placeholder={text("选择 Shapefile、ZIP 或 GeoJSON", "Choose a shapefile, ZIP or GeoJSON", "Elige un shapefile, ZIP o GeoJSON", "Shapefile・ZIP・GeoJSON を選択")} />
        <Button id={focusTargetId} type="button" variant="outline" disabled={disabled} aria-describedby={validationError ? validationErrorId : undefined} onClick={onChooseFile}>{text("选择形状文件", "Choose shape file", "Elegir archivo de forma", "シェイプを選択")}</Button>
      </div>
    </Field>
    {shape && <FieldDescription>{text("形状要素", "Features", "Elementos", "フィーチャ")}: {shape.featureCount.toLocaleString(textLocale(text))} · {text("顶点", "Vertices", "Vértices", "頂点")}: {shape.vertexCount.toLocaleString(textLocale(text))} · bbox: {shape.bbox.map((value) => value.toFixed(4)).join(", ")}</FieldDescription>}
    <div className="session-fields">
      <Field data-invalid={draftInvalid}>
        <FieldLabel id={`${editorId}-buffer-label`} htmlFor={`${editorId}-buffer`}>{text("缓冲距离（米）", "Buffer distance (meters)", "Distancia de búfer (metros)", "バッファ距離（メートル）")}</FieldLabel>
        <div className="session-actions">
          <Slider className="min-w-[120px] flex-1" value={[Math.min(buffer, SHAPE_BUFFER_SLIDER_MAX)]} max={SHAPE_BUFFER_SLIDER_MAX} step={1} disabled={disabled} aria-labelledby={`${editorId}-buffer-label`} aria-describedby={`${editorId}-buffer-help`} onValueChange={(value) => { setDraft(null); onBufferChange(value[0] ?? 0); }} />
          <Input id={`${editorId}-buffer`} type="number" min={0} step="any" className="w-[110px]" value={draft ?? String(buffer)} disabled={disabled} aria-invalid={draftInvalid} aria-describedby={`${editorId}-buffer-help${draftInvalid ? ` ${editorId}-buffer-error` : ""}`} onChange={(event) => updateDraft(event.target.value)} onBlur={() => setDraft(null)} />
        </div>
        <FieldDescription id={`${editorId}-buffer-help`}>{text("滑杆范围 0–1000 米；更大距离可直接输入。", "Slider range: 0–1000 meters. Enter larger distances directly.", "Rango: 0–1000 metros. Escribe directamente distancias mayores.", "スライダーは 0～1000 メートルです。それ以上は直接入力できます。")}</FieldDescription>
        {draftInvalid && <FieldError id={`${editorId}-buffer-error`}>{text("请输入不小于 0 的距离。离开输入框将恢复上一个有效值。", "Enter a distance of 0 or more. Leaving the field restores the last valid value.", "Introduce una distancia de 0 o más. Al salir se restaura el último valor válido.", "0 以上の距離を入力してください。入力欄を離れると直前の有効値に戻ります。")}</FieldError>}
      </Field>
      <Field>
        <FieldLabel htmlFor={`${editorId}-mode`}>{text("保留方式", "Retention", "Retención", "保持方式")}</FieldLabel>
        <Select value={String(mode)} disabled={disabled} onValueChange={(value) => onModeChange(value)}><SelectTrigger id={`${editorId}-mode`} className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>
          <SelectItem value={"include"}>{text("保留形状范围内", "Keep inside the shape", "Mantener dentro de la forma", "範囲内を保持")}</SelectItem>
          <SelectItem value={"exclude"}>{text("排除形状范围内", "Exclude inside the shape", "Excluir dentro de la forma", "範囲内を除外")}</SelectItem>
        </SelectGroup></SelectContent></Select>
      </Field>
    </div>
    {validationError && <FieldError id={validationErrorId}>{validationError}</FieldError>}
    {previewTarget && <FilterPreview ready={shapeStepReady(step)} notReadyLabel={text("请选择形状文件", "Choose a shape file", "Elige un archivo", "シェイプを選択してください")} disabled={disabled} preview={preview} previewPending={previewPending} previewError={previewError} highlight={highlight} onHighlight={onHighlight} text={text} />}
  </div>;
}
