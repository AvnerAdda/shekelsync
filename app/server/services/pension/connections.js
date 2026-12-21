/**
 * Pension provider connections: who to sign in as (ID number, encrypted), the
 * long-term token from the one-time SMS verification (encrypted), and sync
 * status. Same verify-once design as One Zero: the SMS step happens when the
 * user connects, so scheduled syncs never need a code.
 */

const crypto = require('crypto');
const baseDatabase = require('../database.js');
const encryption = require('../../../lib/server/encryption.js');
const providers = require('./providers/index.js');
const { PensionProviderError, PENSION_ERROR_CODES } = require('./errors.js');
const { normalizeIsraeliId } = require('./utils.js');

const SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_CONFIRM_ATTEMPTS = 5;
const MAX_PENDING_SESSIONS = 20;
const NICKNAME_MAX = 60;

const defaultDeps = {
  database: baseDatabase,
  encrypt: encryption.encrypt,
  decrypt: encryption.decrypt,
  createProviderClient: providers.createProviderClient,
  now: () => Date.now(),
};
let deps = { ...defaultDeps };
const sessions = new Map();

function serviceError(statusCode, code, message, extra = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  Object.assign(error, extra);
  return error;
}

/** Provider failures -> HTTP status + a code the renderer can translate. */
function toServiceError(error, fallbackMessage) {
  if (!(error instanceof PensionProviderError)) return error;
  switch (error.code) {
    case PENSION_ERROR_CODES.INVALID_CREDENTIALS:
      return serviceError(400, 'invalid_credentials', 'The provider did not recognise these details');
    case PENSION_ERROR_CODES.INVALID_OTP:
      return serviceError(400, 'code_rejected', 'The provider did not accept that code');
    case PENSION_ERROR_CODES.TOKEN_EXPIRED:
      return serviceError(409, 'verification_required', 'Verify your phone again to keep syncing');
    case PENSION_ERROR_CODES.ACCOUNT_BLOCKED:
      return serviceError(423, 'account_blocked', 'The provider has blocked this login');
    case PENSION_ERROR_CODES.UNEXPECTED_RESPONSE:
      return serviceError(502, 'provider_changed', 'The provider answered in an unexpected way');
    default:
      return serviceError(502, 'provider_unavailable', fallbackMessage || 'The provider could not be reached');
  }
}

function mapConnectionRow(row, policies = []) {
  return {
    id: row.id,
    provider: row.provider,
    nickname: row.nickname,
    verified: Boolean(row.long_term_token),
    verifiedAt: row.verified_at,
    lastSyncAt: row.last_sync_at,
    lastSyncStatus: row.last_sync_status,
    lastSyncError: row.last_sync_error,
    createdAt: row.created_at,
    policies,
  };
}

async function listConnections() {
  const { rows } = await deps.database.query(
    'SELECT * FROM pension_connections ORDER BY created_at, id',
    [],
  );
  if (!rows?.length) return [];
  const { rows: links } = await deps.database.query(
    `SELECT l.connection_id, l.policy_id, l.account_id, l.product_type, l.fund_name,
            l.last_balance, l.last_balance_date, l.last_synced_at, a.account_name
       FROM pension_policy_links l
       LEFT JOIN investment_accounts a ON a.id = l.account_id
      ORDER BY l.fund_name, l.policy_id`,
    [],
  );
  const byConnection = new Map();
  for (const link of links || []) {
    if (!byConnection.has(link.connection_id)) byConnection.set(link.connection_id, []);
    byConnection.get(link.connection_id).push({
      policyId: link.policy_id,
      accountId: link.account_id,
      accountName: link.account_name ?? null,
      productType: link.product_type,
      fundName: link.fund_name,
      lastBalance: link.last_balance,
      lastBalanceDate: link.last_balance_date,
      lastSyncedAt: link.last_synced_at,
    });
  }
  return rows.map((row) => mapConnectionRow(row, byConnection.get(row.id) || []));
}

async function loadConnectionRow(connectionId) {
  const { rows } = await deps.database.query('SELECT * FROM pension_connections WHERE id = $1', [connectionId]);
  const row = rows?.[0];
  if (!row) throw serviceError(404, 'connection_not_found', 'Pension connection not found');
  return row;
}

/** Decrypted credentials for the provider client. Internal only. */
async function loadConnectionSecrets(connectionId) {
  const row = await loadConnectionRow(connectionId);
  return {
    row,
    idNumber: deps.decrypt(row.id_number),
    longTermToken: row.long_term_token ? deps.decrypt(row.long_term_token) : null,
  };
}

async function createConnection({ provider, idNumber, nickname }) {
  if (!providers.isKnownProvider(provider)) {
    throw serviceError(400, 'unknown_provider', 'Unknown pension provider');
  }
  let normalizedId;
  try {
    normalizedId = normalizeIsraeliId(idNumber);
  } catch {
    throw serviceError(400, 'invalid_id_number', 'Enter a valid ID number');
  }
  if (normalizedId.length !== 9) {
    throw serviceError(400, 'invalid_id_number', 'Enter a valid ID number');
  }
  const cleanNickname = typeof nickname === 'string' ? nickname.trim().slice(0, NICKNAME_MAX) || null : null;

  const result = await deps.database.query(
    `INSERT INTO pension_connections (provider, nickname, id_number)
     VALUES ($1, $2, $3)
     RETURNING *`,
    [provider, cleanNickname, deps.encrypt(normalizedId)],
  );
  return mapConnectionRow(result.rows[0]);
}

