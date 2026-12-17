import config from 'config';
import debugLib from 'debug';
import { cloneDeep, compact, get, uniq } from 'lodash';
import type { SendMailOptions } from 'nodemailer';
import PQueue from 'p-queue';

import { roles } from '../../constants';
import ActivityTypes, { TransactionalActivities } from '../../constants/activities';
import Channels from '../../constants/channels';
import { CollectiveType } from '../../constants/collectives';
import ExpenseType from '../../constants/expense-type';
import PlatformConstants from '../../constants/platform';
import MemberRoles from '../../constants/roles';
import { TransactionKind } from '../../constants/transaction-kind';
import { TransactionTypes } from '../../constants/transactions';
import models, { Activity, Collective } from '../../models';
import { CommentType } from '../../models/Comment';
import { ExpenseStatus } from '../../models/Expense';
import { PayoutMethodTypes } from '../../models/PayoutMethod';
import User from '../../models/User';
import emailLib from '../email';
import logger from '../logger';
import { getTransactionPdf } from '../pdf';
import { reportErrorToSentry, reportMessageToSentry } from '../sentry';
import { toIsoDateStr } from '../utils';

import type { TypedActivity } from './typed-activity';
import { replaceVideosByImagePreviews } from './utils';

const debug = debugLib('notifications');

const VENDOR_SUBSCRIBED_ACTIVITIES = [ActivityTypes.ORDER_PROCESSED];

/** The activity to notify about: a full `Activity` or a partial one, but it always has a type */
type NotifiableActivity = Partial<Activity> & { type: ActivityTypes };

type NotifySubscribersOptions = {
  attachments?: NonNullable<SendMailOptions['attachments']>;
  bcc?: string;
  cc?: string;
  collective?: Collective | null;
  exclude?: Array<number | null>;
  from?: string;
  replyTo?: string;
  sendEvenIfNotProduction?: boolean;
  template?: string;
  to?: string;
  unsubscribed?: Array<User>;
  customEmailHeaders?: Record<string, string>;
};

