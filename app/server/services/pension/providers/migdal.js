/**
 * Migdal (מגדל) pension provider: pure-HTTP client for the Migdal customer mobile API
 * (`https://customersservices.migdal.co.il/v1/api`, Android app v5.2.8 / 1611).
 *
 * Ported from israeli-pension-scrapers by RebliNk17
 * (https://github.com/RebliNk17/israeli-pension-scrapers, Apache-2.0, commit 037bbc6,
 * src/israeli_pension_scrapers/providers/migdal.py).
 * Changes: the interactive OTP login is split into startVerification/confirmVerification,
 * a failed long-term PIN registration is an error instead of a warning, and the PIN token
 * is encrypted with Node `crypto` instead of shelling out to openssl.
 *
 * Flow:
 *  1. startVerification: AppSettings bootstrap -> Login/ByOtpToMobileV2 (texts a code).
 *  2. confirmVerification: Login/ActivationByOtpConfirmV2 -> Login/PNRegistrationV2, which
 *     registers an AES-encrypted PIN token; that token (as JSON) is the long-term token.
 *  3. fetchPortfolio: AppSettings bootstrap -> Login/PNLoginV2 with the PIN token, then
 *     InsuranceWorlds/All, Tabs/All, ChangeInvestment/GetWorldsAndPolicies and, per policy,
 *     Tabs/InvestmentPathUpdated and Deposits/GetDeposits.
 *
 * Migdal keeps its session in the `Authorization` and `usersessionguid` response headers,
 * which are captured after every call and sent back on the next one.
 */

const crypto = require('crypto');
const { PENSION_ERROR_CODES, PensionProviderError } = require('../errors.js');
const {
  createFundPolicy,
  emptyFees,
  EMPLOYMENT_STATUSES,
  PENSION_TYPES,
  POLICY_STATUSES,
  PRODUCT_TYPES,
} = require('../models.js');
const {
  DEFAULT_TIMEOUT_MS,
  extractNumber,
  normalizeIsraeliId,
  parseIlDate,
  parseSalaryMonth,
  postJson,
} = require('../utils.js');

const MIGDAL_API_BASE_URL = 'https://customersservices.migdal.co.il/v1/api';
const APP_VERSION_NAME = '5.2.8';
const APP_VERSION_CODE = '1611';
const DEVICE_TYPE = '1';
const SCREEN_RESOLUTION = 'Xxhdpi';
const OS_VERSION = 'Android_11';
const USER_AGENT = 'Dalvik/2.1.0 (Linux; U; Android 11; Pixel 3 Build/RQ1A.210105.003)';
const MANUFACTURER_NAME = 'מגדל';
const DEFAULT_CUSTOMER_AGE = 36;

// Extracted from the app's libnative-lib.so (AesCryptorManager.getJNIKey() / getJNIVector()).
const AES_KEY = 'MlGD@L!O12#4S6$VVY661lVu3yfFA0xQ';
const AES_IV = '69317a58ed6546d2';

const WORLD_TO_PRODUCT_TYPE = {
  2: PRODUCT_TYPES.PENSION, // פנסיה
  1: PRODUCT_TYPES.LIFE_SAVINGS, // מנהלים / חיסכון
  3: PRODUCT_TYPES.GEMEL, // גמל
  4: PRODUCT_TYPES.HISHTALMUT, // השתלמות
  5: PRODUCT_TYPES.FINANCIAL_SAVINGS, // קשת / חיסכון פרט
  6: PRODUCT_TYPES.GEMEL_INVESTMENT, // גמל להשקעה
  7: PRODUCT_TYPES.CHILD_SAVINGS, // חיסכון לכל ילד
  2000: PRODUCT_TYPES.LIFE_SAVINGS, // ביטוח חיים אישי
};

const EMPTY_SILVERPOP_DATA = Object.freeze({
  appKey: '',
  channelId: '',
  mobileUserId: '',
  AppKey: '',
  ChannelId: '',
  MobileUserId: '',
});

// ---------------------------------------------------------------------------
// Python semantics helpers (truthiness, `a or b`, int(), str(float))
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Python truthiness: None, False, 0, '', [], {} are falsy. */
function isTruthy(value) {
  if (value === null || value === undefined || value === false || value === '') return false;
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value);
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return true;
}

/** Python `a or b or c`: the first truthy value, else the last one. */
function pyOr(...values) {
  for (const value of values) {
    if (isTruthy(value)) return value;
  }
  return values[values.length - 1];
}

function asObject(value) {
  return isPlainObject(value) ? value : {};
}

function asList(value) {
  return Array.isArray(value) ? value : [];
}

