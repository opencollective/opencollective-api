import type express from 'express';
import { GraphQLBoolean, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';
import { GraphQLDateTime, GraphQLJSON } from 'graphql-scalars';

import { EntityShortIdPrefix, isEntityMigratedToPublicId } from '../../../lib/permalink/entity-map';
import { canSeeAllPrivateAccounts, canSeePrivateAccount, canSeeTransaction } from '../../../lib/private-accounts';
import type { Collective, Conversation, Expense, Order, Transaction, Update } from '../../../models';
import ActivityModel from '../../../models/Activity';
import { sanitizeActivityData } from '../../common/activities';
import { isOrderAccessibleForPrivateCollective } from '../../common/orders';
import { isRemoteUserRoot } from '../../common/scope-check';
import { hasUpdatesScopeForNonPublicUpdate } from '../../common/update';
import { GraphQLActivityType } from '../enum';
import { idEncode, IDENTIFIER_TYPES } from '../identifiers';
import { GraphQLAccount } from '../interface/Account';
import { GraphQLTransaction } from '../interface/Transaction';

import GraphQLConversation from './Conversation';
import { GraphQLExpense } from './Expense';
import { GraphQLHost } from './Host';
import { GraphQLIndividual } from './Individual';
import { GraphQLOrder } from './Order';
import GraphQLUpdate from './Update';

export const GraphQLActivity: GraphQLObjectType = new GraphQLObjectType({
  name: 'Activity',
  description: 'An activity describing something that happened on the platform',
  fields: () => ({
    id: {
      type: new GraphQLNonNull(GraphQLString),
      description: 'Unique identifier for this activity',
      resolve(activity: ActivityModel) {
        if (isEntityMigratedToPublicId(EntityShortIdPrefix.Activity, activity.createdAt)) {
          return activity.publicId;
        } else {
          return idEncode(activity.id, IDENTIFIER_TYPES.ACTIVITY);
        }
      },
    },
    publicId: {
      type: new GraphQLNonNull(GraphQLString),
      description: `The resource public id (ie: ${ActivityModel.nanoIdPrefix}_xxxxxxxx)`,
    },
    type: {
      type: new GraphQLNonNull(GraphQLActivityType),
      description: 'The type of the activity',
    },
    createdAt: {
      type: new GraphQLNonNull(GraphQLDateTime),
      description: 'The date on which the ConnectedAccount was created',
    },
    fromAccount: {
      type: GraphQLAccount,
      description: 'The account that authored by this activity, if any',
      resolve: async (activity, _, req: express.Request): Promise<Collective | null> => {
        if (activity.FromCollectiveId) {
          const fromAccount = await req.loaders.Collective.byId.load(activity.FromCollectiveId);
          if (await canSeePrivateAccount(req, fromAccount)) {
            return fromAccount;
          }
        }

        return null;
      },
    },
    account: {
      type: GraphQLAccount,
      description: 'The account targeted by this activity, if any',
      resolve: async (activity, _, req: express.Request): Promise<Collective | null> => {
        if (activity.CollectiveId) {
          const account = await req.loaders.Collective.byId.load(activity.CollectiveId);
          if (await canSeePrivateAccount(req, account)) {
            return account;
          }
        }

        return null;
      },
    },
    host: {
      type: GraphQLHost,
      description: 'The host under which this activity happened, if any',
      resolve: async (activity, _, req: express.Request): Promise<Collective | null> => {
        if (activity.HostCollectiveId) {
          const host = await req.loaders.Collective.byId.load(activity.HostCollectiveId);
          if (await canSeePrivateAccount(req, host)) {
            return host;
          }
        }

        return null;
      },
    },
    individual: {
      type: GraphQLIndividual,
      description: 'The person who triggered the action, if any',
      resolve: async (activity, _, req: express.Request): Promise<Collective | null> => {
        if (!activity.UserId) {
          return null;
        }

        const userCollective = await req.loaders.Collective.byUserId.load(activity.UserId);
        if (!userCollective) {
          return null;
        }

        // We check this just in case, but in practice `Users` are not supposed to be linked to incognito profiles directly
        let isIncognito = userCollective.isIncognito;

        // Check if **the profile** who triggered the action is incognito
        const fromCollective = activity.FromCollectiveId
          ? await req.loaders.Collective.byId.load(activity.FromCollectiveId)
          : null;
        if (!isIncognito) {
          isIncognito = Boolean(fromCollective?.isIncognito);
        }

        if (isIncognito && !isRemoteUserRoot(req) && !req.remoteUser?.isAdminOfCollective(userCollective)) {
          return null;
        }

        // The person is only returned to people who can see both their profile and the profile who triggered the action
        if (!(await canSeeAllPrivateAccounts(req, [userCollective, fromCollective]))) {
          return null;
        }

        return userCollective;
      },
    },
    expense: {
      type: GraphQLExpense,
      description: 'The expense related to this activity, if any',
      resolve: async (activity, _, req: express.Request): Promise<Expense | undefined> => {
        if (activity.ExpenseId) {
          return req.loaders.Expense.byId.load(activity.ExpenseId);
        }
      },
    },
    order: {
      type: GraphQLOrder,
      description: 'The order related to this activity, if any',
      resolve: async (activity, _, req: express.Request): Promise<Order | null> => {
        if (activity.OrderId) {
          const order = await req.loaders.Order.byId.load(activity.OrderId);
          if (order && (await isOrderAccessibleForPrivateCollective(req, order))) {
            return order;
          }
        }

        return null;
      },
    },
    update: {
      type: GraphQLUpdate,
      description: 'The update related to this activity, if any',
      resolve: async (activity, _, req: express.Request): Promise<Update | null> => {
        const updateId = activity.data?.UpdateId || activity.data?.update?.id;
        if (!updateId) {
          return null;
        }

        const update = await req.loaders.Update.byId.load(updateId);
        // Match account.updates: token auth without the updates scope does not receive unpublished or private updates.
        if (!update || !hasUpdatesScopeForNonPublicUpdate(req, update)) {
          return null;
        }

        return update;
      },
    },
    conversation: {
      type: GraphQLConversation,
      description: 'The conversation related to this activity, if any',
      resolve: async (activity, _, req: express.Request): Promise<Conversation | undefined> => {
        const conversationId = activity.data?.ConversationId || activity.data?.conversation?.id;
        if (conversationId) {
          return req.loaders.Conversation.byId.load(conversationId);
        }
      },
    },
    transaction: {
      type: GraphQLTransaction,
      description: 'The transaction related to this activity, if any',
      resolve: async (activity, _, req: express.Request): Promise<Transaction | null> => {
        if (activity.TransactionId) {
          const transaction = await req.loaders.Transaction.byId.load(activity.TransactionId);
          if (transaction && (await canSeeTransaction(req, transaction))) {
            return transaction;
          }
        }

        return null;
      },
    },
    data: {
      type: new GraphQLNonNull(GraphQLJSON),
      description: 'Data attached to this activity (if any)',
      async resolve(activity, _, req: express.Request): Promise<Record<string, unknown>> {
        return sanitizeActivityData(req, activity);
      },
    },
    isSystem: {
      type: new GraphQLNonNull(GraphQLBoolean),
      description: 'Specifies whether this is a system generated activity',
      resolve: activity => Boolean(activity.data?.isSystem),
    },
  }),
});
