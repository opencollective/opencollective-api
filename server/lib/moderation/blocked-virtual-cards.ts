import { omit } from 'lodash';

import ActivityTypes from '../../constants/activities';
import { Activity, Collective, Op, User } from '../../models';
import VirtualCard from '../../models/VirtualCard';
import { reportErrorToSentry } from '../sentry';

/** A card frozen by a block, with what is needed to put it back as it was */
export type FrozenVirtualCard = {
  id: string;
  frozenAt: string;
  wasActive: boolean;
  /** Why the card was already paused, if it was */
  pauseReason?: string;
};

/**
 * The cards from this host held by these people, or belonging to these accounts or the projects and events under them,
 * that can still be used. Includes those paused automatically, as they would be reactivated automatically too.
 */
export const findFreezableVirtualCards = async (hostId: number, accounts: Collective[]): Promise<VirtualCard[]> => {
  const accountIds = accounts.map(account => account.id);
  const users = await User.findAll({ where: { CollectiveId: accountIds }, attributes: ['id'] });
  const children = await Collective.findAll({ where: { ParentCollectiveId: accountIds }, attributes: ['id'] });

  const cards = await VirtualCard.findAll({
    where: {
      HostCollectiveId: hostId,
      [Op.or]: [
        { UserId: users.map(user => user.id) },
        { CollectiveId: [...accountIds, ...children.map(child => child.id)] },
      ],
    },
    include: [
      { association: 'host', required: true },
      { association: 'collective', required: true },
      { association: 'user' },
    ],
  });

  return cards.filter(card => card.isActive() || (card.isPaused() && card.data.pauseReason !== 'MANUAL'));
};

const logCardActivity = (
  type: ActivityTypes.COLLECTIVE_VIRTUAL_CARD_SUSPENDED | ActivityTypes.COLLECTIVE_VIRTUAL_CARD_RESUMED,
  card: VirtualCard,
  remoteUser: User,
) =>
  Activity.create({
    type,
    CollectiveId: card.CollectiveId,
    HostCollectiveId: card.HostCollectiveId,
    UserId: remoteUser.id,
    data: { virtualCard: card.info, host: card.host!.info, collective: card.collective!.info },
  });

/** A failure to log the activity of a card that was paused or resumed is reported, but does not undo it */
const tryToLogCardActivity = async (...args: Parameters<typeof logCardActivity>) => {
  try {
    await logCardActivity(...args);
  } catch (error) {
    reportErrorToSentry(error as Error, { extra: { VirtualCardId: args[1].id } });
  }
};

const hasBeenFrozen = async (cardId: string, frozenAt: string): Promise<boolean> => {
  try {
    const card = await VirtualCard.findByPk(cardId);
    return Boolean(card?.isPaused() && card.data.pauseReason === 'MANUAL' && card.data.frozenByHostBlock === frozenAt);
  } catch {
    return false;
  }
};

/** Pauses the cards like a host admin would: only the host can resume them */
export const freezeVirtualCards = async (
  hostId: number,
  accounts: Collective[],
  remoteUser: User,
): Promise<{ frozen: Array<{ card: VirtualCard; entry: FrozenVirtualCard }>; failed: VirtualCard[] }> => {
  const frozen: Array<{ card: VirtualCard; entry: FrozenVirtualCard }> = [];
  const failed: VirtualCard[] = [];
  for (const card of await findFreezableVirtualCards(hostId, accounts)) {
    const wasActive = card.isActive();
    const pauseReason = card.data.pauseReason as string | undefined;
    const frozenAt = new Date().toISOString();
    let isFrozen: boolean;
    try {
      await card.pause({ pauseReason: 'MANUAL', frozenByHostBlock: frozenAt });
      isFrozen = true;
    } catch (error) {
      reportErrorToSentry(error as Error, { extra: { VirtualCardId: card.id } });
      // The pause can fail after it took effect, e.g. when only reloading the card did: it still has to be put back
      isFrozen = await hasBeenFrozen(card.id, frozenAt);
    }

    if (isFrozen) {
      frozen.push({ card, entry: { id: card.id, frozenAt, wasActive, pauseReason } });
      await tryToLogCardActivity(ActivityTypes.COLLECTIVE_VIRTUAL_CARD_SUSPENDED, card, remoteUser);
    } else {
      failed.push(card);
    }
  }
  return { frozen, failed };
};

/**
 * The cards among these that are still frozen by the block. Those that anyone resumed or paused again since are left
 * alone, as that was a decision of their own.
 */
export const findStillFrozenVirtualCards = async (
  frozen: FrozenVirtualCard[],
): Promise<Array<{ card: VirtualCard; entry: FrozenVirtualCard }>> => {
  const cards = frozen.length
    ? await VirtualCard.findAll({
        where: { id: frozen.map(entry => entry.id) },
        include: [
          { association: 'host', required: true },
          { association: 'collective', required: true },
          { association: 'user' },
        ],
      })
    : [];

  return cards.flatMap(card => {
    const entry = frozen.find(e => e.id === card.id)!;
    const isStillFrozen =
      card.isPaused() && card.data.pauseReason === 'MANUAL' && card.data.frozenByHostBlock === entry.frozenAt;
    return isStillFrozen ? [{ card, entry }] : [];
  });
};

/**
 * Puts a frozen card back as it was: active, or paused for the reason it had. Returns false if it could not be resumed.
 */
export const unfreezeVirtualCard = async (
  card: VirtualCard,
  { wasActive, pauseReason }: FrozenVirtualCard,
  remoteUser: User,
): Promise<boolean> => {
  try {
    // A card waiting for receipts that are no longer missing would have been resumed in the meantime
    const hasReceivedReceipts =
      pauseReason === 'MISSING_RECEIPTS' && (await card.getExpensesMissingDetails()).length === 0;

    if (wasActive || hasReceivedReceipts) {
      await card.resume();
      await tryToLogCardActivity(ActivityTypes.COLLECTIVE_VIRTUAL_CARD_RESUMED, card, remoteUser);
    } else {
      await card.update({
        data: { ...omit(card.data, ['pauseReason', 'frozenByHostBlock']), ...(pauseReason && { pauseReason }) },
      });
    }
    return true;
  } catch (error) {
    reportErrorToSentry(error as Error, { extra: { VirtualCardId: card.id } });
    return false;
  }
};
