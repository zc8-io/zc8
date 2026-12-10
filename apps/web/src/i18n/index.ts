// UI translations. English (./en.ts) is the source of truth and the default; every other locale is
// typed against it (./pt-BR.ts: `Messages`), so a missing or extra key fails `tsc`, not production.
//
//   t("admin.tabs.members")                 -> "Members"
//   t("admin.summary", { members: 3 })      -> "{members} members" with the value filled in
//
// The locale is a per-browser choice (header switcher, or `?lang=pt-BR` for kiosks/TVs that have
// no header), stored in localStorage. Changing it reloads the page, so `t` is a plain function --
// usable in components, loaders and lib constants alike, with no provider to forget.
//
// Adding a language: copy pt-BR.ts, translate, add it to LOCALES below. Server-side text (emails,
// API error messages) is not covered here.
import { en } from "./en";
import { brandText } from "@/lib/brand";
import { ptBR } from "./pt-BR";

export type Messages = Widen<typeof en>;
type Widen<T> = { [K in keyof T]: T[K] extends string ? string : Widen<T[K]> };
type Leaves<T, P extends string = ""> = {
  [K in keyof T & string]: T[K] extends string ? `${P}${K}` : Leaves<T[K], `${P}${K}.`>;
}[keyof T & string];
export type MessageKey = Leaves<typeof en>;

export const LOCALES = [
  { code: "en", label: "English", messages: en as Messages },
  { code: "pt-BR", label: "Português (Brasil)", messages: ptBR },
] as const;
export type Locale = (typeof LOCALES)[number]["code"];

const STORAGE_KEY = "zc8.locale";
const isLocale = (v: unknown): v is Locale => LOCALES.some((l) => l.code === v);

function detect(): Locale {
  if (typeof window === "undefined") return "en";
  try {
    const fromUrl = new URLSearchParams(window.location.search).get("lang");
    if (isLocale(fromUrl)) {
      localStorage.setItem(STORAGE_KEY, fromUrl);
      return fromUrl;
    }
    const stored = localStorage.getItem(STORAGE_KEY);
    if (isLocale(stored)) return stored;
  } catch {
    // storage blocked: fall through to the default
  }
  return "en";
}

export const locale: Locale = detect();
const messages: Messages = LOCALES.find((l) => l.code === locale)!.messages;
if (typeof document !== "undefined") document.documentElement.lang = locale;

export function setLocale(next: Locale) {
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // ignore: the reload below still applies ?lang-less default
  }
  const url = new URL(window.location.href);
  url.searchParams.delete("lang");
  window.location.href = url.toString();
}

function lookup(m: unknown, key: string): string | undefined {
  let cur = m;
  for (const part of key.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return typeof cur === "string" ? cur : undefined;
}

export function t(key: MessageKey, vars?: Record<string, string | number>): string {
  const raw = brandText(lookup(messages, key) ?? lookup(en, key) ?? key);
  if (!vars) return raw;
  return raw.replace(/\{(\w+)\}/g, (whole, name: string) => (name in vars ? String(vars[name]) : whole));
}

// Locale-aware formatting -- use these instead of toLocaleString("pt-BR").
export const fmtDateTime = (d: string | number | Date) => new Date(d).toLocaleString(locale);
export const fmtDate = (d: string | number | Date, opts?: Intl.DateTimeFormatOptions) => new Date(d).toLocaleDateString(locale, opts);
export const fmtTime = (d: string | number | Date, opts?: Intl.DateTimeFormatOptions) => new Date(d).toLocaleTimeString(locale, opts);
export const fmtNumber = (n: number, opts?: Intl.NumberFormatOptions) => n.toLocaleString(locale, opts);
