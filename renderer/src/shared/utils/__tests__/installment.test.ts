import { describe, expect, it } from 'vitest';
import { parseInstallment } from '../installment';

describe('parseInstallment', () => {
  it('reads the Hebrew card memo', () => {
    expect(parseInstallment({ memo: 'תשלום 1 מתוך 18', type: 'installments' })).toEqual({ number: 1, total: 18 });
    expect(parseInstallment({ memo: 'תשלום 3 מתוך 4' })).toEqual({ number: 3, total: 4 });
  });

  it('reads English forms', () => {
    expect(parseInstallment({ memo: 'Payment 2 of 6' })).toEqual({ number: 2, total: 6 });
    expect(parseInstallment({ memo: 'installment 5/12' })).toEqual({ number: 5, total: 12 });
  });

  it('reads the first two numbers of a memo on an installments-type charge', () => {
    expect(parseInstallment({ memo: '2 / 10', type: 'installments' })).toEqual({ number: 2, total: 10 });
  });

  it('ignores ordinary memos and impossible plans', () => {
    expect(parseInstallment({ memo: 'Order 123 of 2026' })).toBeNull();
    expect(parseInstallment({ memo: '12 45', type: 'normal' })).toBeNull();
    expect(parseInstallment({ memo: 'תשלום 5 מתוך 3' })).toBeNull();
    expect(parseInstallment({ memo: 'תשלום 1 מתוך 1' })).toBeNull();
    expect(parseInstallment({ memo: null, type: 'installments' })).toBeNull();
  });
});
