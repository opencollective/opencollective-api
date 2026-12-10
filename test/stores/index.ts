/** @module test/features/support/stores
 *
 * Helpers for interacting with the database models.
 */

/* Test libraries */
import type { CreationAttributes } from 'sequelize';
import { createSandbox } from 'sinon';
import { v4 as uuid } from 'uuid';

import { CollectiveType } from '../../server/constants/collectives';
import { SupportedCurrency } from '../../server/constants/currencies';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../server/constants/paymentMethods';
import MemberRoles from '../../server/constants/roles';
import * as expenses from '../../server/graphql/common/expenses';
import { executeOrder } from '../../server/lib/payments';
import type { Collective, ConnectedAccount, Member, Order, PaymentMethod, User } from '../../server/models';
/* Libraries that create the objects */
import models from '../../server/models';
import { randStr } from '../test-helpers/fake-data';
import * as utils from '../utils';

/** Randomize email since it's a unique key in the database
 *
 * @param {String} email An email address to be randomized.
 * @return {String} the email with a random string attached to it
 *  without making it an invalid address.
 * @example
 * > randEmail('foo@bar.com')
 * 'foo-lh1r2qglj3a@bar.com'
 * > randEmail('foo@bar.com')
 * 'foo-lwfi9uaq9ua@bar.com'
 */
export function randEmail(email = 'test-user@emailprovider.com') {
  const [user, domain] = email.replace(/\s/g, '-').split('@');
  const rand = Math.random().toString(36).substring(2, 15);
  return `${user}-${rand}@${domain}`;
}

/** Returns a random URL. */
export function randUrl(base = 'example.com') {
  return `https://${base}/${uuid()}`;
}

/** Convert string to lower case and swap spaces with dashes */
function slugify(value: string) {
  return value.toLowerCase().replace(/\s/g, '-');
}

/** Create a new user with a collective
 *
 * @param {String} name is the name of the new user. The email created
 *  for the user will be `{name}@oc.com`.
 * @param {Object} data is whatever other data that needs to be passed
 *  to the user's creation. The fields "name", "email" and
 *  "description" can't be overrided.
 * @return {Object} with references for `user` and `userCollective`.
 * @deprecated Prefer the `fake-data` lib: use `fakeUser()`
 */
export async function newUser(
  name?: string,
  data = {},
): Promise<{ user: User; userCollective: Collective } & Record<string, User>> {
  name = name || uuid().split('-')[0];
  const slug = slugify(name);
  const email = randEmail(`${slug}@oc.com`);
  const user = await models.User.createUserWithCollective({
    ...data,
    email,
    slug,
    name,
    description: `A user called ${name}`,
  });
  return { user, userCollective: user.collective, [slug]: user } as { user: User; userCollective: Collective } & Record<
    string,
    User
  >;
}

/**
 * Create a new incognito profile
 */
export async function newIncognitoProfile(user: User | null) {
  if (!user) {
    throw new Error('newIncognitoProfile requires a User');
  }
  if (!user.CollectiveId) {
    throw new Error('newIncognitoProfile requires a User with a UserCollective (user.CollectiveId)');
  }
  const incognitoCollective = await models.Collective.create({
    CreatedByUserId: user.id,
    isIncognito: true,
    type: CollectiveType.USER,
    name: 'incognito',
    slug: 'incognito-agefede29',
  } as CreationAttributes<Collective>);
  await models.Member.create({
    CreatedByUserId: user.id,
    CollectiveId: incognitoCollective.id,
    MemberCollectiveId: user.CollectiveId,
    role: MemberRoles.ADMIN,
  } as CreationAttributes<Member>);
  return incognitoCollective;
}

/**
 * Create a new host and its admin user
 *
 * @param {String} name Name of the host collective
 * @param {String} currency is the currency of the host
 * @param {String} hostFee is the per transaction Host fee
 * @returns {Object} with references for `hostCollective`,
 *  `hostAdmin`.
 */
export async function newHost(
  name: string,
  currency?: SupportedCurrency,
  hostFee?: string | number,
  userData = {},
  hostData: Record<string, unknown> = {},
): Promise<{ hostAdmin: User; hostCollective: Collective } & Record<string, Collective>> {
  // Host Admin
  const slug = slugify(name);
  const hostAdmin = (await newUser(`${name} Admin`, { name: 'host admin', ...userData })).user;
  const hostFeePercent = hostFee ? parseInt(String(hostFee)) : 0;
  const hostCollective = await models.Collective.create({
    name,
    slug,
    currency,
    hostFeePercent,
    CreatedByUserId: hostAdmin.id,
    isActive: true,
    settings: { apply: true },
    hasHosting: true,
    ...hostData,
  } as CreationAttributes<Collective>);
  await hostCollective.addUserWithRole(hostAdmin, 'ADMIN');
  return { hostAdmin, hostCollective, [slug]: hostCollective } as {
    hostAdmin: User;
    hostCollective: Collective;
  } & Record<string, Collective>;
}

