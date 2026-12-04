'use strict';

import { QueryInterface, QueryTypes } from 'sequelize';

/**
 * Moves internal flags from `Collectives.settings`, which account admins can write, to `Collectives.data`, which they
 * cannot (oficonsortium/opencollective-security#172, #457, #465):
 *
 * - `settings.budget.version` -> `data.budgetVersion`
 * - `settings.isPlatformRevenueDirectlyCollected` -> `data.isPlatformRevenueDirectlyCollected`
 * - `settings.newPlatformTipsLedger` -> `data.newPlatformTipsLedger`
 * - `data.automaticBillingMigration`: set from the `startDate` of the `platform.subscription.updated` activity that
 *   the pricing migration script recorded (`isAutomaticMigration`), only for hosts that have one. Not copied from
 *   `settings.automaticBillingMigration`, which admins could write until now, since host settlement trusts the `data`
 *   value. The settings copy stays, for the dashboard banner.
 *
 * The values are copied, not moved: they stay in `settings`, read-only for one release (removed by 20261204190000), so that
 * the previous release reads the same thing while the deploy rolls out, or after a rollback of the code.
 *
 * Then rebuilds the balance views, which read the budget version in SQL, to read it from `data`. The only change to
 * their definition is the budget version expression. The new materialized views are built and indexed under
 * temporary names, then swapped in within one transaction, so that balance queries keep working during the build.
 */

const OLD_BUDGET_VERSION = `COALESCE(TRIM('"' FROM (c."settings"->'budget'->'version')::text), 'v2')`;
const NEW_BUDGET_VERSION = `COALESCE(c."data"->>'budgetVersion', 'v2')`;

const transactionBalancesQuery = (budgetVersion: string) => `
  WITH "ActiveCollectives" AS (
    SELECT
      COUNT(DISTINCT t."hostCurrency"),
      c."id" as "ActiveCollectiveId", c."HostCollectiveId",
      ${budgetVersion} as "budgetVersion"
    FROM "Collectives" c
    INNER JOIN "Transactions" t ON
      c."id" = t."CollectiveId"
      AND t."deletedAt" IS NULL
      AND t."hostCurrency" IS NOT NULL
      AND (${budgetVersion} != 'v3' OR t."HostCollectiveId" = c."HostCollectiveId")
    WHERE c."deletedAt" IS NULL AND c."type" != 'USER' AND c."isActive" IS TRUE AND c."HostCollectiveId" IS NOT NULL
    AND ${budgetVersion} != 'v1'
    GROUP BY c."id"
    HAVING COUNT(DISTINCT t."hostCurrency") = 1
  )
  SELECT
    "id",
    "CollectiveId",
    "createdAt",
    "hostCurrency",
    RANK() OVER (
      PARTITION BY "CollectiveId", "hostCurrency"
      ORDER BY
      ROUND(EXTRACT(epoch FROM "createdAt") / 10) ASC,
      "TransactionGroup" ASC,
      CASE
        WHEN "kind" IN ('CONTRIBUTION', 'EXPENSE', 'ADDED_FUNDS', 'BALANCE_TRANSFER', 'PREPAID_PAYMENT_METHOD') THEN 1
        WHEN "kind" IN ('PLATFORM_TIP') THEN 2
        WHEN "kind" IN ('PLATFORM_TIP_DEBT') THEN 3
        WHEN "kind" IN ('PAYMENT_PROCESSOR_FEE') THEN 4
        WHEN "kind" IN ('PAYMENT_PROCESSOR_COVER') THEN 5
        WHEN "kind" IN ('HOST_FEE') THEN 6
        WHEN "kind" IN ('HOST_FEE_SHARE') THEN 7
        WHEN "kind" IN ('HOST_FEE_SHARE_DEBT') THEN 8
          ELSE 9
        END
      ASC,
      CASE
        WHEN "type" = 'DEBIT' THEN 1
          ELSE 2
        END
      ASC
    ) as "rank",
    SUM(
      COALESCE("amountInHostCurrency", 0)
      + COALESCE("platformFeeInHostCurrency", 0)
      + COALESCE("hostFeeInHostCurrency", 0)
      + COALESCE("paymentProcessorFeeInHostCurrency", 0)
      + COALESCE("taxAmount" * "hostCurrencyFxRate", 0)
    ) OVER (
      PARTITION BY "CollectiveId", "hostCurrency"
      ORDER BY
      ROUND(EXTRACT(epoch FROM "createdAt") / 10) ASC,
      "TransactionGroup" ASC,
      CASE
        WHEN "kind" IN ('CONTRIBUTION', 'EXPENSE', 'ADDED_FUNDS', 'BALANCE_TRANSFER', 'PREPAID_PAYMENT_METHOD') THEN 1
        WHEN "kind" IN ('PLATFORM_TIP') THEN 2
        WHEN "kind" IN ('PLATFORM_TIP_DEBT') THEN 3
        WHEN "kind" IN ('PAYMENT_PROCESSOR_FEE') THEN 4
        WHEN "kind" IN ('PAYMENT_PROCESSOR_COVER') THEN 5
        WHEN "kind" IN ('HOST_FEE') THEN 6
        WHEN "kind" IN ('HOST_FEE_SHARE') THEN 7
        WHEN "kind" IN ('HOST_FEE_SHARE_DEBT') THEN 8
          ELSE 9
        END
      ASC,
      CASE
        WHEN "type" = 'DEBIT' THEN 1
          ELSE 2
        END
      ASC
    ) as "balance"
    FROM "Transactions", "ActiveCollectives"
    WHERE "Transactions"."CollectiveId" = "ActiveCollectives"."ActiveCollectiveId"
    AND ("ActiveCollectives"."budgetVersion" != 'v3' OR "Transactions"."HostCollectiveId" = "ActiveCollectives"."HostCollectiveId")
    AND "deletedAt" IS NULL
`;

