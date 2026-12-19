import type express from 'express';
import { GraphQLBoolean, GraphQLFieldConfigMap, GraphQLList, GraphQLNonNull, GraphQLString } from 'graphql';

import { EntityShortIdPrefix, isEntityPublicId } from '../../../lib/permalink/entity-map';
import models from '../../../models';
import { createConversation, editConversation } from '../../common/conversations';
import { checkRemoteUserCanUseConversations } from '../../common/scope-check';
import { idDecode, IDENTIFIER_TYPES } from '../identifiers';
import { fetchAccountWithReference, GraphQLAccountReferenceInput } from '../input/AccountReferenceInput';
import GraphQLConversation from '../object/Conversation';

// No private-account visibility check here: conversations are only available on public accounts
// (FEATURE.CONVERSATIONS is `onlyPublicAccounts` in server/lib/allowed-features.ts). If that ever
// changes, `assertCanSeeAccount(req, conversation.collective)` must be added before following.
const conversationMutations: GraphQLFieldConfigMap<void, express.Request> = {
  createConversation: {
    type: GraphQLConversation,
    description: 'Create a conversation. Scope: "conversations".',
    args: {
      title: {
        type: new GraphQLNonNull(GraphQLString),
        description: "Conversation's title",
      },
      html: {
        type: new GraphQLNonNull(GraphQLString),
        description: 'The body of the conversation initial comment',
      },
      CollectiveId: {
        type: GraphQLString,
        description: 'ID of the Collective where the conversation will be created',
        deprecationReason: '2023-07-18: Please use `account` instead',
      },
      account: {
        type: GraphQLAccountReferenceInput,
        description: 'Account where the conversation will be created',
      },
      tags: {
        type: new GraphQLList(GraphQLString),
        description: 'A list of tags for this conversation',
      },
    },
    // eslint-disable-next-line graphql-mutations/require-scope-check -- scope check is performed inside createConversation (common/conversations.ts)
    async resolve(_, args, req) {
      let CollectiveId;
      if (args.account) {
        const account = await fetchAccountWithReference(args.account, { throwIfMissing: true });
        CollectiveId = account.id;
      } else if (args.CollectiveId) {
        CollectiveId = idDecode(args.CollectiveId, IDENTIFIER_TYPES.ACCOUNT);
      } else {
        throw new Error('Please provide an account');
      }

      return createConversation(req, { ...args, CollectiveId });
    },
  },
  editConversation: {
    type: GraphQLConversation,
    description: 'Edit a conversation. Scope: "conversations".',
    args: {
      id: {
        type: new GraphQLNonNull(GraphQLString),
        description: "Conversation's id",
      },
      title: {
        type: new GraphQLNonNull(GraphQLString),
        description: "Conversation's title",
      },
      tags: {
        type: new GraphQLList(GraphQLString),
        description: 'A list of tags for this conversation',
      },
    },
    // eslint-disable-next-line graphql-mutations/require-scope-check -- scope check is performed inside editConversation (common/conversations.ts)
    async resolve(_, args, req) {
      let id;
      if (isEntityPublicId(args.id, EntityShortIdPrefix.Conversation)) {
        id = await req.loaders.Conversation.idByPublicId.load(args.id);
      } else {
        id = idDecode(args.id, IDENTIFIER_TYPES.CONVERSATION);
      }
      args.id = id;
      return editConversation(req, args);
    },
  },
  followConversation: {
    type: GraphQLBoolean,
    description: 'Returns true if user is following, false otherwise. Must be authenticated. Scope: "conversations".',
    args: {
      id: {
        type: new GraphQLNonNull(GraphQLString),
        description: "Conversation's id",
      },
      isActive: {
        type: GraphQLBoolean,
        description: 'Set this to false to unfollow the conversation',
        defaultValue: true,
      },
    },
    async resolve(_, { id, isActive }, req) {
      checkRemoteUserCanUseConversations(req);

      let conversationId;
      if (isEntityPublicId(id, EntityShortIdPrefix.Conversation)) {
        conversationId = await req.loaders.Conversation.idByPublicId.load(id);
      } else {
        conversationId = idDecode(id, IDENTIFIER_TYPES.CONVERSATION);
      }

      if (isActive) {
        await models.ConversationFollower.follow(req.remoteUser.id, conversationId!);
        return true;
      } else {
        await models.ConversationFollower.unfollow(req.remoteUser.id, conversationId!);
        return false;
      }
    },
  },
};

export default conversationMutations;
