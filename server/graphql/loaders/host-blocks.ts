import DataLoader from 'dataloader';
import { compact, uniq } from 'lodash';

import FiscalHostBlockedAccount from '../../models/FiscalHostBlockedAccount';

type HostBlocksLoaderKey = {
  hostId: number;
  accountId: number;
  parentId?: number | null;
};

const getKey = ({ hostId, accountId }: HostBlocksLoaderKey) => `${hostId}-${accountId}`;

/**
 * Batching loader for the blocks applying to an account or its parent. Not for incognito profiles, which must never
 * report the blocks of their main profile.
 */
export const generateHostBlocksLoader = () =>
  new DataLoader<HostBlocksLoaderKey, FiscalHostBlockedAccount[], string>(
    async keys => {
      const blocks = await FiscalHostBlockedAccount.findAll({
        where: {
          HostCollectiveId: uniq(keys.map(key => key.hostId)),
          CollectiveId: uniq(compact(keys.flatMap(key => [key.accountId, key.parentId]))),
        },
        order: [['id', 'ASC']],
      });

      return keys.map(key =>
        blocks.filter(
          block => block.HostCollectiveId === key.hostId && [key.accountId, key.parentId].includes(block.CollectiveId),
        ),
      );
    },
    { cacheKeyFn: getKey },
  );
