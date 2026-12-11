'use strict';

/**
 * Rewrites the "AdminCommunityTransactionSummary" SELECT to aggregate in two phases: first per raw FromCollectiveId,
 * then per COALESCE(data.UserCollectiveId, id). The previous definition evaluated `c.data #> '{UserCollectiveId}'`
 * once per transaction, re-reading the large Collectives.data value from TOAST every time.
 * Same rows, same column names and types. The dependent views are rebuilt with unchanged definitions.
 * See opencollective/opencollective#9158.
 */

/** @type {import('sequelize-cli').Migration} */

const dropViews = async (
  queryInterface: import('sequelize').QueryInterface,
  transaction: import('sequelize').Transaction,
) => {
  // The hourly REFRESH holds the views for minutes: fail fast instead of queueing readers behind the DROPs
  await queryInterface.sequelize.query(`SET LOCAL lock_timeout = '10s'`, { transaction });
  await queryInterface.sequelize.query(`DROP MATERIALIZED VIEW IF EXISTS "AdminCommunityHostTransactionSummary";`, {
    transaction,
  });
  await queryInterface.sequelize.query(
    `DROP MATERIALIZED VIEW IF EXISTS "AdminCommunityHostYearlyTransactionSummary";`,
    { transaction },
  );
  await queryInterface.sequelize.query(`DROP MATERIALIZED VIEW IF EXISTS "AdminCommunityTransactionSummary";`, {
    transaction,
  });
};

const createTransactionSummary = async (
  queryInterface: import('sequelize').QueryInterface,
  summaryQuery: string,
  transaction: import('sequelize').Transaction,
) => {
  await queryInterface.sequelize.query(
    `CREATE MATERIALIZED VIEW "AdminCommunityTransactionSummary" AS (
    ${summaryQuery}
  );`,
    { transaction },
  );

  await queryInterface.sequelize.query(
    `
    CREATE UNIQUE INDEX "admin_community_transaction_summary__unique_index"
      ON "AdminCommunityTransactionSummary"("HostCollectiveId", "FromCollectiveId", "CollectiveId", "year", "kind");
    CREATE INDEX "admin_community_transaction_summary__combined_collective_ids"
      ON "AdminCommunityTransactionSummary"("HostCollectiveId", "FromCollectiveId", "CollectiveId")
      INCLUDE ("kind", "year", "creditTotalAcc", "debitTotalAcc");
    CREATE INDEX "admin_community_transaction_summary__host_collective_id"
      ON "AdminCommunityTransactionSummary" ("HostCollectiveId")
      INCLUDE ("kind", "year", "creditTotalAcc", "debitTotalAcc");
    CREATE INDEX "admin_community_transaction_summary__from_collective_id"
      ON "AdminCommunityTransactionSummary" ("FromCollectiveId")
      INCLUDE ("kind", "year", "creditTotalAcc", "debitTotalAcc");
    CREATE INDEX "admin_community_transaction_summary__collective_id"
      ON "AdminCommunityTransactionSummary" ("CollectiveId")
      INCLUDE ("kind", "year", "creditTotalAcc", "debitTotalAcc");
  `,
    { transaction },
  );
};

