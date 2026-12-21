import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ActivityPage from '../pages/ActivityPage';

const get = vi.fn();
const post = vi.fn();
const onboarding = vi.hoisted(() => ({
  status: null as any,
  getPageAccessStatus: vi.fn(),
}));

vi.mock('@renderer/lib/api-client', () => ({
  apiClient: {
    get: (...args: unknown[]) => get(...args),
    post: (...args: unknown[]) => post(...args),
  },
}));

vi.mock('@app/contexts/FinancePrivacyContext', () => ({
  useFinancePrivacy: () => ({
    formatCurrency: (value: number) => `₪${Math.round(Math.abs(value)).toLocaleString('en-US')}`,
  }),
}));

vi.mock('@app/contexts/OnboardingContext', () => ({
  useOnboarding: () => onboarding,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string, options?: Record<string, unknown> | string) => (
      typeof options === 'string' ? options : options?.defaultValue || key
    ),
  }),
}));

const response = {
  ok: true,
  data: {
    transactions: [
      {
        identifier: 'income-1',
        vendor: 'acme-payroll',
        name: 'Salary',
        category_name: 'Salary',
        category_type: 'income',
        price: 12_000,
        date: '2026-08-31T08:00:00.000Z',
      },
      {
        identifier: 'expense-1',
        vendor: 'corner-cafe',
        institution_name_he: 'כרטיס לדוגמה',
        institution_name_en: 'Example Card',
        name: 'Corner Café',
        category_name: 'מסעדות',
        category_name_en: 'Dining',
        category_type: 'expense',
        price: -48,
        date: '2026-08-31T10:00:00.000Z',
      },
      {
        identifier: 'investment-return-1',
        vendor: 'brokerage',
        name: 'Investment return',
        category_name: 'Investments',
        category_type: 'investment',
        price: 10_000,
        date: '2026-08-30T10:00:00.000Z',
      },
    ],
  },
};

