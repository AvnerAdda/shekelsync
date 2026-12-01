/**
 * HaPhoenix (הפניקס) pension / savings client over the Phoenix mobile app API
 * (pinfo-mobileapp-services.fnx.co.il: SMS login, rotating refresh token, portfolio
 * graphs) and the mobile portal API (pinfo-mobile.fnx.co.il/api/v1/info: per-policy
 * deposits, yearly statements, fees, covers), both called with the same Bearer JWT.
 *
 * Ported from israeli-pension-scrapers by RebliNk17
 * (https://github.com/RebliNk17/israeli-pension-scrapers, Apache-2.0, commit 037bbc6),
 * providers/haphoenix.py.
 * Changes: the interactive login is split into startVerification / confirmVerification /
 * fetchPortfolio (refresh-token only, never falls back to a code), failures raise
 * PensionProviderError codes instead of LoginResult values, and nothing is logged.
 */

const { PensionProviderError, PENSION_ERROR_CODES } = require('../errors.js');
const {
  PRODUCT_TYPES,
  PENSION_TYPES,
  POLICY_STATUSES,
  EMPLOYMENT_STATUSES,
  emptyFees,
  createFundPolicy,
} = require('../models.js');
const {
  extractNumber,
  normalizeIsraeliId,
  normalizeIsraeliPhone,
  parseIlDate,
  parseSalaryMonth,
  policyIdKey,
  splitPolicyId,
  postJson,
} = require('../utils.js');

const PROVIDER_NAME = 'haphoenix';
const MOBILE_SERVICES_BASE_URL = 'https://pinfo-mobileapp-services.fnx.co.il';
const PORTAL_API_BASE_URL = 'https://pinfo-mobile.fnx.co.il/api/v1/info';
const APP_VERSION = '3.9.0';
const USER_AGENT = 'okhttp/4.12.0';
const MANUFACTURER_NAME = 'הפניקס';
const DEFAULT_FUND_NAME = 'קרן השתלמות';
const MFA_TYPE = 'sms';
const ID_TYPE = 'id';

const PRODUCT_TYPE_MAP = Object.freeze({
  pension: PRODUCT_TYPES.PENSION,
  hishtalmut: PRODUCT_TYPES.HISHTALMUT,
  hishtalmutira: PRODUCT_TYPES.HISHTALMUT,
  gemel: PRODUCT_TYPES.GEMEL,
  gemelira: PRODUCT_TYPES.GEMEL,
  gemelinvestment: PRODUCT_TYPES.GEMEL_INVESTMENT,
  financial: PRODUCT_TYPES.FINANCIAL_SAVINGS,
  pizuim: PRODUCT_TYPES.PIZUIM,
  eachchildsavings: PRODUCT_TYPES.CHILD_SAVINGS,
  lifesaving: PRODUCT_TYPES.LIFE_SAVINGS,
});

const EXCELLENCE_PRODUCT_TYPES = new Set([
  PRODUCT_TYPES.HISHTALMUT,
  PRODUCT_TYPES.GEMEL,
  PRODUCT_TYPES.GEMEL_INVESTMENT,
  PRODUCT_TYPES.PIZUIM,
  PRODUCT_TYPES.CHILD_SAVINGS,
]);

// ---------------------------------------------------------------------------
// Small helpers (Python dict/list tolerance)
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Python's `x or {}` followed by `.get()`: anything that is not an object becomes {}. */
function asDict(value) {
  return isPlainObject(value) ? value : {};
}

/** Python's `x or []`: anything that is not an array becomes []. */
function asList(value) {
  return Array.isArray(value) ? value : [];
}

function isNonEmptyDict(value) {
  return isPlainObject(value) && Object.keys(value).length > 0;
}

/** `response` when it is an object, otherwise the whole body (Python `_unwrap`-style). */
function unwrapResponse(body) {
  const dict = asDict(body);
  return isPlainObject(dict.response) ? dict.response : dict;
}

function text(value) {
  return value === null || value === undefined || value === false ? '' : String(value);
}

/** Python `str(float)`: whole numbers keep a trailing '.0' so ids match the original library. */
function pyFloatString(value) {
  return Number.isInteger(value) ? `${value}.0` : String(value);
}

function roundTo(value, digits) {
  return Number(value.toFixed(digits));
}

function mapProductType(rawType, description) {
  const key = text(rawType).trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(PRODUCT_TYPE_MAP, key)) return PRODUCT_TYPE_MAP[key];
  const desc = text(description).trim();
  if (desc.includes('השתלמות')) return PRODUCT_TYPES.HISHTALMUT;
  if (desc.includes('פנסי')) return PRODUCT_TYPES.PENSION;
  if (desc.includes('גמל להשקעה')) return PRODUCT_TYPES.GEMEL_INVESTMENT;
  if (desc.includes('גמל')) return PRODUCT_TYPES.GEMEL;
  if (desc.includes('חיסכון')) return PRODUCT_TYPES.FINANCIAL_SAVINGS;
  return PRODUCT_TYPES.UNKNOWN;
}

