import express from 'express';
import { GraphQLError, GraphQLInt, GraphQLNonNull, GraphQLString } from 'graphql';
import { pick } from 'lodash';

import { MemberRolesForPrivateAccounts } from '../../../../constants/roles';
import { assertCanSeeAccount, canSeeAllHostedAccounts } from '../../../../lib/private-accounts';
import { getExpenseTagFrequencies } from '../../../../lib/sql-search';
import { isRemoteUserRoot } from '../../../common/scope-check';
import { CostTier } from '../../../cost/extensions';
import { GraphQLTagStatsCollection } from '../../collection/TagStatsCollection';
import {
  type AccountReferenceInput,
  fetchAccountWithReference,
  GraphQLAccountReferenceInput,
} from '../../input/AccountReferenceInput';

const ExpenseTagStatsCollectionQuery = {
  type: new GraphQLNonNull(GraphQLTagStatsCollection),
  // Counts the tags of the expenses of an account, or of all the accounts of a host
  extensions: { cost: { weight: CostTier.Aggregate } },
  args: {
    tagSearchTerm: {
      type: GraphQLString,
      description: 'Return tags which includes this search term.',
    },
    host: {
      type: GraphQLAccountReferenceInput,
      description:
        'Return tags from expenses to accounts hosted by this account. Can not be used together with "account".',
    },
    account: {
      type: GraphQLAccountReferenceInput,
      description: 'Return tags from expenses to this account. Can not be used together with "host".',
    },
    limit: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 10 },
    offset: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 0 },
  },
  async resolve(
    _: void,
    args: {
      tagSearchTerm?: string;
      host?: AccountReferenceInput;
      account?: AccountReferenceInput;
      limit: number;
      offset: number;
    },
    req: express.Request,
  ) {
    let hostCollectiveId, accountId;

    if (!args.account && !args.host) {
      throw new GraphQLError('You must provide either a host or an account');
    } else if (args.account && args.host) {
      throw new GraphQLError('You must provide either a host or an account, not both');
    } else if (args.host) {
      const host = await fetchAccountWithReference(args.host, { throwIfMissing: true });
      await assertCanSeeAccount(req, host);
      // The tags of a host are aggregated from all its hosted accounts
      if (!canSeeAllHostedAccounts(req, host)) {
        return { nodes: [], limit: args.limit, offset: args.offset };
      }

      hostCollectiveId = host.id;
    } else if (args.account) {
      const account = await fetchAccountWithReference(args.account, { throwIfMissing: true });
      await assertCanSeeAccount(req, account);
      // The tags of a private account are for the admins and accountants of the account, of its parent or of its host
      const canSeeTags =
        !account.isPrivate ||
        isRemoteUserRoot(req) ||
        [account.id, account.ParentCollectiveId, account.HostCollectiveId].some(
          id => id && req.remoteUser?.hasRole(MemberRolesForPrivateAccounts, id),
        );
      if (!canSeeTags) {
        return { nodes: [], limit: args.limit, offset: args.offset };
      }

      accountId = account.id;
    }

    const tagFrequencies = await getExpenseTagFrequencies({
      ...pick(args, ['tagSearchTerm', 'limit', 'offset']),
      hostCollectiveId,
      accountId,
    });

    return { nodes: tagFrequencies, limit: args.limit, offset: args.offset };
  },
};

export default ExpenseTagStatsCollectionQuery;
