import type express from 'express';
import { lowerCase, pick } from 'lodash';

import ActivityTypes from '../../constants/activities';
import ExpenseStatuses from '../../constants/expense-status';
import MemberRoles from '../../constants/roles';
import { mustBeLoggedInTo } from '../../lib/auth';
import { getExpenseHost } from '../../lib/expenses';
import { assertCanSeeAccount, canSeePrivateAccount } from '../../lib/private-accounts';
import { reportErrorToSentry } from '../../lib/sentry';
import models, { Collective, HostApplication, sequelize, User } from '../../models';
import Comment, { CommentMainRole, CommentType } from '../../models/Comment';
import Conversation from '../../models/Conversation';
import Expense from '../../models/Expense';
import Order from '../../models/Order';
import Update from '../../models/Update';
import { canComment as canCommentOrder, getOrderHostCollectiveId } from '../common/orders';
import { NotFound, Unauthorized, ValidationFailed } from '../errors';
import type { Loaders } from '../loaders';

import {
  canComment as canCommentExpense,
  canUsePrivateNotes as canUseExpensePrivateNotes,
  isHostAdmin as isExpenseHostAdmin,
} from './expenses';
import { canCommentHostApplication, canMakePrivateNoteOnHostApplication } from './host-applications';
import { checkRemoteUserCanUseComment } from './scope-check';
import { canSeeUpdate } from './update';

type CommentableEntity = Update | Expense | Conversation | Order | HostApplication;

type CommentAssociationData = Partial<
  Pick<Comment, 'UpdateId' | 'ExpenseId' | 'OrderId' | 'ConversationId' | 'HostApplicationId'>
>;

type CreateCommentData = CommentAssociationData & { html?: string; type?: CommentType };

const loadCommentedEntity = async (
  commentValues: CommentAssociationData,
  loaders: Loaders,
): Promise<[CommentableEntity | null | undefined, ActivityTypes, Record<string, unknown>]> => {
  let activityType = ActivityTypes.COLLECTIVE_COMMENT_CREATED;
  let entity: CommentableEntity | undefined;
  let activityData: Record<string, unknown> = {};

  if (commentValues.ExpenseId) {
    activityType = ActivityTypes.EXPENSE_COMMENT_CREATED;
    entity = (await loaders.Expense.byId.load(commentValues.ExpenseId)) as Expense;
    if (entity) {
      entity.fromCollective = await loaders.Collective.byId.load(entity.FromCollectiveId);
      entity.collective = await loaders.Collective.byId.load(entity.CollectiveId);
      activityData.fromCollective = entity.fromCollective.activity;
      activityData.collective = entity.collective.activity;
      activityData.expense = entity.info;
      if (!entity.collective) {
        return [null, activityType, activityData];
      }
    }
  } else if (commentValues.ConversationId) {
    activityType = ActivityTypes.CONVERSATION_COMMENT_CREATED;
    entity = (await loaders.Conversation.byId.load(commentValues.ConversationId)) as Conversation;
    if (entity) {
      entity.collective = await loaders.Collective.byId.load(entity.CollectiveId);
      if (!entity.collective) {
        return [null, activityType, activityData];
      }
    }
  } else if (commentValues.UpdateId) {
    activityType = ActivityTypes.UPDATE_COMMENT_CREATED;
    entity = (await loaders.Update.byId.load(commentValues.UpdateId)) as Update;
    if (entity) {
      entity.collective = await loaders.Collective.byId.load(entity.CollectiveId);
      if (!entity.collective) {
        return [null, activityType, activityData];
      }
    }
  } else if (commentValues.OrderId) {
    activityType = ActivityTypes.ORDER_COMMENT_CREATED;
    entity = (await loaders.Order.byId.load(commentValues.OrderId)) as Order;
    if (entity) {
      entity.collective = await loaders.Collective.byId.load(entity.CollectiveId);
      entity.fromCollective = await loaders.Collective.byId.load(entity.FromCollectiveId);
      if (!entity.collective) {
        return [null, activityType, activityData];
      }
    }
  } else if (commentValues.HostApplicationId) {
    entity = (await loaders.HostApplication.byId.load(commentValues.HostApplicationId)) as HostApplication;
    if (entity) {
      activityType = ActivityTypes.HOST_APPLICATION_COMMENT_CREATED;
      entity.host = await loaders.Collective.byId.load(entity.HostCollectiveId);
      entity.collective = await loaders.Collective.byId.load(entity.CollectiveId);
      activityData = {
        host: entity.host?.info,
        collective: entity.collective?.info,
      };
    }
  }

  return [entity, activityType, activityData];
};

