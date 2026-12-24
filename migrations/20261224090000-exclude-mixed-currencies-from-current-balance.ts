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

module.exports = {
  async up(queryInterface: QueryInterface) {
    // The checkpoint only has accounts with a single host currency: apply the same rule to the transactions added since.
    // The balance of the accounts left out is computed from all their transactions, with a conversion.
    await queryInterface.sequelize.query(
      currentCollectiveBalanceQuery({
        column: `bool_or(t."hostCurrency" != cbc."hostCurrency") "hasOtherHostCurrency",`,
        condition: `WHERE t."hasOtherHostCurrency" IS NOT TRUE`,
      }),
    );
  },

  async down(queryInterface: QueryInterface) {
    await queryInterface.sequelize.query(currentCollectiveBalanceQuery());
  },
};