const collectiveBalanceCheckpointQuery = (budgetVersion: string, transactionBalancesView: string) => `
  WITH "LatestTransactionBalances" AS (
    SELECT "CollectiveId", MAX("rank") AS "rank", MAX("createdAt") as "lastCreatedAt"
    FROM "${transactionBalancesView}"
    GROUP BY "CollectiveId"
  )
  SELECT tb."id", tb."CollectiveId", tb."balance", tb."hostCurrency",
  ltb."lastCreatedAt" as "createdAt",
  ${budgetVersion} as "budgetVersion",
  c."HostCollectiveId"
  FROM "${transactionBalancesView}" tb
  INNER JOIN "LatestTransactionBalances" ltb
  ON tb."rank" = ltb."rank" AND tb."CollectiveId" = ltb."CollectiveId"
  INNER JOIN "Collectives" c ON c."id" = ltb."CollectiveId"
`;

// Unchanged from 20240423141338-v3-balance-compatible-materialized-view-2: recreated because it depends on
// "CollectiveBalanceCheckpoint".
const CURRENT_COLLECTIVE_BALANCE_QUERY = `
  SELECT
    cbc."CollectiveId",
    cbc."balance" + coalesce(t."netAmountInHostCurrency", 0) "netAmountInHostCurrency",
    coalesce(disputed."netAmountInHostCurrency", 0) "disputedNetAmountInHostCurrency",
    cbc."hostCurrency"
  FROM "CollectiveBalanceCheckpoint" cbc
  LEFT JOIN LATERAL (
    SELECT
      SUM(t."amountInHostCurrency") +
        SUM(coalesce(t."platformFeeInHostCurrency", 0)) +
        SUM(coalesce(t."hostFeeInHostCurrency", 0)) +
        SUM(coalesce(t."paymentProcessorFeeInHostCurrency", 0)) +
        SUM(coalesce(t."taxAmount" * t."hostCurrencyFxRate", 0)) "netAmountInHostCurrency"
    FROM "Transactions" t
    WHERE t."CollectiveId" = cbc."CollectiveId"
      AND t."createdAt" > cbc."createdAt"
      AND t."deletedAt" is null
      AND (cbc."budgetVersion" != 'v3' OR t."HostCollectiveId" = cbc."HostCollectiveId")
    GROUP by t."CollectiveId"
  ) as t ON TRUE
  LEFT JOIN LATERAL (
    SELECT
      SUM(t."amountInHostCurrency") +
        SUM(coalesce(t."platformFeeInHostCurrency", 0)) +
        SUM(coalesce(t."hostFeeInHostCurrency", 0)) +
        SUM(coalesce(t."paymentProcessorFeeInHostCurrency", 0)) +
        SUM(coalesce(t."taxAmount" * t."hostCurrencyFxRate", 0)) "netAmountInHostCurrency"
    FROM "Transactions" t
    where t."CollectiveId" = cbc."CollectiveId"
      AND t."deletedAt" is null
      AND t."isDisputed"
      AND t."RefundTransactionId" is null
    GROUP BY t."CollectiveId"
  ) as disputed ON TRUE
`;

const BALANCE_VIEWS = ['TransactionBalances', 'CollectiveBalanceCheckpoint', 'CurrentCollectiveBalance'];

