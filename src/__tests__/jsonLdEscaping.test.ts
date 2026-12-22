// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { renderDocPage } from '../staticSite/render';

const hostileSchema = vi.hoisted(() => ({
  '@context': 'https://schema.org',
  name: '</script><img id="injected" src="x"> <!-- <script> & > \\u003c',
  description: '</ScRiPt><img id="injected-mixed-case" src="x">',
  '</script><img id="injected-key" src="x">': 'hostile-key',
}));

vi.mock('../staticSite/content', async (importOriginal) => ({
  ...await importOriginal<typeof import('../staticSite/content')>(),
  buildFaqStructuredData: () => hostileSchema,
}));

describe('JSON-LD escaping', () => {
  it('keeps hostile JSON-LD data inside its script block and preserves its value', () => {
    const html = renderDocPage('faq', 'en', { base: '/', isMirror: false });
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const scripts = doc.querySelectorAll('script[type="application/ld+json"]');

    expect(doc.querySelector('[id^="injected"]')).toBeNull();
    expect(scripts).toHaveLength(1);
    const text = scripts[0]?.textContent ?? '';
    expect(text).not.toContain('<');
    const parsed: unknown = JSON.parse(text);
    expect(parsed).toEqual(hostileSchema);
  });
});
