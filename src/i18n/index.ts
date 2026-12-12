import en from "./locales/en.json";
import { useEffect } from "react";
import { createRetryableModuleLoader } from "../lib/retryableModuleLoader";

export const fallbackLocale = "en" as const;
export const supportedLocales = ["en", "zh", "ja", "es"] as const;
export const languageStorageKey = "panoon.language.v1";

export type Locale = (typeof supportedLocales)[number];
export type I18nResource = typeof en;
export type StoredLocaleSnapshot = { locale: Locale; serializedValue: string | null };
type OptionalLocale = Exclude<Locale, typeof fallbackLocale>;
type LocaleModule = { default: I18nResource };

const documentLanguages: Record<Locale, string> = { en: "en", zh: "zh-CN", ja: "ja", es: "es" };
/** The BCP 47 tag for a locale, for Intl date and number formatting. */
export function documentLanguage(locale: Locale) {
  return documentLanguages[locale];
}

export function syncDocumentLanguage(locale: Locale) {
  if (typeof document !== "undefined") document.documentElement.lang = documentLanguages[locale];
}

export function useDocumentLanguage(locale: Locale) {
  useEffect(() => { syncDocumentLanguage(locale); }, [locale]);
}

export const languageOptions: Array<{ code: Locale; label: string }> = [
  { code: "en", label: "English" },
  { code: "zh", label: "\u7b80\u4f53\u4e2d\u6587" },
  { code: "ja", label: "\u65e5\u672c\u8a9e" },
  { code: "es", label: "Espa\u00f1ol" },
];

const i18nResources: Partial<Record<Locale, I18nResource>> = { en };

function createLocaleLoader(locale: OptionalLocale, load: () => Promise<LocaleModule>) {
  return createRetryableModuleLoader(async () => {
    const resource = (await load()).default;
    i18nResources[locale] = resource;
    return resource;
  });
}

const optionalLocaleLoaders: Record<OptionalLocale, () => Promise<I18nResource>> = {
  zh: createLocaleLoader("zh", () => import("./locales/zh.json")),
  ja: createLocaleLoader("ja", () => import("./locales/ja.json")),
  es: createLocaleLoader("es", () => import("./locales/es.json")),
};

export function isSupportedLocale(value: unknown): value is Locale {
  return typeof value === "string" && supportedLocales.some((locale) => locale === value);
}

export function readStoredLocale(): Locale {
  return readStoredLocaleSnapshot().locale;
}

export function readStoredLocaleSnapshot(): StoredLocaleSnapshot {
  if (typeof window === "undefined") return { locale: fallbackLocale, serializedValue: null };
  let serializedValue: string | null;
  try {
    serializedValue = window.localStorage.getItem(languageStorageKey);
  } catch {
    return { locale: fallbackLocale, serializedValue: null };
  }
  if (!serializedValue) return { locale: fallbackLocale, serializedValue };
  try {
    const stored = JSON.parse(serializedValue) as unknown;
    return {
      locale: isSupportedLocale(stored) ? stored : fallbackLocale,
      serializedValue,
    };
  } catch {
    return { locale: fallbackLocale, serializedValue };
  }
}

export function loadI18nResource(locale: Locale): Promise<I18nResource> {
  if (locale === fallbackLocale) return Promise.resolve(en);
  return optionalLocaleLoaders[locale]();
}

export function preloadI18nResource(locale: Locale) {
  void loadI18nResource(locale).catch(() => {});
}

export function getI18nResource(locale: Locale): I18nResource {
  return i18nResources[locale] ?? en;
}
