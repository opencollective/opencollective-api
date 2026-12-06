import config from 'config';
import express from 'express';

import { CollectiveType } from '../../../constants/collectives';
import models, { type Collective } from '../../../models';
import { canSeeAllPrivateAccounts, canSeePrivateAccount } from '../../private-accounts';

import { handleAccessDenied, handleNotFound, handleUnauthorized, preserveTargetedComment } from './common';
import { getCollectivePageRoute, getDashboardRoute, type Handler, redirect, withUrlHash } from './utils';

/**
 * Collective attributes needed by the handlers below: permission checks (`id`, `isPrivate`, `ParentCollectiveId`,
 * `HostCollectiveId`, `approvedAt`) and route generation (`slug`, `type`, `publicId`). Permalinks only need to resolve
 * a few IDs and slugs to redirect, so we avoid loading full models (and their large JSON columns) in memory.
 */
const COLLECTIVE_ATTRIBUTES = [
  'id',
  'publicId',
  'slug',
  'type',
  'isPrivate',
  'ParentCollectiveId',
  'HostCollectiveId',
  'approvedAt',
];

/**
 * When a permalink would expose or resolve against a private account, block viewers who are not
 * allowed to see that account (same rules as GraphQL / handleCollective).
 * @returns true when the response was already sent (caller should return).
 */
async function blockUnlessCanSeePrivateCollective(
  req: express.Request,
  res: express.Response,
  collective: Collective | null | undefined,
  { customUnauthorizedHandler }: { customUnauthorizedHandler?: Handler } = {},
): Promise<boolean> {
  if (!collective?.isPrivate) {
    return false;
  } else if (await canSeePrivateAccount(req, collective)) {
    return false;
  }
  if (!req.remoteUser) {
    if (customUnauthorizedHandler) {
      await customUnauthorizedHandler(req, res);
    } else {
      await handleUnauthorized(req, res);
    }
  } else {
    await handleAccessDenied(req, res);
  }
  return true;
}

/**
 * Similar to `blockUnlessCanSeePrivateCollective`, but for multiple collectives.
 */
async function blockUnlessCanSeeAllPrivateCollectives(
  req: express.Request,
  res: express.Response,
  collectives: Collective[] | null | undefined,
): Promise<boolean> {
  const privateCollectives = collectives?.filter(collective => collective?.isPrivate);
  if (!privateCollectives?.length) {
    return false;
  } else if (await canSeeAllPrivateAccounts(req, privateCollectives)) {
    return false;
  }
  if (!req.remoteUser) {
    await handleUnauthorized(req, res);
  } else {
    await handleAccessDenied(req, res);
  }
  return true;
}

export const handleCollective: Handler = async (req, res) => {
  const collective = await models.Collective.findOne({
    where: { publicId: req.params.id },
    attributes: COLLECTIVE_ATTRIBUTES,
    include: [{ model: models.Collective, as: 'host', attributes: COLLECTIVE_ATTRIBUTES }],
  });
  if (!collective) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeePrivateCollective(req, res, collective)) {
    return;
  }

  const isVendor = collective.type === CollectiveType.VENDOR;

  if (!req.remoteUser) {
    return isVendor ? handleUnauthorized(req, res) : redirect(res, await getCollectivePageRoute(collective));
  }

  if (isVendor && !req.remoteUser.isAdmin(collective.ParentCollectiveId)) {
    return handleAccessDenied(req, res);
  }

  if (isVendor) {
    const parent = await models.Collective.findByPk(collective.ParentCollectiveId, { attributes: ['id', 'slug'] });
    if (!parent) {
      return handleNotFound(req, res);
    }
    return redirect(res, getDashboardRoute(parent, `vendors/${collective.publicId}`));
  }

  if (req.remoteUser.isAdmin(collective.id)) {
    return redirect(res, getDashboardRoute(collective, 'overview'));
  }

  const isHostedAccount = collective.host && collective.approvedAt;

  if (isHostedAccount && req.remoteUser.isAdmin(collective.HostCollectiveId)) {
    return redirect(res, getDashboardRoute(collective.host, `hosted-collectives/${collective.publicId}`));
  }

  return redirect(res, await getCollectivePageRoute(collective));
};

