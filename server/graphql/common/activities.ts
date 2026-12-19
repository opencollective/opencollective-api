import type Express from 'express';
import { pick } from 'lodash';

import ActivityTypes from '../../constants/activities';
import MemberRoles from '../../constants/roles';
import { Activity, Expense } from '../../models';
import { CommentType } from '../../models/Comment';

import * as ExpenseLib from './expenses';

const canSeeExpenseCommentActivity = async (
  req: Express.Request,
  activity: Partial<Activity>,
  expense: Expense,
): Promise<boolean> => {
  const commentType = activity.data?.comment?.type;
  if (commentType === CommentType.PRIVATE_NOTE) {
    return (
      (await ExpenseLib.canUsePrivateNotes(req, expense)) &&
      (!activity.HostCollectiveId || Boolean(req.remoteUser?.isAdmin(activity.HostCollectiveId)))
    );
  }

  return ExpenseLib.canComment(req, expense);
};

type ProviderEvent = {
  event_type?: string;
  data?: { current_state?: string; resource?: { refund_amount?: unknown; refund_currency?: unknown } };
};

/**
 * Errors are persisted with provider-specific shapes (PayPal PayoutError, Wise errors, stringified dumps).
 * Only these fields are ever returned to clients.
 */
const sanitizeErrorData = (error: {
  name?: unknown;
  message?: unknown;
  details?: unknown;
  payout_errors_details?: unknown;
}): { name?: string; message?: string; details?: { issue: string }[] } => {
  const sanitized: { name?: string; message?: string; details?: { issue: string }[] } = {};
  if (typeof error?.name === 'string') {
    sanitized.name = error.name;
  }
  if (typeof error?.message === 'string') {
    sanitized.message = error.message;
  }
  // Batch errors use `details`, payout item errors use `payout_errors_details`
  const rawDetails = [
    ...(Array.isArray(error?.details) ? error.details : []),
    ...(Array.isArray(error?.payout_errors_details) ? error.payout_errors_details : []),
  ];
  const details = rawDetails
    .filter(detail => typeof detail?.issue === 'string')
    .map(detail => ({ issue: detail.issue }));
  if (details.length > 0) {
    sanitized.details = details;
  }
  return sanitized;
};

const getWiseTransferStateMessage = (state: string | undefined): string | undefined => {
  switch (state) {
    case 'cancelled':
      return 'Wise transfer cancelled';
    case 'funds_refunded':
      return 'Wise transfer refunded';
    case 'bounced_back':
      return 'Wise transfer bounced back';
  }
};

const getEventErrorMessage = (event: ProviderEvent): string | undefined => {
  if (event.event_type === 'transfers#refund') {
    const refundAmount = event.data?.resource?.refund_amount;
    const refundCurrency = event.data?.resource?.refund_currency;
    return typeof refundAmount === 'number' && typeof refundCurrency === 'string'
      ? `Wise transfer refunded ${refundAmount} ${refundCurrency}`
      : 'Wise transfer refunded';
  } else if (event.event_type === 'transfers#state-change') {
    return getWiseTransferStateMessage(event.data?.current_state) ?? 'Wise transfer failed';
  }
};

/**
 * Provider webhooks (Wise) persist an `event` rather than an `error` when reporting a failure.
 * Derive a human-readable summary from it, building a fresh object so that provider ids
 * (`resource.id`, `account_id`, `profile_id`, `subscription_id`) never reach clients
 * (see opencollective/opencollective#8323).
 */
const deriveErrorSummaryFromEvent = (event: ProviderEvent): { name?: string; message?: string } | undefined => {
  if (!event || typeof event !== 'object') {
    return undefined;
  }

  const name = typeof event.event_type === 'string' ? event.event_type : undefined;
  const message = getEventErrorMessage(event);
  if (!name && !message) {
    return undefined;
  }

  return { ...(name && { name }), ...(message && { message }) };
};

