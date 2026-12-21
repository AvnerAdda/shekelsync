import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  IconButton,
  InputLabel,
  MenuItem,
  Select,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import SyncIcon from '@mui/icons-material/Sync';
import DeleteIcon from '@mui/icons-material/Delete';
import PhonelinkLockIcon from '@mui/icons-material/PhonelinkLock';
import AddIcon from '@mui/icons-material/Add';
import { useTranslation } from 'react-i18next';
import { apiClient } from '@/lib/api-client';
import { useFinancePrivacy } from '@app/contexts/FinancePrivacyContext';
import PensionVerificationDialog from './PensionVerificationDialog';

interface ProviderInfo {
  id: string;
  nameHe: string;
  nameEn: string;
  needsPhoneNumber: boolean;
}

interface PolicyLink {
  policyId: string;
  accountId: number | null;
  accountName: string | null;
  productType: string | null;
  fundName: string | null;
  lastBalance: number | null;
  lastBalanceDate: string | null;
}

interface Connection {
  id: number;
  provider: string;
  nickname: string | null;
  verified: boolean;
  lastSyncAt: string | null;
  lastSyncStatus: 'success' | 'failed' | 'verification_required' | null;
  lastSyncError: string | null;
  policies: PolicyLink[];
}

interface ErrorBody {
  error?: string;
  code?: string | null;
}

const SYNC_TIMEOUT_MS = 120_000;
const KNOWN_ERRORS = new Set([
  'invalid_id_number',
  'unknown_provider',
  'verification_required',
  'provider_unavailable',
  'provider_changed',
  'account_blocked',
  'invalid_credentials',
]);

export interface PensionConnectionsPanelProps {
  /** Called after a sync wrote balances, so the caller can reload investment accounts. */
  onSynced?: () => void;
}

