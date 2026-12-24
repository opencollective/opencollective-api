import type express from 'express';
import { GraphQLString } from 'graphql';

import expenseStatus from '../../../constants/expense-status';
import { allowContextPermission, PERMISSION_TYPE } from '../../common/context-permissions';
import { assertExpenseAccessibleForPrivateCollective, getVendorOfPayoutMethod } from '../../common/expenses';
import { BadRequest } from '../../errors';
import {
  type ExpenseReferenceInputFields,
  fetchExpenseWithReference,
  GraphQLExpenseReferenceInput,
} from '../input/ExpenseReferenceInput';
import { GraphQLExpense } from '../object/Expense';

const ExpenseQuery = {
  type: GraphQLExpense,
  args: {
    id: {
      type: GraphQLString,
      description: 'Public expense identifier',
      deprecationReason: '2020-02-28: Please use the `expense` field.',
    },
    expense: {
      type: GraphQLExpenseReferenceInput,
      description: 'Identifiers to retrieve the expense.',
    },
    draftKey: {
      type: GraphQLString,
      description: 'Submit-on-behalf key to access drafted Expenses',
    },
  },
  async resolve(
    _: void,
    args: { id?: string; expense?: ExpenseReferenceInputFields; draftKey?: string },
    req: express.Request,
  ) {
    let expense;
    if (args.expense) {
      expense = await fetchExpenseWithReference(args.expense, req);
    } else if (args.id) {
      // The deprecated `id` argument historically took the internal (numeric) id. Clients also pass public ids
      // (`ex_xxx`) or encoded ids, which must not reach the integer lookup (OC-API-7NA).
      if (/^\d+$/.test(args.id)) {
        expense = await req.loaders.Expense.byId.load(Number(args.id));
      } else {
        expense = await fetchExpenseWithReference({ id: args.id }, { loaders: req.loaders });
      }
    } else {
      throw new BadRequest('You must either provide an id or an expense');
    }

    if (!expense) {
      return null;
    }

    await assertExpenseAccessibleForPrivateCollective(req, expense, { draftKey: args.draftKey });

    if (args.draftKey && expense.status === expenseStatus.DRAFT) {
      if (expense.data?.draftKey !== args.draftKey) {
        return null;
      } else {
        allowContextPermission(req, PERMISSION_TYPE.SEE_EXPENSE_DRAFT_PRIVATE_DETAILS, expense.id);
        const payoutMethod =
          expense.PayoutMethodId && (await req.loaders.PayoutMethod.byId.load(expense.PayoutMethodId));
        if (payoutMethod && !(await getVendorOfPayoutMethod(req, payoutMethod))) {
          allowContextPermission(req, PERMISSION_TYPE.SEE_PAYOUT_METHOD_DETAILS, payoutMethod.id);
        }
      }
    }

    return expense;
  },
};

export default ExpenseQuery;
