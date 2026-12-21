// A merge hides its member rows instead of deleting them: sync inserts with
// ON CONFLICT DO NOTHING, so a deleted row would come back on the next scrape.
const TRANSACTION_MERGE_TABLE_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS transaction_merges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK (kind IN ('duplicate', 'combine')),
      representative_identifier TEXT NOT NULL,
      representative_vendor TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (representative_identifier, representative_vendor)
        REFERENCES transactions(identifier, vendor)
        ON DELETE CASCADE
    );`,
  `CREATE TABLE IF NOT EXISTS transaction_merge_members (
      merge_id INTEGER NOT NULL REFERENCES transaction_merges(id) ON DELETE CASCADE,
      transaction_identifier TEXT NOT NULL,
      transaction_vendor TEXT NOT NULL,
      PRIMARY KEY (transaction_identifier, transaction_vendor),
      FOREIGN KEY (transaction_identifier, transaction_vendor)
        REFERENCES transactions(identifier, vendor)
        ON DELETE CASCADE
    );`,
  'CREATE INDEX IF NOT EXISTS idx_transaction_merge_members_merge ON transaction_merge_members (merge_id);',
  'CREATE INDEX IF NOT EXISTS idx_transaction_merges_representative ON transaction_merges (representative_identifier, representative_vendor);',
];

// Every row that totals must skip: bank debits settled by a paired card, and
// rows hidden by a merge.
const EXCLUDED_TRANSACTIONS_VIEW_STATEMENTS = [
  `CREATE VIEW IF NOT EXISTS excluded_transactions AS
    SELECT transaction_identifier, transaction_vendor FROM transaction_pairing_exclusions
    UNION
    SELECT transaction_identifier, transaction_vendor FROM transaction_merge_members;`,
];

const TRANSACTION_MERGE_TRIGGER_STATEMENTS = [
  `CREATE TRIGGER IF NOT EXISTS trg_financial_truth_merge_members_insert
    AFTER INSERT ON transaction_merge_members
    BEGIN
      UPDATE financial_truth_state
      SET materialized_transaction_signature = NULL, updated_at = datetime('now')
      WHERE id = 1;
    END;`,
  `CREATE TRIGGER IF NOT EXISTS trg_financial_truth_merge_members_delete
    AFTER DELETE ON transaction_merge_members
    BEGIN
      UPDATE financial_truth_state
      SET materialized_transaction_signature = NULL, updated_at = datetime('now')
      WHERE id = 1;
    END;`,
];

function applyTransactionMergeSchema(db, { withTriggers = true } = {}) {
  [
    ...TRANSACTION_MERGE_TABLE_STATEMENTS,
    ...EXCLUDED_TRANSACTIONS_VIEW_STATEMENTS,
    ...(withTriggers ? TRANSACTION_MERGE_TRIGGER_STATEMENTS : []),
  ].forEach((statement) => db.exec(statement));
}

module.exports = {
  TRANSACTION_MERGE_TABLE_STATEMENTS,
  EXCLUDED_TRANSACTIONS_VIEW_STATEMENTS,
  TRANSACTION_MERGE_TRIGGER_STATEMENTS,
  applyTransactionMergeSchema,
};
