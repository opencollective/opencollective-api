import express from 'express';
import { GraphQLList, GraphQLNonNull, GraphQLObjectType } from 'graphql';

import { channels } from '../../../constants';
import models from '../../../models';
import { checkRemoteUserCanUseWebhooks } from '../../common/scope-check';
import { Forbidden } from '../../errors';
import {
  type AccountReferenceInput,
  fetchAccountWithReference,
  GraphQLAccountReferenceInput,
} from '../input/AccountReferenceInput';
import {
  COLLECTION_DEFAULT_LIMIT,
  COLLECTION_DEFAULT_OFFSET,
  CollectionArgs,
  CollectionFields,
  GraphQLCollection,
} from '../interface/Collection';
import { GraphQLWebhook } from '../object/Webhook';

export const GraphQLWebhookCollection = new GraphQLObjectType({
  name: 'WebhookCollection',
  interfaces: [GraphQLCollection],
  description: 'A collection of webhooks',
  fields: () => {
    return {
      ...CollectionFields,
      nodes: {
        type: new GraphQLList(GraphQLWebhook),
      },
    };
  },
});

export const WebhookCollectionArgs = {
  limit: CollectionArgs.limit,
  offset: CollectionArgs.offset,
  account: { type: new GraphQLNonNull(GraphQLAccountReferenceInput) },
};

export const WebhookCollectionResolver = async (
  args: { account: AccountReferenceInput; limit: number; offset: number },
  req: express.Request,
) => {
  checkRemoteUserCanUseWebhooks(req);

  // Check Pagination arguments
  if (args.limit <= 0) {
    args.limit = COLLECTION_DEFAULT_LIMIT;
  }
  if (args.offset <= 0) {
    args.offset = COLLECTION_DEFAULT_OFFSET;
  }

  // Check and Fetch account
  const account = await fetchAccountWithReference(args.account, { loaders: req.loaders, throwIfMissing: true });
  if (!req.remoteUser.isAdminOfCollective(account)) {
    throw new Forbidden();
  }

  const where = { CollectiveId: account.id, channel: channels.WEBHOOK };

  const { offset, limit } = args;

  const result = await models.Notification.findAndCountAll({
    where,
    limit,
    offset,
    order: [
      ['createdAt', 'ASC'],
      ['id', 'ASC'],
    ],
  });

  return {
    nodes: result.rows,
    totalCount: result.count,
    limit: args.limit,
    offset: args.offset,
  };
};