/** `data` / `settings` as an object: some rows hold a JSON `null`, which `||` would turn into an array. */
const asObject = (column: string) =>
  `(CASE WHEN jsonb_typeof("${column}") = 'object' THEN "${column}" ELSE '{}'::jsonb END)`;

const rebuildBalanceViews = async (queryInterface: QueryInterface, budgetVersion: string): Promise<void> => {
  const { sequelize } = queryInterface;

  // Privileges granted on the views (e.g. to a read-only role) are dropped with them: re-grant them after the swap.
  // (`information_schema` does not list materialized views: read the ACLs from `pg_class`.)
  const grants = await sequelize.query<{
    table_name: string;
    grantee: string;
    privilege_type: string;
    is_grantable: boolean;
  }>(
    `
      SELECT c.relname AS table_name, CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee, acl.privilege_type, acl.is_grantable
      FROM pg_class c
      INNER JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
      CROSS JOIN LATERAL aclexplode(c.relacl) acl
      WHERE c.relname IN (:views)
      AND acl.grantee <> c.relowner
    `,
    { replacements: { views: BALANCE_VIEWS }, type: QueryTypes.SELECT },
  );

  // 1. Build the new materialized views and their indexes next to the live ones. Plain `CREATE INDEX` is fine: nothing
  // reads or writes these views until they are swapped in.
  await sequelize.query(`DROP MATERIALIZED VIEW IF EXISTS "CollectiveBalanceCheckpoint_new"`);
  await sequelize.query(`DROP MATERIALIZED VIEW IF EXISTS "TransactionBalances_new"`);
  await sequelize.query(
    `CREATE MATERIALIZED VIEW "TransactionBalances_new" AS (${transactionBalancesQuery(budgetVersion)})`,
  );
  await sequelize.query(`CREATE UNIQUE INDEX "transaction_balances__id_new" ON "TransactionBalances_new"(id)`);
  await sequelize.query(
    `CREATE INDEX "transaction_balances__collective_id_rank_new" ON "TransactionBalances_new"("CollectiveId", "rank" DESC)`,
  );
  await sequelize.query(
    `CREATE MATERIALIZED VIEW "CollectiveBalanceCheckpoint_new" AS (${collectiveBalanceCheckpointQuery(budgetVersion, 'TransactionBalances_new')})`,
  );
  await sequelize.query(
    `CREATE UNIQUE INDEX "collective_balance_checkpoint__collective_id_new" ON "CollectiveBalanceCheckpoint_new"("CollectiveId")`,
  );

  // 2. Swap. Renaming a materialized view keeps its stored definition pointing at the same relations, so
  // "CollectiveBalanceCheckpoint" keeps reading from the renamed "TransactionBalances".
  // Dropping the views waits for the queries that read them (e.g. the daily `REFRESH ... CONCURRENTLY`), and every
  // balance query would then queue behind it: give up after a short wait and retry instead.
  const swap = () =>
    sequelize.transaction(async transaction => {
      const query = (sql: string) => sequelize.query(sql, { transaction });
      await query(`SET LOCAL lock_timeout = '10s'`);
      await query(`DROP VIEW IF EXISTS "CurrentCollectiveBalance"`);
      await query(`DROP MATERIALIZED VIEW "CollectiveBalanceCheckpoint"`);
      await query(`DROP MATERIALIZED VIEW "TransactionBalances"`);
      await query(`ALTER MATERIALIZED VIEW "TransactionBalances_new" RENAME TO "TransactionBalances"`);
      await query(`ALTER MATERIALIZED VIEW "CollectiveBalanceCheckpoint_new" RENAME TO "CollectiveBalanceCheckpoint"`);
      await query(`ALTER INDEX "transaction_balances__id_new" RENAME TO "transaction_balances__id"`);
      await query(
        `ALTER INDEX "transaction_balances__collective_id_rank_new" RENAME TO "transaction_balances__collective_id_rank"`,
      );
      await query(
        `ALTER INDEX "collective_balance_checkpoint__collective_id_new" RENAME TO "collective_balance_checkpoint__collective_id"`,
      );
      await query(`CREATE VIEW "CurrentCollectiveBalance" AS (${CURRENT_COLLECTIVE_BALANCE_QUERY})`);
      for (const { table_name: table, grantee, privilege_type: privilege, is_grantable: isGrantable } of grants) {
        await query(`GRANT ${privilege} ON "${table}" TO ${grantee}${isGrantable ? ' WITH GRANT OPTION' : ''}`);
      }
    });

  for (let attempt = 1; ; attempt++) {
    try {
      await swap();
      return;
    } catch (error) {
      // 55P03: lock timeout, 40P01: deadlock with a concurrent query on the views.
      const code = (error as { original?: { code?: string } })?.original?.code;
      const isRetryable = code === '55P03' || code === '40P01';
      if (!isRetryable || attempt >= 10) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 30_000));
    }
  }
};

