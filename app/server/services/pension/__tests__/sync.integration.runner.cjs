// Pension sync against a real SQLite database (Electron ABI): real account and
// holdings services, a fake provider client. All figures are synthetic.
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shekelsync-pension-sync-'));
process.env.SQLITE_DB_PATH = path.join(tempDir, 'pension.sqlite');

const { initializeSqliteDatabase } = require('../../../../../scripts/init_sqlite_db.js');

async function main() {
  const originalLog = console.log;
  console.log = () => {};
  initializeSqliteDatabase({ output: process.env.SQLITE_DB_PATH, force: true, withDemo: false });
  console.log = originalLog;

  const database = require('../../database.js');
  const connections = require('../connections.js');
  const sync = require('../sync.js');
  const { PensionProviderError } = require('../errors.js');
  const { createFundPolicy } = require('../models.js');

  const encrypt = (value) => `enc:${value}`;
  const decrypt = (value) => String(value).replace(/^enc:/, '');
  let nowMs = Date.parse('2026-02-01T08:00:00.000Z');
  const provider = { calls: [], next: null };
  const createProviderClient = () => ({
    async fetchPortfolio(args) {
      provider.calls.push(args);
      if (provider.next instanceof Error) throw provider.next;
      return provider.next;
    },
  });
  connections.__setDependencies({ encrypt, decrypt, now: () => nowMs, createProviderClient });
  sync.__setDependencies({ createProviderClient, now: () => nowMs, clearCaches: () => {} });

  try {
    // A manual Phoenix keren hishtalmut account the user already tracks.
    const { rows: [institution] } = await database.query(
      "SELECT id FROM institution_nodes WHERE vendor_code = 'phoenix_provident'",
    );
    assert.ok(institution, 'seeded phoenix_provident node');
    const { rows: [manual] } = await database.query(
      `INSERT INTO investment_accounts (account_name, account_type, institution_id, currency, is_active)
       VALUES ('My KH', 'provident', $1, 'ILS', 1) RETURNING id`,
      [institution.id],
    );
    await database.query(
      `INSERT INTO investment_holdings (account_id, current_value, cost_basis, as_of_date)
       VALUES ($1, 50000, 40000, '2025-12-31')`,
      [manual.id],
    );

    const connection = await connections.createConnection({ provider: 'haphoenix', idNumber: '18', nickname: 'Phoenix' });
    await database.query("UPDATE pension_connections SET long_term_token = 'enc:refresh-1' WHERE id = $1", [connection.id]);

    provider.next = {
      longTermToken: 'refresh-2',
      portfolioSummary: null,
      funds: [
        createFundPolicy({ policyId: 'KH-100', productType: 'hishtalmut', name: 'Phoenix KH', manufacturer: 'הפניקס', balance: 52000, balanceDate: '2026-01-31' }),
        createFundPolicy({ policyId: 'PN-200', productType: 'pension', name: 'Phoenix pension', manufacturer: 'הפניקס', balance: 120000, balanceDate: '2026-01-31', fees: { fromDepositPct: 1.5, fromSavingsPct: 0.2 } }),
      ],
    };

    const first = await sync.syncConnection(connection.id);
    assert.deepEqual(provider.calls[0], { idNumber: '000000018', longTermToken: 'refresh-1' });
    assert.equal(first.funds.length, 2);

    const kh = first.funds.find((fund) => fund.policyId === 'KH-100');
    assert.equal(kh.accountId, manual.id, 'adopts the single matching manual account');
    assert.equal(kh.adopted, true);
    const pension = first.funds.find((fund) => fund.policyId === 'PN-200');
    assert.equal(pension.created, true);

    const { rows: [pensionAccount] } = await database.query('SELECT * FROM investment_accounts WHERE id = $1', [pension.accountId]);
    assert.equal(pensionAccount.account_type, 'pension');
    assert.equal(pensionAccount.account_number, 'PN-200');
    assert.equal(pensionAccount.investment_category, 'restricted');

    const { rows: khHoldings } = await database.query(
      'SELECT current_value, cost_basis, as_of_date FROM investment_holdings WHERE account_id = $1 ORDER BY as_of_date',
      [manual.id],
    );
    assert.deepEqual(khHoldings.map((row) => [row.as_of_date, row.current_value, row.cost_basis]), [
      ['2025-12-31', 50000, 40000],
      ['2026-01-31', 52000, 40000], // previous cost basis carried
    ]);
    const { rows: [pensionHolding] } = await database.query(
      'SELECT current_value, cost_basis FROM investment_holdings WHERE account_id = $1',
      [pension.accountId],
    );
    assert.equal(pensionHolding.cost_basis, 120000, 'first statement starts gains from zero');

    const { rows: [stored] } = await database.query('SELECT * FROM pension_connections WHERE id = $1', [connection.id]);
    assert.equal(stored.long_term_token, 'enc:refresh-2', 'rotated token saved');
    assert.equal(stored.last_sync_status, 'success');

    // Second month: same accounts, new statement rows, no duplicates.
    nowMs = Date.parse('2026-03-01T08:00:00.000Z');
    provider.next = {
      longTermToken: 'refresh-3',
      funds: [createFundPolicy({ policyId: 'KH-100', productType: 'hishtalmut', name: 'Phoenix KH', balance: 53000, balanceDate: '2026-02-28' })],
    };
    const second = await sync.syncConnection(connection.id);
    assert.equal(second.funds[0].accountId, manual.id);
    assert.equal(provider.calls[1].longTermToken, 'refresh-2');
    const { rows: [{ n: accountCount }] } = await database.query('SELECT COUNT(*) AS n FROM investment_accounts');
    assert.equal(accountCount, 2);

    const listed = await connections.listConnections();
    assert.equal(listed[0].policies.length, 2);
    assert.equal(listed[0].policies.find((p) => p.policyId === 'KH-100').lastBalance, 53000);
    assert.ok(!JSON.stringify(listed).includes('refresh-'), 'no tokens in listing');

    // A failure after the token rotated still keeps the new token.
    const outage = new PensionProviderError('network_error', 'portal down');
    outage.longTermToken = 'refresh-4';
    provider.next = outage;
    await assert.rejects(sync.syncConnection(connection.id), (error) => error.code === 'provider_unavailable');
    const { rows: [afterOutage] } = await database.query('SELECT long_term_token, last_sync_status FROM pension_connections WHERE id = $1', [connection.id]);
    assert.equal(afterOutage.long_term_token, 'enc:refresh-4');
    assert.equal(afterOutage.last_sync_status, 'failed');

    // Expired token: status flips, nothing written.
    provider.next = new PensionProviderError('token_expired', 'rejected');
    await assert.rejects(sync.syncConnection(connection.id), (error) => error.code === 'verification_required');
    const { rows: [afterExpiry] } = await database.query('SELECT last_sync_status FROM pension_connections WHERE id = $1', [connection.id]);
    assert.equal(afterExpiry.last_sync_status, 'verification_required');
    const due = await sync.syncStaleConnections({ logger: null });
    assert.deepEqual(due, [], 'scheduled sync skips connections that need verification');

    // Deleting the connection keeps the accounts and their history.
    await connections.deleteConnection(connection.id);
    const { rows: [{ n: holdingsLeft }] } = await database.query('SELECT COUNT(*) AS n FROM investment_holdings');
    assert.equal(holdingsLeft, 4);

    console.log('pension-sync:ok');
  } finally {
    console.log = originalLog;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
