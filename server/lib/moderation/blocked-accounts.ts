import type express from 'express';
import { compact, uniq, uniqBy } from 'lodash';
import type { Transaction } from 'sequelize';

import ActivityTypes from '../../constants/activities';
import { CollectiveType } from '../../constants/collectives';
import roles from '../../constants/roles';
import { isRemoteUserRoot } from '../../graphql/common/scope-check';
import { Forbidden, ValidationFailed } from '../../graphql/errors';
import { Activity, Collective, Member, MemberInvitation, Op, Order, sequelize, User } from '../../models';
import FiscalHostBlockedAccount from '../../models/FiscalHostBlockedAccount';
import { notify } from '../notifications/email';
import { reportErrorToSentry } from '../sentry';

import { findOrdersPausedByHost, pausePaypalSubscriptions, resumePaypalSubscription } from './blocked-subscriptions';
import {
  findStillFrozenVirtualCards,
  freezeVirtualCards,
  FrozenVirtualCard,
  unfreezeVirtualCard,
} from './blocked-virtual-cards';

/** Deliberately generic: it must not tell the user that they are blocked */
const REFUSAL_MESSAGE = 'This fiscal host cannot accept this transaction';
const APPLICATION_REFUSAL_MESSAGE = 'This fiscal host cannot accept this application';
const NOTIFICATION_MAX_LENGTH = 1000;

type BlockSubject = {
  /** The user taking the action, or who created the record */
  user?: User | null;
  /** The paying or payee accounts */
  accounts?: Array<Collective | null | undefined>;
};

const getMainProfileIds = async (incognitoIds: number[]): Promise<number[]> => {
  if (!incognitoIds.length) {
    return [];
  }
  const members = await Member.findAll({
    where: { CollectiveId: incognitoIds, role: roles.ADMIN },
    include: [{ association: 'memberCollective', required: true, where: { isIncognito: false } }],
  });
  return members.map(m => m.MemberCollectiveId);
};

/** Blocks are set on people: picking an incognito profile means picking whoever is behind it */
const getBlockTarget = async (account: Collective): Promise<Collective> => {
  if (!account.isIncognito) {
    return account;
  }
  const [mainProfileId] = await getMainProfileIds([account.id]);
  const mainProfile = mainProfileId ? await Collective.findByPk(mainProfileId) : null;
  if (!mainProfile) {
    throw new ValidationFailed('The person behind this incognito profile cannot be found');
  }
  return mainProfile;
};

export const findHostBlocks = async (
  hostId: number | null | undefined,
  { user, accounts }: BlockSubject,
): Promise<FiscalHostBlockedAccount[]> => {
  if (!hostId) {
    return [];
  }

  const list = compact(accounts);
  const ids = uniq(
    compact([
      user?.CollectiveId,
      ...list.flatMap(account => [account.id, account.ParentCollectiveId]),
      ...(await getMainProfileIds(list.filter(a => a.isIncognito).map(a => a.id))),
    ]),
  );

  return ids.length ? FiscalHostBlockedAccount.findAll({ where: { HostCollectiveId: hostId, CollectiveId: ids } }) : [];
};

export const isBlockedByHost = async (hostId: number | null | undefined, subject: BlockSubject): Promise<boolean> =>
  (await findHostBlocks(hostId, subject)).length > 0;

export const assertNotBlockedByHost = async (hostId: number | null | undefined, subject: BlockSubject) => {
  if (await isBlockedByHost(hostId, subject)) {
    throw new Forbidden(REFUSAL_MESSAGE);
  }
};

/** Whether any host has a block on this account, on the person behind it, or set by picking it */
export const hasBlockFromAnyHost = async (account: Collective): Promise<boolean> => {
  const ids = [account.id, ...(account.isIncognito ? await getMainProfileIds([account.id]) : [])];
  const count = await FiscalHostBlockedAccount.count({
    where: { [Op.or]: [{ CollectiveId: ids }, { SourceCollectiveId: ids }] },
  });
  return count > 0;
};

