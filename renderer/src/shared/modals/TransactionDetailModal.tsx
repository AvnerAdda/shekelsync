import TransactionActions from '../components/TransactionActions';
import InstallmentChip from '../components/InstallmentChip';
import { TRANSACTION_DELETED_EVENT } from '../components/DeleteTransactionButton';
import { CATEGORY_UPDATED_EVENT } from '@renderer/shared/components/EditTransactionCategoryButton';
import React, { useState, useEffect, useCallback } from 'react';
import {
  Dialog,
  DialogContent,
  DialogActions,
  Button,
  Box,
  Typography,
  TextField,
  Chip,
  Autocomplete,
  CircularProgress,
  Alert,
  Divider,
  useTheme,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import NotesIcon from '@mui/icons-material/Notes';
import TagIcon from '@mui/icons-material/LocalOffer';
import IncomeIcon from '@mui/icons-material/ArrowUpward';
import ExpenseIcon from '@mui/icons-material/ArrowDownward';
import InvestmentIcon from '@mui/icons-material/TrendingUp';
import CalendarIcon from '@mui/icons-material/CalendarToday';
import CategoryIcon from '@mui/icons-material/Category';
import CallMergeIcon from '@mui/icons-material/CallMerge';
import { useTranslation } from 'react-i18next';
import ModalHeader from './ModalHeader';
import { apiClient } from '@/lib/api-client';

export interface TransactionForModal {
  identifier: string;
  vendor: string;
  name: string;
  category_name: string | null;
  parent_name: string | null;
  category_definition_id: number | null;
  category_type: string | null;
  memo: string | null;
  tags: string[];
  price: number;
  date: string;
  processed_date: string | null;
  account_number: string | null;
  type: string | null;
  status: string | null;
  merge_id?: number | null;
}

interface TransactionMergeDetail {
  id: number;
  kind: 'duplicate' | 'combine';
  members: Array<{ identifier: string; vendor: string; name: string | null; price: number; date: string }>;
}

interface TransactionDetailModalProps {
  open: boolean;
  onClose: () => void;
  transaction: TransactionForModal | null;
  onSave?: (transaction: TransactionForModal) => void;
}

const TransactionDetailModal: React.FC<TransactionDetailModalProps> = ({
  open,
  onClose,
  transaction,
  onSave,
}) => {
  const theme = useTheme();
  const { t } = useTranslation();

  const [categoryUpdate, setCategoryUpdate] = useState<TransactionForModal | null>(null);
  const [memo, setMemo] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState('');
  const [allTags, setAllTags] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [merge, setMerge] = useState<TransactionMergeDetail | null>(null);
  const [unmerging, setUnmerging] = useState(false);
  const [unmergeError, setUnmergeError] = useState(false);

  useEffect(() => {
    setMerge(null);
    setUnmergeError(false);
    if (!open || !transaction?.merge_id) return undefined;
    let cancelled = false;
    const transactionId = `${transaction.identifier}|${transaction.vendor}`;
    apiClient
      .get<{ merge: TransactionMergeDetail | null }>(`/api/transactions/${encodeURIComponent(transactionId)}/merge`)
      .then((response) => {
        if (!cancelled && response.ok) setMerge(response.data?.merge ?? null);
      })
      .catch((error) => console.error('Failed to load merge details:', error));
    return () => {
      cancelled = true;
    };
  }, [open, transaction?.identifier, transaction?.vendor, transaction?.merge_id]);

  const handleUnmerge = async () => {
    if (!merge) return;
    setUnmerging(true);
    setUnmergeError(false);
    const response = await apiClient.delete(`/api/transactions/merges/${merge.id}`);
    setUnmerging(false);
    if (!response.ok) {
      setUnmergeError(true);
      return;
    }
    window.dispatchEvent(new CustomEvent('dataRefresh'));
    onClose();
  };

  // Load transaction data and all tags when modal opens
  useEffect(() => {
    if (open && transaction) {
      setCategoryUpdate(null);
      setMemo(transaction.memo || '');
      setTags(transaction.tags || []);
      fetchAllTags();
    }
  }, [open, transaction]);

  useEffect(() => {
    const updateCategory = (event: Event) => {
      const updated = (event as CustomEvent<TransactionForModal>).detail;
      if (updated.identifier === transaction?.identifier && updated.vendor === transaction?.vendor) {
        setCategoryUpdate(updated);
      }
    };
    window.addEventListener(CATEGORY_UPDATED_EVENT, updateCategory);
    return () => window.removeEventListener(CATEGORY_UPDATED_EVENT, updateCategory);
  }, [transaction?.identifier, transaction?.vendor]);

  useEffect(() => {
    if (!open) return;
    const deleted = (event: Event) => {
      const reference = (event as CustomEvent<{ identifier: string; vendor: string }>).detail;
      if (reference?.identifier === transaction?.identifier && reference?.vendor === transaction?.vendor) onClose();
    };
    window.addEventListener(TRANSACTION_DELETED_EVENT, deleted);
    return () => window.removeEventListener(TRANSACTION_DELETED_EVENT, deleted);
  }, [open, transaction?.identifier, transaction?.vendor, onClose]);

  const fetchAllTags = async () => {
    setLoading(true);
    try {
      const response = await apiClient.get<string[]>('/api/transactions/tags');
      setAllTags(Array.isArray(response.data) ? response.data : []);
    } catch (error) {
      console.error('Failed to fetch tags:', error);
    } finally {
      setLoading(false);
    }
  };

  const handleAddTag = useCallback((newTag: string) => {
    const trimmedTag = newTag.trim().toLowerCase();
    if (trimmedTag && !tags.includes(trimmedTag)) {
      setTags([...tags, trimmedTag]);
    }
    setTagInput('');
  }, [tags]);

  const handleRemoveTag = useCallback((tagToRemove: string) => {
    setTags(tags.filter((tag) => tag !== tagToRemove));
  }, [tags]);

  const handleSave = async () => {
    if (!transaction) return;

    setSaving(true);
    try {
      const transactionId = `${transaction.identifier}|${transaction.vendor}`;
      await apiClient.put(`/api/transactions/${encodeURIComponent(transactionId)}`, {
        memo: memo || null,
        tags,
      });

      // Call onSave callback with updated transaction
      if (onSave) {
        onSave({
          ...transaction,
          ...(categoryUpdate ? {
            category_name: categoryUpdate.category_name,
            parent_name: categoryUpdate.parent_name,
            category_definition_id: categoryUpdate.category_definition_id,
            category_type: categoryUpdate.category_type,
          } : {}),
          memo: memo || null,
          tags,
        });
      }
      onClose();
    } catch (error: unknown) {
      console.error('Failed to save transaction:', error);
    } finally {
      setSaving(false);
    }
  };

  const formatPrice = (price: number) => {
    return new Intl.NumberFormat('he-IL', {
      style: 'currency',
      currency: 'ILS',
    }).format(Math.abs(price));
  };

  const formatDate = (dateStr: string) => {
    return new Date(dateStr).toLocaleDateString('he-IL', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    });
  };

  const getTransactionIcon = () => {
    if (!transaction) return null;
    const type = categoryUpdate?.category_type || transaction.category_type || (transaction.price > 0 ? 'income' : 'expense');
    switch (type) {
      case 'income':
        return <IncomeIcon sx={{ color: theme.palette.success.main }} />;
      case 'investment':
        return <InvestmentIcon sx={{ color: theme.palette.info.main }} />;
      default:
        return <ExpenseIcon sx={{ color: theme.palette.error.main }} />;
    }
  };

  // Get suggestions for autocomplete (exclude already selected tags)
  const tagSuggestions = allTags.filter((tag) => !tags.includes(tag));

  const hasChanges = transaction && (
    (memo || '') !== (transaction.memo || '') ||
    JSON.stringify(tags) !== JSON.stringify(transaction.tags || [])
  );

  if (!transaction) return null;

  const categorySource = categoryUpdate || transaction;
  const categoryLabel = categorySource.category_name && categorySource.parent_name
    ? `${categorySource.parent_name} › ${categorySource.category_name}`
    : categorySource.category_name || categorySource.parent_name;

  return (
    <>
      <Dialog
        open={open}
        onClose={onClose}
        maxWidth="sm"
        fullWidth
        slotProps={{
          paper: {
            sx: {
              borderRadius: 3,
              backgroundColor: alpha(theme.palette.background.paper, 0.98),
              backdropFilter: 'blur(20px)',
            },
          }
        }}
      >
        <ModalHeader
          title={t('transactionDetail.title', 'Transaction Details')}
          onClose={onClose}
        />

        <DialogContent sx={{ pt: 3 }}>
          {/* Transaction Info Header */}
          <Box
            sx={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 2,
              mb: 3,
              p: 2,
              borderRadius: 2,
              backgroundColor: alpha(theme.palette.primary.main, 0.05),
            }}
          >
            <Box sx={{ pt: 0.5 }}>{getTransactionIcon()}</Box>
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography variant="h6" noWrap sx={{
                fontWeight: 600
              }}>
                {transaction.name}
              </Typography>
              <Typography
                variant="h5"
                sx={{
                  fontWeight: 700,

                  color: transaction.price > 0
                    ? theme.palette.success.main
                    : theme.palette.error.main
                }}>
                {transaction.price > 0 ? '+' : '-'}{formatPrice(transaction.price)}
              </Typography>
            </Box>
          </Box>

          {/* Transaction Meta Info */}
          <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 2, mb: 3 }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <CalendarIcon sx={{ fontSize: 18, color: 'text.secondary' }} />
              <Typography variant="body2" sx={{
                color: "text.secondary"
              }}>
                {formatDate(transaction.date)}
              </Typography>
            </Box>
            <TransactionActions transaction={transaction} />
            <InstallmentChip transaction={transaction} />
            {categoryLabel && (
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <CategoryIcon sx={{ fontSize: 18, color: 'text.secondary' }} />
                <Chip
                  label={categoryLabel}
                  size="small"
                  sx={{
                    backgroundColor: alpha(theme.palette.primary.main, 0.1),
                    color: theme.palette.primary.main,
                  }}
                />
              </Box>
            )}
          </Box>

          {merge && (
            <Box
              sx={{
                mb: 3,
                p: 1.5,
                borderRadius: 2,
                border: `1px solid ${alpha(theme.palette.divider, 0.8)}`,
              }}
            >
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1 }}>
                <CallMergeIcon sx={{ fontSize: 20, color: 'text.secondary' }} />
                <Typography variant="subtitle2" sx={{ fontWeight: 600, flex: 1 }}>
                  {merge.kind === 'combine'
                    ? t('transactionDetail.mergedCombine', {
                      defaultValue: 'Combined from {{count}} transactions',
                      count: merge.members.length,
                    })
                    : t('transactionDetail.mergedDuplicate', {
                      defaultValue: 'Hidden duplicates: {{count}}',
                      count: merge.members.length,
                    })}
                </Typography>
                <Button
                  size="small"
                  onClick={() => void handleUnmerge()}
                  disabled={unmerging}
                  startIcon={unmerging ? <CircularProgress size={14} /> : undefined}
                >
                  {t('transactionDetail.unmerge', 'Unmerge')}
                </Button>
              </Box>
              {merge.members.map((member) => (
                <Box
                  key={`${member.identifier}|${member.vendor}`}
                  sx={{ display: 'flex', justifyContent: 'space-between', gap: 2, py: 0.25 }}
                >
                  <Typography variant="body2" color="text.secondary" noWrap>
                    {member.name || member.vendor} · {formatDate(member.date)}
                  </Typography>
                  <Typography variant="body2" color="text.secondary" sx={{ flexShrink: 0 }}>
                    {member.price > 0 ? '+' : '-'}{formatPrice(member.price)}
                  </Typography>
                </Box>
              ))}
              {unmergeError && (
                <Alert severity="error" sx={{ mt: 1 }}>
                  {t('transactionDetail.unmergeFailed', 'These transactions could not be unmerged.')}
                </Alert>
              )}
            </Box>
          )}

          <Divider sx={{ my: 2 }} />

          {/* Notes Section */}
          <Box sx={{ mb: 3 }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1.5 }}>
              <NotesIcon sx={{ fontSize: 20, color: 'text.secondary' }} />
              <Typography variant="subtitle2" sx={{
                fontWeight: 600
              }}>
                {t('transactionDetail.notes', 'Notes')}
              </Typography>
            </Box>
            <TextField
              fullWidth
              multiline
              rows={3}
              value={memo}
              onChange={(e) => setMemo(e.target.value)}
              placeholder={t('transactionDetail.notesPlaceholder', 'Add notes about this transaction...')}
              variant="outlined"
              sx={{
                '& .MuiOutlinedInput-root': {
                  borderRadius: 2,
                  backgroundColor: alpha(theme.palette.text.primary, 0.02),
                },
              }}
            />
          </Box>

          {/* Tags Section */}
          <Box>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1.5 }}>
              <TagIcon sx={{ fontSize: 20, color: 'text.secondary' }} />
              <Typography variant="subtitle2" sx={{
                fontWeight: 600
              }}>
                {t('transactionDetail.tags', 'Tags')}
              </Typography>
            </Box>

            {/* Current Tags */}
            {tags.length > 0 && (
              <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mb: 2 }}>
                {tags.map((tag) => (
                  <Chip
                    key={tag}
                    label={tag}
                    size="small"
                    onDelete={() => handleRemoveTag(tag)}
                    sx={{
                      backgroundColor: alpha(theme.palette.secondary.main, 0.1),
                      color: theme.palette.secondary.main,
                      '& .MuiChip-deleteIcon': {
                        color: alpha(theme.palette.secondary.main, 0.6),
                        '&:hover': {
                          color: theme.palette.secondary.main,
                        },
                      },
                    }}
                  />
                ))}
              </Box>
            )}

            {/* Tag Input with Autocomplete */}
            <Autocomplete
              freeSolo
              options={tagSuggestions}
              inputValue={tagInput}
              onInputChange={(_event, newValue) => setTagInput(newValue)}
              onChange={(_event, newValue) => {
                if (typeof newValue === 'string' && newValue) {
                  handleAddTag(newValue);
                }
              }}
              loading={loading}
              renderInput={(params) => (
                <TextField
                  {...params}
                  size="small"
                  placeholder={t('transactionDetail.addTag', 'Add a tag...')}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && tagInput.trim()) {
                      e.preventDefault();
                      handleAddTag(tagInput);
                    }
                  }}
                  sx={{
                    '& .MuiOutlinedInput-root': {
                      borderRadius: 2,
                      backgroundColor: alpha(theme.palette.text.primary, 0.02),
                    },
                  }}
                  slotProps={{
                    ...params.slotProps,

                    input: {
                      ...params.slotProps.input,
                      endAdornment: (
                        <>
                          {loading ? <CircularProgress size={16} /> : null}
                          {params.slotProps.input.endAdornment}
                        </>
                      ),
                    }
                  }}
                />
              )}
              renderOption={(props, option) => (
                <li {...props}>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <TagIcon sx={{ fontSize: 16, color: 'text.secondary' }} />
                    <Typography variant="body2">{option}</Typography>
                  </Box>
                </li>
              )}
            />
            <Typography
              variant="caption"
              sx={{
                color: "text.secondary",
                mt: 0.5,
                display: 'block'
              }}>
              {t('transactionDetail.tagHint', 'Press Enter to add a tag')}
            </Typography>
          </Box>
        </DialogContent>

        <DialogActions sx={{ px: 3, pb: 3 }}>
          <Button onClick={onClose} color="inherit">
            {t('transactionDetail.cancel', 'Cancel')}
          </Button>
          <Button
            onClick={handleSave}
            variant="contained"
            disabled={saving || !hasChanges}
            startIcon={saving ? <CircularProgress size={16} /> : undefined}
          >
            {t('transactionDetail.save', 'Save')}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
};

export default TransactionDetailModal;
