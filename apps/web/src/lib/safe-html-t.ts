import type { TFunction } from 'i18next';

/**
 * Escape one interpolated value for HTML. Translation templates are ours and
 * may carry markup (`<strong>`); the values put into them (transaction
 * descriptions, category names) come from bank feeds, imports, agents and
 * other users, and must never be parsed as HTML (#78 H1).
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * `t()` for strings rendered with `dangerouslySetInnerHTML`: every string
 * value is HTML-escaped first, and i18next's own escaping stays off so the
 * escaped text is not escaped twice. Numbers pass through unchanged so
 * plural rules still see `count`.
 */
export function safeHtmlT(t: TFunction, key: string, values: Record<string, unknown> = {}): string {
  const escaped: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(values)) {
    escaped[name] = typeof value === 'number' ? value : escapeHtml(value);
  }
  return t(key, { ...escaped, interpolation: { escapeValue: false } }) as string;
}
