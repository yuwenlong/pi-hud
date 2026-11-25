import type { Language } from '../config/types.ts';
import { EN_MESSAGES } from './en.ts';
import type { CanonicalLanguage, TranslationDictionary, TranslationKey } from './types.ts';
import { ZH_HANS_MESSAGES } from './zh-Hans.ts';
import { ZH_HANT_MESSAGES } from './zh-Hant.ts';

const DICTIONARIES: Record<CanonicalLanguage, TranslationDictionary> = {
  en: EN_MESSAGES,
  'zh-Hans': ZH_HANS_MESSAGES,
  'zh-Hant': ZH_HANT_MESSAGES,
};

let currentLanguage: CanonicalLanguage = 'en';

export function resolveLanguage(
  lang: Language | string = 'auto',
  env: NodeJS.ProcessEnv = process.env
): CanonicalLanguage {
  const normalized = lang.trim().toLowerCase();
  if (normalized === 'en' || normalized.startsWith('en-') || normalized.startsWith('en_')) {
    return 'en';
  }
  if (
    normalized === 'zh-hant' ||
    normalized === 'zh-tw' ||
    normalized === 'zh-hk' ||
    normalized === 'zh-mo' ||
    normalized === 'zh_tw' ||
    normalized === 'zh_hk'
  ) {
    return 'zh-Hant';
  }
  if (
    normalized === 'zh' ||
    normalized === 'zh-hans' ||
    normalized === 'zh-cn' ||
    normalized === 'zh-sg' ||
    normalized === 'zh_cn'
  ) {
    return 'zh-Hans';
  }

  const localeRaw = (
    env.PI_HUD_LANG ||
    env.PI_HUB_LANG ||
    env.LC_ALL ||
    env.LC_MESSAGES ||
    env.LANG ||
    Intl.DateTimeFormat().resolvedOptions().locale ||
    'en'
  )
    .trim()
    .toLowerCase();

  if (
    localeRaw.includes('zh_tw') ||
    localeRaw.includes('zh-tw') ||
    localeRaw.includes('zh_hk') ||
    localeRaw.includes('zh-hk') ||
    localeRaw.includes('zh-hant') ||
    localeRaw.includes('hant')
  ) {
    return 'zh-Hant';
  }
  if (localeRaw.startsWith('zh')) {
    return 'zh-Hans';
  }
  return 'en';
}

export function setLanguage(
  lang: Language | string = 'auto',
  env: NodeJS.ProcessEnv = process.env
): CanonicalLanguage {
  currentLanguage = resolveLanguage(lang, env);
  return currentLanguage;
}

export function getCanonicalLanguage(): CanonicalLanguage {
  return currentLanguage;
}

export function isCjkLanguage(lang: CanonicalLanguage = currentLanguage): boolean {
  return lang === 'zh-Hans' || lang === 'zh-Hant';
}

export function interpolate(
  pattern: string,
  params?: Record<string, string | number | undefined>
): string {
  if (!params) {
    return pattern;
  }
  return pattern.replace(/\{(\w+)\}/g, (_match, key: string) => {
    const val = params[key];
    return val !== undefined ? String(val) : `{${key}}`;
  });
}

export function t(
  key: TranslationKey,
  params?: Record<string, string | number | undefined>,
  lang: CanonicalLanguage = currentLanguage
): string {
  const dict = DICTIONARIES[lang] ?? EN_MESSAGES;
  const raw = dict[key] ?? EN_MESSAGES[key] ?? key;
  return params ? interpolate(raw, params) : raw;
}

export type { CanonicalLanguage, TranslationDictionary, TranslationKey };