function mapEmploymentStatus(state, isEmployeeFlag) {
  const value = text(state).trim();
  if (value.includes('שכיר') || isEmployeeFlag === true) return EMPLOYMENT_STATUSES.EMPLOYEE;
  if (value.includes('עצמאי') || isEmployeeFlag === false) return EMPLOYMENT_STATUSES.SELF_EMPLOYED;
  return null;
}

function mapPensionType(rawSubType) {
  const low = String(rawSubType).toLowerCase();
  if (low.includes('makifa') || low.includes('מקיפה')) return PENSION_TYPES.MAKIFA;
  if (low.includes('mashlima') || low.includes('משלימה')) return PENSION_TYPES.MASHLIMA;
  if (low.includes('vatika') || low.includes('ותיקה')) return PENSION_TYPES.VATIKA;
  return PENSION_TYPES.OTHER;
}

function makeFees(fields = {}) {
  return { ...emptyFees(), ...fields };
}

function makeTrack(fields) {
  return {
    name: '',
    code: null,
    allocationPct: null,
    balance: null,
    currency: 'ILS',
    yieldYtdPct: null,
    yieldAsOfDate: null,
    feeDepositPct: null,
    feeSavingsPct: null,
    investmentExpensePct: null,
    ...fields,
  };
}

function makeDeposit(fields) {
  return {
    identifier: '',
    date: '',
    totalAmount: 0,
    currency: 'ILS',
    salaryMonth: null,
    employerName: null,
    paymentMethod: null,
    employeeAmount: null,
    employerAmount: null,
    compensationAmount: null,
    disabilityAmount: null,
    insuredSalary: null,
    description: 'הפקדה',
    ...fields,
  };
}

function balancePoint(date, balance) {
  return { date, balance, currency: 'ILS' };
}

function buildTracksFromNative(routes) {
  return asList(routes).map((raw) => {
    const route = asDict(raw);
    return makeTrack({
      name: text(route.name),
      code: route.basketCode !== null && route.basketCode !== undefined ? String(route.basketCode) : null,
      allocationPct: extractNumber(route.percent, null),
      balance: extractNumber(route.accumulation, null),
      yieldYtdPct: extractNumber(route.yieldBeginningYear, null),
      yieldAsOfDate: parseIlDate(route.dailyUpdateDate),
      feeDepositPct: extractNumber(route.managementFeeFromDeposit, null),
      feeSavingsPct: extractNumber(route.managementFeeFromSaving, null),
    });
  });
}

function parseYearlyDeposits(rawPolicyId, yearsList) {
  const key = policyIdKey(rawPolicyId);
  const out = [];
  for (const yearEntry of asList(yearsList)) {
    if (!isPlainObject(yearEntry)) continue;
    for (const dep of asList(yearEntry.list)) {
      if (!isPlainObject(dep)) continue;
      const date = parseIlDate(dep.depositDate);
      const total = extractNumber(dep.totalDeposit, null);
      if (!date || total === null) continue;
      const employerName = dep.employerName || null;
      out.push(makeDeposit({
        identifier: `${key}_${date}_${pyFloatString(total)}`,
        date,
        totalAmount: total,
        salaryMonth: parseSalaryMonth(dep.salaryMonth),
        employerName,
        employeeAmount: extractNumber(dep.employeeDeposit, null),
        employerAmount: extractNumber(dep.employerDeposit, null),
        compensationAmount: extractNumber(dep.compensationDeposit, null),
        disabilityAmount: extractNumber(dep.workDisfunctionLossDeposit, null),
        insuredSalary: extractNumber(dep.totalSalary, null),
        description: employerName ? `הפקדה - ${employerName}` : 'הפקדה',
      }));
    }
  }
  return out;
}