/* eslint-disable custom-errors/no-unthrown-errors */
const getCommentPermissionsError = async (
  req: express.Request,
  commentedEntity: CommentableEntity | null | undefined,
  commentType: CommentType | undefined,
) => {
  if (!commentedEntity?.collective) {
    return new Unauthorized('Cannot find the account for the commented entity');
  }

  // Private accounts
  if (commentedEntity.collective.isPrivate) {
    try {
      await assertCanSeeAccount(req, commentedEntity.collective);
    } catch (error) {
      return error;
    }
  }

  // Entity-specific checks
  if (commentedEntity instanceof Expense) {
    if (!(await canCommentExpense(req, commentedEntity))) {
      return new Unauthorized('You are not allowed to comment on this expense');
    } else if (commentType === CommentType.PRIVATE_NOTE && !(await canUseExpensePrivateNotes(req, commentedEntity))) {
      return new Unauthorized('You need to be a host admin to post comments in this context');
    }
  } else if (commentedEntity instanceof Update) {
    if (!(await canSeeUpdate(req, commentedEntity))) {
      return new Unauthorized('You do not have the permission to post comments on this update');
    }
  } else if (commentedEntity instanceof Order) {
    if (!(await canCommentOrder(req, commentedEntity))) {
      return new Unauthorized('You do not have the permission to post comments on this order');
    } else if (commentType !== CommentType.PRIVATE_NOTE) {
      return new Unauthorized('Only private notes are allowed on orders');
    }
  } else if (commentedEntity instanceof HostApplication) {
    if (!(await canCommentHostApplication(req, commentedEntity as HostApplication))) {
      return new Unauthorized('You do not have the permission to post comments on this host application');
    } else if (
      commentType === CommentType.PRIVATE_NOTE &&
      !(await canMakePrivateNoteOnHostApplication(req, commentedEntity))
    ) {
      return new Unauthorized('You need to be a host admin to post comments in this context');
    }
  }
};
/* eslint-enable custom-errors/no-unthrown-errors */

/**
 * Private notes are written by the host in charge of the account at the time. When `hostCollectiveId` is the
 * account's current host, returns the date it took over the account: the notes written before belong to a previous
 * host. They stay hidden even if the current host processes the expense/order later, e.g. for an account that left
 * its host to become its own host.
 */
export const getPrivateNotesVisibleSince = async (
  req: express.Request,
  collective: Collective | null,
  hostCollectiveId: number | null,
): Promise<Date | null> => {
  if (!collective || !hostCollectiveId) {
    return null;
  }

  // Events and projects are approved along with their parent: use the latest of both dates
  const parent = collective.ParentCollectiveId
    ? await req.loaders.Collective.byId.load(collective.ParentCollectiveId)
    : null;
  const dates = [collective, parent]
    .filter(account => account?.HostCollectiveId === hostCollectiveId && account.approvedAt)
    .map(account => new Date(account!.approvedAt).getTime());
  return dates.length ? new Date(Math.max(...dates)) : null;
};

export const getExpensePrivateNotesVisibleSince = async (
  req: express.Request,
  expense: Expense,
): Promise<Date | null> => {
  const collective = expense.collective || (await req.loaders.Collective.byId.load(expense.CollectiveId));
  const host = await getExpenseHost(
    { ...pick(expense, ['CollectiveId', 'HostCollectiveId', 'status']), collective },
    {
      getCollectiveById: id => req.loaders.Collective.byId.load(id),
      isApproved: id => req.loaders.Collective.isApproved.load(id),
    },
  );
  return getPrivateNotesVisibleSince(req, collective, host?.id ?? null);
};

/**
 * Whether the remote user is an admin of the host that wrote this private note: the host that paid/processed the
 * expense or order, or the account's current (approved) host for the notes written since it took over the account.
 */
