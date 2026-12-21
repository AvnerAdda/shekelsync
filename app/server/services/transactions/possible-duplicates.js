const actualDatabase = require('../database.js');

let database = actualDatabase;
function __setDatabase(mock) {
  database = mock || actualDatabase;
}
function __resetDatabase() {
  database = actualDatabase;
}

const LOOKBACK_DAYS = 90;
const MANUAL_WINDOW_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PAIRS = 50;
// Card rows that carry only a day are stored at Israel midnight in UTC.
const DATE_ONLY_TIMES = new Set(['21:00:00', '22:00:00', '00:00:00']);

const isManual = (row) => String(row.vendor).startsWith('manual_');

function hasRealTime(datetime) {
  if (typeof datetime !== 'string' || datetime.length < 19) return false;
  return !DATE_ONLY_TIMES.has(datetime.slice(11, 19));
}

// Two signals strong enough to surface, so identical same-day purchases stay quiet:
// a manual entry mirroring a synced charge, or two synced rows of one account
// with the same name, amount and exact timestamp.
function isLikelyDuplicatePair(left, right) {
  if (isManual(left) !== isManual(right)) {
    return Math.abs(Date.parse(left.date) - Date.parse(right.date)) <= MANUAL_WINDOW_DAYS * DAY_MS;
  }
  if (isManual(left)) return false;
  return left.vendor === right.vendor
    && (left.account_number || '') === (right.account_number || '')
    && left.name === right.name
    && hasRealTime(left.transaction_datetime)
    && left.transaction_datetime === right.transaction_datetime;
}

async function detectPossibleDuplicates({ now = new Date() } = {}) {
  const since = new Date(now.getTime() - LOOKBACK_DAYS * DAY_MS).toISOString();
  const result = await database.query(
    `
      SELECT t.identifier, t.vendor, t.name, t.price, t.date, t.account_number, t.transaction_datetime
      FROM transactions t
      WHERE t.status = 'completed'
        AND t.date >= $1
        AND t.price <> 0
        AND t.vendor <> 'merged'
        AND COALESCE(t.is_pikadon_related, 0) = 0
        AND NOT EXISTS (
          SELECT 1 FROM excluded_transactions x
          WHERE x.transaction_identifier = t.identifier AND x.transaction_vendor = t.vendor
        )
        AND NOT EXISTS (
          SELECT 1 FROM transaction_merges tm
          WHERE tm.representative_identifier = t.identifier AND tm.representative_vendor = t.vendor
        )
      ORDER BY t.date ASC, t.vendor ASC, t.identifier ASC
    `,
    [since],
  );

  const byPrice = new Map();
  result.rows.forEach((row) => {
    const price = Number(row.price);
    const key = price.toFixed(2);
    if (!byPrice.has(key)) byPrice.set(key, []);
    byPrice.get(key).push({ ...row, price });
  });

  const pairs = [];
  const paired = new Set();
  for (const rows of byPrice.values()) {
    for (let i = 0; i < rows.length; i += 1) {
      for (let j = i + 1; j < rows.length; j += 1) {
        const left = rows[i];
        const right = rows[j];
        const leftKey = `${left.identifier}|${left.vendor}`;
        const rightKey = `${right.identifier}|${right.vendor}`;
        if (paired.has(leftKey) || paired.has(rightKey)) continue;
        if (!isLikelyDuplicatePair(left, right)) continue;
        paired.add(leftKey);
        paired.add(rightKey);
        // Keep the synced row by default; a manual entry is the likelier copy.
        const [keep, copy] = isManual(left) && !isManual(right) ? [right, left] : [left, right];
        pairs.push({ key: [leftKey, rightKey].sort().join('~'), keep, copy });
        if (pairs.length >= MAX_PAIRS) return pairs;
      }
    }
  }
  return pairs;
}

module.exports = {
  detectPossibleDuplicates,
  isLikelyDuplicatePair,
  __setDatabase,
  __resetDatabase,
};
