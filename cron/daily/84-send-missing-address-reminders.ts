/**
 * Reminds the admins of accounts on a paid platform plan to set their address: it is printed on the receipts and
 * invoices they issue, which are invalid without it (https://github.com/opencollective/opencollective/issues/4870).
 *
 * An account is reminded at most once every `REMINDER_INTERVAL_DAYS`, until it sets an address. The last reminder
 * is the latest `platform.subscription.missing.address.reminder` activity of the account.
 *
 * Set `DRY_RUN` to only log the accounts that would be reminded.
 */

import '../../server/env';

import { sql } from 'kysely';

import ActivityTypes from '../../server/constants/activities';
import { sqlMissingAddress } from '../../server/lib/contributor-info';
import { getKysely } from '../../server/lib/kysely';
import logger from '../../server/lib/logger';
import { notify } from '../../server/lib/notifications/email';
import { reportErrorToSentry } from '../../server/lib/sentry';
import { parseToBoolean } from '../../server/lib/utils';
import models from '../../server/models';
import { runCronJob } from '../utils';

const REMINDER_INTERVAL_DAYS = 30;

type AccountToRemind = { collectiveId: number; isReminder: boolean };

/**
 * Accounts with a current paid platform subscription and no address, not reminded in the last
 * `REMINDER_INTERVAL_DAYS`. A subscription is paid if its plan has a base price, or if it is billed to another
 * account (`plan.billedToCollectiveId`, e.g. one host per currency) whose current plan has one.
 */
const getAccountsToRemind = async (): Promise<AccountToRemind[]> => {
  const { rows } = await sql<AccountToRemind>`
    SELECT DISTINCT c.id AS "collectiveId", EXISTS (
      SELECT 1 FROM "Activities" a
      WHERE a."CollectiveId" = c.id
      AND a.type = ${ActivityTypes.PLATFORM_SUBSCRIPTION_MISSING_ADDRESS_REMINDER}
    ) AS "isReminder"
    FROM "PlatformSubscriptions" s
    INNER JOIN "Collectives" c ON c.id = s."CollectiveId" AND c."deletedAt" IS NULL
    LEFT JOIN "PlatformSubscriptions" bs
      ON bs."CollectiveId" = (s.plan->>'billedToCollectiveId')::integer
      AND bs.period @> NOW()
      AND bs."deletedAt" IS NULL
    WHERE s.period @> NOW()
    AND s."deletedAt" IS NULL
    AND (
      COALESCE((s.plan->'pricing'->>'pricePerMonth')::integer, 0) > 0
      OR COALESCE((bs.plan->'pricing'->>'pricePerMonth')::integer, 0) > 0
    )
    AND ${sqlMissingAddress('c')}
    AND NOT EXISTS (
      SELECT 1 FROM "Activities" a
      WHERE a."CollectiveId" = c.id
      AND a.type = ${ActivityTypes.PLATFORM_SUBSCRIPTION_MISSING_ADDRESS_REMINDER}
      AND a."createdAt" > NOW() - make_interval(days => ${REMINDER_INTERVAL_DAYS})
    )
    ORDER BY c.id
  `.execute(getKysely());

  return rows;
};

export async function run(): Promise<void> {
  const dryRun = parseToBoolean(process.env.DRY_RUN);
  const accounts = await getAccountsToRemind();
  logger.info(`Found ${accounts.length} accounts on a paid platform plan without an address to remind`);

  let sent = 0;
  for (const { collectiveId, isReminder } of accounts) {
    const collective = await models.Collective.findByPk(collectiveId);
    if (!collective) {
      continue;
    } else if (dryRun) {
      logger.info(`[DRY_RUN] Would remind ${collective.slug} (#${collective.id}) to set an address`);
      continue;
    }

    try {
      // Saved before sending, so that a failure to send never makes the next run spam the other admins
      const activity = await models.Activity.create({
        type: ActivityTypes.PLATFORM_SUBSCRIPTION_MISSING_ADDRESS_REMINDER,
        UserId: null, // System activity
        CollectiveId: collective.id,
        data: { collective: collective.info, isReminder },
      });

      await notify.collective(activity);
      sent++;
    } catch (error) {
      logger.error(`Error reminding ${collective.slug} (#${collective.id}) to set an address: ${error}`);
      reportErrorToSentry(error as Error, { extra: { collectiveId: collective.id } });
    }
  }

  logger.info(`Missing address reminders: ${sent} accounts reminded`);
}

if (require.main === module) {
  runCronJob('send-missing-address-reminders', run, 60 * 60);
}
