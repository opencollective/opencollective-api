'use strict';

import type { QueryInterface } from 'sequelize';

/**
 * Drops "CurrencyExchangeRatesArchive", the table that stored every currency pair (30.5M rows, 4 GB) until
 * `20261110150000-currency-exchange-rates-from-usd` moved the rates to "UsdExchangeRates". It was kept to compare
 * and roll back. Nothing writes to it since then, and nothing in the code reads it: the API uses `fx_rate` and
 * "UsdExchangeRates", reports use the "CurrencyExchangeRates" view, which is built on "UsdExchangeRates" and stays.
 *
 * No CASCADE: if a view or another object still depends on the table, the migration fails instead of dropping it.
 * Dropping the table also drops its sequence, primary key and index.
 */
module.exports = {
  async up(queryInterface: QueryInterface) {
    await queryInterface.sequelize.transaction(async transaction => {
      await queryInterface.sequelize.query(`SET LOCAL lock_timeout = '10s'`, { transaction });
      await queryInterface.sequelize.query(`DROP TABLE IF EXISTS "CurrencyExchangeRatesArchive"`, { transaction });
    });
  },

  /**
   * Restores the empty structure, so that the down migration of `20261110150000-currency-exchange-rates-from-usd`
   * can still rename it back. The data is not restored: that down migration copies the rates from USD only.
   */
  async down(queryInterface: QueryInterface) {
    await queryInterface.sequelize.query(`
      CREATE TABLE "CurrencyExchangeRatesArchive" (
        "id" SERIAL PRIMARY KEY,
        "rate" DOUBLE PRECISION NOT NULL,
        "from" VARCHAR(255) NOT NULL,
        "to" VARCHAR(255) NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "deletedAt" TIMESTAMP WITH TIME ZONE
      );

      CREATE INDEX "currency_exchange_rates_from_to_created_at"
        ON "CurrencyExchangeRatesArchive" ("from", "to", "createdAt");
    `);
  },
};
