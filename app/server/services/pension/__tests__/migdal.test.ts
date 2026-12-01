// @vitest-environment node
import crypto from 'crypto';
import { describe, expect, it, vi } from 'vitest';

const { createProvider, encryptMigdalPinToken } = require('../providers/migdal.js');

// All values below are synthetic (made-up names, check-digit-valid dummy ID, round amounts).
const ID_NUMBER = '000000018';
const PHONE = '0500000000';
const NOW_MS = Date.UTC(2026, 10, 1);
const INSTALLATION_ID = `${NOW_MS}-000000123000000123`;
const AES_KEY = Buffer.from('MlGD@L!O12#4S6$VVY661lVu3yfFA0xQ', 'latin1');
const AES_IV = Buffer.from('69317a58ed6546d2', 'latin1');

type RouteResult = { status?: number; headers?: Record<string, string>; json?: unknown } | Error;
type Route = RouteResult | ((call: Call) => RouteResult);
type Call = { path: string; headers: Record<string, string>; body: any };

function makeFetch(routes: Record<string, Route>) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: string, init: any) => {
    expect(url.startsWith('https://customersservices.migdal.co.il/v1/api/')).toBe(true);
    expect(init.method).toBe('POST');
    const path = new URL(url).pathname.replace('/v1/api/', '');
    const call: Call = { path, headers: { ...init.headers }, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const route = routes[path];
    const result = typeof route === 'function' ? route(call) : (route ?? { json: { Status: 0 } });
    if (result instanceof Error) throw result;
    return new Response(result.json === undefined ? '' : JSON.stringify(result.json), {
      status: result.status ?? 200,
      headers: result.headers,
    });
  });
  const find = (path: string) => calls.find((c) => c.path === path);
  return { fetch, calls, find, paths: () => calls.map((c) => c.path) };
}

function makeProvider(fetch: unknown) {
  let uuidCounter = 0;
  return createProvider({
    fetch,
    timeoutMs: 1000,
    now: () => NOW_MS,
    randomUUID: () => `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, '0')}`,
    randomInt: (max: number) => (max === 9000 ? 3321 : 123),
    randomHex: (bytes: number) => 'ab'.repeat(bytes),
  });
}

function decrypt(token: string) {
  const decipher = crypto.createDecipheriv('aes-256-cbc', AES_KEY, AES_IV);
  return Buffer.concat([decipher.update(Buffer.from(token, 'base64')), decipher.final()]).toString('utf8');
}

async function expectCode(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({ name: 'PensionProviderError', code });
}

const appSettingsRoute: Route = { headers: { usersessionguid: 'guid-1' }, json: { Status: 0 } };
const loginOkRoute: Route = {
  headers: { Authorization: 'Bearer jwt-tok', usersessionguid: 'guid-1' },
  json: { Status: 0, Data: { ResultCode: 0, AppLoginSettings: { age: 40 } } },
};

// ---------------------------------------------------------------------------
// Fixtures for the full portfolio (port of test_migdal_pnlogin_and_full_portfolio_parsing)
// ---------------------------------------------------------------------------

const accountSettingsResp = {
  Status: 0,
  Data: {
    entityCustomerDetails: [
      {
        PersonalDetails: {
          BirthDate: '01/01/1990',
          FirstName: 'ישראל',
          LastName: 'ישראלי',
          Gender: 1,
          IdNumber: ID_NUMBER,
        },
        CommunicationDetails: {
          Email: 'israel@example.com',
          MobileNumber: PHONE,
          City: 'תל אביב',
          Street: 'הרצל',
          HouseNumber: '10',
        },
      },
    ],
  },
};

const worldsResp = {
  Status: 0,
  Data: {
    Pensia: {
      RedemptionValues: '700,000',
      Footer: [{ Text: 'נכון לתאריך 25/10/2026' }],
      Policies: [
        { PolicyNumber: 1, PolicyType: '1', SugKeren: 1, Title: 'מגדל מקפת אישית', MoneyVal: '500,000', EmploymentStatus: 1, ExpectedPremium: '10,000' },
        { PolicyNumber: 2, PolicyType: '1', SugKeren: 2, Title: 'מגדל מקפת משלימה', MoneyVal: '200,000', EmploymentStatus: 1, ExpectedPremium: '4,000' },
      ],
    },
  },
};

const tabRows = (rows: [string, string?][]) => [{ TabData: rows.map(([SubTitle, Value1]) => (Value1 === undefined ? { SubTitle } : { SubTitle, Value1 })) }];

