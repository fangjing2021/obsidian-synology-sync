import { moment } from 'obsidian';

export function isZhLocale(): boolean {
  const locale = typeof moment?.locale === 'function' ? moment.locale() : 'en';
  return typeof locale === 'string' && locale.toLowerCase().startsWith('zh');
}

export function msg(en: string, zh: string): string {
  return isZhLocale() ? zh : en;
}