async function isPrivateNoteHostAdmin(req: express.Request, comment: Comment): Promise<boolean> {
  if (!req.remoteUser) {
    return false;
  } else if (comment.HostApplicationId) {
    const hostApplication = await req.loaders.HostApplication.byId.load(comment.HostApplicationId);
    return Boolean(hostApplication && req.remoteUser.isAdmin(hostApplication.HostCollectiveId));
  } else if (comment.ExpenseId) {
    const expense = await req.loaders.Expense.byId.load(comment.ExpenseId);
    if (!expense || !(await isExpenseHostAdmin(req, expense))) {
      return false;
    }

    const visibleSince = await getExpensePrivateNotesVisibleSince(req, expense);
    return !visibleSince || comment.createdAt >= visibleSince;
  } else if (comment.OrderId) {
    const order = await req.loaders.Order.byId.load(comment.OrderId);
    const hostCollectiveId = order && (await getOrderHostCollectiveId(req, order));
    if (!hostCollectiveId || !req.remoteUser.isAdmin(hostCollectiveId)) {
      return false;
    }

    const collective = await req.loaders.Collective.byId.load(order.CollectiveId);
    const visibleSince = await getPrivateNotesVisibleSince(req, collective, hostCollectiveId);
    return !visibleSince || comment.createdAt >= visibleSince;
  } else {
    return false;
  }
}

export async function canSeeComment(req: express.Request, comment: Comment): Promise<boolean> {
  const [entity] = await loadCommentedEntity(comment, req.loaders);
  const error = await getCommentPermissionsError(req, entity, comment.type);
  if (error) {
    return false;
  } else if (comment.type === CommentType.PRIVATE_NOTE) {
    return isPrivateNoteHostAdmin(req, comment);
  } else {
    return true;
  }
}

const loadCommentWithAccounts = (id: number) => {
  return Comment.findByPk(id, {
    include: [
      {
        association: 'collective',
        required: false,
      },
      {
        association: 'fromCollective',
        required: false,
      },
    ],
  });
};

const canEditComment = (remoteUser: User, comment: Comment): boolean => {
  if (remoteUser.id === comment.CreatedByUserId) {
    return true;
  } else if (
    remoteUser.isAdminOfCollective(comment.collective) ||
    remoteUser.isAdminOfCollective(comment.fromCollective)
  ) {
    return true;
  } else if (comment.UpdateId || comment.ConversationId) {
    return remoteUser.isCommunityManager(comment.fromCollective!) || remoteUser.isCommunityManager(comment.collective!);
  } else {
    return false;
  }
};

const EXPENSE_LOCKED_STATUSES = [
  ExpenseStatuses.PROCESSING,
  ExpenseStatuses.PAID,
  ExpenseStatuses.SCHEDULED_FOR_PAYMENT,
];

/**
 * Throws if the comment belongs to an expense that is in a locked status (paid, processing, or scheduled for payment).
 * Fiscal host admins are exempt from this restriction.
 */
async function assertCanEditOrDeleteComment(
  req: express.Request,
  comment: Comment,
  action: 'edit' | 'delete',
): Promise<void> {
  // Private notes
  if (comment.type === CommentType.PRIVATE_NOTE) {
    if (!req.remoteUser) {
      throw new Unauthorized('You need to be logged in to edit or delete this comment');
    } else if (comment.HostApplicationId || comment.ExpenseId || comment.OrderId) {
      if (!(await isPrivateNoteHostAdmin(req, comment))) {
        throw new Unauthorized('You need to be a host admin to edit or delete this comment');
      }
      return;
    } else {
      // Throwing here means we've added privates notes on a new entity type without checking permissions
      throw new Unauthorized('You are not authorized to edit or delete this private note');
    }
  }

  // General case
  if (!canEditComment(req.remoteUser!, comment)) {
    throw new Unauthorized(
      action === 'edit'
        ? 'You must be the author, an admin, or a community manager of this collective to edit this comment'
        : 'You need to be logged in as the author, an admin, a community manager, or as a host to delete this comment',
    );
  }
}

async function assertExpenseIsNotFulfilled(comment: Comment, remoteUser?: User): Promise<void> {
  if (comment.ExpenseId) {
    const expense = await Expense.findByPk(comment.ExpenseId);
    if (expense && EXPENSE_LOCKED_STATUSES.includes(expense.status as ExpenseStatuses)) {
      const hostCollectiveId =
        expense.HostCollectiveId ||
        (await models.Collective.findByPk(expense.CollectiveId).then(c => c?.HostCollectiveId));
      if (hostCollectiveId && remoteUser?.isAdmin(hostCollectiveId)) {
        return;
      }
      throw new ValidationFailed(
        `You cannot edit or delete comments on expenses that are ${lowerCase(expense.status)}`,
      );
    }
  }
}

