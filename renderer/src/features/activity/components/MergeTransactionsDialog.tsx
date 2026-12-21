import React, { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  Radio,
  RadioGroup,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material';
import { useTranslation } from 'react-i18next';
import { useFinancePrivacy } from '@app/contexts/FinancePrivacyContext';
import { apiClient } from '@renderer/lib/api-client';

export interface MergeCandidate {
  identifier: string;
  vendor: string;
  name?: string | null;
  memo?: string | null;
  price: number;
  date: string;
}

type MergeKind = 'duplicate' | 'combine';

export const OPEN_TRANSACTION_MERGE_EVENT = 'openTransactionMerge';

export interface OpenTransactionMergeDetail {
  kind?: MergeKind;
  transactions?: MergeCandidate[];
}

interface MergeTransactionsDialogProps {
  open: boolean;
  transactions: MergeCandidate[];
  initialKind?: MergeKind;
  onClose: () => void;
  onMerged: () => void;
}

const keyOf = (transaction: MergeCandidate) => `${transaction.identifier}|${transaction.vendor}`;

const toLocalDateInput = (value: string) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

// Stored dates are UTC instants; a day picked here means local midnight.
const localDateInputToIso = (value: string) => {
  const [year, month, day] = value.split('-').map(Number);
  return new Date(year, month - 1, day).toISOString();
};

const MergeTransactionsDialog: React.FC<MergeTransactionsDialogProps> = ({
  open,
  transactions,
  initialKind = 'duplicate',
  onClose,
  onMerged,
}) => {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'activity.merge' });
  const { formatCurrency } = useFinancePrivacy();
  const [kind, setKind] = useState<MergeKind>(initialKind);
  const [keepKey, setKeepKey] = useState('');
  const [name, setName] = useState('');
  const [date, setDate] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sortedByDate = useMemo(
    () => [...transactions].sort((a, b) => String(a.date).localeCompare(String(b.date))),
    [transactions],
  );
  const defaultDate = sortedByDate[0] ? toLocalDateInput(sortedByDate[0].date) : '';
  const total = transactions.reduce((sum, transaction) => sum + transaction.price, 0);
  const amountsDiffer = new Set(transactions.map((transaction) => transaction.price)).size > 1;

  useEffect(() => {
    if (!open) return;
    setKind(initialKind);
    setKeepKey(transactions[0] ? keyOf(transactions[0]) : '');
    setName(transactions[0]?.name || transactions[0]?.memo || '');
    setDate(defaultDate);
    setError(null);
    setSaving(false);
  }, [open, initialKind, transactions, defaultDate]);

  const formatDate = (value: string) => {
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return value;
    return new Intl.DateTimeFormat(i18n.language || undefined, { day: 'numeric', month: 'short', year: 'numeric' })
      .format(parsed);
  };

  const formatAmount = (value: number) => `${value > 0 ? '+' : value < 0 ? '-' : ''}${formatCurrency(Math.abs(value), {
    absolute: true,
    maximumFractionDigits: 2,
  })}`;

  const submit = async () => {
    setSaving(true);
    setError(null);
    const members = transactions.map(({ identifier, vendor }) => ({ identifier, vendor }));
    const body = kind === 'duplicate'
      ? { kind, members, keep: transactions.find((transaction) => keyOf(transaction) === keepKey) }
      : {
        kind,
        members,
        name: name.trim() || undefined,
        date: date && date !== defaultDate ? localDateInputToIso(date) : undefined,
      };
    const response = await apiClient.post<{ error?: string }>('/api/transactions/merges', body);
    setSaving(false);
    if (!response.ok) {
      setError(response.data?.error || t('failed', { defaultValue: 'These transactions could not be merged.' }));
      return;
    }
    window.dispatchEvent(new CustomEvent('dataRefresh'));
    onMerged();
  };

  return (
    <Dialog open={open} onClose={saving ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle>
        {t('title', { defaultValue: 'Merge {{count}} transactions', count: transactions.length })}
      </DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 0.5 }}>
          <ToggleButtonGroup
            exclusive
            fullWidth
            size="small"
            color="primary"
            value={kind}
            onChange={(_event, next: MergeKind | null) => next && setKind(next)}
          >
            <ToggleButton value="duplicate">{t('kindDuplicate', { defaultValue: 'Same charge twice' })}</ToggleButton>
            <ToggleButton value="combine">{t('kindCombine', { defaultValue: 'Combine into one' })}</ToggleButton>
          </ToggleButtonGroup>

          <Typography variant="body2" color="text.secondary">
            {kind === 'duplicate'
              ? t('kindDuplicateHint', {
                defaultValue: 'Keep one row and hide the others. Totals will count this charge once.',
              })
              : t('kindCombineHint', {
                defaultValue: 'Hide the selected rows and show a single transaction for their total.',
              })}
          </Typography>

          {kind === 'duplicate' ? (
            <>
              {amountsDiffer && (
                <Alert severity="warning">
                  {t('amountMismatch', {
                    defaultValue: 'These amounts differ. Make sure they really are the same charge.',
                  })}
                </Alert>
              )}
              <Box>
                <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
                  {t('keepLabel', { defaultValue: 'Row to keep' })}
                </Typography>
                <RadioGroup value={keepKey} onChange={(event) => setKeepKey(event.target.value)}>
                  {transactions.map((transaction) => (
                    <FormControlLabel
                      key={keyOf(transaction)}
                      value={keyOf(transaction)}
                      control={<Radio size="small" />}
                      label={(
                        <Stack direction="row" spacing={1} sx={{ alignItems: 'baseline' }}>
                          <Typography variant="body2" sx={{ fontWeight: 600 }}>
                            {transaction.name || transaction.memo || transaction.vendor}
                          </Typography>
                          <Typography variant="caption" color="text.secondary">
                            {formatDate(transaction.date)} · {transaction.vendor}
                          </Typography>
                          <Typography variant="body2">{formatAmount(transaction.price)}</Typography>
                        </Stack>
                      )}
                    />
                  ))}
                </RadioGroup>
              </Box>
            </>
          ) : (
            <>
              <TextField
                label={t('name', { defaultValue: 'Name' })}
                size="small"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              <TextField
                label={t('date', { defaultValue: 'Date' })}
                type="date"
                size="small"
                value={date}
                onChange={(event) => setDate(event.target.value)}
                slotProps={{ inputLabel: { shrink: true } }}
              />
              <Typography variant="body2">
                {t('total', { defaultValue: 'Total' })}: <strong>{formatAmount(Math.round(total * 100) / 100)}</strong>
              </Typography>
            </>
          )}

          <Typography variant="caption" color="text.secondary">
            {t('undoHint', { defaultValue: 'You can undo this from the transaction details with Unmerge.' })}
          </Typography>

          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={onClose} color="inherit" disabled={saving}>
          {t('cancel', { defaultValue: 'Cancel' })}
        </Button>
        <Button
          variant="contained"
          onClick={() => void submit()}
          disabled={saving || (kind === 'duplicate' && !keepKey)}
          startIcon={saving ? <CircularProgress size={16} /> : undefined}
        >
          {t('submit', { defaultValue: 'Merge' })}
        </Button>
      </DialogActions>
    </Dialog>
  );
};

export default MergeTransactionsDialog;
