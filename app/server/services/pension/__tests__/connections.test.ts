import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const modulePromise = import('../connections.js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PensionProviderError } = require('../errors.js');

let connections: any;

describe('pension connections', () => {
  const queryMock = vi.fn();
  const provider = {
    startVerification: vi.fn(),
    confirmVerification: vi.fn(),
  };
  const createProviderClient = vi.fn(() => provider);
  let nowMs = Date.UTC(2026, 0, 15, 9, 0, 0);
  let row: Record<string, unknown>;

  beforeAll(async () => {
    const mod = await modulePromise;
    connections = mod.default ?? mod;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    nowMs = Date.UTC(2026, 0, 15, 9, 0, 0);
    row = {
      id: 3,
      provider: 'haphoenix',
      nickname: 'Pension',
      id_number: 'enc(000000018)',
      long_term_token: null,
      verified_at: null,
      last_sync_status: null,
    };
    queryMock.mockReset().mockImplementation(async (sql: string) => {
      if (sql.includes('FROM pension_connections WHERE id')) return { rows: [row] };
      if (sql.startsWith('INSERT INTO pension_connections')) return { rows: [{ ...row, id: 4 }] };
      return { rows: [], rowCount: 1 };
    });
    provider.startVerification.mockReset().mockResolvedValue({ state: { oobCode: 'o', mfaToken: 'm' } });
    provider.confirmVerification.mockReset().mockResolvedValue({ longTermToken: 'refresh-1' });
    connections.__resetForTests();
    connections.__setDependencies({
      database: { query: queryMock },
      encrypt: (value: string) => `enc(${value})`,
      decrypt: (value: string) => String(value).replace(/^enc\((.*)\)$/, '$1'),
      createProviderClient,
      now: () => nowMs,
    });
  });

  afterEach(() => connections.__resetForTests());

  it('creates a connection with an encrypted, zero-padded ID number', async () => {
    const created = await connections.createConnection({ provider: 'migdal', idNumber: '18', nickname: '  Gemel  ' });

    const insert = queryMock.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO pension_connections'));
    expect(insert![1]).toEqual(['migdal', 'Gemel', 'enc(000000018)']);
    expect(created).toMatchObject({ id: 4, verified: false });
    expect(JSON.stringify(created)).not.toContain('000000018');
  });

  it('rejects unknown providers and bad ID numbers', async () => {
    await expect(connections.createConnection({ provider: 'clal', idNumber: '18' }))
      .rejects.toMatchObject({ statusCode: 400, code: 'unknown_provider' });
    await expect(connections.createConnection({ provider: 'migdal', idNumber: 'abc' }))
      .rejects.toMatchObject({ statusCode: 400, code: 'invalid_id_number' });
    await expect(connections.createConnection({ provider: 'migdal', idNumber: '1234567890' }))
      .rejects.toMatchObject({ code: 'invalid_id_number' });
  });

  it('verifies once: sends the code, then stores the encrypted long-term token', async () => {
    const started = await connections.startVerification({ connectionId: 3, phoneNumber: '050-000-0000' });
    expect(provider.startVerification).toHaveBeenCalledWith({ idNumber: '000000018', phoneNumber: '050-000-0000' });
    expect(started).toEqual({ sessionId: expect.any(String), expiresAt: expect.any(String) });

    await expect(connections.confirmVerification({ connectionId: 3, sessionId: started.sessionId, code: '123 456' }))
      .resolves.toEqual({ verified: true });
    expect(provider.confirmVerification).toHaveBeenCalledWith({
      idNumber: '000000018',
      phoneNumber: '050-000-0000',
      state: { oobCode: 'o', mfaToken: 'm' },
      code: '123456',
    });
    const update = queryMock.mock.calls.find(([sql]) => sql.includes('SET long_term_token = $2,'));
    expect(update![1].slice(0, 2)).toEqual([3, 'enc(refresh-1)']);

    await expect(connections.confirmVerification({ connectionId: 3, sessionId: started.sessionId, code: '123456' }))
      .rejects.toMatchObject({ code: 'session_not_found' });
  });

  it('requires a phone number for Phoenix', async () => {
    await expect(connections.startVerification({ connectionId: 3, phoneNumber: '' }))
      .rejects.toMatchObject({ statusCode: 400, code: 'invalid_phone_number' });
    expect(provider.startVerification).not.toHaveBeenCalled();
  });

  it('does not need a phone number for Migdal', async () => {
    row.provider = 'migdal';
    await expect(connections.startVerification({ connectionId: 3 })).resolves.toMatchObject({ sessionId: expect.any(String) });
    expect(provider.startVerification).toHaveBeenCalledWith({ idNumber: '000000018', phoneNumber: null });
  });

  it('counts wrong codes and maps provider errors', async () => {
    const { sessionId } = await connections.startVerification({ connectionId: 3, phoneNumber: '0500000000' });
    provider.confirmVerification.mockRejectedValue(new PensionProviderError('invalid_otp', 'wrong'));

    for (let attempt = 1; attempt < connections.MAX_CONFIRM_ATTEMPTS; attempt += 1) {
      await expect(connections.confirmVerification({ connectionId: 3, sessionId, code: '000000' }))
        .rejects.toMatchObject({ code: 'code_rejected', attemptsRemaining: connections.MAX_CONFIRM_ATTEMPTS - attempt });
    }
    await expect(connections.confirmVerification({ connectionId: 3, sessionId, code: '000000' }))
      .rejects.toMatchObject({ statusCode: 429, code: 'too_many_attempts' });

    provider.startVerification.mockRejectedValueOnce(new PensionProviderError('network_error', 'down'));
    await expect(connections.startVerification({ connectionId: 3, phoneNumber: '0500000000' }))
      .rejects.toMatchObject({ statusCode: 502, code: 'provider_unavailable' });
  });

  it('expires sessions', async () => {
    const { sessionId } = await connections.startVerification({ connectionId: 3, phoneNumber: '0500000000' });
    nowMs += connections.SESSION_TTL_MS + 1;
    await expect(connections.confirmVerification({ connectionId: 3, sessionId, code: '123456' }))
      .rejects.toMatchObject({ statusCode: 410, code: 'session_expired' });
    expect(provider.confirmVerification).not.toHaveBeenCalled();
  });

  it('lists connections with their linked policies and no secrets', async () => {
    row.long_term_token = 'enc(refresh-1)';
    queryMock.mockImplementation(async (sql: string) => {
      if (sql.startsWith('SELECT * FROM pension_connections ORDER BY')) return { rows: [row] };
      if (sql.includes('FROM pension_policy_links l')) {
        return {
          rows: [{
            connection_id: 3, policy_id: 'P-1', account_id: 9, account_name: 'Phoenix pension',
            product_type: 'pension', fund_name: 'Pension fund', last_balance: 100000, last_balance_date: '2026-01-01',
            last_synced_at: '2026-01-15T09:00:00.000Z',
          }],
        };
      }
      return { rows: [] };
    });

    const list = await connections.listConnections();
    expect(list).toEqual([expect.objectContaining({
      id: 3,
      verified: true,
      policies: [expect.objectContaining({ policyId: 'P-1', accountId: 9, lastBalance: 100000 })],
    })]);
    expect(JSON.stringify(list)).not.toMatch(/refresh-1|000000018/);
  });

  it('deletes the connection but keeps investment accounts', async () => {
    await connections.deleteConnection(3);
    const sqls = queryMock.mock.calls.map(([sql]) => sql);
    expect(sqls).toContain('DELETE FROM pension_policy_links WHERE connection_id = $1');
    expect(sqls).toContain('DELETE FROM pension_connections WHERE id = $1');
    expect(sqls.some((sql: string) => /investment_accounts/.test(sql) && /DELETE/.test(sql))).toBe(false);
  });
});
