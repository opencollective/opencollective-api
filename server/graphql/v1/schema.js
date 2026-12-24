import '../protection/strict-json';

import { GraphQLObjectType, GraphQLSchema } from 'graphql';

import { withFreshRequestState } from '../loaders';

import {
  CollectiveInterfaceType,
  CollectiveStatsType,
  CollectiveType,
  EventCollectiveType,
  FundCollectiveType,
  OrganizationCollectiveType,
  PlatformCollectiveType,
  ProjectCollectiveType,
  UserCollectiveType,
  VendorCollectiveType,
} from './CollectiveInterface';
import mutation from './mutations';
import query from './queries';

const Query = new GraphQLObjectType({
  name: 'Query',
  description: 'This is a root query',
  fields: () => {
    return query;
  },
});

const Mutation = new GraphQLObjectType({
  name: 'Mutation',
  description: 'This is the root mutation',
  fields: () => {
    return withFreshRequestState(mutation);
  },
});

const Schema = new GraphQLSchema({
  types: [
    CollectiveInterfaceType,
    CollectiveStatsType,
    CollectiveType,
    EventCollectiveType,
    FundCollectiveType,
    OrganizationCollectiveType,
    PlatformCollectiveType,
    ProjectCollectiveType,
    UserCollectiveType,
    VendorCollectiveType,
  ],
  query: Query,
  mutation: Mutation,
});

export default Schema;
