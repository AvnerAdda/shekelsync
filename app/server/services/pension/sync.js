/**
 * Pension sync: fetch every fund from the provider and record each balance as a
 * dated statement on its investment account, the same row a manual "update
 * value" writes (investment_holdings, one per account per day). That row counts
 * as a real statement everywhere, including payroll accrual estimates, which
 * restart after it.
 *
 * Linking: a fund keeps its account through pension_policy_links. The first
 * time a fund is seen it adopts the user's existing manual account when exactly
 * one matches (same type and provider institution, or the same policy number),
 * so its history continues; otherwise a new account is created.
 */

const baseDatabase = require('../database.js');
const accountsService = require('../investments/accounts.js');
const holdingsService = require('../investments/holdings.js');
const institutions = require('../institutions.js');
const { clearAllTtlCaches } = require('../../../lib/server/ttl-cache.js');
const connections = require('./connections.js');
const providers = require('./providers/index.js');
const { PRODUCT_TYPES } = require('./models.js');
const { PensionProviderError, PENSION_ERROR_CODES } = require('./errors.js');

// In this codebase `provident` = קרן השתלמות and `study_fund` = קופת גמל.
const ACCOUNT_TYPE_BY_PRODUCT = Object.freeze({
  [PRODUCT_TYPES.PENSION]: 'pension',
  [PRODUCT_TYPES.HISHTALMUT]: 'provident',
  [PRODUCT_TYPES.GEMEL]: 'study_fund',
  [PRODUCT_TYPES.GEMEL_INVESTMENT]: 'study_fund',
  [PRODUCT_TYPES.PIZUIM]: 'study_fund',
  [PRODUCT_TYPES.FINANCIAL_SAVINGS]: 'savings',
  [PRODUCT_TYPES.CHILD_SAVINGS]: 'savings',
  [PRODUCT_TYPES.LIFE_SAVINGS]: 'insurance',
  [PRODUCT_TYPES.UNKNOWN]: 'other',
});

// Seeded institution nodes (scripts/init_sqlite_db.js).
const INSTITUTION_CODES = Object.freeze({
  haphoenix: { pension: 'phoenix_pension', provident: 'phoenix_provident', study_fund: 'phoenix_provident', other: 'phoenix' },
  migdal: { pension: 'migdal_pension', provident: 'migdal_provident', study_fund: 'migdal_provident', other: 'migdal' },
});

const DEPOSITS_KEPT = 24;
const RETRY_FAILED_AFTER_MS = 24 * 60 * 60 * 1000;

const defaultDeps = {
  database: baseDatabase,
  connections,
  createProviderClient: providers.createProviderClient,
  createAccount: (payload) => accountsService.createAccount(payload),
  upsertHolding: (payload) => holdingsService.upsertHolding(payload),
  getInstitutionByVendorCode: (db, code) => institutions.getInstitutionByVendorCode(db, code),
  clearCaches: clearAllTtlCaches,
  now: () => Date.now(),
};
let deps = { ...defaultDeps };

// Phoenix rotates its token on every login: two concurrent syncs of one
// connection would invalidate each other's token.
const inFlight = new Map();

function todayIso() {
  return new Date(deps.now()).toISOString().slice(0, 10);
}

function syncError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

async function resolveInstitutionId(provider, accountType) {
  const codes = INSTITUTION_CODES[provider] || {};
  const code = codes[accountType] || codes.other;
  if (!code) return null;
  try {
    const node = await deps.getInstitutionByVendorCode(deps.database, code);
    return node?.id ?? null;
  } catch {
    return null;
  }
}

/** The details later features may use (fees, tracks, deposits). No personal profile data. */
function buildDetails(fund) {
  return JSON.stringify({
    productType: fund.productType,
    pensionType: fund.pensionType,
    status: fund.status,
    employerName: fund.employerName,
    liquidBalance: fund.liquidBalance,
    liquidityDate: fund.liquidityDate,
    establishmentDate: fund.establishmentDate,
    fees: fund.fees,
    tracks: fund.tracks,
    deposits: (fund.deposits || []).slice(0, DEPOSITS_KEPT),
    yearlyMovements: fund.yearlyMovements,
  });
}