export function PensionConnectionsPanel({ onSynced }: PensionConnectionsPanelProps) {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'accountsModal.pension' });
  const { formatCurrency } = useFinancePrivacy();
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ provider: '', idNumber: '', nickname: '' });
  const [verifying, setVerifying] = useState<Connection | null>(null);

  const providerInfo = (id: string) => providers.find((provider) => provider.id === id);
  const providerName = (id: string) => {
    const info = providerInfo(id);
    if (!info) return id;
    return i18n.language === 'he' ? info.nameHe : info.nameEn;
  };
  const describe = (body: ErrorBody | undefined) => {
    const code = body?.code || '';
    return KNOWN_ERRORS.has(code) ? t(`errors.${code}`) : t('errors.generic');
  };

  const load = useCallback(async () => {
    try {
      const [providersResponse, connectionsResponse] = await Promise.all([
        apiClient.get<ProviderInfo[]>('/api/pension/providers'),
        apiClient.get<Connection[]>('/api/pension/connections', { cacheMode: 'no-store' }),
      ]);
      if (providersResponse.ok) setProviders(providersResponse.data);
      if (connectionsResponse.ok) setConnections(connectionsResponse.data);
    } catch {
      setError(t('errors.generic'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const sync = async (connection: Connection) => {
    setBusyId(connection.id);
    setError(null);
    setNotice(null);
    try {
      const response = await apiClient.post<{ funds: unknown[] } | ErrorBody>(
        `/api/pension/connections/${connection.id}/sync`,
        {},
        { timeoutMs: SYNC_TIMEOUT_MS },
      );
      if (!response.ok) {
        setError(describe(response.data as ErrorBody));
      } else {
        setNotice(t('synced', { count: (response.data as { funds: unknown[] }).funds.length }));
        onSynced?.();
        window.dispatchEvent(new CustomEvent('dataRefresh'));
      }
    } catch {
      setError(t('errors.generic'));
    } finally {
      setBusyId(null);
      await load();
    }
  };

  const remove = async (connection: Connection) => {
    if (!window.confirm(t('confirmRemove', { provider: providerName(connection.provider) }))) return;
    setBusyId(connection.id);
    try {
      await apiClient.delete(`/api/pension/connections/${connection.id}`);
    } finally {
      setBusyId(null);
      await load();
    }
  };

  const create = async () => {
    setError(null);
    const response = await apiClient.post<Connection | ErrorBody>('/api/pension/connections', form);
    if (!response.ok) {
      setError(describe(response.data as ErrorBody));
      return;
    }
    setAdding(false);
    setForm({ provider: '', idNumber: '', nickname: '' });
    await load();
    setVerifying(response.data as Connection);
  };

  const statusChip = (connection: Connection) => {
    if (!connection.verified || connection.lastSyncStatus === 'verification_required') {
      return <Chip size="small" color="warning" variant="outlined" label={t('status.needsVerification')} />;
    }
    if (connection.lastSyncStatus === 'failed') {
      return <Chip size="small" color="error" variant="outlined" label={t('status.failed')} />;
    }
    if (connection.lastSyncAt) {
      return (
        <Chip
          size="small"
          color="success"
          variant="outlined"
          label={t('status.synced', { date: new Date(connection.lastSyncAt).toLocaleDateString() })}
        />
      );
    }
    return <Chip size="small" variant="outlined" label={t('status.notSynced')} />;
  };

  return (
    <Card sx={{ mb: 3, borderRadius: '12px', border: (theme) => `1px solid ${theme.palette.divider}` }}>
      <CardContent>
        <Stack direction="row" sx={{ mb: 1, alignItems: 'center', justifyContent: 'space-between' }}>
          <Box>
            <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>{t('title')}</Typography>
            <Typography variant="body2" color="text.secondary">{t('subtitle')}</Typography>
          </Box>
          <Button size="small" startIcon={<AddIcon />} onClick={() => setAdding(true)} disabled={providers.length === 0}>
            {t('connect')}
          </Button>
        </Stack>

        {loading ? <CircularProgress size={20} /> : null}
        {notice ? <Alert severity="success" sx={{ mb: 1 }} onClose={() => setNotice(null)}>{notice}</Alert> : null}
        {error ? <Alert severity="error" sx={{ mb: 1 }} onClose={() => setError(null)}>{error}</Alert> : null}

        <Stack spacing={1.5}>
          {connections.map((connection) => (
            <Box key={connection.id} sx={{ p: 1.5, borderRadius: 2, border: (theme) => `1px solid ${theme.palette.divider}` }}>
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                <Typography variant="body2" sx={{ fontWeight: 600, flexGrow: 1 }}>
                  {providerName(connection.provider)}
                  {connection.nickname ? ` · ${connection.nickname}` : ''}
                </Typography>
                {statusChip(connection)}
                <Tooltip title={t('actions.verify')}>
                  <span>
                    <IconButton
                      size="small"
                      color={connection.verified && connection.lastSyncStatus !== 'verification_required' ? 'default' : 'warning'}
                      onClick={() => setVerifying(connection)}
                      disabled={busyId === connection.id}
                      aria-label={t('actions.verify')}
                    >
                      <PhonelinkLockIcon fontSize="small" />
                    </IconButton>
                  </span>
                </Tooltip>
                <Tooltip title={t('actions.sync')}>
                  <span>
                    <IconButton
                      size="small"
                      color="primary"
                      onClick={() => void sync(connection)}
                      disabled={busyId === connection.id || !connection.verified}
                      aria-label={t('actions.sync')}
                    >
                      {busyId === connection.id ? <CircularProgress size={16} /> : <SyncIcon fontSize="small" />}
                    </IconButton>
                  </span>
                </Tooltip>
                <Tooltip title={t('actions.remove')}>
                  <span>
                    <IconButton
                      size="small"
                      color="error"
                      onClick={() => void remove(connection)}
                      disabled={busyId === connection.id}
                      aria-label={t('actions.remove')}
                    >
                      <DeleteIcon fontSize="small" />
                    </IconButton>
                  </span>
                </Tooltip>
              </Stack>
              {connection.policies.map((policy) => (
                <Stack key={policy.policyId} direction="row" sx={{ mt: 0.75, justifyContent: 'space-between' }}>
                  <Typography variant="body2" color="text.secondary">
                    {policy.accountName || policy.fundName || policy.policyId}
                    {policy.productType ? ` · ${t(`productTypes.${policy.productType}`, { defaultValue: policy.productType })}` : ''}
                  </Typography>
                  <Typography variant="body2" sx={{ direction: 'ltr' }}>
                    {policy.lastBalance === null ? '—' : formatCurrency(policy.lastBalance)}
                    {policy.lastBalanceDate ? ` (${policy.lastBalanceDate})` : ''}
                  </Typography>
                </Stack>
              ))}
            </Box>
          ))}
          {!loading && connections.length === 0 ? (
            <Typography variant="body2" color="text.secondary">{t('empty')}</Typography>
          ) : null}
        </Stack>
      </CardContent>

      <Dialog open={adding} onClose={() => setAdding(false)} maxWidth="xs" fullWidth>
        <DialogTitle>{t('connectTitle')}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 1 }}>
            <FormControl fullWidth size="small">
              <InputLabel>{t('provider')}</InputLabel>
              <Select
                label={t('provider')}
                value={form.provider}
                onChange={(event) => setForm((current) => ({ ...current, provider: String(event.target.value) }))}
                inputProps={{ 'data-testid': 'pension-provider' }}
              >
                {providers.map((provider) => (
                  <MenuItem key={provider.id} value={provider.id}>{providerName(provider.id)}</MenuItem>
                ))}
              </Select>
            </FormControl>
            <TextField
              size="small"
              label={t('idNumber')}
              helperText={t('idNumberHelper')}
              value={form.idNumber}
              onChange={(event) => setForm((current) => ({ ...current, idNumber: event.target.value }))}
              slotProps={{ htmlInput: { dir: 'ltr', inputMode: 'numeric', 'data-testid': 'pension-id' } }}
            />
            <TextField
              size="small"
              label={t('nickname')}
              value={form.nickname}
              onChange={(event) => setForm((current) => ({ ...current, nickname: event.target.value }))}
            />
            <Typography variant="caption" color="text.secondary">{t('privacyNote')}</Typography>
            {error ? <Alert severity="error">{error}</Alert> : null}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setAdding(false)}>{t('cancel')}</Button>
          <Button variant="contained" onClick={() => void create()} disabled={!form.provider || form.idNumber.replace(/\D/g, '').length < 5}>
            {t('continue')}
          </Button>
        </DialogActions>
      </Dialog>

      <PensionVerificationDialog
        open={Boolean(verifying)}
        connectionId={verifying?.id ?? null}
        providerName={verifying ? providerName(verifying.provider) : ''}
        needsPhoneNumber={verifying ? Boolean(providerInfo(verifying.provider)?.needsPhoneNumber) : false}
        onClose={() => setVerifying(null)}
        onVerified={() => {
          const verified = verifying;
          setVerifying(null);
          if (verified) void sync({ ...verified, verified: true });
        }}
      />
    </Card>
  );
}

export default PensionConnectionsPanel;