const createDependentViews = async (
  queryInterface: import('sequelize').QueryInterface,
  transaction: import('sequelize').Transaction,
) => {
  await queryInterface.sequelize.query(
    `
    CREATE MATERIALIZED VIEW "AdminCommunityHostYearlyTransactionSummary"
      ("FromCollectiveId", "HostCollectiveId", "hostCurrency", "year", "kind", "debitTotal", "debitCount", "creditTotal", "creditCount", "refundDebitTotal", "refundDebitCount") AS
    WITH summary AS (
      SELECT
        "FromCollectiveId", "HostCollectiveId", "hostCurrency", "year", "kind",
        SUM("debitTotal") AS "debitTotal", SUM("debitCount") AS "debitCount",
        SUM("creditTotal") AS "creditTotal", SUM("creditCount") AS "creditCount",
        SUM("refundDebitTotal") AS "refundDebitTotal", SUM("refundDebitCount") AS "refundDebitCount"
      FROM "AdminCommunityTransactionSummary"
      GROUP BY "FromCollectiveId", "HostCollectiveId", "hostCurrency", "year", "kind"
    )
    SELECT "FromCollectiveId", "HostCollectiveId", "hostCurrency", "year", "kind", "debitTotal", "debitCount", "creditTotal", "creditCount", "refundDebitTotal", "refundDebitCount"
    FROM summary
    UNION ALL
    SELECT
      "FromCollectiveId", "HostCollectiveId", "hostCurrency", "year", NULL AS "kind",
      SUM("debitTotal"), SUM("debitCount"), SUM("creditTotal"), SUM("creditCount"),
      SUM("refundDebitTotal"), SUM("refundDebitCount")
    FROM summary
    GROUP BY "FromCollectiveId", "HostCollectiveId", "hostCurrency", "year"
    ORDER BY "FromCollectiveId", "HostCollectiveId", "year" DESC;

    CREATE UNIQUE INDEX "admin_community_host_yearly_transaction_summary__unique_index"
      ON "AdminCommunityHostYearlyTransactionSummary"("HostCollectiveId", "FromCollectiveId", "hostCurrency", "year", "kind");
    CREATE INDEX "admin_community_host_yearly_transaction_summary__combined_collective_ids"
      ON "AdminCommunityHostYearlyTransactionSummary"("HostCollectiveId", "FromCollectiveId")
      INCLUDE ("kind", "year", "creditTotal", "debitTotal");
    CREATE INDEX "admin_community_host_yearly_transaction_summary__host_collective_id"
      ON "AdminCommunityHostYearlyTransactionSummary" ("HostCollectiveId")
      INCLUDE ("kind", "year", "creditTotal", "debitTotal");
    CREATE INDEX "admin_community_host_yearly_transaction_summary__from_collective_id"
      ON "AdminCommunityHostYearlyTransactionSummary" ("FromCollectiveId")
      INCLUDE ("kind", "year", "creditTotal", "debitTotal");
  `,
    { transaction },
  );

  await queryInterface.sequelize.query(
    `
    CREATE MATERIALIZED VIEW "AdminCommunityHostTransactionSummary"
      ("FromCollectiveId", "HostCollectiveId", "hostCurrency", "kind", "debitTotal", "debitCount", "creditTotal", "creditCount", "refundDebitTotal", "refundDebitCount") AS
    WITH summary AS (
      SELECT
        "FromCollectiveId", "HostCollectiveId", "hostCurrency", "kind",
        SUM("debitTotal") AS "debitTotal", SUM("debitCount") AS "debitCount",
        SUM("creditTotal") AS "creditTotal", SUM("creditCount") AS "creditCount",
        SUM("refundDebitTotal") AS "refundDebitTotal", SUM("refundDebitCount") AS "refundDebitCount"
      FROM "AdminCommunityTransactionSummary"
      GROUP BY "FromCollectiveId", "HostCollectiveId", "hostCurrency", "kind"
    )
    SELECT "FromCollectiveId", "HostCollectiveId", "hostCurrency", "kind", "debitTotal", "debitCount", "creditTotal", "creditCount", "refundDebitTotal", "refundDebitCount"
    FROM summary
    UNION ALL
    SELECT
      "FromCollectiveId", "HostCollectiveId", "hostCurrency", NULL AS "kind",
      SUM("debitTotal"), SUM("debitCount"), SUM("creditTotal"), SUM("creditCount"),
      SUM("refundDebitTotal"), SUM("refundDebitCount")
    FROM summary
    GROUP BY "FromCollectiveId", "HostCollectiveId", "hostCurrency"
    ORDER BY "FromCollectiveId", "HostCollectiveId";

    CREATE UNIQUE INDEX "admin_community_host_transaction_summary__unique_index"
      ON "AdminCommunityHostTransactionSummary"("HostCollectiveId", "FromCollectiveId", "hostCurrency", "kind");
    CREATE INDEX "admin_community_host_transaction_summary__combined_collective_ids"
      ON "AdminCommunityHostTransactionSummary"("HostCollectiveId", "FromCollectiveId")
      INCLUDE ("kind", "creditTotal", "debitTotal");
    CREATE INDEX "admin_community_host_transaction_summary__host_collective_id"
      ON "AdminCommunityHostTransactionSummary" ("HostCollectiveId")
      INCLUDE ("kind", "creditTotal", "debitTotal");
    CREATE INDEX "admin_community_host_transaction_summary__from_collective_id"
      ON "AdminCommunityHostTransactionSummary" ("FromCollectiveId")
      INCLUDE ("kind", "creditTotal", "debitTotal");
  `,
    { transaction },
  );
};

