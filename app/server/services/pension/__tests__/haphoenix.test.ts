import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { createProvider, _internal } = require('../providers/haphoenix.js');

// All fixture values are synthetic.
const ID_NUMBER = '18'; // normalizes to 000000018
const PHONE = '+972-50-000-0000'; // normalizes to 0500000000
const HISH_ID = '001-234-567890 (01234567)';
const PENSION_ID = '111-222-333444 (998877)';

const MOBILE_HOST = 'pinfo-mobileapp-services.fnx.co.il';
const PORTAL_HOST = 'pinfo-mobile.fnx.co.il';

type Captured = { url: string; host: string; path: string; headers: Record<string, string>; body: any };
type RouteReply = { status?: number; body?: unknown };
type Route = Record<string, unknown> | ((req: Captured) => RouteReply);

/** Like the Python MockTransport: route by URL path, default 200 {"response": {}}. */
function fakeFetch(routes: Record<string, Route>) {
  const calls: Captured[] = [];
  const fetchImpl = vi.fn(async (url: string, init: { headers: Record<string, string>; body: string }) => {
    const parsed = new URL(url);
    if (parsed.host !== MOBILE_HOST && parsed.host !== PORTAL_HOST) {
      throw new Error(`unexpected host ${parsed.host}`);
    }
    const req: Captured = {
      url,
      host: parsed.host,
      path: parsed.pathname,
      headers: init.headers,
      body: init.body ? JSON.parse(init.body) : undefined,
    };
    calls.push(req);
    const entry = routes[parsed.pathname];
    let reply: RouteReply;
    if (entry === undefined) reply = { body: { response: {}, status: 200 } };
    else if (typeof entry === 'function') reply = entry(req);
    else reply = { body: entry };
    const status = reply.status ?? 200;
    const text = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {});
    return { status, headers: new Headers(), text: async () => text };
  });
  return { fetchImpl, calls, paths: () => calls.map((c) => c.path) };
}

const REFRESH_OK: Route = () => ({
  body: { response: { access_token: 'refreshed-jwt', refresh_token: 'v1.rotated-token' } },
});

