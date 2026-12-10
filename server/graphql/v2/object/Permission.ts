import express from 'express';
import { GraphQLBoolean, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';
import { GraphQLJSON } from 'graphql-scalars';

import type { Expense } from '../../../models';
import * as ExpenseLib from '../../common/expenses';

export const GraphQLPermission = new GraphQLObjectType({
  name: 'Permission',
  fields: () => ({
    allowed: { type: new GraphQLNonNull(GraphQLBoolean) },
    reason: { type: GraphQLString },
    reasonDetails: { type: GraphQLJSON },
  }),
});

export type PermissionFields = { allowed: boolean | Promise<boolean>; reason?: string };

export const parsePermissionFromEvaluator =
  (fn: ExpenseLib.ExpensePermissionEvaluator) =>
  (expense: Expense, _: unknown, req: express.Request): Promise<PermissionFields> => {
    return fn(req, expense, { throw: true })
      .then(allowed => ({ allowed }))
      .catch(error => ({
        allowed: false,
        reason: error?.extensions?.code,
        reasonDetails: error?.extensions?.reasonDetails,
      }));
  };