function hasKey(obj, key) {
  return isPlainObject(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

function toNull(value) {
  return value === undefined ? null : value;
}

/** Python int(x) for ints, bools and integer strings; throws like Python otherwise. */
function pyInt(value) {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('cannot convert to int');
    return Math.trunc(value);
  }
  if (typeof value === 'string' && /^\s*[-+]?\d+\s*$/.test(value)) return Number.parseInt(value, 10);
  throw new TypeError('invalid literal for int()');
}

/** Python `int(float(x))`, returning 0 where Python would raise. */
function pyIntOfFloat(value) {
  let number = Number.NaN;
  if (typeof value === 'boolean') number = value ? 1 : 0;
  else if (typeof value === 'number') number = value;
  else if (typeof value === 'string' && /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(value.trim())) {
    number = Number(value.trim());
  }
  return Number.isFinite(number) ? Math.trunc(number) : 0;
}

/** Python's str() of a float, so deposit identifiers match the upstream library. */
function pyFloatString(value) {
  return Number.isInteger(value) ? `${value}.0` : String(value);
}

function isDigits(text) {
  return /^\d+$/.test(text);
}

function round2(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function cleanText(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

/** Python json.dumps() output (', ' and ': ' separators) for a flat object of strings. */
function pythonJsonDumps(obj) {
  const entries = Object.entries(obj).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`);
  return `{${entries.join(', ')}}`;
}

/** HTTP status embedded in a postJson error message, or null for transport failures. */
function httpStatusOf(error) {
  if (Number.isInteger(error?.status)) return error.status;
  const match = /returned HTTP (\d{3})/.exec(String(error?.message || ''));
  return match ? Number(match[1]) : null;
}

// ---------------------------------------------------------------------------
// PIN token encryption
// ---------------------------------------------------------------------------

/** Python base64.encodebytes / Android Base64.DEFAULT: 76-char lines, each ending in '\n'. */
function base64EncodeBytes(buffer) {
  const encoded = buffer.toString('base64');
  let out = '';
  for (let i = 0; i < encoded.length; i += 76) out += `${encoded.slice(i, i + 76)}\n`;
  return out;
}

/**
 * Replicates AesCryptorManager.b(userId, androidId, guId, pinCode): AES-256-CBC with PKCS7
 * padding over `${userId}_${androidId}_${guId}_${pinCode}`, Base64.DEFAULT encoded.
 */
function encryptMigdalPinToken(userId, androidId, guId, pinCode) {
  const plaintext = Buffer.from(`${userId}_${androidId}_${guId}_${pinCode}`, 'utf8');
  const cipher = crypto.createCipheriv('aes-256-cbc', Buffer.from(AES_KEY, 'latin1'), Buffer.from(AES_IV, 'latin1'));
  return base64EncodeBytes(Buffer.concat([cipher.update(plaintext), cipher.final()]));
}

// ---------------------------------------------------------------------------
// Parsing (pure functions of the API responses)
// ---------------------------------------------------------------------------

function parsePensionType(sugKeren, title) {
  const sk = cleanText(sugKeren);
  const t = cleanText(title);
  if (sk === '1' || t.includes('אישית') || t.includes('מקיפה')) return PENSION_TYPES.MAKIFA;
  if (sk === '2' || t.includes('משלימה') || t.includes('כללית')) return PENSION_TYPES.MASHLIMA;
  if (sk === '3' || t.includes('ותיקה')) return PENSION_TYPES.VATIKA;
  return null;
}

function extractDocParamPolicyNumber(stage2) {
  const docParams = pyOr(stage2.DocumentsParams, stage2.documentsParams, {});
  if (!isPlainObject(docParams)) return null;
  for (const group of asList(pyOr(docParams.Params, docParams.params, []))) {
    if (!Array.isArray(group)) continue;
    for (const item of group) {
      if (isPlainObject(item) && item.Title === 'PolicyNumber' && isTruthy(item.Value)) {
        return String(item.Value).trim();
      }
    }
  }
  return null;
}

function tabSectionsOf(tab) {
  return asList(pyOr(tab.TabSections, tab.EntityTabSections, tab.entityTabSections, tab.mEntityTabSections, []));
}

function tabDataOf(section) {
  return asList(pyOr(section.TabData, section.tabData, section.mTabData, []));
}

function subTitleOf(td) {
  return cleanText(pyOr(td.SubTitle, td.subTitle, td.mSubTitle));
}

function parseInsuredProfile(custResp, idNumber) {
  const data = asObject(asObject(custResp).Data);
  let cust = pyOr(data.CustomerDetails, data.entityCustomerDetails, {});
  if (Array.isArray(cust) && cust.length) [cust] = cust;
  if (!isPlainObject(cust)) return null;
  const personal = asObject(pyOr(cust.PersonalDetails, cust.personalDetails, cust.mPersonalDetails, {}));
  const comm = asObject(pyOr(cust.CommunicationDetails, cust.communicationDetails, cust.mCommunicationDetails, {}));
  const genderCode = String(pyOr(personal.Gender, personal.mGender, ''));
  let gender = null;
  if (genderCode === '1') gender = 'M';
  else if (genderCode === '2') gender = 'F';
  const birthDate = pyOr(personal.BirthDate, personal.mBirthDate);
  return {
    idNumber: toNull(pyOr(personal.IdNumber, personal.mIdNumber, idNumber, null)),
    firstName: toNull(pyOr(personal.FirstName, personal.mFirstName)),
    lastName: toNull(pyOr(personal.LastName, personal.mLastName)),
    birthDate: parseIlDate(typeof birthDate === 'string' ? birthDate : null),
    gender,
    email: toNull(pyOr(comm.Email, comm.mEmail)),
    phone: toNull(pyOr(comm.MobileNumber, comm.mMobileNumber, comm.PhoneNumber)),
    city: toNull(pyOr(comm.City, comm.mCity)),
    street: toNull(pyOr(comm.Street, comm.mStreet)),
    houseNumber: toNull(pyOr(comm.HouseNumber, comm.mHouseNumber)),
  };
}

function parseInvestmentTracksTab(fund, tab) {
  const allocByName = new Map();
  const balByName = new Map();
  const yieldByName = new Map();
  let asOfDate = null;
  let mode = '';

  for (const section of tabSectionsOf(tab)) {
    if (!isPlainObject(section)) continue;
    for (const td of tabDataOf(section)) {
      if (!isPlainObject(td)) continue;
      const sub = subTitleOf(td);
      const v1 = cleanText(pyOr(td.Value1, td.value1, td.mValue1));
      const v2 = cleanText(pyOr(td.Value2, td.value2, td.mValue2));

      if (sub.includes('חלוקת תשלומים עתידיים')) {
        mode = 'allocation';
        continue;
      }
      if (sub.includes('צבירה קיימת במסלולי השקעה')) {
        mode = 'balance';
        continue;
      }
      if (sub.includes('תשואות למסלולי ההשקעה')) {
        mode = 'yield';
        continue;
      }
      if (sub.includes('נכון לתאריך')) {
        asOfDate = parseIlDate(sub) || asOfDate;
        continue;
      }
      if (
        !sub
        || sub === 'מסלול'
        || sub === 'סה"כ'
        || sub.startsWith('*')
        || sub.includes('לשינוי')
        || sub.includes('להתאמת')
      ) {
        continue;
      }

      if (mode === 'allocation') {
        const pct = extractNumber(v2 || v1, null);
        if (pct !== null) allocByName.set(sub, pct);
      } else if (mode === 'balance') {
        const b1 = extractNumber(v1, 0) || 0;
        const b2 = extractNumber(v2, 0) || 0;
        if (b1 || b2) balByName.set(sub, round2(b1 + b2));
      } else if (mode === 'yield') {
        const yld = extractNumber(v1, null);
        if (yld !== null) yieldByName.set(sub, yld);
      }
    }
  }

  const trackNames = [...new Set([...balByName.keys(), ...allocByName.keys(), ...yieldByName.keys()])];
  if (trackNames.length) {
    fund.tracks = trackNames.map((name) => ({
      name,
      code: null,
      allocationPct: allocByName.has(name) ? allocByName.get(name) : (trackNames.length === 1 ? 100 : null),
      balance: balByName.has(name) ? balByName.get(name) : null,
      currency: 'ILS',
      yieldYtdPct: yieldByName.has(name) ? yieldByName.get(name) : null,
      yieldAsOfDate: asOfDate,
      feeDepositPct: fund.fees.fromDepositPct,
      feeSavingsPct: fund.fees.fromSavingsPct,
      investmentExpensePct: null,
    }));
  }
}

function flushDepositRow(fund, cur, out, seenIds) {
  const salaryMonth = cur.salaryMonth;
  if (!salaryMonth) return;
  const employee = cur.employee || 0;
  const employer = cur.employer || 0;
  const compensation = cur.compensation || 0;
  const total = round2(employee + employer + compensation);
  if (total <= 0) return;
  const date = `${salaryMonth}-01`;
  const identifier = `${fund.policyId}_${date}_${pyFloatString(total)}`;
  if (seenIds.has(identifier)) return;
  seenIds.add(identifier);
  out.push({
    identifier,
    date,
    totalAmount: total,
    currency: 'ILS',
    salaryMonth,
    employerName: fund.employerName,
    paymentMethod: null,
    employeeAmount: employee,
    employerAmount: employer,
    compensationAmount: compensation,
    disabilityAmount: null,
    insuredSalary: toNull(cur.salary),
    description: fund.employerName ? `הפקדה - ${fund.employerName}` : 'הפקדה',
  });
}

function parseDepositsTab(fund, tab) {
  const deposits = [];
  const seenIds = new Set();

  for (const section of tabSectionsOf(tab)) {
    if (!isPlainObject(section)) continue;
    for (const cd of asList(pyOr(section.CompositeData, section.compositeData, section.mCompositeData, []))) {
      if (!isPlainObject(cd)) continue;
      let cur = {};
      for (const td of tabDataOf(cd)) {
        if (!isPlainObject(td)) continue;
        const sub = subTitleOf(td);
        const v1 = cleanText(pyOr(td.Value1, td.value1, td.mValue1));
        if (sub.includes('עבור חודש משכורת')) {
          if (cur.salaryMonth) {
            flushDepositRow(fund, cur, deposits, seenIds);
            cur = {};
          }
          cur.salaryMonth = parseSalaryMonth(v1);
        } else if (sub === 'משכורת') {
          cur.salary = extractNumber(v1, null);
        } else if (sub === 'תגמולי עובד') {
          cur.employee = extractNumber(v1, 0) || 0;
        } else if (sub === 'תגמולי מעסיק') {
          cur.employer = extractNumber(v1, 0) || 0;
        } else if (sub === 'פיצויים') {
          cur.compensation = extractNumber(v1, 0) || 0;
        }
      }
      if (cur.salaryMonth) flushDepositRow(fund, cur, deposits, seenIds);
    }
  }

  if (deposits.length) fund.deposits = deposits;
}

function tabValue(td, keys) {
  for (const key of keys.slice(0, -1)) {
    if (hasKey(td, key)) return td[key];
  }
  return td[keys[keys.length - 1]];
}

function applyTabToFund(fund, tab, fallbackYear) {
  const tabTitle = cleanText(pyOr(tab.TabTitle, tab.tabTitle, tab.mTabTitle));
  const tabType = String(pyOr(tab.TabType, tab.tabType, tab.mTabType, ''));
  const sections = tabSectionsOf(tab);

  if (tabType === '5' || tabTitle.includes('מסלולי השקעה')) {
    if (sections.length) parseInvestmentTracksTab(fund, tab);
    return;
  }
  if (tabType === '1' || tabTitle.includes('פירוט הפקדות')) {
    if (sections.length) parseDepositsTab(fund, tab);
    return;
  }

  /** @type {[string, string|null, string|null][]} */
  const rows = [];
  for (const section of sections) {
    if (!isPlainObject(section)) continue;
    for (const td of tabDataOf(section)) {
      if (!isPlainObject(td)) continue;
      const v1 = tabValue(td, ['Value1', 'value1', 'mValue1']);
      const v2 = tabValue(td, ['Value2', 'value2', 'mValue2']);
      rows.push([
        subTitleOf(td),
        v1 === null || v1 === undefined ? null : cleanText(v1),
        v2 === null || v2 === undefined ? null : cleanText(v2),
      ]);
    }
  }

  if (tabType === '2' || tabTitle === 'T2') {
    for (const [sub, v1] of rows) {
      if (sub.includes('יתרת הכספים') && v1) {
        const balance = extractNumber(v1, null);
        if (balance !== null) fund.balance = balance;
      } else if (sub.includes('קצבה צפויה') && v1) {
        const amount = extractNumber(v1, null);
        if (amount !== null) fund.expectedPayments.push({ title: sub, subtitle: null, amount, currency: 'ILS' });
      }
    }
  } else if (tabTitle.includes('תשלומים צפויים')) {
    for (const [sub, v1] of rows) {
      const amount = extractNumber(v1, null);
      if (amount === null) continue;
      if (sub.includes('בפרישה')) {
        fund.extra.monthlyPensionForecast = amount;
      } else if (['אלמן', 'יתום', 'הורה', 'נכות', 'שחרור'].some((k) => sub.includes(k))) {
        fund.insuranceCovers.push({ title: sub, description: null, insuredAmount: amount, monthlyCost: null });
      } else if (sub.includes('תגמולי עובד')) {
        fund.extra.redemptionEmployee = amount;
      } else if (sub.includes('תגמולי מעסיק')) {
        fund.extra.redemptionEmployer = amount;
      } else if (sub.includes('פיצויים') && sub.includes('סה"כ')) {
        fund.extra.redemptionCompensation = amount;
      }
    }
  } else if (tabTitle.includes('תנועות בקרן')) {
    let opening = null;
    let deposits = null;
    let gains = null;
    let fees = null;
    let insuranceCosts = null;
    let closing = null;
    let asOf = fund.dataAsOfDate;
    const items = [];
    for (const [sub, v1] of rows) {
      const amount = extractNumber(v1, null);
      if (amount !== null) items.push({ title: sub, subtitle: null, amount });
      if (sub.includes('בתחילת השנה')) {
        opening = amount;
      } else if (sub.includes('שהופקדו')) {
        deposits = amount;
      } else if (sub.includes('רווחים')) {
        gains = amount;
      } else if (sub.includes('דמי ניהול')) {
        fees = amount;
      } else if (sub.includes('עלות ביטוח') && amount !== null) {
        insuranceCosts = round2((insuranceCosts || 0) + amount);
      } else if (sub.includes('יתרת הכספים בקרן בתאריך')) {
        closing = amount;
        const parsedDate = parseIlDate(sub);
        if (parsedDate) {
          asOf = parsedDate;
          fund.dataAsOfDate = parsedDate;
          if (!fund.balanceDate) fund.balanceDate = parsedDate;
        }
      }
    }
    if (items.length) {
      fund.yearlyMovements.push({
        year: (asOf || fallbackYear).slice(0, 4),
        asOfDate: asOf,
        openingBalance: opening,
        deposits,
        gains,
        managementFees: fees,
        insuranceCosts,
        closingBalance: closing,
        items,
      });
    }
  } else if (tabTitle.includes('דמי ניהול')) {
    let depositPct = fund.fees.fromDepositPct;
    let savingsPct = fund.fees.fromSavingsPct;
    for (const [sub, v1] of rows) {
      if (sub.includes('דמי ניהול מהפקדה') && v1) depositPct = extractNumber(v1, depositPct);
      else if (sub.includes('דמי ניהול מחיסכון') && v1) savingsPct = extractNumber(v1, savingsPct);
    }
    fund.fees = { ...emptyFees(), fromDepositPct: depositPct, fromSavingsPct: savingsPct };
  } else if (tabTitle.includes('פרטי הקרן') || tabTitle.includes('פרטי הפוליסה')) {
    for (const [sub, v1] of rows) {
      if (!v1) continue;
      if (sub.includes('מועד הצטרפות')) {
        fund.startDate = parseIlDate(v1);
      } else if (sub.includes('מועד תחילת חישוב ותק')) {
        fund.establishmentDate = parseIlDate(v1);
      } else if (sub.includes('שם המעסיק')) {
        fund.employerName = v1;
      } else if (sub.includes('מעמד עמית')) {
        if (v1.includes('שכיר')) fund.employmentStatus = EMPLOYMENT_STATUSES.EMPLOYEE;
        else if (v1.includes('עצמאי')) fund.employmentStatus = EMPLOYMENT_STATUSES.SELF_EMPLOYED;
      } else if (sub.includes('סוג עמית')) {
        fund.status = v1.includes('פעיל') ? POLICY_STATUSES.ACTIVE : POLICY_STATUSES.INACTIVE;
      } else if (sub.includes('משכורת קובעת')) {
        fund.extra.qualifyingSalary = extractNumber(v1, null);
      } else if (sub.includes('מספר מעסיק')) {
        fund.extra.employerNumber = v1;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

function createProvider({
  fetch: fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => Date.now(),
  randomUUID = () => crypto.randomUUID(),
  randomInt = (max) => crypto.randomInt(max),
  randomHex = (bytes) => crypto.randomBytes(bytes).toString('hex'),
} = {}) {
  const nowMs = () => {
    const value = now();
    return value instanceof Date ? value.getTime() : Number(value);
  };

  function newInstallationId() {
    // Python: f"{int(time.time() * 1000)}-{secrets.randbelow(10**18):018d}"
    const part = () => String(randomInt(1_000_000_000)).padStart(9, '0');
    return `${Math.floor(nowMs())}-${part()}${part()}`;
  }

  function newSession(idNumber, overrides = {}) {
    return {
      idNumber,
      authorization: '',
      userSessionGuid: '',
      installationId: newInstallationId(),
      customerAge: DEFAULT_CUSTOMER_AGE,
      ...overrides,
    };
  }

  function buildHeaders(session, extra) {
    return {
      AppVersionName: APP_VERSION_NAME,
      AppVersionCode: APP_VERSION_CODE,
      DeviceType: DEVICE_TYPE,
      ScreenResolution: SCREEN_RESOLUTION,
      Authorization: session.authorization,
      usersessionguid: session.userSessionGuid,
      RequestUID: randomUUID(),
      'Content-Type': 'application/json; charset=utf-8',
      'User-Agent': USER_AGENT,
      ...extra,
    };
  }

  function captureSessionHeaders(session, headers) {
    if (!headers) return;
    const read = (name) => (typeof headers.get === 'function' ? headers.get(name) : headers[name]);
    const authorization = read('Authorization') || read('authorization');
    if (authorization) session.authorization = authorization;
    const guid = read('usersessionguid') || read('UserSessionGuid');
    if (guid) session.userSessionGuid = guid;
  }

  async function post(session, path, body, extraHeaders) {
    const response = await postJson(fetchImpl, `${MIGDAL_API_BASE_URL}/${path}`, {
      body,
      headers: buildHeaders(session, extraHeaders),
      timeoutMs,
      label: `Migdal ${path}`,
    });
    captureSessionHeaders(session, response.headers);
    return asObject(response.body);
  }

  /** Bootstraps the server-side session GUID; failures are tolerated like upstream. */
  async function bootstrapSession(session) {
    if (session.userSessionGuid) return;
    try {
      await post(
        session,
        'ApplicationSettings/AppSettings',
        { ApplicationVersion: APP_VERSION_NAME, DeviceType: Number(DEVICE_TYPE), HasScreenReader: false },
        { ClientLocation: '0' },
      );
    } catch {
      // Optional: Migdal still answers the login calls without it.
    }
  }

  /** Port of _resolve_pin_token: JSON form (token or its parts) restores installationId. */
  function resolvePinToken(session, rawToken) {
    const text = rawToken.trim();
    if (text.startsWith('{')) {
      try {
        const parsed = JSON.parse(text);
        if (isPlainObject(parsed)) {
          if (isTruthy(parsed.installationId)) session.installationId = String(parsed.installationId);
          if (isTruthy(parsed.token)) return String(parsed.token);
          if (isTruthy(parsed.guId) && isTruthy(parsed.pinCode) && isTruthy(parsed.androidId)) {
            const userId = pyOr(parsed.userId, session.idNumber);
            return encryptMigdalPinToken(String(userId), String(parsed.androidId), String(parsed.guId), String(parsed.pinCode));
          }
        }
      } catch {
        // Not JSON after all: send it as-is.
      }
    }
    return rawToken;
  }

  async function registerLongTermPinToken(session, serverToken) {
    const pinCode = String(randomInt(9000) + 1000);
    const guId = randomUUID();
    const androidId = randomHex(8);
    const encryptedToken = encryptMigdalPinToken(session.idNumber, androidId, guId, pinCode);
    let response;
    try {
      response = await post(
        session,
        'Login/PNRegistrationV2',
        {
          IdNumber: session.idNumber,
          Token: encryptedToken,
          DeviceType: DEVICE_TYPE,
          DeviceVersion: APP_VERSION_NAME,
          SilverpopData: { ...EMPTY_SILVERPOP_DATA },
          ServerToken: serverToken,
          IsDeepLink: false,
        },
        { ClientLocation: '0' },
      );
    } catch (error) {
      // Upstream only warns here; without the PIN token no later sync can log in.
      throw new PensionProviderError(
        PENSION_ERROR_CODES.UNEXPECTED_RESPONSE,
        `Migdal long-term token registration failed: ${error?.message || error}`,
        { cause: error },
      );
    }
    if (typeof response.Status === 'number' && response.Status !== 0) {
      throw new PensionProviderError(
        PENSION_ERROR_CODES.UNEXPECTED_RESPONSE,
        `Migdal long-term token registration returned Status ${response.Status}`,
      );
    }
    const data = asObject(response.Data);
    const settings = pyOr(data.EntityLoginSettings, data.AppLoginSettings, {});
    if (isPlainObject(settings) && isTruthy(settings.age)) {
      try {
        session.customerAge = pyInt(settings.age);
      } catch {
        // keep the default age
      }
    }
    return pythonJsonDumps({
      userId: session.idNumber,
      androidId,
      guId,
      pinCode,
      installationId: session.installationId,
      token: encryptedToken,
    });
  }

  async function startVerification({ idNumber } = {}) {
    const session = newSession(normalizeIsraeliId(idNumber));
    await bootstrapSession(session);

    let response;
    try {
      response = await post(
        session,
        'Login/ByOtpToMobileV2',
        { idNumber: session.idNumber },
        {
          CustomerAuditID: session.idNumber,
          BusinessOperationName: 'CustomerAppLogin',
          BusinessOperationStep: 'ByOtpToMobile',
        },
      );
    } catch (error) {
      if (error?.code === PENSION_ERROR_CODES.NETWORK_ERROR && httpStatusOf(error) === null) throw error;
      throw new PensionProviderError(
        PENSION_ERROR_CODES.INVALID_CREDENTIALS,
        `Migdal OTP request failed: ${error?.message || error}`,
        { cause: error },
      );
    }

    const data = asObject(response.Data);
    const otpKey = pyOr(data.OtpKey, data.otpKey);
    if (!isTruthy(otpKey)) {
      const messages = pyOr(response.Messages, [pyOr(response.DevMessage, 'OTP request failed')]);
      const message = Array.isArray(messages) ? messages[0] : messages;
      throw new PensionProviderError(PENSION_ERROR_CODES.INVALID_CREDENTIALS, `Migdal OTP request rejected: ${message}`);
    }
    let otpTarget;
    try {
      otpTarget = pyInt(pyOr(data.OtpTarget, data.otpTarget, 0));
    } catch (error) {
      throw new PensionProviderError(PENSION_ERROR_CODES.UNEXPECTED_RESPONSE, 'Migdal OTP target is not a number', {
        cause: error,
      });
    }

    return {
      state: {
        authorization: session.authorization,
        userSessionGuid: session.userSessionGuid,
        installationId: session.installationId,
        otpKey: String(otpKey),
        otpTarget,
      },
    };
  }

  async function confirmVerification({ idNumber, state, code } = {}) {
    const normalizedId = normalizeIsraeliId(idNumber);
    if (!isPlainObject(state) || !state.otpKey || !state.installationId) {
      throw new PensionProviderError(PENSION_ERROR_CODES.UNEXPECTED_RESPONSE, 'Migdal verification state is missing');
    }
    const session = newSession(normalizedId, {
      authorization: String(state.authorization || ''),
      userSessionGuid: String(state.userSessionGuid || ''),
      installationId: String(state.installationId),
    });

    let response;
    try {
      response = await post(
        session,
        'Login/ActivationByOtpConfirmV2',
        {
          IdNumber: session.idNumber,
          OtpValue: String(code ?? '').trim(),
          OtpKey: state.otpKey,
          OtpTarget: Number(state.otpTarget) || 0,
          PolicyAndStatementAgreements: false,
          DigitalMarketingAgreements: false,
          InstallationId: session.installationId,
          OsVersion: OS_VERSION,
        },
        { BusinessOperationName: 'CustomerAppLogin', BusinessOperationStep: 'ActivationByOtpConfirm' },
      );
    } catch (error) {
      if (error?.code === PENSION_ERROR_CODES.NETWORK_ERROR && httpStatusOf(error) === null) throw error;
      throw new PensionProviderError(
        PENSION_ERROR_CODES.INVALID_OTP,
        `Migdal OTP verification failed: ${error?.message || error}`,
        { cause: error },
      );
    }

    const data = asObject(response.Data);
    const serverToken = pyOr(data.ServerToken, data.serverToken);
    if (!isTruthy(serverToken)) {
      const status = response.Status;
      if (status !== 0 && status !== null && status !== undefined) {
        throw new PensionProviderError(PENSION_ERROR_CODES.INVALID_OTP, `Migdal rejected the OTP (Status ${status})`);
      }
      throw new PensionProviderError(
        PENSION_ERROR_CODES.UNEXPECTED_RESPONSE,
        'Migdal OTP confirmation returned no server token',
      );
    }

    const longTermToken = await registerLongTermPinToken(session, String(serverToken));
    return { longTermToken };
  }

  async function loginWithToken(session, longTermToken) {
    const token = resolvePinToken(session, longTermToken);
    let response;
    try {
      response = await post(
        session,
        'Login/PNLoginV2',
        {
          idNumber: session.idNumber,
          IdNumber: session.idNumber,
          Token: token,
          DeviceType: DEVICE_TYPE,
          DeviceVersion: APP_VERSION_NAME,
          SilverpopData: { ...EMPTY_SILVERPOP_DATA },
          Splash: { allSplashes: [], splashToDisplay: null },
          IsDeepLink: false,
          InstallationId: session.installationId,
          OsVersion: OS_VERSION,
        },
        { CustomerAuditID: session.idNumber, ClientLocation: '0' },
      );
    } catch (error) {
      const status = httpStatusOf(error);
      if (status === 401 || status === 403) {
        throw new PensionProviderError(PENSION_ERROR_CODES.TOKEN_EXPIRED, `Migdal PNLoginV2 returned HTTP ${status}`, {
          cause: error,
        });
      }
      throw error;
    }

    const data = asObject(response.Data);
    if (!(response.Status === 0 && data.ResultCode === 0 && session.authorization)) {
      throw new PensionProviderError(
        PENSION_ERROR_CODES.TOKEN_EXPIRED,
        `Migdal rejected the long-term token (Status ${response.Status}, ResultCode ${data.ResultCode})`,
      );
    }
    const appSettings = data.AppLoginSettings;
    if (isPlainObject(appSettings) && isTruthy(appSettings.age)) {
      try {
        session.customerAge = pyInt(appSettings.age);
      } catch {
        // keep the default age
      }
    }
  }

  async function buildFundFromPolicyTabs(session, { worldCode, productType, pol, stage2Map, ciBySug, agentName, defaultAsOf, fallbackYear }) {
    const pnumInt = pyIntOfFloat(pyOr(pol.PolicyNumber, pol.mPolicyNumber, 0));
    const sugKeren = String(pyOr(pol.SugKeren, pol.mSugKeren, '0'));
    const sugInt = isDigits(sugKeren) ? Number.parseInt(sugKeren, 10) : 0;
    const apiPnum = pnumInt > 0 ? pnumInt : sugInt;
    const rawPnum = apiPnum > 0 ? String(apiPnum) : '';
    const policyTypeCode = toNull(pyOr(pol.PolicyType, pol.mPolicyType));
    const subtitle = cleanText(pyOr(pol.PolicyHeaderSubtitle, pol.mPolicyHeaderSubtitle));
    const title = cleanText(pyOr(pol.PolicyHeaderTitle, pol.mPolicyHeaderTitle));

    const stage2 = asObject(pyOr(stage2Map.get(`${worldCode}|${rawPnum}`), stage2Map.get(`${worldCode}|${sugKeren}`), {}));
    const ciInfo = asObject(pyOr(ciBySug.get(sugKeren), ciBySug.get(rawPnum), {}));
    const ciKey = asObject(pyOr(ciInfo.policyKey, {}));
    const docPnum = extractDocParamPolicyNumber(stage2);
    const canonicalPnum = String(
      pyOr(
        ciKey.PolicyNumber,
        ciKey.policyNumber,
        docPnum,
        rawPnum.length > 2 ? rawPnum : `migdal-${worldCode}-${sugKeren}`,
      ),
    );
    const ciTitle = cleanText(asObject(pyOr(ciInfo.policyNumber, {})).Title);
    const name = pyOr(ciTitle, subtitle, title, 'פנסיה');

    const balance = extractNumber(pyOr(stage2.MoneyVal, stage2.mMoneyVal), null);
    const pensionType = productType === PRODUCT_TYPES.PENSION ? parsePensionType(sugKeren, name) : null;

    const fund = createFundPolicy({
      policyId: canonicalPnum,
      rawPolicyId: rawPnum || canonicalPnum,
      internalAccountId: sugKeren !== '0' ? sugKeren : null,
      productType,
      pensionType,
      name,
      manufacturer: MANUFACTURER_NAME,
      balance: balance || 0,
      agentName: toNull(agentName),
      dataAsOfDate: toNull(defaultAsOf),
      expectedPayments: [],
      extra: {},
    });

    for (const tab of asList(pyOr(pol.Tabs, pol.EntityTabs, pol.entityTabs, pol.mEntityTabs, []))) {
      if (!isPlainObject(tab)) continue;
      applyTabToFund(fund, tab, fallbackYear);
    }

    // InvestmentPathUpdated (tab 5) and GetDeposits (tab 1) when the tabs didn't carry them.
    if (isDigits(rawPnum)) {
      const policyNumber = Number.parseInt(rawPnum, 10);
      if (!fund.tracks.length) {
        try {
          const invResp = await post(session, 'Tabs/InvestmentPathUpdated', {
            policyNumber,
            PolicyNumber: policyNumber,
            PolicyType: policyTypeCode,
            WorldType: Number.parseInt(worldCode, 10),
          });
          const invTab = hasKey(invResp, 'Data') ? invResp.Data : invResp;
          if (isPlainObject(invTab)) parseInvestmentTracksTab(fund, invTab);
        } catch {
          // Optional per-policy detail.
        }
      }

      if (!fund.deposits.length) {
        try {
          const employmentCode = pyInt(pyOr(stage2.EmploymentStatus, stage2.mEmploymentStatus, 0));
          const expectedPremium = toNull(pyOr(stage2.ExpectedPremium, stage2.mExpectedPremium));
          const depResp = await post(session, 'Deposits/GetDeposits', {
            policyNumber,
            PolicyNumber: policyNumber,
            PolicyType: policyTypeCode,
            ProductType: Number.parseInt(worldCode, 10),
            FundType: isDigits(sugKeren) ? Number.parseInt(sugKeren, 10) : null,
            EmploymentStatus: employmentCode,
            ExpectedPremium: expectedPremium,
          });
          const depTab = hasKey(depResp, 'Data') ? depResp.Data : depResp;
          if (isPlainObject(depTab)) parseDepositsTab(fund, depTab);
        } catch {
          // Optional per-policy detail.
        }
      }
    }

    // Fallback track from ChangeInvestment when InvestmentPathUpdated wasn't available.
    if (!fund.tracks.length && isTruthy(ciInfo)) {
      const accPath = asObject(pyOr(ciInfo.accumulationInvestmentPathList, ciInfo.AccumulationInvestmentPathList, {}));
      const trackName = cleanText(pyOr(accPath.rewardsFundName, accPath.RewardsFundName));
      if (trackName) {
        fund.tracks.push({
          name: trackName,
          code: null,
          allocationPct: 100,
          balance: fund.balance,
          currency: 'ILS',
          yieldYtdPct: null,
          yieldAsOfDate: null,
          feeDepositPct: fund.fees.fromDepositPct,
          feeSavingsPct: fund.fees.fromSavingsPct,
          investmentExpensePct: null,
        });
      }
    }

    for (const track of fund.tracks) {
      if (track.feeDepositPct === null) track.feeDepositPct = fund.fees.fromDepositPct;
      if (track.feeSavingsPct === null) track.feeSavingsPct = fund.fees.fromSavingsPct;
    }
    for (const deposit of fund.deposits) {
      if (!deposit.employerName && fund.employerName) {
        deposit.employerName = fund.employerName;
        deposit.description = `הפקדה - ${fund.employerName}`;
      }
    }
    return fund;
  }

  async function parseAllPolicies(session, worldsResp, tabsResp, changeInvResp) {
    const worldsData = asObject(worldsResp.Data);
    const tabsData = asObject(tabsResp.Data);
    const fallbackYear = String(new Date(nowMs()).getUTCFullYear());

    // Canonical policy numbers & track assignments from ChangeInvestment/GetWorldsAndPolicies.
    const ciBySug = new Map();
    for (const worldBlock of asList(pyOr(asObject(changeInvResp.Data).content, []))) {
      if (!isPlainObject(worldBlock)) continue;
      for (const p of asList(pyOr(asObject(worldBlock.policies).content, []))) {
        if (!isPlainObject(p)) continue;
        const pk = asObject(pyOr(p.policyKey, {}));
        const pType = String(pyOr(pk.PolicyType, p.policyType, ''));
        if (pType) ciBySug.set(pType, p);
      }
    }

    // Agents by world code.
    const agentsByWorld = new Map();
    const agentsBlock = asObject(pyOr(tabsData.UserAgentsData, tabsData.entityUserAgentsData, {}));
    for (const agent of asList(pyOr(agentsBlock.Agents, agentsBlock.mAgents, []))) {
      if (!isPlainObject(agent)) continue;
      const agency = cleanText(pyOr(agent.AgencyName, agent.mAgencyName));
      const agentName = cleanText(pyOr(agent.Name, agent.mName));
      const fullAgent = agency && agentName ? `${agency} - ${agentName}` : (agency || agentName);
      for (const worldCode of asList(pyOr(agent.Worlds, agent.mWorlds, []))) {
        agentsByWorld.set(String(worldCode), fullAgent);
      }
    }

    // Stage-2 summaries from InsuranceWorlds/All, keyed by world + policy number / fund type.
    const stage2Map = new Map();
    const asOfByWorld = new Map();
    const worldSections = [
      ['2', pyOr(worldsData.Pensia, worldsData.pensia)],
      ['4', pyOr(worldsData.Hishtalmut, worldsData.hishtalmut)],
      ['3', pyOr(worldsData.Gemel, worldsData.gemel)],
      ['6', pyOr(worldsData.GemelInvestment, worldsData.gemelInvestment)],
      ['1', pyOr(worldsData.Managers, worldsData.managers)],
      ['1', pyOr(worldsData.LifeAndSavings, worldsData.lifeAndSavingsData)],
      ['5', pyOr(worldsData.Keshet, worldsData.keshet)],
      ['7', pyOr(worldsData.SavingsPerChild, worldsData.savingsPerChild)],
    ];
    for (const [worldCode, section] of worldSections) {
      if (!isPlainObject(section)) continue;
      for (const footer of asList(pyOr(section.Footer, section.Footers, section.footers, section.mFooters, []))) {
        if (!isPlainObject(footer)) continue;
        const text = pyOr(footer.Text, footer.text, footer.mText);
        const date = parseIlDate(typeof text === 'string' ? text : null);
        if (date) asOfByWorld.set(worldCode, date);
      }
      for (const ep of asList(pyOr(section.Policies, section.EntityPolicy, section.entityPolicy, section.mEntityPolicy, []))) {
        if (!isPlainObject(ep)) continue;
        const sug = String(pyOr(ep.SugKeren, ep.sugKeren, ep.mSugKeren, '0'));
        const pnum = String(pyOr(ep.PolicyNumber, ep.policyNumber, ep.mPolicyNumber, sug));
        stage2Map.set(`${worldCode}|${pnum}`, ep);
        stage2Map.set(`${worldCode}|${sug}`, ep);
      }
    }

    const funds = [];
    let totalBalance = 0;
    for (const worldEntry of asList(pyOr(tabsData.WorldPoliciesList, tabsData.entityWorldPoliciesList, []))) {
      if (!isPlainObject(worldEntry)) continue;
      const worldCode = String(pyOr(worldEntry.World, worldEntry.mWorld, ''));
      // Pure risk (2000) is skipped, as upstream does.
      if (worldCode === '2000') continue;
      const productType = Object.hasOwn(WORLD_TO_PRODUCT_TYPE, worldCode)
        ? WORLD_TO_PRODUCT_TYPE[worldCode]
        : PRODUCT_TYPES.UNKNOWN;
      if (productType === PRODUCT_TYPES.UNKNOWN) continue;

      for (const pol of asList(pyOr(worldEntry.Policies, worldEntry.mPolicies, []))) {
        if (!isPlainObject(pol)) continue;
        const fund = await buildFundFromPolicyTabs(session, {
          worldCode,
          productType,
          pol,
          stage2Map,
          ciBySug,
          agentName: agentsByWorld.get(worldCode),
          defaultAsOf: asOfByWorld.get(worldCode),
          fallbackYear,
        });
        totalBalance += fund.balance;
        funds.push(fund);
      }
    }

    return {
      funds,
      portfolioSummary: { totalBalance: round2(totalBalance), liquidBalance: null, currency: 'ILS', balanceHistory: [] },
    };
  }

  async function fetchData(session) {
    let insured = null;
    try {
      const custResp = await post(
        session,
        'Account/GetAccountSettings',
        { Company: 7 },
        { BusinessOperationName: 'UpdateDetails-GetUserData', BusinessOperationStep: 'Step1' },
      );
      insured = parseInsuredProfile(custResp, session.idNumber);
    } catch {
      // Optional: personal details only.
    }

    const worldsResp = await post(session, 'InsuranceWorlds/All', undefined);
    const tabsResp = await post(session, 'Tabs/All', {
      customerAge: session.customerAge,
      CustomerAge: session.customerAge,
    });
    let changeInvResp = {};
    try {
      changeInvResp = await post(session, 'ChangeInvestment/GetWorldsAndPolicies', undefined, {
        BusinessOperationName: 'ChangeInvestmentPath',
        BusinessOperationStep: 'Step1',
      });
    } catch {
      // Optional: canonical policy numbers and fallback tracks.
    }

    const { funds, portfolioSummary } = await parseAllPolicies(session, worldsResp, tabsResp, changeInvResp);
    return { insured, funds, portfolioSummary };
  }

  async function fetchPortfolio({ idNumber, longTermToken } = {}) {
    const session = newSession(normalizeIsraeliId(idNumber));
    if (typeof longTermToken !== 'string' || !longTermToken.trim()) {
      throw new PensionProviderError(PENSION_ERROR_CODES.TOKEN_EXPIRED, 'No Migdal long-term token stored');
    }
    await bootstrapSession(session);
    await loginWithToken(session, longTermToken);
    const { insured, funds, portfolioSummary } = await fetchData(session);
    return { longTermToken, portfolioSummary, funds, insured };
  }

  return { name: 'migdal', startVerification, confirmVerification, fetchPortfolio };
}

module.exports = {
  MIGDAL_API_BASE_URL,
  createProvider,
  encryptMigdalPinToken,
};
