const { resolveAppPath } = require('./paths');

const { SCRAPE_RATE_LIMIT_MS } = require(resolveAppPath('utils', 'constants.js'));

let bulkScrapeImpl;
let autoDetectionImpl;
let pensionSyncImpl;

function getPensionSync() {
  if (!pensionSyncImpl) {
    ({ syncStaleConnections: pensionSyncImpl } = require(resolveAppPath('server', 'services', 'pension', 'sync.js')));
  }
  return pensionSyncImpl;
}

function getBulkScrape() {
  if (!bulkScrapeImpl) {
    ({ bulkScrape: bulkScrapeImpl } = require(resolveAppPath('server', 'services', 'scraping', 'bulk.js')));
  }
  return bulkScrapeImpl;
}

function getAutoDetection() {
  if (!autoDetectionImpl) {
    ({ maybeRunAutoDetection: autoDetectionImpl } = require(resolveAppPath(
      'server',
      'services',
      'analytics',
      'subscriptions.js',
    )));
  }
  return autoDetectionImpl;
}

const INTERVAL_CHOICES = new Set([48, 168, 720]);
const IMMEDIATE_DELAY_MS = 60 * 1000;

const defaultBackgroundSync = () => ({
  enabled: false,
  intervalHours: 48,
  runOnStartup: true,
  keepRunningInTray: true,
  headless: true,
  lastRunAt: undefined,
  lastResult: undefined,
});

function normalizeIntervalHours(value) {
  const parsed = Number(value);
  return INTERVAL_CHOICES.has(parsed) ? parsed : 48;
}

function normalizeBackgroundSettings(raw = {}) {
  const defaults = defaultBackgroundSync();
  const settings = { ...defaults, ...(raw || {}) };
  return {
    ...settings,
    enabled: Boolean(settings.enabled),
    intervalHours: normalizeIntervalHours(settings.intervalHours),
    runOnStartup: settings.runOnStartup !== false,
    keepRunningInTray: settings.keepRunningInTray !== false,
    headless: settings.headless !== false,
  };
}

function toTimestamp(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.getTime();
}

function createScrapeLogger(vendor, baseLogger = console) {
  const prefix = vendor ? `[Sync:${vendor}]` : '[Sync]';
  return {
    log: (...args) => baseLogger.log?.(prefix, ...args),
    info: (...args) => baseLogger.info?.(prefix, ...args),
    warn: (...args) => baseLogger.warn?.(prefix, ...args),
    error: (...args) => baseLogger.error?.(prefix, ...args),
  };
}

