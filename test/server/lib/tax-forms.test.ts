import { expect } from 'chai';
import moment from 'moment';
import sinon from 'sinon';

import { CollectiveType } from '../../../server/constants/collectives';
import { SupportedCurrency } from '../../../server/constants/currencies';
import ExpenseStatus from '../../../server/constants/expense-status';
import expenseTypes from '../../../server/constants/expense-type';
import POLICIES from '../../../server/constants/policies';
import { getDefaultUSTaxFormThreshold, US_TAX_FORM_THRESHOLD_FOR_PAYPAL } from '../../../server/constants/tax-form';
import * as LibS3 from '../../../server/lib/awsS3';
import SQLQueries from '../../../server/lib/queries';
import {
  amountsRequireTaxForm,
  encryptAndUploadTaxFormToS3,
  getTaxFormS3KeyCollectiveId,
} from '../../../server/lib/tax-forms';
import models, { Collective as CollectiveModel, User as UserModel } from '../../../server/models';
import type { ExpenseType } from '../../../server/models/Expense';
import {
  LEGAL_DOCUMENT_REQUEST_STATUS,
  LEGAL_DOCUMENT_SERVICE,
  LEGAL_DOCUMENT_TYPE,
} from '../../../server/models/LegalDocument';
import PayoutMethod, { PayoutMethodTypes } from '../../../server/models/PayoutMethod';
import {
  fakeCollective,
  fakeCurrencyExchangeRate,
  fakeExpense,
  fakeHost,
  fakeLegalDocument,
  fakePayoutMethod,
  fakeUser,
  fakeVendor,
} from '../../test-helpers/fake-data';
import * as utils from '../../utils';
const { RECEIPT, INVOICE } = expenseTypes;

const { RequiredLegalDocument, LegalDocument, Collective, User, Expense } = models;

const YEAR = moment().year();
const US_TAX_FORM_THRESHOLD = getDefaultUSTaxFormThreshold(YEAR);

