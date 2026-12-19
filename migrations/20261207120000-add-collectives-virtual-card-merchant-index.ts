'use strict';

import { QueryInterface } from 'sequelize';

import { createIndexesConcurrently, dropIndexesConcurrently } from './lib/concurrent-indexes';

/**
 * Index to find the vendor of a virtual card merchant (see `getOrCreateVendor`), and to prevent concurrent events
 * from creating two of them. No account stores a merchant before this migration, so it cannot fail on duplicates.
 */

const INDEXES = [
  {
    table: 'Collectives',
    name: 'collectives__virtual_card_merchant',
    definition: `(("data" -> 'virtualCardMerchant' ->> 'networkId'), ("data" -> 'virtualCardMerchant' ->> 'name'))`,
    where: `"type" = 'VENDOR' AND "ParentCollectiveId" IS NULL AND "CreatedByUserId" IS NULL AND "deletedAt" IS NULL AND "data" -> 'virtualCardMerchant' IS NOT NULL`,
    unique: true,
  },
];

module.exports = {
  async up(queryInterface: QueryInterface) {
    await createIndexesConcurrently(queryInterface, INDEXES);
  },

  async down(queryInterface: QueryInterface) {
    await dropIndexesConcurrently(queryInterface, INDEXES);
  },
};
