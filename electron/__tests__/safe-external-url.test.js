import { describe, expect, it } from 'vitest';

import { isAllowedInAppNavigation, isSafeExternalUrl } from '../safe-external-url.js';

describe('isSafeExternalUrl', () => {
  it('allows web and mailto URLs', () => {
    expect(isSafeExternalUrl('https://example.com/docs')).toBe(true);
    expect(isSafeExternalUrl('http://localhost:3000/help')).toBe(true);
    expect(isSafeExternalUrl('mailto:support@example.com')).toBe(true);
  });

  it('rejects protocols that can launch local handlers', () => {
    expect(isSafeExternalUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeExternalUrl('smb://attacker/share')).toBe(false);
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeExternalUrl('vscode://malicious/payload')).toBe(false);
    expect(isSafeExternalUrl('ms-msdt:/id PCWDiagnostic')).toBe(false);
  });

  it('rejects malformed and non-string input', () => {
    expect(isSafeExternalUrl('not a url')).toBe(false);
    expect(isSafeExternalUrl('')).toBe(false);
    expect(isSafeExternalUrl(null)).toBe(false);
    expect(isSafeExternalUrl(undefined)).toBe(false);
    expect(isSafeExternalUrl(42)).toBe(false);
  });
});

describe('isAllowedInAppNavigation', () => {
  it('blocks every in-window navigation in packaged builds, dev ports included', () => {
    expect(isAllowedInAppNavigation('http://localhost:3000/', { isDev: false })).toBe(false);
    expect(isAllowedInAppNavigation('http://localhost:5173/', { isDev: false })).toBe(false);
    expect(isAllowedInAppNavigation('file:///Applications/App/index.html', { isDev: false })).toBe(false);
  });

  it('allows only the local dev renderer origins in development', () => {
    expect(isAllowedInAppNavigation('http://localhost:5173/#/settings', { isDev: true })).toBe(true);
    expect(isAllowedInAppNavigation('http://localhost:3000/', { isDev: true })).toBe(true);
    expect(isAllowedInAppNavigation('http://localhost:4000/', { isDev: true })).toBe(false);
    expect(isAllowedInAppNavigation('https://example.com/', { isDev: true })).toBe(false);
  });

  it('honours a custom dev renderer URL', () => {
    const opts = { isDev: true, devRendererUrl: 'http://127.0.0.1:5199' };
    expect(isAllowedInAppNavigation('http://127.0.0.1:5199/', opts)).toBe(true);
  });

  it('rejects malformed input', () => {
    expect(isAllowedInAppNavigation('not a url', { isDev: true })).toBe(false);
    expect(isAllowedInAppNavigation(undefined, { isDev: true })).toBe(false);
  });
});
