const actualDatabase = require('../database.js');
const { clearAllTtlCaches } = require('../../../lib/server/ttl-cache.js');

const MERGED_VENDOR = 'merged';
const MERGE_KINDS = new Set(['duplicate', 'combine']);
const MAX_MEMBERS = 20;

let database = actualDatabase;
function __setDatabase(mock) {
  database = mock || actualDatabase;
}
function __resetDatabase() {
  database = actualDatabase;
}

function serviceError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function keyOf(ref) {
  return `${ref.identifier}|${ref.vendor}`;
}

function normalizeRef(ref) {
  if (typeof ref === 'string') {
    const separator = ref.lastIndexOf('|');
    if (separator > 0) {
      return { identifier: ref.slice(0, separator), vendor: ref.slice(separator + 1) };
    }
    return null;
  }
  if (ref && typeof ref.identifier === 'string' && typeof ref.vendor === 'string'
    && ref.identifier && ref.vendor) {
    return { identifier: ref.identifier, vendor: ref.vendor };
  }
  return null;
}

function parseMembers(rawMembers) {
  if (!Array.isArray(rawMembers)) {
    throw serviceError(400, 'members must be an array of transactions');
  }
  const refs = rawMembers.map(normalizeRef);
  if (refs.some((ref) => !ref)) {
    throw serviceError(400, 'Every member needs an identifier and a vendor');
  }
  const unique = new Map(refs.map((ref) => [keyOf(ref), ref]));
  if (unique.size < 2) {
    throw serviceError(400, 'Select at least two different transactions to merge');
  }
  if (unique.size > MAX_MEMBERS) {
    throw serviceError(400, `A merge can include at most ${MAX_MEMBERS} transactions`);
  }
  return [...unique.values()];
}

async function loadMemberRows(client, refs) {
  const rows = [];
  for (const ref of refs) {
    const result = await client.query(
      `
        SELECT
          t.identifier, t.vendor, t.name, t.merchant_name, t.price, t.date, t.type, t.status,
          t.account_number, t.category_definition_id, t.category_type,
          EXISTS (
            SELECT 1 FROM transaction_merge_members m
            WHERE m.transaction_identifier = t.identifier AND m.transaction_vendor = t.vendor
          ) AS is_member,
          EXISTS (
            SELECT 1 FROM transaction_merges tm
            WHERE tm.representative_identifier = t.identifier AND tm.representative_vendor = t.vendor
          ) AS is_representative
        FROM transactions t
        WHERE t.identifier = $1 AND t.vendor = $2
      `,
      [ref.identifier, ref.vendor],
    );
    if (result.rows.length === 0) {
      throw serviceError(404, 'One of the selected transactions no longer exists');
    }
    rows.push({ ...result.rows[0], price: Number(result.rows[0].price) || 0 });
  }
  return rows;
}

function validateMemberRows(rows) {
  // Sync rewrites pending rows when the charge posts, so only settled rows can merge.
  if (rows.some((row) => row.status !== 'completed')) {
    throw serviceError(400, 'Pending transactions cannot be merged; wait until they post');
  }
  if (rows.some((row) => Number(row.is_member) || Number(row.is_representative))) {
    throw serviceError(409, 'One of the selected transactions is already part of a merge');
  }
  const hasIncome = rows.some((row) => row.price > 0);
  const hasExpense = rows.some((row) => row.price < 0);
  if (hasIncome && hasExpense) {
    throw serviceError(400, 'Income and expenses cannot be merged together');
  }
}

function roundCurrency(value) {
  return Math.round(value * 100) / 100;
}

async function resolveCategory(client, categoryDefinitionId, rows) {
  if (categoryDefinitionId !== undefined && categoryDefinitionId !== null && categoryDefinitionId !== '') {
    const id = Number(categoryDefinitionId);
    const result = await client.query(
      'SELECT id, category_type FROM category_definitions WHERE id = $1',
      [id],
    );
    if (result.rows.length === 0) {
      throw serviceError(400, `Category definition ${categoryDefinitionId} not found`);
    }
    return { id: result.rows[0].id, categoryType: result.rows[0].category_type };
  }
  const categorized = rows.find((row) => row.category_definition_id);
  return {
    id: categorized?.category_definition_id ?? null,
    categoryType: categorized?.category_type ?? rows[0].category_type ?? null,
  };
}

