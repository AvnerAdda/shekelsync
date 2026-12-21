/**
 * Parsing and normalization shared by pension providers.
 * Ported from israeli-pension-scrapers utils.py (Apache-2.0, commit 037bbc6).
 */

const { PENSION_ERROR_CODES, PensionProviderError } = require('./errors.js');

const DEFAULT_TIMEOUT_MS = 30_000;

/** '001-234-567890 (01234567)' -> { policyId: '001-234-567890', internalAccountId: '01234567' } */
function splitPolicyId(rawPolicyId) {
  const text = String(rawPolicyId || '').trim();
  const match = /\s*\(([^()]+)\)\s*$/.exec(text);
  if (!match) return { policyId: text, internalAccountId: null };
  const base = text.slice(0, match.index).trim();
  const internal = match[1].trim();
  return { policyId: base || text, internalAccountId: internal || null };
}

function policyIdKey(rawPolicyId) {
  return splitPolicyId(rawPolicyId).policyId.replace(/ /g, '');
}

/** Zero-pads an Israeli ID number to 9 digits. */
function normalizeIsraeliId(idNumber) {
  const digits = String(idNumber ?? '').replace(/\D+/g, '');
  if (!digits) {
    throw new PensionProviderError(PENSION_ERROR_CODES.INVALID_CREDENTIALS, 'ID number must contain digits');
  }
  return digits.padStart(9, '0');
}

/** Normalizes an Israeli mobile number to local 10-digit 05XXXXXXXX form. */
function normalizeIsraeliPhone(phone) {
  let digits = String(phone ?? '').replace(/\D+/g, '');
  if (digits.startsWith('972') && digits.length === 12) {
    digits = `0${digits.slice(3)}`;
  } else if (digits.length === 9 && digits.startsWith('5')) {
    digits = `0${digits}`;
  }
  return digits;
}

/** A number from a plain value, a '12.5%' / '₪1,234' string, or a { value } / { percentageData: { value } } object. */
function extractNumber(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  let raw = value;
  if (typeof value === 'object') {
    raw = value.percentageData && typeof value.percentageData === 'object'
      ? value.percentageData.value
      : value.value;
  }
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : fallback;
  if (typeof raw === 'string') {
    const cleaned = raw
      .replace(/%/g, '')
      .replace(/₪/g, '')
      .replace(/ש"ח|ש''ח|שח/g, '')
      .replace(/,/g, '')
      .trim();
    if (!cleaned) return fallback;
    const direct = Number(cleaned);
    if (Number.isFinite(direct)) return direct;
    const match = /[-+]?\d+(?:\.\d+)?/.exec(cleaned);
    return match ? Number(match[0]) : fallback;
  }
  return fallback;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function validYmd(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/**
 * Israeli provider dates -> 'YYYY-MM-DD': ISO dates/timestamps, DD.MM.YYYY, DD.MM.YY,
 * DD/MM/YYYY, MM.YYYY (first of month), or a date embedded in Hebrew text.
 */
function parseIlDate(value) {
  if (!value || typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.startsWith('0001-')) return null;

  let match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (match) return `${match[1]}-${match[2]}-${match[3]}`;

  match = /^(\d{1,2})[./](\d{1,2})[./](\d{4}|\d{2})$/.exec(text);
  if (match) {
    let year = Number(match[3]);
    // Python's %y: 00-68 -> 2000s, 69-99 -> 1900s.
    if (match[3].length === 2) year += year <= 68 ? 2000 : 1900;
    const result = validYmd(year, Number(match[2]), Number(match[1]));
    if (result) return result;
  }

  match = /^(\d{2})[./](\d{4})$/.exec(text);
  if (match) return `${match[2]}-${match[1]}-01`;

  // Unlike the Python original, an impossible embedded date is rejected, not returned.
  match = /(\d{2})[./](\d{2})[./](\d{4})/.exec(text);
  if (match) return validYmd(Number(match[3]), Number(match[2]), Number(match[1]));

  return null;
}

/** '08/2026' or '2026-08' -> '2026-08' */
function parseSalaryMonth(value) {
  if (!value || typeof value !== 'string') return null;
  const text = value.trim();
  let match = /^(\d{2})[./-](\d{4})$/.exec(text);
  if (match) return `${match[2]}-${match[1]}`;
  match = /^(\d{4})-(\d{2})/.exec(text);
  if (match) return `${match[1]}-${match[2]}`;
  return null;
}

/**
 * POST JSON and return { status, headers, body }. Network failures and timeouts
 * become PensionProviderError('network_error'); HTTP >= 400 too, with a short
 * excerpt for logs. Never logs request bodies (they carry ID numbers and codes).
 */
async function postJson(fetchImpl, url, { body, headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS, label = url } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body)),
      signal: controller.signal,
    });
  } catch (error) {
    throw new PensionProviderError(
      PENSION_ERROR_CODES.NETWORK_ERROR,
      `${label} request failed: ${error?.name === 'AbortError' ? 'timeout' : error?.message || error}`,
      { cause: error },
    );
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();
  if (response.status >= 400) {
    const error = new PensionProviderError(
      PENSION_ERROR_CODES.NETWORK_ERROR,
      `${label} returned HTTP ${response.status}: ${text.slice(0, 300)}`,
    );
    error.status = response.status;
    error.headers = response.headers;
    throw error;
  }
  let parsed = {};
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new PensionProviderError(
        PENSION_ERROR_CODES.UNEXPECTED_RESPONSE,
        `${label} returned non-JSON: ${text.slice(0, 120)}`,
        { cause: error },
      );
    }
  }
  return { status: response.status, headers: response.headers, body: parsed };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  splitPolicyId,
  policyIdKey,
  normalizeIsraeliId,
  normalizeIsraeliPhone,
  extractNumber,
  parseIlDate,
  parseSalaryMonth,
  postJson,
};
