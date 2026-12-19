import { GraphQLEnumType } from 'graphql';

import { ExportRequestStatus } from '../../../models/ExportRequest';

export const GraphQLExportRequestStatus = new GraphQLEnumType({
  name: 'ExportRequestStatus',
  description: 'The status of an export request',
  values: (Object.keys(ExportRequestStatus) as Array<keyof typeof ExportRequestStatus>).reduce((acc, key) => {
    return {
      ...acc,
      [key]: {
        value: ExportRequestStatus[key],
      },
    };
  }, {}),
});