async function insertCombinedRow(client, rows, payload) {
  const identifier = `merged_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
  const earliestDate = rows.map((row) => String(row.date)).sort()[0];
  const date = typeof payload.date === 'string' && payload.date.trim() ? payload.date.trim() : earliestDate;
  const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : rows[0].name;
  const accountNumbers = new Set(rows.map((row) => row.account_number || null));
  const category = await resolveCategory(client, payload.categoryDefinitionId, rows);

  await client.query(
    `
      INSERT INTO transactions (
        identifier, vendor, date, name, merchant_name, price, type, status,
        account_number, category_definition_id, category_type,
        auto_categorized, confidence_score, processed_date, transaction_datetime, processed_datetime
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'completed', $8, $9, $10, 0, 1.0, $3, $3, $3)
    `,
    [
      identifier,
      MERGED_VENDOR,
      date,
      name,
      rows[0].merchant_name || null,
      roundCurrency(rows.reduce((sum, row) => sum + row.price, 0)),
      rows[0].type || 'normal',
      accountNumbers.size === 1 ? [...accountNumbers][0] : null,
      category.id,
      category.categoryType,
    ],
  );
  return { identifier, vendor: MERGED_VENDOR };
}

async function withTransaction(work) {
  const client = await database.getClient();
  let active = false;
  try {
    await client.query('BEGIN IMMEDIATE');
    active = true;
    const result = await work(client);
    await client.query('COMMIT');
    active = false;
    return result;
  } catch (error) {
    if (active) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Keep the original error.
      }
    }
    throw error;
  } finally {
    client.release?.();
  }
}

async function createMerge(payload = {}) {
  const kind = payload.kind;
  if (!MERGE_KINDS.has(kind)) {
    throw serviceError(400, 'kind must be "duplicate" or "combine"');
  }
  const refs = parseMembers(payload.members);
  let keepRef = null;
  if (kind === 'duplicate') {
    keepRef = payload.keep ? normalizeRef(payload.keep) : refs[0];
    if (!keepRef || !refs.some((ref) => keyOf(ref) === keyOf(keepRef))) {
      throw serviceError(400, 'The transaction to keep must be one of the selected transactions');
    }
  }

  const result = await withTransaction(async (client) => {
    const rows = await loadMemberRows(client, refs);
    validateMemberRows(rows);

    const representative = kind === 'duplicate'
      ? keepRef
      : await insertCombinedRow(client, rows, payload);
    const hidden = kind === 'duplicate'
      ? refs.filter((ref) => keyOf(ref) !== keyOf(keepRef))
      : refs;

    const inserted = await client.query(
      `
        INSERT INTO transaction_merges (kind, representative_identifier, representative_vendor)
        VALUES ($1, $2, $3)
        RETURNING id
      `,
      [kind, representative.identifier, representative.vendor],
    );
    const mergeId = inserted.rows[0].id;
    for (const ref of hidden) {
      await client.query(
        `
          INSERT INTO transaction_merge_members (merge_id, transaction_identifier, transaction_vendor)
          VALUES ($1, $2, $3)
        `,
        [mergeId, ref.identifier, ref.vendor],
      );
    }
    return { id: mergeId, kind, representative, hiddenCount: hidden.length };
  });

  clearAllTtlCaches();
  return result;
}

async function deleteMerge(mergeId) {
  const id = Number(mergeId);
  if (!Number.isInteger(id) || id <= 0) {
    throw serviceError(400, 'Invalid merge id');
  }

  await withTransaction(async (client) => {
    const found = await client.query(
      'SELECT id, kind, representative_identifier, representative_vendor FROM transaction_merges WHERE id = $1',
      [id],
    );
    if (found.rows.length === 0) {
      throw serviceError(404, 'Merge not found');
    }
    const merge = found.rows[0];
    if (merge.kind === 'combine' && merge.representative_vendor === MERGED_VENDOR) {
      // Deleting the combined row cascades to its merge and members.
      await client.query(
        'DELETE FROM transactions WHERE identifier = $1 AND vendor = $2',
        [merge.representative_identifier, merge.representative_vendor],
      );
    }
    await client.query('DELETE FROM transaction_merges WHERE id = $1', [id]);
  });

  clearAllTtlCaches();
  return { success: true };
}

async function getMergeForTransaction(transactionId) {
  const ref = normalizeRef(transactionId);
  if (!ref) {
    throw serviceError(400, 'Invalid transaction identifier');
  }

  const found = await database.query(
    `
      SELECT tm.id, tm.kind, tm.representative_identifier, tm.representative_vendor, tm.created_at
      FROM transaction_merges tm
      WHERE (tm.representative_identifier = $1 AND tm.representative_vendor = $2)
         OR tm.id = (
           SELECT m.merge_id FROM transaction_merge_members m
           WHERE m.transaction_identifier = $1 AND m.transaction_vendor = $2
         )
      LIMIT 1
    `,
    [ref.identifier, ref.vendor],
  );
  if (found.rows.length === 0) {
    return { merge: null };
  }

  const merge = found.rows[0];
  const members = await database.query(
    `
      SELECT t.identifier, t.vendor, t.name, t.price, t.date, t.account_number
      FROM transaction_merge_members m
      JOIN transactions t ON t.identifier = m.transaction_identifier AND t.vendor = m.transaction_vendor
      WHERE m.merge_id = $1
      ORDER BY t.date ASC, t.identifier ASC
    `,
    [merge.id],
  );

  return {
    merge: {
      id: merge.id,
      kind: merge.kind,
      createdAt: merge.created_at,
      representative: {
        identifier: merge.representative_identifier,
        vendor: merge.representative_vendor,
      },
      members: members.rows.map((row) => ({ ...row, price: Number(row.price) || 0 })),
    },
  };
}

module.exports = {
  MERGED_VENDOR,
  createMerge,
  deleteMerge,
  getMergeForTransaction,
  __setDatabase,
  __resetDatabase,
};
