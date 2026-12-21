// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { renderDocPage } from '../staticSite/render';

const hostileSchema = vi.hoisted(() => ({
  '@context': 'https://schema.org',
  name: '</script><img id="injected" src="x"> <!-- <script> & > \\u003c',
}));

vi.mock('../staticSite/content.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../staticSite/content')>(),
  buildFaqStructuredData: () => hostileSchema,
}));

it('keeps hostile JSON-LD data inside its script block and preserves its value', () => {
  const html = renderDocPage('faq', 'en', { base: '/', isMirror: false });
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const scripts = doc.querySelectorAll('script[type="application/ld+json"]');

  expect(doc.querySelector('#injected')).toBeNull();
  expect(scripts).toHaveLength(1);
  const text = scripts[0]?.textContent ?? '';
  expect(text).not.toContain('<');
  const parsed: unknown = JSON.parse(text);
  expect(parsed).toEqual(hostileSchema);
});