async function deleteConnection(connectionId) {
  await loadConnectionRow(connectionId);
  // Investment accounts and their history stay; only the link to the provider goes.
  await deps.database.query('DELETE FROM pension_policy_links WHERE connection_id = $1', [connectionId]);
  await deps.database.query('DELETE FROM pension_connections WHERE id = $1', [connectionId]);
  for (const [id, session] of sessions) {
    if (session.connectionId === connectionId) sessions.delete(id);
  }
  return { deleted: true };
}

function pruneSessions() {
  const now = deps.now();
  for (const [id, session] of sessions) {
    if (session.expiresAt <= now) sessions.delete(id);
  }
}

async function startVerification({ connectionId, phoneNumber }) {
  const { row, idNumber } = await loadConnectionSecrets(connectionId);
  if (providers.PROVIDERS_NEEDING_PHONE.has(row.provider)) {
    const digits = String(phoneNumber ?? '').replace(/\D+/g, '');
    if (digits.length < 9 || digits.length > 12) {
      throw serviceError(400, 'invalid_phone_number', 'Enter the mobile number registered with the provider');
    }
  }

  pruneSessions();
  for (const [id, session] of sessions) {
    if (session.connectionId === connectionId) sessions.delete(id);
  }
  if (sessions.size >= MAX_PENDING_SESSIONS) {
    throw serviceError(429, 'too_many_sessions', 'Too many pending verifications. Try again in a few minutes.');
  }

  const client = deps.createProviderClient(row.provider);
  let started;
  try {
    started = await client.startVerification({ idNumber, phoneNumber: phoneNumber ?? null });
  } catch (error) {
    throw toServiceError(error, 'The provider did not send a code');
  }

  const sessionId = crypto.randomUUID();
  const expiresAt = deps.now() + SESSION_TTL_MS;
  sessions.set(sessionId, {
    connectionId,
    provider: row.provider,
    phoneNumber: phoneNumber ?? null,
    state: started?.state ?? {},
    expiresAt,
    attempts: 0,
  });
  return { sessionId, expiresAt: new Date(expiresAt).toISOString() };
}

async function confirmVerification({ connectionId, sessionId, code }) {
  const trimmed = String(code ?? '').replace(/\s+/g, '');
  if (!/^\d{4,8}$/.test(trimmed)) {
    throw serviceError(400, 'invalid_code', 'Enter the code from the SMS');
  }
  const session = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
  if (!session || session.connectionId !== connectionId) {
    throw serviceError(404, 'session_not_found', 'This code request is no longer active. Send a new code.');
  }
  if (session.expiresAt <= deps.now()) {
    sessions.delete(sessionId);
    throw serviceError(410, 'session_expired', 'The code expired. Send a new code.');
  }
  session.attempts += 1;

  const { idNumber } = await loadConnectionSecrets(connectionId);
  const client = deps.createProviderClient(session.provider);
  let token;
  try {
    const confirmed = await client.confirmVerification({
      idNumber,
      phoneNumber: session.phoneNumber,
      state: session.state,
      code: trimmed,
    });
    token = confirmed?.longTermToken;
  } catch (error) {
    const mapped = toServiceError(error, 'The provider could not verify the code');
    if (mapped.code === 'code_rejected') {
      const attemptsRemaining = Math.max(0, MAX_CONFIRM_ATTEMPTS - session.attempts);
      if (attemptsRemaining === 0) {
        sessions.delete(sessionId);
        throw serviceError(429, 'too_many_attempts', 'Too many wrong codes. Send a new code.', { attemptsRemaining });
      }
      mapped.attemptsRemaining = attemptsRemaining;
    } else {
      sessions.delete(sessionId);
    }
    throw mapped;
  }

  if (typeof token !== 'string' || !token.trim()) {
    sessions.delete(sessionId);
    throw serviceError(502, 'provider_changed', 'The provider answered in an unexpected way');
  }

  await deps.database.query(
    `UPDATE pension_connections
        SET long_term_token = $2,
            verified_at = $3,
            last_sync_status = CASE WHEN last_sync_status = 'verification_required' THEN NULL ELSE last_sync_status END,
            last_sync_error = CASE WHEN last_sync_status = 'verification_required' THEN NULL ELSE last_sync_error END,
            updated_at = CURRENT_TIMESTAMP
      WHERE id = $1`,
    [connectionId, deps.encrypt(token), new Date(deps.now()).toISOString()],
  );
  sessions.delete(sessionId);
  return { verified: true };
}

/** Store a rotated token (Phoenix issues a new refresh token on every login). */
async function saveLongTermToken(connectionId, token, client = deps.database) {
  await client.query(
    'UPDATE pension_connections SET long_term_token = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1',
    [connectionId, token ? deps.encrypt(token) : null],
  );
}

module.exports = {
  listConnections,
  createConnection,
  deleteConnection,
  startVerification,
  confirmVerification,
  loadConnectionSecrets,
  saveLongTermToken,
  toServiceError,
  SESSION_TTL_MS,
  MAX_CONFIRM_ATTEMPTS,
  __setDependencies(overrides = {}) {
    deps = { ...deps, ...overrides };
  },
  __resetForTests() {
    deps = { ...defaultDeps };
    sessions.clear();
  },
};
module.exports.default = module.exports;
