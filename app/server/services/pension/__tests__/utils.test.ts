import { describe, expect, it, vi } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const utils = require('../utils.js');

describe('pension utils', () => {
  it('splits a policy id from its parenthesized internal account number', () => {
    expect(utils.splitPolicyId('001-234-567890 (01234567)')).toEqual({
      policyId: '001-234-567890',
      internalAccountId: '01234567',
    });
    expect(utils.splitPolicyId('  12345 ')).toEqual({ policyId: '12345', internalAccountId: null });
    expect(utils.policyIdKey('001 234 (9)')).toBe('001234');
  });

  it('normalizes ID and phone numbers', () => {
    expect(utils.normalizeIsraeliId('18')).toBe('000000018');
    expect(utils.normalizeIsraeliId('000-000-018')).toBe('000000018');
    expect(() => utils.normalizeIsraeliId('abc')).toThrow(expect.objectContaining({ code: 'invalid_credentials' }));
    expect(utils.normalizeIsraeliPhone('+972 50-000-0000')).toBe('0500000000');
    expect(utils.normalizeIsraeliPhone('500000000')).toBe('0500000000');
    expect(utils.normalizeIsraeliPhone('050-000-0000')).toBe('0500000000');
  });

  it.each([
    [12.5, 12.5],
    ['1,234.50 ₪', 1234.5],
    ['0.25%', 0.25],
    ['12 ש"ח', 12],
    [{ value: '3.1' }, 3.1],
    [{ percentageData: { value: '0.2%' } }, 0.2],
    ['about 7 percent', 7],
  ])('extracts a number from %j', (input, expected) => {
    expect(utils.extractNumber(input)).toBe(expected);
  });

  it('falls back for empty values', () => {
    expect(utils.extractNumber(null)).toBe(0);
    expect(utils.extractNumber('', null)).toBeNull();
    expect(utils.extractNumber({ value: null }, null)).toBeNull();
  });

  it.each([
    ['2026-10-20T10:00:00', '2026-10-20'],
    ['20.10.2026', '2026-10-20'],
    ['06.09.26', '2026-09-06'],
    ['1/2/2026', '2026-02-01'],
    ['08.2026', '2026-08-01'],
    ['החל מ31.01.2031', '2031-01-31'],
  ])('parses date %s', (input, expected) => {
    expect(utils.parseIlDate(input)).toBe(expected);
  });

  it('rejects empty and placeholder dates', () => {
    expect(utils.parseIlDate('0001-01-01T00:00:00')).toBeNull();
    expect(utils.parseIlDate('')).toBeNull();
    expect(utils.parseIlDate(null)).toBeNull();
    expect(utils.parseIlDate('31.02.2026')).toBeNull();
  });

  it('parses salary months', () => {
    expect(utils.parseSalaryMonth('08/2026')).toBe('2026-08');
    expect(utils.parseSalaryMonth('2026-08-15')).toBe('2026-08');
    expect(utils.parseSalaryMonth('August')).toBeNull();
  });

  describe('postJson', () => {
    const okResponse = (body: unknown, status = 200) => ({
      status,
      headers: new Headers({ usersessionguid: 'g' }),
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    });

    it('posts JSON and returns status, headers and body', async () => {
      const fetchImpl = vi.fn().mockResolvedValue(okResponse({ ok: true }));
      const result = await utils.postJson(fetchImpl, 'https://example.test/a', { body: { a: 1 }, headers: { X: '1' } });

      expect(result.body).toEqual({ ok: true });
      expect(result.headers.get('usersessionguid')).toBe('g');
      expect(fetchImpl).toHaveBeenCalledWith('https://example.test/a', expect.objectContaining({
        method: 'POST',
        body: '{"a":1}',
        headers: { X: '1' },
      }));
    });

    it('maps HTTP errors, network errors and non-JSON bodies', async () => {
      await expect(utils.postJson(vi.fn().mockResolvedValue(okResponse('boom', 500)), 'u'))
        .rejects.toMatchObject({ code: 'network_error' });
      await expect(utils.postJson(vi.fn().mockRejectedValue(new Error('ECONNRESET')), 'u'))
        .rejects.toMatchObject({ code: 'network_error' });
      await expect(utils.postJson(vi.fn().mockResolvedValue(okResponse('<html>')), 'u'))
        .rejects.toMatchObject({ code: 'unexpected_response' });
      await expect(utils.postJson(vi.fn().mockResolvedValue(okResponse('')), 'u'))
        .resolves.toMatchObject({ body: {} });
    });

    it('times out', async () => {
      const fetchImpl = vi.fn((_url: string, init: { signal: AbortSignal }) => new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      }));
      await expect(utils.postJson(fetchImpl, 'u', { timeoutMs: 5 }))
        .rejects.toMatchObject({ code: 'network_error', message: expect.stringContaining('timeout') });
    });
  });
});
