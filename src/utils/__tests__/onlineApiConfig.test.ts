import { describe, expect, it } from 'vitest';
import { DEV_API_BASE, isContactFormAvailable, resolveOnlineApiBase } from '../onlineApiConfig';

describe('onlineApiConfig', () => {
  it('uses the local Worker in development, whatever is configured', () => {
    expect(resolveOnlineApiBase(true, undefined)).toBe(DEV_API_BASE);
    expect(resolveOnlineApiBase(true, 'https://api.example.test')).toBe(DEV_API_BASE);
  });

  it.each([
    [undefined, ''],
    ['', ''],
    ['   ', ''],
    ['/', ''],
    [42, ''],
    [' https://api.example.test/ ', 'https://api.example.test'],
    ['https://api.example.test', 'https://api.example.test'],
  ])('normalizes the production API %j to %j', (configured, expected) => {
    expect(resolveOnlineApiBase(false, configured)).toBe(expected);
  });

  it('offers the contact form only in network builds with an API', () => {
    expect(isContactFormAvailable(false, 'https://api.example.test')).toBe(true);
    expect(isContactFormAvailable(false, '')).toBe(false);
    expect(isContactFormAvailable(true, 'https://api.example.test')).toBe(false);
  });
});
