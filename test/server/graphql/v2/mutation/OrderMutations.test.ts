import { expect } from 'chai';
import config from 'config';
import gql from 'fake-tag';
import { cloneDeep, set } from 'lodash';
import moment from 'moment';
import type { InferCreationAttributes } from 'sequelize';
import { createSandbox, SinonFakeTimers, SinonSandbox, SinonSpy, SinonStub, useFakeTimers } from 'sinon';
import type Stripe from 'stripe';

import { run as runBatchSubscriptionsUpdateCron } from '../../../../../cron/10mn/00-handle-batch-subscriptions-update';
import { activities, roles } from '../../../../../server/constants';
import { CollectiveType } from '../../../../../server/constants/collectives';
import OrderStatuses from '../../../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../../server/constants/paymentMethods';
import PlatformConstants from '../../../../../server/constants/platform';
import MemberRoles from '../../../../../server/constants/roles';
import { TransactionKind } from '../../../../../server/constants/transaction-kind';
import { TransactionTypes } from '../../../../../server/constants/transactions';
import { createOrder as createOrderLegacy } from '../../../../../server/graphql/v1/mutations/orders';
import { idEncode, IDENTIFIER_TYPES } from '../../../../../server/graphql/v2/identifiers';
import * as applyContributionAccountingCategoryRules from '../../../../../server/lib/accounting/categorization/contribution-rules';
import emailLib from '../../../../../server/lib/email';
import { EntityPublicId, EntityShortIdPrefix } from '../../../../../server/lib/permalink/entity-map';
import * as OrdersLimitLib from '../../../../../server/lib/security/limit';
import * as OrderSecurityLib from '../../../../../server/lib/security/order';
import stripe from '../../../../../server/lib/stripe';
import { TwoFactorAuthenticationHeader } from '../../../../../server/lib/two-factor-authentication/lib';
import { md5 } from '../../../../../server/lib/utils';
import models, {
  AccountingCategory,
  Collective,
  ConnectedAccount,
  Member,
  Order,
  PaymentMethod,
  Tier,
  User,
} from '../../../../../server/models';
import * as PaypalAPI from '../../../../../server/paymentProviders/paypal/api';
import * as StripeCommon from '../../../../../server/paymentProviders/stripe/common';
import { randEmail, stripeConnectedAccount } from '../../../../stores';
import {
  fakeAccountingCategory,
  fakeActiveHost,
  fakeCollective,
  fakeConnectedAccount,
  fakeEvent,
  fakeHost,
  fakeIncognitoProfile,
  fakeManualPaymentProvider,
  FakeOrder,
  fakeOrder,
  fakeOrganization,
  fakePaymentMethod,
  fakeProject,
  fakeSubscription,
  fakeTier,
  fakeTransaction,
  fakeTransactionsImport,
  fakeTransactionsImportRow,
  fakeUser,
  fakeVendor,
  randStr,
} from '../../../../test-helpers/fake-data';
import {
  generateValid2FAHeader,
  graphqlQueryV2,
  makeRequest,
  resetTestDB,
  stubStripeBalanceSyncWithPaymentIntent,
  stubStripeCreate,
  waitForCondition,
} from '../../../../utils';

/** Data stored in the migration log of the "moveOrders" mutation */
interface MoveOrdersMigrationData {
  fromAccount?: number;
  orders?: number[];
  transactions?: number[];
  paymentMethods?: number[];
  members?: number[];
  removedMembers?: number[];
  createdMembers?: number[];
  previousOrdersValues: Record<number, Record<string, unknown>>;
}

/** Loose shape of the order inputs built in the tests */
interface TestOrderInput {
  fromAccount: { legacyId: number };
  toAccount: { legacyId: number; currency?: string };
  amount?: { valueInCents: number; currency?: string };
  tier?: { legacyId: number };
  tax?: Record<string, unknown>;
  paymentMethod?: Record<string, unknown>;
  accountingCategory?: { id: string };
  [key: string]: unknown;
}

const CREATE_ORDER_MUTATION = gql`
  mutation CreateOrder($order: OrderCreateInput!) {
    createOrder(order: $order) {
      order {
        id
        legacyId
        status
        quantity
        frequency
        tags
        customData
        tier {
          legacyId
        }
        amount {
          valueInCents
          currency
        }
        taxAmount {
          valueInCents
          currency
        }
        tax {
          id
          type
          percentage
          rate
          idNumber
        }
        platformTipAmount {
          valueInCents
        }
        platformTipEligible
        fromAccount {
          id
          legacyId
          slug
          name
          legalName
          ... on Individual {
            isGuest
          }
        }
        paymentMethod {
          id
          legacyId
          account {
            id
            legacyId
          }
        }
        toAccount {
          legacyId
        }
        transactions {
          type
          kind
          taxAmount {
            valueInCents
          }
        }
      }
    }
  }
`;

const PENDING_ORDER_FIELDS_FRAGMENT = gql`
  fragment PendingOrderFields on Order {
    id
    legacyId
    status
    quantity
    description
    frequency
    tags
    memo
    customData
    hostFeePercent
    pendingContributionData {
      expectedAt
      paymentMethod
      ponumber
      memo
      fromAccountInfo {
        name
        email
      }
    }
    accountingCategory {
      id
    }
    tier {
      legacyId
    }
    taxes {
      type
      percentage
    }
    amount {
      valueInCents
      currency
    }
    fromAccount {
      id
      legacyId
      slug
      name
      legalName
      ... on Individual {
        isGuest
      }
    }
    paymentMethod {
      id
      legacyId
      account {
        id
        legacyId
      }
    }
    toAccount {
      legacyId
    }
  }
`;

const CREATE_PENDING_ORDER_MUTATION = gql`
  mutation CreatePendingOrder($order: PendingOrderCreateInput!) {
    createPendingOrder(order: $order) {
      ...PendingOrderFields
    }
  }
  ${PENDING_ORDER_FIELDS_FRAGMENT}
`;

const EDIT_PENDING_ORDER_MUTATION = gql`
  mutation EditPendingOrder($order: PendingOrderEditInput!) {
    editPendingOrder(order: $order) {
      ...PendingOrderFields
    }
  }
  ${PENDING_ORDER_FIELDS_FRAGMENT}
`;

const updateOrderMutation = gql`
  mutation UpdateOrder(
    $order: OrderReferenceInput!
    $amount: AmountInput
    $platformTipAmount: AmountInput
    $tier: TierReferenceInput
    $paymentMethod: PaymentMethodReferenceInput
    $paypalSubscriptionId: String
  ) {
    updateOrder(
      order: $order
      amount: $amount
      platformTipAmount: $platformTipAmount
      tier: $tier
      paymentMethod: $paymentMethod
      paypalSubscriptionId: $paypalSubscriptionId
    ) {
      id
      status
      amount {
        value
        currency
      }
      platformTipAmount {
        valueInCents
        currency
      }
      tier {
        id
        name
      }
      pendingTierChange {
        requestedAt
        tier {
          id
          name
        }
      }
      paymentMethod {
        id
      }
    }
  }
`;

const updateOrderBalanceAccountingCategoryMutation = gql`
  mutation UpdateOrderBalanceAccountingCategory(
    $order: OrderReferenceInput!
    $accountingCategory: AccountingCategoryReferenceInput
  ) {
    updateOrderBalanceAccountingCategory(order: $order, accountingCategory: $accountingCategory) {
      id
      balanceAccountingCategory {
        id
        code
        name
      }
    }
  }
`;

const updateOrderAccountingCategoryMutation = gql`
  mutation UpdateOrderAccountingCategory(
    $order: OrderReferenceInput!
    $accountingCategory: AccountingCategoryReferenceInput
  ) {
    updateOrderAccountingCategory(order: $order, accountingCategory: $accountingCategory) {
      id
      accountingCategory {
        id
        code
        name
      }
    }
  }
`;

const moveOrdersMutation = gql`
  mutation MoveOrders(
    $orders: [OrderReferenceInput!]!
    $fromAccount: AccountReferenceInput
    $makeIncognito: Boolean
    $tier: TierReferenceInput
  ) {
    moveOrders(orders: $orders, fromAccount: $fromAccount, makeIncognito: $makeIncognito, tier: $tier) {
      id
      legacyId
      description
      createdAt
      amount {
        valueInCents
        currency
      }
      fromAccount {
        id
        legacyId
        name
        slug
        isIncognito
        imageUrl(height: 48)
      }
      toAccount {
        id
        legacyId
        slug
        name
      }
      tier {
        id
        legacyId
      }
      transactions {
        id
        type
        account {
          id
          legacyId
          name
        }
        oppositeAccount {
          id
          legacyId
          name
        }
      }
    }
  }
`;

const orderPublicIdQuery = gql`
  query OrderPublicId($legacyId: Int!) {
    order(order: { legacyId: $legacyId }) {
      id
      legacyId
      publicId
    }
  }
`;

const cancelRecurringContributionMutation = gql`
  mutation CancelRecurringContribution($order: OrderReferenceInput!) {
    cancelOrder(order: $order) {
      id
      status
    }
  }
`;

const cancelRecurringContributionAsHostMutation = gql`
  mutation CancelRecurringContributionAsHost(
    $order: OrderReferenceInput!
    $removeAsContributor: Boolean
    $messageForContributor: String
  ) {
    cancelOrder(
      order: $order
      removeAsContributor: $removeAsContributor
      messageForContributor: $messageForContributor
    ) {
      id
      status
    }
  }
`;

const processPendingOrderMutation = gql`
  mutation ProcessPendingOrder($action: ProcessOrderAction!, $order: OrderUpdateInput!) {
    processPendingOrder(order: $order, action: $action) {
      id
      status
    }
  }
`;

const callCreateOrder = (params: Record<string, unknown>, remoteUser: User | null = null) => {
  return graphqlQueryV2(CREATE_ORDER_MUTATION, params, remoteUser);
};

const callCreatePendingOrder = (params: Record<string, unknown>, remoteUser: User | null = null) => {
  return graphqlQueryV2(CREATE_PENDING_ORDER_MUTATION, params, remoteUser);
};

const callEditPendingOrder = (params: Record<string, unknown>, remoteUser: User | null = null) => {
  return graphqlQueryV2(EDIT_PENDING_ORDER_MUTATION, params, remoteUser);
};

const callUpdateOrderAccountingCategory = (variables: Record<string, unknown>, remoteUser: User | null = null) => {
  return graphqlQueryV2(updateOrderAccountingCategoryMutation, variables, remoteUser);
};

const stubStripePayments = (sandbox: SinonSandbox) => {
  sandbox.stub(stripe.tokens, 'retrieve').callsFake(() =>
    Promise.resolve({
      card: {
        token: 'tok_testtoken123456789012345',
        brand: 'VISA',
        country: 'US',
        expMonth: 11,
        expYear: 2024,
        last4: '4242',
        name: 'John Smith',
      },
    } as unknown as Stripe.Response<Stripe.Token>),
  );

  const stripePaymentMethodId = randStr('pm_');
  sandbox.stub(StripeCommon, 'resolvePaymentMethodForOrder').resolves({
    id: stripePaymentMethodId,
    customer: 'cus_test',
  });
  stubStripeBalanceSyncWithPaymentIntent(sandbox, { defaultStripeAmount: 5000, defaultCurrency: 'usd' });
};

