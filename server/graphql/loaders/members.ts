import DataLoader from 'dataloader';
import _, { groupBy, keyBy, partition, remove, uniq } from 'lodash';
import { QueryTypes } from 'sequelize';

import MemberRoles from '../../constants/roles';
import models, { Collective, Member, Op, sequelize, Tier } from '../../models';

export const generateAdminUsersEmailsForCollectiveLoader = () => {
  return new DataLoader(
    async (collectives: readonly Collective[]) => {
      const [userCollectives, otherCollectives] = partition(collectives, collective => collective.type === 'USER');
      const queries = [];

      if (userCollectives.length > 0) {
        queries.push(`
          SELECT users."CollectiveId" AS "CollectiveId", users.email
          FROM "Users" users
          WHERE users."CollectiveId" IN (:userCollectiveIds)
          AND users."deletedAt" IS NULL
        `);
      }

      if (otherCollectives.length > 0) {
        queries.push(`
          SELECT member."CollectiveId" AS "CollectiveId", users.email
          FROM "Users" users
          INNER JOIN "Members" member ON member."MemberCollectiveId" = users."CollectiveId"
          WHERE member."CollectiveId" IN (:otherCollectivesIds)
          AND member.role = 'ADMIN'
          AND member."deletedAt" IS NULL
          AND users."deletedAt" IS NULL
        `);
      }

      const result = await sequelize.query<{ CollectiveId: number; email: string }>(queries.join('UNION ALL'), {
        type: QueryTypes.SELECT,
        replacements: {
          userCollectiveIds: [...new Set(userCollectives.map(collective => collective.id))],
          otherCollectivesIds: [...new Set(otherCollectives.map(collective => collective.id))],
        },
      });

      const resultByCollective = groupBy(result, 'CollectiveId');
      return collectives.map(collective => {
        if (resultByCollective[collective.id]) {
          return uniq(resultByCollective[collective.id].map(entry => entry.email));
        } else {
          return [];
        }
      });
    },
    {
      cacheKeyFn: (collective: Collective) => collective.id,
    },
  );
};

export const generateAdminMemberCollectiveIdsOfCollectiveLoader = () => {
  return new DataLoader(async (collectiveIds: readonly number[]): Promise<number[][]> => {
    const members = await models.Member.findAll({
      attributes: ['CollectiveId', 'MemberCollectiveId'],
      where: {
        role: MemberRoles.ADMIN,
        CollectiveId: collectiveIds as number[],
      },
    });
    const grouped = groupBy(members, 'CollectiveId');
    return collectiveIds.map(id => uniq((grouped[id] || []).map(m => m.MemberCollectiveId)));
  });
};

export const generateCountAdminMembersOfCollective = () => {
  return new DataLoader(async (collectiveIds: readonly number[]): Promise<number[]> => {
    const adminsByCollective = await models.Member.findAll({
      group: ['CollectiveId'],
      attributes: ['CollectiveId', [sequelize.fn('COUNT', sequelize.col('MemberCollectiveId')), 'adminCount']],
      where: {
        role: MemberRoles.ADMIN,
        CollectiveId: collectiveIds,
      },
    });
    const result = _.keyBy(adminsByCollective, 'CollectiveId');
    return collectiveIds.map(
      collectiveId => (result[collectiveId]?.dataValues as { adminCount?: number })?.adminCount || 0,
    );
  });
};

/**
 * Join condition on a non-refunded contribution charged recently enough for the tier interval: in the last year for
 * yearly tiers, 45 days for monthly ones. Expects the aliases `tr` (Transactions), `o` (Orders) and `t` (Tiers, with a
 * monthly or yearly interval). Written so that `transactions__order_contribution_date` serves it: the latest
 * contribution of the order is one index seek, instead of reading the order's whole transaction history.
 */
const RECENT_CONTRIBUTION_TRANSACTION_CONDITION = `
  tr."OrderId" = o.id
  AND tr."deletedAt" IS NULL
  AND tr.type = 'CREDIT'
  AND tr.kind = 'CONTRIBUTION'
  AND tr."RefundTransactionId" IS NULL
  AND COALESCE(tr."clearedAt", tr."createdAt") >= NOW() - CASE t.interval WHEN 'year' THEN INTERVAL '1 year' ELSE INTERVAL '45 days' END
`;