async function findAdoptableAccount({ accountType, institutionId, policyId }) {
  const { rows } = await deps.database.query(
    `SELECT a.id, a.account_number, a.institution_id
       FROM investment_accounts a
       LEFT JOIN pension_policy_links l ON l.account_id = a.id
      WHERE a.is_active = 1
        AND a.account_type = $1
        AND l.id IS NULL`,
    [accountType],
  );
  const byNumber = (rows || []).filter((row) => row.account_number && String(row.account_number) === policyId);
  if (byNumber.length === 1) return byNumber[0].id;
  if (institutionId === null) return null;
  const byInstitution = (rows || []).filter((row) => row.institution_id === institutionId);
  return byInstitution.length === 1 ? byInstitution[0].id : null;
}

async function ensureAccountForFund(connection, fund, link) {
  if (link?.account_id) {
    const { rows } = await deps.database.query('SELECT id FROM investment_accounts WHERE id = $1', [link.account_id]);
    if (rows?.length) return { accountId: link.account_id, created: false };
  }

  const accountType = ACCOUNT_TYPE_BY_PRODUCT[fund.productType] || 'other';
  const institutionId = await resolveInstitutionId(connection.provider, accountType);
  const adopted = await findAdoptableAccount({ accountType, institutionId, policyId: fund.policyId });
  if (adopted) return { accountId: adopted, created: false, adopted: true };

  const { account } = await deps.createAccount({
    account_name: fund.name || fund.policyId,
    account_type: accountType,
    institution: fund.manufacturer || null,
    institution_id: institutionId,
    account_number: fund.policyId,
    currency: fund.currency || 'ILS',
    notes: `Synced from ${connection.provider}`,
  });
  return { accountId: account.id, created: true };
}

async function previousCostBasis(accountId, asOfDate) {
  const { rows } = await deps.database.query(
    `SELECT cost_basis
       FROM investment_holdings
      WHERE account_id = $1
        AND holding_type = 'standard'
        AND as_of_date <= $2
        AND cost_basis IS NOT NULL
      ORDER BY as_of_date DESC, id DESC
      LIMIT 1`,
    [accountId, asOfDate],
  );
  const value = rows?.[0]?.cost_basis;
  return value === null || value === undefined ? null : Number(value);
}

async function recordFund(connection, fund, linksByPolicy) {
  const link = linksByPolicy.get(fund.policyId);
  const { accountId, created, adopted } = await ensureAccountForFund(connection, fund, link);
  const asOfDate = fund.balanceDate || fund.dataAsOfDate || todayIso();

  // Providers don't report lifetime deposits. Keep the previous statement's cost
  // basis (so payroll estimates keep carrying into it); on the very first
  // statement, start from the balance so gains are counted from the first sync
  // rather than the whole balance showing as profit.
  const costBasis = (await previousCostBasis(accountId, asOfDate)) ?? fund.balance;

  await deps.upsertHolding({
    account_id: accountId,
    current_value: fund.balance,
    cost_basis: costBasis,
    as_of_date: asOfDate,
    notes: `Synced from ${connection.provider}`,
  });

  const syncedAt = new Date(deps.now()).toISOString();
  await deps.database.query(
    `INSERT INTO pension_policy_links (
       connection_id, policy_id, account_id, product_type, fund_name,
       last_balance, last_balance_date, last_synced_at, details_json
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (connection_id, policy_id) DO UPDATE SET
       account_id = EXCLUDED.account_id,
       product_type = EXCLUDED.product_type,
       fund_name = EXCLUDED.fund_name,
       last_balance = EXCLUDED.last_balance,
       last_balance_date = EXCLUDED.last_balance_date,
       last_synced_at = EXCLUDED.last_synced_at,
       details_json = EXCLUDED.details_json,
       updated_at = CURRENT_TIMESTAMP`,
    [connection.id, fund.policyId, accountId, fund.productType, fund.name, fund.balance, asOfDate, syncedAt, buildDetails(fund)],
  );

  return {
    policyId: fund.policyId,
    accountId,
    created: Boolean(created),
    adopted: Boolean(adopted),
    balance: fund.balance,
    asOfDate,
  };
}