describe('ActivityPage', () => {
  beforeEach(() => {
    get.mockReset();
    get.mockResolvedValue(response);
    post.mockReset();
    onboarding.status = {
      isComplete: true,
      completedSteps: {
        profile: true,
        bankAccount: true,
        creditCard: true,
        firstScrape: true,
        explored: true,
      },
      stats: {
        accountCount: 2,
        bankAccountCount: 1,
        creditCardCount: 1,
        transactionCount: 3,
        lastScrapeDate: '2026-08-31T10:00:00.000Z',
        hasProfile: true,
      },
      suggestedAction: null,
    };
    onboarding.getPageAccessStatus.mockReset();
    onboarding.getPageAccessStatus.mockReturnValue({
      isLocked: false,
      requiredStep: '',
      reason: '',
    });
  });

  it('loads a ledger and opens an existing transaction detail flow', async () => {
    const onOpen = vi.fn();
    window.addEventListener('openTransactionDetail', onOpen);

    render(<ActivityPage />);

    expect(await screen.findByRole('heading', { name: 'Activity' })).toBeInTheDocument();
    expect((await screen.findAllByText('Salary')).length).toBeGreaterThan(0);
    expect(screen.getByText('Corner Café')).toBeInTheDocument();
    expect(screen.getAllByText('₪12,000').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByText('Corner Café'));

    expect(onOpen).toHaveBeenCalledOnce();
    expect((onOpen.mock.calls[0][0] as CustomEvent).detail).toEqual({
      identifier: 'expense-1',
      vendor: 'corner-cafe',
    });

    window.removeEventListener('openTransactionDetail', onOpen);
  });

  it('shows readable bank/card and category names, falling back to the vendor code', async () => {
    render(<ActivityPage />);

    expect(await screen.findByText('Example Card')).toBeInTheDocument();
    expect(screen.queryByText('corner-cafe')).not.toBeInTheDocument();
    expect(screen.getByText('Dining')).toBeInTheDocument();
    expect(screen.queryByText('מסעדות')).not.toBeInTheDocument();
    // No institution match: keep showing the stored vendor code.
    expect(screen.getByText('acme-payroll')).toBeInTheDocument();
  });

  it('filters the visible ledger and sends text searches to the existing API', async () => {
    render(<ActivityPage />);

    expect(await screen.findByText('Corner Café')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Income'));
    expect(screen.queryByText('Corner Café')).not.toBeInTheDocument();
    expect(screen.getAllByText('Salary').length).toBeGreaterThan(0);

    fireEvent.change(screen.getByPlaceholderText('Search merchant, category, note…'), {
      target: { value: 'coffee' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));

    await waitFor(() => {
      expect(get).toHaveBeenLastCalledWith('/api/transactions/search', {
        params: { query: 'coffee', limit: 80 },
        cacheMode: 'no-store',
      });
    });
  });

  it('preserves the cash-flow direction of positive investment activity', async () => {
    render(<ActivityPage />);

    const investmentReturn = await screen.findByText('Investment return');
    expect(investmentReturn.closest('li')).toHaveTextContent('+₪10,000');

    fireEvent.click(screen.getByRole('button', { name: 'Investments' }));
    expect(screen.getByText('Investment return')).toBeInTheDocument();
    expect(screen.queryByText('Salary')).not.toBeInTheDocument();
    expect(screen.queryByText('Corner Café')).not.toBeInTheDocument();
  });

  it('keeps the newest search result when requests resolve out of order', async () => {
    let resolveInitial!: (value: typeof response) => void;
    const initialRequest = new Promise<typeof response>((resolve) => {
      resolveInitial = resolve;
    });
    const searchResponse = {
      ok: true,
      data: {
        transactions: [{
          identifier: 'search-1',
          vendor: 'coffee-shop',
          name: 'Newest coffee result',
          category_type: 'expense',
          price: -17,
          date: '2026-09-01T08:00:00.000Z',
        }],
      },
    };
    get.mockReset();
    get.mockReturnValueOnce(initialRequest).mockResolvedValueOnce(searchResponse);

    render(<ActivityPage />);
    fireEvent.change(screen.getByPlaceholderText('Search merchant, category, note…'), {
      target: { value: 'coffee' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));

    expect(await screen.findByText('Newest coffee result')).toBeInTheDocument();

    await act(async () => {
      resolveInitial(response);
      await initialRequest;
    });

    expect(screen.getByText('Newest coffee result')).toBeInTheDocument();
    expect(screen.queryByText('Salary')).not.toBeInTheDocument();
  });

  it('merges two selected rows as a duplicate, keeping the chosen row', async () => {
    get.mockResolvedValue({
      ok: true,
      data: {
        transactions: [
          { identifier: 'synced-1', vendor: 'example-card', name: 'Dentist', category_type: 'expense', price: -250, date: '2026-08-30T21:00:00.000Z', status: 'completed' },
          { identifier: 'manual-1', vendor: 'manual_expense', name: 'Dentist visit', category_type: 'expense', price: -250, date: '2026-08-31T08:00:00.000Z', status: 'completed' },
          { identifier: 'pending-1', vendor: 'example-card', name: 'Bakery', category_type: 'expense', price: -30, date: '2026-08-31T09:00:00.000Z', status: 'pending' },
          { identifier: 'kept-1', vendor: 'example-card', name: 'Sofa', category_type: 'expense', price: -900, date: '2026-08-29T09:00:00.000Z', status: 'completed', merge_id: 4 },
        ],
      },
    });
    post.mockResolvedValue({ ok: true, data: { id: 9 } });
    const refresh = vi.fn();
    window.addEventListener('dataRefresh', refresh);

    render(<ActivityPage />);
    expect(await screen.findByText('Dentist')).toBeInTheDocument();
    expect(screen.getByText('Merged')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    const rowCheckbox = (name: string) => within(screen.getByText(name).closest('li') as HTMLElement).getByRole('checkbox');
    expect(rowCheckbox('Bakery')).toBeDisabled();
    expect(rowCheckbox('Sofa')).toBeDisabled();
    expect(rowCheckbox('Dentist')).toBeEnabled();
    const mergeButton = screen.getByRole('button', { name: 'Merge…' });
    expect(mergeButton).toBeDisabled();

    fireEvent.click(screen.getByText('Dentist visit'));
    fireEvent.click(screen.getByText('Dentist'));
    expect(mergeButton).toBeEnabled();
    fireEvent.click(mergeButton);

    expect(await screen.findByText('Merge {{count}} transactions')).toBeInTheDocument();
    // Radios follow selection order: the manual entry first, the synced row second.
    fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('radio')[1]);
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));

    await waitFor(() => expect(post).toHaveBeenCalledOnce());
    expect(post).toHaveBeenCalledWith('/api/transactions/merges', {
      kind: 'duplicate',
      members: [
        { identifier: 'manual-1', vendor: 'manual_expense' },
        { identifier: 'synced-1', vendor: 'example-card' },
      ],
      keep: expect.objectContaining({ identifier: 'synced-1', vendor: 'example-card' }),
    });
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    window.removeEventListener('dataRefresh', refresh);
  });

  it('refuses to merge income with expenses', async () => {
    get.mockResolvedValue({
      ok: true,
      data: {
        transactions: [
          { identifier: 'refund-1', vendor: 'example-card', name: 'Refund', category_type: 'income', price: 80, date: '2026-08-30T21:00:00.000Z', status: 'completed' },
          { identifier: 'buy-1', vendor: 'example-card', name: 'Shoes', category_type: 'expense', price: -80, date: '2026-08-29T21:00:00.000Z', status: 'completed' },
        ],
      },
    });

    render(<ActivityPage />);
    expect(await screen.findByText('Shoes')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    fireEvent.click(screen.getByText('Refund'));
    fireEvent.click(screen.getByText('Shoes'));

    expect(screen.getByText('Income and expenses cannot be merged together.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Merge…' })).toBeDisabled();
  });

  it('blocks direct navigation before the first account sync', async () => {
    onboarding.status = {
      ...onboarding.status,
      isComplete: false,
      completedSteps: {
        ...onboarding.status.completedSteps,
        firstScrape: false,
      },
    };
    onboarding.getPageAccessStatus.mockReturnValue({
      isLocked: true,
      requiredStep: 'firstScrape',
      reason: 'Complete your first transaction scrape to unlock this page',
    });

    render(<ActivityPage />);

    expect(await screen.findByText('Activity ledger')).toBeInTheDocument();
    expect(get).not.toHaveBeenCalled();
  });
});