/**
 * Like `assertNotBlockedByHost`, for actions that admins take on someone else's account. Admins of the host, and
 * platform admins, are told that it is blocked. Anyone else gets the generic refusal.
 */
export const assertNotBlockedByHostForRequester = async (
  hostId: number | null | undefined,
  subject: BlockSubject,
  req: express.Request,
) => {
  if (hostId && (await isBlockedByHost(hostId, subject))) {
    const canKnow = isRemoteUserRoot(req) || req.remoteUser!.isAdmin(hostId);
    throw new Forbidden(canKnow ? 'This account is blocked by the fiscal host' : REFUSAL_MESSAGE);
  }
};

/**
 * Host admins can record contributions from blocked accounts, such as added funds. This keeps a trace of it, visible to
 * host admins only like the other block activities.
 */
export const logContributionFromBlockedAccount = async (
  order: Order,
  fromAccount: Collective,
  host: Collective,
  user: User,
) => {
  if (await isBlockedByHost(host.id, { accounts: [fromAccount] })) {
    await Activity.create({
      type: ActivityTypes.FISCAL_HOST_BLOCKED_CONTRIBUTION_RECORDED,
      CollectiveId: host.id,
      FromCollectiveId: fromAccount.id,
      HostCollectiveId: host.id,
      OrderId: order.id,
      UserId: user.id,
      data: { notify: false, order: order.info },
    });
  }
};

/** The current and invited admins of an account, including those of its parent */
const getAdminAccounts = async (account: Collective): Promise<Collective[]> => {
  const query = {
    where: { CollectiveId: compact([account.id, account.ParentCollectiveId]), role: roles.ADMIN },
    include: [{ association: 'memberCollective', required: true }],
  };
  const memberships = [...(await Member.findAll(query)), ...(await MemberInvitation.findAll(query))];
  return memberships.map(m => m.memberCollective);
};

/**
 * For anything that puts an account under the host: applications, and creating accounts there. Refused if the user,
 * one of the `accounts` or any admin of `adminsOf` is blocked. The message must not tell which, or why.
 */
export const assertCanApplyToHost = async (
  hostId: number | null | undefined,
  { user, accounts = [], adminsOf }: BlockSubject & { adminsOf?: Collective | null },
) => {
  if (!hostId) {
    return;
  }

  const admins = adminsOf ? await getAdminAccounts(adminsOf) : [];
  if (await isBlockedByHost(hostId, { user, accounts: [...accounts, ...admins] })) {
    throw new Forbidden(APPLICATION_REFUSAL_MESSAGE);
  }
};

const assertCanBlock = async (host: Collective, accountIds: number[]) => {
  const hostAdminsCount = await Member.count({
    where: { CollectiveId: host.id, role: roles.ADMIN, MemberCollectiveId: { [Op.in]: accountIds } },
  });
  if (accountIds.includes(host.id) || hostAdminsCount) {
    throw new ValidationFailed('This block would include the fiscal host or one of its admins');
  }
};

/**
 * The picked account (or the person behind it, if incognito), followed by the related accounts that can be blocked with it, one step away. Events and
 * projects are not listed: they are covered through their parent when checking.
 */
export const getBlockableAccounts = async (host: Collective, pickedAccount: Collective): Promise<Collective[]> => {
  if (![CollectiveType.USER, CollectiveType.ORGANIZATION].includes(pickedAccount.type)) {
    throw new ValidationFailed('Only individuals and organizations can be blocked');
  }
  const account = await getBlockTarget(pickedAccount);

  let related: Collective[];
  if (account.type === CollectiveType.USER) {
    const memberships = await Member.findAll({
      where: { MemberCollectiveId: account.id, role: roles.ADMIN },
      include: [{ association: 'collective', required: true, where: { type: CollectiveType.ORGANIZATION } }],
    });
    related = memberships.map(m => m.collective);
  } else {
    const memberships = await Member.findAll({
      where: { CollectiveId: account.id, role: roles.ADMIN },
      include: [{ association: 'memberCollective', required: true, where: { isIncognito: false } }],
    });
    related = memberships.map(m => m.memberCollective);
  }

  await assertCanBlock(host, [account.id]);

  return [account, ...related];
};