export const notify = {
  /** Notifies a single user based on Activity.UserId, User instance or User id */
  async user(
    activity: NotifiableActivity,
    options?: NotifySubscribersOptions & {
      user?: User | null;
      userId?: number;
      /** If true, will not check if the user is unsubscribed. Only use this if you've already checked it before. */
      skipUnsubscribedCheck?: boolean;
    },
  ) {
    const userId = options?.user?.id || options?.userId || activity.UserId || undefined;
    const user = options?.user || (await models.User.findByPk(userId, { include: [{ association: 'collective' }] }));
    if (!user) {
      const activityDescription = `${activity.type} #${activity.id}`;
      logger.error(`No user found for email notification: ${activityDescription} (${JSON.stringify(options)})`);
      reportMessageToSentry('No user found for email notification', {
        severity: 'warning',
        extra: { activity: activityDescription, options },
      });
      return;
    }

    if (!options?.skipUnsubscribedCheck) {
      const unsubscribed = await models.Notification.getUnsubscribers({
        type: activity.type,
        UserId: user.id,
        CollectiveId: options?.collective?.id || activity.CollectiveId,
        channel: Channels.EMAIL,
        attributes: ['id'],
      });

      if (unsubscribed.length > 0) {
        return;
      }
    }

    const isTransactional = TransactionalActivities.includes(activity.type);
    const emailData = cloneDeep(activity.data || {});
    debug('notifying.user', user.id, user.email, activity.type);

    // Add recipient name to data
    if (!emailData.recipientName) {
      user.collective = user.collective || (await user.getCollective());
      if (user.collective) {
        emailData.recipientCollective = user.collective.info;
        emailData.recipientName = user.collective.name || user.collective.legalName;
      }
    }

    return emailLib.send(options?.template || activity.type, options?.to || user.email, emailData, {
      ...options,
      isTransactional,
      // Subscriptions were checked above (or by `notify.users`) for the actual recipient
      skipNotificationActiveCheck: true,
    });
  },

  async users(
    users: Array<User | number | null | undefined>,
    activity: NotifiableActivity,
    options?: NotifySubscribersOptions,
  ): Promise<number[]> {
    const cleanUsersArray = compact(users); // Remove any possible null or empty user in the array
    if (cleanUsersArray.length === 0) {
      return [];
    }

    const unsubscribed = await models.Notification.getUnsubscribers({
      type: activity.type,
      CollectiveId: options?.collective?.id || activity.CollectiveId,
      channel: Channels.EMAIL,
      UserId: uniq(cleanUsersArray.map(u => (typeof u === 'number' ? u : u.id))),
      attributes: ['id'],
    });

    const notifiedUserIds: number[] = [];
    if (process.env.ONLY) {
      debug('ONLY set to ', process.env.ONLY, ' => skipping subscribers');
      const isTransactional = TransactionalActivities.includes(activity.type);
      await emailLib.send(options?.template || activity.type, process.env.ONLY, activity.data || {}, {
        ...options,
        isTransactional,
      });
    } else {
      const queue = new PQueue({ concurrency: 50 });
      for (const userOrUserId of cleanUsersArray) {
        const isUserId = typeof userOrUserId === 'number';
        const [userId, user] = isUserId ? [userOrUserId, null] : [userOrUserId.id, userOrUserId];
        if (
          !unsubscribed.some(unsubscribedUser => unsubscribedUser.id === userId) && // Unsubscribed
          !options?.exclude?.includes(userId) // Explicitly excluded
        ) {
          notifiedUserIds.push(userId);
          queue.add(() => notify.user(activity, { ...options, skipUnsubscribedCheck: true, userId, user }));
        }
      }

      await queue.onIdle();
    }

    return notifiedUserIds;
  },

  /**
   * Notifies admins of Collective based on activity.CollectiveId, options.collective or options.collectiveId.
   * Alternatively, other roles can also be notified using options.role.
   * @returns The list of user IDs notified (excluding unsubscribed and explicitly excluded users)
   */
  async collective(
    activity: NotifiableActivity,
    options?: NotifySubscribersOptions & {
      collective?: Collective | null;
      collectiveId?: number;
      role?: Array<roles>;
    },
  ): Promise<number[]> {
    const collectiveId = options?.collectiveId || activity.CollectiveId || undefined;
    const collective = options?.collective || (await models.Collective.findByPk(collectiveId));
    const isVendor = collective?.type === CollectiveType.VENDOR;
    if (isVendor && VENDOR_SUBSCRIBED_ACTIVITIES.includes(activity.type)) {
      // Notify the vendor, prioritizing the contact information used on the pending contribution data
      const email = activity.data?.fromAccountInfo?.email || collective?.data?.vendorInfo?.contact?.email;
      if (email) {
        await emailLib.send(options?.template || activity.type, email, activity.data || {}, options);
      }
      return [];
    }

    const role = options?.role || [roles.ADMIN];
    if (!collective) {
      throw new Error(`notify.collective can't notify ${activity.type}: no collective found with id ${collectiveId}`);
    }

    const isNonIncognitoUser = collective.type === CollectiveType.USER && !collective.isIncognito;
    const users = isNonIncognitoUser
      ? [await collective.getUser()]
      : await collective.getMembersUsers({
          CollectiveId: collective.ParentCollectiveId ? [collective.ParentCollectiveId, collective.id] : collective.id,
          role,
          // Load the users' profiles in the same query: `notify.user` needs them for the recipient name, and would
          // otherwise fetch them one by one
          collectiveAttributes: null,
        });

    return notify.users(users, activity, { ...options, collective });
  },
};

const populateCommentActivity = async (
  activity: TypedActivity<
    | ActivityTypes.CONVERSATION_COMMENT_CREATED
    | ActivityTypes.UPDATE_COMMENT_CREATED
    | ActivityTypes.EXPENSE_COMMENT_CREATED
  >,
) => {
  const collective = (await models.Collective.findByPk(activity.CollectiveId))!;
  activity.data.collective = collective.info;
  const fromCollective = (await models.Collective.findByPk(activity.FromCollectiveId))!;
  activity.data.fromCollective = fromCollective.info;

  return { collective, fromCollective };
};

