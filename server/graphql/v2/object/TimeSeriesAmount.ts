import { GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';
import { GraphQLDateTime } from 'graphql-scalars';
import moment, { Moment } from 'moment';

import type { Collective } from '../../../models';
import { PARENT_LIMIT } from '../../cost/extensions';
import { GraphQLTimeUnit } from '../enum/TimeUnit';
import { getTimeSeriesFields, GraphQLTimeSeries } from '../interface/TimeSeries';

import { GraphQLAmount } from './Amount';

export const getNumberOfDays = (
  startDate: Date | string | Moment | null | undefined,
  endDate: Date | string | Moment | null | undefined,
  collective: Collective,
) => {
  return Math.abs(moment(startDate || collective.createdAt).diff(moment(endDate || undefined), 'days'));
};

export const getTimeUnit = (numberOfDays: number) => {
  if (numberOfDays < 21) {
    return 'DAY'; // Up to 3 weeks
  } else if (numberOfDays < 90) {
    return 'WEEK'; // Up to 3 months
  } else if (numberOfDays < 365 * 3) {
    return 'MONTH'; // Up to 3 years
  } else {
    return 'YEAR';
  }
};

export const TimeSeriesArgs = {
  dateFrom: {
    type: GraphQLDateTime,
    description: 'The start date of the time series',
  },
  dateTo: {
    type: GraphQLDateTime,
    description: 'The end date of the time series',
  },
  timeUnit: {
    type: GraphQLTimeUnit,
    description:
      'The time unit of the time series (such as MONTH, YEAR, WEEK etc). If no value is provided this is calculated using the dateFrom and dateTo values.',
  },
};

const GraphQLTimeSeriesAmountNodes = new GraphQLObjectType({
  name: 'TimeSeriesAmountNode',
  fields: () => ({
    date: { type: new GraphQLNonNull(GraphQLDateTime) },
    amount: { type: new GraphQLNonNull(GraphQLAmount) },
    count: { type: GraphQLInt },
    label: { type: GraphQLString },
  }),
});

export const GraphQLTimeSeriesAmount = new GraphQLObjectType({
  name: 'TimeSeriesAmount',
  description: 'Amount time series',
  interfaces: [GraphQLTimeSeries],
  fields: () => ({
    ...getTimeSeriesFields(),
    nodes: {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLTimeSeriesAmountNodes))),
      // Not paginated: one per time unit (and label) in the date range. The fields that return a time series
      // declare that number in their `listSize`, with `getTimeSeriesListSize`.
      extensions: { cost: { listSize: PARENT_LIMIT } },
      description: 'Time series data points',
    },
  }),
});
