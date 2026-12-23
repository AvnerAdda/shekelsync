export interface InstallmentInfo {
  number: number;
  total: number;
}

export interface InstallmentFields {
  memo?: string | null;
  type?: string | null;
}

const MAX_INSTALLMENTS = 72;
// "תשלום 3 מתוך 18", "Payment 3 of 18", "installment 3/18" (statement imports write the Hebrew form).
const INSTALLMENT_MEMO = /(?:תשלום|payment|installment)\s*(\d{1,3})\s*(?:מתוך|מ-|of|\/)\s*(\d{1,3})/i;

function toInstallment(numberText?: string, totalText?: string): InstallmentInfo | null {
  const number = Number(numberText);
  const total = Number(totalText);
  if (!Number.isInteger(number) || !Number.isInteger(total)) return null;
  if (number < 1 || total < 2 || number > total || total > MAX_INSTALLMENTS) return null;
  return { number, total };
}

/**
 * Reads "payment N of M" from a card installment charge. Card scrapers tag these with
 * type "installments" and put the plan in the memo; like them, read the first two numbers.
 * Without that type, only an explicit "תשלום N מתוך M" style memo counts.
 */
export function parseInstallment(transaction: InstallmentFields | null | undefined): InstallmentInfo | null {
  const memo = String(transaction?.memo ?? '');
  if (!memo) return null;
  const explicit = memo.match(INSTALLMENT_MEMO);
  if (explicit) return toInstallment(explicit[1], explicit[2]);
  if (transaction?.type !== 'installments') return null;
  const numbers = memo.match(/\d+/g);
  return numbers && numbers.length >= 2 ? toInstallment(numbers[0], numbers[1]) : null;
}
