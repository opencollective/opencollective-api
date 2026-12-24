'use strict';

import type { QueryInterface } from 'sequelize';

/** Same columns and sums as before, so the view can be replaced in place (privileges are kept) */
const currentCollectiveBalanceQuery = ({ column = '', condition = '' } = {}) => `
  CREATE OR REPLACE VIEW "CurrentCollectiveBalance" AS (
    SELECT
      cbc."CollectiveId",
      cbc."balance" + coalesce(t."netAmountInHostCurrency", 0) "netAmountInHostCurrency",
      coalesce(disputed."netAmountInHostCurrency", 0) "disputedNetAmountInHostCurrency",
      cbc."hostCurrency"
    FROM "CollectiveBalanceCheckpoint" cbc
    LEFT JOIN LATERAL (
      SELECT
        ${column}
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
    ${condition}
  )
`;

/**
 * Replacing the view waits for the queries that read it, and every balance query would then queue behind it: give up after
 * a short wait and retry instead.
 */
const replaceView = async ({ sequelize }: QueryInterface, query: string) => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await sequelize.transaction(async transaction => {
        await sequelize.query(`SET LOCAL lock_timeout = '2s'`, { transaction });
        await sequelize.query(query, { transaction });
      });
    } catch (error) {
      const isLockTimeout = (error as { original?: { code?: string } })?.original?.code === '55P03';
      if (!isLockTimeout || attempt >= 10) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 10_000));
    }
  }
};

module.exports = {
  async up(queryInterface: QueryInterface) {
    // The checkpoint only has accounts with a single host currency: apply the same rule to the transactions added since.
    // The balance of the accounts left out is computed from all their transactions, with a conversion.
    await replaceView(
      queryInterface,
      currentCollectiveBalanceQuery({
        column: `bool_or(t."hostCurrency" != cbc."hostCurrency") "hasOtherHostCurrency",`,
        condition: `WHERE t."hasOtherHostCurrency" IS NOT TRUE`,
      }),
    );
  },

  async down(queryInterface: QueryInterface) {
    await replaceView(queryInterface, currentCollectiveBalanceQuery());
  },
};