describe('server/graphql/v2/mutation/OrderMutations', () => {
  describe('Order publicId', () => {
    it('returns publicId and hashid id for orders', async () => {
      const order = await fakeOrder();

      const result = await graphqlQueryV2(orderPublicIdQuery, { legacyId: order.id });
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      expect(result.data.order.legacyId).to.eq(order.id);
      expect(result.data.order.publicId).to.eq(order.publicId);
      expect(result.data.order.id).to.eq(idEncode(order.id, IDENTIFIER_TYPES.ORDER));
    });
  });

  describe('createOrder', () => {
    describe('General cases', () => {
      let fromUser: User,
        toCollective: Collective,
        host: Collective,
        validOrderParams: TestOrderInput,
        sandbox: SinonSandbox,
        emailSendMessageSpy: SinonSpy;

      before(async () => {
        await resetTestDB();
        // With a legal name, so the host's default contributor info thresholds do not get in the way
        fromUser = await fakeUser(undefined, { legalName: 'Contributor Legal Name' });

        // Stub the payment
        sandbox = createSandbox();
        stubStripePayments(sandbox);
        sandbox.stub(OrderSecurityLib, 'orderFraudProtection').callsFake(() => Promise.resolve());
        emailSendMessageSpy = sandbox.spy(emailLib, 'sendMessage');

        // Add Stripe to host
        host = await fakeHost({ plan: 'start-plan-2021' });
        toCollective = await fakeCollective({ HostCollectiveId: host.id });
        await models.ConnectedAccount.create({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          token: 'abc',
          CollectiveId: host.id,
          username: 'stripeAccount',
        } as InferCreationAttributes<ConnectedAccount>);

        // Add OC Inc (for platform tips)
        await fakeOrganization({ id: PlatformConstants.PlatformCollectiveId, slug: randStr('platform-') });

        // Some default params to create a valid order
        validOrderParams = {
          fromAccount: { legacyId: fromUser.CollectiveId },
          toAccount: { legacyId: toCollective.id },
          frequency: 'ONETIME',
          paymentMethod: {
            service: 'STRIPE',
            type: 'CREDITCARD',
            name: '4242',
            creditCardInfo: {
              token: 'tok_testtoken123456789012345',
              brand: 'VISA',
              country: 'US',
              expMonth: 11,
              expYear: 2024,
            },
          },
          amount: {
            valueInCents: 5000,
          },
        };
      });

      after(() => {
        sandbox.restore();
      });

      describe('Logged in', () => {
        it('works with basic params', async () => {
          const result = await callCreateOrder({ order: validOrderParams }, fromUser);
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;

          const order = result.data.createOrder.order;
          expect(order.amount.valueInCents).to.eq(5000);
          expect(order.frequency).to.eq('ONETIME');
          expect(order.fromAccount.legacyId).to.eq(fromUser.CollectiveId);
          expect(order.toAccount.legacyId).to.eq(toCollective.id);
        });

        it('rejects order with non-positive quantity', async () => {
          let result = await callCreateOrder({ order: { ...validOrderParams, quantity: 0 } }, fromUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.include('Quantity must be at least 1');

          result = await callCreateOrder({ order: { ...validOrderParams, quantity: -1 } }, fromUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.include('Quantity must be at least 1');
        });

        it('cannot create an order with a credit card on behalf of a collective', async () => {
          const fromCollective = await fakeCollective({ HostCollectiveId: host.id });
          const collectiveAdmin = await fakeUser();
          await fromCollective.addUserWithRole(collectiveAdmin, roles.ADMIN);

          const result = await callCreateOrder(
            {
              order: {
                ...validOrderParams,
                fromAccount: { legacyId: fromCollective.id },
              },
            },
            collectiveAdmin,
          );

          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.match(/only pay with its balance/i);
        });

        it('rejects a frequency that does not match a fixed interval tier', async () => {
          const tier = await fakeTier({
            CollectiveId: toCollective.id,
            amount: 5000,
            amountType: 'FLEXIBLE',
            interval: 'month',
          });
          const result = await callCreateOrder(
            { order: { ...validOrderParams, frequency: 'ONETIME', tier: { legacyId: tier.id } } },
            fromUser,
          );

          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq('This tier only accepts contributions with a "month" interval');
        });

        it('accepts any frequency for a flexible interval tier', async () => {
          const tier = await fakeTier({
            CollectiveId: toCollective.id,
            amount: 5000,
            amountType: 'FLEXIBLE',
            interval: 'flexible',
          });
          const result = await callCreateOrder(
            { order: { ...validOrderParams, frequency: 'ONETIME', tier: { legacyId: tier.id } } },
            fromUser,
          );

          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.createOrder.order.frequency).to.eq('ONETIME');
        });

        it('supports additional params', async () => {
          const tier = await fakeTier({
            CollectiveId: toCollective.id,
            amount: 5000,
            amountType: 'FIXED',
            interval: 'month',
          });
          const result = await callCreateOrder(
            {
              order: {
                ...validOrderParams,
                frequency: 'MONTHLY',
                tier: { legacyId: tier.id },
                quantity: 3,
                tags: ['wow', 'it', 'supports', 'tags!'],
                customData: {
                  message: 'Hello world',
                },
              },
            },
            fromUser,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;

          const order = result.data.createOrder.order;
          expect(order.amount.valueInCents).to.eq(5000 * 3);
          expect(order.frequency).to.eq('MONTHLY');
          expect(order.fromAccount.legacyId).to.eq(fromUser.CollectiveId);
          expect(order.toAccount.legacyId).to.eq(toCollective.id);
          expect(order.quantity).to.eq(3);
          expect(order.tier.legacyId).to.eq(tier.id);
          expect(order.tags).to.deep.eq(['wow', 'it', 'supports', 'tags!']);
          expect(order.customData).to.deep.eq({ message: 'Hello world' });
        });

        it('can add platform contribution', async () => {
          const collectiveWithoutPlatformFee = await fakeCollective({
            platformFeePercent: 0,
            HostCollectiveId: host.id,
          });
          const result = await callCreateOrder(
            {
              order: {
                ...validOrderParams,
                toAccount: { legacyId: collectiveWithoutPlatformFee.id },
                platformTipAmount: {
                  valueInCents: 2500,
                },
              },
            },
            fromUser,
          );

          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          const order = result.data.createOrder.order;
          expect(order.amount.valueInCents).to.eq(5000);
          expect(order.platformTipAmount.valueInCents).to.eq(2500);
          expect(order.platformTipEligible).to.eq(true);
        });

        it('rejects a negative platform tip (card path)', async () => {
          const result = await callCreateOrder(
            {
              order: {
                ...validOrderParams,
                platformTipAmount: {
                  valueInCents: -100,
                },
              },
            },
            fromUser,
          );

          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.include('Platform tip amount cannot be negative');
        });

        it('rejects a negative platform tip (balance transfer path)', async () => {
          const result = await callCreateOrder(
            {
              order: {
                ...validOrderParams,
                isBalanceTransfer: true,
                platformTipAmount: {
                  valueInCents: -100,
                },
              },
            },
            fromUser,
          );

          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.include('Platform tip amount cannot be negative');
        });

        it('rejects an order that offsets the contribution with a negative platform tip', async () => {
          const result = await callCreateOrder(
            {
              order: {
                ...validOrderParams,
                amount: { valueInCents: 1000 },
                platformTipAmount: { valueInCents: -999 },
              },
            },
            fromUser,
          );

          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.include('Platform tip amount cannot be negative');
        });

        it('respects the isSavedForLater param', async () => {
          const orderData = {
            ...validOrderParams,
            paymentMethod: { ...validOrderParams.paymentMethod, isSavedForLater: true },
          };

          // If saved
          const result = await callCreateOrder({ order: orderData }, fromUser);
          const order = result.data.createOrder.order;
          const orderFromDb = (await models.Order.findByPk(order.legacyId))!;
          expect(orderFromDb.data.savePaymentMethod).to.be.true;

          // If not saved
          orderData.paymentMethod.isSavedForLater = false;
          const result2 = await callCreateOrder({ order: orderData }, fromUser);
          const order2 = result2.data.createOrder.order;
          const orderFromDb2 = (await models.Order.findByPk(order2.legacyId))!;
          expect(orderFromDb2.data.savePaymentMethod).to.be.false;
        });

        it('works with a free ticket', async () => {
          const freeTicket = await fakeTier({
            CollectiveId: toCollective.id,
            type: 'TICKET',
            amount: 0,
            amountType: 'FIXED',
          });
          const fromUser = await fakeUser();
          const orderData = {
            tier: { legacyId: freeTicket.id },
            toAccount: { legacyId: toCollective.id },
            fromAccount: { legacyId: fromUser.CollectiveId },
            frequency: 'ONETIME',
            amount: { valueInCents: 0 },
          };

          const result = await graphqlQueryV2(CREATE_ORDER_MUTATION, { order: orderData }, fromUser);
          expect(result.errors).to.not.exist;

          const order = result.data.createOrder.order;
          expect(order.status).to.eq('PAID');
          expect(order.amount.valueInCents).to.eq(0);
        });

        it('creates an order for an event ticket and receives the ticket confirmation by email with iCal.ics attached', async () => {
          const d = new Date('2042-01-01');
          const startsAt = d.setMonth(d.getMonth() + 1);
          const endsAt = new Date(startsAt);
          endsAt.setHours(endsAt.getHours() + 2);
          const event = await fakeEvent({
            ParentCollectiveId: toCollective.id,
            name: 'Sustain OSS London 2019',
            description: 'Short description',
            longDescription: 'Longer description',
            slug: 'sustainoss-london',
            startsAt,
            endsAt,
            location: { name: 'Github', address: 'London' },
            timezone: 'Europe/Brussels',
          });
          const ticket = await fakeTier({
            CollectiveId: event.id,
            name: 'tier-name',
            type: 'TICKET',
            interval: null as unknown as undefined,
            amount: 0,
            amountType: 'FLEXIBLE',
            presets: [0, 500, 1000],
          });

          emailSendMessageSpy.resetHistory();
          const res = await callCreateOrder(
            {
              order: {
                ...validOrderParams,
                tier: { legacyId: ticket.id },
                toAccount: { legacyId: event.id },
                frequency: 'ONETIME',
                amount: { valueInCents: 500 },
              },
            },
            fromUser,
          );

          // There should be no errors
          res.errors && console.error(res.errors);
          expect(res.errors).to.not.exist;

          const findTicketEmail = () => emailSendMessageSpy.args.find(args => args[1].includes('ticket confirmed'));
          const email = await waitForCondition(findTicketEmail);
          expect(email[0]).to.equal(fromUser.email);
          expect(email[1]).to.equal(`1 ticket confirmed for ${event.name}`);
          expect(email[3].attachments[0].filename).to.equal(`${event.slug}.ics`);
          expect(email[3].attachments[0].content).to.contain('SUMMARY:Sustain OSS London 2019');
          expect(email[3].attachments[0].content).to.contain('DTSTART:20420201T000000Z');
          expect(email[3].attachments[0].content).to.contain('DTEND:20420201T020000Z');
          expect(email[3].attachments[0].content).to.contain('LOCATION:Github\\, London');
          expect(email[3].attachments[0].content).to.contain('DESCRIPTION:Short description\\n\\nLonger description');
          expect(email[3].attachments[0].content).to.contain('ORGANIZER;CN="Test Collective');
        });

        describe('contributions without a tier', () => {
          const makeUpcomingEvent = (data: Record<string, unknown> = {}) =>
            fakeEvent({
              ParentCollectiveId: toCollective.id,
              isActive: true,
              approvedAt: new Date(),
              startsAt: moment().add(7, 'days').toDate(),
              endsAt: moment().add(8, 'days').toDate(),
              ...data,
            });

          it('need a positive amount on an event', async () => {
            const event = await makeUpcomingEvent({ settings: { disableCustomContributions: true } });
            await fakeTier({
              CollectiveId: event.id,
              type: 'TICKET',
              amount: 5000,
              amountType: 'FIXED',
              interval: null,
            });
            const user = await fakeUser();
            const result = await callCreateOrder(
              {
                order: {
                  toAccount: { legacyId: event.id },
                  amount: { valueInCents: 0, currency: event.currency },
                  frequency: 'ONETIME',
                },
              },
              user,
            );

            expect(result.errors).to.exist;
            expect(result.errors![0].message).to.eq('Contributions without a tier must have an amount');
            expect(await models.Order.count({ where: { CollectiveId: event.id } })).to.eq(0);
            expect(
              await models.Member.count({ where: { CollectiveId: event.id, MemberCollectiveId: user.CollectiveId } }),
            ).to.eq(0);
            const activity = await models.Activity.findOne({
              where: { type: activities.TICKET_CONFIRMED, CollectiveId: event.id, UserId: user.id },
            });
            expect(activity).to.not.exist;
          });

          it('need a positive amount on a collective, the platform tip does not count', async () => {
            const user = await fakeUser();
            const ordersCount = await models.Order.count({ where: { CollectiveId: toCollective.id } });
            const result = await callCreateOrder(
              {
                order: {
                  toAccount: { legacyId: toCollective.id },
                  amount: { valueInCents: 0 },
                  frequency: 'ONETIME',
                },
              },
              user,
            );
            expect(result.errors).to.exist;
            expect(result.errors![0].message).to.eq('Contributions without a tier must have an amount');

            const resultWithTip = await callCreateOrder(
              {
                order: {
                  ...validOrderParams,
                  fromAccount: { legacyId: user.CollectiveId },
                  amount: { valueInCents: 0 },
                  platformTipAmount: { valueInCents: 500 },
                },
              },
              user,
            );
            expect(resultWithTip.errors).to.exist;
            expect(resultWithTip.errors![0].message).to.eq('Contributions without a tier must have an amount');
            expect(await models.Order.count({ where: { CollectiveId: toCollective.id } })).to.eq(ordersCount);
            expect(
              await models.Member.count({
                where: { CollectiveId: toCollective.id, MemberCollectiveId: user.CollectiveId },
              }),
            ).to.eq(0);
          });

          it('still work with a positive amount', async () => {
            const user = await fakeUser(undefined, { legalName: 'Contributor Legal Name' });
            const result = await callCreateOrder(
              {
                order: {
                  ...validOrderParams,
                  fromAccount: { legacyId: user.CollectiveId },
                  amount: { valueInCents: 1000 },
                },
              },
              user,
            );
            result.errors && console.error(result.errors);
            expect(result.errors).to.not.exist;
            expect(result.data.createOrder.order.status).to.eq('PAID');
            expect(result.data.createOrder.order.amount.valueInCents).to.eq(1000);
            const member = await models.Member.findOne({
              where: { CollectiveId: toCollective.id, MemberCollectiveId: user.CollectiveId, role: roles.BACKER },
            });
            expect(member).to.exist;
          });

          it('free ticket tiers still register the contributor as an attendee', async () => {
            const event = await makeUpcomingEvent();
            const freeTicket = await fakeTier({
              CollectiveId: event.id,
              type: 'TICKET',
              amount: 0,
              amountType: 'FIXED',
              interval: null,
            });
            const user = await fakeUser();
            const result = await callCreateOrder(
              {
                order: {
                  tier: { legacyId: freeTicket.id },
                  toAccount: { legacyId: event.id },
                  amount: { valueInCents: 0 },
                  frequency: 'ONETIME',
                },
              },
              user,
            );
            result.errors && console.error(result.errors);
            expect(result.errors).to.not.exist;
            expect(result.data.createOrder.order.status).to.eq('PAID');

            const member = await models.Member.findOne({
              where: { CollectiveId: event.id, MemberCollectiveId: user.CollectiveId, role: roles.ATTENDEE },
            });
            expect(member).to.exist;
            expect(member!.TierId).to.eq(freeTicket.id);
            const activity = await models.Activity.findOne({
              where: { type: activities.TICKET_CONFIRMED, CollectiveId: event.id, UserId: user.id },
            });
            expect(activity).to.exist;
          });

          it('free ticket tiers register the account that contributes as the attendee', async () => {
            const user = await fakeUser();
            const incognitoProfile = await fakeIncognitoProfile(user);
            const organization = await fakeOrganization({ admin: user });

            for (const fromAccount of [incognitoProfile, organization]) {
              const event = await makeUpcomingEvent();
              const freeTicket = await fakeTier({
                CollectiveId: event.id,
                type: 'TICKET',
                amount: 0,
                amountType: 'FIXED',
                interval: null,
              });
              const result = await callCreateOrder(
                {
                  order: {
                    fromAccount: { legacyId: fromAccount.id },
                    tier: { legacyId: freeTicket.id },
                    toAccount: { legacyId: event.id },
                    amount: { valueInCents: 0 },
                    frequency: 'ONETIME',
                  },
                },
                user,
              );
              result.errors && console.error(result.errors);
              expect(result.errors).to.not.exist;

              const attendees = await models.Member.findAll({
                where: { CollectiveId: event.id, role: roles.ATTENDEE },
              });
              expect(attendees.map(attendee => attendee.MemberCollectiveId)).to.deep.eq([fromAccount.id]);
              const memberActivity = await models.Activity.findOne({
                where: { type: activities.COLLECTIVE_MEMBER_CREATED, CollectiveId: event.id },
              });
              expect(memberActivity!.FromCollectiveId).to.eq(fromAccount.id);

              // The user who ordered the ticket still gets the confirmation
              const ticketActivity = await models.Activity.findOne({
                where: { type: activities.TICKET_CONFIRMED, CollectiveId: event.id, UserId: user.id },
              });
              expect(ticketActivity).to.exist;
            }
          });

          it('free tiers that are not tickets still accept a zero amount', async () => {
            const flexibleTier = await fakeTier({
              CollectiveId: toCollective.id,
              type: 'TIER',
              amountType: 'FLEXIBLE',
              amount: 0,
              minimumAmount: 0,
              presets: [0, 1000],
              interval: null,
            });
            const user = await fakeUser();
            const result = await callCreateOrder(
              {
                order: {
                  tier: { legacyId: flexibleTier.id },
                  toAccount: { legacyId: toCollective.id },
                  amount: { valueInCents: 0 },
                  frequency: 'ONETIME',
                },
              },
              user,
            );
            result.errors && console.error(result.errors);
            expect(result.errors).to.not.exist;
            expect(result.data.createOrder.order.status).to.eq('PAID');
            expect(result.data.createOrder.order.amount.valueInCents).to.eq(0);
          });

          it('paid tickets still work', async () => {
            const event = await makeUpcomingEvent();
            const paidTicket = await fakeTier({
              CollectiveId: event.id,
              type: 'TICKET',
              amount: 2000,
              amountType: 'FIXED',
              interval: null,
            });
            const user = await fakeUser(undefined, { legalName: 'Contributor Legal Name' });
            const result = await callCreateOrder(
              {
                order: {
                  ...validOrderParams,
                  fromAccount: { legacyId: user.CollectiveId },
                  tier: { legacyId: paidTicket.id },
                  toAccount: { legacyId: event.id },
                  amount: { valueInCents: 2000 },
                },
              },
              user,
            );
            result.errors && console.error(result.errors);
            expect(result.errors).to.not.exist;
            expect(result.data.createOrder.order.status).to.eq('PAID');
            const member = await models.Member.findOne({
              where: { CollectiveId: event.id, MemberCollectiveId: user.CollectiveId, role: roles.ATTENDEE },
            });
            expect(member).to.exist;
            expect(member!.TierId).to.eq(paidTicket.id);
          });
        });
      });

      describe('Guest', () => {
        it('Needs to provide an email', async () => {
          const result = await callCreateOrder({ order: { ...validOrderParams, fromAccount: null } });
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.include(
            'You need to provide a guest profile with an email for logged out contributions',
          );
        });

        it('Works with a small order', async () => {
          const email = randEmail();
          const orderData = {
            ...validOrderParams,
            fromAccount: null,
            guestInfo: {
              email,
              legalName: 'Real name',
              captcha: { token: '10000000-aaaa-bbbb-cccc-000000000001', provider: 'HCAPTCHA' },
            },
          };
          const result = await callCreateOrder({ order: orderData });
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;

          const order = result.data.createOrder.order;
          expect(order.fromAccount.isGuest).to.eq(true);
          expect(order.fromAccount.legalName).to.eq(null); // For security reasons
          const dbOrder = await models.Order.findByPk(order.legacyId, { include: [{ association: 'paymentMethod' }] });
          expect(dbOrder.paymentMethod.CollectiveId).to.eq(order.fromAccount.legacyId);
          expect(order.status).to.eq('PAID');

          const fromCollective = (await models.Collective.findByPk(order.fromAccount.legacyId))!;
          expect(fromCollective.legalName).to.eq('Real name');
        });

        it('Persists the orders limit keys on Payment Intent orders, for the webhook to release them', async () => {
          const paymentIntentsUpdateStub = sandbox
            .stub(stripe.paymentIntents, 'update')
            .callsFake((id, intent) =>
              Promise.resolve({ id, ...intent } as unknown as Stripe.Response<Stripe.PaymentIntent>),
            );
          const customersCreateStub = sandbox
            .stub(stripe.customers, 'create')
            .resolves({ id: 'cus_fake' } as unknown as Stripe.Response<Stripe.Customer>);
          try {
            const orderData = {
              ...validOrderParams,
              fromAccount: null,
              guestInfo: { email: randEmail() },
              paymentMethod: { service: 'STRIPE', type: 'PAYMENT_INTENT', stripePaymentIntentId: randStr('pi_') },
            };
            const result = await callCreateOrder({ order: orderData });
            result.errors && console.error(result.errors);
            expect(result.errors).to.not.exist;

            const order = (await models.Order.findByPk(result.data.createOrder.order.legacyId))!;
            expect(order.status).to.eq('NEW');
            expect(order.data.ordersLimitKeys).to.deep.eq([
              `order_limit_on_ip_${md5('127.0.0.1')}`,
              `order_limit_to_account_${toCollective.id}`,
            ]);
          } finally {
            paymentIntentsUpdateStub.restore();
            customersCreateStub.restore();
          }
        });

        it('Works with an email that already exists (unverified)', async () => {
          const user = await fakeUser({ confirmedAt: null }, { data: { isGuest: true } });
          const orderData = {
            ...validOrderParams,
            fromAccount: null,
            guestInfo: {
              email: user.email,
              captcha: { token: '10000000-aaaa-bbbb-cccc-000000000001', provider: 'HCAPTCHA' },
            },
          };
          const result = await callCreateOrder({ order: orderData });
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;

          const order = result.data.createOrder.order;
          expect(order.fromAccount.legacyId).to.eq(user.CollectiveId);
          expect(order.fromAccount.isGuest).to.eq(true);
          const dbOrder = await models.Order.findByPk(order.legacyId, { include: [{ association: 'paymentMethod' }] });
          expect(dbOrder.paymentMethod.CollectiveId).to.eq(order.fromAccount.legacyId);
          expect(order.status).to.eq('PAID');

          // Can make a second order
          const result2 = await callCreateOrder({ order: orderData });
          const order2 = result2.data.createOrder.order;
          expect(order2.fromAccount.legacyId).to.eq(user.CollectiveId);
          expect(order2.fromAccount.isGuest).to.eq(true);
          const dbOrder2 = await models.Order.findByPk(order2.legacyId, {
            include: [{ association: 'paymentMethod' }],
          });
          expect(dbOrder2.paymentMethod.CollectiveId).to.eq(order2.fromAccount.legacyId);
          expect(order2.status).to.eq('PAID');
        });

        it('Does not work with an email that already exists if verified', async () => {
          const user = await fakeUser({ confirmedAt: new Date() });
          const orderData = {
            ...validOrderParams,
            fromAccount: null,
            guestInfo: {
              email: user.email,
              captcha: { token: '10000000-aaaa-bbbb-cccc-000000000001', provider: 'HCAPTCHA' },
            },
          };
          const result = await callCreateOrder({ order: orderData });
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal(
            'There is already an account associated with this email, please sign in.',
          );
        });

        it('Asks to sign in for the free tickets when the email has an account', async () => {
          const user = await fakeUser({ confirmedAt: new Date() }, { legalName: 'Contributor Legal Name' });
          const trustedHost = await fakeHost({ plan: 'start-plan-2021', data: { isTrustedHost: true } });
          await fakeConnectedAccount({ service: 'stripe', username: 'stripeAccount', CollectiveId: trustedHost.id });
          const collective = await fakeCollective({ HostCollectiveId: trustedHost.id });
          const event = await fakeEvent({
            ParentCollectiveId: collective.id,
            startsAt: moment().add(7, 'days').toDate(),
            endsAt: moment().add(8, 'days').toDate(),
          });
          const freeTicket = await fakeTier({
            CollectiveId: event.id,
            type: 'TICKET',
            amount: 0,
            amountType: 'FIXED',
            interval: null,
          });
          const guestInfo = {
            email: user.email,
            captcha: { token: '10000000-aaaa-bbbb-cccc-000000000001', provider: 'HCAPTCHA' },
          };

          const freeTicketResult = await callCreateOrder({
            order: {
              tier: { legacyId: freeTicket.id },
              toAccount: { legacyId: event.id },
              frequency: 'ONETIME',
              amount: { valueInCents: 0 },
              guestInfo,
            },
          });
          expect(freeTicketResult.errors).to.exist;
          expect(freeTicketResult.errors![0].message).to.equal(
            'There is already an account associated with this email, please sign in.',
          );
          expect(await models.Order.count({ where: { FromCollectiveId: user.CollectiveId } })).to.eq(0);
          expect(await models.Member.count({ where: { CollectiveId: event.id, role: roles.ATTENDEE } })).to.eq(0);

          const paidResult = await callCreateOrder({
            order: { ...validOrderParams, fromAccount: null, toAccount: { legacyId: collective.id }, guestInfo },
          });
          paidResult.errors && console.error(paidResult.errors);
          expect(paidResult.errors).to.not.exist;
          expect(paidResult.data.createOrder.order.status).to.eq('PAID');
          expect(paidResult.data.createOrder.order.fromAccount.legacyId).to.eq(user.CollectiveId);
        });

        it('If the account already exists, cannot use an existing payment method', async () => {
          const user = await fakeUser({ confirmedAt: new Date() });
          const paymentMethodData = {
            CollectiveId: user.CollectiveId,
            service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
            type: PAYMENT_METHOD_TYPE.PREPAID,
          };
          const paymentMethod = await fakePaymentMethod(paymentMethodData);
          const orderData = {
            ...validOrderParams,
            paymentMethod: { id: idEncode(paymentMethod.id, IDENTIFIER_TYPES.PAYMENT_METHOD) },
            fromAccount: null,
            guestInfo: {
              email: user.email,
              captcha: { token: '10000000-aaaa-bbbb-cccc-000000000001', provider: 'HCAPTCHA' },
            },
          };
          const result = await callCreateOrder({ order: orderData });
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal(
            'You need to be logged in to be able to use an existing payment method',
          );
        });

        it('Cannot contribute from a different profile as guest', async () => {
          const user = await fakeUser({ confirmedAt: new Date() });
          const fromCollective = await fakeCollective({ admin: user.collective });
          const orderData = {
            ...validOrderParams,
            fromAccount: { legacyId: fromCollective.id },
            guestInfo: {
              email: user.email,
              captcha: { token: '10000000-aaaa-bbbb-cccc-000000000001', provider: 'HCAPTCHA' },
            },
          };
          const result = await callCreateOrder({ order: orderData });
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal('You need to be logged in to specify a contributing profile');
        });

        it('Does not save the payment method', async () => {
          const orderData = {
            ...validOrderParams,
            fromAccount: null,
            paymentMethod: { ...validOrderParams.paymentMethod, isSavedForLater: true },
            guestInfo: {
              email: randEmail(),
              captcha: { token: '10000000-aaaa-bbbb-cccc-000000000001', provider: 'HCAPTCHA' },
            },
          };

          const result = await callCreateOrder({ order: orderData });
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          const order = result.data.createOrder.order;
          const orderFromDb = (await models.Order.findByPk(order.legacyId))!;
          expect(orderFromDb.data.savePaymentMethod).to.be.false;
        });

        it('Fails if captcha is not provided', async () => {
          const captchaDefaultValue = config.captcha.enabled;
          config.captcha.enabled = true;

          const orderData = {
            ...validOrderParams,
            fromAccount: null,
            guestInfo: {
              email: randEmail(),
            },
          };
          const result = await callCreateOrder({ order: orderData });
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal('You need to provide a valid captcha token');

          config.captcha.enabled = captchaDefaultValue;
        });

        it('Persists the guest location and derives a formatted address from structured fields', async () => {
          const email = randEmail();
          const orderData = {
            ...validOrderParams,
            fromAccount: null,
            guestInfo: {
              email,
              captcha: { token: '10000000-aaaa-bbbb-cccc-000000000001', provider: 'HCAPTCHA' },
              location: {
                country: 'US',
                structured: {
                  address1: '123 Main St',
                  city: 'New York',
                  zone: 'NY',
                  postalCode: '10001',
                },
                // Intentionally omitting `address` — it must be auto-derived from `structured`
              },
            },
          };

          const result = await callCreateOrder({ order: orderData });
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;

          const order = result.data.createOrder.order;
          const fromCollective = (await models.Collective.findByPk(order.fromAccount.legacyId))!;
          const location = await fromCollective.getLocation();

          // Location row must exist and carry the country
          expect(location).to.exist;
          expect(location.country).to.eq('US');

          // Structured fields must be stored as-is
          expect(location.structured).to.deep.include({
            address1: '123 Main St',
            city: 'New York',
            zone: 'NY',
            postalCode: '10001',
          });

          // address must be auto-derived from structured — never null when structured has data
          expect(location.address).to.be.a('string').that.is.not.empty;
          expect(location.address).to.include('123 Main St');
          expect(location.address).to.include('New York');
        });
      });

      describe('Common checks', () => {
        it('collective must be approved by fiscal host', async () => {
          const host = await fakeHost();
          const collective = await fakeCollective({
            HostCollectiveId: host.id,
            isActive: false,
            approvedAt: null as unknown as Date,
          });
          const fromUser = await fakeUser();
          const orderData = { ...validOrderParams, toAccount: { legacyId: collective.id } };

          const result = await callCreateOrder({ order: orderData }, fromUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal(
            'This collective has no host and cannot accept financial contributions at this time.',
          );
        });

        it('collective must exist', async () => {
          const fromUser = await fakeUser();
          const orderData = { ...validOrderParams, toAccount: { legacyId: 9999999 } };
          const result = await callCreateOrder({ order: orderData }, fromUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal('Account Not Found');
        });

        it('collective must not have RECEIVE_FINANCIAL_CONTRIBUTIONS disabled', async () => {
          const fromUser = await fakeUser();
          const collective = await fakeCollective({
            admin: fromUser,
            HostCollectiveId: host.id,
            data: { features: { RECEIVE_FINANCIAL_CONTRIBUTIONS: false } },
          });
          const orderData = {
            ...validOrderParams,
            toAccount: { legacyId: collective.id },
            fromAccount: { legacyId: fromUser.CollectiveId },
          };
          const result = await callCreateOrder({ order: orderData }, fromUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal('This collective cannot receive financial contributions');
        });

        it('collective must not have ALL features disabled', async () => {
          const fromUser = await fakeUser();
          const collective = await fakeCollective({
            admin: fromUser,
            data: { features: { ALL: false } },
            HostCollectiveId: host.id,
          });
          const orderData = {
            ...validOrderParams,
            toAccount: { legacyId: collective.id },
            fromAccount: { legacyId: fromUser.CollectiveId },
          };
          const result = await callCreateOrder({ order: orderData }, fromUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal('This collective cannot receive financial contributions');
        });

        it('tier must exist', async () => {
          const fromUser = await fakeUser();
          const orderData = { ...validOrderParams, tier: { legacyId: 9999999 } };
          const result = await callCreateOrder({ order: orderData }, fromUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal('Tier Not Found');
        });

        it('tier type must be allowed by the fiscal host, unless the collective has its own list', async () => {
          const host = await fakeHost({ settings: { disabledTierTypes: ['PRODUCT'] } });
          const collective = await fakeCollective({ HostCollectiveId: host.id });
          const fromUser = await fakeUser();
          const orderFreeTierOfType = async type => {
            const tier = await fakeTier({ CollectiveId: collective.id, type, amount: 0, amountType: 'FIXED' });
            const order = {
              tier: { legacyId: tier.id },
              toAccount: { legacyId: collective.id },
              amount: { valueInCents: 0 },
              frequency: 'ONETIME',
            };
            return callCreateOrder({ order }, fromUser);
          };

          const result = await orderFreeTierOfType('PRODUCT');
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal(
            'This tier type is not allowed by the fiscal host of this account',
          );
          expect(await models.Order.count({ where: { CollectiveId: collective.id } })).to.eq(0);

          const otherTypeResult = await orderFreeTierOfType('SERVICE');
          otherTypeResult.errors && console.error(otherTypeResult.errors);
          expect(otherTypeResult.errors).to.not.exist;

          await collective.update({ data: { ...collective.data, allowedTierTypes: ['PRODUCT'] } });
          const allowedResult = await orderFreeTierOfType('PRODUCT');
          allowedResult.errors && console.error(allowedResult.errors);
          expect(allowedResult.errors).to.not.exist;
        });

        it('enforces payment method when there is an amount', async () => {
          const fromUser = await fakeUser();
          const orderData = { ...validOrderParams, paymentMethod: null };
          const result = await callCreateOrder({ order: orderData }, fromUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal('This order requires a payment method');
        });

        it('requires contributions to be enabled', async () => {
          const fromUser = await fakeUser();
          const collective = await fakeCollective({
            admin: fromUser,
            settings: { disableCustomContributions: true },
            HostCollectiveId: host.id,
            approvedAt: new Date(),
            isActive: true,
          });
          const orderData = {
            ...validOrderParams,
            toAccount: { legacyId: collective.id },
            fromAccount: { legacyId: fromUser.CollectiveId },
          };
          const result = await callCreateOrder({ order: orderData }, fromUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal('This collective cannot receive financial contributions');
        });

        it('requires contributions to be enabled, except for balance transfer', async () => {
          const fromUser = await fakeUser();
          const collective = await fakeCollective({
            admin: fromUser,
            settings: { disableCustomContributions: true },
            HostCollectiveId: host.id,
            approvedAt: new Date(),
            isActive: true,
          });
          const project = await fakeProject({ ParentCollectiveId: collective.id, HostCollectiveId: host.id });
          await fakeTransaction({ CollectiveId: project.id, HostCollectiveId: host.id, amount: 5000 });
          const orderData = {
            toAccount: { legacyId: collective.id },
            fromAccount: { legacyId: project.id },
            amount: { valueInCents: 5000 },
            frequency: 'ONETIME',
            isBalanceTransfer: true,
          };
          const result = await callCreateOrder({ order: orderData }, fromUser);
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.createOrder.order.status).to.equal(OrderStatuses.PAID);
        });

        it('requires contributions to be enabled when a balance transfer is paid with a card', async () => {
          const collective = await fakeCollective({ HostCollectiveId: host.id, data: { features: { ALL: false } } });
          const orderData = { ...validOrderParams, toAccount: { legacyId: collective.id }, isBalanceTransfer: true };
          const result = await callCreateOrder({ order: orderData }, fromUser);
          expect(result.errors?.[0].message).to.equal('This collective cannot receive financial contributions');
        });

        it('requires contributions to be enabled when a balance transfer comes with a payment intent', async () => {
          const collective = await fakeCollective({ HostCollectiveId: host.id, data: { features: { ALL: false } } });
          const paymentMethod = { service: 'STRIPE', type: 'COLLECTIVE', stripePaymentIntentId: randStr('pi_') };
          const orderData = { ...validOrderParams, toAccount: { legacyId: collective.id }, isBalanceTransfer: true };
          const result = await callCreateOrder({ order: { ...orderData, paymentMethod } }, fromUser);
          expect(result.errors?.[0].message).to.equal('This collective cannot receive financial contributions');
        });

        it('requires contributions to be enabled when a balance transfer is for a free ticket', async () => {
          const event = await fakeEvent({ HostCollectiveId: host.id, endsAt: moment().subtract(3, 'days').toDate() });
          const tier = await fakeTier({ CollectiveId: event.id, type: 'TICKET', amountType: 'FIXED', amount: 0 });
          const orderData = {
            toAccount: { legacyId: event.id },
            fromAccount: { legacyId: fromUser.CollectiveId },
            tier: { legacyId: tier.id },
            amount: { valueInCents: 0 },
            frequency: 'ONETIME',
            isBalanceTransfer: true,
          };
          const result = await callCreateOrder({ order: orderData }, fromUser);
          expect(result.errors?.[0].message).to.equal('This collective cannot receive financial contributions');
          expect(await models.Member.count({ where: { CollectiveId: event.id, role: MemberRoles.ATTENDEE } })).to.equal(
            0,
          );
        });

        it('only the admins of an account can transfer its balance', async () => {
          const organizationAdmin = await fakeUser();
          const organization = await fakeOrganization({ admin: organizationAdmin });
          const balanceTransfer = {
            fromAccount: { legacyId: organization.id },
            toAccount: { legacyId: toCollective.id },
            amount: { valueInCents: 1000 },
            frequency: 'ONETIME',
            isBalanceTransfer: true,
          };
          const countPaymentMethods = () => models.PaymentMethod.count({ where: { CollectiveId: organization.id } });

          for (const remoteUser of [null, await fakeUser()]) {
            const result = await callCreateOrder({ order: balanceTransfer }, remoteUser);
            expect(await countPaymentMethods()).to.eq(0);
            expect(result.errors).to.exist;
            expect(result.errors![0].message).to.equal(
              "You don't have permission to transfer the balance of this account",
            );
          }

          // The organization has no balance to transfer yet
          const result = await callCreateOrder({ order: balanceTransfer }, organizationAdmin);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.match(/don't have enough funds available/);
          expect(await countPaymentMethods()).to.eq(1);
        });

        it('only counts the orders that the user can make in the limits', async () => {
          const checkOrdersLimit = sandbox.stub(OrdersLimitLib, 'checkOrdersLimit').resolves();
          try {
            const fromUser = await fakeUser(undefined, { legalName: 'Contributor Legal Name' });
            const fromAccount = { legacyId: fromUser.CollectiveId };
            const otherAccount = { legacyId: (await fakeOrganization()).id };
            const otherTier = await fakeTier({ interval: null });

            for (const params of [{ fromAccount: otherAccount }, { fromAccount, tier: { legacyId: otherTier.id } }]) {
              const result = await callCreateOrder({ order: { ...validOrderParams, ...params } }, fromUser);
              expect(result.errors).to.exist;
            }
            expect(checkOrdersLimit.callCount).to.eq(0);

            const result = await callCreateOrder({ order: { ...validOrderParams, fromAccount } }, fromUser);
            result.errors && console.error(result.errors);
            expect(result.errors).to.not.exist;
            expect(checkOrdersLimit.callCount).to.eq(1);
            expect(checkOrdersLimit.firstCall.args[0].fromCollective!.id).to.eq(fromUser.CollectiveId);
          } finally {
            checkOrdersLimit.restore();
          }
        });
      });

      describe('Quantity', () => {
        it('fails if not enough available', async () => {
          const tier = await fakeTier({
            maxQuantity: 10,
            CollectiveId: toCollective.id,
            name: 'My Tier',
            interval: null as unknown as undefined,
          });
          const orderData = { ...validOrderParams, tier: { legacyId: tier.id }, quantity: 11 };
          const result = await callCreateOrder({ order: orderData }, fromUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal('No more tickets left for My Tier');
        });

        it('is limited to one ticket per account when the tier says so, with or without a contributing account', async () => {
          const tier = await fakeTier({
            CollectiveId: toCollective.id,
            type: 'TICKET',
            amount: 0,
            amountType: 'FIXED',
            data: { singleTicket: true },
          });
          const user = await fakeUser();
          const orderTicket = (params: Record<string, unknown>) =>
            callCreateOrder(
              {
                order: {
                  tier: { legacyId: tier.id },
                  toAccount: { legacyId: toCollective.id },
                  amount: { valueInCents: 0 },
                  frequency: 'ONETIME',
                  ...params,
                },
              },
              user,
            );

          const firstResult = await orderTicket({});
          firstResult.errors && console.error(firstResult.errors);
          expect(firstResult.errors).to.not.exist;
          for (const params of [{}, { fromAccount: { legacyId: user.CollectiveId } }]) {
            const result = await orderTicket(params);
            expect(result.errors).to.exist;
            expect(result.errors![0].message).to.equal('Cannot order more than 1 ticket per account');
          }
          expect(await models.Order.count({ where: { TierId: tier.id } })).to.eq(1);

          // Another account can still get its own ticket
          const organization = await fakeOrganization({ admin: user });
          const organizationResult = await orderTicket({ fromAccount: { legacyId: organization.id } });
          organizationResult.errors && console.error(organizationResult.errors);
          expect(organizationResult.errors).to.not.exist;
        });
      });

      describe('Contributor info requirements (CONTRIBUTOR_INFO_THRESHOLDS)', () => {
        let policyHost: Collective, policyCollective: Collective;

        const orderTo = (collective: Collective, amount: number, extra: Record<string, unknown> = {}) => ({
          ...validOrderParams,
          toAccount: { legacyId: collective.id },
          amount: { valueInCents: amount },
          ...extra,
        });

        const expectRejected = (result: Awaited<ReturnType<typeof callCreateOrder>>, fields: RegExp) => {
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.match(fields);
        };

        before(async () => {
          policyHost = await fakeHost({
            plan: 'start-plan-2021',
            data: { policies: { CONTRIBUTOR_INFO_THRESHOLDS: { legalName: 100e2, address: 500e2 } } },
          });
          policyCollective = await fakeCollective({ HostCollectiveId: policyHost.id });
          await models.ConnectedAccount.create({
            service: PAYMENT_METHOD_SERVICE.STRIPE,
            token: 'abc',
            CollectiveId: policyHost.id,
            username: 'stripeAccount',
          } as InferCreationAttributes<ConnectedAccount>);
        });

        it('passes below the thresholds', async () => {
          const user = await fakeUser();
          const result = await callCreateOrder(
            { order: orderTo(policyCollective, 99e2, { fromAccount: { legacyId: user.CollectiveId } }) },
            user,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
        });

        it('requires a legal name of at least 5 characters over the legal name threshold', async () => {
          const user = await fakeUser();
          const fromAccount = { legacyId: user.CollectiveId };
          const ordersBefore = await models.Order.count({ where: { FromCollectiveId: user.CollectiveId } });

          expectRejected(
            await callCreateOrder({ order: orderTo(policyCollective, 100e2, { fromAccount }) }, user),
            /requires your legal name \(at least 5 characters\) for contributions/,
          );
          expectRejected(
            await callCreateOrder(
              { order: orderTo(policyCollective, 100e2, { fromAccount, fromAccountInfo: { legalName: ' Bob ' } }) },
              user,
            ),
            /legal name/,
          );
          expect(await models.Order.count({ where: { FromCollectiveId: user.CollectiveId } })).to.eq(ordersBefore);
          await user.collective!.reload();
          expect(user.collective!.legalName).to.be.null; // A rejected order does not save the invalid legal name

          const result = await callCreateOrder(
            {
              order: orderTo(policyCollective, 100e2, { fromAccount, fromAccountInfo: { legalName: 'Robert Smith' } }),
            },
            user,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          await user.collective!.reload();
          expect(user.collective!.legalName).to.eq('Robert Smith');
        });

        it('counts monthly contributions x12 and adds the realized yearly total', async () => {
          const monthlyUser = await fakeUser();
          expectRejected(
            await callCreateOrder(
              {
                order: orderTo(policyCollective, 10e2, {
                  fromAccount: { legacyId: monthlyUser.CollectiveId },
                  frequency: 'MONTHLY',
                }),
              },
              monthlyUser,
            ),
            /legal name/,
          );

          const repeatUser = await fakeUser();
          const firstOrder = orderTo(policyCollective, 60e2, { fromAccount: { legacyId: repeatUser.CollectiveId } });
          expect((await callCreateOrder({ order: firstOrder }, repeatUser)).errors).to.not.exist;
          expectRejected(await callCreateOrder({ order: firstOrder }, repeatUser), /legal name/); // 60 + 60 >= 100
        });

        it('requires an address over the address threshold, the country alone is not enough', async () => {
          const user = await fakeUser(undefined, { legalName: 'Valid Legal Name' });
          const fromAccount = { legacyId: user.CollectiveId };
          expectRejected(
            await callCreateOrder(
              {
                order: orderTo(policyCollective, 500e2, {
                  fromAccount,
                  fromAccountInfo: { location: { country: 'FR' } },
                }),
              },
              user,
            ),
            /requires your address for contributions/,
          );

          const location = { country: 'FR', address: '1 rue de la Paix, 75002 Paris' };
          const result = await callCreateOrder(
            { order: orderTo(policyCollective, 500e2, { fromAccount, fromAccountInfo: { location } }) },
            user,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
        });

        it('applies to guests, with the info sent in guestInfo', async () => {
          const captcha = { token: '10000000-aaaa-bbbb-cccc-000000000001', provider: 'HCAPTCHA' };
          const guestOrder = (guestInfo: Record<string, unknown>) =>
            orderTo(policyCollective, 100e2, {
              fromAccount: null,
              guestInfo: { email: randEmail(), captcha, ...guestInfo },
            });

          expectRejected(await callCreateOrder({ order: guestOrder({ name: 'Display Name' }) }), /legal name/);
          const location = { country: 'FR', address: '1 rue de la Paix, 75002 Paris' };
          const result = await callCreateOrder({ order: guestOrder({ legalName: 'Guest Legal Name', location }) });
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          // Saved after the check passed
          const guestProfile = (await models.Collective.findByPk(result.data.createOrder.order.fromAccount.legacyId))!;
          expect(guestProfile.legalName).to.eq('Guest Legal Name');
          expect((await guestProfile.getLocation()).address).to.eq(location.address);
        });

        it('does not save the info of a new guest whose order is rejected', async () => {
          const captcha = { token: '10000000-aaaa-bbbb-cccc-000000000001', provider: 'HCAPTCHA' };
          const email = randEmail();
          const order = orderTo(policyCollective, 100e2, {
            fromAccount: null,
            guestInfo: { email, captcha, legalName: 'Bob', location: { country: 'FR', address: '1 rue de Paris' } },
          });
          expectRejected(await callCreateOrder({ order }), /legal name/);
          const guestUser = (await models.User.findOne({
            where: { email },
            include: [{ association: 'collective' }],
          }))!;
          expect(guestUser.collective!.legalName).to.be.null;
          const location = await guestUser.collective!.getLocation(); // New guest profiles get an empty location
          expect(location?.address ?? null).to.be.null;
          expect(location?.country ?? null).to.be.null;
        });

        it('saves the guest legal name on an existing guest profile', async () => {
          const captcha = { token: '10000000-aaaa-bbbb-cccc-000000000001', provider: 'HCAPTCHA' };
          const email = randEmail();
          const guestOrder = (amount: number, guestInfo: Record<string, unknown> = {}) =>
            orderTo(policyCollective, amount, { fromAccount: null, guestInfo: { email, captcha, ...guestInfo } });

          // First contribution below the thresholds creates the guest profile, without a legal name
          let result = await callCreateOrder({ order: guestOrder(10e2) });
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          const guestUser = (await models.User.findOne({
            where: { email },
            include: [{ association: 'collective' }],
          }))!;
          expect(guestUser.collective!.legalName).to.be.null;

          result = await callCreateOrder({ order: guestOrder(100e2, { legalName: 'Guest Legal Name' }) });
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          await guestUser.collective!.reload();
          expect(guestUser.collective!.legalName).to.eq('Guest Legal Name');
        });

        it('only counts the current order for guests, like the contribution flow', async () => {
          const captcha = { token: '10000000-aaaa-bbbb-cccc-000000000001', provider: 'HCAPTCHA' };
          const email = randEmail();
          const order = orderTo(policyCollective, 60e2, { fromAccount: null, guestInfo: { email, captcha } });

          // 60 + 60 >= 100, but a returning guest is not asked for the information by the flow
          for (let i = 0; i < 2; i++) {
            const result = await callCreateOrder({ order });
            result.errors && console.error(result.errors);
            expect(result.errors).to.not.exist;
          }
        });

        it('does not count the platform tip', async () => {
          const user = await fakeUser();
          const fromAccount = { legacyId: user.CollectiveId };
          const withTip = orderTo(policyCollective, 99e2, { fromAccount, platformTipAmount: { valueInCents: 10e2 } });
          const result = await callCreateOrder({ order: withTip }, user);
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
        });

        it('does not require the info for free orders, even over the thresholds', async () => {
          // Already over the legal name threshold, without a legal name
          const user = await fakeUser();
          const fromAccount = { legacyId: user.CollectiveId };
          await fakeTransaction({
            type: 'CREDIT',
            kind: TransactionKind.CONTRIBUTION,
            CollectiveId: policyCollective.id,
            FromCollectiveId: user.CollectiveId,
            HostCollectiveId: policyHost.id,
            amount: 150e2,
            amountInHostCurrency: 150e2,
            currency: policyHost.currency,
            hostCurrency: policyHost.currency,
          });

          const freeTier = await fakeTier({ CollectiveId: policyCollective.id, amount: 0, amountType: 'FIXED' });
          const freeOrder = orderTo(policyCollective, 0, { fromAccount, tier: { legacyId: freeTier.id } });
          const result = await callCreateOrder({ order: freeOrder }, user);
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expectRejected(
            await callCreateOrder({ order: orderTo(policyCollective, 1e2, { fromAccount }) }, user),
            /legal name/,
          );
        });

        it('does not accept the saved address when the order replaces it with a location without an address', async () => {
          const user = await fakeUser(undefined, { legalName: 'Valid Legal Name' });
          await user.collective!.setLocation({ country: 'FR', address: '1 rue de la Paix, 75002 Paris' });
          const fromAccount = { legacyId: user.CollectiveId };

          expectRejected(
            await callCreateOrder(
              {
                order: orderTo(policyCollective, 500e2, {
                  fromAccount,
                  fromAccountInfo: { location: { country: 'DE' } },
                }),
              },
              user,
            ),
            /requires your address for contributions/,
          );
          expect((await user.collective!.getLocation()).address).to.eq('1 rue de la Paix, 75002 Paris');

          // Without a new location, the saved address counts
          const result = await callCreateOrder({ order: orderTo(policyCollective, 500e2, { fromAccount }) }, user);
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
        });

        it('uses the legal name of the main profile for incognito contributions', async () => {
          const user = await fakeUser(undefined, { legalName: 'Valid Legal Name' });
          const incognito = await fakeIncognitoProfile(user);
          const result = await callCreateOrder(
            { order: orderTo(policyCollective, 100e2, { fromAccount: { legacyId: incognito.id } }) },
            user,
          );
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
        });

        it('does not apply to accounts hosted by the host, nor when the host disabled the thresholds', async () => {
          const admin = await fakeUser();
          const hostedOrganization = await fakeOrganization({ HostCollectiveId: policyHost.id });
          await hostedOrganization.addUserWithRole(admin, roles.ADMIN);
          const fromHosted = orderTo(policyCollective, 600e2, { fromAccount: { legacyId: hostedOrganization.id } });
          let result = await callCreateOrder({ order: fromHosted }, admin);
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;

          await policyHost.update({ data: { policies: { CONTRIBUTOR_INFO_THRESHOLDS: {} } } });
          try {
            const user = await fakeUser();
            result = await callCreateOrder(
              { order: orderTo(policyCollective, 600e2, { fromAccount: { legacyId: user.CollectiveId } }) },
              user,
            );
            result.errors && console.error(result.errors);
            expect(result.errors).to.not.exist;
          } finally {
            await policyHost.update({
              data: { policies: { CONTRIBUTOR_INFO_THRESHOLDS: { legalName: 100e2, address: 500e2 } } },
            });
          }
        });
      });
    });

    describe('Taxes', () => {
      describe('VAT', () => {
        let tierProduct: Tier,
          hostWithVAT: Collective,
          validOrderParams: TestOrderInput,
          fromUser: User,
          sandbox: SinonSandbox;

        before(async () => {
          sandbox = createSandbox();
          stubStripePayments(sandbox);

          fromUser = await fakeUser();
          hostWithVAT = await fakeActiveHost({
            countryISO: 'FR', // France, 20% VAT
            settings: { VAT: { type: 'OWN', number: 'FRXX999999999' } },
            currency: 'EUR',
          });
          await models.ConnectedAccount.create({
            service: PAYMENT_METHOD_SERVICE.STRIPE,
            token: 'abc',
            CollectiveId: hostWithVAT.id,
            username: 'stripeAccount',
          } as InferCreationAttributes<ConnectedAccount>);

          tierProduct = await fakeTier({
            type: 'PRODUCT',
            amount: 5000,
            interval: null as unknown as undefined,
            currency: 'EUR',
            CollectiveId: hostWithVAT.id,
          });

          validOrderParams = {
            fromAccount: { legacyId: fromUser.CollectiveId },
            toAccount: { legacyId: hostWithVAT.id },
            tier: { legacyId: tierProduct.id },
            amount: {
              valueInCents: 5000,
              currency: 'EUR',
            },
            tax: {
              type: 'VAT',
              rate: 20,
              amount: { valueInCents: 1000, currency: 'EUR' },
              country: 'FR',
            },
            frequency: 'ONETIME',
            paymentMethod: {
              service: 'STRIPE',
              type: 'CREDITCARD',
              name: '4242',
              creditCardInfo: {
                token: 'tok_visa',
                brand: 'VISA',
                country: 'US',
                expMonth: 11,
                expYear: 2024,
              },
            },
          };
        });

        after(() => {
          sandbox.restore();
        });

        it('stores tax in order and transaction', async () => {
          const frenchVAT = 20;
          const taxAmount = Math.round(tierProduct.amount * (frenchVAT / 100));
          const res = await callCreateOrder({ order: validOrderParams }, fromUser);

          // There should be no errors
          res.errors && console.error(res.errors);
          expect(res.errors).to.not.exist;

          const createdOrder = res.data.createOrder.order;
          expect(createdOrder.taxAmount).to.exist;
          expect(createdOrder.taxAmount.valueInCents).to.equal(taxAmount);
          expect(createdOrder.tax).to.deep.equal({
            id: 'VAT',
            type: 'VAT',
            idNumber: null,
            percentage: 20,
            rate: 0.2,
          });

          const orderFromDB = (await models.Order.findByPk(createdOrder.legacyId))!;
          expect(orderFromDB.data.tax).to.deep.equal({
            id: 'VAT',
            taxerCountry: 'FR',
            taxedCountry: 'FR',
            idNumberFrom: 'FRXX999999999',
            percentage: 20,
          });

          expect(createdOrder.transactions).to.have.length(2);
          createdOrder.transactions
            .filter((t: { kind: string }) => t.kind === 'CONTRIBUTION')
            .map((transaction: { taxAmount: { valueInCents: number } }) => {
              expect(transaction.taxAmount.valueInCents).to.equal(-taxAmount);
            });
        });

        it("doesn't have tax when tax id number is set for other EU countries", async () => {
          const order = cloneDeep(validOrderParams);
          set(order, 'tax.country', 'DE');
          set(order, 'tax.idNumber', 'DE256625648');
          set(order, 'tax.amount.valueInCents', 0);
          const res = await callCreateOrder({ order }, fromUser);

          // There should be no errors
          res.errors && console.error(res.errors);
          expect(res.errors).to.not.exist;

          const createdOrder = res.data.createOrder.order;
          expect(createdOrder.taxAmount).to.be.null;
          expect(createdOrder.transactions).to.have.length(2);
          createdOrder.transactions
            .filter((t: { kind: string }) => t.kind === 'CONTRIBUTION')
            .map((transaction: { taxAmount: { valueInCents: number } }) => {
              expect(transaction.taxAmount.valueInCents).to.equal(0);
            });
        });

        it('have tax when tax id number is set with same EU country', async () => {
          const frenchVAT = 20;
          const taxAmount = Math.round(tierProduct.amount * (frenchVAT / 100));
          const order = cloneDeep(validOrderParams);
          set(order, 'tax.country', 'FR');
          set(order, 'tax.idNumber', 'FRXX999999997');
          const res = await callCreateOrder({ order }, fromUser);

          // There should be no errors
          res.errors && console.error(res.errors);
          expect(res.errors).to.not.exist;

          const createdOrder = res.data.createOrder.order;
          expect(createdOrder.taxAmount.valueInCents).to.equal(taxAmount);
          expect(createdOrder.transactions).to.have.length(2);
          createdOrder.transactions
            .filter((t: { kind: string }) => t.kind === 'CONTRIBUTION')
            .map((transaction: { taxAmount: { valueInCents: number } }) => {
              expect(transaction.taxAmount.valueInCents).to.equal(-taxAmount);
            });
        });

        it('reject orders without country when subject to VAT', async () => {
          const order = cloneDeep(validOrderParams);
          set(order, 'tax.country', null);
          const queryResult = await callCreateOrder({ order }, fromUser);
          expect(queryResult.errors![0].message).to.equal('This order has a tax attached, you must set a country');
        });

        it('rejects invalid VAT ID numbers', async () => {
          const order = cloneDeep(validOrderParams);
          set(order, 'tax.idNumber', 'XXXXXXXXXXXXXXXXXXXXXXXXXXX');
          const res = await callCreateOrder({ order }, fromUser);
          expect(res.errors![0].message).to.equal('Invalid VAT number');
        });

        it('rejects 0 tax amount', async () => {
          const order = cloneDeep(validOrderParams);
          set(order, 'tax', null);
          const res = await callCreateOrder({ order }, fromUser);
          expect(res.errors![0].message).to.equal('This contribution should have a tax attached');
        });

        it('rejects invalid tax amount', async () => {
          const order = cloneDeep(validOrderParams);
          set(order, 'tax.amount.valueInCents', 999);
          const res = await callCreateOrder({ order }, fromUser);
          expect(res.errors![0].message).to.equal(
            'This tier uses a fixed amount. Order total must be €50.00 + €10.00 tax. You set: €59.99',
          );
        });

        it('defaults to VAT enabled if configured on the host', async () => {
          const collective = await fakeCollective({ HostCollectiveId: hostWithVAT.id, currency: 'EUR' });
          const tier = await fakeTier({
            type: 'PRODUCT',
            amount: 5000,
            interval: null as unknown as undefined,
            currency: 'EUR',
            CollectiveId: collective.id,
          });
          const frenchVAT = 20;
          const taxAmount = Math.round(tier.amount * (frenchVAT / 100));
          const order = cloneDeep(validOrderParams);
          set(order, 'toAccount.legacyId', collective.id);
          set(order, 'tier.legacyId', tier.id);
          const res = await callCreateOrder({ order }, fromUser);

          // There should be no errors
          res.errors && console.error(res.errors);
          expect(res.errors).to.not.exist;

          const createdOrder = res.data.createOrder.order;
          expect(createdOrder.taxAmount.valueInCents).to.equal(taxAmount);

          expect(createdOrder.tax).to.deep.equal({
            id: 'VAT',
            type: 'VAT',
            idNumber: null,
            percentage: 20,
            rate: 0.2,
          });

          const orderFromDB = (await models.Order.findByPk(createdOrder.legacyId))!;
          expect(orderFromDB.data.tax).to.deep.equal({
            id: 'VAT',
            taxerCountry: 'FR',
            taxedCountry: 'FR',
            idNumberFrom: 'FRXX999999999',
            percentage: 20,
          });
        });
      });

      describe('zero-decimal currencies', () => {
        let hostWithGST: Collective, jpyCollective: Collective, jpyTier: Tier, fromUser: User, sandbox: SinonSandbox;

        before(async () => {
          sandbox = createSandbox();
          sandbox.stub(OrderSecurityLib, 'orderFraudProtection').callsFake(() => Promise.resolve());
          sandbox.stub(stripe.tokens, 'retrieve').resolves({
            card: {
              token: 'tok_testtoken123456789012345',
              brand: 'VISA',
              country: 'NZ',
              expMonth: 11,
              expYear: 2024,
              last4: '4242',
              name: 'Test User',
            },
          } as unknown as Stripe.Response<Stripe.Token>);

          const stripePaymentMethodId = randStr('pm_');
          sandbox.stub(StripeCommon, 'resolvePaymentMethodForOrder').resolves({
            id: stripePaymentMethodId,
            customer: 'cus_test',
          });
          sandbox.stub(stripe.paymentIntents, 'create').resolves({
            id: 'pi_test',
            status: 'requires_confirmation',
          } as unknown as Stripe.Response<Stripe.PaymentIntent>);
          sandbox.stub(stripe.paymentIntents, 'confirm').resolves({
            id: stripePaymentMethodId,
            status: 'succeeded',
            // eslint-disable-next-line camelcase
            charges: { data: [{ id: 'ch_id', balance_transaction: 'txn_id' }] },
          } as unknown as Stripe.Response<Stripe.PaymentIntent>);
          // ¥127 in Stripe's zero-decimal representation (= 12700 in internal cents-everywhere convention)
          sandbox.stub(stripe.balanceTransactions, 'retrieve').resolves({
            amount: 127,
            currency: 'jpy',
            fee: 0,
            // eslint-disable-next-line camelcase
            fee_details: [],
          } as unknown as Stripe.Response<Stripe.BalanceTransaction>);

          fromUser = await fakeUser({ countryISO: 'NZ' });
          // A NZ host using JPY as its currency, with GST enabled
          hostWithGST = await fakeActiveHost({
            countryISO: 'NZ',
            currency: 'JPY',
            settings: { GST: { number: 'NZ123456789' } },
          });
          await models.ConnectedAccount.create({
            service: PAYMENT_METHOD_SERVICE.STRIPE,
            token: 'abc',
            CollectiveId: hostWithGST.id,
            username: 'stripeAccount',
          } as InferCreationAttributes<ConnectedAccount>);
          jpyCollective = await fakeCollective({ HostCollectiveId: hostWithGST.id, currency: 'JPY', countryISO: 'NZ' });
          // Tier is required so getApplicableTaxes returns GST (empty tier type yields no applicable taxes).
          jpyTier = await fakeTier({
            type: 'PRODUCT',
            amount: 11000,
            interval: null as unknown as undefined,
            currency: 'JPY',
            CollectiveId: jpyCollective.id,
          });
        });

        after(() => sandbox.restore());

        it('tax computed from rate is rounded to a whole yen for JPY orders', async () => {
          // ¥110 base (stored as 11000 internally). 15% NZ GST on ¥110 = ¥16.5, which must round to ¥17 (1700 internally).
          const baseAmountInCents = 11000;
          const res = await callCreateOrder(
            {
              order: {
                fromAccount: { legacyId: fromUser.CollectiveId },
                toAccount: { legacyId: jpyCollective.id },
                tier: { legacyId: jpyTier.id },
                frequency: 'ONETIME',
                amount: { valueInCents: baseAmountInCents, currency: 'JPY' },
                tax: { type: 'GST', rate: 0.15, country: 'NZ' },
                paymentMethod: {
                  service: 'STRIPE',
                  type: 'CREDITCARD',
                  name: '4242',
                  creditCardInfo: {
                    token: 'tok_testtoken123456789012345',
                    brand: 'VISA',
                    country: 'NZ',
                    expMonth: 11,
                    expYear: 2024,
                  },
                },
              },
            },
            fromUser,
          );

          res.errors && console.error(res.errors);
          expect(res.errors).to.not.exist;

          const createdOrder = res.data.createOrder.order;
          // Tax must be a whole yen (multiple of 100 in internal representation)
          expect(createdOrder.taxAmount.valueInCents).to.equal(1700); // ¥17, rounded up from raw ¥16.5
          expect(createdOrder.taxAmount.valueInCents % 100).to.equal(0);

          // Total must also be a whole yen
          const orderFromDB = (await models.Order.findByPk(createdOrder.legacyId))!;
          expect(orderFromDB.totalAmount).to.equal(baseAmountInCents + 1700); // ¥110 + ¥17 = ¥127
          expect(orderFromDB.totalAmount % 100).to.equal(0);
        });
      });
    });

    describe('payment methods', () => {
      let host: Collective, validOrderParams: TestOrderInput, fromUser: User, sandbox: SinonSandbox;

      before(async () => {
        sandbox = createSandbox();

        fromUser = await fakeUser();
        host = await fakeActiveHost({
          countryISO: 'FR', // France, 20% VAT
          settings: { VAT: { type: 'OWN', number: 'FRXX999999999' } },
          currency: 'EUR',
        });
        await fakeConnectedAccount({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          CollectiveId: host.id,
          token: 'sk_test_123',
        });

        validOrderParams = {
          fromAccount: { legacyId: fromUser.CollectiveId },
          toAccount: { legacyId: host.id },
          amount: {
            valueInCents: 5000,
            currency: 'EUR',
          },
          frequency: 'ONETIME',
          paymentMethod: {
            service: 'STRIPE',
            type: 'CREDITCARD',
            name: '4242',
            creditCardInfo: {
              token: 'tok_visa',
              brand: 'VISA',
              country: 'US',
              expMonth: 11,
              expYear: 2024,
            },
          },
        };
      });

      beforeEach(() => {
        sandbox.stub(OrderSecurityLib, 'orderFraudProtection').callsFake(() => Promise.resolve());
        stubStripePayments(sandbox);
      });

      afterEach(() => {
        sandbox.restore();
      });

      it('fails to use a payment method on file if not logged in', async () => {
        const order = cloneDeep(validOrderParams);
        const paymentMethod = await fakePaymentMethod();
        order.paymentMethod = { id: idEncode(paymentMethod.id, IDENTIFIER_TYPES.PAYMENT_METHOD) };
        order.fromAccount = null as unknown as { legacyId: number };

        const result = await callCreateOrder({ order: { ...order, guestInfo: { email: randEmail() } } });
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal(
          'You need to be logged in to be able to use an existing payment method',
        );
      });

      it('fails to use a payment method on file if not logged in as the owner', async () => {
        const order = cloneDeep(validOrderParams);
        const paymentMethod = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
        });
        order.paymentMethod = { id: idEncode(paymentMethod.id, IDENTIFIER_TYPES.PAYMENT_METHOD) };
        order.fromAccount = null as unknown as { legacyId: number };

        const result = await callCreateOrder({ order }, fromUser);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal(
          "You don't have enough permissions to use this payment method (you need to be an admin of the collective that owns this payment method)",
        );
      });

      it("doesn't store the payment method for user if order fail", async () => {
        const newUser = await fakeUser();
        const order = cloneDeep({ ...validOrderParams, fromAccount: { legacyId: newUser.CollectiveId } });
        order.paymentMethod!.isSavedForLater = false;
        stripe.paymentIntents.create = sandbox.stub().rejects(new Error('NOT TODAY!'));
        const result = await callCreateOrder({ order }, fromUser);
        expect(result.errors).to.exist;
        const paymentMethods = await models.PaymentMethod.findAll({ where: { CollectiveId: newUser.CollectiveId } });
        expect(paymentMethods).to.have.length(0);
      });

      it('user becomes a financial contributor of collective using a payment method on file', async () => {
        const collective = await fakeCollective({ HostCollectiveId: host.id, currency: host.currency });
        const paymentMethod = await fakePaymentMethod({
          CollectiveId: fromUser.CollectiveId,
          CreatedByUserId: fromUser.id,
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          name: 'xxxx',
          archivedAt: null as unknown as Date,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
          saved: true,
          expiryDate: moment().add(1, 'year') as unknown as Date,
        });

        const order = cloneDeep(validOrderParams);
        order.paymentMethod = { id: idEncode(paymentMethod.id, IDENTIFIER_TYPES.PAYMENT_METHOD) };
        order.toAccount = { legacyId: collective.id };

        const result = await callCreateOrder({ order }, fromUser);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        const members = await models.Member.findAll({
          where: { CollectiveId: collective.id, role: 'BACKER' },
        });
        const orders = await models.Order.findAll({
          where: { FromCollectiveId: fromUser.CollectiveId, CollectiveId: collective.id },
        });
        const transactions = await models.Transaction.findAll({
          where: { FromCollectiveId: fromUser.CollectiveId, CollectiveId: collective.id },
        });
        expect(members).to.have.length(1);
        expect(orders).to.have.length(1);
        expect(transactions).to.have.length(1);
        expect(transactions[0].amount).to.equal(order.amount!.valueInCents);
      });

      it('user becomes a backer of collective using a new payment method', async () => {
        const result = await callCreateOrder({ order: validOrderParams }, fromUser);
        result.errors && console.error(result.errors[0]);
        expect(result.errors).to.not.exist;
        const members = await models.Member.findAll({
          where: { MemberCollectiveId: fromUser.CollectiveId, CollectiveId: host.id, role: 'BACKER' },
        });
        expect(members).to.have.length(1);
        const paymentMethods = await models.PaymentMethod.findAll({
          where: { CreatedByUserId: fromUser.id },
        });
        expect(paymentMethods).to.have.length(2);
      });
    });

    // Moved/adapted from `test/server/paymentProviders/opencollective/collective.test.ts` + `test/server/graphql/v1/createOrder.test.js`
    describe('Host payment method (Added Funds)', () => {
      let hostAdmin: User,
        host: Collective,
        hostedCollective: Collective,
        otherHost: Collective,
        foreignCollective: Collective,
        hostPaymentMethod: PaymentMethod;

      before(async () => {
        hostAdmin = await fakeUser();
        host = await fakeActiveHost({ admin: hostAdmin, currency: 'USD' });
        hostedCollective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
        otherHost = await fakeActiveHost({ currency: 'USD' });
        foreignCollective = await fakeCollective({ HostCollectiveId: otherHost.id, currency: 'USD' });
        hostPaymentMethod = await host.getOrCreateHostPaymentMethod();
      });

      const getOrderInput = (fromAccount: Collective | undefined) => ({
        quantity: 1,
        amount: { valueInCents: 1000, currency: 'USD' },
        frequency: 'ONETIME',
        fromAccount: { legacyId: fromAccount!.id },
        toAccount: { legacyId: hostedCollective.id },
        paymentMethod: { id: idEncode(hostPaymentMethod.id, IDENTIFIER_TYPES.PAYMENT_METHOD) },
      });

      it('cannot be used to debit an account the host admin does not own or host', async () => {
        const result = await callCreateOrder({ order: getOrderInput(foreignCollective) }, hostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include("You don't have sufficient permissions to create an order");
        const ordersCount = await models.Order.count({ where: { FromCollectiveId: foreignCollective.id } });
        expect(ordersCount).to.eq(0);
      });

      it('cannot be used to debit an individual unrelated to the host', async () => {
        const randomUser = await fakeUser();
        const result = await callCreateOrder({ order: getOrderInput(randomUser.collective) }, hostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include("You don't have sufficient permissions to create an order");
      });

      it('cannot be used by the admin of the source account if they are not a host admin', async () => {
        const otherCollectiveAdmin = await fakeUser();
        const otherCollective = await fakeCollective({ admin: otherCollectiveAdmin, HostCollectiveId: otherHost.id });
        const result = await callCreateOrder({ order: getOrderInput(otherCollective) }, otherCollectiveAdmin);
        expect(result.errors).to.exist;
      });

      it('can still be used from an account hosted by the same host', async () => {
        const sameHostCollective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
        const result = await callCreateOrder({ order: getOrderInput(sameHostCollective) }, hostAdmin);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createOrder.order.status).to.eq('PAID');
      });
    });

    describe('Contributions from an account the caller does not administer', () => {
      type HostSetup = { admin: User; host: Collective; collective: Collective; providerId: string };
      let mainHost: HostSetup, trustedHost: HostSetup, otherHost: Collective;

      const setupHostWithManualPayments = async (hostData = {}): Promise<HostSetup> => {
        const admin = await fakeUser();
        const host = await fakeActiveHost({ admin, currency: 'USD', ...hostData });
        const collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
        const provider = await fakeManualPaymentProvider({ CollectiveId: host.id });
        const providerId = idEncode(provider.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER);
        return { admin, host, collective, providerId };
      };

      const manualOrderInput = (to: HostSetup, fromAccount: { id: number }, extra: Record<string, unknown> = {}) => ({
        amount: { valueInCents: 1000, currency: 'USD' },
        frequency: 'ONETIME',
        fromAccount: { legacyId: fromAccount.id },
        toAccount: { legacyId: to.collective.id },
        paymentMethod: { service: 'OPENCOLLECTIVE', type: 'MANUAL', manualPaymentProvider: { id: to.providerId } },
        ...extra,
      });

      const expectRefused = async (result: Awaited<ReturnType<typeof callCreateOrder>>, fromAccount: Collective) => {
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include("You don't have sufficient permissions to create an order");
        expect(await models.Order.count({ where: { FromCollectiveId: fromAccount.id } })).to.eq(0);
      };

      before(async () => {
        mainHost = await setupHostWithManualPayments();
        trustedHost = await setupHostWithManualPayments({ data: { isTrustedHost: true } });
        otherHost = await fakeActiveHost({ currency: 'USD' });
      });

      it('refuses a source account hosted by another host', async () => {
        const fund = await fakeCollective({ type: CollectiveType.FUND, HostCollectiveId: otherHost.id });
        await expectRefused(await callCreateOrder({ order: manualOrderInput(mainHost, fund) }, mainHost.admin), fund);
      });

      it('refuses a source account that is its own host', async () => {
        const selfHostedOrg = await fakeActiveHost({ currency: 'USD' });
        const result = await callCreateOrder({ order: manualOrderInput(mainHost, selfHostedOrg) }, mainHost.admin);
        await expectRefused(result, selfHostedOrg);
      });

      it('refuses a free contribution from an unrelated user', async () => {
        const user = await fakeUser();
        const freeTier = await fakeTier({ CollectiveId: mainHost.collective.id, amount: 0, amountType: 'FIXED' });
        const order = {
          ...manualOrderInput(mainHost, user.collective!),
          amount: { valueInCents: 0 },
          tier: { legacyId: freeTier.id },
        };
        delete order.paymentMethod;
        await expectRefused(await callCreateOrder({ order }, mainHost.admin), user.collective!);
      });

      it('accepts a source account hosted by the same host', async () => {
        const fund = await fakeCollective({ type: CollectiveType.FUND, HostCollectiveId: mainHost.host.id });
        const result = await callCreateOrder({ order: manualOrderInput(mainHost, fund) }, mainHost.admin);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createOrder.order.status).to.eq('PENDING');
      });

      it('accepts a vendor of the host', async () => {
        const vendor = await fakeVendor({ ParentCollectiveId: mainHost.host.id, currency: 'USD' });
        const result = await callCreateOrder({ order: manualOrderInput(mainHost, vendor) }, mainHost.admin);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createOrder.order.status).to.eq('PENDING');
      });

      it('accepts any source account for a trusted host, without updating its profile', async () => {
        const user = await fakeUser();
        const fromAccountInfo = { legalName: 'Another Legal Name', location: { country: 'FR', address: '1 rue X' } };
        const order = manualOrderInput(trustedHost, user.collective!, { fromAccountInfo });
        const result = await callCreateOrder({ order }, trustedHost.admin);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createOrder.order.status).to.eq('PENDING');

        await user.collective!.reload();
        expect(user.collective!.legalName).to.be.null;
        expect((await user.collective!.getLocation())?.address).to.not.eq('1 rue X');

        const fund = await fakeCollective({ type: CollectiveType.FUND, HostCollectiveId: otherHost.id });
        const fundResult = await callCreateOrder({ order: manualOrderInput(trustedHost, fund) }, trustedHost.admin);
        fundResult.errors && console.error(fundResult.errors);
        expect(fundResult.errors).to.not.exist;
      });

      it('saves the profile info of the contributor when they contribute from their own profile', async () => {
        const user = await fakeUser();
        const fromAccountInfo = { legalName: 'Own Legal Name', location: { country: 'FR', address: '1 rue X' } };
        const order = manualOrderInput(mainHost, user.collective!, { fromAccountInfo });
        const result = await callCreateOrder({ order }, user);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        await user.collective!.reload();
        expect(user.collective!.legalName).to.eq('Own Legal Name');
        expect((await user.collective!.getLocation())?.address).to.eq('1 rue X');
      });

      it('lets the host mark as paid a contribution created by an admin of an organization hosted elsewhere', async () => {
        const orgAdmin = await fakeUser();
        const org = await fakeOrganization({ admin: orgAdmin, HostCollectiveId: otherHost.id, approvedAt: new Date() });
        const result = await callCreateOrder({ order: manualOrderInput(mainHost, org) }, orgAdmin);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createOrder.order.status).to.eq('PENDING');

        const paid = await graphqlQueryV2(
          processPendingOrderMutation,
          { order: { id: result.data.createOrder.order.id }, action: 'MARK_AS_PAID' },
          mainHost.admin,
        );
        paid.errors && console.error(paid.errors);
        expect(paid.errors).to.not.exist;
        expect(paid.data.processPendingOrder.status).to.eq('PAID');
      });
    });

    describe('Collective to Collective Transactions', () => {
      const STRIPE_FEE_STUBBED_VALUE = 300;
      let sandbox: SinonSandbox,
        user1: User,
        user2: User,
        transactions: { amount: number; netAmountInCollectiveCurrency: number; amountInHostCurrency: number }[],
        collective1: Collective,
        collective2: Collective,
        collective3: Collective,
        collective5: Collective,
        host1: Collective,
        host2,
        host3,
        organization: Collective,
        stripePaymentMethod: PaymentMethod;

      before(async () => {
        user1 = await fakeUser({ name: 'User 1' });
        user2 = await fakeUser({ name: 'User 2' });
        host1 = await fakeActiveHost({ name: 'Host 1', currency: 'USD' });
        host2 = await fakeActiveHost({ name: 'Host 2', currency: 'USD' });
        host3 = await fakeActiveHost({ name: 'Host 3', currency: 'EUR' });
        collective1 = await fakeCollective({ name: 'collective1', HostCollectiveId: host1.id, currency: 'USD' });
        collective2 = await fakeCollective({ name: 'collective2', HostCollectiveId: host1.id, currency: 'USD' });
        collective3 = await fakeCollective({ name: 'collective3', HostCollectiveId: host2.id, currency: 'USD' });
        collective5 = await fakeCollective({ name: 'collective5', HostCollectiveId: host3.id, currency: 'USD' });
        organization = await fakeOrganization({ name: 'pubnub', currency: 'USD' });
        stripePaymentMethod = await fakePaymentMethod({
          name: '4242',
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
          token: 'tok_testtoken123456789012345',
          CollectiveId: organization.id,
          monthlyLimitPerMember: 10000,
        });
      });

      beforeEach('create transactions for 3 donations from organization to collective1', async () => {
        transactions = [
          { amount: 500, netAmountInCollectiveCurrency: 500, amountInHostCurrency: 500 },
          { amount: 200, netAmountInCollectiveCurrency: 200, amountInHostCurrency: 200 },
          { amount: 1000, netAmountInCollectiveCurrency: 1000, amountInHostCurrency: 1000 },
        ];
        const transactionsDefaultValue = {
          CreatedByUserId: user1.id,
          FromCollectiveId: organization.id,
          CollectiveId: collective1.id,
          PaymentMethodId: stripePaymentMethod.id,
          currency: collective1.currency,
          hostCurrency: collective1.currency,
          HostCollectiveId: collective1.HostCollectiveId,
          type: TransactionTypes.DEBIT,
        };
        await models.Transaction.createManyDoubleEntry(transactions, transactionsDefaultValue);
      });

      beforeEach('create transactions for 3 donations from organization to collective5', async () => {
        transactions = [
          { amount: 500, netAmountInCollectiveCurrency: 500, amountInHostCurrency: 500 },
          { amount: 200, netAmountInCollectiveCurrency: 200, amountInHostCurrency: 200 },
          { amount: 1000, netAmountInCollectiveCurrency: 1000, amountInHostCurrency: 1000 },
        ];
        const transactionsDefaultValue = {
          CreatedByUserId: user1.id,
          FromCollectiveId: organization.id,
          CollectiveId: collective5.id,
          PaymentMethodId: stripePaymentMethod.id,
          currency: collective5.currency,
          hostCurrency: collective5.currency,
          HostCollectiveId: collective5.HostCollectiveId,
          type: TransactionTypes.DEBIT,
        };
        await models.Transaction.createManyDoubleEntry(transactions, transactionsDefaultValue);
      });

      beforeEach(() => {
        sandbox = createSandbox();
        // And given that the endpoint for creating customers on Stripe
        // is patched
        stubStripeCreate(sandbox, { charge: { currency: 'usd', status: 'succeeded' } }, { skipPaymentIntents: true });
        // Balance tx must match PaymentIntent amount (createChargeTransactions uses balanceTransaction.amount).
        stubStripeBalanceSyncWithPaymentIntent(sandbox, { stripeFee: STRIPE_FEE_STUBBED_VALUE });
      });

      afterEach(() => sandbox.restore());

      it('the available balance of the payment method of the collective should be equal to the balance of the collective', async () => {
        // getting balance of transactions that were just created
        const reducer = (accumulator: number, currentValue: number) => accumulator + currentValue;
        const balance = transactions.map(t => t.netAmountInCollectiveCurrency).reduce(reducer, 0);

        // finding opencollective payment method for collective1
        const openCollectivePaymentMethod = (await models.PaymentMethod.findOne({
          where: { type: 'collective', CollectiveId: collective1.id },
        }))!;

        // get Balance given the created user
        const ocPaymentMethodBalance = await openCollectivePaymentMethod.getBalanceForUser(user1);

        expect(balance).to.equal(ocPaymentMethodBalance.amount);
        expect(collective1.currency).to.equal(ocPaymentMethodBalance.currency);
      });

      it("Non admin members can't use the payment method of the collective", async () => {
        // finding opencollective payment method for collective1
        const openCollectivePaymentMethod = (await models.PaymentMethod.findOne({
          where: { type: 'collective', CollectiveId: collective1.id },
        }))!;

        // get Balance given the created user
        const ocPaymentMethodBalance = await openCollectivePaymentMethod.getBalanceForUser(user1);

        // Setting up order
        const order = {
          fromAccount: { id: idEncode(collective1.id, 'account') },
          toAccount: { id: idEncode(collective2.id, 'account') },
          paymentMethod: { id: idEncode(openCollectivePaymentMethod.id, 'paymentMethod') },
          amount: { valueInCents: ocPaymentMethodBalance.amount, currency: 'USD' },
          frequency: 'ONETIME',
        };
        // Executing queries
        const res = await graphqlQueryV2(CREATE_ORDER_MUTATION, {
          order: { ...order, guestInfo: { email: randEmail() } },
        });
        const resWithUserParam = await graphqlQueryV2(CREATE_ORDER_MUTATION, { order }, user2);

        // Then there should be Errors for the Result of the query without any user defined as param
        expect(res.errors).to.exist;
        expect(res.errors).to.not.be.empty;
        expect(res.errors![0].message).to.contain('You need to be logged in to specify a contributing profile');

        // Logged out - no fromAccount
        const resWithoutFromCollective = await graphqlQueryV2(CREATE_ORDER_MUTATION, {
          order: { ...order, fromAccount: null, guestInfo: { email: randEmail() } },
        });
        expect(resWithoutFromCollective.errors).to.exist;
        expect(resWithoutFromCollective.errors).to.not.be.empty;
        expect(resWithoutFromCollective.errors![0].message).to.contain(
          'You need to be logged in to be able to use an existing payment method',
        );

        // Then there should also be Errors for the Result of the query through user2
        expect(resWithUserParam.errors).to.exist;
        expect(resWithUserParam.errors).to.not.be.empty;
        expect(resWithUserParam.errors![0].message).to.contain(
          "don't have sufficient permissions to create an order on behalf of the",
        );
      });

      it('Transactions between Collectives on the same host must have NO Fees', async () => {
        // Add user1 as an ADMIN of collective1
        await models.Member.create({
          CreatedByUserId: user1.id,
          MemberCollectiveId: user1.CollectiveId,
          CollectiveId: collective1.id,
          role: MemberRoles.ADMIN,
        } as InferCreationAttributes<Member>);

        // finding opencollective payment method for collective1
        const openCollectivePaymentMethod = (await models.PaymentMethod.findOne({
          where: { type: 'collective', CollectiveId: collective1.id },
        }))!;

        // get Balance given the created user
        const ocPaymentMethodBalance = await openCollectivePaymentMethod.getBalanceForUser(user1);

        // Setting up order
        const order = {
          fromAccount: { id: idEncode(collective1.id, 'account') },
          toAccount: { id: idEncode(collective2.id, 'account') },
          paymentMethod: { id: idEncode(openCollectivePaymentMethod.id, 'paymentMethod') },
          amount: { valueInCents: ocPaymentMethodBalance.amount, currency: 'USD' },
          frequency: 'ONETIME',
        };

        // Executing queries
        const res = await graphqlQueryV2(CREATE_ORDER_MUTATION, { order }, user1);

        // Then there should be no errors
        res.errors && console.error(res.errors);
        expect(res.errors).to.not.exist;

        // Then Find Created Transaction
        const orderFromCollective = res.data.createOrder.order.fromAccount;
        const orderCollective = res.data.createOrder.order.toAccount;
        const transaction = (await models.Transaction.findOne({
          where: { CollectiveId: orderCollective.legacyId, amount: order.amount.valueInCents },
        }))!;
        // Then Check whether Created Transaction has NO fees
        expect(transaction.FromCollectiveId).to.equal(orderFromCollective.legacyId);
        expect(orderCollective.legacyId).to.equal(collective2.id);
        expect(transaction.CollectiveId).to.equal(collective2.id);
        expect(transaction.currency).to.equal(collective2.currency);
        expect(transaction.platformFeeInHostCurrency).to.equal(0);
        expect(transaction.hostFeeInHostCurrency).to.equal(0);
        expect(transaction.paymentProcessorFeeInHostCurrency).to.equal(0);
      });

      it('Cannot send money that exceeds Collective balance', async () => {
        // Add user1 as an ADMIN of collective1
        await models.Member.create({
          CreatedByUserId: user1.id,
          MemberCollectiveId: user1.CollectiveId,
          CollectiveId: collective1.id,
          role: MemberRoles.ADMIN,
        } as InferCreationAttributes<Member>);

        // Create stripe connected account to host of collective1
        await stripeConnectedAccount(collective1.HostCollectiveId);
        // Add credit card to collective1
        await models.PaymentMethod.create({
          name: '4242',
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
          token: 'tok_testtoken123456789012345',
          CollectiveId: collective1.HostCollectiveId,
          monthlyLimitPerMember: 10000,
        } as InferCreationAttributes<PaymentMethod>);
        // finding opencollective payment method for collective1
        const openCollectivePaymentMethod = (await models.PaymentMethod.findOne({
          where: { type: 'collective', CollectiveId: collective1.id },
        }))!;

        // get Balance given the created user
        const ocPaymentMethodBalance = await openCollectivePaymentMethod.getBalanceForUser(user1);

        // set an amount that's higher than the collective balance
        const amountHigherThanCollectiveBalance = ocPaymentMethodBalance.amount + 1;

        // Setting up order with amount higher than collective1 balance
        const order = {
          fromAccount: { id: idEncode(collective1.id, 'account') },
          toAccount: { id: idEncode(collective3.id, 'account') },
          paymentMethod: { id: idEncode(openCollectivePaymentMethod.id, 'paymentMethod') },
          amount: { valueInCents: amountHigherThanCollectiveBalance, currency: 'USD' },
          frequency: 'ONETIME',
        };

        // Executing queries
        const res = await graphqlQueryV2(CREATE_ORDER_MUTATION, { order }, user1);

        // Then there should be errors
        expect(res.errors).to.exist;
        expect(res.errors).to.not.be.empty;
        console.log(res.errors![0].message);
        expect(res.errors![0].message).to.contain(
          "You don't have enough funds available ($17.00 left) to execute this order ($17.01)",
        );
      });

      it('Recurring donations between Collectives with the same host must be allowed', async () => {
        // Add user1 as an ADMIN of collective1
        await models.Member.create({
          CreatedByUserId: user1.id,
          MemberCollectiveId: user1.CollectiveId,
          CollectiveId: collective1.id,
          role: MemberRoles.ADMIN,
        } as InferCreationAttributes<Member>);

        // Create stripe connected account to host of collective1
        await stripeConnectedAccount(collective1.HostCollectiveId);
        // Add credit card to collective1
        await models.PaymentMethod.create({
          name: '4242',
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
          token: 'tok_testtoken123456789012345',
          CollectiveId: collective1.HostCollectiveId,
          monthlyLimitPerMember: 10000,
        } as InferCreationAttributes<PaymentMethod>);

        // finding opencollective payment method for collective1
        const openCollectivePaymentMethod = (await models.PaymentMethod.findOne({
          where: { type: 'collective', CollectiveId: collective1.id },
        }))!;

        // Setting up order with amount less than the credit card monthly limit
        const order = {
          fromAccount: { id: idEncode(collective1.id, 'account') },
          toAccount: { id: idEncode(collective2.id, 'account') },
          paymentMethod: { id: idEncode(openCollectivePaymentMethod.id, 'paymentMethod') },
          amount: { valueInCents: 1000, currency: 'USD' },
          frequency: 'MONTHLY',
        };
        // Executing queries
        const res = await graphqlQueryV2(CREATE_ORDER_MUTATION, { order }, user1);

        // Then there should be no errors
        res.errors && console.error(res.errors);
        expect(res.errors).to.not.exist;

        // When the order is created
        // Then the created transaction should match the requested data
        const orderCreated = res.data.createOrder.order;
        const orderCreatedCollective = orderCreated.toAccount;
        const orderCreatedFromCollective = orderCreated.fromAccount;
        const orderFromDb = (await models.Order.findByPk(orderCreated.legacyId))!;
        const subscription = await orderFromDb.getSubscription();
        expect(subscription.interval).to.equal('month');
        expect(subscription.isActive).to.be.true;
        expect(orderFromDb.totalAmount).to.equal(order.amount.valueInCents);

        const transaction = (await models.Transaction.findOne({
          where: {
            CollectiveId: orderCreatedCollective.legacyId,
            FromCollectiveId: orderCreatedFromCollective.legacyId,
            amount: order.amount.valueInCents,
          },
        }))!;
        // make sure the transaction has been recorded
        expect(transaction.FromCollectiveId).to.equal(collective1.id);
        expect(transaction.CollectiveId).to.equal(collective2.id);
        expect(transaction.currency).to.equal(collective1.currency);
      });

      it('Recurring donations between Collectives with different hosts must not be allowed', async () => {
        // Add user1 as an ADMIN of collective1
        await models.Member.create({
          CreatedByUserId: user1.id,
          MemberCollectiveId: user1.CollectiveId,
          CollectiveId: collective1.id,
          role: MemberRoles.ADMIN,
        } as InferCreationAttributes<Member>);

        // finding opencollective payment method for collective1
        const openCollectivePaymentMethod = (await models.PaymentMethod.findOne({
          where: { type: 'collective', CollectiveId: collective1.id },
        }))!;

        // Setting up order with amount less than the credit card monthly limit
        const order = {
          fromAccount: { id: idEncode(collective1.id, 'account') },
          toAccount: { id: idEncode(collective3.id, 'account') },
          paymentMethod: { id: idEncode(openCollectivePaymentMethod.id, 'paymentMethod') },
          amount: { valueInCents: 1000, currency: 'USD' },
          frequency: 'MONTHLY',
        };
        // Executing queries
        const res = await graphqlQueryV2(CREATE_ORDER_MUTATION, { order }, user1);

        // Then there should be errors
        expect(res.errors).to.exist;
        expect(res.errors).to.not.be.empty;
        expect(res.errors![0].message).to.contain(
          'Cannot use the Open Collective payment method to make a payment between different hosts',
        );
      });

      it('Host admin moves funds between collectives', async () => {
        const collective1InitialBalance = await collective1.getBalance();
        const collective2InitialBalance = await collective2.getBalance();
        const hostAdmin = await fakeUser();
        await host1.addUserWithRole(hostAdmin, 'ADMIN');
        const openCollectivePaymentMethod = (await models.PaymentMethod.findOne({
          where: { type: 'collective', CollectiveId: collective1.id },
        }))!;
        const result = await callCreateOrder(
          {
            order: {
              fromAccount: { legacyId: collective1.id },
              toAccount: { legacyId: collective2.id },
              amount: { valueInCents: 1000, currency: 'USD' },
              frequency: 'ONETIME',
              paymentMethod: { id: idEncode(openCollectivePaymentMethod.id, 'paymentMethod') },
            },
          },
          hostAdmin,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        const order = result.data.createOrder.order;
        expect(order.status).to.equal('PAID');
        expect(order.amount.valueInCents).to.equal(1000);
        expect(order.amount.currency).to.equal('USD');

        expect(await collective1.getBalance()).to.equal(collective1InitialBalance - 1000);
        expect(await collective2.getBalance()).to.equal(collective2InitialBalance + 1000);
      });
    });

    describe('Private accounts', () => {
      const PRIVATE_ACCOUNT_MESSAGE = 'This account is private. You must be a member to view it.';
      let sandbox,
        randomUser,
        hostAdmin,
        collectiveAdmin,
        projectAdmin,
        privateHost,
        privateCollective,
        otherPrivateCollective,
        privateEvent,
        privateProject,
        freeTier,
        freeTicket;

      const getFreeOrder = (fromUser, tier) => ({
        tier: { legacyId: tier.id },
        toAccount: { legacyId: tier.CollectiveId },
        fromAccount: fromUser && { legacyId: fromUser.CollectiveId },
        frequency: 'ONETIME',
        amount: { valueInCents: 0 },
      });

      const getBalanceTransfer = (fromAccount, toAccount) => ({
        fromAccount: { legacyId: fromAccount.id },
        toAccount: { legacyId: toAccount.id },
        amount: { valueInCents: 1000, currency: 'USD' },
        frequency: 'ONETIME',
        isBalanceTransfer: true,
      });

      const expectPrivateAccountError = result => {
        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq(PRIVATE_ACCOUNT_MESSAGE);
        expect(result.data).to.be.null;
      };

      before(async () => {
        sandbox = createSandbox();
        sandbox.stub(OrderSecurityLib, 'orderFraudProtection').callsFake(() => Promise.resolve());

        randomUser = await fakeUser(undefined, { legalName: 'Random User Legal Name' });
        hostAdmin = await fakeUser(undefined, { legalName: 'Host Admin Legal Name' });
        collectiveAdmin = await fakeUser(undefined, { legalName: 'Collective Admin Legal Name' });
        projectAdmin = await fakeUser(undefined, { legalName: 'Project Admin Legal Name' });
        privateHost = await fakeActiveHost({ isPrivate: true, currency: 'USD', admin: hostAdmin.collective });
        const privateAccountParams = {
          isPrivate: true,
          isActive: true,
          approvedAt: new Date(),
          currency: 'USD' as const,
        };
        privateCollective = await fakeCollective({
          ...privateAccountParams,
          HostCollectiveId: privateHost.id,
          admin: collectiveAdmin.collective,
        });
        otherPrivateCollective = await fakeCollective({ ...privateAccountParams, HostCollectiveId: privateHost.id });
        privateEvent = await fakeEvent({ ...privateAccountParams, ParentCollectiveId: privateCollective.id });
        privateProject = await fakeProject({
          ...privateAccountParams,
          ParentCollectiveId: privateCollective.id,
          admin: projectAdmin.collective,
        });
        const freeTierParams = { amount: 0, amountType: 'FIXED', currency: 'USD' } as const;
        freeTier = await fakeTier({ ...freeTierParams, CollectiveId: privateCollective.id, type: 'TIER' });
        freeTicket = await fakeTier({ ...freeTierParams, CollectiveId: privateEvent.id, type: 'TICKET' });
        await fakeTransaction({
          type: 'CREDIT',
          CollectiveId: privateProject.id,
          HostCollectiveId: privateHost.id,
          amount: 10000,
          currency: 'USD',
        });
      });

      after(() => {
        sandbox.restore();
      });

      it('only people who can see a private account can contribute to it', async () => {
        for (const tier of [freeTier, freeTicket]) {
          const result = await callCreateOrder({ order: getFreeOrder(randomUser, tier) }, randomUser);
          expectPrivateAccountError(result);
        }

        expect(await models.Order.count({ where: { CollectiveId: [privateCollective.id, privateEvent.id] } })).to.eq(0);
        expect(await models.Member.count({ where: { MemberCollectiveId: randomUser.CollectiveId } })).to.eq(0);
      });

      it('checks that the user can see the private account before anything else', async () => {
        const order = { ...getFreeOrder(randomUser, freeTier), amount: { valueInCents: 0, currency: 'EUR' } };
        const result = await callCreateOrder({ order }, randomUser);

        expectPrivateAccountError(result);
      });

      it('guests cannot contribute to a private account', async () => {
        const guestInfo = {
          email: randEmail(),
          name: 'A Guest',
          captcha: { token: '10000000-aaaa-bbbb-cccc-000000000001', provider: 'HCAPTCHA' },
        };
        const result = await callCreateOrder({ order: { ...getFreeOrder(null, freeTicket), guestInfo } });

        expectPrivateAccountError(result);
        expect(await models.Order.count({ where: { CollectiveId: privateEvent.id } })).to.eq(0);
        expect(await models.User.count({ where: { email: guestInfo.email } })).to.eq(0);
      });

      it('does not name a contributing profile that the user cannot see', async () => {
        const privateOrganization = await fakeOrganization({ isPrivate: true });
        const publicCollective = await fakeCollective({ HostCollectiveId: (await fakeHost()).id });
        const publicFreeTier = await fakeTier({
          CollectiveId: publicCollective.id,
          type: 'TIER',
          amount: 0,
          amountType: 'FIXED',
          currency: publicCollective.currency,
        });
        const order = {
          fromAccount: { legacyId: privateOrganization.id },
          toAccount: { legacyId: publicCollective.id },
          tier: { legacyId: publicFreeTier.id },
          frequency: 'ONETIME',
          amount: { valueInCents: 0 },
        };
        const result = await callCreateOrder({ order }, randomUser);

        expectPrivateAccountError(result);
      });

      it('lets the admins of a private account and of its fiscal host contribute to it', async () => {
        const resultForCollectiveAdmin = await callCreateOrder(
          { order: getFreeOrder(collectiveAdmin, freeTier) },
          collectiveAdmin,
        );
        resultForCollectiveAdmin.errors && console.error(resultForCollectiveAdmin.errors);
        expect(resultForCollectiveAdmin.errors).to.not.exist;
        expect(resultForCollectiveAdmin.data.createOrder.order.status).to.eq('PAID');
        expect(resultForCollectiveAdmin.data.createOrder.order.toAccount.legacyId).to.eq(privateCollective.id);

        const resultForHostAdmin = await callCreateOrder({ order: getFreeOrder(hostAdmin, freeTicket) }, hostAdmin);
        resultForHostAdmin.errors && console.error(resultForHostAdmin.errors);
        expect(resultForHostAdmin.errors).to.not.exist;
        expect(resultForHostAdmin.data.createOrder.order.toAccount.legacyId).to.eq(privateEvent.id);
      });

      describe('balance transfer to the parent account', () => {
        it('is available to the admins of a project, even if they cannot see the parent account', async () => {
          const projectBalance = await privateProject.getBalance();
          const parentBalance = await privateCollective.getBalance();
          const order = getBalanceTransfer(privateProject, privateCollective);
          const result = await callCreateOrder({ order }, projectAdmin);

          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.createOrder.order.status).to.eq('PAID');
          expect(await privateProject.getBalance()).to.eq(projectBalance - 1000);
          expect(await privateCollective.getBalance()).to.eq(parentBalance + 1000);
        });

        it('is not available to people who do not administer the project', async () => {
          const order = getBalanceTransfer(privateProject, privateCollective);
          const result = await callCreateOrder({ order }, randomUser);

          expectPrivateAccountError(result);
        });

        it('does not let the project admin send the balance to another private account', async () => {
          const order = getBalanceTransfer(privateProject, otherPrivateCollective);
          const result = await callCreateOrder({ order }, projectAdmin);

          expectPrivateAccountError(result);
        });

        it('does not let the project admin contribute to the parent account in another way', async () => {
          const resultFromOwnProfile = await callCreateOrder(
            { order: getFreeOrder(projectAdmin, freeTier) },
            projectAdmin,
          );
          expectPrivateAccountError(resultFromOwnProfile);

          const resultFromOwnProfileAsTransfer = await callCreateOrder(
            { order: { ...getFreeOrder(projectAdmin, freeTier), isBalanceTransfer: true } },
            projectAdmin,
          );
          expectPrivateAccountError(resultFromOwnProfileAsTransfer);

          const resultFromProject = await callCreateOrder(
            { order: { ...getBalanceTransfer(privateProject, privateCollective), isBalanceTransfer: false } },
            projectAdmin,
          );
          expectPrivateAccountError(resultFromProject);
        });
      });

      describe('legacy order creation', () => {
        const callCreateOrderLegacy = async (order, remoteUser): Promise<Error | undefined> => {
          await remoteUser?.populateRoles();
          try {
            await createOrderLegacy(order, makeRequest(remoteUser));
          } catch (e) {
            return e as Error;
          }
        };

        it('only people who can see a private account can contribute to it', async () => {
          const order = { collective: { id: privateCollective.id }, tier: { id: freeTier.id }, totalAmount: 0 };
          const ordersCount = await models.Order.count({ where: { CollectiveId: privateCollective.id } });

          for (const user of [randomUser, projectAdmin, null]) {
            const error = await callCreateOrderLegacy(
              { ...order, fromCollective: user && { id: user.CollectiveId }, guestInfo: { email: randEmail() } },
              user,
            );
            expect(error?.message).to.eq(PRIVATE_ACCOUNT_MESSAGE);
          }

          expect(await models.Order.count({ where: { CollectiveId: privateCollective.id } })).to.eq(ordersCount);
        });

        it('lets the admins of a private account contribute to it', async () => {
          const order = {
            collective: { id: privateCollective.id },
            fromCollective: { id: collectiveAdmin.CollectiveId },
            tier: { id: freeTier.id },
            totalAmount: 0,
            amount: 0,
          };
          const ordersCount = await models.Order.count({ where: { CollectiveId: privateCollective.id } });
          const error = await callCreateOrderLegacy(order, collectiveAdmin);

          expect(error).to.not.exist;
          expect(await models.Order.count({ where: { CollectiveId: privateCollective.id } })).to.eq(ordersCount + 1);
        });
      });
    });
  });

  describe('createPendingOrder', () => {
    let validOrderPrams: TestOrderInput, host: Collective, hostAdmin: User, collectiveAdmin: User;
    let validAccountingCategory: AccountingCategory;
    before(async () => {
      hostAdmin = await fakeUser();
      collectiveAdmin = await fakeUser();
      host = await fakeActiveHost({ plan: 'start-plan-2021', admin: hostAdmin, data: { isTrustedHost: true } });
      const collective = await fakeCollective({ currency: 'USD', HostCollectiveId: host.id, admin: collectiveAdmin });
      const user = await fakeUser();
      validAccountingCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'CONTRIBUTION' });
      validOrderPrams = {
        fromAccount: { legacyId: user.CollectiveId },
        toAccount: { legacyId: collective.id },
        amount: { valueInCents: 100e2, currency: 'USD' },
        accountingCategory: { id: idEncode(validAccountingCategory.id, IDENTIFIER_TYPES.ACCOUNTING_CATEGORY) },
      };
    });

    it('must be authenticated', async () => {
      const result = await callCreatePendingOrder({ order: validOrderPrams });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Only host admins can create pending orders');
    });

    it('must be host admin', async () => {
      const randomUser = await fakeUser();
      let result = await callCreatePendingOrder({ order: validOrderPrams }, randomUser);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Only host admins can create pending orders');

      result = await callCreatePendingOrder({ order: validOrderPrams }, collectiveAdmin);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Only host admins can create pending orders');
    });

    it('must be a trusted host if fromCollective and collective have different hosts', async () => {
      const host = await fakeActiveHost({ admin: hostAdmin });
      const collective = await fakeCollective({ currency: 'USD', HostCollectiveId: host.id, admin: collectiveAdmin });
      const result = await callCreatePendingOrder(
        {
          order: {
            ...validOrderPrams,
            fromAccount: { legacyId: (await fakeCollective({ currency: 'USD' })).id },
            toAccount: { legacyId: collective.id },
          },
        },
        hostAdmin,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        "You don't have the permission to create pending contributions from this account. Please contact support@opencollective.com if you want to enable this.",
      );
    });

    it('creates a pending order', async () => {
      const result = await callCreatePendingOrder({ order: validOrderPrams }, hostAdmin);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const resultOrder = result.data.createPendingOrder;
      expect(resultOrder.status).to.equal('PENDING');
      expect(resultOrder.amount.valueInCents).to.equal(100e2);
      expect(resultOrder.amount.currency).to.equal('USD');
      expect(resultOrder.frequency).to.equal('ONETIME');
      expect(resultOrder.fromAccount.legacyId).to.equal(validOrderPrams.fromAccount.legacyId);
      expect(resultOrder.toAccount.legacyId).to.equal(validOrderPrams.toAccount.legacyId);
      expect(resultOrder.accountingCategory.id).to.equal(validOrderPrams.accountingCategory!.id);
    });

    it('creates a pending order with a custom tier', async () => {
      const tier = await fakeTier({
        CollectiveId: validOrderPrams.toAccount.legacyId,
        currency: validOrderPrams.toAccount.currency as 'USD',
        amount: 100e2,
      });
      const orderInput = { ...validOrderPrams, tier: { legacyId: tier.id } };
      const result = await callCreatePendingOrder({ order: orderInput }, hostAdmin);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const resultOrder = result.data.createPendingOrder;
      expect(resultOrder.status).to.equal('PENDING');
      expect(resultOrder.tier.legacyId).to.equal(tier.id);
    });

    it('rejects a tier that does not belong to the destination collective', async () => {
      const foreignCollective = await fakeCollective({ currency: 'USD', HostCollectiveId: host.id });
      const foreignTier = await fakeTier({ CollectiveId: foreignCollective.id, currency: 'USD' });
      const orderInput = { ...validOrderPrams, tier: { legacyId: foreignTier.id } };
      const result = await callCreatePendingOrder({ order: orderInput }, hostAdmin);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        `Tier #${foreignTier.id} is not part of collective #${validOrderPrams.toAccount.legacyId}`,
      );
    });

    it('rejects a tax rate outside of 0 and 1', async () => {
      for (const rate of [5, -0.5]) {
        const orderInput = { ...validOrderPrams, tax: { type: 'VAT', rate, country: 'FR' } };
        const result = await callCreatePendingOrder({ order: orderInput }, hostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal('Tax rate must be between 0 and 1');
      }
    });

    it('rejects an amount that is not greater than 0', async () => {
      const orderInput = { ...validOrderPrams, amount: { valueInCents: 0, currency: 'USD' } };
      const result = await callCreatePendingOrder({ order: orderInput }, hostAdmin);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Amount should be greater than 0');
    });

    it('creates a pending order with tax', async () => {
      const orderInput = { ...validOrderPrams, tax: { type: 'VAT', rate: 0.21 } };
      const result = await callCreatePendingOrder({ order: orderInput }, hostAdmin);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const resultOrder = result.data.createPendingOrder;
      expect(resultOrder.status).to.equal('PENDING');
      expect(resultOrder.taxes).to.exist;
      expect(resultOrder.taxes.length).to.equal(1);
      expect(resultOrder.taxes[0].type).to.equal('VAT');
      expect(resultOrder.taxes[0].percentage).to.equal(21);
    });

    describe('accounting category', () => {
      let sandbox: SinonSandbox;
      beforeEach(() => {
        sandbox = createSandbox();
      });
      afterEach(() => {
        sandbox.restore();
      });

      it('must exist', async () => {
        const orderInput = {
          ...validOrderPrams,
          accountingCategory: { id: idEncode(424242, IDENTIFIER_TYPES.ACCOUNTING_CATEGORY) },
        };
        const result = await callCreatePendingOrder({ order: orderInput }, hostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/Accounting category .+ not found/);
      });

      it('must belong to host', async () => {
        const otherHostAccountingCategory = await fakeAccountingCategory({ kind: 'CONTRIBUTION' });
        const orderInput = {
          ...validOrderPrams,
          accountingCategory: { id: idEncode(otherHostAccountingCategory.id, IDENTIFIER_TYPES.ACCOUNTING_CATEGORY) },
        };
        const result = await callCreatePendingOrder({ order: orderInput }, hostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal('This accounting category is not allowed for this host');
      });

      it('must be allowed for added funds', async () => {
        const accountingCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'EXPENSE' });
        const orderInput = {
          ...validOrderPrams,
          accountingCategory: { id: idEncode(accountingCategory.id, IDENTIFIER_TYPES.ACCOUNTING_CATEGORY) },
        };
        const result = await callCreatePendingOrder({ order: orderInput }, hostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal(
          'This accounting category is not allowed for contributions and added funds',
        );
      });

      it('calls applyContributionAccountingCategoryRules after creating a pending order', async () => {
        const applyContributionAccountingCategoryRulesSpy = sandbox.spy(
          applyContributionAccountingCategoryRules,
          'applyContributionAccountingCategoryRules',
        );
        const result = await callCreatePendingOrder(
          { order: { ...validOrderPrams, accountingCategory: null } },
          hostAdmin,
        );
        expect(result.errors).to.not.exist;
        expect(
          applyContributionAccountingCategoryRulesSpy.calledWithMatch({ id: result.data.createPendingOrder.legacyId }),
        ).to.be.true;
      });

      it('does not call applyContributionAccountingCategoryRules if the accounting category is set', async () => {
        const applyContributionAccountingCategoryRulesSpy = sandbox.spy(
          applyContributionAccountingCategoryRules,
          'applyContributionAccountingCategoryRules',
        );
        const result = await callCreatePendingOrder({ order: validOrderPrams }, hostAdmin);
        expect(result.errors).to.not.exist;
        expect(applyContributionAccountingCategoryRulesSpy).to.not.have.been.called;
        const order = (await models.Order.findByPk(result.data.createPendingOrder.legacyId))!;
        expect(order.data.valuesByRole!.hostAdmin!.accountingCategory!.code).to.equal(validAccountingCategory.code);
      });
    });
  });

  describe('updateOrderBalanceAccountingCategory', () => {
    it('sets and unsets the category as host admin, rejects others and wrong kinds', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const order = await fakeOrder({ CollectiveId: collective.id });
      const balanceCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'BALANCE_ACCOUNT' });
      const expenseCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'EXPENSE' });
      const categoryRef = { id: idEncode(balanceCategory.id, 'accounting-category') };

      // Non-host admin
      const randomUser = await fakeUser();
      const forbidden = await graphqlQueryV2(
        updateOrderBalanceAccountingCategoryMutation,
        { order: { legacyId: order.id }, accountingCategory: categoryRef },
        randomUser,
      );
      expect(forbidden.errors![0].message).to.equal(
        'Only host admins can update the balance accounting category of an order',
      );

      // Wrong kind
      const wrongKind = await graphqlQueryV2(
        updateOrderBalanceAccountingCategoryMutation,
        {
          order: { legacyId: order.id },
          accountingCategory: { id: idEncode(expenseCategory.id, 'accounting-category') },
        },
        hostAdmin,
      );
      expect(wrongKind.errors![0].message).to.equal('This accounting category is not a balance or clearing account');

      // Set
      const result = await graphqlQueryV2(
        updateOrderBalanceAccountingCategoryMutation,
        { order: { legacyId: order.id }, accountingCategory: categoryRef },
        hostAdmin,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.updateOrderBalanceAccountingCategory.balanceAccountingCategory.code).to.equal(
        balanceCategory.code,
      );
      await order.reload();
      expect(order.BalanceAccountingCategoryId).to.equal(balanceCategory.id);

      // Unset
      const unsetResult = await graphqlQueryV2(
        updateOrderBalanceAccountingCategoryMutation,
        { order: { legacyId: order.id }, accountingCategory: null },
        hostAdmin,
      );
      expect(unsetResult.errors).to.not.exist;
      await order.reload();
      expect(order.BalanceAccountingCategoryId).to.be.null;
    });
  });

  describe('updateOrderAccountingCategory', () => {
    it('must be authenticated', async () => {
      const order = await fakeOrder();
      const result = await callUpdateOrderAccountingCategory({
        order: { legacyId: order.id },
        accountingCategory: null,
      });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You need to be logged in to manage orders');
    });

    it('must be host admin', async () => {
      const fromCollectiveAdmin = await fakeUser();
      const fromCollective = await fakeOrganization({ admin: fromCollectiveAdmin });
      const order = await fakeOrder({ FromCollectiveId: fromCollective.id });
      const orderReference = { legacyId: order.id };

      // Random user
      const randomUser = await fakeUser();
      const resultRandomUser = await callUpdateOrderAccountingCategory(
        { order: orderReference, accountingCategory: null },
        randomUser,
      );
      expect(resultRandomUser.errors).to.exist;
      expect(resultRandomUser.errors![0].message).to.equal(
        'Only host admins can update the accounting category of an order',
      );

      // Collective Admin
      const collectiveAdmin = await fakeUser();
      await order.collective!.addUserWithRole(collectiveAdmin, 'ADMIN');
      const resultCollectiveAdmin = await callUpdateOrderAccountingCategory(
        { order: orderReference, accountingCategory: null },
        collectiveAdmin,
      );
      expect(resultCollectiveAdmin.errors).to.exist;
      expect(resultCollectiveAdmin.errors![0].message).to.equal(
        'Only host admins can update the accounting category of an order',
      );

      // From Collective Admin
      const resultFromCollectiveAdmin = await callUpdateOrderAccountingCategory(
        { order: orderReference, accountingCategory: null },
        fromCollectiveAdmin,
      );
      expect(resultFromCollectiveAdmin.errors).to.exist;
      expect(resultFromCollectiveAdmin.errors![0].message).to.equal(
        'Only host admins can update the accounting category of an order',
      );

      // Host Admin
      const hostAdmin = await fakeUser();
      await order.collective!.host!.addUserWithRole(hostAdmin, 'ADMIN');
      const resultHostAdmin = await callUpdateOrderAccountingCategory(
        { order: orderReference, accountingCategory: null },
        hostAdmin,
      );
      expect(resultHostAdmin.errors).to.not.exist;
    });

    it('cannot use expense categories', async () => {
      const hostAdmin = await fakeUser();
      const order = await fakeOrder();
      await order.collective!.host!.addUserWithRole(hostAdmin, 'ADMIN');
      const accountingCategory = await fakeAccountingCategory({
        CollectiveId: order.collective!.HostCollectiveId,
        kind: 'EXPENSE',
      });
      const result = await callUpdateOrderAccountingCategory(
        {
          order: { legacyId: order.id },
          accountingCategory: { id: idEncode(accountingCategory.id, 'accounting-category') },
        },
        hostAdmin,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        'This accounting category is not allowed for contributions and added funds',
      );
    });

    it('cannot use categories from another host', async () => {
      const hostAdmin = await fakeUser();
      const order = await fakeOrder();
      await order.collective!.host!.addUserWithRole(hostAdmin, 'ADMIN');
      const otherHostAccountingCategory = await fakeAccountingCategory({ kind: 'CONTRIBUTION' });
      const result = await callUpdateOrderAccountingCategory(
        {
          order: { legacyId: order.id },
          accountingCategory: { id: idEncode(otherHostAccountingCategory.id, 'accounting-category') },
        },
        hostAdmin,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('This accounting category is not allowed for this host');
    });

    it('updates the accounting category of an order', async () => {
      const hostAdmin = await fakeUser();
      const order = await fakeOrder();
      await order.collective!.host!.addUserWithRole(hostAdmin, 'ADMIN');
      const accountingCategory = await fakeAccountingCategory({
        CollectiveId: order.collective!.HostCollectiveId,
        kind: 'CONTRIBUTION',
      });
      const result = await callUpdateOrderAccountingCategory(
        {
          order: { legacyId: order.id },
          accountingCategory: { id: idEncode(accountingCategory.id, 'accounting-category') },
        },
        hostAdmin,
      );
      expect(result.errors).to.not.exist;
      expect(result.data.updateOrderAccountingCategory.accountingCategory.code).to.equal(accountingCategory.code);
      await order.reload();
      expect(order.data.valuesByRole!.hostAdmin!.accountingCategory!.code).to.equal(accountingCategory.code);
    });

    it('accepts publicId in OrderReferenceInput and AccountingCategoryReferenceInput', async () => {
      const hostAdmin = await fakeUser();
      const order = await fakeOrder();
      await order.collective!.host!.addUserWithRole(hostAdmin, 'ADMIN');

      const accountingCategory = await fakeAccountingCategory({
        CollectiveId: order.collective!.HostCollectiveId,
        kind: 'CONTRIBUTION',
      });

      const orderPublicId = `${EntityShortIdPrefix.Order}_public`;
      await order.update({ publicId: orderPublicId });

      const accountingCategoryPublicId = `${EntityShortIdPrefix.AccountingCategory}_${accountingCategory.id}`;
      await accountingCategory.update({
        publicId: accountingCategoryPublicId as EntityPublicId<EntityShortIdPrefix.AccountingCategory>,
      });

      const result = await callUpdateOrderAccountingCategory(
        {
          order: { id: orderPublicId },
          accountingCategory: { id: accountingCategoryPublicId },
        },
        hostAdmin,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.updateOrderAccountingCategory.accountingCategory.code).to.equal(accountingCategory.code);
    });
  });

  describe('editPendingOrder', () => {
    let order: FakeOrder,
      host: Collective,
      hostAdmin: User,
      collectiveAdmin: User,
      validEditOrderParams: Partial<TestOrderInput>;

    before(async () => {
      hostAdmin = await fakeUser();
      collectiveAdmin = await fakeUser();
      host = await fakeHost({ plan: 'start-plan-2021', admin: hostAdmin });
      const collective = await fakeCollective({ currency: 'USD', HostCollectiveId: host.id, admin: collectiveAdmin });
      const user = await fakeUser();
      const accountingCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'CONTRIBUTION' });
      order = await fakeOrder({
        status: OrderStatuses.PENDING,
        FromCollectiveId: user.CollectiveId,
        CollectiveId: collective.id,
        totalAmount: 1000,
        currency: 'USD',
        AccountingCategoryId: accountingCategory.id,
        data: {
          isPendingContribution: true,
        },
      });

      const newTier = await fakeTier({ CollectiveId: order.CollectiveId, currency: 'USD', amount: 150e2 });
      const newFromAccount = await fakeCollective({ currency: 'USD', HostCollectiveId: host.id });
      validEditOrderParams = {
        legacyId: order.id,
        tier: { legacyId: newTier.id },
        fromAccount: { legacyId: newFromAccount.id },
        fromAccountInfo: { name: 'Hey', email: 'hey@opencollective.com' },
        description: 'New description',
        memo: 'New memo',
        ponumber: 'New ponumber',
        paymentMethod: 'New PM' as unknown as Record<string, unknown>,
        expectedAt: '2023-01-01T00:00:00.000Z',
        amount: { valueInCents: 150e2, currency: 'USD' },
        hostFeePercent: 12.5,
        tax: {
          type: 'VAT',
          rate: 0.21,
          idNumber: '123456789',
          country: 'FR',
          amount: { valueInCents: 3150, currency: 'USD' },
        },
      };
    });

    it('must be authenticated', async () => {
      const result = await callEditPendingOrder({
        order: {
          legacyId: order.id,
          amount: { valueInCents: 150e2, currency: 'USD' },
        },
      });

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Only host admins can edit pending orders');
    });

    it('must be host admin', async () => {
      // Random user
      const randomUser = await fakeUser();
      let result = await callEditPendingOrder(
        {
          order: {
            legacyId: order.id,
            amount: { valueInCents: 150e2, currency: 'USD' },
          },
        },
        randomUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Only host admins can edit pending orders');

      // Collective admin
      result = await callEditPendingOrder(
        {
          order: {
            legacyId: order.id,
            amount: { valueInCents: 150e2, currency: 'USD' },
          },
        },
        collectiveAdmin,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Only host admins can edit pending orders');
    });

    it('rejects a tax rate outside of 0 and 1', async () => {
      const result = await callEditPendingOrder(
        { order: { ...validEditOrderParams, tax: { ...validEditOrderParams.tax, rate: 5, amount: undefined } } },
        hostAdmin,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Tax rate must be between 0 and 1');
    });

    it('rejects an amount that is not greater than 0', async () => {
      const orderWithoutTier = await fakeOrder({
        status: OrderStatuses.PENDING,
        FromCollectiveId: (await fakeCollective({ currency: 'USD', HostCollectiveId: host.id })).id,
        CollectiveId: order.CollectiveId,
        TierId: null as unknown as undefined,
        totalAmount: 1000,
        currency: 'USD',
        data: { isPendingContribution: true },
      });
      const result = await callEditPendingOrder(
        { order: { legacyId: orderWithoutTier.id, amount: { valueInCents: 0, currency: 'USD' } } },
        hostAdmin,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Amount should be greater than 0');
    });

    it('must be a PENDING order', async () => {
      const paidOrder = await fakeOrder({ status: OrderStatuses.PAID, data: { isPendingContribution: true } });
      const hostAdmin = await fakeUser();
      await paidOrder.collective!.host!.addUserWithRole(hostAdmin, 'ADMIN');
      const result = await callEditPendingOrder(
        {
          order: {
            legacyId: paidOrder.id,
            amount: { valueInCents: 150e2, currency: 'USD' },
          },
        },
        hostAdmin,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Only pending orders can be edited, this one is PAID');
    });

    it('must be a fiscal-host created pending contribution', async () => {
      const paidOrder = await fakeOrder({ status: OrderStatuses.PAID });
      const hostAdmin = await fakeUser();
      await paidOrder.collective!.host!.addUserWithRole(hostAdmin, 'ADMIN');
      const result = await callEditPendingOrder(
        {
          order: {
            legacyId: paidOrder.id,
            amount: { valueInCents: 150e2, currency: 'USD' },
          },
        },
        hostAdmin,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        'Only pending contributions created by fiscal-host admins can be editted',
      );
    });

    it('rejects changing to a tier that does not belong to the destination collective', async () => {
      const foreignCollective = await fakeCollective({ currency: 'USD', HostCollectiveId: host.id });
      const foreignTier = await fakeTier({ CollectiveId: foreignCollective.id, currency: 'USD' });
      const result = await callEditPendingOrder(
        { order: { ...validEditOrderParams, tier: { legacyId: foreignTier.id } } },
        hostAdmin,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        `Tier #${foreignTier.id} is not part of collective #${order.CollectiveId}`,
      );
    });

    it('rejects a negative platform tip amount', async () => {
      const result = await callEditPendingOrder(
        {
          order: {
            ...validEditOrderParams,
            platformTipAmount: { valueInCents: -100, currency: 'USD' },
          },
        },
        hostAdmin,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.include('Platform tip amount cannot be negative');
    });

    it('edits a pending order', async () => {
      const result = await callEditPendingOrder({ order: validEditOrderParams }, hostAdmin);

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const resultOrder = result.data.editPendingOrder;
      expect(resultOrder.status).to.equal('PENDING');
      expect(resultOrder.amount.valueInCents).to.equal(18150); // $150 + $31.50 (21%) tax
      expect(resultOrder.amount.currency).to.equal('USD');
      expect(resultOrder.fromAccount.legacyId).to.equal(validEditOrderParams.fromAccount!.legacyId);
      expect(resultOrder.tier.legacyId).to.equal(validEditOrderParams.tier!.legacyId);
      expect(resultOrder.description).to.equal('New description');
      expect(resultOrder.memo).to.equal('New memo');
      expect(resultOrder.pendingContributionData).to.exist;
      expect(resultOrder.pendingContributionData.ponumber).to.equal('New ponumber');
      expect(resultOrder.pendingContributionData.paymentMethod).to.equal('New PM');
      expect(resultOrder.pendingContributionData.expectedAt.toISOString()).to.equal('2023-01-01T00:00:00.000Z');
      expect(resultOrder.pendingContributionData.memo).to.equal('New memo');
      expect(resultOrder.pendingContributionData.fromAccountInfo).to.deep.equal({
        name: 'Hey',
        email: 'hey@opencollective.com',
      });

      expect(resultOrder.hostFeePercent).to.equal(12.5);
      expect(resultOrder.taxes).to.exist;
      expect(resultOrder.taxes.length).to.equal(1);
      expect(resultOrder.taxes[0].type).to.equal('VAT');

      // Make sure the accounting category is not reset if not provided
      expect(resultOrder.accountingCategory.id).to.equal(
        idEncode(order.AccountingCategoryId!, IDENTIFIER_TYPES.ACCOUNTING_CATEGORY),
      );
    });

    describe('accounting category', () => {
      it('must exist', async () => {
        const orderInput = {
          ...validEditOrderParams,
          accountingCategory: { id: idEncode(424242, IDENTIFIER_TYPES.ACCOUNTING_CATEGORY) },
        };
        const result = await callEditPendingOrder({ order: orderInput }, hostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/Accounting category .+ not found/);
      });

      it('must belong to host', async () => {
        const otherHostAccountingCategory = await fakeAccountingCategory({ kind: 'CONTRIBUTION' });
        const orderInput = {
          ...validEditOrderParams,
          accountingCategory: { id: idEncode(otherHostAccountingCategory.id, IDENTIFIER_TYPES.ACCOUNTING_CATEGORY) },
        };
        const result = await callEditPendingOrder({ order: orderInput }, hostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal('This accounting category is not allowed for this host');
      });

      it('must be allowed for added funds or contributions', async () => {
        const accountingCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'EXPENSE' });
        const orderInput = {
          ...validEditOrderParams,
          accountingCategory: { id: idEncode(accountingCategory.id, IDENTIFIER_TYPES.ACCOUNTING_CATEGORY) },
        };
        const result = await callEditPendingOrder({ order: orderInput }, hostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal(
          'This accounting category is not allowed for contributions and added funds',
        );
      });

      it('can be set to null', async () => {
        const orderInput = { ...validEditOrderParams, accountingCategory: null };
        const result = await callEditPendingOrder({ order: orderInput }, hostAdmin);
        expect(result.errors).to.not.exist;
        const resultOrder = result.data.editPendingOrder;
        expect(resultOrder.accountingCategory).to.be.null;
        await order.reload();
        expect(order.data.valuesByRole!.hostAdmin!.accountingCategory!.code).to.be.eq('__uncategorized__');
      });

      it('can be set', async () => {
        const accountingCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'CONTRIBUTION' });
        const orderInput = {
          ...validEditOrderParams,
          accountingCategory: { id: idEncode(accountingCategory.id, IDENTIFIER_TYPES.ACCOUNTING_CATEGORY) },
        };
        const result = await callEditPendingOrder({ order: orderInput }, hostAdmin);
        expect(result.errors).to.not.exist;
        const resultOrder = result.data.editPendingOrder;
        expect(resultOrder.accountingCategory.id).to.be.eq(
          idEncode(accountingCategory.id, IDENTIFIER_TYPES.ACCOUNTING_CATEGORY),
        );
        await order.reload();
        expect(order.data.valuesByRole!.hostAdmin!.accountingCategory!.code).to.be.eq(accountingCategory.code);
      });
    });

    it('must be a trusted host if fromAccount and collective have different hosts', async () => {
      // Create a foreign account hosted by a different host
      const otherHost = await fakeHost();
      const foreignAccount = await fakeCollective({ currency: 'USD', HostCollectiveId: otherHost.id });

      const result = await callEditPendingOrder(
        {
          order: {
            ...validEditOrderParams,
            fromAccount: { legacyId: foreignAccount.id },
          },
        },
        hostAdmin,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        "You don't have the permission to create pending contributions from this account. Please contact support@opencollective.com if you want to enable this.",
      );

      // Verify the order was NOT updated
      await order.reload();
      expect(order.FromCollectiveId).to.not.equal(foreignAccount.id);
    });

    it('should allow editing a pending order where fromAccount is a vendor belonging to the host', async () => {
      const vendor = await fakeVendor({ ParentCollectiveId: host.id, currency: 'USD' });

      const result = await callEditPendingOrder(
        {
          order: {
            ...validEditOrderParams,
            fromAccount: { legacyId: vendor.id },
          },
        },
        hostAdmin,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      await order.reload();
      expect(order.FromCollectiveId).to.equal(vendor.id);
    });
  });

  describe('moveOrders', () => {
    const callMoveOrders = async (
      orders: { id: number }[],
      loggedInUser: User | null,
      {
        fromAccount = null,
        makeIncognito = false,
        tier = null,
      }: { fromAccount?: Collective | null; makeIncognito?: boolean; tier?: Tier | 'custom' | null },
    ) => {
      return graphqlQueryV2(
        moveOrdersMutation,
        {
          fromAccount: fromAccount ? { legacyId: fromAccount.id } : null,
          tier: !tier ? null : tier === 'custom' ? { isCustom: true } : { legacyId: tier.id },
          orders: orders.map(order => ({ id: idEncode(order.id, 'order') })),
          makeIncognito,
        },
        loggedInUser,
        undefined,
        (loggedInUser && { [TwoFactorAuthenticationHeader]: generateValid2FAHeader(loggedInUser) }) as Record<
          string,
          string
        >,
      );
    };

    let rootUser: User;

    beforeEach(async () => {
      await resetTestDB();
      const rootOrg = await fakeOrganization({
        id: PlatformConstants.PlatformCollectiveId,
        slug: randStr('platform-'),
      });
      rootUser = await fakeUser({ data: { isRoot: true } }, { name: 'Root user' }, { enable2FA: true });
      await rootOrg.addUserWithRole(rootUser, 'ADMIN');
    });

    it('needs to be authenticated as root', async () => {
      const order = await fakeOrder({}, { withTransactions: true });
      const collectiveAdminUser = await fakeUser();
      const hostAdminUser = await fakeUser();
      await order.collective!.addUserWithRole(collectiveAdminUser, 'ADMIN');
      await order.collective!.host!.addUserWithRole(hostAdminUser, 'ADMIN');

      for (const unauthorizedUser of [null, collectiveAdminUser, hostAdminUser]) {
        const result = await callMoveOrders([order], unauthorizedUser, { fromAccount: order.fromCollective });
        expect(result.errors).to.exist;
        expect(result.errors![0]).to.exist;
        if (unauthorizedUser) {
          expect(result.errors![0].extensions.code).to.equal('Forbidden');
        } else {
          expect(result.errors![0].extensions.code).to.equal('Unauthorized');
        }
      }
    });

    describe('prevents moving order if payment methods can be moved because...', () => {
      it('if another order with the same payment method depends on it', async () => {
        const paymentMethod = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
        });
        const fakeOrderOptions = { withTransactions: true, withBackerMember: true };
        const order1 = await fakeOrder({ PaymentMethodId: paymentMethod.id }, fakeOrderOptions);
        const order2 = await fakeOrder({ PaymentMethodId: paymentMethod.id }, fakeOrderOptions);
        const newProfile = (await fakeUser({}, { name: 'New profile' })).collective;

        // Move order
        const result = await callMoveOrders([order1], rootUser, { fromAccount: newProfile });
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal(
          `Can't move selected orders because the payment methods (#${paymentMethod.id}) are still used by other orders (#${order2.id})`,
        );
      });

      it('if the payment method is not supported (account balance)', async () => {
        const paymentMethod = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
          type: PAYMENT_METHOD_TYPE.COLLECTIVE,
        });
        const fakeOrderOptions = { withTransactions: true, withBackerMember: true };
        const order = await fakeOrder({ PaymentMethodId: paymentMethod.id }, fakeOrderOptions);
        const newProfile = (await fakeUser({}, { name: 'New profile' })).collective;

        // Move order
        const result = await callMoveOrders([order], rootUser, { fromAccount: newProfile });
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal(
          `Order #${order.id} has an unsupported payment method (opencollective/collective)`,
        );
      });
    });

    it('moves all data to another profile and summarize the changes in MigrationLogs', async () => {
      // Init data
      const paymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
      });
      const fakeOrderOptions = { withTransactions: true, withBackerMember: true };
      const order = await fakeOrder({ PaymentMethodId: paymentMethod.id }, fakeOrderOptions);
      const newProfile = (await fakeUser({}, { name: 'New profile' })).collective!;
      const backerMember = (await models.Member.findOne({
        where: {
          MemberCollectiveId: order.FromCollectiveId,
          CollectiveId: order.CollectiveId,
          role: 'BACKER',
        },
      }))!;

      // Move order
      const result = await callMoveOrders([order], rootUser, { fromAccount: newProfile });
      const resultOrder = result.data.moveOrders[0];

      // Check migration logs
      const migrationLog = (await models.MigrationLog.findOne({
        where: { type: 'MOVE_ORDERS', CreatedByUserId: rootUser.id },
      }))!;

      expect(migrationLog).to.exist;
      expect((migrationLog.data as MoveOrdersMigrationData)['fromAccount']).to.eq(newProfile.id);
      expect((migrationLog.data as MoveOrdersMigrationData)['previousOrdersValues'][order.id]).to.deep.eq({
        CollectiveId: order.CollectiveId,
        FromCollectiveId: order.FromCollectiveId,
        TierId: null,
      });

      // Check order
      expect((migrationLog.data as MoveOrdersMigrationData)['orders']).to.deep.eq([order.id]);
      expect(resultOrder.fromAccount.legacyId).to.eq(newProfile.id);
      expect(resultOrder.toAccount.legacyId).to.eq(order.CollectiveId); // Should stay the same

      // Check transactions
      const allOrderTransactions = await models.Transaction.findAll({ where: { OrderId: order.id } });
      expect((migrationLog.data as MoveOrdersMigrationData)['transactions']).to.deep.eq(
        allOrderTransactions.map(t => t.id),
      );

      const creditTransaction = resultOrder.transactions.find((t: { type: string }) => t.type === 'CREDIT');
      expect(creditTransaction.oppositeAccount.legacyId).to.eq(newProfile.id);
      expect(creditTransaction.account.legacyId).to.eq(order.CollectiveId);

      const debitTransaction = resultOrder.transactions.find((t: { type: string }) => t.type === 'DEBIT');
      expect(debitTransaction.oppositeAccount.legacyId).to.eq(order.CollectiveId);
      expect(debitTransaction.account.legacyId).to.eq(newProfile.id);

      // Check payment methods
      await paymentMethod.reload();
      expect((migrationLog.data as MoveOrdersMigrationData)['paymentMethods']).to.deep.eq([paymentMethod.id]);
      expect(paymentMethod.CollectiveId).to.eq(newProfile.id);

      // Check member
      await backerMember.reload();
      expect((migrationLog.data as MoveOrdersMigrationData)['members']).to.deep.eq([backerMember.id]);
      expect(backerMember.MemberCollectiveId).to.eq(newProfile.id);
      expect(backerMember.CollectiveId).to.eq(order.CollectiveId);
    });

    it('moves all to the incognito profile data and summarize the changes in MigrationLogs', async () => {
      // Init data
      const paymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
      });
      const fakeOrderOptions = { withTransactions: true, withBackerMember: true };
      const order = await fakeOrder({ PaymentMethodId: paymentMethod.id }, fakeOrderOptions);
      const backerMember = (await models.Member.findOne({
        where: {
          MemberCollectiveId: order.FromCollectiveId,
          CollectiveId: order.CollectiveId,
          role: 'BACKER',
        },
      }))!;

      // Move order
      const result = await callMoveOrders([order], rootUser, {
        fromAccount: order.fromCollective,
        makeIncognito: true,
      });
      const resultOrder = result.data.moveOrders[0];

      // Incognito profile should have been created automatically
      const incognitoProfile = (await order.fromCollective!.getIncognitoProfile())!;

      // Check migration logs
      const migrationLog = (await models.MigrationLog.findOne({
        where: { type: 'MOVE_ORDERS', CreatedByUserId: rootUser.id },
      }))!;

      expect(migrationLog).to.exist;
      expect((migrationLog.data as MoveOrdersMigrationData)['fromAccount']).to.eq(incognitoProfile.id);
      expect((migrationLog.data as MoveOrdersMigrationData)['previousOrdersValues'][order.id]).to.deep.eq({
        CollectiveId: order.CollectiveId,
        FromCollectiveId: order.FromCollectiveId,
        TierId: null,
      });

      // Check order
      expect((migrationLog.data as MoveOrdersMigrationData)['orders']).to.deep.eq([order.id]);
      expect(resultOrder.fromAccount.legacyId).to.eq(incognitoProfile.id);
      expect(resultOrder.toAccount.legacyId).to.eq(order.CollectiveId); // Should stay the same

      // Check transactions
      const allOrderTransactions = await models.Transaction.findAll({ where: { OrderId: order.id } });
      expect((migrationLog.data as MoveOrdersMigrationData)['transactions']).to.deep.eq(
        allOrderTransactions.map(t => t.id),
      );

      const creditTransaction = resultOrder.transactions.find((t: { type: string }) => t.type === 'CREDIT');
      expect(creditTransaction.oppositeAccount.legacyId).to.eq(incognitoProfile.id);
      expect(creditTransaction.account.legacyId).to.eq(order.CollectiveId);

      const debitTransaction = resultOrder.transactions.find((t: { type: string }) => t.type === 'DEBIT');
      expect(debitTransaction.oppositeAccount.legacyId).to.eq(order.CollectiveId);
      expect(debitTransaction.account.legacyId).to.eq(incognitoProfile.id);

      // Check payment methods
      await paymentMethod.reload();
      expect((migrationLog.data as MoveOrdersMigrationData)['paymentMethods']).to.deep.eq([paymentMethod.id]);
      expect(paymentMethod.CollectiveId).to.eq(incognitoProfile.id);

      // Check member
      await backerMember.reload();
      expect((migrationLog.data as MoveOrdersMigrationData)['members']).to.deep.eq([backerMember.id]);
      expect(backerMember.MemberCollectiveId).to.eq(incognitoProfile.id);
      expect(backerMember.CollectiveId).to.eq(order.CollectiveId);
    });

    it('moves the contribution to the custom tier', async () => {
      // Init data
      const paymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
      });
      const fakeOrderOptions = { withTransactions: true, withBackerMember: true, withTier: true };
      const order = await fakeOrder({ PaymentMethodId: paymentMethod.id }, fakeOrderOptions);
      const backerMember = (await models.Member.findOne({
        where: {
          MemberCollectiveId: order.FromCollectiveId,
          CollectiveId: order.CollectiveId,
          role: 'BACKER',
        },
      }))!;

      // Move order
      const result = await callMoveOrders([order], rootUser, { tier: 'custom' });
      const resultOrder = result.data.moveOrders[0];

      // Check migration logs
      const migrationLog = (await models.MigrationLog.findOne({
        where: { type: 'MOVE_ORDERS', CreatedByUserId: rootUser.id },
      }))!;

      expect(migrationLog).to.exist;
      expect((migrationLog.data as MoveOrdersMigrationData)['previousOrdersValues'][order.id]).to.deep.eq({
        CollectiveId: order.CollectiveId,
        FromCollectiveId: order.FromCollectiveId,
        TierId: order.TierId,
      });

      // Check order
      expect((migrationLog.data as MoveOrdersMigrationData)['orders']).to.deep.eq([order.id]);
      expect(resultOrder.toAccount.legacyId).to.eq(order.CollectiveId); // Should stay the same
      expect(resultOrder.tier).to.be.null;

      // Check transactions
      expect((migrationLog.data as MoveOrdersMigrationData)['transactions']).to.be.empty;

      // Check member
      await backerMember.reload();
      expect((migrationLog.data as MoveOrdersMigrationData)['members']).to.deep.eq([backerMember.id]);
      expect(backerMember.TierId).to.be.null;
      expect(backerMember.CollectiveId).to.eq(order.CollectiveId); // Should stay the same
    });

    it('moves both the fromAccount and the contribution to a different tier', async () => {
      // Init data
      const paymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
      });
      const fakeOrderOptions = { withTransactions: true, withBackerMember: true, withTier: true };
      const order = await fakeOrder({ PaymentMethodId: paymentMethod.id }, fakeOrderOptions);
      const newTier = await fakeTier({
        CollectiveId: order.CollectiveId,
        amount: order.totalAmount,
        currency: order.currency,
      });
      const newProfile = (await fakeUser({}, { name: 'New profile' })).collective!;
      const backerMember = (await models.Member.findOne({
        where: {
          MemberCollectiveId: order.FromCollectiveId,
          CollectiveId: order.CollectiveId,
          role: 'BACKER',
        },
      }))!;

      // Move order
      const result = await callMoveOrders([order], rootUser, { fromAccount: newProfile, tier: newTier });
      const resultOrder = result.data.moveOrders[0];

      // Check migration logs
      const migrationLog = (await models.MigrationLog.findOne({
        where: { type: 'MOVE_ORDERS', CreatedByUserId: rootUser.id },
      }))!;

      expect(migrationLog).to.exist;
      expect((migrationLog.data as MoveOrdersMigrationData)['fromAccount']).to.eq(newProfile.id);
      expect((migrationLog.data as MoveOrdersMigrationData)['previousOrdersValues'][order.id]).to.deep.eq({
        CollectiveId: order.CollectiveId,
        FromCollectiveId: order.FromCollectiveId,
        TierId: order.TierId,
      });

      // Check order
      expect((migrationLog.data as MoveOrdersMigrationData)['orders']).to.deep.eq([order.id]);
      expect(resultOrder.fromAccount.legacyId).to.eq(newProfile.id);
      expect(resultOrder.toAccount.legacyId).to.eq(order.CollectiveId); // Should stay the same
      expect(resultOrder.tier.legacyId).to.eq(newTier.id);

      // Check transactions
      const allOrderTransactions = await models.Transaction.findAll({ where: { OrderId: order.id } });
      expect((migrationLog.data as MoveOrdersMigrationData)['transactions']).to.deep.eq(
        allOrderTransactions.map(t => t.id),
      );

      const creditTransaction = resultOrder.transactions.find((t: { type: string }) => t.type === 'CREDIT');
      expect(creditTransaction.oppositeAccount.legacyId).to.eq(newProfile.id);
      expect(creditTransaction.account.legacyId).to.eq(order.CollectiveId);

      const debitTransaction = resultOrder.transactions.find((t: { type: string }) => t.type === 'DEBIT');
      expect(debitTransaction.oppositeAccount.legacyId).to.eq(order.CollectiveId);
      expect(debitTransaction.account.legacyId).to.eq(newProfile.id);

      // Check payment methods
      await paymentMethod.reload();
      expect((migrationLog.data as MoveOrdersMigrationData)['paymentMethods']).to.deep.eq([paymentMethod.id]);
      expect(paymentMethod.CollectiveId).to.eq(newProfile.id);

      // Check member
      await backerMember.reload();
      expect((migrationLog.data as MoveOrdersMigrationData)['members']).to.deep.eq([backerMember.id]);
      expect(backerMember.MemberCollectiveId).to.eq(newProfile.id);
      expect(backerMember.TierId).to.eq(newTier.id);
      expect(backerMember.CollectiveId).to.eq(order.CollectiveId); // Should stay the same
    });

    it('moves an Added Fund to a different User profile', async () => {
      // Init data
      const paymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.HOST,
      });
      const fakeOrderOptions = { withTransactions: true, withBackerMember: true };
      const order = await fakeOrder({ PaymentMethodId: paymentMethod.id }, fakeOrderOptions);
      const newProfile = (await fakeUser({}, { name: 'New profile' })).collective!;
      const backerMember = (await models.Member.findOne({
        where: {
          MemberCollectiveId: order.FromCollectiveId,
          CollectiveId: order.CollectiveId,
          role: 'BACKER',
        },
      }))!;

      // Move order
      const result = await callMoveOrders([order], rootUser, { fromAccount: newProfile });
      const resultOrder = result.data.moveOrders[0];

      // Check migration logs
      const migrationLog = (await models.MigrationLog.findOne({
        where: { type: 'MOVE_ORDERS', CreatedByUserId: rootUser.id },
      }))!;

      expect(migrationLog).to.exist;
      expect((migrationLog.data as MoveOrdersMigrationData)['fromAccount']).to.eq(newProfile.id);
      expect((migrationLog.data as MoveOrdersMigrationData)['previousOrdersValues'][order.id]).to.deep.eq({
        CollectiveId: order.CollectiveId,
        FromCollectiveId: order.FromCollectiveId,
        TierId: order.TierId,
      });

      // Check order
      expect((migrationLog.data as MoveOrdersMigrationData)['orders']).to.deep.eq([order.id]);
      expect(resultOrder.fromAccount.legacyId).to.eq(newProfile.id);
      expect(resultOrder.toAccount.legacyId).to.eq(order.CollectiveId); // Should stay the same

      // Check transactions
      const allOrderTransactions = await models.Transaction.findAll({ where: { OrderId: order.id } });
      expect((migrationLog.data as MoveOrdersMigrationData)['transactions']).to.deep.eq(
        allOrderTransactions.map(t => t.id),
      );

      const creditTransaction = resultOrder.transactions.find((t: { type: string }) => t.type === 'CREDIT');
      expect(creditTransaction.oppositeAccount.legacyId).to.eq(newProfile.id);
      expect(creditTransaction.account.legacyId).to.eq(order.CollectiveId);

      const debitTransaction = resultOrder.transactions.find((t: { type: string }) => t.type === 'DEBIT');
      expect(debitTransaction.oppositeAccount.legacyId).to.eq(order.CollectiveId);
      expect(debitTransaction.account.legacyId).to.eq(newProfile.id);

      // Check payment methods ids in transactions and order
      expect(order.PaymentMethodId).to.eq(paymentMethod.id);
      expect(allOrderTransactions.filter(t => t.type === 'CREDIT')[0].PaymentMethodId).to.eq(paymentMethod.id);
      expect(allOrderTransactions.filter(t => t.type === 'DEBIT')[0].PaymentMethodId).to.eq(paymentMethod.id);

      // Check member
      await backerMember.reload();
      expect((migrationLog.data as MoveOrdersMigrationData)['members']).to.deep.eq([backerMember.id]);
      expect(backerMember.MemberCollectiveId).to.eq(newProfile.id);
      expect(backerMember.CollectiveId).to.eq(order.CollectiveId); // Should stay the same
    });

    it('try to move an Added Fund to a different Collective profile under different host', async () => {
      // Init data
      const paymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.HOST,
      });
      const fakeOrderOptions = { withTransactions: true, withBackerMember: true };
      const order = await fakeOrder({ PaymentMethodId: paymentMethod.id }, fakeOrderOptions);

      const newProfile = await fakeCollective({ name: 'New profile' });

      // Try to move order
      const result = await callMoveOrders([order], rootUser, { fromAccount: newProfile });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        `Moving Added Funds when the current source Account has a different Fiscal Host than the new source Account is not supported.`,
      );
    });

    describe('Added Funds from a hosted Collective', () => {
      let host: Collective, order: FakeOrder;

      beforeEach(async () => {
        host = await fakeActiveHost();
        const sourceCollective = await fakeCollective({ HostCollectiveId: host.id });
        const paymentMethod = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
          type: PAYMENT_METHOD_TYPE.HOST,
        });
        order = await fakeOrder(
          { PaymentMethodId: paymentMethod.id, FromCollectiveId: sourceCollective.id },
          { withTransactions: true, withBackerMember: true },
        );
      });

      it('can be moved to another Collective under the same host', async () => {
        const newProfile = await fakeCollective({ HostCollectiveId: host.id });
        const result = await callMoveOrders([order], rootUser, { fromAccount: newProfile });
        expect(result.errors).to.not.exist;
        expect(result.data.moveOrders[0].fromAccount.legacyId).to.eq(newProfile.id);
      });

      it('cannot be moved to an unhosted User profile', async () => {
        const newProfile = (await fakeUser({}, { name: 'New profile' })).collective!;
        const result = await callMoveOrders([order], rootUser, { fromAccount: newProfile });
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal(
          `Moving Added Funds when the current source Account has a different Fiscal Host than the new source Account is not supported.`,
        );
        await order.reload();
        expect(order.FromCollectiveId).to.not.eq(newProfile.id);
      });
    });

    describe('backer memberships', () => {
      const getBackerMembers = (MemberCollectiveId: number, CollectiveId: number) =>
        models.Member.findAll({
          where: { MemberCollectiveId, CollectiveId, role: MemberRoles.BACKER },
          order: [['id', 'ASC']],
        });

      const fakeOrderWithPaymentMethod = async (orderData = {}, options = {}) => {
        const paymentMethod = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
        });
        return fakeOrder({ PaymentMethodId: paymentMethod.id, ...orderData }, { withTransactions: true, ...options });
      };

      it('merges into the existing membership when moving to a tier the contributor already backs', async () => {
        const order = await fakeOrderWithPaymentMethod({}, { withBackerMember: true, withTier: true });
        const [sourceMember] = await getBackerMembers(order.FromCollectiveId, order.CollectiveId);
        const existingMember = await models.Member.create({
          MemberCollectiveId: order.FromCollectiveId,
          CollectiveId: order.CollectiveId,
          role: MemberRoles.BACKER,
          TierId: null as unknown as undefined,
          CreatedByUserId: order.CreatedByUserId,
        } as InferCreationAttributes<Member>);

        const result = await callMoveOrders([order], rootUser, { tier: 'custom' });
        expect(result.errors).to.not.exist;

        const members = await getBackerMembers(order.FromCollectiveId, order.CollectiveId);
        expect(members.map(m => m.id)).to.deep.eq([existingMember.id]);
        expect(await models.Member.findByPk(sourceMember.id)).to.be.null;

        const migrationLog = (await models.MigrationLog.findOne({ where: { type: 'MOVE_ORDERS' } }))!;
        expect((migrationLog.data as MoveOrdersMigrationData)['members']).to.deep.eq([existingMember.id]);
        expect((migrationLog.data as MoveOrdersMigrationData)['removedMembers']).to.deep.eq([sourceMember.id]);
        expect((migrationLog.data as MoveOrdersMigrationData)['createdMembers']).to.deep.eq([]);
      });

      it('merges into the existing membership when moving to an account that already backs the tier', async () => {
        const order = await fakeOrderWithPaymentMethod({}, { withBackerMember: true, withTier: true });
        const [sourceMember] = await getBackerMembers(order.FromCollectiveId, order.CollectiveId);
        const newProfile = (await fakeUser()).collective!;
        const existingMember = await models.Member.create({
          MemberCollectiveId: newProfile.id,
          CollectiveId: order.CollectiveId,
          role: MemberRoles.BACKER,
          TierId: order.TierId,
          CreatedByUserId: order.CreatedByUserId,
        } as InferCreationAttributes<Member>);

        const result = await callMoveOrders([order], rootUser, { fromAccount: newProfile });
        expect(result.errors).to.not.exist;

        expect(await getBackerMembers(order.FromCollectiveId, order.CollectiveId)).to.be.empty;
        const members = await getBackerMembers(newProfile.id, order.CollectiveId);
        expect(members.map(m => m.id)).to.deep.eq([existingMember.id]);

        const migrationLog = (await models.MigrationLog.findOne({ where: { type: 'MOVE_ORDERS' } }))!;
        expect((migrationLog.data as MoveOrdersMigrationData)['members']).to.deep.eq([existingMember.id]);
        expect((migrationLog.data as MoveOrdersMigrationData)['removedMembers']).to.deep.eq([sourceMember.id]);
      });

      it('keeps the source membership when contributions that are not moved still rely on it', async () => {
        const order = await fakeOrderWithPaymentMethod({}, { withBackerMember: true, withTier: true });
        const [sourceMember] = await getBackerMembers(order.FromCollectiveId, order.CollectiveId);
        // Another contribution from the same account on the same tier, not moved
        await fakeOrderWithPaymentMethod({
          CreatedByUserId: order.CreatedByUserId,
          FromCollectiveId: order.FromCollectiveId,
          CollectiveId: order.CollectiveId,
          TierId: order.TierId,
          status: OrderStatuses.PAID,
        });
        const newProfile = (await fakeUser()).collective!;

        const result = await callMoveOrders([order], rootUser, { fromAccount: newProfile });
        expect(result.errors).to.not.exist;

        const sourceMembers = await getBackerMembers(order.FromCollectiveId, order.CollectiveId);
        expect(sourceMembers.map(m => m.id)).to.deep.eq([sourceMember.id]);
        expect(sourceMembers[0].TierId).to.eq(order.TierId);

        const newMembers = await getBackerMembers(newProfile.id, order.CollectiveId);
        expect(newMembers).to.have.length(1);
        expect(newMembers[0].TierId).to.eq(order.TierId);
        expect(newMembers[0].since.getTime()).to.eq(sourceMember.since.getTime());

        const migrationLog = (await models.MigrationLog.findOne({ where: { type: 'MOVE_ORDERS' } }))!;
        expect((migrationLog.data as MoveOrdersMigrationData)['members']).to.deep.eq([newMembers[0].id]);
        expect((migrationLog.data as MoveOrdersMigrationData)['createdMembers']).to.deep.eq([newMembers[0].id]);
        expect((migrationLog.data as MoveOrdersMigrationData)['removedMembers']).to.deep.eq([]);
      });

      it('merges several moved contributions into a single membership', async () => {
        const order1 = await fakeOrderWithPaymentMethod({}, { withBackerMember: true, withTier: true });
        const order2 = await fakeOrderWithPaymentMethod(
          {
            CreatedByUserId: order1.CreatedByUserId,
            FromCollectiveId: order1.FromCollectiveId,
            CollectiveId: order1.CollectiveId,
          },
          { withBackerMember: true },
        );
        expect(await getBackerMembers(order1.FromCollectiveId, order1.CollectiveId)).to.have.length(2);
        const newProfile = (await fakeUser()).collective!;

        const result = await callMoveOrders([order1, order2], rootUser, { fromAccount: newProfile, tier: 'custom' });
        expect(result.errors).to.not.exist;

        expect(await getBackerMembers(order1.FromCollectiveId, order1.CollectiveId)).to.be.empty;
        const members = await getBackerMembers(newProfile.id, order1.CollectiveId);
        expect(members).to.have.length(1);
        expect(members[0].TierId).to.be.null;
      });

      it('does not create a membership when the contribution had none', async () => {
        const order = await fakeOrderWithPaymentMethod({}, { withTier: true });
        const newProfile = (await fakeUser()).collective!;

        const result = await callMoveOrders([order], rootUser, { fromAccount: newProfile });
        expect(result.errors).to.not.exist;
        expect(await getBackerMembers(newProfile.id, order.CollectiveId)).to.be.empty;
      });
    });
  });

  describe('Other mutations', () => {
    // This file and `OrderMutations.test.ts` were implemented at the same time. We are merging the files,
    // but these tests would need to be reconciliated before we can put them in the same
    // `describe` than `createOrder`

    let adminUser,
      user: User,
      randomUser: User,
      collective: Collective,
      order: FakeOrder,
      order2: FakeOrder,
      paymentMethod: PaymentMethod,
      paymentMethod2: PaymentMethod,
      fixedTier: Tier,
      fixedMonthlyTier: Tier,
      fixedYearlyTier: Tier,
      flexibleTier: Tier,
      host: undefined | Collective,
      hostAdminUser: User;

    before(async () => {
      await resetTestDB();
      await fakeHost({ id: PlatformConstants.PlatformCollectiveId, slug: randStr('platform-') });
      adminUser = await fakeUser();
      user = await fakeUser();
      randomUser = await fakeUser();
      hostAdminUser = await fakeUser();
      collective = await fakeCollective();
      host = collective.host;
      await fakeConnectedAccount({
        service: 'stripe',
        username: 'host_stripe_account',
        CollectiveId: host!.id,
      });
      order = await fakeOrder(
        {
          CreatedByUserId: user.id,
          FromCollectiveId: user.CollectiveId,
          CollectiveId: collective.id,
          status: OrderStatuses.ACTIVE,
        },
        {
          withSubscription: true,
        },
      );
      order2 = await fakeOrder(
        {
          CreatedByUserId: user.id,
          FromCollectiveId: user.CollectiveId,
          CollectiveId: collective.id,
          status: OrderStatuses.ACTIVE,
        },
        {
          withSubscription: true,
        },
      );
      paymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        data: {
          expMonth: 11,
          expYear: 2025,
        },
        CollectiveId: user.CollectiveId,
        token: 'tok_5B5j8xDjPFcHOcTm3ogdnq0K',
      });
      paymentMethod2 = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        data: {
          expMonth: 11,
          expYear: 2025,
        },
        CollectiveId: randomUser.CollectiveId,
        token: 'tok_5B5j8xDjPFcHOcTm3ogdnq0K',
      });
      fixedTier = await fakeTier({
        CollectiveId: collective.id,
        amount: 7300,
        amountType: 'FIXED',
      });
      fixedMonthlyTier = await fakeTier({
        CollectiveId: collective.id,
        amount: 7700,
        amountType: 'FIXED',
        interval: 'month',
        name: 'Monthly Contribution',
      });
      fixedYearlyTier = await fakeTier({
        CollectiveId: collective.id,
        amount: 8800,
        amountType: 'FIXED',
        interval: 'year',
        name: 'Yearly Contribution',
      });
      flexibleTier = await fakeTier({
        CollectiveId: collective.id,
        minimumAmount: 500,
        amount: 500,
        presets: [500, 750, 1000],
        amountType: 'FLEXIBLE',
        name: 'Flexible Contribution',
      });
      await collective.addUserWithRole(adminUser, roles.ADMIN);
      await host!.addUserWithRole(hostAdminUser, roles.ADMIN);
      await hostAdminUser.populateRoles();
    });

    describe('cancelOrder', () => {
      let cancelOrderSandbox: SinonSandbox, sendEmailSpy: SinonSpy;

      before(() => {
        cancelOrderSandbox = createSandbox();
        sendEmailSpy = cancelOrderSandbox.spy(emailLib, 'send');
      });

      after(() => cancelOrderSandbox.restore());

      it('must be authenticated', async () => {
        const result = await graphqlQueryV2(cancelRecurringContributionMutation, {
          order: { id: idEncode(order.id, 'order') },
        });
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.equal('Unauthorized');
      });

      it('must be user who created the order', async () => {
        const result = await graphqlQueryV2(
          cancelRecurringContributionMutation,
          {
            order: { id: idEncode(order.id, 'order') },
          },
          randomUser,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/You don't have permission to cancel this recurring contribution/);
      });

      it('rejects host-only options for non-host admins', async () => {
        const result = await graphqlQueryV2(
          cancelRecurringContributionAsHostMutation,
          {
            order: { id: idEncode(order.id, 'order') },
            removeAsContributor: true,
            messageForContributor: 'A note from the host',
          },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/Only host admins can use these options/);
      });

      it('allows host admins to cancel and remove the contributor', async () => {
        const hostOrder = await fakeOrder(
          {
            CreatedByUserId: user.id,
            FromCollectiveId: user.CollectiveId,
            CollectiveId: collective.id,
            status: OrderStatuses.ACTIVE,
          },
          { withSubscription: true },
        );
        await models.Member.create({
          CollectiveId: collective.id,
          MemberCollectiveId: user.CollectiveId,
          role: MemberRoles.BACKER,
          CreatedByUserId: user.id,
        } as InferCreationAttributes<Member>);

        sendEmailSpy.resetHistory();

        const messageForContributor = 'We are ending this recurring contribution.';
        const result = await graphqlQueryV2(
          cancelRecurringContributionAsHostMutation,
          {
            order: { id: idEncode(hostOrder.id, 'order') },
            removeAsContributor: true,
            messageForContributor,
          },
          hostAdminUser,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.cancelOrder.status).to.eq('CANCELLED');

        const membership = await models.Member.findOne({
          where: {
            CollectiveId: collective.id,
            MemberCollectiveId: user.CollectiveId,
            role: MemberRoles.BACKER,
          },
        });
        expect(membership).to.not.exist;

        const cancelActivity = (await models.Activity.findOne({
          where: { type: activities.SUBSCRIPTION_CANCELED, OrderId: hostOrder.id },
        }))!;
        expect(cancelActivity.data.messageSource).to.equal('HOST');
        expect(cancelActivity.data.messageForContributors).to.equal(messageForContributor);
        expect(cancelActivity.data.hostAction).to.deep.equal({
          cancel: true,
          refund: false,
          removeAsContributor: true,
        });

        const removeActivity = (await models.Activity.findOne({
          where: { type: activities.CONTRIBUTOR_REMOVED_BY_HOST, OrderId: hostOrder.id },
        }))!;
        expect(removeActivity).to.exist;
        expect(removeActivity.data.hostAction).to.deep.equal({
          cancel: true,
          refund: false,
          removeAsContributor: true,
        });

        // Only the cancel email should reach the contributor: the
        // contributor-removed activity has no email template and is recorded
        // for the timeline / webhooks only.
        await waitForCondition(() => sendEmailSpy.calledWith('subscription.canceled'));
        expect(sendEmailSpy.calledWith('subscription.canceled')).to.be.true;
      });

      it('cancels the order', async () => {
        const result = await graphqlQueryV2(
          cancelRecurringContributionMutation,
          {
            order: { id: idEncode(order.id, 'order') },
          },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.cancelOrder.status).to.eq('CANCELLED');
      });

      it('does not let the batch cron reactivate a PAUSED PayPal order cancelled while waiting for reactivation', async () => {
        const paypalRequestStub = cancelOrderSandbox.stub(PaypalAPI, 'paypalRequest').resolves();
        const paypalHost = await fakeHost();
        await fakeConnectedAccount({
          service: 'paypal',
          clientId: randStr(),
          token: randStr(),
          CollectiveId: paypalHost.id,
        });
        const paypalCollective = await fakeCollective({ HostCollectiveId: paypalHost.id, approvedAt: new Date() });
        const paypalSubscriptionId = randStr();
        const paypalPaymentMethod = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.PAYPAL,
          type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
          token: paypalSubscriptionId,
          CollectiveId: user.CollectiveId,
        });
        const pausedOrder = await fakeOrder(
          {
            CollectiveId: paypalCollective.id,
            FromCollectiveId: user.CollectiveId,
            CreatedByUserId: user.id,
            interval: 'month',
            status: OrderStatuses.PAUSED,
            totalAmount: 1000,
            subscription: { paypalSubscriptionId, isActive: false, isManagedExternally: true },
            PaymentMethodId: paypalPaymentMethod.id,
            data: { pausedBy: 'HOST', pausedByFreezeOfHostId: paypalHost.id },
          },
          { withTier: true, withSubscription: true, withTransactions: true },
        );

        // Host resumes the paused contributions: the reactivation is scheduled for the batch cron
        await models.Order.resumePausedSubscriptions(paypalCollective.id, paypalHost.id, { messageSource: 'HOST' });
        await pausedOrder.reload();
        expect(pausedOrder.data.needsAsyncReactivation).to.be.true;

        // Contributor cancels before the cron runs
        const result = await graphqlQueryV2(
          cancelRecurringContributionMutation,
          { order: { id: idEncode(pausedOrder.id, 'order') } },
          user,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.cancelOrder.status).to.eq('CANCELLED');

        await pausedOrder.reload();
        expect(pausedOrder.data.needsAsyncReactivation).to.not.exist;

        await runBatchSubscriptionsUpdateCron();
        await pausedOrder.reload();
        const subscription = (await models.Subscription.findByPk(pausedOrder.SubscriptionId))!;
        expect(paypalRequestStub.getCalls().map(call => call.args[0])).to.not.include(
          `billing/subscriptions/${paypalSubscriptionId}/activate`,
        );
        expect(pausedOrder.status).to.eq(OrderStatuses.CANCELLED);
        expect(subscription.isActive).to.be.false;
        paypalRequestStub.restore();
      });

      describe('for a paused PayPal contribution', () => {
        let paypalHost: Collective, paypalCollective: Collective, pausedOrder: FakeOrder;
        let paypalSubscriptionId: string, paypalRequestStub: SinonStub;

        beforeEach(async () => {
          paypalSubscriptionId = randStr('I-');
          paypalRequestStub = cancelOrderSandbox.stub(PaypalAPI, 'paypalRequest').resolves();
          paypalHost = await fakeHost();
          paypalCollective = await fakeCollective({ HostCollectiveId: paypalHost.id });
          pausedOrder = await fakeOrder(
            {
              CollectiveId: paypalCollective.id,
              FromCollectiveId: user.CollectiveId,
              CreatedByUserId: user.id,
              interval: 'month',
              status: OrderStatuses.PAUSED,
              subscription: { paypalSubscriptionId, isActive: false, isManagedExternally: true },
            },
            { withSubscription: true, withTransactions: true },
          );
        });

        afterEach(() => paypalRequestStub.restore());

        const cancel = async () => {
          const variables = { order: { id: idEncode(pausedOrder.id, 'order') } };
          const result = await graphqlQueryV2(cancelRecurringContributionMutation, variables, user);
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.cancelOrder.status).to.eq('CANCELLED');
        };

        it('cancels the subscription on the PayPal account of the host that was charging it', async () => {
          await fakeConnectedAccount({
            service: 'paypal',
            clientId: randStr(),
            token: randStr(),
            CollectiveId: paypalHost.id,
          });
          await paypalCollective.update({ HostCollectiveId: (await fakeHost()).id }); // Moved to another host since
          await cancel();

          expect(paypalRequestStub).to.have.been.calledOnce;
          const [path, , requestHost] = paypalRequestStub.firstCall.args;
          expect(path).to.eq(`billing/subscriptions/${paypalSubscriptionId}/cancel`);
          expect(requestHost.id).to.eq(paypalHost.id);
        });

        it('cancels the contribution when the host is not connected to PayPal anymore', async () => {
          await cancel();
          expect(paypalRequestStub).to.not.have.been.called;
        });

        it('cancels the contribution when the host has connected another PayPal account', async () => {
          const connectedAccount = { service: 'paypal', clientId: randStr(), token: randStr() };
          await fakeConnectedAccount({ ...connectedAccount, CollectiveId: paypalHost.id });
          paypalRequestStub.rejects(Object.assign(new Error('Not found'), { metadata: { status: 404 } }));
          await cancel();
          expect(paypalRequestStub).to.have.been.calledOnce;
        });

        it('does not cancel the contribution when PayPal is not available', async () => {
          const connectedAccount = { service: 'paypal', clientId: randStr(), token: randStr() };
          await fakeConnectedAccount({ ...connectedAccount, CollectiveId: paypalHost.id });
          paypalRequestStub.rejects(Object.assign(new Error('Server error'), { metadata: { status: 500 } }));
          const variables = { order: { id: idEncode(pausedOrder.id, 'order') } };
          const result = await graphqlQueryV2(cancelRecurringContributionMutation, variables, user);
          expect(result.errors?.[0].message).to.equal('Server error');
          await pausedOrder.reload();
          expect(pausedOrder.status).to.equal(OrderStatuses.PAUSED);
        });
      });

      it('cannot cancel an already cancelled order', async () => {
        const result = await graphqlQueryV2(
          cancelRecurringContributionMutation,
          {
            order: { id: idEncode(order.id, 'order') },
          },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/Recurring contribution already canceled/);
      });
    });

    describe('updateOrder', () => {
      it('must be authenticated', async () => {
        const result = await graphqlQueryV2(updateOrderMutation, {
          order: { id: idEncode(order2.id, 'order') },
        });
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.equal('Unauthorized');
      });

      it('must be user who created the order', async () => {
        const result = await graphqlQueryV2(
          updateOrderMutation,
          {
            order: { id: idEncode(order2.id, 'order') },
            amount: {
              value: 1000 / 100, // $10.00
            },
            tier: null, // null or named tier
          },
          randomUser,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/You don't have permission to update this order/);
      });

      it('cannot update an already cancelled order', async () => {
        const result = await graphqlQueryV2(
          updateOrderMutation,
          {
            order: { id: idEncode(order.id, 'order') },
          },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/Order must be active to be updated/);
      });

      it('accepts an order referenced by its legacyId', async () => {
        const result = await graphqlQueryV2(updateOrderMutation, { order: { legacyId: order.id } }, user);

        // The order was found: the error is about its state
        expect(result.errors![0].message).to.match(/Order must be active to be updated/);
      });

      it('cannot update an order with a payment method they do not own', async () => {
        const result = await graphqlQueryV2(
          updateOrderMutation,
          {
            order: { id: idEncode(order2.id, 'order') },
            paymentMethod: {
              id: idEncode(paymentMethod2.id, 'paymentMethod'),
            },
          },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/You don't have permission to use this payment method/);
      });

      it('cannot change the amount of an order whose payment method they can no longer use', async () => {
        const organization = await fakeOrganization({ admin: user });
        const paymentMethodOfOrganization = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
          CollectiveId: organization.id,
          saved: true,
        });
        const order = await fakeOrder(
          {
            CreatedByUserId: user.id,
            FromCollectiveId: user.CollectiveId,
            CollectiveId: collective.id,
            PaymentMethodId: paymentMethodOfOrganization.id,
            status: OrderStatuses.ACTIVE,
            totalAmount: 1000,
          },
          { withSubscription: true },
        );
        const updateOrder = (params: Record<string, unknown>) =>
          graphqlQueryV2(updateOrderMutation, { order: { id: idEncode(order.id, 'order') }, ...params }, user);

        const result = await updateOrder({ amount: { value: 20 }, tier: null });
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        // The user is not an admin of the organization anymore
        await models.Member.destroy({
          where: { CollectiveId: organization.id, MemberCollectiveId: user.CollectiveId, role: roles.ADMIN },
        });
        for (const params of [{ amount: { value: 30 }, tier: null }, { platformTipAmount: { value: 5 } }]) {
          const result = await updateOrder(params);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal("You don't have permission to use this payment method");
        }
        await order.reload();
        expect(order.totalAmount).to.eq(2000);

        // They can still use a payment method of their own, then change the amount
        const newPaymentMethodResult = await updateOrder({
          paymentMethod: { id: idEncode(paymentMethod.id, 'paymentMethod') },
        });
        newPaymentMethodResult.errors && console.error(newPaymentMethodResult.errors);
        expect(newPaymentMethodResult.errors).to.not.exist;
        const newAmountResult = await updateOrder({ amount: { value: 30 }, tier: null });
        newAmountResult.errors && console.error(newAmountResult.errors);
        expect(newAmountResult.errors).to.not.exist;
        expect(newAmountResult.data.updateOrder.amount.value).to.eq(30);
      });

      it('can change the amount of an order paid with the card of an account that they host', async () => {
        const hostedAccount = await fakeCollective({ HostCollectiveId: (await fakeActiveHost({ admin: user })).id });
        const paymentMethodOfHostedAccount = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
          CollectiveId: hostedAccount.id,
          saved: true,
        });
        const order = await fakeOrder(
          {
            CreatedByUserId: user.id,
            FromCollectiveId: user.CollectiveId,
            CollectiveId: collective.id,
            PaymentMethodId: paymentMethodOfHostedAccount.id,
            status: OrderStatuses.ACTIVE,
            totalAmount: 1000,
          },
          { withSubscription: true },
        );

        const result = await graphqlQueryV2(
          updateOrderMutation,
          { order: { id: idEncode(order.id, 'order') }, amount: { value: 20 }, tier: null },
          user,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.updateOrder.amount.value).to.eq(20);
      });

      it('cannot update an order with a payment method not valid for the host', async () => {
        const host = await fakeActiveHost();
        await fakeConnectedAccount({
          service: 'stripe',
          username: 'valid_stripe_account',
          CollectiveId: host.id,
        });
        const collective = await fakeCollective({
          HostCollectiveId: host.id,
        });
        const order = await fakeOrder(
          {
            CreatedByUserId: user.id,
            FromCollectiveId: user.CollectiveId,
            CollectiveId: collective.id,
            status: OrderStatuses.ACTIVE,
          },
          {
            withSubscription: true,
          },
        );

        const paymentMethod = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
          data: {
            expMonth: 11,
            expYear: 2025,
            stripeAccount: 'invalid_stripe_account',
          },
          CollectiveId: user.CollectiveId,
        });

        const result = await graphqlQueryV2(
          updateOrderMutation,
          {
            order: { id: idEncode(order.id, 'order') },
            paymentMethod: {
              id: idEncode(paymentMethod.id, 'paymentMethod'),
            },
          },
          user,
        );
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/This payment method is not valid for the order host/);
      });

      it('cannot update an order with an amount that does not match the fixed tier', async () => {
        const result = await graphqlQueryV2(
          updateOrderMutation,
          {
            order: { id: idEncode(order2.id, 'order') },
            amount: { value: 1000 / 100 },
            tier: { legacyId: fixedTier.id }, // null or named tier
          },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/This tier uses a fixed amount/);
      });

      it('cannot update an order with an amount less than the tier minimum', async () => {
        const result = await graphqlQueryV2(
          updateOrderMutation,
          {
            order: { id: idEncode(order2.id, 'order') },
            amount: {
              value: 200 / 100, // $2.00
            },
            tier: { legacyId: flexibleTier.id },
          },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/below minimum tier value/);
      });

      it('updates the order payment method', async () => {
        const result = await graphqlQueryV2(
          updateOrderMutation,
          {
            order: { id: idEncode(order2.id, 'order') },
            paymentMethod: {
              id: idEncode(paymentMethod.id, 'paymentMethod'),
            },
          },
          user,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.updateOrder.paymentMethod.id).to.eq(idEncode(paymentMethod.id, 'paymentMethod'));
      });

      it('cannot update a collective balance recurring contribution to a credit card', async () => {
        const host = await fakeActiveHost();
        const fromCollective = await fakeCollective({ HostCollectiveId: host.id });
        const toCollective = await fakeCollective({ HostCollectiveId: host.id });
        const collectiveAdmin = await fakeUser();
        await fromCollective.addUserWithRole(collectiveAdmin, roles.ADMIN);

        const collectiveBalancePaymentMethod = (await models.PaymentMethod.findOne({
          where: { type: PAYMENT_METHOD_TYPE.COLLECTIVE, CollectiveId: fromCollective.id },
        }))!;

        const collectiveOrder = await fakeOrder(
          {
            CreatedByUserId: collectiveAdmin.id,
            FromCollectiveId: fromCollective.id,
            CollectiveId: toCollective.id,
            PaymentMethodId: collectiveBalancePaymentMethod.id,
            status: OrderStatuses.ACTIVE,
            totalAmount: 1000,
          },
          { withSubscription: true },
        );

        const creditCardPaymentMethod = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
          data: { expMonth: 11, expYear: 2025 },
          CollectiveId: collectiveAdmin.CollectiveId,
        });

        const result = await graphqlQueryV2(
          updateOrderMutation,
          {
            order: { id: idEncode(collectiveOrder.id, 'order') },
            paymentMethod: { id: idEncode(creditCardPaymentMethod.id, 'paymentMethod') },
          },
          collectiveAdmin,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/Changing the payment method is not allowed/i);
      });

      it('does not update the amount of a collective balance recurring contribution when switching to PayPal is rejected', async () => {
        const host = await fakeActiveHost();
        const fromCollective = await fakeCollective({ HostCollectiveId: host.id });
        const toCollective = await fakeCollective({ HostCollectiveId: host.id });
        const collectiveAdmin = await fakeUser();
        await fromCollective.addUserWithRole(collectiveAdmin, roles.ADMIN);

        const collectiveBalancePaymentMethod = (await models.PaymentMethod.findOne({
          where: { type: PAYMENT_METHOD_TYPE.COLLECTIVE, CollectiveId: fromCollective.id },
        }))!;

        const collectiveOrder = await fakeOrder(
          {
            CreatedByUserId: collectiveAdmin.id,
            FromCollectiveId: fromCollective.id,
            CollectiveId: toCollective.id,
            PaymentMethodId: collectiveBalancePaymentMethod.id,
            status: OrderStatuses.ACTIVE,
            totalAmount: 1000,
            platformTipAmount: 0,
            currency: 'USD',
            TierId: null as unknown as undefined,
          },
          { withSubscription: true },
        );

        const result = await graphqlQueryV2(
          updateOrderMutation,
          {
            order: { id: idEncode(collectiveOrder.id, 'order') },
            amount: { valueInCents: 5000, currency: 'USD' },
            paypalSubscriptionId: 'I-XXXXXXXXXXXX',
          },
          collectiveAdmin,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/Changing the payment method is not allowed/i);
        await collectiveOrder.reload();
        expect(collectiveOrder.totalAmount).to.eq(1000);
      });

      it('accepts publicId in PaymentMethodReferenceInput', async () => {
        const publicId = `pm_${paymentMethod.id}`;
        await paymentMethod.update({ publicId } as Parameters<PaymentMethod['update']>[0]);
        await order2.update({ publicId: `${EntityShortIdPrefix.Order}_${order2.id}` } as Parameters<
          FakeOrder['update']
        >[0]);

        const result = await graphqlQueryV2(
          updateOrderMutation,
          {
            order: { id: order2.publicId },
            paymentMethod: {
              id: publicId,
            },
          },
          user,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.updateOrder.paymentMethod.id).to.eq(idEncode(paymentMethod.id, 'paymentMethod'));
      });

      it('updates the order tier and amount', async () => {
        const result = await graphqlQueryV2(
          updateOrderMutation,
          {
            order: { id: idEncode(order2.id, 'order') },
            amount: {
              value: 7300 / 100,
            },
            tier: { legacyId: fixedTier.id },
          },
          user,
        );

        expect(result.errors).to.not.exist;
        expect(result.data.updateOrder.amount.value).to.eq(73);
        // Nothing was paid for this tier yet: it applies on the next successful charge
        expect(result.data.updateOrder.tier).to.be.null;
        expect(result.data.updateOrder.pendingTierChange.tier.name).to.eq(fixedTier.name);
      });

      it('when changing the amount, the tax amount is updated too', async () => {
        const orderWithTaxes = await fakeOrder(
          {
            CreatedByUserId: user.id,
            FromCollectiveId: user.CollectiveId,
            CollectiveId: collective.id,
            status: OrderStatuses.ACTIVE,
            totalAmount: 1300,
            taxAmount: 200,
            platformTipAmount: 100,
            currency: 'USD',
            data: { tax: { id: 'VAT', percentage: 20 } },
          },
          {
            withSubscription: true,
          },
        );

        const result = await graphqlQueryV2(
          updateOrderMutation,
          {
            order: { id: idEncode(orderWithTaxes.id, 'order') },
            amount: { valueInCents: 2000, currency: 'USD' },
          },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await orderWithTaxes.reload();
        expect(orderWithTaxes.totalAmount).to.eq(2100);
        expect(orderWithTaxes.platformTipAmount).to.eq(100);
        expect(orderWithTaxes.taxAmount).to.eq(333); // 20% VAT on $2000 (tip is not included in the tax calculation)
        expect(orderWithTaxes.totalAmount - orderWithTaxes.taxAmount! - orderWithTaxes.platformTipAmount).to.eq(1667); // Gross amount
      });

      describe('clears stored Stripe paymentIntent when subscription details change', () => {
        const buildOrderWithStalePaymentIntent = (overrides = {}) =>
          fakeOrder(
            {
              CreatedByUserId: user.id,
              FromCollectiveId: user.CollectiveId,
              CollectiveId: collective.id,
              status: OrderStatuses.ACTIVE,
              totalAmount: 1000,
              currency: 'USD',
              data: {
                stripePaymentIntent: { id: 'pi_old', amount: 1000, currency: 'usd' },
                needsConfirmation: true,
              },
              ...overrides,
            },
            { withSubscription: true },
          );

        it('drops data.stripePaymentIntent and data.needsConfirmation when amount changes', async () => {
          const staleOrder = await buildOrderWithStalePaymentIntent();

          const result = await graphqlQueryV2(
            updateOrderMutation,
            {
              order: { id: idEncode(staleOrder.id, 'order') },
              amount: { valueInCents: 5000, currency: 'USD' },
            },
            user,
          );

          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;

          await staleOrder.reload();
          expect(staleOrder.totalAmount).to.eq(5000);
          expect(staleOrder.data?.stripePaymentIntent).to.be.undefined;
          expect(staleOrder.data?.needsConfirmation).to.be.undefined;
        });

        it('keeps data.stripePaymentIntent when the amount is not changing', async () => {
          const staleOrder = await buildOrderWithStalePaymentIntent();
          const originalPaymentIntent = { ...staleOrder.data.stripePaymentIntent };

          const result = await graphqlQueryV2(
            updateOrderMutation,
            {
              order: { id: idEncode(staleOrder.id, 'order') },
              amount: { valueInCents: 1000, currency: 'USD' },
            },
            user,
          );

          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;

          await staleOrder.reload();
          expect(staleOrder.data?.stripePaymentIntent).to.deep.equal(originalPaymentIntent);
          expect(staleOrder.data?.needsConfirmation).to.eq(true);
        });
      });

      it('updates the platform tip amount without changing the contribution amount', async () => {
        const orderWithPlatformTip = await fakeOrder(
          {
            CreatedByUserId: user.id,
            FromCollectiveId: user.CollectiveId,
            CollectiveId: collective.id,
            status: OrderStatuses.ACTIVE,
            totalAmount: 1100,
            platformTipAmount: 100,
            currency: 'USD',
            subscription: {
              amount: 1100,
            },
          },
          {
            withSubscription: true,
          },
        );

        const result = await graphqlQueryV2(
          updateOrderMutation,
          {
            order: { id: idEncode(orderWithPlatformTip.id, 'order') },
            platformTipAmount: { valueInCents: 250, currency: 'USD' },
          },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.updateOrder.amount.value).to.eq(10);
        expect(result.data.updateOrder.platformTipAmount.valueInCents).to.eq(250);

        await orderWithPlatformTip.reload({ include: [{ association: 'Subscription' }] });
        expect(orderWithPlatformTip.totalAmount).to.eq(1250);
        expect(orderWithPlatformTip.platformTipAmount).to.eq(250);
      });

      it('preserves tax calculation when updating the platform tip amount', async () => {
        const orderWithTaxes = await fakeOrder(
          {
            CreatedByUserId: user.id,
            FromCollectiveId: user.CollectiveId,
            CollectiveId: collective.id,
            status: OrderStatuses.ACTIVE,
            totalAmount: 1300,
            taxAmount: 200,
            platformTipAmount: 100,
            currency: 'USD',
            data: { tax: { id: 'VAT', percentage: 20 } },
            subscription: {
              amount: 1300,
            },
          },
          {
            withSubscription: true,
          },
        );

        const result = await graphqlQueryV2(
          updateOrderMutation,
          {
            order: { id: idEncode(orderWithTaxes.id, 'order') },
            platformTipAmount: { valueInCents: 300, currency: 'USD' },
          },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await orderWithTaxes.reload({ include: [{ association: 'Subscription' }] });
        expect(orderWithTaxes.totalAmount).to.eq(1500);
        expect(orderWithTaxes.platformTipAmount).to.eq(300);
        expect(orderWithTaxes.taxAmount).to.eq(200);
      });

      it('recomputes tax when changing the amount and platform tip together', async () => {
        const orderWithTaxes = await fakeOrder(
          {
            CreatedByUserId: user.id,
            FromCollectiveId: user.CollectiveId,
            CollectiveId: collective.id,
            status: OrderStatuses.ACTIVE,
            totalAmount: 1300,
            taxAmount: 200,
            platformTipAmount: 100,
            currency: 'USD',
            data: { tax: { id: 'VAT', percentage: 20 } },
            subscription: {
              amount: 1300,
            },
          },
          {
            withSubscription: true,
          },
        );

        const result = await graphqlQueryV2(
          updateOrderMutation,
          {
            order: { id: idEncode(orderWithTaxes.id, 'order') },
            amount: { valueInCents: 900, currency: 'USD' },
            platformTipAmount: { valueInCents: 400, currency: 'USD' },
          },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await orderWithTaxes.reload({ include: [{ association: 'Subscription' }] });
        expect(orderWithTaxes.totalAmount).to.eq(1300);
        expect(orderWithTaxes.platformTipAmount).to.eq(400);
        expect(orderWithTaxes.taxAmount).to.eq(150); // 20% VAT back-derived from $9.00 charge (gross $7.50)
      });

      it('clears the platform tip amount when set to zero', async () => {
        const orderWithTaxes = await fakeOrder(
          {
            CreatedByUserId: user.id,
            FromCollectiveId: user.CollectiveId,
            CollectiveId: collective.id,
            status: OrderStatuses.ACTIVE,
            totalAmount: 1500,
            taxAmount: 200,
            platformTipAmount: 300,
            currency: 'USD',
            data: { tax: { id: 'VAT', percentage: 20 } },
            subscription: {
              amount: 1500,
            },
          },
          {
            withSubscription: true,
          },
        );

        const result = await graphqlQueryV2(
          updateOrderMutation,
          {
            order: { id: idEncode(orderWithTaxes.id, 'order') },
            platformTipAmount: { valueInCents: 0, currency: 'USD' },
          },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await orderWithTaxes.reload({ include: [{ association: 'Subscription' }] });
        expect(orderWithTaxes.totalAmount).to.eq(1200);
        expect(orderWithTaxes.platformTipAmount).to.eq(0);
        expect(orderWithTaxes.taxAmount).to.eq(200);
      });

      it('rejects a negative platform tip amount', async () => {
        await order2.reload();
        const totalAmountBefore = order2.totalAmount;
        const platformTipAmountBefore = order2.platformTipAmount;
        const result = await graphqlQueryV2(
          updateOrderMutation,
          {
            order: { id: idEncode(order2.id, 'order') },
            platformTipAmount: { valueInCents: -100, currency: order2.currency },
          },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include('Platform tip amount cannot be negative');
        await order2.reload();
        expect(order2.totalAmount).to.eq(totalAmountBefore);
        expect(order2.platformTipAmount).to.eq(platformTipAmountBefore);
      });

      it('rejects amount/tier change for PayPal-managed subscription without paypalSubscriptionId', async () => {
        const paypalPm = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.PAYPAL,
          type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
          token: 'I-PAYPALSUBTEST',
          CollectiveId: user.CollectiveId,
        });
        const paypalOrder = await fakeOrder(
          {
            CreatedByUserId: user.id,
            FromCollectiveId: user.CollectiveId,
            CollectiveId: collective.id,
            status: OrderStatuses.ACTIVE,
            PaymentMethodId: paypalPm.id,
            totalAmount: 5000,
            subscription: {
              isManagedExternally: true,
              isActive: true,
              amount: 5000,
            },
          },
          { withSubscription: true },
        );

        const result = await graphqlQueryV2(
          updateOrderMutation,
          {
            order: { id: idEncode(paypalOrder.id, 'order') },
            amount: { value: 1000 / 100, currency: collective.currency },
            tier: { legacyId: flexibleTier.id },
          },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/PayPal approval flow/);
      });

      describe('update interval', async () => {
        let clock: null | SinonFakeTimers;

        const updateFakeOrder = async (
          nextChargeDate: moment.Moment | Date,
          initialInterval: 'month' | 'year',
          newInterval: 'month' | 'year',
        ) => {
          const order = await fakeOrder(
            {
              interval: initialInterval,
              subscription: {
                nextChargeDate,
                nextPeriodStart: moment(nextChargeDate).startOf(initialInterval).toDate(),
              },
              CreatedByUserId: user.id,
              FromCollectiveId: user.CollectiveId,
              CollectiveId: collective.id,
              status: OrderStatuses.ACTIVE,
            },
            { withSubscription: true },
          );

          const newTier = newInterval === 'month' ? fixedMonthlyTier : fixedYearlyTier;
          const result = await graphqlQueryV2(
            updateOrderMutation,
            {
              order: { id: idEncode(order.id, 'order') },
              amount: { value: newTier.amount / 100 },
              tier: { legacyId: newTier.id },
            },
            user,
          );

          await order.reload();
          return { result, order };
        };

        afterEach(() => {
          if (clock) {
            clock.restore();
            clock = null;
          }
        });

        describe('when charge is due today', () => {
          it('from monthly to yearly', async () => {
            const today = moment(new Date(2022, 0, 1)); // 1st of January 2022
            clock = useFakeTimers({ now: today.toDate(), toFake: ['Date'] }); // Manually setting today's date
            const { result, order } = await updateFakeOrder(today, 'month', 'year');
            expect(result.errors).to.not.exist;
            expect(result.data.updateOrder.pendingTierChange.tier.name).to.eq(fixedYearlyTier.name);

            const subscription = await order.getSubscription();
            expect(subscription.nextChargeDate.toISOString()).to.equal('2022-01-01T00:00:00.000Z');
            expect(subscription.nextPeriodStart.toISOString()).to.equal('2022-01-01T00:00:00.000Z');
          });

          it('from yearly to monthly', async () => {
            const today = moment(new Date(2022, 0, 1)); // 1st of January 2022
            clock = useFakeTimers({ now: today.toDate(), toFake: ['Date'] }); // Manually setting today's date
            const { result, order } = await updateFakeOrder(today, 'year', 'month');
            expect(result.errors).to.not.exist;
            expect(result.data.updateOrder.pendingTierChange.tier.name).to.eq(fixedMonthlyTier.name);

            const subscription = await order.getSubscription();
            expect(subscription.nextChargeDate.toISOString()).to.equal('2022-01-01T00:00:00.000Z');
            expect(subscription.nextPeriodStart.toISOString()).to.equal('2022-01-01T00:00:00.000Z');
          });
        });

        describe('with a recent past charge (keep the existing date)', () => {
          it('from monthly to yearly', async () => {
            const today = moment(new Date(2022, 0, 12)); // 12th of January 2022
            clock = useFakeTimers({ now: today.toDate(), toFake: ['Date'] }); // Manually setting today's date
            const firstOfJanuary = moment(new Date(2022, 0, 1)); // 1st of January 2022
            const { result, order } = await updateFakeOrder(firstOfJanuary, 'month', 'year');
            expect(result.errors).to.not.exist;
            expect(result.data.updateOrder.pendingTierChange.tier.name).to.eq(fixedYearlyTier.name);

            const subscription = await order.getSubscription();
            expect(subscription.nextChargeDate.toISOString()).to.equal('2022-01-01T00:00:00.000Z');
            expect(subscription.nextPeriodStart.toISOString()).to.equal('2022-01-01T00:00:00.000Z');
          });

          it('from yearly to monthly', async () => {
            const today = moment(new Date(2022, 0, 12)); // 12th of January 2022
            clock = useFakeTimers({ now: today.toDate(), toFake: ['Date'] }); // Manually setting today's date
            const firstOfJanuary = moment(new Date(2022, 0, 1)); // 1st of January 2022
            const { result, order } = await updateFakeOrder(firstOfJanuary, 'year', 'month');
            expect(result.errors).to.not.exist;
            expect(result.data.updateOrder.pendingTierChange.tier.name).to.eq(fixedMonthlyTier.name);

            const subscription = await order.getSubscription();
            expect(subscription.nextChargeDate.toISOString()).to.equal('2022-01-01T00:00:00.000Z');
            expect(subscription.nextPeriodStart.toISOString()).to.equal('2022-01-01T00:00:00.000Z');
          });
        });

        describe('with an old dur charge', () => {
          it('from monthly to yearly', async () => {
            const today = moment(new Date(2022, 6, 1)); // 1st of July 2022
            clock = useFakeTimers({ now: today.toDate(), toFake: ['Date'] }); // Manually setting today's date
            const firstOfJanuary = moment(new Date(2022, 0, 1)); // 1st of January 2022
            const { result, order } = await updateFakeOrder(firstOfJanuary, 'month', 'year');
            expect(result.errors).to.not.exist;
            expect(result.data.updateOrder.pendingTierChange.tier.name).to.eq(fixedYearlyTier.name);

            const subscription = await order.getSubscription();
            expect(subscription.nextChargeDate.toISOString()).to.equal('2022-01-01T00:00:00.000Z');
            expect(subscription.nextPeriodStart.toISOString()).to.equal('2022-01-01T00:00:00.000Z');
          });

          it('from yearly to monthly', async () => {
            const today = moment(new Date(2022, 6, 12)); // 12th of July 2022
            clock = useFakeTimers({ now: today.toDate(), toFake: ['Date'] }); // Manually setting today's date
            const firstOfJanuary = moment(new Date(2022, 0, 1)); // 1st of January 2022
            const { result, order } = await updateFakeOrder(firstOfJanuary, 'year', 'month');
            expect(result.errors).to.not.exist;
            expect(result.data.updateOrder.pendingTierChange.tier.name).to.eq(fixedMonthlyTier.name);

            const subscription = await order.getSubscription();
            expect(subscription.nextChargeDate.toISOString()).to.equal('2022-08-01T00:00:00.000Z');
            expect(subscription.nextPeriodStart.toISOString()).to.equal('2022-08-01T00:00:00.000Z');
          });

          it('from yearly to monthly (on the 1st of the month)', async () => {
            const today = moment(new Date(2022, 6, 1)); // 1st of July 2022
            clock = useFakeTimers({ now: today.toDate(), toFake: ['Date'] }); // Manually setting today's date
            const firstOfJanuary = moment(new Date(2022, 0, 1)); // 1st of January 2022
            const { result, order } = await updateFakeOrder(firstOfJanuary, 'year', 'month');
            expect(result.errors).to.not.exist;
            expect(result.data.updateOrder.pendingTierChange.tier.name).to.eq(fixedMonthlyTier.name);

            const subscription = await order.getSubscription();
            expect(subscription.nextChargeDate.toISOString()).to.equal('2022-07-01T00:00:00.000Z');
            expect(subscription.nextPeriodStart.toISOString()).to.equal('2022-07-01T00:00:00.000Z');
          });
        });
      });
    });

    describe('processPendingOrder', () => {
      beforeEach(async () => {
        order = await fakeOrder({
          CreatedByUserId: user.id,
          FromCollectiveId: user.CollectiveId,
          CollectiveId: collective.id,
          status: OrderStatuses.PENDING,
          frequency: 'ONETIME',
          totalAmount: 10000,
          currency: 'USD',
        } as any);
      });

      it('should mark as expired', async () => {
        const result = await graphqlQueryV2(
          processPendingOrderMutation,
          {
            order: {
              id: idEncode(order.id, 'order'),
            },
            action: 'MARK_AS_EXPIRED',
          },
          hostAdminUser,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data).to.have.nested.property('processPendingOrder.status').equal('EXPIRED');
      });

      describe('on a private account', () => {
        let privateHostAdmin, privateCollective, privateCollectiveOrder;

        const markAsExpired = remoteUser =>
          graphqlQueryV2(
            processPendingOrderMutation,
            { order: { id: idEncode(privateCollectiveOrder.id, 'order') }, action: 'MARK_AS_EXPIRED' },
            remoteUser,
          );

        beforeEach(async () => {
          privateHostAdmin = await fakeUser();
          const privateHost = await fakeActiveHost({ isPrivate: true, admin: privateHostAdmin.collective });
          privateCollective = await fakeCollective({
            HostCollectiveId: privateHost.id,
            isPrivate: true,
            approvedAt: new Date(),
          });
          privateCollectiveOrder = await fakeOrder({
            CollectiveId: privateCollective.id,
            status: OrderStatuses.PENDING,
            totalAmount: 10000,
            currency: 'USD',
          });
        });

        it('does not name an archived account that the user cannot see', async () => {
          await privateCollective.update({ deactivatedAt: new Date() });
          const result = await markAsExpired(randomUser);

          expect(result.errors).to.exist;
          expect(result.errors[0].message).to.equal('This account is private. You must be a member to view it.');
        });

        it('names an archived account for people who can see it', async () => {
          await privateCollective.update({ deactivatedAt: new Date() });
          const result = await markAsExpired(privateHostAdmin);

          expect(result.errors).to.exist;
          expect(result.errors[0].message).to.equal(`${privateCollective.name} has been archived`);
        });

        it('can be processed by the admins of the fiscal host', async () => {
          const result = await markAsExpired(privateHostAdmin);

          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.processPendingOrder.status).to.equal('EXPIRED');
        });
      });

      it('rejects marking as paid when the tier does not belong to the destination collective', async () => {
        const foreignCollective = await fakeCollective({
          currency: 'USD',
          HostCollectiveId: collective.HostCollectiveId,
        });
        const foreignTier = await fakeTier({ CollectiveId: foreignCollective.id, currency: 'USD' });
        await order.update({ TierId: foreignTier.id, data: { isPendingContribution: true } });

        const result = await graphqlQueryV2(
          processPendingOrderMutation,
          {
            order: {
              id: idEncode(order.id, 'order'),
            },
            action: 'MARK_AS_PAID',
          },
          hostAdminUser,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal(
          `Tier #${foreignTier.id} is not part of collective #${collective.id}`,
        );
        await order.reload();
        expect(order.status).to.equal(OrderStatuses.PENDING);
      });

      describe('when marking as paid fails', () => {
        const failureSandbox = createSandbox();
        afterEach(() => failureSandbox.restore());

        const prepareEditedMarkAsPaid = async () => {
          await order.update({ platformTipAmount: 0 });
          const transactionsImport = await fakeTransactionsImport({ CollectiveId: host!.id, type: 'CSV' });
          const row = await fakeTransactionsImportRow({
            TransactionsImportId: transactionsImport.id,
            status: 'PENDING',
          });
          const variables = {
            action: 'MARK_AS_PAID',
            order: {
              id: idEncode(order.id, 'order'),
              amount: { valueInCents: 50000, currency: 'USD' },
              platformTip: { valueInCents: 700, currency: 'USD' },
              paymentProcessorFee: { valueInCents: 100, currency: 'USD' },
              hostFeePercent: 7,
              transactionsImportRow: { id: idEncode(row.id, 'transactions-import-row') },
            },
          };
          return { row, variables };
        };

        const expectUnchanged = async (row: Awaited<ReturnType<typeof fakeTransactionsImportRow>>) => {
          await order.reload();
          await row.reload();
          expect(order.status).to.eq(OrderStatuses.PENDING);
          expect(await models.Transaction.count({ where: { OrderId: order.id } })).to.eq(0);
          expect({
            totalAmount: order.totalAmount,
            platformTipAmount: order.platformTipAmount,
            paymentProcessorFee: order.data?.paymentProcessorFee,
            hostFeePercent: order.data?.hostFeePercent,
            rowStatus: row.status,
            rowOrderId: row.OrderId,
          }).to.deep.eq({
            totalAmount: 10000,
            platformTipAmount: 0,
            paymentProcessorFee: undefined,
            hostFeePercent: undefined,
            rowStatus: 'PENDING',
            rowOrderId: null,
          });
        };

        it('leaves the contribution and the import row unchanged when the tier does not belong to the destination collective', async () => {
          const foreignTier = await fakeTier({ currency: 'USD' });
          await order.update({ TierId: foreignTier.id });
          const { row, variables } = await prepareEditedMarkAsPaid();
          const result = await graphqlQueryV2(processPendingOrderMutation, variables, hostAdminUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.match(/is not part of collective/);
          await expectUnchanged(row);
        });

        it('leaves the contribution and the import row unchanged when recording the payment fails', async () => {
          const { row, variables } = await prepareEditedMarkAsPaid();
          failureSandbox.stub(models.Order.prototype, 'markAsPaid').rejects(new Error('markAsPaid failed'));
          const result = await graphqlQueryV2(processPendingOrderMutation, variables, hostAdminUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.match(/markAsPaid failed/);
          await expectUnchanged(row);

          // The same import row can be used again once the error is fixed
          failureSandbox.restore();
          const retry = await graphqlQueryV2(processPendingOrderMutation, variables, hostAdminUser);
          retry.errors && console.error(retry.errors);
          expect(retry.errors).to.not.exist;
          expect(retry.data.processPendingOrder.status).to.eq('PAID');
          await order.reload();
          await row.reload();
          expect(order.totalAmount).to.eq(50700);
          expect(row.OrderId).to.eq(order.id);
        });

        it('keeps the edits and the linked import row when it fails after recording the payment', async () => {
          const { row, variables } = await prepareEditedMarkAsPaid();
          // Called by `executeOrder` after the transactions are created and the order is marked as PAID
          failureSandbox
            .stub(models.Order.prototype, 'getOrCreateMembers')
            .rejects(new Error('getOrCreateMembers failed'));
          const result = await graphqlQueryV2(processPendingOrderMutation, variables, hostAdminUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.match(/getOrCreateMembers failed/);

          await order.reload();
          await row.reload();
          expect(await models.Transaction.count({ where: { OrderId: order.id } })).to.be.above(0);
          expect(order.status).to.eq(OrderStatuses.PAID);
          expect({
            totalAmount: order.totalAmount,
            platformTipAmount: order.platformTipAmount,
            rowStatus: row.status,
            rowOrderId: row.OrderId,
          }).to.deep.eq({
            totalAmount: 50700,
            platformTipAmount: 700,
            rowStatus: 'LINKED',
            rowOrderId: order.id,
          });
        });
      });

      it('should mark as paid', async () => {
        const result = await graphqlQueryV2(
          processPendingOrderMutation,
          {
            order: {
              id: idEncode(order.id, 'order'),
            },
            action: 'MARK_AS_PAID',
          },
          hostAdminUser,
        );

        expect(result.errors).to.not.exist;
        expect(result.data).to.have.nested.property('processPendingOrder.status').equal('PAID');
      });

      it('does not mark a recurring contribution as paid', async () => {
        const subscription = await fakeSubscription({ isActive: false });
        await order.update({ interval: 'month', SubscriptionId: subscription.id, status: OrderStatuses.EXPIRED });
        const result = await graphqlQueryV2(
          processPendingOrderMutation,
          { order: { id: idEncode(order.id, 'order') }, action: 'MARK_AS_PAID' },
          hostAdminUser,
        );

        expect(result.errors?.[0].message).to.eq('Recurring contributions cannot be marked as paid');
        await order.reload();
        expect(order.status).to.equal(OrderStatuses.EXPIRED);
        expect(await models.Transaction.count({ where: { OrderId: order.id } })).to.eq(0);
      });

      describe('when several requests mark the same contribution as paid at the same time', () => {
        const countContributionCredits = () =>
          models.Transaction.count({
            where: { OrderId: order.id, type: TransactionTypes.CREDIT, kind: TransactionKind.CONTRIBUTION },
          });

        it('records the payment only once', async () => {
          const variables = { order: { id: idEncode(order.id, 'order') }, action: 'MARK_AS_PAID' };
          const results = await Promise.all(
            [1, 2, 3].map(() => graphqlQueryV2(processPendingOrderMutation, variables, hostAdminUser)),
          );

          expect(results.filter(result => !result.errors)).to.have.length(1);
          // The other requests wait for the first one, then report the status it left the order in
          results
            .filter(result => result.errors)
            .forEach(result => expect(result.errors![0].message).to.match(/Only pending\/expired contributions/));
          expect(await countContributionCredits()).to.eq(1);

          await order.reload();
          expect(order.status).to.eq(OrderStatuses.PAID);
          expect(order.data?.lockedAt).to.not.exist;
        });

        it('keeps the order amount in line with the recorded payment when the requests edit it', async () => {
          await order.update({ platformTipAmount: 0 });
          const markAsPaidWithAmount = (valueInCents: number) =>
            graphqlQueryV2(
              processPendingOrderMutation,
              {
                action: 'MARK_AS_PAID',
                order: { id: idEncode(order.id, 'order'), amount: { valueInCents, currency: 'USD' } },
              },
              hostAdminUser,
            );

          const results = await Promise.all([markAsPaidWithAmount(20000), markAsPaidWithAmount(30000)]);
          expect(results.filter(result => !result.errors)).to.have.length(1);
          expect(await countContributionCredits()).to.eq(1);

          await order.reload();
          const credit = await models.Transaction.findOne({
            where: { OrderId: order.id, type: TransactionTypes.CREDIT, kind: TransactionKind.CONTRIBUTION },
          });
          expect(credit.amount).to.eq(order.totalAmount);
          expect(order.data?.lockedAt).to.not.exist;
        });

        describe('when marking as paid and as expired at the same time', () => {
          // Fails instead of waiting forever when an expected step does not happen
          const waitFor = async (promise: Promise<void>, step: string) => {
            let timeout: NodeJS.Timeout;
            const timedOut = new Promise<never>((_, reject) => {
              timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${step}`)), 5000);
            });
            try {
              await Promise.race([promise, timedOut]);
            } finally {
              clearTimeout(timeout);
            }
          };

          // Holds the first action inside the order lock until the second request is waiting for that lock
          const runOverlapping = async (firstAction: 'MARK_AS_PAID' | 'MARK_AS_EXPIRED') => {
            const secondAction = firstAction === 'MARK_AS_PAID' ? 'MARK_AS_EXPIRED' : 'MARK_AS_PAID';
            const overlapSandbox = createSandbox();
            let signalFirstEntered: () => void;
            const firstEntered = new Promise<void>(resolve => (signalFirstEntered = resolve));
            let signalSecondWaiting: () => void;
            const secondWaiting = new Promise<void>(resolve => (signalSecondWaiting = resolve));
            let firstRequest: ReturnType<typeof graphqlQueryV2> | undefined;
            try {
              const firstMethod = firstAction === 'MARK_AS_PAID' ? 'markAsPaid' : 'markAsExpired';
              const originalFirstMethod = models.Order.prototype[firstMethod];
              let firstMethodCalls = 0;
              overlapSandbox.stub(models.Order.prototype, firstMethod).callsFake(async function (this: Order, user) {
                if (++firstMethodCalls === 1) {
                  signalFirstEntered();
                  await waitFor(secondWaiting, 'the second request to wait for the lock');
                }
                return originalFirstMethod.call(this, user);
              });

              // The second request calls `lock` once, then again on each retry: a retry means it found the order locked
              const originalLock = models.Order.prototype.lock;
              let lockCalls = 0;
              overlapSandbox.stub(models.Order.prototype, 'lock').callsFake(function (this: Order, ...args) {
                if (++lockCalls === 3) {
                  signalSecondWaiting();
                }
                return originalLock.apply(this, args);
              });

              const orderReference = { id: idEncode(order.id, 'order') };
              firstRequest = graphqlQueryV2(
                processPendingOrderMutation,
                { order: orderReference, action: firstAction },
                hostAdminUser,
              );
              await waitFor(firstEntered, 'the first request to get the lock');
              const secondRequest = graphqlQueryV2(
                processPendingOrderMutation,
                { order: orderReference, action: secondAction },
                hostAdminUser,
              );

              const [first, second] = await Promise.all([firstRequest, secondRequest]);
              return { first, second };
            } finally {
              // Release and settle the first request if a step timed out, before restoring the stubs
              signalSecondWaiting();
              await firstRequest?.catch(() => undefined);
              overlapSandbox.restore();
            }
          };

          const expectPaidOnce = async () => {
            const orderReference = { id: idEncode(order.id, 'order') };
            const again = await graphqlQueryV2(
              processPendingOrderMutation,
              { order: orderReference, action: 'MARK_AS_PAID' },
              hostAdminUser,
            );
            expect(again.errors![0].message).to.match(/Only pending\/expired contributions/);
            await order.reload();
            expect(order.status).to.eq(OrderStatuses.PAID);
            expect(order.data?.lockedAt).to.not.exist;
            expect(await countContributionCredits()).to.eq(1);
          };

          it('does not mark as expired a contribution paid in the meantime', async () => {
            const { first: paid, second: expired } = await runOverlapping('MARK_AS_PAID');
            expect(paid.errors).to.not.exist;
            expect(paid.data.processPendingOrder.status).to.eq('PAID');
            expect(expired.errors![0].message).to.match(/Only pending contributions can be marked as expired/);
            await expectPaidOnce();
          });

          it('can mark as paid a contribution expired in the meantime', async () => {
            const { first: expired, second: paid } = await runOverlapping('MARK_AS_EXPIRED');
            expect(expired.errors).to.not.exist;
            expect(expired.data.processPendingOrder.status).to.eq('EXPIRED');
            expect(paid.errors).to.not.exist;
            expect(paid.data.processPendingOrder.status).to.eq('PAID');
            await expectPaidOnce();
          });
        });

        for (const action of ['MARK_AS_PAID', 'MARK_AS_EXPIRED']) {
          it(`does not ${action} a contribution moved to another host before the request gets the lock`, async () => {
            const otherCollective = await fakeCollective();
            const moveSandbox = createSandbox();
            try {
              // Move the contribution after the request checked the permissions, before it locks the order
              const originalLock = models.Order.prototype.lock;
              const lock = moveSandbox.stub(models.Order.prototype, 'lock').callsFake(async function (
                this: Order,
                ...args
              ) {
                await models.Order.update({ CollectiveId: otherCollective.id }, { where: { id: order.id } });
                return originalLock.apply(this, args);
              });

              const result = await graphqlQueryV2(
                processPendingOrderMutation,
                { order: { id: idEncode(order.id, 'order') }, action },
                hostAdminUser,
              );
              expect(lock.callCount).to.eq(1);
              expect(result.errors![0].message).to.match(/Only host admins can process pending contributions/);
            } finally {
              moveSandbox.restore();
            }

            await order.reload();
            expect(order.status).to.eq(OrderStatuses.PENDING);
            expect(order.data?.lockedAt).to.not.exist;
            expect(await countContributionCredits()).to.eq(0);
          });
        }

        it('can mark the contribution as paid after a request that failed', async () => {
          const failureSandbox = createSandbox();
          try {
            failureSandbox.stub(models.Order.prototype, 'markAsPaid').rejects(new Error('markAsPaid failed'));
            const variables = { order: { id: idEncode(order.id, 'order') }, action: 'MARK_AS_PAID' };
            const failed = await graphqlQueryV2(processPendingOrderMutation, variables, hostAdminUser);
            expect(failed.errors![0].message).to.match(/markAsPaid failed/);
            await order.reload();
            expect(order.data?.lockedAt).to.not.exist;

            failureSandbox.restore();
            const retry = await graphqlQueryV2(processPendingOrderMutation, variables, hostAdminUser);
            expect(retry.errors).to.not.exist;
            expect(retry.data.processPendingOrder.status).to.eq('PAID');
            expect(await countContributionCredits()).to.eq(1);
          } finally {
            failureSandbox.restore();
          }
        });
      });

      describe('pending contributions from hosted accounts', () => {
        const markAsPaid = (pendingOrder: Order, user: User, edits: Record<string, unknown> = {}) =>
          graphqlQueryV2(
            processPendingOrderMutation,
            { order: { id: idEncode(pendingOrder.id, 'order'), ...edits }, action: 'MARK_AS_PAID' },
            user,
          );

        const fakePendingContribution = (FromCollectiveId: number) =>
          fakeOrder({
            CreatedByUserId: hostAdminUser.id,
            FromCollectiveId,
            CollectiveId: collective.id,
            status: OrderStatuses.PENDING,
            frequency: 'ONETIME',
            totalAmount: 10000,
            currency: 'USD',
            data: { isPendingContribution: true },
          } as any);

        it('marks as paid a pending contribution from a user', async () => {
          const pendingOrder = await fakePendingContribution(randomUser.CollectiveId);
          const result = await markAsPaid(pendingOrder, hostAdminUser);
          expect(result.errors).to.not.exist;
          expect(result.data.processPendingOrder.status).to.eq('PAID');
        });

        it('marks as paid a pending contribution from an account of the same host', async () => {
          const source = await fakeCollective({ HostCollectiveId: host!.id, currency: 'USD' });
          const pendingOrder = await fakePendingContribution(source.id);
          const result = await markAsPaid(pendingOrder, hostAdminUser);
          expect(result.errors).to.not.exist;
          expect(result.data.processPendingOrder.status).to.eq('PAID');
        });

        it('only root can mark as paid a pending contribution from an account that moved to another host', async () => {
          const otherHost = await fakeActiveHost({ currency: 'USD' });
          const source = await fakeCollective({ HostCollectiveId: host!.id, currency: 'USD' });
          const pendingOrder = await fakePendingContribution(source.id);
          await source.update({ HostCollectiveId: otherHost.id, approvedAt: new Date() });

          const result = await markAsPaid(pendingOrder, hostAdminUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(
            "You don't have the permission to mark contributions from this account as paid. Please contact support@opencollective.com if you want to enable this.",
          );
          await pendingOrder.reload();
          expect(pendingOrder.status).to.eq(OrderStatuses.PENDING);
          expect(await models.Transaction.count({ where: { OrderId: pendingOrder.id } })).to.eq(0);

          const rootUser = await fakeUser({ data: { isRoot: true } });
          const platform = (await models.Collective.findByPk(PlatformConstants.PlatformCollectiveId))!;
          await platform.addUserWithRole(rootUser, roles.ADMIN);
          await host!.addUserWithRole(rootUser, roles.ADMIN);
          await rootUser.populateRoles();
          const rootResult = await markAsPaid(pendingOrder, rootUser);
          expect(rootResult.errors).to.not.exist;
          expect(rootResult.data.processPendingOrder.status).to.eq('PAID');
        });

        it('does not mark as paid a pending contribution whose account moved to another host before the request gets the lock', async () => {
          const otherHost = await fakeActiveHost({ currency: 'USD' });
          const source = await fakeCollective({ HostCollectiveId: host!.id, currency: 'USD' });
          const pendingOrder = await fakePendingContribution(source.id);
          const moveSandbox = createSandbox();
          try {
            // Move the contributing account after the request loaded it, before it locks the order
            const originalLock = models.Order.prototype.lock;
            const lock = moveSandbox.stub(models.Order.prototype, 'lock').callsFake(async function (
              this: Order,
              ...args
            ) {
              await models.Collective.update(
                { HostCollectiveId: otherHost.id, approvedAt: new Date() },
                { where: { id: source.id } },
              );
              return originalLock.apply(this, args);
            });

            const result = await markAsPaid(pendingOrder, hostAdminUser);
            expect(lock.callCount).to.eq(1);
            expect(result.errors![0].message).to.include(
              "You don't have the permission to mark contributions from this account as paid",
            );
          } finally {
            moveSandbox.restore();
          }

          await pendingOrder.reload();
          expect(pendingOrder.status).to.eq(OrderStatuses.PENDING);
          expect(await models.Transaction.count({ where: { OrderId: pendingOrder.id } })).to.eq(0);
        });

        it('only root can mark as paid a pending contribution from an account the host has not approved', async () => {
          const source = await fakeCollective({ HostCollectiveId: host!.id, currency: 'USD' });
          const pendingOrder = await fakePendingContribution(source.id);
          await source.update({ approvedAt: null as unknown as Date, isActive: false });

          const result = await markAsPaid(pendingOrder, hostAdminUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(
            "You don't have the permission to mark contributions from this account as paid. Please contact support@opencollective.com if you want to enable this.",
          );
          await pendingOrder.reload();
          expect(pendingOrder.status).to.eq(OrderStatuses.PENDING);
        });

        it('only root can mark as paid a contribution created by a host admin from an account hosted elsewhere', async () => {
          const otherHost = await fakeActiveHost({ currency: 'USD' });
          const fund = await fakeCollective({ type: CollectiveType.FUND, HostCollectiveId: otherHost.id });
          const pendingOrder = await fakeOrder({
            CreatedByUserId: hostAdminUser.id,
            FromCollectiveId: fund.id,
            CollectiveId: collective.id,
            status: OrderStatuses.PENDING,
            frequency: 'ONETIME',
            totalAmount: 10000,
            currency: 'USD',
          } as any);

          const result = await markAsPaid(pendingOrder, hostAdminUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.include(
            "You don't have the permission to mark contributions from this account as paid",
          );
          await pendingOrder.reload();
          expect(pendingOrder.status).to.eq(OrderStatuses.PENDING);
          expect(await models.Transaction.count({ where: { OrderId: pendingOrder.id } })).to.eq(0);
        });

        it('lets the host mark as paid a contribution from an organization hosted elsewhere created by a former admin of the organization', async () => {
          const otherHost = await fakeActiveHost({ currency: 'USD' });
          const organization = await fakeCollective({
            type: CollectiveType.ORGANIZATION,
            HostCollectiveId: otherHost.id,
          });
          const formerAdmin = await fakeUser();
          const pendingOrder = await fakeOrder({
            CreatedByUserId: formerAdmin.id,
            FromCollectiveId: organization.id,
            CollectiveId: collective.id,
            status: OrderStatuses.PENDING,
            frequency: 'ONETIME',
            totalAmount: 10000,
            currency: 'USD',
          } as any);

          const result = await markAsPaid(pendingOrder, hostAdminUser);
          expect(result.errors).to.not.exist;
          await pendingOrder.reload();
          expect(pendingOrder.status).to.eq(OrderStatuses.PAID);
        });

        describe('when the contributor is an organization that manages its own money', () => {
          let pendingOrder: Order;

          beforeEach(async () => {
            const organizationAdmin = await fakeUser();
            const organization = await fakeActiveHost({ currency: 'USD', hasHosting: false, admin: organizationAdmin });
            pendingOrder = await fakeOrder({
              CreatedByUserId: organizationAdmin.id,
              FromCollectiveId: organization.id,
              CollectiveId: collective.id,
              status: OrderStatuses.PENDING,
              frequency: 'ONETIME',
              totalAmount: 10000,
              currency: 'USD',
            } as any);
          });

          for (const [name, edits] of Object.entries({
            amount: { amount: { valueInCents: 10001, currency: 'USD' } },
            'platform tip': { platformTip: { valueInCents: 500, currency: 'USD' } },
            tax: { tax: { type: 'VAT', rate: 0.2 } },
          })) {
            it(`does not mark the contribution as paid if a new ${name} raises its total`, async () => {
              const result = await markAsPaid(pendingOrder, hostAdminUser, edits);
              expect(result.errors).to.exist;
              expect(result.errors![0].message).to.eq(
                'The total cannot be higher than the one chosen by this contributor, whose balance is held by another fiscal host',
              );
              await pendingOrder.reload();
              expect(pendingOrder.status).to.eq(OrderStatuses.PENDING);
              expect(pendingOrder.totalAmount).to.eq(10000);
              expect(await models.Transaction.count({ where: { OrderId: pendingOrder.id } })).to.eq(0);
            });
          }

          for (const valueInCents of [10000, 9000]) {
            it(`marks the contribution as paid with ${valueInCents === 10000 ? 'the same' : 'a lower'} amount`, async () => {
              const result = await markAsPaid(pendingOrder, hostAdminUser, {
                amount: { valueInCents, currency: 'USD' },
                paymentProcessorFee: { valueInCents: 100, currency: 'USD' },
              });
              result.errors && console.error(result.errors);
              expect(result.errors).to.not.exist;
              await pendingOrder.reload();
              expect(pendingOrder.status).to.eq(OrderStatuses.PAID);
              expect(pendingOrder.totalAmount).to.eq(valueInCents);
            });
          }

          it('marks the contribution as paid with a higher amount if the host can add funds from all accounts', async () => {
            const previousData = host!.data;
            await host!.update({ data: { ...previousData, allowAddFundsFromAllAccounts: true } });
            try {
              const amount = { valueInCents: 20000, currency: 'USD' };
              const result = await markAsPaid(pendingOrder, hostAdminUser, { amount });
              result.errors && console.error(result.errors);
              expect(result.errors).to.not.exist;
              await pendingOrder.reload();
              expect(pendingOrder.status).to.eq(OrderStatuses.PAID);
              expect(pendingOrder.totalAmount).to.eq(20000);
            } finally {
              await host!.update({ data: previousData });
            }
          });
        });

        for (const type of [CollectiveType.COLLECTIVE, CollectiveType.ORGANIZATION]) {
          it(`only root can mark as paid a pending contribution from a ${type} that left the host`, async () => {
            const source = await fakeCollective({ type, HostCollectiveId: host!.id, currency: 'USD' });
            const pendingOrder = await fakePendingContribution(source.id);
            await source.update({
              HostCollectiveId: null as unknown as number,
              approvedAt: null as unknown as Date,
              isActive: false,
            });

            const result = await markAsPaid(pendingOrder, hostAdminUser);
            expect(result.errors).to.exist;
            expect(result.errors![0].message).to.eq(
              "You don't have the permission to mark contributions from this account as paid. Please contact support@opencollective.com if you want to enable this.",
            );
            await pendingOrder.reload();
            expect(pendingOrder.status).to.eq(OrderStatuses.PENDING);
            expect(await models.Transaction.count({ where: { OrderId: pendingOrder.id } })).to.eq(0);
          });
        }
      });

      it('should stamp the balance accounting category from the manual payment provider when marked as paid', async () => {
        const balanceCategory = await fakeAccountingCategory({
          CollectiveId: collective.HostCollectiveId,
          kind: 'BALANCE_ACCOUNT',
        });
        const provider = await fakeManualPaymentProvider({
          CollectiveId: collective.HostCollectiveId,
          data: { BalanceAccountingCategoryId: balanceCategory.id },
        });
        await order.update({ ManualPaymentProviderId: provider.id });

        const result = await graphqlQueryV2(
          processPendingOrderMutation,
          { order: { id: idEncode(order.id, 'order') }, action: 'MARK_AS_PAID' },
          hostAdminUser,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await order.reload();
        expect(order.BalanceAccountingCategoryId).to.eq(balanceCategory.id);
      });

      it('should stamp the balance accounting category from the import row bank sub-account when marked as paid', async () => {
        const balanceCategory = await fakeAccountingCategory({
          CollectiveId: collective.HostCollectiveId,
          kind: 'BALANCE_ACCOUNT',
        });
        const transactionsImport = await fakeTransactionsImport({
          CollectiveId: collective.HostCollectiveId,
          type: 'PLAID',
          settings: { balanceAccountingCategories: { 'plaid-acc-1': balanceCategory.id } },
        });
        const row = await fakeTransactionsImportRow({
          TransactionsImportId: transactionsImport.id,
          accountId: 'plaid-acc-1',
          status: 'PENDING',
        });

        const result = await graphqlQueryV2(
          processPendingOrderMutation,
          {
            order: {
              id: idEncode(order.id, 'order'),
              transactionsImportRow: { id: idEncode(row.id, 'transactions-import-row') },
            },
            action: 'MARK_AS_PAID',
          },
          hostAdminUser,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await order.reload();
        expect(order.BalanceAccountingCategoryId).to.eq(balanceCategory.id);
        await row.reload();
        expect(row.OrderId).to.eq(order.id);
      });

      it('should mark as paid and update amount details', async () => {
        const result = await graphqlQueryV2(
          processPendingOrderMutation,
          {
            action: 'MARK_AS_PAID',
            order: {
              id: idEncode(order.id, 'order'),
              amount: { valueInCents: 10000, currency: order.currency },
              paymentProcessorFee: { valueInCents: 50, currency: order.currency },
              platformTip: { valueInCents: 100, currency: order.currency },
            },
          },
          hostAdminUser,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data).to.have.nested.property('processPendingOrder.status').equal('PAID');

        await order.reload();
        expect(order).to.have.property('totalAmount').equal(10100);
        expect(order).to.have.property('platformTipAmount').equal(100);

        const transactions = await order.getTransactions({ where: { type: 'CREDIT' } });
        const contribution = transactions.find(t => t.kind === 'CONTRIBUTION');
        expect(contribution).to.have.property('amount').equal(10000);
        expect(contribution).to.have.property('netAmountInCollectiveCurrency').equal(9950);
        expect(contribution).to.have.property('paymentProcessorFeeInHostCurrency').equal(-50);

        const tip = transactions.find(t => t.kind === 'PLATFORM_TIP');
        expect(tip).to.have.property('amount').equal(100);
      });

      it('rejects a payment processor fee that is negative or above the contribution amount', async () => {
        const balanceBefore = await collective.getBalance();
        for (const [valueInCents, message] of [
          [-5000, 'Payment processor fee cannot be negative'],
          [25000, 'Payment processor fee cannot be higher than the contribution amount'],
        ]) {
          const result = await graphqlQueryV2(
            processPendingOrderMutation,
            {
              action: 'MARK_AS_PAID',
              order: {
                id: idEncode(order.id, 'order'),
                paymentProcessorFee: { valueInCents, currency: order.currency },
              },
            },
            hostAdminUser,
          );

          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal(message);
          await order.reload();
          expect(order.status).to.equal(OrderStatuses.PENDING);
        }

        expect(await collective.getBalance()).to.equal(balanceBefore);
      });

      it('rejects a contribution without an amount, the platform tip does not count', async () => {
        const markAsPaid = (edits: Record<string, unknown> = {}) =>
          graphqlQueryV2(
            processPendingOrderMutation,
            { action: 'MARK_AS_PAID', order: { id: idEncode(order.id, 'order'), ...edits } },
            hostAdminUser,
          );
        const expectRejected = async (result: Awaited<ReturnType<typeof markAsPaid>>, totalAmount: number) => {
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal('Amount should be greater than 0');
          await order.reload();
          expect(order.status).to.equal(OrderStatuses.PENDING);
          expect(order.totalAmount).to.equal(totalAmount);
          expect(await models.Transaction.count({ where: { OrderId: order.id } })).to.equal(0);
        };

        const amount = { valueInCents: 0, currency: order.currency };
        const platformTip = { valueInCents: 500, currency: order.currency };
        await expectRejected(await markAsPaid({ amount, platformTip }), 10000);
        await expectRejected(await markAsPaid({ amount }), 10000);

        // Without any change
        await order.update({ totalAmount: 500, platformTipAmount: 500 });
        await expectRejected(await markAsPaid(), 500);
      });

      it('rejects a negative platform tip when marking as paid', async () => {
        const result = await graphqlQueryV2(
          processPendingOrderMutation,
          {
            action: 'MARK_AS_PAID',
            order: {
              id: idEncode(order.id, 'order'),
              amount: { valueInCents: 10000, currency: order.currency },
              platformTip: { valueInCents: -100, currency: order.currency },
            },
          },
          hostAdminUser,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include('Platform tip amount cannot be negative');
        await order.reload();
        expect(order.status).to.equal(OrderStatuses.PENDING);
      });

      it('rejects a negative platform tip edit without an amount change', async () => {
        const result = await graphqlQueryV2(
          processPendingOrderMutation,
          {
            action: 'MARK_AS_PAID',
            order: {
              id: idEncode(order.id, 'order'),
              platformTip: { valueInCents: -50, currency: order.currency },
            },
          },
          hostAdminUser,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include('Platform tip amount cannot be negative');
        await order.reload();
        expect(order.status).to.equal(OrderStatuses.PENDING);
      });

      it('applies the tax to the existing amount when marking as paid with a tax but no amount', async () => {
        const result = await graphqlQueryV2(
          processPendingOrderMutation,
          {
            action: 'MARK_AS_PAID',
            order: {
              id: idEncode(order.id, 'order'),
              tax: { type: 'VAT', rate: 0.2 },
            },
          },
          hostAdminUser,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data).to.have.nested.property('processPendingOrder.status').equal('PAID');

        await order.reload();
        expect(order.taxAmount).to.equal(2000); // 20% VAT on $100
        expect(order.totalAmount).to.equal(12000);
        expect(order.data.tax!.percentage).to.equal(20);
      });

      it('recomputes the stored tax when marking as paid with a new amount but no tax', async () => {
        const orderWithTax = await fakeOrder({
          CreatedByUserId: user.id,
          FromCollectiveId: user.CollectiveId,
          CollectiveId: collective.id,
          status: OrderStatuses.PENDING,
          frequency: 'ONETIME',
          totalAmount: 1100,
          taxAmount: 100,
          currency: 'USD',
          data: { tax: { id: 'VAT', percentage: 10 } },
        } as any);

        const result = await graphqlQueryV2(
          processPendingOrderMutation,
          {
            action: 'MARK_AS_PAID',
            order: {
              id: idEncode(orderWithTax.id, 'order'),
              amount: { valueInCents: 2000, currency: 'USD' },
            },
          },
          hostAdminUser,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        await orderWithTax.reload();
        expect(orderWithTax.taxAmount).to.equal(200); // 10% VAT on $20
        expect(orderWithTax.totalAmount).to.equal(2200);
      });

      it('keeps the contribution amount and adds the new platform tip when only the platform tip changes', async () => {
        await order.update({ totalAmount: 10100, platformTipAmount: 100 });
        const result = await graphqlQueryV2(
          processPendingOrderMutation,
          {
            action: 'MARK_AS_PAID',
            order: {
              id: idEncode(order.id, 'order'),
              platformTip: { valueInCents: 200, currency: order.currency },
            },
          },
          hostAdminUser,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data).to.have.nested.property('processPendingOrder.status').equal('PAID');

        await order.reload();
        expect(order.platformTipAmount).to.equal(200);
        expect(order.totalAmount).to.equal(10200);
      });
    });

    it('should be able to remove platform tips', async () => {
      const orderWithPlatformTip = await fakeOrder({
        CreatedByUserId: user.id,
        FromCollectiveId: user.CollectiveId,
        CollectiveId: collective.id,
        status: OrderStatuses.PENDING,
        frequency: 'ONETIME',
        totalAmount: 10100,
        currency: 'USD',
        platformTipAmount: 100,
      } as any);

      const result = await graphqlQueryV2(
        processPendingOrderMutation,
        {
          action: 'MARK_AS_PAID',
          order: {
            id: idEncode(orderWithPlatformTip.id, 'order'),
            platformTip: { valueInCents: 0, currency: orderWithPlatformTip.currency },
            amount: { valueInCents: 10000, currency: orderWithPlatformTip.currency },
          },
        },
        hostAdminUser,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data).to.have.nested.property('processPendingOrder.status').equal('PAID');

      await orderWithPlatformTip.reload();
      expect(orderWithPlatformTip).to.have.property('totalAmount').equal(10000);
      expect(orderWithPlatformTip).to.have.property('platformTipAmount').equal(0);

      const transactions = await orderWithPlatformTip.getTransactions({ where: { type: 'CREDIT' } });
      const contribution = transactions.find(t => t.kind === 'CONTRIBUTION');
      expect(contribution).to.have.property('amount').equal(10000);
      expect(contribution).to.have.property('netAmountInCollectiveCurrency').equal(10000);

      const tip = transactions.find(t => t.kind === 'PLATFORM_TIP');
      expect(tip).to.be.undefined;
    });
  });
});