const twoPhaseSummaryQuery = `
  WITH
    -- Phase 1: aggregate per raw FromCollectiveId. No join on the from-collective here, so its (large) "data"
    -- column is not read once per transaction.
    per_from AS (
      SELECT
        t."FromCollectiveId", t."CollectiveId", t."HostCollectiveId", EXTRACT(YEAR FROM t."createdAt") AS year, t.kind,
        h.currency AS "hostCurrency", SUM(ABS(t."amountInHostCurrency")) FILTER (WHERE ((t.type) = 'DEBIT')) AS "debitTotal",
        COUNT(t.id) FILTER (WHERE ((t.type) = 'DEBIT')) AS "debitCount",
        SUM(ABS(t."amountInHostCurrency")) FILTER (WHERE ((t.type) = 'CREDIT')) AS "creditTotal",
        COUNT(t.id) FILTER (WHERE ((t.type) = 'CREDIT')) AS "creditCount",
        SUM(ABS(t."amountInHostCurrency")) FILTER (WHERE (((t.type) = 'CREDIT') AND t."isRefund")) AS "refundDebitTotal",
        COUNT(t.id) FILTER (WHERE (((t.type) = 'CREDIT') AND t."isRefund")) AS "refundDebitCount"
      FROM
        "Transactions" t
        INNER JOIN "Collectives" h ON t."HostCollectiveId" = h.id AND h."deletedAt" IS NULL AND h."hasMoneyManagement" IS TRUE
      WHERE t."deletedAt" IS NULL
        AND t."hostCurrency" = h.currency
      GROUP BY t."FromCollectiveId", t."CollectiveId", t."HostCollectiveId", (EXTRACT(YEAR FROM t."createdAt")), h.currency, t.kind
    ),
    -- Phase 2: join the from-collective once per group, remap it to its UserCollectiveId (incognito profiles) and re-sum.
    -- The ::bigint casts keep the column types of the previous definition (SUM of bigint returns numeric).
    anual AS (
      SELECT
        COALESCE(((c.data #> '{UserCollectiveId}')::integer), c.id) AS "FromCollectiveId", p."CollectiveId", p."HostCollectiveId", p.year, p.kind,
        p."hostCurrency", COALESCE(SUM(p."debitTotal"), 0)::bigint AS "debitTotal",
        COALESCE(SUM(p."debitCount"), 0)::bigint AS "debitCount",
        COALESCE(SUM(p."creditTotal"), 0)::bigint AS "creditTotal",
        COALESCE(SUM(p."creditCount"), 0)::bigint AS "creditCount",
        COALESCE(SUM(p."refundDebitTotal"), 0)::bigint AS "refundDebitTotal",
        COALESCE(SUM(p."refundDebitCount"), 0)::bigint AS "refundDebitCount"
      FROM
        per_from p
        INNER JOIN "Collectives" c ON p."FromCollectiveId" = c.id AND c."deletedAt" IS NULL
      -- Same key order as the window PARTITION BY ... ORDER BY year below, so the window needs no extra sort
      GROUP BY COALESCE(((c.data #> '{UserCollectiveId}')::integer), c.id), p."HostCollectiveId", p."CollectiveId", p.kind, p."hostCurrency", p.year
    )
  SELECT
    "FromCollectiveId", "CollectiveId", "HostCollectiveId", year, kind, "hostCurrency", "debitTotal", "debitCount", "creditTotal", "creditCount", "refundDebitTotal",
    "refundDebitCount", SUM("debitTotal") OVER (PARTITION BY "FromCollectiveId", "HostCollectiveId", "CollectiveId", kind, "hostCurrency" ORDER BY year) AS "debitTotalAcc",
    SUM("debitCount") OVER (PARTITION BY "FromCollectiveId", "HostCollectiveId", "CollectiveId", kind, "hostCurrency" ORDER BY year) AS "debitCountAcc",
    SUM("creditTotal") OVER (PARTITION BY "FromCollectiveId", "HostCollectiveId", "CollectiveId", kind, "hostCurrency" ORDER BY year) AS "creditTotalAcc",
    SUM("creditCount") OVER (PARTITION BY "FromCollectiveId", "HostCollectiveId", "CollectiveId", kind, "hostCurrency" ORDER BY year) AS "creditCountAcc",
    SUM("refundDebitTotal") OVER (PARTITION BY "FromCollectiveId", "HostCollectiveId", "CollectiveId", kind, "hostCurrency" ORDER BY year) AS "refundDebitTotalAcc",
    SUM("refundDebitCount") OVER (PARTITION BY "FromCollectiveId", "HostCollectiveId", "CollectiveId", kind, "hostCurrency" ORDER BY year) AS "refundDebitCountAcc"
  FROM anual`;

