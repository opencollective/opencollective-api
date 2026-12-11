import ActivityTypes from '../../constants/activities';
import { Activity, Collective, Op, User } from '../../models';
import VirtualCard from '../../models/VirtualCard';
import { reportErrorToSentry } from '../sentry';

/**
 * The cards from this host held by these people, or belonging to these accounts, that can still be used. Includes
 * those paused automatically, as they would be reactivated automatically too.
 */
export const findFreezableVirtualCards = async (hostId: number, accounts: Collective[]): Promise<VirtualCard[]> => {
  const accountIds = accounts.map(account => account.id);
  const users = await User.findAll({ where: { CollectiveId: accountIds }, attributes: ['id'] });

  const cards = await VirtualCard.findAll({
    where: {
      HostCollectiveId: hostId,
      [Op.or]: [{ UserId: users.map(user => user.id) }, { CollectiveId: accountIds }],
    },
    include: [
      { association: 'host', required: true },
      { association: 'collective', required: true },
    ],
  });

  return cards.filter(card => card.isActive() || (card.isPaused() && card.data.pauseReason !== 'MANUAL'));
};

/** Pauses the cards like a host admin would: only the host can resume them */
export const freezeVirtualCards = async (hostId: number, accounts: Collective[], remoteUser: User): Promise<void> => {
  for (const card of await findFreezableVirtualCards(hostId, accounts)) {
    try {
      const paused = await card.pause({ pauseReason: 'MANUAL' });
      await Activity.create({
        type: ActivityTypes.COLLECTIVE_VIRTUAL_CARD_SUSPENDED,
        CollectiveId: card.CollectiveId,
        HostCollectiveId: hostId,
        UserId: remoteUser.id,
        data: { virtualCard: paused.info, host: card.host!.info, collective: card.collective!.info },
      });
    } catch (error) {
      reportErrorToSentry(error as Error);
    }
  }
};
