require('./setup-module-alias');

// Add app directory to module search paths since dependencies are installed there
const { resolveAppPath, requireFromApp } = require('./paths');
require('module').globalPaths.push(resolveAppPath('node_modules'));

const express = requireFromApp('express');
const cors = requireFromApp('cors');

// Import existing API routes from the Next.js app
const isDev = process.env.NODE_ENV === 'development';
const { dbManager } = require('./database');
const {
  authenticationMiddleware,
  rateLimitMiddleware,
  securityHeadersMiddleware,
  createToken,
  revokeToken,
} = require('./api-security');
const { createErrorHandler } = require(resolveAppPath('lib', 'server', 'error-sanitizer.js'));

// Import our core API routes
const coreRoutes = require('./api-routes/core');
const migrationsRoutes = require('./api-routes/migrations');
const transactionHandlers = require(resolveAppPath('server', 'routes', 'transactions.js'));
const { createScrapingRouter } = require(resolveAppPath('server', 'routes', 'scraping.js'));
const { createScrapeAnchorRepairStateProvider } = require('./scrape-anchor-repair-state');
const { resolveLocaleFromRequest } = require(resolveAppPath('lib', 'server', 'locale-utils.js'));
const { createAccountsRouter } = require(resolveAppPath('server', 'routes', 'accounts.js'));
const { createOnboardingRouter } = require(resolveAppPath('server', 'routes', 'onboarding.js'));
const { createCredentialsRouter } = require(resolveAppPath('server', 'routes', 'credentials.js'));
const { createCategoriesRouter } = require(resolveAppPath('server', 'routes', 'categories.js'));
const { createNotificationsRouter } = require(resolveAppPath('server', 'routes', 'notifications.js'));
const { createDonationsRouter } = require(resolveAppPath('server', 'routes', 'donations.js'));
const { createInsightsRouter } = require(resolveAppPath('server', 'routes', 'insights.js'));
const institutionsService = require(resolveAppPath('server', 'services', 'institutions.js'));
const scrapeAnchorRepairStateProvider = createScrapeAnchorRepairStateProvider();

function lazyRouter(factory) {
  let router = null;
  return (req, res, next) => {
    try {
      if (!router) {
        router = factory();
      }
      return router(req, res, next);
    } catch (error) {
      return next(error);
    }
  };
}

