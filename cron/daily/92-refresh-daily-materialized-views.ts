import '../../server/env';

import logger from '../../server/lib/logger';
import { HandlerType, reportErrorToSentry } from '../../server/lib/sentry';
import { sequelize } from '../../server/models';
import { ViewsDatabase } from '../../server/types/kysely-views';
import { runCronJob } from '../utils';

const VIEWS: (keyof ViewsDatabase)[] = [
  'CollectiveTransactionStats',
  'TransactionBalances',
  'CollectiveBalanceCheckpoint',
  'AdminCommunityActivitySummary',
  'HostedCollectivesDailyFinancialActivity',
  'HostedCollectivesDailyTransactionSizes',
];

/**
 * Refresh the materialized views.
 *
 * `CONCURRENTLY` is used to avoid deadlocks, as Postgres otherwise lock queries
 * using this table until the refresh is complete.
 */
async function run() {
  for (const view of VIEWS) {
    logger.info(`Refreshing ${view} materialized view CONCURRENTLY...`);
    const startTime = process.hrtime();
    try {
      await sequelize.query(`REFRESH MATERIALIZED VIEW CONCURRENTLY "${view}"`);
      const [runSeconds, runMilliSeconds] = process.hrtime(startTime);
      logger.info(`${view} materialized view refreshed in ${runSeconds}.${runMilliSeconds} seconds`);
    } catch (e) {
      reportErrorToSentry(e as Error, { handler: HandlerType.CRON, severity: 'error', extra: { view } });
      const [runSeconds, runMilliSeconds] = process.hrtime(startTime);
      logger.error(
        `Error while refreshing ${view} materialized view after ${runSeconds}.${runMilliSeconds} seconds: ${(e as Error).message}`,
        e,
      );
    }
  }
}

if (require.main === module) {
  runCronJob('refresh-daily-materialized-views', run, 24 * 60 * 60);
}
