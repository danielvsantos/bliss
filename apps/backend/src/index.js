const path = require('path');
const { describeError } = require('@bliss/shared/log-safety');
require('dotenv').config({ path: path.resolve(__dirname, '../../../.env') });

const app = require('./app');
const { startPortfolioWorker } = require('./workers/portfolioWorker');
const { startEventSchedulerWorker } = require('./workers/eventSchedulerWorker');
const { startAnalyticsWorker } = require('./workers/analyticsWorker');
const { startPlaidSyncWorker } = require('./workers/plaidSyncWorker');
const { startPlaidProcessorWorker } = require('./workers/plaidProcessorWorker');
const { startSmartImportWorker } = require('./workers/smartImportWorker');
const { startInsightGeneratorWorker } = require('./workers/insightGeneratorWorker');
const { startSecurityMasterWorker } = require('./workers/securityMasterWorker');
const { startSubscriptionDetectionWorker } = require('./workers/subscriptionDetectionWorker');
const { initializeRedis, disconnectRedis } = require('./utils/redis');
const logger = require('./utils/logger');
const { waitForSchemaAndRefresh } = require('./utils/categoryCache');
const { validateEnv } = require('./utils/validateEnv');
const { keyFingerprint } = require('./utils/encryption');
const { startWorkerHeartbeat, stopWorkerHeartbeat } = require('./utils/workerHeartbeat');
const { closeActivityTracker } = require('./utils/activityTracker');
const { closeTwelveDataBudget } = require('./utils/twelveDataBudget');

const PORT = process.env.PORT || 3001;

// Track worker references for ordered shutdown (workers closed before Redis)
const workers = [];

const startServer = async () => {
    try {
        const startMode = process.env.START_MODE || 'all';
        logger.info(`Starting Bliss Backend Service in mode: ${startMode}`);

        // Guard: require TLS-encrypted Redis in production.
        // Set REDIS_SKIP_TLS_CHECK=true when using a provider whose private/internal network
        // does not expose a rediss:// endpoint (e.g. Railway private-network Redis).
        const redisUrl = process.env.REDIS_URL || '';
        const skipTlsCheck = process.env.REDIS_SKIP_TLS_CHECK === 'true';
        if (process.env.NODE_ENV === 'production' && redisUrl &&
            !redisUrl.startsWith('rediss://') && !skipTlsCheck) {
            throw new Error('REDIS_URL must use the rediss:// scheme (TLS) in production. Current value uses an unencrypted connection.');
        }

        // 0. Validate environment variables
        validateEnv();

        // Logs the SHA-256 prefix of the loaded ENCRYPTION_SECRET (never the
        // secret itself) so an operator can confirm which key this instance
        // picked up during a rotation. See docs/guides/key-rotation.md §2.
        logger.info('[env] ENCRYPTION_SECRET fingerprint', { fingerprint: keyFingerprint() });

        // 1. Initialize Redis Connection (Needed by both)
        await initializeRedis();
        logger.info('Redis initialized successfully.');

        // 2. Start Workers if mode is 'worker' or 'all'
        if (startMode === 'worker' || startMode === 'all') {
            logger.info('Starting all workers...');
            workers.push(startPortfolioWorker());
            workers.push(startEventSchedulerWorker());
            workers.push(startAnalyticsWorker());
            workers.push(startPlaidSyncWorker());
            workers.push(startPlaidProcessorWorker());
            workers.push(startSmartImportWorker());
            workers.push(startInsightGeneratorWorker());
            workers.push(startSecurityMasterWorker());
            workers.push(startSubscriptionDetectionWorker());
            logger.info('All workers have been started.');

            // The worker service has no HTTP server (see below), so it
            // publishes its runtime to Redis for /api/runtime to serve.
            // A missing key means this process is down or wedged.
            startWorkerHeartbeat();
        } else {
            logger.info('Skipping worker initialization (START_MODE is not "worker" or "all").');
        }

        // 3. Start Express Server if mode is 'web' or 'all'
        if (startMode === 'web' || startMode === 'all') {
            // Initial data cache refresh. In Docker Compose the api container
            // runs `prisma migrate deploy` in parallel with backend startup, so
            // the Category table may not exist yet — retry quietly until it does.
            await waitForSchemaAndRefresh();

            app.listen(PORT, () => {
                logger.info(`Bliss Backend Service listening on port ${PORT}`);
            });
        } else {
            logger.info('Skipping Express server initialization (START_MODE is not "web" or "all").');
        }

    } catch (error) {
        logger.error('Failed to start the backend service:', describeError(error));
        process.exit(1);
    }
};

startServer();

const gracefulShutdown = async () => {
    logger.info('Shutting down Bliss Backend Service...');
    // 0. Stop publishing the runtime heartbeat — the key's TTL then lapses,
    //    which is the correct signal for a worker that is going away.
    stopWorkerHeartbeat();
    // 1. Close all workers first (they need Redis to clean up)
    try {
        logger.info(`Closing ${workers.length} workers...`);
        await Promise.allSettled(workers.map((w) => w.close()));
        logger.info('All workers closed.');
    } catch (err) {
        logger.warn('Error closing workers during shutdown:', describeError(err));
    }
    // 2. Now safe to disconnect Redis (and the processing-status connection, #100)
    try {
        await closeActivityTracker();
        await closeTwelveDataBudget();
        await disconnectRedis();
    } catch (err) {
        logger.warn('Error disconnecting Redis during shutdown:', describeError(err));
    }
    process.exit(0);
};

process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);

// Catch stray socket/connection errors (e.g. Redis ECONNRESET during idle)
// so they don't crash the process or go unnoticed.
process.on('uncaughtException', (err) => {
    logger.error('Uncaught exception:', describeError(err));
});
process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled rejection:', describeError(reason));
});
