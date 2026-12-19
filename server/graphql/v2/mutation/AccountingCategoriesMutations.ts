import type express from 'express';
import { GraphQLFieldConfigMap, GraphQLList, GraphQLNonNull } from 'graphql';
import { cloneDeep, isNil, pick, uniq } from 'lodash';
import { Transaction } from 'sequelize';

import { CollectiveType } from '../../../constants/collectives';
import FEATURE from '../../../constants/feature';
import OrderStatuses from '../../../constants/order-status';
import { normalizeContributionAccountingCategoryRulePredicate } from '../../../lib/accounting/categorization/contribution-rules';
import { checkFeatureAccess } from '../../../lib/allowed-features';
import { isUniqueConstraintError, richDiffDBEntries } from '../../../lib/data';
import { EntityShortIdPrefix, isEntityPublicId } from '../../../lib/permalink/entity-map';
import models, { sequelize } from '../../../models';
import AccountingCategory, { AccountingCategoryAppliesTo } from '../../../models/AccountingCategory';
import { AccountingCategoryRule } from '../../../models/AccountingCategoryRule';
import { enforceScope } from '../../common/scope-check';
import { Forbidden, NotFound, ValidationFailed } from '../../errors';
import { idDecode, IDENTIFIER_TYPES } from '../identifiers';
import { AccountingCategoryInput, AccountingCategoryInputFields } from '../input/AccountingCategoryInput';
import {
  AccountReferenceInput,
  fetchAccountWithReference,
  GraphQLAccountReferenceInput,
} from '../input/AccountReferenceInput';
import { GraphQLContributionAccountingCategoryRuleInput } from '../input/ContributionAccountingCategoryRuleInput';
import { GraphQLAccount } from '../interface/Account';

type AccountingCategoryInputWithNormalizedId = Omit<AccountingCategoryInputFields, 'id'> & {
  id?: number;
};

const EDITABLE_FIELDS: readonly (keyof AccountingCategoryInputFields)[] = [
  'kind',
  'code',
  'name',
  'friendlyName',
  'expensesTypes',
  'hostOnly',
  'instructions',
  'appliesTo',
];