function unifiedRoutes(): Record<string, Route> {
  return {
    '/auth/v1/token/refresh-token': REFRESH_OK,
    '/api/v1/info/user/insured-details': {
      response: {
        firstName: 'ישראל',
        lastName: 'ישראלי',
        gender: 'M',
        phone: '0500000000',
        email: 'israel@example.com',
        birthdate: '1990-01-01T00:00:00',
      },
    },
    '/investments/v1/investments-products/get-investments-products': {
      response: {
        mainHeader: { totalSaving: 200000, fluentWithdraw: '50,000' },
        productTabsList: [
          {
            id: 'hishtalmut',
            data: [
              {
                policyId: HISH_ID,
                updateTo: '30.09.2026',
                dailyUpdateTo: '20.10.2026',
                withdrawDate: '31.01.2031',
                savingSum: 40000,
                managementFee: {
                  fromSaving: { sign: '%', value: 0.6 },
                  fromDeposit: { sign: '%', value: 0 },
                },
                investmentRoutes: [
                  {
                    accumulation: { currency: '₪', value: 40000 },
                    basketCode: '9102',
                    dailyUpdateDate: '31.08.2026',
                    managementFeeFromDeposit: { sign: '%', value: 0 },
                    managementFeeFromSaving: { sign: '%', value: 0.6 },
                    name: 'מסלול מדד לדוגמה',
                    percent: { sign: '%', value: 100 },
                    yieldBeginningYear: { sign: '%', value: 5.5 },
                  },
                ],
              },
            ],
          },
        ],
      },
    },
    '/investments/v1/investments-graphs/get-accumulation-graph-details': {
      response: {
        accumulationDetails: {
          last12Months: {
            values: [
              { date: '09.2026', total: { value: 190000, currency: '₪' }, byProduct: { hishtalmut: { value: 39000 } } },
              { date: '10.2026', total: { value: 200000, currency: '₪' }, byProduct: { hishtalmut: { value: 40000 } } },
            ],
          },
        },
      },
    },
    '/investments/v1/investments-charts/get-routes-composition-chart-details': {
      response: {
        charts: [
          {
            type: 'geographic',
            items: [{ id: 'abroad', label: 'חו"ל', percentage: { value: 80 } }],
            byProduct: [{ hishtalmut: [{ id: 'abroad', sum: 30000 }], pension: { id: 'abroad', sum: 10000 } }],
          },
          {
            type: 'currency',
            items: [{ id: 'usd', label: 'דולר', percentage: { value: 40 } }, { id: 'ils', label: 'שקל', percentage: 60 }],
            byProduct: [{ hishtalmut: [{ id: 'usd', sum: 16000 }] }],
          },
          { type: 'equityExposure', items: [{ id: 'equity', label: 'מניות', percentage: { value: 99 } }] },
        ],
      },
    },
    '/api/v1/info/policy/all-user-products': {
      response: {
        data: [
          {
            id: 'hishtalmut',
            data: [
              {
                policyId: HISH_ID,
                policyName: 'קרן השתלמות',
                status: 'active',
                state: 'שכיר',
                sum: { value: 40000.5, currency: '₪' },
                isNew: false,
              },
            ],
          },
          {
            id: 'pension',
            data: [
              {
                policyId: PENSION_ID,
                policyName: 'פנסיה מקיפה',
                pensionType: 'makifa',
                status: 'active',
                state: 'שכיר',
                sum: { value: 100000.5, currency: '₪' },
                isNew: false,
              },
            ],
          },
        ],
      },
    },
    '/api/v1/info/withdrawals/withdrawal-list': {
      response: {
        list: [
          {
            policyNumber: HISH_ID,
            totalSaving: { currency: '₪', value: 39000 },
            taxFreeSaving: null,
            taxableSaving: { currency: '₪', value: 39000 },
            updateDate: '30.09.2026',
            liquidityDate: '31.01.2031',
          },
        ],
      },
    },
    '/api/v1/info/policy/excellence-saving': {
      response: {
        general: { policyName: 'קרן השתלמות', policyNumber: HISH_ID, updatedAt: '20.10.2026', isSeif14: false },
        agentDetails: [{ id: '1000', name: 'סוכנות לדוגמה בע"מ' }],
        noticeUpdate: {
          generalDetails: {
            startDate: '18.09.2025',
            employerName: 'חברה לדוגמה בעמ',
            withdrawDate: '31.01.2031',
            establishmentDate: '01.01.2025',
          },
        },
        managementFee: {
          percentageMngFee: {
            fromDeposit: { percentageData: { value: 0, sign: '%' } },
            fromSaving: { percentageData: { value: 0.6, sign: '%' } },
          },
          updatedMngFee: {
            fromSaving: {
              percentageData: { value: 0.6, sign: '%' },
              popupData: { list: [{ dateFrom: '01.01.2025', dateTo: '30.09.2030' }] },
            },
          },
        },
        yearCostPrediction: {
          list: [
            {
              title: 'מסלול מדד לדוגמה',
              savingFee: { value: 0.6 },
              expenseCommission: { value: 0.05 },
              expenseNonCommission: { value: 0.01 },
            },
          ],
        },
        investmentRoutesTransferConcentration: {
          investmentRoutes: {
            list: [
              {
                investmentRouteTitle: 'מסלול מדד לדוגמה',
                investmentSum: { value: 40000.5, currency: '₪' },
                investmentPercent: { value: 100, sign: '%' },
                yieldPercentage: { value: 5.5, sign: '%' },
                dailyYieldUpdateDate: '31.08.2026',
              },
            ],
          },
        },
        expectedPayments: {
          list: [{ title: 'סכום למשיכה חד פעמית', subTitle: 'החל מ31.01.2031', sum: { value: 39000 } }],
        },
        accountTransactions: {
          list: [
            {
              year: '2026',
              updateDate: '30.09.2026',
              list: [
                { title: 'יתרה לתחילת שנה', sum: { value: 20000 } },
                { title: 'הפקדות', sum: { value: 15000 } },
                { title: 'רווחים', sum: { value: 4100 } },
                { title: 'דמי ניהול', sum: { value: -100 } },
                { title: 'יתרה לתאריך 30.09.2026', sum: { value: 39000 } },
              ],
            },
          ],
        },
        deposits: {
          yearlyDeposits: {
            list: [
              {
                year: '2026',
                list: [
                  {
                    depositDate: '06.09.2026',
                    salaryMonth: '08/2026',
                    employerName: 'חברה לדוגמה בעמ',
                    totalDeposit: { value: 1500.5, currency: '₪' },
                    employerDeposit: { value: 1100.5, currency: '₪' },
                    employeeDeposit: { value: 400, currency: '₪' },
                    compensationDeposit: { value: 0, currency: '₪' },
                    totalSalary: { value: 15000, currency: '₪' },
                  },
                ],
              },
            ],
          },
        },
      },
    },
    '/api/v1/info/policy/pension': {
      response: {
        general: { policyName: 'פנסיה מקיפה' },
        managementFee: {
          updatedMngFee: {
            fromDeposit: { percentageData: { value: 1.5 } },
            fromSaving: { percentageData: { value: 0.1 } },
          },
        },
        investmentRoutes: { routes: [{ investmentRouteTitle: 'מסלול מניות לדוגמה', yieldPercentage: '11.5%' }] },
        covers: { list: [{ coverTitle: 'קצבת שארים', coverDesc: 'כיסוי לשארים', coverSum: 25000 }] },
        depositsYear: {
          list: [
            {
              year: '2026',
              list: [
                {
                  depositDate: '10.09.2026',
                  salaryMonth: '08/2026',
                  employerName: 'חברה לדוגמה בעמ',
                  totalDeposit: 4200,
                  employeeDeposit: 1200,
                  employerDeposit: 1400,
                  compensationDeposit: 1600,
                },
              ],
            },
          ],
        },
      },
    },
  };
}