/** Create an organization
 *
 * @param {Object} orgData fields to be passed to the new
 *  organization. E.g.: name, slug, etc. These are forwarded to the
 *  model's `.create` method.
 * @param {models.User} adminUser the user that will be set as the
 *  organization's first administrator.
 * @return {models.Collective} the newly created Organization
 *  collective instance.
 */
export async function newOrganization(orgData: Record<string, unknown>, adminUser: User) {
  const organization = await models.Collective.create({
    ...orgData,
    type: CollectiveType.ORGANIZATION,
    isActive: true,
    CreatedByUserId: adminUser.id,
  } as CreationAttributes<Collective>);
  await organization.addUserWithRole(adminUser, MemberRoles.ADMIN);
  return organization;
}

/** Create new a host, a collective and add collective to the host
 *
 * @param {String} name Name of the collective.
 * @param {String} currency is the currency of the collective
 * @param {String} hostCurrency is the currency of the host
 * @param {String} hostFee is the per transaction Host fee
 * @param {models.User} user is an istance of a user that will be the
 *  collective's admin
 * @param {Object} data extra fields to be set when creating the new
 *  collective
 * @returns {Object} with references for `hostCollective`,
 *  `hostAdmin`, and `collective`.
 * @deprecated Prefer the `fake-data` lib: use `fakeCollective()`
 */
export async function newCollectiveWithHost(
  name?: string,
  currency?: SupportedCurrency,
  hostCurrency?: SupportedCurrency,
  hostFee?: string | number,
  user: User | null = null,
  data: Record<string, unknown> = {},
): Promise<{ hostCollective: Collective; hostAdmin: User; collective: Collective } & Record<string, Collective>> {
  name = name || randStr();
  const { hostAdmin, hostCollective } = await newHost(`${name} Host`, hostCurrency, hostFee, { currency });
  const slug = slugify(name);
  const { hostFeePercent } = hostCollective;
  const args: Record<string, unknown> = { ...data, name, slug, currency, hostFeePercent };
  if (user) {
    args['CreatedByUserId'] = user.id;
  }
  const collective = await models.Collective.create(args as CreationAttributes<Collective>);
  await collective.addHost(hostCollective, hostAdmin);
  // We activate the collective
  collective.isActive = true;
  collective.approvedAt = new Date();
  // when adding the host, the collective.currency becomes the currency of the host
  // so if we explicitly want a different currency for the collective, we need to update it again
  if (currency !== hostCurrency) {
    collective.currency = currency!;
  }
  await collective.save();
  if (user) {
    await collective.addUserWithRole(user, 'ADMIN');
  }
  return { hostCollective, hostAdmin, collective, [slug]: collective } as {
    hostCollective: Collective;
    hostAdmin: User;
    collective: Collective;
  } & Record<string, Collective>;
}

/** Create a collective and associate to an existing host.
 *
 * @param {String} name is the name of the collective being created.
 * @param {models.Collective} hostCollective is an already collective
 *  meant to be the host of the collective being created here.
 * @param {models.User} user is an istance of a user that will be the
 *  collective's admin
 * @param {Object} data extra fields to be set when creating the new
 *  collective
 * @return {models.Collective} a newly created collective hosted by
 *  `hostCollective`.
 */
export async function newCollectiveInHost(
  name: string,
  currency: SupportedCurrency,
  hostCollective: Collective,
  user: User | null = null,
  data: Record<string, unknown> = {},
): Promise<{ collective: Collective } & Record<string, Collective>> {
  const slug = slugify(name);
  const { hostFeePercent } = hostCollective;
  const args: Record<string, unknown> = { ...data, name, slug, currency, hostFeePercent };
  if (user) {
    args['CreatedByUserId'] = user.id;
  }
  const collective = await models.Collective.create(args as CreationAttributes<Collective>);
  user = user || (await models.User.createUserWithCollective({ email: randEmail(), name: 'Test' }));
  await collective.addUserWithRole(user, 'ADMIN');
  await collective.addHost(hostCollective, user, { shouldAutomaticallyApprove: true });
  collective.isActive = true;
  await collective.save();
  return { collective, [slug]: collective } as { collective: Collective } & Record<string, Collective>;
}

/** Create a new expense in a collective
 *
 * This is just adds an existing utility to this namespace for
 * consistency.
 * @see {graphql.mutations.expenses.createExpense}.
 *
 * This function uses the `createExpense` mutation to do its
 * job. Which guarantees that expenses created in tests will go
 * through all the same validations as if they were created by users.
 *
 * @param {models.User} user an instance of the User model that will
 *  be used to perform the action of creating the expense.
 * @param {Object} expenseData contains values for the brand new
 *  expense. It especifically waits for the fields `amount`,
 *  `currency`, `description` and `paymentMethod`.
 * @return {models.Expense} newly created expense instance.
 */
type ExpenseData = Record<string, unknown>;

export async function createExpense(user: User, expenseData: ExpenseData) {
  return expenses.createExpense(utils.makeRequest(user), expenseData as Parameters<typeof expenses.createExpense>[1]);
}

export async function createApprovedExpense(user: User, expenseData: ExpenseData) {
  const expense = await createExpense(user, expenseData);
  await expense.update({ status: 'APPROVED' });
  return expense;
}

