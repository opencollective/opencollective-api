import type Express from 'express';
import { GraphQLBoolean, GraphQLNonNull, GraphQLString } from 'graphql';

import { activities, roles } from '../../../constants';
import orderStatus from '../../../constants/order-status';
import { RefundKind } from '../../../constants/refund-kind';
import { purgeCacheForCollective } from '../../../lib/cache';
import { toStorableText } from '../../../lib/string-utils';
import twoFactorAuthLib from '../../../lib/two-factor-authentication';
import models from '../../../models';
import Transaction from '../../../models/Transaction';
import { checkRemoteUserCanUseTransactions } from '../../common/scope-check';
import { canReject, refundTransaction, refundTransactionAsHost } from '../../common/transactions';
import { Forbidden, NotFound } from '../../errors';
import { fetchTransactionWithReference, GraphQLTransactionReferenceInput } from '../input/TransactionReferenceInput';
import { GraphQLTransaction } from '../interface/Transaction';

type TransactionReference = Parameters<typeof fetchTransactionWithReference>[0];

type RefundTransactionArgs = {
  transaction: TransactionReference;
  ignoreBalanceCheck?: boolean;
  cancelRecurringContribution?: boolean;
  removeAsContributor?: boolean;
  messageForContributor?: string;
};

type RejectTransactionArgs = {
  transaction: TransactionReference;
  message?: string;
};

