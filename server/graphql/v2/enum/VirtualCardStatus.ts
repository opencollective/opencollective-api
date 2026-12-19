import { GraphQLEnumType } from 'graphql';

import { VirtualCardStatus } from '../../../models/VirtualCard';

export const GraphQLVirtualCardStatusEnum = new GraphQLEnumType({
  name: 'VirtualCardStatus',
  description: 'The status of a virtual card',
  values: (Object.keys(VirtualCardStatus) as Array<keyof typeof VirtualCardStatus>).reduce((acc, key) => {
    return {
      ...acc,
      [key]: {
        value: VirtualCardStatus[key],
      },
    };
  }, {}),
});