export const handleUser: Handler = async (req, res) => {
  const user = await models.User.findOne({
    where: { publicId: req.params.id },
    attributes: ['id', 'CollectiveId'],
    include: [{ model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true }],
  });
  if (!user) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeePrivateCollective(req, res, user.collective)) {
    // Private user accounts are not supported yet, but it doesn't hurt to be defensive here.
    return;
  }

  if (!req.remoteUser) {
    return redirect(res, await getCollectivePageRoute(user.collective!));
  }

  if (req.remoteUser.isAdmin(user.CollectiveId)) {
    return redirect(res, getDashboardRoute(user.collective, 'overview'));
  }

  return redirect(res, await getCollectivePageRoute(user.collective!));
};

export const handleMember: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const member = await models.Member.findOne({
    where: { publicId: req.params.id },
    attributes: ['id'],
    include: [
      { model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
      { model: models.Collective, as: 'memberCollective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
    ],
  });

  if (!member) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeeAllPrivateCollectives(req, res, [member.collective!, member.memberCollective!])) {
    return;
  }

  if (req.remoteUser.isAdmin(member.collective!.id)) {
    return redirect(res, getDashboardRoute(member.collective, `people/${member.memberCollective!.publicId}`));
  }

  if (req.remoteUser.isAdmin(member.memberCollective!.id)) {
    return redirect(res, await getCollectivePageRoute(member.collective!));
  }

  return redirect(res, await getCollectivePageRoute(member.collective!));
};

export const handleMemberInvitation: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const invitation = await models.MemberInvitation.findOne({
    where: { publicId: req.params.id },
    attributes: ['id'],
    include: [
      { model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
      { model: models.Collective, as: 'memberCollective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
    ],
  });
  if (!invitation) {
    return handleNotFound(req, res);
  }
  if (await blockUnlessCanSeeAllPrivateCollectives(req, res, [invitation.collective!, invitation.memberCollective!])) {
    return;
  }

  if (req.remoteUser.isAdmin(invitation.collective!.id)) {
    return redirect(res, getDashboardRoute(invitation.collective, 'team'));
  }

  if (req.remoteUser.isAdmin(invitation.memberCollective!.id)) {
    return redirect(res, await getCollectivePageRoute(invitation.collective!));
  }

  return handleAccessDenied(req, res);
};

export const handlePersonalToken: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const token = await models.PersonalToken.findOne({
    where: { publicId: req.params.id },
    attributes: ['id', 'publicId'],
    include: { model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
  });
  if (!token) {
    return handleNotFound(req, res);
  }
  if (await blockUnlessCanSeePrivateCollective(req, res, token.collective)) {
    return;
  }

  if (!req.remoteUser.isAdmin(token.collective!.id)) {
    return handleAccessDenied(req, res);
  }

  return redirect(res, getDashboardRoute(token.collective, `for-developers/personal-tokens/${token.publicId}`));
};

export const handleUserToken: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const token = await models.UserToken.findOne({
    where: { publicId: req.params.id },
    attributes: ['id', 'UserId'],
  });
  if (!token) {
    return handleNotFound(req, res);
  }

  if (req.remoteUser.id !== token.UserId) {
    return handleAccessDenied(req, res);
  }

  return redirect(res, getDashboardRoute(req.remoteUser.collective, 'overview'));
};

export const handleUserTwoFactorMethod: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const twoFactorMethod = await models.UserTwoFactorMethod.findOne({
    where: { publicId: req.params.id },
    attributes: ['id', 'UserId'],
  });
  if (!twoFactorMethod) {
    return handleNotFound(req, res);
  }

  if (req.remoteUser.id !== twoFactorMethod.UserId) {
    return handleAccessDenied(req, res);
  }

  const user = await models.User.findByPk(twoFactorMethod.UserId, {
    attributes: ['id'],
    include: { model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
  });
  if (!user) {
    return handleNotFound(req, res);
  }

  return redirect(res, getDashboardRoute(user.collective, `user-security`));
};