export const sanitizeActivityData = async (
  req: Express.Request,
  activity: { type: ActivityTypes } & Partial<Activity>,
): Promise<Partial<Activity['data']>> => {
  const toPick: string[] = [];
  if (
    ([ActivityTypes.FISCAL_HOST_NOTE_SET, ActivityTypes.FISCAL_HOST_NOTE_REMOVED] as ActivityTypes[]).includes(
      activity.type,
    )
  ) {
    if (activity.HostCollectiveId && req.remoteUser?.isAdmin(activity.HostCollectiveId)) {
      toPick.push('note');
      toPick.push('noteType');
    }
  } else if (activity.type === ActivityTypes.FISCAL_HOST_ACCOUNT_BLOCKED) {
    if (activity.HostCollectiveId && req.remoteUser?.isAdmin(activity.HostCollectiveId)) {
      toPick.push('reason', 'message');
    }
  } else if (activity.type === ActivityTypes.CONTRIBUTOR_INFO_REQUESTED) {
    // Manual requests from host admins: only their host sees what was requested
    if (activity.HostCollectiveId && req.remoteUser?.isAdmin(activity.HostCollectiveId)) {
      toPick.push('isManual', 'message', 'hosts');
    }
  } else if (activity.type === ActivityTypes.COLLECTIVE_EXPENSE_PAID) {
    toPick.push('isManualPayout');
  } else if (activity.type === ActivityTypes.COLLECTIVE_EXPENSE_UPDATED) {
    toPick.push('previousData.status', 'expense.status', 'isSystem');
    // Tax-form and payout-method fan-out (see #8702). Only expose to users who can see
    // the underlying private details; the activity itself is still surfaced in the thread.
    if (activity.ExpenseId) {
      const expense = await req.loaders.Expense.byId.load(activity.ExpenseId);
      if (expense) {
        if (await ExpenseLib.canSeeExpenseInvoiceInfo(req, expense)) {
          toPick.push(
            'previousData.taxFormStatus',
            'newData.taxFormStatus',
            'taxForm.id',
            'taxForm.publicId',
            'taxForm.year',
            'taxForm.documentType',
            'taxForm.requestStatus',
            'taxForm.service',
          );
        }
        // Authorize each payout-method snapshot independently by its own method id: after an
        // archive/replace, historical expenses stay on the old method while reassigned ones move
        // to the new one, so the expense's current method must not authorize the other snapshot.
        const previousSnapshotId = activity.data?.previousData?.payoutMethod?.id;
        if (
          previousSnapshotId !== undefined &&
          previousSnapshotId !== null &&
          (await ExpenseLib.canSeeExpensePayoutMethodPrivateDetails(req, expense, {
            payoutMethodId: previousSnapshotId,
          }))
        ) {
          toPick.push('previousData.payoutMethod');
        }
        const newSnapshotId = activity.data?.newData?.payoutMethod?.id;
        if (
          newSnapshotId !== undefined &&
          newSnapshotId !== null &&
          (await ExpenseLib.canSeeExpensePayoutMethodPrivateDetails(req, expense, {
            payoutMethodId: newSnapshotId,
          }))
        ) {
          toPick.push('newData.payoutMethod');
        }
      }
    }
  } else if (
    (
      [ActivityTypes.COLLECTIVE_EXPENSE_ERROR, ActivityTypes.COLLECTIVE_EXPENSE_PAYMENT_ERROR] as ActivityTypes[]
    ).includes(activity.type)
  ) {
    if (activity.CollectiveId) {
      const collective = await req.loaders.Collective.byId.load(activity.CollectiveId!);
      if (req.remoteUser?.isAdmin(collective.HostCollectiveId!)) {
        toPick.push('error');
      }
    }
  } else if (
    (
      [
        ActivityTypes.COLLECTIVE_EXPENSE_MARKED_AS_INCOMPLETE,
        ActivityTypes.COLLECTIVE_EXPENSE_PROCESSING,
      ] as ActivityTypes[]
    ).includes(activity.type)
  ) {
    if (activity.ExpenseId) {
      const expense = await req.loaders.Expense.byId.load(activity.ExpenseId);
      if (expense && (await ExpenseLib.canSeeExpenseInvoiceInfo(req, expense))) {
        toPick.push('message', 'reference', 'estimatedDelivery', 'payoutResponse.payout_batch_id');
      }
    }
  } else if (activity.type === ActivityTypes.COLLECTIVE_EXPENSE_MOVED) {
    toPick.push('movedFromCollective');
  } else if (
    (
      [
        ActivityTypes.COLLECTIVE_MEMBER_INVITED,
        ActivityTypes.COLLECTIVE_CORE_MEMBER_INVITED,
        ActivityTypes.COLLECTIVE_CORE_MEMBER_INVITATION_DECLINED,
      ] as ActivityTypes[]
    ).includes(activity.type)
  ) {
    toPick.push('invitation.role');
  } else if (
    (
      [
        ActivityTypes.COLLECTIVE_MEMBER_CREATED,
        ActivityTypes.COLLECTIVE_CORE_MEMBER_ADDED,
        ActivityTypes.COLLECTIVE_CORE_MEMBER_REMOVED,
        ActivityTypes.COLLECTIVE_CORE_MEMBER_EDITED,
      ] as ActivityTypes[]
    ).includes(activity.type)
  ) {
    toPick.push('member.role');
    toPick.push('invitation.role');
  } else if (activity.type === ActivityTypes.COLLECTIVE_EDITED) {
    const collective = await req.loaders.Collective.byId.load(activity.CollectiveId!);
    if (req.remoteUser?.isAdminOfCollectiveOrHost(collective)) {
      toPick.push('previousData');
      toPick.push('newData');
    }
  } else if (activity.type === ActivityTypes.EXPENSE_COMMENT_CREATED && activity.ExpenseId) {
    const expense = await req.loaders.Expense.byId.load(activity.ExpenseId);
    if (expense && (await canSeeExpenseCommentActivity(req, activity, expense))) {
      toPick.push('comment.id', 'comment.html', 'comment.type', 'comment.publicId');
    }
  } else if (activity.type === ActivityTypes.COLLECTIVE_UPDATE_PUBLISHED && !activity.data!.update.isPrivate) {
    toPick.push('update.title', 'update.html');
  } else if (activity.type === ActivityTypes.ACCOUNTING_CATEGORIES_EDITED) {
    toPick.push('added', 'removed', 'edited');
  } else if (activity.type === ActivityTypes.ADDED_FUNDS_EDITED) {
    // The diff can contain private order fields (memo, fees, accounting category, tax...), only visible
    // to host admins and accountants (same as `Order.memo`)
    if (
      activity.HostCollectiveId &&
      req.remoteUser?.hasRole([MemberRoles.ADMIN, MemberRoles.ACCOUNTANT], activity.HostCollectiveId)
    ) {
      toPick.push('previousData', 'newData');
    }
  } else if (([ActivityTypes.VENDOR_EDITED, ActivityTypes.VENDOR_CREATED] as ActivityTypes[]).includes(activity.type)) {
    const collective = await req.loaders.Collective.byId.load(activity.CollectiveId!);
    if (req.remoteUser?.isAdminOfCollectiveOrHost(collective)) {
      toPick.push('vendor');
      toPick.push('previousData');
      toPick.push('newData');
    }
  } else if (
    (
      [
        ActivityTypes.MANUAL_PAYMENT_PROVIDER_CREATED,
        ActivityTypes.MANUAL_PAYMENT_PROVIDER_DELETED,
        ActivityTypes.MANUAL_PAYMENT_PROVIDER_ARCHIVED,
      ] as ActivityTypes[]
    ).includes(activity.type)
  ) {
    const collective = await req.loaders.Collective.byId.load(activity.CollectiveId!);
    if (req.remoteUser?.isAdminOfCollectiveOrHost(collective)) {
      toPick.push('manualPaymentProvider');
    }
  } else if (activity.type === ActivityTypes.MANUAL_PAYMENT_PROVIDER_UPDATED) {
    const collective = await req.loaders.Collective.byId.load(activity.CollectiveId!);
    if (req.remoteUser?.isAdminOfCollectiveOrHost(collective)) {
      toPick.push('previousData');
      toPick.push('newData');
    }
  } else if (
    (
      [
        ActivityTypes.ORDER_PAYMENT_FAILED,
        ActivityTypes.PAYMENT_FAILED,
        ActivityTypes.ORDER_PROCESSING,
        ActivityTypes.PAYMENT_CREDITCARD_CONFIRMATION,
        ActivityTypes.ORDER_REVIEW_OPENED,
        ActivityTypes.ORDER_REVIEW_CLOSED,
        ActivityTypes.ORDER_DISPUTE_CREATED,
        ActivityTypes.ORDER_DISPUTE_CLOSED,
      ] as ActivityTypes[]
    ).includes(activity.type)
  ) {
    const [collective, fromCollective] = await req.loaders.Collective.byId.loadMany([
      activity.CollectiveId!,
      activity.FromCollectiveId!,
    ]);
    if (
      req.remoteUser?.isAdminOfCollectiveOrHost(collective) ||
      req.remoteUser?.isAdminOfCollectiveOrHost(fromCollective)
    ) {
      toPick.push('reason');
      toPick.push('errorMessage');
      toPick.push('paymentProcessorUrl');
    }
  } else if (activity.type === ActivityTypes.COLLECTIVE_EXPENSE_INVITE_DECLINED) {
    const collective = await req.loaders.Collective.byId.load(activity.CollectiveId!);
    if (req.remoteUser?.isAdminOfCollectiveOrHost(collective)) {
      toPick.push('message');
    }
  }
  const data = pick(activity.data, toPick);
  if (data.error) {
    data.error = sanitizeErrorData(data.error);
  } else if (activity.type === ActivityTypes.COLLECTIVE_EXPENSE_ERROR) {
    // Webhook-written rows have no `error`, so the thread would otherwise always read "An unknown
    // error occurred". The derived summary holds no provider payload, so it is safe for every viewer.
    const summary = deriveErrorSummaryFromEvent(activity.data?.event);
    if (summary) {
      data.error = summary;
    }
  }
  return data;
};
