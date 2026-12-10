import type { Request } from 'express';
import { GraphQLBoolean, GraphQLInt, GraphQLList, GraphQLNonNull } from 'graphql';
import { intersection, isNil, isUndefined, uniq } from 'lodash';
import { IncludeOptions, QueryTypes, WhereOptions } from 'sequelize';

import { CollectiveType } from '../../../constants/collectives';
import type { SupportedCurrency } from '../../../constants/currencies';
import MemberRoles, { MemberRolesForPrivateAccounts } from '../../../constants/roles';
import { memoize } from '../../../lib/cache';
import { assertCanSeeAccount } from '../../../lib/private-accounts';
import models, { type Collective, Op, sequelize } from '../../../models';
import { checkScope, isRemoteUserRoot } from '../../common/scope-check';
import { BadRequest } from '../../errors';
import { getMemberIsActiveSQLCondition } from '../../loaders/members';
import { GraphQLMemberCollection } from '../collection/MemberCollection';
import { AccountTypeToModelMapping, GraphQLAccountType } from '../enum/AccountType';
import { GraphQLMemberRole } from '../enum/MemberRole';
import { GraphQLOrderDirectionType } from '../enum/OrderDirectionType';
import { GraphQLChronologicalOrderInput } from '../input/ChronologicalOrderInput';
import { fetchTierWithReference, GraphQLTierReferenceInput } from '../input/TierReferenceInput';
import MemberInvitationsQuery from '../query/MemberInvitationsQuery';
import EmailAddress from '../scalar/EmailAddress';

/** Transaction kinds that `Member.totalDonations` (loader `Transaction.totalAmountDonatedFromTo`) leaves out */
const TOTAL_DONATIONS_EXCLUDED_KINDS = ['HOST_FEE', 'HOST_FEE_SHARE', 'HOST_FEE_SHARE_DEBT', 'PLATFORM_TIP_DEBT'];

/**
 * Sums, per contributor and currency, what was contributed to `collectiveId` directly or with a gift card the
 * contributor emitted. Same filters as `Member.totalDonations`. Pass `contributorIds` to only aggregate those.
 *
 * Cached for a few minutes: on the largest accounts this aggregate takes seconds, and paging through the members (or
 * repeating the same request) would otherwise compute it again each time.
 */
const getContributedTotalsByCurrency = memoize(
  (
    collectiveId: number,
    contributorIds?: number[],
  ): Promise<Array<{ contributorId: number; currency: SupportedCurrency; total: string }>> => {
    const contributorFilter = (column: string) => (contributorIds ? `AND t."${column}" IN (:contributorIds)` : '');
    const commonFilters = `
    t."CollectiveId" = :collectiveId AND t."deletedAt" IS NULL AND t."type" = 'CREDIT'
    AND t."RefundTransactionId" IS NULL AND t."kind" NOT IN (:excludedKinds)
  `;
    return sequelize.query<{ contributorId: number; currency: SupportedCurrency; total: string }>(
      `
    SELECT s."contributorId", s.currency, SUM(s.amount) AS total
    FROM (
      SELECT t."FromCollectiveId" AS "contributorId", t.currency, t.amount
      FROM "Transactions" t
      WHERE ${commonFilters} ${contributorFilter('FromCollectiveId')}
      UNION ALL
      SELECT t."UsingGiftCardFromCollectiveId" AS "contributorId", t.currency, t.amount
      FROM "Transactions" t
      WHERE ${commonFilters} ${contributorFilter('UsingGiftCardFromCollectiveId')}
      AND t."UsingGiftCardFromCollectiveId" IS NOT NULL
      AND t."UsingGiftCardFromCollectiveId" != t."FromCollectiveId"
    ) s
    GROUP BY s."contributorId", s.currency
    `,
      {
        replacements: { collectiveId, contributorIds, excludedKinds: TOTAL_DONATIONS_EXCLUDED_KINDS },
        type: QueryTypes.SELECT,
      },
    );
  },
  { key: 'membersContributedTotalsByCurrency', maxAge: 10 * 60 },
);

