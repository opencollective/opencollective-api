import type express from 'express';
import { GraphQLBoolean, GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';

import { blockAccount, getBlockableAccounts, unblockAccount } from '../../../lib/moderation/blocked-accounts';
import { canSeePrivateAccount } from '../../../lib/private-accounts';
import twoFactorAuthLib from '../../../lib/two-factor-authentication';
import type { Collective } from '../../../models';
import { checkRemoteUserCanUseHost } from '../../common/scope-check';
import { Unauthorized, ValidationFailed } from '../../errors';
import {
  AccountReferenceInput,
  fetchAccountWithReference,
  GraphQLAccountReferenceInput,
} from '../input/AccountReferenceInput';
import { GraphQLAccount } from '../interface/Account';

type Args = {
  host: AccountReferenceInput;
  account: AccountReferenceInput;
  reason?: string;
  dryRun?: boolean;
  relatedAccounts?: AccountReferenceInput[];
  notificationMessage?: string;
  pausePaypalSubscriptions?: boolean;
  freezeVirtualCards?: boolean;
};

const loadHostAndAccount = async (args: Args, req: express.Request) => {
  const host = await fetchAccountWithReference(args.host, { loaders: req.loaders, throwIfMissing: true });
  const account = await fetchAccountWithReference(args.account, { loaders: req.loaders, throwIfMissing: true });
  if (!req.remoteUser.isAdminOfCollective(host)) {
    throw new Unauthorized('Only host admins can block accounts');
  } else if (!(await host.isHost())) {
    throw new ValidationFailed('Only fiscal hosts can block accounts');
  }
  await twoFactorAuthLib.enforceForAccount(req, host, { onlyAskOnLogin: true });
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
      description: 'PayPal subscriptions paused by the block that could not be resumed',
    },
    notResumedVirtualCardsCount: {
      type: new GraphQLNonNull(GraphQLInt),
      description: 'Virtual cards frozen by the block that could not be resumed',
    },
  }),
});

const hostBlockedAccountMutations = {
  blockAccountForHost: {
    type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLAccount))),
    description:
      'Block an account for a fiscal host, with the related accounts listed. Returns the blocked accounts the user can see, or those that can be blocked on a dry run. Scope: "host".',
    extensions: { cost: { listSize: 50 } },
    args: {
      ...hostAndAccountArgs,
      reason: { type: new GraphQLNonNull(GraphQLString) },
      dryRun: { type: GraphQLBoolean, defaultValue: false, description: 'Only return the accounts to be blocked' },
      relatedAccounts: {
        type: new GraphQLList(new GraphQLNonNull(GraphQLAccountReferenceInput)),
        description:
          'Related accounts to block as well, among those returned by a dry run. Only `account` is blocked by default.',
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
    async resolve(_: void, args: Args, req: express.Request): Promise<Collective[]> {
      checkRemoteUserCanUseHost(req);
      const { host, account } = await loadHostAndAccount(args, req);
      const reason = args.reason.trim();
      if (!reason && !args.dryRun) {
        throw new ValidationFailed('A reason is required');
      }

      let targets: Collective[];
      if (args.dryRun) {
        targets = await getBlockableAccounts(host, account);
      } else {
        const related = await Promise.all(
          (args.relatedAccounts ?? []).map(reference =>
            fetchAccountWithReference(reference, { loaders: req.loaders, throwIfMissing: true }),
          ),
        );
        targets = await blockAccount(host, account, reason, req.remoteUser, {
          relatedAccountIds: related.map(a => a.id),
          notificationMessage: args.notificationMessage,
          pausePaypal: args.pausePaypalSubscriptions,
          freezeCards: args.freezeVirtualCards,
        });
      }
      const visible = await Promise.all(targets.map(target => canSeePrivateAccount(req, target)));
      return targets.filter((_, index) => visible[index]);
    },
  },
  unblockAccountForHost: {
    type: new GraphQLNonNull(GraphQLUnblockAccountForHostResult),
    description:
      'Lift a block set with `blockAccountForHost`, resuming what it paused. The account is emailed if it was told about the block. Scope: "host".',
    args: hostAndAccountArgs,
    async resolve(_: void, args: Args, req: express.Request) {
      checkRemoteUserCanUseHost(req);
      const { host, account } = await loadHostAndAccount(args, req);
      return unblockAccount(host, account, req.remoteUser);
    },
  },
};

export default hostBlockedAccountMutations;