const pensionPolicyTabs = [
  {
    TabType: 0,
    TabTitle: 'תשלומים צפויים מקרן הפנסיה',
    TabSections: tabRows([
      ['תחזית קצבה חודשית הצפויה לך בפרישה בגיל 67', '10,000 ש"ח'],
      ['קצבה חודשית לאלמן/ה במקרה מוות', '15,000 ש"ח'],
      ['קצבה חודשית במקרה של נכות מלאה', '20,000 ש"ח'],
    ]),
  },
  {
    TabType: 0,
    TabTitle: 'תנועות בקרן',
    TabSections: tabRows([
      ['יתרת הכספים בקרן בתחילת השנה', '400,000 ש"ח'],
      ['כספים שהופקדו לקרן', '60,000 ש"ח'],
      ['רווחים בניכוי הוצאות ניהול השקעות', '50,000 ש"ח'],
      ['דמי ניהול שנגבו השנה', '-2,000 ש"ח'],
      ['עלות ביטוח נכות שנגבתה השנה', '-3,000 ש"ח'],
      ['עלות ביטוח שארים שנגבתה השנה', '-1,000 ש"ח'],
      ['יתרת הכספים בקרן בתאריך 25/10/2026', '500,000 ש"ח'],
    ]),
  },
  {
    TabType: 0,
    TabTitle: 'דמי ניהול',
    TabSections: tabRows([
      ['דמי ניהול מהפקדה', '1.30%'],
      ['דמי ניהול מחיסכון', '0.08%'],
    ]),
  },
  {
    TabType: 0,
    TabTitle: 'פרטי הקרן',
    TabSections: tabRows([
      ['מועד הצטרפות לראשונה לקרן', '02/03/2025'],
      ['מועד תחילת חישוב ותק העמית בקרן', '01/04/2017'],
      ['סוג עמית', 'פעיל'],
      ['מעמד עמית', 'שכיר'],
      ['שם המעסיק האחרון', 'חברה לדוגמה בע"מ'],
      ['משכורת קובעת', '20,000 ש"ח'],
    ]),
  },
];

const tabsResp = {
  Status: 0,
  Data: {
    UserAgentsData: { Agents: [{ AgencyName: 'סוכנות לדוגמה בע"מ', Name: 'סוכן ראשי', Worlds: [2] }] },
    WorldPoliciesList: [
      {
        World: 2,
        Policies: [{ PolicyNumber: 1, PolicyType: '1', SugKeren: 1, PolicyHeaderSubtitle: 'מגדל מקפת אישית', Tabs: pensionPolicyTabs }],
      },
    ],
  },
};

const changeInvResp = {
  Status: 0,
  Data: {
    content: [
      {
        policies: {
          content: [
            {
              policyType: '1',
              policyKey: { PolicyNumber: '11223344', PolicyType: '1', WorldType: 2 },
              policyNumber: { Title: 'מגדל מקפת אישית', Value: '11223344' },
            },
          ],
        },
      },
    ],
  },
};

const invPathResp = {
  entityTabSections: [
    {
      tabData: [
        { SubTitle: 'חלוקת תשלומים עתידיים למסלולי השקעה' },
        { SubTitle: 'מניות', Value1: '100%', Value2: '100%' },
        { SubTitle: 'צבירה קיימת במסלולי השקעה' },
        { SubTitle: 'מניות', Value1: '300,000', Value2: '200,000' },
        { SubTitle: 'נכון לתאריך 25/10/2026' },
        { SubTitle: 'תשואות למסלולי ההשקעה' },
        { SubTitle: 'מניות', Value1: '10.00%' },
      ],
    },
  ],
};

const depositsResp = {
  entityTabSections: [
    {
      CompositeData: [
        {
          TabData: [
            { SubTitle: 'עבור חודש משכורת', Value1: '09/2026' },
            { SubTitle: 'משכורת', Value1: '20,000 ש"ח' },
            { SubTitle: 'תגמולי עובד', Value1: '1,000 ש"ח' },
            { SubTitle: 'תגמולי מעסיק', Value1: '1,500 ש"ח' },
            { SubTitle: 'פיצויים', Value1: '1,000 ש"ח' },
          ],
        },
      ],
    },
  ],
};

function portfolioRoutes(overrides: Record<string, Route> = {}): Record<string, Route> {
  return {
    'ApplicationSettings/AppSettings': appSettingsRoute,
    'Login/PNLoginV2': loginOkRoute,
    'Account/GetAccountSettings': { json: accountSettingsResp },
    'InsuranceWorlds/All': { json: worldsResp },
    'Tabs/All': { json: tabsResp },
    'ChangeInvestment/GetWorldsAndPolicies': { json: changeInvResp },
    'Tabs/InvestmentPathUpdated': { json: invPathResp },
    'Deposits/GetDeposits': { json: depositsResp },
    ...overrides,
  };
}

const partsToken = JSON.stringify({
  userId: ID_NUMBER,
  androidId: '0123456789abcdef',
  guId: '00000000-1111-2222-3333-444444444444',
  pinCode: '1234',
  installationId: 'install-from-token',
});

// ---------------------------------------------------------------------------