type HasMembersArgs = {
  limit: number;
  offset: number;
  role?: MemberRoles[];
  accountType?: (keyof typeof AccountTypeToModelMapping)[];
  email?: string;
  orderBy: { field: string; direction: 'ASC' | 'DESC' };
  orderByTotalContributed?: 'ASC' | 'DESC';
  isActive?: boolean;
  includeInherited?: boolean;
  tier?: { id?: string; legacyId?: number } | null;
};

/**
 * Orders the members by the total amount they contributed (same amount as `Member.totalDonations`: refunds and fee
 * kinds excluded, each currency converted to the currency of the account the membership is on).
 *
 * The totals are computed with a single aggregate over the account's transactions: a subquery per member is far too
 * slow on accounts with tens of thousands of backers (it times out after 2 minutes on production). The matching
 * members are fetched as plain rows (ids only), sorted here, and only the requested page is loaded. Members inherited
 * from the parent account are few (admins), so their totals are only aggregated for them.
 */
const getMembersOrderedByTotalContributed = async (
  collective: Collective,
  args: HasMembersArgs,
  {
    where,
    memberCollectiveInclude,
    inheritedAttribute,
  }: {
    where: WhereOptions;
    memberCollectiveInclude: IncludeOptions;
    inheritedAttribute: [ReturnType<typeof sequelize.literal>, string];
  },
  req: Request,
) => {
  const tieBreakField = args.orderBy.field;
  const candidates = (await models.Member.findAll({
    where,
    attributes: ['id', 'CollectiveId', 'MemberCollectiveId', tieBreakField],
    include: [{ ...memberCollectiveInclude, attributes: [] }],
    raw: true,
  })) as unknown as Array<{ id: number; CollectiveId: number; MemberCollectiveId: number } & Record<string, unknown>>;

  // Total per `${CollectiveId}-${MemberCollectiveId}`, in the currency of CollectiveId
  const totalByKey = new Map<string, number>();
  const addTotals = async (account: Collective, contributorIds?: number[]) => {
    const rows = await getContributedTotalsByCurrency(account.id, contributorIds);
    for (const row of rows) {
      const fxRate = await req.loaders.CurrencyExchangeRate.fxRate.load({
        fromCurrency: row.currency,
        toCurrency: account.currency as SupportedCurrency,
      });
      if (isNil(fxRate)) {
        continue; // Same as `Member.totalDonations`: amounts that can't be converted are skipped
      }
      const key = `${account.id}-${row.contributorId}`;
      totalByKey.set(key, (totalByKey.get(key) || 0) + Number(row.total) * fxRate);
    }
  };

  await addTotals(collective);
  const inheritedContributorIds = uniq(
    candidates.filter(m => m.CollectiveId !== collective.id).map(m => m.MemberCollectiveId),
  );
  if (inheritedContributorIds.length && collective.ParentCollectiveId) {
    const parent = await req.loaders.Collective.byId.load(collective.ParentCollectiveId);
    await addTotals(parent, inheritedContributorIds);
  }
  const getTotal = (member: { CollectiveId: number; MemberCollectiveId: number }) =>
    totalByKey.get(`${member.CollectiveId}-${member.MemberCollectiveId}`) || 0;

  const totalSign = args.orderByTotalContributed === 'ASC' ? 1 : -1;
  const tieBreakSign = args.orderBy.direction === 'DESC' ? -1 : 1;
  candidates.sort((a, b) => {
    const totalDiff = getTotal(a) - getTotal(b);
    if (totalDiff !== 0) {
      return totalSign * totalDiff;
    }
    const aValue = a[tieBreakField] as Date | number;
    const bValue = b[tieBreakField] as Date | number;
    if (aValue < bValue) {
      return -tieBreakSign;
    } else if (aValue > bValue) {
      return tieBreakSign;
    }
    return a.id - b.id;
  });

  const pageIds = candidates.slice(args.offset, args.offset + args.limit).map(m => m.id);
  const pageMembers = pageIds.length
    ? await models.Member.findAll({
        where: { id: pageIds },
        attributes: { include: [inheritedAttribute] },
        include: [{ model: models.Collective, as: 'memberCollective' }],
      })
    : [];
  const membersById = new Map(pageMembers.map(m => [m.id, m]));

  return {
    nodes: pageIds.map(id => membersById.get(id)).filter(Boolean),
    totalCount: candidates.length,
    limit: args.limit,
    offset: args.offset,
  };
};

