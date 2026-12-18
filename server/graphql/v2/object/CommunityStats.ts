import { GraphQLEnumType, GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';
import { compact, flatten, uniq, values } from 'lodash';
import moment from 'moment';
import type { Sequelize } from 'sequelize';
import { QueryTypes } from 'sequelize';

import ActivityTypes from '../../../constants/activities';
import { getPendingContributorInfoRequest } from '../../../lib/contributor-info-notify';
import { Activity, Op, sequelize } from '../../../models';
import {
  AdminCommunityHostTransactionSummaryRow,
  AdminCommunityHostYearlyTransactionSummaryRow,
} from '../../../types/kysely-views';
import { CostTier } from '../../cost/extensions';
import { GraphQLActivityCollection } from '../collection/ActivityCollection';
import { GraphQLCommunityRelationType } from '../enum/CommunityRelationType';
import { CollectionArgs } from '../interface/Collection';

import { GraphQLAmount } from './Amount';
import { GraphQLPendingContributorInfoRequest } from './PendingContributorInfoRequest';
import { GraphQLTimeSeriesAmount } from './TimeSeriesAmount';

const GraphQLCommunityTransactionType = new GraphQLEnumType({
  name: 'CommunityTransactionType',
  values: {
    CREDIT: { value: 'CREDIT' },
    DEBIT: { value: 'DEBIT' },
    REFUND_DEBIT: { value: 'REFUND_DEBIT' },
  },
});

const GraphQLCommunityTransactionSummary = new GraphQLObjectType({
  name: 'CommunityTransactionSummary',
  fields: () => ({
    kind: {
      type: GraphQLString,
    },
    debitTotal: {
      type: new GraphQLNonNull(GraphQLAmount),
    },
    debitCount: {
      type: new GraphQLNonNull(GraphQLInt),
    },
    creditTotal: {
      type: new GraphQLNonNull(GraphQLAmount),
    },
    creditCount: {
      type: new GraphQLNonNull(GraphQLInt),
    },
    refundDebitTotal: {
      type: GraphQLAmount,
    },
    refundDebitCount: {
      type: GraphQLInt,
    },
  }),
});

export const GraphQLCommunityStats = new GraphQLObjectType({
  name: 'CommunityStats',
  fields: () => {
    return {
      id: {
        type: new GraphQLNonNull(GraphQLString),
        resolve(account) {
          return `${account.id}-${account.dataValues.contextualHostCollectiveId}`;
        },
      },
      relations: {
        type: new GraphQLNonNull(new GraphQLList(GraphQLCommunityRelationType)),
        async resolve(account) {
          if (account.dataValues.associatedCollectives || account.dataValues.associatedOrganizations) {
            return uniq(
              flatten(
                values(account.dataValues.associatedCollectives).concat(
                  values(account.dataValues.associatedOrganizations),
                ),
              ),
            );
          } else {
            return [];
          }
        },
      },
      transactionSummary: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLCommunityTransactionSummary))),
        // One per currency and kind
        extensions: { cost: { weight: CostTier.Query, listSize: 20 } },
        async resolve(account, _, req) {
          const FromCollectiveId = account.id;
          const HostCollectiveId = account.dataValues.contextualHostCollectiveId;
          const rows = await (sequelize as Sequelize).query<AdminCommunityHostTransactionSummaryRow>(
            `
            SELECT * FROM "AdminCommunityHostTransactionSummary"
            WHERE "FromCollectiveId" = :FromCollectiveId
              AND "HostCollectiveId" = :HostCollectiveId;
            `,
            { raw: true, type: QueryTypes.SELECT, replacements: { FromCollectiveId, HostCollectiveId } },
          );

          if (!rows.length) {
            const host = await req.loaders.Collective.byId.load(HostCollectiveId);
            return [
              {
                kind: 'ALL',
                debitTotal: { value: 0, currency: host.currency },
                debitCount: 0,
                creditTotal: { value: 0, currency: host.currency },
                creditCount: 0,
                refundDebitTotal: { value: 0, currency: host.currency },
                refundDebitCount: 0,
              },
            ];
          }

          return rows.map(row => ({
            kind: row.kind ?? 'ALL',
            debitTotal: { value: row.debitTotal, currency: row.hostCurrency },
            debitCount: row.debitCount,
            creditTotal: { value: row.creditTotal, currency: row.hostCurrency },
            creditCount: row.creditCount,
            refundDebitTotal: { value: row.refundDebitTotal ?? 0, currency: row.hostCurrency },
            refundDebitCount: row.refundDebitCount ?? 0,
          }));
        },
      },
      transactionSummaryTimeSeries: {
        // Reads a pre-aggregated view, one node per year
        extensions: { cost: { weight: CostTier.Query, listSize: 15 } },
        type: new GraphQLNonNull(GraphQLTimeSeriesAmount),
        args: {
          type: {
            type: new GraphQLNonNull(GraphQLCommunityTransactionType),
            description: 'The type of transactions to return: CREDIT, DEBIT, or REFUND_DEBIT',
          },
        },
        async resolve(account, args, req) {
          const FromCollectiveId = account.id;
          const HostCollectiveId = account.dataValues.contextualHostCollectiveId;
          const results = await (sequelize as Sequelize).query<AdminCommunityHostYearlyTransactionSummaryRow>(
            `
            SELECT * FROM "AdminCommunityHostYearlyTransactionSummary"
            WHERE "FromCollectiveId" = :FromCollectiveId
              AND "HostCollectiveId" = :HostCollectiveId
              AND "kind" IS NULL
            ORDER BY "year" ASC;
            `,
            { raw: true, type: QueryTypes.SELECT, replacements: { FromCollectiveId, HostCollectiveId } },
          );

          const currency =
            results.length > 0
              ? results[0].hostCurrency || 'USD'
              : (await req.loaders.Collective.byId.load(HostCollectiveId))?.currency || 'USD';

          const getAmountAndCount = (
            row: AdminCommunityHostYearlyTransactionSummaryRow,
            type: string,
          ): { value: number; count: number } => {
            switch (type) {
              case 'CREDIT':
                return { value: row.creditTotal ?? 0, count: row.creditCount ?? 0 };
              case 'DEBIT':
                return { value: row.debitTotal ?? 0, count: row.debitCount ?? 0 };
              case 'REFUND_DEBIT':
                return { value: row.refundDebitTotal ?? 0, count: row.refundDebitCount ?? 0 };
              default:
                return { value: 0, count: 0 };
            }
          };

          const rowsByYear = new Map(results.map(row => [row.year!.toString(), row]));

          const currentYear = moment.utc().year();
          const nodes: { date: Date; amount: { value: number; currency: string }; count: number }[] = [];

          if (results.length > 0) {
            const firstYear = results[0].year!;
            for (let year = firstYear; year <= currentYear; year++) {
              const row = rowsByYear.get(year.toString());
              const { value, count } = getAmountAndCount(row || {}, args.type);
              nodes.push({
                date: moment.utc({ year }).toDate(),
                amount: { value, currency },
                count,
              });
            }
          }

          return {
            dateFrom: nodes.length > 0 ? nodes[0].date : null,
            dateTo: nodes.length > 0 ? nodes[nodes.length - 1].date : null,
            timeUnit: 'YEAR',
            nodes,
          };
        },
      },
      pendingContributorInfoRequest: {
        type: GraphQLPendingContributorInfoRequest,
        description: 'Legal name and address information requested by the host and not provided yet',
        extensions: { cost: { weight: CostTier.Query } },
        async resolve(account, _, req: Express.Request) {
          const [host, profile] = await Promise.all([
            req.loaders.Collective.byId.load(account.dataValues.contextualHostCollectiveId),
            req.loaders.Collective.byId.load(account.id),
          ]);
          return host && profile ? getPendingContributorInfoRequest({ host, profile }) : null;
        },
      },
      activities: {
        type: GraphQLActivityCollection,
        args: { ...CollectionArgs },
        async resolve(account, args = {}) {
          const { limit, offset } = args;
          const HostCollectiveId = account.dataValues.contextualHostCollectiveId;
          const UserId = account.data?.UserId;

          const where = {
            [Op.or]: compact([
              UserId && {
                UserId,
                type: [
                  ActivityTypes.USER_NEW_TOKEN,
                  ActivityTypes.USER_CHANGE_EMAIL,
                  ActivityTypes.USER_RESET_PASSWORD,
                ],
              },
              UserId && {
                UserId,
                HostCollectiveId,
                type: [
                  ActivityTypes.COLLECTIVE_APPROVED,
                  ActivityTypes.COLLECTIVE_EXPENSE_CREATED,
                  ActivityTypes.COLLECTIVE_EXPENSE_APPROVED,
                  ActivityTypes.COLLECTIVE_EDITED,
                  ActivityTypes.COLLECTIVE_UPDATE_PUBLISHED,
                  ActivityTypes.EXPENSE_COMMENT_CREATED,
                  ActivityTypes.COLLECTIVE_CORE_MEMBER_ADDED,
                  ActivityTypes.ORDER_PROCESSED,
                  ActivityTypes.SUBSCRIPTION_CANCELED,
                  ActivityTypes.SUBSCRIPTION_PAUSED,
                  ActivityTypes.SUBSCRIPTION_ACTIVATED,
                ],
              },
              UserId && {
                UserId,
                CollectiveId: account.id,
                type: [ActivityTypes.ACTIVATED_HOSTING, ActivityTypes.DEACTIVATED_HOSTING],
              },
              {
                HostCollectiveId,
                FromCollectiveId: account.id,
                type: [
                  ActivityTypes.COLLECTIVE_EXPENSE_CREATED,
                  ActivityTypes.COLLECTIVE_EXPENSE_APPROVED,
                  ActivityTypes.ORDER_PROCESSED,
                  ActivityTypes.SUBSCRIPTION_CANCELED,
                  ActivityTypes.SUBSCRIPTION_PAUSED,
                  ActivityTypes.SUBSCRIPTION_ACTIVATED,
                  ActivityTypes.FISCAL_HOST_NOTE_SET,
                  ActivityTypes.FISCAL_HOST_NOTE_REMOVED,
                  ActivityTypes.FISCAL_HOST_ACCOUNT_BLOCKED,
                  ActivityTypes.FISCAL_HOST_ACCOUNT_UNBLOCKED,
                  ActivityTypes.FISCAL_HOST_BLOCKED_CONTRIBUTION_RECORDED,
                  ActivityTypes.CONTRIBUTOR_INFO_REQUESTED,
                ],
              },
            ]),
          };

          return {
            nodes: () =>
              Activity.findAll({
                where,
                order: [['createdAt', 'DESC']],
                limit,
                offset,
              }),
            totalCount: () => Activity.count({ where }),
            limit,
            offset,
          };
        },
      },
    };
  },
});