const realFetch = globalThis.fetch;

beforeEach(() => {
  // Any accidental use of the default fetch fails loudly instead of reaching the network.
  globalThis.fetch = vi.fn(async () => {
    throw new Error('real network access is not allowed in tests');
  }) as any;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('haphoenix provider: verification', () => {
  it('starts verification, then exchanges the code for the refresh token', async () => {
    const { fetchImpl, calls } = fakeFetch({
      '/auth/v1/login/authenticate': () => ({
        body: { response: { oob_code: 'oob-123', mfa_token: 'mfa-456' }, status: 200 },
      }),
      '/auth/v1/token/get-token': (req) => {
        expect(req.body).toEqual({ mfa_token: 'mfa-456', otp_code: '654321', oob_code: 'oob-123' });
        return {
          body: {
            response: { access_token: 'jwt-access-token', refresh_token: 'v1.new-refresh-token', id_token: 'jwt-id' },
            status: 200,
          },
        };
      },
    });
    const provider = createProvider({ fetch: fetchImpl });
    expect(provider.name).toBe('haphoenix');

    const started = await provider.startVerification({ idNumber: ID_NUMBER, phoneNumber: PHONE });
    expect(started.state).toEqual({ oobCode: 'oob-123', mfaToken: 'mfa-456' });
    expect(calls[0].host).toBe(MOBILE_HOST);
    expect(calls[0].body).toEqual({ to: '0500000000', mfa_type: 'sms', id_type: 'id', id_number: '000000018' });
    expect(calls[0].headers).toMatchObject({
      e_platform: 'mobile',
      app_version: '3.9.0',
      'User-Agent': 'okhttp/4.12.0',
      'Content-Type': 'application/json; charset=utf-8',
    });
    expect(calls[0].headers.Authorization).toBeUndefined();

    // The state must survive a JSON round-trip (it is persisted between the two steps).
    const state = JSON.parse(JSON.stringify(started.state));
    const confirmed = await provider.confirmVerification({
      idNumber: ID_NUMBER, phoneNumber: PHONE, state, code: ' 654321 ',
    });
    expect(confirmed).toEqual({ longTermToken: 'v1.new-refresh-token' });
  });

  it('sends an e-mail address unchanged in the "to" field', async () => {
    const { fetchImpl, calls } = fakeFetch({
      '/auth/v1/login/authenticate': { response: { oob_code: 'o', mfa_token: 'm' } },
    });
    await createProvider({ fetch: fetchImpl }).startVerification({ idNumber: ID_NUMBER, phoneNumber: ' user@example.com ' });
    expect(calls[0].body.to).toBe('user@example.com');
  });

  it('returns the refresh token without a code when authenticate already issued tokens', async () => {
    const { fetchImpl, paths } = fakeFetch({
      '/auth/v1/login/authenticate': { response: { access_token: 'jwt', refresh_token: 'v1.direct' } },
    });
    const provider = createProvider({ fetch: fetchImpl });
    const { state } = await provider.startVerification({ idNumber: ID_NUMBER, phoneNumber: PHONE });
    expect(state).toEqual({ oobCode: null, mfaToken: null, refreshToken: 'v1.direct' });
    await expect(provider.confirmVerification({ state, code: '' })).resolves.toEqual({ longTermToken: 'v1.direct' });
    expect(paths()).toEqual(['/auth/v1/login/authenticate']);
  });

  it('rejects an authenticate access token that comes without a refresh token', async () => {
    const { fetchImpl } = fakeFetch({ '/auth/v1/login/authenticate': { response: { access_token: 'jwt' } } });
    await expect(createProvider({ fetch: fetchImpl }).startVerification({ idNumber: ID_NUMBER, phoneNumber: PHONE }))
      .rejects.toMatchObject({ code: 'unexpected_response' });
  });

  it('maps authenticate failures', async () => {
    const missingCodes = fakeFetch({ '/auth/v1/login/authenticate': { response: { error: 'unknown user' } } });
    await expect(createProvider({ fetch: missingCodes.fetchImpl }).startVerification({ idNumber: ID_NUMBER, phoneNumber: PHONE }))
      .rejects.toMatchObject({ code: 'invalid_credentials' });

    const rejected = fakeFetch({ '/auth/v1/login/authenticate': () => ({ status: 400, body: { error: 'bad' } }) });
    await expect(createProvider({ fetch: rejected.fetchImpl }).startVerification({ idNumber: ID_NUMBER, phoneNumber: PHONE }))
      .rejects.toMatchObject({ code: 'invalid_credentials' });

    const offline = vi.fn().mockRejectedValue(new Error('ECONNRESET'));
    await expect(createProvider({ fetch: offline }).startVerification({ idNumber: ID_NUMBER, phoneNumber: PHONE }))
      .rejects.toMatchObject({ code: 'network_error' });

    const provider = createProvider({ fetch: offline });
    await expect(provider.startVerification({ idNumber: '', phoneNumber: PHONE }))
      .rejects.toMatchObject({ code: 'invalid_credentials' });
    await expect(provider.startVerification({ idNumber: 'abc', phoneNumber: PHONE }))
      .rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(offline).toHaveBeenCalledTimes(1);
  });

  it('maps a wrong or expired code to invalid_otp', async () => {
    const state = { oobCode: 'oob', mfaToken: 'mfa' };

    const httpRejected = fakeFetch({ '/auth/v1/token/get-token': () => ({ status: 403, body: { error: 'invalid_grant' } }) });
    await expect(createProvider({ fetch: httpRejected.fetchImpl }).confirmVerification({ state, code: '000000' }))
      .rejects.toMatchObject({ code: 'invalid_otp' });

    const noTokens = fakeFetch({ '/auth/v1/token/get-token': { response: { error: 'wrong code' } } });
    await expect(createProvider({ fetch: noTokens.fetchImpl }).confirmVerification({ state, code: '000000' }))
      .rejects.toMatchObject({ code: 'invalid_otp' });

    const offline = vi.fn().mockRejectedValue(new Error('ECONNRESET'));
    await expect(createProvider({ fetch: offline }).confirmVerification({ state, code: '000000' }))
      .rejects.toMatchObject({ code: 'network_error' });

    await expect(createProvider({ fetch: offline }).confirmVerification({ state, code: '  ' }))
      .rejects.toMatchObject({ code: 'invalid_otp' });
  });

  it('fails when get-token returns no refresh token or the state is missing', async () => {
    const accessOnly = fakeFetch({ '/auth/v1/token/get-token': { response: { access_token: 'jwt' } } });
    await expect(createProvider({ fetch: accessOnly.fetchImpl })
      .confirmVerification({ state: { oobCode: 'o', mfaToken: 'm' }, code: '123456' }))
      .rejects.toMatchObject({ code: 'unexpected_response' });

    await expect(createProvider({ fetch: accessOnly.fetchImpl }).confirmVerification({ state: {}, code: '123456' }))
      .rejects.toMatchObject({ code: 'unexpected_response' });
  });

  it('accepts a get-token body without the "response" wrapper', async () => {
    const flat = fakeFetch({ '/auth/v1/token/get-token': { access_token: 'jwt', refresh_token: 'v1.flat' } });
    await expect(createProvider({ fetch: flat.fetchImpl })
      .confirmVerification({ state: { oobCode: 'o', mfaToken: 'm' }, code: '123456' }))
      .resolves.toEqual({ longTermToken: 'v1.flat' });
  });
});

describe('haphoenix provider: token refresh', () => {
  it('returns the rotated refresh token and never asks for a code', async () => {
    const { fetchImpl, calls, paths } = fakeFetch({ '/auth/v1/token/refresh-token': REFRESH_OK });
    const result = await createProvider({ fetch: fetchImpl })
      .fetchPortfolio({ idNumber: ID_NUMBER, phoneNumber: PHONE, longTermToken: 'v1.initial-token' });

    expect(result.longTermToken).toBe('v1.rotated-token');
    expect(result.funds).toEqual([]);
    expect(calls[0].path).toBe('/auth/v1/token/refresh-token');
    expect(calls[0].body).toEqual({ refresh_token: 'v1.initial-token' });
    expect(calls[0].headers.Authorization).toBeUndefined();
    expect(paths()).not.toContain('/auth/v1/login/authenticate');
    expect(paths()).not.toContain('/auth/v1/token/get-token');
  });

  it('keeps the old refresh token when the refresh does not rotate it', async () => {
    const { fetchImpl } = fakeFetch({ '/auth/v1/token/refresh-token': { response: { access_token: 'jwt' } } });
    const result = await createProvider({ fetch: fetchImpl }).fetchPortfolio({ longTermToken: 'v1.same' });
    expect(result.longTermToken).toBe('v1.same');
  });

  it('maps a rejected refresh to token_expired without falling back to a code', async () => {
    for (const reply of [
      { status: 401, body: { error: 'invalid_grant' } },
      { status: 200, body: { response: { error: 'expired' } } },
    ]) {
      const { fetchImpl, paths } = fakeFetch({ '/auth/v1/token/refresh-token': () => reply });
      await expect(createProvider({ fetch: fetchImpl }).fetchPortfolio({ longTermToken: 'v1.old' }))
        .rejects.toMatchObject({ code: 'token_expired' });
      expect(paths()).toEqual(['/auth/v1/token/refresh-token']);
    }
    await expect(createProvider({ fetch: vi.fn() }).fetchPortfolio({ longTermToken: '' }))
      .rejects.toMatchObject({ code: 'token_expired' });
  });

  it('treats an outage during refresh as a network error, not an expired token', async () => {
    const offline = vi.fn().mockRejectedValue(new Error('ETIMEDOUT'));
    await expect(createProvider({ fetch: offline }).fetchPortfolio({ longTermToken: 'v1.old' }))
      .rejects.toMatchObject({ code: 'network_error' });

    const serverError = fakeFetch({ '/auth/v1/token/refresh-token': () => ({ status: 503, body: 'down' }) });
    await expect(createProvider({ fetch: serverError.fetchImpl }).fetchPortfolio({ longTermToken: 'v1.old' }))
      .rejects.toMatchObject({ code: 'network_error' });
  });
});

describe('haphoenix provider: portfolio', () => {
  it('builds the unified portfolio from the mobile and portal APIs', async () => {
    const { fetchImpl, calls } = fakeFetch(unifiedRoutes());
    const result = await createProvider({ fetch: fetchImpl })
      .fetchPortfolio({ idNumber: ID_NUMBER, phoneNumber: PHONE, longTermToken: 'v1.initial-token' });

    expect(result.longTermToken).toBe('v1.rotated-token');

    // Every data call carries the refreshed access token with the right header set.
    for (const call of calls.slice(1)) {
      expect(call.headers.Authorization).toBe('Bearer refreshed-jwt');
      expect(call.headers['User-Agent']).toBe('okhttp/4.12.0');
      if (call.host === MOBILE_HOST) expect(call.headers).toMatchObject({ e_platform: 'mobile', app_version: '3.9.0' });
      else expect(call.headers).toMatchObject({ 'Cache-Control': 'no-cache', Pragma: 'no-cache', 'Content-Type': 'application/json' });
    }
    expect(calls.find((c) => c.path.endsWith('/policy/excellence-saving'))!.body)
      .toEqual({ savingNum: HISH_ID, isNew: false });
    expect(calls.find((c) => c.path.endsWith('/policy/pension'))!.body).toEqual({ type: 'makifa' });

    expect(result.insured).toMatchObject({ idNumber: '000000018', firstName: 'ישראל', birthDate: '1990-01-01' });

    const summary = result.portfolioSummary;
    expect(summary.totalBalance).toBe(200000);
    expect(summary.liquidBalance).toBe(50000);
    expect(summary.balanceHistory).toEqual([
      { date: '2026-09-01', balance: 190000, currency: 'ILS' },
      { date: '2026-10-01', balance: 200000, currency: 'ILS' },
    ]);
    expect(summary.assetExposure.equityPct).toBe(99);
    expect(summary.assetExposure.geographic).toEqual([{ id: 'abroad', label: 'חו"ל', percentage: 80, amount: 40000 }]);
    expect(summary.assetExposure.currency).toEqual([
      { id: 'usd', label: 'דולר', percentage: 40, amount: 16000 },
      { id: 'ils', label: 'שקל', percentage: 60, amount: null },
    ]);

    expect(result.funds).toHaveLength(2);
    const [hish, pen] = result.funds;
    expect(hish).toMatchObject({
      policyId: '001-234-567890',
      rawPolicyId: HISH_ID,
      internalAccountId: '01234567',
      productType: 'hishtalmut',
      status: 'active',
      employmentStatus: 'employee',
      employerName: 'חברה לדוגמה בעמ',
      agentName: 'סוכנות לדוגמה בע"מ',
      manufacturer: 'הפניקס',
      balance: 40000.5,
      asOfBalance: 39000,
      taxableBalance: 39000,
      liquidBalance: null,
      balanceDate: '2026-10-20',
      dataAsOfDate: '2026-09-30',
      establishmentDate: '2025-01-01',
      startDate: '2025-09-18',
      liquidityDate: '2031-01-31',
      isSection14: false,
      isIndependent: false,
    });
    expect(hish.fees).toEqual({
      fromDepositPct: 0,
      fromSavingsPct: 0.6,
      investmentExpensePct: 0.06,
      discountValidFrom: '2025-01-01',
      discountValidUntil: '2030-09-30',
    });
    expect(hish.tracks).toEqual([{
      name: 'מסלול מדד לדוגמה',
      code: '9102',
      allocationPct: 100,
      balance: 40000.5,
      currency: 'ILS',
      yieldYtdPct: 5.5,
      yieldAsOfDate: '2026-08-31',
      feeDepositPct: 0,
      feeSavingsPct: 0.6,
      investmentExpensePct: 0.06,
    }]);
    expect(hish.deposits).toEqual([{
      identifier: '001-234-567890_2026-09-06_1500.5',
      date: '2026-09-06',
      totalAmount: 1500.5,
      currency: 'ILS',
      salaryMonth: '2026-08',
      employerName: 'חברה לדוגמה בעמ',
      paymentMethod: null,
      employeeAmount: 400,
      employerAmount: 1100.5,
      compensationAmount: 0,
      disabilityAmount: null,
      insuredSalary: 15000,
      description: 'הפקדה - חברה לדוגמה בעמ',
    }]);
    expect(hish.yearlyMovements).toHaveLength(1);
    expect(hish.yearlyMovements[0]).toMatchObject({
      year: '2026',
      asOfDate: '2026-09-30',
      openingBalance: 20000,
      deposits: 15000,
      gains: 4100,
      managementFees: -100,
      closingBalance: 39000,
      insuranceCosts: null,
    });
    expect(hish.yearlyMovements[0].items).toHaveLength(5);
    expect(hish.expectedPayments).toEqual([
      { title: 'סכום למשיכה חד פעמית', subtitle: 'החל מ31.01.2031', amount: 39000, currency: 'ILS' },
    ]);
    expect(hish.balanceHistory).toEqual([
      { date: '2026-09-01', balance: 39000, currency: 'ILS' },
      { date: '2026-10-01', balance: 40000, currency: 'ILS' },
    ]);

    expect(pen).toMatchObject({
      policyId: '111-222-333444',
      internalAccountId: '998877',
      productType: 'pension',
      pensionType: 'makifa',
      name: 'פנסיה מקיפה',
      balance: 100000.5,
    });
    expect(pen.fees).toEqual({
      fromDepositPct: 1.5,
      fromSavingsPct: 0.1,
      investmentExpensePct: null,
      discountValidFrom: null,
      discountValidUntil: null,
    });
    expect(pen.tracks).toEqual([expect.objectContaining({
      name: 'מסלול מניות לדוגמה', allocationPct: 100, yieldYtdPct: 11.5, feeDepositPct: 1.5, feeSavingsPct: 0.1,
    })]);
    expect(pen.insuranceCovers).toEqual([
      { title: 'קצבת שארים', description: 'כיסוי לשארים', insuredAmount: 25000, monthlyCost: null },
    ]);
    expect(pen.deposits).toHaveLength(1);
    expect(pen.deposits[0]).toMatchObject({
      identifier: '111-222-333444_2026-09-10_4200.0',
      compensationAmount: 1600,
      employeeAmount: 1200,
      employerAmount: 1400,
    });

    // JSON round-trip (the Python test checks to_json()).
    const asJson = JSON.parse(JSON.stringify(result));
    expect(asJson.funds[0].productType).toBe('hishtalmut');
    expect(asJson.funds[1].pensionType).toBe('makifa');
  });

  it('still returns funds when optional enrichment endpoints fail', async () => {
    const routes = unifiedRoutes();
    const fail: Route = () => ({ status: 500, body: 'internal error' });
    routes['/api/v1/info/policy/excellence-saving'] = fail;
    routes['/api/v1/info/policy/pension'] = fail;
    routes['/api/v1/info/user/insured-details'] = fail;
    routes['/investments/v1/investments-graphs/get-accumulation-graph-details'] = fail;
    routes['/investments/v1/investments-charts/get-routes-composition-chart-details'] = fail;
    routes['/investments/v1/deposits/get-all-deposits'] = fail;
    routes['/api/v1/info/withdrawals/withdrawal-list'] = () => ({ status: 200, body: '<html>not json</html>' });
    const { fetchImpl } = fakeFetch(routes);

    const result = await createProvider({ fetch: fetchImpl }).fetchPortfolio({ longTermToken: 'v1.initial-token' });
    expect(result.longTermToken).toBe('v1.rotated-token');
    expect(result.insured).toBeNull();
    expect(result.portfolioSummary).toMatchObject({ totalBalance: 200000, balanceHistory: [], assetExposure: null });
    expect(result.funds).toHaveLength(2);
    const [hish, pen] = result.funds;
    // Native data only: fees and tracks from the investments card, no enrichment.
    expect(hish).toMatchObject({ balance: 40000.5, name: 'קרן השתלמות', employerName: null, liquidityDate: '2031-01-31' });
    expect(hish.fees).toMatchObject({ fromDepositPct: 0, fromSavingsPct: 0.6, investmentExpensePct: null });
    expect(hish.tracks).toEqual([expect.objectContaining({ code: '9102', allocationPct: 100, balance: 40000, yieldYtdPct: 5.5 })]);
    expect(hish.deposits).toEqual([]);
    expect(pen).toMatchObject({ productType: 'pension', balance: 100000.5, tracks: [], insuranceCovers: [] });
  });

  it('fails instead of returning an empty portfolio when every policy source fails', async () => {
    const fail: Route = () => ({ status: 502, body: 'bad gateway' });
    const { fetchImpl } = fakeFetch({
      '/auth/v1/token/refresh-token': REFRESH_OK,
      '/investments/v1/investments-products/get-investments-products': fail,
      '/api/v1/info/policy/savings/active': fail,
      '/api/v1/info/policy/all-user-products': fail,
    });
    await expect(createProvider({ fetch: fetchImpl }).fetchPortfolio({ longTermToken: 'v1.initial-token' }))
      .rejects.toMatchObject({ code: 'network_error', longTermToken: 'v1.rotated-token' });
  });

  it('merges policies found only in portal savings or only in the native app', async () => {
    const { fetchImpl } = fakeFetch({
      '/auth/v1/token/refresh-token': REFRESH_OK,
      '/api/v1/info/policy/all-user-products': {
        response: { data: [
          { id: 'gemel', data: [{ policyId: 'G-1', policyName: 'קופת גמל', status: 'סגורה', sum: { value: 5000 } }] },
          { id: 'mystery', data: [{ policyId: 'X-1', sum: 1 }] },
        ] },
      },
      '/api/v1/info/policy/savings/active': {
        response: {
          savingDistribution: { totalSavings: 26000 },
          savingList: [
            // Same policy as all-user-products: keeps the all-products balance.
            { policyId: 'G-1', policyType: 'something-else', sum: 9999, MAAMAD: 'עצמאי', availableSum: 1000 },
            { policyId: 'F-1', policyType: 'financial', productDescription: 'פוליסת חיסכון לדוגמה', sum: 20000, tarNehunut: '31.10.2026', kiumRechivSachir: true },
          ],
        },
      },
      '/investments/v1/investments-products/get-investments-products': {
        response: { productTabsList: [
          { id: 'gemelinvestment', data: [{ policyId: 'GI-1', title: 'גמל להשקעה', savingSum: 1000, isNew: true, isIndependent: true }] },
        ] },
      },
      '/investments/v1/deposits/get-all-deposits': {
        response: { depositsList: [
          { policyId: 'GI-1 (5)', date: '01.10.2026', amount: 500, method: 'הוראת קבע', type: 'הפקדה חודשית' },
          { policyId: 'GI-1', date: '01.10.2026', amount: '500', method: 'הוראת קבע', type: 'הפקדה חודשית' },
          { policyId: 'GI-1', date: 'bad', amount: 500 },
        ] },
      },
      '/api/v1/info/policy/financial': { response: { general: { policyName: 'חיסכון פיננסי לדוגמה' } } },
    });

    const result = await createProvider({ fetch: fetchImpl }).fetchPortfolio({ longTermToken: 'v1.t' });
    // No native total -> falls back to the portal savings total.
    expect(result.portfolioSummary.totalBalance).toBe(26000);
    expect(result.portfolioSummary.liquidBalance).toBeNull();
    expect(result.funds.map((f: any) => f.rawPolicyId)).toEqual(['G-1', 'F-1', 'GI-1']);

    const [gemel, financial, gemelInvestment] = result.funds;
    expect(gemel).toMatchObject({
      productType: 'gemel', // the unrecognised savings type does not drop the fund
      status: 'inactive',
      balance: 5000,
      liquidBalance: 1000,
      employmentStatus: 'self_employed',
    });
    expect(financial).toMatchObject({
      productType: 'financial_savings',
      name: 'חיסכון פיננסי לדוגמה',
      balance: 20000,
      balanceDate: '2026-10-31',
      employmentStatus: 'employee',
    });
    expect(gemelInvestment).toMatchObject({
      productType: 'gemel_investment',
      name: 'גמל להשקעה',
      balance: 1000,
      isIndependent: true,
    });
    expect(gemelInvestment.deposits).toEqual([expect.objectContaining({
      identifier: 'GI-1_2026-10-01_500.0',
      totalAmount: 500,
      paymentMethod: 'הוראת קבע',
      description: 'הפקדה חודשית - הוראת קבע',
    })]);
  });

  it('asks for a vatika pension by its saving number and maps pension sub-types', async () => {
    const { fetchImpl, calls } = fakeFetch({
      '/auth/v1/token/refresh-token': REFRESH_OK,
      '/api/v1/info/policy/all-user-products': {
        response: { data: [{ id: 'pension', data: [
          { policyId: 'P-1', pensionType: 'פנסיה ותיקה', sum: 1000 },
          { policyId: 'P-2', pensionType: 'mashlima', sum: 2000 },
          { policyId: 'P-3', pensionType: 'general', sum: 3000 },
          { policyId: 'P-4', sum: 4000 },
        ] }] },
      },
    });
    const result = await createProvider({ fetch: fetchImpl }).fetchPortfolio({ longTermToken: 'v1.t' });
    expect(result.funds.map((f: any) => f.pensionType)).toEqual(['vatika', 'mashlima', 'other', null]);
    expect(calls.filter((c) => c.path.endsWith('/policy/pension')).map((c) => c.body)).toEqual([
      { type: 'vatika', savingNum: 'P-1' },
      { type: 'mashlima' },
      { type: 'other' },
      { type: 'makifa' },
    ]);
  });
});

describe('haphoenix parsing helpers', () => {
  it('wraps a flat pension movement list as the current year', () => {
    const movements = _internal.parseYearlyMovements([
      { title: 'יתרת פתיחה', sum: 1000 },
      { title: 'עלות ביטוח', sum: -50, subTitle: 'שנתי' },
      { title: 'תשואה', sum: '100' },
      { title: 'יתרת סגירה ליום 31.12.2026', sum: 1050 },
    ]);
    expect(movements).toEqual([{
      year: 'current',
      asOfDate: '2026-12-31',
      openingBalance: 1000,
      deposits: null,
      gains: 100,
      managementFees: null,
      insuranceCosts: -50,
      closingBalance: 1050,
      items: [
        { title: 'יתרת פתיחה', subtitle: null, amount: 1000 },
        { title: 'עלות ביטוח', subtitle: 'שנתי', amount: -50 },
        { title: 'תשואה', subtitle: null, amount: 100 },
        { title: 'יתרת סגירה ליום 31.12.2026', subtitle: null, amount: 1050 },
      ],
    }]);
    expect(_internal.parseYearlyMovements([])).toEqual([]);
  });

  it('maps product types by id or by Hebrew description', () => {
    expect(_internal.mapProductType(' HishtalmutIRA ')).toBe('hishtalmut');
    expect(_internal.mapProductType('x', 'קופת גמל להשקעה')).toBe('gemel_investment');
    expect(_internal.mapProductType(null, 'קרן פנסיה')).toBe('pension');
    expect(_internal.mapProductType(null, null)).toBe('unknown');
    expect(_internal.mapEmploymentStatus(null, null)).toBeNull();
  });
});