export const handleUpdate: Handler = async (req, res) => {
  const update = await models.Update.findOne({
    where: { publicId: req.params.id },
    attributes: ['id', 'publicId', 'slug'],
    include: { model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
  });
  if (!update) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeePrivateCollective(req, res, update.collective)) {
    return;
  }

  if (!req.remoteUser) {
    return redirect(res, `${await getCollectivePageRoute(update.collective!)}/updates/${update.slug}`);
  }

  // The dashboard update view does not display comments, so targeting a comment requires the public update page
  if (req.remoteUser.isAdmin(update.collective!.id) && !req.query?.commentId) {
    return redirect(res, getDashboardRoute(update.collective, `updates/${update.publicId}`));
  }

  return redirect(res, `${await getCollectivePageRoute(update.collective!)}/updates/${update.slug}`);
};

export const handleConversation: Handler = async (req, res) => {
  const conversation = await models.Conversation.findOne({
    where: { publicId: req.params.id },
    attributes: ['id', 'publicId', 'title'], // `slug` is a virtual field computed from `title`
    include: { model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
  });
  if (!conversation) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeePrivateCollective(req, res, conversation.collective)) {
    return;
  }

  return redirect(
    res,
    `${await getCollectivePageRoute(conversation.collective!)}/conversations/${conversation.slug}-${conversation.publicId}`,
  );
};

export const handleComment: Handler = async (req, res) => {
  const comment = await models.Comment.findOne({
    where: { publicId: req.params.id },
    attributes: [
      'id',
      'publicId',
      'ConversationId',
      'UpdateId',
      'ExpenseId',
      'HostApplicationId',
      'OrderId',
      'deletedAt',
    ],
    include: [{ model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true }],
    paranoid: false, // A deleted comment still redirects to its parent entity, just without targeting the comment
  });
  if (!comment) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeePrivateCollective(req, res, comment.collective)) {
    return;
  }

  // Redirect to the parent entity, targeting the comment so that the frontend can scroll to it and highlight it
  const parentRes = comment.deletedAt ? res : withUrlHash(res, `comment-${comment.publicId}`);
  if (comment.ConversationId) {
    const conversation = await models.Conversation.findByPk(comment.ConversationId, { attributes: ['id', 'publicId'] });
    if (!conversation) {
      return handleNotFound(req, res);
    }
    req.params.id = conversation.publicId;
    return handleConversation(req, parentRes);
  } else if (comment.UpdateId) {
    // Always use the public update page, as the dashboard update view does not display comments
    const update = await models.Update.findByPk(comment.UpdateId, {
      attributes: ['id', 'slug'],
      include: { model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
    });
    if (!update) {
      return handleNotFound(req, res);
    } else if (await blockUnlessCanSeePrivateCollective(req, res, update.collective)) {
      return;
    }
    return redirect(parentRes, `${await getCollectivePageRoute(update.collective!)}/updates/${update.slug}`);
  } else if (comment.ExpenseId) {
    const expense = await models.Expense.findByPk(comment.ExpenseId, { attributes: ['id', 'publicId'] });
    if (!expense) {
      return handleNotFound(req, res);
    }
    req.params.id = expense.publicId;
    return handleExpense(req, parentRes);
  } else if (comment.HostApplicationId) {
    const hostApplication = await models.HostApplication.findByPk(comment.HostApplicationId, {
      attributes: ['id', 'publicId'],
    });
    if (!hostApplication) {
      return handleNotFound(req, res);
    }
    req.params.id = hostApplication.publicId;
    return handleHostApplication(req, parentRes);
  } else if (comment.OrderId) {
    const order = await models.Order.findByPk(comment.OrderId, { attributes: ['id', 'publicId'] });
    if (!order) {
      return handleNotFound(req, res);
    }
    req.params.id = order.publicId;
    return handleOrder(req, parentRes);
  }

  return handleNotFound(req, res);
};