describe('encryptMigdalPinToken', () => {
  it('matches the native AesCryptorManager output (upstream test vector)', () => {
    const token = encryptMigdalPinToken('123456789', '0123456789abcdef', '00000000-1111-2222-3333-444444444444', '1234');
    expect(token).toBe(
      'pQmgio6QNpxlDwqM69MD7JZkDRkEKU6HloC3IAO1ggK1Evw73IXRTvtYQSaf0UL2Tlz0miMHR29a\n'
        + 'rTKhpnhvMyQ9frKZeOrq3FyS9KaiWBs=\n',
    );
  });

  it('matches `openssl enc -aes-256-cbc | base64 -b 76` for a synthetic ID', () => {
    const token = encryptMigdalPinToken(ID_NUMBER, '00112233aabbccdd', '11111111-2222-3333-4444-555555555555', '4321');
    expect(token).toBe(
      'wZTE0gbJ9IgspjruyHPkrSLnZCvoxPYhsgu6yD0WT9tdKEHcqzNBt4S5I7pnihRhBnGdr2U8s9h6\n'
        + 'KaAWa7Yyq6qH83j9IxmHLlxUIyeFw4g=\n',
    );
  });

  it('wraps base64 at 76 chars with a trailing newline and decrypts back (PKCS7)', () => {
    const longGuid = 'x'.repeat(200);
    const token = encryptMigdalPinToken(ID_NUMBER, 'abababababababab', longGuid, '1000');
    const lines = token.split('\n');
    expect(token.endsWith('\n')).toBe(true);
    expect(lines.pop()).toBe('');
    expect(lines.length).toBeGreaterThan(2);
    lines.slice(0, -1).forEach((line: string) => expect(line).toHaveLength(76));
    expect(lines[lines.length - 1].length).toBeLessThanOrEqual(76);
    expect(decrypt(token)).toBe(`${ID_NUMBER}_abababababababab_${longGuid}_1000`);
    // 16-byte aligned plaintext still gets a full padding block.
    const aligned = encryptMigdalPinToken('a', 'b', 'c', '1234567890');
    expect(Buffer.from(aligned, 'base64')).toHaveLength(32);
  });
});

describe('startVerification', () => {
  it('bootstraps the session, requests the OTP and returns serializable state', async () => {
    const api = makeFetch({
      'ApplicationSettings/AppSettings': appSettingsRoute,
      'Login/ByOtpToMobileV2': {
        headers: { Authorization: 'Bearer pre-otp', usersessionguid: 'guid-2' },
        json: { Status: 0, Data: { OtpKey: 'otp-key-1', OtpTarget: '1' } },
      },
    });
    const provider = makeProvider(api.fetch);
    expect(provider.name).toBe('migdal');

    const { state } = await provider.startVerification({ idNumber: '18', phoneNumber: PHONE });

    expect(state).toEqual({
      authorization: 'Bearer pre-otp',
      userSessionGuid: 'guid-2',
      installationId: INSTALLATION_ID,
      otpKey: 'otp-key-1',
      otpTarget: 1,
    });
    expect(JSON.parse(JSON.stringify(state))).toEqual(state);
    expect(api.paths()).toEqual(['ApplicationSettings/AppSettings', 'Login/ByOtpToMobileV2']);

    const [bootstrap, otp] = api.calls;
    expect(bootstrap.body).toEqual({ ApplicationVersion: '5.2.8', DeviceType: 1, HasScreenReader: false });
    expect(bootstrap.headers).toMatchObject({
      AppVersionName: '5.2.8',
      AppVersionCode: '1611',
      DeviceType: '1',
      ScreenResolution: 'Xxhdpi',
      Authorization: '',
      usersessionguid: '',
      ClientLocation: '0',
      'Content-Type': 'application/json; charset=utf-8',
      'User-Agent': 'Dalvik/2.1.0 (Linux; U; Android 11; Pixel 3 Build/RQ1A.210105.003)',
    });
    expect(otp.body).toEqual({ idNumber: ID_NUMBER });
    expect(otp.headers).toMatchObject({
      usersessionguid: 'guid-1',
      CustomerAuditID: ID_NUMBER,
      BusinessOperationName: 'CustomerAppLogin',
      BusinessOperationStep: 'ByOtpToMobile',
    });
    expect(otp.headers.RequestUID).not.toBe(bootstrap.headers.RequestUID);
  });

  it('tolerates a failing AppSettings bootstrap', async () => {
    const api = makeFetch({
      'ApplicationSettings/AppSettings': { status: 500, json: { Status: 1 } },
      'Login/ByOtpToMobileV2': { json: { Status: 0, Data: { otpKey: 'k', otpTarget: 2 } } },
    });
    const { state } = await makeProvider(api.fetch).startVerification({ idNumber: ID_NUMBER });
    expect(state).toMatchObject({ otpKey: 'k', otpTarget: 2, userSessionGuid: '' });
  });

  it('rejects when Migdal returns no OTP key', async () => {
    const api = makeFetch({
      'Login/ByOtpToMobileV2': { json: { Status: 1, Messages: ['הפרטים שגויים'], Data: {} } },
    });
    await expectCode(makeProvider(api.fetch).startVerification({ idNumber: ID_NUMBER }), 'invalid_credentials');
  });

  it('maps an HTTP error to invalid_credentials and a transport failure to network_error', async () => {
    const httpError = makeFetch({ 'Login/ByOtpToMobileV2': { status: 400, json: { Status: 1 } } });
    await expectCode(makeProvider(httpError.fetch).startVerification({ idNumber: ID_NUMBER }), 'invalid_credentials');

    const offline = makeFetch({ 'Login/ByOtpToMobileV2': new TypeError('fetch failed') });
    await expectCode(makeProvider(offline.fetch).startVerification({ idNumber: ID_NUMBER }), 'network_error');
  });

  it('rejects an ID without digits before any request', async () => {
    const api = makeFetch({});
    await expectCode(makeProvider(api.fetch).startVerification({ idNumber: 'abc' }), 'invalid_credentials');
    expect(api.calls).toHaveLength(0);
  });
});