async function setupAPIServer(mainWindow, options = {}) {
  const app = express();
  const preferredPort = Number(process.env.ELECTRON_API_PORT || options.port || 0) || 0;

  // Generate API token for this session
  const apiToken = createToken();
  console.log('[API Security] Generated session token for internal API');

  // Store token so main process can provide it to renderer
  app.locals.apiToken = apiToken;

  // Security middleware (applied to all routes)
  app.use(securityHeadersMiddleware);

  // CORS middleware. The renderer normally reaches this server through the
  // main-process IPC proxy; dev-server origins are only trusted in development.
  const corsOrigins = ['file://', 'capacitor://localhost'];
  if (isDev) {
    corsOrigins.push('http://localhost:3000', 'http://localhost:5173');
  }
  app.use(cors({
    origin: corsOrigins,
    credentials: true
  }));

  app.use(express.json({
    limit: '50mb',
    verify: (req, _res, buf) => {
      if (buf && buf.length > 0) {
        req.rawBody = Buffer.from(buf);
      }
    },
  }));
  app.use(express.urlencoded({ extended: true, limit: '50mb' }));

  // Authentication middleware (validates API token)
  app.use(authenticationMiddleware);

  // Rate limiting middleware (must come after authentication)
  app.use(rateLimitMiddleware);

  // Request locale resolution
  app.use((req, _res, next) => {
    req.locale = resolveLocaleFromRequest(req);
    next();
  });

  // Environment variables setup for API routes
  process.env.NODE_ENV = process.env.NODE_ENV || 'production';

  // Core API routes (migrated to native Electron)
  app.get('/api/ping', coreRoutes.ping.bind(coreRoutes));
  app.get('/health', coreRoutes.healthz.bind(coreRoutes));
  app.get('/healthz', coreRoutes.healthz.bind(coreRoutes));
  app.get('/api/transaction-stats', coreRoutes.getTransactionStats.bind(coreRoutes));
  app.get('/api/get_all_categories', coreRoutes.getCategories.bind(coreRoutes));
  app.get('/api/database-info', coreRoutes.getDatabaseInfo.bind(coreRoutes));

  // Transaction API routes (migrated)
  app.get('/api/available_months', transactionHandlers.getAvailableMonths);
  app.get('/api/box_panel_data', transactionHandlers.getBoxPanelData);
  app.get('/api/category_by_month', transactionHandlers.getCategoryByMonth);
  app.get('/api/category_expenses', transactionHandlers.getCategoryExpenses);
  app.get('/api/expenses_by_month', transactionHandlers.getExpensesByMonth);
  app.get('/api/month_by_categories', transactionHandlers.getMonthByCategories);
  app.get('/api/transactions/recent', transactionHandlers.getRecentTransactions);
  app.get('/api/transactions/search', transactionHandlers.searchTransactions);
  app.get('/api/transactions/tags', transactionHandlers.getAllTags);
  app.get('/api/transactions/:id/merge', transactionHandlers.getTransactionMerge);
  app.get('/api/transactions/:id', transactionHandlers.getTransaction);

  // Account management routes (shared router)
  app.use('/api/accounts', createAccountsRouter());

  // Onboarding routes (migrated)
  app.use('/api/onboarding', createOnboardingRouter());

  // Credentials (migrated)
  app.use('/api/credentials', createCredentialsRouter());

  // Category hierarchy routes (migrated)
  app.use('/api/categories', createCategoriesRouter());

  // Profile routes (migrated, heavy-ish) – lazy load
  app.use(
    '/api/profile',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'profile.js')).createProfileRouter()),
  );

  // Household employment + payroll contributions (pension, severance, keren hishtalmut)
  app.use(
    '/api/payroll',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'payroll.js')).createPayrollRouter()),
  );

  // Analytics API routes (migrated) – lazy load
  app.use(
    '/api/analytics',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'analytics.js')).createAnalyticsRouter()),
  );

  // Investment routes (migrated) – lazy load
  app.use(
    '/api/investments',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'investments.js')).createInvestmentsRouter()),
  );

  // Financial institutions
  app.use(
    '/api/institutions',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'institutions.js')).createInstitutionsRouter()),
  );

  // Pattern routes (migrated) – lazy load
  app.use(
    '/api/patterns',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'patterns.js')).createPatternsRouter()),
  );

  // Forecast routes (Monte Carlo simulation) – lazy load
  app.use(
    '/api/forecast',
    lazyRouter(() =>
      require(resolveAppPath('server', 'routes', 'forecast.js')).createForecastRouter({
        sqliteDb: dbManager.getSqliteDatabase?.(),
      }),
    ),
  );

  // Budget routes (migrated) – lazy load
  app.use(
    '/api/budgets',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'budgets.js')).createBudgetsRouter()),
  );

  app.use(
    '/api/planning',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'planning.js')).createPlanningRouter()),
  );

  // Categorization rules (migrated) – lazy load
  app.use(
    '/api',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'categorization.js')).createCategorizationRouter()),
  );

  // Database migrations (migrated)
  app.post('/api/migrate', migrationsRoutes.runInvestmentsMigration.bind(migrationsRoutes));

  // Manual transactions & transaction maintenance (migrated)
  app.post('/api/manual_transaction', (req, res) =>
    transactionHandlers.createManualTransaction(req, res),
  );

  // Chat assistant (migrated) – lazy load
  app.use(
    '/api/chat',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'chat.js')).createChatRouter()),
  );

  // Optimizator guided financial agent – lazy load
  app.use(
    '/api/optimizer',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'optimizer.js')).createOptimizerRouter()),
  );

  // Durable, prioritized workflow across alerts, quests, and optimizer actions.
  app.use(
    '/api/money-review',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'money-review.js')).createMoneyReviewRouter()),
  );

  // Canonical local feedback shared by forecasts, subscriptions, and derived advice.
  app.use(
    '/api/financial-truth',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'financial-truth.js')).createFinancialTruthRouter()),
  );

  app.post('/api/transactions/merges', (req, res) => transactionHandlers.createTransactionMerge(req, res));
  app.delete('/api/transactions/merges/:mergeId', (req, res) => transactionHandlers.deleteTransactionMerge(req, res));
  app.put('/api/transactions/:id', (req, res) => transactionHandlers.updateTransaction(req, res));
  app.put('/api/transactions', (req, res) => transactionHandlers.updateTransaction(req, res));
  app.delete('/api/transactions/:id', (req, res) => transactionHandlers.deleteTransaction(req, res));
  app.delete('/api/transactions', (req, res) => transactionHandlers.deleteTransaction(req, res));

  // Notifications (migrated)
  app.use('/api/notifications', createNotificationsRouter());

  // Donations (donation-first monetization)
  app.use('/api/donations', createDonationsRouter());

  // Insights (daily/weekly/monthly/lifetime financial insights)
  app.use('/api/insights', createInsightsRouter());

  // Security status and monitoring – lazy load
  app.use(
    '/api/security',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'security.js'))),
  );

  // Spending categories (new intelligent system) – lazy load
  app.use(
    '/api/spending-categories',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'spending-categories.js'))()),
  );

  // Category variability analysis – lazy load
  app.use(
    '/api/category-variability',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'category-variability.js'))()),
  );

  // Data export (migrated) – lazy load
  app.use(
    '/api/data',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'data-export.js')).createDataExportRouter()),
  );

  // Statement file import (fallback when a scraper breaks) – lazy load
  app.use(
    '/api/statement-import',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'statement-import.js')).createStatementImportRouter()),
  );

  // Pension / keren hishtalmut / gemel provider sync – lazy load
  app.use(
    '/api/pension',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'pension.js')).createPensionRouter()),
  );

    // Guide tips (post-onboarding checklist) – lazy load
  app.use(
    '/api/guide-tips',
    lazyRouter(() => require(resolveAppPath('server', 'routes', 'guide-tips.js')).createGuideTipsRouter()),
  );

  // Scraping API routes (shared router)
  app.use('/api', createScrapingRouter({
    // Use the main process callback when supplied so progress follows a
    // recreated macOS window instead of retaining the original BrowserWindow.
    mainWindow: typeof options.onProgress === 'function' ? null : mainWindow,
    onProgress: options.onProgress,
    services: {
      runScrape: (payload = {}) => require(resolveAppPath('server', 'services', 'scraping', 'run.js')).runScrape({
        ...payload,
        repairStateProvider: scrapeAnchorRepairStateProvider,
      }),
      bulkScrape: (options = {}) => require(resolveAppPath('server', 'services', 'scraping', 'bulk.js')).bulkScrape({
        ...options,
        repairStateProvider: scrapeAnchorRepairStateProvider,
      }),
    },
  }));

  // Defer the legacy account backfill without letting it outlive server shutdown.
  let institutionBackfillPromise = null;
  let institutionBackfillTimer = null;
  const shutdownBackgroundTasks = async () => {
    if (institutionBackfillTimer) {
      clearTimeout(institutionBackfillTimer);
      institutionBackfillTimer = null;
    }
    if (institutionBackfillPromise) {
      await institutionBackfillPromise;
    }
  };

  // Error handling middleware (with sanitization)
  app.use(createErrorHandler({
    logger: console,
    includeStack: isDev,
  }));

  // 404 handler
  app.use((req, res) => {
    res.status(404).json({
      error: 'Not Found',
      message: `Route ${req.originalUrl} not found`,
      availableRoutes: [
        '/health',
        '/healthz',
        '/api/ping',
        '/api/credentials',
        '/api/available_months',
        '/api/get_all_categories',
        '/api/database-info'
      ]
    });
  });

  // Start server on specified or random available port
  return new Promise((resolve, reject) => {
    const server = app.listen(preferredPort, 'localhost', () => {
      const port = server.address().port;
      console.log(`Electron API server running on http://localhost:${port}`);
      console.log('[API Security] Authentication and rate limiting enabled');

      institutionBackfillTimer = setTimeout(() => {
        institutionBackfillTimer = null;
        institutionBackfillPromise = Promise.resolve()
          .then(() => institutionsService.backfillMissingInstitutionIds())
          .catch((error) => console.error('Institution backfill failed:', error));
      }, 10000);

      resolve({
        server,
        port,
        app,
        apiToken, // Return token so main process can provide to renderer
        shutdownBackgroundTasks,
      });
    });

    server.on('error', (error) => {
      console.error('Server start error:', error);
      if (!server.listening) {
        revokeToken(apiToken);
      }
      reject(error);
    });
    server.once('close', () => {
      if (institutionBackfillTimer) {
        clearTimeout(institutionBackfillTimer);
        institutionBackfillTimer = null;
      }
    });
  });
}

module.exports = { setupAPIServer };