export const notifyByEmail = async (createdActivity: Activity) => {
  // An activity is dispatched right after its creation (or re-sent by a script), so it has what its creation site set:
  // see `TypedActivity`
  const activity = createdActivity as TypedActivity;
  debug('notifyByEmail', activity.type);
  switch (activity.type) {
    case ActivityTypes.COLLECTIVE_EXPENSE_CREATED:
    case ActivityTypes.COLLECTIVE_EXPENSE_RE_APPROVAL_REQUESTED:
    case ActivityTypes.COLLECTIVE_FROZEN:
    case ActivityTypes.COLLECTIVE_UNFROZEN:
    case ActivityTypes.PAYMENT_CREDITCARD_EXPIRING:
    case ActivityTypes.ORDER_PENDING_CREATED:
    case ActivityTypes.CONNECTED_ACCOUNT_REMOVED:
      await notify.collective(activity);
      break;

    case ActivityTypes.COLLECTIVE_UNHOSTED: {
      const host = activity.data.host?.id && (await models.Collective.findByPk(activity.data.host.id));
      await notify.collective(activity, {
        replyTo: host?.data?.replyToEmail || 'support@opencollective.com',
      });
      break;
    }

    case ActivityTypes.OAUTH_APPLICATION_AUTHORIZED:
    case ActivityTypes.ORGANIZATION_COLLECTIVE_CREATED:
    case ActivityTypes.EXPORT_REQUEST_COMPLETED:
    case ActivityTypes.EXPORT_REQUEST_FAILED:
      await notify.user(activity);
      break;

    case ActivityTypes.PLATFORM_SUBSCRIPTION_UPDATED:
      await notify.collective(activity);
      break;

    case ActivityTypes.TAXFORM_INVALIDATED:
      await notify.collective(activity);
      break;

    case ActivityTypes.COLLECTIVE_EXPENSE_MISSING_RECEIPT:
    case ActivityTypes.COLLECTIVE_VIRTUAL_CARD_ADDED:
    case ActivityTypes.COLLECTIVE_VIRTUAL_CARD_MISSING_RECEIPTS:
      await notify.collective(activity);
      break;

    case ActivityTypes.ORDER_PENDING:
    case ActivityTypes.ORDER_PROCESSING:
    case ActivityTypes.ORDER_PAYMENT_FAILED:
      await notify.user(activity, {
        from: emailLib.generateFromEmailHeader(activity.data.collective.name),
      });
      break;

    case ActivityTypes.COLLECTIVE_MEMBER_INVITED:
      await notify.collective(activity, {
        template: 'member.invitation',
        collectiveId: activity.data.memberCollective.id,
      });
      break;

    case ActivityTypes.VIRTUAL_CARD_CHARGE_DECLINED:
      if (activity.UserId) {
        await notify.user(activity);
      } else {
        await notify.collective(activity);
      }
      break;

    case ActivityTypes.SUBSCRIPTION_CANCELED:
      // When the cancel happens as part of a host-driven refund flow, the
      // CONTRIBUTION_REFUNDED email already covers the cancellation, so we skip
      // this one to avoid sending the contributor multiple emails for what they
      // perceive as a single action.
      if (activity.data?.hostAction?.refund) {
        break;
      }
      await notify.collective(activity, { collectiveId: activity.FromCollectiveId });
      break;

    case ActivityTypes.CONTRIBUTION_REFUNDED:
      await notify.collective(activity, { collectiveId: activity.FromCollectiveId });
      break;

    case ActivityTypes.SUBSCRIPTION_PAUSED:
    case ActivityTypes.SUBSCRIPTION_READY_TO_BE_RESUMED:
      await notify.collective(activity, { collectiveId: activity.FromCollectiveId });
      break;

    case ActivityTypes.COLLECTIVE_MEMBER_CREATED:
      await notify.collective(activity, { collectiveId: activity.data.collective.id });
      break;

    case ActivityTypes.COLLECTIVE_CONTACT:
      await notify.collective(activity, { replyTo: activity.data.user.email });
      break;

    // Custom Notification Logic
    case ActivityTypes.TICKET_CONFIRMED: {
      const user = (await models.User.findByPk(activity.UserId ?? undefined))!;
      const event = (await models.Collective.findByPk(activity.data.EventCollectiveId, {
        include: [{ association: 'location' }],
      }))!;
      const parentCollective = (await event.getParentCollective())!;
      const ics = await event.getICS();
      const options: { attachments: Array<{ filename: string; content: string | Buffer }>; from: string } = {
        attachments: [{ filename: `${event.slug}.ics`, content: ics }],
        from: emailLib.generateFromEmailHeader(parentCollective.name),
      };

      const transaction = await models.Transaction.findOne({
        where: { OrderId: activity.data.order!.id, type: TransactionTypes.CREDIT, kind: TransactionKind.CONTRIBUTION },
      });

      if (transaction) {
        const transactionPdf = await getTransactionPdf(transaction, user);
        if (transactionPdf) {
          const createdAtString = toIsoDateStr(transaction.createdAt ? new Date(transaction.createdAt) : new Date());
          options.attachments.push({
            filename: `transaction_${event.slug}_${createdAtString}_${transaction.uuid}.pdf`,
            content: transactionPdf,
          });
          activity.data.transactionPdf = true;
        }

        if (transaction.hasPlatformTip()) {
          const platformTipTransaction = await transaction.getPlatformTipTransaction();

          if (platformTipTransaction) {
            const platformTipPdf = await getTransactionPdf(platformTipTransaction, user);

            if (platformTipPdf) {
              const createdAtString = toIsoDateStr(
                platformTipTransaction.createdAt ? new Date(platformTipTransaction.createdAt) : new Date(),
              );
              options.attachments.push({
                filename: `transaction_opencollective_${createdAtString}_${platformTipTransaction.uuid}.pdf`,
                content: platformTipPdf,
              });
              activity.data.platformTipPdf = true;
            }
          }
        }
      }
      activity.data.event = { ...event.info, location: event.location };
      activity.data.isOffline = event.location?.name !== 'Online';
      activity.data.collective = parentCollective.info;
      await notify.user(activity, { ...options, userId: user.id });
      break;
    }

    case ActivityTypes.COLLECTIVE_UPDATE_PUBLISHED: {
      // Never notify for certain updates (changelog, coming from OC Inc, etc)
      const update = await models.Update.findByPk(activity.data.update.id);
      if (!update?.shouldNotify()) {
        return;
      }

      // Load associated data
      const collective = (await models.Collective.findByPk(activity.data.collective.id))!;
      activity.data.fromCollective = (await models.Collective.findByPk(activity.data.fromCollective!.id))?.info;
      activity.data.collective = collective.info;
      activity.data.fromEmail = emailLib.generateFromEmailHeader(activity.data.collective.name);
      activity.CollectiveId = collective.id;
      activity.data.update.html = replaceVideosByImagePreviews(activity.data.update.html!);

      // Updates can have many subscribers (e.g. OSC has 6000+). We only load the ID and defer the rest to the email functions.
      const usersIdsToNotify = await update.getUsersIdsToNotify();
      const emailOpts = { from: activity.data.fromEmail };
      await notify.users(usersIdsToNotify, activity, emailOpts);
      break;
    }

    case ActivityTypes.COLLECTIVE_CONVERSATION_CREATED:
      activity.data.collective = await models.Collective.findByPk(activity.data.conversation.CollectiveId);
      activity.data.fromCollective = await models.Collective.findByPk(activity.data.conversation.FromCollectiveId);
      activity.data.rootComment = await models.Comment.findByPk(activity.data.conversation.RootCommentId ?? undefined);
      activity.data.collective = activity.data.collective?.info;
      activity.data.fromCollective = activity.data.fromCollective?.info;
      activity.data.rootComment = activity.data.rootComment?.info;
      await notify.collective(activity, { exclude: [activity.UserId] });
      break;

    case ActivityTypes.CONVERSATION_COMMENT_CREATED: {
      const { collective: commentCollective } = await populateCommentActivity(activity);
      const conversation = (await models.Conversation.findByPk(activity.data.ConversationId ?? undefined))!;
      activity.data.conversation = conversation.info;
      activity.data.UserId = get(activity.data.conversation, 'CreatedByUserId');
      activity.data.path = `/${commentCollective.slug}/conversations/${activity.data.conversation.slug}-${activity.data.conversation.hashId}`;

      // Skip root comment as the notification is covered by the "New conversation" email
      if (conversation.RootCommentId === activity.data.comment.id) {
        return;
      }

      const usersToNotify: Array<User> = await conversation.getUsersFollowing();
      notify.users(usersToNotify, activity, {
        from: config.email.noReply,
        exclude: [activity.UserId], // Don't notify the person who commented
      });
      break;
    }

    case ActivityTypes.UPDATE_COMMENT_CREATED: {
      const { collective: commentCollective } = await populateCommentActivity(activity);
      activity.data.update = await models.Update.findByPk(activity.data.UpdateId ?? undefined);
      activity.data.update = activity.data.update.info;
      activity.data.UserId = activity.data.update.CreatedByUserId;
      activity.data.path = `/${commentCollective.slug}/updates/${activity.data.update.slug}`;

      // Notify the admins of the collective
      await notify.collective(activity, {
        from: config.email.noReply,
        exclude: [activity.UserId], // Don't notify the person who commented
      });
      break;
    }

    case ActivityTypes.EXPENSE_COMMENT_CREATED: {
      const notifyHostAdminsOnly = activity.data.comment.type === CommentType.PRIVATE_NOTE;
      const { collective } = await populateCommentActivity(activity);
      const HostCollectiveId = await collective.getHostCollectiveId();
      const payeeCollectiveId = activity.data.expense?.FromCollectiveId;
      const payee = payeeCollectiveId ? await models.Collective.findByPk(payeeCollectiveId) : null;
      if (HostCollectiveId) {
        const hostCollective = (await models.Collective.findByPk(HostCollectiveId))!;
        activity.data.hostCollective = hostCollective.info;
      }
      if (collective.ParentCollectiveId) {
        const parentCollective = (await models.Collective.findByPk(collective.ParentCollectiveId))!;
        activity.data.parentCollective = parentCollective.info;
      }
      if (payee) {
        activity.data.payee = payee?.info;
      }
      const expense = (await models.Expense.findByPk(activity.ExpenseId ?? undefined, {
        include: [{ association: 'fromCollective' }],
      }))!;
      activity.data.expense = expense.info;
      activity.data.UserId = expense.UserId;
      activity.data.path = activity.data.expense.publicId
        ? `/permalink/${activity.data.expense.publicId}`
        : `/${collective.slug}/expenses/${activity.data.expense.id}`;

      const customEmailHeaders = {
        'x-opencollective-expense-status': activity.data.expense.status!,
      };

      // Notify the admins of the host (if any)
      const notifiedUserIds: Set<number> = new Set();
      if (HostCollectiveId) {
        const host = await models.Collective.findByPk(HostCollectiveId);
        if (host) {
          const activityForHost = cloneDeep(activity);
          activityForHost.data.recipientName = host.name || host.slug;
          const notifiedHostAdminsUserIds = await notify.collective(activityForHost, {
            from: config.email.noReply,
            collectiveId: HostCollectiveId,
            exclude: [activityForHost.UserId, activityForHost.data.UserId], // Don't notify the person who commented nor the expense author
            customEmailHeaders,
          });
          notifiedHostAdminsUserIds.forEach(userId => notifiedUserIds.add(userId));
        }
      }

      if (!notifyHostAdminsOnly) {
        // Notify the admins of the collective
        const activityForCollective = cloneDeep(activity);
        activityForCollective.data.recipientName = collective.name || collective.slug;
        const notifiedCollectiveAdminsUserIds = await notify.collective(activityForCollective, {
          from: config.email.noReply,
          // Don't notify the person who commented, the expense author, nor the host admins notified above
          exclude: [activity.UserId, activity.data.UserId, ...notifiedUserIds],
          customEmailHeaders,
        });
        notifiedCollectiveAdminsUserIds.forEach(userId => notifiedUserIds.add(userId));

        // Notify the author of the expense
        if (activity.UserId !== activity.data.UserId) {
          await notify.user(activity, {
            userId: activity.data.UserId,
            from: config.email.noReply,
            customEmailHeaders,
          });
          notifiedUserIds.add(activity.data.UserId);
        }

        // Notify the payee
        if (
          payee &&
          payee.type === CollectiveType.USER &&
          payeeCollectiveId !== activity.FromCollectiveId // Payee is not the commenter
        ) {
          const user = await payee.getUser();
          // Make sure payee hasn't been notified as part of other roles
          if (user && !notifiedUserIds.has(user.id)) {
            await notify.user(activity, {
              user,
              from: config.email.noReply,
              customEmailHeaders,
            });
          }
        }
      }

      break;
    }

    case ActivityTypes.COLLECTIVE_EXPENSE_APPROVED:
      activity.data.expense.payoutMethodLabel = models.PayoutMethod.getLabel(activity.data.payoutMethod);
      await notify.user(activity, { from: config.email.noReply, userId: activity.data.expense.UserId });
      // We only notify the admins of the host if the collective is active (ie. has been approved by the host)
      if (get(activity, 'data.host.id') && get(activity, 'data.collective.isActive')) {
        await notify.collective(activity, {
          template: 'collective.expense.approved.for.host',
          collectiveId: activity.data.host!.id,
        });
      }
      break;

    case ActivityTypes.COLLECTIVE_EXPENSE_UPDATED:
      if (activity.data.notifyCollective) {
        await notify.collective(activity);
      }

      if (activity.data.expense.status === ExpenseStatus.DRAFT) {
        const expenseUpdatedTemplateForInvitee = 'collective.expense.draft.updated.to.invitee';
        if (activity.data.payee?.email) {
          await emailLib.send(expenseUpdatedTemplateForInvitee, activity.data.payee.email, activity.data);
        } else if (activity.data.payee?.id) {
          await notify.collective(activity, {
            collectiveId: activity.data.payee!.id,
            template: expenseUpdatedTemplateForInvitee,
          });
        } else if (activity.data.payee?.slug) {
          const collective = await models.Collective.findBySlug(activity.data.payee.slug);
          await notify.collective(activity, { collective, template: expenseUpdatedTemplateForInvitee });
        }
      }
      break;

    case ActivityTypes.COLLECTIVE_EXPENSE_INVITE_DECLINED:
      break;

    case ActivityTypes.COLLECTIVE_EXPENSE_REJECTED:
      await notify.user(activity, {
        from: config.email.noReply,
        userId: activity.data.expense.UserId,
      });
      break;

    case ActivityTypes.COLLECTIVE_EXPENSE_PAID:
      activity.data.expense.payoutMethodLabel = models.PayoutMethod.getLabel(activity.data.payoutMethod);

      // Use dedicated template for platform billing expenses
      if (activity.data.expense.type === ExpenseType.PLATFORM_BILLING) {
        // Send platform billing payment confirmation to organization admins
        await notify.collective(activity, {
          template: 'platform.billing.payment.confirmation',
        });
      } else {
        // Standard expense payment notification to the expense submitter
        await notify.user(activity, {
          from: config.email.noReply,
          userId: activity.data.expense.UserId,
        });
        if (get(activity, 'data.host.id')) {
          await notify.collective(activity, {
            collectiveId: activity.data.host!.id,
            template: 'collective.expense.paid.for.host',
          });
        }
      }
      break;

    case ActivityTypes.COLLECTIVE_EXPENSE_SCHEDULED_FOR_PAYMENT:
      // PayPal payouts are sent by the hourly cron without anyone else involved: let the other host admins know, so
      // that they can unschedule one they did not expect before it goes out
      if (activity.data.payoutMethod?.type === PayoutMethodTypes.PAYPAL && get(activity, 'data.host.id')) {
        const template = 'collective.expense.scheduledForPayment.for.host';
        const host = await models.Collective.findByPk(activity.data.host!.id);
        const admins = host ? await host.getMembersUsers({ role: [roles.ADMIN] }) : [];
        // A security alert: it does not follow the admins' settings for expense notifications, only its own
        // unsubscribe link
        const unsubscribed = await models.Notification.findAll({
          attributes: ['UserId'],
          where: {
            type: template,
            channel: Channels.EMAIL,
            active: false,
            CollectiveId: host?.id ?? null,
            UserId: admins.map(admin => admin.id),
          },
        });
        const unsubscribedUserIds = unsubscribed.map(notification => notification.UserId);
        const recipients = admins.filter(user => user.id !== activity.UserId && !unsubscribedUserIds.includes(user.id));
        // Each admin is sent the alert on their own: an address the mail provider rejects must not stop the others
        const results = await Promise.allSettled(
          recipients.map(user =>
            notify.user(activity, { user, collective: host, template, skipUnsubscribedCheck: true }),
          ),
        );
        results.forEach((result, idx) => {
          if (result.status === 'rejected') {
            logger.error(
              `Could not send the scheduled PayPal payout alert to user ${recipients[idx].id}: ${result.reason?.message}`,
            );
            reportErrorToSentry(result.reason, { extra: { activityId: activity.id, UserId: recipients[idx].id } });
          }
        });
      }
      break;

    case ActivityTypes.COLLECTIVE_EXPENSE_ERROR:
      await notify.user(activity, {
        from: config.email.noReply,
        userId: activity.data.expense.UserId,
      });
      if (get(activity, 'data.host.id')) {
        await notify.collective(activity, {
          collectiveId: activity.data.host!.id,
          template: 'collective.expense.error.for.host',
        });
      }
      break;

    case ActivityTypes.COLLECTIVE_EXPENSE_PROCESSING:
      await notify.user(activity, { from: config.email.noReply, userId: activity.data.expense.UserId });
      break;

    case ActivityTypes.COLLECTIVE_APPROVED: {
      const host = activity.data.host?.id && (await models.Collective.findByPk(activity.data.host.id));
      await notify.collective(activity, {
        collectiveId: activity.CollectiveId,
        replyTo: host?.data?.replyToEmail || undefined,
      });
      break;
    }

    case ActivityTypes.COLLECTIVE_REJECTED: {
      // Funds MVP
      if (get(activity, 'data.collective.type') === 'FUND' || get(activity, 'data.collective.settings.fund') === true) {
        break;
      }
      const host = activity.data.host?.id && (await models.Collective.findByPk(activity.data.host.id));
      await notify.collective(activity, {
        collectiveId: activity.CollectiveId,
        template: 'collective.rejected',
        replyTo: host?.data?.replyToEmail || undefined,
      });
      break;
    }

    case ActivityTypes.HOST_APPLICATION_COMMENT_CREATED: {
      const isCommentFromHostAdmin = await models.Member.findOne({
        attributes: ['id'],
        where: {
          role: MemberRoles.ADMIN,
          CollectiveId: activity.HostCollectiveId!,
          MemberCollectiveId: activity.FromCollectiveId,
        },
      });
      const isPrivateNote = activity.data.comment.type === CommentType.PRIVATE_NOTE;

      if (isCommentFromHostAdmin && !isPrivateNote) {
        const host = activity.data.host?.id && (await models.Collective.findByPk(activity.data.host.id));
        await notify.collective(activity, {
          replyTo: host?.data?.replyToEmail || undefined,
        });
      } else {
        await notify.collective(activity, {
          collectiveId: activity.data.host!.id,
          exclude: [activity.UserId],
          template: 'host.application.comment.created.host',
        });
      }

      break;
    }
    case ActivityTypes.COLLECTIVE_APPLY:
      await notify.collective(activity, {
        collectiveId: activity.data.host!.id,
        template: 'collective.apply.for.host',
        replyTo: activity.data.user.email,
      });

      // Funds MVP, we assume the info is already sent in COLLECTIVE_CREATED
      if (get(activity, 'data.collective.type') === 'FUND' || get(activity, 'data.collective.settings.fund') === true) {
        break;
      }

      await notify.collective(activity, {
        collectiveId: activity.data.collective.id,
        from: `no-reply@opencollective.com`,
      });
      break;

    case ActivityTypes.COLLECTIVE_CREATED:
      // Disable for OSC and the-social-change-nest, as they're sending `collective.approved.{host}`
      // templates instead of `collective.created`.
      if (
        get(activity, 'data.host.slug') === 'the-social-change-nest' ||
        get(activity, 'data.host.id') === PlatformConstants.FiscalHostOSCCollectiveId
      ) {
        break;
      } else if (!['COLLECTIVE', 'FUND'].includes(activity.data.collective.type ?? '')) {
        break;
      }

      // Normal case
      await notify.collective(activity, { collectiveId: activity.data.collective.id });
      break;

    case ActivityTypes.ACTIVATED_MONEY_MANAGEMENT:
      await notify.collective(activity, {
        collectiveId: activity.data.collective.id,
        template: 'activated.moneyManagement',
      });
      break;

    case ActivityTypes.DEACTIVATED_MONEY_MANAGEMENT:
      await notify.collective(activity, {
        collectiveId: activity.data.collective.id,
        template: 'deactivated.moneyManagement',
      });
      break;

    case ActivityTypes.ACTIVATED_HOSTING:
      await notify.collective(activity, {
        collectiveId: activity.data.collective.id,
        template: 'activated.hosting',
      });
      break;

    case ActivityTypes.DEACTIVATED_HOSTING:
      await notify.collective(activity, {
        collectiveId: activity.data.collective.id,
        template: 'deactivated.hosting',
      });
      break;

    case ActivityTypes.COLLECTIVE_EXPENSE_INVITE_DRAFTED:
      // New User
      if (activity.data.payee?.email) {
        const collectiveId = activity.data.user?.id; // TODO: It's confusing that we store a collective ID in `data.user.id`, should rather be a User id
        const sender = collectiveId && (await models.User.findOne({ where: { CollectiveId: collectiveId } }));
        await emailLib.send(activity.type, activity.data.payee.email, activity.data, {
          replyTo: sender?.email,
        });
      } else if (activity.data.payee!.id || activity.data.payee!.slug) {
        const payee = (
          activity.data.payee!.id
            ? await models.Collective.findByPk(activity.data.payee!.id)
            : await models.Collective.findBySlug(activity.data.payee!.slug!)
        )!;

        // If the payee is hosted by a different host, we need to notify the host admins as they're the ones setting the payout method
        if (payee.HostCollectiveId && payee.approvedAt && payee.HostCollectiveId !== activity.HostCollectiveId) {
          activity.data.isCrossHostExpense = true;
          activity.data.payee = payee.info;
          const payeeHost = await models.Collective.findByPk(payee.HostCollectiveId);
          await notify.collective(activity, { collective: payeeHost });
        } else {
          await notify.collective(activity, { collective: payee });
        }
      }

      break;

    case ActivityTypes.COLLECTIVE_EXPENSE_RECURRING_DRAFTED:
      await notify.collective(activity, {
        collectiveId: activity.data.payee!.id,
      });
      break;

    case ActivityTypes.COLLECTIVE_EXPENSE_MARKED_AS_INCOMPLETE:
      await notify.collective(activity, {
        collectiveId: activity.data.fromCollective.id,
      });
      break;

    case ActivityTypes.COLLECTIVE_VIRTUAL_CARD_SUSPENDED:
    case ActivityTypes.COLLECTIVE_VIRTUAL_CARD_SUSPENDED_DUE_TO_INACTIVITY:
    case ActivityTypes.COLLECTIVE_VIRTUAL_CARD_DELETED:
      await notify.collective(activity, {
        collectiveId: activity.data.collective.id,
      });
      await notify.collective(activity, {
        collectiveId: activity.data.host!.id,
      });
      break;

    case ActivityTypes.VIRTUAL_CARD_REQUESTED:
      await notify.collective(activity, {
        collectiveId: activity.data.host!.id,
        template: 'virtualcard.requested',
        replyTo: activity.data.user.email,
      });
      break;

    case ActivityTypes.COLLECTIVE_VIRTUAL_CARD_REQUEST_APPROVED:
    case ActivityTypes.COLLECTIVE_VIRTUAL_CARD_REQUEST_REJECTED:
      await notify.collective(activity);
      break;

    case ActivityTypes.VIRTUAL_CARD_PURCHASE:
      await notify.collective(activity);
      break;

    case ActivityTypes.CONTRIBUTION_REJECTED:
      await notify.collective(activity, {
        collectiveId: activity.data.fromCollective.id,
      });
      break;

    case ActivityTypes.ORDER_PENDING_RECEIVED:
      if (activity.data?.isPendingContribution) {
        if (activity.data?.fromAccountInfo?.email) {
          await emailLib.send(activity.type, activity.data.fromAccountInfo.email, activity.data);
        }
        await notify.collective(activity);
      }
      break;

    case ActivityTypes.ORDER_PENDING_CONTRIBUTION_NEW:
    case ActivityTypes.ORDER_PENDING_CONTRIBUTION_REMINDER:
      await notify.collective(activity, {
        collectiveId: activity.data.host!.id,
        replyTo: activity.data.replyTo,
      });
      break;

    case ActivityTypes.PAYMENT_FAILED:
    case ActivityTypes.PAYMENT_CREDITCARD_CONFIRMATION:
    case ActivityTypes.ORDER_CANCELED_ARCHIVED_COLLECTIVE: {
      const { fromCollective, collective } = activity.data;
      await notify.collective(activity, {
        collectiveId: fromCollective.id,
        from: emailLib.generateFromEmailHeader(collective.name),
      });
      break;
    }

    default:
      break;
  }
};