module.exports = {
  async up(queryInterface: QueryInterface) {
    // `jsonb_strip_nulls` leaves out the keys that are not set (or set to null) in `settings`.
    await queryInterface.sequelize.query(`
      UPDATE "Collectives" c
      SET "data" = ${asObject('data')} || jsonb_strip_nulls(jsonb_build_object(
        'budgetVersion', NULLIF("settings"->'budget'->'version', '""'::jsonb),
        'isPlatformRevenueDirectlyCollected', "settings"->'isPlatformRevenueDirectlyCollected',
        'newPlatformTipsLedger', "settings"->'newPlatformTipsLedger',
        -- Taken from the activity that the pricing script recorded, not from the settings copy, which admins could edit.
        'automaticBillingMigration', (
          SELECT a."data"->'startDate'
          FROM "Activities" a
          WHERE a."CollectiveId" = c.id
          AND a."type" = 'platform.subscription.updated'
          AND (a."data"->>'isAutomaticMigration')::boolean IS TRUE
          AND jsonb_typeof(a."data"->'startDate') = 'string' AND a."data"->>'startDate' <> ''
          ORDER BY a."createdAt" DESC
          LIMIT 1
        )
      ))
      WHERE "settings"->'budget' ? 'version'
      OR "settings" ? 'isPlatformRevenueDirectlyCollected'
      OR "settings" ? 'newPlatformTipsLedger'
      OR c.id IN (
        SELECT a."CollectiveId" FROM "Activities" a
        WHERE a."type" = 'platform.subscription.updated'
        AND (a."data"->>'isAutomaticMigration')::boolean IS TRUE
        AND jsonb_typeof(a."data"->'startDate') = 'string' AND a."data"->>'startDate' <> ''
      )
    `);

    await rebuildBalanceViews(queryInterface, NEW_BUDGET_VERSION);
  },

  async down(queryInterface: QueryInterface) {
    // Writes the values back to `settings` (they may have been dropped there since). They are removed from `data` below.
    await queryInterface.sequelize.query(`
      UPDATE "Collectives"
      SET
        "settings" = (
          ${asObject('settings')}
          || jsonb_strip_nulls(jsonb_build_object(
            'isPlatformRevenueDirectlyCollected', "data"->'isPlatformRevenueDirectlyCollected',
            'newPlatformTipsLedger', "data"->'newPlatformTipsLedger'
          ))
          -- The settings copy of automaticBillingMigration was never removed (the banner reads it): only fill it in.
          || CASE
            WHEN COALESCE(jsonb_typeof("settings"->'automaticBillingMigration'), 'null') = 'null'
            THEN jsonb_strip_nulls(jsonb_build_object('automaticBillingMigration', "data"->'automaticBillingMigration'))
            ELSE '{}'::jsonb
          END
          || CASE
            WHEN "data" ? 'budgetVersion'
            THEN jsonb_build_object(
              'budget',
              (CASE WHEN jsonb_typeof("settings"->'budget') = 'object' THEN "settings"->'budget' ELSE '{}'::jsonb END)
              || jsonb_build_object('version', "data"->'budgetVersion')
            )
            ELSE '{}'::jsonb
          END
        )
      WHERE "data" ? 'budgetVersion'
      OR "data" ? 'isPlatformRevenueDirectlyCollected'
      OR "data" ? 'newPlatformTipsLedger'
      OR "data" ? 'automaticBillingMigration'
    `);

    // Only once the views read `settings` again: if the swap fails, the installed views still find the values in `data`
    await rebuildBalanceViews(queryInterface, OLD_BUDGET_VERSION);

    await queryInterface.sequelize.query(`
      UPDATE "Collectives"
      SET "data" = "data" - 'budgetVersion' - 'isPlatformRevenueDirectlyCollected' - 'newPlatformTipsLedger' - 'automaticBillingMigration'
      WHERE jsonb_typeof("data") = 'object'
      AND ("data" ? 'budgetVersion' OR "data" ? 'isPlatformRevenueDirectlyCollected' OR "data" ? 'newPlatformTipsLedger' OR "data" ? 'automaticBillingMigration')
    `);
  },
};