describe('confirmVerification', () => {
  const state = {
    authorization: 'Bearer pre-otp',
    userSessionGuid: 'guid-2',
    installationId: 'install-1',
    otpKey: 'otp-key-1',
    otpTarget: 1,
  };

  it('restores the session, confirms the code and registers the long-term PIN token', async () => {
    const api = makeFetch({
      'Login/ActivationByOtpConfirmV2': {
        headers: { Authorization: 'Bearer after-otp' },
        json: { Status: 0, Data: { ServerToken: 'server-token-1' } },
      },
      'Login/PNRegistrationV2': { json: { Status: 0, Data: { EntityLoginSettings: { age: 40 } } } },
    });

    const { longTermToken } = await makeProvider(api.fetch).confirmVerification({
      idNumber: ID_NUMBER,
      phoneNumber: PHONE,
      state: JSON.parse(JSON.stringify(state)),
      code: ' 123456 ',
    });

    expect(api.paths()).toEqual(['Login/ActivationByOtpConfirmV2', 'Login/PNRegistrationV2']);
    const [confirm, registration] = api.calls;
    expect(confirm.headers).toMatchObject({
      Authorization: 'Bearer pre-otp',
      usersessionguid: 'guid-2',
      BusinessOperationName: 'CustomerAppLogin',
      BusinessOperationStep: 'ActivationByOtpConfirm',
    });
    expect(confirm.body).toEqual({
      IdNumber: ID_NUMBER,
      OtpValue: '123456',
      OtpKey: 'otp-key-1',
      OtpTarget: 1,
      PolicyAndStatementAgreements: false,
      DigitalMarketingAgreements: false,
      InstallationId: 'install-1',
      OsVersion: 'Android_11',
    });

    const pinCode = '4321';
    const guId = '00000000-0000-4000-8000-000000000002';
    const androidId = 'abababababababab';
    const expectedToken = encryptMigdalPinToken(ID_NUMBER, androidId, guId, pinCode);
    expect(registration.headers).toMatchObject({
      Authorization: 'Bearer after-otp',
      usersessionguid: 'guid-2',
      ClientLocation: '0',
    });
    expect(registration.body).toEqual({
      IdNumber: ID_NUMBER,
      Token: expectedToken,
      DeviceType: '1',
      DeviceVersion: '5.2.8',
      SilverpopData: { appKey: '', channelId: '', mobileUserId: '', AppKey: '', ChannelId: '', MobileUserId: '' },
      ServerToken: 'server-token-1',
      IsDeepLink: false,
    });
    expect(decrypt(registration.body.Token)).toBe(`${ID_NUMBER}_${androidId}_${guId}_${pinCode}`);

    // Same string Python's json.dumps() produces.
    expect(longTermToken).toBe(
      `{"userId": "${ID_NUMBER}", "androidId": "${androidId}", "guId": "${guId}", "pinCode": "${pinCode}", `
        + `"installationId": "install-1", "token": ${JSON.stringify(expectedToken)}}`,
    );
    expect(JSON.parse(longTermToken)).toEqual({
      userId: ID_NUMBER,
      androidId,
      guId,
      pinCode,
      installationId: 'install-1',
      token: expectedToken,
    });
  });

  it('rejects a wrong code with invalid_otp and does not register', async () => {
    const api = makeFetch({
      'Login/ActivationByOtpConfirmV2': { json: { Status: 1, Messages: ['קוד שגוי'], Data: null } },
    });
    await expectCode(
      makeProvider(api.fetch).confirmVerification({ idNumber: ID_NUMBER, state, code: '000000' }),
      'invalid_otp',
    );
    expect(api.paths()).toEqual(['Login/ActivationByOtpConfirmV2']);
  });

  it('maps an HTTP error on confirmation to invalid_otp', async () => {
    const api = makeFetch({ 'Login/ActivationByOtpConfirmV2': { status: 400, json: { Status: 1 } } });
    await expectCode(makeProvider(api.fetch).confirmVerification({ idNumber: ID_NUMBER, state, code: '1' }), 'invalid_otp');
  });

  it('treats a successful confirmation without a server token as unexpected_response', async () => {
    const api = makeFetch({ 'Login/ActivationByOtpConfirmV2': { json: { Status: 0, Data: {} } } });
    await expectCode(
      makeProvider(api.fetch).confirmVerification({ idNumber: ID_NUMBER, state, code: '123456' }),
      'unexpected_response',
    );
  });

  it('fails with unexpected_response when the PIN registration fails (upstream only warns)', async () => {
    const confirmOk: Route = { json: { Status: 0, Data: { ServerToken: 'server-token-1' } } };

    const httpFailure = makeFetch({
      'Login/ActivationByOtpConfirmV2': confirmOk,
      'Login/PNRegistrationV2': { status: 500, json: { Status: 1 } },
    });
    await expectCode(
      makeProvider(httpFailure.fetch).confirmVerification({ idNumber: ID_NUMBER, state, code: '123456' }),
      'unexpected_response',
    );

    const rejected = makeFetch({
      'Login/ActivationByOtpConfirmV2': confirmOk,
      'Login/PNRegistrationV2': { json: { Status: 2, Messages: ['error'] } },
    });
    await expectCode(
      makeProvider(rejected.fetch).confirmVerification({ idNumber: ID_NUMBER, state, code: '123456' }),
      'unexpected_response',
    );
  });

  it('rejects a missing verification state', async () => {
    const api = makeFetch({});
    await expectCode(
      makeProvider(api.fetch).confirmVerification({ idNumber: ID_NUMBER, state: null, code: '1' }),
      'unexpected_response',
    );
    expect(api.calls).toHaveLength(0);
  });
});

