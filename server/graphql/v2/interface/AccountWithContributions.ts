import config from 'config';
import express from 'express';
import {
  GraphQLBoolean,
  GraphQLFloat,
  GraphQLInt,
  GraphQLInterfaceType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLString,
} from 'graphql';
import { GraphQLDateTime } from 'graphql-scalars';
import { isNil } from 'lodash';
import { OrderItem, QueryTypes, WhereOptions } from 'sequelize';

import type { CollectiveType } from '../../../constants/collectives';
import type MemberRoles from '../../../constants/roles';
import { filterContributors } from '../../../lib/contributors';
import { canSeePrivateAccount } from '../../../lib/private-accounts';
import models, { Collective, sequelize } from '../../../models';
import Tier, { AllTierTypes, TierType } from '../../../models/Tier';
import { checkReceiveFinancialContributions } from '../../common/features';
import { BadRequest } from '../../errors';
import { GraphQLAccountCollection } from '../collection/AccountCollection';
import { GraphQLContributorCollection } from '../collection/ContributorCollection';
import { GraphQLTierCollection } from '../collection/TierCollection';
import { GraphQLAccountType, GraphQLMemberRole, GraphQLTierType } from '../enum';
import { fetchTierWithReference, GraphQLTierReferenceInput } from '../input/TierReferenceInput';

import { CollectionArgs, collectionLimitArg } from './Collection';