export const handleActivity: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const activity = await models.Activity.findOne({
    where: { publicId: req.params.id },
    attributes: ['id', 'CollectiveId', 'FromCollectiveId', 'HostCollectiveId'],
  });
  if (!activity) {
    return handleNotFound(req, res);
  }

  const [collective, fromCollective, hostCollective] = await Promise.all([
    activity.CollectiveId && req.loaders.Collective.byId.load(activity.CollectiveId),
    activity.FromCollectiveId && req.loaders.Collective.byId.load(activity.FromCollectiveId),
    activity.HostCollectiveId && req.loaders.Collective.byId.load(activity.HostCollectiveId),
  ]);

  if (
    await blockUnlessCanSeeAllPrivateCollectives(req, res, [collective, fromCollective, hostCollective].filter(Boolean))
  ) {
    return;
  }

  if (collective && req.remoteUser.isAdmin(collective.id)) {
    return redirect(res, getDashboardRoute(collective, 'activity-log'));
  }

  if (hostCollective && req.remoteUser.isAdmin(hostCollective.id)) {
    return redirect(res, getDashboardRoute(hostCollective, 'activity-log'));
  }

  return handleAccessDenied(req, res);
};

export const handleTier: Handler = async (req, res) => {
  const tier = await models.Tier.findOne({
    where: { publicId: req.params.id },
    attributes: ['id', 'slug'],
    include: { model: models.Collective, as: 'Collective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
  });
  if (!tier) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeePrivateCollective(req, res, tier.Collective)) {
    return;
  }

  return redirect(res, `${await getCollectivePageRoute(tier.Collective!)}/contribute/${tier.slug}-${tier.id}`);
};

export const handleApplication: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const application = await models.Application.findOne({
    where: { publicId: req.params.id },
    attributes: ['id', 'publicId', 'type'],
    include: { model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
  });
  if (!application) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeePrivateCollective(req, res, application.collective)) {
    return;
  }

  if (!req.remoteUser.isAdmin(application.collective!.id)) {
    return handleAccessDenied(req, res);
  }

  if (application.type === 'oAuth') {
    return redirect(res, getDashboardRoute(application.collective, `for-developers/oauth/${application.publicId}`));
  } else if (application.type === 'apiKey') {
    return redirect(
      res,
      getDashboardRoute(application.collective, `for-developers/personal-tokens/${application.publicId}`),
    );
  }

  return redirect(res, getDashboardRoute(application.collective, 'for-developers'));
};

export const handleHostApplication: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const application = await models.HostApplication.findOne({
    where: { publicId: req.params.id },
    attributes: ['id', 'publicId'],
    include: [
      { model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
      { model: models.Collective, as: 'host', attributes: COLLECTIVE_ATTRIBUTES, required: true },
    ],
  });
  if (!application) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeeAllPrivateCollectives(req, res, [application.collective!, application.host!])) {
    return;
  }

  if (req.remoteUser.isAdmin(application.host!.id)) {
    return redirect(
      res,
      getDashboardRoute(application.host, 'host-applications', { hostApplicationId: application.publicId }),
    );
  }

  if (req.remoteUser.isAdmin(application.collective!.id)) {
    return redirect(res, getDashboardRoute(application.collective, `host?hostApplicationId=${application.publicId}`));
  }

  return handleAccessDenied(req, res);
};

export const handleExportRequest: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const exportRequest = await models.ExportRequest.findOne({
    where: { publicId: req.params.id },
    attributes: ['id', 'publicId'],
    include: { model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
  });
  if (!exportRequest) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeePrivateCollective(req, res, exportRequest.collective)) {
    return;
  }

  if (!req.remoteUser.isAdmin(exportRequest.collective!.id)) {
    return handleAccessDenied(req, res);
  }

  return redirect(res, getDashboardRoute(exportRequest.collective, `exports/${exportRequest.publicId}`));
};

