'use strict';

import { QueryInterface } from 'sequelize';

import { crypto } from '../server/lib/encryption';

/**
 * Finishes the rename of `expireDate` to `expiryDate` in the encrypted `"VirtualCards"."privateData"`.
 *
 * The 2022 migration (archives/20220321220618-rename-virtual-card-epire-date-to-expiry-date.js) was recorded as applied
 * without renaming anything: it did not await its work and swallowed its errors. Cards created before the rename
 * shipped (2022-05-02) still store `expireDate`, which the code does not read anymore.
 *
 * Idempotent: rows that already have `expiryDate` are never modified. Rows that have both keys are left alone and only
 * their id is logged. Decrypted values are never logged.
 */
module.exports = {
  async up(queryInterface: QueryInterface) {
    // Soft-deleted rows are included on purpose, to keep the data consistent
    await queryInterface.sequelize.transaction(async transaction => {
      const [rows] = (await queryInterface.sequelize.query(
        `SELECT "id", "privateData" FROM "VirtualCards" WHERE "privateData" IS NOT NULL ORDER BY "id"`,
        { transaction },
      )) as [{ id: string; privateData: string }[], unknown];

      let renamed = 0;
      const conflictingIds: string[] = [];
      for (const row of rows) {
        // Errors (undecryptable or invalid data) are not caught on purpose: the migration must fail and roll back
        const privateData = JSON.parse(crypto.decrypt(row.privateData));
        const hasLegacyKey = Object.prototype.hasOwnProperty.call(privateData, 'expireDate');
        const hasNewKey = Object.prototype.hasOwnProperty.call(privateData, 'expiryDate');

        if (hasLegacyKey && hasNewKey) {
          conflictingIds.push(row.id);
        } else if (hasLegacyKey) {
          const { expireDate, ...rest } = privateData;
          const encryptedPrivateData = crypto.encrypt(JSON.stringify({ ...rest, expiryDate: expireDate }));
          await queryInterface.sequelize.query(
            `UPDATE "VirtualCards" SET "privateData" = :encryptedPrivateData WHERE "id" = :id`,
            {
              transaction,
              replacements: { encryptedPrivateData, id: row.id },
            },
          );
          renamed++;
        }
      }

      console.info(`Renamed 'expireDate' to 'expiryDate' in ${renamed} of ${rows.length} VirtualCards`);
      if (conflictingIds.length) {
        console.warn(
          `${conflictingIds.length} VirtualCards have both 'expireDate' and 'expiryDate' and were left untouched: ids ${conflictingIds.join(', ')}`,
        );
      }
    });
  },

  async down() {
    // Intentionally a no-op: restoring the legacy `expireDate` key would break the current code, which only reads `expiryDate`
  },
};