/** The activities must not say which account the host picked: it could link a person to an account */
const logActivities = async (
  type: ActivityTypes,
  host: Collective,
  accountIds: number[],
  user: User,
  { reason, message, transaction }: { reason?: string; message?: string; transaction: Transaction },
) => {
  for (const accountId of accountIds) {
    await Activity.create(
      {
        type,
        CollectiveId: host.id,
        FromCollectiveId: accountId,
        HostCollectiveId: host.id,
        UserId: user.id,
        data: { notify: false, ...(reason && { reason }), ...(message && { message }) },
      },
      { transaction },
    );
  }
};

/**
 * Tells the account picked by the host that it was blocked or unblocked. Sent directly rather than from an activity,
 * and without the related accounts, as both could link a person to an account.
 */
const sendNotification = async (
  type: ActivityTypes.FISCAL_HOST_ACCOUNT_BLOCKED | ActivityTypes.FISCAL_HOST_ACCOUNT_UNBLOCKED,
  host: Collective,
  account: Collective,
  data: { message?: string } = {},
) => {
  try {
    await notify.collective(
      {
        type,
        data: {
          ...data,
          host: host.info,
          account: account.info,
          isOrganization: account.type === CollectiveType.ORGANIZATION,
        },
      },
      { collective: account },
    );
  } catch (error) {
    // The change is saved at this point, failing would tell the host otherwise
    reportErrorToSentry(error as Error);
  }
};

/** Keeps the orders on a block, so they are resumed when it is lifted */
const addPausedOrders = async (block: FiscalHostBlockedAccount, orderIds: number[]) => {
  const pausedOrderIds = uniq([...(block.data?.pausedOrderIds ?? []), ...orderIds]);
  await block.update({ data: { ...block.data, pausedOrderIds } });
};

const addFrozenCards = async (block: FiscalHostBlockedAccount, cards: FrozenVirtualCard[]) => {
  const frozenCards = uniqBy([...(block.data?.frozenCards ?? []), ...cards], 'id');
  await block.update({ data: { ...block.data, frozenCards } });
};

/**
 * Resumes the subscriptions paused by blocks that are now lifted, unless another block still applies to them. Returns
 * how many could not be resumed.
 */
const resumeSubscriptions = async (hostId: number, orderIds: number[]): Promise<number> => {
  let failures = 0;
  for (const order of await findOrdersPausedByHost(orderIds)) {
    const [remaining] = await findHostBlocks(hostId, { user: order.createdByUser, accounts: [order.fromCollective] });
    if (remaining) {
      await addPausedOrders(remaining, [order.id]);
    } else if (!(await resumePaypalSubscription(order))) {
      failures++;
    }
  }
  return failures;
};

/** Same as `resumeSubscriptions`, for virtual cards */
const unfreezeCards = async (hostId: number, frozen: FrozenVirtualCard[], remoteUser: User): Promise<number> => {
  let failures = 0;
  for (const { card, entry } of await findStillFrozenVirtualCards(frozen)) {
    const [remaining] = await findHostBlocks(hostId, { user: card.user, accounts: [card.collective] });
    if (remaining) {
      await addFrozenCards(remaining, [entry]);
    } else if (!(await unfreezeVirtualCard(card, entry, remoteUser))) {
      failures++;
    }
  }
  return failures;
};

