import { expect } from 'chai';
import config from 'config';
import gql from 'fake-tag';
import { cloneDeep, defaultsDeep, get, omit, pick, sumBy } from 'lodash';
import moment from 'moment';
import { generateSecret, generateSync } from 'otplib';
import type { InferCreationAttributes } from 'sequelize';
import type { SinonSandbox, SinonSpy, SinonStub } from 'sinon';
import { createSandbox, match } from 'sinon';
import type Stripe from 'stripe';

import { activities, expenseStatus, expenseTypes } from '../../../../../server/constants';
import { CollectiveType } from '../../../../../server/constants/collectives';
import ExpenseTypes from '../../../../../server/constants/expense-type';
import FEATURE from '../../../../../server/constants/feature';
import OAuthScopes from '../../../../../server/constants/oauth-scopes';
import PlatformConstants from '../../../../../server/constants/platform';
import { UseVendorPolicyValue } from '../../../../../server/constants/policies';
import { getDefaultUSTaxFormThreshold } from '../../../../../server/constants/tax-form';
import { TransactionKind } from '../../../../../server/constants/transaction-kind';
import VirtualCardProviders from '../../../../../server/constants/virtual-card-providers';
import { payExpense } from '../../../../../server/graphql/common/expenses';
import { idEncode, IDENTIFIER_TYPES } from '../../../../../server/graphql/v2/identifiers';
import cache from '../../../../../server/lib/cache';
import * as LibCurrency from '../../../../../server/lib/currency';
import { getFxRate } from '../../../../../server/lib/currency';
import emailLib from '../../../../../server/lib/email';
import { crypto } from '../../../../../server/lib/encryption';
import * as kycExpensesCheck from '../../../../../server/lib/kyc/expenses/kyc-expenses-check';
import { EntityShortIdPrefix } from '../../../../../server/lib/permalink/entity-map';
import stripe from '../../../../../server/lib/stripe';
import * as transferwiseLib from '../../../../../server/lib/transferwise';
import {
  TwoFactorAuthenticationHeader,
  TwoFactorMethod,
} from '../../../../../server/lib/two-factor-authentication/lib';
import { sleep } from '../../../../../server/lib/utils';
import models, {
  Collective,
  Comment,
  Expense,
  ExpenseAttachedFile,
  ExpenseItem,
  sequelize,
  Transaction,
  UploadedFile,
  User,
  VirtualCard,
} from '../../../../../server/models';
import { BalanceSheetAccountingCategoryKind } from '../../../../../server/models/AccountingCategory';
import type { ExpenseTaxDefinition } from '../../../../../server/models/Expense';
import { LEGAL_DOCUMENT_TYPE } from '../../../../../server/models/LegalDocument';
import PayoutMethod, { PayoutMethodTypes } from '../../../../../server/models/PayoutMethod';
import { RecurringExpenseIntervals } from '../../../../../server/models/RecurringExpense';
import UserTwoFactorMethod from '../../../../../server/models/UserTwoFactorMethod';
import { VirtualCardStatus } from '../../../../../server/models/VirtualCard';
import paymentProviders from '../../../../../server/paymentProviders';
import * as stripeVirtualCards from '../../../../../server/paymentProviders/stripe/virtual-cards';
import type { BatchGroup, ExpenseDataQuoteV3 } from '../../../../../server/types/transferwise';
import { randEmail, randUrl } from '../../../../stores';
import {
  fakeAccountingCategory,
  fakeActiveHost,
  fakeCollective,
  fakeComment,
  fakeConnectedAccount,
  fakeEvent,
  fakeExpense,
  fakeExpenseAttachedFile,
  fakeExpenseItem,
  fakeHost,
  fakeLegalDocument,
  fakeOrganization,
  fakePaidExpense,
  fakePayoutMethod,
  fakePersonalToken,
  fakePlatformSubscription,
  fakeProject,
  fakeRecurringExpense,
  fakeTransaction,
  fakeTransactionsImport,
  fakeTransactionsImportRow,
  fakeUploadedFile,
  fakeUser,
  fakeVendor,
  fakeVirtualCard,
  multiple,
  randStr,
} from '../../../../test-helpers/fake-data';
import { fakeGraphQLAmountInput } from '../../../../test-helpers/fake-graphql-data';
import {
  getOrCreatePlatformAccount,
  graphqlQueryV2,
  makeRequest,
  preloadAssociationsForTransactions,
  resetCaches,
  resetTestDB,
  seedDefaultVendors,
  snapshotTransactions,
  waitForCondition,
  waitForEmail,
} from '../../../../utils';

/** Legacy VAT fixture: the server reads `settings.VAT.number`, while these tests use `idNumber`. */
const vatSettings = (vat: Record<string, unknown>): NonNullable<Parameters<typeof fakeCollective>[0]>['settings'] =>
  ({ VAT: vat }) as NonNullable<Parameters<typeof fakeCollective>[0]>['settings'];

const YEAR = moment().year();
const US_TAX_FORM_THRESHOLD = getDefaultUSTaxFormThreshold(YEAR);

/** The `attachedFiles` association accessor is not declared on the model type. */
const getAttachedFiles = (expense: Expense) =>
  (expense as Expense & { getAttachedFiles: () => Promise<ExpenseAttachedFile[]> }).getAttachedFiles();

/** The `comments` association accessor is not declared on the model type. */
const getComments = (expense: Expense) =>
  (expense as Expense & { getComments: () => Promise<Comment[]> }).getComments();

/** DRAFT expenses store the submitted payload as JSON in `data`. */
const draftItems = (expense: Expense) => (expense.data as { items?: Array<Record<string, unknown>> }).items;

/** `emailLib.sendMessage` is replaced by a sinon spy in these tests. */
const sendMessageSpy = () => emailLib.sendMessage as SinonSpy;

const SNAPSHOT_COLUMNS = [
  'type',
  'kind',
  'amount',
  'netAmountInCollectiveCurrency',
  'paymentProcessorFeeInHostCurrency',
  'currency',
  'hostCurrency',
  'hostCurrencyFxRate',
  'CollectiveId',
  'FromCollectiveId',
  'HostCollectiveId',
  'isRefund',
];

/** Shape of the GraphQL `ExpenseInput` fixtures built by `getValidExpenseData`. */
type ExpenseInputFixture = {
  description: string;
  type: string;
  invoiceInfo?: string;
  payoutMethod?: Record<string, unknown>;
  payeeLocation?: Record<string, unknown>;
  customData?: Record<string, unknown>;
  items: Array<
    Record<string, unknown> & {
      amountV2?: {
        exchangeRate?: { source?: string } | null;
        currency?: string;
        valueInCents?: number;
        value?: number;
        currencyCode?: string;
      };
    }
  >;
  payee?: Record<string, unknown>;
  taxes?: ExpenseTaxDefinition[];
  [key: string]: unknown;
};

/** Result of `graphqlQueryV2` */
type TestResult = Awaited<ReturnType<typeof graphqlQueryV2>>;

const addFunds = async (user: User, hostCollective: Collective, collective: Collective, amount: number) => {
  const currency = collective.currency || 'USD';
  const hostCurrencyFxRate = await getFxRate(currency, hostCollective.currency);
  const amountInHostCurrency = Math.round(hostCurrencyFxRate * amount);
  await models.Transaction.create({
    CreatedByUserId: user.id,
    HostCollectiveId: hostCollective.id,
    type: 'CREDIT',
    amount,
    amountInHostCurrency,
    hostCurrencyFxRate,
    netAmountInCollectiveCurrency: amount,
    hostCurrency: hostCollective.currency,
    currency,
    CollectiveId: collective.id,
  } as InferCreationAttributes<Transaction>);
};

const mutationExpenseFields = gql`
  fragment ExpenseFields on Expense {
    id
    publicId
    legacyId
    invoiceInfo
    amount
    description
    reference
    type
    amountV2 {
      valueInCents
      currency
      exchangeRate {
        value
        source
        fromCurrency
        toCurrency
        date
        isApproximate
      }
    }
    status
    privateMessage
    customData
    accountingCategory {
      id
    }
    valuesByRole {
      id
      submitter {
        accountingCategory {
          id
        }
      }
      accountAdmin {
        accountingCategory {
          id
        }
      }
      hostAdmin {
        accountingCategory {
          id
        }
      }
    }
    taxes {
      id
      type
      rate
    }
    payee {
      legacyId
      id
      name
      slug
    }
    payeeLocation {
      address
      country
    }
    createdByAccount {
      legacyId
      name
      slug
    }
    payoutMethod {
      id
      data
      name
      type
    }
    items {
      id
      url
      amount
      amountV2 {
        valueInCents
        currency
        exchangeRate {
          value
          source
          fromCurrency
          toCurrency
          date
          isApproximate
        }
      }
      incurredAt
      description
    }
    invoiceFile {
      url
    }
    attachedFiles {
      url
    }
    requiredLegalDocuments
    tags
  }
`;

const createExpenseMutation = gql`
  mutation CreateExpense(
    $expense: ExpenseCreateInput!
    $account: AccountReferenceInput!
    $transactionsImportRow: TransactionsImportRowReferenceInput
    $balanceAccountingCategory: AccountingCategoryReferenceInput
  ) {
    createExpense(
      expense: $expense
      account: $account
      transactionsImportRow: $transactionsImportRow
      balanceAccountingCategory: $balanceAccountingCategory
    ) {
      ...ExpenseFields
    }
  }
  ${mutationExpenseFields}
`;

const deleteExpenseMutation = gql`
  mutation DeleteExpense($expense: ExpenseReferenceInput!) {
    deleteExpense(expense: $expense) {
      id
      legacyId
    }
  }
`;

const editExpenseMutation = gql`
  mutation EditExpense($expense: ExpenseUpdateInput!, $draftKey: String) {
    editExpense(expense: $expense, draftKey: $draftKey) {
      ...ExpenseFields
    }
  }
  ${mutationExpenseFields}
`;

const processExpenseMutation = gql`
  mutation ProcessExpense(
    $expenseId: Int!
    $action: ExpenseProcessAction!
    $paymentParams: ProcessExpensePaymentParams
    $message: String
    $draftKey: String
  ) {
    processExpense(
      expense: { legacyId: $expenseId }
      action: $action
      paymentParams: $paymentParams
      message: $message
      draftKey: $draftKey
    ) {
      id
      legacyId
      status
    }
  }
`;

const REFUND_SNAPSHOT_COLS = [
  ...['type', 'kind', 'isRefund', 'CollectiveId', 'FromCollectiveId'],
  ...['amount', 'amountInHostCurrency', 'paymentProcessorFeeInHostCurrency', 'netAmountInCollectiveCurrency'],
];

/** A small helper to prepare an expense item to be submitted to GQLV2 */
const convertExpenseItemId = (item: { id?: number; url?: string; amount?: number } | undefined): ExpenseItem => {
  return (item?.id
    ? { ...item, id: idEncode(item.id, IDENTIFIER_TYPES.EXPENSE_ITEM) }
    : item) as unknown as ExpenseItem;
};

describe('server/graphql/v2/mutation/ExpenseMutations', () => {
  before(async () => {
    // It seems that a previous test doesn't free the sendMessage stub. This corrects it
    await resetTestDB();
    if (sendMessageSpy().restore) {
      sendMessageSpy().restore();
    }
  });

  describe('createExpense', () => {
    let sandbox: SinonSandbox, emailSendMessageSpy: SinonSpy;
    const getValidExpenseData = ({
      amountInCents = 4200,
      useAmountV2 = false,
    }: { amountInCents?: number; useAmountV2?: boolean; type?: string } = {}): ExpenseInputFixture => ({
      description: 'A valid expense',
      type: 'INVOICE',
      invoiceInfo: 'This will be printed on your invoice',
      payoutMethod: { type: 'PAYPAL', data: { email: randEmail(), currency: 'USD' } },
      payeeLocation: { address: '123 Potatoes street', country: 'BE' },
      customData: { myCustomField: 'myCustomValue' },
      items: [
        {
          description: 'A first item',
          amount: useAmountV2 ? undefined : amountInCents,
          amountV2: useAmountV2 ? { valueInCents: amountInCents, currencyCode: 'USD' } : undefined,
        },
      ],
    });

    beforeEach(() => {
      sandbox = createSandbox();
      emailSendMessageSpy = sandbox.spy(emailLib, 'sendMessage');
      sandbox
        .stub(config, 'ledger')
        .value({ ...config.ledger, separatePaymentProcessorFees: true, separateTaxes: true });
    });

    afterEach(() => {
      emailSendMessageSpy.restore();
      sandbox.restore();
    });

    it('fails if not logged in', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective();
      const expenseData = getValidExpenseData();
      const result = await graphqlQueryV2(createExpenseMutation, {
        expense: { ...expenseData, payee: { legacyId: user.CollectiveId } },
        account: { legacyId: collective.id },
      });

      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Unauthorized');
    });

    it(`fails if it's not an allowed expense type`, async () => {
      const user = await fakeUser();
      const expenseData = { ...getValidExpenseData(), type: 'INVOICE', payee: { legacyId: user.CollectiveId } };

      // Because of the collective settings
      let collective = await fakeCollective({ settings: { expenseTypes: { INVOICE: false } } });
      let result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { legacyId: collective.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Expenses of type invoice are not allowed by the account');

      // Because of the parent settings
      const parent = await fakeCollective({ settings: { expenseTypes: { INVOICE: false } } });
      collective = await fakeCollective({ ParentCollectiveId: parent.id });
      result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { legacyId: collective.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Expenses of type invoice are not allowed by the parent');

      // Because of the host settings
      const host = await fakeHost({ settings: { expenseTypes: { INVOICE: false } } });
      collective = await fakeCollective({ HostCollectiveId: host.id });
      result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { legacyId: collective.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Expenses of type invoice are not allowed by the host');
    });

    it('fails if the collective is archived', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ isActive: false });
      const expenseData = { ...getValidExpenseData(), payee: { legacyId: user.CollectiveId } };
      const result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { legacyId: collective.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Expenses can only be submitted to active entities.');
    });

    it('fails if the collective has been archived (deactivatedAt set)', async () => {
      const user = await fakeUser();
      const host = await fakeActiveHost();
      // Even if `isActive` was left to true, an archived account must not receive expenses
      const collective = await fakeCollective({ HostCollectiveId: host.id, deactivatedAt: new Date() });
      const expenseData = { ...getValidExpenseData(), payee: { legacyId: user.CollectiveId } };
      const result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { legacyId: collective.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Expenses cannot be submitted to archived accounts.');
    });

    it('fails if the event is archived', async () => {
      const user = await fakeUser();
      const event = await fakeEvent({ isActive: false });
      const expenseData = { ...getValidExpenseData(), payee: { legacyId: user.CollectiveId } };
      const result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { legacyId: event.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Expenses can only be submitted to active entities.');
    });

    it('fails if the target account type cannot receive expenses', async () => {
      const user = await fakeUser();
      const vendor = await fakeVendor();
      const expenseData = { ...getValidExpenseData(), payee: { legacyId: user.CollectiveId } };
      const result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { legacyId: vendor.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq(
        'Expenses can only be submitted to Collectives, Events, Funds, Projects and active Hosts.',
      );
    });

    it('fails if the organization (host) is inactive', async () => {
      const user = await fakeUser();
      const organization = await fakeOrganization({ isActive: false });
      const expenseData = { ...getValidExpenseData(), payee: { legacyId: user.CollectiveId } };
      const result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { legacyId: organization.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Expenses can only be submitted to active entities.');
    });

    it('fails if the fromAccount requires 2FA', async () => {
      const user = await fakeUser();
      const collectiveAdmin = await fakeUser();
      const collective = await fakeCollective({ admin: collectiveAdmin.collective });

      const payee = await fakeCollective({
        type: CollectiveType.ORGANIZATION,
        admin: user.collective,
        address: null,
        data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } },
      } as Parameters<typeof fakeCollective>[0]);
      const expenseData = { ...getValidExpenseData(), payee: { legacyId: payee.id } };
      const result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { legacyId: collective.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Two factor authentication must be configured');
    });

    it('fails if the accounting category is invalid', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective();
      const expenseData = { ...getValidExpenseData(), type: 'INVOICE', payee: { legacyId: user.CollectiveId } };
      const callMutation = (accountingCategory: unknown) =>
        graphqlQueryV2(
          createExpenseMutation,
          { expense: { ...expenseData, accountingCategory }, account: { legacyId: collective.id } },
          user,
        );

      // Invalid ID
      let result = await callMutation({ id: 'xxxxxxx' });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Invalid accounting-category id: xxxxxxx');

      // Category does not exist
      result = await callMutation({ id: idEncode(99999999, 'accounting-category') });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq(
        `Accounting category with id ${idEncode(99999999, 'accounting-category')} not found`,
      );

      // Belongs to a different host
      const anotherCategory = await fakeAccountingCategory();
      result = await callMutation({ id: idEncode(anotherCategory.id, 'accounting-category') });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('This accounting category is not allowed for this host');
    });

    it('accepts publicId in AccountReferenceInput', async () => {
      const user = await fakeUser();
      const collectiveAdmin = await fakeUser();
      const collective = await fakeCollective({ admin: collectiveAdmin.collective });
      const publicId = `${EntityShortIdPrefix.Collective}_${collective.id}`;
      await collective.update({ publicId } as Parameters<typeof collective.update>[0]);

      const expenseData = { ...getValidExpenseData(), payee: { legacyId: user.CollectiveId } };

      const result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { id: publicId } },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data).to.exist;
      expect(result.data.createExpense).to.exist;
      expect(result.data.createExpense.legacyId).to.be.a('number');
    });

    describe('payoutMethod payload sanitization for ConnectedAccount linkage', () => {
      beforeEach(resetTestDB);

      it('createExpense: strips client-supplied connectedAccountId from payout method', async () => {
        const user = await fakeUser();
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({ admin: collectiveAdmin.collective });
        const accountingCategory = await fakeAccountingCategory({
          CollectiveId: collective.HostCollectiveId,
          kind: 'EXPENSE',
        });
        const payee = await fakeCollective({
          type: CollectiveType.ORGANIZATION,
          admin: user.collective,
          HostCollectiveId: null,
          location: { address: null },
        });
        const otherCollective = await fakeCollective();
        const otherConnectedAccount = await fakeConnectedAccount({
          service: 'paypal',
          CollectiveId: otherCollective.id,
          token: 'other-token',
          refreshToken: 'other-refresh',
        });
        const encodedAccountingCategoryId = idEncode(accountingCategory.id, 'accounting-category');
        const expenseData = {
          ...getValidExpenseData(),
          payee: { legacyId: payee.id },
          accountingCategory: { id: encodedAccountingCategoryId },
          payoutMethod: {
            type: 'PAYPAL',
            data: {
              email: randEmail(),
              currency: 'USD',
              isPayPalOAuth: true,
              connectedAccountId: otherConnectedAccount.id,
            },
          },
        };

        const result = await graphqlQueryV2(
          createExpenseMutation,
          { expense: expenseData, account: { legacyId: collective.id } },
          user,
        );

        expect(result.errors, JSON.stringify(result.errors)).to.not.exist;

        const expenseRow = (await Expense.findByPk(result.data.createExpense.legacyId))!;
        const pm = (await models.PayoutMethod.findByPk(expenseRow.PayoutMethodId))!;
        expect(pm.type).to.equal(PayoutMethodTypes.PAYPAL);
        expect(get(pm.data, 'connectedAccountId')).to.be.undefined;

        await otherConnectedAccount.reload({ paranoid: false });
        expect(otherConnectedAccount.deletedAt).to.be.null;
      });
    });

    it('creates the expense with the linked items', async () => {
      const user = await fakeUser();
      const collectiveAdmin = await fakeUser();
      const collective = await fakeCollective({ admin: collectiveAdmin.collective });
      const accountingCategory = await fakeAccountingCategory({
        CollectiveId: collective.HostCollectiveId,
        kind: 'EXPENSE',
      });
      const encodedAccountingCategoryId = idEncode(accountingCategory.id, 'accounting-category');
      const payee = await fakeCollective({
        type: CollectiveType.ORGANIZATION,
        admin: user.collective,
        HostCollectiveId: null,
        location: { address: null },
      });
      const expenseData = {
        ...getValidExpenseData(),
        payee: { legacyId: payee.id },
        accountingCategory: { id: encodedAccountingCategoryId },
        reference: '123456',
      };

      const result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { legacyId: collective.id } },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data).to.exist;
      expect(result.data.createExpense).to.exist;

      const createdExpense = result.data.createExpense;
      expect(createdExpense.invoiceInfo).to.eq(expenseData.invoiceInfo);
      expect(createdExpense.amount).to.eq(4200);
      expect(createdExpense.reference).to.eq('123456');
      expect(createdExpense.payee.legacyId).to.eq(payee.id);
      expect(createdExpense.payeeLocation).to.deep.equal(expenseData.payeeLocation);
      expect(createdExpense.customData.myCustomField).to.eq('myCustomValue');
      expect(createdExpense.accountingCategory.id).to.eq(encodedAccountingCategoryId);
      expect(createdExpense.valuesByRole.submitter.accountingCategory.id).to.eq(encodedAccountingCategoryId);

      // Should have updated collective's location
      await payee.reload({ include: [{ association: 'location' }] });
      expect(payee.location!.address).to.eq('123 Potatoes street');
      expect(payee.location!.country).to.eq('BE');
      expect(payee.countryISO).to.eq('BE');

      // And then an email should have been sent to the admin. This
      // call to the function `waitForCondition()` is required because
      // notifications are sent asynchronously.
      await waitForCondition(() => emailSendMessageSpy.callCount === 1);
      expect(emailSendMessageSpy.callCount).to.equal(1);
      expect(emailSendMessageSpy.firstCall.args[0]).to.equal(collectiveAdmin.email);
      expect(emailSendMessageSpy.firstCall.args[1]).to.equal(
        `New expense on ${collective.name}: $42.00 for A valid expense`,
      );
      expect(emailSendMessageSpy.firstCall.args[2]).to.contain(`/permalink/${createdExpense.publicId}`);
    });

    it('does not include the payout details in the email to the collective admins', async () => {
      const user = await fakeUser();
      const collectiveAdmin = await fakeUser();
      const collective = await fakeCollective({ admin: collectiveAdmin });
      const payoutMethod = { type: 'PAYPAL', data: { email: randEmail(), currency: 'USD' } };
      const expenseData = { ...getValidExpenseData(), payoutMethod, payee: { legacyId: user.CollectiveId } };

      const result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { legacyId: collective.id } },
        user,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      await waitForCondition(() => emailSendMessageSpy.callCount === 1);
      const [recipient, subject, content] = emailSendMessageSpy.firstCall.args;
      expect(recipient).to.equal(collectiveAdmin.email);
      expect(subject).to.contain('New expense');
      expect(content).to.not.contain(payoutMethod.data.email);
    });

    it("use collective's location if not provided", async () => {
      const user = await fakeUser({}, { location: { address: '123 Potatoes Street', country: 'BE' } });
      const collective = await fakeCollective();
      const expenseData = {
        ...getValidExpenseData(),
        payee: { legacyId: user.collective!.id },
        payeeLocation: undefined,
      };
      const result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { legacyId: collective.id } },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const createdExpense = result.data.createExpense;
      expect(createdExpense.payeeLocation).to.deep.equal({
        address: '123 Potatoes Street',
        country: 'BE',
      });
    });

    it('must be an admin to submit expense as another account', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective();
      const payee = await fakeCollective({
        type: CollectiveType.ORGANIZATION,
      });
      const expenseData = { ...getValidExpenseData(), payee: { legacyId: payee.id } };

      const result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { legacyId: collective.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('You must be an admin of the account to submit an expense in its name');
    });

    it('private organization cannot submit cross-host expenses', async () => {
      const user = await fakeUser();
      const hostA = await fakeActiveHost({ currency: 'USD' });
      const hostB = await fakeActiveHost({ currency: 'USD' });
      const collective = await fakeCollective({ HostCollectiveId: hostA.id, currency: 'USD' });
      const payeeOrg = await fakeCollective({
        type: CollectiveType.ORGANIZATION,
        isPrivate: true,
        HostCollectiveId: hostB.id,
        currency: 'USD',
        admin: user.collective,
      });
      const expenseData = { ...getValidExpenseData(), payee: { legacyId: payeeOrg.id } };

      const result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { legacyId: collective.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Cross-host expenses are not allowed for private accounts.');
    });

    describe('using a payout method from the payee host (expenses across hosts)', () => {
      const setup = async ({ approved }: { approved: boolean }) => {
        const user = await fakeUser();
        const payeeHost = await fakeActiveHost({ currency: 'USD' });
        const payeeHostPayoutMethod = await fakePayoutMethod({
          CollectiveId: payeeHost.id,
          type: PayoutMethodTypes.BANK_ACCOUNT,
          data: { accountHolderName: 'Host Account', currency: 'USD', type: 'iban', details: { IBAN: 'BE123' } },
        });
        const collective = await fakeCollective({ HostCollectiveId: (await fakeActiveHost()).id, currency: 'USD' });
        const payee = await fakeCollective({
          type: CollectiveType.ORGANIZATION,
          HostCollectiveId: payeeHost.id,
          approvedAt: approved ? new Date() : (null as unknown as Date),
          isActive: approved,
          currency: 'USD',
          admin: user.collective,
        });
        const expenseData = {
          ...getValidExpenseData(),
          payee: { legacyId: payee.id },
          payoutMethod: { id: idEncode(payeeHostPayoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD) },
        };
        return graphqlQueryV2(
          createExpenseMutation,
          { expense: expenseData, account: { legacyId: collective.id } },
          user,
        );
      };

      it('is allowed when the payee has been approved by the host', async () => {
        const result = await setup({ approved: true });
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createExpense.payoutMethod.type).to.eq('BANK_ACCOUNT');
      });

      it('is refused when the payee only has a pending host application', async () => {
        const result = await setup({ approved: false });
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq("You don't have the permission to use this payout method.");
      });
    });

    it('private organization can submit expenses to collectives under the same fiscal host', async () => {
      const user = await fakeUser();
      const host = await fakeActiveHost({ currency: 'USD', isPrivate: true });
      const collective = await fakeCollective({
        HostCollectiveId: host.id,
        currency: 'USD',
        isPrivate: true,
        approvedAt: new Date(),
        admin: user.collective,
      });
      const payeeOrg = await fakeCollective({
        type: CollectiveType.ORGANIZATION,
        isPrivate: true,
        HostCollectiveId: host.id,
        currency: 'USD',
        admin: user.collective,
      });
      const expenseData = {
        ...getValidExpenseData(),
        payee: { legacyId: payeeOrg.id },
        payoutMethod: { type: 'ACCOUNT_BALANCE', data: {} },
      };

      const result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { legacyId: collective.id } },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.createExpense.payee.legacyId).to.eq(payeeOrg.id);
    });

    describe('between private and public accounts', () => {
      const MIXED_ACCOUNTS_MESSAGE = 'Expenses between a private account and a public account are not allowed.';
      let user, publicCollective, privateCollective;

      const submitExpense = (account, payee) =>
        graphqlQueryV2(
          createExpenseMutation,
          {
            expense: { ...getValidExpenseData(), payee: { legacyId: payee.id } },
            account: { legacyId: account.id },
          },
          user,
        );

      before(async () => {
        user = await fakeUser();
        publicCollective = await fakeCollective({ currency: 'USD' });
        const privateHost = await fakeActiveHost({ isPrivate: true, currency: 'USD' });
        privateCollective = await fakeCollective({
          HostCollectiveId: privateHost.id,
          isPrivate: true,
          approvedAt: new Date(),
          currency: 'USD',
          admin: user.collective,
        });
      });

      it('cannot be submitted by a private organization to a public account', async () => {
        const privateOrganization = await fakeOrganization({ isPrivate: true, admin: user.collective });
        const result = await submitExpense(publicCollective, privateOrganization);

        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq(MIXED_ACCOUNTS_MESSAGE);
        expect(await models.Expense.count({ where: { FromCollectiveId: privateOrganization.id } })).to.eq(0);
      });

      it('cannot be submitted by a public organization to a private account', async () => {
        const organization = await fakeOrganization({ admin: user.collective });
        const result = await submitExpense(privateCollective, organization);

        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq(MIXED_ACCOUNTS_MESSAGE);
        expect(await models.Expense.count({ where: { FromCollectiveId: organization.id } })).to.eq(0);
      });

      it('can be submitted by a public organization to a public account', async () => {
        const organization = await fakeOrganization({ admin: user.collective });
        const result = await submitExpense(publicCollective, organization);

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createExpense.payee.legacyId).to.eq(organization.id);
      });

      it('can be submitted by individuals to any account, whether their profile is private or not', async () => {
        for (const isPrivate of [true, false]) {
          for (const account of [publicCollective, privateCollective]) {
            user = await fakeUser({}, { isPrivate });
            await privateCollective.addUserWithRole(user, 'ACCOUNTANT');
            const result = await submitExpense(account, user.collective);

            result.errors && console.error(result.errors);
            expect(result.errors).to.not.exist;
            expect(result.data.createExpense.payee.legacyId).to.eq(user.CollectiveId);
          }
        }
      });
    });

    describe('to a private account', () => {
      let hostAdmin, collectiveAdmin, privateCollective;

      const submitExpense = async user =>
        graphqlQueryV2(
          createExpenseMutation,
          {
            expense: { ...getValidExpenseData(), payee: { legacyId: user.CollectiveId } },
            account: { legacyId: privateCollective.id },
          },
          user,
        );

      before(async () => {
        hostAdmin = await fakeUser();
        collectiveAdmin = await fakeUser();
        const privateHost = await fakeActiveHost({ isPrivate: true, currency: 'USD', admin: hostAdmin.collective });
        privateCollective = await fakeCollective({
          HostCollectiveId: privateHost.id,
          isPrivate: true,
          approvedAt: new Date(),
          currency: 'USD',
          admin: collectiveAdmin.collective,
        });
      });

      it('can only be submitted by people who can see the account', async () => {
        const result = await submitExpense(await fakeUser());

        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq('This account is private. You must be a member to view it.');
        expect(result.data).to.be.null;
        expect(await models.Expense.count({ where: { CollectiveId: privateCollective.id } })).to.eq(0);
      });

      it('can be submitted by an admin of the account', async () => {
        const result = await submitExpense(collectiveAdmin);

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createExpense.status).to.eq('PENDING');
        expect(result.data.createExpense.payee.legacyId).to.eq(collectiveAdmin.CollectiveId);
      });

      it('can be submitted by an admin of the fiscal host', async () => {
        const result = await submitExpense(hostAdmin);

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createExpense.payee.legacyId).to.eq(hostAdmin.CollectiveId);
      });
    });

    it('does not automatically approves if host admin submits as VENDOR to a collective', async () => {
      const hostAdmin = await fakeUser();
      const collective = await fakeCollective();
      await collective.host!.addUserWithRole(hostAdmin, 'ADMIN');
      const vendor = await fakeCollective({
        type: CollectiveType.VENDOR,
        ParentCollectiveId: collective.host!.id,
      });
      const expenseData = { ...getValidExpenseData(), payee: { legacyId: vendor.id } };

      const result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { legacyId: collective.id } },
        hostAdmin,
      );

      expect(result.data.createExpense.status).to.equal('PENDING');
    });

    it('only updates the address of a vendor when submitted by an admin of its host', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({
        admin: hostAdmin,
        data: { policies: { USE_VENDOR_POLICY: UseVendorPolicyValue.ALL_SUBMITTERS } },
      });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const vendor = await fakeVendor({ ParentCollectiveId: host.id });
      await vendor.setLocation({ address: 'Vendor address', country: 'FR' });
      const submitForVendor = async user => {
        const expenseData = { ...getValidExpenseData(), payee: { legacyId: vendor.id } };
        const result = await graphqlQueryV2(
          createExpenseMutation,
          { expense: expenseData, account: { legacyId: collective.id } },
          user,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        const expense = await models.Expense.findByPk(result.data.createExpense.legacyId);
        expect(expense!.payeeLocation).to.deep.equal(expenseData.payeeLocation);
        return vendor.getLocation();
      };

      expect(await submitForVendor(await fakeUser())).to.include({ address: 'Vendor address', country: 'FR' });
      expect(await submitForVendor(hostAdmin)).to.include(getValidExpenseData().payeeLocation);
    });

    it('with VAT', async () => {
      const collective = await fakeCollective({
        currency: 'EUR',
        settings: vatSettings({ type: 'OWN', idNumber: 'XXXXXX' }),
      });

      const user = await fakeUser();
      const expenseData = {
        ...getValidExpenseData(),
        payee: { legacyId: user.CollectiveId },
        tax: [{ type: 'VAT', rate: 0.2 }],
        items: [
          { description: 'First item', amount: 4200 },
          { description: 'Second item', amount: 5800 },
        ],
      };
      const result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { legacyId: collective.id } },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const resultExpense = result.data.createExpense;
      const returnedItems = resultExpense.items;
      const sumItems = sumBy(returnedItems, 'amount');
      expect(sumItems).to.equal(10000);
      expect(resultExpense.amount).to.equal(12000); // items sum + 20% tax
      expect(resultExpense.taxes[0].type).to.equal('VAT');
      expect(resultExpense.taxes[0].rate).to.equal(0.2);
    });

    it('fails if custom data exceeds a certain size', async () => {
      const customData = { a: '🌞'.repeat(2500) }; // Each emoji is 4 bytes, 10kB is 2500 emojis
      const user = await fakeUser();
      const payee = await fakeCollective({
        type: CollectiveType.ORGANIZATION,
        admin: user.collective,
        HostCollectiveId: null,
        address: null,
      } as Parameters<typeof fakeCollective>[0]);
      const expenseData = { ...getValidExpenseData(), payee: { legacyId: payee.id }, customData };
      const collective = await fakeCollective();
      const result = await graphqlQueryV2(
        createExpenseMutation,
        { expense: expenseData, account: { legacyId: collective.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Expense custom data cannot exceed 10kB. Current size: 10.008kB');
    });

    describe('with FX rate', () => {
      let user: User, usdCollective: Collective;

      before(async () => {
        user = await fakeUser();
        usdCollective = await fakeCollective({ currency: 'USD' });
      });

      it('fails when providing both amount AND amountV2', async () => {
        const expenseData = getValidExpenseData();
        expenseData.payee = { legacyId: user.CollectiveId };
        expenseData.items = [{ ...expenseData.items[0], amount: 1000, amountV2: { value: 1000 } }];

        const mutationParams = { expense: expenseData, account: { legacyId: usdCollective.id } };
        const result = await graphqlQueryV2(createExpenseMutation, mutationParams, user);

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq(
          '`amount` and `amountV2` are mutually exclusive. Please use `amountV2` only.',
        );
      });

      it('fails when trying to use a source that is not supported', async () => {
        const expenseData = getValidExpenseData({ useAmountV2: true });
        expenseData.payee = { legacyId: user.CollectiveId };
        expenseData.items = [
          {
            ...expenseData.items[0],
            amountV2: fakeGraphQLAmountInput({
              currency: 'EUR',
              exchangeRate: { source: 'WISE', fromCurrency: 'EUR', toCurrency: 'USD' },
            }),
          },
        ];

        // Wise
        const wiseMutationParams = { expense: expenseData, account: { legacyId: usdCollective.id } };
        const resultWise = await graphqlQueryV2(createExpenseMutation, wiseMutationParams, user);
        expect(resultWise.errors).to.exist;
        expect(resultWise.errors![0].message).to.eq('Invalid exchange rate source: Must be USER or OPENCOLLECTIVE.');

        // PayPal
        const paypalMutationParams = { expense: expenseData, account: { legacyId: usdCollective.id } };
        paypalMutationParams.expense.items[0].amountV2!.exchangeRate!.source = 'PAYPAL';
        const resultPaypal = await graphqlQueryV2(createExpenseMutation, paypalMutationParams, user);
        expect(resultPaypal.errors).to.exist;
        expect(resultPaypal.errors![0].message).to.eq('Invalid exchange rate source: Must be USER or OPENCOLLECTIVE.');
      });

      it("fails when rate's toCurrency is not the expense currency", async () => {
        const expenseData = getValidExpenseData({ useAmountV2: true });
        expenseData.payee = { legacyId: user.CollectiveId };
        expenseData.items = [
          {
            ...expenseData.items[0],
            amountV2: fakeGraphQLAmountInput({
              currency: 'EUR',
              exchangeRate: { source: 'OPENCOLLECTIVE', fromCurrency: 'EUR', toCurrency: 'NZD' },
            }),
          },
        ];

        const mutationParams = { expense: expenseData, account: { legacyId: usdCollective.id } };
        const result = await graphqlQueryV2(createExpenseMutation, mutationParams, user);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('Invalid exchange rate: Expected EUR to USD but got EUR to NZD.');
      });

      it('fails when an item uses a different currency without providing an FX rate', async () => {
        const expenseData = getValidExpenseData({ useAmountV2: true });
        expenseData.payee = { legacyId: user.CollectiveId };
        expenseData.items = [{ ...expenseData.items[0], amountV2: fakeGraphQLAmountInput({ currency: 'EUR' }) }];
        const mutationParams = { expense: expenseData, account: { legacyId: usdCollective.id } };
        const result = await graphqlQueryV2(createExpenseMutation, mutationParams, user);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq(
          'An exchange rate is required when the currency of the item is different from the expense currency.',
        );
      });

      describe('using source=OPENCOLLECTIVE', () => {
        it('fails when there is no exchange rate data for the currency', async () => {
          const expenseData = getValidExpenseData({ useAmountV2: true });
          expenseData.payee = { legacyId: user.CollectiveId };
          sandbox.stub(LibCurrency, 'loadFxRatesMap').resolves({});
          expenseData.items = [
            {
              ...expenseData.items[0],
              amountV2: fakeGraphQLAmountInput({
                currency: 'XCD',
                exchangeRate: {
                  source: 'OPENCOLLECTIVE',
                  fromCurrency: 'XCD',
                  toCurrency: 'USD',
                  date: '2023-01-01T00:00:00.000Z',
                },
              }),
            },
          ];

          const mutationParams = { expense: expenseData, account: { legacyId: usdCollective.id } };
          const result = await graphqlQueryV2(createExpenseMutation, mutationParams, user);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(
            `No exchange rate found for this currency pair (XCD to USD) for 2023-01-01.`,
          );
        });

        it('fails when the provided FX rate does not match the one from the DB', async () => {
          const expenseData = getValidExpenseData({ useAmountV2: true });
          expenseData.payee = { legacyId: user.CollectiveId };
          sandbox
            .stub(LibCurrency, 'loadFxRatesMap')
            .resolves({ '2023-01-01': { XCD: { USD: 0.37 } } } as unknown as Awaited<
              ReturnType<typeof LibCurrency.loadFxRatesMap>
            >);

          expenseData.items = [
            {
              ...expenseData.items[0],
              amountV2: fakeGraphQLAmountInput({
                currency: 'XCD',
                exchangeRate: {
                  source: 'OPENCOLLECTIVE',
                  fromCurrency: 'XCD',
                  toCurrency: 'USD',
                  date: '2023-01-01T00:00:00.000Z',
                  value: 1.5,
                },
              }),
            },
          ];

          const mutationParams = { expense: expenseData, account: { legacyId: usdCollective.id } };
          const result = await graphqlQueryV2(createExpenseMutation, mutationParams, user);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(`Invalid exchange rate: Expected ~0.37 but got 1.5.`);
        });

        it('submits with type=OPENCOLLECTIVE, providing a valid value', async () => {
          const expenseData = getValidExpenseData({ useAmountV2: true });
          expenseData.payee = { legacyId: user.CollectiveId };
          sandbox
            .stub(LibCurrency, 'loadFxRatesMap')
            .resolves({ '2023-01-01': { XCD: { USD: 0.37 } } } as unknown as Awaited<
              ReturnType<typeof LibCurrency.loadFxRatesMap>
            >);

          expenseData.items = [
            {
              ...expenseData.items[0],
              incurredAt: '2023-01-03T00:00:00.000Z',
              amountV2: fakeGraphQLAmountInput({
                valueInCents: 4200,
                currency: 'XCD',
                exchangeRate: {
                  source: 'OPENCOLLECTIVE',
                  fromCurrency: 'XCD',
                  toCurrency: 'USD',
                  date: '2023-01-01T00:00:00.000Z',
                  value: 0.37,
                },
              }),
            },
          ];

          const mutationParams = { expense: expenseData, account: { legacyId: usdCollective.id } };
          const result = await graphqlQueryV2(createExpenseMutation, mutationParams, user);
          expect(result.errors).to.not.exist;

          const expense = result.data.createExpense;
          const expectedItemAmountInUSD = Math.round(4200 * 0.37);
          expect(expense.amount).to.eq(expectedItemAmountInUSD);
          expect(expense.amountV2).to.deep.equal({
            valueInCents: expectedItemAmountInUSD,
            currency: 'USD',
            exchangeRate: null, // The FX rate is defined on the item level, not the expense
          });

          expect(expense.items[0].amount).to.eq(4200); // Item is returned in XCD, not USD
          expect(expense.items[0].amountV2).to.deep.equal({
            valueInCents: 4200,
            currency: 'XCD',
            exchangeRate: {
              source: 'OPENCOLLECTIVE',
              fromCurrency: 'XCD',
              toCurrency: 'USD',
              date: new Date('2023-01-03T00:00:00.000Z'), // The item "incurredAt" date is used for the FX rate date
              value: 0.37,
              isApproximate: true, // Always true when using OPENCOLLECTIVE as a source
            },
          });
        });
      });

      describe('using source=USER', () => {
        it('fails when the provided FX rate is too far from the one from the DB', async () => {
          sandbox
            .stub(LibCurrency, 'loadFxRatesMap')
            .resolves({ '2023-01-01': { XCD: { USD: 0.37 } } } as unknown as Awaited<
              ReturnType<typeof LibCurrency.loadFxRatesMap>
            >);
          const expenseData = getValidExpenseData({ useAmountV2: true });
          expenseData.payee = { legacyId: user.CollectiveId };
          expenseData.items = [
            {
              ...expenseData.items[0],
              incurredAt: '2023-01-03T00:00:00.000Z',
              amountV2: fakeGraphQLAmountInput({
                valueInCents: 4200,
                currency: 'XCD',
                exchangeRate: {
                  source: 'USER',
                  fromCurrency: 'XCD',
                  toCurrency: 'USD',
                  date: '2023-01-01T00:00:00.000Z',
                  value: 1.5, // Too far from the 0.37 for our system
                },
              }),
            },
          ];

          const mutationParams = { expense: expenseData, account: { legacyId: usdCollective.id } };
          const result = await graphqlQueryV2(createExpenseMutation, mutationParams, user);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(
            `Invalid exchange rate: The value for XCD to USD (1.5) is too different from the one in our records (0.37).`,
          );
        });

        it('submits with type=USER, providing a valid value', async () => {
          sandbox
            .stub(LibCurrency, 'loadFxRatesMap')
            .resolves({ '2023-01-01': { XCD: { USD: 0.37 } } } as unknown as Awaited<
              ReturnType<typeof LibCurrency.loadFxRatesMap>
            >);
          const expenseData = getValidExpenseData({ useAmountV2: true });
          expenseData.payee = { legacyId: user.CollectiveId };
          expenseData.items = [
            {
              ...expenseData.items[0],
              incurredAt: '2023-01-03T00:00:00.000Z',
              amountV2: fakeGraphQLAmountInput({
                valueInCents: 4200,
                currency: 'XCD',
                exchangeRate: {
                  source: 'USER',
                  fromCurrency: 'XCD',
                  toCurrency: 'USD',
                  date: '2023-01-01T00:00:00.000Z',
                  value: 0.38, // Close enough to the 0.37 for our system
                },
              }),
            },
          ];

          const mutationParams = { expense: expenseData, account: { legacyId: usdCollective.id } };
          const result = await graphqlQueryV2(createExpenseMutation, mutationParams, user);
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;

          const expense = result.data.createExpense;
          const expectedItemAmountInUSD = Math.round(4200 * 0.38);
          expect(expense.amount).to.eq(expectedItemAmountInUSD);
          expect(expense.items[0].amount).to.eq(4200); // Item is returned in XCD, not USD
          expect(expense.items[0].amountV2).to.deep.equal({
            valueInCents: 4200,
            currency: 'XCD',
            exchangeRate: {
              source: 'USER',
              fromCurrency: 'XCD',
              toCurrency: 'USD',
              date: new Date('2023-01-03T00:00:00.000Z'), // The item "incurredAt" date is used for the FX rate date
              value: 0.38,
              isApproximate: false, // We consider that users submit accurate FX rates
            },
          });
        });
      });
    });

    describe('tax form', () => {
      const getValidExpenseDataSubjectToTaxForm = ({
        amountInCents = US_TAX_FORM_THRESHOLD + 100e2,
        ...params
      }: { amountInCents?: number; useAmountV2?: boolean; type?: string } = {}): ExpenseInputFixture => ({
        ...getValidExpenseData({ ...params, amountInCents }),
        type: 'INVOICE',
        payoutMethod: { type: 'OTHER', data: { content: 'Send cash!' } },
      });

      it('is requested if the expense qualifies', async () => {
        const host = await fakeActiveHost();
        await host.createRequiredLegalDocument({
          type: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
        } as unknown as Parameters<typeof host.createRequiredLegalDocument>[0]);
        const user = await fakeUser();
        const expenseCreateInput = { ...getValidExpenseDataSubjectToTaxForm(), payee: { legacyId: user.CollectiveId } };
        const result = await graphqlQueryV2(
          createExpenseMutation,
          { expense: expenseCreateInput, account: { legacyId: host.id } },
          user,
        );

        // Check GraphQL response
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createExpense.requiredLegalDocuments).to.deep.equal(['US_TAX_FORM']);

        // Check legal document
        const userLegalDocs = await user.collective!.getLegalDocuments();
        expect(userLegalDocs).to.have.length(1);
        expect(userLegalDocs[0].documentType).to.equal(LEGAL_DOCUMENT_TYPE.US_TAX_FORM);
        expect(userLegalDocs[0].service).to.equal('OPENCOLLECTIVE');
        expect(userLegalDocs[0].requestStatus).to.equal('REQUESTED');
        expect(userLegalDocs[0].year).to.equal(new Date().getFullYear());
        expect(userLegalDocs[0].documentLink).to.be.null;

        // Check activity
        const requestActivities = await models.Activity.findAll({
          where: { type: activities.TAXFORM_REQUEST, CollectiveId: user.CollectiveId },
        });

        expect(requestActivities).to.have.length(1);
        expect(requestActivities[0].UserId).to.equal(user.id);
        expect(requestActivities[0].ExpenseId).to.equal(result.data.createExpense.legacyId);
        expect(requestActivities[0].HostCollectiveId).to.equal(host.id);
        expect(requestActivities[0].data).to.containSubset({
          service: 'OPENCOLLECTIVE',
          isSystem: true,
          collective: {
            id: user.CollectiveId,
            type: CollectiveType.USER,
          },
          legalDocument: {
            year: new Date().getFullYear(),
            service: 'OPENCOLLECTIVE',
            documentLink: null,
            documentType: 'US_TAX_FORM',
            requestStatus: 'REQUESTED',
          },
        });

        // There should be no email sent to the user, we only notify after a few days from the
        // `cron/hourly/45-send-tax-form-reminders.ts` job in case the user hasn't filled the form yet.
        expect(emailSendMessageSpy.callCount).to.equal(0);
      });

      it('is not requested if the expense does not exceed the threshold', async () => {
        const host = await fakeActiveHost();
        await host.createRequiredLegalDocument({
          type: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
        } as unknown as Parameters<typeof host.createRequiredLegalDocument>[0]);
        const user = await fakeUser();
        const expenseCreateInput = {
          ...getValidExpenseDataSubjectToTaxForm({ amountInCents: 500e2 }),
          payee: { legacyId: user.CollectiveId },
        };
        const result = await graphqlQueryV2(
          createExpenseMutation,
          { expense: expenseCreateInput, account: { legacyId: host.id } },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createExpense.requiredLegalDocuments).to.be.empty;
        const userLegalDocs = await user.collective!.getLegalDocuments();
        expect(userLegalDocs).to.be.empty;
      });

      it('is not requested if the expense type does not require it', async () => {
        const host = await fakeActiveHost();
        await host.createRequiredLegalDocument({
          type: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
        } as unknown as Parameters<typeof host.createRequiredLegalDocument>[0]);
        const user = await fakeUser();
        const expenseCreateInput = {
          ...getValidExpenseData({ type: 'RECEIPT' }),
          payee: { legacyId: user.CollectiveId },
        };
        const result = await graphqlQueryV2(
          createExpenseMutation,
          { expense: expenseCreateInput, account: { legacyId: host.id } },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createExpense.requiredLegalDocuments).to.be.empty;
        const userLegalDocs = await user.collective!.getLegalDocuments();
        expect(userLegalDocs).to.be.empty;
      });

      it('is not requested if a legal document already exists', async () => {
        const host = await fakeActiveHost();
        await host.createRequiredLegalDocument({
          type: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
        } as unknown as Parameters<typeof host.createRequiredLegalDocument>[0]);
        const user = await fakeUser();
        await fakeLegalDocument({
          year: new Date().getFullYear(),
          documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
          requestStatus: 'RECEIVED',
          CollectiveId: user.CollectiveId,
        });

        const expenseCreateInput = { ...getValidExpenseDataSubjectToTaxForm(), payee: { legacyId: user.CollectiveId } };
        const result = await graphqlQueryV2(
          createExpenseMutation,
          { expense: expenseCreateInput, account: { legacyId: host.id } },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createExpense.requiredLegalDocuments).to.be.empty;
        const userLegalDocs = await user.collective!.getLegalDocuments();
        expect(userLegalDocs).to.have.length(1);
      });

      it('is not requested if host is not connected to the tax form system', async () => {
        const host = await fakeActiveHost();
        const user = await fakeUser();
        const expenseCreateInput = { ...getValidExpenseDataSubjectToTaxForm(), payee: { legacyId: user.CollectiveId } };
        const result = await graphqlQueryV2(
          createExpenseMutation,
          { expense: expenseCreateInput, account: { legacyId: host.id } },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createExpense.requiredLegalDocuments).to.be.empty;
        const userLegalDocs = await user.collective!.getLegalDocuments();
        expect(userLegalDocs).to.be.empty;
      });
    });

    describe('updateExpenseBalanceAccountingCategory', () => {
      const updateBalanceCategoryMutation = gql`
        mutation UpdateExpenseBalanceAccountingCategory(
          $expense: ExpenseReferenceInput!
          $accountingCategory: AccountingCategoryReferenceInput
        ) {
          updateExpenseBalanceAccountingCategory(expense: $expense, accountingCategory: $accountingCategory) {
            id
            balanceAccountingCategory {
              id
              code
            }
          }
        }
      `;

      it('sets and unsets the category as host admin, rejects collective admins and wrong kinds', async () => {
        const expense = await fakeExpense({ status: 'PAID' });
        const hostAdmin = await fakeUser();
        const collectiveAdmin = await fakeUser();
        await expense.collective!.addUserWithRole(collectiveAdmin, 'ADMIN');
        await expense.collective!.host!.addUserWithRole(hostAdmin, 'ADMIN');
        await fakePlatformSubscription({
          CollectiveId: expense.collective!.HostCollectiveId,
          plan: { features: { [FEATURE.CHART_OF_ACCOUNTS]: true } },
        });
        const balanceCategory = await fakeAccountingCategory({
          CollectiveId: expense.collective!.HostCollectiveId,
          kind: 'BALANCE_ACCOUNT',
          hostOnly: true,
        });
        const expenseCategory = await fakeAccountingCategory({
          CollectiveId: expense.collective!.HostCollectiveId,
          kind: 'EXPENSE',
        });
        const expenseRef = { expense: { legacyId: expense.id } };
        const categoryRef = { id: idEncode(balanceCategory.id, 'accounting-category') };

        // Collective admin (PAID expense: not even allowed to touch the category)
        const forbidden = await graphqlQueryV2(
          updateBalanceCategoryMutation,
          { ...expenseRef, accountingCategory: categoryRef },
          collectiveAdmin,
        );
        expect(forbidden.errors).to.exist;

        // Wrong kind
        const wrongKind = await graphqlQueryV2(
          updateBalanceCategoryMutation,
          { ...expenseRef, accountingCategory: { id: idEncode(expenseCategory.id, 'accounting-category') } },
          hostAdmin,
        );
        expect(wrongKind.errors![0].message).to.eq('This accounting category is not a balance or clearing account');

        // Set
        const result = await graphqlQueryV2(
          updateBalanceCategoryMutation,
          { ...expenseRef, accountingCategory: categoryRef },
          hostAdmin,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.updateExpenseBalanceAccountingCategory.balanceAccountingCategory.code).to.eq(
          balanceCategory.code,
        );
        await expense.reload();
        expect(expense.BalanceAccountingCategoryId).to.eq(balanceCategory.id);

        // Unset
        const unsetResult = await graphqlQueryV2(
          updateBalanceCategoryMutation,
          { ...expenseRef, accountingCategory: null },
          hostAdmin,
        );
        expect(unsetResult.errors).to.not.exist;
        await expense.reload();
        expect(expense.BalanceAccountingCategoryId).to.be.null;
      });
    });

    describe('with a balanceAccountingCategory', () => {
      it('stamps the expense when set by a host admin', async () => {
        const user = await fakeUser();
        const host = await fakeActiveHost({ admin: user });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const expenseData = { ...getValidExpenseData(), payee: { legacyId: user.CollectiveId } };
        const balanceCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'BALANCE_ACCOUNT' });

        const result = await graphqlQueryV2(
          createExpenseMutation,
          {
            expense: expenseData,
            account: { legacyId: collective.id },
            balanceAccountingCategory: { id: idEncode(balanceCategory.id, 'accounting-category') },
          },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        const expense = (await models.Expense.findByPk(result.data.createExpense.legacyId))!;
        expect(expense.BalanceAccountingCategoryId).to.eq(balanceCategory.id);
      });

      it('takes precedence over the import row bank sub-account default', async () => {
        const user = await fakeUser();
        const host = await fakeActiveHost({ admin: user });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const expenseData = { ...getValidExpenseData(), payee: { legacyId: user.CollectiveId } };
        const rowCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'BALANCE_ACCOUNT' });
        const pickedCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'CLEARING_ACCOUNT' });
        const transactionsImport = await fakeTransactionsImport({
          CollectiveId: host.id,
          type: 'PLAID',
          settings: { balanceAccountingCategories: { 'plaid-acc-1': rowCategory.id } },
        });
        const transactionsImportRow = await fakeTransactionsImportRow({
          TransactionsImportId: transactionsImport.id,
          accountId: 'plaid-acc-1',
        });

        const result = await graphqlQueryV2(
          createExpenseMutation,
          {
            expense: expenseData,
            account: { legacyId: collective.id },
            transactionsImportRow: { id: idEncode(transactionsImportRow.id, 'transactions-import-row') },
            balanceAccountingCategory: { id: idEncode(pickedCategory.id, 'accounting-category') },
          },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        const expense = (await models.Expense.findByPk(result.data.createExpense.legacyId))!;
        expect(expense.BalanceAccountingCategoryId).to.eq(pickedCategory.id);
      });

      it('is rejected if the user is not an admin of the host', async () => {
        const user = await fakeUser();
        const host = await fakeActiveHost();
        const collective = await fakeCollective({ HostCollectiveId: host.id, admin: user });
        const expenseData = { ...getValidExpenseData(), payee: { legacyId: user.CollectiveId } };
        const balanceCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'BALANCE_ACCOUNT' });

        const result = await graphqlQueryV2(
          createExpenseMutation,
          {
            expense: expenseData,
            account: { legacyId: collective.id },
            balanceAccountingCategory: { id: idEncode(balanceCategory.id, 'accounting-category') },
          },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('Only host admins can set the balance accounting category');
      });

      it('is rejected if the category is not a balance or clearing account', async () => {
        const user = await fakeUser();
        const host = await fakeActiveHost({ admin: user });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const expenseData = { ...getValidExpenseData(), payee: { legacyId: user.CollectiveId } };
        const expenseCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'EXPENSE' });

        const result = await graphqlQueryV2(
          createExpenseMutation,
          {
            expense: expenseData,
            account: { legacyId: collective.id },
            balanceAccountingCategory: { id: idEncode(expenseCategory.id, 'accounting-category') },
          },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('This accounting category is not a balance or clearing account');
      });

      it('is rejected if the category belongs to another host', async () => {
        const user = await fakeUser();
        const host = await fakeActiveHost({ admin: user });
        const otherHost = await fakeHost();
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const expenseData = { ...getValidExpenseData(), payee: { legacyId: user.CollectiveId } };
        const balanceCategory = await fakeAccountingCategory({ CollectiveId: otherHost.id, kind: 'BALANCE_ACCOUNT' });

        const result = await graphqlQueryV2(
          createExpenseMutation,
          {
            expense: expenseData,
            account: { legacyId: collective.id },
            balanceAccountingCategory: { id: idEncode(balanceCategory.id, 'accounting-category') },
          },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('This accounting category is not allowed for this host');
      });
    });

    describe('with a transactionsImportRow', () => {
      it('must belong to the same host', async () => {
        const user = await fakeUser();
        const host = await fakeActiveHost({ admin: user });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const otherHost = await fakeHost();
        const expenseData = { ...getValidExpenseData(), payee: { legacyId: user.CollectiveId } };
        const transactionsImport = await fakeTransactionsImport({ CollectiveId: otherHost.id });
        const transactionsImportRow = await fakeTransactionsImportRow({ TransactionsImportId: transactionsImport.id });

        const result = await graphqlQueryV2(
          createExpenseMutation,
          {
            expense: expenseData,
            account: { legacyId: collective.id },
            transactionsImportRow: { id: idEncode(transactionsImportRow.id, 'transactions-import-row') },
          },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('This import does not belong to the host');
      });

      it('must be an admin of the host', async () => {
        const user = await fakeUser();
        const host = await fakeActiveHost();
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const expenseData = { ...getValidExpenseData(), payee: { legacyId: user.CollectiveId } };
        const transactionsImport = await fakeTransactionsImport({ CollectiveId: host.id });
        const transactionsImportRow = await fakeTransactionsImportRow({ TransactionsImportId: transactionsImport.id });

        const result = await graphqlQueryV2(
          createExpenseMutation,
          {
            expense: expenseData,
            account: { legacyId: collective.id },
            transactionsImportRow: { id: idEncode(transactionsImportRow.id, 'transactions-import-row') },
          },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('You need to be an admin of the collective to import expenses');
      });

      it('is refused if the host cannot pay expenses', async () => {
        const user = await fakeUser();
        const host = await fakeActiveHost({ admin: user, data: { isBlockedForUnpaidPlatformBilling: true } });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const expenseData = { ...getValidExpenseData(), payee: { legacyId: user.CollectiveId } };
        const transactionsImport = await fakeTransactionsImport({ CollectiveId: host.id });
        const transactionsImportRow = await fakeTransactionsImportRow({ TransactionsImportId: transactionsImport.id });

        const result = await graphqlQueryV2(
          createExpenseMutation,
          {
            expense: expenseData,
            account: { legacyId: collective.id },
            transactionsImportRow: { id: idEncode(transactionsImportRow.id, 'transactions-import-row') },
          },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('Host cannot pay expenses');
        expect(await models.Expense.count({ where: { CollectiveId: collective.id } })).to.eq(0);
        expect((await transactionsImportRow.reload()).ExpenseId).to.be.null;
      });

      it('refuses a payee hosted by another fiscal host with a payout method it owns', async () => {
        const user = await fakeUser();
        const host = await fakeActiveHost({ admin: user });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const payee = await fakeCollective({ HostCollectiveId: (await fakeActiveHost()).id, admin: user });
        const expenseData = { ...getValidExpenseData(), payee: { legacyId: payee.id } };
        const transactionsImport = await fakeTransactionsImport({ CollectiveId: host.id });
        const transactionsImportRow = await fakeTransactionsImportRow({ TransactionsImportId: transactionsImport.id });

        const result = await graphqlQueryV2(
          createExpenseMutation,
          {
            expense: expenseData,
            account: { legacyId: collective.id },
            transactionsImportRow: { id: idEncode(transactionsImportRow.id, 'transactions-import-row') },
          },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq(
          'This payee is hosted by another fiscal host: the expense must use a payout method of that host.',
        );
        expect(await models.Expense.count({ where: { CollectiveId: collective.id } })).to.eq(0);
        expect(await payee.getBalance()).to.eq(0);
      });

      describe('with a payee hosted by another fiscal host and a payout method of that host', () => {
        const importExpense = async (hostData: Collective['data'] = {}) => {
          const user = await fakeUser();
          const host = await fakeActiveHost({ admin: user, data: hostData });
          const collective = await fakeCollective({ HostCollectiveId: host.id });
          const payeeHost = await fakeActiveHost();
          const payee = await fakeCollective({ HostCollectiveId: payeeHost.id, admin: user });
          const payoutMethod = await fakePayoutMethod({
            type: PayoutMethodTypes.PAYPAL,
            CollectiveId: payeeHost.id,
            data: { email: randEmail(), currency: 'USD' },
          });
          const expenseData = {
            ...getValidExpenseData(),
            payee: { legacyId: payee.id },
            payoutMethod: { id: idEncode(payoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD) },
          };
          const transactionsImport = await fakeTransactionsImport({ CollectiveId: host.id });
          const transactionsImportRow = await fakeTransactionsImportRow({
            TransactionsImportId: transactionsImport.id,
          });

          const result = await graphqlQueryV2(
            createExpenseMutation,
            {
              expense: expenseData,
              account: { legacyId: collective.id },
              transactionsImportRow: { id: idEncode(transactionsImportRow.id, 'transactions-import-row') },
            },
            user,
          );
          return { result, collective, payee, transactionsImportRow };
        };

        it('is refused if the host is not trusted', async () => {
          const { result, collective, payee, transactionsImportRow } = await importExpense();
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(
            'This payee is hosted by another fiscal host: pay it through Wise or PayPal, or contact support.',
          );
          expect(await models.Expense.count({ where: { CollectiveId: collective.id } })).to.eq(0);
          expect(await payee.getBalance()).to.eq(0);
          expect((await transactionsImportRow.reload()).ExpenseId).to.be.null;
        });

        it('is recorded as paid if the host is trusted', async () => {
          const { result, payee } = await importExpense({ isTrustedHost: true });
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.createExpense.status).to.eq('PAID');
          expect(await payee.getBalance()).to.be.above(0);
        });
      });

      it('stamps the balance accounting category from the row bank sub-account', async () => {
        const user = await fakeUser();
        const host = await fakeActiveHost({ admin: user });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const expenseData = { ...getValidExpenseData(), payee: { legacyId: user.CollectiveId } };
        const balanceCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'BALANCE_ACCOUNT' });
        const transactionsImport = await fakeTransactionsImport({
          CollectiveId: host.id,
          type: 'PLAID',
          settings: { balanceAccountingCategories: { 'plaid-acc-1': balanceCategory.id } },
        });
        const transactionsImportRow = await fakeTransactionsImportRow({
          TransactionsImportId: transactionsImport.id,
          accountId: 'plaid-acc-1',
        });

        const result = await graphqlQueryV2(
          createExpenseMutation,
          {
            expense: expenseData,
            account: { legacyId: collective.id },
            transactionsImportRow: { id: idEncode(transactionsImportRow.id, 'transactions-import-row') },
          },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        const expense = (await models.Expense.findByPk(result.data.createExpense.legacyId))!;
        expect(expense.BalanceAccountingCategoryId).to.eq(balanceCategory.id);
      });

      it('marks the expense as paid and create the transactions', async () => {
        const user = await fakeUser();
        const host = await fakeActiveHost({ admin: user });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const expenseData = { ...getValidExpenseData(), payee: { legacyId: user.CollectiveId } };
        const transactionsImport = await fakeTransactionsImport({ CollectiveId: host.id });
        const importRowDate = new Date('2025-06-15T12:00:00Z');
        const transactionsImportRow = await fakeTransactionsImportRow({
          TransactionsImportId: transactionsImport.id,
          date: importRowDate,
        });

        const result = await graphqlQueryV2(
          createExpenseMutation,
          {
            expense: expenseData,
            account: { legacyId: collective.id },
            transactionsImportRow: { id: idEncode(transactionsImportRow.id, 'transactions-import-row') },
          },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createExpense.status).to.eq('PAID');

        // Check paidAt matches the import row date
        const expense = (await models.Expense.findByPk(result.data.createExpense.legacyId))!;
        expect(expense.paidAt).to.be.a('date');
        expect(expense.paidAt.toISOString()).to.eq(importRowDate.toISOString());

        const transactions = await models.Transaction.findAll({
          order: [['id', 'ASC']],
          where: { ExpenseId: result.data.createExpense.legacyId },
        });
        expect(transactions).to.have.length(2);
        expect(transactions[0].type).to.eq('DEBIT');
        expect(transactions[0].description).to.eq(expenseData.description);
        expect(transactions[0].amount).to.eq(-4200);
        expect(transactions[0].amountInHostCurrency).to.eq(-4200);
      });

      it('must be in the host currency', async () => {
        const user = await fakeUser();
        const host = await fakeActiveHost({ admin: user, currency: 'USD' });
        const collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
        const transactionsImport = await fakeTransactionsImport({ CollectiveId: host.id });
        const transactionsImportRow = await fakeTransactionsImportRow({
          TransactionsImportId: transactionsImport.id,
          amount: -1000,
          currency: 'USD',
        });
        const expenseData = {
          ...getValidExpenseData(),
          currency: 'JPY',
          payee: { legacyId: user.CollectiveId },
          items: [{ description: 'A first item', amountV2: { valueInCents: 100000, currency: 'JPY' } }],
        };

        const result = await graphqlQueryV2(
          createExpenseMutation,
          {
            expense: expenseData,
            account: { legacyId: collective.id },
            transactionsImportRow: { id: idEncode(transactionsImportRow.id, 'transactions-import-row') },
          },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq(
          'Expenses created from a transactions import must be in the host currency',
        );
        expect(await models.Expense.count({ where: { CollectiveId: collective.id } })).to.eq(0);
        await transactionsImportRow.reload();
        expect(transactionsImportRow.ExpenseId).to.be.null;
      });
    });

    describe('with uploaded files', () => {
      it('creates if submitter has permission to uploaded file expense item', async () => {
        const user = await fakeUser();
        const existingUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_ITEM',
          CreatedByUserId: user.id,
        });
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({ admin: collectiveAdmin.collective });
        const payee = await fakeCollective({
          type: CollectiveType.ORGANIZATION,
          admin: user.collective,
          HostCollectiveId: null,
          location: { address: null },
        });
        const expenseData = {
          ...getValidExpenseData(),
          type: 'RECEIPT',
          items: [
            {
              url: existingUploadedFile.url,
              description: 'A first item',
              amount: 4200,
            },
          ],
          payee: { legacyId: payee.id },
          reference: '123456',
        };

        const result = await graphqlQueryV2(
          createExpenseMutation,
          { expense: expenseData, account: { legacyId: collective.id } },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
      });

      it('fails if submitter does not have permission to uploaded file expense item', async () => {
        const existingUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_ITEM',
        });

        const user = await fakeUser();
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({ admin: collectiveAdmin.collective });
        const payee = await fakeCollective({
          type: CollectiveType.ORGANIZATION,
          admin: user.collective,
          HostCollectiveId: null,
          location: { address: null },
        });
        const expenseData = {
          ...getValidExpenseData(),
          type: 'RECEIPT',
          items: [
            {
              url: existingUploadedFile.url,
              description: 'A first item',
              amount: 4200,
            },
          ],
          payee: { legacyId: payee.id },
          reference: '123456',
        };

        const result = await graphqlQueryV2(
          createExpenseMutation,
          { expense: expenseData, account: { legacyId: collective.id } },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eql('Invalid expense item url');
        expect(result.data).to.not.exist;
      });

      it('creates if submitter has permission to uploaded file expense attached file item', async () => {
        const user = await fakeUser();
        const existingUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_ATTACHED_FILE',
          CreatedByUserId: user.id,
        });
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({ admin: collectiveAdmin.collective });
        const payee = await fakeCollective({
          type: CollectiveType.ORGANIZATION,
          admin: user.collective,
          HostCollectiveId: null,
          location: { address: null },
        });
        const expenseData = {
          ...getValidExpenseData(),
          type: 'INVOICE',
          items: [
            {
              description: 'A first item',
              amount: 4200,
            },
          ],
          attachedFiles: [
            {
              url: existingUploadedFile.url,
            },
          ],
          payee: { legacyId: payee.id },
          reference: '123456',
        };

        const result = await graphqlQueryV2(
          createExpenseMutation,
          { expense: expenseData, account: { legacyId: collective.id } },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
      });

      it('fails if submitter does not have permission to uploaded file expense attached file item', async () => {
        const existingUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_ATTACHED_FILE',
        });

        const user = await fakeUser();
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({ admin: collectiveAdmin.collective });
        const payee = await fakeCollective({
          type: CollectiveType.ORGANIZATION,
          admin: user.collective,
          HostCollectiveId: null,
          location: { address: null },
        });
        const expenseData = {
          ...getValidExpenseData(),
          type: 'INVOICE',
          items: [
            {
              description: 'A first item',
              amount: 4200,
            },
          ],
          attachedFiles: [
            {
              url: existingUploadedFile.url,
            },
          ],
          payee: { legacyId: payee.id },
          reference: '123456',
        };

        const result = await graphqlQueryV2(
          createExpenseMutation,
          { expense: expenseData, account: { legacyId: collective.id } },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eql('Invalid expense attached file url');
        expect(result.data).to.not.exist;
      });
    });

    describe('invoice file', () => {
      it('creates expense with invoice file', async () => {
        const user = await fakeUser();
        const existingUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_ATTACHED_FILE',
          CreatedByUserId: user.id,
        });
        const invoiceUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_INVOICE',
          CreatedByUserId: user.id,
        });
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({ admin: collectiveAdmin.collective });
        const payee = await fakeCollective({
          type: CollectiveType.ORGANIZATION,
          admin: user.collective,
          HostCollectiveId: null,
          location: { address: null },
        });
        const expenseData = {
          ...getValidExpenseData(),
          type: 'INVOICE',
          items: [
            {
              description: 'A first item',
              amount: 4200,
            },
          ],
          attachedFiles: [
            {
              url: existingUploadedFile.url,
            },
          ],
          invoiceFile: {
            url: invoiceUploadedFile.url,
          },
          payee: { legacyId: payee.id },
          reference: '123456',
        };

        const result = await graphqlQueryV2(
          createExpenseMutation,
          { expense: expenseData, account: { legacyId: collective.id } },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createExpense.invoiceFile.url).to.eql(invoiceUploadedFile.url);
      });

      it('fails if submitter does not have permission to invoice file', async () => {
        const user = await fakeUser();
        const existingUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_ATTACHED_FILE',
          CreatedByUserId: user.id,
        });
        const invoiceUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_INVOICE',
        });
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({ admin: collectiveAdmin.collective });
        const payee = await fakeCollective({
          type: CollectiveType.ORGANIZATION,
          admin: user.collective,
          HostCollectiveId: null,
          location: { address: null },
        });
        const expenseData = {
          ...getValidExpenseData(),
          type: 'INVOICE',
          items: [
            {
              description: 'A first item',
              amount: 4200,
            },
          ],
          attachedFiles: [
            {
              url: existingUploadedFile.url,
            },
          ],
          invoiceFile: {
            url: invoiceUploadedFile.url,
          },
          payee: { legacyId: payee.id },
          reference: '123456',
        };

        const result = await graphqlQueryV2(
          createExpenseMutation,
          { expense: expenseData, account: { legacyId: collective.id } },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eql('Invalid expense invoice file url');
      });

      it('ignores if expense type is not invoice', async () => {
        const user = await fakeUser();
        const existingUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_ITEM',
          CreatedByUserId: user.id,
        });
        const invoiceUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_INVOICE',
          CreatedByUserId: user.id,
        });
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({ admin: collectiveAdmin.collective });
        const payee = await fakeCollective({
          type: CollectiveType.ORGANIZATION,
          admin: user.collective,
          HostCollectiveId: null,
          location: { address: null },
        });
        const expenseData = {
          ...getValidExpenseData(),
          type: 'RECEIPT',
          items: [
            {
              url: existingUploadedFile.url,
              description: 'A first item',
              amount: 4200,
            },
          ],
          invoiceFile: {
            url: invoiceUploadedFile.url,
          },
          payee: { legacyId: payee.id },
          reference: '123456',
        };

        const result = await graphqlQueryV2(
          createExpenseMutation,
          { expense: expenseData, account: { legacyId: collective.id } },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createExpense.invoiceFile).to.be.null;

        const expense = (await Expense.findByPk(result.data.createExpense.legacyId))!;
        expect(expense.InvoiceFileId).to.be.null;
      });
    });

    describe('with a hosted payee', () => {
      let host, collective, payeeAdmin, payee;

      before(async () => {
        host = await fakeActiveHost();
        collective = await fakeCollective({ HostCollectiveId: host.id });
        payeeAdmin = await fakeUser();
        payee = await fakeCollective({ HostCollectiveId: host.id, admin: payeeAdmin });
      });

      const createWithPayoutMethod = (account, payoutMethod) =>
        graphqlQueryV2(
          createExpenseMutation,
          {
            expense: { ...getValidExpenseData(), payee: { legacyId: payee.id }, payoutMethod },
            account: { legacyId: account.id },
          },
          payeeAdmin,
        );

      it('must be paid on its balance when on the same host', async () => {
        const result = await createWithPayoutMethod(collective, { type: 'OTHER', data: { content: 'My bank' } });
        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq(
          'This payee is on the same fiscal host: the expense must be paid on its balance.',
        );

        const balanceResult = await createWithPayoutMethod(collective, { type: 'ACCOUNT_BALANCE', data: {} });
        expect(balanceResult.errors).to.not.exist;
        expect(balanceResult.data.createExpense.payoutMethod.type).to.eq('ACCOUNT_BALANCE');
      });

      it('must be paid with a payout method of its host when on another host', async () => {
        const otherHostCollective = await fakeCollective();
        const result = await createWithPayoutMethod(otherHostCollective, {
          type: 'OTHER',
          data: { content: 'My bank' },
        });
        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq(
          'This payee is hosted by another fiscal host: the expense must use a payout method of that host.',
        );

        const hostPayoutMethod = await fakePayoutMethod({
          type: PayoutMethodTypes.BANK_ACCOUNT,
          CollectiveId: host.id,
        });
        const hostPayoutMethodResult = await createWithPayoutMethod(otherHostCollective, {
          id: idEncode(hostPayoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD),
        });
        expect(hostPayoutMethodResult.errors).to.not.exist;
      });
    });
  });

  describe('editExpense', () => {
    describe('payout method change', () => {
      let sandbox: SinonSandbox;

      beforeEach(async () => {
        await resetTestDB();
        sandbox = createSandbox();
      });

      afterEach(() => {
        sandbox.restore();
      });

      it('calls handleExpensePayoutMethodChange when payout method is changed', async () => {
        const handleExpensePayoutMethodChangeStub = sandbox
          .stub(kycExpensesCheck, 'handleExpensePayoutMethodChange')
          .resolves();

        const expense = await fakeExpense({ status: 'APPROVED', legacyPayoutMethod: 'other' });
        const oldPayoutMethodId = expense.PayoutMethodId;
        const newPayoutMethod = await fakePayoutMethod({ CollectiveId: expense.User!.CollectiveId });
        const newExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          payoutMethod: { id: idEncode(newPayoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD) },
        };

        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, expense.User);

        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.status).to.equal('PENDING');
        expect(handleExpensePayoutMethodChangeStub).to.have.been.calledOnce;
        const [updatedExpense, oldPayoutMethod, newPayoutMethodArg] =
          handleExpensePayoutMethodChangeStub.firstCall.args;
        expect(updatedExpense.id).to.equal(expense.id);
        expect(oldPayoutMethod.id).to.equal(oldPayoutMethodId);
        expect(newPayoutMethodArg.id).to.equal(newPayoutMethod.id);
      });

      it('strips client-supplied connectedAccountId from an inline PayPal payout method edit', async () => {
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({ admin: collectiveAdmin.collective });
        const submitter = await fakeUser();
        const payee = await fakeCollective({
          type: CollectiveType.ORGANIZATION,
          admin: submitter.collective,
          HostCollectiveId: null,
          location: { address: null },
        });
        const originalPm = await fakePayoutMethod({
          CollectiveId: payee.id,
          type: PayoutMethodTypes.PAYPAL,
          data: { email: randEmail(), currency: 'USD' },
        });
        const expense = await fakeExpense({
          UserId: submitter.id,
          FromCollectiveId: payee.id,
          CollectiveId: collective.id,
          status: 'PENDING',
          PayoutMethodId: originalPm.id,
        });
        const otherCollective = await fakeCollective();
        const otherConnectedAccount = await fakeConnectedAccount({
          service: 'paypal',
          CollectiveId: otherCollective.id,
          token: 'other-token',
          refreshToken: 'other-ref',
        });
        const newEmail = randEmail();
        const newExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          payoutMethod: {
            type: 'PAYPAL',
            data: {
              email: newEmail,
              currency: 'USD',
              isPayPalOAuth: true,
              connectedAccountId: otherConnectedAccount.id,
            },
          },
        };

        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, submitter);

        expect(result.errors, JSON.stringify(result.errors)).to.not.exist;

        const expenseReloaded = (await Expense.findByPk(expense.id))!;
        const linkedPm = (await models.PayoutMethod.findByPk(expenseReloaded.PayoutMethodId))!;
        expect(get(linkedPm.data, 'email')).to.equal(newEmail);
        expect(get(linkedPm.data, 'connectedAccountId')).to.be.undefined;

        await otherConnectedAccount.reload({ paranoid: false });
        expect(otherConnectedAccount.deletedAt).to.be.null;
      });

      it('requires to be an admin of the payee to add a payout method', async () => {
        const submitter = await fakeUser();
        const payee = await fakeOrganization();
        const payoutMethod = await fakePayoutMethod({ CollectiveId: payee.id });

        for (const status of ['PENDING', 'APPROVED', 'INCOMPLETE']) {
          const expense = await fakeExpense({
            status,
            UserId: submitter.id,
            FromCollectiveId: payee.id,
            PayoutMethodId: payoutMethod.id,
          });
          const newExpenseData = {
            id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
            payoutMethod: { type: 'OTHER', data: { content: 'New account details', currency: 'USD' } },
          };
          const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, submitter);
          expect(result.errors, status).to.exist;
          expect(result.errors![0].message).to.eq("You don't have permission to add a payout method to this account");
          await expense.reload();
          expect(expense.status).to.equal(status);
          expect(expense.PayoutMethodId).to.equal(payoutMethod.id);
        }

        expect(await PayoutMethod.count({ where: { CollectiveId: payee.id } })).to.equal(1);
      });

      it('lets a submitter who is an admin of the host of the payee add a payout method to this host', async () => {
        const submitter = await fakeUser();
        const payeeHost = await fakeActiveHost({ admin: submitter });
        const payee = await fakeCollective({ HostCollectiveId: payeeHost.id });
        const expense = await fakeExpense({ status: 'PENDING', UserId: submitter.id, FromCollectiveId: payee.id });
        const newExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          payoutMethod: { type: 'OTHER', data: { content: 'Account of the host', currency: 'USD' } },
        };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, submitter);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await expense.reload();
        const newPayoutMethod = (await PayoutMethod.findByPk(expense.PayoutMethodId))!;
        expect(newPayoutMethod.CollectiveId).to.equal(payeeHost.id);
        expect(newPayoutMethod.data).to.deep.include({ content: 'Account of the host' });
      });
    });

    describe('goes back to pending if editing critical fields', () => {
      it('Payout', async () => {
        const expense2 = await fakeExpense({ status: 'APPROVED', legacyPayoutMethod: 'other' });
        const newPayoutMethod = await fakePayoutMethod({ CollectiveId: expense2.User!.CollectiveId });
        const newExpense2Data = {
          id: idEncode(expense2.id, IDENTIFIER_TYPES.EXPENSE),
          payoutMethod: { id: idEncode(newPayoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD) },
        };
        const result2 = await graphqlQueryV2(editExpenseMutation, { expense: newExpense2Data }, expense2.User);
        expect(result2.errors).to.not.exist;
        expect(result2.data.editExpense.status).to.equal('PENDING');
      });

      it('Item(s)', async () => {
        const expense = await fakeExpense({ status: 'APPROVED' });
        const newExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          items: { url: randUrl(), amount: 2000, description: randStr() },
        };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, expense.User);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.status).to.equal('PENDING');
      });

      it('Description => should not change status', async () => {
        const expense = await fakeExpense({ status: 'APPROVED' });
        const newExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), description: randStr() };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, expense.User);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.status).to.equal('APPROVED');
        expect(result.data.editExpense.amount).to.equal(expense.amount);

        // The previous version is archived in ExpenseHistories (see server/lib/sequelize-temporal.ts)
        const history = await sequelize.models.ExpenseHistory.findAll({
          where: { id: expense.id },
          order: [['hid', 'ASC']],
        });
        expect(history).to.have.length(1);
        expect(history[0].get('description')).to.equal(expense.description);
        expect(history[0].get('status')).to.equal('APPROVED');
        expect(history[0].get('amount')).to.equal(expense.amount);
        expect(history[0].get('archivedAt')).to.be.an.instanceOf(Date);
      });

      it('Tax => should change status and amount', async () => {
        const collective = await fakeCollective({
          currency: 'EUR',
          settings: vatSettings({ type: 'OWN', idNumber: 'XXXXXX' }),
        });
        const expense = await fakeExpense({
          type: expenseTypes.INVOICE,
          status: 'APPROVED',
          amount: 10000,
          items: [],
          CollectiveId: collective.id,
          currency: 'EUR',
        });
        await fakeExpenseItem({ ExpenseId: expense.id, amount: 10000 });

        const newExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          tax: [{ type: 'VAT', rate: 0.21 }],
        };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, expense.User);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.status).to.equal('PENDING');
        expect(result.data.editExpense.amount).to.equal(12100);
      });

      it('Currency => should change status', async () => {
        const host = await fakeActiveHost({ currency: 'USD' });
        const collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
        const expense = await fakeExpense({
          status: 'APPROVED',
          CollectiveId: collective.id,
          currency: 'USD',
        });
        const newExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), currency: 'EUR' };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, expense.User);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.status).to.equal('PENDING');
        await expense.reload();
        expect(expense.currency).to.equal('EUR');
      });

      it('Payee => should change status', async () => {
        const user = await fakeUser();
        const organization = await fakeOrganization({ admin: user });
        const expense = await fakeExpense({ status: 'APPROVED', UserId: user.id });
        const newExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          payee: { legacyId: organization.id },
        };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, user);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.payee.legacyId).to.equal(organization.id);
        expect(result.data.editExpense.status).to.equal('PENDING');
      });

      it('Type => should change status', async () => {
        const expense = await fakeExpense({ status: 'APPROVED', type: 'RECEIPT' });
        const newExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), type: 'INVOICE' };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, expense.User);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.type).to.equal('INVOICE');
        expect(result.data.editExpense.status).to.equal('PENDING');
      });

      it('Same payee and type => should not change status', async () => {
        const expense = await fakeExpense({ status: 'APPROVED', type: 'INVOICE' });
        const newExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          description: randStr(),
          type: 'INVOICE',
          payee: { legacyId: expense.FromCollectiveId },
        };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, expense.User);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.description).to.equal(newExpenseData.description);
        expect(result.data.editExpense.status).to.equal('APPROVED');
      });
    });

    describe('clears stored Stripe paymentIntent when payment-relevant fields change', () => {
      it('drops data.stripePaymentIntent when items (and therefore amount) change', async () => {
        const expense = await fakeExpense({
          status: 'APPROVED',
          data: { stripePaymentIntent: { id: 'pi_old', amount: 1000, currency: 'usd' } },
        });
        const newExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          items: { url: randUrl(), amount: 5000, description: randStr() },
        };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, expense.User);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.status).to.equal('PENDING');

        await expense.reload();
        expect(expense.data?.stripePaymentIntent).to.be.undefined;
      });

      it('drops data.stripePaymentIntent when payout method changes', async () => {
        const expense = await fakeExpense({
          status: 'APPROVED',
          legacyPayoutMethod: 'other',
          data: { stripePaymentIntent: { id: 'pi_old', amount: 1000, currency: 'usd' } },
        });
        const newPayoutMethod = await fakePayoutMethod({ CollectiveId: expense.User!.CollectiveId });
        const newExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          payoutMethod: { id: idEncode(newPayoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD) },
        };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, expense.User);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.status).to.equal('PENDING');

        await expense.reload();
        expect(expense.data?.stripePaymentIntent).to.be.undefined;
      });

      it('keeps data.stripePaymentIntent when only the description changes', async () => {
        const paymentIntent = { id: 'pi_old', amount: 1000, currency: 'usd' };
        const expense = await fakeExpense({ status: 'APPROVED', data: { stripePaymentIntent: paymentIntent } });
        const newExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), description: randStr() };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, expense.User);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.status).to.equal('APPROVED');

        await expense.reload();
        expect(expense.data?.stripePaymentIntent).to.deep.equal(paymentIntent);
      });
    });

    describe('INCOMPLETE side effects', () => {
      it('goes back to APPROVED if only Payout changes', async () => {
        const expense2 = await fakeExpense({ status: 'INCOMPLETE', legacyPayoutMethod: 'other' });
        const newPayoutMethod = await fakePayoutMethod({ CollectiveId: expense2.User!.CollectiveId });
        const newExpense2Data = {
          id: idEncode(expense2.id, IDENTIFIER_TYPES.EXPENSE),
          payoutMethod: { id: idEncode(newPayoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD) },
        };
        const result2 = await graphqlQueryV2(editExpenseMutation, { expense: newExpense2Data }, expense2.User);
        expect(result2.errors).to.not.exist;
        expect(result2.data.editExpense.status).to.equal('APPROVED');
      });

      it('goes back to PENDING if Item(s) are updated', async () => {
        const expense = await fakeExpense({ status: 'INCOMPLETE' });
        const newExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          items: { url: randUrl(), amount: 2000, description: randStr() },
        };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, expense.User);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.status).to.equal('PENDING');
      });

      it('goes back to PENDING if the payee changes', async () => {
        const user = await fakeUser();
        const organization = await fakeOrganization({ admin: user });
        const expense = await fakeExpense({ status: 'INCOMPLETE', UserId: user.id });
        const newExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          payee: { legacyId: organization.id },
        };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, user);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.payee.legacyId).to.equal(organization.id);
        expect(result.data.editExpense.status).to.equal('PENDING');
      });
    });

    describe('Accounting category', () => {
      it('fails if the accounting category is invalid', async () => {
        const expense = await fakeExpense({ status: 'APPROVED' });
        const callMutation = (accountingCategory: unknown) =>
          graphqlQueryV2(
            editExpenseMutation,
            { expense: { id: idEncode(expense.id, 'expense'), accountingCategory } },
            expense.User,
          );

        // Invalid ID
        let result = await callMutation({ id: 'xxxxxxx' });
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('Invalid accounting-category id: xxxxxxx');

        // Category does not exist
        result = await callMutation({ id: idEncode(99999999, 'accounting-category') });
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq(
          `Accounting category with id ${idEncode(99999999, 'accounting-category')} not found`,
        );

        // Belongs to a different host
        const anotherCategory = await fakeAccountingCategory();
        result = await callMutation({ id: idEncode(anotherCategory.id, 'accounting-category') });
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('This accounting category is not allowed for this host');
      });

      it('fails if the accounting category has invalid kind', async () => {
        const expense = await fakeExpense({ status: 'APPROVED' });
        const accountingCategory = await fakeAccountingCategory({
          CollectiveId: expense.collective!.HostCollectiveId,
          kind: 'CONTRIBUTION',
        });
        const result = await graphqlQueryV2(
          editExpenseMutation,
          {
            expense: {
              id: idEncode(expense.id, 'expense'),
              accountingCategory: { id: idEncode(accountingCategory.id, 'accounting-category') },
            },
          },
          expense.User,
        );
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('This accounting category is not allowed for expenses');
      });

      it('fails if the accounting category is a balance or clearing account', async () => {
        const expense = await fakeExpense({ status: 'APPROVED' });
        for (const kind of [
          BalanceSheetAccountingCategoryKind.BALANCE_ACCOUNT,
          BalanceSheetAccountingCategoryKind.CLEARING_ACCOUNT,
        ]) {
          const accountingCategory = await fakeAccountingCategory({
            CollectiveId: expense.collective!.HostCollectiveId,
            kind,
          });
          const result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, 'expense'),
                accountingCategory: { id: idEncode(accountingCategory.id, 'accounting-category') },
              },
            },
            expense.User,
          );
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq('This accounting category is not allowed for expenses');
        }
      });

      it('fails if the collective has no host', async () => {
        const collective = await fakeCollective({ HostCollectiveId: null });
        const expense = await fakeExpense({ status: 'APPROVED', CollectiveId: collective.id });
        const accountingCategory = await fakeAccountingCategory({
          CollectiveId: expense.collective!.id,
          kind: 'EXPENSE',
        });
        const result = await graphqlQueryV2(
          editExpenseMutation,
          {
            expense: {
              id: idEncode(expense.id, 'expense'),
              accountingCategory: { id: idEncode(accountingCategory.id, 'accounting-category') },
            },
          },
          expense.User,
        );
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('Cannot use accounting categories without a host');
      });

      it('uses the existing expense type to check the accounting category when editing other fields without type', async () => {
        const expense = await fakeExpense({ status: 'PENDING', type: 'INVOICE' });
        await fakePlatformSubscription({
          CollectiveId: expense.collective!.HostCollectiveId,
          plan: { features: { [FEATURE.CHART_OF_ACCOUNTS]: true } },
        });
        const accountingCategory = await fakeAccountingCategory({
          CollectiveId: expense.collective!.HostCollectiveId,
          kind: 'EXPENSE',
          expensesTypes: ['INVOICE'],
        });
        const accountingCategoryIdV2 = idEncode(accountingCategory.id, 'accounting-category');
        const result = await graphqlQueryV2(
          editExpenseMutation,
          {
            expense: {
              id: idEncode(expense.id, 'expense'),
              description: 'New description', // Editing another field bypasses the tags/category-only edit path
              accountingCategory: { id: accountingCategoryIdV2 },
            },
          },
          expense.User,
        );

        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.description).to.eq('New description');
        expect(result.data.editExpense.accountingCategory.id).to.eq(accountingCategoryIdV2);
      });

      it('reserves the accounting category changes of paid expenses to host admins', async () => {
        const expense = await fakeExpense({ status: 'PAID' });
        const hostAdmin = await fakeUser();
        const collectiveAdmin = await fakeUser();
        await expense.collective!.addUserWithRole(collectiveAdmin, 'ADMIN');
        await expense.collective!.host!.addUserWithRole(hostAdmin, 'ADMIN');
        await fakePlatformSubscription({
          CollectiveId: expense.collective!.HostCollectiveId,
          plan: { features: { [FEATURE.CHART_OF_ACCOUNTS]: true } },
        });
        const newAccountingCategory = await fakeAccountingCategory({
          CollectiveId: expense.collective!.HostCollectiveId,
          kind: 'EXPENSE',
        });
        const newAccountingCategoryIdV2 = idEncode(newAccountingCategory.id, 'accounting-category');
        const mutationParams = {
          expense: { id: idEncode(expense.id, 'expense'), accountingCategory: { id: newAccountingCategoryIdV2 } },
        };

        // Fails as the submitter
        const result1 = await graphqlQueryV2(editExpenseMutation, mutationParams, expense.User);
        expect(result1.errors).to.exist;
        expect(result1.errors![0].message).to.eq(
          "You don't have permission to edit the accounting category for this expense",
        );

        // Fails as the collective admin
        const result2 = await graphqlQueryV2(editExpenseMutation, mutationParams, collectiveAdmin);
        expect(result2.errors).to.exist;
        expect(result2.errors![0].message).to.eq(
          "You don't have permission to edit the accounting category for this expense",
        );

        // Works as the host admin
        const result3 = await graphqlQueryV2(editExpenseMutation, mutationParams, hostAdmin);
        result1.errors && console.error(result1.errors);
        expect(result3.errors).to.not.exist;
        expect(result3.data.editExpense.accountingCategory.id).to.eq(newAccountingCategoryIdV2);
      });

      it('can reset the accounting category by passing null', async () => {
        const expense = await fakeExpense({ status: 'APPROVED' });
        await fakePlatformSubscription({
          CollectiveId: expense.collective!.HostCollectiveId,
          plan: { features: { [FEATURE.CHART_OF_ACCOUNTS]: true } },
        });
        const accountingCategory = await fakeAccountingCategory({ CollectiveId: expense.collective!.HostCollectiveId });
        await expense.update({ AccountingCategoryId: accountingCategory.id });
        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: { id: idEncode(expense.id, 'expense'), accountingCategory: null } },
          expense.User,
        );

        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.accountingCategory).to.be.null;
        await expense.reload();
        expect(expense.AccountingCategoryId).to.be.null;
      });

      it('record a breakdown of the values by role (when editing only the category)', async () => {
        const collectiveAdmin = await fakeUser();
        const hostAdmin = await fakeUser();
        const expense = await fakeExpense({ status: 'APPROVED' });
        await expense.collective!.addUserWithRole(collectiveAdmin, 'ADMIN');
        await expense.collective!.host!.addUserWithRole(hostAdmin, 'ADMIN');
        await fakePlatformSubscription({
          CollectiveId: expense.collective!.HostCollectiveId,
          plan: { features: { [FEATURE.CHART_OF_ACCOUNTS]: true } },
        });

        const initialCategory = await fakeAccountingCategory({
          CollectiveId: expense.collective!.HostCollectiveId,
          kind: 'EXPENSE',
        });
        const category2 = await fakeAccountingCategory({
          CollectiveId: expense.collective!.HostCollectiveId,
          kind: 'EXPENSE',
        });
        const category3 = await fakeAccountingCategory({
          CollectiveId: expense.collective!.HostCollectiveId,
          kind: 'EXPENSE',
        });
        await expense.update({ AccountingCategoryId: initialCategory.id });

        // Trigger all the edits at the same time. This is to ensure that we don't run into concurrency issues
        const allResults = await Promise.all(
          (
            [
              [expense.User, null],
              [collectiveAdmin, category2],
              [hostAdmin, category3],
            ] as const
          ).map(([user, accountingCategory]) =>
            graphqlQueryV2(
              editExpenseMutation,
              {
                expense: {
                  id: idEncode(expense.id, 'expense'),
                  accountingCategory: accountingCategory
                    ? { id: idEncode(accountingCategory.id, 'accounting-category') }
                    : null,
                },
              },
              user,
            ),
          ),
        );

        allResults.forEach(result => {
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
        });

        await expense.reload();
        expect(expense.data.valuesByRole).to.containSubset({
          submitter: { accountingCategory: null },
          collectiveAdmin: { accountingCategory: { id: category2.id } },
          hostAdmin: { accountingCategory: { id: category3.id } },
        });
      });

      it('record a breakdown of the values by role (when editing multiple fields)', async () => {
        const hostAdmin = await fakeUser();
        const expense = await fakeExpense({ status: 'APPROVED' });
        await expense.collective!.host!.addUserWithRole(hostAdmin, 'ADMIN');
        await fakePlatformSubscription({
          CollectiveId: expense.collective!.HostCollectiveId,
          plan: { features: { [FEATURE.CHART_OF_ACCOUNTS]: true } },
        });

        const initialCategory = await fakeAccountingCategory({
          CollectiveId: expense.collective!.HostCollectiveId,
          kind: 'EXPENSE',
        });
        const category3 = await fakeAccountingCategory({
          CollectiveId: expense.collective!.HostCollectiveId,
          kind: 'EXPENSE',
        });
        await expense.update({ AccountingCategoryId: initialCategory.id });

        for (const [user, accountingCategory] of [
          [expense.User, null],
          [hostAdmin, category3],
        ] as const) {
          const result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, 'expense'),
                description: randStr(),
                accountingCategory: accountingCategory
                  ? { id: idEncode(accountingCategory.id, 'accounting-category') }
                  : null,
              },
            },
            user,
          );

          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
        }

        await expense.reload();
        expect(expense.data.valuesByRole).to.containSubset({
          submitter: { accountingCategory: null },
          hostAdmin: { accountingCategory: { id: category3.id } },
        });
      });

      it('can set the accounting category on a previously hosted collective', async () => {
        const host = await fakeActiveHost();
        const collective = await fakeCollective({ isActive: false, HostCollectiveId: null });
        const expense = await fakeExpense({
          status: 'APPROVED',
          CollectiveId: collective.id,
          HostCollectiveId: host.id,
        });
        await fakePlatformSubscription({
          CollectiveId: expense.HostCollectiveId,
          plan: { features: { [FEATURE.CHART_OF_ACCOUNTS]: true } },
        });
        const accountingCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'EXPENSE' });
        const result = await graphqlQueryV2(
          editExpenseMutation,
          {
            expense: {
              id: idEncode(expense.id, 'expense'),
              accountingCategory: { id: idEncode(accountingCategory.id, 'accounting-category') },
            },
          },
          expense.User,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await expense.reload();
        expect(expense.AccountingCategoryId).to.eq(accountingCategory.id);
      });
    });

    it('uses the current host of the account for an unpaid expense', async () => {
      const previousHostAdmin = await fakeUser();
      const previousHost = await fakeActiveHost({ admin: previousHostAdmin });
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const expense = await fakeExpense({
        status: 'INCOMPLETE',
        description: 'Initial description',
        CollectiveId: collective.id,
        HostCollectiveId: previousHost.id,
      });
      const newExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), description: 'New description' };

      const previousHostResult = await graphqlQueryV2(
        editExpenseMutation,
        { expense: newExpenseData },
        previousHostAdmin,
      );
      expect(previousHostResult.errors).to.exist;
      expect(previousHostResult.errors![0].message).to.eq("You don't have permission to edit this expense");
      await expense.reload();
      expect(expense.description).to.eq('Initial description');

      const hostResult = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, hostAdmin);
      hostResult.errors && console.error(hostResult.errors);
      expect(hostResult.errors).to.not.exist;
      expect(hostResult.data.editExpense.description).to.eq('New description');
    });

    describe('2FA', () => {
      it('fails if required by the collective and not provided', async () => {
        const collectiveAdminUser = await fakeUser();
        const collective = await fakeCollective({
          admin: collectiveAdminUser,
          data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } },
        });
        const expense = await fakeExpense({ status: 'PENDING', CollectiveId: collective.id });
        const newExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), description: randStr() };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, collectiveAdminUser);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal('Two factor authentication must be configured');
      });

      it('fails if required by the host and not provided', async () => {
        const hostAdminUser = await fakeUser();
        const host = await fakeHost({ admin: hostAdminUser, data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } } });
        const collective = await fakeCollective({ admin: hostAdminUser, HostCollectiveId: host.id });
        const expense = await fakeExpense({ status: 'PENDING', CollectiveId: collective.id });
        const newExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), description: randStr() };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, hostAdminUser);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal('Two factor authentication must be configured');
      });

      it("doesn't ask if only admin of the collective, and 2FA is enforced on the host", async () => {
        const host = await fakeHost({
          data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } },
          settings: { allowCollectiveAdminsToEditPrivateExpenseData: true } as NonNullable<
            Parameters<typeof fakeHost>[0]
          >['settings'],
        });
        const collectiveAdminUser = await fakeUser();
        const collective = await fakeCollective({ admin: collectiveAdminUser, HostCollectiveId: host.id });
        const expense = await fakeExpense({ status: 'PENDING', CollectiveId: collective.id });
        const newExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), description: randStr() };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, collectiveAdminUser);
        expect(result.errors).to.not.exist;
      });

      it("doesn't ask for the payee, even if enforced by the host AND collective", async () => {
        const host = await fakeCollective({ data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } } });
        const collective = await fakeCollective({
          HostCollectiveId: host.id,
          data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } },
        });
        const expense = await fakeExpense({ status: 'PENDING', CollectiveId: collective.id });
        const newExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), description: randStr() };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, expense.User);
        expect(result.errors).to.not.exist;
      });
    });

    it('replaces expense items', async () => {
      const expense = await fakeExpense({ status: 'APPROVED', amount: 3000 });
      const expenseUpdateData = {
        id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
        items: [
          {
            amount: 800,
            description: 'Burger',
            url: randUrl(),
          },
          {
            amount: 200,
            description: 'French Fries',
            url: randUrl(),
          },
        ],
      };

      const result = await graphqlQueryV2(editExpenseMutation, { expense: expenseUpdateData }, expense.User);
      const itemsFromAPI = result.data.editExpense.items;
      expect(result.data.editExpense.amount).to.equal(1000);
      expect(itemsFromAPI.length).to.equal(2);

      expenseUpdateData.items.forEach(item => {
        const itemFromAPI = itemsFromAPI.find((a: { description: string }) => a.description === item.description);
        expect(itemFromAPI).to.exist;
        expect(itemFromAPI.url).to.equal(item.url);
        expect(itemFromAPI.amount).to.equal(item.amount);
      });
    });

    it('updates the items', async () => {
      const expense = await fakeExpense({ status: 'APPROVED', amount: 10000, items: [] });
      const initialItems = (
        await Promise.all([
          fakeExpenseItem({ ExpenseId: expense.id, amount: 2000 }),
          fakeExpenseItem({ ExpenseId: expense.id, amount: 3000 }),
          fakeExpenseItem({ ExpenseId: expense.id, amount: 5000 }),
        ])
      ).map(convertExpenseItemId);

      const updatedExpenseData = {
        id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
        items: [
          convertExpenseItemId(pick(initialItems[0]['dataValues'], ['id', 'url', 'amount'])), // Don't change the first one (value=2000)
          convertExpenseItemId({ ...pick(initialItems[1]['dataValues'], ['id', 'url']), amount: 7000 }), // Update amount for the second one
          { amount: 8000, url: randUrl() }, // Remove the third one and create another instead
        ],
      };

      const result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, expense.User);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const returnedItems = result.data.editExpense.items;
      const sumItems = returnedItems.reduce((total: number, item: { amount: number }) => total + item.amount, 0);

      expect(sumItems).to.equal(17000);
      expect(result.data.editExpense.amount).to.equal(17000);
      expect(returnedItems.find((i: { id: unknown }) => i.id === initialItems[0].id)).to.exist;
      expect(returnedItems.find((i: { id: unknown }) => i.id === initialItems[1].id)).to.exist;
      expect(returnedItems.find((i: { id: unknown }) => i.id === initialItems[2].id)).to.not.exist;
      expect(returnedItems.find((i: { id: unknown }) => i.id === initialItems[1].id).amount).to.equal(7000);
    });

    it('rejects items without a date', async () => {
      const expense = await fakeExpense({ status: 'PENDING', amount: 2000, items: [] });
      const item = await fakeExpenseItem({ ExpenseId: expense.id, amount: 2000, description: 'An item' });
      const id = idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE);
      const itemInput = (fields: string[], values = {}) =>
        convertExpenseItemId({ ...pick(item.dataValues, fields), ...values });

      // Updating an existing item
      let items: unknown[] = [itemInput(['id', 'url', 'amount', 'description'], { incurredAt: null })];
      let result = await graphqlQueryV2(editExpenseMutation, { expense: { id, items } }, expense.User);
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.eq('Date not set for item "An item"');

      // Adding a new item
      items = [
        itemInput(['id', 'url', 'amount']),
        { ...convertExpenseItemId({ amount: 1000, url: randUrl() }), incurredAt: null },
      ];
      result = await graphqlQueryV2(editExpenseMutation, { expense: { id, items } }, expense.User);
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.eq('Date not set for item number 1');

      // Omitting the date keeps the existing one
      const initialIncurredAt = item.incurredAt;
      items = [itemInput(['id', 'url', 'description'], { amount: 2500 })];
      result = await graphqlQueryV2(editExpenseMutation, { expense: { id, items } }, expense.User);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      await item.reload();
      expect(item.amount).to.eq(2500);
      expect(item.incurredAt.toISOString()).to.eq(initialIncurredAt.toISOString());
    });

    it('adding VAT updates the amount', async () => {
      const collective = await fakeCollective({
        currency: 'EUR',
        settings: vatSettings({ type: 'OWN', idNumber: 'XXXXXX' }),
      });
      const expense = await fakeExpense({
        type: expenseTypes.INVOICE,
        amount: 10000,
        items: [],
        CollectiveId: collective.id,
      });
      await Promise.all([
        fakeExpenseItem({ ExpenseId: expense.id, amount: 2000 }),
        fakeExpenseItem({ ExpenseId: expense.id, amount: 3000 }),
        fakeExpenseItem({ ExpenseId: expense.id, amount: 5000 }),
      ]);

      const updatedExpenseData = {
        id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
        tax: [{ type: 'VAT', rate: 0.055 }],
      };

      const result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, expense.User);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const returnedItems = result.data.editExpense.items;
      const sumItems = sumBy(returnedItems, 'amount');

      expect(sumItems).to.equal(10000);
      expect(result.data.editExpense.amount).to.equal(10550); // items sum + 5.5% tax
      expect(result.data.editExpense.taxes[0].type).to.equal('VAT');
      expect(result.data.editExpense.taxes[0].rate).to.equal(0.055);
    });

    it('can edit only one field without impacting the others', async () => {
      const expense = await fakeExpense({ privateMessage: randStr(), description: randStr() });
      const accountingCategory = await fakeAccountingCategory({ CollectiveId: expense.collective!.HostCollectiveId });
      await expense.update({ AccountingCategoryId: accountingCategory.id });
      const updatedExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), privateMessage: randStr() };
      const result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, expense.User);
      expect(result.data.editExpense.privateMessage).to.equal(updatedExpenseData.privateMessage);
      expect(result.data.editExpense.description).to.equal(expense.description);
      expect(result.data.editExpense.accountingCategory.id).to.equal(
        idEncode(accountingCategory.id, 'accounting-category'),
      ); // Does not reset the accounting category
    });

    it('cannot update info if the expense is PAID', async () => {
      const expense = await fakeExpense({ status: 'PAID' });
      const updatedExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), privateMessage: randStr() };
      const result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, expense.User);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq("You don't have permission to edit this expense");
    });

    it('cannot edit an expense that is being paid', async () => {
      const expense = await fakeExpense({ status: 'APPROVED', data: { isLocked: true } });
      const updatedExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), description: randStr() };
      const result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, expense.User);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('This expense is currently being processed, please try again later');
    });

    it('cannot edit an expense when a payout starts right after the lock check', async () => {
      const expense = await fakeExpense({ status: 'APPROVED' });
      const initialDescription = expense.description;

      // Reproduce what `lockExpense` does when a payout starts: take the row lock and flag the
      // expense, but only after `editExpense` has already read it and seen no lock.
      const payoutTransaction = await sequelize.transaction();
      await models.Expense.findByPk(expense.id, { lock: true, transaction: payoutTransaction });
      await models.Expense.update(
        { data: { ...expense.data, isLocked: true } },
        { where: { id: expense.id }, transaction: payoutTransaction },
      );

      const updatedExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), description: randStr() };
      const resultPromise = graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, expense.User);
      await sleep(2000); // Give the edit time to pass its checks and block on the row lock
      await payoutTransaction.commit();

      const result = await resultPromise;
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('This expense is currently being processed, please try again later');

      await expense.reload();
      expect(expense.description).to.eq(initialDescription);
    });

    it(`fails if it's not an allowed expense type`, async () => {
      // Because of the collective settings
      let collective = await fakeCollective({ settings: { expenseTypes: { RECEIPT: false } } });
      let expense = await fakeExpense({ status: 'PENDING', type: 'INVOICE', CollectiveId: collective.id });
      let updatedExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), type: 'RECEIPT' };
      let result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, expense.User);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Expenses of type receipt are not allowed by the account');

      // Because of the parent settings
      const parent = await fakeCollective({ settings: { expenseTypes: { RECEIPT: false } } });
      collective = await fakeCollective({ ParentCollectiveId: parent.id });
      expense = await fakeExpense({ status: 'PENDING', type: 'INVOICE', CollectiveId: collective.id });
      updatedExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), type: 'RECEIPT' };
      result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, expense.User);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Expenses of type receipt are not allowed by the parent');

      // Because of the host settings
      const host = await fakeHost({ settings: { expenseTypes: { RECEIPT: false } } });
      collective = await fakeCollective({ HostCollectiveId: host.id });
      expense = await fakeExpense({ status: 'PENDING', type: 'INVOICE', CollectiveId: collective.id });
      updatedExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), type: 'RECEIPT' };
      result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, expense.User);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Expenses of type receipt are not allowed by the host');
    });

    it('does not let the payee of an expense of a public account become a private organization', async () => {
      const user = await fakeUser();
      const privateOrganization = await fakeOrganization({ isPrivate: true, admin: user.collective });
      const publicOrganization = await fakeOrganization({ admin: user.collective });
      const expense = await fakeExpense({
        status: 'PENDING',
        type: ExpenseTypes.INVOICE,
        FromCollectiveId: user.CollectiveId,
        UserId: user.id,
      });

      const editPayee = payee =>
        graphqlQueryV2(
          editExpenseMutation,
          { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payee: { legacyId: payee.id } } },
          user,
        );

      const result = await editPayee(privateOrganization);
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.eq(
        'Expenses between a private account and a public account are not allowed.',
      );
      await expense.reload();
      expect(expense.FromCollectiveId).to.eq(user.CollectiveId);

      const publicResult = await editPayee(publicOrganization);
      publicResult.errors && console.error(publicResult.errors);
      expect(publicResult.errors).to.not.exist;
      expect(publicResult.data.editExpense.payee.legacyId).to.eq(publicOrganization.id);
    });

    describe('vendor permissions', () => {
      it('host admins can edit an expense to set a vendor', async () => {
        const hostAdminUser = await fakeUser();
        const host = await fakeHost({ admin: hostAdminUser });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const vendor = await fakeVendor({ ParentCollectiveId: host.id });
        const expense = await fakeExpense({ status: 'PENDING', CollectiveId: collective.id });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payee: { legacyId: vendor.id } } },
          hostAdminUser,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.payee.legacyId).to.equal(vendor.id);
      });

      it('collective admins can edit an expense to set a vendor if the policy explicitly allows it', async () => {
        const collectiveAdminUser = await fakeUser();
        const host = await fakeHost({ data: { policies: { USE_VENDOR_POLICY: UseVendorPolicyValue.ALL_SUBMITTERS } } });
        const collective = await fakeCollective({ admin: collectiveAdminUser, HostCollectiveId: host.id });
        const vendor = await fakeVendor({ ParentCollectiveId: host.id });
        const expense = await fakeExpense({ status: 'PENDING', CollectiveId: collective.id });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payee: { legacyId: vendor.id } } },
          collectiveAdminUser,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.payee.legacyId).to.equal(vendor.id);
      });

      it('collective admins cannot edit an expense to set a vendor under USE_VENDOR_POLICY=HOST_ADMINS', async () => {
        const collectiveAdminUser = await fakeUser();
        const host = await fakeHost({ data: { policies: { USE_VENDOR_POLICY: UseVendorPolicyValue.HOST_ADMINS } } });
        const collective = await fakeCollective({ admin: collectiveAdminUser, HostCollectiveId: host.id });
        const vendor = await fakeVendor({ ParentCollectiveId: host.id });
        const expense = await fakeExpense({ status: 'PENDING', CollectiveId: collective.id });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payee: { legacyId: vendor.id } } },
          collectiveAdminUser,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('User cannot submit expenses on behalf of this vendor');
      });

      it('host policy USE_VENDOR_POLICY=ALL_SUBMITTERS lets random users set a vendor', async () => {
        const randomUser = await fakeUser();
        const host = await fakeHost({ data: { policies: { USE_VENDOR_POLICY: UseVendorPolicyValue.ALL_SUBMITTERS } } });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const vendor = await fakeVendor({ ParentCollectiveId: host.id });
        const expense = await fakeExpense({
          status: 'PENDING',
          CollectiveId: collective.id,
          UserId: randomUser.id,
          FromCollectiveId: randomUser.CollectiveId,
        });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payee: { legacyId: vendor.id } } },
          randomUser,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.payee.legacyId).to.equal(vendor.id);
      });

      it('returns the same expense as a query after the change of its payee', async () => {
        const submitter = await fakeUser();
        const host = await fakeHost({ data: { policies: { USE_VENDOR_POLICY: UseVendorPolicyValue.ALL_SUBMITTERS } } });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const vendor = await fakeVendor({ ParentCollectiveId: host.id, legalName: 'Vendor Inc.' });
        await vendor.setLocation({ structured: { address1: '1 Main Street' }, country: 'US' });
        await fakePayoutMethod({ CollectiveId: vendor.id, isSaved: true });
        const expense = await fakeExpense({
          status: 'PENDING',
          CollectiveId: collective.id,
          UserId: submitter.id,
          FromCollectiveId: submitter.CollectiveId,
        });

        const fields = `payee { legacyId legalName } payeeLocation { address } payoutMethod { data }`;
        const result = await graphqlQueryV2(
          `mutation EditPayee($expense: ExpenseUpdateInput!) { editExpense(expense: $expense) { ${fields} } }`,
          { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payee: { legacyId: vendor.id } } },
          submitter,
        );
        const queryResult = await graphqlQueryV2(
          `query ExpensePayee($id: Int!) { expense(expense: { legacyId: $id }) { ${fields} } }`,
          { id: expense.id },
          submitter,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense).to.deep.equal(queryResult.data.expense);
        expect(result.data.editExpense).to.deep.equal({
          payee: { legacyId: vendor.id, legalName: null },
          payeeLocation: null,
          payoutMethod: { data: null },
        });
      });

      it('host policy USE_VENDOR_POLICY=HOST_ADMINS blocks collective admins even on scoped vendors', async () => {
        const collectiveAdminUser = await fakeUser();
        const host = await fakeHost({ data: { policies: { USE_VENDOR_POLICY: UseVendorPolicyValue.HOST_ADMINS } } });
        const collective = await fakeCollective({ admin: collectiveAdminUser, HostCollectiveId: host.id });
        const vendor = await fakeVendor({
          ParentCollectiveId: host.id,
          data: { canBeUsedWithAccountIds: [collective.id] },
        });
        const expense = await fakeExpense({ status: 'PENDING', CollectiveId: collective.id });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payee: { legacyId: vendor.id } } },
          collectiveAdminUser,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('User cannot submit expenses on behalf of this vendor');
      });

      it('per-vendor useVendorPolicy=ALL_SUBMITTERS overrides a stricter host policy', async () => {
        const randomUser = await fakeUser();
        const host = await fakeHost({ data: { policies: { USE_VENDOR_POLICY: UseVendorPolicyValue.HOST_ADMINS } } });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const vendor = await fakeVendor({
          ParentCollectiveId: host.id,
          data: { useVendorPolicy: UseVendorPolicyValue.ALL_SUBMITTERS },
        });
        const expense = await fakeExpense({
          status: 'PENDING',
          CollectiveId: collective.id,
          UserId: randomUser.id,
          FromCollectiveId: randomUser.CollectiveId,
        });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payee: { legacyId: vendor.id } } },
          randomUser,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.payee.legacyId).to.eq(vendor.id);
      });

      it('per-vendor useVendorPolicy=HOST_ADMINS overrides a permissive host policy', async () => {
        const collectiveAdminUser = await fakeUser();
        const host = await fakeHost({ data: { policies: { USE_VENDOR_POLICY: UseVendorPolicyValue.ALL_SUBMITTERS } } });
        const collective = await fakeCollective({ admin: collectiveAdminUser, HostCollectiveId: host.id });
        const vendor = await fakeVendor({
          ParentCollectiveId: host.id,
          data: {
            useVendorPolicy: UseVendorPolicyValue.HOST_ADMINS,
            canBeUsedWithAccountIds: [collective.id],
          },
        });
        const expense = await fakeExpense({ status: 'PENDING', CollectiveId: collective.id });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payee: { legacyId: vendor.id } } },
          collectiveAdminUser,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('User cannot submit expenses on behalf of this vendor');
      });

      it('collective admin can use a vendor scoped to the parent collective on a child project', async () => {
        const collectiveAdminUser = await fakeUser();
        const host = await fakeHost({
          data: { policies: { USE_VENDOR_POLICY: UseVendorPolicyValue.HOST_AND_COLLECTIVE_ADMINS } },
        });
        const collective = await fakeCollective({ admin: collectiveAdminUser, HostCollectiveId: host.id });
        const project = await fakeProject({ HostCollectiveId: host.id, ParentCollectiveId: collective.id });
        const vendor = await fakeVendor({
          ParentCollectiveId: host.id,
          data: { canBeUsedWithAccountIds: [collective.id] },
        });
        const expense = await fakeExpense({ status: 'PENDING', CollectiveId: project.id });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payee: { legacyId: vendor.id } } },
          collectiveAdminUser,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.payee.legacyId).to.equal(vendor.id);
      });

      it('collective admin cannot use a vendor scoped to a different collective on a child project', async () => {
        const collectiveAdminUser = await fakeUser();
        const host = await fakeHost({
          data: { policies: { USE_VENDOR_POLICY: UseVendorPolicyValue.HOST_AND_COLLECTIVE_ADMINS } },
        });
        const collective = await fakeCollective({ admin: collectiveAdminUser, HostCollectiveId: host.id });
        const otherCollective = await fakeCollective({ HostCollectiveId: host.id });
        const project = await fakeProject({ HostCollectiveId: host.id, ParentCollectiveId: collective.id });
        const vendor = await fakeVendor({
          ParentCollectiveId: host.id,
          data: { canBeUsedWithAccountIds: [otherCollective.id] },
        });
        const expense = await fakeExpense({ status: 'PENDING', CollectiveId: project.id });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payee: { legacyId: vendor.id } } },
          collectiveAdminUser,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('User cannot submit expenses on behalf of this vendor');
      });

      it('random users cannot edit an expense to set a vendor', async () => {
        const randomUser = await fakeUser();
        const host = await fakeHost();
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const vendor = await fakeVendor({ ParentCollectiveId: host.id });
        // The random user is the expense submitter so they can edit it, but they cannot change the payee to a vendor
        const expense = await fakeExpense({
          status: 'PENDING',
          CollectiveId: collective.id,
          UserId: randomUser.id,
          FromCollectiveId: randomUser.CollectiveId,
        });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payee: { legacyId: vendor.id } } },
          randomUser,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('User cannot submit expenses on behalf of this vendor');
      });

      it('ALL_SUBMITTERS host: random user cannot set a vendor scoped to a different collective', async () => {
        const randomUser = await fakeUser();
        const host = await fakeHost({
          data: { policies: { USE_VENDOR_POLICY: UseVendorPolicyValue.ALL_SUBMITTERS } },
        });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const otherCollective = await fakeCollective({ HostCollectiveId: host.id });
        const vendor = await fakeVendor({
          ParentCollectiveId: host.id,
          data: { canBeUsedWithAccountIds: [otherCollective.id] },
        });
        const expense = await fakeExpense({
          status: 'PENDING',
          CollectiveId: collective.id,
          UserId: randomUser.id,
          FromCollectiveId: randomUser.CollectiveId,
        });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payee: { legacyId: vendor.id } } },
          randomUser,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('User cannot submit expenses on behalf of this vendor');
      });

      it('host admin can set a vendor scoped to a different collective', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeHost({ admin: hostAdmin });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const otherCollective = await fakeCollective({ HostCollectiveId: host.id });
        const vendor = await fakeVendor({
          ParentCollectiveId: host.id,
          data: { canBeUsedWithAccountIds: [otherCollective.id] },
        });
        const expense = await fakeExpense({ status: 'PENDING', CollectiveId: collective.id });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payee: { legacyId: vendor.id } } },
          hostAdmin,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.payee.legacyId).to.eq(vendor.id);
      });

      it('host admin can set a host-only vendor as payee on a hosted collective expense', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeHost({ admin: hostAdmin });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const vendor = await fakeVendor({
          ParentCollectiveId: host.id,
          data: { canBeUsedWithAccountIds: [host.id] },
        });
        const expense = await fakeExpense({ status: 'PENDING', CollectiveId: collective.id });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payee: { legacyId: vendor.id } } },
          hostAdmin,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.payee.legacyId).to.eq(vendor.id);
      });
    });

    describe('vendor payout method handling', () => {
      it('should not rebind a vendor expense to an archived payout method when editing', async () => {
        const hostAdminUser = await fakeUser();
        const host = await fakeHost({ admin: hostAdminUser });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const vendor = await fakeVendor({ ParentCollectiveId: host.id, isActive: false });

        const archivedPayoutMethod = await fakePayoutMethod({
          CollectiveId: vendor.id,
          type: PayoutMethodTypes.OTHER,
          isSaved: false,
        });

        const activePayoutMethod = await fakePayoutMethod({
          CollectiveId: vendor.id,
          type: PayoutMethodTypes.OTHER,
          isSaved: true,
        });

        const expense = await fakeExpense({
          status: 'APPROVED',
          CollectiveId: collective.id,
          FromCollectiveId: vendor.id,
          PayoutMethodId: activePayoutMethod.id,
        });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          {
            expense: {
              id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
              payoutMethod: { type: 'OTHER', data: { content: 'updated payout details' } },
            },
          },
          hostAdminUser,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        await expense.reload();
        const assignedPayoutMethod = (await models.PayoutMethod.findByPk(expense.PayoutMethodId))!;

        // The expense must NOT be rebound to the archived payout method.
        expect(expense.PayoutMethodId).to.not.equal(
          archivedPayoutMethod.id,
          'editExpense must not rebind a vendor expense to an archived payout method',
        );

        // The assigned payout method must be saved (active), never archived.
        expect(assignedPayoutMethod).to.exist;
        expect(assignedPayoutMethod.isSaved).to.equal(
          true,
          'The payout method assigned to a vendor expense after editing must have isSaved=true',
        );
      });

      it('uses the payout method of the vendor that becomes the payee', async () => {
        const submitter = await fakeUser();
        const host = await fakeHost({ data: { policies: { USE_VENDOR_POLICY: UseVendorPolicyValue.ALL_SUBMITTERS } } });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const vendor = await fakeVendor({ ParentCollectiveId: host.id, isActive: false });
        const vendorWithoutPayoutMethod = await fakeVendor({ ParentCollectiveId: host.id, isActive: false });
        const vendorPayoutMethod = await fakePayoutMethod({ CollectiveId: vendor.id, isSaved: true });
        const submitterPayoutMethod = await fakePayoutMethod({ CollectiveId: submitter.CollectiveId, isSaved: true });
        const changePayee = async (status, payee, values = {}) => {
          const expense = await fakeExpense({
            status,
            CollectiveId: collective.id,
            UserId: submitter.id,
            PayoutMethodId: submitterPayoutMethod.id,
          });
          const newExpenseData = {
            id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
            payee: { legacyId: payee.id },
            ...values,
          };
          const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, submitter);
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          await expense.reload();
          expect(expense.FromCollectiveId).to.equal(payee.id);
          expect(expense.status).to.equal('PENDING');
          return expense.PayoutMethodId;
        };

        for (const status of ['PENDING', 'APPROVED', 'INCOMPLETE']) {
          expect(await changePayee(status, vendor), status).to.equal(vendorPayoutMethod.id);
        }

        // Also when the current payout method is sent again, and when the vendor has none yet
        const payoutMethod = { id: idEncode(submitterPayoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD) };
        expect(await changePayee('APPROVED', vendor, { payoutMethod })).to.equal(vendorPayoutMethod.id);
        expect(await changePayee('APPROVED', vendorWithoutPayoutMethod)).to.be.null;
      });
    });

    it('resets the fees payer when the new payout method does not support it', async () => {
      const submitter = await fakeUser();
      const host = await fakeHost({ data: { policies: { USE_VENDOR_POLICY: UseVendorPolicyValue.ALL_SUBMITTERS } } });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const vendor = await fakeVendor({ ParentCollectiveId: host.id, isActive: false });
      const fakeSavedPayoutMethod = (CollectiveId, type) => fakePayoutMethod({ CollectiveId, type, isSaved: true });
      const [bankAccount, otherBankAccount, paypal] = await Promise.all([
        fakeSavedPayoutMethod(submitter.CollectiveId, PayoutMethodTypes.BANK_ACCOUNT),
        fakeSavedPayoutMethod(submitter.CollectiveId, PayoutMethodTypes.BANK_ACCOUNT),
        fakeSavedPayoutMethod(submitter.CollectiveId, PayoutMethodTypes.PAYPAL),
        fakeSavedPayoutMethod(vendor.id, PayoutMethodTypes.PAYPAL),
      ]);
      const getFeesPayerAfterEdit = async values => {
        const expense = await fakeExpense({
          status: 'APPROVED',
          feesPayer: 'PAYEE',
          CollectiveId: collective.id,
          UserId: submitter.id,
          PayoutMethodId: bankAccount.id,
        });
        const newExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), ...values };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: newExpenseData }, submitter);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await expense.reload();
        return expense.feesPayer;
      };

      const getPayoutMethodInput = ({ id }) => ({ payoutMethod: { id: idEncode(id, IDENTIFIER_TYPES.PAYOUT_METHOD) } });
      expect(await getFeesPayerAfterEdit(getPayoutMethodInput(paypal))).to.equal('COLLECTIVE');
      expect(await getFeesPayerAfterEdit({ payee: { legacyId: vendor.id } })).to.equal('COLLECTIVE');

      // It does not change otherwise
      expect(await getFeesPayerAfterEdit(getPayoutMethodInput(otherBankAccount))).to.equal('PAYEE');
      expect(await getFeesPayerAfterEdit({ description: 'New description' })).to.equal('PAYEE');
    });

    describe('editOnlyTagsAndAccountingCategory', () => {
      it('can update the tags as admin (even if the expense is PAID)', async () => {
        const adminUser = await fakeUser();
        const collective = await fakeCollective({ admin: adminUser.collective });
        const expense = await fakeExpense({ tags: [randStr()], status: 'PAID', CollectiveId: collective.id });
        const updatedExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), tags: ['fake', 'tags'] };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, adminUser);
        result.errors && console.error(result.errors);
        expect(result.data.editExpense.tags).to.deep.equal(updatedExpenseData.tags);
      });

      it('works when initial data/tags are null', async () => {
        const adminUser = await fakeUser();
        const host = await fakeActiveHost();
        const collective = await fakeCollective({ admin: adminUser.collective, HostCollectiveId: host.id });
        const expense = await fakeExpense({ data: null, tags: null, CollectiveId: collective.id });
        const updatedExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          tags: [],
          accountingCategory: null,
        };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, adminUser);
        result.errors && console.error(result.errors);
        expect(result.data.editExpense.tags).to.deep.equal([]);
        expect(result.data.editExpense.accountingCategory).to.be.null;
      });

      it('works when setting valid accounting category over null values', async () => {
        const adminUser = await fakeUser();
        const host = await fakeActiveHost();
        const collective = await fakeCollective({ admin: adminUser.collective, HostCollectiveId: host.id });
        await fakePlatformSubscription({
          CollectiveId: host.id,
          plan: { features: { [FEATURE.CHART_OF_ACCOUNTS]: true } },
        });
        const expense = await fakeExpense({ data: { valuesByRole: null }, CollectiveId: collective.id });
        const accountingCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'EXPENSE' });
        const updatedExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          accountingCategory: { id: idEncode(accountingCategory.id, 'accounting-category') },
        };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, adminUser);
        result.errors && console.error(result.errors);
        expect(result.data.editExpense.accountingCategory.id).to.deep.equal(updatedExpenseData.accountingCategory.id);
      });

      it('cannot change the accounting category of a paid expense', async () => {
        const expense = await fakeExpense({ type: 'INVOICE', status: 'PAID' });
        const accountingCategory = await fakeAccountingCategory({
          kind: 'EXPENSE',
          CollectiveId: expense.collective!.HostCollectiveId,
        });
        const updatedExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          accountingCategory: { id: idEncode(accountingCategory.id, 'accounting-category') },
        };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, expense.User);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq(
          "You don't have permission to edit the accounting category for this expense",
        );
      });

      it('does not trigger any message if not changing the accounting category', async () => {
        const collective = await fakeCollective();
        const accountingCategory = await fakeAccountingCategory({
          kind: 'EXPENSE',
          CollectiveId: collective.HostCollectiveId,
        });
        const expense = await fakeExpense({
          type: 'INVOICE',
          status: 'APPROVED',
          AccountingCategoryId: accountingCategory.id,
          CollectiveId: collective.id,
        });
        const updatedExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          tags: ['new', 'tags'],
          accountingCategory: { id: idEncode(accountingCategory.id, 'accounting-category') },
        };

        const result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, expense.User);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.tags).to.deep.equal(updatedExpenseData.tags);
        expect(result.data.editExpense.accountingCategory.id).to.equal(updatedExpenseData.accountingCategory.id);
      });
    });

    it('updates the location', async () => {
      const expense = await fakeExpense({ payeeLocation: { address: 'Base address', country: 'FR' } });
      const newLocation = { address: 'New address', country: 'BE' };
      const updatedExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payeeLocation: newLocation };
      const result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, expense.User);
      result.errors && console.error(result.errors);
      expect(result.data.editExpense.payeeLocation).to.deep.equal(updatedExpenseData.payeeLocation);
    });

    it('only updates the address of the payee account when edited by one of its admins', async () => {
      const hostAdmin = await fakeUser();
      const payeeAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const payee = await fakeOrganization({ admin: payeeAdmin });
      await payee.setLocation({ address: 'Account address', country: 'FR' });
      const expense = await fakeExpense({ status: 'PENDING', CollectiveId: collective.id, FromCollectiveId: payee.id });
      const editLocation = async (user, payeeLocation) => {
        const expenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payeeLocation };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: expenseData }, user);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.payeeLocation).to.deep.equal(payeeLocation);
        await payee.reload();
        return payee.getLocation();
      };

      let accountLocation = await editLocation(hostAdmin, { address: 'Address from the host', country: 'BE' });
      expect(accountLocation).to.include({ address: 'Account address', country: 'FR' });
      expect(payee.countryISO).to.equal('FR');

      accountLocation = await editLocation(payeeAdmin, { address: 'Address from the payee', country: 'US' });
      expect(accountLocation).to.include({ address: 'Address from the payee', country: 'US' });
      expect(payee.countryISO).to.equal('US');
    });

    describe('when the payee changes', () => {
      const changePayee = async ({ newPayeeLocation = null, payeeLocation = undefined, expenseValues = {} } = {}) => {
        const user = await fakeUser();
        const newPayee = await fakeCollective({ type: CollectiveType.ORGANIZATION, admin: user.collective });
        if (newPayeeLocation) {
          await newPayee.setLocation(newPayeeLocation);
        }
        const expense = await fakeExpense({
          UserId: user.id,
          FromCollectiveId: user.CollectiveId,
          payeeLocation: { address: 'Previous payee address', country: 'FR' },
          ...expenseValues,
        });
        const expenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          payee: { legacyId: newPayee.id },
          payeeLocation,
        };
        const result = await graphqlQueryV2(editExpenseMutation, { expense: expenseData }, user);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await expense.reload();
        return expense;
      };

      it("replaces the address with the new payee's", async () => {
        const newPayeeLocation = { address: 'New payee address', country: 'BE' };
        const expense = await changePayee({ newPayeeLocation });
        expect(expense.payeeLocation).to.deep.include(newPayeeLocation);
      });

      it('removes the address if the new payee has none', async () => {
        const expense = await changePayee();
        expect(expense.payeeLocation).to.be.null;
      });

      it('keeps a country provided without an address', async () => {
        const payeeLocation = { country: 'US' };
        const newPayeeLocation = { address: 'New payee address', country: 'BE' };
        const expense = await changePayee({ newPayeeLocation, payeeLocation });
        expect(expense.payeeLocation).to.deep.equal(payeeLocation);
      });

      it('uses the address provided with the change on a paid card charge', async () => {
        const payeeLocation = { address: 'Provided address', country: 'US' };
        const expenseValues = { type: ExpenseTypes.CHARGE, status: expenseStatus.PAID };
        const expense = await changePayee({ payeeLocation, expenseValues });
        expect(expense.payeeLocation).to.deep.equal(payeeLocation);
      });

      it('uses the address provided with the change', async () => {
        const payeeLocation = { address: 'Provided address', country: 'US' };
        const newPayeeLocation = { address: 'New payee address', country: 'BE' };
        const expense = await changePayee({ newPayeeLocation, payeeLocation });
        expect(expense.payeeLocation).to.deep.equal(payeeLocation);
      });
    });

    it('updates the reference', async () => {
      const expense = await fakeExpense({ reference: 'Base reference' });
      const updatedExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), reference: 'Edited reference' };
      const result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, expense.User);
      result.errors && console.error(result.errors);
      expect(result.data.editExpense.reference).to.deep.equal('Edited reference');
    });

    describe('DRAFT', () => {
      let sandbox: SinonSandbox, emailSendMessageSpy: SinonSpy;

      beforeEach(() => {
        sandbox = createSandbox();
        emailSendMessageSpy = sandbox.spy(emailLib, 'sendMessage');
      });

      afterEach(() => {
        emailSendMessageSpy.restore();
        sandbox.restore();
      });

      it('fails to submit a DRAFT when the collective is archived', async () => {
        const submitter = await fakeUser();
        const collective = await fakeCollective({ isActive: false });
        const expense = await fakeExpense({
          status: expenseStatus.DRAFT,
          type: ExpenseTypes.INVOICE,
          currency: 'USD',
          CollectiveId: collective.id,
          FromCollectiveId: submitter.collective!.id,
          data: {
            draftKey: 'fake-key',
            payee: submitter.collective!.minimal,
          },
        });

        const updatedExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          description: 'Submitting a draft to an archived account',
          payee: { legacyId: submitter.collective!.id },
        };

        const result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, submitter);

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('Expenses can only be submitted to active entities.');
      });

      it('allows a logged in user to submit a DRAFT intended for them', async () => {
        const submitter = await fakeUser();
        const anotherUser = await fakeUser();
        const collective = await fakeCollective({ currency: 'EUR', settings: vatSettings({ type: 'OWN' }) });
        const expenseAttachedFile = await fakeUploadedFile({
          kind: 'EXPENSE_ATTACHED_FILE',
          CreatedByUserId: submitter.id,
        });

        const expense = await fakeExpense({
          status: expenseStatus.DRAFT,
          type: ExpenseTypes.INVOICE,
          currency: 'USD',
          CollectiveId: collective.id,
          FromCollectiveId: submitter.collective!.id,
          data: {
            draftKey: 'fake-key',
            customData: { customField: 'customValue' },
            taxes: [{ type: 'VAT', rate: 0.055 }],
            payee: anotherUser.collective!.minimal,
            attachedFiles: [{ url: expenseAttachedFile.getDataValue('url') }],
          },
        });

        const updatedExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          description: 'This is a test.',
          reference: 'DRAFT-123',
          payee: {
            legacyId: anotherUser.collective!.id,
          },
          attachedFiles: [
            {
              url: UploadedFile.getProtectedURLFromOpenCollectiveS3Bucket(expenseAttachedFile, {
                expenseId: expense.id,
                draftKey: undefined as unknown as string,
              }),
            },
          ],
        };

        const result = await graphqlQueryV2(
          editExpenseMutation,
          {
            expense: updatedExpenseData,
          },
          anotherUser,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.description).to.equal(updatedExpenseData.description);
        expect(result.data.editExpense.payee.legacyId).to.equal(anotherUser.collective!.id);
        expect(result.data.editExpense.customData).to.deep.equal(expense.data.customData);
        expect(result.data.editExpense.reference).to.deep.equal('DRAFT-123');
        expect(result.data.editExpense.taxes).to.deep.equal([{ id: 'VAT', type: 'VAT', rate: 0.055 }]);
        expect(result.data.editExpense.attachedFiles).to.exist;
        expect(result.data.editExpense.attachedFiles).to.have.length(1);
        expect(result.data.editExpense.attachedFiles[0].url).to.eql(expenseAttachedFile.url);
      });

      describe('keeps the files provided by the inviter', () => {
        const createDraftWithFiles = async ({ inviter = undefined, invoiceFile = undefined } = {}) => {
          inviter = inviter || (await fakeUser());
          const invitee = await fakeUser();
          const collective = await fakeCollective({ currency: 'USD' });
          invoiceFile =
            invoiceFile || (await fakeUploadedFile({ kind: 'EXPENSE_INVOICE', CreatedByUserId: inviter.id }));
          const attachedFile = await fakeUploadedFile({ kind: 'EXPENSE_ATTACHED_FILE', CreatedByUserId: inviter.id });
          const expense = await fakeExpense({
            status: expenseStatus.DRAFT,
            type: ExpenseTypes.INVOICE,
            currency: 'USD',
            CollectiveId: collective.id,
            FromCollectiveId: inviter.collective.id,
            UserId: inviter.id,
            reference: 'INV 042',
            InvoiceFileId: null,
            data: {
              draftKey: randStr('draft-key-'),
              payee: invitee.collective.minimal,
              invoiceFile: { url: invoiceFile.getDataValue('url') },
              attachedFiles: [{ url: attachedFile.getDataValue('url') }],
              reference: 'INV 042',
            },
          });

          return { inviter, invitee, expense, invoiceFile, attachedFile };
        };

        const submitWithoutFiles = (expense, invitee) =>
          graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                payee: { legacyId: invitee.collective.id },
                payoutMethod: { type: 'OTHER', data: { content: 'Send cash', currency: 'USD' } },
              },
            },
            invitee,
          );

        it('when the submission does not include them (e.g. the inline payout method dialog)', async () => {
          const { invitee, expense, invoiceFile, attachedFile } = await createDraftWithFiles();
          // What `EditExpenseDialog` sends for a draft: no `invoiceFile`, `attachedFiles` or `reference`
          const result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                payee: { legacyId: invitee.collective.id },
                payoutMethod: { type: 'OTHER', data: { content: 'Send cash', currency: 'USD' } },
              },
            },
            invitee,
          );

          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          await expense.reload({ include: [{ association: 'attachedFiles' }] });
          expect(expense.status).to.not.equal(expenseStatus.DRAFT);
          expect(expense.InvoiceFileId).to.equal(invoiceFile.id);
          expect(expense.reference).to.equal('INV 042');
          expect(expense.attachedFiles!.map(f => f.url)).to.deep.equal([attachedFile.getDataValue('url')]);
        });

        it('but never links an invoice file that another expense already uses', async () => {
          // An inviter can attach the same uploaded file to two invites: both drafts point to it
          const first = await createDraftWithFiles();
          const second = await createDraftWithFiles({ inviter: first.inviter, invoiceFile: first.invoiceFile });

          const firstResult = await submitWithoutFiles(first.expense, first.invitee);
          expect(firstResult.errors).to.not.exist;
          expect((await first.expense.reload()).InvoiceFileId).to.equal(first.invoiceFile.id);

          const secondResult = await submitWithoutFiles(second.expense, second.invitee);
          expect(secondResult.errors).to.exist;
          expect(secondResult.errors[0].message).to.match(/already used by another expense/);
          await second.expense.reload();
          expect(second.expense.status).to.equal(expenseStatus.DRAFT);
          expect(second.expense.InvoiceFileId).to.be.null;
        });

        it('links a shared invoice file to at most one expense when submissions are concurrent', async () => {
          const first = await createDraftWithFiles();
          const second = await createDraftWithFiles({ inviter: first.inviter, invoiceFile: first.invoiceFile });

          const results = await Promise.all([
            submitWithoutFiles(first.expense, first.invitee),
            submitWithoutFiles(second.expense, second.invitee),
          ]);

          const failures = results.filter(r => r.errors);
          expect(failures).to.have.length(1);
          expect(failures[0].errors[0].message).to.match(/already used by another expense/);
          const linked = await models.Expense.count({ where: { InvoiceFileId: first.invoiceFile.id } });
          expect(linked).to.equal(1);
        });

        it('unless the payee explicitly removes them', async () => {
          const { invitee, expense } = await createDraftWithFiles();
          const result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                payee: { legacyId: invitee.collective.id },
                payoutMethod: { type: 'OTHER', data: { content: 'Send cash', currency: 'USD' } },
                invoiceFile: null,
                attachedFiles: [],
              },
            },
            invitee,
          );

          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          await expense.reload({ include: [{ association: 'attachedFiles' }] });
          expect(expense.InvoiceFileId).to.be.null;
          expect(expense.attachedFiles).to.have.length(0);
        });
      });

      it('allows an admin of the payee host to submit a DRAFT with the draft key (cross-host)', async () => {
        const hostAdmin = await fakeUser();
        const payeeHost = await fakeHost({ admin: hostAdmin });
        const payeeCollective = await fakeCollective({ HostCollectiveId: payeeHost.id });
        const payerCollective = await fakeCollective();
        const expense = await fakeExpense({
          status: expenseStatus.DRAFT,
          type: ExpenseTypes.INVOICE,
          CollectiveId: payerCollective.id,
          data: {
            draftKey: 'fake-key',
            payee: { id: payeeCollective.id, slug: payeeCollective.slug, name: payeeCollective.name },
          },
        });

        const updatedExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          description: 'Completed by an admin of the payee host',
          payee: { legacyId: payeeCollective.id },
          payoutMethod: { type: 'OTHER', data: { content: 'Bank transfer to the host', currency: 'USD' } },
        };

        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: updatedExpenseData, draftKey: 'fake-key' },
          hostAdmin,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.payee.legacyId).to.equal(payeeCollective.id);
        expect(result.data.editExpense.description).to.equal(updatedExpenseData.description);
        await expense.reload();
        expect(expense.status).to.equal(expenseStatus.PENDING);
      });

      it('rejects a DRAFT submission of a public account on behalf of a private organization', async () => {
        const user = await fakeUser();
        const privateOrganization = await fakeOrganization({ isPrivate: true, admin: user.collective });
        const payerCollective = await fakeCollective();
        const expense = await fakeExpense({
          status: expenseStatus.DRAFT,
          type: ExpenseTypes.INVOICE,
          CollectiveId: payerCollective.id,
          data: { draftKey: 'fake-key', payee: { name: 'Invited payee', email: randEmail() } },
        });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          {
            expense: {
              id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
              payee: { legacyId: privateOrganization.id },
              payoutMethod: { type: 'OTHER', data: { content: 'Bank transfer', currency: 'USD' } },
            },
            draftKey: 'fake-key',
          },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq(
          'Expenses between a private account and a public account are not allowed.',
        );
        await expense.reload();
        expect(expense.status).to.equal(expenseStatus.DRAFT);
      });

      it('rejects a DRAFT submission on behalf of a payee the user does not administer, even with the draft key', async () => {
        const randomUser = await fakeUser();
        const payeeHost = await fakeHost();
        const payeeCollective = await fakeCollective({ HostCollectiveId: payeeHost.id });
        const payerCollective = await fakeCollective();
        const expense = await fakeExpense({
          status: expenseStatus.DRAFT,
          type: ExpenseTypes.INVOICE,
          CollectiveId: payerCollective.id,
          data: {
            draftKey: 'fake-key',
            payee: { id: payeeCollective.id, slug: payeeCollective.slug, name: payeeCollective.name },
          },
        });

        const updatedExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          description: 'Completed by a random user',
          payee: { legacyId: payeeCollective.id },
        };

        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: updatedExpenseData, draftKey: 'fake-key' },
          randomUser,
        );
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/admin of the payee/);
      });

      it('asks to sign in as an admin of the payee when submitting a DRAFT for an existing account while logged out', async () => {
        const payeeOrganization = await fakeOrganization({ name: 'Existing Payee Org' });
        const payerCollective = await fakeCollective();
        const expense = await fakeExpense({
          status: expenseStatus.DRAFT,
          type: ExpenseTypes.INVOICE,
          CollectiveId: payerCollective.id,
          data: {
            draftKey: 'fake-key',
            payee: { id: payeeOrganization.id, slug: payeeOrganization.slug, name: payeeOrganization.name },
          },
        });

        const updatedExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          description: 'Completed while logged out',
          payee: { slug: payeeOrganization.slug },
        };

        const result = await graphqlQueryV2(editExpenseMutation, {
          expense: updatedExpenseData,
          draftKey: 'fake-key',
        });
        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq(
          'Please sign in as an admin of Existing Payee Org to submit this expense',
        );
        expect(result.errors[0].extensions.code).to.eq('Unauthorized');
        await expense.reload();
        expect(expense.status).to.equal(expenseStatus.DRAFT);
      });

      it('asks to sign in as the payee when submitting a DRAFT for an existing individual while logged out', async () => {
        const payeeUser = await fakeUser({}, { name: 'Jane Payee' });
        const payerCollective = await fakeCollective();
        const expense = await fakeExpense({
          status: expenseStatus.DRAFT,
          type: ExpenseTypes.INVOICE,
          CollectiveId: payerCollective.id,
          data: { draftKey: 'fake-key', payee: payeeUser.collective.minimal },
        });

        const result = await graphqlQueryV2(editExpenseMutation, {
          expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payee: { slug: payeeUser.collective.slug } },
          draftKey: 'fake-key',
        });
        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq('Please sign in as Jane Payee to submit this expense');
      });

      it('allows a new user/organization to submit the DRAFT if the draft key is provided', async () => {
        const submitter = await fakeUser();
        const expenseAttachedFile = await fakeUploadedFile({
          kind: 'EXPENSE_ITEM',
          CreatedByUserId: submitter.id,
        });

        const expense = await fakeExpense({
          type: ExpenseTypes.RECEIPT,
          FromCollectiveId: submitter.collective!.id,
          data: {
            draftKey: 'fake-key',
            items: [
              {
                url: expenseAttachedFile.getDataValue('url'),
                amount: 10000,
                incurredAt: '2023-09-26T00:00:00.000Z',
              },
            ],
          },
          status: expenseStatus.DRAFT,
        });
        const anotherUser = await fakeUser();

        const updatedExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          description: 'This is a test.',
          reference: 'DRAFT-123',
          payee: {
            name: 'New Folk',
            email: randEmail(),
            organization: {
              name: 'Folk Ventures',
              slug: randStr('folk-'),
            },
          },
          items: [
            {
              url: UploadedFile.getProtectedURLFromOpenCollectiveS3Bucket(expenseAttachedFile, {
                expenseId: expense.id,
                draftKey: 'fake-key',
              }),
              amount: 10000,
              incurredAt: '2023-09-26T00:00:00.000Z',
            },
          ],
        };

        const { errors } = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData });
        expect(errors).to.exist;
        expect(errors![0]).to.have.nested.property('extensions.code', 'Unauthorized');

        const result = await graphqlQueryV2(
          editExpenseMutation,
          {
            expense: updatedExpenseData,
            draftKey: 'fake-key',
          },
          anotherUser,
          null,
          { 'user-agent': 'test-user-agent' },
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        expect(result.data.editExpense.reference).to.deep.equal('DRAFT-123');
        expect(result.data.editExpense.description).to.equal(updatedExpenseData.description);
        expect(result.data.editExpense.payee.slug).to.equal(updatedExpenseData.payee.organization.slug);
        expect(result.data.editExpense.status).to.equal(expenseStatus.UNVERIFIED);

        const newUser = await models.User.findOne({ where: { email: updatedExpenseData.payee.email.toLowerCase() } });
        expect(newUser!.data.creationRequest).to.deep.equal({ ip: '127.0.0.1', userAgent: 'test-user-agent' });

        const user = await models.User.findOne({ where: { email: updatedExpenseData.payee.email } });
        expect(user).to.exist;
      });

      it('uses the payout method given with a new account for this expense only, without saving it', async () => {
        const submitForNewAccount = async (payee, payoutMethodValues) => {
          const expense = await fakeExpense({
            type: ExpenseTypes.INVOICE,
            data: { draftKey: 'fake-key', payee: { email: randEmail() } },
            status: expenseStatus.DRAFT,
          });
          const result = await graphqlQueryV2(editExpenseMutation, {
            expense: {
              id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
              payee: { name: 'New Folk', email: randEmail(), ...payee },
              payoutMethod: { type: 'OTHER', data: { content: 'Pay me', currency: 'USD' }, ...payoutMethodValues },
            },
            draftKey: 'fake-key',
          });
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          await expense.reload();
          const payoutMethod = (await PayoutMethod.findByPk(expense.PayoutMethodId))!;
          expect(payoutMethod.CollectiveId).to.equal(expense.FromCollectiveId);
          expect(payoutMethod.data).to.deep.include({ content: 'Pay me' });
          return payoutMethod;
        };

        expect((await submitForNewAccount({}, { isSaved: true })).isSaved).to.be.false;
        expect((await submitForNewAccount({}, {})).isSaved).to.be.false;
        const organization = { name: 'Folk Ventures', slug: randStr('folk-') };
        expect((await submitForNewAccount({ organization }, { isSaved: true })).isSaved).to.be.false;
      });

      it('accepts only one of several concurrent submissions of the same draft', async () => {
        const expense = await fakeExpense({
          type: ExpenseTypes.INVOICE,
          data: { draftKey: 'fake-key', payee: { email: randEmail() } },
          status: expenseStatus.DRAFT,
        });
        const emails = [randEmail(), randEmail(), randEmail()];
        const results = await Promise.all(
          emails.map(email =>
            graphqlQueryV2(editExpenseMutation, {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                payee: { name: 'New Folk', email },
                payoutMethod: { type: 'OTHER', data: { content: 'Pay me', currency: 'USD' } },
              },
              draftKey: 'fake-key',
            }),
          ),
        );

        const succeeded = results.filter(result => !result.errors);
        expect(succeeded).to.have.length(1);
        for (const result of results.filter(result => result.errors)) {
          expect(result.errors[0].message).to.eq('Expense can not be edited.');
        }

        // Only the payee of the accepted submission has an account, and the expense is theirs
        const users = await models.User.findAll({ where: { email: emails.map(email => email.toLowerCase()) } });
        expect(users).to.have.length(1);
        await expense.reload();
        expect(expense.UserId).to.eq(users[0].id);
        expect(expense.FromCollectiveId).to.eq(users[0].CollectiveId);
      });

      it('does not create an account for the email of a deleted user', async () => {
        const deletedUser = await fakeUser();
        await deletedUser.destroy();
        const expense = await fakeExpense({
          type: ExpenseTypes.INVOICE,
          data: { draftKey: 'fake-key', payee: { email: randEmail() } },
          status: expenseStatus.DRAFT,
        });

        const result = await graphqlQueryV2(editExpenseMutation, {
          expense: {
            id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
            payee: { name: 'New Folk', email: deletedUser.email },
          },
          draftKey: 'fake-key',
        });

        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq('An account with this email already exists.');
        expect(result.errors[0].extensions.code).to.eq('EMAIL_ALREADY_EXISTS');
        await expense.reload();
        expect(expense.status).to.eq(expenseStatus.DRAFT);
      });

      describe('with a new organization whose slug is taken', () => {
        const submitDraftWithOrganizationSlug = async (slug: string) => {
          const expense = await fakeExpense({
            type: ExpenseTypes.INVOICE,
            data: { draftKey: 'fake-key', payee: { email: randEmail() } },
            status: expenseStatus.DRAFT,
          });
          const email = randEmail();
          const result = await graphqlQueryV2(editExpenseMutation, {
            expense: {
              id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
              payee: { name: 'New Folk', email, organization: { name: 'Patchwork', slug } },
            },
            draftKey: 'fake-key',
          });
          return { result, email };
        };

        it('returns a readable error and does not create the user', async () => {
          const existingAccount = await fakeCollective({ slug: randStr('patchwork-') });
          const { result, email } = await submitDraftWithOrganizationSlug(existingAccount.slug);
          expect(result.errors).to.exist;
          expect(result.errors[0].message).to.eq(
            `The URL "${existingAccount.slug}" is already used by another account. Please choose another one.`,
          );
          expect(result.errors[0].extensions.code).to.eq('SLUG_USED');
          expect(await models.User.findOne({ where: { email: email.toLowerCase() } })).to.not.exist;
        });

        it('normalizes the slug before checking it', async () => {
          const existingAccount = await fakeCollective({ slug: randStr('patchwork-') });
          const { result } = await submitDraftWithOrganizationSlug(` ${existingAccount.slug.toUpperCase()} `);
          expect(result.errors).to.exist;
          expect(result.errors[0].extensions.code).to.eq('SLUG_USED');
        });

        it('rejects the slug of a deleted account', async () => {
          const deletedAccount = await fakeCollective({ slug: randStr('patchwork-') });
          await deletedAccount.update({ deletedAt: new Date() }); // Not `destroy`, which would rename the slug
          const { result } = await submitDraftWithOrganizationSlug(deletedAccount.slug);
          expect(result.errors).to.exist;
          expect(result.errors[0].extensions.code).to.eq('SLUG_USED');
        });
      });

      it('sends the sign-in link once submitted, and still submits the expense if it cannot be sent', async () => {
        const expense = await fakeExpense({
          type: ExpenseTypes.INVOICE,
          data: { draftKey: 'fake-key', payee: { email: randEmail() } },
          status: expenseStatus.DRAFT,
        });
        const email = randEmail();
        const originalSend = emailLib.send;
        // What other connections see when the email is sent, to check that it's sent once the transaction committed
        let stateWhenSendingEmail: { expenseStatus?: string; userExists?: boolean } = {};
        const sendStub = sandbox.stub(emailLib, 'send').callsFake(async (template, ...args) => {
          if (template !== activities.USER_NEW_TOKEN) {
            return originalSend.call(emailLib, template, ...args);
          }
          const [committedExpense, committedUser] = await Promise.all([
            models.Expense.findByPk(expense.id),
            models.User.findOne({ where: { email: email.toLowerCase() } }),
          ]);
          stateWhenSendingEmail = { expenseStatus: committedExpense?.status, userExists: Boolean(committedUser) };
          throw new Error('Email provider is down');
        });

        const result = await graphqlQueryV2(editExpenseMutation, {
          expense: {
            id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
            payee: { name: 'New Folk', email },
            payoutMethod: { type: 'OTHER', data: { content: 'Pay me', currency: 'USD' } },
          },
          draftKey: 'fake-key',
        });

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.status).to.eq(expenseStatus.UNVERIFIED);
        const user = await models.User.findOne({ where: { email: email.toLowerCase() } });
        expect(user).to.exist;
        const signInEmails = sendStub.getCalls().filter(call => call.args[0] === activities.USER_NEW_TOKEN);
        expect(signInEmails).to.have.length(1);
        expect(signInEmails[0].args[1]).to.eq(user!.email);
        expect(stateWhenSendingEmail).to.deep.eq({ expenseStatus: expenseStatus.UNVERIFIED, userExists: true });
      });

      it('rejects the submission if the draft changed after it was authorized', async () => {
        const expense = await fakeExpense({
          type: ExpenseTypes.INVOICE,
          data: { draftKey: 'fake-key', payee: { email: randEmail() } },
          status: expenseStatus.DRAFT,
        });

        // The author changes the draft (e.g. a new draft key) between the permission checks and the lock
        const originalFindByPk = models.Expense.findByPk.bind(models.Expense);
        sandbox.stub(models.Expense, 'findByPk').callsFake(async (id, options) => {
          if (id === expense.id && options?.lock) {
            await models.Expense.update(
              { data: { ...expense.data, draftKey: 'new-key' } },
              { where: { id: expense.id } },
            );
          }
          return originalFindByPk(id, options);
        });

        const email = randEmail();
        const result = await graphqlQueryV2(editExpenseMutation, {
          expense: {
            id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
            payee: { name: 'New Folk', email },
            payoutMethod: { type: 'OTHER', data: { content: 'Pay me', currency: 'USD' } },
          },
          draftKey: 'fake-key',
        });

        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq(
          'This draft was modified while you were submitting it. Please reload the page and try again.',
        );
        await expense.reload();
        expect(expense.status).to.eq(expenseStatus.DRAFT);
        expect(await models.User.count({ where: { email: email.toLowerCase() } })).to.eq(0);
      });

      it('moves the draft to PENDING when submitted for an existing account without changing the amounts', async () => {
        const payeeAdmin = await fakeUser();
        const payeeOrganization = await fakeOrganization({ admin: payeeAdmin });
        const expense = await fakeExpense({
          status: expenseStatus.DRAFT,
          type: ExpenseTypes.INVOICE,
          PayoutMethodId: null,
          data: {
            draftKey: 'fake-key',
            payee: { id: payeeOrganization.id, slug: payeeOrganization.slug, name: payeeOrganization.name },
          },
        });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          {
            expense: {
              id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
              description: 'Submitted as is',
              payee: { legacyId: payeeOrganization.id },
            },
            draftKey: 'fake-key',
          },
          payeeAdmin,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await expense.reload();
        expect(expense.status).to.eq(expenseStatus.PENDING);
      });

      it('does not leave the new account behind if the expense cannot be submitted', async () => {
        const expense = await fakeExpense({
          type: ExpenseTypes.INVOICE,
          data: { draftKey: 'fake-key', payee: { email: randEmail() } },
          status: expenseStatus.DRAFT,
        });
        const email = randEmail();
        const organizationSlug = randStr('patchwork-');
        const otherPayoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const submitDraft = (payoutMethod?: Record<string, unknown>) =>
          graphqlQueryV2(editExpenseMutation, {
            expense: {
              id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
              payee: { name: 'New Folk', email, organization: { name: 'Patchwork', slug: organizationSlug } },
              payoutMethod,
            },
            draftKey: 'fake-key',
          });

        // Fails in `editExpense`, once the user and the organization have been created
        const failedResult = await submitDraft({ id: idEncode(otherPayoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD) });
        expect(failedResult.errors).to.exist;
        expect(failedResult.errors[0].message).to.eq("You don't have the permission to use this payout method.");
        expect(await models.User.findOne({ where: { email: email.toLowerCase() } })).to.not.exist;
        expect(await models.Collective.findOne({ where: { slug: organizationSlug }, paranoid: false })).to.not.exist;
        await expense.reload();
        expect(expense.status).to.eq(expenseStatus.DRAFT);

        // The payee can then fix the expense and submit it again
        const result = await submitDraft({ type: 'OTHER', data: { content: 'Pay me', currency: 'USD' } });
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.status).to.eq(expenseStatus.UNVERIFIED);
        expect(result.data.editExpense.payee.slug).to.eq(organizationSlug);
        const user = await models.User.findOne({ where: { email: email.toLowerCase() } });
        const organization = await models.Collective.findOne({ where: { slug: organizationSlug } });
        const adminMembership = await models.Member.findOne({
          where: { CollectiveId: organization!.id, MemberCollectiveId: user!.CollectiveId, role: 'ADMIN' },
        });
        expect(adminMembership).to.exist;
      });

      it('it automatically verifies the expense if the draft is submitted with key and the same email used to be invited', async () => {
        const email = randEmail();
        const expense = await fakeExpense({
          data: { draftKey: 'fake-key', payee: { email } },
          status: expenseStatus.DRAFT,
        });
        const anotherUser = await fakeUser();

        const updatedExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          description: 'This is another test.',
          payee: {
            name: 'Willem',
            email,
          },
        };

        const { errors } = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData });
        expect(errors).to.exist;
        expect(errors![0]).to.have.nested.property('extensions.code', 'Unauthorized');

        const result = await graphqlQueryV2(
          editExpenseMutation,
          {
            expense: updatedExpenseData,
            draftKey: 'fake-key',
          },
          anotherUser,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        expect(result.data.editExpense.description).to.equal(updatedExpenseData.description);
        expect(result.data.editExpense.status).to.equal(expenseStatus.PENDING);

        const user = await models.User.findOne({ where: { email: updatedExpenseData.payee.email } });
        expect(user).to.exist;
      });

      it('allows the original user to submit a recurring expense', async () => {
        const collective = await fakeCollective({ currency: 'EUR', settings: vatSettings({ type: 'OWN' }) });
        const author = await fakeUser();
        const expense = await fakeExpense({
          status: expenseStatus.DRAFT,
          type: ExpenseTypes.INVOICE,
          description: 'June Invoice',
          currency: 'USD',
          CollectiveId: collective.id,
          FromCollectiveId: author.CollectiveId,
          UserId: author.id,
          lastEditedById: author.id,
        });
        await models.RecurringExpense.createFromExpense(expense, RecurringExpenseIntervals.MONTH);

        const updatedExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          description: 'July Invoice',
          reference: 'DRAFT-123',
          payee: { legacyId: author.CollectiveId },
          items: [
            {
              amount: 10000,
              incurredAt: '2023-09-26T00:00:00.000Z',
              description: 'Item 1',
            },
          ],
        };

        const result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, author);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        await expense.reload();
        expect(expense.status).to.equal(expenseStatus.PENDING);
        expect(expense.description).to.equal(updatedExpenseData.description);
        expect(expense.amount).to.equal(10000);
        expect(expense.reference).to.deep.equal('DRAFT-123');
        expect(expense.FromCollectiveId).to.equal(author.CollectiveId);
      });

      it('allows invited DRAFT to be edited by original author', async () => {
        const collective = await fakeCollective({ currency: 'EUR', settings: vatSettings({ type: 'OWN' }) });
        const draftAuthor = await fakeUser();
        const invoiceUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_INVOICE',
          CreatedByUserId: draftAuthor.id,
        });
        const payee = await fakeUser();
        const expense = await fakeExpense({
          status: expenseStatus.DRAFT,
          type: ExpenseTypes.INVOICE,
          currency: 'USD',
          CollectiveId: collective.id,
          UserId: draftAuthor.id,
          invoiceInfo: 'old info',
          data: {
            draftKey: 'fake-key',
            customData: { customField: 'customValue' },
            taxes: [{ type: 'VAT', rate: 0.055 }],
            payee: payee.collective!.minimal,
          },
        });

        const updatedExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          description: 'This is a test.',
          invoiceInfo: 'This is an invoice',
          payee: { legacyId: payee.collective!.id },
          tags: ['newtag'],
          reference: 'DRAFT-123',
          items: [
            {
              amount: 10000,
              incurredAt: '2023-09-26T00:00:00.000Z',
              description: 'Item 1',
            },
          ],
          invoiceFile: {
            url: invoiceUploadedFile.url,
          },
        };

        const result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, draftAuthor);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await expense.reload();
        expect(expense.status).to.equal(expenseStatus.DRAFT);
        expect(expense.description).to.equal(updatedExpenseData.description);
        expect(expense.invoiceInfo).to.equal(updatedExpenseData.invoiceInfo);
        expect(expense.tags).to.deep.equal(updatedExpenseData.tags);
        expect(expense.reference).to.deep.equal('DRAFT-123');
        expect(draftItems(expense)?.length).to.equal(1);
        expect(draftItems(expense)![0].amount).to.equal(10000);
        expect(draftItems(expense)![0].currency).to.equal('USD');
        expect(draftItems(expense)![0].incurredAt).to.equal('2023-09-26T00:00:00.000Z');
        expect(draftItems(expense)![0].description).to.equal('Item 1');
        expect(get(expense.data, 'payee')).to.contain({ id: payee.collective!.id });
        expect(expense.data.invoiceFile).to.exist;
        expect(get(expense.data, 'invoiceFile.url')).to.eql(invoiceUploadedFile.getDataValue('url'));
      });

      it('allows invited DRAFT to be edited by original author with draft-key', async () => {
        const collective = await fakeCollective({ currency: 'EUR', settings: vatSettings({ type: 'OWN' }) });
        const draftAuthor = await fakeUser();
        const invoiceUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_INVOICE',
          CreatedByUserId: draftAuthor.id,
        });
        const payee = await fakeUser();
        const expense = await fakeExpense({
          status: expenseStatus.DRAFT,
          type: ExpenseTypes.INVOICE,
          currency: 'USD',
          CollectiveId: collective.id,
          UserId: draftAuthor.id,
          invoiceInfo: 'old info',
          data: {
            draftKey: 'fake-key',
            customData: { customField: 'customValue' },
            taxes: [{ type: 'VAT', rate: 0.055 }],
            payee: payee.collective!.minimal,
            invoiceFile: {
              url: randUrl(),
            },
          },
        });

        const updatedExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          description: 'This is a test.',
          invoiceInfo: 'This is an invoice',
          payee: { legacyId: payee.collective!.id },
          tags: ['newtag'],
          items: [
            {
              amount: 10000,
              incurredAt: '2023-09-26T00:00:00.000Z',
              description: 'Item 1',
            },
          ],
          invoiceFile: {
            url: invoiceUploadedFile.url,
          },
        };

        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: updatedExpenseData, draftKey: 'fake-key' },
          draftAuthor,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await expense.reload();
        expect(expense.status).to.equal(expenseStatus.DRAFT);
        expect(expense.description).to.equal(updatedExpenseData.description);
        expect(expense.invoiceInfo).to.equal(updatedExpenseData.invoiceInfo);
        expect(expense.tags).to.deep.equal(updatedExpenseData.tags);
        expect(draftItems(expense)?.length).to.equal(1);
        expect(draftItems(expense)![0].amount).to.equal(10000);
        expect(draftItems(expense)![0].currency).to.equal('USD');
        expect(draftItems(expense)![0].incurredAt).to.equal('2023-09-26T00:00:00.000Z');
        expect(draftItems(expense)![0].description).to.equal('Item 1');
        expect(get(expense.data, 'payee')).to.contain({ id: payee.collective!.id });
        expect(expense.data.invoiceFile).to.exist;
        expect(get(expense.data, 'invoiceFile.url')).to.eql(invoiceUploadedFile.getDataValue('url'));
      });

      it('keeps the items and taxes of a DRAFT when only its description is edited', async () => {
        const collective = await fakeCollective({ currency: 'USD' });
        const draftAuthor = await fakeUser();
        const expense = await fakeExpense({
          status: expenseStatus.DRAFT,
          type: ExpenseTypes.INVOICE,
          currency: 'USD',
          amount: 11550,
          CollectiveId: collective.id,
          UserId: draftAuthor.id,
          data: {
            items: [{ description: 'Item', amount: 10000, currency: 'EUR', expenseCurrencyFxRate: 1.1 }],
            taxes: [{ type: 'VAT', rate: 0.05 }],
          },
        });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), description: 'New description' } },
          draftAuthor,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await expense.reload();
        expect(expense.description).to.equal('New description');
        expect(draftItems(expense)).to.have.length(1);
        expect(draftItems(expense)![0]).to.deep.include({ amount: 10000, currency: 'EUR', expenseCurrencyFxRate: 1.1 });
        expect(expense.data.taxes).to.deep.equal([{ type: 'VAT', rate: 0.05 }]);
        expect(expense.amount).to.equal(11550);
      });

      it('keeps the taxes of a DRAFT when its items are edited without `tax`', async () => {
        const collective = await fakeCollective({ currency: 'USD' });
        const draftAuthor = await fakeUser();
        const expense = await fakeExpense({
          status: expenseStatus.DRAFT,
          type: ExpenseTypes.INVOICE,
          currency: 'USD',
          amount: 1050,
          CollectiveId: collective.id,
          UserId: draftAuthor.id,
          data: {
            items: [{ description: 'Item', amount: 1000, currency: 'USD' }],
            taxes: [{ type: 'VAT', rate: 0.05 }],
          },
        });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          {
            expense: {
              id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
              items: [
                {
                  amountV2: { valueInCents: 2000, currency: 'USD' },
                  description: 'Item',
                  incurredAt: '2023-09-26T00:00:00.000Z',
                },
              ],
            },
          },
          draftAuthor,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await expense.reload();
        expect(draftItems(expense)![0]).to.deep.include({ amount: 2000, currency: 'USD' });
        expect(expense.data.taxes).to.deep.equal([{ type: 'VAT', rate: 0.05 }]);
        expect(expense.amount).to.equal(2100);
      });

      it('send notification to invited external user when DRAFT is updated', async () => {
        const collective = await fakeCollective({ currency: 'EUR', settings: vatSettings({ type: 'OWN' }) });
        const draftAuthor = await fakeUser();
        const expense = await fakeExpense({
          status: expenseStatus.DRAFT,
          type: ExpenseTypes.INVOICE,
          currency: 'USD',
          CollectiveId: collective.id,
          UserId: draftAuthor.id,
          invoiceInfo: 'old info',
          data: {
            draftKey: 'fake-key',
            customData: { customField: 'customValue' },
            taxes: [{ type: 'VAT', rate: 0.055 }],
            payee: {
              email: 'test@email.com',
              name: 'test',
            },
          },
        });

        const updatedExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          description: 'This is a test.',
          invoiceInfo: 'This is an invoice',
          payee: {
            email: 'test@email.com',
            name: 'test',
          },
          tags: ['newtag'],
          items: [
            {
              amount: 10000,
              incurredAt: '2023-09-26T00:00:00.000Z',
              description: 'Item 1',
            },
          ],
        };

        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: updatedExpenseData, draftKey: 'fake-key' },
          draftAuthor,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await expense.reload();
        expect(expense.status).to.equal(expenseStatus.DRAFT);
        expect(expense.description).to.equal(updatedExpenseData.description);
        expect(expense.invoiceInfo).to.equal(updatedExpenseData.invoiceInfo);
        expect(expense.tags).to.deep.equal(updatedExpenseData.tags);
        expect(draftItems(expense)?.length).to.equal(1);
        expect(draftItems(expense)![0].amount).to.equal(10000);
        expect(draftItems(expense)![0].currency).to.equal('USD');
        expect(draftItems(expense)![0].incurredAt).to.equal('2023-09-26T00:00:00.000Z');
        expect(draftItems(expense)![0].description).to.equal('Item 1');
        expect(expense.data.payee).to.contain({ email: 'test@email.com', name: 'test' });

        await waitForEmail(emailSendMessageSpy, [
          { to: 'test@email.com' },
          { subject: 'An expense you were invited to submit has been updated' },
          { html: `/permalink/${expense.publicId}`, op: 'contains' },
        ]);
      });

      it('invited external user can decline DRAFT expense invite', async () => {
        const collective = await fakeCollective({ currency: 'EUR', settings: vatSettings({ type: 'OWN' }) });
        const draftAuthor = await fakeUser();
        const expense = await fakeExpense({
          status: expenseStatus.DRAFT,
          type: ExpenseTypes.INVOICE,
          currency: 'USD',
          CollectiveId: collective.id,
          UserId: draftAuthor.id,
          invoiceInfo: 'old info',
          data: {
            draftKey: 'fake-key',
            customData: { customField: 'customValue' },
            taxes: [{ type: 'VAT', rate: 0.055 }],
            payee: {
              email: 'test@email.com',
              name: 'test',
            },
          },
        });

        const mutationParams = { expenseId: expense.id, action: 'DECLINE_INVITED_EXPENSE', draftKey: 'fake-key' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams);

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await expense.reload();
        expect(expense.status).to.equal(expenseStatus.INVITE_DECLINED);

        const activities = await expense.getActivities({ where: { type: 'collective.expense.invite.declined' } });
        expect(activities).to.have.length(1);
      });

      it('invited user can decline DRAFT expense invite', async () => {
        const collective = await fakeCollective({ currency: 'EUR', settings: vatSettings({ type: 'OWN' }) });
        const payee = await fakeUser();
        const draftAuthor = await fakeUser();
        const expense = await fakeExpense({
          status: expenseStatus.DRAFT,
          type: ExpenseTypes.INVOICE,
          currency: 'USD',
          CollectiveId: collective.id,
          UserId: draftAuthor.id,
          invoiceInfo: 'old info',
          data: {
            draftKey: 'fake-key',
            customData: { customField: 'customValue' },
            taxes: [{ type: 'VAT', rate: 0.055 }],
            payee: payee.collective!.minimal,
          },
        });

        const mutationParams = { expenseId: expense.id, action: 'DECLINE_INVITED_EXPENSE' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, payee);

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await expense.reload();
        expect(expense.status).to.equal(expenseStatus.INVITE_DECLINED);

        const activities = await expense.getActivities({ where: { type: 'collective.expense.invite.declined' } });
        expect(activities).to.have.length(1);
      });

      describe('lockedFields', () => {
        it('cannot update PAYEE by ID', async () => {
          const expectedUser = await fakeUser();
          const expense = await fakeExpense({
            data: { draftKey: 'fake-key', lockedFields: ['PAYEE'], payee: { id: expectedUser.CollectiveId } },
            status: expenseStatus.DRAFT,
          });
          const anotherUser = await fakeUser();

          let result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),

                payee: {
                  legacyId: 122,
                },
              },
              draftKey: 'fake-key',
            },
            anotherUser,
          );
          expect(result.errors![0].message).to.include('Payee cannot be edited');

          result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),

                payee: {
                  name: 'New Folk',
                  email: randEmail(),
                  organization: {
                    name: 'Folk Ventures',
                    slug: randStr('folk-'),
                  },
                },
              },
              draftKey: 'fake-key',
            },
            anotherUser,
          );
          expect(result.errors![0].message).to.include('Payee cannot be edited');

          result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),

                payee: {
                  legacyId: expectedUser.CollectiveId,
                },
              },
              draftKey: 'fake-key',
            },
            expectedUser,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
        });

        it('cannot update invited PAYEE by email with different email', async () => {
          const email = randEmail();
          const expense = await fakeExpense({
            data: { draftKey: 'fake-key', lockedFields: ['PAYEE'], payee: { email } },
            status: expenseStatus.DRAFT,
          });
          const anotherUser = await fakeUser();
          let result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                payee: {
                  name: 'New Folk',
                  email: randEmail(),
                },
              },
              draftKey: 'fake-key',
            },
            anotherUser,
          );
          expect(result.errors![0].message).to.include('Payee cannot be edited');

          result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                payee: {
                  name: 'New Folk',
                  email,
                },
              },
              draftKey: 'fake-key',
            },
            anotherUser,
          );
          expect(result.errors).to.not.exist;
        });

        it('cannot update invited PAYEE by email with different user', async () => {
          const correctUser = await fakeUser();
          const expense = await fakeExpense({
            data: { draftKey: 'fake-key', lockedFields: ['PAYEE'], payee: { email: correctUser.email } },
            status: expenseStatus.DRAFT,
          });
          const anotherUser = await fakeUser();
          let result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                payee: {
                  legacyId: anotherUser.CollectiveId,
                },
              },
              draftKey: 'fake-key',
            },
            anotherUser,
          );
          expect(result.errors![0].message).to.include('Payee cannot be edited');

          result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                payee: {
                  legacyId: correctUser.CollectiveId,
                },
              },
              draftKey: 'fake-key',
            },
            correctUser,
          );
          expect(result.errors).to.not.exist;
        });

        it('cannot update PAYEE if the invitation only has its slug', async () => {
          const payeeAdmin = await fakeUser();
          const invitedOrganization = await fakeOrganization({ admin: payeeAdmin });
          const expense = await fakeExpense({
            data: { draftKey: 'fake-key', lockedFields: ['PAYEE'], payee: { slug: invitedOrganization.slug } },
            status: expenseStatus.DRAFT,
          });
          const submitForPayee = (legacyId: number, user: User) =>
            graphqlQueryV2(
              editExpenseMutation,
              {
                expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), payee: { legacyId } },
                draftKey: 'fake-key',
              },
              user,
            );

          const anotherUser = await fakeUser();
          const result = await submitForPayee(anotherUser.CollectiveId, anotherUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.include('Payee cannot be edited');
          await expense.reload();
          expect(expense.status).to.equal(expenseStatus.DRAFT);

          const payeeResult = await submitForPayee(invitedOrganization.id, payeeAdmin);
          payeeResult.errors && console.error(payeeResult.errors);
          expect(payeeResult.errors).to.not.exist;
          await expense.reload();
          expect(expense.status).to.equal(expenseStatus.PENDING);
          expect(expense.FromCollectiveId).to.equal(invitedOrganization.id);
        });

        it('cannot update DESCRIPTION or TYPE', async () => {
          const expense = await fakeExpense({
            type: 'INVOICE',
            description: 'TEST',
            data: { draftKey: 'fake-key', lockedFields: ['DESCRIPTION', 'TYPE'] },
            status: expenseStatus.DRAFT,
          });
          const anotherUser = await fakeUser();

          let result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                description: 'This is a test.',
                type: 'INVOICE',
                payee: {
                  name: 'New Folk',
                  email: randEmail(),
                  organization: {
                    name: 'Folk Ventures',
                    slug: randStr('folk-'),
                  },
                },
              },
              draftKey: 'fake-key',
            },
            anotherUser,
          );
          expect(result.errors![0].message).to.include('Description cannot be edited');

          result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                description: 'TEST',
                type: 'RECEIPT',
                payee: {
                  name: 'New Folk',
                  email: randEmail(),
                  organization: {
                    name: 'Folk Ventures',
                    slug: randStr('folk-'),
                  },
                },
              },
              draftKey: 'fake-key',
            },
            anotherUser,
          );
          expect(result.errors![0].message).to.include('Type cannot be edited');
        });

        it('cannot update AMOUNT', async () => {
          const expense = await fakeExpense({
            amount: 1000,
            currency: 'USD',
            data: { draftKey: 'fake-key', lockedFields: ['AMOUNT'] },
            status: expenseStatus.DRAFT,
          });
          const anotherUser = await fakeUser();

          let result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                currency: 'USD',
                items: [
                  {
                    amount: 2000,
                    incurredAt: new Date(),
                    description: 'Item 1',
                  },
                ],
                payee: {
                  name: 'New Folk',
                  email: randEmail(),
                },
              },
              draftKey: 'fake-key',
            },
            anotherUser,
          );
          expect(result.errors![0].message).to.include('Amount cannot be edited');

          result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                currency: 'EUR',
                items: [
                  {
                    amount: 2000,
                    incurredAt: new Date(),
                    description: 'Item 1',
                  },
                ],
                payee: {
                  name: 'New Folk',
                  email: randEmail(),
                },
              },
              draftKey: 'fake-key',
            },
            anotherUser,
          );
          expect(result.errors![0].message).to.include('Currency cannot be edited');

          result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                currency: 'USD',
                description: 'This is a test.',
                items: [
                  {
                    amount: 1000,
                    incurredAt: new Date(),
                    description: 'Item 1',
                  },
                ],
                payee: {
                  name: 'New Folk',
                  email: randEmail(),
                },
              },
              draftKey: 'fake-key',
            },
            anotherUser,
          );
          expect(result.errors).to.not.exist;
        });
      });
    });

    it('resets paid card charge expense missing details status', async () => {
      const user = await fakeUser();
      const virtualCard = await fakeVirtualCard();
      const expense = await fakeExpense({
        data: { missingDetails: true },
        status: expenseStatus.PAID,
        type: expenseTypes.CHARGE,
        VirtualCardId: virtualCard.id,
        amount: 2000,
        CollectiveId: user.CollectiveId,
        UserId: user.id,
      });
      const item = await fakeExpenseItem({ ExpenseId: expense.id, amount: 2000 }).then(convertExpenseItemId);

      const updatedExpenseData = {
        id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
        description: 'Credit Card charge',
        items: [
          {
            ...pick(item, ['id', 'url', 'amount']),
            description: 'totally valid beer',
            url: 'http://opencollective.com/cool/story/bro',
          },
        ],
      };

      const result = await graphqlQueryV2(
        editExpenseMutation,
        {
          expense: updatedExpenseData,
        },
        expense.User,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      await expense.reload();
      expect(expense).to.have.nested.property('data.missingDetails').eq(false);

      // Ensure activity is created
      const activities = await expense.getActivities({ where: { type: 'collective.expense.updated' } });
      expect(activities).to.have.length(1);
    });

    describe('virtual card auto-resume when fixing paid card charge details', () => {
      let sandbox: SinonSandbox;

      beforeEach(() => {
        sandbox = createSandbox();
        sandbox.stub(stripeVirtualCards, 'resumeCard').callsFake((async (virtualCard: VirtualCard) => {
          const data = { ...virtualCard.data, status: VirtualCardStatus.ACTIVE };
          delete (data as { pauseReason?: unknown }).pauseReason;
          await virtualCard.update({ data });
        }) as unknown as typeof stripeVirtualCards.resumeCard);
      });

      afterEach(() => {
        sandbox.restore();
      });

      it('auto-resumes virtual card paused for missing receipts when charge details are fixed', async () => {
        const host = await fakeActiveHost({
          settings: { virtualcards: { autopause: true } },
        });
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });
        const virtualCard = await fakeVirtualCard({
          CollectiveId: collective.id,
          HostCollectiveId: host.id,
          provider: VirtualCardProviders.STRIPE,
          data: { status: VirtualCardStatus.INACTIVE, pauseReason: 'MISSING_RECEIPTS' },
        });
        const expense = await fakeExpense({
          data: { missingDetails: true },
          status: expenseStatus.PAID,
          type: expenseTypes.CHARGE,
          VirtualCardId: virtualCard.id,
          amount: 2000,
          CollectiveId: collective.id,
          UserId: collectiveAdmin.id,
          FromCollectiveId: collectiveAdmin.CollectiveId,
        });
        const item = await fakeExpenseItem({ ExpenseId: expense.id, amount: 2000 }).then(convertExpenseItemId);

        const result = await graphqlQueryV2(
          editExpenseMutation,
          {
            expense: {
              id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
              description: 'Credit Card charge',
              items: [
                {
                  ...pick(item, ['id', 'url', 'amount']),
                  description: 'totally valid beer',
                  url: 'http://opencollective.com/cool/story/bro',
                },
              ],
            },
          },
          collectiveAdmin,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        await virtualCard.reload();
        expect(virtualCard.data.status).to.equal(VirtualCardStatus.ACTIVE);
        expect((stripeVirtualCards.resumeCard as SinonSpy).called).to.equal(true);
      });

      it('does not auto-resume virtual card paused manually by host when charge details are fixed', async () => {
        const host = await fakeActiveHost({
          settings: { virtualcards: { autopause: true } },
        });
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });
        const virtualCard = await fakeVirtualCard({
          CollectiveId: collective.id,
          HostCollectiveId: host.id,
          provider: VirtualCardProviders.STRIPE,
          data: { status: VirtualCardStatus.INACTIVE, pauseReason: 'MANUAL' },
        });
        const expense = await fakeExpense({
          data: { missingDetails: true },
          status: expenseStatus.PAID,
          type: expenseTypes.CHARGE,
          VirtualCardId: virtualCard.id,
          amount: 2000,
          CollectiveId: collective.id,
          UserId: collectiveAdmin.id,
          FromCollectiveId: collectiveAdmin.CollectiveId,
        });
        const item = await fakeExpenseItem({ ExpenseId: expense.id, amount: 2000 }).then(convertExpenseItemId);

        const result = await graphqlQueryV2(
          editExpenseMutation,
          {
            expense: {
              id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
              description: 'Credit Card charge',
              items: [
                {
                  ...pick(item, ['id', 'url', 'amount']),
                  description: 'totally valid beer',
                  url: 'http://opencollective.com/cool/story/bro',
                },
              ],
            },
          },
          collectiveAdmin,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        await virtualCard.reload();
        expect(virtualCard.data.status).to.equal(VirtualCardStatus.INACTIVE);
        expect((stripeVirtualCards.resumeCard as SinonSpy).called).to.equal(false);
      });
    });

    it('fails if custom data exceeds a certain size', async () => {
      const expense = await fakeExpense({ status: 'PENDING' });
      const customData = { a: '🌞'.repeat(2500) }; // Each emoji is 4 bytes, 10kB is 2500 emojis
      const updatedExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), customData };
      const result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, expense.User);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Expense custom data cannot exceed 10kB. Current size: 10.008kB');
    });

    it('does not remove attached files if the edit fails', async () => {
      const expense = await fakeExpense({ status: 'PENDING', type: 'RECEIPT' });
      const attachedFile = await fakeExpenseAttachedFile({ ExpenseId: expense.id, CreatedByUserId: expense.User!.id });
      const customData = { a: '🌞'.repeat(2500) }; // Each emoji is 4 bytes, 10kB is 2500 emojis
      const updatedExpenseData = { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), attachedFiles: [], customData };
      const result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, expense.User);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Expense custom data cannot exceed 10kB. Current size: 10.008kB');
      expect(await models.ExpenseAttachedFile.findByPk(attachedFile.id)).to.exist;
    });

    describe('tax form', () => {
      it('is requested if the expense gets updated with an amount over the threshold', async () => {
        const host = await fakeActiveHost();
        await host.createRequiredLegalDocument({
          type: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
        } as unknown as Parameters<typeof host.createRequiredLegalDocument>[0]);
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, data: { content: 'Send cash' } });
        const expense = await fakeExpense({
          type: 'INVOICE',
          PayoutMethodId: payoutMethod.id,
          CollectiveId: host.id,
          amount: 500e2,
          currency: 'USD',
          items: [],
        });

        const updatedExpenseData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          items: [{ amount: US_TAX_FORM_THRESHOLD - 50e2, description: 'A big expense', incurredAt: new Date() }],
        };

        // The first call is not subject to tax form
        const result550 = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, expense.User);
        expect(result550.errors).to.not.exist;
        expect(result550.data.editExpense.requiredLegalDocuments).to.be.empty;
        expect(await expense.fromCollective!.getLegalDocuments()).to.have.length(0);

        // Update to amount over threshold
        updatedExpenseData.items[0].amount = US_TAX_FORM_THRESHOLD + 100e2;
        const result = await graphqlQueryV2(editExpenseMutation, { expense: updatedExpenseData }, expense.User);

        // Check GraphQL response
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.requiredLegalDocuments).to.deep.equal(['US_TAX_FORM']);

        // Check legal document
        const userLegalDocs = await expense.fromCollective!.getLegalDocuments();
        expect(userLegalDocs).to.have.length(1);
        expect(userLegalDocs[0].documentType).to.equal(LEGAL_DOCUMENT_TYPE.US_TAX_FORM);
        expect(userLegalDocs[0].service).to.equal('OPENCOLLECTIVE');
        expect(userLegalDocs[0].requestStatus).to.equal('REQUESTED');
        expect(userLegalDocs[0].year).to.equal(new Date().getFullYear());
        expect(userLegalDocs[0].documentLink).to.be.null;

        // Check activity
        const requestActivities = await models.Activity.findAll({
          where: { type: activities.TAXFORM_REQUEST, CollectiveId: expense.FromCollectiveId },
        });

        expect(requestActivities).to.have.length(1);
        expect(requestActivities[0].UserId).to.equal(expense.User!.id);
        expect(requestActivities[0].ExpenseId).to.equal(result.data.editExpense.legacyId);
        expect(requestActivities[0].HostCollectiveId).to.equal(host.id);
        expect(requestActivities[0].data).to.containSubset({
          service: 'OPENCOLLECTIVE',
          isSystem: true,
          collective: {
            id: expense.FromCollectiveId,
            type: CollectiveType.USER,
          },
          legalDocument: {
            year: new Date().getFullYear(),
            service: 'OPENCOLLECTIVE',
            documentLink: null,
            documentType: 'US_TAX_FORM',
            requestStatus: 'REQUESTED',
          },
        });
      });
    });

    describe('with uploaded files', () => {
      it('edits if submitter has permission to uploaded file expense item', async () => {
        const expense = await fakeExpense({ status: 'APPROVED', amount: 3000 });
        const uploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_ITEM',
          CreatedByUserId: expense.User!.id,
        });
        const expenseUpdateData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          items: [
            {
              amount: 800,
              description: 'Burger',
              url: randUrl(),
            },
            {
              amount: 200,
              description: 'French Fries',
              url: uploadedFile.url,
            },
          ],
        };

        const result = await graphqlQueryV2(editExpenseMutation, { expense: expenseUpdateData }, expense.User);
        const itemsFromAPI = result.data.editExpense.items;
        expect(result.data.editExpense.amount).to.equal(1000);
        expect(itemsFromAPI.length).to.equal(2);

        expenseUpdateData.items.forEach(item => {
          const itemFromAPI = itemsFromAPI.find((a: { description: string }) => a.description === item.description);
          expect(itemFromAPI).to.exist;
          expect(itemFromAPI.url).to.equal(item.url);
          expect(itemFromAPI.amount).to.equal(item.amount);
        });
      });

      it('fails to edit if submitter does not have permission to uploaded file expense item', async () => {
        const expense = await fakeExpense({ status: 'APPROVED', amount: 3000 });
        const uploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_ITEM',
        });
        const expenseUpdateData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          items: [
            {
              amount: 800,
              description: 'Burger',
              url: randUrl(),
            },
            {
              amount: 200,
              description: 'French Fries',
              url: uploadedFile.url,
            },
          ],
        };

        const result = await graphqlQueryV2(editExpenseMutation, { expense: expenseUpdateData }, expense.User);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eql('Invalid expense item url');
      });

      it('edits if submitter has permission to uploaded file expense attached file', async () => {
        const expense = await fakeExpense({ status: 'APPROVED', type: 'INVOICE', amount: 3000 });
        const uploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_ATTACHED_FILE',
          CreatedByUserId: expense.User!.id,
        });
        const expenseUpdateData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          attachedFiles: [
            {
              url: randUrl(),
            },
            {
              url: uploadedFile.url,
            },
          ],
        };

        const result = await graphqlQueryV2(editExpenseMutation, { expense: expenseUpdateData }, expense.User);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        const itemsFromAPI = result.data.editExpense.attachedFiles;
        expect(itemsFromAPI.length).to.equal(2);
      });

      it('fails to edit if submitter does not have permission to uploaded file expense attached file', async () => {
        const expense = await fakeExpense({ status: 'APPROVED', type: 'INVOICE', amount: 3000 });
        const uploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_ATTACHED_FILE',
        });
        const expenseUpdateData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          attachedFiles: [
            {
              url: randUrl(),
            },
            {
              url: uploadedFile.url,
            },
          ],
        };

        const result = await graphqlQueryV2(editExpenseMutation, { expense: expenseUpdateData }, expense.User);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eql('Invalid expense attached file url');
      });
    });

    describe('invoice file', () => {
      it('adds an invoice file', async () => {
        const expense = await fakeExpense({ type: 'INVOICE', status: 'APPROVED', amount: 3000 });
        const invoiceUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_INVOICE',
          CreatedByUserId: expense.User!.id,
        });
        const expenseUpdateData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          invoiceFile: {
            url: invoiceUploadedFile.url,
          },
        };

        const result = await graphqlQueryV2(editExpenseMutation, { expense: expenseUpdateData }, expense.User);
        result.errors && console.error(result.errors);

        await expense.reload();
        expect(expense.InvoiceFileId).to.eql(invoiceUploadedFile.id);

        expect(result.data.editExpense.invoiceFile).to.exist;
        expect(result.data.editExpense.invoiceFile.url).to.eql(invoiceUploadedFile.url);
      });

      it('removes invoice file', async () => {
        const user = await fakeUser();
        const invoiceUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_INVOICE',
          CreatedByUserId: user.id,
        });
        const expense = await fakeExpense({
          UserId: user.id,
          type: 'INVOICE',
          status: 'APPROVED',
          amount: 3000,
          InvoiceFileId: invoiceUploadedFile.id,
        });
        expect(expense.InvoiceFileId).to.eql(invoiceUploadedFile.id);

        const expenseUpdateData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          invoiceFile: null,
        };

        const result = await graphqlQueryV2(editExpenseMutation, { expense: expenseUpdateData }, expense.User);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        await expense.reload();
        expect(expense.InvoiceFileId).to.be.null;

        expect(result.data.editExpense.invoiceFile).to.not.exist;
      });

      it('preserves invoice file', async () => {
        const user = await fakeUser();
        const invoiceUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_INVOICE',
          CreatedByUserId: user.id,
        });
        const expense = await fakeExpense({
          UserId: user.id,
          type: 'INVOICE',
          status: 'APPROVED',
          amount: 3000,
          InvoiceFileId: invoiceUploadedFile.id,
          attachedFiles: [],
        });
        expect(expense.InvoiceFileId).to.eql(invoiceUploadedFile.id);

        const expenseUpdateData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          attachedFiles: { url: randUrl() },
        };

        const result = await graphqlQueryV2(editExpenseMutation, { expense: expenseUpdateData }, expense.User);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        await expense.reload();
        expect(expense.InvoiceFileId).to.eq(invoiceUploadedFile.id);

        expect(result.data.editExpense.attachedFiles).to.exist;
        expect(result.data.editExpense.attachedFiles).to.have.length(1);
        expect(result.data.editExpense.invoiceFile).to.exist;
        expect(result.data.editExpense.invoiceFile.url).to.eql(invoiceUploadedFile.url);
      });

      it('replaces invoice file', async () => {
        const user = await fakeUser();
        const invoiceUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_INVOICE',
          CreatedByUserId: user.id,
        });

        const newInvoiceUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_INVOICE',
          CreatedByUserId: user.id,
        });
        const expense = await fakeExpense({
          UserId: user.id,
          type: 'INVOICE',
          status: 'APPROVED',
          amount: 3000,
          InvoiceFileId: invoiceUploadedFile.id,
        });
        expect(expense.InvoiceFileId).to.eql(invoiceUploadedFile.id);

        const expenseUpdateData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          invoiceFile: {
            url: newInvoiceUploadedFile.url,
          },
        };

        const result = await graphqlQueryV2(editExpenseMutation, { expense: expenseUpdateData }, expense.User);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        await expense.reload();
        expect(expense.InvoiceFileId).to.eql(newInvoiceUploadedFile.id);

        expect(result.data.editExpense.invoiceFile).to.exist;
        expect(result.data.editExpense.invoiceFile.url).to.eql(newInvoiceUploadedFile.url);
      });

      it('fails if submitter does not have permission to invoice file', async () => {
        const user = await fakeUser();
        const invoiceUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_INVOICE',
          CreatedByUserId: user.id,
        });

        const newInvoiceUploadedFile = await fakeUploadedFile({
          kind: 'EXPENSE_INVOICE',
        });
        const expense = await fakeExpense({
          UserId: user.id,
          type: 'INVOICE',
          status: 'APPROVED',
          amount: 3000,
          InvoiceFileId: invoiceUploadedFile.id,
        });
        expect(expense.InvoiceFileId).to.eql(invoiceUploadedFile.id);

        const expenseUpdateData = {
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          invoiceFile: {
            url: newInvoiceUploadedFile.url,
          },
        };

        const result = await graphqlQueryV2(editExpenseMutation, { expense: expenseUpdateData }, expense.User);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eql('Invalid expense invoice file url');

        await expense.reload();
        expect(expense.InvoiceFileId).to.eql(invoiceUploadedFile.id);
      });
    });

    describe('field-level permissions', () => {
      let hostAdmin: User, collectiveAdmin: User, owner: User, host: Collective, collective: Collective;

      const forbiddenPermissionsMessage = /do not have the necessary permissions|don't have permission to edit/i;

      const createReceipt = (status: string, extra: Record<string, unknown> = {}) =>
        fakeExpense({
          type: 'RECEIPT',
          status,
          amount: 5000,
          UserId: owner.id,
          CollectiveId: collective.id,
          items: [{ amount: 5000, description: 'Receipt', url: randUrl() }],
          ...extra,
        });

      const itemAmountUpdate = (expense: Expense, amount: number) => ({
        id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
        items: expense.items!.map(item => ({
          id: idEncode(item.id, IDENTIFIER_TYPES.EXPENSE_ITEM),
          amount,
          description: item.description,
          incurredAt: item.incurredAt,
          url: item.url,
        })),
      });

      before(async () => {
        hostAdmin = await fakeUser();
        collectiveAdmin = await fakeUser();
        owner = await fakeUser();
        host = await fakeActiveHost({ admin: hostAdmin.collective, currency: 'USD' });
        collective = await fakeCollective({
          admin: collectiveAdmin.collective,
          HostCollectiveId: host.id,
          currency: 'USD',
          settings: vatSettings({ type: 'OWN', idNumber: 'XXXXXX' }),
        });
      });

      describe('canEditItems', () => {
        it('host admin cannot change items on a PENDING expense', async () => {
          const expense = await createReceipt('PENDING');
          const result = await graphqlQueryV2(
            editExpenseMutation,
            { expense: itemAmountUpdate(expense, 1000) },
            hostAdmin,
          );
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.match(forbiddenPermissionsMessage);
          await expense.reload();
          expect(expense.amount).to.equal(5000);
        });

        it('collective admin can change items on a PENDING expense', async () => {
          const expense = await createReceipt('PENDING');
          const result = await graphqlQueryV2(
            editExpenseMutation,
            { expense: itemAmountUpdate(expense, 1000) },
            collectiveAdmin,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.editExpense.amount).to.equal(1000);
        });

        it('owner can change items on a PENDING expense', async () => {
          const expense = await createReceipt('PENDING');
          const result = await graphqlQueryV2(editExpenseMutation, { expense: itemAmountUpdate(expense, 1000) }, owner);
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.editExpense.amount).to.equal(1000);
        });

        it('collective admin cannot change items on an APPROVED expense', async () => {
          const expense = await createReceipt('APPROVED');
          const result = await graphqlQueryV2(
            editExpenseMutation,
            { expense: itemAmountUpdate(expense, 1000) },
            collectiveAdmin,
          );
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.match(forbiddenPermissionsMessage);
          await expense.reload();
          expect(expense.amount).to.equal(5000);
          expect(expense.status).to.equal('APPROVED');
        });

        it('host admin can change items on an APPROVED expense', async () => {
          const expense = await createReceipt('APPROVED');
          const result = await graphqlQueryV2(
            editExpenseMutation,
            { expense: itemAmountUpdate(expense, 1000) },
            hostAdmin,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.editExpense.amount).to.equal(1000);
          expect(result.data.editExpense.status).to.equal('PENDING');
        });

        it('owner can change items on an APPROVED expense', async () => {
          const expense = await createReceipt('APPROVED');
          const result = await graphqlQueryV2(editExpenseMutation, { expense: itemAmountUpdate(expense, 1000) }, owner);
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.editExpense.amount).to.equal(1000);
        });

        it('collective admin cannot change tax on an APPROVED invoice', async () => {
          const expense = await fakeExpense({
            type: expenseTypes.INVOICE,
            status: 'APPROVED',
            amount: 10000,
            items: [{ amount: 10000, description: 'Invoice item' }],
            UserId: owner.id,
            CollectiveId: collective.id,
            currency: 'USD',
          });
          const result = await graphqlQueryV2(
            editExpenseMutation,
            { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), tax: [{ type: 'VAT', rate: 0.21 }] } },
            collectiveAdmin,
          );
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.match(forbiddenPermissionsMessage);
          await expense.reload();
          expect(expense.amount).to.equal(10000);
        });

        it('owner can change tax on an APPROVED invoice', async () => {
          const expense = await fakeExpense({
            type: expenseTypes.INVOICE,
            status: 'APPROVED',
            amount: 10000,
            items: [{ amount: 10000, description: 'Invoice item' }],
            UserId: owner.id,
            CollectiveId: collective.id,
            currency: 'USD',
          });
          const result = await graphqlQueryV2(
            editExpenseMutation,
            { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), tax: [{ type: 'VAT', rate: 0.21 }] } },
            owner,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.editExpense.amount).to.equal(12100);
          expect(result.data.editExpense.status).to.equal('PENDING');
        });

        it('collective admin cannot change currency on an APPROVED expense', async () => {
          const expense = await createReceipt('APPROVED');
          const result = await graphqlQueryV2(
            editExpenseMutation,
            { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), currency: 'EUR' } },
            collectiveAdmin,
          );
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.match(forbiddenPermissionsMessage);
          await expense.reload();
          expect(expense.currency).to.equal('USD');
        });

        it('owner can change currency on an APPROVED expense', async () => {
          const expense = await createReceipt('APPROVED');
          const result = await graphqlQueryV2(
            editExpenseMutation,
            { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), currency: 'EUR' } },
            owner,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.editExpense.status).to.equal('PENDING');
          await expense.reload();
          expect(expense.currency).to.equal('EUR');
        });
      });

      describe('canEditTitle', () => {
        it('host admin cannot change title on a PENDING expense', async () => {
          const expense = await createReceipt('PENDING');
          const result = await graphqlQueryV2(
            editExpenseMutation,
            { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), description: 'Host rewrite' } },
            hostAdmin,
          );
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.match(forbiddenPermissionsMessage);
          await expense.reload();
          expect(expense.description).to.not.equal('Host rewrite');
        });

        it('owner can change title on a PENDING expense', async () => {
          const expense = await createReceipt('PENDING');
          const result = await graphqlQueryV2(
            editExpenseMutation,
            { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), description: 'Owner rewrite' } },
            owner,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.editExpense.description).to.equal('Owner rewrite');
        });
      });

      describe('canEditPayee and canEditPayoutMethod', () => {
        it('host admin cannot change payee to another account', async () => {
          const expense = await createReceipt('PENDING');
          const otherPayee = await fakeUser();
          const result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                payee: { legacyId: otherPayee.collective!.id },
              },
            },
            hostAdmin,
          );
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.match(
            /do not have the necessary permissions|must be an admin of the account/i,
          );
          await expense.reload();
          expect(expense.FromCollectiveId).to.equal(owner.CollectiveId);
        });

        it('owner can change payee', async () => {
          const expense = await createReceipt('PENDING');
          const newPayee = await fakeCollective({ admin: owner.collective });
          const result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                payee: { legacyId: newPayee.id },
              },
            },
            owner,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.editExpense.payee.legacyId).to.equal(newPayee.id);
        });

        it('host admin cannot change payout method', async () => {
          const expense = await createReceipt('PENDING');
          const newPayoutMethod = await fakePayoutMethod({ CollectiveId: owner.CollectiveId });
          const result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                payoutMethod: { id: idEncode(newPayoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD) },
              },
            },
            hostAdmin,
          );
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.match(forbiddenPermissionsMessage);
          await expense.reload();
          expect(expense.PayoutMethodId).to.not.equal(newPayoutMethod.id);
        });

        it('owner can change payout method', async () => {
          const expense = await createReceipt('PENDING');
          const newPayoutMethod = await fakePayoutMethod({ CollectiveId: owner.CollectiveId });
          const result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                payoutMethod: { id: idEncode(newPayoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD) },
              },
            },
            owner,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.editExpense.status).to.equal('PENDING');
          await expense.reload();
          expect(expense.PayoutMethodId).to.equal(newPayoutMethod.id);
        });
      });

      describe('paid CHARGE', () => {
        it('owner can still attach receipts without changing the amount', async () => {
          const virtualCard = await fakeVirtualCard();
          const expense = await fakeExpense({
            data: { missingDetails: true },
            status: expenseStatus.PAID,
            type: expenseTypes.CHARGE,
            VirtualCardId: virtualCard.id,
            amount: 2000,
            CollectiveId: collective.id,
            UserId: owner.id,
            items: [{ amount: 2000, description: 'Card charge' }],
          });
          const item = expense.items![0];
          const result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                description: 'Credit Card charge',
                items: [
                  {
                    id: idEncode(item.id, IDENTIFIER_TYPES.EXPENSE_ITEM),
                    amount: 2000,
                    description: 'totally valid beer',
                    url: 'http://opencollective.com/cool/story/bro',
                  },
                ],
              },
            },
            owner,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          await expense.reload();
          expect(expense.amount).to.equal(2000);
          expect(expense).to.have.nested.property('data.missingDetails').eq(false);
        });

        it('owner cannot change the amount of a paid card charge', async () => {
          const virtualCard = await fakeVirtualCard();
          const expense = await fakeExpense({
            data: { missingDetails: true },
            status: expenseStatus.PAID,
            type: expenseTypes.CHARGE,
            VirtualCardId: virtualCard.id,
            amount: 2000,
            CollectiveId: collective.id,
            UserId: owner.id,
            items: [{ amount: 2000, description: 'Card charge' }],
          });
          const item = expense.items![0];
          const result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
                items: [
                  {
                    id: idEncode(item.id, IDENTIFIER_TYPES.EXPENSE_ITEM),
                    amount: 1000,
                    description: item.description,
                    url: 'http://opencollective.com/cool/story/bro',
                  },
                ],
              },
            },
            owner,
          );
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.match(/cannot change the amount of a paid card charge/i);
          await expense.reload();
          expect(expense.amount).to.equal(2000);
        });

        // Payload sent by the frontend `AttachReceipts` dialog (see EditExpenseDialog.tsx):
        // items are re-submitted with their locked amounts/dates and a receipt attached.
        const attachReceiptsPayload = (expense: Expense, receiptUrl: string) => ({
          id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
          items: [...expense.items!]
            .sort((a, b) => a.id - b.id)
            .map((item, index) => ({
              id: idEncode(item.id, IDENTIFIER_TYPES.EXPENSE_ITEM),
              description: item.description,
              amountV2: { valueInCents: item.amount, currency: item.currency },
              incurredAt: item.incurredAt,
              url: index === 0 ? receiptUrl : item.url,
            })),
        });

        const createPaidCharge = ({ ...extra } = {}) =>
          fakeExpense({
            data: { isManualVirtualCardCharge: true },
            status: expenseStatus.PAID,
            type: expenseTypes.CHARGE,
            amount: 2000,
            CollectiveId: collective.id,
            UserId: owner.id,
            // Charge items are created without receipts, they are attached later
            items: [{ amount: 2000, description: 'Card charge', url: null }],
            ...extra,
          });

        it('collective admin can attach receipts to a paid virtual card charge', async () => {
          const virtualCard = await fakeVirtualCard();
          const expense = await createPaidCharge({
            data: { missingDetails: true },
            VirtualCardId: virtualCard.id,
          });

          const result = await graphqlQueryV2(
            editExpenseMutation,
            { expense: attachReceiptsPayload(expense, randUrl()) },
            collectiveAdmin,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          await expense.reload();
          expect(expense.amount).to.equal(2000);
          expect(expense).to.have.nested.property('data.missingDetails').eq(false);
        });

        it('collective admin can attach receipts to a paid manually-created card charge', async () => {
          const expense = await createPaidCharge();
          const result = await graphqlQueryV2(
            editExpenseMutation,
            { expense: attachReceiptsPayload(expense, randUrl()) },
            collectiveAdmin,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          await expense.reload();
          expect(expense.amount).to.equal(2000);
        });

        it('host admin and owner can attach receipts to a paid manually-created card charge', async () => {
          for (const user of [hostAdmin, owner]) {
            const expense = await createPaidCharge();
            const result = await graphqlQueryV2(
              editExpenseMutation,
              { expense: attachReceiptsPayload(expense, randUrl()) },
              user,
            );
            result.errors && console.error(result.errors);
            expect(result.errors).to.not.exist;
          }
        });

        it('can attach a receipt to a single item of a multi-item charge', async () => {
          const virtualCard = await fakeVirtualCard();
          const expense = await createPaidCharge({
            data: { missingDetails: true },
            VirtualCardId: virtualCard.id,
            amount: 3000,
            items: [
              { amount: 1000, description: 'Item 1', url: null },
              { amount: 2000, description: 'Item 2', url: null },
            ],
          });

          const result = await graphqlQueryV2(
            editExpenseMutation,
            { expense: attachReceiptsPayload(expense, randUrl()) },
            collectiveAdmin,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          await expense.reload();
          expect(expense.amount).to.equal(3000);
        });

        it('keeps existing attached files when re-submitting them', async () => {
          const virtualCard = await fakeVirtualCard();
          const expense = await createPaidCharge({
            data: { missingDetails: true },
            VirtualCardId: virtualCard.id,
          });
          await fakeExpenseAttachedFile({ ExpenseId: expense.id });
          await expense.reload();
          expense.attachedFiles = await getAttachedFiles(expense);

          const result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                ...attachReceiptsPayload(expense, randUrl()),
                attachedFiles: expense.attachedFiles.map(file => ({ url: file.url })),
              },
            },
            collectiveAdmin,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
        });

        it('can edit the item description while attaching a receipt', async () => {
          const virtualCard = await fakeVirtualCard();
          const expense = await createPaidCharge({
            data: { missingDetails: true },
            VirtualCardId: virtualCard.id,
          });

          const result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                ...attachReceiptsPayload(expense, randUrl()),
                items: expense.items!.map(item => ({
                  id: idEncode(item.id, IDENTIFIER_TYPES.EXPENSE_ITEM),
                  description: 'Beer and pizza',
                  amountV2: { valueInCents: item.amount, currency: item.currency },
                  incurredAt: item.incurredAt,
                  url: randUrl(),
                })),
              },
            },
            collectiveAdmin,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
        });

        it('can edit metadata without touching the items on a paid manually-created card charge', async () => {
          // A manually created charge already has its items: editing only its description must not
          // demand item changes (that requirement is for charges that came in with `data.missingDetails`).
          const expense = await createPaidCharge();
          const result = await graphqlQueryV2(
            editExpenseMutation,
            { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), description: 'Renamed' } },
            collectiveAdmin,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          await expense.reload();
          expect(expense.description).to.equal('Renamed');
          expect(expense.amount).to.equal(2000);
        });

        it('does not attempt to resume a virtual card on a charge that has none', async () => {
          // The auto-resume step is shared by all posted charges. A manually created charge has no
          // virtual card, so the card must be checked for before the resume logic runs.
          await host.update({ settings: { ...host.settings, virtualcards: { autopause: true } } });
          const expense = await createPaidCharge();
          const result = await graphqlQueryV2(
            editExpenseMutation,
            { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), description: 'Renamed' } },
            collectiveAdmin,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          await expense.reload();
          expect(expense.description).to.equal('Renamed');
        });

        it('cannot change the amount of a paid manually-created card charge', async () => {
          const expense = await createPaidCharge();
          const result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                ...attachReceiptsPayload(expense, randUrl()),
                items: expense.items!.map(item => ({
                  id: idEncode(item.id, IDENTIFIER_TYPES.EXPENSE_ITEM),
                  description: item.description,
                  amountV2: { valueInCents: 1000, currency: item.currency },
                  incurredAt: item.incurredAt,
                  url: randUrl(),
                })),
              },
            },
            collectiveAdmin,
          );
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.match(/cannot change the amount of a paid card charge/i);
          await expense.reload();
          expect(expense.amount).to.equal(2000);
        });

        it('requires 2FA on a paid manually-created charge when the account policy demands it', async () => {
          // The 2FA skip from #8601 is scoped to charges that came from a real card transaction
          // (`VirtualCardId`), so a manually created charge must not inherit it.
          const policyAdmin = await fakeUser();
          const policyCollective = await fakeCollective({
            admin: policyAdmin,
            currency: 'USD',
            data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } },
          });
          const expense = await fakeExpense({
            data: { isManualVirtualCardCharge: true },
            status: expenseStatus.PAID,
            type: expenseTypes.CHARGE,
            amount: 2000,
            CollectiveId: policyCollective.id,
            UserId: policyAdmin.id,
            items: [{ amount: 2000, description: 'Card charge', url: null }],
          });

          const result = await graphqlQueryV2(
            editExpenseMutation,
            { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), description: 'Renamed' } },
            policyAdmin,
          );
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal('Two factor authentication must be configured');
          await expense.reload();
          expect(expense.description).to.not.equal('Renamed');
        });

        it('does not require 2FA on a paid virtual card charge', async () => {
          // #8601: charges generated from real card transactions keep the 2FA skip.
          const policyAdmin = await fakeUser();
          const policyCollective = await fakeCollective({
            admin: policyAdmin,
            currency: 'USD',
            data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } },
          });
          const virtualCard = await fakeVirtualCard();
          const expense = await fakeExpense({
            data: { missingDetails: true },
            status: expenseStatus.PAID,
            type: expenseTypes.CHARGE,
            VirtualCardId: virtualCard.id,
            amount: 2000,
            CollectiveId: policyCollective.id,
            UserId: policyAdmin.id,
            items: [{ amount: 2000, description: 'Card charge', url: null }],
          });

          const result = await graphqlQueryV2(
            editExpenseMutation,
            { expense: attachReceiptsPayload(expense, randUrl()) },
            policyAdmin,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
        });
      });
    });
  });

  describe('platform-generated expense permissions (PLATFORM_BILLING, SETTLEMENT)', () => {
    let platform: Collective | null, platformAdmin: User, billedHost: Collective, billedHostAdmin: User;

    before(async () => {
      await resetTestDB();
      platform = await getOrCreatePlatformAccount();
      platformAdmin = await fakeUser();
      await platform.addUserWithRole(platformAdmin, 'ADMIN');
      await platformAdmin.populateRoles();
      billedHostAdmin = await fakeUser();
      billedHost = await fakeActiveHost({ admin: billedHostAdmin.collective });
      await billedHostAdmin.populateRoles();
    });

    const createPlatformExpense = async ({
      type,
      status = 'APPROVED',
      amount = 170323,
    }: { type?: ExpenseTypes; status?: string; amount?: number } = {}) => {
      return fakeExpense({
        type,
        status,
        amount,
        CollectiveId: billedHost.id,
        FromCollectiveId: platform!.id,
        items: [{ amount, description: 'Base subscription Pro 200' }],
      });
    };

    const itemAmountUpdate = (expense: Expense, amount: number) => ({
      id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
      items: expense.items!.map(item => ({
        id: idEncode(item.id, IDENTIFIER_TYPES.EXPENSE_ITEM),
        amount,
        description: item.description,
        incurredAt: item.incurredAt,
      })),
    });

    [ExpenseTypes.PLATFORM_BILLING, ExpenseTypes.SETTLEMENT].forEach(type => {
      it(`${type}: billed host cannot reduce the amount`, async () => {
        const expense = await createPlatformExpense({ type });
        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: itemAmountUpdate(expense, 100000) },
          billedHostAdmin,
        );
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/don't have permission to edit this expense/i);
        await expense.reload();
        expect(expense.amount).to.equal(170323);
        expect(expense.status).to.equal('APPROVED');
      });

      it(`${type}: billed host cannot change the title`, async () => {
        const expense = await createPlatformExpense({ type });
        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), description: 'Pay' } },
          billedHostAdmin,
        );
        expect(result.errors).to.exist;
        await expense.reload();
        expect(expense.description).to.not.equal('Pay');
        expect(expense.status).to.equal('APPROVED');
      });

      if (type === 'PLATFORM_BILLING') {
        it(`${type}: billed host cannot approve a pending bill`, async () => {
          const expense = await createPlatformExpense({ type, status: 'PENDING' });
          const result = await graphqlQueryV2(
            processExpenseMutation,
            { expenseId: expense.id, action: 'APPROVE' },
            billedHostAdmin,
          );
          expect(result.errors).to.exist;
          expect(result.errors![0].extensions.code).to.equal('MINIMAL_CONDITION_NOT_MET');
          await expense.reload();
          expect(expense.status).to.equal('PENDING');
        });
      } else {
        it(`${type}: billed host can approve a pending bill`, async () => {
          const expense = await createPlatformExpense({ type, status: 'PENDING' });
          const result = await graphqlQueryV2(
            processExpenseMutation,
            { expenseId: expense.id, action: 'APPROVE' },
            billedHostAdmin,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.processExpense.status).to.eq('APPROVED');
        });
      }

      it(`${type}: platform admin can reduce the amount (status returns to PENDING)`, async () => {
        const expense = await createPlatformExpense({ type });
        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: itemAmountUpdate(expense, 100000) },
          platformAdmin,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.amount).to.equal(100000);
        expect(result.data.editExpense.status).to.equal('PENDING');
      });

      it(`${type}: platform admin can switch the payout method without sending it back to PENDING`, async () => {
        const stripePayoutMethod = await fakePayoutMethod({
          CollectiveId: platform!.id,
          type: PayoutMethodTypes.STRIPE,
          isSaved: true,
        });
        const bankPayoutMethod = await fakePayoutMethod({
          CollectiveId: platform!.id,
          type: PayoutMethodTypes.BANK_ACCOUNT,
          isSaved: true,
          data: { currency: 'USD' },
        });
        const expense = await createPlatformExpense({ type });
        await expense.update({ PayoutMethodId: stripePayoutMethod.id });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          {
            expense: {
              id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE),
              payoutMethod: { id: idEncode(bankPayoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD) },
            },
          },
          platformAdmin,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.editExpense.status).to.equal('APPROVED');
        await expense.reload();
        expect(expense.PayoutMethodId).to.equal(bankPayoutMethod.id);
      });

      it(`${type}: platform admin can approve a pending bill`, async () => {
        const expense = await createPlatformExpense({ type, status: 'PENDING', amount: 100000 });
        const result = await graphqlQueryV2(
          processExpenseMutation,
          { expenseId: expense.id, action: 'APPROVE' },
          platformAdmin,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.processExpense.status).to.eq('APPROVED');
      });

      if (type === 'PLATFORM_BILLING') {
        it(`${type}: billed host cannot complete the edit-then-approve attack`, async () => {
          const expense = await createPlatformExpense({ type });
          const editResult = await graphqlQueryV2(
            editExpenseMutation,
            { expense: itemAmountUpdate(expense, 100000) },
            billedHostAdmin,
          );
          expect(editResult.errors).to.exist;

          await expense.update({ status: 'PENDING' });
          const approveResult = await graphqlQueryV2(
            processExpenseMutation,
            { expenseId: expense.id, action: 'APPROVE' },
            billedHostAdmin,
          );
          expect(approveResult.errors).to.exist;
          await expense.reload();
          expect(expense.status).to.equal('PENDING');
          expect(expense.amount).to.equal(170323);
        });
      } else {
        it(`${type}: billed host cannot reduce the amount but can approve after reverting to PENDING`, async () => {
          const expense = await createPlatformExpense({ type });
          const editResult = await graphqlQueryV2(
            editExpenseMutation,
            { expense: itemAmountUpdate(expense, 100000) },
            billedHostAdmin,
          );
          expect(editResult.errors).to.exist;

          await expense.update({ status: 'PENDING' });
          const approveResult = await graphqlQueryV2(
            processExpenseMutation,
            { expenseId: expense.id, action: 'APPROVE' },
            billedHostAdmin,
          );
          expect(approveResult.errors).to.not.exist;
          await expense.reload();
          expect(expense.status).to.equal('APPROVED');
          expect(expense.amount).to.equal(170323);
        });
      }
    });

    it('still lets the billed host admin edit a regular receipt amount', async () => {
      const expense = await fakeExpense({
        type: 'RECEIPT',
        status: 'APPROVED',
        amount: 170323,
        CollectiveId: billedHost.id,
        items: [{ amount: 170323, description: 'Regular receipt' }],
      });
      const result = await graphqlQueryV2(
        editExpenseMutation,
        { expense: itemAmountUpdate(expense, 100000) },
        billedHostAdmin,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.editExpense.amount).to.equal(100000);
      expect(result.data.editExpense.status).to.equal('PENDING');
    });
  });

  describe('deleteExpense', () => {
    const prepareGQLParams = (expense: Expense) => ({
      expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE) },
    });

    describe('can delete rejected expenses', () => {
      it('if owner', async () => {
        const expense = await fakeExpense({ status: expenseStatus.REJECTED });
        const result = await graphqlQueryV2(deleteExpenseMutation, prepareGQLParams(expense), expense.User);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        expect(result.data.deleteExpense.legacyId).to.eq(expense.id);
        await expense.reload({ paranoid: false });
        expect(expense.deletedAt).to.exist;

        const activity = (await models.Activity.findOne({
          where: { ExpenseId: expense.id, type: activities.COLLECTIVE_EXPENSE_DELETED },
        }))!;
        expect(activity).to.exist;
        expect(activity.UserId).to.eq(expense.User!.id);
        expect(activity.CollectiveId).to.eq(expense.CollectiveId);
        expect(activity.data.expense.id).to.eq(expense.id);
      });

      it('if collective admin', async () => {
        const collectiveAdminUser = await fakeUser();
        const collective = await fakeCollective({ admin: collectiveAdminUser.collective });
        const expense = await fakeExpense({ status: expenseStatus.REJECTED, CollectiveId: collective.id });
        const result = await graphqlQueryV2(deleteExpenseMutation, prepareGQLParams(expense), collectiveAdminUser);

        expect(result.data.deleteExpense.legacyId).to.eq(expense.id);
        await expense.reload({ paranoid: false });
        expect(expense.deletedAt).to.exist;
      });

      it('if host admin', async () => {
        const hostAdminUser = await fakeUser();
        const host = await fakeCollective({ admin: hostAdminUser.collective });
        const collective = await fakeCollective({ HostCollectiveId: host.id });
        const expense = await fakeExpense({ status: expenseStatus.REJECTED, CollectiveId: collective.id });
        const result = await graphqlQueryV2(deleteExpenseMutation, prepareGQLParams(expense), hostAdminUser);

        expect(result.data.deleteExpense.legacyId).to.eq(expense.id);
        await expense.reload({ paranoid: false });
        expect(expense.deletedAt).to.exist;

        const activity = (await models.Activity.findOne({
          where: { ExpenseId: expense.id, type: activities.COLLECTIVE_EXPENSE_DELETED },
        }))!;
        expect(activity).to.exist;
        expect(activity.UserId).to.eq(hostAdminUser.id);
        expect(activity.HostCollectiveId).to.eq(host.id);
      });

      it('accepts publicId in ExpenseReferenceInput', async () => {
        const expense = await fakeExpense({ status: expenseStatus.REJECTED });
        const publicId = `${EntityShortIdPrefix.Expense}_${expense.id}`;
        await expense.update({ publicId } as Parameters<typeof expense.update>[0]);

        const result = await graphqlQueryV2(deleteExpenseMutation, { expense: { id: publicId } }, expense.User);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.deleteExpense.legacyId).to.eq(expense.id);

        await expense.reload({ paranoid: false });
        expect(expense.deletedAt).to.exist;
      });
    });

    describe('cannot delete', () => {
      it('if not logged in as author, admin or host', async () => {
        const randomUser = await fakeUser();
        const collective = await fakeCollective();
        const expense = await fakeExpense({ status: expenseStatus.REJECTED, CollectiveId: collective.id });
        const result = await graphqlQueryV2(deleteExpenseMutation, prepareGQLParams(expense), randomUser);

        await expense.reload({ paranoid: false });
        expect(expense.deletedAt).to.not.exist;
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq(
          "You don't have permission to delete this expense or it needs to be rejected before being deleted",
        );
      });

      it('if backer', async () => {
        const collectiveBackerUser = await fakeUser();
        const collective = await fakeCollective();
        await collective.addUserWithRole(collectiveBackerUser, 'BACKER');
        const expense = await fakeExpense({ status: expenseStatus.REJECTED, CollectiveId: collective.id });
        const result = await graphqlQueryV2(deleteExpenseMutation, prepareGQLParams(expense), collectiveBackerUser);

        await expense.reload({ paranoid: false });
        expect(expense.deletedAt).to.not.exist;
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq(
          "You don't have permission to delete this expense or it needs to be rejected before being deleted",
        );
      });

      it('if unauthenticated', async () => {
        const expense = await fakeExpense({ status: expenseStatus.REJECTED });
        const result = await graphqlQueryV2(deleteExpenseMutation, prepareGQLParams(expense));

        await expense.reload({ paranoid: false });
        expect(expense.deletedAt).to.not.exist;
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.equal('Unauthorized');
      });

      it('if not rejected', async () => {
        const expense = await fakeExpense({ status: expenseStatus.APPROVED });
        const result = await graphqlQueryV2(deleteExpenseMutation, prepareGQLParams(expense), expense.User);

        await expense.reload({ paranoid: false });
        expect(expense.deletedAt).to.not.exist;
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq(
          "You don't have permission to delete this expense or it needs to be rejected before being deleted",
        );
      });
    });

    describe('2FA', () => {
      it('fails if required by the collective and not provided', async () => {
        const collectiveAdminUser = await fakeUser();
        const collective = await fakeCollective({
          admin: collectiveAdminUser,
          data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } },
        });
        const expense = await fakeExpense({ status: 'REJECTED', CollectiveId: collective.id });
        const result = await graphqlQueryV2(deleteExpenseMutation, prepareGQLParams(expense), collectiveAdminUser);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal('Two factor authentication must be configured');
      });

      it('fails if required by the host and not provided', async () => {
        const hostAdminUser = await fakeUser();
        const host = await fakeHost({ admin: hostAdminUser, data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } } });
        const collective = await fakeCollective({ admin: hostAdminUser, HostCollectiveId: host.id });
        const expense = await fakeExpense({ status: 'REJECTED', CollectiveId: collective.id });
        const result = await graphqlQueryV2(deleteExpenseMutation, prepareGQLParams(expense), hostAdminUser);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal('Two factor authentication must be configured');
      });

      it("doesn't ask if only admin of the collective, and 2FA is enforced on the host", async () => {
        const host = await fakeHost({ data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } } });
        const collectiveAdminUser = await fakeUser();
        const collective = await fakeCollective({ admin: collectiveAdminUser, HostCollectiveId: host.id });
        const expense = await fakeExpense({ status: 'REJECTED', CollectiveId: collective.id });
        const result = await graphqlQueryV2(deleteExpenseMutation, prepareGQLParams(expense), collectiveAdminUser);
        expect(result.errors).to.not.exist;
      });

      it("doesn't ask for the payee, even if enforced by the host AND collective", async () => {
        const host = await fakeCollective({ data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } } });
        const collective = await fakeCollective({
          HostCollectiveId: host.id,
          data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } },
        });
        const expense = await fakeExpense({ status: 'REJECTED', CollectiveId: collective.id });
        const result = await graphqlQueryV2(deleteExpenseMutation, prepareGQLParams(expense), expense.User);
        expect(result.errors).to.not.exist;
      });
    });

    it('deletes the expense and all associated data', async () => {
      // Some random data to make sure it stays untouched
      const randomComment = await fakeComment();
      const randomExpenseItem = await fakeExpenseItem();
      const randomExpenseAttachedFile = await fakeExpenseAttachedFile();
      const randomExpense = await fakeExpense();
      const randomRecurringExpense = await fakeRecurringExpense();
      const randomUploadedFile = await fakeUploadedFile();
      const randomTransactionsImportRow = await fakeTransactionsImportRow();

      // The actual expense to delete
      const recurringExpense = await fakeRecurringExpense();
      const invoiceFile = await fakeUploadedFile({ kind: 'EXPENSE_INVOICE' });
      const expense = await fakeExpense({
        status: expenseStatus.REJECTED,
        InvoiceFileId: invoiceFile.id,
        RecurringExpenseId: recurringExpense.id,
      });
      const item = await fakeExpenseItem({ ExpenseId: expense.id });
      const attachedFile = await fakeExpenseAttachedFile({ ExpenseId: expense.id });
      const transactionsImportRow = await fakeTransactionsImportRow({ ExpenseId: expense.id });
      const comment = await fakeComment({ ExpenseId: expense.id });

      const result = await graphqlQueryV2(deleteExpenseMutation, prepareGQLParams(expense), expense.User);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      // Ensure other data is untouched
      expect((await randomComment.reload()).deletedAt).to.not.exist;
      expect((await randomExpenseItem.reload()).deletedAt).to.not.exist;
      expect((await randomExpenseAttachedFile.reload()).get('deletedAt')).to.not.exist;
      expect((await randomExpense.reload()).deletedAt).to.not.exist;
      expect((await randomRecurringExpense.reload()).deletedAt).to.not.exist;
      expect((await randomUploadedFile.reload()).deletedAt).to.not.exist;
      expect((await randomTransactionsImportRow.reload()).deletedAt).to.not.exist;

      // Check deleted
      expect(result.data.deleteExpense.legacyId).to.eq(expense.id);
      expect((await expense.reload({ paranoid: false })).deletedAt).to.exist;
      expect((await recurringExpense.reload({ paranoid: false })).deletedAt).to.exist;
      expect((await invoiceFile.reload({ paranoid: false })).deletedAt).to.exist;
      expect((await item.reload({ paranoid: false })).deletedAt).to.exist;
      expect((await comment.reload({ paranoid: false })).deletedAt).to.exist;
      expect((await attachedFile.reload({ paranoid: false })).get('deletedAt')).to.not.exist; // This model doesn't support soft-delete, so we don't touch it
      expect((await transactionsImportRow.reload({ paranoid: false })).ExpenseId).to.be.null;
    });
  });

  describe('expenses of private accounts', () => {
    const NOT_ALLOWED_MESSAGE = 'You are not allowed to see this expense.';
    let collectiveAdmin: User, privateCollective: Collective;

    const editExpense = (expense, values, user) =>
      graphqlQueryV2(
        editExpenseMutation,
        { expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE), ...values } },
        user,
      );

    before(async () => {
      collectiveAdmin = await fakeUser();
      const privateHost = await fakeActiveHost({ isPrivate: true });
      privateCollective = await fakeCollective({
        HostCollectiveId: privateHost.id,
        isPrivate: true,
        approvedAt: new Date(),
        admin: collectiveAdmin,
      });
    });

    it('are only returned by processExpense and editExpense to people who can see them', async () => {
      const otherUser = await fakeUser();
      const actions = [
        { status: 'PENDING', action: 'UNAPPROVE', user: otherUser },
        { status: 'APPROVED', action: 'APPROVE', user: otherUser },
        { status: 'REJECTED', action: 'REJECT', user: otherUser },
        { status: 'INVITE_DECLINED', action: 'DECLINE_INVITED_EXPENSE', user: null },
      ];
      for (const { status, action, user } of actions) {
        const expense = await fakeExpense({ status, CollectiveId: privateCollective.id });
        const mutationParams = { expenseId: expense.id, action, draftKey: 'any-key' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, user);
        expect(result.errors, action).to.exist;
        expect(result.errors![0].message).to.eq(NOT_ALLOWED_MESSAGE);
        expect(result.data).to.not.exist;
      }

      const expense = await fakeExpense({ status: 'PENDING', CollectiveId: privateCollective.id });
      const result = await editExpense(expense, {}, otherUser);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq(NOT_ALLOWED_MESSAGE);
      expect(result.data).to.not.exist;
    });

    it('can be edited by their submitter and approved by the admins of the account', async () => {
      const expense = await fakeExpense({ status: 'PENDING', CollectiveId: privateCollective.id });
      const editResult = await editExpense(expense, { description: 'New description' }, expense.User);
      editResult.errors && console.error(editResult.errors);
      expect(editResult.errors).to.not.exist;
      expect(editResult.data.editExpense.description).to.eq('New description');

      const approveParams = { expenseId: expense.id, action: 'APPROVE' };
      const approveResult = await graphqlQueryV2(processExpenseMutation, approveParams, collectiveAdmin);
      approveResult.errors && console.error(approveResult.errors);
      expect(approveResult.errors).to.not.exist;
      expect(approveResult.data.processExpense.status).to.eq('APPROVED');
    });

    it('can be declined by the invited payee, with an account or with the draft key', async () => {
      const invitedUser = await fakeUser();
      const invitations = [
        { payee: invitedUser.collective!.minimal, user: invitedUser, draftKey: undefined },
        { payee: { email: randEmail() }, user: null, draftKey: 'fake-key' },
      ];
      for (const { payee, user, draftKey } of invitations) {
        const draft = await fakeExpense({
          status: 'DRAFT',
          CollectiveId: privateCollective.id,
          data: { draftKey: 'fake-key', payee },
        });
        const mutationParams = { expenseId: draft.id, action: 'DECLINE_INVITED_EXPENSE', draftKey };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, user);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.processExpense.status).to.eq('INVITE_DECLINED');
      }
    });
  });

  describe('moveExpense', () => {
    const moveExpenseMutation = gql`
      mutation MoveExpense($expense: ExpenseReferenceInput!, $destinationAccount: AccountReferenceInput!) {
        moveExpense(expense: $expense, destinationAccount: $destinationAccount) {
          id
          legacyId
          status
          account {
            id
            name
            slug
          }
        }
      }
    `;

    it('needs to be authenticated', async () => {
      const expense = await fakeExpense({ status: 'PENDING' });
      const destinationCollective = await fakeCollective();
      const mutationParams = {
        expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE) },
        destinationAccount: { legacyId: destinationCollective.id },
      };

      const result = await graphqlQueryV2(moveExpenseMutation, mutationParams);
      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Unauthorized');
    });

    it('fails if user is not authorized to move expense', async () => {
      const randomUser = await fakeUser();
      const expense = await fakeExpense({ status: 'PENDING' });
      const destinationCollective = await fakeCollective();
      const mutationParams = {
        expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE) },
        destinationAccount: { legacyId: destinationCollective.id },
      };

      const result = await graphqlQueryV2(moveExpenseMutation, mutationParams, randomUser);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('You do not have permission to move this expense');
    });

    it('fails if destination is the same as current account', async () => {
      const expense = await fakeExpense({ status: 'PENDING' });
      const mutationParams = {
        expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE) },
        destinationAccount: { legacyId: expense.CollectiveId },
      };

      const result = await graphqlQueryV2(moveExpenseMutation, mutationParams, expense.User);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('The expense is already on this account');
    });

    it('fails if destination is not part of the same collective', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeHost({ admin: hostAdmin });
      const collective1 = await fakeCollective({ HostCollectiveId: host.id });
      const expense = await fakeExpense({ CollectiveId: collective1.id, status: 'APPROVED' });

      // Create a different collective with different parent
      const otherHost = await fakeHost();
      const collective2 = await fakeCollective({ HostCollectiveId: otherHost.id });

      const mutationParams = {
        expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE) },
        destinationAccount: { legacyId: collective2.id },
      };

      const result = await graphqlQueryV2(moveExpenseMutation, mutationParams, hostAdmin);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('You can only move expenses within the same collective');
    });

    it('allows expense owner to move PENDING expense', async () => {
      // Create parent collective and project
      const parentCollective = await fakeCollective();
      const project = await fakeCollective({
        ParentCollectiveId: parentCollective.id,
        type: CollectiveType.PROJECT,
      });

      // Create a PENDING expense as a user
      const expenseOwner = await fakeUser();
      const expense = await fakeExpense({
        CollectiveId: parentCollective.id,
        status: 'PENDING',
        UserId: expenseOwner.id,
        FromCollectiveId: expenseOwner.CollectiveId,
      });

      // Move expense to the project (as expense owner)
      const mutationParams = {
        expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE) },
        destinationAccount: { legacyId: project.id },
      };

      const result = await graphqlQueryV2(moveExpenseMutation, mutationParams, expenseOwner);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.moveExpense.account.id).to.equal(idEncode(project.id, 'account'));

      // Verify expense got moved
      await expense.reload();
      expect(expense.CollectiveId).to.equal(project.id);
    });

    it('allows collective admin to move PENDING expense', async () => {
      const collectiveAdmin = await fakeUser();

      // Create a collective with a project, and make collectiveAdmin an admin
      const parentCollective = await fakeCollective({
        admin: collectiveAdmin.collective,
      });
      const project = await fakeCollective({
        ParentCollectiveId: parentCollective.id,
        type: CollectiveType.PROJECT,
      });

      // Create a PENDING expense on the parent collective
      const expense = await fakeExpense({ CollectiveId: parentCollective.id, status: 'PENDING' });

      const mutationParams = {
        expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE) },
        destinationAccount: { legacyId: project.id },
      };

      const result = await graphqlQueryV2(moveExpenseMutation, mutationParams, collectiveAdmin);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.moveExpense.account.id).to.equal(idEncode(project.id, 'account'));

      // Verify expense got moved
      await expense.reload();
      expect(expense.CollectiveId).to.equal(project.id);
    });

    it('allows host admin to move APPROVED expense', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeHost({ admin: hostAdmin });

      // Create a collective with a project
      const parentCollective = await fakeCollective({ HostCollectiveId: host.id });
      const project = await fakeCollective({
        HostCollectiveId: host.id,
        ParentCollectiveId: parentCollective.id,
        type: CollectiveType.PROJECT,
      });

      // Create an APPROVED expense attached to the parent collective
      const expense = await fakeExpense({ CollectiveId: parentCollective.id, status: 'APPROVED' });

      // Move expense to the project
      const mutationParams = {
        expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE) },
        destinationAccount: { legacyId: project.id },
      };

      const result = await graphqlQueryV2(moveExpenseMutation, mutationParams, hostAdmin);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.moveExpense.account.id).to.equal(idEncode(project.id, 'account'));

      // Verify expense got moved
      await expense.reload();
      expect(expense.CollectiveId).to.equal(project.id);
    });

    it('allows expense owner to move INCOMPLETE expense', async () => {
      // Create parent collective and project
      const hostAdmin = await fakeUser();
      const host = await fakeHost({ admin: hostAdmin });
      const parentCollective = await fakeCollective({ HostCollectiveId: host.id });
      const project = await fakeCollective({
        HostCollectiveId: host.id,
        ParentCollectiveId: parentCollective.id,
        type: CollectiveType.PROJECT,
      });

      // Create an INCOMPLETE expense as a user
      const expenseOwner = await fakeUser();
      const expense = await fakeExpense({
        CollectiveId: parentCollective.id,
        status: 'INCOMPLETE',
        UserId: expenseOwner.id,
        FromCollectiveId: expenseOwner.CollectiveId,
      });

      // Move expense to the project (as expense owner)
      const mutationParams = {
        expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE) },
        destinationAccount: { legacyId: project.id },
      };

      const result = await graphqlQueryV2(moveExpenseMutation, mutationParams, expenseOwner);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.moveExpense.account.id).to.equal(idEncode(project.id, 'account'));

      // Verify expense got moved
      await expense.reload();
      expect(expense.CollectiveId).to.equal(project.id);
    });

    it('goes back to PENDING when someone other than a host admin moves an INCOMPLETE expense', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeHost({ admin: hostAdmin });
      const parentCollective = await fakeCollective({ HostCollectiveId: host.id });
      const project = await fakeProject({ ParentCollectiveId: parentCollective.id, HostCollectiveId: host.id });
      const moveIncompleteExpense = async (getUser: (expense: Expense) => User) => {
        const expense = await fakeExpense({ CollectiveId: parentCollective.id, status: 'INCOMPLETE' });
        const mutationParams = {
          expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE) },
          destinationAccount: { legacyId: project.id },
        };
        const result = await graphqlQueryV2(moveExpenseMutation, mutationParams, getUser(expense));
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await expense.reload();
        expect(expense.CollectiveId).to.equal(project.id);
        expect(result.data.moveExpense.status).to.equal(expense.status);
        return expense;
      };

      // The project has to approve the expense
      const expenseMovedByOwner = await moveIncompleteExpense(expense => expense.User!);
      expect(expenseMovedByOwner.status).to.equal('PENDING');
      const editResult = await graphqlQueryV2(
        editExpenseMutation,
        { expense: { id: idEncode(expenseMovedByOwner.id, IDENTIFIER_TYPES.EXPENSE), description: 'Completed' } },
        expenseMovedByOwner.User,
      );
      editResult.errors && console.error(editResult.errors);
      expect(editResult.errors).to.not.exist;
      expect(editResult.data.editExpense.status).to.equal('PENDING');

      const expenseMovedByHost = await moveIncompleteExpense(() => hostAdmin);
      expect(expenseMovedByHost.status).to.equal('INCOMPLETE');
    });

    it('does not allow collective admin to move APPROVED expense', async () => {
      const collectiveAdmin = await fakeUser();
      const host = await fakeHost();

      // Create a collective with a project, and make collectiveAdmin an admin
      const parentCollective = await fakeCollective({
        admin: collectiveAdmin.collective,
        HostCollectiveId: host.id,
      });
      const project = await fakeCollective({
        HostCollectiveId: host.id,
        ParentCollectiveId: parentCollective.id,
        type: CollectiveType.PROJECT,
      });

      // Create an APPROVED expense
      const expense = await fakeExpense({ CollectiveId: parentCollective.id, status: 'APPROVED' });

      const mutationParams = {
        expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE) },
        destinationAccount: { legacyId: project.id },
      };

      const result = await graphqlQueryV2(moveExpenseMutation, mutationParams, collectiveAdmin);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('You do not have permission to move this expense');
    });

    it('does not allow expense owner to move APPROVED expense', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeHost({ admin: hostAdmin });

      // Create a collective with a project
      const parentCollective = await fakeCollective({ HostCollectiveId: host.id });
      const project = await fakeCollective({
        HostCollectiveId: host.id,
        ParentCollectiveId: parentCollective.id,
        type: CollectiveType.PROJECT,
      });

      // Create an APPROVED expense owned by a user
      const expenseOwner = await fakeUser();
      const expense = await fakeExpense({
        CollectiveId: parentCollective.id,
        status: 'APPROVED',
        UserId: expenseOwner.id,
        FromCollectiveId: expenseOwner.CollectiveId,
      });

      // Try to move expense to the project (as expense owner)
      const mutationParams = {
        expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE) },
        destinationAccount: { legacyId: project.id },
      };

      const result = await graphqlQueryV2(moveExpenseMutation, mutationParams, expenseOwner);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('You do not have permission to move this expense');
    });

    it('does not allow moving expense with unsupported status (like PAID)', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeHost({ admin: hostAdmin });

      // Create a collective with a project
      const parentCollective = await fakeCollective({ HostCollectiveId: host.id });
      const project = await fakeCollective({
        HostCollectiveId: host.id,
        ParentCollectiveId: parentCollective.id,
        type: CollectiveType.PROJECT,
      });

      // Create a PAID expense
      const expense = await fakeExpense({ CollectiveId: parentCollective.id, status: 'PAID' });

      // Try to move expense to the project (as host admin)
      const mutationParams = {
        expense: { id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE) },
        destinationAccount: { legacyId: project.id },
      };

      const result = await graphqlQueryV2(moveExpenseMutation, mutationParams, hostAdmin);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('You do not have permission to move this expense');
    });
  });

  describe('processExpense', () => {
    let collective: Collective, host: Collective, collectiveAdmin: User, hostAdmin: User;

    before(async () => {
      await resetTestDB();
      await seedDefaultVendors();
      hostAdmin = await fakeUser();
      collectiveAdmin = await fakeUser();
      host = await fakeActiveHost({
        name: 'OSC',
        admin: hostAdmin.collective,
        currency: 'USD',
        settings: { features: { paypalPayouts: true } },
      });
      await fakePlatformSubscription({
        CollectiveId: host.id,
        plan: { features: { [FEATURE.PAYPAL_PAYOUTS]: true, [FEATURE.TRANSFERWISE]: true } },
      });
      collective = await fakeCollective({
        name: 'Babel',
        HostCollectiveId: host.id,
        admin: collectiveAdmin,
        currency: 'USD',
      });
      await hostAdmin.populateRoles();
      await fakeConnectedAccount({
        CollectiveId: host.id,
        service: 'transferwise',
        token: 'faketoken',
        data: { type: 'business', id: 0 },
      });
    });

    describe('APPROVE', () => {
      let sandbox: SinonSandbox, emailSendMessageSpy: SinonSpy;

      beforeEach(() => {
        sandbox = createSandbox();
        emailSendMessageSpy = sandbox.spy(emailLib, 'sendMessage');
      });

      afterEach(() => {
        emailSendMessageSpy.restore();
        sandbox.restore();
      });

      it('Needs to be authenticated', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'PENDING' });
        const mutationParams = { expenseId: expense.id, action: 'APPROVE' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams);
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.equal('Unauthorized');
      });

      it('User cannot approve their own expenses', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'PENDING' });
        const mutationParams = { expenseId: expense.id, action: 'APPROVE' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, expense.User);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('You do not have the necessary permissions to perform this action');
        expect(result.errors![0].extensions.code).to.equal('MINIMAL_CONDITION_NOT_MET');
      });

      it('Approves the expense', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'PENDING' });
        const mutationParams = { expenseId: expense.id, action: 'APPROVE' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, collectiveAdmin);
        expect(result.data.processExpense.status).to.eq('APPROVED');

        // Send emails to host admin and author
        await waitForCondition(() => emailSendMessageSpy.callCount === 2);
        expect(emailSendMessageSpy.callCount).to.equal(2);
        expect(emailSendMessageSpy.firstCall.args[0]).to.equal(expense.User!.email);
        expect(emailSendMessageSpy.firstCall.args[1]).to.contain('Your expense');
        expect(emailSendMessageSpy.firstCall.args[1]).to.contain('has been approved');
        expect(emailSendMessageSpy.secondCall.args[0]).to.equal(hostAdmin.email);
        expect(emailSendMessageSpy.secondCall.args[1]).to.contain('New expense approved');
      });

      it('Fails if the collective is archived', async () => {
        const archivedCollective = await fakeCollective({
          isActive: false,
          HostCollectiveId: host.id,
          admin: collectiveAdmin,
        });
        const expense = await fakeExpense({ CollectiveId: archivedCollective.id, status: 'PENDING' });
        const mutationParams = { expenseId: expense.id, action: 'APPROVE' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, collectiveAdmin);

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('Cannot approve an expense for an archived account');
        expect(result.errors![0].extensions.code).to.equal('MINIMAL_CONDITION_NOT_MET');
      });

      it('Expense needs to be pending', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'PAID' });
        const mutationParams = { expenseId: expense.id, action: 'APPROVE' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, collectiveAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('Can not approve expense in current status (PAID)');
      });

      it("Doesn't crash for already-approved expenses", async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'APPROVED' });
        const mutationParams = { expenseId: expense.id, action: 'APPROVE' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, collectiveAdmin);
        expect(result.data.processExpense.status).to.eq('APPROVED');
      });
    });

    describe('UNAPPROVE', () => {
      it('Needs to be authenticated', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'APPROVED' });
        const mutationParams = { expenseId: expense.id, action: 'UNAPPROVE' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams);
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.equal('Unauthorized');
      });

      it('User cannot unapprove their own expenses', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'APPROVED' });
        const mutationParams = { expenseId: expense.id, action: 'UNAPPROVE' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, expense.User);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('You do not have the necessary permissions to perform this action');
      });

      it('Unapproves the expense', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'APPROVED' });
        const mutationParams = { expenseId: expense.id, action: 'UNAPPROVE' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, collectiveAdmin);
        expect(result.data.processExpense.status).to.eq('PENDING');
      });

      it('Expense needs to be approved', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'PAID' });
        const mutationParams = { expenseId: expense.id, action: 'UNAPPROVE' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, collectiveAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('Can not unapprove expense in current status (PAID)');
      });

      it("Doesn't crash for already-pending expenses", async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'PENDING' });
        const mutationParams = { expenseId: expense.id, action: 'UNAPPROVE' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, collectiveAdmin);
        expect(result.data.processExpense.status).to.eq('PENDING');
      });

      it('Keeps the hold, which belongs to the host', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'APPROVED', onHold: true });
        const mutationParams = { expenseId: expense.id, action: 'UNAPPROVE' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, collectiveAdmin);
        expect(result.errors).to.not.exist;
        expect(result.data.processExpense.status).to.eq('PENDING');
        await expense.reload();
        expect(expense.onHold).to.be.true;
      });
    });

    describe('REJECT', () => {
      it('Needs to be authenticated', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'PENDING' });
        const mutationParams = { expenseId: expense.id, action: 'REJECT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams);
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.equal('Unauthorized');
      });

      it('User cannot reject their own expenses', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'PENDING' });
        const mutationParams = { expenseId: expense.id, action: 'REJECT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, expense.User);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('You do not have the necessary permissions to perform this action');
      });

      it('Rejects the expense', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'PENDING' });
        const mutationParams = { expenseId: expense.id, action: 'REJECT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, collectiveAdmin);
        expect(result.data.processExpense.status).to.eq('REJECTED');
      });

      it('Expense needs to be pending', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'PAID' });
        const mutationParams = { expenseId: expense.id, action: 'REJECT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, collectiveAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('Can not reject expense in current status (PAID)');
      });

      it("Doesn't crash for already-rejected expenses", async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'REJECTED' });
        const mutationParams = { expenseId: expense.id, action: 'REJECT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, collectiveAdmin);
        expect(result.data.processExpense.status).to.eq('REJECTED');
      });

      it('Releases the hold', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'PENDING', onHold: true });
        const mutationParams = { expenseId: expense.id, action: 'REJECT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, collectiveAdmin);
        expect(result.errors).to.not.exist;
        expect(result.data.processExpense.status).to.eq('REJECTED');
        await expense.reload();
        expect(expense.onHold).to.be.false;
      });
    });

    describe('PAY', () => {
      let sandbox: SinonSandbox, emailSendMessageSpy: SinonSpy;

      beforeEach(() => {
        sandbox = createSandbox();
        emailSendMessageSpy = sandbox.spy(emailLib, 'sendMessage');
        sandbox
          .stub(config, 'ledger')
          .value({ ...config.ledger, separatePaymentProcessorFees: true, separateTaxes: true });
      });

      afterEach(() => {
        emailSendMessageSpy.restore();
        sandbox.restore();
      });

      /** Runs `fn` with `data` merged into the paying host's data */
      const withHostData = async <T>(data: Collective['data'], fn: () => Promise<T>): Promise<T> => {
        const initialData = host.data;
        await host.update({ data: { ...initialData, ...data } });
        try {
          return await fn();
        } finally {
          await host.update({ data: initialData });
        }
      };

      it('Needs to be authenticated', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'APPROVED' });
        const mutationParams = { expenseId: expense.id, action: 'PAY' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams);
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.equal('Unauthorized');
      });

      it('User cannot pay their own expenses', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'APPROVED' });
        const mutationParams = { expenseId: expense.id, action: 'PAY' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, expense.User);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq("You don't have permission to pay this expense");
      });

      it('Collective admins cannot pay expenses', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'APPROVED' });
        const mutationParams = { expenseId: expense.id, action: 'PAY' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, collectiveAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq("You don't have permission to pay this expense");
      });

      it('rejects a non-pre-authorized personal token when the host does not require 2FA payouts', async () => {
        const tokenUser = await fakeUser({ twoFactorAuthToken: '12345' });
        const tokenHost = await fakeActiveHost({ admin: tokenUser.collective });
        const tokenCollective = await fakeCollective({ HostCollectiveId: tokenHost.id });
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: tokenCollective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
        });
        const personalToken = await fakePersonalToken({ user: tokenUser, scope: [OAuthScopes.expenses] });
        await tokenUser.populateRoles();
        await fakeTransaction({ type: 'CREDIT', CollectiveId: tokenCollective.id, amount: expense.amount });

        const result = await graphqlQueryV2(
          processExpenseMutation,
          { expenseId: expense.id, action: 'PAY' },
          tokenUser,
          null,
          {},
          undefined,
          personalToken,
        );

        expect(result.errors).to.have.length(1);
        expect(result.errors![0].message).to.equal('This personal token is not pre-authorized for 2FA');
        expect(await expense.reload()).to.have.property('status', 'APPROVED');
      });

      it('Expense needs to be approved or error', async () => {
        const statuses = Object.keys(omit(expenseStatus, ['APPROVED', 'ERROR', 'SCHEDULED_FOR_PAYMENT']));
        for (const status of statuses) {
          const expense = await fakeExpense({ status, CollectiveId: collective.id });
          const mutationParams = { expenseId: expense.id, action: 'PAY' };
          const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
          expect(result.errors).to.exist;
          if (expense.status === expenseStatus.PROCESSING) {
            expect(result.errors![0].message).to.eq(
              `Expense is currently being processed, this means someone already started the payment process`,
            );
          } else if (expense.status === expenseStatus.PAID) {
            expect(result.errors![0].message).to.eq(`Expense has already been paid`);
          } else {
            expect(result.errors![0].message).to.eq(
              `Expense needs to be approved. Current status of the expense: ${expense.status}.`,
            );
          }
          // Remove expense so we don't affect next tests
          await expense.destroy({ force: true });
        }
      });

      it('Fails if balance is too low', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: collective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
        });

        const mutationParams = { expenseId: expense.id, action: 'PAY' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq(
          'Collective does not have enough funds to pay this expense. Current balance: $0.00, Expense amount: $10.00.',
        );
      });

      it('Fails if balance is too low to cover the fees', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.PAYPAL });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: collective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
        });

        const mutationParams = { expenseId: expense.id, action: 'PAY' };
        await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: expense.amount });
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq(
          'Collective does not have enough funds to cover for the fees of this payment method. Current balance: $10.00, Expense amount: $10.00, Estimated PAYPAL fees: $0.20.',
        );
      });

      it('Pays the expense manually with a balance accounting category', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: collective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
        });
        await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 2000 });
        const balanceCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'BALANCE_ACCOUNT' });
        const expenseCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'EXPENSE' });

        // Rejects a category that is not a balance/clearing account
        const failedResult = await graphqlQueryV2(
          processExpenseMutation,
          {
            expenseId: expense.id,
            action: 'PAY',
            paymentParams: {
              forceManual: true,
              totalAmountPaidInHostCurrency: 1000,
              balanceAccountingCategory: { id: idEncode(expenseCategory.id, 'accounting-category') },
            },
          },
          hostAdmin,
        );
        expect(failedResult.errors).to.exist;
        expect(failedResult.errors![0].message).to.eq('This accounting category is not a balance or clearing account');

        // Accepts a balance account and stamps it on the expense
        const result = await graphqlQueryV2(
          processExpenseMutation,
          {
            expenseId: expense.id,
            action: 'PAY',
            paymentParams: {
              forceManual: true,
              totalAmountPaidInHostCurrency: 1000,
              balanceAccountingCategory: { id: idEncode(balanceCategory.id, 'accounting-category') },
            },
          },
          hostAdmin,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.processExpense.status).to.eq('PAID');
        await expense.reload();
        expect(expense.BalanceAccountingCategoryId).to.eq(balanceCategory.id);
      });

      it('Keeps an existing balance accounting category when paying without one', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const balanceCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'BALANCE_ACCOUNT' });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: collective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
          BalanceAccountingCategoryId: balanceCategory.id,
        });
        await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 2000 });

        const result = await graphqlQueryV2(
          processExpenseMutation,
          { expenseId: expense.id, action: 'PAY', paymentParams: { balanceAccountingCategory: null } },
          hostAdmin,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await expense.reload();
        expect(expense.BalanceAccountingCategoryId).to.eq(balanceCategory.id);
      });

      it('Pays an OTHER-payout expense with a balance accounting category without forceManual', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: collective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
        });
        await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 2000 });
        const balanceCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'BALANCE_ACCOUNT' });

        const result = await graphqlQueryV2(
          processExpenseMutation,
          {
            expenseId: expense.id,
            action: 'PAY',
            paymentParams: {
              balanceAccountingCategory: { id: idEncode(balanceCategory.id, 'accounting-category') },
            },
          },
          hostAdmin,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.processExpense.status).to.eq('PAID');
        await expense.reload();
        expect(expense.BalanceAccountingCategoryId).to.eq(balanceCategory.id);
      });

      it('Pays the expense manually', async () => {
        const amount = 1000;
        const paymentProcessorFee = 100;
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const expense = await fakeExpense({
          amount: amount,
          CollectiveId: collective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
        });

        // Updates the collective balance and pay the expense
        const initialBalance = await collective.getBalanceWithBlockedFunds();
        const totalAmount = expense.amount + paymentProcessorFee;
        await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: totalAmount });
        expect(await collective.getBalanceWithBlockedFunds()).to.equal(initialBalance + totalAmount);
        const mutationParams = {
          expenseId: expense.id,
          action: 'PAY',
          paymentParams: {
            paymentProcessorFeeInHostCurrency: paymentProcessorFee,
            totalAmountPaidInHostCurrency: totalAmount,
            forceManual: true,
          },
        };
        emailSendMessageSpy.resetHistory();
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        expect(await collective.getBalanceWithBlockedFunds()).to.equal(initialBalance);
        result.errors && console.error(result.errors);
        expect(result.data.processExpense.status).to.eq('PAID');

        // Check paidAt is set
        await expense.reload();
        expect(expense.paidAt).to.be.a('date');
        expect(moment(expense.paidAt).diff(moment(), 'seconds')).to.be.within(-10, 0);

        // Check transactions
        const debitTransaction = (await models.Transaction.findOne({
          where: {
            kind: 'EXPENSE',
            type: 'DEBIT',
            ExpenseId: expense.id,
          },
        }))!;

        expect(debitTransaction).to.exist;
        expect(debitTransaction.currency).to.equal(expense.currency);
        expect(debitTransaction.hostCurrency).to.equal(host.currency);
        expect(debitTransaction.netAmountInCollectiveCurrency).to.equal(-amount);
        const creditTransaction = (await models.Transaction.findOne({
          where: {
            kind: 'EXPENSE',
            type: 'CREDIT',
            ExpenseId: expense.id,
          },
        }))!;
        expect(creditTransaction).to.exist;
        expect(creditTransaction.kind).to.equal(TransactionKind.EXPENSE);
        expect(creditTransaction.netAmountInCollectiveCurrency).to.equal(expense.amount);
        expect(creditTransaction.amount).to.equal(amount);

        // Check activity
        const activities = await expense.getActivities({ where: { type: 'collective.expense.paid' } });
        expect(activities.length).to.equal(1);
        expect(activities[0].data.host.id).to.equal(host.id);
        expect(activities[0].TransactionId).to.equal(debitTransaction.id);

        // Check sent emails
        await waitForCondition(() => emailSendMessageSpy.callCount === 2);
        expect(emailSendMessageSpy.callCount).to.equal(2);
        expect(emailSendMessageSpy.args[0][0]).to.equal(expense.User!.email);
        expect(emailSendMessageSpy.args[0][2]).to.contain(`has been paid`);
        expect(emailSendMessageSpy.args[1][0]).to.equal(hostAdmin.email);
        expect(emailSendMessageSpy.args[1][1]).to.contain(`Expense paid for ${collective.name}`);

        // User should be added as a CONTRIBUTOR
        const membership = await models.Member.findOne({
          where: { MemberCollectiveId: expense.FromCollectiveId, CollectiveId: collective.id, role: 'CONTRIBUTOR' },
        });
        expect(membership).to.exist;
      });

      it('Records payment processor fee when provided without forceManual', async () => {
        // This test verifies that paymentProcessorFeeInHostCurrency is recorded
        // even when forceManual is false (or omitted), which was previously a bug
        const paymentProcessorFeeInHostCurrency = 1000;
        const totalAmountPaidInHostCurrency = 50000;
        const expenseAmount = totalAmountPaidInHostCurrency - paymentProcessorFeeInHostCurrency;
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const payee = await fakeVendor({
          name: 'Heroku',
          ParentCollectiveId: collective.HostCollectiveId,
          HostCollectiveId: collective.HostCollectiveId,
          isActive: false,
        });
        const expense = await fakeExpense({
          amount: expenseAmount,
          CollectiveId: collective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
          FromCollectiveId: payee.id,
          feesPayer: 'COLLECTIVE',
        });

        // Updates the collective balance and pay the expense
        const initialBalance = await collective.getBalanceWithBlockedFunds();
        await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: totalAmountPaidInHostCurrency });
        expect(await collective.getBalanceWithBlockedFunds()).to.equal(initialBalance + totalAmountPaidInHostCurrency);

        emailSendMessageSpy.resetHistory();
        const mutationParams = {
          expenseId: expense.id,
          action: 'PAY',
          paymentParams: {
            paymentProcessorFeeInHostCurrency,
            totalAmountPaidInHostCurrency,
            feesPayer: 'COLLECTIVE',
            forceManual: false, // Explicitly set to false
          },
        };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.processExpense.status).to.eq('PAID');
        expect(await collective.getBalanceWithBlockedFunds()).to.equal(initialBalance);

        // Check transactions - the payment processor fee should be recorded
        const expenseTransactions = await models.Transaction.findAll({
          where: { ExpenseId: expense.id },
          order: [['id', 'DESC']],
        });

        await preloadAssociationsForTransactions(expenseTransactions, SNAPSHOT_COLUMNS);
        snapshotTransactions(expenseTransactions, { columns: SNAPSHOT_COLUMNS });

        const debitTransaction = expenseTransactions.find(({ type, kind }) => type === 'DEBIT' && kind === 'EXPENSE')!;
        expect(debitTransaction).to.exist;
        expect(debitTransaction.currency).to.equal(expense.currency);
        expect(debitTransaction.hostCurrency).to.equal(host.currency);

        // Check if separate payment processor fee transaction was created (when separatePaymentProcessorFees is enabled)
        const paymentProcessorFeeTransactions = expenseTransactions.filter(
          ({ kind }) => kind === TransactionKind.PAYMENT_PROCESSOR_FEE,
        );

        expect(paymentProcessorFeeTransactions.length).to.equal(2);
        const paymentProcessorFeeDebit = paymentProcessorFeeTransactions.find(({ type }) => type === 'DEBIT')!;
        expect(paymentProcessorFeeDebit).to.exist;
        expect(Math.abs(paymentProcessorFeeDebit.amountInHostCurrency)).to.equal(paymentProcessorFeeInHostCurrency);
        expect(debitTransaction.paymentProcessorFeeInHostCurrency).to.equal(0);
      });

      it('Pays the expense manually (Collective currency != Host currency)', async () => {
        const host = await fakeCollective({
          name: 'OC EU',
          admin: hostAdmin.collective,
          currency: 'EUR',
        });
        const collective = await fakeCollective({
          name: 'UK',
          HostCollectiveId: host.id,
          admin: collectiveAdmin.collective,
          currency: 'GBP',
        });
        const paymentProcessorFee = 61;
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const expense = await fakeExpense({
          amount: 4400,
          CollectiveId: collective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
          currency: 'GBP',
        });

        // Updates the collective balance and pay the expense
        await fakeTransaction({
          type: 'CREDIT',
          CollectiveId: collective.id,
          amount: 100e2,
          netAmountInCollectiveCurrency: 100e2,
          amountInHostCurrency: 100e2,
          currency: 'GBP',
          hostCurrency: 'USD',
          hostCurrencyFxRate: 1.1,
        });
        const mutationParams = {
          expenseId: expense.id,
          action: 'PAY',
          paymentParams: {
            paymentProcessorFeeInHostCurrency: paymentProcessorFee,
            totalAmountPaidInHostCurrency: 5058,
            forceManual: true,
          },
        };
        emailSendMessageSpy.resetHistory();
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        result.errors && console.error(result.errors);
        expect(result.data.processExpense.status).to.eq('PAID');

        // Check transactions
        const debitTransaction = (await models.Transaction.findOne({
          where: {
            kind: 'EXPENSE',
            type: 'DEBIT',
            ExpenseId: expense.id,
          },
        }))!;
        expect(debitTransaction).to.exist;
        expect(debitTransaction.currency).to.equal(expense.currency);
        expect(debitTransaction.hostCurrency).to.equal(host.currency);
        expect(debitTransaction.hostCurrencyFxRate).to.equal(1.13568);
        expect(debitTransaction.netAmountInCollectiveCurrency).to.equal(-4400);

        const debitPaymentProcessorFeeTransaction = (await models.Transaction.findOne({
          where: {
            kind: 'PAYMENT_PROCESSOR_FEE',
            type: 'DEBIT',
            ExpenseId: expense.id,
          },
        }))!;
        expect(debitPaymentProcessorFeeTransaction).to.exist;
        expect(debitPaymentProcessorFeeTransaction.amountInHostCurrency).to.equal(-61);

        const creditTransaction = (await models.Transaction.findOne({
          where: {
            kind: 'EXPENSE',
            type: 'CREDIT',
            ExpenseId: expense.id,
          },
        }))!;
        expect(creditTransaction).to.exist;
        expect(creditTransaction.netAmountInCollectiveCurrency).to.equal(expense.amount);
        expect(creditTransaction.amount).to.equal(4400);

        const creditPaymentProcessorFeeTransaction = (await models.Transaction.findOne({
          where: {
            kind: 'PAYMENT_PROCESSOR_FEE',
            type: 'CREDIT',
            ExpenseId: expense.id,
          },
        }))!;
        expect(creditPaymentProcessorFeeTransaction).to.exist;
        expect(creditPaymentProcessorFeeTransaction.amountInHostCurrency).to.equal(61);

        // Check activity
        const activities = await expense.getActivities({ where: { type: 'collective.expense.paid' } });
        expect(activities.length).to.equal(1);
        expect(activities[0].data.host.id).to.equal(host.id);
        expect(activities[0].TransactionId).to.equal(debitTransaction.id);

        // Check sent emails
        await waitForCondition(() => emailSendMessageSpy.callCount === 2);
        expect(emailSendMessageSpy.callCount).to.equal(2);
        expect(emailSendMessageSpy.args[0][0]).to.equal(expense.User!.email);
        expect(emailSendMessageSpy.args[0][2]).to.contain(`has been paid`);
        expect(emailSendMessageSpy.args[1][0]).to.equal(hostAdmin.email);
        expect(emailSendMessageSpy.args[1][1]).to.contain(`Expense paid for ${collective.name}`);

        // User should be added as a CONTRIBUTOR
        const membership = await models.Member.findOne({
          where: { MemberCollectiveId: expense.FromCollectiveId, CollectiveId: collective.id, role: 'CONTRIBUTOR' },
        });
        expect(membership).to.exist;
      });

      it('attaches the PayoutMethod to the associated Transactions', async () => {
        const paymentProcessorFee = 100;
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: collective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
        });

        const expensePlusFees = expense.amount + paymentProcessorFee;
        await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: expensePlusFees });
        const mutationParams = {
          expenseId: expense.id,
          action: 'PAY',
          paymentParams: {
            forceManual: true,
            paymentProcessorFeeInHostCurrency: paymentProcessorFee,
            totalAmountPaidInHostCurrency: expensePlusFees,
          },
        };
        await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);

        const transactions = await models.Transaction.findAll({ where: { ExpenseId: expense.id } });

        expect(transactions.every(tx => tx.PayoutMethodId === expense.PayoutMethodId)).to.equal(true);
      });

      it('Removes the reference to a previous PayPal payout when paying manually', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.PAYPAL });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: collective.id,
          status: 'ERROR',
          PayoutMethodId: payoutMethod.id,
          data: { payout_batch_id: 'fake-batch-id' }, // eslint-disable-line camelcase
        });
        await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: expense.amount });

        const paymentParams = { forceManual: true, totalAmountPaidInHostCurrency: expense.amount };
        const mutationParams = { expenseId: expense.id, action: 'PAY', paymentParams };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await expense.reload();
        expect(expense.status).to.eq('PAID');
        expect(expense.data).to.not.have.property('payout_batch_id');
      });

      it('does not pay twice if the status could not be updated after the payment', async () => {
        const testCollective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: testCollective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
        });
        await fakeTransaction({ type: 'CREDIT', CollectiveId: testCollective.id, amount: 5000 });

        sandbox
          .stub(Expense.prototype, 'update')
          .callThrough()
          .withArgs(match({ status: 'PAID' }))
          .onFirstCall()
          .rejects(new Error('Connection terminated'));

        const mutationParams = { expenseId: expense.id, action: 'PAY' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        expect(result.errors![0].message).to.eq('Connection terminated');
        expect((await expense.reload()).status).to.eq('APPROVED');
        expect(await testCollective.getBalance()).to.eq(4000);

        const secondResult = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        expect(secondResult.errors).to.exist;
        expect(secondResult.errors![0].message).to.eq(
          'A payment is already recorded for this expense. Please contact support to fix its status.',
        );
        expect(await models.Transaction.count({ where: { ExpenseId: expense.id, kind: 'EXPENSE' } })).to.eq(2);
        expect(await testCollective.getBalance()).to.eq(4000);
      });

      describe('emails to the submitter', () => {
        /** Approves and pays an expense, returns the content of the emails sent to its submitter */
        const approveAndPay = async (payee: Collective, email: string) => {
          const payoutMethod = await fakePayoutMethod({
            CollectiveId: payee.id,
            type: PayoutMethodTypes.PAYPAL,
            data: { email, currency: 'USD' },
          });
          const expense = await fakeExpense({
            amount: 1000,
            CollectiveId: collective.id,
            FromCollectiveId: payee.id,
            status: 'PENDING',
            PayoutMethodId: payoutMethod.id,
          });
          await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: expense.amount });

          const contents: string[] = [];
          for (const params of [
            { action: 'APPROVE' },
            { action: 'PAY', paymentParams: { forceManual: true, totalAmountPaidInHostCurrency: expense.amount } },
          ]) {
            emailSendMessageSpy.resetHistory();
            const mutationParams = { expenseId: expense.id, ...params };
            const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
            result.errors && console.error(result.errors);
            expect(result.errors).to.not.exist;

            // One for the submitter, one for the host admin
            await waitForCondition(() => emailSendMessageSpy.callCount === 2);
            contents.push(emailSendMessageSpy.args.find(([recipient]) => recipient === expense.User!.email)![2]);
          }

          expect(contents[0]).to.contain('has been approved');
          expect(contents[1]).to.contain('has been paid');
          return contents;
        };

        it('do not include the payout method saved by the host for a vendor', async () => {
          const vendor = await fakeVendor({ ParentCollectiveId: host.id, HostCollectiveId: null, isActive: false });
          const email = randEmail();
          for (const content of await approveAndPay(vendor, email)) {
            expect(content).to.not.contain(email);
            expect(content).to.not.match(/payout method/i);
          }
        });

        it('include the payout method of the other payees', async () => {
          const payee = await fakeUser();
          const email = randEmail();
          for (const content of await approveAndPay(payee.collective!, email)) {
            expect(content).to.contain(`PayPal (${email})`);
          }
        });
      });

      describe('With PayPal', () => {
        it('rejects Pay action and directs to Schedule for Payment', async () => {
          const fromUser = await fakeUser();
          const payoutMethod = await fakePayoutMethod({
            type: PayoutMethodTypes.PAYPAL,
            CollectiveId: fromUser.CollectiveId,
          });
          const expense = await fakeExpense({
            amount: 1000,
            CollectiveId: collective.id,
            status: 'APPROVED',
            PayoutMethodId: payoutMethod.id,
            UserId: fromUser.id,
            FromCollectiveId: fromUser.CollectiveId,
          });

          await addFunds(fromUser, host, collective, expense.amount + 1000);

          const mutationParams = { expenseId: expense.id, action: 'PAY' };
          const res = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);

          expect(res.errors).to.exist;
          expect(res.errors![0].message).to.contain('Schedule for Payment');
          expect(res.errors![0].message).to.contain('PayPal Adaptive');
          const updatedExpense = (await models.Expense.findByPk(expense.id))!;
          expect(updatedExpense.status).to.equal('APPROVED');
        });
      });

      describe('With transferwise', () => {
        const fee = 1.74;
        let quoteExpense: SinonStub, expense: Expense;
        const quote = {
          payOut: 'BANK_TRANSFER',
          paymentOption: {
            payInProduct: 'BALANCE',
            fee: { total: fee },
            payIn: 'BALANCE',
            sourceCurrency: 'USD',
            targetCurrency: 'EUR',
            payOut: 'BANK_TRANSFER',
            disabled: false,
          },
        } as unknown as ExpenseDataQuoteV3;

        before(async () => {
          // Updates the collective balance and pay the expense
          await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 15000000 });
        });

        beforeEach(() => {
          quoteExpense = sandbox.stub(paymentProviders.transferwise, 'quoteExpense').resolves(quote);
          sandbox
            .stub(paymentProviders.transferwise, 'payExpense')
            .resolves({ quote } as unknown as Awaited<ReturnType<typeof paymentProviders.transferwise.payExpense>>);
        });

        beforeEach(async () => {
          const user = await fakeUser();
          const payoutMethod = await fakePayoutMethod({
            type: PayoutMethodTypes.BANK_ACCOUNT,
            CollectiveId: user.CollectiveId,
            data: {
              accountHolderName: 'Leo Kewitz',
              currency: 'EUR',
              type: 'iban',
              legalType: 'PRIVATE',
              details: {
                IBAN: 'DE89370400440532013000',
              },
            },
          });
          expense = await fakeExpense({
            payoutMethod: 'transferwise',
            status: expenseStatus.APPROVED,
            amount: 1000000,
            FromCollectiveId: user.CollectiveId,
            CollectiveId: collective.id,
            UserId: user.id,
            currency: 'USD',
            PayoutMethodId: payoutMethod.id,
            type: 'INVOICE',
            description: 'January Invoice',
          });
        });

        it('includes TransferWise fees', async () => {
          const mutationParams = { expenseId: expense.id, action: 'PAY' };
          const res = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
          res.errors && console.error(res.errors);
          expect(res.errors).to.not.exist;
          await expense.reload();

          expect(quoteExpense.called).to.be.true;
          expect(expense)
            .to.have.nested.property('data.feesInHostCurrency.paymentProcessorFeeInHostCurrency')
            .to.equal(Math.round(fee * 100));
        });

        it('should update expense status to PROCESSING', async () => {
          const mutationParams = { expenseId: expense.id, action: 'PAY' };
          const res = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
          res.errors && console.error(res.errors);
          expect(res.errors).to.not.exist;
          await expense.reload();
          expect(expense.status).to.equal(expenseStatus.PROCESSING);
        });

        it('should send a notification email to the payee', async () => {
          emailSendMessageSpy.resetHistory();
          const mutationParams = { expenseId: expense.id, action: 'PAY' };
          const res = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
          res.errors && console.error(res.errors);
          expect(res.errors).to.not.exist;
          await waitForCondition(() => emailSendMessageSpy.callCount === 1);
          expect(emailSendMessageSpy.args[0][0]).to.equal(expense.User!.email);
          expect(emailSendMessageSpy.args[0][1]).to.contain(
            `Payment being processed: January Invoice for ${collective.name}`,
          );
        });

        it('attaches the PayoutMethod to the associated Transactions', async () => {
          await host.update({
            settings: defaultsDeep(host.settings, { transferwise: { ignorePaymentProcessorFees: true } }),
          });
          const mutationParams = { expenseId: expense.id, action: 'PAY' };
          await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
          const transactions = await models.Transaction.findAll({ where: { ExpenseId: expense.id } });

          expect(transactions.every(tx => tx.PayoutMethodId === expense.PayoutMethodId)).to.equal(true);
        });
      });

      it('Cannot double-pay', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: collective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
        });

        // Updates the collective balance and pay the expense
        await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: expense.amount });
        const mutationParams = { expenseId: expense.id, action: 'PAY' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        const result2 = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        result.errors && console.error(result.errors);
        expect(result.data.processExpense.status).to.eq('PAID');
        expect(result2.errors).to.exist;
        expect(result2.errors![0].message).to.eq('Expense has already been paid');

        const transactions = await models.Transaction.findAll({ where: { ExpenseId: expense.id } });
        expect(transactions.length).to.eq(2);
      });

      it('handles concurency (should not create duplicate transactions)', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: collective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
        });

        // Updates the collective balance and pay the expense
        await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: expense.amount * 3 });
        const mutationParams = { expenseId: expense.id, action: 'PAY' };
        const responses = await Promise.all([
          graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin),
          graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin),
        ]);

        await expense.reload();
        expect(expense.status).to.eq('PAID');
        const transactions = await models.Transaction.findAll({ where: { ExpenseId: expense.id } });
        expect(transactions.length).to.eq(2);

        const failure = responses.find(r => r.errors);
        const success = responses.find(r => r.data)!;
        expect(failure).to.exist;
        expect(success).to.exist;
        expect(success.data.processExpense.status).to.eq('PAID');
      });

      it('pays 100% of the balance by putting the fees on the payee', async () => {
        const paymentProcessorFee = 575;
        const fromOrganization = await fakeOrganization({ name: 'Facebook' });
        const payoutMethod = await fakePayoutMethod({
          type: PayoutMethodTypes.BANK_ACCOUNT,
          CollectiveId: fromOrganization.id,
        });
        const collective = await fakeCollective({ name: 'Webpack', HostCollectiveId: host.id });
        const expense = await fakeExpense({
          amount: 10000,
          CollectiveId: collective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
          FromCollectiveId: fromOrganization.id,
        });

        // Updates the balances
        const initialOrgBalance = 42000;
        await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: expense.amount });
        await fakeTransaction({ type: 'CREDIT', CollectiveId: fromOrganization.id, amount: initialOrgBalance });

        // Check initial balances
        expect(await collective.getBalanceWithBlockedFunds()).to.eq(10000);
        expect(await fromOrganization.getBalanceWithBlockedFunds()).to.eq(initialOrgBalance);

        // Pay expense
        const mutationParams = {
          expenseId: expense.id,
          action: 'PAY',
          paymentParams: {
            paymentProcessorFeeInHostCurrency: paymentProcessorFee,
            totalAmountPaidInHostCurrency: expense.amount,
            forceManual: true,
            feesPayer: 'PAYEE',
          },
        };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        result.errors && console.error(result.errors);
        expect(result.data.processExpense.status).to.eq('PAID');

        // Check balance (post-payment)
        expect(await collective.getBalanceWithBlockedFunds()).to.eq(0);
        expect(await fromOrganization.getBalanceWithBlockedFunds()).to.eq(
          initialOrgBalance + expense.amount - paymentProcessorFee,
        );

        // Marks the expense as unpaid (aka. refund transaction)
        await graphqlQueryV2(
          processExpenseMutation,
          {
            expenseId: expense.id,
            action: 'MARK_AS_UNPAID',
            paymentParams: {
              shouldRefundPaymentProcessorFee: true, // Also refund payment processor fees
            },
          },
          hostAdmin,
        );

        const allTransactions = await models.Transaction.findAll({
          where: { ExpenseId: expense.id },
          order: [['id', 'ASC']],
        });

        // Snapshot
        await preloadAssociationsForTransactions(allTransactions, REFUND_SNAPSHOT_COLS);
        snapshotTransactions(allTransactions, { columns: REFUND_SNAPSHOT_COLS });

        // Check balances (post-refund)
        expect(await collective.getBalanceWithBlockedFunds()).to.eq(10000);
        expect(await fromOrganization.getBalanceWithBlockedFunds()).to.eq(initialOrgBalance);

        // Check individual transactions
        await Promise.all(allTransactions.map(t => models.Transaction.validate(t)));
        const getExpenseTransaction = (type: string) =>
          models.Transaction.findOne({
            where: { kind: 'EXPENSE', type, ExpenseId: expense.id },
            order: [['id', 'ASC']],
          });

        const debitTransaction = (await getExpenseTransaction('DEBIT'))!;
        const expectedFee = Math.round(paymentProcessorFee * debitTransaction.hostCurrencyFxRate);
        expect(debitTransaction.amount).to.equal(-expense.amount + expectedFee);
        expect(debitTransaction.netAmountInCollectiveCurrency).to.equal(-expense.amount + expectedFee);
        // expect(debitTransaction.paymentProcessorFeeInHostCurrency).to.equal(-expectedFee);

        const creditTransaction = (await getExpenseTransaction('CREDIT'))!;
        expect(creditTransaction.amount).to.equal(expense.amount - expectedFee);
        expect(creditTransaction.netAmountInCollectiveCurrency).to.equal(expense.amount - expectedFee);
        // expect(creditTransaction.paymentProcessorFeeInHostCurrency).to.equal(-expectedFee);
      });

      it('pays 100% of the balance by putting the fees on the payee but do not refund processor fees', async () => {
        const paymentProcessorFee = 575;
        const fromOrganization = await fakeOrganization({ name: 'Facebook' });
        const payoutMethod = await fakePayoutMethod({
          type: PayoutMethodTypes.BANK_ACCOUNT,
          CollectiveId: fromOrganization.id,
        });
        const collective = await fakeCollective({ name: 'Webpack', HostCollectiveId: host.id });
        const expense = await fakeExpense({
          amount: 10000,
          CollectiveId: collective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
          FromCollectiveId: fromOrganization.id,
        });

        // Updates the balances
        const initialOrgBalance = 42000;
        await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: expense.amount });
        await fakeTransaction({ type: 'CREDIT', CollectiveId: fromOrganization.id, amount: initialOrgBalance });

        // Check initial balances
        expect(await collective.getBalanceWithBlockedFunds()).to.eq(10000);
        expect(await fromOrganization.getBalanceWithBlockedFunds()).to.eq(initialOrgBalance);

        // Pay expense
        const mutationParams = {
          expenseId: expense.id,
          action: 'PAY',
          paymentParams: {
            paymentProcessorFeeInHostCurrency: paymentProcessorFee,
            totalAmountPaidInHostCurrency: expense.amount,
            forceManual: true,
            feesPayer: 'PAYEE',
          },
        };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        result.errors && console.error(result.errors);
        expect(result.data.processExpense.status).to.eq('PAID');

        // Check balance (post-payment)
        expect(await collective.getBalanceWithBlockedFunds()).to.eq(0);
        expect(await fromOrganization.getBalanceWithBlockedFunds()).to.eq(
          initialOrgBalance + expense.amount - paymentProcessorFee,
        );

        // Marks the expense as unpaid (aka. refund transaction)
        await graphqlQueryV2(
          processExpenseMutation,
          {
            expenseId: expense.id,
            action: 'MARK_AS_UNPAID',
            paymentParams: {
              shouldRefundPaymentProcessorFee: false, // Do not refund payment processor fees
            },
          },
          hostAdmin,
        );

        const allTransactions = await models.Transaction.findAll({
          where: { ExpenseId: expense.id },
          order: [['id', 'ASC']],
        });

        // Snapshot
        await preloadAssociationsForTransactions(allTransactions, REFUND_SNAPSHOT_COLS);
        snapshotTransactions(allTransactions, { columns: REFUND_SNAPSHOT_COLS });

        // Check balances (post-refund)
        expect(await collective.getBalanceWithBlockedFunds()).to.eq(9425); // Fees are lost in the process
        expect(await fromOrganization.getBalanceWithBlockedFunds()).to.eq(initialOrgBalance);

        // Check transactions
        await Promise.all(allTransactions.map(t => models.Transaction.validate(t)));
        const getTransaction = (type: string) =>
          models.Transaction.findOne({
            where: { type, kind: 'EXPENSE', ExpenseId: expense.id },
            order: [['id', 'ASC']],
          });

        const debitTransaction = (await getTransaction('DEBIT'))!;
        const expectedFee = Math.round(paymentProcessorFee * debitTransaction.hostCurrencyFxRate);
        expect(debitTransaction.amount).to.equal(-expense.amount + expectedFee);
        expect(debitTransaction.amountInHostCurrency).to.equal(-expense.amount + expectedFee);
        expect(debitTransaction.netAmountInCollectiveCurrency).to.equal(-expense.amount + expectedFee);
        // expect(debitTransaction.paymentProcessorFeeInHostCurrency).to.equal(-expectedFee);
        await models.Transaction.validate(debitTransaction);

        const creditTransaction = (await getTransaction('CREDIT'))!;
        expect(creditTransaction.amount).to.equal(expense.amount - expectedFee);
        expect(creditTransaction.amountInHostCurrency).to.equal(expense.amount - expectedFee);
        expect(creditTransaction.netAmountInCollectiveCurrency).to.equal(expense.amount - expectedFee);
        // expect(creditTransaction.paymentProcessorFeeInHostCurrency).to.equal(-expectedFee);
        await models.Transaction.validate(creditTransaction);
      });

      it('cannot pay a payee hosted on the same host outside of its balance', async () => {
        const amount = 10000;
        await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount });
        const payee = await fakeCollective({ HostCollectiveId: host.id });
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, CollectiveId: payee.id });
        const expense = await fakeExpense({
          amount,
          CollectiveId: collective.id,
          FromCollectiveId: payee.id,
          PayoutMethodId: payoutMethod.id,
          status: 'APPROVED',
        });

        const paymentParams = { forceManual: true, totalAmountPaidInHostCurrency: amount };
        const mutationParams = { expenseId: expense.id, action: 'PAY', paymentParams };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq(
          'This payee is on the same fiscal host: the expense must be paid on its balance.',
        );
        expect(await expense.reload()).to.have.property('status', 'APPROVED');
        expect(await models.Transaction.count({ where: { ExpenseId: expense.id } })).to.eq(0);
      });

      it('can only put fees on the payee for bank account', async () => {
        // Updates the collective balance and pay the expense
        const amount = 10000;
        await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount });
        const testWithPayoutMethodType = async (type: PayoutMethodTypes) => {
          const paymentProcessorFee = 100;
          const payoutMethod = await fakePayoutMethod({ type });
          const fromCollective = type === 'ACCOUNT_BALANCE' && (await fakeCollective({ HostCollectiveId: host.id }));
          const expense = await fakeExpense({
            amount,
            CollectiveId: collective.id,
            status: 'APPROVED',
            PayoutMethodId: payoutMethod.id,
            FromCollectiveId: (fromCollective as Collective).id,
          });

          const paymentParams = {
            paymentProcessorFeeInHostCurrency: paymentProcessorFee,
            totalAmountPaidInHostCurrency: expense.amount,
            forceManual: true,
            feesPayer: 'PAYEE',
          };
          const mutationParams = { expenseId: expense.id, action: 'PAY', paymentParams };
          const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.match(
            /^Putting the payment processor fees on the payee is only supported for/,
          );
        };

        await testWithPayoutMethodType('ACCOUNT_BALANCE' as PayoutMethodTypes);
        await testWithPayoutMethodType('PAYPAL' as PayoutMethodTypes);
      });

      describe('with a payee hosted by another fiscal host', () => {
        let otherHost: Collective;

        before(async () => {
          otherHost = await fakeActiveHost({ currency: 'USD' });
        });

        const prepareExpense = async (
          payee: Collective,
          payoutMethod: PayoutMethod,
          expenseData: Record<string, unknown> = {},
        ) => {
          await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 1000 });
          return fakeExpense({
            amount: 1000,
            currency: 'USD',
            CollectiveId: collective.id,
            FromCollectiveId: payee.id,
            status: 'APPROVED',
            PayoutMethodId: payoutMethod.id,
            ...expenseData,
          });
        };

        const pay = (expense: Expense, paymentParams: Record<string, unknown> = {}) =>
          graphqlQueryV2(processExpenseMutation, { expenseId: expense.id, action: 'PAY', paymentParams }, hostAdmin);

        const payManually = (expense: Expense) =>
          pay(expense, { forceManual: true, totalAmountPaidInHostCurrency: 1000 });

        const expectRefused = async (result: TestResult, expense: Expense, payee: Collective) => {
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(
            'This payee is hosted by another fiscal host: the expense must use a payout method of that host.',
          );
          expect(await expense.reload()).to.have.property('status', 'APPROVED');
          expect(await payee.getBalance()).to.eq(0);
        };

        const expectPaid = async (result: TestResult, expense: Expense) => {
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.processExpense.status).to.eq('PAID');
          expect(await expense.reload()).to.have.property('status', 'PAID');
        };

        const expectNotRecorded = async (result: TestResult, expense: Expense, payee: Collective) => {
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(
            'This payee is hosted by another fiscal host: pay it through Wise or PayPal, or contact support.',
          );
          expect(await expense.reload()).to.have.property('status', 'APPROVED');
          expect(await models.Transaction.count({ where: { ExpenseId: expense.id } })).to.eq(0);
          expect(await payee.getBalance()).to.eq(0);
        };

        it('refuses a manual payment to a payout method owned by the payee', async () => {
          const payee = await fakeCollective({ HostCollectiveId: otherHost.id, currency: 'USD' });
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, CollectiveId: payee.id });
          const expense = await prepareExpense(payee, payoutMethod);
          await expectRefused(await payManually(expense), expense, payee);
        });

        it('refuses a payment to a payout method owned by the payee without forceManual', async () => {
          const payee = await fakeCollective({ HostCollectiveId: otherHost.id, currency: 'USD' });
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, CollectiveId: payee.id });
          const expense = await prepareExpense(payee, payoutMethod);
          await expectRefused(await pay(expense), expense, payee);
        });

        it('refuses a manual payment to the balance of the payee', async () => {
          const payee = await fakeCollective({ HostCollectiveId: otherHost.id, currency: 'USD' });
          const payoutMethod = await fakePayoutMethod({
            type: PayoutMethodTypes.ACCOUNT_BALANCE,
            CollectiveId: payee.id,
          });
          const expense = await prepareExpense(payee, payoutMethod);
          await expectRefused(await payManually(expense), expense, payee);
        });

        it('refuses a payment to a payout method owned by an event of a collective hosted elsewhere', async () => {
          const payee = await fakeEvent({
            ParentCollectiveId: (await fakeCollective({ HostCollectiveId: otherHost.id })).id,
          });
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, CollectiveId: payee.id });
          const expense = await prepareExpense(payee, payoutMethod);
          await expectRefused(await payManually(expense), expense, payee);
        });

        it('pays to a payout method of the payee host if the host is trusted', async () => {
          await withHostData({ isTrustedHost: true }, async () => {
            const payee = await fakeCollective({ HostCollectiveId: otherHost.id, currency: 'USD' });
            for (const type of [PayoutMethodTypes.BANK_ACCOUNT, PayoutMethodTypes.PAYPAL, PayoutMethodTypes.OTHER]) {
              const payoutMethod = await fakePayoutMethod({ type, CollectiveId: otherHost.id });
              const expense = await prepareExpense(payee, payoutMethod);
              await expectPaid(await payManually(expense), expense);
            }

            const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, CollectiveId: otherHost.id });
            const expense = await prepareExpense(payee, payoutMethod);
            await expectPaid(await pay(expense), expense);
          });
        });

        it('refuses a manual payment to a payout method of the payee host if the host is not trusted', async () => {
          const payee = await fakeCollective({ HostCollectiveId: otherHost.id, currency: 'USD' });
          for (const type of [PayoutMethodTypes.BANK_ACCOUNT, PayoutMethodTypes.PAYPAL, PayoutMethodTypes.OTHER]) {
            const payoutMethod = await fakePayoutMethod({ type, CollectiveId: otherHost.id });
            const expense = await prepareExpense(payee, payoutMethod);
            await expectNotRecorded(await payManually(expense), expense, payee);
          }
        });

        it('refuses a payment to an OTHER payout method of the payee host without forceManual if the host is not trusted', async () => {
          const payee = await fakeCollective({ HostCollectiveId: otherHost.id, currency: 'USD' });
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, CollectiveId: otherHost.id });
          const expense = await prepareExpense(payee, payoutMethod);
          await expectNotRecorded(await pay(expense), expense, payee);
        });

        it('pays to a payout method of the payee host if the host is first-party', async () => {
          const payee = await fakeCollective({ HostCollectiveId: otherHost.id, currency: 'USD' });
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, CollectiveId: otherHost.id });
          await withHostData({ isFirstPartyHost: true }, async () => {
            const expense = await prepareExpense(payee, payoutMethod);
            await expectPaid(await payManually(expense), expense);
          });

          sandbox.stub(PlatformConstants, 'FirstPartyHostCollectiveIds').get(() => [host.id]);
          const expense = await prepareExpense(payee, payoutMethod);
          await expectPaid(await payManually(expense), expense);
        });

        it('pays to a payout method of the payee host as root', async () => {
          const rootUser = await fakeUser({ data: { isRoot: true } });
          const payingHost = await fakeActiveHost({ admin: rootUser, currency: 'USD' });
          await (await getOrCreatePlatformAccount()).addUserWithRole(rootUser, 'ADMIN');
          await rootUser.populateRoles();
          const payingCollective = await fakeCollective({ HostCollectiveId: payingHost.id, currency: 'USD' });
          await fakeTransaction({
            type: 'CREDIT',
            CollectiveId: payingCollective.id,
            HostCollectiveId: payingHost.id,
            amount: 1000,
          });
          const payee = await fakeCollective({ HostCollectiveId: otherHost.id, currency: 'USD' });
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, CollectiveId: otherHost.id });
          const expense = await fakeExpense({
            amount: 1000,
            currency: 'USD',
            CollectiveId: payingCollective.id,
            FromCollectiveId: payee.id,
            status: 'APPROVED',
            PayoutMethodId: payoutMethod.id,
          });

          const paymentParams = { forceManual: true, totalAmountPaidInHostCurrency: 1000 };
          const mutationParams = { expenseId: expense.id, action: 'PAY', paymentParams };
          await expectPaid(await graphqlQueryV2(processExpenseMutation, mutationParams, rootUser), expense);
        });

        it('pays through Wise to a bank account of the payee host if the host is not trusted', async () => {
          const quote = {
            payOut: 'BANK_TRANSFER',
            paymentOption: {
              payInProduct: 'BALANCE',
              fee: { total: 1.74 },
              payIn: 'BALANCE',
              sourceCurrency: 'USD',
              targetCurrency: 'EUR',
              payOut: 'BANK_TRANSFER',
              disabled: false,
            },
          } as unknown as ExpenseDataQuoteV3;
          sandbox.stub(paymentProviders.transferwise, 'quoteExpense').resolves(quote);
          const wisePayExpense = sandbox
            .stub(paymentProviders.transferwise, 'payExpense')
            .resolves({ quote } as unknown as Awaited<ReturnType<typeof paymentProviders.transferwise.payExpense>>);
          const payee = await fakeCollective({ HostCollectiveId: otherHost.id, currency: 'USD' });
          const payoutMethod = await fakePayoutMethod({
            type: PayoutMethodTypes.BANK_ACCOUNT,
            CollectiveId: otherHost.id,
            data: { accountHolderName: 'Payee Host', currency: 'EUR', type: 'iban', details: { IBAN: 'BE123' } },
          });
          const expense = await prepareExpense(payee, payoutMethod);

          const result = await pay(expense);
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.processExpense.status).to.eq('PROCESSING');
          expect(wisePayExpense.calledOnce).to.be.true;
        });

        it('pays a payee that is its own host to its own payout method', async () => {
          const payeeHost = await fakeActiveHost({ currency: 'USD' });
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, CollectiveId: payeeHost.id });
          const expense = await prepareExpense(payeeHost, payoutMethod);
          await expectPaid(await payManually(expense), expense);
        });

        it('pays a platform billing expense to the Stripe payout method of a payee that is its own host', async () => {
          const payeeHost = await fakeActiveHost({ currency: 'USD' });
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.STRIPE, CollectiveId: payeeHost.id });
          for (const type of [expenseTypes.PLATFORM_BILLING, expenseTypes.SETTLEMENT]) {
            const expense = await prepareExpense(payeeHost, payoutMethod, { type });
            await expectPaid(await payManually(expense), expense);
          }
        });

        it('pays a payee that only has a pending application to another host', async () => {
          const payee = await fakeCollective({
            HostCollectiveId: otherHost.id,
            approvedAt: null as unknown as Date,
            isActive: false,
            currency: 'USD',
          });
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, CollectiveId: payee.id });
          const expense = await prepareExpense(payee, payoutMethod);
          await expectPaid(await payManually(expense), expense);
        });

        it('pays a payee without a host to its own payout method', async () => {
          const payee = await fakeOrganization();
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, CollectiveId: payee.id });
          const expense = await prepareExpense(payee, payoutMethod);
          await expectPaid(await payManually(expense), expense);
        });

        it('refuses a manual payment of a payee on the same host to its own payout method', async () => {
          const payee = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, CollectiveId: payee.id });
          const expense = await prepareExpense(payee, payoutMethod);
          const result = await payManually(expense);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(
            'This payee is on the same fiscal host: the expense must be paid on its balance.',
          );
          expect(await payee.getBalance()).to.eq(0);
        });
      });

      describe('Multi-currency expense', () => {
        it('Pays the expense manually', async () => {
          const paymentProcessorFeeInHostCurrency = 100;
          const totalAmountPaidInHostCurrency = 1700;
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
          const payee = await fakeCollective({ name: 'Payee', HostCollectiveId: null });
          const expense = await fakeExpense({
            amount: 100e2,
            FromCollectiveId: payee.id,
            CollectiveId: collective.id,
            status: 'APPROVED',
            PayoutMethodId: payoutMethod.id,
            currency: 'BRL', // collective & hosts are defined in USD in `before`
          });

          // Updates the collective balance and pay the expense
          const initialBalance = await collective.getBalanceWithBlockedFunds();
          const expenseAmountInCollectiveCurrency = totalAmountPaidInHostCurrency - paymentProcessorFeeInHostCurrency;
          await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: totalAmountPaidInHostCurrency });
          expect(await collective.getBalanceWithBlockedFunds()).to.equal(
            initialBalance + totalAmountPaidInHostCurrency,
          );
          emailSendMessageSpy.resetHistory();
          const mutationParams = {
            expenseId: expense.id,
            action: 'PAY',
            paymentParams: { paymentProcessorFeeInHostCurrency, totalAmountPaidInHostCurrency, forceManual: true },
          };
          const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.processExpense.status).to.eq('PAID');
          expect(await collective.getBalanceWithBlockedFunds()).to.equal(initialBalance);

          // Check transactions
          const expenseTransactions = await models.Transaction.findAll({
            where: { ExpenseId: expense.id },
            order: [['id', 'DESC']],
          });

          await preloadAssociationsForTransactions(expenseTransactions, SNAPSHOT_COLUMNS);
          snapshotTransactions(expenseTransactions, { columns: SNAPSHOT_COLUMNS });

          const debitTransaction = expenseTransactions.find(
            ({ type, kind }) => type === 'DEBIT' && kind === 'EXPENSE',
          )!;
          expect(debitTransaction.amount).to.equal(-expenseAmountInCollectiveCurrency);
          expect(debitTransaction.paymentProcessorFeeInHostCurrency).to.equal(0);
          expect(debitTransaction.currency).to.equal(collective.currency);
          expect(debitTransaction.hostCurrency).to.equal(host.currency); // same as collective.currency
          expect(debitTransaction.hostCurrencyFxRate).to.equal(1); // host & collective have the same currency
          expect(debitTransaction.netAmountInCollectiveCurrency).to.equal(-expenseAmountInCollectiveCurrency);

          // TODO: also control payment processor fee transaction

          const creditTransaction = expenseTransactions.find(
            ({ type, kind }) => type === 'CREDIT' && kind === 'EXPENSE',
          )!;
          expect(creditTransaction.amount).to.equal(expenseAmountInCollectiveCurrency);
          expect(creditTransaction.currency).to.equal(collective.currency);
          expect(creditTransaction.hostCurrency).to.equal(host.currency);
          expect(creditTransaction.hostCurrencyFxRate).to.equal(1);
          expect(creditTransaction.netAmountInCollectiveCurrency).to.equal(expenseAmountInCollectiveCurrency);
          expect(creditTransaction.paymentProcessorFeeInHostCurrency).to.equal(0);

          // TODO: also control payment processor fee transaction

          // Check sent emails
          await waitForCondition(() => emailSendMessageSpy.callCount === 2);
          expect(emailSendMessageSpy.callCount).to.equal(2);
          // Email to payee
          expect(emailSendMessageSpy.args[0][0]).to.equal(expense.User!.email);
          expect(emailSendMessageSpy.args[0][1]).to.contain('R$100.00'); // title
          expect(emailSendMessageSpy.args[0][2]).to.contain(`has been paid`); // content
          expect(emailSendMessageSpy.args[0][2]).to.contain('R$100.00');
          // Email to collective
          expect(emailSendMessageSpy.args[1][0]).to.equal(hostAdmin.email);
          expect(emailSendMessageSpy.args[1][1]).to.contain(`Expense paid for ${collective.name}`);
        });

        it('Records a manual payment with an active account', async () => {
          const paymentProcessorFeeInHostCurrency = 100;
          const totalAmountPaidInHostCurrency = 1700;
          const payeeHost = await fakeHost({ currency: 'NZD', name: 'PayeeHost' });
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, CollectiveId: payeeHost.id });
          const payee = await fakeCollective({ name: 'Payee', HostCollectiveId: payeeHost.id });
          const expense = await fakeExpense({
            amount: 100e2,
            FromCollectiveId: payee.id,
            CollectiveId: collective.id,
            status: 'APPROVED',
            PayoutMethodId: payoutMethod.id,
            currency: 'BRL', // collective & hosts are defined in USD in `before`
          });

          // Updates the collective balance and pay the expense
          const initialBalance = await collective.getBalanceWithBlockedFunds();
          await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: totalAmountPaidInHostCurrency });
          expect(await collective.getBalanceWithBlockedFunds()).to.equal(
            initialBalance + totalAmountPaidInHostCurrency,
          );
          emailSendMessageSpy.resetHistory();
          const mutationParams = {
            expenseId: expense.id,
            action: 'PAY',
            paymentParams: {
              paymentProcessorFeeInHostCurrency,
              totalAmountPaidInHostCurrency,
              forceManual: true,
            },
          };
          const result = await withHostData({ isTrustedHost: true }, () =>
            graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin),
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.processExpense.status).to.eq('PAID');
          expect(await collective.getBalanceWithBlockedFunds()).to.equal(initialBalance);

          // Check transactions
          const expenseTransactions = await models.Transaction.findAll({
            where: { ExpenseId: expense.id },
            order: [['id', 'DESC']],
          });

          await preloadAssociationsForTransactions(expenseTransactions, SNAPSHOT_COLUMNS);
          snapshotTransactions(expenseTransactions, { columns: SNAPSHOT_COLUMNS });

          const expenseAmountInCollectiveCurrency = totalAmountPaidInHostCurrency - paymentProcessorFeeInHostCurrency;

          const debitTransaction = expenseTransactions.find(
            ({ type, kind }) => type === 'DEBIT' && kind === 'EXPENSE',
          )!;
          expect(debitTransaction.currency).to.equal(collective.currency);
          expect(debitTransaction.hostCurrency).to.equal(host.currency); // same as collective.currency
          expect(debitTransaction.amount).to.equal(-expenseAmountInCollectiveCurrency);
          expect(debitTransaction.paymentProcessorFeeInHostCurrency).to.equal(0);
          expect(debitTransaction.hostCurrencyFxRate).to.equal(1); // host & collective have the same currency
          expect(debitTransaction.netAmountInCollectiveCurrency).to.equal(-expenseAmountInCollectiveCurrency);

          const hostCurrencyFxRate = 1.1;
          const creditTransaction = expenseTransactions.find(
            ({ kind, type }) => type === 'CREDIT' && kind === 'EXPENSE',
          )!;
          expect(creditTransaction.currency).to.equal(collective.currency);
          expect(creditTransaction.hostCurrency).to.equal(payee.host!.currency);
          expect(creditTransaction.hostCurrencyFxRate).to.equal(hostCurrencyFxRate);
          expect(creditTransaction.amount).to.equal(expenseAmountInCollectiveCurrency);
          expect(creditTransaction.netAmountInCollectiveCurrency).to.equal(expenseAmountInCollectiveCurrency);
          expect(creditTransaction.paymentProcessorFeeInHostCurrency).to.equal(0);

          // Check sent emails
          await waitForCondition(() => emailSendMessageSpy.callCount === 2);
          expect(emailSendMessageSpy.callCount).to.equal(2);
          // Email to payee
          expect(emailSendMessageSpy.args[0][0]).to.equal(expense.User!.email);
          expect(emailSendMessageSpy.args[0][1]).to.contain('R$100.00'); // title
          expect(emailSendMessageSpy.args[0][2]).to.contain(`has been paid`); // content
          expect(emailSendMessageSpy.args[0][2]).to.contain('R$100.00');
          // Email to collective
          expect(emailSendMessageSpy.args[1][0]).to.equal(hostAdmin.email);
          expect(emailSendMessageSpy.args[1][1]).to.contain(`Expense paid for ${collective.name}`);
        });

        it('Refuses a manual payment with an active account if the host is not trusted', async () => {
          const payeeHost = await fakeHost({ currency: 'NZD', name: 'PayeeHost' });
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, CollectiveId: payeeHost.id });
          const payee = await fakeCollective({ name: 'Payee', HostCollectiveId: payeeHost.id });
          const expense = await fakeExpense({
            amount: 100e2,
            FromCollectiveId: payee.id,
            CollectiveId: collective.id,
            status: 'APPROVED',
            PayoutMethodId: payoutMethod.id,
            currency: 'BRL',
          });
          await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 1700 });
          const mutationParams = {
            expenseId: expense.id,
            action: 'PAY',
            paymentParams: {
              paymentProcessorFeeInHostCurrency: 100,
              totalAmountPaidInHostCurrency: 1700,
              forceManual: true,
            },
          };
          const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(
            'This payee is hosted by another fiscal host: pay it through Wise or PayPal, or contact support.',
          );
          expect(await expense.reload()).to.have.property('status', 'APPROVED');
          expect(await models.Transaction.count({ where: { ExpenseId: expense.id } })).to.eq(0);
        });

        it('Refuses a manual payment to an archived project if the host is not trusted', async () => {
          const payee = await fakeProject({ HostCollectiveId: null, isActive: false, deactivatedAt: new Date() });
          const expense = await fakeExpense({
            amount: 1000,
            currency: collective.currency,
            FromCollectiveId: payee.id,
            CollectiveId: collective.id,
            status: 'APPROVED',
          });
          await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 1000 });
          const mutationParams = {
            expenseId: expense.id,
            action: 'PAY',
            paymentParams: { totalAmountPaidInHostCurrency: 1000, forceManual: true },
          };
          const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);

          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq('This payee is archived: unarchive it before recording a payment.');
          expect(await expense.reload()).to.have.property('status', 'APPROVED');
          expect(await models.Transaction.count({ where: { ExpenseId: expense.id } })).to.eq(0);
        });

        it('Records a manual payment to an archived vendor', async () => {
          const payee = await fakeVendor({
            ParentCollectiveId: host.id,
            HostCollectiveId: null,
            isActive: false,
            deactivatedAt: new Date(),
          });
          const expense = await fakeExpense({
            amount: 1000,
            currency: collective.currency,
            FromCollectiveId: payee.id,
            CollectiveId: collective.id,
            status: 'APPROVED',
          });
          await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 1000 });
          const mutationParams = {
            expenseId: expense.id,
            action: 'PAY',
            paymentParams: { totalAmountPaidInHostCurrency: 1000, forceManual: true },
          };
          const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);

          expect(result.errors).to.not.exist;
          expect(result.data.processExpense.status).to.eq('PAID');
        });
      });

      describe('Taxes', () => {
        it('with VAT', async () => {
          const collective = await fakeCollective({
            currency: 'EUR',
            settings: vatSettings({ type: 'OWN', idNumber: 'XXXXXX' }),
            HostCollectiveId: host.id,
          });
          const payee = await fakeUser(null as unknown as undefined, { currency: 'EUR' });
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, currency: 'EUR' });
          const expense = await fakeExpense({
            type: expenseTypes.INVOICE,
            amount: 100e2,
            FromCollectiveId: payee.CollectiveId,
            CollectiveId: collective.id,
            status: 'APPROVED',
            currency: 'EUR',
            PayoutMethodId: payoutMethod.id,
          });

          // Add VAT to expense
          const rate = 0.2; // 20%
          await expense.update({
            amount: expense.amount * (1 + rate), // 120e2
            data: { taxes: [{ id: 'VAT', type: 'VAT', rate }] },
          });

          // Updates the collective balance
          sandbox
            .stub(LibCurrency, 'getFxRate')
            .withArgs('EUR', 'USD')
            .resolves(1.1)
            .withArgs('USD', 'EUR')
            .resolves(0.91)
            .withArgs('USD', 'USD')
            .resolves(1);
          await fakeTransaction({
            type: 'CREDIT',
            CollectiveId: collective.id,
            amountInHostCurrency: 1000e2,
            amount: Math.round(1000e2 * 0.91),
            netAmountInCollectiveCurrency: Math.round(1000e2 * 0.91),
            currency: 'EUR',
          });
          expect(await getFxRate('EUR', 'USD')).to.equal(1.1);
          expect(await getFxRate('USD', 'EUR')).to.equal(0.91);
          expect(await collective.getBalance({ currency: 'USD' })).to.equal(1000e2);
          expect(await collective.getBalance({ currency: 'EUR' })).to.equal(910e2); // 1000e2 x 0.91

          // Pay the expense
          const mutationParams = { expenseId: expense.id, action: 'PAY' };
          const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
          result.errors && console.error(result.errors);
          const resultExpense = result.data.processExpense;
          expect(resultExpense.status).to.eq('PAID');

          // Check transactions
          const transactions = await expense.getTransactions({ order: [['id', 'ASC']] });
          await Promise.all(transactions.map(t => models.Transaction.validate(t)));
          const credit = transactions.find(({ type, kind }) => type === 'CREDIT' && kind === 'EXPENSE')!;
          const debit = transactions.find(({ type, kind }) => type === 'DEBIT' && kind === 'EXPENSE')!;
          expect(debit.currency).to.equal('EUR');
          expect(debit.hostCurrency).to.equal('USD');
          expect(debit.amount).to.equal(-120e2); // Amount with VAT in collective currency
          expect(debit.netAmountInCollectiveCurrency).to.equal(-120e2); // Amount with VAT in collective currency
          expect(debit.amountInHostCurrency).to.equal(-132e2); // expense amount converted to USD
          expect(debit.taxAmount).to.equal(0); // Taxes are moved to separate transaction
          expect(get(debit.data, 'tax.type')).to.eq('VAT');
          expect(get(debit.data, 'tax.rate')).to.eq(0.2);
          expect(credit.currency).to.equal('EUR');
          expect(credit.hostCurrency).to.equal('USD');
          expect(credit.amount).to.equal(120e2); // Amount with VAT in collective currency
          expect(credit.taxAmount).to.equal(0); // Taxes are moved to separate transaction
          expect(credit.netAmountInCollectiveCurrency).to.equal(120e2);
          expect(credit.amountInHostCurrency).to.equal(132e2);
          expect(get(credit.data, 'tax.type')).to.eq('VAT');
          expect(get(credit.data, 'tax.rate')).to.eq(0.2);

          const taxDebit = transactions.find(({ type, kind }) => type === 'DEBIT' && kind === 'TAX')!;
          expect(taxDebit.amount).to.equal(-2000);

          expect(await collective.getBalance({ currency: 'USD' })).to.equal(868e2); // = $1000 - $132 (€100 expense + 20€ VAT to USD at 1.1 fxrate)
          expect(await collective.getBalance({ currency: 'EUR' })).to.equal(78988); // = €868 x 0.91
        });

        it('with VAT (manual payment)', async () => {
          const collective = await fakeCollective({
            name: 'Collective',
            currency: 'EUR',
            settings: vatSettings({ type: 'OWN', idNumber: 'XXXXXX' }),
            HostCollectiveId: host.id,
          });
          const payee = await fakeUser(null as unknown as undefined, { currency: 'EUR', name: 'User' });
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, currency: 'EUR' });
          const expense = await fakeExpense({
            type: expenseTypes.INVOICE,
            amount: 100e2,
            FromCollectiveId: payee.CollectiveId,
            CollectiveId: collective.id,
            status: 'APPROVED',
            currency: 'EUR',
            PayoutMethodId: payoutMethod.id,
          });

          // Add VAT to expense
          const rate = 0.2; // 20%
          await expense.update({
            amount: expense.amount * (1 + rate), // 120e2
            data: { taxes: [{ id: 'VAT', type: 'VAT', rate }] },
          });

          // Updates the collective balance
          sandbox
            .stub(LibCurrency, 'getFxRate')
            .withArgs('EUR', 'USD')
            .resolves(1.1)
            .withArgs('USD', 'EUR')
            .resolves(0.91)
            .withArgs('USD', 'USD')
            .resolves(1);
          await fakeTransaction({
            type: 'CREDIT',
            CollectiveId: collective.id,
            amountInHostCurrency: 1000e2,
            amount: Math.round(1000e2 * 0.91),
            netAmountInCollectiveCurrency: Math.round(1000e2 * 0.91),
            currency: 'EUR',
          });
          expect(await getFxRate('EUR', 'USD')).to.equal(1.1);
          expect(await getFxRate('USD', 'EUR')).to.equal(0.91);
          expect(await collective.getBalance({ currency: 'USD' })).to.equal(1000e2);
          expect(await collective.getBalance({ currency: 'EUR' })).to.equal(910e2); // 1000e2 x 0.91

          // Pay the expense
          const mutationParams = {
            expenseId: expense.id,
            action: 'PAY',
            paymentParams: {
              forceManual: true,
              totalAmountPaidInHostCurrency: 132e2, // 120€ converted to USD (x 1.1)
              paymentProcessorFeeInHostCurrency: 0,
            },
          };
          const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
          result.errors && console.error(result.errors);
          const resultExpense = result.data.processExpense;
          expect(resultExpense.status).to.eq('PAID');

          // Check transactions
          const transactions = await expense.getTransactions({ order: [['id', 'ASC']] });
          await Promise.all(transactions.map(t => models.Transaction.validate(t)));
          const snapshotColumns = [
            'type',
            'isRefund',
            'CollectiveId',
            'FromCollectiveId',
            'amount',
            'taxAmount',
            'netAmountInCollectiveCurrency',
            'currency',
            'amountInHostCurrency',
            'hostCurrency',
            'hostCurrencyFxRate',
          ];
          await preloadAssociationsForTransactions(transactions, snapshotColumns);
          snapshotTransactions(transactions, { columns: snapshotColumns, prettyAmounts: true });

          const credit = transactions.find(({ type, kind }) => type === 'CREDIT' && kind === 'EXPENSE')!;
          const debit = transactions.find(({ type, kind }) => type === 'DEBIT' && kind === 'EXPENSE')!;
          expect(debit.currency).to.equal('EUR');
          expect(debit.hostCurrency).to.equal('USD');
          expect(debit.taxAmount).to.equal(0); // Taxes are moved to separate transaction
          expect(debit.amount).to.equal(-120e2); // Amount with VAT in collective currency
          expect(debit.netAmountInCollectiveCurrency).to.equal(-120e2); // Amount with VAT in collective currency
          expect(debit.amountInHostCurrency).to.equal(-132e2); // expense amount converted to USD
          expect(get(debit.data, 'tax.type')).to.eq('VAT');
          expect(get(debit.data, 'tax.rate')).to.eq(0.2);
          expect(credit.currency).to.equal('EUR');
          expect(credit.hostCurrency).to.equal('USD');
          expect(credit.amount).to.equal(120e2); // Amount with VAT in collective currency
          expect(credit.taxAmount).to.equal(0); // Taxes are moved to separate transaction
          expect(credit.netAmountInCollectiveCurrency).to.equal(120e2);
          expect(credit.amountInHostCurrency).to.equal(132e2);
          expect(get(credit.data, 'tax.type')).to.eq('VAT');
          expect(get(credit.data, 'tax.rate')).to.eq(0.2);

          const taxDebit = transactions.find(({ type, kind }) => type === 'DEBIT' && kind === 'TAX')!;
          expect(taxDebit.amount).to.equal(-2000);

          expect(await collective.getBalance({ currency: 'USD' })).to.equal(868e2); // = $1000 - $132 (€100 expense + 20€ VAT to USD at 1.1 fxrate)
          expect(await collective.getBalance({ currency: 'EUR' })).to.equal(78988); // = €868 x 0.91
        });
      });
    });

    describe('MARK_AS_UNPAID', () => {
      it('Needs to be authenticated', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'PAID' });
        const mutationParams = { expenseId: expense.id, action: 'MARK_AS_UNPAID' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams);
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.equal('Unauthorized');
      });

      it('User cannot mark as unpaid their own expenses', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'PAID' });
        const mutationParams = { expenseId: expense.id, action: 'MARK_AS_UNPAID' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, expense.User);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq("You don't have permission to mark this expense as unpaid");
      });

      it('Collective admins cannot mark expenses as unpaid', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'PAID' });
        const mutationParams = { expenseId: expense.id, action: 'MARK_AS_UNPAID' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, collectiveAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq("You don't have permission to mark this expense as unpaid");
      });

      it('Marks the expense as unpaid (with PayPal)', async () => {
        // Create a new collective to make sure the balance is empty
        const testCollective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin.collective });
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.PAYPAL });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: testCollective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
        });

        // Updates the collective balance and pay the expense
        await fakeTransaction({ type: 'CREDIT', CollectiveId: testCollective.id, amount: expense.amount });
        await payExpense(makeRequest(hostAdmin), {
          id: expense.id,
          forceManual: true,
          totalAmountPaidInHostCurrency: 1000,
        });
        expect(await testCollective.getBalanceWithBlockedFunds()).to.eq(0);

        const mutationParams = { expenseId: expense.id, action: 'MARK_AS_UNPAID' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        expect(result.data.processExpense.status).to.eq('APPROVED');
        expect(await testCollective.getBalanceWithBlockedFunds()).to.eq(expense.amount);
        await payExpense(makeRequest(hostAdmin), {
          id: expense.id,
          forceManual: true,
          totalAmountPaidInHostCurrency: 1000,
        });
        expect(await testCollective.getBalanceWithBlockedFunds()).to.eq(0);
      });

      it('Marks the expense as unpaid', async () => {
        // Create a new collective to make sure the balance is empty
        const testCollective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin.collective });
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: testCollective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
        });

        // Updates the collective balance and pay the expense
        await fakeTransaction({ type: 'CREDIT', CollectiveId: testCollective.id, amount: expense.amount });
        await payExpense(makeRequest(hostAdmin), { id: expense.id });
        expect(await testCollective.getBalanceWithBlockedFunds()).to.eq(0);

        const mutationParams = { expenseId: expense.id, action: 'MARK_AS_UNPAID' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        expect(result.data.processExpense.status).to.eq('APPROVED');
        expect(await testCollective.getBalanceWithBlockedFunds()).to.eq(expense.amount);
      });

      it('Expense needs to be paid', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'REJECTED' });
        const mutationParams = { expenseId: expense.id, action: 'MARK_AS_UNPAID' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq("You don't have permission to mark this expense as unpaid");
      });

      it('Only the current host of the collective can mark its expenses as unpaid', async () => {
        const formerHostAdmin = await fakeUser();
        const newHostAdmin = await fakeUser();
        const rootUser = await fakeUser({ data: { isRoot: true } });
        const formerHost = await fakeActiveHost({ admin: formerHostAdmin, currency: 'USD' });
        const newHost = await fakeActiveHost({ admin: newHostAdmin, currency: 'USD' });
        await formerHost.addUserWithRole(rootUser, 'ADMIN');
        const testCollective = await fakeCollective({ HostCollectiveId: formerHost.id, currency: 'USD' });
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: testCollective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
          currency: 'USD',
        });
        await fakeTransaction({
          type: 'CREDIT',
          CollectiveId: testCollective.id,
          HostCollectiveId: formerHost.id,
          amount: expense.amount,
        });
        await payExpense(makeRequest(formerHostAdmin), { id: expense.id });
        await expense.reload();
        expect(expense.HostCollectiveId).to.eq(formerHost.id);

        // The collective moves to another host
        await testCollective.changeHost(null);
        await testCollective.changeHost(newHost.id, newHostAdmin, { shouldAutomaticallyApprove: true });
        expect(await testCollective.getBalanceWithBlockedFunds()).to.eq(0);

        const mutationParams = { expenseId: expense.id, action: 'MARK_AS_UNPAID' };
        for (const user of [formerHostAdmin, newHostAdmin]) {
          const result = await graphqlQueryV2(processExpenseMutation, mutationParams, user);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq("You don't have permission to mark this expense as unpaid");
        }
        expect(await testCollective.getBalanceWithBlockedFunds()).to.eq(0);
        await expense.reload();
        expect(expense.status).to.eq('PAID');

        // Root users can still do it
        await (await getOrCreatePlatformAccount()).addUserWithRole(rootUser, 'ADMIN');
        await rootUser.populateRoles();
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, rootUser);
        expect(result.errors).to.not.exist;
        expect(result.data.processExpense.status).to.eq('APPROVED');
      });

      describe('with a payee hosted by another fiscal host', () => {
        let payingHost: Collective,
          payingHostAdmin: User,
          rootUser: User,
          payingCollective: Collective,
          otherHost: Collective;

        before(async () => {
          payingHostAdmin = await fakeUser();
          rootUser = await fakeUser({ data: { isRoot: true } });
          payingHost = await fakeActiveHost({ admin: [payingHostAdmin, rootUser], currency: 'USD' });
          await (await getOrCreatePlatformAccount()).addUserWithRole(rootUser, 'ADMIN');
          await Promise.all([payingHostAdmin, rootUser].map(user => user.populateRoles({ force: true })));
          payingCollective = await fakeCollective({ HostCollectiveId: payingHost.id, currency: 'USD' });
          otherHost = await fakeActiveHost({ currency: 'USD' });
        });

        const payManually = async (payee: Collective, payoutMethod: PayoutMethod, remoteUser: User) => {
          await fakeTransaction({
            type: 'CREDIT',
            CollectiveId: payingCollective.id,
            HostCollectiveId: payingHost.id,
            amount: 1000,
          });
          const expense = await fakeExpense({
            amount: 1000,
            currency: 'USD',
            CollectiveId: payingCollective.id,
            FromCollectiveId: payee.id,
            status: 'APPROVED',
            PayoutMethodId: payoutMethod.id,
          });
          await payExpense(makeRequest(remoteUser), {
            id: expense.id,
            forceManual: true,
            totalAmountPaidInHostCurrency: 1000,
          });
          return expense.reload();
        };

        const markAsUnpaid = (expense: Expense, remoteUser: User) =>
          graphqlQueryV2(processExpenseMutation, { expenseId: expense.id, action: 'MARK_AS_UNPAID' }, remoteUser);

        it('can only be marked as unpaid by root', async () => {
          const payee = await fakeCollective({ HostCollectiveId: otherHost.id, currency: 'USD' });
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, CollectiveId: otherHost.id });
          const expense = await payManually(payee, payoutMethod, rootUser);
          const payeeBalance = await payee.getBalance();
          expect(payeeBalance).to.be.above(0);

          const result = await markAsUnpaid(expense, payingHostAdmin);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq("You don't have permission to mark this expense as unpaid");
          expect(await expense.reload()).to.have.property('status', 'PAID');
          expect(await payee.getBalance()).to.eq(payeeBalance);

          const rootResult = await markAsUnpaid(expense, rootUser);
          rootResult.errors && console.error(rootResult.errors);
          expect(rootResult.errors).to.not.exist;
          expect(rootResult.data.processExpense.status).to.eq('APPROVED');
          expect(await payee.getBalance()).to.eq(0);
        });

        it('can only be marked as unpaid by root once the payee has moved to the paying host', async () => {
          const payee = await fakeCollective({ HostCollectiveId: otherHost.id, currency: 'USD' });
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, CollectiveId: otherHost.id });
          const expense = await payManually(payee, payoutMethod, rootUser);
          await payee.update({ HostCollectiveId: payingHost.id, approvedAt: new Date() });

          const result = await markAsUnpaid(expense, payingHostAdmin);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(
            'This expense was paid to a payee hosted by another fiscal host: contact support to mark it as unpaid.',
          );
          expect(await expense.reload()).to.have.property('status', 'PAID');

          const rootResult = await markAsUnpaid(expense, rootUser);
          rootResult.errors && console.error(rootResult.errors);
          expect(rootResult.errors).to.not.exist;
          expect(rootResult.data.processExpense.status).to.eq('APPROVED');
        });

        it('can be marked as unpaid by the host for payees on the same host, without a host or their own host', async () => {
          const payees: [Collective, PayoutMethodTypes][] = [
            [
              await fakeCollective({ HostCollectiveId: payingHost.id, currency: 'USD' }),
              PayoutMethodTypes.ACCOUNT_BALANCE,
            ],
            [await fakeOrganization(), PayoutMethodTypes.OTHER],
            [await fakeActiveHost({ currency: 'USD' }), PayoutMethodTypes.OTHER],
          ];
          for (const [payee, type] of payees) {
            const payoutMethod = await fakePayoutMethod({ type, CollectiveId: payee.id });
            const expense = await payManually(payee, payoutMethod, payingHostAdmin);
            expect(expense).to.have.property('status', 'PAID');

            const result = await markAsUnpaid(expense, payingHostAdmin);
            result.errors && console.error(result.errors);
            expect(result.errors).to.not.exist;
            expect(result.data.processExpense.status).to.eq('APPROVED');
          }
        });
      });

      describe('Taxes', () => {
        let sandbox: SinonSandbox;

        beforeEach(() => {
          sandbox = createSandbox();
        });

        afterEach(() => {
          sandbox.restore();
        });

        it('with VAT', async () => {
          const collective = await fakeCollective({
            name: 'Collective',
            currency: 'EUR',
            settings: vatSettings({ type: 'OWN', idNumber: 'XXXXXX' }),
            HostCollectiveId: host.id,
          });
          const payee = await fakeUser(null as unknown as undefined, { name: 'Payee', currency: 'EUR' });
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER, currency: 'EUR' });
          const expense = await fakeExpense({
            type: expenseTypes.INVOICE,
            amount: 120e2,
            FromCollectiveId: payee.CollectiveId,
            CollectiveId: collective.id,
            status: 'APPROVED',
            currency: 'EUR',
            PayoutMethodId: payoutMethod.id,
            data: { taxes: [{ id: 'VAT', type: 'VAT', rate: 0.2 }] },
          });

          // Updates the collective balance
          sandbox
            .stub(LibCurrency, 'getFxRate')
            .withArgs('EUR', 'USD')
            .resolves(1.1)
            .withArgs('USD', 'EUR')
            .resolves(0.91)
            .withArgs('USD', 'USD')
            .resolves(1);

          await fakeTransaction({
            type: 'CREDIT',
            CollectiveId: collective.id,
            amountInHostCurrency: 1000e2,
            amount: Math.round(1000e2 * 0.91),
            netAmountInCollectiveCurrency: Math.round(1000e2 * 0.91),
            currency: 'EUR',
          });
          expect(await getFxRate('EUR', 'USD')).to.equal(1.1);
          expect(await getFxRate('USD', 'EUR')).to.equal(0.91);
          expect(await collective.getBalance({ currency: 'USD' })).to.equal(1000e2);
          expect(await collective.getBalance({ currency: 'EUR' })).to.equal(910e2); // 1000e2 x 0.91

          // Pay the expense
          const mutationParams = { expenseId: expense.id, action: 'PAY' };
          const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
          result.errors && console.error(result.errors);
          const resultExpense = result.data.processExpense;
          expect(resultExpense.status).to.eq('PAID');

          // Check transactions
          expect(await collective.getBalance({ currency: 'USD' })).to.equal(868e2); // = $1000 - $132 (€100 expense + 20€ VAT to USD at 1.1 fxrate)
          expect(await collective.getBalance({ currency: 'EUR' })).to.equal(78988); // = €868 x 0.91

          // Mark as unpaid
          const markAsUnpaidMutationParams = { expenseId: expense.id, action: 'MARK_AS_UNPAID' };
          const markAsUnpaidResult = await graphqlQueryV2(
            processExpenseMutation,
            markAsUnpaidMutationParams,
            hostAdmin,
          );
          markAsUnpaidResult.errors && console.error(markAsUnpaidResult.errors);
          const markAsUnpaidResultExpense = markAsUnpaidResult.data.processExpense;
          expect(markAsUnpaidResultExpense.status).to.eq('APPROVED');

          // Check transactions
          const transactions = await expense.getTransactions({ order: [['id', 'ASC']] });
          await Promise.all(transactions.map(t => models.Transaction.validate(t)));
          const snapshotColumns = [
            'type',
            'isRefund',
            'CollectiveId',
            'amount',
            'taxAmount',
            'netAmountInCollectiveCurrency',
            'currency',
            'amountInHostCurrency',
            'hostCurrency',
            'hostCurrencyFxRate',
          ];
          await preloadAssociationsForTransactions(transactions, snapshotColumns);
          snapshotTransactions(transactions, { columns: snapshotColumns, prettyAmounts: true });
          for (const transaction of transactions) {
            expect(get(transaction.data, 'tax.type')).to.eq('VAT');
            expect(get(transaction.data, 'tax.rate')).to.eq(0.2);
          }

          // Make sure balance goes back to its initial state
          expect(await collective.getBalance({ currency: 'USD' })).to.equal(1000e2);
          expect(await collective.getBalance({ currency: 'EUR' })).to.equal(910e2);
        });
      });
    });

    describe('SCHEDULE_FOR_PAYMENT', () => {
      it('Needs to be authenticated', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'APPROVED' });
        const mutationParams = { expenseId: expense.id, action: 'SCHEDULE_FOR_PAYMENT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams);
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.equal('Unauthorized');
      });

      it('User cannot schedule their own expenses for payment', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'APPROVED' });
        const mutationParams = { expenseId: expense.id, action: 'SCHEDULE_FOR_PAYMENT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, expense.User);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq("You're authenticated but you can't schedule this expense for payment");
      });

      it('Collective admins cannot schedule expenses for payment', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'APPROVED' });
        const mutationParams = { expenseId: expense.id, action: 'SCHEDULE_FOR_PAYMENT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, collectiveAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq("You're authenticated but you can't schedule this expense for payment");
      });

      it('Expense needs to be approved', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'REJECTED' });
        const mutationParams = { expenseId: expense.id, action: 'SCHEDULE_FOR_PAYMENT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq("You're authenticated but you can't schedule this expense for payment");
      });

      it('Schedules the expense for payment', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: collective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
        });

        const mutationParams = { expenseId: expense.id, action: 'SCHEDULE_FOR_PAYMENT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        expect(result.data.processExpense.status).to.eq('SCHEDULED_FOR_PAYMENT');
      });

      it('Cannot scheduled for payment twice', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: collective.id,
          status: 'SCHEDULED_FOR_PAYMENT',
          PayoutMethodId: payoutMethod.id,
        });

        // Updates the collective balance and pay the expense
        const mutationParams = { expenseId: expense.id, action: 'SCHEDULE_FOR_PAYMENT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('Expense is already scheduled for payment');
      });

      it('Cannot be scheduled if a payment is already recorded', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const expense = await fakePaidExpense({
          amount: 1000,
          CollectiveId: collective.id,
          PayoutMethodId: payoutMethod.id,
        });
        await expense.update({ status: 'APPROVED' });
        await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 5000 });

        const mutationParams = { expenseId: expense.id, action: 'SCHEDULE_FOR_PAYMENT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq(
          'A payment is already recorded for this expense. Please contact support to fix its status.',
        );
        expect((await expense.reload()).status).to.eq('APPROVED');
      });

      describe('with a payee hosted by another fiscal host', () => {
        const schedule = async (payoutMethodOwner: 'payee' | 'payeeHost') => {
          const payee = await fakeCollective({ HostCollectiveId: (await fakeActiveHost()).id, currency: 'USD' });
          const payoutMethod = await fakePayoutMethod({
            type: PayoutMethodTypes.OTHER,
            CollectiveId: payoutMethodOwner === 'payee' ? payee.id : payee.HostCollectiveId,
          });
          await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 1000 });
          const expense = await fakeExpense({
            amount: 1000,
            currency: 'USD',
            CollectiveId: collective.id,
            FromCollectiveId: payee.id,
            status: 'APPROVED',
            PayoutMethodId: payoutMethod.id,
          });
          const mutationParams = { expenseId: expense.id, action: 'SCHEDULE_FOR_PAYMENT' };
          return graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        };

        it('refuses to schedule a payment to a payout method owned by the payee', async () => {
          const result = await schedule('payee');
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(
            'This payee is hosted by another fiscal host: the expense must use a payout method of that host.',
          );
        });

        it('schedules a payment to a payout method of the payee host', async () => {
          const result = await schedule('payeeHost');
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.processExpense.status).to.eq('SCHEDULED_FOR_PAYMENT');
        });
      });

      describe('when the host requires 2FA for admins', () => {
        let hostWith2FAPolicy, hostWith2FAPolicyAdmin: User, hostedCollective: Collective;

        before(async () => {
          hostWith2FAPolicyAdmin = await fakeUser();
          hostWith2FAPolicy = await fakeActiveHost({
            admin: hostWith2FAPolicyAdmin.collective,
            currency: 'USD',
            settings: { features: { paypalPayouts: true } },
            data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } },
          });
          await fakePlatformSubscription({
            CollectiveId: hostWith2FAPolicy.id,
            plan: { features: { [FEATURE.PAYPAL_PAYOUTS]: true } },
          });
          await fakeConnectedAccount({ CollectiveId: hostWith2FAPolicy.id, service: 'paypal', token: 'faketoken' });
          hostedCollective = await fakeCollective({ HostCollectiveId: hostWith2FAPolicy.id, currency: 'USD' });
          await fakeTransaction({
            type: 'CREDIT',
            CollectiveId: hostedCollective.id,
            HostCollectiveId: hostWith2FAPolicy.id,
            amount: 1000e2,
            currency: 'USD',
          });
          await hostWith2FAPolicyAdmin.populateRoles();
        });

        const fakeApprovedPaypalExpense = async () => {
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.PAYPAL });
          return fakeExpense({
            amount: 1000,
            currency: 'USD',
            CollectiveId: hostedCollective.id,
            status: 'APPROVED',
            PayoutMethodId: payoutMethod.id,
          });
        };

        it('rejects host admins who have not configured 2FA', async () => {
          const expense = await fakeApprovedPaypalExpense();
          const mutationParams = { expenseId: expense.id, action: 'SCHEDULE_FOR_PAYMENT' };
          const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostWith2FAPolicyAdmin);
          expect(result.errors).to.exist;
          expect(result.errors![0].extensions.code).to.eq('2FA_REQUIRED');
          await expense.reload();
          expect(expense.status).to.eq('APPROVED');
        });

        it('schedules the expense when the host admin provides a 2FA code', async () => {
          const secret = generateSecret({ length: 64 });
          await UserTwoFactorMethod.create({
            UserId: hostWith2FAPolicyAdmin.id,
            method: TwoFactorMethod.TOTP,
            name: 'TOTP',
            data: { secret: crypto.encrypt(secret) },
          });

          const expense = await fakeApprovedPaypalExpense();
          await expense.update({ data: { ...expense.data, existingKey: 'kept' } });
          const mutationParams = { expenseId: expense.id, action: 'SCHEDULE_FOR_PAYMENT' };
          const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostWith2FAPolicyAdmin, null, {
            [TwoFactorAuthenticationHeader]: `totp ${generateSync({ secret })}`,
          });
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.processExpense.status).to.eq('SCHEDULED_FOR_PAYMENT');

          // Who scheduled the payout is recorded with the status, for the PayPal payout cron, without losing other data
          await expense.reload();
          expect(expense.data.scheduledForPaymentByUserId).to.eq(hostWith2FAPolicyAdmin.id);
          expect(expense.data.existingKey).to.eq('kept');
        });
      });

      describe('with the payouts rolling limit', () => {
        let rollingLimitHost: Collective,
          rollingLimitHostAdmin: User,
          rollingLimitCollective: Collective,
          secret: string;

        const connectPaypal = () =>
          fakeConnectedAccount({
            CollectiveId: rollingLimitHost.id,
            service: 'paypal',
            clientId: randStr('client-'),
            token: 'faketoken',
          });

        const fakeApprovedPaypalExpense = async (amount: number) => {
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.PAYPAL });
          return fakeExpense({
            amount,
            currency: 'USD',
            CollectiveId: rollingLimitCollective.id,
            status: 'APPROVED',
            PayoutMethodId: payoutMethod.id,
          });
        };

        const schedule = (expense: Expense, headers: Record<string, string> | undefined = undefined) =>
          graphqlQueryV2(
            processExpenseMutation,
            { expenseId: expense.id, action: 'SCHEDULE_FOR_PAYMENT' },
            rollingLimitHostAdmin,
            null,
            headers,
          );

        before(async () => {
          await resetCaches();
          rollingLimitHostAdmin = await fakeUser();
          rollingLimitHost = await fakeActiveHost({
            admin: rollingLimitHostAdmin.collective,
            currency: 'USD',
            settings: {
              features: { paypalPayouts: true },
              payoutsTwoFactorAuth: { enabled: true, rollingLimit: 500_00 },
            },
          });
          await fakePlatformSubscription({
            CollectiveId: rollingLimitHost.id,
            plan: { features: { [FEATURE.PAYPAL_PAYOUTS]: true } },
          });
          rollingLimitCollective = await fakeCollective({ HostCollectiveId: rollingLimitHost.id, currency: 'USD' });
          await fakeTransaction({
            type: 'CREDIT',
            CollectiveId: rollingLimitCollective.id,
            HostCollectiveId: rollingLimitHost.id,
            amount: 10_000_00,
            currency: 'USD',
          });
          await rollingLimitHostAdmin.populateRoles();
          secret = generateSecret({ length: 64 });
          await UserTwoFactorMethod.create({
            UserId: rollingLimitHostAdmin.id,
            method: TwoFactorMethod.TOTP,
            name: 'TOTP',
            data: { secret: crypto.encrypt(secret) },
          });
        });

        it('does not count a payout that could not be scheduled', async () => {
          // A 2FA code opens the session and restarts the count
          const paypalAccount = await connectPaypal();
          const first = await schedule(await fakeApprovedPaypalExpense(100_00), {
            [TwoFactorAuthenticationHeader]: `totp ${generateSync({ secret })}`,
          });
          expect(first.errors).to.not.exist;

          // PayPal is disconnected: 400 is counted by the 2FA check, then scheduling fails
          await paypalAccount.destroy();
          const failing = await fakeApprovedPaypalExpense(400_00);
          const failed = await schedule(failing);
          expect(failed.errors).to.exist;
          expect(failed.errors![0].extensions.code).to.not.eq('2FA_REQUIRED');
          await failing.reload();
          expect(failing.status).to.eq('APPROVED');

          // The failed 400 was released: another 400 still fits in the 500 limit without a new code
          await connectPaypal();
          const next = await schedule(await fakeApprovedPaypalExpense(400_00));
          next.errors && console.error(next.errors);
          expect(next.errors).to.not.exist;
          expect(next.data.processExpense.status).to.eq('SCHEDULED_FOR_PAYMENT');
        });
      });
    });

    describe('UNSCHEDULE_PAYMENT', () => {
      let sandbox: SinonSandbox, wiseHost: Collective, wiseHostAdmin: User, wiseCollective: Collective;

      before(async () => {
        wiseHostAdmin = await fakeUser();
        wiseHost = await fakeActiveHost({
          admin: wiseHostAdmin.collective,
          currency: 'USD',
        });
        await fakePlatformSubscription({
          CollectiveId: wiseHost.id,
          plan: { features: { [FEATURE.TRANSFERWISE]: true } },
        });
        wiseCollective = await fakeCollective({ HostCollectiveId: wiseHost.id, currency: 'USD' });
        await fakeTransaction({
          type: 'CREDIT',
          CollectiveId: wiseCollective.id,
          HostCollectiveId: wiseHost.id,
          amount: 1000e2,
          currency: 'USD',
        });
        await fakeConnectedAccount({ CollectiveId: wiseHost.id, service: 'transferwise', token: 'faketoken' });
        await wiseHostAdmin.populateRoles();
      });

      beforeEach(() => {
        sandbox = createSandbox();
      });

      afterEach(() => {
        sandbox.restore();
      });

      it('unschedules a Wise expense and the rest of its batch', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.BANK_ACCOUNT });
        const batchGroup = { id: 'unschedule-mutation-batch', version: 3 } as BatchGroup;
        const [expense, otherExpenseInBatch] = await Promise.all(
          [1, 2].map(() =>
            fakeExpense({
              amount: 1000,
              CollectiveId: wiseCollective.id,
              status: 'SCHEDULED_FOR_PAYMENT',
              PayoutMethodId: payoutMethod.id,
              data: { batchGroup, quote: { id: 'fake-quote' } },
            }),
          ),
        );

        // Only stub the Wise API: the provider itself runs and resets the status of every expense in the batch
        sandbox.stub(transferwiseLib, 'getBatchGroup').resolves(batchGroup);
        const cancelBatchGroup = sandbox
          .stub(transferwiseLib, 'cancelBatchGroup')
          .resolves({ ...batchGroup, status: 'MARKED_FOR_CANCELLATION' });

        const mutationParams = { expenseId: expense.id, action: 'UNSCHEDULE_PAYMENT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, wiseHostAdmin);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.processExpense.status).to.eq('APPROVED');
        expect(cancelBatchGroup.calledOnce).to.be.true;

        await Promise.all([expense.reload(), otherExpenseInBatch.reload()]);
        expect(expense.status).to.eq('APPROVED');
        expect(expense.lastEditedById).to.eq(wiseHostAdmin.id);
        expect(expense.data).to.not.have.property('batchGroup');
        expect(otherExpenseInBatch.status).to.eq('APPROVED');

        const activities = await models.Activity.findAll({
          where: { ExpenseId: expense.id, type: 'collective.expense.unscheduledForPayment' },
        });
        expect(activities).to.have.length(1);
      });

      it('unschedules two expenses of the same batch at the same time', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.BANK_ACCOUNT });
        const batchGroup = { id: 'unschedule-twice-batch', version: 3 } as BatchGroup;
        const expenses = await multiple(fakeExpense, 2, {
          amount: 1000,
          CollectiveId: wiseCollective.id,
          status: 'SCHEDULED_FOR_PAYMENT',
          PayoutMethodId: payoutMethod.id,
          data: { batchGroup, quote: { id: 'fake-quote' } },
        });

        // Both requests lock their expense before the batch is loaded, and the second one completes while the first one
        // is still waiting for Wise
        const bothStarted = Promise.withResolvers<void>();
        const oneCompleted = Promise.withResolvers<void>();
        const getBatchGroup = sandbox.stub(transferwiseLib, 'getBatchGroup').callsFake(async () => {
          getBatchGroup.callCount === 2 && bothStarted.resolve();
          await bothStarted.promise;
          return batchGroup;
        });
        const cancelBatchGroup = sandbox.stub(transferwiseLib, 'cancelBatchGroup').callsFake(async () => {
          cancelBatchGroup.callCount === 1 && (await oneCompleted.promise);
          return { ...batchGroup, status: 'MARKED_FOR_CANCELLATION' };
        });

        const results = await Promise.all(
          expenses.map(async ({ id }) => {
            const mutationParams = { expenseId: id, action: 'UNSCHEDULE_PAYMENT' };
            const result = await graphqlQueryV2(processExpenseMutation, mutationParams, wiseHostAdmin);
            oneCompleted.resolve();
            return result;
          }),
        );

        for (const result of results) {
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.processExpense.status).to.eq('APPROVED');
        }
        for (const expense of expenses) {
          await expense.reload();
          expect(expense.status).to.eq('APPROVED');
          expect(expense.data.isLocked).to.be.false;
          expect(expense.data).to.not.have.property('batchGroup');
        }
      });

      it('does not call Wise if the expense changed since it was loaded', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.BANK_ACCOUNT });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: wiseCollective.id,
          status: 'SCHEDULED_FOR_PAYMENT',
          PayoutMethodId: payoutMethod.id,
          data: { batchGroup: { id: 'fake-batch-group' }, isLocked: true },
        });
        const unscheduleStub = sandbox.stub(paymentProviders.transferwise, 'unscheduleExpenseForPayment');

        const mutationParams = { expenseId: expense.id, action: 'UNSCHEDULE_PAYMENT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, wiseHostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include('already been processed');
        expect(unscheduleStub.called).to.be.false;
      });

      it('does not override a status changed after the Wise batch was canceled', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.BANK_ACCOUNT });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: wiseCollective.id,
          status: 'SCHEDULED_FOR_PAYMENT',
          PayoutMethodId: payoutMethod.id,
          data: { batchGroup: { id: 'fake-batch-group' } },
        });

        sandbox.stub(paymentProviders.transferwise, 'unscheduleExpenseForPayment').callsFake(async () => {
          await models.Expense.update({ status: 'APPROVED', data: {} }, { where: { id: expense.id } });
          // Concurrent request landing right after the provider committed
          await models.Expense.update({ status: 'PENDING' }, { where: { id: expense.id } });
        });

        const mutationParams = { expenseId: expense.id, action: 'UNSCHEDULE_PAYMENT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, wiseHostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include('The status of this expense changed (PENDING)');
        await expense.reload();
        expect(expense.status).to.eq('PENDING');
      });

      it('SCHEDULE_FOR_PAYMENT does not override a status changed while the provider reloads the expense', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.BANK_ACCOUNT });
        const expense = await fakeExpense({
          amount: 1000,
          currency: 'USD',
          CollectiveId: wiseCollective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
        });

        sandbox.stub(paymentProviders.transferwise, 'quoteExpense').resolves({
          payOut: 'BANK_TRANSFER',
          paymentOption: { fee: { total: 1 }, sourceCurrency: 'USD', targetCurrency: 'USD', disabled: false },
        } as unknown as ExpenseDataQuoteV3);
        // Like the real implementation, the provider reloads the expense instance it receives
        sandbox
          .stub(paymentProviders.transferwise, 'scheduleExpenseForPayment')
          .callsFake(async (expenseInstance: Expense) => {
            // Concurrent unapprove while the Wise transfer is being created
            await models.Expense.update({ status: 'PENDING' }, { where: { id: expense.id } });
            await expenseInstance.reload();
            return expenseInstance;
          });

        const mutationParams = { expenseId: expense.id, action: 'SCHEDULE_FOR_PAYMENT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, wiseHostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include('The status of this expense changed (PENDING)');
        await expense.reload();
        expect(expense.status).to.eq('PENDING');
      });

      it('SCHEDULE_FOR_PAYMENT does not call Wise if the expense is being processed', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.BANK_ACCOUNT });
        const expense = await fakeExpense({
          amount: 1000,
          currency: 'USD',
          CollectiveId: wiseCollective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
          data: { isLocked: true },
        });
        const quoteStub = sandbox.stub(paymentProviders.transferwise, 'quoteExpense');
        const scheduleStub = sandbox.stub(paymentProviders.transferwise, 'scheduleExpenseForPayment');

        const mutationParams = { expenseId: expense.id, action: 'SCHEDULE_FOR_PAYMENT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, wiseHostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include('already been processed');
        expect(quoteStub.called).to.be.false;
        expect(scheduleStub.called).to.be.false;
      });

      it('SCHEDULE_FOR_PAYMENT holds the processing lock while Wise is called', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.BANK_ACCOUNT });
        const expense = await fakeExpense({
          amount: 1000,
          currency: 'USD',
          CollectiveId: wiseCollective.id,
          status: 'APPROVED',
          PayoutMethodId: payoutMethod.id,
        });

        const quote = {
          payOut: 'BANK_TRANSFER',
          paymentOption: { fee: { total: 1 }, sourceCurrency: 'USD', targetCurrency: 'USD', disabled: false },
        } as unknown as ExpenseDataQuoteV3;
        sandbox.stub(paymentProviders.transferwise, 'quoteExpense').resolves(quote);
        let concurrentResult, isLockedDuringWiseCall;
        sandbox
          .stub(paymentProviders.transferwise, 'scheduleExpenseForPayment')
          .callsFake(async (expenseInstance: Expense) => {
            // Like the real implementation, store the quote by spreading the data of the instance it receives
            await expenseInstance.update({ data: { ...expenseInstance.data, quote } });
            isLockedDuringWiseCall = (await models.Expense.findByPk(expense.id))!.data?.isLocked;
            // Another admin tries to unapprove while the Wise transfer is being created
            concurrentResult = await graphqlQueryV2(
              processExpenseMutation,
              { expenseId: expense.id, action: 'UNAPPROVE' },
              wiseHostAdmin,
            );
            await expenseInstance.reload();
            return expenseInstance;
          });

        const mutationParams = { expenseId: expense.id, action: 'SCHEDULE_FOR_PAYMENT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, wiseHostAdmin);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.processExpense.status).to.eq('SCHEDULED_FOR_PAYMENT');

        expect(isLockedDuringWiseCall).to.be.true;
        expect(concurrentResult!.errors).to.exist;
        expect(concurrentResult!.errors[0].message).to.include('currently being processed');

        await expense.reload();
        expect(expense.status).to.eq('SCHEDULED_FOR_PAYMENT');
        expect(expense.data.isLocked).to.be.false;
      });

      it('unschedules a non-Wise expense', async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const expense = await fakeExpense({
          amount: 1000,
          CollectiveId: wiseCollective.id,
          status: 'SCHEDULED_FOR_PAYMENT',
          PayoutMethodId: payoutMethod.id,
        });

        const mutationParams = { expenseId: expense.id, action: 'UNSCHEDULE_PAYMENT' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, wiseHostAdmin);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.processExpense.status).to.eq('APPROVED');
      });
    });

    describe('MARK_AS_INCOMPLETE', () => {
      let sandbox: SinonSandbox, emailSendMessageSpy: SinonSpy;

      beforeEach(() => {
        sandbox = createSandbox();
        emailSendMessageSpy = sandbox.spy(emailLib, 'sendMessage');
      });

      afterEach(() => {
        emailSendMessageSpy.restore();
        sandbox.restore();
      });

      it('marks expense as Incomplete sends user an email', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'ERROR' });
        const mutationParams = { expenseId: expense.id, action: 'MARK_AS_INCOMPLETE' };
        const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);

        expect(result.data.processExpense.status).to.eq('INCOMPLETE');

        await waitForCondition(() => emailSendMessageSpy.callCount > 0);
        expect(emailSendMessageSpy.firstCall.args[2]).to.contain('flagged as incomplete and requires your attention');
      });

      it('adds comment to the expense', async () => {
        const expense = await fakeExpense({ CollectiveId: collective.id, status: 'ERROR' });
        const mutationParams = {
          expenseId: expense.id,
          action: 'MARK_AS_INCOMPLETE',
          message: 'You missed your address',
        };
        await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);
        await expense.reload();
        expect(expense.status).to.eq('INCOMPLETE');

        const comments = await getComments(expense);
        expect(comments.length).to.eq(1);
        expect(comments[0].CreatedByUserId).to.eq(hostAdmin.id);
        expect(comments[0].html).to.eq('You missed your address');
      });
    });

    it('sets the PayoutMethodId on transactions correctly after editing the expense', async () => {
      // Create a new collective to make sure the balance is empty
      const testCollective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin.collective });
      const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
      const expense = await fakeExpense({
        amount: 1000,
        CollectiveId: testCollective.id,
        status: 'APPROVED',
        PayoutMethodId: payoutMethod.id,
      });

      // Updates the collective balance and pay the expense
      await fakeTransaction({ type: 'CREDIT', CollectiveId: testCollective.id, amount: expense.amount });
      await payExpense(makeRequest(hostAdmin), { id: expense.id });

      const mutationParams = { expenseId: expense.id, action: 'MARK_AS_UNPAID' };
      await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);

      const originalTransactions = await models.Transaction.findAll({ where: { ExpenseId: expense.id } });
      expect(originalTransactions.every(tx => tx.PayoutMethodId === payoutMethod.id)).to.equal(true);

      const newPayoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
      await expense.update({ PayoutMethodId: newPayoutMethod.id });

      await fakeTransaction({ type: 'CREDIT', CollectiveId: testCollective.id, amount: expense.amount });
      await payExpense(makeRequest(hostAdmin), { id: expense.id });

      const newTransactions = await models.Transaction.findAll({
        where: { ExpenseId: expense.id },
        order: [['id', 'ASC']],
      });
      expect(newTransactions.slice(-2).every(tx => tx.PayoutMethodId === newPayoutMethod.id)).to.equal(true);
    });
  });

  describe('processExpense > PAY > with 2FA payouts', () => {
    const fee = 1.74;
    let collective: Collective,
      host: Collective,
      collectiveAdmin,
      hostAdmin: User,
      sandbox: SinonSandbox,
      expense1: Expense,
      expense2: Expense,
      expense3: Expense,
      expense4: Expense,
      user: User,
      payoutMethod: PayoutMethod;
    const quote = {
      payOut: 'BANK_TRANSFER',
      paymentOption: {
        payInProduct: 'BALANCE',
        fee: { total: fee },
        payIn: 'BALANCE',
        sourceCurrency: 'USD',
        targetCurrency: 'EUR',
        payOut: 'BANK_TRANSFER',
        disabled: false,
      },
    } as unknown as ExpenseDataQuoteV3;

    before(() => {
      sandbox = createSandbox();
      sandbox
        .stub(paymentProviders.transferwise, 'payExpense')
        .resolves({ quote } as unknown as Awaited<ReturnType<typeof paymentProviders.transferwise.payExpense>>);
      sandbox.stub(paymentProviders.transferwise, 'quoteExpense').resolves(quote);
    });

    after(() => sandbox.restore());

    before(async () => {
      await resetCaches();
      hostAdmin = await fakeUser();
      user = await fakeUser();
      collectiveAdmin = await fakeUser();
      host = await fakeActiveHost({
        admin: hostAdmin.collective,
        settings: { payoutsTwoFactorAuth: { enabled: true, rollingLimit: 50000 } },
      });
      await fakePlatformSubscription({
        CollectiveId: host.id,
        plan: { features: { [FEATURE.PAYPAL_PAYOUTS]: true, [FEATURE.TRANSFERWISE]: true } },
      });
      collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin.collective });
      await hostAdmin.populateRoles();
      await addFunds(user, host, collective, 15000000);
      await fakeConnectedAccount({
        CollectiveId: host.id,
        service: 'transferwise',
        token: 'faketoken',
        data: { type: 'business', id: 0 },
      });
      payoutMethod = await fakePayoutMethod({
        type: PayoutMethodTypes.BANK_ACCOUNT,
        data: {
          accountHolderName: 'Mopsa Mopsa',
          currency: 'EUR',
          type: 'iban',
          legalType: 'PRIVATE',
          details: {
            IBAN: 'DE89370400440532013000',
          },
        },
      });
      expense1 = await fakeExpense({
        payoutMethod: 'transferwise',
        status: expenseStatus.APPROVED,
        amount: 10000,
        CollectiveId: collective.id,
        UserId: user.id,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
        type: 'INVOICE',
        description: 'January Invoice',
      });
      expense2 = await fakeExpense({
        payoutMethod: 'transferwise',
        status: expenseStatus.APPROVED,
        amount: 30000,
        CollectiveId: collective.id,
        UserId: user.id,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
        type: 'INVOICE',
        description: 'January Invoice',
      });
      expense3 = await fakeExpense({
        payoutMethod: 'transferwise',
        status: expenseStatus.APPROVED,
        amount: 15000,
        CollectiveId: collective.id,
        UserId: user.id,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
        type: 'INVOICE',
        description: 'January Invoice',
      });
      expense4 = await fakeExpense({
        payoutMethod: 'transferwise',
        status: expenseStatus.APPROVED,
        amount: 20000,
        CollectiveId: collective.id,
        UserId: user.id,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
        type: 'INVOICE',
        description: 'January Invoice',
      });
    });

    it('Tries to pay the expense but 2FA is enabled so the 2FA code needs to be entered', async () => {
      const mutationParams = { expenseId: expense1.id, action: 'PAY' };
      const result = await graphqlQueryV2(processExpenseMutation, mutationParams, hostAdmin);

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Host has two-factor authentication enabled for large payouts.');
    });

    it('Pays multiple expenses - 2FA is asked for the first time and after the limit is exceeded', async () => {
      const secret = generateSecret({ length: 64 });
      const encryptedToken = crypto.encrypt(secret);
      await UserTwoFactorMethod.create({
        UserId: hostAdmin.id,
        method: TwoFactorMethod.TOTP,
        name: 'TOTP',
        data: {
          secret: encryptedToken,
        },
      });

      const twoFactorAuthenticatorCode = generateSync({ secret });

      // process expense 1 giving 2FA the first time - limit will be set to 0/500
      const expenseMutationParams1 = {
        expenseId: expense1.id,
        action: 'PAY',
      };
      const result1 = await graphqlQueryV2(processExpenseMutation, expenseMutationParams1, hostAdmin, null, {
        [TwoFactorAuthenticationHeader]: `totp ${twoFactorAuthenticatorCode}`,
      });

      result1.errors && console.error(result1.errors);
      expect(result1.errors).to.not.exist;
      expect(result1.data.processExpense.status).to.eq('PROCESSING');

      // process expense 2, no 2FA code - limit will be 300/500
      const expenseMutationParams2 = {
        expenseId: expense2.id,
        action: 'PAY',
      };
      const result2 = await graphqlQueryV2(processExpenseMutation, expenseMutationParams2, hostAdmin);

      expect(result2.errors).to.not.exist;
      expect(result2.data.processExpense.status).to.eq('PROCESSING');

      // process expense 3, no 2FA code - limit will be 450/500
      const expenseMutationParams3 = {
        expenseId: expense3.id,
        action: 'PAY',
      };
      const result3 = await graphqlQueryV2(processExpenseMutation, expenseMutationParams3, hostAdmin);
      result3.errors && console.error(result3.errors);
      expect(result3.errors).to.not.exist;
      expect(result3.data.processExpense.status).to.eq('PROCESSING');

      // process expense 4, no 2FA code - limit will be exceeded and we will be asked to enter the 2FA code again
      const expenseMutationParams4 = {
        expenseId: expense4.id,
        action: 'PAY',
      };
      const result4 = await graphqlQueryV2(processExpenseMutation, expenseMutationParams4, hostAdmin);

      expect(result4.errors).to.exist;
      expect(result4.errors![0].message).to.eq('Two-factor authentication required');
      expect(result4.errors![0].extensions.code).to.eq('2FA_REQUIRED');
    });

    it('authorizes users based on their active session', async () => {
      const [expense1, expense2] = await multiple(fakeExpense, 2, {
        payoutMethod: 'transferwise',
        status: expenseStatus.APPROVED,
        amount: 10000,
        CollectiveId: collective.id,
        UserId: user.id,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
        type: 'INVOICE',
      });

      const secret = generateSecret({ length: 64 });
      const encryptedToken = crypto.encrypt(secret);
      await UserTwoFactorMethod.create({
        UserId: hostAdmin.id,
        method: TwoFactorMethod.TOTP,
        name: 'TOTP',
        data: {
          secret: encryptedToken,
        },
      });

      const twoFactorAuthenticatorCode = generateSync({ secret });

      // Fails the first time with session 1
      const result1 = await graphqlQueryV2(
        processExpenseMutation,
        {
          expenseId: expense1.id,
          action: 'PAY',
        },
        hostAdmin,
        {
          sessionId: '1',
        },
      );
      expect(result1.errors).to.exist;
      expect(result1.errors![0].message).to.eq('Two-factor authentication required');
      expect(result1.errors![0].extensions.code).to.eq('2FA_REQUIRED');

      // It works with session 1
      const result2 = await graphqlQueryV2(
        processExpenseMutation,
        {
          expenseId: expense1.id,
          action: 'PAY',
        },
        hostAdmin,
        null,
        {
          [TwoFactorAuthenticationHeader]: `totp ${twoFactorAuthenticatorCode}`,
        },
      );
      expect(result2.errors).to.not.exist;
      expect(result2.data.processExpense.status).to.eq('PROCESSING');

      // It fails with session 2
      const result3 = await graphqlQueryV2(
        processExpenseMutation,
        {
          expenseId: expense2.id,
          action: 'PAY',
        },
        hostAdmin,
        {
          sessionId: '2',
        },
      );
      expect(result3.errors).to.exist;
      expect(result3.errors![0].message).to.eq('Two-factor authentication required');
      expect(result3.errors![0].extensions.code).to.eq('2FA_REQUIRED');
    });

    describe('amount counted towards the rolling limit', () => {
      let admin: User, twoFactorHeaders: { 'x-two-factor-authentication': string }, cacheKey: string;

      const fakeBankAccountExpense = (amount: number) =>
        fakeExpense({
          payoutMethod: 'transferwise',
          status: expenseStatus.APPROVED,
          amount,
          CollectiveId: collective.id,
          UserId: user.id,
          currency: 'USD',
          PayoutMethodId: payoutMethod.id,
          type: 'INVOICE',
        });

      // "Pay" is always rejected for PayPal, once the rolling limit has been checked
      const fakePaypalExpense = async (amount: number) => {
        const paypalPayoutMethod = await fakePayoutMethod({
          type: PayoutMethodTypes.PAYPAL,
          CollectiveId: user.CollectiveId,
        });
        return fakeExpense({
          status: expenseStatus.APPROVED,
          amount,
          CollectiveId: collective.id,
          UserId: user.id,
          FromCollectiveId: user.CollectiveId,
          currency: 'USD',
          PayoutMethodId: paypalPayoutMethod.id,
          type: 'INVOICE',
        });
      };

      const pay = (
        expense: Expense,
        headers: Record<string, string> | undefined = undefined,
        paymentParams: Record<string, unknown> | undefined = undefined,
      ) =>
        graphqlQueryV2(
          processExpenseMutation,
          { expenseId: expense.id, action: 'PAY', paymentParams },
          admin,
          null,
          headers,
        );

      const expectPaid = (result: TestResult) => {
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.processExpense.status).to.eq('PROCESSING');
      };

      const expectFailedAfterRollingLimitCheck = (result: TestResult) => {
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.not.eq('2FA_REQUIRED');
      };

      const expectTwoFactorRequired = (result: TestResult) => {
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.eq('2FA_REQUIRED');
      };

      // Each test gets its own admin, as the amount paid since the last 2FA token is remembered per admin and host.
      // The rolling limit of the host is 500.00.
      beforeEach(async () => {
        admin = await fakeUser();
        await host.addUserWithRole(admin, 'ADMIN');
        await admin.populateRoles();
        const secret = generateSecret({ length: 64 });
        await UserTwoFactorMethod.create({
          UserId: admin.id,
          method: TwoFactorMethod.TOTP,
          name: 'TOTP',
          data: { secret: crypto.encrypt(secret) },
        });
        twoFactorHeaders = { [TwoFactorAuthenticationHeader]: `totp ${generateSync({ secret })}` };
        // What is remembered for this admin and host: the cache key of the current count
        cacheKey = `${admin.id}_2fa_payment_limit_${host.id}`;
      });

      describe('when payments fail', () => {
        it('is not lowered', async () => {
          // Pay 100.00 with a 2FA token, then 300.00 without: 300.00 counted
          expectPaid(await pay(await fakeBankAccountExpense(10000), twoFactorHeaders));
          expectPaid(await pay(await fakeBankAccountExpense(30000)));

          // Failed attempts must leave the count as it was
          const paypalExpense = await fakePaypalExpense(5000);
          for (let i = 0; i < 4; i++) {
            expectFailedAfterRollingLimitCheck(await pay(paypalExpense));
          }

          // 300.00 + 250.00 is over the limit
          expectTwoFactorRequired(await pay(await fakeBankAccountExpense(25000)));
        });

        it('does not include the failed payments', async () => {
          expectPaid(await pay(await fakeBankAccountExpense(10000), twoFactorHeaders));
          expectPaid(await pay(await fakeBankAccountExpense(30000)));

          const paypalExpense = await fakePaypalExpense(5000);
          for (let i = 0; i < 4; i++) {
            expectFailedAfterRollingLimitCheck(await pay(paypalExpense));
          }

          // 300.00 + 200.00 is exactly the limit: the 4 failed attempts of 50.00 are not part of the count
          expectPaid(await pay(await fakeBankAccountExpense(20000)));
        });

        it('is not lowered by a failed payment larger than the amount counted so far', async () => {
          expectPaid(await pay(await fakeBankAccountExpense(10000), twoFactorHeaders));
          expectPaid(await pay(await fakeBankAccountExpense(5000)));

          // 50.00 counted, each failed attempt is for 400.00
          const paypalExpense = await fakePaypalExpense(40000);
          for (let i = 0; i < 4; i++) {
            expectFailedAfterRollingLimitCheck(await pay(paypalExpense));
          }

          // 50.00 + 480.00 is over the limit
          expectTwoFactorRequired(await pay(await fakeBankAccountExpense(48000)));
        });

        it('is not lowered by a payment that fails after a new 2FA token restarted the count', async () => {
          const payWithWise = paymentProviders.transferwise.payExpense as SinonStub;
          const slowExpense = await fakeBankAccountExpense(30000);
          let signalReachedWise: (value: void | PromiseLike<void>) => void, failSlowWisePayment, slowPayment;
          const hasReachedWise = new Promise<void>(resolve => {
            signalReachedWise = resolve;
          });
          const slowWisePayment = new Promise((_, reject) => {
            failSlowWisePayment = reject;
          });
          payWithWise.callsFake(async (_connectedAccount, _payoutMethod, expense) => {
            if (expense.id === slowExpense.id) {
              signalReachedWise();
              return slowWisePayment;
            }
            return { quote };
          });

          try {
            // 300.00 counted for a payment that stays in flight
            expectPaid(await pay(await fakeBankAccountExpense(10000), twoFactorHeaders));
            slowPayment = pay(slowExpense);
            const returnedEarly = slowPayment.then(result => {
              throw new Error(`The payout returned before reaching Wise: ${JSON.stringify(result.errors)}`);
            });
            await Promise.race([hasReachedWise, returnedEarly]);

            // 300.00 more is over the limit: a new 2FA token restarts the count, then 300.00 is counted again
            const expense = await fakeBankAccountExpense(30000);
            expectTwoFactorRequired(await pay(expense));
            expectPaid(await pay(expense, twoFactorHeaders));
            expectPaid(await pay(await fakeBankAccountExpense(30000)));

            // The payment in flight fails: what it takes back was counted before the new token
            failSlowWisePayment!(new Error('Wise is down'));
            const slowResult = await slowPayment;
            expect(slowResult.errors![0].message).to.contain('Wise is down');

            // 300.00 + 250.00 is over the limit
            expectTwoFactorRequired(await pay(await fakeBankAccountExpense(25000)));
          } finally {
            // Let the payment in flight end, whatever happened above, before the next test uses the stub
            failSlowWisePayment!(new Error('Wise is down'));
            await slowPayment;
            payWithWise.resetBehavior();
            payWithWise.resolves({ quote });
          }
        });

        it('does not include a payment refused for its accounting category', async () => {
          expectPaid(await pay(await fakeBankAccountExpense(10000), twoFactorHeaders));
          expectPaid(await pay(await fakeBankAccountExpense(30000)));

          const missingCategory = { id: idEncode(999999999, IDENTIFIER_TYPES.ACCOUNTING_CATEGORY) };
          expectFailedAfterRollingLimitCheck(
            await pay(await fakeBankAccountExpense(20000), undefined, { balanceAccountingCategory: missingCategory }),
          );

          // 300.00 + 200.00 is exactly the limit: the refused payment of 200.00 is not part of the count
          expectPaid(await pay(await fakeBankAccountExpense(20000)));
        });
      });

      describe('when payments are made at the same time', () => {
        it('includes them all', async () => {
          expectPaid(await pay(await fakeBankAccountExpense(10000), twoFactorHeaders));

          // Only one payout of 300.00 fits without a new 2FA token
          const expenses = await Promise.all([30000, 30000, 30000, 30000].map(fakeBankAccountExpense));
          const results = await Promise.all(expenses.map(expense => pay(expense)));

          const paid = results.filter(result => !result.errors);
          const refused = results.filter(result => result.errors);
          expect(paid).to.have.length(1);
          expect(refused).to.have.length(3);
          refused.forEach(expectTwoFactorRequired);

          // The refused payouts are not part of the count: 300.00 + 200.00 is exactly the limit
          expectPaid(await pay(await fakeBankAccountExpense(20000)));
        });
      });

      describe('when what is remembered expires or is not valid', () => {
        it('requires a 2FA token once the count expired', async () => {
          expectPaid(await pay(await fakeBankAccountExpense(10000), twoFactorHeaders));
          expectPaid(await pay(await fakeBankAccountExpense(40000)));

          await cache.delete(await cache.get(cacheKey));

          // The 2FA session is still valid, but nothing says how much was paid in it
          expectTwoFactorRequired(await pay(await fakeBankAccountExpense(5000)));
        });

        it('requires a 2FA token if the count expires while a payout is being checked', async () => {
          expectPaid(await pay(await fakeBankAccountExpense(10000), twoFactorHeaders));
          expectPaid(await pay(await fakeBankAccountExpense(40000)));

          // Make the count expire right after the payout has read which one is the current count
          const sandbox = createSandbox();
          const getFromCache = cache.get;
          let expiredCountKey;
          sandbox.stub(cache, 'get').callsFake(async (key, ...args) => {
            const value = await getFromCache(key, ...args);
            if (key === cacheKey) {
              expiredCountKey = value;
              await cache.delete(expiredCountKey);
            }
            return value;
          });

          try {
            expectTwoFactorRequired(await pay(await fakeBankAccountExpense(5000)));
          } finally {
            sandbox.restore();
          }

          // The count must not have been recreated from zero: 480.00 would then fit without a token
          expect(expiredCountKey).to.be.a('string');
          expect(await cache.get(expiredCountKey!)).to.be.undefined;
          expectTwoFactorRequired(await pay(await fakeBankAccountExpense(48000)));
        });

        it('requires a 2FA token if what is remembered is not valid', async () => {
          expectPaid(await pay(await fakeBankAccountExpense(10000), twoFactorHeaders));
          expectPaid(await pay(await fakeBankAccountExpense(5000)));

          // Including the amounts that were stored under this key before the count had its own key
          for (const invalidValue of [0, 20000, -80000, 100.5, 'not a count', true, { amount: 0 }]) {
            await cache.set(cacheKey, invalidValue, 3600);
            expectTwoFactorRequired(await pay(await fakeBankAccountExpense(5000)));
          }
        });
      });
    });
  });

  describe('draftExpenseAndInviteUser and resendDraftExpenseInvite', () => {
    let sandbox: SinonSandbox, collective: Collective, expense: Expense | null, user: User;

    const draftExpenseAndInviteUserMutation = gql`
      mutation DraftExpenseAndInviteUser(
        $expense: ExpenseInviteDraftInput!
        $account: AccountReferenceInput!
        $skipInvite: Boolean
        $lockedFields: [ExpenseLockableFields]
      ) {
        draftExpenseAndInviteUser(
          expense: $expense
          account: $account
          skipInvite: $skipInvite
          lockedFields: $lockedFields
        ) {
          id
          legacyId
          status
          draft
          lockedFields

          account {
            legacyId
            publicId
          }
        }
      }
    `;
    const resendDraftExpenseInviteMutation = gql`
      mutation ResendDraftExpenseInvite($expense: ExpenseReferenceInput!) {
        resendDraftExpenseInvite(expense: $expense) {
          id
          legacyId
          status
          draft
        }
      }
    `;

    const invoice = {
      description: 'A valid expense',
      type: 'INVOICE',
      recipientNote: 'Hey pal, could you please submit this',
      payee: { name: 'John Doe', email: 'john@doe.co' },
      items: [
        {
          id: 'af89232d-7ac6-4e4f-9781-1c7d35fa76ca',
          url: '',
          amount: 4200,
          incurredAt: '2020-10-08',
          description: 'Goosebemps',
        },
      ],
      payeeLocation: { address: '123 Potatoes street', country: 'BE' },
      currency: 'EUR',
      customData: { customField: 'customValue' },
      tax: [{ type: 'VAT', rate: 0.21 }],
    };

    after(() => sandbox.restore());

    before(async () => {
      sandbox = createSandbox();
      sandbox.stub(emailLib, 'sendMessage').resolves();
      user = await fakeUser();
      collective = await fakeCollective();

      const result = await graphqlQueryV2(
        draftExpenseAndInviteUserMutation,
        { expense: invoice, account: { legacyId: collective.id } },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data).to.exist;
      expect(result.data.draftExpenseAndInviteUser).to.exist;

      const draftedExpense = result.data.draftExpenseAndInviteUser;
      expense = await models.Expense.findByPk(draftedExpense.legacyId);
    });

    it('should fail if the collective is archived', async () => {
      const archivedCollective = await fakeCollective({ isActive: false });
      const result = await graphqlQueryV2(
        draftExpenseAndInviteUserMutation,
        { expense: invoice, account: { legacyId: archivedCollective.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Expenses can only be submitted to active entities.');
    });

    it('should fail if the new organization slug is already taken', async () => {
      const existingAccount = await fakeCollective({ slug: randStr('patchwork-') });
      const result = await graphqlQueryV2(
        draftExpenseAndInviteUserMutation,
        {
          expense: {
            ...invoice,
            payee: { ...invoice.payee, organization: { name: 'Patchwork', slug: existingAccount.slug.toUpperCase() } },
          },
          account: { legacyId: collective.id },
        },
        await fakeUser(),
      );

      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.eq(
        `The URL "${existingAccount.slug}" is already used by another account. Please choose another one.`,
      );
      expect(result.errors[0].extensions.code).to.eq('SLUG_USED');
    });

    it('should accept protected file upload url', async () => {
      const expenseExpenseItemUploadedFile = await fakeUploadedFile({
        kind: 'EXPENSE_ITEM',
        CreatedByUserId: user.id,
      });

      const invoiceUploadedFile = await fakeUploadedFile({
        kind: 'EXPENSE_INVOICE',
        CreatedByUserId: user.id,
      });

      const expenseInput = cloneDeep(invoice) as typeof invoice & { invoiceFile?: { url: string } };
      expenseInput.items[0].url = expenseExpenseItemUploadedFile.url;
      expenseInput.invoiceFile = { url: invoiceUploadedFile.url };
      const result = await graphqlQueryV2(
        draftExpenseAndInviteUserMutation,
        { expense: expenseInput, account: { legacyId: collective.id } },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data?.draftExpenseAndInviteUser?.draft?.items).to.exist;
      expect(result.data.draftExpenseAndInviteUser.draft?.items).to.have.length(1);
      expect(result.data.draftExpenseAndInviteUser.draft?.invoiceFile).to.exist;

      const expectedInvoiceFileUrl = new URL(invoiceUploadedFile.url);
      expectedInvoiceFileUrl.searchParams.set('expenseId', result.data.draftExpenseAndInviteUser.id);
      expect(result.data.draftExpenseAndInviteUser.draft?.invoiceFile.url).to.eql(expectedInvoiceFileUrl.toString());

      const expectedUrl = new URL(expenseExpenseItemUploadedFile.url);
      expectedUrl.searchParams.set('expenseId', result.data.draftExpenseAndInviteUser.id);
      expect(result.data.draftExpenseAndInviteUser.draft.items[0].url).to.eql(expectedUrl.toString());
    });

    it('should create a new DRAFT expense with a draftKey', async () => {
      expect(expense!.status).to.eq(expenseStatus.DRAFT);
      expect(expense!.amount).to.eq(5082); // 4200 + 0.21 * 4200 = 5082
      expect(expense!.data.payeeLocation).to.deep.equal(invoice.payeeLocation);
      expect(expense!.data.payee).to.deep.equal(invoice.payee);
      expect(expense!.data.recipientNote).to.equal(invoice.recipientNote);
      expect(expense!.data.draftKey).to.exist;
      expect(expense!.data.customData).to.deep.equal(invoice.customData);
      expect(expense!.data.taxes).to.deep.equal(invoice.tax);
      expect(expense!.currency).to.equal(invoice.currency);
    });

    it('accepts publicId in AccountReferenceInput for draft account', async () => {
      const publicId = `${EntityShortIdPrefix.Collective}_${collective.id}`;
      await collective.update({ publicId } as Parameters<typeof collective.update>[0]);

      const result = await graphqlQueryV2(
        draftExpenseAndInviteUserMutation,
        { expense: invoice, account: { id: publicId } },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.draftExpenseAndInviteUser).to.exist;
      expect(result.data.draftExpenseAndInviteUser.account.legacyId).to.eq(collective.id);
    });

    it('accepts publicId in ExpenseReferenceInput for resendDraftExpenseInvite', async () => {
      const publicId = `${EntityShortIdPrefix.Expense}_${expense!.id}`;
      await expense!.update({ publicId } as Parameters<Expense['update']>[0]);

      const result = await graphqlQueryV2(resendDraftExpenseInviteMutation, { expense: { id: publicId } }, user);

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.resendDraftExpenseInvite.legacyId).to.eq(expense!.id);
    });

    it('should send an email notifying the invited user to submit the expense', async () => {
      await waitForCondition(() => sendMessageSpy().firstCall);

      const [recipient, subject, body] = sendMessageSpy().firstCall.args;

      expect(recipient).to.eq(invoice.payee.email);
      expect(subject).to.include(collective.name);
      expect(subject).to.include('wants to send funds to');
      expect(body).to.include(
        `href="http://localhost:3000/${collective.slug}/expenses/${expense!.id}?key&#x3D;${expense!.data.draftKey}"`,
      );
      expect(body).to.include('<td>Hey pal, could you please submit this</td>');
      expect(body).to.include('<td>Goosebemps</td>');
      expect(body).to.include('<td>42,00 €</td>');
    });

    it('should resend the invite email', async () => {
      const result = await graphqlQueryV2(
        resendDraftExpenseInviteMutation,
        { expense: { legacyId: expense!.id } },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      await waitForCondition(() => sendMessageSpy().secondCall);

      const [recipient] = sendMessageSpy().secondCall.args;
      expect(recipient).to.eq(invoice.payee.email);
    });

    it('should invite an existing user', async () => {
      // Bypass RateLimit
      // sandbox.clock.tick(1000 * 10);
      const existingUser = await fakeUser();
      const expense = { ...invoice, payee: { id: existingUser.collective!.id } };
      const result = await graphqlQueryV2(
        draftExpenseAndInviteUserMutation,
        { expense, account: { legacyId: collective.id } },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const email = await waitForCondition(() => {
        return sendMessageSpy()
          .getCalls()
          .find(call => call.firstArg === existingUser.email);
      });

      const [recipient] = email.args;
      expect(recipient).to.eq(existingUser.email);
    });

    it('keeps the invitation with the account given by slug when this account is renamed', async () => {
      const payeeAdmin = await fakeUser();
      const payee = await fakeOrganization({ admin: payeeAdmin });
      const { slug } = payee;
      const result = await graphqlQueryV2(
        draftExpenseAndInviteUserMutation,
        { expense: { ...invoice, payee: { slug } }, account: { legacyId: collective.id }, skipInvite: true },
        await fakeUser(),
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const draft = (await models.Expense.findByPk(result.data.draftExpenseAndInviteUser.legacyId))!;
      expect(draft.data.payee).to.include({ id: payee.id, slug, name: payee.name });

      await payee.update({ slug: randStr('renamed-') });
      const mutationParams = { expenseId: draft.id, action: 'DECLINE_INVITED_EXPENSE' };
      const declineResult = await graphqlQueryV2(processExpenseMutation, mutationParams, payeeAdmin);
      declineResult.errors && console.error(declineResult.errors);
      expect(declineResult.errors).to.not.exist;
      expect(declineResult.data.processExpense.status).to.eq('INVITE_DECLINED');
    });

    it('allows to skip email invitation', async () => {
      sendMessageSpy().resetHistory();
      const result = await graphqlQueryV2(
        draftExpenseAndInviteUserMutation,
        { expense: invoice, account: { legacyId: collective.id }, skipInvite: true },
        user,
      );

      await sleep(100);

      const draftedExpense = result.data.draftExpenseAndInviteUser;
      expense = await models.Expense.findByPk(draftedExpense.legacyId);
      expect(expense!.status).to.eq(expenseStatus.DRAFT);
      expect(sendMessageSpy().callCount).to.eq(0);
    });

    it('allows user to lock expense fields', async () => {
      const result = await graphqlQueryV2(
        draftExpenseAndInviteUserMutation,
        { expense: invoice, account: { legacyId: collective.id }, lockedFields: ['AMOUNT', 'TYPE'] },
        user,
      );

      const draftedExpense = result.data.draftExpenseAndInviteUser;
      expect(draftedExpense.lockedFields).to.deep.equal(['AMOUNT', 'TYPE']);
    });

    it('persists tax idNumbers but redacts them from the public draft payload', async () => {
      const taxIdNumber = 'FRXX-INVITE-123';
      const secondTaxIdNumber = 'GST-INVITE-456';
      // `invoice` is a GraphQL input fixture, so its `tax` entries are widened to strings; the
      // persisted payload accepts the same fields with an `idNumber` per entry.
      const expenseWithTaxIds = {
        ...cloneDeep(invoice),
        tax: [
          { type: 'VAT', rate: 0.21, idNumber: taxIdNumber },
          { type: 'GST', rate: 0.1, idNumber: secondTaxIdNumber },
        ] satisfies ExpenseTaxDefinition[],
      };

      const result = await graphqlQueryV2(
        draftExpenseAndInviteUserMutation,
        { expense: expenseWithTaxIds, account: { legacyId: collective.id }, skipInvite: true },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      // Persisted JSON still accepts tax IDs
      const draftedExpense = (await models.Expense.findByPk(result.data.draftExpenseAndInviteUser.legacyId))!;
      expect(draftedExpense.data.taxes).to.have.length(2);
      expect(draftedExpense.data.taxes![0].idNumber).to.eq(taxIdNumber);
      expect(draftedExpense.data.taxes![1].idNumber).to.eq(secondTaxIdNumber);

      // Creator (authorized) sees the full draft tax objects
      expect(result.data.draftExpenseAndInviteUser.draft.taxes).to.have.length(2);
      expect(result.data.draftExpenseAndInviteUser.draft.taxes[0].idNumber).to.eq(taxIdNumber);
      expect(result.data.draftExpenseAndInviteUser.draft.taxes[1].idNumber).to.eq(secondTaxIdNumber);

      // Anonymous and unrelated viewers receive only non-sensitive tax fields
      const draftQuery = gql`
        query DraftTaxes($id: Int!) {
          expense(expense: { legacyId: $id }) {
            id
            draft
          }
        }
      `;
      const randomUser = await fakeUser();
      for (const viewer of [undefined, randomUser]) {
        const publicResult = await graphqlQueryV2(draftQuery, { id: draftedExpense.id }, viewer);
        publicResult.errors && console.error(publicResult.errors);
        expect(publicResult.errors).to.not.exist;
        expect(publicResult.data.expense.draft.taxes).to.have.length(2);
        expect(publicResult.data.expense.draft.taxes[0].type).to.eq('VAT');
        expect(publicResult.data.expense.draft.taxes[0].rate).to.eq(0.21);
        expect(publicResult.data.expense.draft.taxes[0]).to.not.have.property('idNumber');
        expect(publicResult.data.expense.draft.taxes[1].type).to.eq('GST');
        expect(publicResult.data.expense.draft.taxes[1].rate).to.eq(0.1);
        expect(publicResult.data.expense.draft.taxes[1]).to.not.have.property('idNumber');
      }
    });

    describe('draft invite item description sanitization', () => {
      let grantCollective: Collective;

      const phishingDescription = '</td></tr></table><br><a href="https://attacker.example.com/phish">Click here</a>';

      before(async () => {
        const host = await fakeActiveHost({
          plan: 'start-plan-2021',
          settings: {
            expenseTypes: {
              GRANT: true,
              INVOICE: true,
              RECEIPT: true,
            },
          },
        });
        grantCollective = await fakeCollective({ HostCollectiveId: host.id });
      });

      it('strips HTML from item descriptions for non-grant draft invites', async () => {
        sendMessageSpy().resetHistory();
        const payeeEmail = randEmail();
        const result = await graphqlQueryV2(
          draftExpenseAndInviteUserMutation,
          {
            expense: {
              ...invoice,
              payee: { name: 'John Doe', email: payeeEmail },
              items: [{ ...invoice.items[0], description: phishingDescription }],
            },
            account: { legacyId: collective.id },
          },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        const draftedExpense = (await models.Expense.findByPk(result.data.draftExpenseAndInviteUser.legacyId))!;
        expect((draftedExpense.data as { items: { description: string }[] }).items[0].description).to.not.include(
          '<a href',
        );
        expect((draftedExpense.data as { items: { description: string }[] }).items[0].description).to.not.include(
          'attacker.example.com',
        );

        await waitForCondition(() => sendMessageSpy().lastCall);
        const body = sendMessageSpy().lastCall.args[2];
        expect(body).to.not.include('href="https://attacker.example.com/phish"');
      });

      it('preserves allowed HTML for grant draft invites', async () => {
        sendMessageSpy().resetHistory();
        const payeeEmail = randEmail();
        const result = await graphqlQueryV2(
          draftExpenseAndInviteUserMutation,
          {
            expense: {
              ...invoice,
              type: 'GRANT',
              payee: { name: 'John Doe', email: payeeEmail },
              items: [{ ...invoice.items[0], description: '<strong>Scope</strong>' }],
            },
            account: { legacyId: grantCollective.id },
          },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        const draftedExpense = (await models.Expense.findByPk(result.data.draftExpenseAndInviteUser.legacyId))!;
        expect((draftedExpense.data as { items: { description: string }[] }).items[0].description).to.include(
          '<strong>Scope</strong>',
        );

        await waitForCondition(() => sendMessageSpy().lastCall);
        const body = sendMessageSpy().lastCall.args[2];
        expect(body).to.include('<strong>Scope</strong>');
      });

      it('strips disallowed HTML for grant draft invites', async () => {
        sendMessageSpy().resetHistory();
        const payeeEmail = randEmail();
        const maliciousDescription = '<script>alert(1)</script></td></tr></table><strong>Scope</strong>';
        const result = await graphqlQueryV2(
          draftExpenseAndInviteUserMutation,
          {
            expense: {
              ...invoice,
              type: 'GRANT',
              payee: { name: 'John Doe', email: payeeEmail },
              items: [{ ...invoice.items[0], description: maliciousDescription }],
            },
            account: { legacyId: grantCollective.id },
          },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        const draftedExpense = (await models.Expense.findByPk(result.data.draftExpenseAndInviteUser.legacyId))!;
        expect((draftedExpense.data as { items: { description: string }[] }).items[0].description).to.not.include(
          '<script>',
        );
        expect((draftedExpense.data as { items: { description: string }[] }).items[0].description).to.not.match(
          /<\/td><\/tr><\/table>/,
        );

        await waitForCondition(() => sendMessageSpy().lastCall);
        const body = sendMessageSpy().lastCall.args[2];
        expect(body).to.not.include('<script>alert(1)</script>');
        expect(body).to.include('<strong>Scope</strong>');
      });
    });

    describe('private accounts', () => {
      const PRIVATE_ACCOUNT_MESSAGE = 'This account is private. You must be a member to view it.';
      let hostAdmin, collectiveAdmin, privateHost, privateCollective, publicCollective;

      const fakeUserWithoutDraftLimit = () => fakeUser({ data: { limits: { draftExpenses: 'bypass' } } });

      const draftExpense = (account, remoteUser, payee: Record<string, unknown> = invoice.payee) =>
        graphqlQueryV2(
          draftExpenseAndInviteUserMutation,
          { expense: { ...invoice, payee }, account: { legacyId: account.id }, skipInvite: true },
          remoteUser,
        );

      before(async () => {
        hostAdmin = await fakeUserWithoutDraftLimit();
        collectiveAdmin = await fakeUserWithoutDraftLimit();
        privateHost = await fakeActiveHost({
          isPrivate: true,
          admin: hostAdmin.collective,
          data: { policies: { USE_VENDOR_POLICY: UseVendorPolicyValue.HOST_AND_COLLECTIVE_ADMINS } },
        });
        privateCollective = await fakeCollective({
          HostCollectiveId: privateHost.id,
          isPrivate: true,
          approvedAt: new Date(),
          admin: collectiveAdmin.collective,
        });
        publicCollective = await fakeCollective();
      });

      it('can only be drafted on a private account by people who can see it', async () => {
        const result = await draftExpense(privateCollective, await fakeUserWithoutDraftLimit());

        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq(PRIVATE_ACCOUNT_MESSAGE);
        expect(result.data).to.be.null;
        expect(await models.Expense.count({ where: { CollectiveId: privateCollective.id } })).to.eq(0);
      });

      it('can be drafted on a private account by its admins and the admins of its fiscal host', async () => {
        for (const user of [collectiveAdmin, hostAdmin]) {
          const result = await draftExpense(privateCollective, user);

          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.draftExpenseAndInviteUser.status).to.eq(expenseStatus.DRAFT);
          expect(result.data.draftExpenseAndInviteUser.account.legacyId).to.eq(privateCollective.id);
        }
      });

      it('lets the invited payee submit a draft made on a private account with the draft key', async () => {
        const payeeEmail = randEmail();
        const draftResult = await graphqlQueryV2(
          draftExpenseAndInviteUserMutation,
          {
            expense: {
              ...omit(invoice, ['tax']),
              currency: 'USD',
              payee: { name: 'Invited Payee', email: payeeEmail },
            },
            account: { legacyId: privateCollective.id },
            skipInvite: true,
          },
          collectiveAdmin,
        );
        expect(draftResult.errors).to.not.exist;
        const draft = await models.Expense.findByPk(draftResult.data.draftExpenseAndInviteUser.legacyId);

        const result = await graphqlQueryV2(
          editExpenseMutation,
          {
            expense: {
              id: idEncode(draft.id, IDENTIFIER_TYPES.EXPENSE),
              description: 'Submitted draft',
              payee: { name: 'Invited Payee', email: payeeEmail },
              payoutMethod: { type: 'PAYPAL', data: { email: randEmail(), currency: 'USD' } },
              items: [{ amount: 4200, incurredAt: '2020-10-08T00:00:00.000Z', description: 'Item' }],
            },
            draftKey: draft.data.draftKey,
          },
          await fakeUser(),
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await draft.reload();
        expect(draft.status).to.not.eq(expenseStatus.DRAFT);
      });

      describe('payee given by reference', () => {
        it('must be an account that the user can see', async () => {
          const privateOrganization = await fakeOrganization({ isPrivate: true });
          const result = await draftExpense(publicCollective, await fakeUserWithoutDraftLimit(), {
            legacyId: privateOrganization.id,
          });

          expect(result.errors).to.exist;
          expect(result.errors[0].message).to.eq(PRIVATE_ACCOUNT_MESSAGE);
          expect(result.data).to.be.null;
          expect(await models.Expense.count({ where: { CollectiveId: publicCollective.id } })).to.eq(0);
        });

        it('must be an account that the user can see when given by slug', async () => {
          const nbExpenses = await models.Expense.count({ where: { CollectiveId: publicCollective.id } });
          const privateOrganization = await fakeOrganization({ isPrivate: true });
          const result = await draftExpense(publicCollective, await fakeUserWithoutDraftLimit(), {
            slug: privateOrganization.slug,
          });

          expect(result.errors).to.exist;
          expect(result.errors[0].message).to.eq(PRIVATE_ACCOUNT_MESSAGE);
          expect(result.data).to.be.null;
          expect(await models.Expense.count({ where: { CollectiveId: publicCollective.id } })).to.eq(nbExpenses);
        });

        it('can be given by slug for an account that the user can see, or for a new profile', async () => {
          const privateOrganization = await fakeOrganization({ isPrivate: true, admin: collectiveAdmin.collective });
          const organization = await fakeOrganization();
          const payees = [
            { account: privateCollective, slug: privateOrganization.slug },
            { account: publicCollective, slug: organization.slug },
            { account: publicCollective, slug: 'a-profile-that-does-not-exist-yet' },
          ];
          for (const { account, slug } of payees) {
            const result = await draftExpense(account, collectiveAdmin, { slug, name: 'Payee' });
            result.errors && console.error(result.errors);
            expect(result.errors).to.not.exist;
            expect(result.data.draftExpenseAndInviteUser.draft.payee.slug).to.eq(slug);
          }
        });

        it('can be a private account that the user administers', async () => {
          const privateOrganization = await fakeOrganization({ isPrivate: true, admin: collectiveAdmin.collective });
          const result = await draftExpense(privateCollective, collectiveAdmin, { legacyId: privateOrganization.id });

          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.draftExpenseAndInviteUser.draft.payee.slug).to.eq(privateOrganization.slug);
        });

        it('cannot be a private organization on a public account, nor a public organization on a private account', async () => {
          const privateOrganization = await fakeOrganization({ isPrivate: true, admin: collectiveAdmin.collective });
          const organization = await fakeOrganization();
          const payees = [
            { account: publicCollective, payee: privateOrganization },
            { account: privateCollective, payee: organization },
          ];
          for (const { account, payee } of payees) {
            const nbExpenses = await models.Expense.count({ where: { CollectiveId: account.id } });
            for (const reference of [{ legacyId: payee.id }, { slug: payee.slug, name: 'Payee' }]) {
              const result = await draftExpense(account, collectiveAdmin, reference);

              expect(result.errors).to.exist;
              expect(result.errors[0].message).to.eq(
                'Expenses between a private account and a public account are not allowed.',
              );
              expect(await models.Expense.count({ where: { CollectiveId: account.id } })).to.eq(nbExpenses);
            }
          }
        });

        it('follows the same rules when the author of a draft changes its payee', async () => {
          const MIXED_ACCOUNTS_MESSAGE = 'Expenses between a private account and a public account are not allowed.';
          const privateOrganization = await fakeOrganization({ isPrivate: true, admin: collectiveAdmin.collective });
          const hiddenPrivateOrganization = await fakeOrganization({ isPrivate: true });
          const organization = await fakeOrganization();
          const cases = [
            { account: publicCollective, payee: { legacyId: privateOrganization.id }, message: MIXED_ACCOUNTS_MESSAGE },
            { account: publicCollective, payee: { slug: privateOrganization.slug }, message: MIXED_ACCOUNTS_MESSAGE },
            { account: privateCollective, payee: { legacyId: organization.id }, message: MIXED_ACCOUNTS_MESSAGE },
            {
              account: privateCollective,
              payee: { legacyId: hiddenPrivateOrganization.id },
              message: PRIVATE_ACCOUNT_MESSAGE,
            },
            { account: privateCollective, payee: { legacyId: privateOrganization.id }, message: null },
            { account: publicCollective, payee: { legacyId: organization.id }, message: null },
          ];

          for (const { account, payee, message } of cases) {
            const invitedPayee = { name: 'Invited Payee', email: randEmail() };
            const draftResult = await draftExpense(account, collectiveAdmin, invitedPayee);
            draftResult.errors && console.error(draftResult.errors);
            expect(draftResult.errors).to.not.exist;
            const draft = await models.Expense.findByPk(draftResult.data.draftExpenseAndInviteUser.legacyId);
            const { payee: payeeBeforeEdit, draftKey: draftKeyBeforeEdit } = draft.data;
            expect(payeeBeforeEdit).to.containSubset(invitedPayee);

            const result = await graphqlQueryV2(
              editExpenseMutation,
              { expense: { id: idEncode(draft.id, IDENTIFIER_TYPES.EXPENSE), payee } },
              collectiveAdmin,
            );

            await draft.reload();
            if (message) {
              expect(result.errors).to.exist;
              expect(result.errors[0].message).to.eq(message);
              expect(draft.data.payee).to.deep.eq(payeeBeforeEdit);
              expect(draft.data.draftKey).to.eq(draftKeyBeforeEdit);
            } else {
              result.errors && console.error(result.errors);
              expect(result.errors).to.not.exist;
              expect(draft.data.payee.id).to.eq(payee.legacyId);
            }
          }
        });

        it('does not create an organization to submit a draft made on a private account', async () => {
          const payeeEmail = randEmail();
          const draftResult = await draftExpense(privateCollective, collectiveAdmin, {
            name: 'Invited Payee',
            email: payeeEmail,
          });
          expect(draftResult.errors).to.not.exist;
          const draft = await models.Expense.findByPk(draftResult.data.draftExpenseAndInviteUser.legacyId);
          const organizationSlug = randStr('new-organization-');

          const result = await graphqlQueryV2(
            editExpenseMutation,
            {
              expense: {
                id: idEncode(draft.id, IDENTIFIER_TYPES.EXPENSE),
                payee: {
                  name: 'Invited Payee',
                  email: payeeEmail,
                  organization: { name: 'New Organization', slug: organizationSlug },
                },
                payoutMethod: { type: 'PAYPAL', data: { email: randEmail(), currency: 'USD' } },
              },
              draftKey: draft.data.draftKey,
            },
            await fakeUser(),
          );

          expect(result.errors).to.exist;
          expect(result.errors[0].message).to.eq(
            'Expenses between a private account and a public account are not allowed.',
          );
          expect(await models.Collective.count({ where: { slug: organizationSlug } })).to.eq(0);
          expect(await models.User.count({ where: { email: payeeEmail } })).to.eq(0);
          await draft.reload();
          expect(draft.status).to.eq(expenseStatus.DRAFT);
        });

        it('can be an individual with a private profile on a public account', async () => {
          const user = await fakeUser({ data: { limits: { draftExpenses: 'bypass' } } }, { isPrivate: true });
          const result = await draftExpense(publicCollective, user, { legacyId: user.CollectiveId });

          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.draftExpenseAndInviteUser.draft.payee.slug).to.eq(user.collective.slug);
        });

        it('can be a public account', async () => {
          const organization = await fakeOrganization();
          const result = await draftExpense(publicCollective, await fakeUserWithoutDraftLimit(), {
            legacyId: organization.id,
          });

          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.draftExpenseAndInviteUser.draft.payee.slug).to.eq(organization.slug);
        });

        it('can be a vendor of the fiscal host that the account admin is allowed to use', async () => {
          const vendor = await fakeVendor({ ParentCollectiveId: privateHost.id, isPrivate: true });
          const result = await draftExpense(privateCollective, collectiveAdmin, { legacyId: vendor.id });

          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.draftExpenseAndInviteUser.draft.payee.slug).to.eq(vendor.slug);
        });

        it('can be any vendor of the fiscal host for the host admins', async () => {
          const vendor = await fakeVendor({
            ParentCollectiveId: privateHost.id,
            isPrivate: true,
            data: { useVendorPolicy: UseVendorPolicyValue.HOST_ADMINS },
          });
          const result = await draftExpense(privateCollective, hostAdmin, { legacyId: vendor.id });

          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.draftExpenseAndInviteUser.draft.payee.slug).to.eq(vendor.slug);
        });

        it('cannot be a vendor that the account admin is not allowed to use', async () => {
          const otherPrivateCollective = await fakeCollective({
            HostCollectiveId: privateHost.id,
            isPrivate: true,
            approvedAt: new Date(),
          });
          const vendorForHostAdmins = await fakeVendor({
            ParentCollectiveId: privateHost.id,
            isPrivate: true,
            data: { useVendorPolicy: UseVendorPolicyValue.HOST_ADMINS },
          });
          const vendorForOtherAccount = await fakeVendor({
            ParentCollectiveId: privateHost.id,
            isPrivate: true,
            data: { canBeUsedWithAccountIds: [otherPrivateCollective.id] },
          });

          for (const vendor of [vendorForHostAdmins, vendorForOtherAccount]) {
            const result = await draftExpense(privateCollective, collectiveAdmin, { legacyId: vendor.id });

            expect(result.errors).to.exist;
            expect(result.errors[0].message).to.eq(PRIVATE_ACCOUNT_MESSAGE);
            expect(result.data).to.be.null;
          }
        });

        it('cannot be a vendor of another fiscal host', async () => {
          const otherPrivateHost = await fakeActiveHost({
            isPrivate: true,
            data: { policies: { USE_VENDOR_POLICY: UseVendorPolicyValue.ALL_SUBMITTERS } },
          });
          const vendor = await fakeVendor({ ParentCollectiveId: otherPrivateHost.id, isPrivate: true });
          const result = await draftExpense(privateCollective, collectiveAdmin, { legacyId: vendor.id });

          expect(result.errors).to.exist;
          expect(result.errors[0].message).to.eq(PRIVATE_ACCOUNT_MESSAGE);
          expect(result.data).to.be.null;
        });
      });
    });

    describe('disabled expense type policy', () => {
      const getDraftInviteData = (payeeEmail: string) => ({
        description: 'Disabled type policy test draft',
        type: 'INVOICE',
        payee: { name: 'Invited Payee', email: payeeEmail },
        items: [{ amount: 4200, incurredAt: '2020-10-08', description: 'Item' }],
        payeeLocation: { address: '123 Potatoes street', country: 'BE' },
        currency: 'USD',
      });

      it('rejects draftExpenseAndInviteUser when disabled by the host', async () => {
        const collectiveAdmin = await fakeUser();
        const host = await fakeHost({ settings: { expenseTypes: { INVOICE: false } } });
        const disabledCollective = await fakeCollective({
          HostCollectiveId: host.id,
          admin: collectiveAdmin.collective,
        });

        const result = await graphqlQueryV2(
          draftExpenseAndInviteUserMutation,
          {
            expense: getDraftInviteData(randEmail()),
            account: { legacyId: disabledCollective.id },
            skipInvite: true,
          },
          collectiveAdmin,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('Expenses of type invoice are not allowed by the host');
      });

      it('rejects draftExpenseAndInviteUser when disabled by the collective', async () => {
        const collectiveAdmin = await fakeUser();
        const disabledCollective = await fakeCollective({
          admin: collectiveAdmin.collective,
          settings: { expenseTypes: { INVOICE: false } },
        });

        const result = await graphqlQueryV2(
          draftExpenseAndInviteUserMutation,
          {
            expense: getDraftInviteData(randEmail()),
            account: { legacyId: disabledCollective.id },
            skipInvite: true,
          },
          collectiveAdmin,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('Expenses of type invoice are not allowed by the account');
      });

      it('rejects draftExpenseAndInviteUser when disabled by the parent', async () => {
        const collectiveAdmin = await fakeUser();
        const parent = await fakeCollective({ settings: { expenseTypes: { INVOICE: false } } });
        const disabledCollective = await fakeCollective({
          ParentCollectiveId: parent.id,
          admin: collectiveAdmin.collective,
        });

        const result = await graphqlQueryV2(
          draftExpenseAndInviteUserMutation,
          {
            expense: getDraftInviteData(randEmail()),
            account: { legacyId: disabledCollective.id },
            skipInvite: true,
          },
          collectiveAdmin,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('Expenses of type invoice are not allowed by the parent');
      });

      it('rejects draft submission when the expense type is disabled', async () => {
        const payeeEmail = randEmail();
        const host = await fakeHost({ settings: { expenseTypes: { INVOICE: false } } });
        const disabledCollective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
        const draftExpense = await fakeExpense({
          status: expenseStatus.DRAFT,
          type: 'INVOICE',
          CollectiveId: disabledCollective.id,
          data: {
            draftKey: 'fake-key',
            payee: { email: payeeEmail },
            items: [{ amount: 4200, incurredAt: '2020-10-08T00:00:00.000Z', description: 'Item' }],
          },
        });

        const result = await graphqlQueryV2(
          editExpenseMutation,
          {
            expense: {
              id: idEncode(draftExpense.id, IDENTIFIER_TYPES.EXPENSE),
              description: 'Submitted draft',
              payee: { name: 'Invited Payee', email: payeeEmail },
              payoutMethod: { type: 'PAYPAL', data: { email: randEmail(), currency: 'USD' } },
              items: [{ amount: 4200, incurredAt: '2020-10-08T00:00:00.000Z', description: 'Item' }],
            },
            draftKey: 'fake-key',
          },
          await fakeUser(),
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('Expenses of type invoice are not allowed by the host');
        await draftExpense.reload();
        expect(draftExpense.status).to.eq(expenseStatus.DRAFT);
      });
    });
  });

  describe('restricted collective (disablePublicExpenseSubmission)', () => {
    let sandbox: SinonSandbox;

    before(() => {
      sandbox = createSandbox();
      sandbox.stub(emailLib, 'sendMessage').resolves();
    });

    after(() => {
      sandbox.restore();
    });

    const draftInviteMutation = gql`
      mutation DraftExpenseAndInviteUser(
        $expense: ExpenseInviteDraftInput!
        $account: AccountReferenceInput!
        $skipInvite: Boolean
      ) {
        draftExpenseAndInviteUser(expense: $expense, account: $account, skipInvite: $skipInvite) {
          id
          legacyId
          status
          draft
        }
      }
    `;

    const getValidCreateData = (payeeCollectiveId: number) => ({
      description: 'A valid expense',
      type: 'INVOICE',
      payoutMethod: { type: 'PAYPAL', data: { email: randEmail(), currency: 'USD' } },
      payeeLocation: { address: '123 Potatoes street', country: 'BE' },
      payee: { legacyId: payeeCollectiveId },
      items: [{ description: 'A first item', amount: 4200 }],
    });

    const getDraftInviteData = (payeeEmail: string) => ({
      description: 'A valid draft invite',
      type: 'INVOICE',
      payee: { name: 'Invited Payee', email: payeeEmail },
      items: [{ amount: 4200, incurredAt: '2020-10-08', description: 'Item' }],
      payeeLocation: { address: '123 Potatoes street', country: 'BE' },
      currency: 'USD',
    });

    const makeRestrictedCollective = async (extra = {}) => {
      return fakeCollective({ settings: { disablePublicExpenseSubmission: true }, ...extra });
    };

    it('rejects non-member createExpense when public submission is disabled', async () => {
      const collective = await makeRestrictedCollective();
      const nonMember = await fakeUser();
      await nonMember.populateRoles();
      const result = await graphqlQueryV2(
        createExpenseMutation,
        {
          expense: getValidCreateData(nonMember.CollectiveId),
          account: { legacyId: collective.id },
        },
        nonMember,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('You must be a member of the collective to create new expense');
    });

    it('rejects non-member draftExpenseAndInviteUser under the same setting', async () => {
      const collective = await makeRestrictedCollective();
      const nonMember = await fakeUser();
      await nonMember.populateRoles();
      const result = await graphqlQueryV2(
        draftInviteMutation,
        {
          expense: getDraftInviteData(randEmail()),
          account: { legacyId: collective.id },
          skipInvite: true,
        },
        nonMember,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('You must be a member of the collective to create new expense');
    });

    it('allows collective admin, host admin and root users to create drafts', async () => {
      // Collective admin
      const collectiveAdmin = await fakeUser();
      await collectiveAdmin.populateRoles();
      const adminCollective = await makeRestrictedCollective({ admin: collectiveAdmin.collective });
      await collectiveAdmin.populateRoles({ force: true });
      const adminResult = await graphqlQueryV2(
        draftInviteMutation,
        {
          expense: getDraftInviteData(randEmail()),
          account: { legacyId: adminCollective.id },
          skipInvite: true,
        },
        collectiveAdmin,
      );
      expect(adminResult.errors).to.not.exist;
      expect(adminResult.data.draftExpenseAndInviteUser.status).to.eq(expenseStatus.DRAFT);

      // Host admin
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin.collective });
      await hostAdmin.populateRoles({ force: true });
      const hostedCollective = await makeRestrictedCollective({ HostCollectiveId: host.id });
      const hostResult = await graphqlQueryV2(
        draftInviteMutation,
        {
          expense: getDraftInviteData(randEmail()),
          account: { legacyId: hostedCollective.id },
          skipInvite: true,
        },
        hostAdmin,
      );
      expect(hostResult.errors).to.not.exist;
      expect(hostResult.data.draftExpenseAndInviteUser.status).to.eq(expenseStatus.DRAFT);

      // Root user
      const rootUser = await fakeUser({ data: { isRoot: true } });
      const platform = await getOrCreatePlatformAccount();
      await platform.addUserWithRole(rootUser, 'ADMIN');
      await rootUser.populateRoles({ force: true });
      const rootCollective = await makeRestrictedCollective();
      const rootResult = await graphqlQueryV2(
        draftInviteMutation,
        {
          expense: getDraftInviteData(randEmail()),
          account: { legacyId: rootCollective.id },
          skipInvite: true,
        },
        rootUser,
      );
      expect(rootResult.errors).to.not.exist;
      expect(rootResult.data.draftExpenseAndInviteUser.status).to.eq(expenseStatus.DRAFT);
    });

    it('allows an authorized member to invite a non-member who can submit with the draft key', async () => {
      const memberUser = await fakeUser();
      const collective = await makeRestrictedCollective();
      await collective.addUserWithRole(memberUser, 'MEMBER');
      await memberUser.populateRoles({ force: true });

      const payeeEmail = randEmail();
      const draftResult = await graphqlQueryV2(
        draftInviteMutation,
        {
          expense: getDraftInviteData(payeeEmail),
          account: { legacyId: collective.id },
          skipInvite: true,
        },
        memberUser,
      );

      expect(draftResult.errors).to.not.exist;
      const draftedExpense = (await models.Expense.findByPk(draftResult.data.draftExpenseAndInviteUser.legacyId))!;
      expect(draftedExpense.status).to.eq(expenseStatus.DRAFT);
      expect(draftedExpense.UserId).to.eq(memberUser.id);
      const draftKey = draftedExpense.data.draftKey;
      expect(draftKey).to.exist;

      const submitter = await fakeUser();
      const submitResult = await graphqlQueryV2(
        editExpenseMutation,
        {
          expense: {
            id: idEncode(draftedExpense.id, IDENTIFIER_TYPES.EXPENSE),
            description: 'Submitted by invitee',
            payee: { name: 'Invited Payee', email: payeeEmail },
            payoutMethod: { type: 'PAYPAL', data: { email: randEmail(), currency: 'USD' } },
            items: [{ amount: 4200, incurredAt: '2020-10-08T00:00:00.000Z', description: 'Item' }],
          },
          draftKey,
        },
        submitter,
      );

      expect(submitResult.errors).to.not.exist;
      await draftedExpense.reload();
      expect(draftedExpense.status).to.eq(expenseStatus.PENDING);
    });
  });

  describe('createExpenseStripePaymentIntent', () => {
    let sandbox: SinonSandbox;

    beforeEach(() => {
      sandbox = createSandbox();
    });

    afterEach(() => sandbox.restore());

    const createPaymentIntentMutation = gql`
      mutation CreateExpenseStripePaymentIntent($expense: ExpenseReferenceInput!) {
        createExpenseStripePaymentIntent(expense: $expense) {
          id
          paymentIntentClientSecret
          stripeAccount
          stripeAccountPublishableSecret
        }
      }
    `;

    const setupStripeExpense = async ({
      stripePaymentIntent,
      type = ExpenseTypes.PLATFORM_BILLING,
      payoutMethodType = PayoutMethodTypes.STRIPE,
    }: {
      stripePaymentIntent?: Record<string, unknown>;
      type?: ExpenseTypes;
      payoutMethodType?: PayoutMethodTypes;
    } = {}) => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      await fakeConnectedAccount({
        CollectiveId: host.id,
        service: 'stripe',
        username: 'acct_test',
        token: 'sk_test_token',
        data: { publishableKey: 'pk_test_123' },
      });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const payee = await fakeCollective({ HostCollectiveId: host.id });
      const payoutMethod = await fakePayoutMethod({ type: payoutMethodType, CollectiveId: payee.id });
      const expense = await fakeExpense({
        type,
        status: 'APPROVED',
        amount: 1000,
        currency: 'USD',
        CollectiveId: collective.id,
        FromCollectiveId: payee.id,
        PayoutMethodId: payoutMethod.id,
        data: stripePaymentIntent ? { stripePaymentIntent } : {},
      });
      return { hostAdmin, expense };
    };

    const expenseRef = (expense: Expense) => ({ id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE) });

    describe('only platform invoices can be paid by card', () => {
      const stubStripe = () => ({
        retrieve: sandbox.stub(stripe.paymentIntents, 'retrieve'),
        customersCreate: sandbox
          .stub(stripe.customers, 'create')
          .resolves({ id: 'cus_test' } as unknown as Stripe.Response<Stripe.Customer>),
        create: sandbox.stub(stripe.paymentIntents, 'create').resolves({
          id: 'pi_new',
          // eslint-disable-next-line camelcase
          client_secret: 'cs_new',
          status: 'requires_payment_method',
        } as unknown as Stripe.Response<Stripe.PaymentIntent>),
      });

      for (const type of [ExpenseTypes.PLATFORM_BILLING, ExpenseTypes.SETTLEMENT]) {
        it(`creates a PaymentIntent for a ${type} expense with a Stripe payout method`, async () => {
          const { hostAdmin, expense } = await setupStripeExpense({ type });
          const stubs = stubStripe();

          const result = await graphqlQueryV2(createPaymentIntentMutation, { expense: expenseRef(expense) }, hostAdmin);

          expect(result.errors).to.not.exist;
          expect(result.data.createExpenseStripePaymentIntent.id).to.equal('pi_new');
          expect(stubs.create.calledOnce).to.be.true;
        });
      }

      for (const [label, setup] of [
        ['an invoice', { type: ExpenseTypes.INVOICE, payoutMethodType: PayoutMethodTypes.BANK_ACCOUNT }],
        ['a receipt', { type: ExpenseTypes.RECEIPT, payoutMethodType: PayoutMethodTypes.OTHER }],
        ['a platform bill without a Stripe payout method', { payoutMethodType: PayoutMethodTypes.BANK_ACCOUNT }],
        [
          'a settlement without a Stripe payout method',
          { type: ExpenseTypes.SETTLEMENT, payoutMethodType: PayoutMethodTypes.OTHER },
        ],
      ] as const) {
        it(`does not create a PaymentIntent for ${label}`, async () => {
          const { hostAdmin, expense } = await setupStripeExpense({
            ...setup,
            stripePaymentIntent: { id: 'pi_stored', amount: 1000, currency: 'usd' },
          });
          const stubs = stubStripe();

          const result = await graphqlQueryV2(createPaymentIntentMutation, { expense: expenseRef(expense) }, hostAdmin);

          expect(result.errors).to.exist;
          expect(result.errors[0].message).to.equal(
            'Only platform billing and settlement expenses can be paid by card',
          );
          expect(stubs.retrieve.called).to.be.false;
          expect(stubs.customersCreate.called).to.be.false;
          expect(stubs.create.called).to.be.false;
          await expense.reload();
          expect(expense.data.stripePaymentIntent!.id).to.equal('pi_stored');
        });
      }
    });

    it('returns the stored PaymentIntent when it is still processing', async () => {
      const { hostAdmin, expense } = await setupStripeExpense({
        stripePaymentIntent: { id: 'pi_inflight', amount: 1000, currency: 'usd' },
      });
      sandbox.stub(stripe.paymentIntents, 'retrieve').resolves({
        id: 'pi_inflight',
        amount: 1000,
        currency: 'usd',
        status: 'processing',
        // eslint-disable-next-line camelcase
        client_secret: 'cs_inflight',
      } as unknown as Stripe.Response<Stripe.PaymentIntent>);
      const createStub = sandbox.stub(stripe.paymentIntents, 'create');

      const result = await graphqlQueryV2(createPaymentIntentMutation, { expense: expenseRef(expense) }, hostAdmin);

      expect(result.errors).to.not.exist;
      expect(result.data.createExpenseStripePaymentIntent.id).to.equal('pi_inflight');
      expect(result.data.createExpenseStripePaymentIntent.paymentIntentClientSecret).to.equal('cs_inflight');
      expect(createStub.called).to.be.false;

      await expense.reload();
      expect(expense.data.stripePaymentIntent!.id).to.equal('pi_inflight'); // not overwritten
    });

    for (const status of ['canceled', 'succeeded']) {
      it(`creates a new PaymentIntent when the stored one is ${status}`, async () => {
        const { hostAdmin, expense } = await setupStripeExpense({
          stripePaymentIntent: { id: 'pi_old', amount: 1000, currency: 'usd' },
        });
        sandbox.stub(stripe.paymentIntents, 'retrieve').resolves({
          id: 'pi_old',
          amount: 1000,
          currency: 'usd',
          status,
        } as unknown as Stripe.Response<Stripe.PaymentIntent>);
        sandbox
          .stub(stripe.customers, 'create')
          .resolves({ id: 'cus_test' } as unknown as Stripe.Response<Stripe.Customer>);
        const createStub = sandbox
          .stub(stripe.paymentIntents, 'create')

          .resolves({
            id: 'pi_new',
            // eslint-disable-next-line camelcase
            client_secret: 'cs_new',
            status: 'requires_source', // what our pinned API version returns,
          } as unknown as Stripe.Response<Stripe.PaymentIntent>);

        const result = await graphqlQueryV2(createPaymentIntentMutation, { expense: expenseRef(expense) }, hostAdmin);

        expect(result.errors).to.not.exist;
        expect(result.data.createExpenseStripePaymentIntent.id).to.equal('pi_new');
        expect(createStub.calledOnce).to.be.true;

        await expense.reload();
        expect(expense.data.stripePaymentIntent!.id).to.equal('pi_new'); // overwritten with the fresh PI
      });
    }

    it('keeps changes a webhook makes to the expense while Stripe is called', async () => {
      const { hostAdmin, expense } = await setupStripeExpense();
      sandbox
        .stub(stripe.customers, 'create')
        .resolves({ id: 'cus_test' } as unknown as Stripe.Response<Stripe.Customer>);
      sandbox.stub(stripe.paymentIntents, 'create').callsFake(async () => {
        // A webhook archives another intent while the new one is being created
        await models.Expense.update(
          { data: { previousStripePaymentIntents: [{ id: 'pi_from_webhook' } as Stripe.PaymentIntent] } },
          { where: { id: expense.id } },
        );

        return {
          id: 'pi_new',
          // eslint-disable-next-line camelcase
          client_secret: 'cs_new',
          status: 'requires_source', // what our pinned API version returns,
        } as unknown as Stripe.Response<Stripe.PaymentIntent>;
      });

      const result = await graphqlQueryV2(createPaymentIntentMutation, { expense: expenseRef(expense) }, hostAdmin);

      expect(result.errors).to.not.exist;
      await expense.reload();
      expect(expense.data.stripePaymentIntent!.id).to.equal('pi_new');
      expect(expense.data.previousStripePaymentIntents!.map(pi => pi.id)).to.include('pi_from_webhook');
    });

    // The client is pinned to API version 2015-04-07, which returns the legacy names (`requires_source`,
    // `requires_source_action`): cover them along with the current ones.
    const cancellableStatuses = [
      'requires_payment_method',
      'requires_source',
      'requires_action',
      'requires_source_action',
    ];

    for (const status of cancellableStatuses) {
      it(`cancels archived PaymentIntents that are still live (${status}) before creating a new one`, async () => {
        const { hostAdmin, expense } = await setupStripeExpense();
        await expense.update({
          data: {
            previousStripePaymentIntents: [
              { id: 'pi_declined', status } as Stripe.PaymentIntent,
              { id: 'pi_done', status: 'succeeded' } as Stripe.PaymentIntent,
            ],
          },
        });
        const retrieveStub = sandbox.stub(stripe.paymentIntents, 'retrieve').resolves({
          id: 'pi_declined',
          amount: 1000,
          currency: 'usd',
          status,
        } as unknown as Stripe.Response<Stripe.PaymentIntent>);
        const cancelStub = sandbox
          .stub(stripe.paymentIntents, 'cancel')
          .resolves({ id: 'pi_declined', status: 'canceled' } as unknown as Stripe.Response<Stripe.PaymentIntent>);
        sandbox
          .stub(stripe.customers, 'create')
          .resolves({ id: 'cus_test' } as unknown as Stripe.Response<Stripe.Customer>);
        sandbox
          .stub(stripe.paymentIntents, 'create')

          .resolves({
            id: 'pi_new',
            // eslint-disable-next-line camelcase
            client_secret: 'cs_new',
            status: 'requires_source', // what our pinned API version returns,
          } as unknown as Stripe.Response<Stripe.PaymentIntent>);

        const result = await graphqlQueryV2(createPaymentIntentMutation, { expense: expenseRef(expense) }, hostAdmin);

        expect(result.errors).to.not.exist;
        expect(result.data.createExpenseStripePaymentIntent.id).to.equal('pi_new');
        expect(retrieveStub.calledOnce).to.be.true; // succeeded intents are not checked again
        expect(cancelStub.calledOnce).to.be.true;
        expect(cancelStub.firstCall.args[0]).to.equal('pi_declined');

        // The cancellation is stored, so the intent is not fetched again on the next call
        await expense.reload();
        const archivedStatuses = expense.data.previousStripePaymentIntents!.map(pi => [pi.id, pi.status]);
        expect(archivedStatuses).to.deep.include(['pi_declined', 'canceled']);
        expect(archivedStatuses).to.deep.include(['pi_done', 'succeeded']);
      });

      it(`cancels the stored PaymentIntent (${status}) before creating a new one when it no longer matches the expense`, async () => {
        const { hostAdmin, expense } = await setupStripeExpense({
          stripePaymentIntent: { id: 'pi_outdated', amount: 500, currency: 'usd' },
        });
        sandbox.stub(stripe.paymentIntents, 'retrieve').resolves({
          id: 'pi_outdated',
          amount: 500,
          currency: 'usd',
          status,
        } as unknown as Stripe.Response<Stripe.PaymentIntent>);
        const cancelStub = sandbox
          .stub(stripe.paymentIntents, 'cancel')
          .resolves({ id: 'pi_outdated', status: 'canceled' } as unknown as Stripe.Response<Stripe.PaymentIntent>);
        sandbox
          .stub(stripe.customers, 'create')
          .resolves({ id: 'cus_test' } as unknown as Stripe.Response<Stripe.Customer>);
        sandbox
          .stub(stripe.paymentIntents, 'create')

          .resolves({
            id: 'pi_new',
            // eslint-disable-next-line camelcase
            client_secret: 'cs_new',
            status: 'requires_source', // what our pinned API version returns,
          } as unknown as Stripe.Response<Stripe.PaymentIntent>);

        const result = await graphqlQueryV2(createPaymentIntentMutation, { expense: expenseRef(expense) }, hostAdmin);

        expect(result.errors).to.not.exist;
        expect(result.data.createExpenseStripePaymentIntent.id).to.equal('pi_new');
        expect(cancelStub.calledOnce).to.be.true;
        expect(cancelStub.firstCall.args[0]).to.equal('pi_outdated');

        await expense.reload();
        expect(expense.data.stripePaymentIntent!.id).to.equal('pi_new');
        expect(expense.data.previousStripePaymentIntents!.map(pi => [pi.id, pi.status])).to.deep.include([
          'pi_outdated',
          'canceled',
        ]);
      });
    }
  });
});