describe('fetchPortfolio', () => {
  it('logs in with the PIN token and parses pension tabs, tracks, fees, covers and deposits', async () => {
    const api = makeFetch(portfolioRoutes());
    const result = await makeProvider(api.fetch).fetchPortfolio({ idNumber: ID_NUMBER, phoneNumber: PHONE, longTermToken: partsToken });

    expect(api.paths()).toEqual([
      'ApplicationSettings/AppSettings',
      'Login/PNLoginV2',
      'Account/GetAccountSettings',
      'InsuranceWorlds/All',
      'Tabs/All',
      'ChangeInvestment/GetWorldsAndPolicies',
      'Tabs/InvestmentPathUpdated',
      'Deposits/GetDeposits',
    ]);

    const login = api.find('Login/PNLoginV2')!;
    expect(login.headers).toMatchObject({ usersessionguid: 'guid-1', CustomerAuditID: ID_NUMBER, ClientLocation: '0' });
    expect(login.body).toEqual({
      idNumber: ID_NUMBER,
      IdNumber: ID_NUMBER,
      Token: encryptMigdalPinToken(ID_NUMBER, '0123456789abcdef', '00000000-1111-2222-3333-444444444444', '1234'),
      DeviceType: '1',
      DeviceVersion: '5.2.8',
      SilverpopData: { appKey: '', channelId: '', mobileUserId: '', AppKey: '', ChannelId: '', MobileUserId: '' },
      Splash: { allSplashes: [], splashToDisplay: null },
      IsDeepLink: false,
      InstallationId: 'install-from-token',
      OsVersion: 'Android_11',
    });

    expect(api.find('Account/GetAccountSettings')!.body).toEqual({ Company: 7 });
    expect(api.find('Account/GetAccountSettings')!.headers).toMatchObject({
      Authorization: 'Bearer jwt-tok',
      BusinessOperationName: 'UpdateDetails-GetUserData',
      BusinessOperationStep: 'Step1',
    });
    expect(api.find('InsuranceWorlds/All')!.body).toBeUndefined();
    expect(api.find('Tabs/All')!.body).toEqual({ customerAge: 40, CustomerAge: 40 });
    expect(api.find('ChangeInvestment/GetWorldsAndPolicies')!.headers).toMatchObject({
      BusinessOperationName: 'ChangeInvestmentPath',
      BusinessOperationStep: 'Step1',
    });
    expect(api.find('Tabs/InvestmentPathUpdated')!.body).toEqual({ policyNumber: 1, PolicyNumber: 1, PolicyType: '1', WorldType: 2 });
    expect(api.find('Deposits/GetDeposits')!.body).toEqual({
      policyNumber: 1,
      PolicyNumber: 1,
      PolicyType: '1',
      ProductType: 2,
      FundType: 1,
      EmploymentStatus: 1,
      ExpectedPremium: '10,000',
    });

    expect(result.longTermToken).toBe(partsToken);
    expect(result.insured).toMatchObject({
      idNumber: ID_NUMBER,
      firstName: 'ישראל',
      lastName: 'ישראלי',
      email: 'israel@example.com',
      birthDate: '1990-01-01',
      gender: 'M',
    });
    expect(result.portfolioSummary).toEqual({ totalBalance: 500000, liquidBalance: null, currency: 'ILS', balanceHistory: [] });
    expect(result.funds).toHaveLength(1);

    const [fund] = result.funds;
    expect(fund).toMatchObject({
      policyId: '11223344',
      rawPolicyId: '1',
      internalAccountId: '1',
      productType: 'pension',
      pensionType: 'makifa',
      name: 'מגדל מקפת אישית',
      manufacturer: 'מגדל',
      balance: 500000,
      currency: 'ILS',
      status: 'active',
      employmentStatus: 'employee',
      employerName: 'חברה לדוגמה בע"מ',
      agentName: 'סוכנות לדוגמה בע"מ - סוכן ראשי',
      startDate: '2025-03-02',
      establishmentDate: '2017-04-01',
      dataAsOfDate: '2026-10-25',
      balanceDate: '2026-10-25',
    });
    expect(fund.fees).toEqual({
      fromDepositPct: 1.3,
      fromSavingsPct: 0.08,
      investmentExpensePct: null,
      discountValidFrom: null,
      discountValidUntil: null,
    });
    expect(fund.tracks).toEqual([
      {
        name: 'מניות',
        code: null,
        allocationPct: 100,
        balance: 500000,
        currency: 'ILS',
        yieldYtdPct: 10,
        yieldAsOfDate: '2026-10-25',
        feeDepositPct: 1.3,
        feeSavingsPct: 0.08,
        investmentExpensePct: null,
      },
    ]);
    expect(fund.deposits).toEqual([
      {
        identifier: '11223344_2026-09-01_3500.0',
        date: '2026-09-01',
        totalAmount: 3500,
        currency: 'ILS',
        salaryMonth: '2026-09',
        employerName: 'חברה לדוגמה בע"מ',
        paymentMethod: null,
        employeeAmount: 1000,
        employerAmount: 1500,
        compensationAmount: 1000,
        disabilityAmount: null,
        insuredSalary: 20000,
        description: 'הפקדה - חברה לדוגמה בע"מ',
      },
    ]);
    expect(fund.insuranceCovers).toEqual([
      { title: 'קצבה חודשית לאלמן/ה במקרה מוות', description: null, insuredAmount: 15000, monthlyCost: null },
      { title: 'קצבה חודשית במקרה של נכות מלאה', description: null, insuredAmount: 20000, monthlyCost: null },
    ]);
    expect(fund.extra).toEqual({ monthlyPensionForecast: 10000, qualifyingSalary: 20000 });
    expect(fund.yearlyMovements).toHaveLength(1);
    expect(fund.yearlyMovements[0]).toMatchObject({
      year: '2026',
      asOfDate: '2026-10-25',
      openingBalance: 400000,
      deposits: 60000,
      gains: 50000,
      managementFees: -2000,
      insuranceCosts: -4000,
      closingBalance: 500000,
    });
    expect(fund.yearlyMovements[0].items).toHaveLength(7);
    expect(fund.yearlyMovements[0].items[0]).toEqual({ title: 'יתרת הכספים בקרן בתחילת השנה', subtitle: null, amount: 400000 });
  });

  it('uses a stored encrypted token as-is, and a plain token unchanged', async () => {
    const jsonToken = JSON.stringify({ userId: ID_NUMBER, installationId: 'install-9', token: 'ENC\n' });
    const api = makeFetch(portfolioRoutes());
    await makeProvider(api.fetch).fetchPortfolio({ idNumber: ID_NUMBER, longTermToken: jsonToken });
    expect(api.find('Login/PNLoginV2')!.body).toMatchObject({ Token: 'ENC\n', InstallationId: 'install-9' });

    const plain = makeFetch(portfolioRoutes());
    const result = await makeProvider(plain.fetch).fetchPortfolio({ idNumber: ID_NUMBER, longTermToken: 'raw-token\n' });
    expect(plain.find('Login/PNLoginV2')!.body).toMatchObject({ Token: 'raw-token\n', InstallationId: INSTALLATION_ID });
    expect(result.longTermToken).toBe('raw-token\n');
  });

  it('throws token_expired when PNLoginV2 rejects the token, without fetching data', async () => {
    const rejected = makeFetch(
      portfolioRoutes({
        'Login/PNLoginV2': { headers: { Authorization: 'Bearer x' }, json: { Status: 0, Data: { ResultCode: 3 } } },
      }),
    );
    await expectCode(makeProvider(rejected.fetch).fetchPortfolio({ idNumber: ID_NUMBER, longTermToken: partsToken }), 'token_expired');
    expect(rejected.paths()).toEqual(['ApplicationSettings/AppSettings', 'Login/PNLoginV2']);

    const noSession = makeFetch(
      portfolioRoutes({ 'Login/PNLoginV2': { json: { Status: 0, Data: { ResultCode: 0 } } } }),
    );
    await expectCode(makeProvider(noSession.fetch).fetchPortfolio({ idNumber: ID_NUMBER, longTermToken: partsToken }), 'token_expired');

    const unauthorized = makeFetch(portfolioRoutes({ 'Login/PNLoginV2': { status: 401, json: { Status: 1 } } }));
    await expectCode(makeProvider(unauthorized.fetch).fetchPortfolio({ idNumber: ID_NUMBER, longTermToken: partsToken }), 'token_expired');
  });

  it('throws token_expired without a stored token and never requests a code', async () => {
    const api = makeFetch(portfolioRoutes());
    await expectCode(makeProvider(api.fetch).fetchPortfolio({ idNumber: ID_NUMBER, longTermToken: '' }), 'token_expired');
    expect(api.calls).toHaveLength(0);
  });

  it('propagates network errors from login and required data calls', async () => {
    const loginDown = makeFetch(portfolioRoutes({ 'Login/PNLoginV2': { status: 503, json: {} } }));
    await expectCode(makeProvider(loginDown.fetch).fetchPortfolio({ idNumber: ID_NUMBER, longTermToken: partsToken }), 'network_error');

    const worldsDown = makeFetch(portfolioRoutes({ 'InsuranceWorlds/All': { status: 500, json: {} } }));
    await expectCode(makeProvider(worldsDown.fetch).fetchPortfolio({ idNumber: ID_NUMBER, longTermToken: partsToken }), 'network_error');
  });

  it('tolerates failing optional calls and falls back to the ChangeInvestment track', async () => {
    const api = makeFetch(
      portfolioRoutes({
        'Account/GetAccountSettings': { status: 500, json: {} },
        'Tabs/InvestmentPathUpdated': { status: 500, json: {} },
        'Deposits/GetDeposits': new TypeError('socket hang up'),
        'ChangeInvestment/GetWorldsAndPolicies': {
          json: {
            Data: {
              content: [
                {
                  policies: {
                    content: [
                      {
                        policyKey: { PolicyNumber: '11223344', PolicyType: '1' },
                        accumulationInvestmentPathList: { rewardsFundName: ' מסלול כללי ' },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      }),
    );
    const result = await makeProvider(api.fetch).fetchPortfolio({ idNumber: ID_NUMBER, longTermToken: partsToken });
    expect(result.insured).toBeNull();
    const [fund] = result.funds;
    expect(fund.policyId).toBe('11223344');
    expect(fund.name).toBe('מגדל מקפת אישית'); // from PolicyHeaderSubtitle
    expect(fund.deposits).toEqual([]);
    expect(fund.tracks).toEqual([
      expect.objectContaining({ name: 'מסלול כללי', allocationPct: 100, balance: 500000, feeDepositPct: 1.3, feeSavingsPct: 0.08 }),
    ]);
  });

  it('uses tracks/deposits embedded in Tabs/All, T2 balances and DocumentsParams policy numbers', async () => {
    const worlds = {
      Data: {
        Hishtalmut: {
          footers: [{ text: 'נכון לתאריך 30/09/2026' }],
          entityPolicy: [
            {
              policyNumber: 55,
              sugKeren: 0,
              MoneyVal: '1',
              DocumentsParams: { Params: [[{ Title: 'Other', Value: 'x' }, { Title: 'PolicyNumber', Value: ' 99887766 ' }]] },
            },
          ],
        },
      },
    };
    const tabs = {
      Data: {
        WorldPoliciesList: [
          { World: 2000, Policies: [{ PolicyNumber: 7 }] },
          { World: 99, Policies: [{ PolicyNumber: 8 }] },
          {
            World: 4,
            Policies: [
              {
                PolicyNumber: '55',
                PolicyHeaderTitle: 'קרן השתלמות',
                Tabs: [
                  {
                    TabType: 2,
                    TabSections: tabRows([['יתרת הכספים', '100,000'], ['קצבה צפויה', '1,000']]),
                  },
                  {
                    TabType: 5,
                    TabSections: [
                      {
                        TabData: [
                          { SubTitle: 'חלוקת תשלומים עתידיים' },
                          { SubTitle: 'מסלול' },
                          { SubTitle: 'מסלול א', Value1: '60%' },
                          { SubTitle: 'מסלול ב', Value1: '40%' },
                          { SubTitle: 'צבירה קיימת במסלולי השקעה' },
                          { SubTitle: 'מסלול א', Value1: '60,000' },
                          { SubTitle: 'מסלול ב', Value1: '40,000' },
                          { SubTitle: 'סה"כ', Value1: '100,000' },
                          { SubTitle: '* הערה', Value1: '1' },
                        ],
                      },
                    ],
                  },
                  {
                    TabTitle: 'פירוט הפקדות',
                    TabSections: [
                      {
                        CompositeData: [
                          {
                            TabData: [
                              { SubTitle: 'עבור חודש משכורת', Value1: '08/2026' },
                              { SubTitle: 'תגמולי עובד', Value1: '500' },
                              { SubTitle: 'תגמולי מעסיק', Value1: '1,500' },
                              { SubTitle: 'עבור חודש משכורת', Value1: '09/2026' },
                              { SubTitle: 'תגמולי עובד', Value1: '500' },
                              { SubTitle: 'תגמולי מעסיק', Value1: '1,500' },
                              { SubTitle: 'עבור חודש משכורת', Value1: '10/2026' },
                              { SubTitle: 'תגמולי עובד', Value1: '0' },
                            ],
                          },
                          {
                            TabData: [
                              { SubTitle: 'עבור חודש משכורת', Value1: '09/2026' },
                              { SubTitle: 'תגמולי עובד', Value1: '500' },
                              { SubTitle: 'תגמולי מעסיק', Value1: '1,500' },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                  {
                    TabTitle: 'פרטי הפוליסה',
                    TabSections: tabRows([['סוג עמית', 'מוקפא'], ['מעמד עמית', 'עצמאי'], ['מספר מעסיק', '12345']]),
                  },
                ],
              },
            ],
          },
        ],
      },
    };
    const api = makeFetch(
      portfolioRoutes({
        'InsuranceWorlds/All': { json: worlds },
        'Tabs/All': { json: tabs },
        'ChangeInvestment/GetWorldsAndPolicies': { json: { Status: 0 } },
      }),
    );
    const result = await makeProvider(api.fetch).fetchPortfolio({ idNumber: ID_NUMBER, longTermToken: partsToken });

    expect(api.paths()).not.toContain('Tabs/InvestmentPathUpdated');
    expect(api.paths()).not.toContain('Deposits/GetDeposits');
    expect(result.funds).toHaveLength(1);
    const [fund] = result.funds;
    expect(fund).toMatchObject({
      policyId: '99887766',
      rawPolicyId: '55',
      internalAccountId: null,
      productType: 'hishtalmut',
      pensionType: null,
      name: 'קרן השתלמות',
      balance: 100000,
      dataAsOfDate: '2026-09-30',
      status: 'inactive',
      employmentStatus: 'self_employed',
      agentName: null,
      employerName: null,
    });
    expect(fund.expectedPayments).toEqual([{ title: 'קצבה צפויה', subtitle: null, amount: 1000, currency: 'ILS' }]);
    expect(fund.extra).toEqual({ employerNumber: '12345' });
    expect(fund.tracks.map((t: any) => [t.name, t.allocationPct, t.balance])).toEqual([
      ['מסלול א', 60, 60000],
      ['מסלול ב', 40, 40000],
    ]);
    expect(fund.deposits.map((d: any) => [d.identifier, d.totalAmount, d.description])).toEqual([
      ['99887766_2026-08-01_2000.0', 2000, 'הפקדה'],
      ['99887766_2026-09-01_2000.0', 2000, 'הפקדה'],
    ]);
    expect(result.portfolioSummary.totalBalance).toBe(100000);
  });

  it('parses Mashlima funds and falls back to a synthetic policy id for short numbers', async () => {
    const tabs = {
      Data: {
        WorldPoliciesList: [{ World: 2, Policies: [{ PolicyNumber: 2, SugKeren: 2, PolicyType: '1' }] }],
      },
    };
    const api = makeFetch(
      portfolioRoutes({
        'Tabs/All': { json: tabs },
        'ChangeInvestment/GetWorldsAndPolicies': { json: {} },
        'Tabs/InvestmentPathUpdated': { json: { Data: null } },
        'Deposits/GetDeposits': { json: { Data: {} } },
      }),
    );
    const result = await makeProvider(api.fetch).fetchPortfolio({ idNumber: ID_NUMBER, longTermToken: partsToken });
    const [fund] = result.funds;
    expect(fund).toMatchObject({
      policyId: 'migdal-2-2',
      rawPolicyId: '2',
      pensionType: 'mashlima',
      name: 'פנסיה',
      balance: 200000,
      dataAsOfDate: '2026-10-25',
    });
    expect(api.find('Deposits/GetDeposits')!.body).toMatchObject({ FundType: 2, EmploymentStatus: 1, ExpectedPremium: '4,000' });
  });
});
