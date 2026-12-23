import TransactionActions from '@renderer/shared/components/TransactionActions';
import InstallmentChip from '@renderer/shared/components/InstallmentChip';
import React, { lazy, Suspense, useState, useCallback, useEffect } from 'react';
import {
  Paper,
  Box,
  Typography,
  Chip,
  Button,
  CircularProgress,
  Skeleton,
  ToggleButtonGroup,
  ToggleButton,
  Alert,
  IconButton,
  Popover,
  FormGroup,
  FormControlLabel,
  Switch,
  Divider,
} from '@mui/material';
import MuiTooltip from '@mui/material/Tooltip';
import { ResponsiveContainer, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ReferenceLine, ReferenceArea, ComposedChart, Area, Bar } from 'recharts';
import { useTheme, alpha, lighten, darken } from '@mui/material/styles';
import { DatePicker } from '@mui/x-date-pickers/DatePicker';
import { LocalizationProvider } from '@mui/x-date-pickers/LocalizationProvider';
import { AdapterDateFns } from '@mui/x-date-pickers/AdapterDateFns';
import { format, subDays, isValid } from 'date-fns';
import { monthsAhead } from '@renderer/shared/utils/month-window';
import AccountBalanceIcon from '@mui/icons-material/AccountBalance';
import TimelineIcon from '@mui/icons-material/Timeline';
import NotesIcon from '@mui/icons-material/Notes';
import LocalOfferIcon from '@mui/icons-material/LocalOffer';
import TuneIcon from '@mui/icons-material/Tune';
import StackedLineChartIcon from '@mui/icons-material/StackedLineChart';
import InstitutionBadge from '@renderer/shared/components/InstitutionBadge';
import CategoryIcon from '@renderer/features/breakdown/components/CategoryIcon';
import RollingAllocationPanel from './RollingAllocationPanel';
import { useRollingCashflow } from '../hooks/useRollingCashflow';
import { buildRollingCashflow } from './rolling-cashflow';
import ForecastDayDetails from './ForecastDayDetails';
import { useDashboardFilters } from '../DashboardFiltersContext';
import { useTranslation } from 'react-i18next';
import TransactionDetailModal, { TransactionForModal } from '@renderer/shared/modals/TransactionDetailModal';
import type { DashboardForecastData } from '@renderer/features/dashboard/hooks/useDashboardInsights';
import { getIncomeExpenseYAxisConfig } from './transaction-history-axis';
import { grossNumber, hasPairedCardData, preferOperatingNumber } from '../utils/cashflow';
import type { CorrectionTarget } from '@renderer/features/financial-truth/types';
import { buildSplitBarData, type BarSplitBy, type BarFlow, type SplitBarSeries, type SplitBarDetail } from './transaction-history-splits';
import { getTransactionPeriod, type TransactionPeriod } from '../utils/transaction-period';
import {
  PROJECTION_HORIZONS,
  applyInvestmentBasis,
  getDefaultProjectionHorizon,
  getProjectionDateLimits,
  resolveHorizonEndDate,
  type InvestmentBasis,
  type ProjectionHorizon,
} from './net-position-projection-helpers';

const FinancialCorrectionDialog = lazy(() => import('@renderer/features/financial-truth/FinancialCorrectionDialog'));

interface TransactionHistorySectionProps {
  data: any;
  yAxisScale: 'linear' | 'log';
  setYAxisScale: (scale: 'linear' | 'log') => void;
  shouldUseLogScale: (history: any[]) => boolean;
  formatCurrencyValue: (value: number) => string;
  formatXAxis: (value: string) => string;
  formatYAxisLog: (value: number) => string;
  getLogScaleData: (history: any[]) => any[];
  handleChartAreaClick: (payload: any) => void;
  detectAnomalies: (history: any[]) => any[];
  hoveredDate: string | null;
  setHoveredDate: (value: string | null) => void;
  fetchTransactionsByDate: (date: string, endDate?: string) => void;
  dateTransactions: any[];
  loadingTransactions: boolean;
  transactionPeriod?: TransactionPeriod | null;
  parseLocalDate: (value: string) => Date;
  formatCurrency: (value: number, options?: any) => string;
  forecastData?: DashboardForecastData | null;
  forecastLoading?: boolean;
  forecastError?: string | null;
  refreshForecast?: () => void;
}

type IncomeExpenseChartType = 'bar' | 'line';

const toolbarToggleGroupSx = {
  borderRadius: '9px',
  '& .MuiToggleButton-root': {
    border: 'none',
    borderRadius: '7px !important',
    px: 1.25,
    py: 0.5,
    color: 'text.secondary',
    '&.Mui-selected': {
      bgcolor: 'background.paper',
      color: 'primary.main',
      boxShadow: '0 2px 8px rgba(0,0,0,0.1)',
      fontWeight: 600,
    },
    '&:hover': {
      bgcolor: 'rgba(0,0,0,0.05)',
    },
  },
} as const;

function getForecastInvestments(item: any): number | undefined {
  return typeof item?.investments === 'number' && Number.isFinite(item.investments)
    ? item.investments
    : undefined;
}

const CONFIDENCE_TIERS = ['sure', 'likely', 'uncertain'] as const;
type ConfidenceTier = typeof CONFIDENCE_TIERS[number];
const FORECAST_FLOWS = [
  { flow: 'income', key: 'Income' },
  { flow: 'expenses', key: 'Expenses' },
  { flow: 'investments', key: 'Investments' },
] as const;
const tierDataKey = (key: string, tier: ConfidenceTier) => `forecast${key}${tier[0].toUpperCase()}${tier.slice(1)}`;
const originalTierDataKey = (key: string, tier: ConfidenceTier) => `originalF${tierDataKey(key, tier).slice(1)}`;

// Chart fields for the server's per-day confidence split. Tiers add up to the
// day total, so the stacked segments keep the height of the single bar.
function getForecastTierFields(item: any): Record<string, number> {
  const breakdown = item?.confidenceBreakdown;
  if (!breakdown) return {};
  const fields: Record<string, number> = {};
  for (const { flow, key } of FORECAST_FLOWS) {
    if (flow === 'investments' && getForecastInvestments(item) === undefined) continue;
    for (const tier of CONFIDENCE_TIERS) {
      const value = Number(breakdown[flow]?.[tier]);
      fields[tierDataKey(key, tier)] = Number.isFinite(value) ? value : 0;
    }
  }
  return fields;
}

// Log bars cannot stack raw logarithms (log a + log b ≠ log(a + b)). Keep the
// bar's log height and divide it by each tier's share of the day total; the
// original amounts stay available to the tooltip.
function getLogForecastTierFields(item: any, key: string, logTotal: number | undefined): Record<string, number> {
  const values = CONFIDENCE_TIERS.map(tier => item[tierDataKey(key, tier)]);
  if (values.some(value => typeof value !== 'number') || logTotal === undefined) return {};
  const magnitude = values.reduce((sum, value) => sum + Math.abs(value), 0);
  const fields: Record<string, number> = {};
  CONFIDENCE_TIERS.forEach((tier, index) => {
    fields[tierDataKey(key, tier)] = magnitude ? logTotal * Math.abs(values[index]) / magnitude : 0;
    fields[originalTierDataKey(key, tier)] = values[index];
  });
  return fields;
}

function getNetFlowForHistory(item: any, useOperatingBasis: boolean): number {
  if (!useOperatingBasis) {
    return grossNumber(item?.income) - grossNumber(item?.expenses);
  }
  return preferOperatingNumber(item?.operatingIncome, item?.income)
    - preferOperatingNumber(item?.operatingExpenses, item?.expenses);
}

function getCashFlowForForecast(item: any, useOperatingBasis: boolean): number {
  if (!useOperatingBasis) {
    return grossNumber(item?.cashFlow);
  }
  return preferOperatingNumber(item?.operatingCashFlow, item?.cashFlow);
}

