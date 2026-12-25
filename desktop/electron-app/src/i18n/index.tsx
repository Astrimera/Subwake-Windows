import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { LocalePreference, ResolvedLocale } from "../types/protocol";
import { zhCN } from "./zh-CN";
import { enUS } from "./en-US";

import zhTW from "./zh-TW.json";
import jaJP from "./ja-JP.json";
import frFR from "./fr-FR.json";
import deDE from "./de-DE.json";
import esES from "./es-ES.json";

const STORAGE_KEY = "subwake-locale";

type Messages = Record<string, string>;
function flatten(source: object, prefix = "", result: Messages = Object.create(null)): Messages {
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string") result[prefix + key] = value;
    else flatten(value, prefix + key + ".", result);
  }
  return result;
}

const catalog: Record<ResolvedLocale, Messages> = {
  "zh-CN": flatten(zhCN), "zh-TW": zhTW, "en-US": flatten(enUS),
  "ja-JP": jaJP, "fr-FR": frFR, "de-DE": deDE, "es-ES": esES,
};
const names: Record<ResolvedLocale, string> = {
  "zh-CN": "简体中文", "zh-TW": "繁體中文", "en-US": "English",
  "ja-JP": "日本語", "fr-FR": "Français", "de-DE": "Deutsch", "es-ES": "Español",
};
export function languageOptions(system: string): { value: LocalePreference; label: string }[] {
  return [{ value: "system", label: system }, ...Object.entries(names).map(([value, label]) => ({
    value: value as ResolvedLocale, label,
  }))];
}

export function detectSystemLocale(): ResolvedLocale {
  if (typeof navigator === "undefined") return "zh-CN";
  for (const tag of [navigator.language, ...(navigator.languages || [])]) {
    const lang = tag?.toLowerCase().replace(/_/g, "-") || "";
    if (/^zh(?:-|$)/.test(lang)) {
      return /-(hant|tw|hk|mo)(-|$)/.test(lang) && !lang.includes("-hans") ? "zh-TW" : "zh-CN";
    }
    const match = (Object.keys(names) as ResolvedLocale[]).find(key => key.split("-")[0] === lang.split("-")[0]);
    if (match) return match;
  }
  return "en-US";
}

export function resolveLocale(pref: LocalePreference): ResolvedLocale {
  return Object.hasOwn(names, pref) ? pref as ResolvedLocale : detectSystemLocale();
}

export function translate(
  locale: ResolvedLocale,
  key: string,
  params?: Record<string, string | number | undefined>
): string {
  const messages = catalog[locale];
  const value = messages && Object.hasOwn(messages, key) ? messages[key] : undefined;
  const template = value || catalog[locale === "zh-TW" ? "zh-CN" : "en-US"][key] || catalog["zh-CN"][key] || key;
  if (!params) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
    params[name] === undefined ? "" : String(params[name])
  );
}

export interface I18nContextValue {
  preference: LocalePreference;
  locale: ResolvedLocale;
  setPreference: (pref: LocalePreference) => void;
  t: (key: string, params?: Record<string, string | number | undefined>) => string;
}

const I18nContext = createContext<I18nContextValue>({
  preference: "system",
  locale: "zh-CN",
  setPreference: () => {},
  t: (key, params) => translate("zh-CN", key, params),
});

function readStoredLocale(): LocalePreference {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw && Object.hasOwn(names, raw)) return raw as ResolvedLocale;
  } catch {
    // ignore
  }
  return "system";
}

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [preference, setPreferenceState] = useState<LocalePreference>(readStoredLocale);
  const [systemLocale, setSystemLocale] = useState(detectSystemLocale);
  const locale = preference === "system" ? systemLocale : preference;
  useEffect(() => {
    const sync = () => setSystemLocale(detectSystemLocale());
    window.addEventListener("languagechange", sync);
    return () => window.removeEventListener("languagechange", sync);
  }, []);

  const setPreference = useCallback((next: LocalePreference) => {
    setPreferenceState(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const t = useCallback(
    (key: string, params?: Record<string, string | number | undefined>) =>
      translate(locale, key, params),
    [locale]
  );

  const value = useMemo(
    () => ({ preference, locale, setPreference, t }),
    [preference, locale, setPreference, t]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
