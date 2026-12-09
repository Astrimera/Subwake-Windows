import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { LocalePreference, ResolvedLocale } from "../types/protocol";
import { zhCN } from "./zh-CN";
import { enUS } from "./en-US";

const STORAGE_KEY = "subwake-locale";

type Dict = Record<string, unknown>;
const DICTIONARIES: Record<ResolvedLocale, Dict> = {
  "zh-CN": zhCN as unknown as Dict,
  "en-US": enUS as unknown as Dict,
};

export function detectSystemLocale(): ResolvedLocale {
  if (typeof navigator === "undefined") return "zh-CN";
  const lang = (navigator.language || "").toLowerCase();
  if (lang.startsWith("zh")) return "zh-CN";
  return "en-US";
}

export function resolveLocale(pref: LocalePreference): ResolvedLocale {
  return pref === "system" ? detectSystemLocale() : pref;
}

export function translate(
  locale: ResolvedLocale,
  key: string,
  params?: Record<string, string | number | undefined>
): string {
  const parts = key.split(".");
  let current: unknown = DICTIONARIES[locale];
  for (const part of parts) {
    if (current && typeof current === "object" && part in (current as Dict)) {
      current = (current as Dict)[part];
    } else {
      current = undefined;
      break;
    }
  }
  if (typeof current !== "string") {
    let fallback: unknown = DICTIONARIES["zh-CN"];
    for (const part of parts) {
      if (fallback && typeof fallback === "object" && part in (fallback as Dict)) {
        fallback = (fallback as Dict)[part];
      } else {
        fallback = undefined;
        break;
      }
    }
    current = typeof fallback === "string" ? fallback : key;
  }
  const template = current as string;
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
    if (raw === "zh-CN" || raw === "en-US" || raw === "system") return raw;
  } catch {
    // ignore
  }
  return "system";
}

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [preference, setPreferenceState] = useState<LocalePreference>(readStoredLocale);
  const locale = useMemo(() => resolveLocale(preference), [preference]);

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