/** Make sure that whatever draft key included in the permalink is preserved in the redirect. */
export const preserveExpensePagePermalinkParameters = (url: string, query: { key?: unknown }): string => {
  const draftKey = query.key;

  const [base, existingQuery] = url.split('?');
  const params = new URLSearchParams(existingQuery);

  if (draftKey && typeof draftKey === 'string') {
    params.set('key', draftKey);
  }

  const queryString = params.toString();
  return queryString ? `${base}?${queryString}` : base;
};

export const handleExpense: Handler = async (req, res) => {
  const expense = await models.Expense.findOne({
    where: { publicId: req.params.id },
    attributes: ['id', 'publicId', 'HostCollectiveId'],
    include: [
      { model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
      { model: models.Collective, as: 'fromCollective', attributes: COLLECTIVE_ATTRIBUTES },
    ],
  });
  if (!expense) {
    return handleNotFound(req, res);
  } else if (
    await blockUnlessCanSeePrivateCollective(req, res, expense.collective, {
      customUnauthorizedHandler: async (req, res) => {
        const permalink = preserveTargetedComment(
          preserveExpensePagePermalinkParameters(`/permalink/${req.params.id}`, req.query),
          req.query,
        );
        return redirect(res, `/signin?next=${encodeURIComponent(permalink)}`);
      },
    })
  ) {
    // In the future, we may want to tweak that part to allow some form of public expense submissions.
    // See scope 2 in https://github.com/oficonsortium/studies/blob/main/private-organizations/implementation-scope.md.
    return;
  }

  if (!req.remoteUser) {
    return redirect(
      res,
      preserveExpensePagePermalinkParameters(
        `${await getCollectivePageRoute(expense.collective!)}/expenses/${expense.id}`,
        req.query,
      ),
    );
  }

  const hostCollectiveId = expense.HostCollectiveId || expense.collective?.HostCollectiveId;

  const host = await models.Collective.findByPk(hostCollectiveId, { attributes: ['id', 'slug'] });
  if (host && req.remoteUser.isAdmin(host.id)) {
    return redirect(
      res,
      preserveExpensePagePermalinkParameters(getDashboardRoute(host, `host-payment-requests/${expense.id}`), req.query),
    );
  }

  if (req.remoteUser.isAdmin(expense.collective!.id)) {
    return redirect(
      res,
      preserveExpensePagePermalinkParameters(
        getDashboardRoute(expense.collective, 'payment-requests', { openExpenseId: expense.id }),
        req.query,
      ),
    );
  }

  if (expense.fromCollective && req.remoteUser.isAdmin(expense.fromCollective.id)) {
    return redirect(
      res,
      preserveExpensePagePermalinkParameters(
        getDashboardRoute(expense.fromCollective, 'submitted-expenses', { openExpenseId: expense.id }),
        req.query,
      ),
    );
  }

  return redirect(
    res,
    preserveExpensePagePermalinkParameters(
      `${await getCollectivePageRoute(expense.collective!)}/expenses/${expense.id}`,
      req.query,
    ),
  );
};

export const handleOrder: Handler = async (req, res) => {
  const order = await models.Order.findOne({
    where: { publicId: req.params.id },
    attributes: ['id', 'publicId'],
    include: [
      { model: models.Collective, as: 'fromCollective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
      { model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
    ],
  });
  if (!order) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeePrivateCollective(req, res, order.collective)) {
    return;
  }

  if (!req.remoteUser) {
    return redirect(res, `${await getCollectivePageRoute(order.collective!)}/orders/${order.id}`);
  }

  if (req.remoteUser.isAdmin(order.fromCollective!.id)) {
    return redirect(res, getDashboardRoute(order.fromCollective, 'outgoing-contributions', { orderId: order.id }));
  }

  if (req.remoteUser.isAdmin(order.collective!.id)) {
    return redirect(res, getDashboardRoute(order.collective, 'incoming-contributions', { orderId: order.id }));
  }

  const hostCollectiveId = order.collective?.HostCollectiveId;
  const host = await models.Collective.findByPk(hostCollectiveId, { attributes: ['id', 'slug'] });

  if (host && req.remoteUser.isAdmin(host.id)) {
    return redirect(res, getDashboardRoute(host, 'incoming-contributions', { orderId: order.id }));
  }

  return redirect(res, `${await getCollectivePageRoute(order.collective!)}/orders/${order.id}`);
};

export const handleTransaction: Handler = async (req, res) => {
  const transaction = await models.Transaction.findOne({
    where: { publicId: req.params.id },
    attributes: ['id', 'ExpenseId', 'OrderId'],
    include: [
      { model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
      { model: models.Collective, as: 'host', attributes: COLLECTIVE_ATTRIBUTES, required: false },
    ],
  });
  if (!transaction) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeePrivateCollective(req, res, transaction.collective)) {
    return;
  }

  if (transaction.host && req.remoteUser && req.remoteUser.isAdmin(transaction.host.id)) {
    return redirect(
      res,
      getDashboardRoute(transaction.host, 'host-transactions', { openTransactionId: transaction.id }),
    );
  }

  if (transaction.ExpenseId) {
    const expense = await models.Expense.findByPk(transaction.ExpenseId, { attributes: ['id', 'publicId'] });
    if (!expense) {
      return handleNotFound(req, res);
    }
    req.params.id = expense.publicId;
    return handleExpense(req, res);
  } else if (transaction.OrderId) {
    const order = await models.Order.findByPk(transaction.OrderId, { attributes: ['id', 'publicId'] });
    if (!order) {
      return handleNotFound(req, res);
    }
    req.params.id = order.publicId;
    return handleOrder(req, res);
  }

  return redirect(res, `${await getCollectivePageRoute(transaction.collective!)}/transactions`);
};

export const handleAccountingCategory: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const category = await models.AccountingCategory.findOne({
    where: { publicId: req.params.id },
    attributes: ['id'],
    include: [{ model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true }],
  });
  if (!category) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeePrivateCollective(req, res, category.collective)) {
    return;
  }

  if (req.remoteUser.isAdmin(category.collective!.id)) {
    return redirect(res, getDashboardRoute(category.collective, 'chart-of-accounts'));
  }

  return handleAccessDenied(req, res);
};

