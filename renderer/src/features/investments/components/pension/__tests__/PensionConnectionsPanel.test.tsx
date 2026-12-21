import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PensionConnectionsPanel from '../PensionConnectionsPanel';

const { getMock, postMock, deleteMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(),
  deleteMock: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key} ${JSON.stringify(options)}` : key),
    i18n: { language: 'en' },
  }),
}));

vi.mock('@/lib/api-client', () => ({
  apiClient: {
    get: (...args: unknown[]) => getMock(...args),
    post: (...args: unknown[]) => postMock(...args),
    delete: (...args: unknown[]) => deleteMock(...args),
  },
}));

vi.mock('@app/contexts/FinancePrivacyContext', () => ({
  useFinancePrivacy: () => ({ formatCurrency: (value: number) => `₪${value}` }),
}));

const providers = [
  { id: 'haphoenix', nameHe: 'הפניקס', nameEn: 'The Phoenix', needsPhoneNumber: true },
  { id: 'migdal', nameHe: 'מגדל', nameEn: 'Migdal', needsPhoneNumber: false },
];

describe('PensionConnectionsPanel', () => {
  let connections: unknown[];

  beforeEach(() => {
    vi.clearAllMocks();
    connections = [];
    getMock.mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      data: url.endsWith('/providers') ? providers : connections,
    }));
  });

  it('connects a provider, verifies by SMS and runs the first sync', async () => {
    const onSynced = vi.fn();
    postMock.mockImplementation(async (url: string) => {
      if (url === '/api/pension/connections') {
        connections = [{ id: 5, provider: 'haphoenix', nickname: null, verified: false, lastSyncAt: null, lastSyncStatus: null, lastSyncError: null, policies: [] }];
        return { ok: true, status: 201, data: connections[0] };
      }
      if (url.endsWith('/verification')) return { ok: true, status: 200, data: { sessionId: 'session-1' } };
      if (url.endsWith('/verification/confirm')) return { ok: true, status: 200, data: { verified: true } };
      if (url.endsWith('/sync')) return { ok: true, status: 200, data: { funds: [{}, {}] } };
      throw new Error(`unexpected ${url}`);
    });
    render(<PensionConnectionsPanel onSynced={onSynced} />);

    expect(await screen.findByText('empty')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'connect' }));

    fireEvent.mouseDown(screen.getByRole('combobox'));
    fireEvent.click(await screen.findByRole('option', { name: 'The Phoenix' }));
    fireEvent.change(screen.getByTestId('pension-id'), { target: { value: '000000018' } });
    fireEvent.click(screen.getByRole('button', { name: 'continue' }));

    await waitFor(() => expect(postMock).toHaveBeenCalledWith('/api/pension/connections', {
      provider: 'haphoenix', idNumber: '000000018', nickname: '',
    }));

    fireEvent.change(await screen.findByTestId('pension-phone'), { target: { value: '050-0000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'actions.sendCode' }));
    fireEvent.change(await screen.findByTestId('pension-code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'actions.verify' }));

    await waitFor(() => expect(postMock).toHaveBeenCalledWith('/api/pension/connections/5/sync', {}, { timeoutMs: 120000 }));
    expect(postMock).toHaveBeenCalledWith('/api/pension/connections/5/verification', { phoneNumber: '050-0000000' });
    expect(postMock).toHaveBeenCalledWith('/api/pension/connections/5/verification/confirm', { sessionId: 'session-1', code: '123456' });
    expect(await screen.findByText('synced {"count":2}')).toBeInTheDocument();
    expect(onSynced).toHaveBeenCalled();
  });

  it('shows synced funds and flags connections that need verification', async () => {
    connections = [{
      id: 7, provider: 'migdal', nickname: 'Gemel', verified: true, lastSyncAt: '2026-01-15T09:00:00.000Z',
      lastSyncStatus: 'verification_required', lastSyncError: 'verification_required',
      policies: [{ policyId: 'P-1', accountId: 3, accountName: 'Migdal gemel', productType: 'gemel', fundName: 'Gemel', lastBalance: 25000, lastBalanceDate: '2026-01-01' }],
    }];
    postMock.mockResolvedValue({ ok: false, status: 409, data: { code: 'verification_required' } });
    render(<PensionConnectionsPanel />);

    const row = (await screen.findByText('Migdal · Gemel')).closest('div') as HTMLElement;
    expect(within(row.parentElement as HTMLElement).getByText('status.needsVerification')).toBeInTheDocument();
    expect(screen.getByText(/Migdal gemel/)).toBeInTheDocument();
    expect(screen.getByText('₪25000 (2026-01-01)')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'actions.sync' }));
    expect(await screen.findByText('errors.verification_required')).toBeInTheDocument();
  });
});
