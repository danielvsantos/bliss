const { Queue } = require('bullmq');
const { getRedisConnection } = require('../utils/redis');
const { trackQueue } = require('../utils/activityTracker');
const logger = require('../utils/logger');
const { describeError } = require('@bliss/shared/log-safety');

const PORTFOLIO_QUEUE_NAME = 'portfolio';

let portfolioQueueInstance;

const getPortfolioQueue = () => {
    if (!portfolioQueueInstance) {
        portfolioQueueInstance = new Queue(PORTFOLIO_QUEUE_NAME, {
            connection: getRedisConnection(),
            defaultJobOptions: {
                attempts: 3,
                backoff: { type: 'exponential', delay: 5000 },
                removeOnComplete: { age: 24 * 3600, count: 1000 },
                removeOnFail: { age: 7 * 24 * 3600 },
            },
        });
        // Processing status (#100): a `queued` entry for every tenant job added.
        trackQueue(portfolioQueueInstance);

        portfolioQueueInstance.on('error', (error) => {
            logger.error(`Portfolio queue error:`, { error: describeError(error) });
        });

        portfolioQueueInstance.on('failed', (job, error) => {
            logger.error(`Portfolio job failed:`, { jobId: job.id, name: job.name, error: describeError(error) });
        });
    }
    return portfolioQueueInstance;
};

// BullMQ simple-mode deduplication: while a `value-all-assets` job for this
// tenant is waiting, delayed, active or retrying, further adds with the same
// id are dropped. The key is released when the job completes or finally
// fails. A plain custom `jobId` would not work here: completed jobs are kept
// for 24h (`removeOnComplete`), which would block every revaluation for a day.
const fullValuationDedupOpts = (tenantId) => ({
    deduplication: { id: `value-all-assets:${tenantId}` },
});

async function enqueuePortfolioJob(jobName, data) {
    try {
        await getPortfolioQueue().add(jobName, data);
        logger.info(`Successfully enqueued portfolio job: ${jobName}`);
    } catch (error) {
        logger.error(`Failed to enqueue portfolio job: ${jobName}`, { error: describeError(error) });
        throw error;
    }
}

module.exports = {
    getPortfolioQueue,
    enqueuePortfolioJob,
    fullValuationDedupOpts,
    PORTFOLIO_QUEUE_NAME,
}; 