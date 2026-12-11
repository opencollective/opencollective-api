/**
 * Host-only data must only be readable by the host that manages it: not by a host the account only
 * applied to, and not by the next host after the account moves.
 */

import { expect } from 'chai';
import type { Request, Response } from 'express';
import gql from 'fake-tag';
import sinon from 'sinon';

import { CollectiveType } from '../../../../server/constants/collectives';
import OrderStatuses from '../../../../server/constants/order-status';
import roles from '../../../../server/constants/roles';
import { TransactionKind } from '../../../../server/constants/transaction-kind';
import LegalDocumentsController from '../../../../server/controllers/legal-documents';
import { idEncode, IDENTIFIER_TYPES } from '../../../../server/graphql/v2/identifiers';
import emailLib from '../../../../server/lib/email';
import SQLQueries from '../../../../server/lib/queries';
import models, { Collective, User } from '../../../../server/models';
import { PayoutMethodTypes } from '../../../../server/models/PayoutMethod';
import {
  fakeActiveHost,
  fakeCollective,
  fakeExpense,
  fakeIncognitoProfile,
  fakeLegalDocument,
  fakeMember,
  fakeOrder,
  fakePayoutMethod,
  fakeProject,
  fakeRequiredLegalDocument,
  fakeTransaction,
  fakeTransactionsImport,
  fakeTransactionsImportRow,
  fakeUser,
} from '../../../test-helpers/fake-data';
import { graphqlQueryV2, makeRequest, resetCaches, resetTestDB } from '../../../utils';

const REMOVE_HOST = gql`
  mutation RemoveHost($account: AccountReferenceInput!) {
    removeHost(account: $account) {
      id
    }
  }
`;

const APPLY_TO_HOST = gql`
  mutation ApplyToHost($collective: AccountReferenceInput!, $host: AccountReferenceInput!) {
    applyToHost(collective: $collective, host: $host) {
      id
    }
  }
`;

const PROCESS_APPLICATION = gql`
  mutation Process($host: AccountReferenceInput!, $account: AccountReferenceInput!) {
    processHostApplication(host: $host, account: $account, action: APPROVE) {
      account {
        id
      }
    }
  }
`;

const SET_POLICIES = gql`
  mutation SetPolicies($account: AccountReferenceInput!, $policies: PoliciesInput!) {
    setPolicies(account: $account, policies: $policies) {
      id
    }
  }
`;

/** Reload the user with fresh roles, as they change during the scenarios */
const freshUser = async (user: User): Promise<User> => {
  const reloaded = await models.User.findByPk(user.id);
  await reloaded.populateRoles();
  return reloaded;
};

const asUser = async (query: string, variables: Record<string, unknown>, user: User) => {
  const result = await graphqlQueryV2(query, variables, await freshUser(user));
  result.errors && console.error(result.errors);
  expect(result.errors).to.not.exist;
  return result.data;
};

/** Leaves the current host and applies to `host`, as the collective's admin (real mutations) */
const moveToHost = async (collective: Collective, host: Collective, collectiveAdmin: User) => {
  await asUser(REMOVE_HOST, { account: { legacyId: collective.id } }, collectiveAdmin);
  await asUser(
    APPLY_TO_HOST,
    { collective: { legacyId: collective.id }, host: { legacyId: host.id } },
    collectiveAdmin,
  );
  await collective.reload();
  expect(collective.HostCollectiveId).to.eq(host.id);
};

