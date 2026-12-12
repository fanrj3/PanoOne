/**
 * The accessible name of the icon-only Close button in dialogs and sheets, in the interface language. src/i18n keeps
 * the document language in step with the chosen locale, so a dialog that keeps the button needs to pass no label.
 */
const labels: Record<string, string> = { zh: "关闭", en: "Close", es: "Cerrar", ja: "閉じる" };

export function closeLabel(fallback: string): string {
  const language = typeof document === "undefined" ? "" : document.documentElement.lang.slice(0, 2).toLowerCase();
  return labels[language] ?? fallback;
}