export const handleAccountingCategoryRule: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const rule = await models.AccountingCategoryRule.findOne({
    where: { publicId: req.params.id },
    attributes: ['id'],
    include: [{ model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true }],
  });
  if (!rule) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeePrivateCollective(req, res, rule.collective)) {
    return;
  }

  if (req.remoteUser.isAdmin(rule.collective!.id)) {
    return redirect(res, getDashboardRoute(rule.collective, 'chart-of-accounts'));
  }

  return handleAccessDenied(req, res);
};

export const handleConnectedAccount: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const connectedAccount = await models.ConnectedAccount.findOne({
    where: { publicId: req.params.id },
    attributes: ['id'],
    include: [{ model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true }],
  });
  if (!connectedAccount) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeePrivateCollective(req, res, connectedAccount.collective)) {
    return;
  }

  if (req.remoteUser.isAdmin(connectedAccount.collective!.id)) {
    return redirect(res, getDashboardRoute(connectedAccount.collective, 'overview'));
  }

  return handleAccessDenied(req, res);
};

export const handlePaymentMethod: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const paymentMethod = await models.PaymentMethod.findOne({
    where: { publicId: req.params.id },
    attributes: ['id'],
    include: [{ model: models.Collective, as: 'Collective', attributes: COLLECTIVE_ATTRIBUTES, required: true }],
  });
  if (!paymentMethod) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeePrivateCollective(req, res, paymentMethod.Collective)) {
    return;
  }

  if (req.remoteUser.isAdmin(paymentMethod.Collective!.id)) {
    return redirect(res, getDashboardRoute(paymentMethod.Collective, 'payment-methods'));
  }

  return handleAccessDenied(req, res);
};