const TransactionHistorySection: React.FC<TransactionHistorySectionProps> = ({
  data,
  yAxisScale,
  setYAxisScale,
  shouldUseLogScale,
  formatCurrencyValue,
  formatXAxis,
  formatYAxisLog,
  getLogScaleData,
  handleChartAreaClick,
  detectAnomalies,
  hoveredDate,
  setHoveredDate,
  fetchTransactionsByDate,
  dateTransactions,
  loadingTransactions,
  transactionPeriod = null,
  parseLocalDate,
  formatCurrency,
  forecastData = null,
  forecastLoading = false,
  forecastError = null,
  refreshForecast = () => undefined,
}) => {
  const theme = useTheme();
  const {
    aggregationPeriod,
    setAggregationPeriod,
    startDate,
    endDate,
    periodPreset,
  } = useDashboardFilters();
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'transactionHistory' });
  const TAB_HISTORY = 0;
  const TAB_NET_POSITION = 1;
  const TAB_ALLOCATION = 2;

  // Tab state
  const [activeTab, setActiveTab] = useState(TAB_HISTORY);

  // Display options state
  const [settingsAnchorEl, setSettingsAnchorEl] = useState<HTMLElement | null>(null);
  const [includeCardRepayments, setIncludeCardRepayments] = useState(false);
  const [includeCapitalReturns, setIncludeCapitalReturns] = useState(false);
  const [showRollingAverages, setShowRollingAverages] = useState(true);
  const [showForecast, setShowForecast] = useState(true);
  // Null follows the period preset until the user picks a horizon.
  const [selectedProjectionHorizon, setSelectedProjectionHorizon] = useState<ProjectionHorizon | null>(null);
  const projectionHorizon = selectedProjectionHorizon ?? getDefaultProjectionHorizon(periodPreset);
  const [customProjectionEnd, setCustomProjectionEnd] = useState<string | null>(null);
  const [customProjectionAnchor, setCustomProjectionAnchor] = useState<HTMLElement | null>(null);
  const [draftProjectionEnd, setDraftProjectionEnd] = useState<Date | null>(null);
  const projectionEndDate = resolveHorizonEndDate(projectionHorizon, new Date(), customProjectionEnd);
  const projectionDateLimits = getProjectionDateLimits(new Date());
  const openCustomProjection = (target: HTMLElement) => {
    setDraftProjectionEnd(parseLocalDate(projectionEndDate));
    setCustomProjectionAnchor(target);
  };
  const applyCustomProjection = () => {
    if (!draftProjectionEnd || !isValid(draftProjectionEnd)) return;
    setCustomProjectionEnd(format(draftProjectionEnd, 'yyyy-MM-dd'));
    setSelectedProjectionHorizon('custom');
    setCustomProjectionAnchor(null);
  };
  const [investmentBasis, setInvestmentBasis] = useState<InvestmentBasis>('after');
  const [incomeExpenseChartType, setIncomeExpenseChartType] = useState<IncomeExpenseChartType>('bar');
  const [barSplitBy, setBarSplitBy] = useState<BarSplitBy>('none');
  
  // Transaction Detail Modal state
  const [detailModalOpen, setDetailModalOpen] = useState(false);
  const [selectedTransaction, setSelectedTransaction] = useState<TransactionForModal | null>(null);
  const [correctionTarget, setCorrectionTarget] = useState<CorrectionTarget | null>(null);
  const [hiddenPredictionIds, setHiddenPredictionIds] = useState<Set<string>>(() => new Set());
  const [hiddenPatternIds, setHiddenPatternIds] = useState<Set<number>>(() => new Set());

  useEffect(() => {
    setHiddenPredictionIds(new Set());
    setHiddenPatternIds(new Set());
  }, [forecastData?.truthRevision]);

  useEffect(() => {
    const refreshTransactions = () => {
      if (transactionPeriod) fetchTransactionsByDate(transactionPeriod.startDate, transactionPeriod.endDate);
      else if (hoveredDate) fetchTransactionsByDate(hoveredDate);
    };
    window.addEventListener('transactionCategoryUpdated', refreshTransactions);
    window.addEventListener('transactionDeleted', refreshTransactions);
    return () => {
      window.removeEventListener('transactionCategoryUpdated', refreshTransactions);
      window.removeEventListener('transactionDeleted', refreshTransactions);
    };
  }, [transactionPeriod, hoveredDate, fetchTransactionsByDate]);

  const settingsOpen = Boolean(settingsAnchorEl);

  const getDisplayIncome = useCallback(
    (item: any) => {
      const baseIncome = item?.income || 0;
      if (!includeCapitalReturns) return baseIncome;
      return baseIncome + (item?.capitalReturns || 0);
    },
    [includeCapitalReturns],
  );

  const getDisplayExpenses = useCallback(
    (item: any) => {
      const baseExpenses = item?.expenses || 0;
      if (!includeCardRepayments) {
        return Math.max(0, baseExpenses - (item?.cardRepayments || 0));
      }
      return Math.max(
        0,
        baseExpenses
          - (item?.pairedCardExpenses || 0)
          + (item?.pairedCardRepayments || 0),
      );
    },
    [includeCardRepayments],
  );

  const chartHistory = React.useMemo(
    () =>
      (data.history || []).map((item: any) => ({
        ...item,
        income: getDisplayIncome(item),
        expenses: getDisplayExpenses(item),
        investments: item.investments ?? 0,
      })),
    [data.history, getDisplayExpenses, getDisplayIncome],
  );
  const rangeEndsToday = format(endDate, 'yyyy-MM-dd') === format(new Date(), 'yyyy-MM-dd');
  const selectedPeriodLabel = React.useMemo(() => {
    if (periodPreset === 'mtd') return t('periodDays.showingMtd');
    if (periodPreset === '1m') return t('periodDays.showingLastMonth');

    const formatter = new Intl.DateTimeFormat(i18n.language || undefined, {
      month: 'short',
      day: 'numeric',
      year: startDate.getFullYear() === endDate.getFullYear() ? undefined : 'numeric',
    });
    return t('periodDays.showingCustom', {
      start: formatter.format(startDate),
      end: formatter.format(endDate),
    });
  }, [endDate, i18n.language, periodPreset, startDate, t]);

  const hasForecastSeries = React.useMemo(() => {
    if (!rangeEndsToday || aggregationPeriod !== 'daily' || !Array.isArray(forecastData?.dailyForecasts)) {
      return false;
    }

    const today = format(new Date(), 'yyyy-MM-dd');
    return forecastData.dailyForecasts.some((item: any) => {
      const hasNumericValue = [item?.income, item?.expenses, item?.investments, item?.cashFlow]
        .some((value) => value !== null
          && value !== undefined
          && value !== ''
          && Number.isFinite(Number(value)));

      return typeof item?.date === 'string' && item.date > today && hasNumericValue;
    });
  }, [aggregationPeriod, forecastData, rangeEndsToday]);
  const investmentForecastDays = React.useMemo(() => {
    if (!rangeEndsToday || aggregationPeriod !== 'daily') return [];
    const today = new Date();
    const todayStr = format(today, 'yyyy-MM-dd');
    const forecastEndDate = format(monthsAhead(today), 'yyyy-MM-dd');
    return (forecastData?.dailyForecasts || []).filter((item: any) =>
      item.date > todayStr && item.date <= forecastEndDate && getForecastInvestments(item) !== undefined,
    );
  }, [aggregationPeriod, forecastData, rangeEndsToday]);
  const hasInvestmentForecastSeries = investmentForecastDays.length > 0;
  // Older responses have no confidence split and keep the single forecast bar.
  const showConfidenceTiers = hasForecastSeries
    && Boolean(forecastData?.dailyForecasts?.some((item: any) => item?.confidenceBreakdown));
  const hasInvestmentWithdrawals = chartHistory.some((item: any) => item.investments < 0)
    || (showForecast && investmentForecastDays.some((item: any) => item.investments < 0));

  const anomalies = detectAnomalies(chartHistory);
  const chartTotalIncome = chartHistory.reduce((sum: number, item: any) => sum + (item.income || 0), 0);
  const chartTotalExpenses = chartHistory.reduce((sum: number, item: any) => sum + (item.expenses || 0), 0);
  const chartTotalSalaryIncome = chartHistory.reduce((sum: number, item: any) => sum + (item.salaryIncome || 0), 0);

  // Compute average daily metrics for the summary badge and tooltip.
  // Single pass over fullHistory to bucket into 7/30/90 day windows + accumulate all-time totals.
  const avgDailyMetrics = React.useMemo(() => {
    const fullHistory: any[] = chartHistory;
    if (fullHistory.length === 0) {
      const zero = { expenses: 0, income: 0, investments: 0 };
      return {
        periodAvgExpenses: 0,
        periodAvgIncome: 0,
        periodAvgInvestments: 0,
        daily: { last7: zero, last30: zero, last90: zero },
        weekly: { lastWeek: zero, lastMonth: zero, last90: zero },
        median30: zero,
        peakExpenseDay: null as any,
        peakIncomeDay: null as any,
        allTime: zero,
      };
    }

    const today = new Date();
    const todayStr = format(today, 'yyyy-MM-dd');
    const cutoff7 = format(subDays(today, 7), 'yyyy-MM-dd');
    const cutoff30 = format(subDays(today, 30), 'yyyy-MM-dd');
    const cutoff90 = format(subDays(today, 90), 'yyyy-MM-dd');

    // Accumulators – single pass over fullHistory
    let allExp = 0, allInc = 0, allInv = 0;
    let sum7Exp = 0, sum7Inc = 0, sum7Inv = 0, cnt7 = 0;
    let sum30Exp = 0, sum30Inc = 0, sum30Inv = 0, cnt30 = 0;
    let sum90Exp = 0, sum90Inc = 0, sum90Inv = 0, cnt90 = 0;
    let peakExpenseDay: any = null;
    let peakIncomeDay: any = null;
    const expenses30: number[] = [];
    const income30: number[] = [];
    const investments30: number[] = [];

    for (const d of fullHistory) {
      const exp = d.expenses || 0;
      const inc = d.income || 0;
      const inv = d.investments || 0;
      allExp += exp;
      allInc += inc;
      allInv += inv;

      if (d.date > todayStr) continue;

      if (d.date >= cutoff90) {
        sum90Exp += exp; sum90Inc += inc; sum90Inv += inv; cnt90++;
        if (d.date >= cutoff30) {
          sum30Exp += exp; sum30Inc += inc; sum30Inv += inv; cnt30++;
          expenses30.push(exp);
          income30.push(inc);
          investments30.push(inv);
          if (!peakExpenseDay || exp > (peakExpenseDay.expenses || 0)) peakExpenseDay = d;
          if (!peakIncomeDay || inc > (peakIncomeDay.income || 0)) peakIncomeDay = d;
          if (d.date >= cutoff7) {
            sum7Exp += exp; sum7Inc += inc; sum7Inv += inv; cnt7++;
          }
        }
      }
    }

    const avg = (sum: number, cnt: number) => (cnt > 0 ? sum / cnt : 0);

    // Median helper (sort is unavoidable but only over 30-day window)
    const median = (vals: number[]) => {
      if (vals.length === 0) return 0;
      vals.sort((a, b) => a - b);
      const mid = Math.floor(vals.length / 2);
      return vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
    };

    const periodAvgExpenses = chartHistory.length > 0 ? chartTotalExpenses / chartHistory.length : 0;
    const periodAvgIncome = chartHistory.length > 0 ? chartTotalIncome / chartHistory.length : 0;

    return {
      periodAvgExpenses,
      periodAvgIncome,
      periodAvgInvestments: avg(allInv, chartHistory.length),
      daily: {
        last7: { expenses: avg(sum7Exp, cnt7), income: avg(sum7Inc, cnt7), investments: avg(sum7Inv, cnt7) },
        last30: { expenses: avg(sum30Exp, cnt30), income: avg(sum30Inc, cnt30), investments: avg(sum30Inv, cnt30) },
        last90: { expenses: avg(sum90Exp, cnt90), income: avg(sum90Inc, cnt90), investments: avg(sum90Inv, cnt90) },
      },
      weekly: {
        lastWeek: { expenses: sum7Exp, income: sum7Inc, investments: sum7Inv },
        lastMonth: { expenses: sum30Exp / Math.max(30 / 7, 1), income: sum30Inc / Math.max(30 / 7, 1), investments: sum30Inv / Math.max(30 / 7, 1) },
        last90: { expenses: sum90Exp / Math.max(90 / 7, 1), income: sum90Inc / Math.max(90 / 7, 1), investments: sum90Inv / Math.max(90 / 7, 1) },
      },
      median30: { expenses: median(expenses30), income: median(income30), investments: median(investments30) },
      peakExpenseDay,
      peakIncomeDay,
      allTime: { expenses: avg(allExp, fullHistory.length), income: avg(allInc, fullHistory.length), investments: avg(allInv, fullHistory.length) },
    };
  }, [chartHistory, chartTotalExpenses, chartTotalIncome]);

  const renderAverageValues = (values: { expenses: number; income: number; investments: number }) => <>
    <Box component="span" sx={{ color: 'error.main', whiteSpace: 'nowrap' }}>↓ {formatCurrencyValue(values.expenses)}</Box>
    {' / '}
    <Box component="span" sx={{ color: 'success.main', whiteSpace: 'nowrap' }}>↑ {formatCurrencyValue(values.income)}</Box>
    {' / '}
    <Box component="span" aria-label={t('legend.investments')} sx={{ color: 'info.main', whiteSpace: 'nowrap' }}>
      ◇ {values.investments < 0 ? '-' : ''}{formatCurrencyValue(Math.abs(values.investments))}
    </Box>
  </>;

  const handleOpenTransactionDetail = (txn: any) => {
    setSelectedTransaction({
      identifier: txn.identifier,
      vendor: txn.vendor,
      name: txn.description || txn.vendor,
      category_name: txn.category_name || null,
      parent_name: txn.parent_name || null,
      category_definition_id: txn.category_definition_id || null,
      category_type: txn.category_type || null,
      memo: txn.memo || null,
      tags: txn.tags || [],
      price: txn.price,
      date: txn.date,
      processed_date: txn.processed_date || null,
      account_number: txn.account_number || null,
      type: txn.type || null,
      status: txn.status || null,
    });
    setDetailModalOpen(true);
  };

  // Calculate cumulative net position data for the selected historical range.
  // The operating basis strips paired credit-card repayments to avoid double
  // counting. Without any paired card data those repayments ARE the visible
  // spending, so the chart must stay on the gross basis (history and forecast
  // alike) or it would show fictitious savings for bank-feed-only users.
  const useOperatingBasis = React.useMemo(
    () => hasPairedCardData(data.history),
    [data.history],
  );

  const getNetPositionData = useCallback(() => {
    if (!data.history || data.history.length === 0) return [];

    const filteredHistory = (data.history || []).filter((item: any) =>
      getTransactionPeriod(item.date, aggregationPeriod, startDate, endDate) !== null
    );

    // Investments sit outside income and expenses, so the after-investing
    // position subtracts their signed net (withdrawals add back).
    let cumulative = 0;
    let investedCumulative = 0;
    return filteredHistory.map((item: any) => {
      const netFlow = getNetFlowForHistory(item, useOperatingBasis);
      cumulative += netFlow;
      investedCumulative += grossNumber(item?.investments);
      return {
        date: item.date,
        netFlow,
        cumulative,
        historicalNetFlow: netFlow,
        historicalCumulative: cumulative,
        historicalInvestedCumulative: investedCumulative,
        historicalAfterInvesting: cumulative - investedCumulative,
        isForecast: false,
      };
    });
  }, [aggregationPeriod, data.history, endDate, startDate, useOperatingBasis]);

  // Detect gap period (no data zone) - from last scraped data to today
  const gapPeriodInfo = React.useMemo(() => {
    const periodStartDate = format(startDate, 'yyyy-MM-dd');
    const periodEndDate = format(endDate, 'yyyy-MM-dd');
    
    const baseHistoricalData = (data.history || []).filter((item: any) => 
      item.date >= periodStartDate && item.date <= periodEndDate
    );
    
    // Investment-only days also contain actual transaction activity.
    let lastRealDataDate: string | null = null;
    for (let i = baseHistoricalData.length - 1; i >= 0; i--) {
      const item = baseHistoricalData[i];
      if (item.income > 0 || item.expenses > 0 || Math.abs(item.investments || 0) > 0) {
        lastRealDataDate = item.date;
        break;
      }
    }
    
    // Gap exists if last real data is before today
    const hasGap = rangeEndsToday && lastRealDataDate && lastRealDataDate < periodEndDate;
    
    return {
      hasGap,
      gapStartDate: lastRealDataDate,
      gapEndDate: periodEndDate,
    };
  }, [data.history, endDate, rangeEndsToday, startDate]);

  // Get combined data for Daily Income vs Expenses (historical + forecast)
  // Current ranges include the next month of forecast days; past custom ranges stay historical.
  const getDailyIncomeExpenseData = useCallback(() => {
    const today = new Date();
    const todayStr = format(today, 'yyyy-MM-dd');
    const forecastEndDate = format(monthsAhead(today), 'yyyy-MM-dd');
    
    // Filter base historical data to the selected period
    const baseHistoricalData = chartHistory.filter((item: any) => 
      getTransactionPeriod(item.date, aggregationPeriod, startDate, endDate) !== null
    );

    // Only add forecast data in daily aggregation mode
    if (!rangeEndsToday || aggregationPeriod !== 'daily' || !forecastData?.dailyForecasts) {
      const transformedData = yAxisScale === 'log' ? getLogScaleData(baseHistoricalData) : baseHistoricalData;
      return transformedData.map((item: any) => ({
        ...item,
        income: item.income || 0,
        expenses: item.expenses || 0,
        investments: item.investments || 0,
        isForecast: false,
        isInGap: false,
      }));
    }
    
    // Use today as the actual end date for historical data
    const actualEndDate = todayStr;
    // Chart extends one month into the future for forecast
    const chartEndDate = forecastEndDate;

    // Historical data up to today
    const actualHistoricalData = baseHistoricalData.filter((item: any) => item.date <= actualEndDate);
    const forecastByDate = new Map<string, any>(
      forecastData.dailyForecasts.map((d: any) => [d.date, d])
    );
    const forecastFields = (d: any) => ({
      forecastIncome: d.income || 0,
      forecastExpenses: d.expenses || 0,
      forecastInvestments: getForecastInvestments(d),
      chartBreakdown: d.chartBreakdown,
      originalForecastIncome: d.income || 0,
      originalForecastExpenses: d.expenses || 0,
      originalForecastInvestments: getForecastInvestments(d),
      ...getForecastTierFields(d),
    });
    // Gap days have no actuals (undefined hides their bars) but keep the
    // prediction the server made from the last day with data.
    const historicalData = actualHistoricalData.map((item: any) => {
      const isInGapPeriod = Boolean(gapPeriodInfo.hasGap && gapPeriodInfo.gapStartDate && item.date > gapPeriodInfo.gapStartDate);
      const gapForecast = isInGapPeriod ? forecastByDate.get(item.date) : undefined;

      return {
        ...item,
        income: isInGapPeriod ? undefined : (item.income || 0),
        expenses: isInGapPeriod ? undefined : (item.expenses || 0),
        investments: isInGapPeriod ? undefined : (item.investments || 0),
        forecastIncome: undefined,
        forecastExpenses: undefined,
        forecastInvestments: undefined,
        ...(gapForecast ? forecastFields(gapForecast) : {}),
        hasGapForecast: Boolean(gapForecast),
        isForecast: false,
        isInGap: isInGapPeriod,
        originalIncome: item.income || 0,
        originalExpenses: item.expenses || 0,
        originalInvestments: item.investments || 0,
      };
    });

    const forecastEntries = forecastData.dailyForecasts
      .filter((d: any) => d.date > actualEndDate && d.date <= chartEndDate)
      .map((d: any) => ({
        date: d.date,
        income: undefined,
        expenses: undefined,
        investments: undefined,
        ...forecastFields(d),
        isForecast: true,
        isInGap: false,
      }));

    const combinedData = [...historicalData, ...forecastEntries];

    // Sub-shekel amounts stay at zero on the log axis; tooltips retain exact values.
    if (yAxisScale === 'log') {
      const toLog = (val: number | undefined) => Math.log10(Math.max(1, val || 0));
      const logForecastFields = (item: any) => {
        const forecastIncome = toLog(item.forecastIncome);
        const forecastExpenses = toLog(item.forecastExpenses);
        const forecastInvestments = item.forecastInvestments === undefined
          ? undefined
          : Math.sign(item.forecastInvestments) * toLog(Math.abs(item.forecastInvestments));
        return {
          forecastIncome,
          forecastExpenses,
          forecastInvestments,
          ...getLogForecastTierFields(item, 'Income', forecastIncome),
          ...getLogForecastTierFields(item, 'Expenses', forecastExpenses),
          ...getLogForecastTierFields(item, 'Investments', forecastInvestments),
        };
      };
      return combinedData.map((item: any) => {
        if (item.isForecast) return { ...item, ...logForecastFields(item) };
        const logItem = getLogScaleData([item])[0];
        return {
          ...logItem,
          originalIncome: item.originalIncome,
          originalExpenses: item.originalExpenses,
          originalInvestments: item.originalInvestments,
          ...(item.hasGapForecast ? logForecastFields(item) : {}),
        };
      });
    }

    return combinedData;
  }, [
    aggregationPeriod,
    chartHistory,
    endDate,
    forecastData,
    gapPeriodInfo,
    getLogScaleData,
    rangeEndsToday,
    startDate,
    yAxisScale,
  ]);

  const splitBars = incomeExpenseChartType === 'bar' && barSplitBy !== 'none';
  const rollingStart = format(startDate, 'yyyy-MM-dd');
  const rolling = useRollingCashflow(rollingStart, format(endDate, 'yyyy-MM-dd'), activeTab === TAB_HISTORY && showRollingAverages);
  const rollingPoints = React.useMemo(() => rolling.history.length
    ? buildRollingCashflow(rolling.history, rollingStart, rolling.end, { includeCardRepayments, includeCapitalReturns }) : [],
  [rolling.history, rollingStart, rolling.end, includeCardRepayments, includeCapitalReturns]);
  const hasRollingAverages = showRollingAverages && rollingPoints.length > 0;
  const dailyChartData = React.useMemo(() => {
    const points = new Map(rollingPoints.map(point => [point.date, point]));
    return getDailyIncomeExpenseData().map((item: any) => {
      const period = getTransactionPeriod(item.date, aggregationPeriod, startDate, endDate);
      const windowEnd = period ? [period.endDate, rolling.end].sort()[0] : '';
      const point = hasRollingAverages && !item.isForecast && period && period.startDate <= rolling.end
        ? points.get(windowEnd) : undefined;
      if (!point) return item;
      const transform = (value: number) => yAxisScale === 'log'
        ? Math.sign(value) * Math.log10(Math.max(1, Math.abs(value))) : value;
      return { ...item, rolling: point, rollingIncome: transform(point.income),
        rollingExpenses: transform(point.expenses), rollingInvestments: transform(point.investments) };
    });
  }, [getDailyIncomeExpenseData, rollingPoints, hasRollingAverages, aggregationPeriod, startDate, endDate, rolling.end, yAxisScale]);
  const hasSingleRollingPoint = dailyChartData.filter((point: any) => point.rolling).length === 1;
  const splitChart = React.useMemo(() => splitBars ? buildSplitBarData(dailyChartData, barSplitBy as 'subcategory' | 'vendor', {
    includeCapitalReturns,
    includeCardRepayments,
    showForecast,
    scale: yAxisScale,
    uncategorizedLabel: t('settings.uncategorized', { defaultValue: 'Uncategorized' }),
    unknownVendorLabel: t('settings.unknownVendor', { defaultValue: 'Unknown vendor' }),
  }) : null, [barSplitBy, dailyChartData, includeCapitalReturns, includeCardRepayments, showForecast, splitBars, t, yAxisScale]);
  const incomeExpenseYAxisConfig = getIncomeExpenseYAxisConfig(yAxisScale, hasInvestmentWithdrawals
    || (hasRollingAverages && rollingPoints.some(point => point.income < 0 || point.expenses < 0 || point.investments < 0))
    || Boolean(splitChart?.data.some(row => row.splitDetails.some(detail => detail.amount < 0))));
  const flowColor = (flow: BarFlow) => flow === 'income' ? theme.palette.success.main
    : flow === 'expenses' ? theme.palette.error.main : theme.palette.info.main;
  const segmentColor = (series: SplitBarSeries) => {
    const base = flowColor(series.flow);
    const shade = series.colorIndex % 8;
    return shade % 2 ? lighten(base, 0.15 + Math.floor(shade / 2) * 0.13)
      : darken(base, Math.floor(shade / 2) * 0.14);
  };
  const tieredForecastBars = showForecast && showConfidenceTiers && !splitBars && incomeExpenseChartType === 'bar';
  const forecastTierOpacity: Record<ConfidenceTier, number> = theme.palette.mode === 'dark'
    ? { sure: 0.8, likely: 0.5, uncertain: 0.24 }
    : { sure: 0.75, likely: 0.45, uncertain: 0.18 };
  // One dashed bar per flow, or three stacked confidence segments that share its stack.
  const renderForecastBars = (flow: BarFlow) => {
    const { key } = FORECAST_FLOWS.find(item => item.flow === flow)!;
    const color = flowColor(flow);
    const name = `${t(`forecast.${flow}`)} (${t('forecast.expected')})`;
    const segments = tieredForecastBars
      ? CONFIDENCE_TIERS.map(tier => ({ dataKey: tierDataKey(key, tier), opacity: forecastTierOpacity[tier],
        name: `${name} · ${t(`forecast.confidenceTier.${tier}`)}`, top: tier === 'uncertain' }))
      : [{ dataKey: `forecast${key}`, opacity: 0.38, name, top: true }];
    return segments.map(segment => (
      <Bar isAnimationActive={false}
        key={segment.dataKey}
        dataKey={segment.dataKey}
        stackId={flow}
        fill={alpha(color, segment.opacity)}
        stroke={color}
        strokeDasharray="4 2"
        radius={segment.top ? [2, 2, 0, 0] : 0}
        maxBarSize={36}
        name={segment.name}
        {...(tieredForecastBars ? { legendType: 'none' as const } : {})}
      />
    ));
  };
  const renderForecastTierDetails = (row: any, flow: BarFlow) => {
    const { key } = FORECAST_FLOWS.find(item => item.flow === flow)!;
    if (!(row.isForecast || row.hasGapForecast) || splitBars || row[tierDataKey(key, 'sure')] === undefined) return null;
    const amount = (tier: ConfidenceTier) => row[originalTierDataKey(key, tier)] ?? row[tierDataKey(key, tier)];
    const tiers = CONFIDENCE_TIERS.filter(tier => Math.abs(amount(tier)) >= 0.005);
    if (tiers.length === 0) return null;
    return (
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', pl: 1, mb: 0.5 }}>
        {tiers.map(tier => {
          const value = amount(tier);
          return `${t(`forecast.confidenceTier.${tier}`)} ${value < 0 ? '-' : ''}${formatCurrency(Math.abs(value), {
            minimumFractionDigits: 2, maximumFractionDigits: 2,
          })}`;
        }).join(' · ')}
      </Typography>
    );
  };
  const renderSplitDetails = (row: any, flow: BarFlow) => splitBars && (
    <Box sx={{ pl: 1, mb: 0.5 }}>
      {(row.splitDetails || []).filter((detail: SplitBarDetail) => detail.flow === flow).map((detail: SplitBarDetail) => (
        <Box key={detail.dataKey} sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
          <Box sx={{ width: 8, height: 8, flexShrink: 0, borderRadius: '2px', bgcolor: segmentColor(detail) }} />
          <Typography variant="caption" sx={{ flex: 1 }}>{detail.label}</Typography>
          <Typography variant="caption" sx={{ fontWeight: 500, pl: 1 }}>
            {detail.amount < 0 ? '-' : ''}{formatCurrencyValue(Math.abs(detail.amount))}
          </Typography>
        </Box>
      ))}
    </Box>
  );

  // Get combined net position data (historical + forecast with P10/P50/P90 scenarios)
  // Current ranges project to the selected horizon; past custom ranges stay historical.
  const getCombinedNetPositionData = useCallback(() => {
    const baseHistoricalData = getNetPositionData();
    
    const today = new Date();
    const todayStr = format(today, 'yyyy-MM-dd');
    const forecastEndDateStr = projectionEndDate;

    // Only add forecast data in daily aggregation mode
    if (!rangeEndsToday || aggregationPeriod !== 'daily' || !forecastData?.dailyForecasts || baseHistoricalData.length === 0) {
      return baseHistoricalData.map((item: any) => ({
        ...item,
        forecastCumulative: undefined,
        forecastAfterInvesting: undefined,
        forecastInvestedCumulative: undefined,
        p10Cumulative: undefined,
        p50Cumulative: undefined,
        p90Cumulative: undefined,
        isInGap: false,
      }));
    }

    // Use today as the actual end date for historical data
    const actualEndDate = todayStr;
    const actualHistoricalData = baseHistoricalData.filter((item: any) => item.date <= actualEndDate);
    const chartEndDate = forecastEndDateStr;

    if (actualHistoricalData.length === 0) {
      return baseHistoricalData.map((item: any) => ({
        ...item,
        forecastCumulative: undefined,
        forecastAfterInvesting: undefined,
        forecastInvestedCumulative: undefined,
        p10Cumulative: undefined,
        p50Cumulative: undefined,
        p90Cumulative: undefined,
        isInGap: false,
      }));
    }

    // The projection starts from the last day with data. Days after it have no
    // actuals, so they take the server's prediction (made as of that day).
    const anchorDate = gapPeriodInfo.hasGap && gapPeriodInfo.gapStartDate
      ? gapPeriodInfo.gapStartDate
      : actualHistoricalData[actualHistoricalData.length - 1].date;
    const observedData = actualHistoricalData.filter((item: any) => item.date <= anchorDate);
    const anchor = observedData[observedData.length - 1] ?? actualHistoricalData[actualHistoricalData.length - 1];
    const startingCumulative = anchor.cumulative;
    const startingAfterInvesting = anchor.historicalAfterInvesting;
    const startingInvested = anchor.historicalInvestedCumulative;

    const scenarioByDate = (daily: any[] | undefined) => new Map<string, any>((daily || [])
      .map((day: any) => [day.date, day]));
    const p10ByDate = scenarioByDate(forecastData.scenarios?.p10?.daily);
    const p50ByDate = scenarioByDate(forecastData.scenarios?.p50?.daily);
    const p90ByDate = scenarioByDate(forecastData.scenarios?.p90?.daily);
    const forecastByDate = scenarioByDate(forecastData.dailyForecasts);
    const intervalsByDate = new Map<string, any>((forecastData.predictionIntervals?.daily || [])
      .map((day: any) => [day.date, day]));
    const hasIntervals = intervalsByDate.size > 0;
    const boundsFor = (date: string) => {
      const interval = intervalsByDate.get(date);
      return useOperatingBasis ? interval?.cumulativeOperatingCashFlow : interval?.cumulativeCashFlow;
    };
    // Interval sums run from the forecast's first day; drop any part on or before the anchor.
    const anchorBounds = boundsFor(anchorDate);

    const historicalData = observedData.map((item: any) => ({
      ...item,
      historicalCumulative: item.cumulative,
      forecastCumulative: undefined,
      forecastAfterInvesting: undefined,
      forecastInvestedCumulative: undefined,
      p10Cumulative: undefined,
      p50Cumulative: undefined,
      p90Cumulative: undefined,
      isInGap: false,
      isForecast: false,
    }));
    // Bridge point: both lines meet at the anchor.
    historicalData[historicalData.length - 1] = {
      ...historicalData[historicalData.length - 1],
      forecastCumulative: startingCumulative,
      forecastAfterInvesting: startingAfterInvesting,
      forecastInvestedCumulative: startingInvested,
      p10Cumulative: startingCumulative,
      p50Cumulative: startingCumulative,
      p90Cumulative: startingCumulative,
      forecastRange: hasIntervals ? [startingCumulative, startingCumulative] : undefined,
    };

    const projectionDates = [...new Set([
      ...actualHistoricalData.filter((item: any) => item.date > anchorDate).map((item: any) => item.date),
      ...forecastData.dailyForecasts.map((d: any) => d.date)
        .filter((date: string) => date > anchorDate && date <= chartEndDate),
    ])].sort();

    let expectedCumulative = startingCumulative;
    let afterInvesting: number | undefined = startingAfterInvesting;
    let investedCumulative: number | undefined = startingInvested;
    let p10Cumulative = startingCumulative;
    let p50Cumulative = startingCumulative;
    let p90Cumulative = startingCumulative;

    const forecastEntries = projectionDates.map((date: string) => {
      const d = forecastByDate.get(date);
      const expectedCashFlow = d ? getCashFlowForForecast(d, useOperatingBasis) : 0;
      expectedCumulative += expectedCashFlow;
      const investments = d ? getForecastInvestments(d) : 0;
      // Missing investment data breaks the after-investing projection; later days cannot fill that gap.
      afterInvesting = afterInvesting !== undefined && investments !== undefined
        ? afterInvesting + expectedCashFlow - investments
        : undefined;
      investedCumulative = investedCumulative !== undefined && investments !== undefined
        ? investedCumulative + investments
        : undefined;

      if (d) {
        p10Cumulative += getCashFlowForForecast(p10ByDate.get(date) || d, useOperatingBasis);
        p50Cumulative += getCashFlowForForecast(p50ByDate.get(date) || d, useOperatingBasis);
        p90Cumulative += getCashFlowForForecast(p90ByDate.get(date) || d, useOperatingBasis);
      }
      const bounds = boundsFor(date);
      const offset = (key: 'p10' | 'p50' | 'p90') => startingCumulative + bounds[key] - (anchorBounds?.[key] ?? 0);
      const lower = bounds ? offset('p10') : undefined;
      const median = bounds ? offset('p50') : undefined;
      const upper = bounds ? offset('p90') : undefined;

      return {
        date,
        historicalCumulative: undefined,
        cumulative: expectedCumulative,
        forecastCumulative: expectedCumulative,
        forecastAfterInvesting: afterInvesting,
        forecastInvestedCumulative: investedCumulative,
        p10Cumulative: lower ?? p10Cumulative,
        p50Cumulative: median ?? p50Cumulative,
        p90Cumulative: upper ?? p90Cumulative,
        forecastRange: lower !== undefined && upper !== undefined ? [lower, upper] : undefined,
        isForecast: true,
        isInGap: date <= todayStr,
      };
    });

    return [...historicalData, ...forecastEntries];
  }, [getNetPositionData, forecastData, aggregationPeriod, gapPeriodInfo, rangeEndsToday, useOperatingBasis, projectionEndDate]);

  const rawNetPositionData = activeTab === TAB_NET_POSITION ? getCombinedNetPositionData() : [];
  // The before/after investing switch only matters when money actually moved.
  const hasInvestmentActivity = rawNetPositionData.some((day: any) =>
    (day.historicalInvestedCumulative ?? 0) !== 0 || (day.forecastInvestedCumulative ?? 0) !== 0);
  const netPositionBasis: InvestmentBasis = hasInvestmentActivity ? investmentBasis : 'before';
  const netPositionData = applyInvestmentBasis(rawNetPositionData, netPositionBasis);
  const hasProjection = netPositionData.some((day: any) => day.isForecast);
  // The shared formatter drops signs; this chart is read relative to zero.
  const formatSignedCurrencyValue = (value: number) => `${value < 0 ? '-' : ''}${formatCurrencyValue(Math.abs(value))}`;
  const hasNetPositionBand = netPositionData.some((day: any) => Array.isArray(day.forecastRange));

  return (
    <Paper
      sx={(theme) => ({
        p: 2,
        mb: 3,
        background: theme.palette.mode === 'dark'
          ? 'linear-gradient(135deg, rgba(30, 30, 30, 0.6) 0%, rgba(20, 20, 20, 0.4) 100%)'
          : 'linear-gradient(135deg, rgba(255, 255, 255, 0.8) 0%, rgba(255, 255, 255, 0.6) 100%)',
        backdropFilter: 'blur(20px)',
        borderRadius: '20px',
        border: `1px solid ${theme.palette.divider}`,
        boxShadow: theme.palette.mode === 'dark'
          ? '0 8px 32px 0 rgba(0, 0, 0, 0.3)'
          : '0 8px 32px 0 rgba(31, 38, 135, 0.15)',
        transition: 'transform 0.3s ease-in-out, box-shadow 0.3s ease-in-out',
        '&:hover': {
          transform: 'translateY(-4px)',
          boxShadow: theme.palette.mode === 'dark'
            ? '0 12px 40px 0 rgba(0, 0, 0, 0.4)'
            : '0 12px 40px 0 rgba(31, 38, 135, 0.2)',
        },
      })}
    >
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1.5, flexWrap: 'wrap', gap: 1 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          {/* <Typography variant="h6">{t('title')}</Typography> */}

          {/* View switcher icons */}
          <Box sx={{ 
            display: 'flex', 
            gap: 1, 
            ml: 1,
            p: 0.5,
            bgcolor: (theme) => theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.03)',
            borderRadius: '12px',
          }}>
            <MuiTooltip title={t('tabs.history')}>
              <IconButton
                size="small"
                onClick={() => setActiveTab(TAB_HISTORY)}
                sx={{
                  bgcolor: activeTab === TAB_HISTORY ? 'primary.main' : 'transparent',
                  color: activeTab === TAB_HISTORY ? 'primary.contrastText' : 'text.secondary',
                  borderRadius: '8px',
                  transition: 'all 0.2s',
                  '&:hover': {
                    bgcolor: activeTab === TAB_HISTORY ? 'primary.dark' : 'action.hover',
                  },
                }}
              >
                <TimelineIcon fontSize="small" />
              </IconButton>
            </MuiTooltip>
            <MuiTooltip title={t('tabs.netPosition')}>
              <IconButton
                size="small"
                onClick={() => setActiveTab(TAB_NET_POSITION)}
                sx={{
                  bgcolor: activeTab === TAB_NET_POSITION ? 'primary.main' : 'transparent',
                  color: activeTab === TAB_NET_POSITION ? 'primary.contrastText' : 'text.secondary',
                  borderRadius: '8px',
                  transition: 'all 0.2s',
                  '&:hover': {
                    bgcolor: activeTab === TAB_NET_POSITION ? 'primary.dark' : 'action.hover',
                  },
                }}
              >
                <AccountBalanceIcon fontSize="small" />
              </IconButton>
            </MuiTooltip>
            <MuiTooltip title={t('tabs.allocation')}>
              <IconButton
                size="small"
                aria-label={t('tabs.allocation')}
                aria-pressed={activeTab === TAB_ALLOCATION}
                onClick={() => setActiveTab(TAB_ALLOCATION)}
                sx={{
                  bgcolor: activeTab === TAB_ALLOCATION ? 'primary.main' : 'transparent',
                  color: activeTab === TAB_ALLOCATION ? 'primary.contrastText' : 'text.secondary',
                  borderRadius: '8px',
                  transition: 'all 0.2s',
                  '&:hover': { bgcolor: activeTab === TAB_ALLOCATION ? 'primary.dark' : 'action.hover' },
                }}
              >
                <StackedLineChartIcon fontSize="small" />
              </IconButton>
            </MuiTooltip>
          </Box>

        </Box>
        {activeTab === TAB_HISTORY && (
          <Box
            aria-label={t('settings.toolbar', { defaultValue: 'Chart controls' })}
            sx={{
              display: 'flex',
              gap: 0.5,
              alignItems: 'center',
              flexWrap: 'wrap',
              p: 0.5,
              borderRadius: '12px',
              bgcolor: (theme) => theme.palette.mode === 'dark'
                ? 'rgba(255,255,255,0.05)'
                : 'rgba(0,0,0,0.03)',
            }}
          >
            <ToggleButtonGroup 
              value={yAxisScale} 
              exclusive 
              onChange={(_, newScale) => newScale && setYAxisScale(newScale)} 
              size="small"
              sx={toolbarToggleGroupSx}
            >
              <MuiTooltip title={shouldUseLogScale(chartHistory) && yAxisScale === 'linear' ? t('scales.logRecommendedHint') : t('scales.linear')}>
                <ToggleButton 
                  value="linear"
                  sx={{
                    position: 'relative',
                    ...(shouldUseLogScale(chartHistory) && yAxisScale === 'linear' && {
                      '&::after': {
                        content: '"!"',
                        position: 'absolute',
                        top: 2,
                        right: 2,
                        width: 6,
                        height: 6,
                        borderRadius: '50%',
                        backgroundColor: 'info.main',
                      },
                    }),
                  }}
                >
                  {t('scales.linear')}
                </ToggleButton>
              </MuiTooltip>
              <MuiTooltip title={t('scales.log')}>
                <ToggleButton value="log">{t('scales.log')}</ToggleButton>
              </MuiTooltip>
            </ToggleButtonGroup>

            <ToggleButtonGroup
              value={aggregationPeriod}
              exclusive
              onChange={(_, newPeriod) => {
                if (newPeriod) {
                  setAggregationPeriod(newPeriod);
                  setHoveredDate(null);
                }
              }}
              size="small"
              sx={{
                borderRadius: '9px',
                '& .MuiToggleButton-root': {
                  border: 'none',
                  borderRadius: '7px !important',
                  px: 1.25,
                  py: 0.5,
                  color: 'text.secondary',
                  '&.Mui-selected': {
                    bgcolor: 'background.paper',
                    color: 'primary.main',
                    boxShadow: '0 2px 8px rgba(0,0,0,0.1)',
                    fontWeight: 600,
                  },
                  '&:hover': {
                    bgcolor: 'rgba(0,0,0,0.05)',
                  }
                }
              }}
            >
              <ToggleButton value="daily">{t('periods.daily')}</ToggleButton>
              <ToggleButton value="weekly">{t('periods.weekly')}</ToggleButton>
              <ToggleButton value="monthly">{t('periods.monthly')}</ToggleButton>
            </ToggleButtonGroup>

            <MuiTooltip title={t('settings.button', { defaultValue: 'Chart options' })}>
              <IconButton
                size="small"
                aria-label={t('settings.button', { defaultValue: 'Chart options' })}
                onClick={(event) => setSettingsAnchorEl(event.currentTarget)}
                sx={{
                  bgcolor: 'transparent',
                  color: 'text.secondary',
                  borderRadius: '10px',
                  '&:hover': {
                    bgcolor: 'action.hover',
                  },
                }}
              >
                <TuneIcon fontSize="small" />
              </IconButton>
            </MuiTooltip>
          </Box>
        )}
        {activeTab === TAB_NET_POSITION && rangeEndsToday && aggregationPeriod === 'daily' && (
          <Box
            aria-label={t('projection.toolbar', { defaultValue: 'Projection controls' })}
            sx={{
              display: 'flex',
              gap: 0.5,
              alignItems: 'center',
              flexWrap: 'wrap',
              p: 0.5,
              borderRadius: '12px',
              bgcolor: (theme) => theme.palette.mode === 'dark'
                ? 'rgba(255,255,255,0.05)'
                : 'rgba(0,0,0,0.03)',
            }}
          >
            {hasInvestmentActivity && (
              <>
                <ToggleButtonGroup
                  value={investmentBasis}
                  exclusive
                  onChange={(_, basis: InvestmentBasis | null) => basis && setInvestmentBasis(basis)}
                  size="small"
                  aria-label={t('projection.basisLabel', { defaultValue: 'Investments' })}
                  sx={toolbarToggleGroupSx}
                >
                  <ToggleButton value="before">{t('projection.basis.before', { defaultValue: 'Before investing' })}</ToggleButton>
                  <ToggleButton value="after">{t('projection.basis.after', { defaultValue: 'After investing' })}</ToggleButton>
                </ToggleButtonGroup>
                <Divider orientation="vertical" flexItem sx={{ mx: 0.25 }} />
              </>
            )}
            <Typography id="projection-until-label" variant="caption" sx={{ color: 'text.secondary', px: 0.75 }}>
              {t('projection.until', { defaultValue: 'Projection until:' })}
            </Typography>
            <ToggleButtonGroup
              value={projectionHorizon}
              exclusive
              onChange={(event, horizon: ProjectionHorizon | null) => {
                // Custom only applies once a date is confirmed in the picker.
                if (horizon === 'custom') openCustomProjection(event.currentTarget as HTMLElement);
                else if (horizon) setSelectedProjectionHorizon(horizon);
              }}
              size="small"
              aria-labelledby="projection-until-label"
              sx={toolbarToggleGroupSx}
            >
              {PROJECTION_HORIZONS.map((horizon) => (
                <ToggleButton
                  key={horizon}
                  value={horizon}
                  onClick={horizon === 'custom' && projectionHorizon === 'custom'
                    ? (event) => openCustomProjection(event.currentTarget)
                    : undefined}
                >
                  {t(`projection.horizon.${horizon}`, { defaultValue: { eom: 'EOM', '1m': '1M', custom: 'Custom' }[horizon] })}
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
          </Box>
        )}
        <Popover
          open={Boolean(customProjectionAnchor)}
          anchorEl={customProjectionAnchor}
          onClose={() => setCustomProjectionAnchor(null)}
          anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
          transformOrigin={{ vertical: 'top', horizontal: 'right' }}
          slotProps={{ paper: { sx: { mt: 1, p: 2, borderRadius: 2, width: 280 } } }}
        >
          <LocalizationProvider dateAdapter={AdapterDateFns}>
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <DatePicker
                label={t('projection.customDate', { defaultValue: 'Project until' })}
                value={draftProjectionEnd}
                onChange={setDraftProjectionEnd}
                minDate={projectionDateLimits.min}
                maxDate={projectionDateLimits.max}
                slotProps={{ textField: { size: 'small', fullWidth: true } }}
              />
              <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1 }}>
                <Button size="small" onClick={() => setCustomProjectionAnchor(null)}>
                  {t('projection.cancel', { defaultValue: 'Cancel' })}
                </Button>
                <Button size="small" variant="contained" disabled={!draftProjectionEnd || !isValid(draftProjectionEnd)} onClick={applyCustomProjection}>
                  {t('projection.apply', { defaultValue: 'Apply' })}
                </Button>
              </Box>
            </Box>
          </LocalizationProvider>
        </Popover>
      </Box>
      <Popover
        open={settingsOpen}
        anchorEl={settingsAnchorEl}
        onClose={() => setSettingsAnchorEl(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        transformOrigin={{ vertical: 'top', horizontal: 'right' }}
        slotProps={{
          paper: {
            sx: {
              mt: 1,
              px: 1.5,
              py: 1,
              minWidth: 260,
              borderRadius: '12px',
            },
          }
        }}
      >
        <Typography variant="subtitle2" sx={{ px: 1, pt: 0.5, pb: 1 }}>
          {t('settings.title', { defaultValue: 'Chart options' })}
        </Typography>
        <Box sx={{ px: 0.5, pb: 1 }}>
          <Typography
            variant="caption"
            sx={{ display: 'block', color: 'text.secondary', mb: 0.75 }}
          >
            {t('settings.chartType', { defaultValue: 'Chart type' })}
          </Typography>
          <ToggleButtonGroup
            value={incomeExpenseChartType}
            exclusive
            fullWidth
            size="small"
            aria-label={t('settings.chartType', { defaultValue: 'Chart type' })}
            onChange={(_, nextType: IncomeExpenseChartType | null) => {
              if (nextType) setIncomeExpenseChartType(nextType);
            }}
          >
            <ToggleButton value="line">
              {t('settings.line', { defaultValue: 'Line' })}
            </ToggleButton>
            <ToggleButton value="bar">
              {t('settings.bar', { defaultValue: 'Bar' })}
            </ToggleButton>
          </ToggleButtonGroup>
        </Box>
        {incomeExpenseChartType === 'bar' && (
          <Box sx={{ px: 0.5, pb: 1 }}>
            <Typography variant="caption" sx={{ display: 'block', color: 'text.secondary', mb: 0.75 }}>
              {t('settings.splitBy', { defaultValue: 'Split by' })}
            </Typography>
            <ToggleButtonGroup
              value={barSplitBy}
              exclusive
              fullWidth
              size="small"
              aria-label={t('settings.splitBy', { defaultValue: 'Split by' })}
              onChange={(_, nextSplit: BarSplitBy | null) => { if (nextSplit) setBarSplitBy(nextSplit); }}
            >
              <ToggleButton value="none">{t('settings.noSplit', { defaultValue: 'None' })}</ToggleButton>
              <ToggleButton value="subcategory">{t('settings.subcategories', { defaultValue: 'Subcategories' })}</ToggleButton>
              <ToggleButton value="vendor">{t('settings.vendor', { defaultValue: 'Vendor' })}</ToggleButton>
            </ToggleButtonGroup>
          </Box>
        )}
        <Divider sx={{ mb: 0.5 }} />
        <FormGroup sx={{ px: 0.5 }}>
          <FormControlLabel
            control={
              <Switch
                size="small"
                checked={includeCardRepayments}
                onChange={(_, checked) => setIncludeCardRepayments(checked)}
              />
            }
            label={t('settings.cardRepayments', { defaultValue: 'Include card repayments' })}
          />
          <FormControlLabel
            control={
              <Switch
                size="small"
                checked={includeCapitalReturns}
                onChange={(_, checked) => setIncludeCapitalReturns(checked)}
              />
            }
            label={t('settings.capitalReturns', { defaultValue: 'Include capital returns' })}
          />
          <Divider sx={{ my: 0.5 }} />
          <FormControlLabel
            control={
              <Switch
                size="small"
                checked={showRollingAverages}
                onChange={(_, checked) => setShowRollingAverages(checked)}
              />
            }
            label={t('settings.rollingAverages', { defaultValue: 'Show 30-day daily averages' })}
          />
          <FormControlLabel
            control={
              <Switch
                size="small"
                checked={showForecast}
                onChange={(_, checked) => setShowForecast(checked)}
                disabled={!hasForecastSeries}
              />
            }
            label={t('settings.showForecast', { defaultValue: 'Show forecast' })}
          />
        </FormGroup>
      </Popover>
      {/* Tab 0: Daily Income vs Expenses with Forecast */}
      {activeTab === TAB_HISTORY && (
        <>
          {showRollingAverages && <Typography variant="caption" color="text.secondary" sx={{ display: 'block', textAlign: 'center', mb: 1 }}>
            {t('rolling.caption')}
          </Typography>}
          {showRollingAverages && rolling.loading && <Typography variant="caption" role="status">{t('rolling.loading')}</Typography>}
          {showRollingAverages && rolling.error && <Alert severity="warning" sx={{ mb: 1 }}
            action={<Button color="inherit" onClick={() => void rolling.refresh()}>{t('rolling.retry')}</Button>}>{t('rolling.error')}</Alert>}
          {hasForecastSeries && (
            <Typography
              variant="body2"
              sx={{
                color: "text.secondary",
                mb: 1,
                textAlign: 'center'
              }}>
              {selectedPeriodLabel} + {t('forecast.nextMonth', { defaultValue: 'One month forecast' })}
              {` — ${t('settings.showForecast')}: ${showForecast ? t('settings.on', { defaultValue: 'On' }) : t('settings.off', { defaultValue: 'Off' })}`}
            </Typography>
          )}
          {aggregationPeriod !== 'daily' && hasForecastSeries && (
            <Typography
              variant="body2"
              sx={{
                color: "text.secondary",
                mb: 1,
                textAlign: 'center'
              }}>
              Switch to Daily view to see forecast predictions
            </Typography>
          )}
          <ResponsiveContainer width="100%" height={350} minHeight={350}>
            <ComposedChart
              data={splitChart?.data || dailyChartData}
              stackOffset={splitBars ? 'sign' : 'none'}
              onClick={handleChartAreaClick}
              style={{ cursor: 'pointer' }}
              margin={{ top: 10, right: 10, left: 0, bottom: 0 }}
              barGap={1}
              barCategoryGap="5%"
            >
          <CartesianGrid strokeDasharray="3 3" stroke={theme.palette.divider} vertical={false} opacity={0.5} />
          <XAxis 
            dataKey="date" 
            tickFormatter={formatXAxis} 
            tick={{ fill: theme.palette.text.secondary, fontSize: 12 }} 
            axisLine={false}
            tickLine={false}
            dy={10}
          />
          {/* Net investment withdrawals extend the cash-flow axis below zero. */}
          <YAxis
            tick={{ fill: theme.palette.text.secondary, fontSize: 12 }}
            tickFormatter={yAxisScale === 'log' ? formatYAxisLog : (value: number) =>
              `${value < 0 ? '-' : ''}${formatCurrencyValue(Math.abs(value))}`}
            domain={incomeExpenseYAxisConfig.domain}
            allowDataOverflow={incomeExpenseYAxisConfig.allowDataOverflow}
            scale="linear"
            allowDecimals={yAxisScale === 'log'}
            axisLine={false}
            tickLine={false}
          />
          <Tooltip
            content={({ active, payload }) => {
              if (!active || !payload || payload.length === 0) return null;
              const data = payload[0].payload;
              if (data.isForecast && !showForecast) return null;
              const isForecast = data.isForecast || (data.hasGapForecast && showForecast);
              // A gap day with a prediction reads as a forecast; without one it is just missing.
              const isInGap = data.isInGap && !isForecast;

              // Use the matching historical/forecast fields and preserve legitimate zero values.
              const formatAmount = isForecast
                ? (value: number) => formatCurrency(value, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
                : formatCurrencyValue;
              const income = isForecast
                ? (data.originalForecastIncome ?? data.forecastIncome ?? 0)
                : (data.originalIncome ?? data.income ?? 0);
              const expenses = isForecast
                ? (data.originalForecastExpenses ?? data.forecastExpenses ?? 0)
                : (data.originalExpenses ?? data.expenses ?? 0);
              const investments = isForecast
                ? (data.originalForecastInvestments ?? data.forecastInvestments)
                : (data.originalInvestments ?? data.investments ?? 0);

              return (
                <Paper sx={(theme) => ({ 
                  p: 2, 
                  background: theme.palette.mode === 'dark' ? 'rgba(30, 30, 30, 0.9)' : 'rgba(255, 255, 255, 0.9)',
                  backdropFilter: 'blur(8px)',
                  border: `1px solid ${theme.palette.divider}`,
                  borderRadius: '12px',
                  boxShadow: '0 4px 20px rgba(0,0,0,0.15)',
                  maxHeight: 400,
                  overflowY: 'auto',
                  pointerEvents: 'auto',
                })}>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1 }}>
                    <Typography variant="body2" sx={{
                      fontWeight: "bold"
                    }}>
                      {format(parseLocalDate(data.date), 'MMM dd, yyyy')}
                    </Typography>
                    {data.isInGap && <Chip label={t('legend.noData')} size="small" color="default" />}
                    {isForecast && <Chip label="Forecast" size="small" color="warning" />}
                  </Box>
                  <Typography variant="body2" color={isInGap ? 'text.secondary' : 'success.main'}>
                    {t('legend.income')}: {formatAmount(income)}{isInGap ? ` (${t('legend.noData')})` : ''}
                  </Typography>
                  {renderSplitDetails(data, 'income')}
                  {renderForecastTierDetails(data, 'income')}
                  <Typography variant="body2" color={isInGap ? 'text.secondary' : 'error.main'}>
                    {t('legend.expenses')}: {formatAmount(expenses)}{isInGap ? ` (${t('legend.noData')})` : ''}
                  </Typography>
                  {renderSplitDetails(data, 'expenses')}
                  {renderForecastTierDetails(data, 'expenses')}
                  {investments !== undefined && (
                    <Typography variant="body2" color={isInGap ? 'text.secondary' : 'info.main'}>
                      {t('legend.investments')}: {investments < 0 ? '-' : ''}{formatAmount(Math.abs(investments))}{isInGap ? ` (${t('legend.noData')})` : ''}
                    </Typography>
                  )}
                  {renderSplitDetails(data, 'investments')}
                  {renderForecastTierDetails(data, 'investments')}
                  {hasRollingAverages && data.rolling && <Box sx={{ mt: 1, pt: 1, borderTop: 1, borderColor: 'divider' }}>
                    <Typography variant="caption" sx={{ fontWeight: 600 }}>{t('rolling.title')}</Typography>
                    <Typography variant="caption" sx={{ display: 'block' }}>
                      {format(parseLocalDate(data.rolling.windowStart), 'MMM dd, yyyy')} – {format(parseLocalDate(data.rolling.date), 'MMM dd, yyyy')}
                    </Typography>
                    {(['income', 'expenses', 'investments'] as BarFlow[]).map(flow => <Typography key={flow} variant="body2" color={flowColor(flow)}>
                      {t(`legend.${flow}`)}: {data.rolling[flow] < 0 ? '-' : ''}{formatCurrency(Math.abs(data.rolling[flow]), { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </Typography>)}
                  </Box>}
                </Paper>
              );
            }}
          />
          <Legend content={splitBars || tieredForecastBars ? () => (
            <Box sx={{ display: 'flex', justifyContent: 'center', flexWrap: 'wrap', gap: 2, pt: 1 }}>
              {(['income', 'expenses', 'investments'] as BarFlow[]).map(flow => (
                <Box key={flow} sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                  <Box sx={{ width: 12, height: 12, bgcolor: flowColor(flow) }} />
                  <Typography variant="caption" color={flowColor(flow)}>{t(`legend.${flow}`)}</Typography>
                </Box>
              ))}
              {tieredForecastBars ? (
                <MuiTooltip title={t('forecast.confidenceLegendHint')}>
                  <Box aria-label={t('forecast.confidenceLegendHint')} sx={{ display: 'flex', alignItems: 'center', gap: 1.5, cursor: 'help' }}>
                    {CONFIDENCE_TIERS.map(tier => (
                      <Box key={tier} sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                        <Box sx={{ width: 12, height: 12, border: '1px dashed', borderColor: 'text.secondary',
                          bgcolor: alpha(theme.palette.text.primary, forecastTierOpacity[tier]) }} />
                        <Typography variant="caption" color="text.secondary">{t(`forecast.confidenceTier.${tier}`)}</Typography>
                      </Box>
                    ))}
                  </Box>
                </MuiTooltip>
              ) : showForecast && hasForecastSeries && (
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                  <Box sx={{ width: 12, height: 12, border: '1px dashed', borderColor: 'text.secondary', bgcolor: 'action.hover' }} />
                  <Typography variant="caption" color="text.secondary">{t('forecast.expected')}</Typography>
                </Box>
              )}
              {hasRollingAverages && <Typography variant="caption" color="text.secondary">{t('rolling.legend')}</Typography>}
            </Box>
          ) : undefined} />

          {splitChart ? (
            splitChart.series.map(series => (
              <Bar
                key={series.dataKey}
                dataKey={series.dataKey}
                stackId={series.flow}
                fill={series.isForecast ? alpha(segmentColor(series), 0.38) : segmentColor(series)}
                stroke={series.isForecast ? segmentColor(series) : theme.palette.background.paper}
                strokeWidth={series.isForecast ? 1 : 0.5}
                strokeDasharray={series.isForecast ? '4 2' : undefined}
                maxBarSize={36}
                name={series.label}
                isAnimationActive={false}
              />
            ))
          ) : incomeExpenseChartType === 'bar' ? (
            <>
              <Bar isAnimationActive={false}
                dataKey="income"
                stackId="income"
                fill={theme.palette.success.main}
                radius={[2, 2, 0, 0]}
                maxBarSize={36}
                name={t('legend.income')}
              />
              <Bar isAnimationActive={false}
                dataKey="expenses"
                stackId="expenses"
                fill={theme.palette.error.main}
                radius={[2, 2, 0, 0]}
                maxBarSize={36}
                name={t('legend.expenses')}
              />
              <Bar isAnimationActive={false}
                dataKey="investments"
                stackId="investments"
                fill={theme.palette.info.main}
                radius={[2, 2, 0, 0]}
                maxBarSize={36}
                name={t('legend.investments')}
              />
              {showForecast && hasForecastSeries && renderForecastBars('income')}
              {showForecast && hasForecastSeries && renderForecastBars('expenses')}
              {showForecast && hasInvestmentForecastSeries && renderForecastBars('investments')}
            </>
          ) : (
            <>
              <Line isAnimationActive={false}
                type="monotone"
                dataKey="income"
                stroke={theme.palette.success.main}
                strokeWidth={3}
                dot={false}
                activeDot={{ r: 6, strokeWidth: 0 }}
                name={t('legend.income')}
              />
              <Line isAnimationActive={false}
                type="monotone"
                dataKey="expenses"
                stroke={theme.palette.error.main}
                strokeWidth={3}
                dot={false}
                activeDot={{ r: 6, strokeWidth: 0 }}
                name={t('legend.expenses')}
              />
              <Line isAnimationActive={false}
                type="monotone"
                dataKey="investments"
                stroke={theme.palette.info.main}
                strokeWidth={3}
                dot={false}
                activeDot={{ r: 6, strokeWidth: 0 }}
                name={t('legend.investments')}
              />
              {showForecast && hasForecastSeries && (
                <Line isAnimationActive={false}
                  type="monotone"
                  dataKey="forecastIncome"
                  stroke={theme.palette.success.light}
                  strokeWidth={2}
                  strokeDasharray="5 5"
                  dot={false}
                  name={`${t('forecast.income')} (${t('forecast.expected')})`}
                />
              )}
              {showForecast && hasForecastSeries && (
                <Line isAnimationActive={false}
                  type="monotone"
                  dataKey="forecastExpenses"
                  stroke={theme.palette.error.light}
                  strokeWidth={2}
                  strokeDasharray="5 5"
                  dot={false}
                  name={`${t('forecast.expenses')} (${t('forecast.expected')})`}
                />
              )}
              {showForecast && hasInvestmentForecastSeries && (
                <Line isAnimationActive={false}
                  type="monotone"
                  dataKey="forecastInvestments"
                  stroke={theme.palette.info.light}
                  strokeWidth={2}
                  strokeDasharray="5 5"
                  dot={false}
                  name={`${t('forecast.investments')} (${t('forecast.expected')})`}
                />
              )}
            </>
          )}
          {hasRollingAverages && (['income', 'expenses', 'investments'] as BarFlow[]).map(flow => <Line
            key={`rolling-${flow}`} type="linear"
            dataKey={`rolling${flow[0].toUpperCase()}${flow.slice(1)}`}
            stroke={flowColor(flow)} strokeWidth={2} strokeDasharray="3 3" dot={hasSingleRollingPoint}
            name={t('rolling.series', { flow: t(`legend.${flow}`) })} isAnimationActive={false} />)}
          {/* No data zone - grey shaded area for gap period where we don't have scraped data */}
          {gapPeriodInfo.hasGap && gapPeriodInfo.gapStartDate && (
            <ReferenceArea
              x1={gapPeriodInfo.gapStartDate}
              x2={gapPeriodInfo.gapEndDate}
              fill={theme.palette.grey[500]}
              fillOpacity={0.15}
              strokeDasharray="4 4"
              stroke={theme.palette.grey[500]}
              strokeOpacity={0.5}
              label={{
                value: t('legend.noData'),
                position: 'center',
                fill: theme.palette.grey[600],
                fontSize: 12,
              }}
            />
          )}
        </ComposedChart>
      </ResponsiveContainer>

      {chartHistory.length > 0 && (
        <Box sx={{ mt: 2 }}>
          <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap', alignItems: 'flex-start' }}>
            {/* Avg Daily with rich hover tooltip */}
            <MuiTooltip
              arrow
              enterDelay={200}
              leaveDelay={150}
              slotProps={{
                tooltip: {
                  sx: {
                    maxWidth: 440,
                    p: 0,
                    bgcolor: 'background.paper',
                    color: 'text.primary',
                    border: (tt) => `1px solid ${tt.palette.divider}`,
                    borderRadius: '12px',
                    boxShadow: '0 8px 32px rgba(0,0,0,0.18)',
                    '& .MuiTooltip-arrow': {
                      color: 'background.paper',
                      '&::before': {
                        border: (tt) => `1px solid ${tt.palette.divider}`,
                      },
                    },
                  },
                },
              }}
              title={
                <Box sx={{ p: 2 }}>
                  <Typography
                    variant="caption"
                    sx={{
                      fontWeight: 700,
                      mb: 1.5,
                      display: 'block',
                      opacity: 0.6,
                      textTransform: 'uppercase',
                      letterSpacing: 0.5
                    }}>
                    {t('avgTooltip.heading')}
                  </Typography>
                  <Box sx={{ display: 'flex', gap: 1.5, flexWrap: 'wrap', mb: 1 }}>
                    <Typography variant="caption" color="error.main">↓ {t('legend.expenses')}</Typography>
                    <Typography variant="caption" color="success.main">↑ {t('legend.income')}</Typography>
                    <Typography variant="caption" color="info.main">◇ {t('legend.investments')}</Typography>
                  </Box>

                  {/* Daily averages */}
                  <Typography
                    variant="caption"
                    sx={{
                      fontWeight: 600,
                      mb: 0.5,
                      display: 'block',
                      opacity: 0.5
                    }}>
                    {t('avgTooltip.daily')}
                  </Typography>
                  {[
                    { label: t('avgTooltip.last7'), data: avgDailyMetrics.daily.last7 },
                    { label: t('avgTooltip.last30'), data: avgDailyMetrics.daily.last30 },
                    { label: t('avgTooltip.last90'), data: avgDailyMetrics.daily.last90 },
                  ].map(({ label, data: d }) => (
                    <Box key={label} sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', py: 0.3 }}>
                      <Typography variant="caption" sx={{
                        color: "text.secondary"
                      }}>{label}</Typography>
                      <Typography
                        variant="caption"
                        sx={{
                          fontWeight: 500,
                          ml: 2
                        }}>
                        {renderAverageValues(d)}
                      </Typography>
                    </Box>
                  ))}

                  <Divider sx={{ my: 1, opacity: 0.3 }} />

                  {/* Weekly averages */}
                  <Typography
                    variant="caption"
                    sx={{
                      fontWeight: 600,
                      mb: 0.5,
                      display: 'block',
                      opacity: 0.5
                    }}>
                    {t('avgTooltip.weekly')}
                  </Typography>
                  {[
                    { label: t('avgTooltip.thisWeek'), data: avgDailyMetrics.weekly.lastWeek },
                    { label: t('avgTooltip.lastMonth'), data: avgDailyMetrics.weekly.lastMonth },
                    { label: t('avgTooltip.last90'), data: avgDailyMetrics.weekly.last90 },
                  ].map(({ label, data: d }) => (
                    <Box key={label} sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', py: 0.3 }}>
                      <Typography variant="caption" sx={{
                        color: "text.secondary"
                      }}>{label}</Typography>
                      <Typography
                        variant="caption"
                        sx={{
                          fontWeight: 500,
                          ml: 2
                        }}>
                        {renderAverageValues(d)}
                      </Typography>
                    </Box>
                  ))}

                  <Divider sx={{ my: 1, opacity: 0.3 }} />

                  {/* Median & peaks */}
                  <Typography
                    variant="caption"
                    sx={{
                      fontWeight: 600,
                      mb: 0.5,
                      display: 'block',
                      opacity: 0.5
                    }}>
                    {t('avgTooltip.insights')}
                  </Typography>
                  <Box sx={{ display: 'flex', justifyContent: 'space-between', py: 0.3 }}>
                    <Typography variant="caption" sx={{
                      color: "text.secondary"
                    }}>{t('avgTooltip.median30')}</Typography>
                    <Typography
                      variant="caption"
                      sx={{
                        fontWeight: 500,
                        ml: 2
                      }}>
                      {renderAverageValues(avgDailyMetrics.median30)}
                    </Typography>
                  </Box>
                  <Box sx={{ display: 'flex', justifyContent: 'space-between', py: 0.3 }}>
                    <Typography variant="caption" sx={{
                      color: "text.secondary"
                    }}>{t('avgTooltip.allTimeAvg')}</Typography>
                    <Typography
                      variant="caption"
                      sx={{
                        fontWeight: 500,
                        ml: 2
                      }}>
                      {renderAverageValues(avgDailyMetrics.allTime)}
                    </Typography>
                  </Box>
                  {avgDailyMetrics.peakExpenseDay && (
                    <Box sx={{ display: 'flex', justifyContent: 'space-between', py: 0.3 }}>
                      <Typography variant="caption" sx={{
                        color: "text.secondary"
                      }}>{t('avgTooltip.peakExpense')}</Typography>
                      <Typography
                        variant="caption"
                        sx={{
                          fontWeight: 500,
                          color: "error.main",
                          ml: 2
                        }}>
                        {formatCurrencyValue(avgDailyMetrics.peakExpenseDay.expenses)} ({format(parseLocalDate(avgDailyMetrics.peakExpenseDay.date), 'MMM dd')})
                      </Typography>
                    </Box>
                  )}
                  {avgDailyMetrics.peakIncomeDay && avgDailyMetrics.peakIncomeDay.income > 0 && (
                    <Box sx={{ display: 'flex', justifyContent: 'space-between', py: 0.3 }}>
                      <Typography variant="caption" sx={{
                        color: "text.secondary"
                      }}>{t('avgTooltip.peakIncome')}</Typography>
                      <Typography
                        variant="caption"
                        sx={{
                          fontWeight: 500,
                          color: "success.main",
                          ml: 2
                        }}>
                        {formatCurrencyValue(avgDailyMetrics.peakIncomeDay.income)} ({format(parseLocalDate(avgDailyMetrics.peakIncomeDay.date), 'MMM dd')})
                      </Typography>
                    </Box>
                  )}
                </Box>
              }
            >
              <Box sx={{ cursor: 'default' }}>
                <Typography
                  variant="caption"
                  sx={{
                    color: "text.secondary",
                    display: 'block'
                  }}>
                  {t('patterns.avgByPeriod', {
                    period:
                      aggregationPeriod === 'daily'
                        ? t('periods.daily')
                        : aggregationPeriod === 'weekly'
                          ? t('periods.weekly')
                          : t('periods.monthly'),
                  })}
                </Typography>
                <Typography
                  variant="body2"
                  sx={{
                    fontWeight: "medium",
                    borderBottom: (tt) => `1px dashed ${alpha(tt.palette.text.secondary, 0.3)}`,
                    display: 'inline-block',
                    pb: 0.25
                  }}>
                  {renderAverageValues({ expenses: avgDailyMetrics.periodAvgExpenses,
                    income: avgDailyMetrics.periodAvgIncome, investments: avgDailyMetrics.periodAvgInvestments })}
                </Typography>
              </Box>
            </MuiTooltip>

            {chartTotalIncome > 0 && (
              <Box>
                <Typography
                  variant="caption"
                  sx={{
                    color: "text.secondary",
                    display: 'block'
                  }}>
                  {t('patterns.savingsRate')}
                </Typography>
                <Typography variant="body2" color={
                  ((chartTotalIncome - chartTotalExpenses) / chartTotalIncome) > 0.2
                    ? 'success.main'
                    : 'error.main'
                } sx={{
                  fontWeight: "medium"
                }}>
                  {(((chartTotalIncome - chartTotalExpenses) / chartTotalIncome) * 100).toFixed(1)}%
                </Typography>
              </Box>
            )}
            {chartTotalSalaryIncome > 0 && (
              <Box>
                <Typography
                  variant="caption"
                  sx={{
                    color: "text.secondary",
                    display: 'block'
                  }}>
                  {t('patterns.savingsRateSalary')}
                </Typography>
                <Typography variant="body2" color={
                  ((chartTotalSalaryIncome - chartTotalExpenses) / chartTotalSalaryIncome) > 0.2
                    ? 'success.main'
                    : 'error.main'
                } sx={{
                  fontWeight: "medium"
                }}>
                  {(((chartTotalSalaryIncome - chartTotalExpenses) / chartTotalSalaryIncome) * 100).toFixed(1)}%
                </Typography>
              </Box>
            )}
            {anomalies.length > 0 && (
              <Box>
                <Typography
                  variant="caption"
                  sx={{
                    color: "text.secondary",
                    display: 'block'
                  }}>
                  {t('patterns.anomalies')}
                </Typography>
                <Typography
                  variant="body2"
                  sx={{
                    fontWeight: "medium",
                    color: "warning.main"
                  }}>
                  ⚠ {t('patterns.spikes', { count: anomalies.length })}
                </Typography>
              </Box>
            )}
          </Box>
          {anomalies.length > 0 && (
            <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', mt: 1 }}>
              {anomalies.slice(0, 2).map((anomaly, idx) => (
                <Chip
                  key={idx}
                  label={`⚠ ${format(parseLocalDate(anomaly.date), 'MMM dd')}`}
                  size="small"
                  color="warning"
                  variant="outlined"
                  sx={{ cursor: 'pointer' }}
                  onClick={() => handleChartAreaClick({ activeLabel: anomaly.date })}
                />
              ))}
            </Box>
          )}
        </Box>
      )}
        </>
      )}
      {activeTab === TAB_ALLOCATION && <RollingAllocationPanel />}
      {/* Tab 1: Net Position (Cumulative Cash Flow with Forecast) */}
      {activeTab === TAB_NET_POSITION && (
        <Box>
          {forecastLoading && (
            <Box sx={{ height: 350, p: 2 }}>
              <Skeleton variant="rectangular" height="100%" animation="wave" sx={{ borderRadius: 2 }} />
            </Box>
          )}
          {forecastError && (
            <Alert 
              severity="error" 
              sx={{ mb: 2 }}
              action={
                <Button color="inherit" size="small" onClick={refreshForecast}>
                  Retry
                </Button>
              }
            >
              {t('forecast.error')}: {forecastError}
            </Alert>
          )}
          {!forecastLoading && !forecastError && (
            <>
              {aggregationPeriod === 'daily' && forecastData && rangeEndsToday && (
                <Typography
                  variant="body2"
                  sx={{
                    color: "text.secondary",
                    mb: 2,
                    textAlign: 'center'
                  }}>
                  {selectedPeriodLabel} + {t('projection.forecastUntil', {
                    defaultValue: 'forecast until {{date}}',
                    date: format(parseLocalDate(projectionEndDate), 'MMM dd'),
                  })}
                </Typography>
              )}
              {aggregationPeriod !== 'daily' && (
                <Typography
                  variant="body2"
                  sx={{
                    color: "text.secondary",
                    mb: 2,
                    textAlign: 'center'
                  }}>
                  Switch to Daily view to see forecast predictions
                </Typography>
              )}
              <ResponsiveContainer width="100%" height={350} minHeight={350}>
                <ComposedChart 
                  data={netPositionData}
                  margin={{ top: 10, right: 10, left: 0, bottom: 0 }}
                >
                  <defs>
                    <linearGradient id="netFlowGradient" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor={theme.palette.primary.main} stopOpacity={0.4} />
                      <stop offset="95%" stopColor={theme.palette.primary.main} stopOpacity={0.05} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke={theme.palette.divider} vertical={false} opacity={0.5} />
                  <XAxis 
                    dataKey="date" 
                    tickFormatter={formatXAxis} 
                    tick={{ fill: theme.palette.text.secondary, fontSize: 12 }} 
                    axisLine={false}
                    tickLine={false}
                    dy={10}
                  />
                  <YAxis 
                    tick={{ fill: theme.palette.text.secondary, fontSize: 12 }} 
                    tickFormatter={formatSignedCurrencyValue} 
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip 
                    formatter={(value, name) => [Array.isArray(value)
                      ? `${formatSignedCurrencyValue(Number(value[0]))} – ${formatSignedCurrencyValue(Number(value[1]))}`
                      : formatSignedCurrencyValue(typeof value === 'number' ? value : 0), name ?? '']}
                    labelFormatter={(label) => format(parseLocalDate(String(label ?? '')), 'MMM dd, yyyy')}
                  />
                  <Legend />
                  <ReferenceLine y={0} stroke={theme.palette.divider} strokeWidth={2} />
                  {hasProjection && (
                    <ReferenceLine
                      x={format(new Date(), 'yyyy-MM-dd')}
                      stroke={theme.palette.text.secondary}
                      strokeDasharray="2 4"
                      label={{ value: t('projection.today', { defaultValue: 'Today' }), position: 'insideTopLeft', fill: theme.palette.text.secondary, fontSize: 11 }}
                    />
                  )}
                  {/* Pointwise cumulative range around net; no band for legacy scenario paths. */}
                  {hasNetPositionBand && <Area
                    className="forecast-range-band"
                    type="linear"
                    dataKey="forecastRange"
                    fill={theme.palette.primary.main}
                    fillOpacity={theme.palette.mode === 'dark' ? 0.24 : 0.16}
                    // Recharts uses the stroke colour for legend text too.
                    // Hide only the outline so the legend remains readable.
                    stroke={theme.palette.primary.main}
                    strokeOpacity={0}
                    legendType="rect"
                    name={t('forecast.confidenceBand')}
                    connectNulls={false}
                    isAnimationActive={false}
                  />}
                  {/* Historical cumulative - solid blue line */}
                  <Area 
                    type="monotone" 
                    dataKey="historicalCumulative" 
                    fill="url(#netFlowGradient)" 
                    stroke={theme.palette.primary.main}
                    strokeWidth={3}
                    name={netPositionBasis === 'after'
                      ? t('forecast.actualAfterInvesting', { defaultValue: 'Actual after investing' })
                      : t('forecast.actualNet')}
                    connectNulls={true}
                  />
                  {/* No data zone - grey shaded area for gap period (no scraped data) */}
                  {gapPeriodInfo.hasGap && gapPeriodInfo.gapStartDate && (
                    <ReferenceArea
                      x1={gapPeriodInfo.gapStartDate}
                      x2={gapPeriodInfo.gapEndDate}
                      fill={theme.palette.grey[500]}
                      fillOpacity={0.15}
                      strokeDasharray="4 4"
                      stroke={theme.palette.grey[500]}
                      strokeOpacity={0.5}
                      label={{
                        value: t('legend.noData'),
                        position: 'center',
                        fill: theme.palette.grey[600],
                        fontSize: 12,
                      }}
                    />
                  )}
                  {/* Expected forecast - dashed orange line */}
                  <Line 
                    type="monotone" 
                    dataKey="forecastCumulative" 
                    stroke={theme.palette.warning.main}
                    strokeWidth={2}
                    strokeDasharray="5 5"
                    dot={(props: any) => {
                      // Don't render dot if value is invalid or coordinates are NaN
                      if (props.value === null || props.value === undefined || !Number.isFinite(props.cx) || !Number.isFinite(props.cy)) return null;
                      return <circle cx={props.cx} cy={props.cy} r={2} fill={theme.palette.warning.main} />;
                    }}
                    name={netPositionBasis === 'after'
                      ? t('forecast.afterInvesting', { defaultValue: 'Forecast after investing' })
                      : t('forecast.beforeInvesting', { defaultValue: 'Forecast before investing' })}
                    connectNulls={true}
                  />
                  {/* Scenario lines only for legacy responses; the band already spans P10–P90. */}
                  {!hasNetPositionBand && <>
                  {/* P90 Best Case - green dashed */}
                  <Line 
                    type="monotone" 
                    dataKey="p90Cumulative" 
                    stroke={theme.palette.success.main}
                    strokeWidth={1.5}
                    strokeDasharray="3 3"
                    dot={false}
                    name={`${t('forecast.bestCase')} (P90)`}
                    connectNulls={true}
                  />
                  {/* P50 Base Case - blue dashed */}
                  <Line 
                    type="monotone" 
                    dataKey="p50Cumulative" 
                    stroke={theme.palette.info.main}
                    strokeWidth={1.5}
                    strokeDasharray="3 3"
                    dot={false}
                    name={`${t('forecast.baseCase')} (P50)`}
                    connectNulls={true}
                  />
                  {/* P10 Worst Case - red dashed */}
                  <Line 
                    type="monotone" 
                    dataKey="p10Cumulative" 
                    stroke={theme.palette.error.main}
                    strokeWidth={1.5}
                    strokeDasharray="3 3"
                    dot={false}
                    name={`${t('forecast.worstCase')} (P10)`}
                    connectNulls={true}
                  />
                  </>}
                </ComposedChart>
              </ResponsiveContainer>
            </>
          )}
        </Box>
      )}
      {hoveredDate && (() => {
        // Check if this is a forecast date
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const hoveredDateObj = parseLocalDate(hoveredDate);
        hoveredDateObj.setHours(0, 0, 0, 0);
        const todayDateStr = format(today, 'yyyy-MM-dd');
        const isGapDate = !transactionPeriod && gapPeriodInfo.hasGap && gapPeriodInfo.gapStartDate
          && hoveredDate > gapPeriodInfo.gapStartDate && hoveredDate <= todayDateStr;
        const isForecastDate = !transactionPeriod && (hoveredDateObj > today || isGapDate);

        // Find forecast data for this date if it's a future or gap date
        let forecastDayData = null;
        if (isForecastDate && forecastData?.dailyForecasts) {
          forecastDayData = forecastData.dailyForecasts.find((d: any) => d.date === hoveredDate);
        }

        // Determine what to show
        const showingForecast = isForecastDate && forecastDayData;
        const predictions = (forecastDayData?.predictions ?? forecastDayData?.topPredictions ?? []).filter((prediction: any) => (
          (!prediction.occurrenceId || !hiddenPredictionIds.has(prediction.occurrenceId))
          && (!prediction.patternId || !hiddenPatternIds.has(prediction.patternId))
        ));

        return (
          <Box sx={(theme) => ({ 
            mt: 3, 
            p: 3, 
            background: theme.palette.mode === 'dark' ? 'rgba(0, 0, 0, 0.2)' : 'rgba(255, 255, 255, 0.4)',
            borderRadius: '16px',
            border: `1px solid ${theme.palette.divider}`,
          })}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 2 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <Typography variant="subtitle2">
                  {showingForecast
                    ? t('predictedTransactionsOn', {
                        date: format(parseLocalDate(hoveredDate), 'MMM dd, yyyy'),
                        count: predictions.length,
                      }) || `Predicted transactions on ${format(parseLocalDate(hoveredDate), 'MMM dd, yyyy')} (${predictions.length})`
                    : transactionPeriod ? t('transactionsInPeriod', {
                        start: format(parseLocalDate(transactionPeriod.startDate), 'MMM dd, yyyy'),
                        end: format(parseLocalDate(transactionPeriod.endDate), 'MMM dd, yyyy'),
                        count: dateTransactions.length,
                      }) : t('transactionsOn', {
                        date: format(parseLocalDate(hoveredDate), 'MMM dd, yyyy'),
                        count: dateTransactions.length,
                      })
                  }
                </Typography>
                {showingForecast && (
                  <Chip label="Forecast" size="small" color="warning" variant="outlined" />
                )}
              </Box>
              <Button size="small" variant="outlined" onClick={() => setHoveredDate(null)} sx={{ minWidth: 'auto', px: 1 }}>
                ✕
              </Button>
            </Box>
            {showingForecast ? (
              <ForecastDayDetails
                day={forecastDayData!}
                predictions={predictions}
                formatCurrency={formatCurrency}
                onCorrect={setCorrectionTarget}
              />
            ) : (
              // Show actual transactions (existing logic)
              (loadingTransactions ? (<Box sx={{ width: '100%', px: 2 }}>
                {[...Array(5)].map((_, i) => (
                  <Box key={i} sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', py: 1.5 }}>
                    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, flex: 1 }}>
                      <Skeleton variant="text" width="60%" height={24} />
                      <Skeleton variant="text" width="40%" height={16} />
                    </Box>
                    <Skeleton variant="text" width="80px" height={24} />
                  </Box>
                ))}
              </Box>) : dateTransactions.length > 0 ? (
                <Box sx={{ maxHeight: 400, overflowY: 'auto' }}>
                  {dateTransactions.map((txn, idx) => (
                    <Box
                      key={`${txn.identifier}-${txn.vendor}-${idx}`}
                      onClick={() => handleOpenTransactionDetail(txn)}
                      sx={(theme) => ({
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        py: 1.5,
                        px: 2,
                        cursor: 'pointer',
                        borderBottom: idx < dateTransactions.length - 1 ? `1px solid ${theme.palette.divider}` : 'none',
                        transition: 'all 0.2s',
                        '&:hover': {
                          bgcolor: 'action.hover',
                          borderRadius: '12px',
                          transform: 'translateX(4px)',
                        },
                      })}
                    >
                      <Box sx={{ flex: 1 }}>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
                          <Typography variant="body2" sx={{
                            fontWeight: "medium"
                          }}>
                            {txn.description || txn.vendor}
                          </Typography>
                          {txn.memo && (
                            <MuiTooltip title={txn.memo}>
                              <NotesIcon sx={{ fontSize: 14, color: 'text.secondary' }} />
                            </MuiTooltip>
                          )}
                          <InstallmentChip transaction={txn} />
                        </Box>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                          <Typography variant="caption" sx={{
                            color: "text.secondary"
                          }}>
                            {format(parseLocalDate(txn.date), transactionPeriod ? 'MMM dd, yyyy · HH:mm' : 'HH:mm')}
                          </Typography>
                          <TransactionActions transaction={txn} />
                          {(txn.parent_name || txn.category_name) && (
                            <>
                              <Typography variant="caption" sx={{
                                color: "text.secondary"
                              }}>
                                •
                              </Typography>
                              <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
                                <CategoryIcon iconName={txn.category_icon} color={txn.category_color} size={14} />
                                <Typography variant="caption" sx={{ color: txn.category_color || 'primary.main', fontWeight: 500 }}>
                                  {txn.parent_name && txn.category_name
                                    ? `${txn.parent_name} > ${txn.category_name}`
                                    : txn.category_name || txn.parent_name}
                                </Typography>
                              </Box>
                            </>
                          )}
                          {txn.tags?.length > 0 && (
                            <>
                              {txn.tags.slice(0, 2).map((tag: string) => (
                                <Chip
                                  key={tag}
                                  label={tag}
                                  size="small"
                                  icon={<LocalOfferIcon sx={{ fontSize: '12px !important' }} />}
                                  sx={{
                                    height: 18,
                                    fontSize: '0.65rem',
                                    backgroundColor: alpha(theme.palette.secondary.main, 0.1),
                                    color: theme.palette.secondary.main,
                                    '& .MuiChip-icon': {
                                      color: theme.palette.secondary.main,
                                    },
                                  }}
                                />
                              ))}
                              {txn.tags.length > 2 && (
                                <Typography variant="caption" sx={{
                                  color: "text.secondary"
                                }}>
                                  +{txn.tags.length - 2}
                                </Typography>
                              )}
                            </>
                          )}
                          {(txn.institution?.display_name_he || txn.vendor) && (
                            <>
                              <Typography variant="caption" sx={{
                                color: "text.secondary"
                              }}>
                                •
                              </Typography>
                              <InstitutionBadge institution={txn.institution} fallback={txn.vendor} />
                            </>
                          )}
                        </Box>
                      </Box>
                      <Typography
                        variant="body2"
                        color={txn.price > 0 ? 'success.main' : 'error.main'}
                        sx={{
                          fontWeight: "bold",
                          ml: 2
                        }}>
                        {txn.price > 0 ? '+' : ''}
                        {formatCurrency(Math.abs(txn.price), { maximumFractionDigits: 0 })}
                      </Typography>
                    </Box>
                  ))}
                </Box>
              ) : (
                <Typography variant="body2" sx={{
                  color: "text.secondary"
                }}>
                  {t(transactionPeriod ? 'noTransactionsForPeriod' : 'noTransactionsForDate')}
                </Typography>
              ))
            )}
          </Box>
        );
      })()}
      <TransactionDetailModal
        open={detailModalOpen}
        onClose={() => setDetailModalOpen(false)}
        transaction={selectedTransaction}
        onSave={() => {
          // Optionally refresh the date transactions here
          if (transactionPeriod) {
            fetchTransactionsByDate(transactionPeriod.startDate, transactionPeriod.endDate);
          } else if (hoveredDate) {
            fetchTransactionsByDate(hoveredDate);
          }
        }}
      />
      {correctionTarget && (
        <Suspense fallback={null}>
          <FinancialCorrectionDialog
            open
            target={correctionTarget}
            sourceFeature="dashboard_forecast"
            sourceKey={correctionTarget.occurrenceId || (correctionTarget.patternId ? `financial_pattern:${correctionTarget.patternId}` : undefined)}
            onClose={() => setCorrectionTarget(null)}
            onApplied={(patternId, action) => {
              if (action === 'skip_occurrence' && correctionTarget.occurrenceId) {
                setHiddenPredictionIds((current) => new Set(current).add(correctionTarget.occurrenceId!));
              } else if (patternId) {
                setHiddenPatternIds((current) => new Set(current).add(patternId));
              }
              refreshForecast();
            }}
          />
        </Suspense>
      )}
    </Paper>
  );
};

export default TransactionHistorySection;
