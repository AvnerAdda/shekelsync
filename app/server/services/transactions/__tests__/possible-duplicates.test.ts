// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const possibleDuplicates = require('../possible-duplicates.js');
const moneyReview = require('../../money-review.js');
const { applyTransactionMergeSchema } = require('../../../../lib/transaction-merge-schema.js');

let db: DatabaseSync;
const now = new Date('2026-03-01T12:00:00.000Z');

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE transactions (
      identifier TEXT NOT NULL, vendor TEXT NOT NULL, date TEXT NOT NULL, name TEXT NOT NULL,
      price REAL NOT NULL, status TEXT NOT NULL DEFAULT 'completed', account_number TEXT,
      transaction_datetime TEXT, is_pikadon_related INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (identifier, vendor)
    );
    CREATE TABLE transaction_pairing_exclusions (
      transaction_identifier TEXT NOT NULL, transaction_vendor TEXT NOT NULL, pairing_id INTEGER NOT NULL
    );
  `);
  applyTransactionMergeSchema(db, { withTriggers: false });
  const query = async (sql: string, values: unknown[] = []) => {
    const parameters: any[] = [];
    const preparedSql = sql.replace(/\$(\d+)/g, (_match, index) => {
      parameters.push(values[Number(index) - 1]);
      return '?';
    });
    return { rows: db.prepare(preparedSql).all(...parameters) };
  };
  possibleDuplicates.__setDatabase({ query });
});

afterEach(() => {
  possibleDuplicates.__resetDatabase();
  db.close();
});

function transaction(
  identifier: string,
  vendor: string,
  price: number,
  date: string,
  { name = 'Store', datetime = date, status = 'completed', account = '0000' } = {},
) {
  db.prepare(`INSERT INTO transactions
    (identifier, vendor, price, date, name, status, account_number, transaction_datetime)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(identifier, vendor, price, date, name, status, account, datetime);
}

const detect = () => possibleDuplicates.detectPossibleDuplicates({ now });

describe('possible duplicate detection', () => {
  it('flags a manual entry that mirrors a synced charge and keeps the synced row', async () => {
    transaction('synced', 'card-a', -250, '2026-02-10T22:00:00.000Z');
    transaction('manual_expense_1', 'manual_expense', -250, '2026-02-12T08:00:00.000Z', { name: 'Dentist' });

    const pairs = await detect();
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({
      keep: { identifier: 'synced', vendor: 'card-a' },
      copy: { identifier: 'manual_expense_1', vendor: 'manual_expense' },
    });
  });

  it('flags two synced rows with the same name, amount and exact timestamp', async () => {
    transaction('a', 'card-a', -42.5, '2026-02-10T09:13:27.000Z');
    transaction('b', 'card-a', -42.5, '2026-02-10T09:13:27.000Z');
    expect(await detect()).toHaveLength(1);
  });

  it('stays quiet for identical same-day purchases that carry only a date', async () => {
    transaction('coffee-1', 'card-a', -14, '2026-02-10T22:00:00.000Z', { name: 'Cafe' });
    transaction('coffee-2', 'card-a', -14, '2026-02-10T22:00:00.000Z', { name: 'Cafe' });
    expect(await detect()).toEqual([]);
  });

  it.each([
    ['different accounts', () => {
      transaction('a', 'card-a', -60, '2026-02-10T09:13:27.000Z', { account: '1111' });
      transaction('b', 'card-a', -60, '2026-02-10T09:13:27.000Z', { account: '2222' });
    }],
    ['a pending row', () => {
      transaction('a', 'card-a', -60, '2026-02-10T09:13:27.000Z');
      transaction('b', 'card-a', -60, '2026-02-10T09:13:27.000Z', { status: 'pending' });
    }],
    ['a manual entry days away', () => {
      transaction('a', 'card-a', -60, '2026-02-01T22:00:00.000Z');
      transaction('manual_x', 'manual_expense', -60, '2026-02-10T08:00:00.000Z');
    }],
    ['rows older than the lookback window', () => {
      transaction('a', 'card-a', -60, '2025-10-10T09:13:27.000Z');
      transaction('b', 'card-a', -60, '2025-10-10T09:13:27.000Z');
    }],
  ])('ignores %s', async (_label, seed) => {
    seed();
    expect(await detect()).toEqual([]);
  });

  it('skips pairs that were already merged', async () => {
    transaction('synced', 'card-a', -250, '2026-02-10T22:00:00.000Z');
    transaction('manual_1', 'manual_expense', -250, '2026-02-11T08:00:00.000Z');
    db.exec(`
      INSERT INTO transaction_merges (id, kind, representative_identifier, representative_vendor)
        VALUES (1, 'duplicate', 'synced', 'card-a');
      INSERT INTO transaction_merge_members VALUES (1, 'manual_1', 'manual_expense');
    `);
    expect(await detect()).toEqual([]);
  });

  it('becomes a data-group Money Review item that offers the merge', async () => {
    transaction('synced', 'card-a', -250, '2026-02-10T22:00:00.000Z', { name: 'Dentist' });
    transaction('manual_1', 'manual_expense', -250, '2026-02-11T08:00:00.000Z');
    const [pair] = await detect();

    const action = moneyReview.utils.possibleDuplicateToSmartAction(pair);
    expect(action).toMatchObject({
      actionType: 'anomaly',
      recurrenceKey: 'money_review:duplicate:manual_1|manual_expense~synced|card-a',
      metadata: {
        notificationType: 'possible_duplicate',
        data: { name: 'Dentist', amount: 250 },
        actions: [{
          action: 'merge_duplicates',
          params: {
            kind: 'duplicate',
            transactions: [
              { identifier: 'synced', vendor: 'card-a', price: -250 },
              { identifier: 'manual_1', vendor: 'manual_expense', price: -250 },
            ],
          },
        }],
      },
    });
    const row = moneyReview.utils.normalizeReviewRow({
      id: 1,
      action_type: action.actionType,
      severity: action.severity,
      title: action.title,
      user_status: 'active',
      recurrence_key: action.recurrenceKey,
      metadata: JSON.stringify(action.metadata),
    });
    expect(row.group).toBe('data');
    expect(row.primaryAction).toMatchObject({ action: 'merge_duplicates' });
  });
});
