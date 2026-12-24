import { expect } from 'chai';
import gql from 'fake-tag';

import POLICIES from '../../../../../server/constants/policies';
import roles from '../../../../../server/constants/roles';
import { EntityShortIdPrefix } from '../../../../../server/lib/permalink/entity-map';
import { Expense, User } from '../../../../../server/models';
import PayoutMethod, { PayoutMethodTypes } from '../../../../../server/models/PayoutMethod';
import {
  fakeActiveHost,
  fakeCollective,
  fakeComment,
  fakeExpense,
  fakePayoutMethod,
  fakeUser,
  fakeVendor,
  fakeVirtualCard,
} from '../../../../test-helpers/fake-data';
import { expectNoErrorsFromResult, graphqlQueryV2, resetTestDB, traverse } from '../../../../utils';

const SECRET_TAX_ID = 'FRXX999999997';

describe('server/graphql/v2/query/ExpenseQuery', () => {
  before(resetTestDB);

  describe('Permissions', () => {
    let expense,
      draftExpense: Expense,
      ownerUser: User,
      collectiveAdminUser: User,
      hostAdminUser: User,
      hostAccountantUser: User,
      randomUser: User,
      payoutMethod: PayoutMethod;

    const expenseQuery = gql`
      query Expense($id: Int!, $draftKey: String) {
        expense(expense: { legacyId: $id }, draftKey: $draftKey) {
          id
          draft
          payee {
            id
            name
            legalName
          }
          attachedFiles {
            url
          }
          items {
            id
            url
          }
          payoutMethod {
            id
            type
            data
          }
          taxes {
            idNumber
          }
          permissions {
            editAccountingCategory {
              allowed
              reason
            }
            approve {
              allowed
              reason
            }
          }
        }
      }
    `;

    before(async () => {
      ownerUser = await fakeUser({}, { legalName: 'A Legal Name' });
      hostAdminUser = await fakeUser();
      hostAccountantUser = await fakeUser();
      collectiveAdminUser = await fakeUser();
      randomUser = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdminUser.collective });
      await host.addUserWithRole(hostAccountantUser, roles.ACCOUNTANT);
      const collective = await fakeCollective({ admin: collectiveAdminUser.collective, HostCollectiveId: host.id });
      payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, data: { content: 'Test content' } });
      expense = await fakeExpense({
        FromCollectiveId: ownerUser.collective.id,
        CollectiveId: collective.id,
        PayoutMethodId: payoutMethod.id,
        data: {
          taxes: [{ type: 'VAT', rate: 0.2, idNumber: SECRET_TAX_ID }],
        },
      });
      draftExpense = await fakeExpense({
        FromCollectiveId: ownerUser.collective.id,
        CollectiveId: collective.id,
        PayoutMethodId: payoutMethod.id,
        status: 'DRAFT',
        data: {
          draftKey: 'a-valid-draft-key',
          // Draft data
          description: 'A description',
          payeeLocation: { country: 'FR' },
          items: [
            {
              url: 'https://opencollective.com',
              amount: 1000,
              description: 'A description',
            },
          ],
          payee: {
            name: 'A name',
            slug: 'a-slug',
            id: 4242,
            legalName: 'A legal name',
            email: 'test@opencollective.com',
            organization: {
              name: 'An organization name',
            },
          },
        },
      });
    });

    it('can only see Payout method data if allowed (general case)', async () => {
      // Query
      const queryParams = { id: expense.id };
      const resultUnauthenticated = await graphqlQueryV2(expenseQuery, queryParams);
      const resultAsOwner = await graphqlQueryV2(expenseQuery, queryParams, ownerUser);
      const resultAsCollectiveAdmin = await graphqlQueryV2(expenseQuery, queryParams, collectiveAdminUser);
      const resultAsHostAdmin = await graphqlQueryV2(expenseQuery, queryParams, hostAdminUser);
      const resultAsHostAccountant = await graphqlQueryV2(expenseQuery, queryParams, hostAccountantUser);
      const resultAsRandomUser = await graphqlQueryV2(expenseQuery, queryParams, randomUser);

      // Check results
      expect(resultUnauthenticated.data.expense.payoutMethod.data).to.be.null;
      expect(resultAsRandomUser.data.expense.payoutMethod.data).to.be.null;
      expect(resultAsCollectiveAdmin.data.expense.payoutMethod.data).to.be.null;
      expect(resultAsOwner.data.expense.payoutMethod.data).to.deep.equal(payoutMethod.data);
      expect(resultAsHostAdmin.data.expense.payoutMethod.data).to.deep.equal(payoutMethod.data);
      expect(resultAsHostAccountant.data.expense.payoutMethod.data).to.deep.equal(payoutMethod.data);
    });

    it('can only see Payout method data if allowed (with special policy)', async () => {
      await expense.collective.update({
        data: {
          ...expense.collective.data,
          policies: {
            [POLICIES.COLLECTIVE_ADMINS_CAN_SEE_PAYOUT_METHODS]: true,
          },
        },
      });

      // Query
      const queryParams = { id: expense.id };
      const resultUnauthenticated = await graphqlQueryV2(expenseQuery, queryParams);
      const resultAsOwner = await graphqlQueryV2(expenseQuery, queryParams, ownerUser);
      const resultAsCollectiveAdmin = await graphqlQueryV2(expenseQuery, queryParams, collectiveAdminUser);
      const resultAsHostAdmin = await graphqlQueryV2(expenseQuery, queryParams, hostAdminUser);
      const resultAsHostAccountant = await graphqlQueryV2(expenseQuery, queryParams, hostAccountantUser);
      const resultAsRandomUser = await graphqlQueryV2(expenseQuery, queryParams, randomUser);

      // Check results
      expect(resultUnauthenticated.data.expense.payoutMethod.data).to.be.null;
      expect(resultAsRandomUser.data.expense.payoutMethod.data).to.be.null;
      expect(resultAsCollectiveAdmin.data.expense.payoutMethod.data).to.deep.equal(payoutMethod.data);
      expect(resultAsOwner.data.expense.payoutMethod.data).to.deep.equal(payoutMethod.data);
      expect(resultAsHostAdmin.data.expense.payoutMethod.data).to.deep.equal(payoutMethod.data);
      expect(resultAsHostAccountant.data.expense.payoutMethod.data).to.deep.equal(payoutMethod.data);

      await expense.collective.update({ data: { ...expense.collective.data, policies: {} } });
    });

    it('can only see uploaded files URLs if owner, or collective/host admin/accountant', async () => {
      // Query
      const queryParams = { id: expense.id };
      const resultUnauthenticated = await graphqlQueryV2(expenseQuery, queryParams);
      const resultAsOwner = await graphqlQueryV2(expenseQuery, queryParams, ownerUser);
      const resultAsCollectiveAdmin = await graphqlQueryV2(expenseQuery, queryParams, collectiveAdminUser);
      const resultAsHostAdmin = await graphqlQueryV2(expenseQuery, queryParams, hostAdminUser);
      const resultAsRandomUser = await graphqlQueryV2(expenseQuery, queryParams, randomUser);
      const resultAsHostAccountant = await graphqlQueryV2(expenseQuery, queryParams, hostAccountantUser);

      // Check results
      const expectFilesToBeNull = data => {
        expect(data.expense.attachedFiles).to.be.null;
        data.expense.items.forEach(item => {
          expect(item.url).to.be.null;
        });
      };

      const expectFilesToNotBeNull = data => {
        expect(data.expense.attachedFiles).to.not.be.null;
        data.expense.items.forEach(item => {
          expect(item.url).to.not.be.null;
        });
      };

      expectFilesToBeNull(resultUnauthenticated.data);
      expectFilesToBeNull(resultAsRandomUser.data);
      expectFilesToNotBeNull(resultAsCollectiveAdmin.data);
      expectFilesToNotBeNull(resultAsHostAccountant.data);
      expectFilesToNotBeNull(resultAsOwner.data);
      expectFilesToNotBeNull(resultAsHostAdmin.data);
    });

    it('can only see taxes idNumber if allowed (same as invoice info)', async () => {
      const queryParams = { id: expense.id };
      const resultUnauthenticated = await graphqlQueryV2(expenseQuery, queryParams);
      const resultAsOwner = await graphqlQueryV2(expenseQuery, queryParams, ownerUser);
      const resultAsCollectiveAdmin = await graphqlQueryV2(expenseQuery, queryParams, collectiveAdminUser);
      const resultAsHostAdmin = await graphqlQueryV2(expenseQuery, queryParams, hostAdminUser);
      const resultAsHostAccountant = await graphqlQueryV2(expenseQuery, queryParams, hostAccountantUser);
      const resultAsRandomUser = await graphqlQueryV2(expenseQuery, queryParams, randomUser);

      expect(resultUnauthenticated.data.expense.taxes[0].idNumber).to.be.null;
      expect(resultAsRandomUser.data.expense.taxes[0].idNumber).to.be.null;
      expect(resultAsOwner.data.expense.taxes[0].idNumber).to.equal(SECRET_TAX_ID);
      expect(resultAsCollectiveAdmin.data.expense.taxes[0].idNumber).to.equal(SECRET_TAX_ID);
      expect(resultAsHostAdmin.data.expense.taxes[0].idNumber).to.equal(SECRET_TAX_ID);
      expect(resultAsHostAccountant.data.expense.taxes[0].idNumber).to.equal(SECRET_TAX_ID);
    });

    it('can only see virtual card if host or collective admin', async () => {
      const assignee = await fakeUser();
      const virtualCard = await fakeVirtualCard({
        CollectiveId: expense.CollectiveId,
        HostCollectiveId: expense.collective.HostCollectiveId,
        UserId: assignee.id,
        name: 'Team Card',
        last4: '1234',
        privateData: { cardNumber: '4111111111111234', cvv: 'FAKESECRET_q3r4s5t6u7v8w9x0y1z2' },
      });
      const chargeExpense = await fakeExpense({
        type: 'CHARGE',
        FromCollectiveId: ownerUser.collective.id,
        CollectiveId: expense.CollectiveId,
        VirtualCardId: virtualCard.id,
      });

      const virtualCardQuery = gql`
        query ExpenseVirtualCard($id: Int!) {
          expense(expense: { legacyId: $id }) {
            id
            virtualCard {
              id
              name
              last4
              privateData
            }
          }
        }
      `;

      const queryParams = { id: chargeExpense.id };
      const resultUnauthenticated = await graphqlQueryV2(virtualCardQuery, queryParams);
      const resultAsOwner = await graphqlQueryV2(virtualCardQuery, queryParams, ownerUser);
      const resultAsAssignee = await graphqlQueryV2(virtualCardQuery, queryParams, assignee);
      const resultAsCollectiveAdmin = await graphqlQueryV2(virtualCardQuery, queryParams, collectiveAdminUser);
      const resultAsHostAdmin = await graphqlQueryV2(virtualCardQuery, queryParams, hostAdminUser);
      const resultAsHostAccountant = await graphqlQueryV2(virtualCardQuery, queryParams, hostAccountantUser);
      const resultAsRandomUser = await graphqlQueryV2(virtualCardQuery, queryParams, randomUser);

      expect(resultUnauthenticated.data.expense.virtualCard).to.be.null;
      expect(resultAsRandomUser.data.expense.virtualCard).to.be.null;
      expect(resultAsOwner.data.expense.virtualCard).to.be.null;
      expect(resultAsAssignee.data.expense.virtualCard).to.be.null;
      expect(resultAsHostAccountant.data.expense.virtualCard).to.be.null;

      const expectedVirtualCard = {
        id: virtualCard.id,
        name: 'Team Card',
        last4: '1234',
        privateData: { cardNumber: '4111111111111234', cvv: 'FAKESECRET_q3r4s5t6u7v8w9x0y1z2' },
      };
      expect(resultAsCollectiveAdmin.data.expense.virtualCard).to.deep.equal(expectedVirtualCard);
      expect(resultAsHostAdmin.data.expense.virtualCard).to.deep.equal(expectedVirtualCard);
    });

    it('can only see payee legalName if self or host admin', async () => {
      // Query
      const queryParams = { id: expense.id };
      const resultUnauthenticated = await graphqlQueryV2(expenseQuery, queryParams);
      const resultAsOwner = await graphqlQueryV2(expenseQuery, queryParams, ownerUser);
      const resultAsCollectiveAdmin = await graphqlQueryV2(expenseQuery, queryParams, collectiveAdminUser);
      const resultAsHostAccountant = await graphqlQueryV2(expenseQuery, queryParams, hostAccountantUser);
      const resultAsHostAdmin = await graphqlQueryV2(expenseQuery, queryParams, hostAdminUser);
      const resultAsRandomUser = await graphqlQueryV2(expenseQuery, queryParams, randomUser);

      // Check results
      expect(resultUnauthenticated.data.expense.payee.legalName).to.be.null;
      expect(resultAsRandomUser.data.expense.payee.legalName).to.be.null;
      expect(resultAsCollectiveAdmin.data.expense.payee.legalName).to.equal('A Legal Name');
      expect(resultAsHostAccountant.data.expense.payee.legalName).to.equal('A Legal Name');
      expect(resultAsOwner.data.expense.payee.legalName).to.equal('A Legal Name');
      expect(resultAsHostAdmin.data.expense.payee.legalName).to.equal('A Legal Name');
    });

    it('can only see the legal name of the author of an invitation if self', async () => {
      // Until the draft is submitted, its payee is the author of the invitation
      const queryParams = { id: draftExpense.id };
      for (const status of ['INVITE_DECLINED', 'DRAFT'] as const) {
        await draftExpense.update({ status });
        const resultWithDraftKey = await graphqlQueryV2(expenseQuery, {
          ...queryParams,
          draftKey: 'a-valid-draft-key',
        });
        const resultAsCollectiveAdmin = await graphqlQueryV2(expenseQuery, queryParams, collectiveAdminUser);
        const resultAsHostAdmin = await graphqlQueryV2(expenseQuery, queryParams, hostAdminUser);
        const resultAsAuthor = await graphqlQueryV2(expenseQuery, queryParams, ownerUser);

        expect(resultWithDraftKey.data.expense.payee.legalName).to.be.null;
        expect(resultAsCollectiveAdmin.data.expense.payee.legalName).to.be.null;
        expect(resultAsHostAdmin.data.expense.payee.legalName).to.be.null;
        expect(resultAsAuthor.data.expense.payee.legalName).to.equal('A Legal Name');
      }
    });

    it('can fetch extended permission informations', async () => {
      // Query
      const queryParams = { id: expense.id };
      const resultUnauthenticated = await graphqlQueryV2(expenseQuery, queryParams);
      const resultAsCollectiveAdmin = await graphqlQueryV2(expenseQuery, queryParams, collectiveAdminUser);
      const resultAsHostAccountant = await graphqlQueryV2(expenseQuery, queryParams, hostAccountantUser);
      const resultAsRandomUser = await graphqlQueryV2(expenseQuery, queryParams, randomUser);

      expect(resultUnauthenticated.data.expense.permissions.approve).to.deep.equal({
        allowed: false,
        reason: 'UNSUPPORTED_USER_FEATURE',
      });

      expect(resultAsRandomUser.data.expense.permissions.approve).to.deep.equal({
        allowed: false,
        reason: 'MINIMAL_CONDITION_NOT_MET',
      });

      expect(resultAsCollectiveAdmin.data.expense.permissions.approve).to.deep.equal({
        allowed: true,
        reason: null,
      });

      expect(resultAsHostAccountant.data.expense.permissions.approve).to.deep.equal({
        allowed: false,
        reason: 'MINIMAL_CONDITION_NOT_MET',
      });
    });

    it('can fetch an expense by publicId', async () => {
      const publicId = `${EntityShortIdPrefix.Expense}_${expense.id}`;
      await expense.update({ publicId });

      const expenseByPublicIdQuery = gql`
        query ExpenseByPublicId($id: String!, $draftKey: String) {
          expense(expense: { id: $id }, draftKey: $draftKey) {
            id
            legacyId
          }
        }
      `;

      const result = await graphqlQueryV2(expenseByPublicIdQuery, { id: publicId });

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.expense.legacyId).to.eq(expense.id);
    });

    it('supports public ids, internal ids and encoded ids with the deprecated `id` argument', async () => {
      const publicId = `${EntityShortIdPrefix.Expense}_${expense.id}_deprecated`;
      await expense.update({ publicId });

      const deprecatedIdQuery = gql`
        query ExpenseByDeprecatedId($id: String!) {
          expense(id: $id) {
            id
            legacyId
          }
        }
      `;

      const resultByPublicId = await graphqlQueryV2(deprecatedIdQuery, { id: publicId });
      expectNoErrorsFromResult(resultByPublicId);
      expect(resultByPublicId.data.expense.legacyId).to.eq(expense.id);

      const resultByInternalId = await graphqlQueryV2(deprecatedIdQuery, { id: String(expense.id) });
      expectNoErrorsFromResult(resultByInternalId);
      expect(resultByInternalId.data.expense.legacyId).to.eq(expense.id);

      const resultByEncodedId = await graphqlQueryV2(deprecatedIdQuery, { id: resultByPublicId.data.expense.id });
      expectNoErrorsFromResult(resultByEncodedId);
      expect(resultByEncodedId.data.expense.legacyId).to.eq(expense.id);

      const resultUnknownPublicId = await graphqlQueryV2(deprecatedIdQuery, {
        id: `${EntityShortIdPrefix.Expense}_doesNotExist`,
      });
      expectNoErrorsFromResult(resultUnknownPublicId);
      expect(resultUnknownPublicId.data.expense).to.be.null;
    });

    it('cannot see private details if not allowed', async () => {
      const queryParams = { id: draftExpense.id };
      const resultUnauthenticated = await graphqlQueryV2(expenseQuery, queryParams);
      const resultAsRandomUser = await graphqlQueryV2(expenseQuery, queryParams, randomUser);
      const expectedData = {
        items: [{ amount: 1000, description: 'A description' }],
        payee: {
          id: 4242,
          name: 'A name',
          organization: { name: 'An organization name' },
          slug: 'a-slug',
        },
      };

      expect(resultUnauthenticated.data.expense.draft).to.deep.eq(expectedData);
      expect(resultAsRandomUser.data.expense.draft).to.deep.eq(expectedData);
    });

    it('can see private details if allowed', async () => {
      // Query
      const queryParams = { id: draftExpense.id };
      const resultAsOwner = await graphqlQueryV2(expenseQuery, queryParams, ownerUser);
      const resultAsCollectiveAdmin = await graphqlQueryV2(expenseQuery, queryParams, collectiveAdminUser);
      const resultAsHostAdmin = await graphqlQueryV2(expenseQuery, queryParams, hostAdminUser);
      const resultAsHostAccountant = await graphqlQueryV2(expenseQuery, queryParams, hostAccountantUser);
      const resultWithDraftKey = await graphqlQueryV2(expenseQuery, { ...queryParams, draftKey: 'a-valid-draft-key' });

      // Check results
      const expectedData = {
        items: [{ amount: 1000, description: 'A description', url: 'https://opencollective.com' }],
        payeeLocation: { country: 'FR' },
        payee: {
          id: 4242,
          email: 'test@opencollective.com',
          legalName: 'A legal name',
          name: 'A name',
          organization: { name: 'An organization name' },
          slug: 'a-slug',
        },
      };

      expect(resultWithDraftKey.data.expense.draft).to.deep.equal(expectedData);
      expect(resultAsCollectiveAdmin.data.expense.draft).to.deep.equal(expectedData);
      expect(resultAsOwner.data.expense.draft).to.deep.equal(expectedData);
      expect(resultAsHostAdmin.data.expense.draft).to.deep.equal(expectedData);
      expect(resultAsHostAccountant.data.expense.draft).to.deep.equal(expectedData);
    });

    it('returns the payout method of a draft with its key, unless it belongs to a vendor', async () => {
      const queryParams = { id: draftExpense.id, draftKey: 'a-valid-draft-key' };
      const result = await graphqlQueryV2(expenseQuery, queryParams);
      expect(result.data.expense.payoutMethod.data).to.deep.equal(payoutMethod.data);

      const vendor = await fakeVendor();
      const vendorPayoutMethod = await fakePayoutMethod({ CollectiveId: vendor.id, isSaved: true });
      await draftExpense.update({ PayoutMethodId: vendorPayoutMethod.id });
      const resultWithVendor = await graphqlQueryV2(expenseQuery, queryParams);
      await vendor.destroy();
      const resultWithDeletedVendor = await graphqlQueryV2(expenseQuery, queryParams);
      await draftExpense.update({ PayoutMethodId: payoutMethod.id });
      expect(resultWithVendor.data.expense.payoutMethod.data).to.be.null;
      expect(resultWithDeletedVendor.data.expense.payoutMethod.data).to.be.null;
    });

    it('only returns the type of the payout method given in a draft to the team of the collective', async () => {
      const { collective } = expense;
      const collectiveAccountantUser = await fakeUser();
      await collective.addUserWithRole(collectiveAccountantUser, roles.ACCOUNTANT);
      const draftPayeeUser = await fakeUser();
      const draftPayoutMethod = { type: 'OTHER', data: { content: 'Draft content' } };
      const draftWithPayoutMethod = await fakeExpense({
        UserId: ownerUser.id,
        FromCollectiveId: ownerUser.collective.id,
        CollectiveId: collective.id,
        status: 'DRAFT',
        data: {
          draftKey: 'a-valid-draft-key',
          payee: draftPayeeUser.collective.minimal,
          payoutMethod: draftPayoutMethod,
        },
      });
      const getDraftPayoutMethod = async (user: User | null, draftKey?: string) => {
        const result = await graphqlQueryV2(expenseQuery, { id: draftWithPayoutMethod.id, draftKey }, user);
        expectNoErrorsFromResult(result);
        return result.data.expense.draft.payoutMethod;
      };

      expect(await getDraftPayoutMethod(randomUser)).to.not.exist;
      for (const user of [collectiveAdminUser, collectiveAccountantUser]) {
        expect(await getDraftPayoutMethod(user)).to.deep.equal({ type: 'OTHER' });
      }
      for (const user of [ownerUser, draftPayeeUser, hostAdminUser, hostAccountantUser]) {
        expect(await getDraftPayoutMethod(user)).to.deep.equal(draftPayoutMethod);
      }
      expect(await getDraftPayoutMethod(null, 'a-valid-draft-key')).to.deep.equal(draftPayoutMethod);

      // Same policy as for the payout method of a submitted expense
      const policies = { [POLICIES.COLLECTIVE_ADMINS_CAN_SEE_PAYOUT_METHODS]: true };
      await collective.update({ data: { ...collective.data, policies } });
      expect(await getDraftPayoutMethod(collectiveAdminUser)).to.deep.equal(draftPayoutMethod);
      await collective.update({ data: { ...collective.data, policies: {} } });
    });

    it('redacts taxes idNumber in draft for unauthorized viewers (singular read)', async () => {
      const draftPayeeUser = await fakeUser();
      const draftWithTaxes = await fakeExpense({
        UserId: ownerUser.id,
        FromCollectiveId: ownerUser.collective.id,
        CollectiveId: expense.CollectiveId,
        status: 'DRAFT',
        data: {
          draftKey: 'tax-draft-key-singular',
          payee: { email: draftPayeeUser.email },
          taxes: [
            { type: 'VAT', rate: 0.2, idNumber: SECRET_TAX_ID },
            { type: 'GST', rate: 0.1, idNumber: 'GST-SECRET-123' },
          ],
        },
      });

      const draftTaxesQuery = gql`
        query DraftTaxes($id: Int!) {
          expense(expense: { legacyId: $id }) {
            id
            draft
            taxes {
              idNumber
            }
          }
        }
      `;

      const queryParams = { id: draftWithTaxes.id };
      const resultUnauthenticated = await graphqlQueryV2(draftTaxesQuery, queryParams);
      const resultAsRandomUser = await graphqlQueryV2(draftTaxesQuery, queryParams, randomUser);
      const resultAsOwner = await graphqlQueryV2(draftTaxesQuery, queryParams, ownerUser);
      const resultAsHostAdmin = await graphqlQueryV2(draftTaxesQuery, queryParams, hostAdminUser);
      const resultAsDraftPayee = await graphqlQueryV2(draftTaxesQuery, queryParams, draftPayeeUser);

      expect(resultUnauthenticated.errors).to.not.exist;
      expect(resultAsRandomUser.errors).to.not.exist;

      // Viewers without invoice-info access keep type/rate but must not receive the tax ID
      for (const result of [resultUnauthenticated, resultAsRandomUser, resultAsDraftPayee]) {
        expect(result.data.expense.draft.taxes).to.have.length(2);
        expect(result.data.expense.draft.taxes[0].type).to.eq('VAT');
        expect(result.data.expense.draft.taxes[0].rate).to.eq(0.2);
        expect(result.data.expense.draft.taxes[0]).to.not.have.property('idNumber');
        expect(result.data.expense.draft.taxes[1].type).to.eq('GST');
        expect(result.data.expense.draft.taxes[1].rate).to.eq(0.1);
        expect(result.data.expense.draft.taxes[1]).to.not.have.property('idNumber');
        // Structured field stays permission-gated
        expect(result.data.expense.taxes[0].idNumber).to.be.null;
      }
      expect(resultAsDraftPayee.data.expense.draft.payee.email).to.eq(draftPayeeUser.email);

      // Authorized viewers keep the full draft tax objects through the authorized path
      expect(resultAsOwner.errors).to.not.exist;
      expect(resultAsHostAdmin.errors).to.not.exist;
      expect(resultAsOwner.data.expense.draft.taxes[0].idNumber).to.eq(SECRET_TAX_ID);
      expect(resultAsOwner.data.expense.draft.taxes[1].idNumber).to.eq('GST-SECRET-123');
      expect(resultAsHostAdmin.data.expense.draft.taxes[0].idNumber).to.eq(SECRET_TAX_ID);
      expect(resultAsHostAdmin.data.expense.draft.taxes[1].idNumber).to.eq('GST-SECRET-123');
      expect(resultAsOwner.data.expense.taxes[0].idNumber).to.eq(SECRET_TAX_ID);
      expect(resultAsHostAdmin.data.expense.taxes[0].idNumber).to.eq(SECRET_TAX_ID);
    });

    it('redacts taxes idNumber in draft for unauthorized viewers (collection read)', async () => {
      const draftWithTaxes = await fakeExpense({
        UserId: ownerUser.id,
        FromCollectiveId: ownerUser.collective.id,
        CollectiveId: expense.CollectiveId,
        status: 'DRAFT',
        data: {
          draftKey: 'tax-draft-key-collection',
          taxes: [
            { type: 'VAT', rate: 0.2, idNumber: SECRET_TAX_ID },
            { type: 'GST', rate: 0.1, idNumber: 'GST-SECRET-123' },
          ],
        },
      });

      const collectionQuery = gql`
        query DraftTaxesCollection($account: AccountReferenceInput!, $status: [ExpenseStatusFilter]) {
          expenses(account: $account, status: $status) {
            nodes {
              legacyId
              draft
            }
          }
        }
      `;

      const variables = { account: { legacyId: expense.CollectiveId }, status: ['DRAFT'] };
      const findDraft = result => {
        expect(result.errors).to.not.exist;
        const node = result.data.expenses.nodes.find(n => n.legacyId === draftWithTaxes.id);
        expect(node, 'draft expense should be visible in collection').to.exist;
        return node.draft;
      };

      const publicDraft = findDraft(await graphqlQueryV2(collectionQuery, variables));
      expect(publicDraft.taxes).to.have.length(2);
      expect(publicDraft.taxes[0].type).to.eq('VAT');
      expect(publicDraft.taxes[0].rate).to.eq(0.2);
      expect(publicDraft.taxes[0]).to.not.have.property('idNumber');
      expect(publicDraft.taxes[1]).to.not.have.property('idNumber');

      const randomDraft = findDraft(await graphqlQueryV2(collectionQuery, variables, randomUser));
      expect(randomDraft.taxes[0]).to.not.have.property('idNumber');
      expect(randomDraft.taxes[1]).to.not.have.property('idNumber');

      const ownerDraft = findDraft(await graphqlQueryV2(collectionQuery, variables, ownerUser));
      expect(ownerDraft.taxes[0].idNumber).to.eq(SECRET_TAX_ID);
      expect(ownerDraft.taxes[1].idNumber).to.eq('GST-SECRET-123');

      const hostAdminDraft = findDraft(await graphqlQueryV2(collectionQuery, variables, hostAdminUser));
      expect(hostAdminDraft.taxes[0].idNumber).to.eq(SECRET_TAX_ID);
      expect(hostAdminDraft.taxes[1].idNumber).to.eq('GST-SECRET-123');
    });

    describe('editAccountingCategory', () => {
      it('can edit accounting category if host admin when using a legacy plan', async () => {
        const host = await expense.collective.getHost();
        await host.update({ plan: 'start-plan-2021' });
        const result = await graphqlQueryV2(expenseQuery, { id: expense.id }, hostAdminUser);
        expect(result.data.expense.permissions.editAccountingCategory).to.deep.equal({
          allowed: true,
          reason: null,
        });
      });
    });
  });

  describe('query comments', () => {
    let collective, expense: Expense, collectiveAdmin: User;
    const expenseQuery = gql`
      query Expense($id: Int!, $limit: Int, $offset: Int) {
        expense(expense: { legacyId: $id }) {
          id
          comments(limit: $limit, offset: $offset) {
            totalCount
            nodes {
              id
              html
              createdAt
              account {
                id
                slug
                currency
                name
                ... on Collective {
                  host {
                    id
                    slug
                  }
                }
              }
            }
          }
        }
      }
    `;

    before(async () => {
      collectiveAdmin = await fakeUser();
      collective = await fakeCollective({ admin: collectiveAdmin.collective });
      expense = await fakeExpense({ CollectiveId: collective.id });
    });

    function populateComments() {
      const buildComment = params =>
        fakeComment({
          FromCollectiveId: collectiveAdmin.CollectiveId,
          ExpenseId: expense.id,
          CollectiveId: expense.CollectiveId,
          ...params,
        });

      return Promise.all(
        [
          { html: 'comment 2', createdAt: new Date('2018-01-02') },
          { html: 'comment 1', createdAt: new Date('2018-01-01') },
          { html: 'comment 8', createdAt: new Date('2018-01-08') },
          { html: 'comment 4', createdAt: new Date('2018-01-04') },
          { html: 'comment 5', createdAt: new Date('2018-01-05') },
          { html: 'comment 6', createdAt: new Date('2018-01-06') },
          { html: 'comment 7', createdAt: new Date('2018-01-07') },
          { html: 'comment 3', createdAt: new Date('2018-01-03') },
          { html: 'comment 9', createdAt: new Date('2018-01-09') },
          { html: 'comment 10', createdAt: new Date('2018-01-10') },
        ].map(buildComment),
      );
    }

    it('get an expense with associated comments empty (unauthenticated)', async () => {
      const result = await graphqlQueryV2(expenseQuery, { id: expense.id, limit: 5, offset: 0 });
      expectNoErrorsFromResult(result);
      expect(result.data.expense.comments).to.be.null;
    });

    it('get an expense with associated comments empty', async () => {
      const result = await graphqlQueryV2(expenseQuery, { id: expense.id, limit: 5, offset: 0 }, collectiveAdmin);
      expectNoErrorsFromResult(result);
      expect(result.data.expense.comments.totalCount).to.equal(0);
      expect(result.data.expense.comments.nodes).to.have.length(0);
    });

    it('get expense with associated comments', async () => {
      const comments = await populateComments();
      const limit = 5;
      const result = await graphqlQueryV2(expenseQuery, { id: expense.id, limit, offset: 0 }, collectiveAdmin);
      expectNoErrorsFromResult(result);
      expect(result.data.expense.comments.totalCount).to.equal(10);
      expect(result.data.expense.comments.nodes).to.have.length(5);

      // Check all fields returned are not null.
      traverse(result, (key, value) => {
        expect(value, key).to.not.be.null;
      });

      // Check comments are returned in the right order.
      comments.slice(0, limit).forEach((_, index) => {
        expect(result.data.expense.comments.nodes[index].html).to.equal(`comment ${index + 1}`);
      });
    });

    it('rejects an order by a field comments do not have', async () => {
      const result = await graphqlQueryV2(
        gql`
          query ExpenseCommentsOrder($id: Int!) {
            expense(expense: { legacyId: $id }) {
              comments(orderBy: { field: EFFECTIVE_DATE, direction: DESC }) {
                nodes {
                  id
                }
              }
            }
          }
        `,
        { id: expense.id },
        collectiveAdmin,
      );
      expect(result.errors).to.have.length(1);
      expect(result.errors[0].message).to.equal('Comments can only be ordered by CREATED_AT');
    });

    it('rejects a negative offset', async () => {
      const result = await graphqlQueryV2(
        gql`
          query ExpenseCommentsNegativeOffset($id: Int!) {
            expense(expense: { legacyId: $id }) {
              comments(offset: -5, limit: 10) {
                nodes {
                  id
                }
              }
            }
          }
        `,
        { id: expense.id },
        collectiveAdmin,
      );
      expect(result.errors).to.have.length(1);
      expect(result.errors[0].message).to.equal('Offset and limit must be positive');
    });

    it('returns an empty page for the largest offset', async () => {
      const result = await graphqlQueryV2(
        gql`
          query ExpenseCommentsLargestOffset($id: Int!) {
            expense(expense: { legacyId: $id }) {
              comments(offset: 2147483647, limit: 10) {
                nodes {
                  id
                }
              }
            }
          }
        `,
        { id: expense.id },
        collectiveAdmin,
      );
      expectNoErrorsFromResult(result);
      expect(result.data.expense.comments.nodes).to.deep.equal([]);
    });

    it('uses the default order when orderBy is explicitly null', async () => {
      const result = await graphqlQueryV2(
        gql`
          query ExpenseCommentsNullOrder($id: Int!) {
            expense(expense: { legacyId: $id }) {
              countOnly: comments(orderBy: null) {
                totalCount
              }
              comments(orderBy: null, limit: 50) {
                totalCount
                nodes {
                  createdAt
                }
              }
            }
          }
        `,
        { id: expense.id },
        collectiveAdmin,
      );
      expectNoErrorsFromResult(result);
      const { countOnly, comments } = result.data.expense;
      expect(countOnly.totalCount).to.be.above(0);
      expect(comments.nodes).to.have.length(comments.totalCount);
      const dates = comments.nodes.map(node => new Date(node.createdAt).getTime());
      expect(dates).to.deep.equal([...dates].sort((a, b) => a - b));
    });
  });
});
