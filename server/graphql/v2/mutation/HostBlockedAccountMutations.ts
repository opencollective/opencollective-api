import type express from 'express';
import {
  GraphQLBoolean,
  GraphQLID,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLString,
} from 'graphql';

import {
  assertCanManageBlocks,
  assertCanPickAccountToBlock,
  blockAccount,
  type BlockedAccountOutcome,
  unblockAccount,
} from '../../../lib/moderation/blocked-accounts';
import { assertCanSeeAccount } from '../../../lib/private-accounts';
import twoFactorAuthLib from '../../../lib/two-factor-authentication';
import { checkRemoteUserCanUseHost, enforceScope } from '../../common/scope-check';
import { ValidationFailed } from '../../errors';
import { idDecode, IDENTIFIER_TYPES } from '../identifiers';
import {
  AccountReferenceInput,
  fetchAccountWithReference,
  GraphQLAccountReferenceInput,
} from '../input/AccountReferenceInput';
import { GraphQLBlockAccountForHostResult } from '../object/BlockAccountForHostResult';

type Args = {
  host: AccountReferenceInput;
  account: AccountReferenceInput;
  reason?: string;
  relatedAccounts?: AccountReferenceInput[];
  notificationMessage?: string;
  pausePaypalSubscriptions?: boolean;
  freezeVirtualCards?: boolean;
  block?: string;
};

const loadHostAndAccount = async (args: Args, req: express.Request) => {
  const host = await fetchAccountWithReference(args.host, { loaders: req.loaders, throwIfMissing: true });
  const account = await fetchAccountWithReference(args.account, { loaders: req.loaders, throwIfMissing: true });
  await assertCanManageBlocks(req, host);
  // Unlike browsing them, changing blocks asks for 2FA on each session, not only on login
  await twoFactorAuthLib.enforceForAccount(req, host);
  await assertCanPickAccountToBlock(req, host, account);
  return { host, account };
};

const hostAndAccountArgs = {
  host: { type: new GraphQLNonNull(GraphQLAccountReferenceInput) },
  account: { type: new GraphQLNonNull(GraphQLAccountReferenceInput) },
};

const GraphQLUnblockAccountForHostResult = new GraphQLObjectType({
  name: 'UnblockAccountForHostResult',
  fields: () => ({
    notResumedPaypalSubscriptionsCount: {
      type: new GraphQLNonNull(GraphQLInt),
      description:
        'PayPal subscriptions paused by the block that are still paused. Call `unblockAccountForHost` again to retry.',
    },
    notResumedVirtualCardsCount: {
      type: new GraphQLNonNull(GraphQLInt),
      description:
        'Virtual cards frozen by the block that are still frozen. Call `unblockAccountForHost` again to retry.',
    },
  }),
});

const hostBlockedAccountMutations = {
  blockAccountForHost: {
    type: new GraphQLNonNull(GraphQLBlockAccountForHostResult),
    description:
      'Block an account for a fiscal host, with the related accounts listed. Reports what was blocked, paused and frozen, and what failed to be. Use `Host.blockableAccounts` to list those that can be blocked. Requires 2FA, if enabled. Scope: "host", plus "orders" to pause PayPal subscriptions, "virtualCards" to freeze virtual cards and "incognito" to block an incognito profile.',
    args: {
      ...hostAndAccountArgs,
      reason: { type: new GraphQLNonNull(GraphQLString) },
      relatedAccounts: {
        type: new GraphQLList(new GraphQLNonNull(GraphQLAccountReferenceInput)),
        description:
          'Related accounts to block as well, among those returned by `Host.blockableAccounts`. Only `account` is blocked by default.',
      },
      pausePaypalSubscriptions: {
        type: GraphQLBoolean,
        defaultValue: false,
        description:
          'Pause the active PayPal subscriptions of the blocked accounts to this host. They are resumed on unblock.',
      },
      freezeVirtualCards: {
        type: GraphQLBoolean,
        defaultValue: false,
        description:
          'Pause the virtual cards of the blocked accounts issued by this host. They are resumed on unblock.',
      },
      notificationMessage: {
        type: GraphQLString,
        description:
          'Set to email `account` that it is blocked, with this message, and again when it is unblocked. The `reason` is not shared. Blocks are silent by default.',
      },
    },
    async resolve(_: void, args: Args, req: express.Request): Promise<BlockedAccountOutcome[]> {
      checkRemoteUserCanUseHost(req);
      if (args.pausePaypalSubscriptions) {
        enforceScope(req, 'orders');
      }
      if (args.freezeVirtualCards) {
        enforceScope(req, 'virtualCards');
      }
      const { host, account } = await loadHostAndAccount(args, req);
      const reason = args.reason.trim();
      if (!reason) {
        throw new ValidationFailed('A reason is required');
      }

      const related = await Promise.all(
        (args.relatedAccounts ?? []).map(reference =>
          fetchAccountWithReference(reference, { loaders: req.loaders, throwIfMissing: true }),
        ),
      );
      // Accepting an account that the user cannot see would tell them that it is related to the picked one
      await Promise.all(related.map(relatedAccount => assertCanSeeAccount(req, relatedAccount)));
      const outcomes = await blockAccount(host, account, reason, req.remoteUser, {
        relatedAccountIds: related.map(a => a.id),
        notificationMessage: args.notificationMessage,
        pausePaypal: args.pausePaypalSubscriptions,
        freezeCards: args.freezeVirtualCards,
      });
      // Blocks read earlier in the request are out of date
      req.loaders.HostBlock.byHostAndAccount.clearAll();
      return outcomes;
    },
  },
  unblockAccountForHost: {
    type: new GraphQLNonNull(GraphQLUnblockAccountForHostResult),
    description:
      'Lift a block set with `blockAccountForHost`, resuming what it paused. Call it again to retry what could not be resumed. The account is emailed if it was told about the block. Requires 2FA, if enabled. Scope: "host", plus "orders" and "virtualCards" to resume PayPal subscriptions and virtual cards that the block paused.',
    args: {
      ...hostAndAccountArgs,
      block: {
        type: GraphQLID,
        description:
          'The `id` of the block that is lifted, as seen by the user. Refused if it changed since, e.g. if it was lifted and set again.',
      },
    },
    async resolve(_: void, args: Args, req: express.Request) {
      checkRemoteUserCanUseHost(req);
      const { host, account } = await loadHostAndAccount(args, req);
      const expectedBlockId = args.block ? idDecode(args.block, IDENTIFIER_TYPES.HOST_BLOCK) : undefined;
      const result = await unblockAccount(host, account, req.remoteUser, {
        expectedBlockId,
        assertCanResume: ({ paypal, cards }) => {
          if (paypal) {
            enforceScope(req, 'orders');
          }
          if (cards) {
            enforceScope(req, 'virtualCards');
          }
        },
      });
      req.loaders.HostBlock.byHostAndAccount.clearAll();
      return result;
    },
  },
};

export default hostBlockedAccountMutations;
