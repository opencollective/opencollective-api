import DataLoader from 'dataloader';
import { QueryTypes } from 'sequelize';

import models, { sequelize } from '../../models';
import User from '../../models/User';

import { sortResultsSimple } from './helpers';

export const generateUserByCollectiveIdLoader = (): DataLoader<number, User> => {
  return new DataLoader(async (collectiveIds: readonly number[]) => {
    const users = await models.User.findAll({ where: { CollectiveId: collectiveIds } });
    return sortResultsSimple(collectiveIds, users, user => user.CollectiveId);
  });
};

export const generateUserHasTwoFactorAuthEnabled = (): DataLoader<number, boolean> =>
  new DataLoader(async (userIds: readonly number[]) => {
    const results: { UserId: number; hasTwoFactorAuthEnabled: boolean }[] = await sequelize.query(
      `
    SELECT u.id "UserId", (count(utfm.id) > 0) "hasTwoFactorAuthEnabled"
    FROM "Users" u
    LEFT JOIN "UserTwoFactorMethods" utfm ON u.id = utfm."UserId" AND utfm."deletedAt" IS NULL
    WHERE u.id IN (:userIds)
    GROUP BY u.id
  `,
      {
        type: QueryTypes.SELECT,
        replacements: {
          userIds,
        },
      },
    );

    return sortResultsSimple(userIds, results, result => result.UserId).map(result => result.hasTwoFactorAuthEnabled);
  });