export default {
  editAccountingCategories: {
    type: new GraphQLNonNull(GraphQLAccount),
    description: 'Edit an accounting category. Returns the account with the updated categories.',
    args: {
      account: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'The host to edit accounting categories for',
      },
      categories: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(AccountingCategoryInput))),
        description: 'The list of categories to edit',
      },
    },
    resolve: async (
      _: void,
      args: { account: AccountReferenceInput; categories: AccountingCategoryInputFields[] },
      req: Express.Request,
    ) => {
      // Check scope
      enforceScope(req, 'host');

      // Load & validate account
      const account = await fetchAccountWithReference(args.account, { loaders: req.loaders, throwIfMissing: true });
      if (!req.remoteUser?.isAdminOfCollective(account)) {
        throw new Forbidden('You must be logged in as an admin of this account to edit its accounting categories');
      } else if (!account.hasMoneyManagement) {
        throw new ValidationFailed('Accounting categories can only be set at the host level');
      } else if (args.categories.length > 120) {
        throw new ValidationFailed('You can only create up to 100 accounting categories at once');
      }

      await checkFeatureAccess(account, FEATURE.CHART_OF_ACCOUNTS, { loaders: req.loaders });

      const isIndependentCollective = account.type === CollectiveType.COLLECTIVE;

      const normalizedInputs = await Promise.all(
        args.categories.map(async input => {
          let id;
          if (isEntityPublicId(input.id, EntityShortIdPrefix.AccountingCategory)) {
            id = await req.loaders.AccountingCategory.idByPublicId.load(input.id);
            if (!id) {
              throw new ValidationFailed(`Accounting category with public id ${input.id} not found`);
            }
          } else if (input.id) {
            id = idDecode(input.id, 'accounting-category');
          }

          // Expense types are meaningless for balance-sheet categories
          const isBalanceSheetKind = ['BALANCE_ACCOUNT', 'CLEARING_ACCOUNT'].includes(input.kind!);
          if (isBalanceSheetKind) {
            input.expensesTypes = null;
          }

          return {
            ...input,
            id,
            expensesTypes: isNil(input.expensesTypes) ? input.expensesTypes : uniq(input.expensesTypes).sort(), // Uniq & sort to avoid false positives in diff
            appliesTo: input.appliesTo,
          };
        }),
      );

      if (
        isIndependentCollective &&
        normalizedInputs.some(c => c.appliesTo === AccountingCategoryAppliesTo.HOSTED_COLLECTIVES)
      ) {
        throw new ValidationFailed(
          'Independent collectives cannot create accounting categories applicable to hosted collectives',
        );
      }

      try {
        await sequelize.transaction(async transaction => {
          const existingCategories = await models.AccountingCategory.findAll({
            transaction,
            where: { CollectiveId: account.id },
            include: [
              { association: 'expenses', required: false, attributes: ['id'], where: { status: 'PAID' } },
              {
                association: 'orders',
                required: false,
                attributes: ['id'],
                // Orders in these statuses have (or had) ledger entries attached
                where: {
                  status: [
                    OrderStatuses.PAID,
                    OrderStatuses.ACTIVE,
                    OrderStatuses.CANCELLED,
                    OrderStatuses.REFUNDED,
                    OrderStatuses.DISPUTED,
                    OrderStatuses.PAUSED,
                  ],
                },
              },
              { association: 'balanceExpenses', required: false, attributes: ['id'] },
              { association: 'balanceOrders', required: false, attributes: ['id'] },
            ],
          });

          const diffFn = richDiffDBEntries<AccountingCategory, AccountingCategoryInputWithNormalizedId>;
          const { toCreate, toRemove, toUpdate } = diffFn(existingCategories, normalizedInputs, EDITABLE_FIELDS);

          // If there's nothing to do, return early
          if (!toCreate.length && !toRemove.length && !toUpdate.length) {
            return;
          } else if (toRemove.some(c => c.expenses!.length)) {
            // We'll probably want a way to archive a category at some point, but for now we'll prevent deleting a category that has expenses
            // attached as it could have bad consequences for accounting.
            throw new ValidationFailed(
              'Cannot remove accounting categories that have already been used in paid expenses. Please re-categorize the expenses first.',
            );
          } else if (toRemove.some(c => c.orders!.length)) {
            throw new ValidationFailed(
              'Cannot remove accounting categories that have already been used in contributions or added funds. Please re-categorize them first.',
            );
          } else if (toRemove.some(c => c.balanceExpenses!.length || c.balanceOrders!.length)) {
            throw new ValidationFailed(
              'Cannot remove accounting categories that are used as balance accounts on existing activity. Please re-categorize it first.',
            );
          }

          const balanceSheetKinds: string[] = ['BALANCE_ACCOUNT', 'CLEARING_ACCOUNT'];
          const isCrossingKindFamily = ({ model, newValues }: (typeof toUpdate)[number]) =>
            'kind' in newValues &&
            balanceSheetKinds.includes(model.kind!) !== balanceSheetKinds.includes(newValues.kind!);
          if (toUpdate.some(isCrossingKindFamily)) {
            throw new ValidationFailed(
              'Cannot change an accounting category between profit & loss and balance/clearing kinds. Please create a new category instead.',
            );
          }

          // Trigger changes
          // Remove - must always be first to avoid unique constraint errors on `code`
          await models.AccountingCategory.destroy({
            where: { id: toRemove.map(c => c.id), CollectiveId: account.id },
            transaction,
          });

          // Removed categories may be set as balance-account defaults on payment rails: clear those references
          if (toRemove.length) {
            const clearDefaultsQueryOptions = {
              transaction,
              replacements: { collectiveId: account.id, removedIds: toRemove.map(c => c.id) },
            };
            await sequelize.query(
              `UPDATE "ConnectedAccounts" SET "data" = "data" - 'BalanceAccountingCategoryId'
               WHERE "CollectiveId" = :collectiveId AND "deletedAt" IS NULL
               AND ("data" ->> 'BalanceAccountingCategoryId')::integer IN (:removedIds)`,
              clearDefaultsQueryOptions,
            );
            await sequelize.query(
              `UPDATE "ManualPaymentProviders" SET "data" = "data" - 'BalanceAccountingCategoryId'
               WHERE "CollectiveId" = :collectiveId AND "deletedAt" IS NULL
               AND ("data" ->> 'BalanceAccountingCategoryId')::integer IN (:removedIds)`,
              clearDefaultsQueryOptions,
            );
          }

          // Update
          const updated = await Promise.all(
            toUpdate.map(async ({ model, newValues }) => ({
              previousData: cloneDeep(model.publicInfo),
              newData: (await model.update(pick(newValues, EDITABLE_FIELDS), { transaction })).publicInfo,
            })),
          );

          // Create
          const newCategories = await models.AccountingCategory.bulkCreate(
            toCreate.map(params => ({ ...pick(params, EDITABLE_FIELDS), CollectiveId: account.id })),
            { transaction, returning: true },
          );

          // Create activity
          await models.AccountingCategory.createEditActivity(account, req.remoteUser!, {
            added: newCategories.map(c => c.publicInfo),
            removed: toRemove.map(c => c.publicInfo),
            edited: updated,
          });
        });
      } catch (e) {
        if (isUniqueConstraintError(e, ['CollectiveId', 'code'])) {
          throw new ValidationFailed('A category with this code already exists');
        } else {
          throw e;
        }
      }

      return account;
    },
  },
  updateContributionAccountingCategoryRules: {
    type: new GraphQLNonNull(GraphQLAccount),
    description: 'Update the contribution accounting category rules. Returns the account with the updated rules.',
    args: {
      account: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'The host to update the contribution accounting category rules for',
      },
      rules: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLContributionAccountingCategoryRuleInput))),
        description: 'The contribution accounting category rules to update',
      },
    },
    resolve: async (_: void, args, req) => {
      // Check scope
      enforceScope(req, 'host');

      // Load & validate account
      const account = await fetchAccountWithReference(args.account, { loaders: req.loaders, throwIfMissing: true });
      if (!req.remoteUser?.isAdminOfCollective(account)) {
        throw new Forbidden(
          'You must be logged in as an admin of this account to update its contribution accounting category rules',
        );
      } else if (!account.hasMoneyManagement) {
        throw new ValidationFailed('Contribution accounting category rules can only be set at the host level');
      }

      await checkFeatureAccess(account, FEATURE.ACCOUNTING_CATEGORIZATION_RULES, { loaders: req.loaders });

      const rules = await Promise.all(
        args.rules.map(
          async (
            rule: {
              id?: string;
              name: string;
              enabled?: boolean | null;
              predicates?: Parameters<typeof normalizeContributionAccountingCategoryRulePredicate>[0][];
              accountingCategory: { id: string };
            },
            ruleIndex: number,
          ) => {
            let existingRuleId = null;
            if (rule.id) {
              const existingRule = await AccountingCategoryRule.findOne({ where: { publicId: rule.id } });
              if (!existingRule) {
                throw new NotFound('Contribution accounting category rule not found');
              }

              if (existingRule.type !== 'CONTRIBUTION') {
                throw new ValidationFailed('This mutation can only update contribution accounting category rules');
              }

              if (existingRule.CollectiveId !== account.id) {
                throw new Forbidden('You are not authorized to update this rule');
              }

              existingRuleId = existingRule.id;
            }

            const normalizedPredicates = [];
            for (let predicateIndex = 0; predicateIndex < (rule.predicates?.length || 0); predicateIndex++) {
              const predicate = rule.predicates![predicateIndex];
              const normalizedPredicate = await normalizeContributionAccountingCategoryRulePredicate(predicate);
              normalizedPredicates[predicateIndex] = normalizedPredicate;
            }

            const accountingCategoryId = isEntityPublicId(
              rule.accountingCategory.id,
              EntityShortIdPrefix.AccountingCategory,
            )
              ? await AccountingCategory.findOne({ where: { publicId: rule.accountingCategory.id } }).then(c => c?.id)
              : idDecode(rule.accountingCategory.id, IDENTIFIER_TYPES.ACCOUNTING_CATEGORY);

            const accountingCategory =
              accountingCategoryId && (await AccountingCategory.findByPk(accountingCategoryId));
            if (!accountingCategory || accountingCategory.CollectiveId !== account.id) {
              throw new ValidationFailed('This accounting category is not allowed for this host');
            } else if (accountingCategory.kind && !['CONTRIBUTION', 'ADDED_FUNDS'].includes(accountingCategory.kind)) {
              throw new ValidationFailed(
                'Contribution accounting category rules can only target contribution or added funds categories',
              );
            }

            return {
              id: existingRuleId,
              publicId: rule.id,
              CollectiveId: account.id,
              AccountingCategoryId: accountingCategoryId,
              name: rule.name,
              enabled: isNil(rule.enabled) ? true : rule.enabled,
              type: 'CONTRIBUTION',
              predicates: normalizedPredicates,
              order: ruleIndex,
            };
          },
        ),
      );

      await sequelize.transaction(async transaction => {
        const existingRules = await AccountingCategoryRule.findAll({
          where: { CollectiveId: account.id, type: 'CONTRIBUTION' },
          transaction,
          lock: Transaction.LOCK.UPDATE,
        });

        const toDelete = existingRules.filter(rule => !rules.some(r => r.publicId === rule.publicId));

        await AccountingCategoryRule.destroy({
          where: { publicId: toDelete.map(r => r.publicId) },
          transaction,
        });

        await AccountingCategoryRule.bulkCreate(rules, {
          transaction,
          updateOnDuplicate: ['order', 'enabled', 'name', 'predicates', 'AccountingCategoryId', 'updatedAt'],
        });
      });

      return account;
    },
  },
} satisfies GraphQLFieldConfigMap<void, express.Request>;
