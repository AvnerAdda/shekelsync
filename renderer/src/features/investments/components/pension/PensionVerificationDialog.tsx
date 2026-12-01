import React, { useEffect, useState } from 'react';
import {
  Alert,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { useTranslation } from 'react-i18next';
import { apiClient } from '@/lib/api-client';

interface ErrorBody {
  error?: string;
  code?: string | null;
  attemptsRemaining?: number;
}

const KNOWN_ERROR_CODES = new Set([
  'invalid_phone_number',
  'invalid_credentials',
  'invalid_code',
  'code_rejected',
  'too_many_attempts',
  'session_expired',
  'session_not_found',
  'provider_unavailable',
  'provider_changed',
  'account_blocked',
]);
const RESTART_CODES = new Set(['too_many_attempts', 'session_expired', 'session_not_found']);

export interface PensionVerificationDialogProps {
  open: boolean;
  connectionId: number | null;
  providerName: string;
  needsPhoneNumber: boolean;
  onClose: () => void;
  onVerified: () => void;
}

export function PensionVerificationDialog({
  open,
  connectionId,
  providerName,
  needsPhoneNumber,
  onClose,
  onVerified,
}: PensionVerificationDialogProps) {
  const { t } = useTranslation('translation', { keyPrefix: 'accountsModal.pension.verify' });
  const [step, setStep] = useState<'phone' | 'code'>('phone');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [code, setCode] = useState('');
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setStep('phone');
    setCode('');
    setSessionId(null);
    setError(null);
    setBusy(false);
  }, [open, connectionId]);

  const describe = (body: ErrorBody | undefined) => {
    const errorCode = body?.code || '';
    return KNOWN_ERROR_CODES.has(errorCode)
      ? t(`errors.${errorCode}`, { count: body?.attemptsRemaining ?? 0 })
      : t('errors.generic');
  };

  const sendCode = async () => {
    if (!connectionId || busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await apiClient.post<{ sessionId: string } | ErrorBody>(
        `/api/pension/connections/${connectionId}/verification`,
        needsPhoneNumber ? { phoneNumber } : {},
      );
      if (!response.ok) {
        setError(describe(response.data as ErrorBody));
        return;
      }
      setSessionId((response.data as { sessionId: string }).sessionId);
      setCode('');
      setStep('code');
    } catch {
      setError(t('errors.generic'));
    } finally {
      setBusy(false);
    }
  };

  const verify = async () => {
    if (!connectionId || !sessionId || busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await apiClient.post<{ verified: boolean } | ErrorBody>(
        `/api/pension/connections/${connectionId}/verification/confirm`,
        { sessionId, code },
      );
      if (!response.ok) {
        const body = response.data as ErrorBody;
        setError(describe(body));
        if (RESTART_CODES.has(body?.code || '')) {
          setSessionId(null);
          setStep('phone');
        }
        return;
      }
      onVerified();
    } catch {
      setError(t('errors.generic'));
    } finally {
      setBusy(false);
    }
  };

  const canSend = !needsPhoneNumber || phoneNumber.replace(/\D/g, '').length >= 9;
  const canVerify = /^\d{4,8}$/.test(code.replace(/\s+/g, ''));

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} maxWidth="xs" fullWidth>
      <DialogTitle>{t('title', { provider: providerName })}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 0.5 }}>
          <Typography variant="body2">{t('intro')}</Typography>
          {step === 'phone' ? (
            needsPhoneNumber ? (
              <TextField
                label={t('phoneLabel')}
                placeholder="050-0000000"
                helperText={t('phoneHelper')}
                value={phoneNumber}
                onChange={(event) => setPhoneNumber(event.target.value)}
                type="tel"
                autoComplete="tel"
                autoFocus
                fullWidth
                disabled={busy}
                slotProps={{ htmlInput: { dir: 'ltr', 'data-testid': 'pension-phone' } }}
              />
            ) : (
              <Typography variant="body2" color="text.secondary">{t('registeredPhone')}</Typography>
            )
          ) : (
            <TextField
              label={t('codeLabel')}
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/[^\d\s]/g, ''))}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && canVerify) {
                  event.preventDefault();
                  void verify();
                }
              }}
              autoComplete="one-time-code"
              autoFocus
              fullWidth
              disabled={busy}
              slotProps={{ htmlInput: { dir: 'ltr', inputMode: 'numeric', maxLength: 10, 'data-testid': 'pension-code' } }}
            />
          )}
          {error ? <Alert severity="error">{error}</Alert> : null}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('actions.later')}</Button>
        {step === 'code' ? <Button onClick={() => void sendCode()} disabled={busy}>{t('actions.resend')}</Button> : null}
        <Button
          variant="contained"
          onClick={() => void (step === 'phone' ? sendCode() : verify())}
          disabled={busy || (step === 'phone' ? !canSend : !canVerify)}
          startIcon={busy ? <CircularProgress size={16} color="inherit" /> : undefined}
        >
          {step === 'phone' ? t('actions.sendCode') : t('actions.verify')}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

export default PensionVerificationDialog;