export const handlePayoutMethod: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const payoutMethod = await models.PayoutMethod.findOne({
    where: { publicId: req.params.id },
    attributes: ['id'],
    include: [{ model: models.Collective, as: 'Collective', attributes: COLLECTIVE_ATTRIBUTES, required: true }],
  });
  if (!payoutMethod) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeePrivateCollective(req, res, payoutMethod.Collective)) {
    return;
  }

  if (req.remoteUser.isAdmin(payoutMethod.Collective!.id)) {
    return redirect(res, getDashboardRoute(payoutMethod.Collective, 'payment-methods'));
  }

  return handleAccessDenied(req, res);
};

export const handleLegalDocument: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const legalDocument = await models.LegalDocument.findOne({
    where: { publicId: req.params.id },
    attributes: ['id'],
    include: [{ model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true }],
  });
  if (!legalDocument) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeePrivateCollective(req, res, legalDocument.collective)) {
    return;
  }

  if (req.remoteUser.isAdmin(legalDocument.collective!.id)) {
    return redirect(res, getDashboardRoute(legalDocument.collective, 'tax-information'));
  }

  return handleAccessDenied(req, res);
};

export const handleVirtualCard: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const virtualCard = await models.VirtualCard.findOne({
    where: { publicId: req.params.id },
    attributes: ['id'],
    include: [
      { model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
      { model: models.Collective, as: 'host', attributes: COLLECTIVE_ATTRIBUTES, required: true },
    ],
  });
  if (!virtualCard) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeeAllPrivateCollectives(req, res, [virtualCard.collective!, virtualCard.host!])) {
    return;
  }

  if (req.remoteUser.isAdmin(virtualCard.host!.id)) {
    return redirect(res, getDashboardRoute(virtualCard.host, 'host-virtual-cards'));
  }

  if (req.remoteUser.isAdmin(virtualCard.collective!.id)) {
    return redirect(res, getDashboardRoute(virtualCard.collective, 'virtual-cards'));
  }

  return handleAccessDenied(req, res);
};

export const handleVirtualCardRequest: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const virtualCardRequest = await models.VirtualCardRequest.findOne({
    where: { publicId: req.params.id },
    attributes: ['id'],
    include: [
      { model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
      { model: models.Collective, as: 'host', attributes: COLLECTIVE_ATTRIBUTES, required: true },
    ],
  });
  if (!virtualCardRequest) {
    return handleNotFound(req, res);
  } else if (
    await blockUnlessCanSeeAllPrivateCollectives(req, res, [virtualCardRequest.collective!, virtualCardRequest.host!])
  ) {
    return;
  }

  if (req.remoteUser.isAdmin(virtualCardRequest.host!.id)) {
    return redirect(res, getDashboardRoute(virtualCardRequest.host, 'host-virtual-card-requests'));
  }

  if (req.remoteUser.isAdmin(virtualCardRequest.collective!.id)) {
    return redirect(res, getDashboardRoute(virtualCardRequest.collective, 'virtual-cards'));
  }

  return handleAccessDenied(req, res);
};

export const handleAgreement: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const agreement = await models.Agreement.findOne({
    where: { publicId: req.params.id },
    attributes: ['id'],
    include: [
      { model: models.Collective, as: 'Host', attributes: COLLECTIVE_ATTRIBUTES, required: true },
      { model: models.Collective, as: 'Collective', attributes: ['id', 'isPrivate'] },
    ],
  });
  if (!agreement) {
    return handleNotFound(req, res);
  } else if (
    await blockUnlessCanSeeAllPrivateCollectives(
      req,
      res,
      [agreement.Host, agreement.Collective].filter((c): c is Collective => Boolean(c)),
    )
  ) {
    return;
  }

  if (req.remoteUser.isAdmin(agreement.Host!.id)) {
    return redirect(res, getDashboardRoute(agreement.Host, 'host-agreements'));
  }

  return handleAccessDenied(req, res);
};