const transactionMutations = {
  refundTransaction: {
    type: GraphQLTransaction,
    description: 'Refunds a transaction. Scope: "transactions".',
    args: {
      transaction: {
        type: new GraphQLNonNull(GraphQLTransactionReferenceInput),
        description: 'Reference of the transaction to refund',
      },
      ignoreBalanceCheck: {
        type: GraphQLBoolean,
        description: 'If true, the refund will be processed even if it exceeds the balance of the Collective',
      },
      cancelRecurringContribution: {
        type: GraphQLBoolean,
        defaultValue: false,
        description: 'If true, cancel the associated recurring contribution. Host admins only.',
      },
      removeAsContributor: {
        type: GraphQLBoolean,
        defaultValue: false,
        description: 'If true, remove the contributor from the collective public profile. Host admins only.',
      },
      messageForContributor: {
        type: GraphQLString,
        description: 'Optional message to include in the contributor notification email. Host admins only.',
      },
    },
    async resolve(_: void, args: RefundTransactionArgs, req: Express.Request): Promise<Transaction> {
      checkRemoteUserCanUseTransactions(req);
      const transaction = (await fetchTransactionWithReference(args.transaction, { throwIfMissing: true }))!;
      const hasHostOptions = Boolean(
        args.cancelRecurringContribution || args.removeAsContributor || args.messageForContributor,
      );
      const isActingAsHost = Boolean(req.remoteUser?.isAdmin(transaction.HostCollectiveId));

      // Host-only inputs are rejected for non-host callers regardless of routing,
      // so collective admins can't sneak in a `messageForContributor` etc.
      if (hasHostOptions && !isActingAsHost) {
        throw new Forbidden('Only host admins can use these options on refundTransaction');
      }

      // Always route host admins through `refundTransactionAsHost` so that the
      // CONTRIBUTION_REFUNDED activity (and contributor notification email) is
      // emitted consistently, regardless of whether any host-only option was set.
      if (isActingAsHost) {
        return refundTransactionAsHost(transaction, req, {
          ignoreBalanceCheck: args.ignoreBalanceCheck,
          cancelRecurringContribution: args.cancelRecurringContribution,
          removeAsContributor: args.removeAsContributor,
          messageForContributor: args.messageForContributor,
        });
      }

      return refundTransaction(transaction, req, RefundKind.REFUND, { ignoreBalanceCheck: args.ignoreBalanceCheck });
    },
  },
  rejectTransaction: {
    type: new GraphQLNonNull(GraphQLTransaction),
    description:
      'Rejects transaction, removes member from Collective, and sends a message to the contributor. Scope: "transactions".',
    args: {
      transaction: {
        type: new GraphQLNonNull(GraphQLTransactionReferenceInput),
        description: 'Reference of the transaction to refund',
      },
      message: {
        type: GraphQLString,
        description: 'Message to send to the contributor whose contribution has been rejected',
      },
    },
    async resolve(_: void, args: RejectTransactionArgs, req: Express.Request): Promise<Transaction> {
      checkRemoteUserCanUseTransactions(req);

      // get transaction info
      const transaction = (await fetchTransactionWithReference(args.transaction))!;

      const canUserReject = await canReject(transaction, undefined, req);
      if (!canUserReject) {
        throw new Forbidden('Cannot reject this transaction');
      }

      const toAccount = await req.loaders.Collective.byId.load(transaction.CollectiveId);
      const rejectionReason =
        (args.message && toStorableText(args.message)) ||
        `An administrator of ${toAccount.name} manually rejected your contribution without providing a specific reason.`;

      /** refund transaction and set status - - if the transaction has already been
       * refunded we don't want to try and do it again, but we will continue with
       * marking the order as 'REJECTED'
       */
      let refundedTransaction;
      if (!transaction.RefundTransactionId) {
        const refundParams = { id: transaction.id, message: rejectionReason };
        refundedTransaction = await refundTransaction(transaction, req, RefundKind.REJECT, refundParams);
      } else {
        refundedTransaction = await fetchTransactionWithReference({ legacyId: transaction.RefundTransactionId });
      }

      if (!refundedTransaction) {
        throw new NotFound('Refunded transaction not found');
      }

      const orderToUpdate = await models.Order.findOne({
        where: { id: refundedTransaction.OrderId },
        include: { model: models.Subscription },
      });

      if (!orderToUpdate) {
        throw new NotFound('Order not found');
      }
      transaction.Order = orderToUpdate;

      if (req.remoteUser.isAdminOfCollective(toAccount)) {
        await twoFactorAuthLib.enforceForAccount(req, toAccount, { onlyAskOnLogin: true });
      } else if (req.remoteUser.isAdmin(transaction.HostCollectiveId)) {
        const host = await req.loaders.Collective.byId.load(transaction.HostCollectiveId);
        await twoFactorAuthLib.enforceForAccount(req, host, { onlyAskOnLogin: true });
      }

      if (orderToUpdate.SubscriptionId) {
        await orderToUpdate.update({ status: orderStatus.REJECTED });
        await orderToUpdate.Subscription!.deactivate('Contribution rejected');
      } else {
        // else just update the status to REJECTED
        await orderToUpdate.update({
          status: orderStatus.REJECTED,
        });
      }

      // get membership info & remove member from Collective
      const fromAccount = await req.loaders.Collective.byId.load(transaction.FromCollectiveId);
      await models.Member.destroy({
        where: {
          MemberCollectiveId: fromAccount.id,
          CollectiveId: toAccount.id,
          role: [roles.BACKER, roles.ATTENDEE],
        },
      });
      purgeCacheForCollective(fromAccount.slug);
      purgeCacheForCollective(toAccount.slug);

      // email contributor(s) to let them know their transaction has been rejected
      const activity = {
        type: activities.CONTRIBUTION_REJECTED as const,
        OrderId: orderToUpdate.id,
        FromCollectiveId: orderToUpdate.FromCollectiveId,
        CollectiveId: orderToUpdate.CollectiveId,
        HostCollectiveId: toAccount.approvedAt ? toAccount.HostCollectiveId : null,
        UserId: req.remoteUser.id,
        data: {
          rejectionReason,
          reason: rejectionReason,
          collective: toAccount.info,
          fromCollective: fromAccount.info,
        },
      };
      await models.Activity.create(activity);

      return transaction;
    },
  },
};

export default transactionMutations;