/**
 * SQL condition matching active members, with the same rule as `generateMemberIsActiveLoader` (keep both in sync):
 * members without a tier, or with a tier that has no monthly/yearly interval, are always active; the others need a
 * non-refunded contribution for an order on that tier in the last year (yearly) or 45 days (monthly).
 *
 * @param memberAlias the SQL alias of the "Members" table in the query (must be a trusted constant)
 */
export const getMemberIsActiveSQLCondition = (memberAlias: string): string => `(
  NOT EXISTS (
    SELECT 1 FROM "Tiers" t
    WHERE t.id = "${memberAlias}"."TierId"
    AND t."deletedAt" IS NULL
    AND t.interval IN ('month', 'year')
  )
  OR EXISTS (
    SELECT 1
    FROM "Collectives" mc
    INNER JOIN "Orders" o
      ON mc.id = o."FromCollectiveId"
      AND o."CollectiveId" = "${memberAlias}"."CollectiveId"
      AND o."TierId" = "${memberAlias}"."TierId"
      AND o."deletedAt" IS NULL
    INNER JOIN "Tiers" t ON o."TierId" = t.id AND t."deletedAt" IS NULL
    INNER JOIN "Transactions" tr ON ${RECENT_CONTRIBUTION_TRANSACTION_CONDITION}
    WHERE mc.id = "${memberAlias}"."MemberCollectiveId"
    AND mc."deletedAt" IS NULL
  )
)`;

export const generateMemberIsActiveLoader = (req: Express.Request) => {
  return new DataLoader(async (memberIds: readonly number[]): Promise<boolean[]> => {
    const membersToProcess = (await req.loaders.Member.byId.loadMany(memberIds)) as Member[];
    const activeMemberIds = new Set<number>();

    // Members without tiers are always active
    const membersWithoutTiers = remove(membersToProcess, m => !m.TierId);
    membersWithoutTiers.forEach(m => activeMemberIds.add(m.id));

    // Otherwise, we need to look at the tier properties
    const allTierIds = membersToProcess.map(m => m.TierId);
    if (allTierIds.length > 0) {
      const tiers = (await req.loaders.Tier.byId.loadMany(membersToProcess.map(m => m.TierId))) as Tier[];
      const groupedTiers = keyBy(tiers, 'id');

      // Exclude people that are members of tiers without interval or with interval 'flexible'
      const membersWithoutIntervalRestriction = remove(
        membersToProcess,
        m => !groupedTiers[m.TierId]?.interval || groupedTiers[m.TierId].interval === 'flexible',
      );
      membersWithoutIntervalRestriction.forEach(m => activeMemberIds.add(m.id));

      // The members left all have a tier with a monthly or yearly interval, we need to check their last transaction
      if (membersToProcess.length) {
        // The query below uses a 45 days grace period because, when contributing for the 1st time after the 15th of the month,
        // the next charge date is set to the following month (to avoid charging twice in a short period of time). This also
        // adds a grace period in case the first payment fails.
        // See `getNextChargeAndPeriodStartDates`
        const results = await sequelize.query<{ id: number }>(
          `
          SELECT DISTINCT m.id
          FROM "Members" m
          INNER JOIN "Collectives" mc
            ON m."MemberCollectiveId" = mc."id"
            AND mc."deletedAt" IS NULL
          INNER JOIN "Orders" o
            ON mc."id" = o."FromCollectiveId"
            AND o."CollectiveId" = m."CollectiveId"
            AND o."TierId" = m."TierId"
            AND o."deletedAt" IS NULL
          INNER JOIN "Tiers" t ON o."TierId" = t."id" AND t."deletedAt" IS NULL
          INNER JOIN "Transactions" tr ON ${RECENT_CONTRIBUTION_TRANSACTION_CONDITION}
          WHERE m.id IN (:membersIds)
          AND m."deletedAt" IS NULL
        `,
          {
            replacements: { membersIds: uniq(membersToProcess.map(m => m.id)) },
            type: QueryTypes.SELECT,
          },
        );

        results.forEach(({ id }) => activeMemberIds.add(id));
      }
    }

    return memberIds.map(id => activeMemberIds.has(id));
  });
};