function createSyncScheduler({
  getSettings,
  updateSettings,
  emitProgress,
  repairStateProvider,
  onScheduledResult,
  bulkScrapeImpl: bulkScrapeOverride,
  autoDetectionImpl: autoDetectionOverride,
  pensionSyncImpl: pensionSyncOverride,
  logger = console,
} = {}) {
  let timer = null;
  let running = false;
  let started = false;
  let activeRunPromise = null;
  let currentBackground = normalizeBackgroundSettings();

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  async function loadSettings() {
    const settings = typeof getSettings === 'function' ? await getSettings() : {};
    currentBackground = normalizeBackgroundSettings(settings?.backgroundSync || {});
    return currentBackground;
  }

  function emit(payload) {
    if (typeof emitProgress === 'function') {
      emitProgress(payload);
    }
  }

  function scheduleNext({ immediateIfOverdue = false } = {}) {
    clearTimer();
    if (!started || !currentBackground.enabled) {
      return;
    }

    const now = Date.now();
    const intervalMs = currentBackground.intervalHours * 60 * 60 * 1000;
    const lastRunAtMs = toTimestamp(currentBackground.lastRunAt);
    let nextRunAt = lastRunAtMs ? lastRunAtMs + intervalMs : now + intervalMs;

    if (immediateIfOverdue && (!lastRunAtMs || nextRunAt <= now)) {
      nextRunAt = now + IMMEDIATE_DELAY_MS;
    }

    const delay = Math.max(30 * 1000, nextRunAt - now);
    timer = setTimeout(() => {
      runSync('scheduled').catch((error) => {
        logger.error('[SyncScheduler] Scheduled sync failed', { error: error.message });
      });
    }, delay);
  }

  async function recordResult(result) {
    if (typeof updateSettings !== 'function') {
      return;
    }
    await updateSettings({
      backgroundSync: {
        lastRunAt: new Date().toISOString(),
        lastResult: result,
      },
    });
  }

  async function executeSync(reason) {
    await loadSettings();

    if (!currentBackground.enabled && reason === 'scheduled') {
      return { success: false, status: 'skipped', message: 'Auto-sync disabled' };
    }

    const headless = currentBackground.headless;
    const intervalMs = currentBackground.intervalHours * 60 * 60 * 1000;

    const runBulkScrape = bulkScrapeOverride || getBulkScrape();
    const runAutoDetection = autoDetectionOverride || getAutoDetection();

    try {
      emit({
        vendor: 'bulk',
        status: 'starting',
        progress: 0,
        message: 'Scheduled bulk sync initiated',
      });

      const bulkResult = await runBulkScrape({
        thresholdMs: intervalMs,
        rateLimitMs: SCRAPE_RATE_LIMIT_MS,
        logger: createScrapeLogger('bulk', logger),
        showBrowser: !headless,
        repairStateProvider,
        usageTrigger: 'scheduled',
        onAccountStart: ({ account, index, total }) => {
          emit({
            vendor: account.vendor,
            status: 'starting',
            progress: Math.round((index / Math.max(total, 1)) * 100),
            message: `Syncing ${account.vendor} (${index + 1}/${total})`,
          });
        },
        onAccountComplete: ({ account, index, total, result: summary }) => {
          emit({
            vendor: account.vendor,
            status: summary.success ? 'completed' : (summary.status || 'failed'),
            progress: Math.round(((index + 1) / Math.max(total, 1)) * 100),
            message: summary.message,
            transactions: summary.transactionCount,
          });
        },
        createLogger: (vendor) => createScrapeLogger(`bulk:${vendor}`, logger),
      });

      const totals = {
        totalProcessed: bulkResult.totalProcessed || 0,
        successCount: bulkResult.successCount || 0,
        failureCount: bulkResult.failureCount || 0,
        blockedCount: bulkResult.blockedCount || 0,
        totalTransactions: bulkResult.totalTransactions || 0,
      };

      const bulkStatus = bulkResult.status || (totals.failureCount > 0 ? 'failed' : 'success');
      const bulkSucceeded = bulkResult.success !== false && bulkStatus === 'success';

      emit({
        vendor: 'bulk',
        status: bulkSucceeded ? 'completed' : bulkStatus,
        progress: 100,
        message: bulkResult.message || 'Bulk sync completed',
        totals,
      });

      await recordResult({
        status: bulkStatus,
        message: bulkResult.message,
        totals,
      });

      if (totals.successCount > 0) {
        await runAutoDetection({ defaultStatus: 'review' });
      }

      // Pension balances change monthly; refresh connections not synced this
      // week. Never let it affect the bank sync result.
      try {
        await (pensionSyncOverride || getPensionSync())({ logger });
      } catch (error) {
        logger.warn('[SyncScheduler] Pension sync failed', { error: error.message });
      }

      if (reason === 'scheduled' && typeof onScheduledResult === 'function') {
        try {
          await onScheduledResult({
            reason,
            success: bulkSucceeded,
            status: bulkStatus,
            message: bulkResult.message || 'Bulk sync completed',
            totals,
          });
        } catch (error) {
          logger.warn('[SyncScheduler] Scheduled result handler failed', { error: error.message });
        }
      }

      return { ...bulkResult, success: bulkSucceeded, status: bulkStatus };
    } catch (error) {
      emit({
        vendor: 'bulk',
        status: 'failed',
        progress: 100,
        message: error?.message || 'Bulk sync failed',
        error: error?.message,
      });

      await recordResult({
        status: 'failed',
        message: error?.message || 'Bulk sync failed',
      });

      if (reason === 'scheduled' && typeof onScheduledResult === 'function') {
        try {
          await onScheduledResult({
            reason,
            success: false,
            message: error?.message || 'Bulk sync failed',
          });
        } catch (scheduledError) {
          logger.warn('[SyncScheduler] Scheduled result handler failed', { error: scheduledError.message });
        }
      }

      return { success: false, status: 'failed', message: error?.message || 'Bulk sync failed' };
    } finally {
      await loadSettings();
      if (started) {
        scheduleNext({ immediateIfOverdue: false });
      }
    }
  }

  function runSync(reason = 'manual') {
    if (running || activeRunPromise) {
      return Promise.resolve({ success: false, status: 'skipped', message: 'Sync already running' });
    }

    running = true;
    const runPromise = executeSync(reason).finally(() => {
      running = false;
      if (activeRunPromise === runPromise) {
        activeRunPromise = null;
      }
    });
    activeRunPromise = runPromise;
    return runPromise;
  }

  async function start() {
    if (started) return;
    started = true;
    await loadSettings();
    if (started) {
      scheduleNext({ immediateIfOverdue: currentBackground.runOnStartup });
    }
  }

  async function stop() {
    clearTimer();
    started = false;
    const activeRun = activeRunPromise;
    if (activeRun) {
      await activeRun;
    }
    clearTimer();
  }

  async function update(nextSettings) {
    currentBackground = normalizeBackgroundSettings(nextSettings?.backgroundSync || {});
    if (started) {
      scheduleNext({ immediateIfOverdue: currentBackground.runOnStartup });
    }
  }

  return {
    start,
    stop,
    runSync,
    updateSettings: update,
    getCurrentSettings: () => currentBackground,
  };
}

module.exports = {
  createSyncScheduler,
  normalizeBackgroundSettings,
  defaultBackgroundSync,
};