describe('server/lib/tax-forms', () => {
  // globals to be set in the before hooks.
  // need:
  // - some users who are over the threshold for this year _and_ last year
  // - some users who are not over the threshold
  // - some users who are over the threshold for this year _and_ that belong to multiple collectives that need a US_TAX_FORM
  // - one host collective that needs legal docs
  // - two hosted collectives that have invoices to them.
  // - a user that has a document with Error status
  let users: UserModel[],
    hostCollective: CollectiveModel,
    collectives: [CollectiveModel, CollectiveModel],
    organizationWithTaxForm: CollectiveModel,
    accountAlreadyNotified: CollectiveModel,
    accountWithOnlyADraft: undefined | CollectiveModel,
    accountWithTaxFormFromLastYear: CollectiveModel,
    accountWithTaxFormFrom4YearsAgo: CollectiveModel,
    accountWithTaxFormSubmittedByHost,
    accountWithPaypalBelowThreshold: CollectiveModel,
    accountWithPaypalOverThreshold: CollectiveModel,
    accountWithINRBelowThreshold: CollectiveModel,
    accountWithINROverThreshold: CollectiveModel;

  const documentData = { year: YEAR };

  function ExpenseOverThreshold({
    incurredAt,
    UserId,
    CollectiveId,
    amount,
    type,
    FromCollectiveId,
    PayoutMethodId,
    status,
  }: {
    incurredAt: Date;
    UserId: number;
    CollectiveId: number;
    amount?: number;
    type?: ExpenseType;
    FromCollectiveId: number;
    PayoutMethodId: number;
    status?: keyof typeof ExpenseStatus;
  }) {
    return {
      description: 'pizza',
      amount: amount || US_TAX_FORM_THRESHOLD + 100e2,
      currency: 'USD' as SupportedCurrency,
      UserId,
      FromCollectiveId,
      lastEditedById: UserId,
      incurredAt,
      createdAt: incurredAt,
      CollectiveId,
      type: type || INVOICE,
      PayoutMethodId,
      status: status || ExpenseStatus.PENDING,
    };
  }

  const usersData = [
    {
      name: 'Xavier Damman',
      email: 'xdamman@opencollective.com',
      legalName: 'Mr. Legal Name',
    },
    {
      name: 'Pia Mancini',
      email: 'pia@opencollective.com',
    },
    {
      name: 'Piet Geursen',
      email: 'piet@opencollective.com',
    },
    {
      name: 'Mix Irving',
      email: 'mix@opencollective.com',
    },
    {
      email: 'randzzz@opencollective.com',
    },
    {
      email: 'using-inr-currency@opencollective.com',
      name: 'INR tester',
    },
  ];

  beforeEach(async () => {
    await utils.resetTestDB();
    users = await Promise.all(usersData.map(userData => User.createUserWithCollective(userData)));
    hostCollective = await fakeHost();
    organizationWithTaxForm = await fakeCollective({ type: CollectiveType.ORGANIZATION });
    accountAlreadyNotified = await fakeCollective({ type: CollectiveType.ORGANIZATION });
    accountWithTaxFormFromLastYear = await fakeCollective({ type: CollectiveType.ORGANIZATION });
    accountWithTaxFormSubmittedByHost = await fakeCollective();
    accountWithOnlyADraft = (await fakeUser()).collective;
    accountWithTaxFormFrom4YearsAgo = await fakeCollective({ type: CollectiveType.ORGANIZATION });
    accountWithPaypalBelowThreshold = await fakeCollective({ type: CollectiveType.ORGANIZATION });
    accountWithPaypalOverThreshold = await fakeCollective({ type: CollectiveType.ORGANIZATION });
    accountWithINRBelowThreshold = await fakeCollective({ type: CollectiveType.ORGANIZATION });
    accountWithINROverThreshold = await fakeCollective({ type: CollectiveType.ORGANIZATION });
    collectives = await Promise.all([
      fakeCollective({ HostCollectiveId: hostCollective.id }),
      fakeCollective({ HostCollectiveId: hostCollective.id }),
    ]);

    const mixCollective = await Collective.findByPk(users[3].CollectiveId);

    const otherPayoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
    const paypalPayoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.PAYPAL });

    // Fake currency exchange rates
    await fakeCurrencyExchangeRate({ from: 'INR', to: 'USD', rate: 0.01 });

    // Create legal document for accountAlreadyNotified
    await fakeLegalDocument({
      CollectiveId: accountAlreadyNotified.id,
      requestStatus: 'REQUESTED',
    });

    // Create legal document for accountWithTaxFormFromLastYear
    await fakeLegalDocument({
      CollectiveId: accountWithTaxFormFromLastYear.id,
      requestStatus: 'RECEIVED',
      year: YEAR - 1,
    });

    // Create legal document for accountWithTaxFormSubmittedByHost (no tax form should be required in this case)
    await fakeLegalDocument({
      CollectiveId: accountWithTaxFormSubmittedByHost.HostCollectiveId,
      requestStatus: 'RECEIVED',
      year: YEAR,
    });

    // Create legal document for accountWithTaxFormFrom4YearsAgo
    await fakeLegalDocument({
      CollectiveId: accountWithTaxFormFrom4YearsAgo.id,
      requestStatus: 'RECEIVED',
      year: YEAR - 4,
    });

    // An expense from this year over the threshold
    await Expense.create(
      ExpenseOverThreshold({
        UserId: users[0].id,
        FromCollectiveId: users[0].CollectiveId,
        CollectiveId: collectives[0].id,
        incurredAt: moment().toDate(),
        PayoutMethodId: otherPayoutMethod.id,
      }),
    );

    // An expense from this year below the threshold (but in a different currency)
    await fakeExpense({
      FromCollectiveId: accountWithINRBelowThreshold.id,
      CollectiveId: collectives[0].id,
      PayoutMethodId: otherPayoutMethod.id,
      amount: Math.round(US_TAX_FORM_THRESHOLD * (1 / 0.01) - 1),
      currency: 'INR',
    });

    // An expense from this year over the threshold (but in a different currency)
    await fakeExpense({
      FromCollectiveId: accountWithINROverThreshold.id,
      CollectiveId: collectives[0].id,
      PayoutMethodId: otherPayoutMethod.id,
      amount: Math.round(US_TAX_FORM_THRESHOLD * (1 / 0.01)),
      currency: 'INR',
    });

    // An expense from this year over the threshold
    await Expense.create(
      ExpenseOverThreshold({
        UserId: accountAlreadyNotified.CreatedByUserId,
        FromCollectiveId: accountAlreadyNotified.id,
        CollectiveId: collectives[0].id,
        incurredAt: moment().toDate(),
        PayoutMethodId: otherPayoutMethod.id,
      }),
    );
    // An expense from this year over the threshold
    await Expense.create(
      ExpenseOverThreshold({
        UserId: accountWithTaxFormFromLastYear.CreatedByUserId,
        FromCollectiveId: accountWithTaxFormFromLastYear.id,
        CollectiveId: collectives[0].id,
        incurredAt: moment().toDate(),
        PayoutMethodId: otherPayoutMethod.id,
      }),
    );
    // An expense from this year over the threshold
    await Expense.create(
      ExpenseOverThreshold({
        UserId: accountWithTaxFormFrom4YearsAgo.CreatedByUserId,
        FromCollectiveId: accountWithTaxFormFrom4YearsAgo.id,
        CollectiveId: collectives[0].id,
        incurredAt: moment().toDate(),
        PayoutMethodId: otherPayoutMethod.id,
      }),
    );
    // An expense from the host, should not be included
    await Expense.create(
      ExpenseOverThreshold({
        UserId: hostCollective.CreatedByUserId,
        FromCollectiveId: hostCollective.id,
        CollectiveId: collectives[0].id,
        incurredAt: moment().toDate(),
        PayoutMethodId: otherPayoutMethod.id,
      }),
    );
    // An expense from this year over the threshold BUT it's of type receipt so it should not be counted
    await Expense.create(
      ExpenseOverThreshold({
        UserId: users[2].id,
        FromCollectiveId: users[2].CollectiveId,
        CollectiveId: collectives[0].id,
        incurredAt: moment().toDate(),
        PayoutMethodId: otherPayoutMethod.id,
        type: RECEIPT,
      }),
    );
    // An expense from this year over the threshold BUT it's a draft should not be counted
    await Expense.create(
      ExpenseOverThreshold({
        UserId: accountWithOnlyADraft.CreatedByUserId,
        FromCollectiveId: accountWithOnlyADraft.id,
        CollectiveId: collectives[0].id,
        incurredAt: moment().toDate(),
        PayoutMethodId: otherPayoutMethod.id,
        status: 'DRAFT',
      }),
    );
    // An expense from this year over the threshold BUT its fiscal host already submitted a tax form
    await Expense.create(
      ExpenseOverThreshold({
        UserId: users[2].id,
        FromCollectiveId: accountWithTaxFormSubmittedByHost.id,
        CollectiveId: collectives[0].id,
        incurredAt: moment().toDate(),
        PayoutMethodId: otherPayoutMethod.id,
        type: INVOICE,
      }),
    );
    // An expense from this year over the threshold
    await Expense.create(
      ExpenseOverThreshold({
        UserId: users[1].id,
        FromCollectiveId: users[1].CollectiveId,
        CollectiveId: collectives[0].id,
        incurredAt: moment().toDate(),
        PayoutMethodId: otherPayoutMethod.id,
      }),
    );
    // An expense from this year under the threshold
    await Expense.create(
      ExpenseOverThreshold({
        UserId: users[1].id,
        FromCollectiveId: users[1].CollectiveId,
        CollectiveId: collectives[0].id,
        incurredAt: moment().toDate(),
        PayoutMethodId: otherPayoutMethod.id,
        amount: US_TAX_FORM_THRESHOLD - 200e2,
      }),
    );
    // An expense from this year under the threshold
    await Expense.create(
      ExpenseOverThreshold({
        UserId: users[4].id,
        FromCollectiveId: users[4].CollectiveId,
        CollectiveId: collectives[0].id,
        incurredAt: moment().toDate(),
        PayoutMethodId: otherPayoutMethod.id,
        amount: US_TAX_FORM_THRESHOLD - 200e2,
      }),
    );
    // An expense from this year over the threshold on the other host collective
    await Expense.create(
      ExpenseOverThreshold({
        UserId: users[0].id,
        FromCollectiveId: users[0].CollectiveId,
        CollectiveId: collectives[1].id,
        incurredAt: moment().toDate(),
        PayoutMethodId: otherPayoutMethod.id,
      }),
    );
    // An expense from previous year over the threshold
    await Expense.create(
      ExpenseOverThreshold({
        UserId: users[0].id,
        FromCollectiveId: users[0].CollectiveId,
        CollectiveId: collectives[0].id,
        incurredAt: moment().set('year', 2016).toDate(),
        PayoutMethodId: otherPayoutMethod.id,
      }),
    );
    // An expense submitted under the same host (should not trigger tax form)
    await Expense.create(
      ExpenseOverThreshold({
        UserId: users[0].id,
        FromCollectiveId: (await fakeCollective({ HostCollectiveId: collectives[0].HostCollectiveId })).id,
        CollectiveId: collectives[0].id,
        incurredAt: moment().toDate(),
        PayoutMethodId: otherPayoutMethod.id,
      }),
    );

    // Mix made an expense from this year over the threshold
    await Expense.create(
      ExpenseOverThreshold({
        UserId: users[3].id,
        FromCollectiveId: users[3].CollectiveId,
        CollectiveId: collectives[0].id,
        incurredAt: moment().toDate(),
        PayoutMethodId: otherPayoutMethod.id,
      }),
    );

    // Organization: add expenses whose sum exceeds the threshold
    const baseParams = {
      FromCollectiveId: organizationWithTaxForm.id,
      CollectiveId: collectives[0].id,
      amount: Math.ceil((US_TAX_FORM_THRESHOLD + 100e2) / 3), // Split into 3 expenses that together exceed threshold
      PayoutMethodId: otherPayoutMethod.id,
    };
    await fakeExpense({ ...baseParams, type: 'INVOICE' });
    await fakeExpense({ ...baseParams, type: 'UNCLASSIFIED' });
    await fakeExpense({ ...baseParams, type: 'INVOICE' });

    // Add some PayPal-specific expenses (PayPal has a higher tax form threshold)
    await fakeExpense({
      FromCollectiveId: accountWithPaypalBelowThreshold.id,
      CollectiveId: collectives[0].id,
      amount: 10000e2, // Below threshold
      PayoutMethodId: paypalPayoutMethod.id,
      type: 'INVOICE',
    });

    await fakeExpense({
      FromCollectiveId: accountWithPaypalOverThreshold.id,
      CollectiveId: collectives[0].id,
      amount: 100000e2, // Above threshold
      PayoutMethodId: paypalPayoutMethod.id,
      type: 'INVOICE',
    });

    // Mix has a document that's in the error state
    const legalDoc = Object.assign({}, documentData, {
      CollectiveId: mixCollective.id,
      documentStatus: LEGAL_DOCUMENT_REQUEST_STATUS.ERROR,
      service: LEGAL_DOCUMENT_SERVICE.DROPBOX_FORMS,
    });
    await LegalDocument.create(legalDoc);

    const requiredDoc = {
      HostCollectiveId: hostCollective.id,
      documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
    };

    await RequiredLegalDocument.create(requiredDoc);

    await LegalDocument.expireOldDocuments();
  });

  describe('getDefaultUSTaxFormThreshold', () => {
    it('returns the default threshold for the year of the payments', () => {
      expect(getDefaultUSTaxFormThreshold(2020)).to.eq(600e2);
      expect(getDefaultUSTaxFormThreshold(2025)).to.eq(600e2);
      expect(getDefaultUSTaxFormThreshold(2026)).to.eq(2000e2);
      expect(getDefaultUSTaxFormThreshold(2027)).to.eq(2100e2);
    });

    it('carries the latest known threshold forward', () => {
      expect(getDefaultUSTaxFormThreshold(2030)).to.eq(2100e2);
    });
  });

  describe('amountsRequireTaxForm', () => {
    describe('default thresholds (no custom host threshold)', () => {
      const requiresTaxForm = (amount: number, year: number) =>
        amountsRequireTaxForm(0, amount, year, { isUSEntity: true });

      it('uses $600 for 2025', () => {
        expect(requiresTaxForm(600e2, 2025)).to.be.true;
        expect(requiresTaxForm(600e2 - 1, 2025)).to.be.false;
      });

      it('uses $2,000 for 2026', () => {
        expect(requiresTaxForm(2000e2, 2026)).to.be.true;
        expect(requiresTaxForm(2000e2 - 1, 2026)).to.be.false;
        expect(requiresTaxForm(2050e2, 2026)).to.be.true;
      });

      it('uses $2,100 for 2027', () => {
        expect(requiresTaxForm(2050e2, 2027)).to.be.false;
        expect(requiresTaxForm(2100e2 - 1, 2027)).to.be.false;
        expect(requiresTaxForm(2100e2, 2027)).to.be.true;
      });

      it('falls back to the latest known threshold for later years', () => {
        expect(requiresTaxForm(2050e2, 2030)).to.be.false;
        expect(requiresTaxForm(2100e2, 2030)).to.be.true;
      });

      it('applies the same default to non-US entities', () => {
        expect(amountsRequireTaxForm(0, 2050e2, 2027, { isUSEntity: false })).to.be.false;
        expect(amountsRequireTaxForm(0, 2100e2, 2027, { isUSEntity: false })).to.be.true;
      });
    });

    it('keeps using a custom threshold over the default in 2027', () => {
      expect(amountsRequireTaxForm(0, 2050e2, 2027, { isUSEntity: true, taxFormThresholds: { US: 2000e2 } })).to.be
        .true;
    });

    it('keeps the PayPal threshold unchanged in 2027', () => {
      const options = { isUSEntity: true, includePayPalExpenses: true };
      expect(amountsRequireTaxForm(US_TAX_FORM_THRESHOLD_FOR_PAYPAL, 0, 2027, options)).to.be.true;
      expect(amountsRequireTaxForm(US_TAX_FORM_THRESHOLD_FOR_PAYPAL - 1, 0, 2027, options)).to.be.false;
    });

    it('uses the configured threshold for the matching entity type', () => {
      expect(
        amountsRequireTaxForm(0, 100, YEAR, {
          isUSEntity: true,
          taxFormThresholds: { US: 100, NON_US: 200 },
        }),
      ).to.be.true;
      expect(
        amountsRequireTaxForm(0, 199, YEAR, {
          isUSEntity: false,
          taxFormThresholds: { US: 100, NON_US: 200 },
        }),
      ).to.be.false;
      expect(
        amountsRequireTaxForm(0, 200, YEAR, {
          isUSEntity: false,
          taxFormThresholds: { US: 100, NON_US: 200 },
        }),
      ).to.be.true;
    });

    it('uses the configured threshold for the combined total and does not apply the PayPal threshold', () => {
      expect(
        amountsRequireTaxForm(100000e2, 0, YEAR, {
          isUSEntity: true,
          taxFormThresholds: { US: 100000e2 + 1 },
        }),
      ).to.be.false;
      expect(
        amountsRequireTaxForm(200, 50, YEAR, {
          isUSEntity: true,
          taxFormThresholds: { US: 100 },
        }),
      ).to.be.false;
    });

    it('can exclude PayPal expenses from the threshold calculation', () => {
      expect(
        amountsRequireTaxForm(100000e2, 0, YEAR, {
          isUSEntity: true,
          includePayPalExpenses: false,
        }),
      ).to.be.false;
      expect(
        amountsRequireTaxForm(100, 100, YEAR, {
          isUSEntity: true,
          includePayPalExpenses: false,
          taxFormThresholds: { US: 100 },
        }),
      ).to.be.true;
      expect(
        amountsRequireTaxForm(100, 0, YEAR, {
          isUSEntity: true,
          includePayPalExpenses: false,
          taxFormThresholds: { US: 100 },
        }),
      ).to.be.false;
    });

    it('excludes PayPal expenses from the threshold calculation by default', () => {
      // Without an explicit includePayPalExpenses flag, PayPal expenses should NOT push
      // an account over the threshold (PayPal handles its own tax form collection/reporting).
      expect(
        amountsRequireTaxForm(US_TAX_FORM_THRESHOLD_FOR_PAYPAL, 0, YEAR, {
          isUSEntity: true,
        }),
      ).to.be.false;
      expect(
        amountsRequireTaxForm(100000e2, 0, YEAR, {
          isUSEntity: true,
          includePayPalExpenses: undefined,
        }),
      ).to.be.false;
      // Non-PayPal expenses alone should still trigger a tax form when over the threshold.
      expect(
        amountsRequireTaxForm(0, US_TAX_FORM_THRESHOLD + 1, YEAR, {
          isUSEntity: true,
        }),
      ).to.be.true;
      // Hosts that want the previous behavior can opt back in with includePayPalExpenses: true.
      expect(
        amountsRequireTaxForm(US_TAX_FORM_THRESHOLD_FOR_PAYPAL, 0, YEAR, {
          isUSEntity: true,
          includePayPalExpenses: true,
        }),
      ).to.be.true;
    });
  });

  describe('SQLQueries', () => {
    describe('custom tax form thresholds', () => {
      it('applies host thresholds to US and non-US accounts and expenses', async () => {
        const customHost = await fakeHost({
          data: {
            policies: {
              [POLICIES.TAX_FORM_THRESHOLDS]: { US: 100, NON_US: 200, includePayPalExpenses: false },
            },
          },
        });
        await RequiredLegalDocument.create({
          HostCollectiveId: customHost.id,
          documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
        });

        const usAccount = await fakeCollective({
          HostCollectiveId: null,
          countryISO: 'US',
          data: { isUSEntity: true },
        });
        const nonUsAccount = await fakeCollective({
          HostCollectiveId: null,
          countryISO: 'CA',
        });
        const paypalAccount = await fakeCollective({ HostCollectiveId: null, countryISO: 'US' });
        const hostedCollective = await fakeCollective({ HostCollectiveId: customHost.id });
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const paypalPayoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.PAYPAL });
        const usExpense = await fakeExpense({
          FromCollectiveId: usAccount.id,
          CollectiveId: hostedCollective.id,
          amount: 150,
          PayoutMethodId: payoutMethod.id,
        });
        const nonUsExpense = await fakeExpense({
          FromCollectiveId: nonUsAccount.id,
          CollectiveId: hostedCollective.id,
          amount: 150,
          PayoutMethodId: payoutMethod.id,
        });
        const paypalExpense = await fakeExpense({
          FromCollectiveId: paypalAccount.id,
          CollectiveId: hostedCollective.id,
          amount: 150,
          PayoutMethodId: paypalPayoutMethod.id,
        });

        const accounts = await SQLQueries.getTaxFormsRequiredForAccounts({
          HostCollectiveId: customHost.id,
          year: YEAR,
          ignoreReceived: true,
        });
        expect(accounts.has(usAccount.id)).to.be.true;
        expect(accounts.has(nonUsAccount.id)).to.be.false;
        expect(accounts.has(paypalAccount.id)).to.be.false;

        const expenses = await SQLQueries.getTaxFormsRequiredForExpenses([
          usExpense.id,
          nonUsExpense.id,
          paypalExpense.id,
        ]);
        expect(expenses.has(usExpense.id)).to.be.true;
        expect(expenses.has(nonUsExpense.id)).to.be.false;
        expect(expenses.has(paypalExpense.id)).to.be.false;
      });

      xit('evaluates totals independently for each host', async () => {
        const hostData = {
          policies: {
            [POLICIES.TAX_FORM_THRESHOLDS]: { US: 100, NON_US: 100, includePayPalExpenses: false },
          },
        };
        const firstHost = await fakeHost({ data: hostData });
        const secondHost = await fakeHost({ data: hostData });
        await RequiredLegalDocument.bulkCreate([
          { HostCollectiveId: firstHost.id, documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM },
          { HostCollectiveId: secondHost.id, documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM },
        ]);

        const account = await fakeCollective({ HostCollectiveId: null, countryISO: 'US' });
        const firstCollective = await fakeCollective({ HostCollectiveId: firstHost.id });
        const secondCollective = await fakeCollective({ HostCollectiveId: secondHost.id });
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const firstExpense = await fakeExpense({
          FromCollectiveId: account.id,
          CollectiveId: firstCollective.id,
          amount: 60,
          PayoutMethodId: payoutMethod.id,
        });
        const secondExpense = await fakeExpense({
          FromCollectiveId: account.id,
          CollectiveId: secondCollective.id,
          amount: 60,
          PayoutMethodId: payoutMethod.id,
        });
        await secondExpense.update({ HostCollectiveId: secondHost.id });

        const accounts = await SQLQueries.getTaxFormsRequiredForAccounts({ year: YEAR, ignoreReceived: true });
        const expenses = await SQLQueries.getTaxFormsRequiredForExpenses([firstExpense.id]);
        expect({ account: accounts.has(account.id), expense: expenses.has(firstExpense.id) }).to.deep.equal({
          account: false,
          expense: false,
        });
      });
    });

    it('only relies on the fiscal host of a payee once the payee is approved by this host', async () => {
      const hostWithTaxForm = await fakeHost();
      await fakeLegalDocument({ CollectiveId: hostWithTaxForm.id, requestStatus: 'RECEIVED', year: YEAR });
      const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
      const createExpense = async (payeeData: Parameters<typeof fakeCollective>[0]) =>
        fakeExpense({
          type: INVOICE,
          amount: US_TAX_FORM_THRESHOLD + 100e2,
          CollectiveId: collectives[0].id,
          FromCollectiveId: (await fakeCollective(payeeData)).id,
          PayoutMethodId: payoutMethod.id,
        });

      const expensesFromApprovedPayees = [
        await createExpense({ HostCollectiveId: hostCollective.id }),
        await createExpense({ HostCollectiveId: hostWithTaxForm.id }),
      ];
      const expensesFromPendingPayees = [
        await createExpense({ HostCollectiveId: hostCollective.id, isActive: false, approvedAt: null }),
        await createExpense({ HostCollectiveId: hostWithTaxForm.id, isActive: false, approvedAt: null }),
      ];

      const expenses = [...expensesFromApprovedPayees, ...expensesFromPendingPayees];
      const expenseIds = await SQLQueries.getTaxFormsRequiredForExpenses(expenses.map(e => e.id));
      expect([...expenseIds]).to.have.members(expensesFromPendingPayees.map(e => e.id));
      const accountIds = await SQLQueries.getTaxFormsRequiredForAccounts({
        CollectiveId: expenses.map(e => e.FromCollectiveId),
        year: YEAR,
        ignoreReceived: true,
      });
      expect([...accountIds]).to.have.members(expensesFromPendingPayees.map(e => e.FromCollectiveId));
    });

    describe('getTaxFormsRequiredForAccounts', () => {
      it('returns the right profiles for pending tax forms', async () => {
        const accounts = await SQLQueries.getTaxFormsRequiredForAccounts({ year: YEAR, ignoreReceived: true });
        // PayPal expenses are excluded by default, so accountWithPaypalOverThreshold is no longer required.
        // Previously: 8 (7 legit + 1 "error" document); now: 7 (6 legit + 1 "error" document).
        expect(accounts.size).to.be.eq(7);
        expect(accounts.has(organizationWithTaxForm.id)).to.be.true;
        expect(accounts.has(accountWithTaxFormFromLastYear.id)).to.be.false;
        expect(accounts.has(accountWithTaxFormFrom4YearsAgo.id)).to.be.true;
        expect(accounts.has(accountAlreadyNotified.id)).to.be.true;
        expect(accounts.has(hostCollective.id)).to.be.false;
        expect(accounts.has(users[4].CollectiveId)).to.be.false;
        // PayPal expenses are excluded from the threshold calculation by default
        // (PayPal handles its own tax form collection and reporting).
        expect(accounts.has(accountWithPaypalOverThreshold.id)).to.be.false;
        expect(accounts.has(accountWithPaypalBelowThreshold.id)).to.be.false;
        expect(accounts.has(accountWithOnlyADraft.id)).to.be.false;
        expect(accounts.has(accountWithINROverThreshold.id)).to.be.true;
        expect(accounts.has(accountWithINRBelowThreshold.id)).to.be.false;
      });

      describe('allTime (multi-year thresholds)', () => {
        // The default threshold changed from $600 to $2,000 in 2026: `allTime` queries must
        // evaluate each year's totals against that year's threshold instead of summing every
        // year into a single total.
        const paidAt = year => new Date(Date.UTC(year, 5, 15));

        const createPayeeWithExpenses = async (expenses, payeeData = {}) => {
          const payee = await fakeCollective({ type: CollectiveType.ORGANIZATION, ...payeeData });
          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
          for (const { amount, paidAt: expensePaidAt } of expenses) {
            await fakeExpense({
              FromCollectiveId: payee.id,
              CollectiveId: collectives[0].id,
              HostCollectiveId: hostCollective.id,
              PayoutMethodId: payoutMethod.id,
              amount,
              status: 'PAID',
              paidAt: expensePaidAt,
            });
          }

          return payee;
        };

        const getAccountsRequiringTaxForm = payee =>
          SQLQueries.getTaxFormsRequiredForAccounts({
            HostCollectiveId: hostCollective.id,
            CollectiveId: [payee.id],
            allTime: true,
          });

        it('requires a tax form when a single year crosses its own threshold', async () => {
          // 2025 alone is over the pre-2026 $600 threshold, while the combined $1,700 is under 2026's $2,000
          const payee = await createPayeeWithExpenses([
            { amount: 700e2, paidAt: paidAt(2025) },
            { amount: 1000e2, paidAt: paidAt(2026) },
          ]);

          const accounts = await getAccountsRequiringTaxForm(payee);
          expect(accounts.has(payee.id)).to.be.true;
        });

        it('does not require a tax form when no single year crosses its threshold', async () => {
          // Neither year is over its own threshold, while the combined $2,100 is over 2026's $2,000
          const payee = await createPayeeWithExpenses([
            { amount: 300e2, paidAt: paidAt(2025) },
            { amount: 1800e2, paidAt: paidAt(2026) },
          ]);

          const accounts = await getAccountsRequiringTaxForm(payee);
          expect(accounts.has(payee.id)).to.be.false;
        });

        it('requires a tax form when the 2026 total crosses the post-2026 threshold', async () => {
          // 2025 is below the pre-2026 $600 threshold, while 2026 alone crosses the $2,000 threshold
          const payee = await createPayeeWithExpenses([
            { amount: 500e2, paidAt: paidAt(2025) },
            { amount: 2500e2, paidAt: paidAt(2026) },
          ]);

          const accounts = await getAccountsRequiringTaxForm(payee);
          expect(accounts.has(payee.id)).to.be.true;
        });

        it('applies the fiscal host custom threshold to the 2026 total', async () => {
          await hostCollective.update({
            data: {
              ...hostCollective.data,
              policies: {
                ...hostCollective.data?.policies,
                [POLICIES.TAX_FORM_THRESHOLDS]: { US: 1000e2, NON_US: 1000e2 },
              },
            },
          });

          // 2025 is below $600, and 2026 is above the host's $1,000 custom limit but below the $2,000 default
          const payee = await createPayeeWithExpenses(
            [
              { amount: 500e2, paidAt: paidAt(2025) },
              { amount: 1200e2, paidAt: paidAt(2026) },
            ],
            { countryISO: 'US' },
          );

          const accounts = await getAccountsRequiringTaxForm(payee);
          expect(accounts.has(payee.id)).to.be.true;
        });

        it('only considers the given year when a year is provided alongside allTime', async () => {
          // Tax form requirements are annual: a provided year must restrict the expenses considered,
          // even when `allTime` is also passed.
          const payee = await createPayeeWithExpenses([
            { amount: 700e2, paidAt: paidAt(2025) },
            { amount: 1000e2, paidAt: paidAt(2026) },
          ]);

          const getAccountsForYear = year =>
            SQLQueries.getTaxFormsRequiredForAccounts({
              HostCollectiveId: hostCollective.id,
              CollectiveId: [payee.id],
              allTime: true,
              year,
            });

          // 2025 alone is over the pre-2026 $600 threshold
          expect((await getAccountsForYear(2025)).has(payee.id)).to.be.true;
          // 2026 alone is under the post-2026 $2,000 threshold
          expect((await getAccountsForYear(2026)).has(payee.id)).to.be.false;
        });
      });

      // The host predicate is expressed as the union of two arms: "the expense was paid by
      // this host" and "the expense's collective is currently hosted by this host". These
      // tests pin the semantics of that union so the SQL can be restructured (to be
      // indexable) without changing which accounts are returned.
      describe('host predicate (expense host vs collective host)', () => {
        let payoutMethod: PayoutMethod, otherHost: CollectiveModel;

        const getAccounts = (options = {}) =>
          SQLQueries.getTaxFormsRequiredForAccounts({
            HostCollectiveId: hostCollective.id,
            year: YEAR,
            ...options,
          });

        const createPayee = async (data = {}) => {
          return fakeCollective({ type: CollectiveType.ORGANIZATION, countryISO: 'US', ...data });
        };

        const createExpense = (payee, collective, data = {}) => {
          return fakeExpense({
            FromCollectiveId: payee.id,
            CollectiveId: collective.id,
            PayoutMethodId: payoutMethod.id,
            amount: US_TAX_FORM_THRESHOLD + 100e2,
            currency: 'USD',
            ...data,
          });
        };

        beforeEach(async () => {
          payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
          otherHost = await fakeHost();
          await RequiredLegalDocument.create({
            HostCollectiveId: otherHost.id,
            documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
          });
        });

        it('counts expenses paid by the host when the collective has changed host since', async () => {
          const payee = await createPayee();
          // The collective is hosted by `otherHost` now, but the expense was paid by `hostCollective`
          const collective = await fakeCollective({ HostCollectiveId: otherHost.id });
          await createExpense(payee, collective, { HostCollectiveId: hostCollective.id });

          const accounts = await getAccounts();
          expect(accounts.has(payee.id)).to.be.true;
        });

        it('counts expenses of collectives hosted by the host when the expense was paid by another host', async () => {
          const payee = await createPayee();
          // The expense was paid by `otherHost`, but the collective is hosted by `hostCollective` now
          const collective = await fakeCollective({ HostCollectiveId: hostCollective.id });
          await createExpense(payee, collective, { HostCollectiveId: otherHost.id });

          const accounts = await getAccounts();
          expect(accounts.has(payee.id)).to.be.true;
        });

        it('counts expenses without an expense host when the collective is hosted by the host', async () => {
          const payee = await createPayee();
          const collective = await fakeCollective({ HostCollectiveId: hostCollective.id });
          await createExpense(payee, collective, { HostCollectiveId: null });

          const accounts = await getAccounts();
          expect(accounts.has(payee.id)).to.be.true;
        });

        it('counts an expense once when both arms match', async () => {
          const payee = await createPayee();
          const collective = await fakeCollective({ HostCollectiveId: hostCollective.id });
          // Half the threshold: counted once it stays below, counted twice it crosses the threshold
          await createExpense(payee, collective, {
            HostCollectiveId: hostCollective.id,
            amount: Math.ceil(US_TAX_FORM_THRESHOLD / 2),
          });

          const accounts = await getAccounts();
          expect(accounts.has(payee.id)).to.be.false;
        });

        it('supports an array of host IDs', async () => {
          const secondHost = await fakeHost();
          await RequiredLegalDocument.create({
            HostCollectiveId: secondHost.id,
            documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
          });

          // Paid by the second host, collective hosted by the second host
          const payeeForSecondHost = await createPayee();
          const secondHostCollective = await fakeCollective({ HostCollectiveId: secondHost.id });
          await createExpense(payeeForSecondHost, secondHostCollective, { HostCollectiveId: secondHost.id });

          // Collective hosted by the first host, paid by another host
          const payeePaidByFirstHost = await createPayee();
          const firstHostCollective = await fakeCollective({ HostCollectiveId: hostCollective.id });
          await createExpense(payeePaidByFirstHost, firstHostCollective, { HostCollectiveId: otherHost.id });

          // Hosted and paid by `otherHost`, which is not part of the requested hosts
          const payeeOutside = await createPayee();
          const outsideCollective = await fakeCollective({ HostCollectiveId: otherHost.id });
          await createExpense(payeeOutside, outsideCollective, { HostCollectiveId: otherHost.id });

          const accounts = await getAccounts({ HostCollectiveId: [hostCollective.id, secondHost.id] });
          expect(accounts.has(payeeForSecondHost.id)).to.be.true;
          expect(accounts.has(payeePaidByFirstHost.id)).to.be.true;
          expect(accounts.has(payeeOutside.id)).to.be.false;
        });

        it('filters on both host and payee', async () => {
          const payee = await createPayee();
          const otherPayee = await createPayee();
          const collective = await fakeCollective({ HostCollectiveId: hostCollective.id });
          await createExpense(payee, collective, { HostCollectiveId: hostCollective.id });
          await createExpense(otherPayee, collective, { HostCollectiveId: otherHost.id });

          // Both payees are over the threshold for the host, only the requested one is returned
          const hostWideAccounts = await getAccounts();
          expect(hostWideAccounts.has(payee.id)).to.be.true;
          expect(hostWideAccounts.has(otherPayee.id)).to.be.true;

          const payeeAccounts = await getAccounts({ CollectiveId: payee.id });
          expect(payeeAccounts.has(payee.id)).to.be.true;
          expect(payeeAccounts.has(otherPayee.id)).to.be.false;
        });

        it('keeps filtering on the year the expense was paid', async () => {
          const payee = await createPayee();
          const collective = await fakeCollective({ HostCollectiveId: hostCollective.id });
          const paidAt = moment().subtract(1, 'year').toDate();
          await createExpense(payee, collective, { HostCollectiveId: hostCollective.id, paidAt, incurredAt: paidAt });

          const currentYearAccounts = await getAccounts();
          expect(currentYearAccounts.has(payee.id)).to.be.false;

          const lastYearAccounts = await getAccounts({ year: YEAR - 1 });
          expect(lastYearAccounts.has(payee.id)).to.be.true;
        });

        it('keeps ignoring accounts that already submitted a tax form', async () => {
          const payee = await createPayee();
          const collective = await fakeCollective({ HostCollectiveId: hostCollective.id });
          await createExpense(payee, collective, { HostCollectiveId: otherHost.id });
          await fakeLegalDocument({ CollectiveId: payee.id, requestStatus: 'RECEIVED', year: YEAR });

          const accountsIgnoringReceived = await getAccounts({ ignoreReceived: true });
          expect(accountsIgnoringReceived.has(payee.id)).to.be.false;

          const accountsIncludingReceived = await getAccounts({ ignoreReceived: false });
          expect(accountsIncludingReceived.has(payee.id)).to.be.true;
        });

        it('keeps excluding tax exempt vendors', async () => {
          const taxExemptVendor = await fakeVendor();
          const taxableVendor = await fakeVendor({ data: { vendorInfo: { taxFormRequired: true } } });
          const collective = await fakeCollective({ HostCollectiveId: hostCollective.id });
          await createExpense(taxExemptVendor, collective, { HostCollectiveId: hostCollective.id });
          await createExpense(taxableVendor, collective, { HostCollectiveId: hostCollective.id });

          const accounts = await getAccounts();
          expect(accounts.has(taxExemptVendor.id)).to.be.false;
          expect(accounts.has(taxableVendor.id)).to.be.true;
        });
      });
    });
  });
});