export const blockAccount = async (
  host: Collective,
  account: Collective,
  reason: string,
  remoteUser: User,
  {
    relatedAccountIds = [],
    notificationMessage,
    pausePaypal = false,
    freezeCards = false,
  }: { relatedAccountIds?: number[]; notificationMessage?: string; pausePaypal?: boolean; freezeCards?: boolean } = {},
): Promise<Collective[]> => {
  const message = notificationMessage?.trim() || undefined;
  if (message && message.length > NOTIFICATION_MAX_LENGTH) {
    throw new ValidationFailed(`The notification message is too long (maximum ${NOTIFICATION_MAX_LENGTH} characters)`);
  }

  const [picked, ...related] = await getBlockableAccounts(host, account);
  if (relatedAccountIds.some(id => !related.some(r => r.id === id))) {
    throw new ValidationFailed('Only accounts related to the blocked one can be blocked with it');
  }
  const targets = [picked, ...related.filter(r => relatedAccountIds.includes(r.id))];
  await assertCanBlock(
    host,
    targets.map(t => t.id),
  );

  await sequelize.transaction(async transaction => {
    const where = { HostCollectiveId: host.id, SourceCollectiveId: picked.id };
    if (await FiscalHostBlockedAccount.count({ where, transaction })) {
      throw new ValidationFailed('This account is already blocked');
    }

    await FiscalHostBlockedAccount.bulkCreate(
      targets.map(target => ({
        ...where,
        CollectiveId: target.id,
        CreatedByUserId: remoteUser.id,
        reason,
        data: message && target.id === picked.id ? { isNotified: true } : null,
      })),
      { transaction, validate: true },
    );

    await logActivities(
      ActivityTypes.FISCAL_HOST_ACCOUNT_BLOCKED,
      host,
      targets.map(t => t.id),
      remoteUser,
      {
        reason,
        message,
        transaction,
      },
    );
  });

  const findPickedBlock = () =>
    FiscalHostBlockedAccount.findOne({
      where: { HostCollectiveId: host.id, SourceCollectiveId: picked.id, CollectiveId: picked.id },
    });

  if (pausePaypal) {
    const pausedIds = await pausePaypalSubscriptions(host.id, targets);
    if (pausedIds.length) {
      await addPausedOrders((await findPickedBlock())!, pausedIds);
    }
  }

  if (freezeCards) {
    const frozen = await freezeVirtualCards(host.id, targets, remoteUser);
    if (frozen.length) {
      await addFrozenCards((await findPickedBlock())!, frozen);
    }
  }

  if (message) {
    await sendNotification(ActivityTypes.FISCAL_HOST_ACCOUNT_BLOCKED, host, picked, { message });
  }

  return targets;
};

export const unblockAccount = async (
  host: Collective,
  pickedAccount: Collective,
  remoteUser: User,
): Promise<{ notResumedPaypalSubscriptionsCount: number; notResumedVirtualCardsCount: number }> => {
  const account = await getBlockTarget(pickedAccount);
  const lifted = await sequelize.transaction(async transaction => {
    const where = { HostCollectiveId: host.id, SourceCollectiveId: account.id };
    const blocks = await FiscalHostBlockedAccount.findAll({ where, transaction, lock: true });
    if (!blocks.length) {
      throw new ValidationFailed('This account is not blocked');
    }
    await FiscalHostBlockedAccount.destroy({ where, transaction });

    const accountIds = blocks.map(block => block.CollectiveId);
    await logActivities(ActivityTypes.FISCAL_HOST_ACCOUNT_UNBLOCKED, host, accountIds, remoteUser, { transaction });

    return blocks;
  });

  const notResumedPaypalSubscriptionsCount = await resumeSubscriptions(
    host.id,
    lifted.flatMap(block => block.data?.pausedOrderIds ?? []),
  );
  const notResumedVirtualCardsCount = await unfreezeCards(
    host.id,
    lifted.flatMap(block => block.data?.frozenCards ?? []),
    remoteUser,
  );

  // Not while another block still applies to the account, it would be wrong to say it is unblocked
  const wasNotified = lifted.some(block => block.data?.isNotified);
  if (wasNotified && !(await isBlockedByHost(host.id, { accounts: [account] }))) {
    await sendNotification(ActivityTypes.FISCAL_HOST_ACCOUNT_UNBLOCKED, host, account);
  }

  return { notResumedPaypalSubscriptionsCount, notResumedVirtualCardsCount };
};
