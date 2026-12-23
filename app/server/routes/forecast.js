const express = require('express');
const { rateLimit } = require('express-rate-limit');
const path = require('path');
const fs = require('fs');
const forecastService = require('../services/forecast.js');
const { scorePredictionConfidence } = require('../services/forecast-models/forecast-confidence.js');

// Initialize database for category lookups
const preferredDbPath = path.join(__dirname, '../../dist/shekelsync.sqlite');
const legacyDbPath = path.join(__dirname, '../../dist/clarify.sqlite');
const dbPath =
  process.env.SQLITE_DB_PATH ||
  (fs.existsSync(preferredDbPath) ? preferredDbPath : fs.existsSync(legacyDbPath) ? legacyDbPath : preferredDbPath);
let dbInstance = null;
let Database = null;

function getDatabase() {
  if (!Database) {
    // Lazy-load the native module to keep cold-start lighter
    Database = require('better-sqlite3');
  }
  if (!dbInstance) {
    dbInstance = new Database(dbPath);
  }
  return dbInstance;
}

const FORECAST_CACHE_DURATION_MS = 5 * 60 * 1000;
const forecastCache = new Map();

function getCachedForecast(cacheKey) {
  const cached = forecastCache.get(cacheKey);
  if (!cached) return null;
  if (Date.now() - cached.timestamp >= FORECAST_CACHE_DURATION_MS) {
    forecastCache.delete(cacheKey);
    return null;
  }
  return cached.data;
}

function setCachedForecast(cacheKey, data) {
  const now = Date.now();
  forecastCache.set(cacheKey, { data, timestamp: now });

  for (const [key, value] of forecastCache.entries()) {
    if (now - value.timestamp >= FORECAST_CACHE_DURATION_MS) {
      forecastCache.delete(key);
    }
  }
}

function formatLocalDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function readSingleQueryParam(value) {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) return value[0];
  return value;
}

function parseIntegerQueryParam(value, name, { min = 1, max } = {}) {
  const raw = readSingleQueryParam(value);
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    const error = new Error(`${name} must be an integer`);
    error.status = 400;
    throw error;
  }

  const stringValue = String(raw).trim();
  if (!/^\d+$/.test(stringValue)) {
    const error = new Error(`${name} must be an integer`);
    error.status = 400;
    throw error;
  }

  const parsed = Number(stringValue);
  if (!Number.isSafeInteger(parsed) || parsed < min || (max !== undefined && parsed > max)) {
    const range = max === undefined ? `at least ${min}` : `between ${min} and ${max}`;
    const error = new Error(`${name} must be ${range}`);
    error.status = 400;
    throw error;
  }

  return parsed;
}

function parseBooleanQueryParam(value) {
  const raw = readSingleQueryParam(value);
  return raw === 'true' || raw === '1' || raw === true;
}