export async function createPaidExpense(user: User, expenseData: ExpenseData) {
  const expense = await createExpense(user, expenseData);
  await expense.update({ status: 'PAID' });
  return expense;
}

export async function createRejectedExpense(user: User, expenseData: ExpenseData) {
  const expense = await createExpense(user, expenseData);
  await expense.update({ status: 'REJECTED' });
  return expense;
}

/** Create order and set payment method information
 *
 * @param {models.Collective} opt.from is the collective the order is
 *  initiated by.
 * @param {models.Collective} opt.to is the collective receiving the
 *  donation.
 * @param {Number} opt.amount is the amount of the order.
 * @param {String} opt.currency is the currency of the collective
 *  initiating the order.
 * @param {Object} opt.paymentMethodData is an object that will be
 *  forward to the method `setPaymentMethod` of the newly created
 *  order.
 */
export async function newOrder(
  opt: Record<string, unknown> & {
    from: Collective;
    to: Collective;
    amount: number;
    currency: string;
    paymentMethodData?: object;
  },
) {
  const { from, to, amount, currency, paymentMethodData } = opt;
  const order = await models.Order.create({
    ...opt,
    description: `Donation to ${to.slug}`,
    totalAmount: amount,
    currency,
    CreatedByUserId: from.CreatedByUserId,
    FromCollectiveId: from.id,
    CollectiveId: to.id,
  } as unknown as CreationAttributes<Order>);
  await order.setPaymentMethod(
    paymentMethodData || {
      token: 'tok_123456781234567812345678',
      currency,
    },
  );
  return { order };
}

/* -- STRIPE METHODS -- */

/** Create a stripe account for a host collective
 *
 * @param {Number} hostId is the id of the host collective that the
 *  newly created connected account object will be associated to.
 * @return {models.ConnectedAccount} the newly created connected
 *  account instance.
 */
export async function stripeConnectedAccount(hostId: number) {
  return models.ConnectedAccount.create({
    service: 'stripe',
    token: 'sk_test_XOFJ9lGbErcK5akcfdYM1D7j',
    username: 'acct_198T7jD8MNtzsDcg',
    CollectiveId: hostId,
  } as CreationAttributes<ConnectedAccount>);
}

/** Create a one time donation.
 *
 * This function creates an order for a one time donation.
 *
 * @param {models.Order} opt.order is the order to be executed
 * @param {models.User} opt.user is the user making the donation
 * @param {models.Collective} opt.userCollective is the collective
 *  making the donation.
 * @param {models.Collective} opt.collective is the collective
 *  receiving the donation.
 * @param {Number} opt.amount is the amount of the order in cents.
 * @param {String} opt.currency is the currency of the user making the
 *  order.
 * @param {Number} opt.appFee is the application fee to be subtracted
 *  from the order's total amount. It must be the absolute
 *  value. Not a percentage.
 * @param {Number} opt.ppFee is the payment processor fee to be
 *  subtracted from the order's total amount. It must be the absolute
 *  value. Not a percentage.
 */
export async function stripeOneTimeDonation(opt: {
  remoteUser?: User | null;
  fromCollective?: Collective;
  collective: Collective;
  amount: number;
  currency: string;
  appFee?: number;
  ppFee?: number;
  createdAt?: string | number | Date;
}) {
  const { remoteUser, collective, amount, currency, appFee, ppFee } = opt;
  const { createdAt } = opt; // Optional

  const from = opt.fromCollective || (remoteUser && remoteUser.collective);
  if (!remoteUser) {
    throw Error('stripeOneTimeDonation: please specify the remoteUser');
  }
  if (!from) {
    throw Error('stripeOneTimeDonation: please specify the fromCollective or remoteUser.collective');
  }

  // Create a new order
  const params = { from, to: collective, amount, currency };
  const { order } = await newOrder(params);

  // Every transaction made can use different values, so we stub the
  // stripe call, create the order, and restore the stripe call so it
  // can be stubbed again by the next call to this helper.
  const sandbox = createSandbox();

  // Freeze the time to guarantee that all the objects have the
  // requested creation date. It will be reset right after the
  // execution of the order.
  if (createdAt) {
    sandbox.useFakeTimers({ now: new Date(createdAt).getTime(), toFake: ['Date'] });
  }

  // Stub the stripe calls before executing the order.
  try {
    utils.stubStripeCreate(sandbox);
    utils.stubStripeBalance(sandbox, amount, currency, appFee, ppFee);

    // Although it's supposed to be OK to omit `await' when returning
    // a promise, it's causing this call to fail probably because of
    // the try/catch so I'm keeping it here.
    return await executeOrder(remoteUser, order);
  } finally {
    sandbox.restore();
  }
}

/**
 * Create a new test credit card (payment method)
 */
export function createCreditCard(collectiveId: number, otherParams: Record<string, unknown> = {}) {
  return models.PaymentMethod.create(
    Object.assign(
      {
        name: '4242',
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        token: 'tok_123456781234567812345678',
        CollectiveId: collectiveId,
        monthlyLimitPerMember: null,
      },
      otherParams,
    ) as unknown as CreationAttributes<PaymentMethod>,
  );
}