describe('server/graphql/v2/host-only-data-approved-host', () => {
  let sandbox: sinon.SinonSandbox;

  before(async () => {
    await resetTestDB();
    sandbox = sinon.createSandbox();
    sandbox.stub(emailLib, 'sendMessage').resolves();
  });

  after(() => sandbox.restore());

  describe('bank import rows (oficonsortium/opencollective-security#446)', () => {
    const ORDER_QUERY = gql`
      query Order($id: Int!) {
        order(order: { legacyId: $id }) {
          id
          transactionImportRow {
            id
            transactionsImport {
              id
            }
          }
        }
      }
    `;

    const EXPENSE_QUERY = gql`
      query Expense($id: Int!) {
        expense(expense: { legacyId: $id }) {
          id
          transactionImportRow {
            id
          }
        }
      }
    `;

    let vAdmin: User, hAdmin: User, hAccountant: User, xAdmin: User;
    let hostV: Collective, hostH: Collective, collectiveX: Collective, collectiveY: Collective;
    let order, expense;

    before(async () => {
      [vAdmin, hAdmin, hAccountant, xAdmin] = await Promise.all([fakeUser(), fakeUser(), fakeUser(), fakeUser()]);
      hostV = await fakeActiveHost({ admin: vAdmin });
      hostH = await fakeActiveHost({ admin: hAdmin, settings: { apply: true } });
      await fakeMember({
        CollectiveId: hostH.id,
        MemberCollectiveId: hAccountant.CollectiveId,
        role: roles.ACCOUNTANT,
      });
      collectiveX = await fakeCollective({ HostCollectiveId: hostV.id, admin: xAdmin });
      order = await fakeOrder({ CollectiveId: collectiveX.id, status: OrderStatuses.PAID });
      const importV = await fakeTransactionsImport({ CollectiveId: hostV.id, type: 'CSV' });
      await fakeTransactionsImportRow({ TransactionsImportId: importV.id, OrderId: order.id, status: 'LINKED' });

      // V's row linked to an expense of a collective hosted by H
      collectiveY = await fakeCollective({ HostCollectiveId: hostH.id });
      expense = await fakeExpense({ CollectiveId: collectiveY.id, status: 'PENDING' });
      await fakeTransactionsImportRow({ TransactionsImportId: importV.id, ExpenseId: expense.id, status: 'LINKED' });
    });

    it('is visible to the admins of the account that owns the import', async () => {
      const result = await asUser(ORDER_QUERY, { id: order.id }, vAdmin);
      expect(result.order.transactionImportRow).to.exist;
    });

    it('is not visible to a host the collective applied to (pending), nor once it approves', async () => {
      await moveToHost(collectiveX, hostH, xAdmin);
      expect(collectiveX.approvedAt).to.be.null;
      for (const user of [hAdmin, hAccountant]) {
        expect((await asUser(ORDER_QUERY, { id: order.id }, user)).order.transactionImportRow).to.be.null;
      }

      await asUser(
        PROCESS_APPLICATION,
        { host: { legacyId: hostH.id }, account: { legacyId: collectiveX.id } },
        hAdmin,
      );
      for (const user of [hAdmin, hAccountant]) {
        expect((await asUser(ORDER_QUERY, { id: order.id }, user)).order.transactionImportRow).to.be.null;
      }

      // The import owner keeps access
      expect((await asUser(ORDER_QUERY, { id: order.id }, vAdmin)).order.transactionImportRow).to.exist;
    });

    it('is not visible to the host of an expense linked to another host import', async () => {
      const result = await asUser(EXPENSE_QUERY, { id: expense.id }, hAdmin);
      expect(result.expense.transactionImportRow).to.be.null;
    });
  });

  describe('host-only policies (oficonsortium/opencollective-security#458)', () => {
    const SECRET_IBAN = 'DE89370400440532013000-SECRET-PAYEE-IBAN';
    const EXPENSE_QUERY = gql`
      query Expense($id: Int!) {
        expense(expense: { legacyId: $id }) {
          id
          payoutMethod {
            id
            data
          }
        }
      }
    `;

    const setup = async () => {
      const hostA = await fakeActiveHost({ settings: { apply: true } });
      const collectiveAdmin = await fakeUser();
      const collective = await fakeCollective({ admin: collectiveAdmin, HostCollectiveId: hostA.id });
      const payee = await fakeUser();
      const payoutMethod = await fakePayoutMethod({
        type: PayoutMethodTypes.BANK_ACCOUNT,
        CollectiveId: payee.CollectiveId,
        CreatedByUserId: payee.id,
        isSaved: true,
        data: { accountHolderName: 'Payee', currency: 'EUR', type: 'iban', details: { iban: SECRET_IBAN } },
      });
      const paidExpense = await fakeExpense({
        status: 'PAID',
        CollectiveId: collective.id,
        FromCollectiveId: payee.CollectiveId,
        UserId: payee.id,
        PayoutMethodId: payoutMethod.id,
        HostCollectiveId: hostA.id,
      });
      const ownHost = await fakeActiveHost({ admin: collectiveAdmin });
      return { hostA, ownHost, collectiveAdmin, collective, paidExpense };
    };

    it('does not open the expenses paid by a previous host', async () => {
      const { ownHost, collectiveAdmin, collective, paidExpense } = await setup();
      await moveToHost(collective, ownHost, collectiveAdmin);
      expect(collective.approvedAt).to.exist; // Auto-approved, as the collective admin runs the host

      // The new (approved) host can set its policy...
      const policies = { COLLECTIVE_ADMINS_CAN_SEE_PAYOUT_METHODS: true };
      await asUser(SET_POLICIES, { account: { legacyId: collective.id }, policies }, collectiveAdmin);

      // ... but it doesn't apply to the expenses paid by the previous host
      const result = await asUser(EXPENSE_QUERY, { id: paidExpense.id }, collectiveAdmin);
      expect(result.expense.payoutMethod.data).to.be.null;
    });

    it('cannot be set by a host the collective only applied to', async () => {
      const { collective, collectiveAdmin } = await setup();
      const pendingHostAdmin = await fakeUser();
      const pendingHost = await fakeActiveHost({ admin: pendingHostAdmin, settings: { apply: true } });
      await moveToHost(collective, pendingHost, collectiveAdmin);
      expect(collective.approvedAt).to.be.null;

      const result = await graphqlQueryV2(
        SET_POLICIES,
        { account: { legacyId: collective.id }, policies: { COLLECTIVE_ADMINS_CAN_SEE_PAYOUT_METHODS: true } },
        await freshUser(pendingHostAdmin),
      );
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.match(/not allowed to edit the following policies/);
    });
  });

  describe('private notes (oficonsortium/opencollective-security#459)', () => {
    const NOTE_EXPENSE = 'HOST-A-PRIVATE-NOTE-ON-EXPENSE';
    const NOTE_ORDER = 'HOST-A-PRIVATE-NOTE-ON-ORDER';

    const CREATE_COMMENT = gql`
      mutation CreateComment($comment: CommentCreateInput!) {
        createComment(comment: $comment) {
          id
        }
      }
    `;
    const EDIT_COMMENT = gql`
      mutation EditComment($comment: CommentUpdateInput!) {
        editComment(comment: $comment) {
          id
        }
      }
    `;
    const DELETE_COMMENT = gql`
      mutation DeleteComment($id: String!) {
        deleteComment(id: $id) {
          id
        }
      }
    `;
    const NOTES_QUERY = gql`
      query Notes($expenseId: Int!, $orderId: Int!) {
        expense(expense: { legacyId: $expenseId }) {
          id
          comments {
            totalCount
            nodes {
              id
              html
            }
          }
        }
        order(order: { legacyId: $orderId }) {
          id
          comments {
            totalCount
            nodes {
              id
              html
            }
          }
        }
      }
    `;

    const ORDER_NOTES_QUERY = gql`
      query OrderNotes($orderId: Int!) {
        order(order: { legacyId: $orderId }) {
          id
          comments {
            totalCount
            nodes {
              id
              html
            }
          }
        }
      }
    `;
    const SEARCH_COMMENTS_QUERY = gql`
      query SearchNotes($searchTerm: String!) {
        search(searchTerm: $searchTerm, backend: POSTGRES) {
          results {
            comments {
              collection {
                totalCount
                nodes {
                  id
                }
              }
            }
          }
        }
      }
    `;

    const setup = async () => {
      const hostAdminA = await fakeUser();
      const hostA = await fakeActiveHost({ admin: hostAdminA });
      const collectiveAdmin = await fakeUser();
      const collective = await fakeCollective({ admin: collectiveAdmin, HostCollectiveId: hostA.id });
      const expense = await fakeExpense({ status: 'PENDING', CollectiveId: collective.id });
      const order = await fakeOrder({ CollectiveId: collective.id });
      const ownHost = await fakeActiveHost({ admin: collectiveAdmin });

      const createNote = async (entity: Record<string, unknown>, html: string, user: User) =>
        (await asUser(CREATE_COMMENT, { comment: { html, type: 'PRIVATE_NOTE', ...entity } }, user)).createComment.id;
      const expenseNoteId = await createNote(
        { expense: { legacyId: expense.id } },
        `<p>${NOTE_EXPENSE}</p>`,
        hostAdminA,
      );
      const orderNoteId = await createNote({ order: { legacyId: order.id } }, `<p>${NOTE_ORDER}</p>`, hostAdminA);
      return {
        hostAdminA,
        ownHost,
        collectiveAdmin,
        collective,
        expense,
        order,
        expenseNoteId,
        orderNoteId,
        createNote,
      };
    };

    it('are not readable, editable or deletable by the next host', async () => {
      const { ownHost, collectiveAdmin, collective, expense, order, expenseNoteId, orderNoteId, createNote } =
        await setup();
      await moveToHost(collective, ownHost, collectiveAdmin);
      expect(collective.approvedAt).to.exist; // Auto-approved, as the collective admin runs the host

      const notes = await asUser(NOTES_QUERY, { expenseId: expense.id, orderId: order.id }, collectiveAdmin);
      expect(JSON.stringify(notes)).to.not.contain(NOTE_EXPENSE);
      expect(JSON.stringify(notes)).to.not.contain(NOTE_ORDER);
      expect(notes.expense.comments.totalCount).to.eq(0);
      expect(notes.order.comments).to.be.null; // The order was created under the previous host

      for (const id of [expenseNoteId, orderNoteId]) {
        const edit = await graphqlQueryV2(
          EDIT_COMMENT,
          { comment: { id, html: 'x' } },
          await freshUser(collectiveAdmin),
        );
        expect(edit.errors?.[0]?.message).to.eq('You need to be a host admin to edit or delete this comment');

        const del = await graphqlQueryV2(DELETE_COMMENT, { id }, await freshUser(collectiveAdmin));
        expect(del.errors?.[0]?.message).to.eq('You need to be a host admin to edit or delete this comment');
      }

      expect(await models.Comment.count({ where: { ExpenseId: expense.id, type: 'PRIVATE_NOTE' } })).to.eq(1);
      expect(await models.Comment.count({ where: { OrderId: order.id, type: 'PRIVATE_NOTE' } })).to.eq(1);

      // The new host still sees the notes it writes itself
      await createNote({ expense: { legacyId: expense.id } }, '<p>NEW HOST NOTE</p>', collectiveAdmin);
      const after = await asUser(NOTES_QUERY, { expenseId: expense.id, orderId: order.id }, collectiveAdmin);
      expect(after.expense.comments.totalCount).to.eq(1);
      expect(after.expense.comments.nodes[0].html).to.contain('NEW HOST NOTE');
    });

    it('stay hidden from the next host once it pays the expense', async () => {
      const { ownHost, collectiveAdmin, collective, expense, order, expenseNoteId } = await setup();
      await moveToHost(collective, ownHost, collectiveAdmin);
      await expense.update({ status: 'PAID', HostCollectiveId: ownHost.id });

      const notes = await asUser(NOTES_QUERY, { expenseId: expense.id, orderId: order.id }, collectiveAdmin);
      expect(notes.expense.comments).to.not.be.null;
      expect(notes.expense.comments.totalCount).to.eq(0);
      expect(JSON.stringify(notes)).to.not.contain(NOTE_EXPENSE);

      const edit = await graphqlQueryV2(
        EDIT_COMMENT,
        { comment: { id: expenseNoteId, html: 'x' } },
        await freshUser(collectiveAdmin),
      );
      expect(edit.errors?.[0]?.message).to.eq('You need to be a host admin to edit or delete this comment');
    });

    it('stay hidden from the next host once it processes the order', async () => {
      const { ownHost, collectiveAdmin, collective, order } = await setup();
      await moveToHost(collective, ownHost, collectiveAdmin);
      await fakeTransaction(
        {
          type: 'CREDIT',
          kind: TransactionKind.CONTRIBUTION,
          OrderId: order.id,
          FromCollectiveId: order.FromCollectiveId,
          CollectiveId: collective.id,
          HostCollectiveId: ownHost.id,
          amount: 1000,
        },
        { createDoubleEntry: true },
      );

      const result = await asUser(ORDER_NOTES_QUERY, { orderId: order.id }, collectiveAdmin);
      expect(result.order.comments).to.not.be.null; // The new host processes the order now
      expect(result.order.comments.totalCount).to.eq(0);
      expect(JSON.stringify(result)).to.not.contain(NOTE_ORDER);
    });

    it('are not found by the next host through search', async () => {
      const { hostAdminA, ownHost, collectiveAdmin, collective, expense } = await setup();
      await resetCaches(); // Search rate limits
      const searchNotes = async (user: User) =>
        JSON.stringify(await asUser(SEARCH_COMMENTS_QUERY, { searchTerm: 'private' }, user));

      expect(await searchNotes(hostAdminA)).to.contain('"totalCount":2');
      await moveToHost(collective, ownHost, collectiveAdmin);
      await expense.update({ status: 'PAID', HostCollectiveId: ownHost.id });
      expect(await searchNotes(collectiveAdmin)).to.contain('"totalCount":0');
    });

    it('are not readable by a host the collective only applied to', async () => {
      const { collective, collectiveAdmin, expense, order } = await setup();
      const pendingHostAdmin = await fakeUser();
      const pendingHost = await fakeActiveHost({ admin: pendingHostAdmin, settings: { apply: true } });
      await moveToHost(collective, pendingHost, collectiveAdmin);
      expect(collective.approvedAt).to.be.null;

      const notes = await asUser(NOTES_QUERY, { expenseId: expense.id, orderId: order.id }, pendingHostAdmin);
      expect(JSON.stringify(notes)).to.not.contain(NOTE_EXPENSE);
      expect(notes.order.comments).to.be.null;
    });

    it('stay visible to the host that wrote them while it hosts the collective', async () => {
      const { hostAdminA, expense, order } = await setup();
      const notes = await asUser(NOTES_QUERY, { expenseId: expense.id, orderId: order.id }, hostAdminA);
      expect(JSON.stringify(notes.expense)).to.contain(NOTE_EXPENSE);
      expect(JSON.stringify(notes.order)).to.contain(NOTE_ORDER);
    });

    describe('on accounts without their own approval date', () => {
      const EXPENSE_NOTES_QUERY = gql`
        query ExpenseNotes($id: Int!) {
          expense(expense: { legacyId: $id }) {
            id
            comments {
              totalCount
              nodes {
                id
                html
              }
            }
          }
        }
      `;

      const createAndReadNote = async (account: Collective, hostAdmin: User) => {
        const expense = await fakeExpense({ status: 'PENDING', CollectiveId: account.id });
        const created = await asUser(
          CREATE_COMMENT,
          { comment: { html: '<p>HOST NOTE</p>', type: 'PRIVATE_NOTE', expense: { legacyId: expense.id } } },
          hostAdmin,
        );
        await asUser(EDIT_COMMENT, { comment: { id: created.createComment.id, html: '<p>EDITED</p>' } }, hostAdmin);
        return (await asUser(EXPENSE_NOTES_QUERY, { id: expense.id }, hostAdmin)).expense.comments;
      };

      it('works for a project of an approved collective', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeActiveHost({ admin: hostAdmin });
        const parent = await fakeCollective({ HostCollectiveId: host.id });
        const project = await fakeProject({ ParentCollectiveId: parent.id, HostCollectiveId: host.id });
        await project.update({ approvedAt: null });
        const comments = await createAndReadNote(project, hostAdmin);
        expect(comments.totalCount).to.eq(1);
        expect(comments.nodes[0].html).to.contain('EDITED');
      });

      it('works for the host account itself', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeActiveHost({ admin: hostAdmin });
        await host.update({ approvedAt: null });
        const comments = await createAndReadNote(host, hostAdmin);
        expect(comments.totalCount).to.eq(1);
        expect(comments.nodes[0].html).to.contain('EDITED');
      });
    });
  });

  describe('tax forms (oficonsortium/opencollective-security#469)', () => {
    const TAX_FORMS_QUERY = gql`
      query HostTaxForms($slug: String!) {
        host(slug: $slug) {
          id
          hostedLegalDocuments(type: US_TAX_FORM) {
            totalCount
          }
        }
      }
    `;
    const EDIT_STATUS = gql`
      mutation EditLegalDocumentStatus(
        $id: String!
        $status: LegalDocumentRequestStatus!
        $host: AccountReferenceInput!
        $message: String
      ) {
        editLegalDocumentStatus(id: $id, status: $status, host: $host, message: $message) {
          id
        }
      }
    `;

    it('are not accessible to a host the collective only applied to', async () => {
      const hostG = await fakeActiveHost();
      await fakeRequiredLegalDocument({ HostCollectiveId: hostG.id });
      const fAdmin = await fakeUser();
      const hostF = await fakeActiveHost({ admin: fAdmin, settings: { apply: true } });
      await fakeRequiredLegalDocument({ HostCollectiveId: hostF.id });
      const collectiveAdmin = await fakeUser();
      const collective = await fakeCollective({ admin: collectiveAdmin, HostCollectiveId: hostG.id });
      const payee = await fakeCollective({ type: CollectiveType.ORGANIZATION });
      const payoutMethod = await fakePayoutMethod({ CollectiveId: payee.id, type: PayoutMethodTypes.OTHER });
      await fakeExpense({
        type: 'INVOICE',
        FromCollectiveId: payee.id,
        CollectiveId: collective.id,
        HostCollectiveId: hostG.id,
        PayoutMethodId: payoutMethod.id,
        amount: 1_000_000e2,
        status: 'PAID',
      });
      const legalDocument = await fakeLegalDocument({
        CollectiveId: payee.id,
        documentType: 'US_TAX_FORM',
        requestStatus: 'RECEIVED',
        year: new Date().getFullYear(),
      });

      await moveToHost(collective, hostF, collectiveAdmin);
      expect(collective.approvedAt).to.be.null;

      const result = await asUser(TAX_FORMS_QUERY, { slug: hostF.slug }, fAdmin);
      expect(result.host.hostedLegalDocuments.totalCount).to.eq(0);

      const edit = await graphqlQueryV2(
        EDIT_STATUS,
        {
          id: idEncode(legalDocument.id, IDENTIFIER_TYPES.LEGAL_DOCUMENT),
          host: { slug: hostF.slug },
          status: 'INVALID',
        },
        await freshUser(fAdmin),
      );
      expect(edit.errors).to.exist;
      await legalDocument.reload();
      expect(legalDocument.requestStatus).to.eq('RECEIVED');

      const req = makeRequest(await freshUser(fAdmin)) as unknown as Request;
      req.params = { id: idEncode(legalDocument.id, 'legal-document') };
      const res = {
        send: sinon.stub().returnsThis(),
        status: sinon.stub().returnsThis(),
        set: sinon.stub().returnsThis(),
      };
      await LegalDocumentsController.download(req, res as unknown as Response);
      expect(res.status.firstCall.args[0]).to.eq(403);
      expect(res.send.firstCall.args[0]).to.deep.eq({ message: 'Unauthorized' });
    });
  });

  describe('tax forms required for expenses (oficonsortium/opencollective-security#469)', () => {
    it('does not count expenses paid by a previous host, consistently with the access check', async () => {
      const hostG = await fakeActiveHost();
      await fakeRequiredLegalDocument({ HostCollectiveId: hostG.id });
      const hostF = await fakeActiveHost();
      await fakeRequiredLegalDocument({ HostCollectiveId: hostF.id });
      const collective = await fakeCollective({ HostCollectiveId: hostG.id });
      const payee = await fakeCollective({ type: CollectiveType.ORGANIZATION, countryISO: 'US' });
      const payoutMethod = await fakePayoutMethod({ CollectiveId: payee.id, type: PayoutMethodTypes.OTHER });
      const expenseData = { FromCollectiveId: payee.id, PayoutMethodId: payoutMethod.id, currency: 'USD' } as const;
      await fakeExpense({
        ...expenseData,
        CollectiveId: collective.id,
        HostCollectiveId: hostG.id,
        status: 'PAID',
        paidAt: new Date(),
        amount: 1400e2,
      });

      // The collective moves to F (approved), and the payee submits a new expense under the threshold
      await collective.update({ HostCollectiveId: hostF.id, approvedAt: new Date() });
      const pending = await fakeExpense({
        ...expenseData,
        CollectiveId: collective.id,
        HostCollectiveId: null,
        status: 'PENDING',
        amount: 700e2, // Under the threshold on its own, over it with the previous host's expense
      });

      const requiredForExpenses = await SQLQueries.getTaxFormsRequiredForExpenses([pending.id]);
      const requiredForAccount = await SQLQueries.getTaxFormsRequiredForAccounts({
        HostCollectiveId: hostF.id,
        CollectiveId: payee.id,
        year: new Date().getFullYear(),
      });
      expect(requiredForExpenses.has(pending.id)).to.be.false;
      expect(requiredForAccount.has(payee.id)).to.be.false;
    });
  });

  describe('contributor private info (oficonsortium/opencollective-security#406)', () => {
    const ORDER_QUERY = gql`
      query Order($id: Int!) {
        order(order: { legacyId: $id }) {
          id
          memo
          createdByAccount {
            slug
          }
          fromAccount {
            slug
            legalName
            ... on Individual {
              email
            }
          }
        }
      }
    `;

    const setup = async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin, currency: 'USD' });
      const collectiveAdmin = await fakeUser();
      const collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin, currency: 'USD' });
      const contributor = await fakeUser({}, { name: 'Real Contributor', legalName: 'Real Legal Name' });
      const incognito = await fakeIncognitoProfile(contributor);
      const incognitoOrder = await fakeOrder({
        CreatedByUserId: contributor.id,
        FromCollectiveId: incognito.id,
        CollectiveId: collective.id,
        totalAmount: 5000,
        currency: 'USD',
        data: { memo: 'HOST MEMO' },
      });
      await fakeTransaction(
        {
          type: 'CREDIT',
          kind: TransactionKind.CONTRIBUTION,
          OrderId: incognitoOrder.id,
          CreatedByUserId: contributor.id,
          FromCollectiveId: incognito.id,
          CollectiveId: collective.id,
          HostCollectiveId: host.id,
          amount: 5000,
          currency: 'USD',
          hostCurrency: 'USD',
        },
        { createDoubleEntry: true },
      );
      // Bring the balance back to 0 so that the collective can change host
      await fakeTransaction(
        {
          type: 'DEBIT',
          kind: TransactionKind.EXPENSE,
          CollectiveId: collective.id,
          FromCollectiveId: (await fakeCollective()).id,
          HostCollectiveId: host.id,
          amount: -5000,
          currency: 'USD',
          hostCurrency: 'USD',
        },
        { createDoubleEntry: true },
      );
      return { hostAdmin, collectiveAdmin, collective, contributor, incognitoOrder };
    };

    it('is not readable by the next host, and stays with the host that processed the contribution', async () => {
      const { hostAdmin, collectiveAdmin, collective, contributor, incognitoOrder } = await setup();
      const before = await asUser(ORDER_QUERY, { id: incognitoOrder.id }, hostAdmin);
      expect(before.order.createdByAccount.slug).to.eq(contributor.collective.slug);
      expect(before.order.memo).to.eq('HOST MEMO');

      const ownHost = await fakeActiveHost({ admin: collectiveAdmin, currency: 'USD' });
      await moveToHost(collective, ownHost, collectiveAdmin);
      expect(collective.approvedAt).to.exist; // Auto-approved, as the collective admin runs the host

      const asNewHost = await asUser(ORDER_QUERY, { id: incognitoOrder.id }, collectiveAdmin);
      expect(asNewHost.order.createdByAccount).to.be.null;
      expect(asNewHost.order.memo).to.be.null;
      expect(asNewHost.order.fromAccount.legalName).to.be.null;

      const asPreviousHost = await asUser(ORDER_QUERY, { id: incognitoOrder.id }, hostAdmin);
      expect(asPreviousHost.order.createdByAccount.slug).to.eq(contributor.collective.slug);
      expect(asPreviousHost.order.memo).to.eq('HOST MEMO');
    });

    it('is not readable by a host the collective only applied to', async () => {
      const { collectiveAdmin, collective } = await setup();
      const backer = await fakeUser({}, { legalName: 'Backer Legal Name' });
      await fakeMember({ CollectiveId: collective.id, MemberCollectiveId: backer.CollectiveId, role: roles.BACKER });
      const pendingOrder = await fakeOrder({
        CollectiveId: collective.id,
        FromCollectiveId: backer.CollectiveId,
        CreatedByUserId: backer.id,
        data: { memo: 'MEMO' },
      });

      const pendingHostAdmin = await fakeUser();
      const pendingHost = await fakeActiveHost({ admin: pendingHostAdmin, settings: { apply: true } });
      await moveToHost(collective, pendingHost, collectiveAdmin);
      expect(collective.approvedAt).to.be.null;

      const result = await asUser(ORDER_QUERY, { id: pendingOrder.id }, pendingHostAdmin);
      expect(result.order.memo).to.be.null;
      expect(result.order.fromAccount.legalName).to.be.null;
      expect(result.order.fromAccount.email).to.be.null;
    });

    it('does not reveal past incognito backers through their membership after a move to a self-run host', async () => {
      const ACCOUNT_QUERY = gql`
        query Account($slug: String!) {
          account(slug: $slug) {
            id
            legalName
            ... on Individual {
              email
            }
          }
        }
      `;

      const { hostAdmin, collectiveAdmin, collective } = await setup();
      const contributor = await fakeUser({}, { legalName: 'Incognito Legal Name' });
      const incognito = await fakeIncognitoProfile(contributor);
      await fakeMember({ CollectiveId: collective.id, MemberCollectiveId: incognito.id, role: roles.BACKER });
      const slug = contributor.collective.slug;
      expect((await asUser(ACCOUNT_QUERY, { slug }, hostAdmin)).account.legalName).to.eq('Incognito Legal Name');

      const ownHost = await fakeActiveHost({ admin: collectiveAdmin, currency: 'USD' });
      await moveToHost(collective, ownHost, collectiveAdmin);
      expect(collective.approvedAt).to.exist; // Auto-approved, as the collective admin runs the host

      const result = await asUser(ACCOUNT_QUERY, { slug }, collectiveAdmin);
      expect(result.account.legalName).to.be.null;
      expect(result.account.email).to.be.null;

      // New contributions under the new host are visible to it
      const newContributor = await fakeUser({}, { legalName: 'New Legal Name' });
      const newIncognito = await fakeIncognitoProfile(newContributor);
      await fakeMember({ CollectiveId: collective.id, MemberCollectiveId: newIncognito.id, role: roles.BACKER });
      const newResult = await asUser(ACCOUNT_QUERY, { slug: newContributor.collective.slug }, collectiveAdmin);
      expect(newResult.account.legalName).to.eq('New Legal Name');
    });
  });
});