function createForecastRouter({
  sqliteDb = null,
  generateForecast = forecastService.generateDailyForecast,
  evaluateForecast = forecastService.getForecastAccuracy,
} = {}) {
  const router = express.Router();
  router.use(rateLimit({
    windowMs: 60 * 1000,
    limit: 120,
    // Loopback callers share a bucket; forwarding headers and rotated API
    // tokens cannot bypass protection for these expensive forecast routes.
    keyGenerator: () => 'forecast',
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many forecast requests. Try again shortly.', code: 'FORECAST_RATE_LIMITED' },
    // The Electron server builds this router lazily on the first request and
    // then reuses it (lazyRouter), so the limiter is created once, not per
    // request. Its creation-stack check cannot tell the two apart.
    validate: { creationStack: false },
  }));
  const getDbInstance = () => sqliteDb || getDatabase();

  router.get('/accuracy', async (req, res) => {
    try {
      const days = parseIntegerQueryParam(req.query.days, 'days', { min: 7, max: 365 }) || 90;
      const model = readSingleQueryParam(req.query.model);
      res.json(await evaluateForecast({ days, modelId: model }));
    } catch (error) {
      res.status(error?.status || 500).json({
        error: error?.message || 'Failed to evaluate forecast accuracy',
      });
    }
  });

  router.get('/daily', async (req, res) => {
    try {
      const { months, days, includeToday, fromLastData, verbose, noCache, budgetDays: budgetDaysParam } = req.query;
      const skipCache = parseBooleanQueryParam(noCache);

      // Default outlook covers this calendar month. An explicit lookback is
      // historical only: adding future days would exceed its prorated budget period.
      const budgetDays = parseIntegerQueryParam(budgetDaysParam, 'budgetDays', { min: 1, max: 365 });
      const budgetMultiplier = budgetDays === undefined ? 1 : budgetDays / 30;

      // Default to 30 days forecast (not end of month)
      const now = new Date();
      const todayStr = formatLocalDate(now);

      const requestedDays = parseIntegerQueryParam(days, 'days', { min: 1, max: 366 });
      const requestedMonths = parseIntegerQueryParam(months, 'months', { min: 1, max: 24 });
      const forecastDaysValue = requestedDays ?? (requestedMonths ? undefined : 30);
      const forecastMonthsValue = requestedMonths;
      const includeTodayValue = parseBooleanQueryParam(includeToday);
      const verboseValue = parseBooleanQueryParam(verbose);
      const fromLastDataValue = parseBooleanQueryParam(fromLastData);

      const opts = {
        forecastMonths: forecastMonthsValue,
        forecastDays: forecastDaysValue,
        includeToday: includeTodayValue,
        ...(fromLastDataValue ? { fromLastData: true } : {}),
        verbose: verboseValue,
        noCache: skipCache,
      };
      const cacheKey = JSON.stringify({
        date: todayStr,
        forecastMonths: forecastMonthsValue ?? null,
        forecastDays: forecastDaysValue ?? null,
        includeToday: includeTodayValue,
        fromLastData: fromLastDataValue,
        budgetDays,
      });

      // Check cache first (unless explicitly skipped)
      if (!skipCache) {
        const cached = getCachedForecast(cacheKey);
        if (cached) {
          console.log('[Forecast] Returning cached forecast result');
          return res.json(cached);
        }
      }

      console.log('[Forecast] Generating daily forecast with options:', opts);
      const result = await generateForecast(opts);
      console.log('[Forecast] Successfully generated forecast with', result.dailyForecasts?.length || 0, 'days');
      const budgetResult = budgetDays === undefined
        ? await forecastService.ensureMonthlyBudgetForecast(result, opts, generateForecast, now)
        : result;

      // Actuals cover month-to-date, or exactly the requested number of days.
      const today = now;
      const budgetStartDate = new Date(today);
      budgetStartDate.setDate(budgetDays === undefined ? 1 : budgetStartDate.getDate() - budgetDays + 1);
      const budgetStartStr = formatLocalDate(budgetStartDate);
      const budgetEndDate = new Date(today);
      budgetEndDate.setDate(budgetEndDate.getDate() + 1);
      const budgetEndExclusiveStr = formatLocalDate(budgetEndDate);
      
      // End of the current month for forecast filtering.
      const monthEnd = new Date(today.getFullYear(), today.getMonth() + 1, 0);
      const monthEndStr = formatLocalDate(monthEnd);
      // Days after the last imported transaction have no actuals, so their
      // predictions count toward the month instead of being dropped.
      const forecastFrom = budgetResult.observedThrough || todayStr;
      const isBudgetForecastDay = day => budgetDays === undefined
        && day.date > forecastFrom && day.date >= budgetStartStr && day.date <= monthEndStr;

      // Use SQLite directly for actuals/budgets/category lookups
      const db = getDbInstance();

      // Use the same actual period as the budget comparison.
      let actualSpendingRows = [];
      try {
        const actualSpendingQuery = `
          SELECT
            cd.id AS category_definition_id,
            cd.name AS category_name,
            cd.name_en AS category_name_en,
            cd.name_fr AS category_name_fr,
            cd.icon AS category_icon,
            cd.color AS category_color,
            cd.parent_id AS parent_category_id,
            SUM(-t.price) AS spent
          FROM transactions t
          LEFT JOIN category_definitions cd ON t.category_definition_id = cd.id
          LEFT JOIN (SELECT DISTINCT transaction_identifier, transaction_vendor FROM excluded_transactions) tpe
            ON t.identifier = tpe.transaction_identifier
            AND t.vendor = tpe.transaction_vendor
          WHERE t.status = 'completed'
            AND t.category_type = 'expense'
            AND tpe.transaction_identifier IS NULL
            AND t.date >= ? AND t.date < ?
          GROUP BY cd.id, cd.name, cd.name_en, cd.name_fr, cd.icon, cd.color, cd.parent_id
        `;
        actualSpendingRows = db.prepare(actualSpendingQuery).all(budgetStartStr, budgetEndExclusiveStr);
      } catch (err) {
        console.warn('[Forecast] Could not load actual spending:', err.message);
      }

      // Category definitions cache (icons/colors/translations/hierarchy)
      const categoryDefinitions = {};
      const categoryDefinitionsById = {};
      try {
        const categoryQuery = `
          SELECT id, name, name_en, name_fr, icon, color, parent_id, category_type
          FROM category_definitions
        `;
        const categories = db.prepare(categoryQuery).all();
        categories.forEach(cat => {
          categoryDefinitions[cat.name] = cat;
          if (cat.name_en) categoryDefinitions[cat.name_en] = cat;
          if (cat.name_fr) categoryDefinitions[cat.name_fr] = cat;
          categoryDefinitionsById[cat.id] = cat;
        });
      } catch (err) {
        console.warn('[Forecast] Could not load category definitions:', err.message);
      }
      const resolvePredictionCategory = prediction => prediction.categoryDefinitionId != null
        ? categoryDefinitionsById[prediction.categoryDefinitionId]
        : categoryDefinitions[prediction.category];
      const resolvePredictionWeightedAmount = prediction => {
        // An explicit zero or signed amount must survive the fallback.
        const weightedAmount = prediction.probabilityWeightedAmount;
        const amount = weightedAmount != null && Number.isFinite(Number(weightedAmount))
          ? Number(weightedAmount)
          : prediction.expectedAmount != null && prediction.probability != null
            ? Number(prediction.expectedAmount) * Number(prediction.probability)
            : NaN;
        return Number.isFinite(amount) ? amount : null;
      };
      const serializePrediction = prediction => {
        const categoryDefinition = resolvePredictionCategory(prediction);
        const parentDefinition = categoryDefinitionsById[categoryDefinition?.parent_id];
        const scoredConfidence = scorePredictionConfidence(prediction);
        return {
          patternId: prediction.patternId || null,
          occurrenceId: prediction.occurrenceId || null,
          predictionKind: prediction.predictionKind || (prediction.categoryType === 'income' ? 'category_income' : 'category_expense'),
          category: prediction.category,
          categoryDefinitionId: prediction.categoryDefinitionId || null,
          transactionName: prediction.transactionName || null,
          categoryType: prediction.categoryType || categoryDefinition?.category_type || null,
          category_name: categoryDefinition?.name || null,
          parent_name: parentDefinition?.name || null,
          category_icon: categoryDefinition?.icon || null,
          category_color: categoryDefinition?.color || null,
          vendor: prediction.vendor || null,
          ...(prediction.institution ? { institution: prediction.institution } : {}),
          incomeType: prediction.incomeType || null,
          expenseType: prediction.expenseType || null,
          amount: prediction.expectedAmount,
          probability: prediction.probability,
          confidence: scoredConfidence.confidence,
          confidenceTier: scoredConfidence.tier,
          amountRange: prediction.amountRange || null,
          timingBasis: prediction.timingBasis || 'estimated',
          awaitingReceipt: Boolean(prediction.awaitingReceipt),
          expectedPaymentDate: prediction.expectedPaymentDate || null,
          probabilityWeightedAmount: resolvePredictionWeightedAmount(prediction),
          explanation: prediction.explanation || 'Based on historical spending patterns',
          correctionCapabilities: prediction.correctionCapabilities || (
            prediction.categoryDefinitionId ? ['set_category_expectation'] : []
          ),
        };
      };
      const buildChartBreakdown = predictions => {
        const groups = new Map();
        for (const prediction of Array.isArray(predictions) ? predictions : []) {
          const categoryDefinition = resolvePredictionCategory(prediction);
          const categoryType = prediction.categoryType || categoryDefinition?.category_type;
          const metric = { income: 'income', expense: 'expenses', investment: 'investments' }[categoryType];
          if (!metric) continue;

          // Use the same weighted values as the daily totals. A zero weight is
          // meaningful; absent probabilities must not imply a certain payment.
          const amount = resolvePredictionWeightedAmount(prediction);
          if (amount === null || amount === 0) continue;

          const rawCategoryId = categoryDefinition?.id ?? prediction.categoryDefinitionId;
          const categoryId = rawCategoryId != null && Number.isFinite(Number(rawCategoryId))
            ? Number(rawCategoryId)
            : null;
          const categoryName = categoryDefinition?.name || null;
          const vendor = typeof prediction.vendor === 'string' ? prediction.vendor.trim() || null : null;
          const key = JSON.stringify([categoryId, categoryName, vendor]);
          const group = groups.get(key) || {
            categoryId,
            categoryName,
            vendor,
            income: 0,
            expenses: 0,
            investments: 0,
          };
          group[metric] += amount;
          groups.set(key, group);
        }
        return [...groups.values()];
      };

      // Split each metric's weighted total by confidence tier. Any residual
      // between the day total and the itemized predictions is uncertain, so
      // the tiers always add up to the bar the chart draws today.
      const buildConfidenceBreakdown = (predictions, totals) => {
        const breakdown = {};
        for (const metric of Object.keys(totals)) breakdown[metric] = { sure: 0, likely: 0, uncertain: 0 };
        for (const prediction of Array.isArray(predictions) ? predictions : []) {
          const categoryType = prediction.categoryType || resolvePredictionCategory(prediction)?.category_type;
          const metric = { income: 'income', expense: 'expenses', investment: 'investments' }[categoryType];
          const amount = resolvePredictionWeightedAmount(prediction);
          if (!breakdown[metric] || !amount) continue;
          const { tier } = scorePredictionConfidence(prediction);
          if (tier !== 'uncertain') breakdown[metric][tier] += amount;
        }
        for (const [metric, total] of Object.entries(totals)) {
          const tiers = breakdown[metric];
          const round = value => Math.round(value * 100) / 100;
          tiers.sure = round(tiers.sure);
          tiers.likely = round(tiers.likely);
          tiers.uncertain = round((Number(total) || 0) - tiers.sure - tiers.likely);
        }
        return breakdown;
      };

      // Format minimal daily fields for response. When a generator doesn't
      // emit the operating split, the cumulative fallbacks accumulate the
      // same per-day fallback values so each cumulative series is always the
      // running sum of the daily series it accompanies.
      let fallbackCumOperatingExpenses = 0;
      let fallbackCumNonOperatingExpenses = 0;
      const dailyMinimal = (result.dailyForecasts || []).map(d => {
        const operatingExpenses = d.expectedOperatingExpenses ?? d.expectedExpenses;
        const nonOperatingExpenses = d.expectedNonOperatingExpenses ?? 0;
        fallbackCumOperatingExpenses += Number(operatingExpenses) || 0;
        fallbackCumNonOperatingExpenses += Number(nonOperatingExpenses) || 0;
        return {
          date: d.date,
          income: d.expectedIncome,
          operatingIncome: d.expectedOperatingIncome ?? d.expectedIncome,
          nonOperatingIncome: d.expectedNonOperatingIncome ?? 0,
          expenses: d.expectedExpenses,
          investments: d.expectedInvestments ?? 0,
          chartBreakdown: buildChartBreakdown(d.predictions),
          confidenceBreakdown: buildConfidenceBreakdown(d.predictions, {
            income: d.expectedIncome,
            expenses: d.expectedExpenses,
            investments: d.expectedInvestments ?? 0,
          }),
          operatingExpenses,
          nonOperatingExpenses,
          cashFlow: d.expectedCashFlow,
          operatingCashFlow: d.expectedOperatingCashFlow ?? d.expectedCashFlow,
          nonOperatingCashFlow: d.expectedNonOperatingCashFlow ?? 0,
          cumulativeCashFlow: d.cumulativeCashFlow,
          cumulativeOperatingCashFlow: d.cumulativeOperatingCashFlow ?? d.cumulativeCashFlow,
          cumulativeNonOperatingCashFlow: d.cumulativeNonOperatingCashFlow ?? 0,
          cumulativeOperatingExpenses: d.cumulativeOperatingExpenses ?? fallbackCumOperatingExpenses,
          cumulativeNonOperatingExpenses: d.cumulativeNonOperatingExpenses ?? fallbackCumNonOperatingExpenses,
          topCategory: d.topPredictions?.[0]?.category || null,
          topProbability: d.topPredictions?.[0]?.probability || null,
          predictions: (Array.isArray(d.predictions) ? d.predictions : (d.topPredictions || [])).map(serializePrediction),
          topPredictions: (d.topPredictions || []).map(serializePrediction),
        };
      });

      const mapScenario = s => ({
        totalIncome: s.totalIncome,
        totalOperatingIncome: s.totalOperatingIncome ?? s.totalIncome,
        totalNonOperatingIncome: s.totalNonOperatingIncome ?? 0,
        totalExpenses: s.totalExpenses,
        totalOperatingExpenses: s.totalOperatingExpenses ?? s.totalExpenses,
        totalNonOperatingExpenses: s.totalNonOperatingExpenses ?? 0,
        totalCashFlow: s.totalCashFlow,
        totalOperatingCashFlow: s.totalOperatingCashFlow ?? s.totalCashFlow,
        totalNonOperatingCashFlow: s.totalNonOperatingCashFlow ?? 0,
        daily: (() => {
          let cumOperatingExpensesFallback = 0;
          let cumNonOperatingExpensesFallback = 0;
          return (s.dailyResults || []).map(dr => {
            const operatingExpenses = dr.operatingExpenses ?? dr.expenses;
            const nonOperatingExpenses = dr.nonOperatingExpenses ?? 0;
            cumOperatingExpensesFallback += Number(operatingExpenses) || 0;
            cumNonOperatingExpensesFallback += Number(nonOperatingExpenses) || 0;
            return {
              date: dr.date,
              income: dr.income,
              operatingIncome: dr.operatingIncome ?? dr.income,
              nonOperatingIncome: dr.nonOperatingIncome ?? 0,
              expenses: dr.expenses,
              operatingExpenses,
              nonOperatingExpenses,
              cashFlow: dr.cashFlow,
              operatingCashFlow: dr.operatingCashFlow ?? dr.cashFlow,
              nonOperatingCashFlow: dr.nonOperatingCashFlow ?? 0,
              cumulativeCashFlow: dr.cumulativeCashFlow,
              cumulativeOperatingCashFlow: dr.cumulativeOperatingCashFlow ?? dr.cumulativeCashFlow,
              cumulativeNonOperatingCashFlow: dr.cumulativeNonOperatingCashFlow ?? 0,
              cumulativeOperatingExpenses: dr.cumulativeOperatingExpenses ?? cumOperatingExpensesFallback,
              cumulativeNonOperatingExpenses: dr.cumulativeNonOperatingExpenses ?? cumNonOperatingExpensesFallback
            };
          });
        })()
      });

      // Round the operating component and derive the non-operating side by
      // subtraction so operating + non-operating always equals the rounded
      // total (independent rounding can drift by 1).
      const buildScenarioSummary = (s) => {
        const income = Math.round(s?.totalIncome || 0);
        const operatingIncome = Math.round(s?.totalOperatingIncome ?? s?.totalIncome ?? 0);
        const expenses = Math.round(s?.totalExpenses || 0);
        const operatingExpenses = Math.round(s?.totalOperatingExpenses ?? s?.totalExpenses ?? 0);
        return {
          netCashFlow: Math.round(s?.totalCashFlow || 0),
          operatingNetCashFlow: Math.round(s?.totalOperatingCashFlow ?? s?.totalCashFlow ?? 0),
          income,
          operatingIncome,
          nonOperatingIncome: income - operatingIncome,
          expenses,
          operatingExpenses,
          nonOperatingExpenses: expenses - operatingExpenses
        };
      };

      const summaries = {
        pessimistic: buildScenarioSummary(result.scenarios?.p10),
        base: buildScenarioSummary(result.scenarios?.p50),
        optimistic: buildScenarioSummary(result.scenarios?.p90)
      };

      // Calculate total forecasted expenses by scenario for remaining month
      const forecastExpensesByScenario = {
        p10: 0,
        p50: 0,
        p90: 0
      };

      (budgetResult.scenarios?.p10?.dailyResults || [])
        .filter(isBudgetForecastDay)
        .forEach(day => {
          forecastExpensesByScenario.p10 += day.expenses || 0;
        });

      (budgetResult.scenarios?.p50?.dailyResults || [])
        .filter(isBudgetForecastDay)
        .forEach(day => {
          forecastExpensesByScenario.p50 += day.expenses || 0;
        });

      (budgetResult.scenarios?.p90?.dailyResults || [])
        .filter(isBudgetForecastDay)
        .forEach(day => {
          forecastExpensesByScenario.p90 += day.expenses || 0;
        });

      const p50ScenarioExpenses = forecastExpensesByScenario.p50 || 0;
      const p10Ratio = p50ScenarioExpenses > 0 ? forecastExpensesByScenario.p10 / p50ScenarioExpenses : 1;
      const p90Ratio = p50ScenarioExpenses > 0 ? forecastExpensesByScenario.p90 / p50ScenarioExpenses : 1;

      // Load active monthly budgets
      let budgetRows = [];
      try {
        const budgetsQuery = `
          SELECT
            cb.id AS budget_id,
            cb.category_definition_id,
            cb.period_type,
            cb.budget_limit,
            cb.is_active,
            cd.name AS category_name,
            cd.name_en AS category_name_en,
            cd.name_fr AS category_name_fr,
            cd.icon AS category_icon,
            cd.color AS category_color,
            cd.parent_id AS parent_category_id
          FROM category_budgets cb
          JOIN category_definitions cd ON cd.id = cb.category_definition_id
          WHERE cb.is_active = 1
            AND cb.period_type = 'monthly'
        `;
        budgetRows = db.prepare(budgetsQuery).all();
      } catch (err) {
        console.warn('[Forecast] Could not load budgets:', err.message);
      }

      // Forecasted remaining spend by category (p50 baseline) for the rest of this month
      const forecastRemainingByCategory = new Map();
      const makeCategoryKey = (categoryDefinitionId, categoryName) =>
        categoryDefinitionId ? `id:${categoryDefinitionId}` : `name:${categoryName || 'unknown'}`;

      (budgetResult.dailyForecasts || [])
        .filter(isBudgetForecastDay)
        .forEach(day => {
          (day.predictions || [])
            .filter(p => p.categoryType === 'expense')
            .forEach(p => {
              const catDef = p.categoryDefinitionId
                ? categoryDefinitionsById[p.categoryDefinitionId]
                : (categoryDefinitions[p.category] || categoryDefinitions[p.transactionName]);
              const catId = catDef?.id || p.categoryDefinitionId || null;
              const catName = catDef?.name || p.category;
              const key = makeCategoryKey(catId, catName);
              const current = forecastRemainingByCategory.get(key) || { amount: 0, categoryDefinitionId: catId, categoryName: catName };
              current.amount += p.probabilityWeightedAmount || 0;
              current.categoryDefinitionId = catId || current.categoryDefinitionId;
              current.categoryName = catName || current.categoryName;
              forecastRemainingByCategory.set(key, current);
            });
        });

      // Aggregate outlook per category using actuals, budgets, and forecasted remaining spend
      const categoryData = new Map();
      const getCategoryEntry = (categoryDefinitionId, categoryName) => {
        const key = makeCategoryKey(categoryDefinitionId, categoryName);
        if (!categoryData.has(key)) {
          const catDef = categoryDefinitionId ? categoryDefinitionsById[categoryDefinitionId] : categoryDefinitions[categoryName];
          categoryData.set(key, {
            key,
            budgetId: null,
            categoryDefinitionId: catDef?.id || categoryDefinitionId || null,
            categoryName: catDef?.name || categoryName || 'Unknown',
            categoryNameEn: catDef?.name_en || categoryName || 'Unknown',
            categoryNameFr: catDef?.name_fr || catDef?.name_en || categoryName || 'Unknown',
            categoryIcon: catDef?.icon || null,
            categoryColor: catDef?.color || null,
            parentCategoryId: catDef?.parent_id ?? null,
            limit: 0,
            actualSpent: 0,
            forecasted: 0,
            projectedTotal: 0,
            utilization: 0,
            status: 'on_track',
            risk: 0,
            alertThreshold: 0.8,
            nextLikelyHitDate: null,
            actions: [],
            scenarios: { p10: 0, p50: 0, p90: 0 }
          });
        }
        return categoryData.get(key);
      };

      // Apply actual spending
      actualSpendingRows.forEach(row => {
        const spent = Math.round(row.spent || 0);
        if (!spent) return;
        const entry = getCategoryEntry(row.category_definition_id, row.category_name);
        entry.actualSpent += spent;
        if (row.parent_category_id && !entry.parentCategoryId) {
          entry.parentCategoryId = row.parent_category_id;
        }
        entry.categoryNameEn = entry.categoryNameEn || row.category_name_en || entry.categoryName;
        entry.categoryNameFr = entry.categoryNameFr || row.category_name_fr || row.category_name_en || entry.categoryName;
        entry.categoryIcon = entry.categoryIcon || row.category_icon || null;
        entry.categoryColor = entry.categoryColor || row.category_color || null;
      });

      // Apply full monthly budgets, or prorate an explicit historical lookback.
      budgetRows.forEach(row => {
        const monthlyLimit = Number.parseFloat(row.budget_limit);
        if (!Number.isFinite(monthlyLimit) || monthlyLimit <= 0) return;
        // Pro-rate: 30 days = 1x monthly, 60 days = 2x monthly, 90 days = 3x monthly
        const limit = monthlyLimit * budgetMultiplier;
        const entry = getCategoryEntry(row.category_definition_id, row.category_name);
        entry.limit = limit;
        entry.monthlyLimit = monthlyLimit; // Store original for reference
        entry.budgetId = row.budget_id || null;
        if (row.parent_category_id && !entry.parentCategoryId) {
          entry.parentCategoryId = row.parent_category_id;
        }
        entry.categoryNameEn = entry.categoryNameEn || row.category_name_en || entry.categoryName;
        entry.categoryNameFr = entry.categoryNameFr || row.category_name_fr || row.category_name_en || entry.categoryName;
        entry.categoryIcon = entry.categoryIcon || row.category_icon || null;
        entry.categoryColor = entry.categoryColor || row.category_color || null;
      });

      // Apply forecasted remaining spend
      forecastRemainingByCategory.forEach(forecast => {
        const entry = getCategoryEntry(forecast.categoryDefinitionId, forecast.categoryName);
        entry.forecasted += Math.round(forecast.amount || 0);
      });

      // Derive scenarios, projected totals, and risk/status
      categoryData.forEach(entry => {
        const p50Remaining = entry.forecasted;
        const p10Remaining = Math.round(p50Remaining * p10Ratio);
        const p90Remaining = Math.round(p50Remaining * p90Ratio);

        entry.scenarios = {
          p10: entry.actualSpent + p10Remaining,
          p50: entry.actualSpent + p50Remaining,
          p90: entry.actualSpent + p90Remaining
        };

        entry.projectedTotal = entry.scenarios.p50;
        if (entry.limit > 0) {
          const projectedUtilization = entry.projectedTotal / entry.limit;
          const actualUtilization = entry.actualSpent / entry.limit;

          if (entry.actualSpent >= entry.limit) {
            entry.status = 'exceeded';
            entry.risk = 1;
          } else if (projectedUtilization >= 1 || projectedUtilization >= 0.9 || actualUtilization >= 0.9) {
            entry.status = 'at_risk';
            entry.risk = Math.min(1, projectedUtilization);
          } else if (projectedUtilization >= 0.75) {
            entry.status = 'at_risk';
            entry.risk = Math.max(entry.risk, projectedUtilization);
          } else {
            entry.status = 'on_track';
            entry.risk = Math.max(entry.risk, projectedUtilization * 0.5);
          }

          entry.utilization = projectedUtilization * 100;
        } else {
          const p50Total = entry.scenarios.p50;
          const p90Total = entry.scenarios.p90;
          const p10Total = entry.scenarios.p10;

          if (entry.actualSpent > p90Total && p90Total > 0) {
            entry.status = 'exceeded';
            entry.risk = 1;
          } else if (entry.actualSpent > p50Total) {
            entry.status = 'at_risk';
            entry.risk = 0.7;
          } else if (entry.actualSpent > p10Total) {
            entry.status = 'at_risk';
            entry.risk = 0.4;
          } else {
            entry.status = 'on_track';
            entry.risk = 0.2;
          }

          entry.utilization = p50Total > 0 ? (entry.actualSpent / p50Total) * 100 : 0;
        }
      });

      const budgetOutlook = Array.from(categoryData.values()).filter(entry =>
        entry.limit > 0 || entry.actualSpent !== 0 || entry.forecasted !== 0
      );

      const budgetSummary = {
        totalBudgets: budgetOutlook.length,
        highRisk: budgetOutlook.filter(b => b.status === 'at_risk').length,
        exceeded: budgetOutlook.filter(b => b.status === 'exceeded').length,
        totalProjectedOverrun: budgetOutlook.reduce((sum, b) => {
          if (b.limit > 0) {
            return sum + Math.max(0, b.projectedTotal - b.limit);
          }
          return sum;
        }, 0),
        budgetDays: budgetDays ?? null,
        budgetMultiplier, // Include the pro-rate multiplier
      };

      const response = {
        truthRevision: result.truthRevision || 0,
        refreshState: 'ready',
        forecastPeriod: result.forecastPeriod,
        observedThrough: result.observedThrough ?? null,
        dailyForecasts: dailyMinimal,
        predictionIntervals: result.predictionIntervals || { level: 0.8, daily: [] },
        scenarios: {
          p10: mapScenario(result.scenarios?.p10 || {}),
          p50: mapScenario(result.scenarios?.p50 || {}),
          p90: mapScenario(result.scenarios?.p90 || {})
        },
        summaries,
        actual: {
          endDate: todayStr,
          startDate: budgetStartStr, // Budget period start
        },
        budgetPeriod: {
          type: budgetDays === undefined ? 'calendar_month' : 'rolling_history',
          start: budgetStartStr,
          end: budgetDays === undefined ? monthEndStr : todayStr,
          actualThrough: todayStr,
        },
        budgetOutlook,
        budgetSummary
      };

      let currentTruthRevision = response.truthRevision;
      try {
        currentTruthRevision = Number(
          getDbInstance().prepare('SELECT revision FROM financial_truth_state WHERE id = 1').get()?.revision,
        ) || 0;
      } catch {
        // Compatibility for databases still completing migration and route test doubles.
      }
      if (Number(response.truthRevision) !== Number(currentTruthRevision)) {
        return res.status(409).json({
          error: 'Financial truth changed while this forecast was updating',
          truthRevision: currentTruthRevision,
          refreshState: 'pending',
        });
      }

      // Cache the response
      if (!skipCache) {
        setCachedForecast(cacheKey, response);
      }

      return res.json(response);
    } catch (error) {
      const status = error?.status || 500;
      if (status >= 500) {
        console.error('[Forecast] Generation error:', error);
      } else {
        console.warn('[Forecast] Request error:', error?.message || error);
      }
      res.status(status).json({
        error: error?.message || 'Failed to generate forecast',
        details: process.env.NODE_ENV === 'development' ? error?.stack : undefined,
      });
    }
  });

  return router;
}

module.exports = {
  createForecastRouter,
  _internal: {
    clearForecastCache() {
      forecastCache.clear();
    },
  },
};
