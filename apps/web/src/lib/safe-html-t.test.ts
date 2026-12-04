import { describe, it, expect } from 'vitest';
import i18next from 'i18next';
import en from '@/i18n/locales/en';
import { escapeHtml, safeHtmlT } from './safe-html-t';

const PAYLOAD = '<img src=x onerror="alert(document.cookie)">';

async function makeT() {
  const instance = i18next.createInstance();
  // Same global setting as the app (src/i18n/index.ts): escaping off.
  await instance.init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
  return instance.t;
}

function parse(html: string) {
  const host = document.createElement('div');
  host.innerHTML = html;
  return host;
}

describe('escapeHtml', () => {
  it('escapes the HTML metacharacters', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
    expect(escapeHtml(null)).toBe('');
  });
});

describe('safeHtmlT (#78 H1)', () => {
  it('renders a hostile description as text in the confirm-matching dialog', async () => {
    const t = await makeT();
    const html = safeHtmlT(t, 'review.confirmMatchingDescription', {
      count: 2, verb: 'are', plural: 's', description: PAYLOAD, category: '<b>Food</b>',
    });
    const host = parse(html);
    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector('b')).toBeNull();
    expect(host.textContent).toContain(PAYLOAD);
    expect(host.textContent).toContain('<b>Food</b>');
    // The template's own markup survives.
    expect(host.querySelectorAll('strong').length).toBe(2);
  });

  it('renders a hostile description as text in the promote-matching dialog', async () => {
    const t = await makeT();
    const host = parse(safeHtmlT(t, 'review.promoteMatchingDescription', { count: 3, plural: 's', description: PAYLOAD }));
    expect(host.querySelector('img')).toBeNull();
    expect(host.textContent).toContain(PAYLOAD);
    expect(host.textContent).toContain('3 pending transactions');
  });

  it('shows ordinary text unchanged', async () => {
    const t = await makeT();
    const host = parse(safeHtmlT(t, 'review.promoteMatchingDescription', { count: 1, plural: '', description: "Tom & Jerry's" }));
    expect(host.textContent).toContain("Tom & Jerry's");
  });
});