export const HasMembersFields = {
  members: {
    description: 'Get all members (admins, members, backers)',
    type: new GraphQLNonNull(GraphQLMemberCollection),
    args: {
      limit: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 100 },
      offset: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 0 },
      role: { type: new GraphQLList(GraphQLMemberRole) },
      accountType: { type: new GraphQLList(GraphQLAccountType) },
      email: {
        type: EmailAddress,
        description: 'Admin only. To filter on the email address of a member, useful to check if a member exists.',
      },
      orderBy: {
        type: new GraphQLNonNull(GraphQLChronologicalOrderInput),
        defaultValue: { field: 'createdAt', direction: 'ASC' },
        description: 'Order of the results',
      },
      orderByTotalContributed: {
        type: GraphQLOrderDirectionType,
        description:
          'Order by the total amount each member contributed to this account. Takes precedence over `orderBy`, which is used to break ties.',
      },
      isActive: {
        type: GraphQLBoolean,
        description:
          'Only return active (true) or inactive (false) members, as defined by `Member.isActive`: members of a monthly or yearly tier need a recent contribution.',
      },
      includeInherited: {
        type: GraphQLBoolean,
        defaultValue: true,
      },
      tier: {
        type: GraphQLTierReferenceInput,
        description: 'Filter members by tier. Pass null to filter for members without any tier.',
      },
    },
    async resolve(collective: Collective, args: HasMembersArgs, req: Request) {
      await assertCanSeeAccount(req, collective);

      // Check Pagination arguments
      if (isNil(args.limit) || args.limit < 0) {
        args.limit = 100;
      }
      if (isNil(args.offset) || args.offset < 0) {
        args.offset = 0;
      }
      if (args.limit > 1000 && !isRemoteUserRoot(req)) {
        throw new BadRequest('Cannot fetch more than 1,000 members at the same time, please adjust the limit');
      }

      // TODO: isn't it a better practice to return null?
      if (collective.isIncognito && (!req.remoteUser?.isAdmin(collective.id) || !checkScope(req, 'incognito'))) {
        return { offset: args.offset, limit: args.limit, totalCount: 0, nodes: [] };
      }

      let where: {
        CollectiveId?: number;
        role?: { [Op.in]: string[] };
        TierId?: number | { [Op.is]: null };
        [Op.or]?: [typeof where, { CollectiveId?: number; role?: { [Op.in]: string[] }; TierId?: number }];
        [Op.and]?: ReturnType<typeof sequelize.literal>[];
      } = { CollectiveId: collective.id };
      const collectiveInclude = [];

      if (args.role && args.role.length > 0) {
        where.role = { [Op.in]: args.role };
      }

      const collectiveConditions: {
        deletedAt?: null;
        isPrivate?: boolean;
        type?: { [Op.in]: string[] };
        [Op.or]?: Array<Record<string, unknown>>;
      } = { deletedAt: null, isPrivate: false };

      // Handle private accounts
      if (req.remoteUser) {
        if (isRemoteUserRoot(req)) {
          delete collectiveConditions.isPrivate;
        } else {
          const directAccess = Array.from(req.remoteUser.getCollectiveIdsForRoles(MemberRolesForPrivateAccounts));
          if (directAccess.length > 0) {
            delete collectiveConditions.isPrivate;
            collectiveConditions[Op.or] = [
              { isPrivate: false },
              { id: directAccess },
              { ParentCollectiveId: directAccess },
              { HostCollectiveId: directAccess },
            ];

            // Teammates with a private profile: the admins and accountants of an account are visible to the admins and
            // accountants of this account, of its fiscal host, of its parent and of the accounts it hosts (same rule as
            // `canSeePrivateAccount`).
            const parent =
              collective.ParentCollectiveId && (await req.loaders.Collective.byId.load(collective.ParentCollectiveId));
            const teamAccountIds = [collective, parent]
              .filter(Boolean)
              .filter(account =>
                [account.id, account.HostCollectiveId, account.ParentCollectiveId].some(id =>
                  directAccess.includes(id),
                ),
              )
              .map(account => account.id);

            // The admins and accountants of a hosted account see the team of its fiscal host too
            if (collective.hasMoneyManagement && !teamAccountIds.includes(collective.id)) {
              const nbHostedAccounts = await models.Collective.count({
                where: { id: directAccess, HostCollectiveId: collective.id, approvedAt: { [Op.ne]: null } },
              });
              if (nbHostedAccounts > 0) {
                teamAccountIds.push(collective.id);
              }
            }

            if (teamAccountIds.length > 0) {
              collectiveConditions[Op.or].push({
                type: CollectiveType.USER,
                isIncognito: false,
                '$Member.CollectiveId$': teamAccountIds,
                '$Member.role$': Array.from(MemberRolesForPrivateAccounts),
              });
            }
          }
        }
      }

      if (args.accountType && args.accountType.length > 0) {
        collectiveConditions.type = {
          [Op.in]: [...new Set<string>(args.accountType.map((value): string => AccountTypeToModelMapping[value]))],
        };
      }

      // Filter by tier using TierReferenceInput
      if (!isUndefined(args.tier)) {
        if (args.tier) {
          const tier = (await fetchTierWithReference(args.tier, { loaders: req.loaders, throwIfMissing: true }))!;
          if (tier.CollectiveId !== collective.id) {
            throw new BadRequest('Tier does not belong to this collective');
          }
          where.TierId = tier.id;
        } else {
          where.TierId = { [Op.is]: null };
        }
      }

      // Inherit Accountants and Admin from parent collective for Events and Projects
      if (args.includeInherited && [CollectiveType.EVENT, CollectiveType.PROJECT].includes(collective.type)) {
        const inheritedRoles = [MemberRoles.ACCOUNTANT, MemberRoles.ADMIN, MemberRoles.MEMBER];
        where = {
          [Op.or]: [
            where,
            {
              CollectiveId: collective.ParentCollectiveId,
              role: { [Op.in]: args.role ? intersection(args.role, inheritedRoles) : inheritedRoles },
            },
          ],
        };
      }

      if (args.email) {
        if (!req.remoteUser?.isAdminOfCollective(collective)) {
          throw new BadRequest('Only admins can lookup for members using the "email" argument');
        } else {
          collectiveInclude.push({ association: 'user', required: true, where: { email: args.email.toLowerCase() } });
        }
      }

      if (!isNil(args.isActive)) {
        const isActiveCondition = getMemberIsActiveSQLCondition('Member');
        where = {
          ...where,
          [Op.and]: [sequelize.literal(args.isActive ? isActiveCondition : `NOT ${isActiveCondition}`)],
        };
      }

      const memberCollectiveInclude = {
        model: models.Collective,
        as: 'memberCollective',
        where: collectiveConditions,
        include: collectiveInclude,
        required: true,
      };
      const inheritedAttribute: [ReturnType<typeof sequelize.literal>, string] = [
        sequelize.literal(`"Member"."CollectiveId" = ${collective.ParentCollectiveId || 0}`),
        'inherited',
      ];

      if (args.orderByTotalContributed) {
        return getMembersOrderedByTotalContributed(
          collective,
          args,
          {
            where,
            memberCollectiveInclude,
            inheritedAttribute,
          },
          req,
        );
      }

      const result = await models.Member.findAndCountAll({
        where,
        limit: args.limit,
        offset: args.offset,
        order: [
          [args.orderBy.field, args.orderBy.direction],
          ['id', args.orderBy.direction], // Stable order for pagination, same tie-break as `orderByTotalContributed`
        ],
        attributes: { include: [inheritedAttribute] },
        include: [memberCollectiveInclude],
      });

      return { nodes: result.rows, totalCount: result.count, limit: args.limit, offset: args.offset };
    },
  },
  memberInvitations: MemberInvitationsQuery,
};
