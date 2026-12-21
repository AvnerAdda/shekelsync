// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const merges = require('../merges.js');
const transactionsList = require('../list.js');
const breakdown = require('../../analytics/breakdown.js');
const { applyTransactionMergeSchema } = require('../../../../lib/transaction-merge-schema.js');

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE category_definitions (
      id INTEGER PRIMARY KEY, name TEXT, name_en TEXT, name_fr TEXT,
      color TEXT, icon TEXT, description TEXT, parent_id INTEGER,
      depth_level INTEGER, category_type TEXT
    );
    CREATE TABLE transactions (
      identifier TEXT NOT NULL, vendor TEXT NOT NULL, date TEXT NOT NULL, name TEXT NOT NULL,
      price REAL NOT NULL, type TEXT, status TEXT NOT NULL DEFAULT 'completed',
      processed_date TEXT, memo TEXT, tags TEXT, merchant_name TEXT, account_number TEXT,
      category_definition_id INTEGER, category_type TEXT,
      auto_categorized INTEGER NOT NULL DEFAULT 0, confidence_score REAL NOT NULL DEFAULT 0,
      transaction_datetime TEXT, processed_datetime TEXT,
      is_pikadon_related INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (identifier, vendor)
    );
    CREATE TABLE transaction_pairing_exclusions (
      transaction_identifier TEXT NOT NULL, transaction_vendor TEXT NOT NULL, pairing_id INTEGER NOT NULL
    );
    CREATE TABLE financial_truth_state (
      id INTEGER PRIMARY KEY, materialized_transaction_signature TEXT, updated_at TEXT
    );
    INSERT INTO financial_truth_state (id, materialized_transaction_signature) VALUES (1, 'stale');
    CREATE TABLE vendor_credentials (vendor TEXT, institution_id INTEGER);
    CREATE TABLE institution_nodes (
      id INTEGER PRIMARY KEY, node_type TEXT, vendor_code TEXT, display_name_he TEXT,
      display_name_en TEXT, logo_url TEXT, institution_type TEXT
    );
    INSERT INTO category_definitions (id, name, parent_id, depth_level, category_type) VALUES
      (1, 'Shopping', NULL, 1, 'expense'),
      (2, 'Groceries', 1, 2, 'expense'),
      (3, 'Salary', NULL, 1, 'income');
  `);
  applyTransactionMergeSchema(db);

  const query = async (sql: string, values: unknown[] = []) => {
    const parameters: any[] = [];
    const preparedSql = sql.replace(/\$(\d+)/g, (_match, index) => {
      const value = values[Number(index) - 1];
      parameters.push(value instanceof Date ? value.toISOString() : value);
      return '?';
    });
    const rows = db.prepare(preparedSql).all(...parameters);
    return { rows, rowCount: rows.length };
  };
  const database = { query, getClient: async () => ({ query, release() {} }) };
  merges.__setDatabase(database);
  transactionsList.__setDatabase(database);
  breakdown.__setDatabase(database);
});

afterEach(() => {
  merges.__resetDatabase();
  transactionsList.__resetDatabase();
  breakdown.__resetDatabase();
  db.close();
});

function transaction(
  identifier: string,
  price: number,
  date: string,
  { vendor = 'card-a', status = 'completed', category = 2, name = identifier } = {},
) {
  db.prepare(`INSERT INTO transactions
    (identifier, vendor, price, date, name, status, account_number, category_definition_id, category_type)
    VALUES (?, ?, ?, ?, ?, ?, '0000', ?, 'expense')`).run(identifier, vendor, price, date, name, status, category);
}

const ref = (identifier: string, vendor = 'card-a') => ({ identifier, vendor });
const range = { startDate: '2026-02-01', endDate: '2026-02-28', type: 'expense', noCache: true };

async function expenseTotal() {
  const result = await breakdown.getBreakdownAnalytics(range);
  return result.summary.total;
}

async function listedIdentifiers() {
  const result = await transactionsList.searchTransactions({ limit: 50 });
  return result.transactions.map((row: { identifier: string }) => row.identifier).sort();
}

describe('transaction merges', () => {
  it('hides a duplicate from totals and lists, and unmerge restores it', async () => {
    transaction('charge', -120, '2026-02-10');
    transaction('charge-copy', -120, '2026-02-10', { vendor: 'manual_expense' });
    transaction('other', -30, '2026-02-12');
    expect(await expenseTotal()).toBe(270);

    const merge = await merges.createMerge({
      kind: 'duplicate',
      members: [ref('charge'), ref('charge-copy', 'manual_expense')],
      keep: ref('charge'),
    });

    expect(merge).toMatchObject({ kind: 'duplicate', representative: ref('charge'), hiddenCount: 1 });
    expect(await expenseTotal()).toBe(150);
    expect(await listedIdentifiers()).toEqual(['charge', 'other']);
    const kept = (await transactionsList.searchTransactions({ limit: 50 })).transactions
      .find((row: { identifier: string }) => row.identifier === 'charge');
    expect(kept.merge_id).toBe(merge.id);

    const detail = await merges.getMergeForTransaction('charge|card-a');
    expect(detail.merge.members).toMatchObject([{ identifier: 'charge-copy', vendor: 'manual_expense', price: -120 }]);

    await merges.deleteMerge(merge.id);
    expect(await expenseTotal()).toBe(270);
    expect(await listedIdentifiers()).toEqual(['charge', 'charge-copy', 'other']);
  });

  it('combines rows into one synthetic transaction for their total', async () => {
    transaction('part-1', -40, '2026-02-05T22:00:00.000Z', { name: 'Furniture deposit' });
    transaction('part-2', -60, '2026-02-03T22:00:00.000Z');
    transaction('part-3', -25.55, '2026-02-07T22:00:00.000Z');

    const merge = await merges.createMerge({
      kind: 'combine',
      members: [ref('part-1'), ref('part-2'), ref('part-3')],
      name: 'Sofa',
    });

    expect(merge.representative.vendor).toBe(merges.MERGED_VENDOR);
    const combined = db.prepare('SELECT * FROM transactions WHERE vendor = ?').get(merges.MERGED_VENDOR) as any;
    expect(combined).toMatchObject({
      name: 'Sofa',
      price: -125.55,
      date: '2026-02-03T22:00:00.000Z',
      category_definition_id: 2,
      account_number: '0000',
      status: 'completed',
    });
    expect(await expenseTotal()).toBe(125.55);
    expect(await listedIdentifiers()).toEqual([combined.identifier]);

    await merges.deleteMerge(merge.id);
    expect(db.prepare('SELECT COUNT(*) AS count FROM transactions WHERE vendor = ?').get(merges.MERGED_VENDOR))
      .toEqual({ count: 0 });
    expect(await listedIdentifiers()).toEqual(['part-1', 'part-2', 'part-3']);
  });

  it('keeps a merged-away row hidden when a sync tries to insert it again', async () => {
    transaction('charge', -80, '2026-02-10');
    transaction('charge-dup', -80, '2026-02-10');
    await merges.createMerge({ kind: 'duplicate', members: [ref('charge'), ref('charge-dup')] });

    db.prepare(`INSERT INTO transactions (identifier, vendor, date, name, price, status)
      VALUES ('charge-dup', 'card-a', '2026-02-10', 'charge-dup', -80, 'completed')
      ON CONFLICT (identifier, vendor) DO NOTHING`).run();

    expect(await expenseTotal()).toBe(80);
    expect(await listedIdentifiers()).toEqual(['charge']);
  });

  it('dissolves the merge when sync deletes a row, never hiding money without a visible row', async () => {
    transaction('keep', -50, '2026-02-10');
    transaction('hidden', -50, '2026-02-10');
    const merge = await merges.createMerge({ kind: 'duplicate', members: [ref('keep'), ref('hidden')] });

    db.prepare("DELETE FROM transactions WHERE identifier = 'keep'").run();

    expect(db.prepare('SELECT COUNT(*) AS count FROM transaction_merges WHERE id = ?').get(merge.id))
      .toEqual({ count: 0 });
    expect(await listedIdentifiers()).toEqual(['hidden']);
  });

  it('marks the financial truth materialization stale when members change', async () => {
    transaction('a', -10, '2026-02-10');
    transaction('b', -10, '2026-02-10');
    await merges.createMerge({ kind: 'duplicate', members: [ref('a'), ref('b')] });
    expect(db.prepare('SELECT materialized_transaction_signature AS signature FROM financial_truth_state').get())
      .toEqual({ signature: null });
  });

  it.each([
    ['pending rows', () => {
      transaction('a', -10, '2026-02-10');
      transaction('b', -10, '2026-02-10', { status: 'pending' });
    }, 400],
    ['income with expenses', () => {
      transaction('a', -10, '2026-02-10');
      transaction('b', 10, '2026-02-10', { category: 3 });
    }, 400],
    ['missing rows', () => {
      transaction('a', -10, '2026-02-10');
    }, 404],
  ])('rejects %s', async (_label, seed, status) => {
    seed();
    await expect(merges.createMerge({ kind: 'combine', members: [ref('a'), ref('b')] }))
      .rejects.toMatchObject({ status });
    expect(db.prepare('SELECT COUNT(*) AS count FROM transaction_merges').get()).toEqual({ count: 0 });
  });

  it('rejects rows that already belong to a merge', async () => {
    transaction('a', -10, '2026-02-10');
    transaction('b', -10, '2026-02-10');
    transaction('c', -10, '2026-02-10');
    await merges.createMerge({ kind: 'duplicate', members: [ref('a'), ref('b')] });

    await expect(merges.createMerge({ kind: 'duplicate', members: [ref('a'), ref('c')] }))
      .rejects.toMatchObject({ status: 409 });
    await expect(merges.createMerge({ kind: 'combine', members: [ref('b'), ref('c')] }))
      .rejects.toMatchObject({ status: 409 });
  });

  it('validates the request shape', async () => {
    await expect(merges.createMerge({ kind: 'nope', members: [ref('a'), ref('b')] }))
      .rejects.toMatchObject({ status: 400 });
    await expect(merges.createMerge({ kind: 'duplicate', members: [ref('a'), ref('a')] }))
      .rejects.toMatchObject({ status: 400 });
    await expect(merges.createMerge({ kind: 'duplicate', members: [ref('a'), ref('b')], keep: ref('c') }))
      .rejects.toMatchObject({ status: 400 });
    await expect(merges.deleteMerge('x')).rejects.toMatchObject({ status: 400 });
    await expect(merges.deleteMerge(999)).rejects.toMatchObject({ status: 404 });
  });
});
