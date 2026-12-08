import { GraphQLEnumType } from 'graphql';

import ACTIVITY, { ActivityClasses } from '../../../constants/activities';

const Activities = (Object.keys(ACTIVITY) as Array<keyof typeof ACTIVITY>).reduce((values, key) => {
  return {
    ...values,
    [key]: { value: ACTIVITY[key] },
  };
}, {});

const Classes = (Object.keys(ActivityClasses) as Array<keyof typeof ActivityClasses>).reduce((values, key) => {
  return {
    ...values,
    [key]: { value: ActivityClasses[key] },
  };
}, {});

export const GraphQLActivityType = new GraphQLEnumType({
  name: 'ActivityType',
  values: Activities,
});

export const GraphQLActivityClassType = new GraphQLEnumType({
  name: 'ActivityClassType',
  values: Classes,
});

export const GraphQLActivityAndClassesType = new GraphQLEnumType({
  name: 'ActivityAndClassesType',
  values: { ...Activities, ...Classes },
});