describe('server/lib/tax-forms - S3 keys', () => {
  let uploadStub: sinon.SinonStub;

  beforeEach(() => {
    uploadStub = sinon.stub(LibS3, 'uploadToS3').callsFake(async ({ Key }) => ({ url: Key }) as never);
  });

  afterEach(() => {
    uploadStub.restore();
  });

  const getUploadedKey = async (collective: { id: number; name: string }, year: number, valuesHash?: string) => {
    await encryptAndUploadTaxFormToS3(Buffer.from('pdf'), collective as never, year, valuesHash);
    return uploadStub.lastCall.args[0].Key as string;
  };

  it('binds the key to the account ID, including for years before 2023', async () => {
    expect(await getUploadedKey({ id: 42, name: 'Jane Doe' }, 2025)).to.eq('US_TAX_FORM/2025/Jane Doe-42.pdf');
    expect(await getUploadedKey({ id: 42, name: 'Jane Doe' }, 2025, 'abc123')).to.eq(
      'US_TAX_FORM/2025/Jane Doe-42_abc123.pdf',
    );
    expect(await getUploadedKey({ id: 42, name: 'Jane Doe' }, 2022)).to.eq('US_TAX_FORM/2022/Jane Doe-42.pdf');
  });

  it('removes characters from the account name that could change how the link is parsed', async () => {
    for (const name of ['a/../../US_TAX_FORM/2023/Victim', 'x?y#z', 'x%2F..%2Fy', 'x\\y', 'tab\tnewline\n', '/', '']) {
      const key = await getUploadedKey({ id: 42, name }, 2025);
      expect(key, name).to.match(/^US_TAX_FORM\/2025\/[^/?#%\\\t\n]+-42\.pdf$/);
      expect(getTaxFormS3KeyCollectiveId(key), name).to.eq(42);
    }

    expect(await getUploadedKey({ id: 42, name: 'Équipe-Ünïcode 2024' }, 2025)).to.eq(
      'US_TAX_FORM/2025/Équipe-Ünïcode 2024-42.pdf',
    );
  });

  it('caps the account name so that the link fits in the documentLink column', async () => {
    const hash = 'f'.repeat(64);
    for (const name of ['a'.repeat(300), 'é'.repeat(300), '漢'.repeat(300), `${'a'.repeat(63)}é`, 'Jane Doe']) {
      const key = await getUploadedKey({ id: 123456789, name }, 2025, hash);
      const url = `https://opencollective-production-us-tax-forms.s3.us-west-1.amazonaws.com/${encodeURIComponent(key)}`;
      expect(url.length, name).to.be.at.most(255);
      expect(getTaxFormS3KeyCollectiveId(key), name).to.eq(123456789);
    }

    expect(await getUploadedKey({ id: 42, name: 'Jane Doe' }, 2025)).to.eq('US_TAX_FORM/2025/Jane Doe-42.pdf');
  });
});