/**
 *  Edits a comment
 * @param {object} comment - comment to edit
 * @param {object} remoteUser - logged user
 */
async function editComment(commentData: { id: number; html?: string }, req: express.Request): Promise<Comment> {
  mustBeLoggedInTo(req.remoteUser, 'edit this comment');

  const comment = await loadCommentWithAccounts(commentData.id);
  if (!comment) {
    throw new NotFound(`This comment does not exist or has been deleted.`);
  }

  await assertCanEditOrDeleteComment(req, comment, 'edit');

  checkRemoteUserCanUseComment(comment, req);
  await assertExpenseIsNotFulfilled(comment, req.remoteUser);

  // Prepare args and update
  const editableAttributes = ['html'];
  return await comment.update(pick(commentData, editableAttributes));
}

/**
 *  Deletes a comment
 * @param {number} id - comment identifier
 * @param {object} remoteUser - logged user
 */
async function deleteComment(id: number, req: express.Request): Promise<void> {
  mustBeLoggedInTo(req.remoteUser, 'delete this comment');

  const comment = await loadCommentWithAccounts(id);
  if (!comment) {
    throw new NotFound(`This comment does not exist or has been deleted.`);
  }

  await assertCanEditOrDeleteComment(req, comment, 'delete');

  checkRemoteUserCanUseComment(comment, req);
  await assertExpenseIsNotFulfilled(comment, req.remoteUser);

  return comment.destroy();
}

type CommentEntityContext = {
  hostCollectiveId: number | null;
  collectiveId: number | null;
  fromCollectiveId?: number | null;
  submitterUserId?: number | null;
};

function getEntityContext(commentedEntity: CommentableEntity): CommentEntityContext {
  if (commentedEntity instanceof Expense) {
    return {
      hostCollectiveId: commentedEntity.HostCollectiveId ?? commentedEntity.collective?.HostCollectiveId ?? null,
      collectiveId: commentedEntity.CollectiveId,
      fromCollectiveId: commentedEntity.FromCollectiveId,
      submitterUserId: commentedEntity.UserId,
    };
  } else if (commentedEntity instanceof Order) {
    return {
      hostCollectiveId: commentedEntity.collective?.HostCollectiveId ?? null,
      collectiveId: commentedEntity.CollectiveId,
      fromCollectiveId: commentedEntity.FromCollectiveId,
      submitterUserId: commentedEntity.CreatedByUserId,
    };
  } else if (commentedEntity instanceof Conversation) {
    return {
      hostCollectiveId: commentedEntity.collective?.HostCollectiveId ?? null,
      collectiveId: commentedEntity.CollectiveId,
      submitterUserId: commentedEntity.CreatedByUserId,
    };
  } else if (commentedEntity instanceof Update) {
    return {
      hostCollectiveId: commentedEntity.collective?.HostCollectiveId ?? null,
      collectiveId: commentedEntity.CollectiveId,
      submitterUserId: commentedEntity.CreatedByUserId,
    };
  } else if (commentedEntity instanceof HostApplication) {
    return {
      hostCollectiveId: commentedEntity.HostCollectiveId,
      collectiveId: commentedEntity.CollectiveId,
      submitterUserId: commentedEntity.CreatedByUserId,
    };
  }

  return { hostCollectiveId: null, collectiveId: null };
}

function computeMainCommenterRole(remoteUser: User, commentedEntity: CommentableEntity): CommentMainRole {
  const { hostCollectiveId, submitterUserId } = getEntityContext(commentedEntity);

  if (hostCollectiveId && remoteUser.isAdmin(hostCollectiveId)) {
    return CommentMainRole.HOST_ADMIN;
  } else if (commentedEntity.collective && remoteUser.isAdminOfCollective(commentedEntity.collective)) {
    return CommentMainRole.COLLECTIVE_ADMIN;
  } else if (
    (commentedEntity instanceof Expense || commentedEntity instanceof Order) &&
    commentedEntity.fromCollective &&
    remoteUser.isAdminOfCollective(commentedEntity.fromCollective)
  ) {
    return CommentMainRole.FROM_COLLECTIVE_ADMIN;
  } else if (submitterUserId && remoteUser.id === submitterUserId) {
    return CommentMainRole.SUBMITTER;
  } else if (commentedEntity.collective && remoteUser.hasRole([MemberRoles.BACKER], commentedEntity.collective.id)) {
    return CommentMainRole.BACKER;
  } else {
    return CommentMainRole.PUBLIC;
  }
}

