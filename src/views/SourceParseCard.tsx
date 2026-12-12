import type { Locale } from "../i18n";
import type { ParseResult } from "../controllers/downloadController";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Item, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item";
import { formatTemplate } from "../lib/uiFormatters";
import "./SourceParseCard.css";

const labels = {
  zh: {
    valid: "有效 {count}",
    duplicate: "重复 {count}",
    invalid: "无效 {count}",
    invalidTitle: "查看未能解析的行（{count}）",
    useValidOnly: "仅使用有效项",
    line: "第 {line} 行",
    more: "仅显示前 {count} 条",
    reasons: {
      PANO_ID_VALUE_EMPTY: "内容为空",
      SHORTENED_URL_NOT_SUPPORTED: "短链不支持，请使用完整的 Google Maps 链接",
      INVALID_URL: "不是可识别的 Google Maps 街景链接",
      INVALID_PANO_ID_TYPE: "不是有效的全景 ID 或链接",
    } as Record<string, string>,
  },
  en: {
    valid: "Valid {count}",
    duplicate: "Duplicate {count}",
    invalid: "Invalid {count}",
    invalidTitle: "Show the lines that failed ({count})",
    useValidOnly: "Use valid entries only",
    line: "Line {line}",
    more: "Only the first {count} are shown",
    reasons: {
      PANO_ID_VALUE_EMPTY: "The value is empty",
      SHORTENED_URL_NOT_SUPPORTED: "Shortened links are not supported; paste the full Google Maps URL",
      INVALID_URL: "Not a recognisable Google Maps Street View URL",
      INVALID_PANO_ID_TYPE: "Not a valid panorama ID or URL",
    } as Record<string, string>,
  },
  es: {
    valid: "Válidos {count}",
    duplicate: "Duplicados {count}",
    invalid: "No válidos {count}",
    invalidTitle: "Ver las líneas rechazadas ({count})",
    useValidOnly: "Usar solo las válidas",
    line: "Línea {line}",
    more: "Solo se muestran las primeras {count}",
    reasons: {
      PANO_ID_VALUE_EMPTY: "El valor está vacío",
      SHORTENED_URL_NOT_SUPPORTED: "Los enlaces cortos no son compatibles; use la URL completa de Google Maps",
      INVALID_URL: "No es una URL válida de Google Maps Street View",
      INVALID_PANO_ID_TYPE: "No es un ID de panorama ni una URL válidos",
    } as Record<string, string>,
  },
  ja: {
    valid: "有効 {count}",
    duplicate: "重複 {count}",
    invalid: "無効 {count}",
    invalidTitle: "解析できなかった行を表示（{count}）",
    useValidOnly: "有効な項目のみ使用",
    line: "{line} 行目",
    more: "先頭の {count} 件のみ表示しています",
    reasons: {
      PANO_ID_VALUE_EMPTY: "内容が空です",
      SHORTENED_URL_NOT_SUPPORTED: "短縮リンクには対応していません。Google マップの完全な URL を使用してください",
      INVALID_URL: "認識できる Google マップ ストリートビューの URL ではありません",
      INVALID_PANO_ID_TYPE: "有効なパノラマ ID でも URL でもありません",
    } as Record<string, string>,
  },
} as const;

const MAX_VISIBLE_LINES = 50;

export type SourceParseCardProps = {
  parseResult: ParseResult | null;
  language: Locale;
  canUseValidOnly: boolean;
  onUseValidOnly: () => void;
};

export function SourceParseCard({ parseResult, language, canUseValidOnly, onUseValidOnly }: SourceParseCardProps) {
  const text = labels[language];
  if (!parseResult) return null;
  const invalidLines = parseResult.invalidLines ?? [];
  const hasSummary = parseResult.count > 0 || parseResult.duplicateCount > 0 || parseResult.invalidCount > 0;
  if (!hasSummary) return null;
  const reason = (code: string) => text.reasons[code] ?? code;
  const visibleLines = invalidLines.slice(0, MAX_VISIBLE_LINES);
  return (
    <Item className="source-parse-card" variant="outline" data-invalid={parseResult.invalidCount > 0}>
      <ItemContent className="source-parse-content">
      <div className="source-parse-chips">
        <Badge variant="default">
          {formatTemplate(text.valid, { count: parseResult.count })}
        </Badge>
        {parseResult.duplicateCount > 0 ? (
          <Badge variant="secondary">
            {formatTemplate(text.duplicate, { count: parseResult.duplicateCount })}
          </Badge>
        ) : null}
        {parseResult.invalidCount > 0 ? (
          <Badge variant="destructive">
            {formatTemplate(text.invalid, { count: parseResult.invalidCount })}
          </Badge>
        ) : null}
        {canUseValidOnly && parseResult.invalidCount > 0 ? (
          <Button type="button" variant="outline" size="sm" className="source-parse-action" onClick={onUseValidOnly}>
            {text.useValidOnly}
          </Button>
        ) : null}
      </div>
      {visibleLines.length > 0 ? (
        <Collapsible className="source-parse-details">
          <CollapsibleTrigger asChild>
            <Button type="button" variant="ghost" size="sm" className="w-full justify-start">
              {formatTemplate(text.invalidTitle, { count: parseResult.invalidCount })}
              <ChevronDown className="ml-auto" size={14} aria-hidden="true" />
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
          <ul className="source-parse-lines">
            {visibleLines.map((line, index) => (
              <Item asChild variant="muted" size="xs" key={`${line.source ?? "inline"}-${line.line}-${index}`}>
              <li>
                <ItemContent>
                <ItemTitle className="source-parse-where line-clamp-none">
                  {line.source ? `${line.source} · ` : ""}
                  {formatTemplate(text.line, { line: line.line })}
                </ItemTitle>
                <ItemDescription className="line-clamp-none">{reason(line.error)}</ItemDescription>
                <ItemDescription className="line-clamp-none"><code className="source-parse-input">{line.input}</code></ItemDescription>
                </ItemContent>
              </li>
              </Item>
            ))}
          </ul>
          {parseResult.invalidCount > visibleLines.length ? (
            <p className="source-parse-more">{formatTemplate(text.more, { count: visibleLines.length })}</p>
          ) : null}
          </CollapsibleContent>
        </Collapsible>
      ) : null}
      </ItemContent>
    </Item>
  );
}