export const AccountWithContributionsFields = {
  totalFinancialContributors: {
    description: 'Number of unique financial contributors.',
    type: new GraphQLNonNull(GraphQLInt),
    args: {
      accountType: {
        type: GraphQLAccountType,
        description: 'Type of account (COLLECTIVE/EVENT/ORGANIZATION/INDIVIDUAL)',
      },
    },
    async resolve(
      account: Collective,
      args: { accountType?: CollectiveType | 'INDIVIDUAL' },
      req: express.Request,
    ): Promise<number> {
      if (!account.hasBudget() || !(await canSeePrivateAccount(req, account))) {
        return 0;
      }

      const stats = await req.loaders.Collective.stats.backers.load(account.id);
      if (!args.accountType) {
        return stats.all || 0;
      } else if (args.accountType === 'INDIVIDUAL') {
        return stats.USER || 0;
      } else {
        return stats[args.accountType] || 0;
      }
    },
  },
  tiers: {
    type: new GraphQLNonNull(GraphQLTierCollection),
    args: {
      ...CollectionArgs,
      limit: collectionLimitArg(100),
      onlyValid: {
        type: GraphQLBoolean,
        description:
          'When true (default), exclude tiers with types that are no longer supported (e.g. types in host.disabledTierTypes). Use false for edit pages to show all tiers.',
        defaultValue: true,
      },
    },
    async resolve(
      account: Collective,
      args: Record<string, unknown>,
      req: express.Request,
    ): Promise<Record<string, unknown>> {
      if (!account.hasBudget() || !(await canSeePrivateAccount(req, account))) {
        return { nodes: [], totalCount: 0 };
      }

      const where: WhereOptions<Tier> = { CollectiveId: account.id };
      if (args.onlyValid !== false) {
        const host = await req.loaders.Collective.host.load(account);
        const allowedTierTypes = Tier.getAllowedTierTypes(account, host);
        if (allowedTierTypes.length !== AllTierTypes.length) {
          where.type = allowedTierTypes;
        }
      }

      const result = await models.Tier.findAndCountAll({
        where,
        order: [['amount', 'ASC']] as OrderItem[],
        limit: <number>args.limit,
        offset: <number>args.offset,
      });

      return { nodes: result.rows, totalCount: result.count, limit: args.limit, offset: args.offset };
    },
  },
  supportedTierTypes: {
    type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLTierType))),
    description:
      'Tier types that can be created for this account. Uses host disabledTierTypes and account overrides via Tier.isForbiddenTierType.',
    async resolve(account: Collective, _: unknown, req: express.Request): Promise<readonly TierType[]> {
      const host = await req.loaders.Collective.host.load(account);
      return Tier.getAllowedTierTypes(account, host).toSorted();
    },
  },
  contributors: {
    type: new GraphQLNonNull(GraphQLContributorCollection),
    description: 'All the persons and entities that contribute to this account',
    args: {
      ...CollectionArgs,
      roles: { type: new GraphQLList(GraphQLMemberRole) },
      tier: {
        type: GraphQLTierReferenceInput,
        description: 'Filter contributors by tier. Pass null to filter for contributors without any tier.',
      },
    },
    async resolve(
      collective: Collective,
      args: {
        limit: number;
        offset: number;
        roles?: MemberRoles[];
        tier?: { id?: string; legacyId?: number } | null;
      },
      req: express.Request,
    ): Promise<Record<string, unknown>> {
      if (collective.isIncognito || collective.type === 'USER' || !(await canSeePrivateAccount(req, collective))) {
        return { nodes: [], totalCount: 0, limit: args.limit, offset: args.offset };
      }

      const contributorsCache = await req.loaders.Contributors.forCollectiveId.load(collective.id);
      let contributors = contributorsCache.all || [];
      if (args.tier) {
        const tier = (await fetchTierWithReference(args.tier, { loaders: req.loaders, throwIfMissing: true }))!;
        if (tier.CollectiveId !== collective.id) {
          throw new BadRequest('Tier does not belong to this collective');
        }
        contributors = contributorsCache.tiers?.[tier.id.toString()] || [];
      } else if (args.tier === null) {
        contributors = contributors.filter(contributor => !contributor.tiersIds.some(Boolean));
      }

      const filteredContributors = await filterContributors(req, contributors, { roles: args.roles });
      const offset = args.offset || 0;
      const limit = args.limit || 50;
      return {
        offset,
        limit,
        totalCount: filteredContributors.length,
        nodes: filteredContributors.slice(offset, limit + offset),
      };
    },
  },
  activeContributors: {
    type: new GraphQLNonNull(GraphQLAccountCollection),
    description:
      '[!] Warning: this query is currently in beta and the API might change. Does not include private accounts.',
    args: {
      ...CollectionArgs,
      dateFrom: { type: GraphQLDateTime },
      dateTo: { type: GraphQLDateTime },
      includeActiveRecurringContributions: { type: GraphQLBoolean },
    },
    async resolve(
      account: Collective,
      args: {
        limit: number;
        offset: number;
        dateFrom?: Date;
        dateTo?: Date;
        includeActiveRecurringContributions?: boolean;
      },
      req: express.Request,
    ) {
      if (!(await canSeePrivateAccount(req, account))) {
        return { nodes: [], totalCount: 0, limit: args.limit, offset: args.offset };
      }

      const collectiveIdsResult = await sequelize.query<{ id: number; slug: string; total_donated: number }>(
        `WITH "CollectiveDonations" AS (
            SELECT 
              "Orders"."FromCollectiveId",
              SUM("Transactions"."amountInHostCurrency") AS total_donated
            FROM "Orders"
            INNER JOIN "Transactions" ON "Transactions"."OrderId" = "Orders".id
            WHERE "Orders"."CollectiveId" = :accountId
             ${
               args.includeActiveRecurringContributions
                 ? `
              AND (
                ("Orders".status = 'ACTIVE' AND "Orders".interval IN ('month', 'year'))
                OR ("Orders".status = 'PAID' AND "Orders"."createdAt" >= :dateFrom)
              )`
                 : ''
             }
         
              AND "Transactions".type = 'CREDIT'
              AND "Transactions"."CollectiveId" = :accountId
              AND "Transactions"."FromCollectiveId" = "Orders"."FromCollectiveId"
              AND "Transactions"."isRefund" = FALSE
              AND "Transactions"."RefundTransactionId" IS NULL
              AND "Transactions"."deletedAt" IS NULL
              AND "Orders"."deletedAt" IS NULL
              ${!args.includeActiveRecurringContributions && args.dateTo ? `AND "Transactions"."createdAt" <= :dateTo` : ''}
              ${!args.includeActiveRecurringContributions && args.dateFrom ? `AND "Transactions"."createdAt" >= :dateFrom` : ''}
            GROUP BY "Orders"."FromCollectiveId"
          )
          SELECT DISTINCT "Collectives".id, "Collectives".slug, "CollectiveDonations".total_donated
          FROM "Collectives"
          INNER JOIN "Members" m ON m."MemberCollectiveId" = "Collectives".id
          INNER JOIN "CollectiveDonations" ON "Collectives".id = "CollectiveDonations"."FromCollectiveId"
          WHERE m."CollectiveId" = :accountId 
          AND m."MemberCollectiveId" != :accountId
          AND m."deletedAt" IS NULL
          AND m."role" = 'BACKER'
          AND "Collectives"."deletedAt" IS NULL 
          AND "Collectives"."isPrivate" = FALSE
          AND "CollectiveDonations".total_donated > 0
          ORDER BY "CollectiveDonations".total_donated DESC;
          `,
        {
          replacements: {
            accountId: account.id,
            dateFrom: args.dateFrom,
            dateTo: args.dateTo,
          },
          type: QueryTypes.SELECT,
        },
      );

      const collectiveIds = collectiveIdsResult.map(result => result.id);

      const collectives = await models.Collective.findAll({
        where: {
          id: collectiveIds,
        },
        order: collectiveIds.length
          ? [
              // To maintain the order of total donations
              sequelize.literal(`
          CASE id
            ${collectiveIds.map((id, index) => `WHEN ${id} THEN ${index}`).join(' ')}
            ELSE ${collectiveIds.length}
          END
        `),
            ]
          : undefined,
        offset: args.offset,
        limit: args.limit,
      });

      return {
        totalCount: collectives.length,
        nodes: collectives,
        limit: args.limit,
        offset: args.offset,
      };
    },
  },
  platformFeePercent: {
    type: new GraphQLNonNull(GraphQLFloat),
    description: 'How much platform fees are charged for this account',
    resolve(account: Collective): number {
      return isNil(account.platformFeePercent) ? config.fees.default.platformPercent : account.platformFeePercent;
    },
  },
  platformContributionAvailable: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description:
      'Returns true if a custom contribution to Open Collective can be submitted for contributions made to this account',
    async resolve(account: Collective, _: unknown, req: express.Request): Promise<boolean> {
      return account.hasPlatformTips({ loaders: req.loaders });
    },
  },
  contributionPolicy: {
    type: GraphQLString,
  },
  canStartResumeContributionsProcess: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description: 'Returns true if the remote user can start the process to resume contributions for account',
    async resolve(account: Collective, _: unknown, req: express.Request): Promise<boolean> {
      return Boolean(
        !account.ParentCollectiveId && // Can only be triggered on the parent
        req.remoteUser?.isAdminOfCollective(account) &&
        !account.data?.resumeContributionsStartedAt &&
        ['AVAILABLE', 'ACTIVE'].includes(await checkReceiveFinancialContributions(account, req)),
      );
    },
  },
  hasResumeContributionsProcessStarted: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description: 'Returns true if the account has started the process to resume contributions',
    async resolve(account: Collective): Promise<boolean> {
      const rootAccount = account.ParentCollectiveId ? await account.getParentCollective() : account;
      return Boolean(rootAccount?.data?.resumeContributionsStartedAt);
    },
  },
};

export const GraphQLAccountWithContributions = new GraphQLInterfaceType({
  name: 'AccountWithContributions',
  description: 'An account that can receive financial contributions',
  fields: () => AccountWithContributionsFields,
});