export const handleExpenseAttachedFile: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const expenseAttachedFile = await models.ExpenseAttachedFile.findOne({
    where: { publicId: req.params.id },
    attributes: ['id'],
    include: [{ model: models.Expense, as: 'Expense', attributes: ['id', 'publicId'], required: true }],
  });
  if (!expenseAttachedFile) {
    return handleNotFound(req, res);
  }

  req.params.id = expenseAttachedFile.Expense!.publicId;
  return handleExpense(req, res);
};

export const handleExpenseItem: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const expenseItem = await models.ExpenseItem.findOne({
    where: { publicId: req.params.id },
    attributes: ['id'],
    include: [{ model: models.Expense, as: 'Expense', attributes: ['id', 'publicId'], required: true }],
  });
  if (!expenseItem) {
    return handleNotFound(req, res);
  }

  req.params.id = expenseItem.Expense.publicId;
  return handleExpense(req, res);
};

export const handleKYCVerification: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const kycVerification = await models.KYCVerification.findOne({
    where: { publicId: req.params.id },
    attributes: ['id', 'RequestedByCollectiveId'],
    include: [
      { model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
      { model: models.Collective, as: 'requestedByCollective', attributes: COLLECTIVE_ATTRIBUTES, required: true },
    ],
  });
  if (!kycVerification) {
    return handleNotFound(req, res);
  } else if (
    await blockUnlessCanSeeAllPrivateCollectives(req, res, [
      kycVerification.collective!,
      kycVerification.requestedByCollective!,
    ])
  ) {
    return;
  }

  if (req.remoteUser.isAdmin(kycVerification.RequestedByCollectiveId)) {
    return redirect(res, getDashboardRoute(kycVerification.collective, 'kyc'));
  }

  return handleAccessDenied(req, res);
};

export const handleManualPaymentProvider: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const manualPaymentProvider = await models.ManualPaymentProvider.findOne({
    where: { publicId: req.params.id },
    attributes: ['id'],
    include: [{ model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true }],
  });
  if (!manualPaymentProvider) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeePrivateCollective(req, res, manualPaymentProvider.collective)) {
    return;
  }

  if (req.remoteUser.isAdmin(manualPaymentProvider.collective!.id)) {
    return redirect(res, getDashboardRoute(manualPaymentProvider.collective, 'payment-methods'));
  }

  return handleAccessDenied(req, res);
};

export const handleTransactionsImport: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const transactionsImport = await models.TransactionsImport.findOne({
    where: { publicId: req.params.id },
    attributes: ['id', 'publicId'],
    include: [{ model: models.Collective, as: 'collective', attributes: COLLECTIVE_ATTRIBUTES, required: true }],
  });
  if (!transactionsImport) {
    return handleNotFound(req, res);
  } else if (await blockUnlessCanSeePrivateCollective(req, res, transactionsImport.collective)) {
    return;
  }

  if (req.remoteUser.isAdmin(transactionsImport.collective!.id)) {
    return redirect(
      res,
      getDashboardRoute(transactionsImport.collective, `ledger-csv-imports/${transactionsImport.publicId}`),
    );
  }

  return handleAccessDenied(req, res);
};

export const handleTransactionsImportRow: Handler = async (req, res) => {
  if (!req.remoteUser) {
    return handleUnauthorized(req, res);
  }

  const transactionsImportRow = await models.TransactionsImportRow.findOne({
    where: { publicId: req.params.id },
    attributes: ['id'],
    include: [{ model: models.TransactionsImport, as: 'import', attributes: ['id', 'publicId'], required: true }],
  });
  if (!transactionsImportRow) {
    return handleNotFound(req, res);
  }

  req.params.id = transactionsImportRow.import!.publicId;
  return handleTransactionsImport(req, res);
};

export const handleUploadedFile: Handler = async (req, res) => {
  return redirect(res, `${config.host.website}/api/files/${req.params.id}`);
};

export const handleRecurringExpense: Handler = async (req, res) => {
  return handleNotFound(req, res);
};

export const handleNotification: Handler = async (req, res) => {
  return handleNotFound(req, res);
};

export const handleOAuthAuthorizationCode: Handler = async (req, res) => {
  return handleNotFound(req, res);
};
