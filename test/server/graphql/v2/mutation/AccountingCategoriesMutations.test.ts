import { expect } from 'chai';
import gql from 'fake-tag';
import { get } from 'lodash';

import ActivityTypes from '../../../../../server/constants/activities';
import OrderStatuses from '../../../../../server/constants/order-status';
import { idEncode } from '../../../../../server/graphql/v2/identifiers';
import {
  ContributionAccountingCategoryRuleOperator,
  ContributionAccountingCategoryRuleSubject,
} from '../../../../../server/lib/accounting/categorization/types';
import { FEATURE } from '../../../../../server/lib/allowed-features';
import models from '../../../../../server/models';
import { AccountingCategoryRule } from '../../../../../server/models/AccountingCategoryRule';
import {
  fakeAccountingCategory,
  fakeActiveHost,
  fakeConnectedAccount,
  fakeExpense,
  fakeManualPaymentProvider,
  fakeOrder,
  fakeUser,
  fakeUserToken,
  randStr,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, oAuthGraphqlQueryV2 } from '../../../../utils';

const fakeValidCategoryInput = (attrs = {}) => ({
  code: randStr(),
  name: randStr(),
  friendlyName: randStr(),
  ...attrs,
});

describe('server/graphql/v2/mutation/AccountingCategoriesMutations', () => {
  describe('editAccountingCategories', () => {
    const editAccountingCategoriesMutation = gql`
      mutation EditAccountingCategories($account: AccountReferenceInput!, $categories: [AccountingCategoryInput!]!) {
        editAccountingCategories(account: $account, categories: $categories) {
          ... on Organization {
            host {
              id
              accountingCategories {
                totalCount
                nodes {
                  id
                  code
                  name
                  friendlyName
                  expensesTypes
                }
              }
            }
          }
        }
      }
    `;

    it('fails if user is not authenticated', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ admin });
      const result = await graphqlQueryV2(editAccountingCategoriesMutation, {
        account: { legacyId: host.id },
        categories: [fakeValidCategoryInput()],
      });

      expect(result.errors[0].message).to.equal(
        'You must be logged in as an admin of this account to edit its accounting categories',
      );
    });

    it('fails if the token does not have the right scope', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ admin });
      const userToken = await fakeUserToken({ scope: ['account'], UserId: admin.id });
      const result = await oAuthGraphqlQueryV2(
        editAccountingCategoriesMutation,
        { account: { legacyId: host.id }, categories: [fakeValidCategoryInput()] },
        userToken,
      );

      expect(result.errors[0].message).to.equal('The User Token is not allowed for operations in scope "host".');
    });

    it('fails if user is not authorized to edit accounting categories', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ admin });
      const randomUser = await fakeUser();
      const result = await graphqlQueryV2(
        editAccountingCategoriesMutation,
        { account: { legacyId: host.id }, categories: [fakeValidCategoryInput()] },
        randomUser,
      );

      expect(result.errors[0].message).to.equal(
        'You must be logged in as an admin of this account to edit its accounting categories',
      );
    });

    it('fails if categories contains an invalid id', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ plan: 'start-plan-2021', admin });
      const result = await graphqlQueryV2(
        editAccountingCategoriesMutation,
        {
          account: { legacyId: host.id },
          categories: [fakeValidCategoryInput(), fakeValidCategoryInput({ id: 'invalid-id' })],
        },
        admin,
      );

      expect(result.errors[0].message).to.equal('Invalid accounting-category id: invalid-id');
    });

    it("fails if trying to edit/remove something that doesn't exist", async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ plan: 'start-plan-2021', admin });
      const result = await graphqlQueryV2(
        editAccountingCategoriesMutation,
        {
          account: { legacyId: host.id },
          categories: [
            fakeValidCategoryInput(),
            fakeValidCategoryInput({ id: idEncode(9999999, 'accounting-category') }),
          ],
        },
        admin,
      );

      expect(result.errors[0].message).to.equal(
        "One of the entity you're trying to update doesn't exist or has changes. Please refresh the page.",
      );
    });

    it('fails if trying to edit something on another account', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ plan: 'start-plan-2021', admin });
      const anotherCategory = await fakeAccountingCategory();
      const result = await graphqlQueryV2(
        editAccountingCategoriesMutation,
        {
          account: { legacyId: host.id },
          categories: [
            fakeValidCategoryInput(),
            fakeValidCategoryInput({ id: idEncode(anotherCategory.id, 'accounting-category') }),
          ],
        },
        admin,
      );

      expect(result.errors[0].message).to.equal(
        "One of the entity you're trying to update doesn't exist or has changes. Please refresh the page.",
      );
    });

    it('fails if trying to create a duplicate code', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ plan: 'start-plan-2021', admin });
      const existingCategory = await fakeAccountingCategory({ CollectiveId: host.id });
      const result = await graphqlQueryV2(
        editAccountingCategoriesMutation,
        {
          account: { legacyId: host.id },
          categories: [
            { id: idEncode(existingCategory.id, 'accounting-category') },
            fakeValidCategoryInput({ code: existingCategory.code }),
          ],
        },
        admin,
      );

      expect(result.errors[0].message).to.equal('A category with this code already exists');
    });

    it('fails if trying to remove a category that has expenses attached', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ plan: 'start-plan-2021', admin });
      const category = await fakeAccountingCategory({ CollectiveId: host.id });
      await fakeExpense({ CollectiveId: host.id, AccountingCategoryId: category.id, status: 'PAID' });
      const result = await graphqlQueryV2(
        editAccountingCategoriesMutation,
        { account: { legacyId: host.id }, categories: [] },
        admin,
      );

      expect(result.errors[0].message).to.equal(
        'Cannot remove accounting categories that have already been used in paid expenses. Please re-categorize the expenses first.',
      );
    });

    it('fails if trying to remove a category that has orders attached', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ plan: 'start-plan-2021', admin });
      const category = await fakeAccountingCategory({ CollectiveId: host.id });
      await fakeOrder({ CollectiveId: host.id, AccountingCategoryId: category.id, status: OrderStatuses.PAID });
      const result = await graphqlQueryV2(
        editAccountingCategoriesMutation,
        { account: { legacyId: host.id }, categories: [] },
        admin,
      );

      expect(result.errors[0].message).to.equal(
        'Cannot remove accounting categories that have already been used in contributions or added funds. Please re-categorize them first.',
      );
    });

    it('prevents changing a category between P&L and balance/clearing kinds', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ plan: 'start-plan-2021', admin });
      const expenseCategory = await fakeAccountingCategory({ CollectiveId: host.id, code: '6010', kind: 'EXPENSE' });
      const balanceCategory = await fakeAccountingCategory({
        CollectiveId: host.id,
        code: '1051',
        kind: 'BALANCE_ACCOUNT',
      });
      const getInput = (category, kind) => ({
        id: idEncode(category.id, 'accounting-category'),
        code: category.code,
        name: category.name,
        kind,
      });

      // P&L -> balance
      const toBalance = await graphqlQueryV2(
        editAccountingCategoriesMutation,
        {
          account: { legacyId: host.id },
          categories: [getInput(expenseCategory, 'CLEARING_ACCOUNT'), getInput(balanceCategory, 'BALANCE_ACCOUNT')],
        },
        admin,
      );
      expect(toBalance.errors[0].message).to.equal(
        'Cannot change an accounting category between profit & loss and balance/clearing kinds. Please create a new category instead.',
      );

      // Balance -> P&L
      const toPnl = await graphqlQueryV2(
        editAccountingCategoriesMutation,
        {
          account: { legacyId: host.id },
          categories: [getInput(expenseCategory, 'EXPENSE'), getInput(balanceCategory, 'EXPENSE')],
        },
        admin,
      );
      expect(toPnl.errors[0].message).to.equal(
        'Cannot change an accounting category between profit & loss and balance/clearing kinds. Please create a new category instead.',
      );

      // Within-family changes are still allowed
      const withinFamilies = await graphqlQueryV2(
        editAccountingCategoriesMutation,
        {
          account: { legacyId: host.id },
          categories: [getInput(expenseCategory, 'CONTRIBUTION'), getInput(balanceCategory, 'CLEARING_ACCOUNT')],
        },
        admin,
      );
      withinFamilies.errors && console.error(withinFamilies.errors);
      expect(withinFamilies.errors).to.not.exist;
      await Promise.all([expenseCategory.reload(), balanceCategory.reload()]);
      expect(expenseCategory.kind).to.equal('CONTRIBUTION');
      expect(balanceCategory.kind).to.equal('CLEARING_ACCOUNT');
    });

    it('fails if trying to remove a category used as a balance account on activity', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ plan: 'start-plan-2021', admin });
      const category = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'BALANCE_ACCOUNT' });
      await fakeOrder({ CollectiveId: host.id, BalanceAccountingCategoryId: category.id, status: OrderStatuses.NEW });
      const result = await graphqlQueryV2(
        editAccountingCategoriesMutation,
        { account: { legacyId: host.id }, categories: [] },
        admin,
      );

      expect(result.errors[0].message).to.equal(
        'Cannot remove accounting categories that are used as balance accounts on existing activity. Please re-categorize it first.',
      );
    });

    it('clears balance-account defaults on payment rails when removing a category', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ plan: 'start-plan-2021', admin });
      const category = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'CLEARING_ACCOUNT' });
      const connectedAccount = await fakeConnectedAccount({
        CollectiveId: host.id,
        service: 'stripe',
        data: { BalanceAccountingCategoryId: category.id, otherKey: 'preserved' },
      });
      const provider = await fakeManualPaymentProvider({
        CollectiveId: host.id,
        data: { BalanceAccountingCategoryId: category.id },
      });

      const result = await graphqlQueryV2(
        editAccountingCategoriesMutation,
        { account: { legacyId: host.id }, categories: [] },
        admin,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      await connectedAccount.reload();
      await provider.reload();
      expect(connectedAccount.data.BalanceAccountingCategoryId).to.be.undefined;
      expect(connectedAccount.data.otherKey).to.eq('preserved');
      expect(provider.data.BalanceAccountingCategoryId).to.be.undefined;
    });

    it('can remove a category that only has unpaid orders attached', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ plan: 'start-plan-2021', admin });
      const category = await fakeAccountingCategory({ CollectiveId: host.id });
      await fakeOrder({ CollectiveId: host.id, AccountingCategoryId: category.id, status: OrderStatuses.NEW });
      const result = await graphqlQueryV2(
        editAccountingCategoriesMutation,
        { account: { legacyId: host.id }, categories: [] },
        admin,
      );

      expect(result.errors).to.not.exist;
    });

    it('creates balance and clearing account categories, stripping expense types', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ plan: 'start-plan-2021', admin });
      const result = await graphqlQueryV2(
        editAccountingCategoriesMutation,
        {
          account: { legacyId: host.id },
          categories: [
            fakeValidCategoryInput({ code: '1051', name: 'Mercury Checking', kind: 'BALANCE_ACCOUNT' }),
            fakeValidCategoryInput({
              code: '1030',
              name: 'Stripe Clearing',
              kind: 'CLEARING_ACCOUNT',
              expensesTypes: ['INVOICE'],
            }),
          ],
        },
        admin,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const categories = await models.AccountingCategory.findAll({
        where: { CollectiveId: host.id },
        order: [['code', 'ASC']],
      });
      expect(categories).to.have.length(2);
      expect(categories[0]).to.deep.include({ code: '1030', kind: 'CLEARING_ACCOUNT', expensesTypes: null });
      expect(categories[1]).to.deep.include({ code: '1051', kind: 'BALANCE_ACCOUNT', expensesTypes: null });
    });

    it('fails if the expenses types are not valid', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ plan: 'start-plan-2021', admin });
      const result = await graphqlQueryV2(
        editAccountingCategoriesMutation,
        {
          account: { legacyId: host.id },
          categories: [fakeValidCategoryInput({ expensesTypes: ['INVALID'] })],
        },
        admin,
      );

      expect(result.errors[0].message).to.include('Value "INVALID" does not exist in "ExpenseType" enum.');
    });

    it('edits accounting categories successfully', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ plan: 'start-plan-2021', admin });
      const getNodesFromResult = result => get(result, 'data.editAccountingCategories.host.accountingCategories.nodes');

      // Host starts with no accounting categories
      expect(await host.getAccountingCategories()).to.have.length(0);

      // Create 2 items
      const initialCategoriesInput = [
        fakeValidCategoryInput({ code: '001', name: 'Initial name' }),
        fakeValidCategoryInput({ code: '002' }),
      ];
      const result1 = await graphqlQueryV2(
        editAccountingCategoriesMutation,
        { account: { legacyId: host.id }, categories: initialCategoriesInput },
        admin,
      );

      expect(result1.errors).to.not.exist;
      expect(getNodesFromResult(result1)).to.have.length(2);
      expect(getNodesFromResult(result1)).to.containSubset(initialCategoriesInput);

      // Add + Remove + edit
      const result2 = await graphqlQueryV2(
        editAccountingCategoriesMutation,
        {
          account: { legacyId: host.id },
          categories: [
            fakeValidCategoryInput({ code: '003' }),
            fakeValidCategoryInput({
              id: getNodesFromResult(result1)[0].id,
              code: '001',
              name: 'EDITED',
              expensesTypes: ['INVOICE', 'INVOICE'], // To make sure the value will be deduplicated
            }),
          ],
        },
        admin,
      );

      result2.errors && console.error(result2.errors);
      expect(result2.errors).to.not.exist;
      expect(getNodesFromResult(result2)).to.have.length(2);
      expect(getNodesFromResult(result2)).to.containSubset([
        { code: '003' },
        { id: getNodesFromResult(result1)[0].id, code: '001', name: 'EDITED' },
      ]);

      // Empty everything
      const result3 = await graphqlQueryV2(
        editAccountingCategoriesMutation,
        { account: { legacyId: host.id }, categories: [] },
        admin,
      );

      expect(result3.errors).to.not.exist;
      expect(getNodesFromResult(result3)).to.have.length(0);

      // Check activities
      const activities = await models.Activity.findAll({
        where: { CollectiveId: host.id, type: ActivityTypes.ACCOUNTING_CATEGORIES_EDITED },
        order: [['createdAt', 'ASC']],
      });

      expect(activities).to.have.length(3);
      activities.forEach(activity => {
        expect(activity.HostCollectiveId).to.equal(host.id);
        expect(activity.CollectiveId).to.equal(host.id);
        expect(activity.UserId).to.equal(admin.id);
      });

      expect(activities[0].data.added).to.have.length(2);
      expect(activities[0].data.removed).to.have.length(0);
      expect(activities[0].data.edited).to.have.length(0);
      expect(activities[0].data).to.containSubset({ added: initialCategoriesInput });

      expect(activities[1].data.added).to.have.length(1);
      expect(activities[1].data.removed).to.have.length(1);
      expect(activities[1].data.edited).to.have.length(1);
      expect(activities[1].data).to.containSubset({
        added: [{ code: '003' }],
        removed: [{ code: '002' }],
        edited: [
          {
            previousData: { code: '001', name: 'Initial name' },
            newData: { code: '001', name: 'EDITED', expensesTypes: ['INVOICE'] },
          },
        ],
      });

      expect(activities[2].data.added).to.have.length(0);
      expect(activities[2].data.removed).to.have.length(2);
      expect(activities[2].data.edited).to.have.length(0);
      expect(activities[2].data).to.containSubset({ removed: [{ code: '003' }] });
    });
  });

  describe('updateContributionAccountingCategoryRules', () => {
    const updateContributionAccountingCategoryRulesMutation = gql`
      mutation UpdateContributionAccountingCategoryRules(
        $account: AccountReferenceInput!
        $rules: [ContributionAccountingCategoryRuleInput!]!
      ) {
        updateContributionAccountingCategoryRules(account: $account, rules: $rules) {
          id
        }
      }
    `;

    it('fails if user is not authenticated', async () => {
      const host = await fakeActiveHost();
      const result = await graphqlQueryV2(updateContributionAccountingCategoryRulesMutation, {
        account: { legacyId: host.id },
        rules: [],
      });

      expect(result.errors[0].message).to.equal(
        'You must be logged in as an admin of this account to update its contribution accounting category rules',
      );
    });

    it('fails if the token does not have the right scope', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({
        data: { features: { [FEATURE.ACCOUNTING_CATEGORIZATION_RULES]: true }, isFirstPartyHost: true },
        admin,
      });
      const userToken = await fakeUserToken({ scope: ['account'], UserId: admin.id });
      const result = await oAuthGraphqlQueryV2(
        updateContributionAccountingCategoryRulesMutation,
        { account: { legacyId: host.id }, rules: [] },
        userToken,
      );

      expect(result.errors[0].message).to.equal('The User Token is not allowed for operations in scope "host".');
    });

    it('fails if user is not authorized to update contribution accounting category rules', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({
        data: { features: { [FEATURE.ACCOUNTING_CATEGORIZATION_RULES]: true }, isFirstPartyHost: true },
        admin,
      });
      const randomUser = await fakeUser();
      const result = await graphqlQueryV2(
        updateContributionAccountingCategoryRulesMutation,
        { account: { legacyId: host.id }, rules: [] },
        randomUser,
      );

      expect(result.errors[0].message).to.equal(
        'You must be logged in as an admin of this account to update its contribution accounting category rules',
      );
    });

    it('fails if contribution accounting category rules are not set at the host level', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({
        hasMoneyManagement: false,
        data: { features: { [FEATURE.ACCOUNTING_CATEGORIZATION_RULES]: true }, isFirstPartyHost: true },
        admin,
      });
      const result = await graphqlQueryV2(
        updateContributionAccountingCategoryRulesMutation,
        { account: { legacyId: host.id }, rules: [] },
        admin,
      );

      expect(result.errors[0].message).to.equal(
        'Contribution accounting category rules can only be set at the host level',
      );
    });

    it('fails if the rule to update does not exist', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({
        data: { features: { [FEATURE.ACCOUNTING_CATEGORIZATION_RULES]: true }, isFirstPartyHost: true },
        admin,
      });
      const category = await fakeAccountingCategory({ CollectiveId: host.id });
      const result = await graphqlQueryV2(
        updateContributionAccountingCategoryRulesMutation,
        {
          account: { legacyId: host.id },
          rules: [
            {
              id: 'unknown-rule-id',
              accountingCategory: { id: idEncode(category.id, 'accounting-category') },
              name: 'Rule',
              enabled: true,
              predicates: [],
            },
          ],
        },
        admin,
      );

      expect(result.errors![0].message).to.equal('Contribution accounting category rule not found');
    });

    it('fails if the target category belongs to another host', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({
        data: { features: { [FEATURE.ACCOUNTING_CATEGORIZATION_RULES]: true }, isFirstPartyHost: true },
        admin,
      });
      const otherHostCategory = await fakeAccountingCategory();
      const result = await graphqlQueryV2(
        updateContributionAccountingCategoryRulesMutation,
        {
          account: { legacyId: host.id },
          rules: [
            {
              accountingCategory: { id: idEncode(otherHostCategory.id, 'accounting-category') },
              name: 'Rule',
              enabled: true,
              predicates: [{ subject: 'description', operator: 'contains', value: 'foo' }],
            },
          ],
        },
        admin,
      );

      expect(result.errors[0].message).to.equal('This accounting category is not allowed for this host');
    });

    it('fails if the target category is a balance or clearing account', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({
        data: { features: { [FEATURE.ACCOUNTING_CATEGORIZATION_RULES]: true }, isFirstPartyHost: true },
        admin,
      });

      for (const kind of ['BALANCE_ACCOUNT', 'CLEARING_ACCOUNT'] as const) {
        const category = await fakeAccountingCategory({ CollectiveId: host.id, kind });
        const result = await graphqlQueryV2(
          updateContributionAccountingCategoryRulesMutation,
          {
            account: { legacyId: host.id },
            rules: [
              {
                accountingCategory: { id: idEncode(category.id, 'accounting-category') },
                name: 'Rule',
                enabled: true,
                predicates: [{ subject: 'description', operator: 'contains', value: 'foo' }],
              },
            ],
          },
          admin,
        );

        expect(result.errors[0].message).to.equal(
          'Contribution accounting category rules can only target contribution or added funds categories',
        );
      }
    });

    it('updates contribution accounting category rules successfully', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({
        data: { features: { [FEATURE.ACCOUNTING_CATEGORIZATION_RULES]: true }, isFirstPartyHost: true },
        admin,
      });
      const accountingCategory = await fakeAccountingCategory({ CollectiveId: host.id });

      const initialRulesInput = [
        {
          accountingCategory: { id: idEncode(accountingCategory.id, 'accounting-category') },
          name: 'Rule A',
          enabled: true,
          predicates: [
            {
              subject: 'description',
              operator: 'contains',
              value: 'foo',
            },
          ],
        },
        {
          accountingCategory: { id: idEncode(accountingCategory.id, 'accounting-category') },
          name: 'Rule B',
          enabled: true,
          predicates: [
            {
              subject: 'amount',
              operator: 'gte',
              value: 1000,
            },
          ],
        },
      ];

      const result1 = await graphqlQueryV2(
        updateContributionAccountingCategoryRulesMutation,
        { account: { legacyId: host.id }, rules: initialRulesInput },
        admin,
      );

      expect(result1.errors).to.not.exist;

      const createdRules = await AccountingCategoryRule.findAll({
        where: { CollectiveId: host.id },
        order: [['order', 'ASC']],
      });
      expect(createdRules).to.have.length(2);
      expect(createdRules[0].name).to.equal('Rule A');
      expect(createdRules[1].name).to.equal('Rule B');
      expect(createdRules[0].order).to.equal(0);
      expect(createdRules[1].order).to.equal(1);
      expect(createdRules[0].AccountingCategoryId).to.equal(accountingCategory.id);
      expect(createdRules[1].AccountingCategoryId).to.equal(accountingCategory.id);

      // Update + Add (and implicitly remove the second initial rule)
      const result2 = await graphqlQueryV2(
        updateContributionAccountingCategoryRulesMutation,
        {
          account: { legacyId: host.id },
          rules: [
            {
              id: createdRules[0].publicId,
              accountingCategory: { id: idEncode(accountingCategory.id, 'accounting-category') },
              name: 'Rule A - edited',
              enabled: false,
              predicates: [
                {
                  subject: 'description',
                  operator: 'contains',
                  value: 'bar',
                },
              ],
            },
            {
              accountingCategory: { id: accountingCategory.publicId },
              name: 'Rule C',
              enabled: true,
              predicates: [
                {
                  subject: 'currency',
                  operator: 'eq',
                  value: 'USD',
                },
              ],
            },
          ],
        },
        admin,
      );

      expect(result2.errors).to.not.exist;

      const updatedRules = await AccountingCategoryRule.findAll({
        where: { CollectiveId: host.id },
        order: [['order', 'ASC']],
      });
      expect(updatedRules).to.have.length(2);

      const updatedRuleA = updatedRules.find(r => r.id === createdRules[0].id);
      const ruleC = updatedRules.find(r => r.name === 'Rule C');

      expect(updatedRuleA).to.exist;
      expect(updatedRuleA.enabled).to.be.false;
      expect(updatedRuleA.name).to.equal('Rule A - edited');
      expect(updatedRuleA.order).to.equal(0);

      expect(ruleC).to.exist;
      expect(ruleC.enabled).to.be.true;
      expect(ruleC.order).to.equal(1);

      // The original "Rule B" should have been deleted
      expect(updatedRules.find(r => r.id === createdRules[1].id)).to.not.exist;
    });

    it('fails if trying to update a rule from another account by passing its id', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({
        data: { features: { [FEATURE.ACCOUNTING_CATEGORIZATION_RULES]: true }, isFirstPartyHost: true },
        admin,
      });
      const anotherHostAdmin = await fakeUser();
      const anotherHost = await fakeActiveHost({
        data: { features: { [FEATURE.ACCOUNTING_CATEGORIZATION_RULES]: true }, isFirstPartyHost: true },
        admin: anotherHostAdmin,
      });
      const accountingCategory = await fakeAccountingCategory({ CollectiveId: host.id });
      const anotherHostAccountingCategory = await fakeAccountingCategory({ CollectiveId: anotherHost.id });
      const anotherHostRule = await AccountingCategoryRule.create({
        CollectiveId: anotherHost.id,
        AccountingCategoryId: anotherHostAccountingCategory.id,
        name: 'Another host rule',
        enabled: true,
        type: 'CONTRIBUTION',
        predicates: [
          {
            subject: ContributionAccountingCategoryRuleSubject.description,
            operator: ContributionAccountingCategoryRuleOperator.contains,
            value: 'other-host',
          },
        ],
        order: 0,
      });

      const result = await graphqlQueryV2(
        updateContributionAccountingCategoryRulesMutation,
        {
          account: { legacyId: host.id },
          rules: [
            {
              id: anotherHostRule.publicId,
              accountingCategory: { id: idEncode(accountingCategory.id, 'accounting-category') },
              name: 'Malicious update',
              enabled: false,
              predicates: [{ subject: 'description', operator: 'contains', value: 'hacked' }],
            },
          ],
        },
        admin,
      );

      expect(result.errors).to.exist;

      const updatedAnotherHostRule = await AccountingCategoryRule.findByPk(anotherHostRule.id);
      expect(updatedAnotherHostRule.name).to.equal('Another host rule');
      expect(updatedAnotherHostRule.enabled).to.be.true;
      expect(updatedAnotherHostRule.predicates).to.deep.equal([
        { subject: 'description', operator: 'contains', value: 'other-host' },
      ]);

      const hostRules = await AccountingCategoryRule.findAll({ where: { CollectiveId: host.id } });
      expect(hostRules).to.have.length(0);
    });

    it('fails if predicate "toAccount" references an unknown account', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({
        data: { features: { [FEATURE.ACCOUNTING_CATEGORIZATION_RULES]: true }, isFirstPartyHost: true },
        admin,
      });
      const accountingCategory = await fakeAccountingCategory({ CollectiveId: host.id });

      const result = await graphqlQueryV2(
        updateContributionAccountingCategoryRulesMutation,
        {
          account: { legacyId: host.id },
          rules: [
            {
              accountingCategory: { id: idEncode(accountingCategory.id, 'accounting-category') },
              name: 'Invalid toAccount rule',
              enabled: true,
              predicates: [
                {
                  subject: 'toAccount',
                  operator: 'eq',
                  // Encodes a non-existing account id
                  value: idEncode(9999999, 'account'),
                },
              ],
            },
          ],
        },
        admin,
      );

      expect(result.errors[0].message).to.include('Invalid value');
    });

    it('fails if predicate expecting an array receives a string', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({
        data: { features: { [FEATURE.ACCOUNTING_CATEGORIZATION_RULES]: true }, isFirstPartyHost: true },
        admin,
      });
      const accountingCategory = await fakeAccountingCategory({ CollectiveId: host.id });

      const result = await graphqlQueryV2(
        updateContributionAccountingCategoryRulesMutation,
        {
          account: { legacyId: host.id },
          rules: [
            {
              accountingCategory: { id: idEncode(accountingCategory.id, 'accounting-category') },
              name: 'Invalid frequency rule',
              enabled: true,
              predicates: [
                {
                  subject: 'frequency',
                  operator: 'in',
                  // Should be an array of intervals, but is a single string
                  value: 'month',
                },
              ],
            },
          ],
        },
        admin,
      );

      expect(result.errors[0].message).to.include('Invalid value');
    });
  });
});
