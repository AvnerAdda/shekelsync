import { Chip, Tooltip } from '@mui/material';
import CreditScoreOutlinedIcon from '@mui/icons-material/CreditScoreOutlined';
import { useTranslation } from 'react-i18next';
import { parseInstallment, type InstallmentFields } from '@renderer/shared/utils/installment';

/** Small "Payment 3 of 18" tag for a card installment charge; renders nothing otherwise. */
export default function InstallmentChip({ transaction }: { transaction: InstallmentFields }) {
  const { t } = useTranslation('translation', { keyPrefix: 'transactionInstallment' });
  const installment = parseInstallment(transaction);
  if (!installment) return null;

  const remaining = installment.total - installment.number;
  const tooltip = remaining > 0 ? t('remaining', { count: remaining }) : t('last');

  return (
    <Tooltip title={tooltip}>
      <Chip
        size="small"
        variant="outlined"
        color={remaining > 0 ? 'info' : 'success'}
        icon={<CreditScoreOutlinedIcon />}
        label={t('label', { number: installment.number, total: installment.total })}
        sx={{
          height: 18,
          flexShrink: 0,
          '& .MuiChip-label': { px: 0.75, fontSize: 11 },
          '& .MuiChip-icon': { fontSize: 12 },
        }}
      />
    </Tooltip>
  );
}