function parseYearlyMovements(rawList) {
  let blocks = asList(rawList);
  if (blocks.length === 0) return [];
  // Pension sometimes returns a flat list of movement items for the current year,
  // while hishtalmut returns [{ year, updateDate, list: [...] }].
  const first = blocks[0];
  if (isPlainObject(first) && !('year' in first) && 'title' in first) {
    blocks = [{ year: 'current', updateDate: null, list: blocks }];
  }

  const summaries = [];
  for (const block of blocks) {
    if (!isPlainObject(block)) continue;
    let asOfDate = parseIlDate(block.updateDate);
    let openingBalance = null;
    let deposits = null;
    let gains = null;
    let managementFees = null;
    let insuranceCosts = null;
    let closingBalance = null;
    const items = [];

    for (const row of asList(block.list)) {
      if (!isPlainObject(row)) continue;
      const title = text(row.title).trim();
      const amount = extractNumber(row.sum, null);
      items.push({ title, subtitle: row.subTitle ?? null, amount });
      if (title.includes('יתרה לתחילת') || title.includes('יתרת פתיחה')) {
        openingBalance = amount;
      } else if (title.includes('הפקדות')) {
        deposits = amount;
      } else if (title.includes('רווחים') || title.includes('תשואה')) {
        gains = amount;
      } else if (title.includes('דמי ניהול')) {
        managementFees = amount;
      } else if (title.includes('ביטוח') || title.includes('כיסוי')) {
        insuranceCosts = amount;
      } else if (title.includes('יתרה לתאריך') || title.includes('יתרת סגירה')) {
        closingBalance = amount;
        if (!asOfDate) asOfDate = parseIlDate(title);
      }
    }

    summaries.push({
      year: text(block.year || ''),
      asOfDate,
      openingBalance,
      deposits,
      gains,
      managementFees,
      insuranceCosts,
      closingBalance,
      items,
    });
  }
  return summaries;
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

function createProvider(deps = {}) {
  const fetchImpl = deps.fetch || ((...args) => globalThis.fetch(...args));
  const { timeoutMs } = deps;

  /** postJson, remembering the HTTP status on failures so callers can tell a rejection from an outage. */
  async function post(url, body, headers, label) {
    let httpStatus = null;
    const trackingFetch = async (...args) => {
      const response = await fetchImpl(...args);
      httpStatus = response.status;
      return response;
    };
    try {
      const { body: parsed } = await postJson(trackingFetch, url, { body: body ?? {}, headers, timeoutMs, label });
      return parsed;
    } catch (error) {
      if (error instanceof PensionProviderError) error.httpStatus = httpStatus;
      throw error;
    }
  }

  function mobileHeaders(accessToken) {
    const headers = {
      Accept: 'application/json; charset=utf-8',
      'Content-Type': 'application/json; charset=utf-8',
      e_platform: 'mobile',
      app_version: APP_VERSION,
      'User-Agent': USER_AGENT,
    };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    return headers;
  }

  function portalHeaders(accessToken) {
    const headers = {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache',
      'User-Agent': USER_AGENT,
    };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    return headers;
  }

  function postMobile(path, body, accessToken = null) {
    return post(`${MOBILE_SERVICES_BASE_URL}${path}`, body, mobileHeaders(accessToken), `HaPhoenix mobile API ${path}`);
  }

  function postPortal(endpoint, body, accessToken) {
    const path = endpoint.replace(/^\/+/, '');
    return post(`${PORTAL_API_BASE_URL}/${path}`, body, portalHeaders(accessToken), `HaPhoenix portal API ${path}`);
  }

  /** True when the server answered with an HTTP error (as opposed to a transport failure / timeout). */
  function isHttpRejection(error) {
    return error instanceof PensionProviderError && error.httpStatus !== null && error.httpStatus >= 400;
  }

  // -------------------------------------------------------------------------
  // Verification
  // -------------------------------------------------------------------------

  async function startVerification({ idNumber, phoneNumber } = {}) {
    if (!idNumber || !phoneNumber) {
      throw new PensionProviderError(PENSION_ERROR_CODES.INVALID_CREDENTIALS, 'Missing ID number or phone number');
    }
    const normalizedId = normalizeIsraeliId(idNumber);
    const rawPhone = String(phoneNumber);
    // The original accepts an e-mail address in the phone field and sends it as-is.
    const to = rawPhone.includes('@') ? rawPhone.trim() : normalizeIsraeliPhone(rawPhone);

    let body;
    try {
      body = await postMobile('/auth/v1/login/authenticate', {
        to,
        mfa_type: MFA_TYPE,
        id_type: ID_TYPE,
        id_number: normalizedId,
      });
    } catch (error) {
      if (isHttpRejection(error)) {
        throw new PensionProviderError(PENSION_ERROR_CODES.INVALID_CREDENTIALS, error.message, { cause: error });
      }
      throw error;
    }

    const data = unwrapResponse(body);

    // Some accounts get tokens straight from authenticate (no SMS). Keep the refresh token in
    // the state so confirmVerification can hand it back without a code.
    if (data.access_token) {
      if (!data.refresh_token) {
        throw new PensionProviderError(
          PENSION_ERROR_CODES.UNEXPECTED_RESPONSE,
          'HaPhoenix authenticate returned an access token without a refresh token',
        );
      }
      return { state: { oobCode: null, mfaToken: null, refreshToken: String(data.refresh_token) } };
    }

    if (!data.oob_code || !data.mfa_token) {
      throw new PensionProviderError(
        PENSION_ERROR_CODES.INVALID_CREDENTIALS,
        `Unexpected HaPhoenix authenticate response (keys: ${Object.keys(data).join(', ') || 'none'})`,
      );
    }
    return { state: { oobCode: String(data.oob_code), mfaToken: String(data.mfa_token) } };
  }

  async function confirmVerification({ state, code } = {}) {
    const verification = asDict(state);
    if (verification.refreshToken) {
      return { longTermToken: String(verification.refreshToken) };
    }
    if (!verification.oobCode || !verification.mfaToken) {
      throw new PensionProviderError(
        PENSION_ERROR_CODES.UNEXPECTED_RESPONSE,
        'HaPhoenix verification state is missing; start verification again',
      );
    }
    const otpCode = text(code).trim();
    if (!otpCode) {
      throw new PensionProviderError(PENSION_ERROR_CODES.INVALID_OTP, 'Missing verification code');
    }

    let body;
    try {
      body = await postMobile('/auth/v1/token/get-token', {
        mfa_token: verification.mfaToken,
        otp_code: otpCode,
        oob_code: verification.oobCode,
      });
    } catch (error) {
      if (isHttpRejection(error)) {
        throw new PensionProviderError(PENSION_ERROR_CODES.INVALID_OTP, `OTP verification failed: ${error.message}`, { cause: error });
      }
      throw error;
    }

    const data = unwrapResponse(body);
    if (data.refresh_token) return { longTermToken: String(data.refresh_token) };
    if (data.access_token) {
      throw new PensionProviderError(
        PENSION_ERROR_CODES.UNEXPECTED_RESPONSE,
        'HaPhoenix get-token returned no refresh token',
      );
    }
    throw new PensionProviderError(PENSION_ERROR_CODES.INVALID_OTP, 'HaPhoenix get-token returned no tokens');
  }

  // -------------------------------------------------------------------------
  // Portfolio
  // -------------------------------------------------------------------------

  async function refreshAccessToken(longTermToken) {
    let body;
    try {
      body = await postMobile('/auth/v1/token/refresh-token', { refresh_token: longTermToken });
    } catch (error) {
      // 4xx = the token was rejected; 5xx / transport failures are outages, not a reason to re-verify.
      if (isHttpRejection(error) && error.httpStatus < 500) {
        throw new PensionProviderError(PENSION_ERROR_CODES.TOKEN_EXPIRED, error.message, { cause: error });
      }
      throw error;
    }
    const data = unwrapResponse(body);
    if (!data.access_token) {
      throw new PensionProviderError(PENSION_ERROR_CODES.TOKEN_EXPIRED, 'HaPhoenix refresh returned no access token');
    }
    return {
      accessToken: String(data.access_token),
      longTermToken: data.refresh_token ? String(data.refresh_token) : longTermToken,
    };
  }

  async function fetchPortfolio({ idNumber, longTermToken } = {}) {
    if (!longTermToken) {
      throw new PensionProviderError(PENSION_ERROR_CODES.TOKEN_EXPIRED, 'No HaPhoenix long-term token stored');
    }
    const session = await refreshAccessToken(String(longTermToken));
    try {
      return await fetchData(session.accessToken, session.longTermToken, idNumber);
    } catch (error) {
      // Phoenix rotates the refresh token: never lose the new one, even when the fetch fails.
      if (error && typeof error === 'object') error.longTermToken = session.longTermToken;
      throw error;
    }
  }

  async function fetchData(accessToken, longTermToken, idNumber) {
    const mobile = (path, body) => postMobile(path, body, accessToken);
    const portal = (endpoint, body) => postPortal(endpoint, body, accessToken);
    const discoveryErrors = [];

    const insured = await fetchInsuredProfile(portal, idNumber);
    const native = await fetchNativeInvestments(mobile, discoveryErrors);
    const accumulation = await fetchAccumulationGraph(mobile);
    const assetExposure = await fetchRoutesComposition(mobile);
    const nativeDepositsById = await fetchNativeDeposits(mobile);
    const portalSavings = await fetchPortalActiveSavings(portal, discoveryErrors);
    const withdrawalsById = await fetchPortalWithdrawals(portal);
    const allProducts = await fetchPortalAllProducts(portal, discoveryErrors);

    // Deliberate change: the original returns an empty, "successful" portfolio when every
    // source fails (e.g. offline right after the refresh). That would read as "all funds
    // closed", so fail loudly when all three policy-discovery sources errored.
    if (discoveryErrors.length === 3) throw discoveryErrors[0];

    const portfolioSummary = {
      totalBalance: native.totalSaving !== null ? native.totalSaving : (portalSavings.total || 0),
      liquidBalance: native.liquidSaving,
      currency: 'ILS',
      balanceHistory: accumulation.portfolioPoints,
      assetExposure,
    };

    // Merge discovered policies from all sources while preserving order. Summary objects keep
    // the original's snake_case keys so raw provider fields merge over them exactly as in Python.
    const discovered = new Map();
    for (const item of allProducts) discovered.set(item.raw_policy_id, item);

    for (const [rawId, saving] of portalSavings.byId) {
      const existing = discovered.get(rawId);
      if (!existing) {
        discovered.set(rawId, saving);
        continue;
      }
      const existingBalance = existing.balance;
      const existingType = existing.product_type;
      for (const [key, value] of Object.entries(saving)) {
        if (value !== null && value !== undefined) existing[key] = value;
      }
      if (existingBalance !== null && existingBalance !== undefined) existing.balance = existingBalance;
      // Deliberate change: the original lets an unrecognised savings type overwrite a known
      // product type, which then drops the fund. Keep the known type instead.
      if (existing.product_type === PRODUCT_TYPES.UNKNOWN) existing.product_type = existingType;
    }

    for (const [rawId, card] of native.byId) {
      if (discovered.has(rawId)) continue;
      discovered.set(rawId, {
        raw_policy_id: rawId,
        product_type: card.product_type || PRODUCT_TYPES.HISHTALMUT,
        name: card.title || DEFAULT_FUND_NAME,
        balance: extractNumber(card.savingSum, 0),
        is_new: Boolean(card.isNew),
      });
    }

    const funds = [];
    for (const [rawId, summary] of discovered) {
      const { policyId, internalAccountId } = splitPolicyId(rawId);
      const productType = summary.product_type || PRODUCT_TYPES.UNKNOWN;
      if (productType === PRODUCT_TYPES.UNKNOWN) continue;

      const nativeCard = native.byId.get(rawId) || {};
      const portalSaving = portalSavings.byId.get(rawId) || {};
      const withdrawal = withdrawalsById.get(rawId) || {};

      const balance = summary.balance !== null && summary.balance !== undefined
        ? summary.balance
        : extractNumber(nativeCard.savingSum, 0) || 0;
      const balanceDate = parseIlDate(nativeCard.dailyUpdateTo)
        || parseIlDate(portalSaving.tarNehunut)
        || parseIlDate(withdrawal.updateDate);
      const dataAsOfDate = parseIlDate(nativeCard.updateTo) || parseIlDate(withdrawal.updateDate);
      const liquidityDate = parseIlDate(nativeCard.withdrawDate) || parseIlDate(withdrawal.liquidityDate);

      let liquidBalance = extractNumber(withdrawal.taxFreeSaving, null);
      if (liquidBalance === null && portalSaving.availableSum !== null && portalSaving.availableSum !== undefined
        && portalSaving.availableSum !== '') {
        liquidBalance = extractNumber(portalSaving.availableSum, null);
      }

      const nativeFee = asDict(nativeCard.managementFee);
      const nativeRoutes = asList(nativeCard.investmentRoutes);

      const fund = createFundPolicy({
        policyId,
        rawPolicyId: rawId,
        internalAccountId,
        productType,
        pensionType: summary.pension_type ?? null,
        status: summary.status ?? POLICY_STATUSES.ACTIVE,
        employmentStatus: mapEmploymentStatus(summary.state || portalSaving.MAAMAD, portalSaving.kiumRechivSachir),
        name: summary.name || DEFAULT_FUND_NAME,
        manufacturer: MANUFACTURER_NAME,
        balance: Number(balance),
        asOfBalance: extractNumber(withdrawal.totalSaving, null),
        liquidBalance,
        taxableBalance: extractNumber(withdrawal.taxableSaving, null),
        currency: 'ILS',
        balanceDate,
        dataAsOfDate,
        liquidityDate,
        isIndependent: Boolean(nativeCard.isIndependent),
        fees: makeFees({
          fromDepositPct: extractNumber(nativeFee.fromDeposit, null),
          fromSavingsPct: extractNumber(nativeFee.fromSaving, null),
        }),
        tracks: buildTracksFromNative(nativeRoutes),
        deposits: [...(nativeDepositsById.get(rawId) || [])],
        expectedPayments: [],
        balanceHistory: [...(accumulation.byType.get(productType) || [])],
      });

      await enrichPolicyDetails(portal, fund, { isNew: Boolean(summary.is_new), nativeRoutes });
      funds.push(fund);
    }

    return { longTermToken, portfolioSummary, funds, insured };
  }

  // Each fetcher below mirrors one Python helper: failures are swallowed and the
  // (possibly partial) defaults returned. Discovery sources also record their error.

  async function fetchInsuredProfile(portal, idNumber) {
    try {
      const data = (await portal('user/insured-details', {})).response;
      if (!isNonEmptyDict(data)) return null;
      const address = asDict(data.address);
      return {
        idNumber: idNumber ? normalizeIsraeliId(idNumber) : null,
        firstName: data.firstName ?? null,
        lastName: data.lastName ?? null,
        email: data.email ?? null,
        phone: data.phone ?? null,
        birthDate: parseIlDate(data.birthdate),
        gender: data.gender ?? null,
        city: address.cityName ?? null,
        street: address.streetName ?? null,
        houseNumber: address.houseNumber ?? null,
      };
    } catch {
      return null;
    }
  }

  async function fetchNativeInvestments(mobile, discoveryErrors) {
    const byId = new Map();
    let totalSaving = null;
    let liquidSaving = null;
    try {
      const data = asDict((await mobile('/investments/v1/investments-products/get-investments-products')).response);
      const header = asDict(data.mainHeader);
      totalSaving = extractNumber(header.totalSaving, null);
      liquidSaving = extractNumber(header.fluentWithdraw, null);
      for (const rawTab of asList(data.productTabsList)) {
        const tab = asDict(rawTab);
        const tabType = mapProductType(tab.id);
        for (const rawCard of asList(tab.data)) {
          const card = asDict(rawCard);
          if (card.policyId) byId.set(card.policyId, { ...card, product_type: tabType });
        }
      }
    } catch (error) {
      discoveryErrors.push(error);
    }
    return { byId, totalSaving, liquidSaving };
  }

  async function fetchAccumulationGraph(mobile) {
    const byType = new Map();
    const portfolioPoints = [];
    try {
      const response = asDict((await mobile('/investments/v1/investments-graphs/get-accumulation-graph-details')).response);
      const last12 = asDict(asDict(response.accumulationDetails).last12Months);
      for (const rawItem of asList(last12.values)) {
        const item = asDict(rawItem);
        const date = parseIlDate(item.date);
        if (!date) continue;
        const total = extractNumber(item.total, null);
        if (total !== null) portfolioPoints.push(balancePoint(date, total));
        for (const [productKey, productValue] of Object.entries(asDict(item.byProduct))) {
          const amount = extractNumber(productValue, null);
          if (amount === null) continue;
          const mapped = mapProductType(productKey);
          if (!byType.has(mapped)) byType.set(mapped, []);
          byType.get(mapped).push(balancePoint(date, amount));
        }
      }
    } catch {
      // optional
    }
    return { byType, portfolioPoints };
  }

  async function fetchRoutesComposition(mobile) {
    try {
      const data = asDict((await mobile('/investments/v1/investments-charts/get-routes-composition-chart-details')).response);
      const charts = asList(data.charts);
      if (charts.length === 0) return null;
      const geographic = [];
      const currency = [];
      let equityPct = null;

      const buckets = (items, sumsById) => asList(items).map((rawItem) => {
        const item = asDict(rawItem);
        const id = text(item.id || '');
        return {
          id,
          label: text(item.label || ''),
          percentage: extractNumber(item.percentage, 0) || 0,
          amount: sumsById.has(id) ? sumsById.get(id) : null,
        };
      });

      for (const rawChart of charts) {
        const chart = asDict(rawChart);
        const sumsById = new Map();
        const addSum = (entry) => {
          if (!isPlainObject(entry) || !entry.id) return;
          const value = extractNumber(entry.sum, null);
          if (value === null) return;
          const id = String(entry.id);
          sumsById.set(id, (sumsById.get(id) || 0) + value);
        };
        for (const productEntry of asList(chart.byProduct)) {
          if (!isPlainObject(productEntry)) continue;
          for (const value of Object.values(productEntry)) {
            if (Array.isArray(value)) value.forEach(addSum);
            else addSum(value);
          }
        }

        if (chart.type === 'geographic') {
          geographic.push(...buckets(chart.items, sumsById));
        } else if (chart.type === 'currency') {
          currency.push(...buckets(chart.items, sumsById));
        } else if (chart.type === 'equityExposure') {
          const items = asList(chart.items);
          if (items.length) equityPct = extractNumber(asDict(items[0]).percentage, null);
        }
      }
      return { geographic, currency, equityPct };
    } catch {
      return null;
    }
  }

  async function fetchNativeDeposits(mobile) {
    const byId = new Map();
    try {
      const response = asDict((await mobile('/investments/v1/deposits/get-all-deposits')).response);
      for (const rawDeposit of asList(response.depositsList)) {
        const deposit = asDict(rawDeposit);
        const rawId = deposit.policyId;
        const date = parseIlDate(deposit.date);
        const amount = extractNumber(deposit.amount, null);
        if (!rawId || !date || amount === null) continue;
        const method = deposit.method;
        const type = deposit.type || 'הפקדה';
        if (!byId.has(rawId)) byId.set(rawId, []);
        byId.get(rawId).push(makeDeposit({
          identifier: `${policyIdKey(rawId)}_${date}_${pyFloatString(amount)}`,
          date,
          totalAmount: amount,
          paymentMethod: method ?? null,
          description: method ? `${type} - ${method}` : type,
        }));
      }
    } catch {
      // optional
    }
    return byId;
  }

  async function fetchPortalActiveSavings(portal, discoveryErrors) {
    const byId = new Map();
    let total = null;
    try {
      const data = asDict((await portal('policy/savings/active', {})).response);
      total = extractNumber(asDict(data.savingDistribution).totalSavings, null);
      for (const rawSaving of asList(data.savingList)) {
        const saving = asDict(rawSaving);
        const rawId = saving.policyId;
        if (!rawId) continue;
        byId.set(rawId, {
          ...saving,
          raw_policy_id: rawId,
          product_type: mapProductType(saving.policyType, saving.productDescription),
          name: saving.productDescription || saving.name || DEFAULT_FUND_NAME,
          balance: extractNumber(saving.sum, null),
        });
      }
    } catch (error) {
      discoveryErrors.push(error);
    }
    return { byId, total };
  }

  async function fetchPortalWithdrawals(portal) {
    const byId = new Map();
    try {
      const data = asDict((await portal('withdrawals/withdrawal-list', {})).response);
      for (const rawItem of asList(data.list)) {
        const item = asDict(rawItem);
        const rawId = item.policyNumber || item.policyId;
        if (rawId) byId.set(rawId, item);
      }
    } catch {
      // optional
    }
    return byId;
  }

  async function fetchPortalAllProducts(portal, discoveryErrors) {
    const out = [];
    try {
      const categories = asList(asDict((await portal('policy/all-user-products', {})).response).data);
      for (const rawCategory of categories) {
        const category = asDict(rawCategory);
        const productType = mapProductType(category.id);
        if (productType === PRODUCT_TYPES.UNKNOWN) continue;
        for (const rawItem of asList(category.data)) {
          const item = asDict(rawItem);
          const rawId = item.policyId;
          if (!rawId) continue;
          const pensionType = productType === PRODUCT_TYPES.PENSION && item.pensionType
            ? mapPensionType(item.pensionType)
            : null;
          const statusText = text(item.status || 'active').toLowerCase();
          out.push({
            raw_policy_id: rawId,
            product_type: productType,
            pension_type: pensionType,
            name: item.policyName || category.id,
            status: statusText === 'active' || statusText === 'פעילה' ? POLICY_STATUSES.ACTIVE : POLICY_STATUSES.INACTIVE,
            state: item.state ?? null,
            balance: extractNumber(item.sum, null),
            is_new: Boolean(item.isNew),
          });
        }
      }
    } catch (error) {
      discoveryErrors.push(error);
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Per-policy enrichment (portal)
  // -------------------------------------------------------------------------

  async function enrichPolicyDetails(portal, fund, { isNew, nativeRoutes }) {
    if (EXCELLENCE_PRODUCT_TYPES.has(fund.productType)) {
      await enrichExcellencePolicy(portal, fund, { isNew, nativeRoutes });
    } else if (fund.productType === PRODUCT_TYPES.PENSION) {
      await enrichPensionPolicy(portal, fund);
    } else if (fund.productType === PRODUCT_TYPES.FINANCIAL_SAVINGS) {
      await enrichFinancialPolicy(portal, fund);
    }
  }

  async function fetchDetail(portal, endpoint, body) {
    try {
      const detail = (await portal(endpoint, body)).response;
      return isNonEmptyDict(detail) ? detail : null;
    } catch {
      return null;
    }
  }

  async function enrichExcellencePolicy(portal, fund, { isNew, nativeRoutes }) {
    const detail = await fetchDetail(portal, 'policy/excellence-saving', { savingNum: fund.rawPolicyId, isNew });
    if (!detail) return;

    const general = asDict(detail.general);
    if (general.policyName) fund.name = general.policyName;
    if (general.isSeif14 !== null && general.isSeif14 !== undefined) fund.isSection14 = Boolean(general.isSeif14);
    if (general.updatedAt) fund.balanceDate = parseIlDate(general.updatedAt) || fund.balanceDate;

    const agents = detail.agentDetails;
    if (Array.isArray(agents) && agents.length && isPlainObject(agents[0])) {
      fund.agentName = agents[0].name || fund.agentName;
    }

    const notice = asDict(asDict(detail.noticeUpdate).generalDetails);
    if (notice.employerName) fund.employerName = notice.employerName;
    if (notice.establishmentDate) fund.establishmentDate = parseIlDate(notice.establishmentDate);
    if (notice.startDate) fund.startDate = parseIlDate(notice.startDate);
    if (notice.withdrawDate && !fund.liquidityDate) fund.liquidityDate = parseIlDate(notice.withdrawDate);

    // Management fees + discount validity + investment expense commission.
    const managementFee = asDict(detail.managementFee);
    const percentageFee = asDict(managementFee.percentageMngFee);
    const updatedFee = asDict(managementFee.updatedMngFee);

    let depositFee = extractNumber(percentageFee.fromDeposit, null);
    if (depositFee === null) depositFee = extractNumber(updatedFee.fromDeposit, fund.fees.fromDepositPct);
    let savingsFee = extractNumber(percentageFee.fromSaving, null);
    if (savingsFee === null) savingsFee = extractNumber(updatedFee.fromSaving, fund.fees.fromSavingsPct);

    let discountFrom = null;
    let discountUntil = null;
    const popupList = asList(asDict(asDict(updatedFee.fromSaving).popupData).list);
    if (popupList.length && isPlainObject(popupList[0])) {
      discountFrom = parseIlDate(popupList[0].dateFrom);
      discountUntil = parseIlDate(popupList[0].dateTo);
    }

    const expenseByTitle = new Map();
    let firstExpense = null;
    for (const prediction of asList(asDict(detail.yearCostPrediction).list)) {
      if (!isPlainObject(prediction)) continue;
      const commission = extractNumber(prediction.expenseCommission, null);
      const nonCommission = extractNumber(prediction.expenseNonCommission, 0) || 0;
      if (commission === null) continue;
      const totalExpense = roundTo(commission + nonCommission, 4);
      if (firstExpense === null && prediction.savingFee !== null && prediction.savingFee !== undefined) {
        firstExpense = totalExpense;
      }
      if (prediction.title) expenseByTitle.set(String(prediction.title).trim(), totalExpense);
    }

    fund.fees = makeFees({
      fromDepositPct: depositFee,
      fromSavingsPct: savingsFee,
      investmentExpensePct: firstExpense,
      discountValidFrom: discountFrom,
      discountValidUntil: discountUntil,
    });

    // Investment tracks: portal route details merged with the native basketCode and fees.
    const nativeByName = new Map(nativeRoutes.map((route) => [text(asDict(route).name).trim(), asDict(route)]));
    const portalRoutes = asList(
      asDict(asDict(detail.investmentRoutesTransferConcentration).investmentRoutes).list,
    );
    if (portalRoutes.length) {
      fund.tracks = portalRoutes.map((rawRoute, index) => {
        const route = asDict(rawRoute);
        const title = text(route.investmentRouteTitle).trim();
        const named = nativeByName.get(title);
        const nat = isNonEmptyDict(named) ? named : asDict(nativeRoutes[index]);
        return makeTrack({
          name: title,
          code: nat.basketCode !== null && nat.basketCode !== undefined ? String(nat.basketCode) : null,
          allocationPct: extractNumber(route.investmentPercent, extractNumber(nat.percent, null)),
          balance: extractNumber(route.investmentSum, extractNumber(nat.accumulation, null)),
          yieldYtdPct: extractNumber(route.yieldPercentage, extractNumber(nat.yieldBeginningYear, null)),
          yieldAsOfDate: parseIlDate(route.dailyYieldUpdateDate)
            || parseIlDate(route.tsuotLastUpdateDate)
            || parseIlDate(nat.dailyUpdateDate),
          feeDepositPct: extractNumber(nat.managementFeeFromDeposit, depositFee),
          feeSavingsPct: extractNumber(nat.managementFeeFromSaving, savingsFee),
          investmentExpensePct: expenseByTitle.has(title) ? expenseByTitle.get(title) : firstExpense,
        });
      });
    }

    // Expected payments & liquidity date fallback.
    for (const payment of asList(asDict(detail.expectedPayments).list)) {
      if (!isPlainObject(payment)) continue;
      const title = text(payment.title);
      const subtitle = payment.subTitle ?? null;
      fund.expectedPayments.push({ title, subtitle, amount: extractNumber(payment.sum, null), currency: 'ILS' });
      if (!fund.liquidityDate && (title.includes('משיכה חד פעמית') || title.includes('סכום למשיכה'))) {
        fund.liquidityDate = parseIlDate(subtitle);
      }
    }

    // Yearly movements (opening balance, deposits, gains, fees, closing balance).
    const accountTransactions = asDict(detail.accountTransactions);
    if (!fund.liquidityDate && accountTransactions.oneTimeWithdrawDate) {
      fund.liquidityDate = parseIlDate(accountTransactions.oneTimeWithdrawDate);
    }
    fund.yearlyMovements = parseYearlyMovements(accountTransactions.list);

    // Detailed deposits (employee / employer split and salary month).
    const yearlyDeposits = asList(asDict(asDict(detail.deposits).yearlyDeposits).list);
    const detailedDeposits = parseYearlyDeposits(fund.rawPolicyId, yearlyDeposits);
    if (detailedDeposits.length) fund.deposits = detailedDeposits;
  }

  async function enrichPensionPolicy(portal, fund) {
    const body = { type: fund.pensionType || PENSION_TYPES.MAKIFA };
    if (fund.pensionType === PENSION_TYPES.VATIKA) body.savingNum = fund.rawPolicyId;
    const detail = await fetchDetail(portal, 'policy/pension', body);
    if (!detail) return;

    const general = asDict(detail.general);
    if (general.policyName) fund.name = general.policyName;

    const updatedFee = asDict(asDict(detail.managementFee).updatedMngFee);
    fund.fees = makeFees({
      fromDepositPct: extractNumber(updatedFee.fromDeposit, fund.fees.fromDepositPct),
      fromSavingsPct: extractNumber(updatedFee.fromSaving, fund.fees.fromSavingsPct),
    });

    const routes = asList(asDict(detail.investmentRoutes).routes);
    if (routes.length) {
      fund.tracks = routes.map((rawRoute) => {
        const route = asDict(rawRoute);
        return makeTrack({
          name: text(route.investmentRouteTitle),
          allocationPct: routes.length === 1 ? 100 : extractNumber(route.percent, null),
          yieldYtdPct: extractNumber(route.yieldPercentage, null),
          feeDepositPct: fund.fees.fromDepositPct,
          feeSavingsPct: fund.fees.fromSavingsPct,
        });
      });
    }

    for (const cover of asList(asDict(detail.covers).list)) {
      if (!isPlainObject(cover)) continue;
      fund.insuranceCovers.push({
        title: text(cover.coverTitle),
        description: cover.coverDesc ?? null,
        insuredAmount: extractNumber(cover.coverSum, null),
        monthlyCost: null,
      });
    }

    const accountTransactions = asList(asDict(detail.accountTransactions).list);
    if (accountTransactions.length) fund.yearlyMovements = parseYearlyMovements(accountTransactions);

    const depositsYear = asList(asDict(detail.depositsYear).list);
    const detailedDeposits = parseYearlyDeposits(fund.rawPolicyId, depositsYear);
    if (detailedDeposits.length) fund.deposits = detailedDeposits;
  }

  async function enrichFinancialPolicy(portal, fund) {
    const detail = await fetchDetail(portal, 'policy/financial', { savingNum: fund.rawPolicyId });
    if (!detail) return;
    const general = asDict(detail.general);
    if (general.policyName) fund.name = general.policyName;
  }

  return {
    name: PROVIDER_NAME,
    startVerification,
    confirmVerification,
    fetchPortfolio,
  };
}

module.exports = {
  createProvider,
  PROVIDER_NAME,
  // Exposed for tests.
  _internal: { mapProductType, mapEmploymentStatus, parseYearlyMovements, parseYearlyDeposits },
};