async function setStatus(connectionId, status, errorCode) {
  await deps.database.query(
    `UPDATE pension_connections
        SET last_sync_at = $2, last_sync_status = $3, last_sync_error = $4, updated_at = CURRENT_TIMESTAMP
      WHERE id = $1`,
    [connectionId, new Date(deps.now()).toISOString(), status, errorCode || null],
  );
}

async function runSync(connectionId) {
  const { row, idNumber, longTermToken } = await deps.connections.loadConnectionSecrets(connectionId);
  if (!longTermToken) {
    await setStatus(connectionId, 'verification_required', 'verification_required');
    throw syncError(409, 'verification_required', 'Verify your phone before syncing');
  }

  const client = deps.createProviderClient(row.provider);
  let portfolio;
  try {
    portfolio = await client.fetchPortfolio({ idNumber, longTermToken });
  } catch (error) {
    // The token may already have rotated before the failure (Phoenix); keep it.
    if (typeof error?.longTermToken === 'string' && error.longTermToken && error.longTermToken !== longTermToken) {
      await deps.connections.saveLongTermToken(connectionId, error.longTermToken);
    }
    const mapped = deps.connections.toServiceError(error, 'The provider could not be reached');
    const expired = error instanceof PensionProviderError && error.code === PENSION_ERROR_CODES.TOKEN_EXPIRED;
    await setStatus(connectionId, expired ? 'verification_required' : 'failed', mapped.code || 'sync_failed');
    throw mapped;
  }

  // Save a rotated token before anything else can fail.
  if (portfolio.longTermToken && portfolio.longTermToken !== longTermToken) {
    await deps.connections.saveLongTermToken(connectionId, portfolio.longTermToken);
  }

  const { rows: links } = await deps.database.query(
    'SELECT policy_id, account_id FROM pension_policy_links WHERE connection_id = $1',
    [connectionId],
  );
  const linksByPolicy = new Map((links || []).map((link) => [link.policy_id, link]));

  const funds = (portfolio.funds || []).filter((fund) => fund?.policyId && Number.isFinite(fund.balance));
  const results = [];
  for (const fund of funds) {
    results.push(await recordFund(row, fund, linksByPolicy));
  }

  await setStatus(connectionId, 'success', null);
  deps.clearCaches();
  return {
    connectionId,
    provider: row.provider,
    funds: results,
    totalBalance: results.reduce((sum, fund) => sum + fund.balance, 0),
  };
}

function syncConnection(connectionId) {
  if (inFlight.has(connectionId)) return inFlight.get(connectionId);
  const promise = runSync(connectionId).finally(() => inFlight.delete(connectionId));
  inFlight.set(connectionId, promise);
  return promise;
}

/** Scheduled sync: every verified connection not synced successfully in `maxAgeMs`. */
async function syncStaleConnections({ maxAgeMs = 7 * 24 * 60 * 60 * 1000, logger = console } = {}) {
  const { rows } = await deps.database.query(
    `SELECT id, last_sync_at, last_sync_status
       FROM pension_connections
      WHERE long_term_token IS NOT NULL`,
    [],
  );
  const now = deps.now();
  const due = (rows || []).filter((row) => {
    if (row.last_sync_status === 'verification_required') return false;
    if (!row.last_sync_at) return true;
    const age = now - Date.parse(row.last_sync_at);
    return age >= (row.last_sync_status === 'success' ? maxAgeMs : RETRY_FAILED_AFTER_MS);
  });
  const outcomes = [];
  for (const row of due) {
    try {
      const result = await syncConnection(row.id);
      outcomes.push({ connectionId: row.id, success: true, funds: result.funds.length });
    } catch (error) {
      logger?.warn?.(`[PensionSync] connection ${row.id} failed: ${error?.code || error?.message}`);
      outcomes.push({ connectionId: row.id, success: false, code: error?.code || null });
    }
  }
  return outcomes;
}

module.exports = {
  syncConnection,
  syncStaleConnections,
  ACCOUNT_TYPE_BY_PRODUCT,
  __setDependencies(overrides = {}) {
    deps = { ...deps, ...overrides };
  },
  __resetForTests() {
    deps = { ...defaultDeps };
    inFlight.clear();
  },
};
module.exports.default = module.exports;
