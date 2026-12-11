import express from 'express';
import { GraphQLInt, GraphQLNonNull, GraphQLString } from 'graphql';
import { pick } from 'lodash';

import { assertCanSeeAccount, canSeeAllHostedAccounts } from '../../../../lib/private-accounts';
import { getColletiveTagFrequencies } from '../../../../lib/sql-search';
import { getTagStatsWeight } from '../../../cost/argument-costs';
import { GraphQLTagStatsCollection } from '../../collection/TagStatsCollection';
import {
  type AccountReferenceInput,
  fetchAccountWithReference,
  GraphQLAccountReferenceInput,
} from '../../input/AccountReferenceInput';
const TagStatsCollectionQuery = {
  type: new GraphQLNonNull(GraphQLTagStatsCollection),
  // Reads a pre-aggregated view, or scans the tags of every collective with `searchTerm`
  extensions: { cost: { weight: getTagStatsWeight } },
  args: {
    searchTerm: {
      type: GraphQLString,
      description:
        'Return tags from collectives which includes this search term. Using this argument will ignore tagSearchTerm. Skipping this argument will use a more efficient query.',
    },
    tagSearchTerm: {
      type: GraphQLString,
      description: 'Return tags which includes this search term. Using this argument will ignore searchTerm.',
    },
    host: {
      type: GraphQLAccountReferenceInput,
      description: 'Return tags from collectives hosted by this host.',
    },
    limit: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 10 },
    offset: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 0 },
  },
  async resolve(
    _: void,
    args: { searchTerm?: string; tagSearchTerm?: string; host?: AccountReferenceInput; limit: number; offset: number },
    req: express.Request,
  ) {
    let hostCollectiveId;
    if (args.host) {
      const host = await fetchAccountWithReference(args.host, { throwIfMissing: true });
      await assertCanSeeAccount(req, host);
      // The tags of a host are aggregated from all its hosted accounts
      if (!canSeeAllHostedAccounts(req, host)) {
        return { nodes: [], limit: args.limit, offset: args.offset };
      }

      hostCollectiveId = host.id;
    }
    const tagFrequencies = await getColletiveTagFrequencies({
      ...pick(args, ['searchTerm', 'tagSearchTerm', 'limit', 'offset']),
      hostCollectiveId,
    });

    return { nodes: tagFrequencies, limit: args.limit, offset: args.offset };
  },
};

export default TagStatsCollectionQuery;