/**
 * Whether the remote user administers an account approved by the given host, other than the host itself. Same
 * condition as `fromCollective.hasActiveHost()` in `getPayoutMethodFromExpenseData`, used for expenses across hosts.
 * Runs a single query per request, however many hosts are loaded.
 */
export const generateRemoteUserIsAdminOfAccountApprovedByHostLoader = req => {
  let approvedHostIds: Promise<Set<number>> | null = null;
  const getApprovedHostIds = (): Promise<Set<number>> => {
    if (!approvedHostIds) {
      approvedHostIds = models.Member.findAll({
        attributes: [],
        raw: true,
        where: { role: MemberRoles.ADMIN, MemberCollectiveId: req.remoteUser.CollectiveId },
        include: {
          association: 'collective',
          required: true,
          attributes: ['HostCollectiveId'],
          where: {
            HostCollectiveId: { [Op.ne]: null },
            approvedAt: { [Op.ne]: null },
            id: { [Op.ne]: sequelize.col('collective.HostCollectiveId') },
          },
        },
      }).then(members => new Set(members.map(member => member['collective.HostCollectiveId'])));
    }

    return approvedHostIds;
  };

  return new DataLoader(async (hostIds: readonly number[]): Promise<boolean[]> => {
    if (!req.remoteUser) {
      return hostIds.map(() => false);
    }

    const hostIdsSet = await getApprovedHostIds();
    return hostIds.map(id => hostIdsSet.has(id));
  });
};

export const generateRemoteUserIsAdminOfHostedAccountLoader = req => {
  return new DataLoader(async (hostIds: readonly number[]): Promise<boolean[]> => {
    if (!req.remoteUser) {
      return hostIds.map(() => false);
    }

    const results = await models.Member.findAll({
      attributes: ['collective.HostCollectiveId', [sequelize.fn('COUNT', 'Member.id'), 'MembersCount']],
      group: ['collective.HostCollectiveId'],
      raw: true,
      where: {
        role: MemberRoles.ADMIN,
        MemberCollectiveId: req.remoteUser.CollectiveId,
      },
      include: {
        association: 'collective',
        required: true,
        attributes: [],
        where: {
          HostCollectiveId: hostIds,
          isActive: true,
        },
      },
    });

    const groupedResults = groupBy(
      results as unknown as { HostCollectiveId: number; MembersCount: number }[],
      'HostCollectiveId',
    );
    return hostIds.map(id => Boolean(groupedResults[id] && groupedResults[id][0].MembersCount > 0));
  });
};

/**
 * A dataloader to check if a remote user is an indirect financial contributor of a collective,
 * aka he is an admin of an account that contributes to the collective.
 */
export const generateRemoteUserIsIndirectFinancialContributor = (req: Express.Request) => {
  return new DataLoader(async (collectiveIds: readonly number[]): Promise<boolean[]> => {
    if (!req.remoteUser) {
      return collectiveIds.map(() => false);
    }

    const adminOfCollectiveIds = req.remoteUser.getAdministratedCollectiveIds();
    if (adminOfCollectiveIds.length === 0) {
      return collectiveIds.map(() => false);
    }

    const results = await models.Member.findAll({
      attributes: ['CollectiveId', [sequelize.fn('COUNT', 'Member.id'), 'MembersCount']],
      group: ['CollectiveId'],
      raw: true,
      where: {
        role: [MemberRoles.BACKER, MemberRoles.ATTENDEE],
        MemberCollectiveId: adminOfCollectiveIds,
        CollectiveId: collectiveIds,
      },
    });

    const groupedResults = keyBy(results, 'CollectiveId');
    return collectiveIds.map(id => groupedResults[id]?.['MembersCount'] > 0);
  });
};