// Definition from migrations/20260902130000-rewrite-admin-community-transaction-summary.ts
const previousSummaryQuery = `
  WITH
    anual AS (
      SELECT
        COALESCE(((c.data #> '{UserCollectiveId}')::integer), c.id) AS "FromCollectiveId", t."CollectiveId", t."HostCollectiveId", EXTRACT(YEAR FROM t."createdAt") AS year, t.kind,
        h.currency AS "hostCurrency", COALESCE(SUM(ABS(t."amountInHostCurrency")) FILTER (WHERE ((t.type) = 'DEBIT')), (0)) AS "debitTotal",
        COALESCE(COUNT(t.id) FILTER (WHERE ((t.type) = 'DEBIT')), (0)) AS "debitCount",
        COALESCE(SUM(ABS(t."amountInHostCurrency")) FILTER (WHERE ((t.type) = 'CREDIT')), (0)) AS "creditTotal",
        COALESCE(COUNT(t.id) FILTER (WHERE ((t.type) = 'CREDIT')), (0)) AS "creditCount",
        COALESCE(SUM(ABS(t."amountInHostCurrency")) FILTER (WHERE (((t.type) = 'CREDIT') AND t."isRefund")), (0)) AS "refundDebitTotal",
        COALESCE(COUNT(t.id) FILTER (WHERE (((t.type) = 'CREDIT') AND t."isRefund")), (0)) AS "refundDebitCount"
      FROM
        "Transactions" t
        INNER JOIN "Collectives" h ON t."HostCollectiveId" = h.id AND h."deletedAt" IS NULL AND h."hasMoneyManagement" IS TRUE
        INNER JOIN "Collectives" c ON t."FromCollectiveId" = c.id AND c."deletedAt" IS NULL
      WHERE t."deletedAt" IS NULL
        AND t."hostCurrency" = h.currency
      GROUP BY COALESCE(((c.data #> '{UserCollectiveId}')::integer), c.id), t."CollectiveId", t."HostCollectiveId", (EXTRACT(YEAR FROM t."createdAt")), h.currency, t.kind
      ORDER BY COALESCE(((c.data #> '{UserCollectiveId}')::integer), c.id), t."CollectiveId", t."HostCollectiveId", t.kind, (EXTRACT(YEAR FROM t."createdAt")) DESC
    )
  SELECT
    "FromCollectiveId", "CollectiveId", "HostCollectiveId", year, kind, "hostCurrency", "debitTotal", "debitCount", "creditTotal", "creditCount", "refundDebitTotal",
    "refundDebitCount", SUM("debitTotal") OVER (PARTITION BY "FromCollectiveId", "HostCollectiveId", "CollectiveId", kind, "hostCurrency" ORDER BY year) AS "debitTotalAcc",
    SUM("debitCount") OVER (PARTITION BY "FromCollectiveId", "HostCollectiveId", "CollectiveId", kind, "hostCurrency" ORDER BY year) AS "debitCountAcc",
    SUM("creditTotal") OVER (PARTITION BY "FromCollectiveId", "HostCollectiveId", "CollectiveId", kind, "hostCurrency" ORDER BY year) AS "creditTotalAcc",
    SUM("creditCount") OVER (PARTITION BY "FromCollectiveId", "HostCollectiveId", "CollectiveId", kind, "hostCurrency" ORDER BY year) AS "creditCountAcc",
    SUM("refundDebitTotal") OVER (PARTITION BY "FromCollectiveId", "HostCollectiveId", "CollectiveId", kind, "hostCurrency" ORDER BY year) AS "refundDebitTotalAcc",
    SUM("refundDebitCount") OVER (PARTITION BY "FromCollectiveId", "HostCollectiveId", "CollectiveId", kind, "hostCurrency" ORDER BY year) AS "refundDebitCountAcc"
  FROM anual`;

module.exports = {
  async up(queryInterface: import('sequelize').QueryInterface) {
    await queryInterface.sequelize.transaction(async transaction => {
      await dropViews(queryInterface, transaction);
      await createTransactionSummary(queryInterface, twoPhaseSummaryQuery, transaction);
      await createDependentViews(queryInterface, transaction);
    });
  },

  async down(queryInterface: import('sequelize').QueryInterface) {
    await queryInterface.sequelize.transaction(async transaction => {
      await dropViews(queryInterface, transaction);
      await createTransactionSummary(queryInterface, previousSummaryQuery, transaction);
      await createDependentViews(queryInterface, transaction);
    });
  },
};