async function createComment(commentData: CreateCommentData, req: express.Request): Promise<Comment> {
  const { remoteUser } = req;
  mustBeLoggedInTo(remoteUser, 'create a comment');

  checkRemoteUserCanUseComment(commentData as Comment, req);

  if (!commentData.html) {
    throw new ValidationFailed('Comment is empty');
  }

  const { ConversationId, ExpenseId, UpdateId, OrderId, HostApplicationId, html, type } = commentData;

  // Ensure at least (and only) one entity to comment is specified
  if ([ConversationId, ExpenseId, UpdateId, OrderId, HostApplicationId].filter(Boolean).length !== 1) {
    throw new ValidationFailed('You must specify one entity to comment');
  }

  // Load entity and its collective id
  const [commentedEntity, activityType, activityData] = await loadCommentedEntity(commentData, req.loaders);
  if (!commentedEntity) {
    throw new ValidationFailed("The item you're trying to comment doesn't exist or has been deleted.");
  }

  // Check for permissions
  const error = await getCommentPermissionsError(req, commentedEntity, type);
  if (error) {
    throw error;
  }

  // Private notes are only allowed on expenses, orders and host applications
  if (
    type === CommentType.PRIVATE_NOTE &&
    !(
      commentedEntity instanceof Expense ||
      commentedEntity instanceof Order ||
      commentedEntity instanceof HostApplication
    )
  ) {
    throw new ValidationFailed(
      `Private notes are not allowed on ${commentedEntity instanceof Update ? 'updates' : 'conversations'}`,
    );
  }

  // Create comment
  const mainCommenterRole = computeMainCommenterRole(remoteUser!, commentedEntity);

  const comment = await sequelize.transaction(async transaction => {
    const comment = await Comment.create(
      {
        CreatedByUserId: remoteUser!.id,
        FromCollectiveId: remoteUser!.CollectiveId,
        CollectiveId: commentedEntity.collective!.id,
        ExpenseId,
        UpdateId,
        ConversationId,
        HostApplicationId,
        OrderId,
        html, // HTML is sanitized at the model level, no need to do it here
        type,
        mainCommenterRole,
      },
      {
        transaction,
      },
    );

    // Create activity
    await models.Activity.create(
      {
        type: activityType,
        UserId: comment.CreatedByUserId,
        CollectiveId: comment.CollectiveId,
        FromCollectiveId: comment.FromCollectiveId,
        HostCollectiveId:
          commentedEntity instanceof HostApplication
            ? commentedEntity.HostCollectiveId
            : commentedEntity.collective!.approvedAt
              ? commentedEntity.collective!.HostCollectiveId
              : null,
        ExpenseId: comment.ExpenseId,
        OrderId: comment.OrderId,
        data: {
          CommentId: comment.id,
          comment: {
            id: comment.id,
            html: comment.html,
            type: comment.type,
            publicId: comment.publicId,
            mainCommenterRole: comment.mainCommenterRole,
          },
          FromCollectiveId: comment.FromCollectiveId,
          ExpenseId: comment.ExpenseId,
          UpdateId: comment.UpdateId,
          OrderId: comment.OrderId,
          ConversationId: comment.ConversationId,
          HostApplicationId: comment.HostApplicationId,
          ...activityData,
        },
      },
      {
        transaction,
      },
    );

    return comment;
  });

  if (ConversationId) {
    // Async and out of the transaction - we don't care if this fails
    models.ConversationFollower.follow(remoteUser!.id, ConversationId).catch((error: Error) => {
      reportErrorToSentry(error, { req });
    });
  }

  return comment;
}

// The resolvers below return `null` for a profile that the user cannot see, rather than throwing, to still return
// the other comments of the thread.
async function collectiveResolver({ CollectiveId }: { CollectiveId: number }, _: unknown, req: express.Request) {
  const collective = await req.loaders.Collective.byId.load(CollectiveId);
  return (await canSeePrivateAccount(req, collective)) ? collective : null;
}

async function fromCollectiveResolver(
  { FromCollectiveId }: { FromCollectiveId: number },
  _: unknown,
  req: express.Request,
) {
  const fromCollective = await req.loaders.Collective.byId.load(FromCollectiveId);
  return (await canSeePrivateAccount(req, fromCollective)) ? fromCollective : null;
}

export { editComment, deleteComment, createComment, collectiveResolver, fromCollectiveResolver };
