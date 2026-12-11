import type express from 'express';
import {
  GraphQLBoolean,
  type GraphQLInputObjectType,
  GraphQLInt,
  GraphQLInterfaceType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLString,
} from 'graphql';
import { GraphQLDateTime, GraphQLJSON } from 'graphql-scalars';
import { assign, get, invert, isEmpty, isNil, omit, orderBy } from 'lodash';
import moment from 'moment';
import { Includeable, Order, QueryTypes, Sequelize, WhereOptions } from 'sequelize';

import type { ActivityClasses } from '../../../constants/activities';
import ActivityTypes from '../../../constants/activities';
import { CollectiveType } from '../../../constants/collectives';
import { Service } from '../../../constants/connected-account';
import FEATURE from '../../../constants/feature';
import FEATURE_STATUS from '../../../constants/feature-status';
import PlatformConstants from '../../../constants/platform';
import MemberRoles from '../../../constants/roles';
import { getBudgetVersion } from '../../../lib/budget';
import { getSupportedExpenseTypes } from '../../../lib/expenses';
import { canSeeIncognitoProfile } from '../../../lib/incognito';
import { findPaypalSubscriptions } from '../../../lib/moderation/blocked-subscriptions';
import { findFreezableVirtualCards } from '../../../lib/moderation/blocked-virtual-cards';
import { getConsolidatedInvoicesData } from '../../../lib/pdf';
import { EntityShortIdPrefix, isEntityMigratedToPublicId } from '../../../lib/permalink/entity-map';
import {
  assertCanSeeAccount,
  canSeePrivateAccount,
  getVisibleLinkedAccount,
  hasRoleOnPrivateAccount,
} from '../../../lib/private-accounts';
import { buildSearchConditions } from '../../../lib/sql-search';
import { getCollectiveFeed } from '../../../lib/timeline';
import { getAccountReportNodesFromQueryResult } from '../../../lib/transaction-reports';
import { canSeeLegalName } from '../../../lib/user-permissions';
import models, { Collective, Op, PayoutMethod, sequelize } from '../../../models';
import Application from '../../../models/Application';
import { KYCVerification, type KYCVerificationStatus } from '../../../models/KYCVerification';
import type { LEGAL_DOCUMENT_TYPE } from '../../../models/LegalDocument';
import { PayoutMethodTypes } from '../../../models/PayoutMethod';
import { GraphQLCollectiveFeatures } from '../../common/CollectiveFeatures';
import { getContextPermission, PERMISSION_TYPE } from '../../common/context-permissions';
import { getFeatureStatusResolver } from '../../common/features';
import {
  checkRemoteUserCanUseAccount,
  checkRemoteUserCanUseApplications,
  checkRemoteUserCanUseKYC,
  checkScope,
  isRemoteUserRoot,
  requireSessionToken,
} from '../../common/scope-check';
import { CostTier } from '../../cost/extensions';
import { BadRequest, ContentNotReady, Forbidden, Unauthorized } from '../../errors';
import { GraphQLAccountCollection } from '../collection/AccountCollection';
import { GraphQLConversationCollection } from '../collection/ConversationCollection';
import { GraphQLExpenseCollection } from '../collection/ExpenseCollection';
import { GraphQLHostApplicationCollection } from '../collection/HostApplicationCollection';
import { GraphQLKYCVerificationCollection } from '../collection/KYCVerificationCollection';
import { GraphQLMemberCollection, GraphQLMemberOfCollection } from '../collection/MemberCollection';
import { GraphQLOAuthApplicationCollection } from '../collection/OAuthApplicationCollection';
import { GraphQLOrderCollection } from '../collection/OrderCollection';
import { GraphQLTransactionCollection } from '../collection/TransactionCollection';
import { GraphQLUpdateCollection } from '../collection/UpdateCollection';
import { GraphQLVirtualCardCollection } from '../collection/VirtualCardCollection';
import {
  GraphQLWebhookCollection,
  WebhookCollectionArgs,
  WebhookCollectionResolver,
} from '../collection/WebhookCollection';
import {
  AccountTypeToModelMapping,
  GraphQLAccountType,
  GraphQLCurrency,
  GraphQLImageFormat,
  GraphQLMemberRole,
} from '../enum';
import { GraphQLActivityChannel } from '../enum/ActivityChannel';
import { GraphQLActivityClassType } from '../enum/ActivityType';
import { GraphQLConnectedAccountService } from '../enum/ConnectedAccountService';
import { GraphQLExpenseDirection } from '../enum/ExpenseDirection';
import { GraphQLExpenseType } from '../enum/ExpenseType';
import { GraphQLHostApplicationStatus } from '../enum/HostApplicationStatus';
import { GraphQLKYCVerificationStatus } from '../enum/KYCVerificationStatus';
import { GraphQLLegalDocumentType } from '../enum/LegalDocumentType';
import { GraphQLOrderDirectionType } from '../enum/OrderDirectionType';
import { GraphQLPaymentMethodService } from '../enum/PaymentMethodService';
import { GraphQLPaymentMethodType } from '../enum/PaymentMethodType';
import { GraphQLTimeUnit, type TimeUnit } from '../enum/TimeUnit';
import { GraphQLVirtualCardStatusEnum } from '../enum/VirtualCardStatus';
import { idEncode, IDENTIFIER_TYPES } from '../identifiers';
import {
  type AccountReferenceInput,
  fetchAccountsIdsWithReference,
  fetchAccountWithReference,
  GraphQLAccountReferenceInput,
} from '../input/AccountReferenceInput';
import {
  CHRONOLOGICAL_ORDER_INPUT_DEFAULT_VALUE,
  GraphQLChronologicalOrderInput,
} from '../input/ChronologicalOrderInput';
import { GraphQLOrderByInput, ORDER_BY_PSEUDO_FIELDS } from '../input/OrderByInput';
import { GraphQLTierReferenceInput } from '../input/TierReferenceInput';
import {
  GraphQLUpdateChronologicalOrderInput,
  UPDATE_CHRONOLOGICAL_ORDER_INPUT_DEFAULT_VALUE,
} from '../input/UpdateChronologicalOrderInput';
import GraphQLAccountPermissions from '../object/AccountPermissions';
import { GraphQLAccountStats } from '../object/AccountStats';
import { GraphQLActivity } from '../object/Activity';
import { GraphQLActivitySubscription } from '../object/ActivitySubscription';
import { GraphQLCommunityStats } from '../object/CommunityStats';
import { GraphQLConnectedAccount } from '../object/ConnectedAccount';
import { GraphQLFiscalHostNote } from '../object/FiscalHostNote';
import { GraphQLHostBlock } from '../object/HostBlock';
import { GraphQLLegalDocument } from '../object/LegalDocument';
import { GraphQLLocation } from '../object/Location';
import { GraphQLMemberInvitation } from '../object/MemberInvitation';
import { GraphQLPaymentMethod } from '../object/PaymentMethod';
import { GraphQLPaymentReceipt } from '../object/PaymentReceipt';
import GraphQLPayoutMethod from '../object/PayoutMethod';
import { GraphQLPolicies } from '../object/Policies';
import { GraphQLSocialLink } from '../object/SocialLink';
import { GraphQLTagStats } from '../object/TagStats';
import { GraphQLTransactionReports } from '../object/TransactionReports';
import { GraphQLTransferWise } from '../object/TransferWise';
import {
  ExpensesCollectionQueryArgs,
  ExpensesCollectionQueryResolver,
} from '../query/collection/ExpensesCollectionQuery';
import { OrdersCollectionArgs, OrdersCollectionResolver } from '../query/collection/OrdersCollectionQuery';
import {
  TRANSACTIONS_COLLECTION_COST_EXTENSIONS,
  TransactionsCollectionArgs,
  TransactionsCollectionResolver,
} from '../query/collection/TransactionsCollectionQuery';
import GraphQLEmailAddress from '../scalar/EmailAddress';

import { CollectionArgs } from './Collection';
import { HasMembersFields } from './HasMembers';
import { IsMemberOfFields } from './IsMemberOf';

// Always check the name: a service that is not verified, or another one, must not read the stored URLs
const assertImagesService = (req: express.Request) => {
  if (!(req.service?.verified && req.service.name === 'images')) {
    throw new Forbidden('Only the Open Collective images service can read the stored image URLs');
  }
};

const accountFieldsDefinition = () => ({
  id: {
    type: new GraphQLNonNull(GraphQLString),
    description: 'The public id identifying the account (ie: 5v08jk63-w4g9nbpz-j7qmyder-p7ozax5g)',
    resolve(collective: Collective) {
      if (isEntityMigratedToPublicId(EntityShortIdPrefix.Collective, collective.createdAt)) {
        return collective.publicId;
      } else {
        return idEncode(collective.id, IDENTIFIER_TYPES.ACCOUNT);
      }
    },
  },
  legacyId: {
    type: new GraphQLNonNull(GraphQLInt),
    description: 'The internal database identifier of the collective (ie: 580)',
    deprecationReason: '2020-01-01: should only be used during the transition to GraphQL API v2.',
  },
  publicId: {
    type: new GraphQLNonNull(GraphQLString),
    description: `The resource public id (ie: ${EntityShortIdPrefix.Collective}_xxxxxxxx)`,
  },
  slug: {
    type: new GraphQLNonNull(GraphQLString),
    description: 'The slug identifying the account (ie: babel)',
  },
  type: {
    type: new GraphQLNonNull(GraphQLAccountType),
    description: 'The type of the account (BOT/COLLECTIVE/EVENT/ORGANIZATION/INDIVIDUAL/VENDOR)',
  },
  name: {
    type: GraphQLString,
    description: 'Public name',
  },
  legalName: {
    type: GraphQLString,
    description: 'Private, legal name. Used for expense receipts, taxes, etc. Scope: "account".',
    resolve: async (account: Collective, _: unknown, req: express.Request) => {
      if (!checkScope(req, 'account')) {
        return null;
      }
      if (
        !canSeeLegalName(req.remoteUser, account) &&
        !getContextPermission(req, PERMISSION_TYPE.SEE_ACCOUNT_PRIVATE_PROFILE_INFO, account.id)
      ) {
        return null;
      } else if (account.isIncognito) {
        if (!checkScope(req, 'incognito')) {
          return null;
        }
        const mainProfile = await req.loaders.Collective.mainProfileFromIncognito.load(account.id);
        if (mainProfile) {
          return mainProfile.legalName || mainProfile.name;
        }
      } else {
        return account.legalName;
      }
    },
  },
  isUSEntity: {
    type: GraphQLBoolean,
    description: 'Whether the account is a US person or entity. Scope: "account".',
    resolve: async (account: Collective, _: unknown, req: express.Request) => {
      if (!checkScope(req, 'account')) {
        return null;
      }
      if (
        !req.remoteUser?.isAdminOfCollective(account) &&
        !getContextPermission(req, PERMISSION_TYPE.SEE_ACCOUNT_PRIVATE_PROFILE_INFO, account.id)
      ) {
        return null;
      } else if (account.isIncognito) {
        if (!checkScope(req, 'incognito')) {
          return null;
        }
        const mainProfile = await req.loaders.Collective.mainProfileFromIncognito.load(account.id);
        if (mainProfile) {
          return mainProfile.data?.isUSEntity ?? null;
        }
      } else {
        return account.data?.isUSEntity ?? null;
      }
    },
  },
  taxableCountry: {
    type: GraphQLString,
    description:
      'The country the account is taxable in (residence for individuals, incorporation for organizations), set from the US tax form (W-9 / W-8BEN / W-8BEN-E) submitted by the account. Scope: "account".',
    resolve: async (account: Collective, _: unknown, req: express.Request) => {
      if (!checkScope(req, 'account')) {
        return null;
      }
      if (
        !req.remoteUser?.isAdminOfCollective(account) &&
        !getContextPermission(req, PERMISSION_TYPE.SEE_ACCOUNT_PRIVATE_PROFILE_INFO, account.id)
      ) {
        return null;
      } else if (account.isIncognito) {
        if (!checkScope(req, 'incognito')) {
          return null;
        }
        const mainProfile = await req.loaders.Collective.mainProfileFromIncognito.load(account.id);
        if (mainProfile) {
          return mainProfile.data?.taxableCountry ?? null;
        }
      } else {
        return account.data?.taxableCountry ?? null;
      }
    },
  },
  description: {
    type: GraphQLString,
  },
  longDescription: {
    type: GraphQLString,
  },
  tags: {
    type: new GraphQLList(GraphQLString),
  },
  website: {
    type: GraphQLString,
    deprecationReason: '2023-01-16: Please use socialLinks',
  },
  twitterHandle: {
    type: GraphQLString,
    deprecationReason: '2023-01-16: Please use socialLinks',
  },
  githubHandle: {
    type: GraphQLString,
    deprecationReason: '2022-06-03: Please use repositoryUrl',
  },
  repositoryUrl: {
    type: GraphQLString,
    deprecationReason: '2023-01-16: Please use socialLinks',
  },
  socialLinks: {
    type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLSocialLink))),
    extensions: { cost: { listSize: 20 } },
    async resolve(collective: Collective, _: unknown, req: express.Request) {
      return req.loaders.SocialLink.byCollectiveId.load(collective.id);
    },
  },
  currency: {
    type: new GraphQLNonNull(GraphQLCurrency),
    description: 'The currency of the account',
  },
  expensePolicy: {
    type: GraphQLString,
    deprecationReason: '2024-11-04: Please use policies.EXPENSE_POLICIES',
  },
  isVerified: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description: 'Whether the account is verified',
    resolve(collective: Collective) {
      return get(collective, 'data.isVerified') || false;
    },
  },
  isIncognito: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description: 'Defines if the contributors wants to be incognito (name not displayed)',
  },
  isPrivate: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description: 'Whether the account is private',
  },
  mainProfile: {
    type: GraphQLAccount,
    description:
      'For an incognito account, returns the main profile. Only visible to users with the right permissions. Scope: "account".',
    resolve: async (account: Collective, _: unknown, req: express.Request) => {
      const isIncognito = account.isIncognito;
      if (!isIncognito) {
        return null;
      }
      if (!checkScope(req, 'account') || !checkScope(req, 'incognito')) {
        return null;
      }

      const mainProfile = isIncognito && (await req.loaders.Collective.mainProfileFromIncognito.load(account.id));
      if (
        canSeeIncognitoProfile(req, account) ||
        getContextPermission(req, PERMISSION_TYPE.SEE_ACCOUNT_PRIVATE_PROFILE_INFO, account.id)
      ) {
        return mainProfile;
      }

      return null;
    },
  },
  imageUrl: {
    type: GraphQLString,
    args: {
      height: { type: GraphQLInt },
      format: {
        type: GraphQLImageFormat,
      },
    },
  },
  backgroundImageUrl: {
    type: GraphQLString,
    args: {
      height: { type: GraphQLInt },
      format: {
        type: GraphQLImageFormat,
      },
    },
  },
  rawImageUrl: {
    type: GraphQLString,
    description: 'The stored image URL. Only for the Open Collective images service.',
  },
  rawBackgroundImageUrl: {
    type: GraphQLString,
    description: 'The stored background image URL. Only for the Open Collective images service.',
  },
  createdAt: {
    type: GraphQLDateTime,
    description: 'The time of creation',
  },
  updatedAt: {
    type: GraphQLDateTime,
    description: 'The time of last update',
  },
  unhostedAt: {
    description: 'Date of unhosting by a given Fiscal Host.',
    type: GraphQLDateTime,
    args: {
      host: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'The host account this collective was hosted by',
      },
    },
    async resolve(collective: Collective, args: { host: AccountReferenceInput }, req: express.Request) {
      const host = await fetchAccountWithReference(args.host, { loaders: req.loaders, throwIfMissing: true });
      const activity = await models.Activity.findOne({
        order: [['createdAt', 'DESC']],
        where: {
          CollectiveId: collective.id,
          type: ActivityTypes.COLLECTIVE_UNHOSTED,
          HostCollectiveId: host.id,
        },
      });
      return activity?.createdAt;
    },
  },
  isArchived: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description: 'Returns whether this account is archived',
  },
  isFrozen: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description: 'Whether this account is frozen',
  },
  isSuspended: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description: 'Whether this account is suspended',
  },
  hasPublicProfile: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description: 'Whether this account has a public profile that can be linked to',
  },
  isActive: {
    type: GraphQLBoolean,
    description: 'Returns whether the account accepts financial contributions.',
  },
  isHost: {
    type: new GraphQLNonNull(GraphQLBoolean),
    deprecationReason: '2025-11-21: use hasMoneyManagement or hasHosting on the Organization object instead.',
    description: 'Returns whether the account has money management activated.',
  },
  isAdmin: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description: 'Returns true if the remote user is an admin of this account',
  },
  parentAccount: {
    type: GraphQLAccount,
    deprecationReason: '2022-12-16: use parent on AccountWithParent instead',
    async resolve(collective: Collective, _: unknown, req: express.Request) {
      if (!collective.ParentCollectiveId) {
        return null;
      } else {
        const parent = await req.loaders.Collective.byId.load(collective.ParentCollectiveId);
        return getVisibleLinkedAccount(req, collective, parent);
      }
    },
  },
  members: {
    type: new GraphQLNonNull(GraphQLMemberCollection),
    args: {
      limit: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 100 },
      offset: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 0 },
      role: { type: new GraphQLList(GraphQLMemberRole) },
      email: {
        type: GraphQLEmailAddress,
        description: 'Admin only. To filter on the email address of a member, useful to check if a member exists.',
      },
      orderBy: {
        type: new GraphQLNonNull(GraphQLChronologicalOrderInput),
        defaultValue: { field: 'createdAt', direction: 'ASC' },
        description: 'Order of the results',
      },
      orderByTotalContributed: {
        type: GraphQLOrderDirectionType,
        description:
          'Order by the total amount each member contributed to this account. Takes precedence over `orderBy`, which is used to break ties.',
      },
      isActive: {
        type: GraphQLBoolean,
        description:
          'Only return active (true) or inactive (false) members, as defined by `Member.isActive`: members of a monthly or yearly tier need a recent contribution.',
      },
      accountType: {
        type: new GraphQLList(GraphQLAccountType),
        description: 'Type of accounts (BOT/COLLECTIVE/EVENT/ORGANIZATION/INDIVIDUAL)',
      },
      includeInherited: {
        type: GraphQLBoolean,
        defaultValue: true,
      },
      tier: {
        type: GraphQLTierReferenceInput,
        description: 'Filter members by tier',
      },
    },
  },
  memberInvitations: {
    description: 'Get pending member invitations for this account',
    type: new GraphQLList(GraphQLMemberInvitation),
    extensions: { cost: { listSize: 50 } },
    args: {
      role: { type: new GraphQLList(GraphQLMemberRole) },
    },
  },
  legalDocuments: {
    type: new GraphQLList(GraphQLLegalDocument),
    // One per type and year
    extensions: { cost: { listSize: 20 } },
    description: 'The legal documents associated with this account',
    args: {
      type: {
        type: new GraphQLList(GraphQLLegalDocumentType),
        description: 'Filter by type',
      },
    },
    async resolve(collective: Collective, args: { type?: LEGAL_DOCUMENT_TYPE[] }, req: express.Request) {
      if (!req.remoteUser?.isAdminOfCollective(collective)) {
        return null;
      } else {
        const where: { CollectiveId: number; documentType?: LEGAL_DOCUMENT_TYPE[] } = { CollectiveId: collective.id };
        if (args.type) {
          where['documentType'] = args.type;
        }
        return models.LegalDocument.findAll({
          where,
          order: [
            ['createdAt', 'DESC'],
            ['id', 'DESC'],
          ],
        });
      }
    },
  },
  memberOf: {
    type: GraphQLMemberOfCollection,
    args: {
      limit: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 100 },
      offset: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 0 },
      role: { type: new GraphQLList(GraphQLMemberRole) },
      isApproved: {
        type: GraphQLBoolean,
        description: 'Filter on (un)approved collectives',
      },
      isArchived: {
        type: GraphQLBoolean,
        description: 'Filter on archived collectives',
      },
      isFrozen: {
        type: GraphQLBoolean,
        description: 'Filter on (not) frozen collectives',
      },
      accountType: {
        type: new GraphQLList(GraphQLAccountType),
        description: 'Type of accounts (BOT/COLLECTIVE/EVENT/ORGANIZATION/INDIVIDUAL)',
      },
      account: {
        type: GraphQLAccountReferenceInput,
        description: 'Specific account to query the membership of.',
      },
      tier: {
        type: GraphQLTierReferenceInput,
        description: 'Filter members by tier',
      },
      orderBy: {
        type: new GraphQLNonNull(GraphQLOrderByInput),
        defaultValue: { field: ORDER_BY_PSEUDO_FIELDS.CREATED_AT, direction: 'DESC' },
      },
      orderByRoles: {
        type: GraphQLBoolean,
        description: 'Order the query by requested role order',
      },
      isActive: {
        type: GraphQLBoolean,
        description:
          'Only return active (true) or inactive (false) memberships, as defined by `Member.isActive`: memberships of a monthly or yearly tier need a recent contribution.',
      },
    },
  },
  emails: {
    type: new GraphQLList(new GraphQLNonNull(GraphQLEmailAddress)),
    description:
      'Returns the emails of the account. Individuals only have one, but organizations can have multiple emails. Scope: "email".',
  },
  transactions: {
    type: new GraphQLNonNull(GraphQLTransactionCollection),
    args: {
      ...TransactionsCollectionArgs,
    },
    extensions: TRANSACTIONS_COLLECTION_COST_EXTENSIONS,
  },
  orders: {
    type: new GraphQLNonNull(GraphQLOrderCollection),
    args: {
      ...OrdersCollectionArgs,
    },
  },
  paymentReceipts: {
    type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLPaymentReceipt))),
    description:
      'Monthly payment receipts (consolidated contributions per host). Only for admins and accountants of the account. Scope: "transactions" (+ "incognito" to include incognito contributions).',
    extensions: { cost: { weight: CostTier.Aggregate, listSize: 50 } },
  },
  webhooks: {
    type: new GraphQLNonNull(GraphQLWebhookCollection),
    description: 'Webhooks registered on this account. Only available to admins. Scope: "webhooks".',
    args: {
      ...omit(WebhookCollectionArgs, ['account']),
    },
  },
  expenses: {
    type: new GraphQLNonNull(GraphQLExpenseCollection),
    args: {
      ...ExpensesCollectionQueryArgs,
      direction: {
        type: GraphQLExpenseDirection,
      },
    },
  },
  settings: {
    type: new GraphQLNonNull(GraphQLJSON),
  },
  conversations: {
    type: new GraphQLNonNull(GraphQLConversationCollection),
    args: {
      limit: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 15 },
      offset: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 0 },
      tag: {
        type: GraphQLString,
        description: 'Only return conversations matching this tag',
      },
    },
  },
  conversationsTags: {
    type: new GraphQLList(GraphQLTagStats),
    description: "Returns conversation's tags for collective sorted by popularity",
    args: {
      limit: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 30 },
    },
  },
  expensesTags: {
    extensions: { cost: { weight: CostTier.Aggregate } },
    type: new GraphQLList(GraphQLTagStats),
    description: 'Returns expense tags for collective sorted by popularity',
    args: {
      limit: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 30 },
    },
  },
  supportedExpenseTypes: {
    type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLExpenseType))),
    description: 'The list of expense types supported by this account',
    async resolve(collective: Collective, _: unknown, req: express.Request) {
      return getSupportedExpenseTypes(collective, { loaders: req.loaders });
    },
  },
  transferwise: {
    type: GraphQLTransferWise,
    async resolve(collective: Collective, _: unknown, req: express.Request) {
      const connectedAccounts = await req.loaders.Collective.connectedAccounts.load(collective.id);
      if (connectedAccounts.some(connectedAccount => connectedAccount.service === Service.TRANSFERWISE)) {
        return collective;
      } else {
        return null;
      }
    },
  },
  payoutMethods: {
    type: new GraphQLList(new GraphQLNonNull(GraphQLPayoutMethod)),
    extensions: { cost: { listSize: 20 } },
    description: 'The list of payout methods that this account can use to get paid',
    args: {
      includeArchived: {
        type: GraphQLBoolean,
        defaultValue: false,
        description: 'Whether to include archived payout methods',
      },
    },
  },
  paymentMethods: {
    type: new GraphQLList(GraphQLPaymentMethod),
    extensions: { cost: { listSize: 100 } },
    description: 'The list of payment methods that this account can use to pay for Orders',
    args: {
      type: {
        type: new GraphQLList(GraphQLPaymentMethodType),
        description: 'Filter on given types (CREDITCARD, GIFTCARD...)',
      },
      enumType: {
        type: new GraphQLList(GraphQLPaymentMethodType),
        description: 'Filter on given types (CREDITCARD, GIFTCARD...)',
        deprecationReason: '2021-08-20: use type instead from now',
      },
      service: {
        type: new GraphQLList(GraphQLPaymentMethodService),
        description: 'Filter on the given service types (opencollective, stripe, paypal...)',
      },
      includeExpired: {
        type: GraphQLBoolean,
        description:
          'Whether to include expired payment methods. Payment methods expired since more than 6 months will never be returned.',
      },
    },
  },
  paymentMethodsWithPendingConfirmation: {
    type: new GraphQLList(GraphQLPaymentMethod),
    extensions: { cost: { listSize: 10 } },
    description:
      'The list of payment methods for this account that are pending a client confirmation (3D Secure / SCA)',
  },
  connectedAccounts: {
    type: new GraphQLList(GraphQLConnectedAccount),
    extensions: { cost: { listSize: 20 } },
    description: 'The list of connected accounts (Stripe, PayPal, etc ...)',
    args: {
      service: {
        type: GraphQLConnectedAccountService,
        description: 'Filter connected accounts by service',
      },
    },
  },
  oAuthApplications: {
    type: GraphQLOAuthApplicationCollection,
    description: 'The list of applications created by this account. Admin only. Scope: "applications".',
    args: {
      ...CollectionArgs,
    },
    async resolve(collective: Collective, args: { limit: number; offset: number }, req: express.Request) {
      if (!req.remoteUser?.isAdminOfCollective(collective) || !checkScope(req, 'applications')) {
        return null;
      }
      requireSessionToken(req);

      const { limit, offset } = args;
      const where = { CollectiveId: collective.id, type: 'oAuth' };
      const result = await Application.findAndCountAll({
        where,
        order: [['createdAt', 'DESC']],
        limit,
        offset,
      });
      return { nodes: result.rows, totalCount: result.count, limit, offset };
    },
  },
  location: {
    type: GraphQLLocation,
    description: 'The address associated to this account. This field is always public for collectives and events.',
    async resolve() {
      // This resolver is overriden in specific types like `Individual` to check for permissions
      return null;
    },
  },
  categories: {
    type: new GraphQLNonNull(new GraphQLList(GraphQLString)),
    description: 'Categories set by Open Collective to help moderation.',
  },
  stats: {
    type: GraphQLAccountStats,
    resolve(collective: Collective, _: void, req: express.Request) {
      // A private account can be returned to people who cannot see it (e.g. as the payee of an expense they manage)
      return collective.isPrivate
        ? canSeePrivateAccount(req, collective).then(canSee => (canSee ? collective : null))
        : collective;
    },
  },
  canHaveChangelogUpdates: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description: 'Whether this account can have changelog updates',
    resolve(collective: Collective) {
      return Boolean(collective.data?.canHaveChangelogUpdates);
    },
  },
  updates: {
    type: new GraphQLNonNull(GraphQLUpdateCollection),
    description:
      'Updates published by the account. To see unpublished updates, you need to be an admin and have the scope "updates".',
    args: {
      ...CollectionArgs,
      onlyPublishedUpdates: {
        type: GraphQLBoolean,
        defaultValue: false,
        description: 'Only return published updates.',
      },
      isDraft: {
        type: GraphQLBoolean,
      },
      onlyChangelogUpdates: { type: GraphQLBoolean },
      orderBy: {
        type: new GraphQLNonNull(GraphQLUpdateChronologicalOrderInput),
        defaultValue: UPDATE_CHRONOLOGICAL_ORDER_INPUT_DEFAULT_VALUE,
      },
      searchTerm: { type: GraphQLString },
      includeChildren: {
        type: new GraphQLNonNull(GraphQLBoolean),
        defaultValue: false,
        description: 'Include updates from children accounts (events/projects).',
      },
    },
    async resolve(
      collective: Collective,
      {
        limit,
        offset,
        onlyPublishedUpdates,
        isDraft,
        onlyChangelogUpdates,
        orderBy,
        searchTerm,
        includeChildren,
      }: {
        limit: number;
        offset: number;
        onlyPublishedUpdates?: boolean;
        isDraft?: boolean;
        onlyChangelogUpdates?: boolean;
        orderBy: { field: string; direction: string };
        searchTerm?: string;
        includeChildren: boolean;
      },
      req: express.Request,
    ) {
      if (!(await canSeePrivateAccount(req, collective))) {
        return { nodes: [], totalCount: 0, limit, offset };
      }

      let collectiveIds: number | { [Op.in]: number[] } = collective.id;
      if (includeChildren) {
        const childIds = await collective.getChildren({ attributes: ['id'] }).then(children => children.map(c => c.id));
        collectiveIds = { [Op.in]: [collective.id, ...childIds] };
      }

      let where: { CollectiveId: typeof collectiveIds; [Op.and]: unknown[] } = {
        CollectiveId: collectiveIds,
        [Op.and]: [],
      };

      const canSeeDraftUpdates =
        checkScope(req, 'updates') &&
        (req.remoteUser?.isAdminOfCollective(collective) || req.remoteUser?.isCommunityManager(collective));

      // Asking for drafts without permission returns an empty page, not the published list.
      if (isDraft && !canSeeDraftUpdates) {
        return { nodes: [], totalCount: 0, limit, offset };
      }

      if (onlyPublishedUpdates || !canSeeDraftUpdates) {
        where = assign(where, { publishedAt: { [Op.ne]: null } });
      } else if (isDraft) {
        where = assign(where, { publishedAt: null });
      }
      if (onlyChangelogUpdates) {
        where = assign(where, { isChangelog: true });
      }

      // Order by
      const order: [string, string][] = [[orderBy.field, orderBy.direction]];
      if (order[0][0] === 'publishedAt') {
        order.push(['createdAt', 'DESC']); // publishedAt is nullable so we need to fallback on createdAt
      }

      // Add search filter
      const include = [];
      const searchTermConditions = buildSearchConditions(searchTerm, {
        idFields: ['id'],
        slugFields: ['$fromCollective.slug$'],
        textFields: ['$fromCollective.name$', 'title', 'html'],
        publicIdFields: [
          { field: 'publicId', prefix: EntityShortIdPrefix.Update },
          { field: '$fromCollective.publicId$', prefix: EntityShortIdPrefix.Collective },
        ],
      });

      if (searchTermConditions.length) {
        include.push({ association: 'fromCollective', required: true, attributes: [] });
        where[Op.and].push({ [Op.or]: searchTermConditions });
      }

      const query = { where, include, order, limit, offset };
      const result = await models.Update.findAndCountAll(query);
      return { nodes: result.rows, totalCount: result.count, limit, offset };
    },
  },
  features: {
    type: new GraphQLNonNull(GraphQLCollectiveFeatures),
    description: 'Describes the features enabled and available for this account',
    resolve(collective: Collective) {
      return collective;
    },
  },
  virtualCards: {
    type: GraphQLVirtualCardCollection,
    description: 'Virtual Cards attached to the account. Admin only. Scope: "virtualCards".',
    args: {
      limit: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 100 },
      offset: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 0 },
      state: { type: GraphQLString, defaultValue: null, deprecationReason: '2023-11-06: Please use status.' },
      status: { type: new GraphQLList(GraphQLVirtualCardStatusEnum) },
      merchantAccount: { type: GraphQLAccountReferenceInput, defaultValue: null },
      dateFrom: {
        type: GraphQLDateTime,
        defaultValue: null,
        description: 'Only return expenses that were created after this date',
      },
      dateTo: {
        type: GraphQLDateTime,
        defaultValue: null,
        description: 'Only return expenses that were created before this date',
      },
      orderBy: {
        type: GraphQLChronologicalOrderInput,
        defaultValue: (GraphQLChronologicalOrderInput as GraphQLInputObjectType & { defaultValue?: unknown })[
          'defaultValue'
        ],
      },
    },
    async resolve(
      account: Collective,
      args: {
        limit: number;
        offset: number;
        state?: string;
        status?: string[];
        merchantAccount?: AccountReferenceInput;
        dateFrom?: Date;
        dateTo?: Date;
        orderBy?: { field: string; direction: string } | null;
      },
      req: express.Request,
    ) {
      if (!req.remoteUser?.isAdminOfCollective(account) || !checkScope(req, 'virtualCards')) {
        return null;
      }

      let merchantId;
      if (!isEmpty(args.merchantAccount)) {
        merchantId = (await fetchAccountWithReference(args.merchantAccount!, { throwIfMissing: true })).id;
      }

      const orderBy = args.orderBy || (CHRONOLOGICAL_ORDER_INPUT_DEFAULT_VALUE as { field: string; direction: string });

      const query: {
        group: string;
        where: {
          CollectiveId: number;
          createdAt?: { [Op.gte]?: Date; [Op.lte]?: Date };
          data?: { state?: string; status?: { [Op.in]: string[] }; type?: string };
        };
        limit: number;
        offset: number;
        order: Order;
        include?: Includeable[];
      } = {
        group: 'VirtualCard.id',
        where: {
          CollectiveId: account.id,
        },
        limit: args.limit,
        offset: args.offset,
        order: [[orderBy.field, orderBy.direction]] as Order,
      };

      if (args.dateFrom) {
        query.where['createdAt'] = { [Op.gte]: args.dateFrom };
      }
      if (args.dateTo) {
        query.where['createdAt'] = Object.assign({}, query.where['createdAt'], { [Op.lte]: args.dateTo });
      }

      if (args.state) {
        query.where['data'] = { state: args.state };
      }

      if (args.status) {
        if (!query.where['data']) {
          query.where['data'] = {};
        }
        query.where['data'].status = {
          [Op.in]: args.status,
        };
      }

      if (merchantId) {
        if (!query.where['data']) {
          query.where['data'] = {};
        }
        query.where['data'].type = 'MERCHANT_LOCKED';
        query['include'] = [
          {
            attributes: [],
            association: 'expenses',
            required: true,
            where: {
              CollectiveId: merchantId,
            },
          },
        ];
      }

      const result = await models.VirtualCard.findAndCountAll(query);

      return {
        nodes: result.rows,
        totalCount: (result.count as unknown as { count: number }[]).length, // See https://github.com/sequelize/sequelize/issues/9109
        limit: args.limit,
        offset: args.offset,
      };
    },
  },
  virtualCardMerchants: {
    type: GraphQLAccountCollection,
    description: 'Virtual Cards Merchants used by the account. Admin only. Scope: "virtualCards".',
    args: {
      limit: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 100 },
      offset: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 0 },
    },
    async resolve(account: Collective, args: { limit: number; offset: number }, req: express.Request) {
      if (!req.remoteUser?.isAdminOfCollective(account) || !checkScope(req, 'virtualCards')) {
        return null;
      }

      const result = await models.Collective.findAndCountAll({
        group: 'Collective.id',
        where: {
          type: CollectiveType.VENDOR,
        },
        include: [
          {
            attributes: [],
            association: 'submittedExpenses',
            required: true,
            include: [
              {
                attributes: [],
                association: 'virtualCard',
                required: true,
                where: {
                  CollectiveId: account.id,
                  data: { type: 'MERCHANT_LOCKED' },
                },
              },
            ],
          },
        ],
      });

      return {
        nodes: result.rows,
        totalCount: result.count.length, // See https://github.com/sequelize/sequelize/issues/9109
        limit: args.limit,
        offset: args.offset,
      };
    },
  },
  childrenAccounts: {
    type: new GraphQLNonNull(GraphQLAccountCollection),
    args: {
      limit: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 100 },
      offset: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 0 },
      isActive: { type: GraphQLBoolean },
      accountType: {
        type: new GraphQLList(GraphQLAccountType),
      },
      searchTerm: {
        type: GraphQLString,
      },
      orderBy: {
        type: GraphQLOrderByInput,
        description:
          'Order of the results. When not provided, children are grouped by type (Collectives/Organizations, then Projects, then Events, then internal Platform accounts) and sorted by createdAt DESC within each group.',
      },
    },
    extensions: { cost: { maxLimit: 100 } },
    async resolve(
      account: Collective,
      args: {
        limit: number;
        offset: number;
        isActive?: boolean;
        accountType?: (keyof typeof AccountTypeToModelMapping)[];
        searchTerm?: string;
        orderBy?: { field: ORDER_BY_PSEUDO_FIELDS; direction: string };
      },
      req: express.Request,
    ) {
      if (args.limit > 100) {
        throw new BadRequest('Cannot fetch more than 100 accounts at the same time, please adjust the limit');
      } else if (!hasRoleOnPrivateAccount(req, account)) {
        // The children of a private account (projects, events, vendors) are for the people who manage it
        return { nodes: [], totalCount: 0, limit: args.limit, offset: args.offset };
      }

      const where: {
        ParentCollectiveId: number;
        data: { isSuspended: { [Op.not]: boolean } };
        isActive?: boolean;
        type?: { [Op.in]: CollectiveType[] } | { [Op.ne]: CollectiveType };
        searchTsVector?: { [Op.match]: ReturnType<typeof Sequelize.fn> };
      } = {
        ParentCollectiveId: account.id,
        data: { isSuspended: { [Op.not]: true } },
      };
      if (!isNil(args.isActive)) {
        where['isActive'] = args.isActive;
      }
      if (args.accountType && args.accountType.length > 0) {
        where['type'] = {
          [Op.in]: [...new Set(args.accountType.map(value => AccountTypeToModelMapping[value]))],
        };
      } else {
        where['type'] = {
          [Op.ne]: AccountTypeToModelMapping[CollectiveType.VENDOR],
        };
      }

      if (args.searchTerm) {
        where['searchTsVector'] = {
          [Op.match]: Sequelize.fn('websearch_to_tsquery', args.searchTerm),
        };
      }

      // Without an explicit order, group children by type — regular accounts first, then projects,
      // events and finally internal platform-owned accounts (e.g. the per-host platform-tips account).
      let order: Order = [
        [
          Sequelize.literal(
            `CASE "Collective"."type" WHEN 'PROJECT' THEN 1 WHEN 'EVENT' THEN 2 WHEN 'PLATFORM' THEN 3 ELSE 0 END`,
          ),
          'ASC',
        ],
        ['createdAt', 'DESC'],
        ['id', 'DESC'],
      ];

      if (args.orderBy) {
        switch (args.orderBy.field) {
          case ORDER_BY_PSEUDO_FIELDS.CREATED_AT:
            order = [
              ['createdAt', args.orderBy.direction],
              ['id', 'DESC'],
            ];
            break;
          case ORDER_BY_PSEUDO_FIELDS.STARTS_AT:
            order = [
              ['startsAt', args.orderBy.direction],
              ['id', 'DESC'],
            ];
            break;
          case ORDER_BY_PSEUDO_FIELDS.ENDS_AT:
            order = [
              ['endsAt', args.orderBy.direction],
              ['id', 'DESC'],
            ];
            break;
          default:
            throw new Error(`Ordering by ${args.orderBy.field} is not supported for children accounts`);
        }
      }

      return {
        nodes: () => models.Collective.findAll({ where, limit: args.limit, offset: args.offset, order }),
        totalCount: () => models.Collective.count({ where }),
        limit: args.limit,
        offset: args.offset,
      };
    },
  },
  policies: {
    type: new GraphQLNonNull(GraphQLPolicies),
    description:
      'Policies for the account. To see non-public policies you need to be admin and have the scope: "account".',
    async resolve(account: Collective) {
      return account;
    },
  },
  activitySubscriptions: {
    type: new GraphQLList(GraphQLActivitySubscription),
    // One per activity type and channel
    extensions: { cost: { listSize: 50 } },
    description: 'List of activities that the logged-in user is subscribed for this collective',
    args: {
      channel: {
        type: GraphQLActivityChannel,
      },
    },
    async resolve(collective: Collective, args: { channel?: string }, req: express.Request) {
      if (!req.remoteUser) {
        return null;
      }
      checkRemoteUserCanUseAccount(req);

      const where: { UserId: number; CollectiveId: number; channel?: string } = {
        UserId: req.remoteUser.id,
        CollectiveId: collective.id,
      };
      if (args.channel) {
        where['channel'] = args.channel;
      }

      return models.Notification.findAll({ where });
    },
  },
  permissions: {
    type: new GraphQLNonNull(GraphQLAccountPermissions),
    description: 'Logged-in user permissions on an account',
  },
  hostApplicationRequests: {
    type: new GraphQLNonNull(GraphQLHostApplicationCollection),
    description: 'Host application requests. Scope: "applications".',
    args: {
      ...CollectionArgs,
      orderBy: {
        type: new GraphQLNonNull(GraphQLChronologicalOrderInput),
        defaultValue: CHRONOLOGICAL_ORDER_INPUT_DEFAULT_VALUE,
        description: 'Order of the results',
      },
      status: {
        type: GraphQLHostApplicationStatus,
        description: 'Filter applications by status',
      },
    },
  },
  feed: {
    type: new GraphQLList(GraphQLActivity),
    describe: 'Get the activity feed for this account',
    args: {
      dateTo: {
        type: GraphQLDateTime,
        description: 'Only returns activities before this date',
      },
      limit: {
        type: GraphQLInt,
        defaultValue: 20,
        description: 'Number of activities to retrieve',
      },
      classes: {
        type: new GraphQLList(GraphQLActivityClassType),
        description: 'The classes of activity types to filter for',
      },
    },
    async resolve(
      collective: Collective,
      args: { dateTo?: Date; limit: number; classes?: ActivityClasses[] },
      req: express.Request,
    ) {
      if (!req.remoteUser?.isAdminOfCollective(collective) && !isRemoteUserRoot(req)) {
        throw new Unauthorized('You need to be logged in as an admin of this collective to see its activity');
      }

      if (!args.classes?.length) {
        return [];
      }

      const feed = await getCollectiveFeed({
        collective,
        dateTo: args.dateTo,
        limit: args.limit,
        classes: args.classes,
      });
      if (feed === null) {
        throw new ContentNotReady();
      } else {
        return feed;
      }
    },
  },
  // Information about duplication
  duplicatedFromAccount: {
    type: GraphQLAccount,
    description: 'If created by duplication, the account from which this one was duplicated',
    async resolve(collective: Collective, _: unknown, req: express.Request) {
      if (collective.data?.duplicatedFromCollectiveId) {
        const source = await req.loaders.Collective.byId.load(collective.data.duplicatedFromCollectiveId as number);
        return getVisibleLinkedAccount(req, collective, source);
      }
    },
  },
  duplicatedAccounts: {
    type: new GraphQLNonNull(GraphQLAccountCollection),
    description: 'If this account was duplicated, the accounts that were created from it',
    args: {
      limit: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 100 },
      offset: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 0 },
    },
    async resolve(collective: Collective, args: { limit: number; offset: number }, req: express.Request) {
      const { limit, offset } = args;
      if (!collective.data?.duplicatedToCollectiveIds || !(await canSeePrivateAccount(req, collective))) {
        return { nodes: [], totalCount: 0, limit, offset };
      } else {
        const where = { id: collective.data.duplicatedToCollectiveIds };
        return {
          nodes: () => models.Collective.findAll({ where, limit, offset }),
          totalCount: () => models.Collective.count({ where }),
          limit,
          offset,
        };
      }
    },
  },
  transactionReports: {
    extensions: { cost: { weight: CostTier.Report } },
    type: GraphQLTransactionReports,
    description: 'EXPERIMENTAL (this may change or be removed)',
    args: {
      timeUnit: {
        type: GraphQLTimeUnit,
        defaultValue: 'MONTH',
      },
      dateFrom: {
        type: GraphQLDateTime,
      },
      dateTo: {
        type: GraphQLDateTime,
      },
    },
    resolve: async (
      collective: Collective,
      args: { timeUnit: TimeUnit; dateFrom?: Date; dateTo?: Date },
      req: express.Request,
    ) => {
      if (args.timeUnit !== 'MONTH' && args.timeUnit !== 'QUARTER' && args.timeUnit !== 'YEAR') {
        throw new Error('Only monthly, quarterly and yearly reports are supported.');
      } else if (!(await canSeePrivateAccount(req, collective))) {
        return null;
      }
      const budgetVersion = getBudgetVersion(collective);

      const query = `
        WITH
            CollectiveIds AS (
                SELECT "id"
                FROM "Collectives"
                WHERE "id" = :collectiveId OR ("ParentCollectiveId" = :collectiveId AND "type" != 'VENDOR')
            )
                SELECT
                    DATE_TRUNC(:timeUnit, t."createdAt") AS "date",
                    t."HostCollectiveId",
                    SUM(t."amountInHostCurrency") AS "amountInHostCurrency",
                    SUM(COALESCE(t."platformFeeInHostCurrency", 0)) AS "platformFeeInHostCurrency",
                    SUM(COALESCE(t."hostFeeInHostCurrency", 0)) AS "hostFeeInHostCurrency",
                    SUM(
                        COALESCE(t."paymentProcessorFeeInHostCurrency", 0)
                    ) AS "paymentProcessorFeeInHostCurrency",
                    SUM(
                        COALESCE(
                            t."taxAmount" * COALESCE(t."hostCurrencyFxRate", 1),
                            0
                        )
                    ) AS "taxAmountInHostCurrency",
                    COALESCE(
                        SUM(COALESCE(t."amountInHostCurrency", 0)) + SUM(COALESCE(t."platformFeeInHostCurrency", 0)) + SUM(COALESCE(t."hostFeeInHostCurrency", 0)) + SUM(
                            COALESCE(t."paymentProcessorFeeInHostCurrency", 0)
                        ) + SUM(
                            COALESCE(
                                t."taxAmount" * COALESCE(t."hostCurrencyFxRate", 1),
                                0
                            )
                        ),
                        0
                    ) AS "netAmountInHostCurrency",
                    t."kind",
                    t."isRefund",
                    t."hostCurrency",
                    t."type",
                    e."type" AS "expenseType"
                FROM
                    "Transactions" t
                    LEFT JOIN LATERAL (
                        SELECT
                            e2."type"
                        FROM
                            "Expenses" e2
                        WHERE
                            e2.id = t."ExpenseId"
                    ) AS e ON t."ExpenseId" IS NOT NULL
                WHERE
                    t."deletedAt" IS NULL
                    AND t."CollectiveId" IN (SELECT "id" FROM CollectiveIds)
                    ${args.dateTo ? 'AND t."createdAt" <= :dateTo' : ''}
                    ${budgetVersion === 'v3' ? 'AND t."HostCollectiveId" = :hostCollectiveId' : ''}

                GROUP BY
                    DATE_TRUNC(:timeUnit, t."createdAt"),
                    t."HostCollectiveId",
                    t."kind",
                    t."hostCurrency",
                    t."isRefund",
                    t."type",
                    "expenseType";
      `;

      const queryResult = await sequelize.query(query, {
        replacements: {
          collectiveId: collective.id,
          hostCollectiveId: collective.HostCollectiveId,
          timeUnit: args.timeUnit,
          dateTo: moment(args.dateTo).utc().toISOString(),
        },
        type: QueryTypes.SELECT,
        raw: true,
      });

      const nodes = await getAccountReportNodesFromQueryResult({
        queryResult,
        dateFrom: args.dateFrom,
        dateTo: args.dateTo,
        timeUnit: args.timeUnit,
        currency: collective.currency,
      });

      return {
        timeUnit: args.timeUnit,
        dateFrom: args.dateFrom,
        dateTo: args.dateTo,
        nodes,
      };
    },
  },
  activePaypalSubscriptionsCount: {
    type: GraphQLInt,
    description:
      'Active PayPal subscriptions of this account to the given fiscal host, that blocking it can pause. Only visible to the host admins.',
    args: {
      host: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'The fiscal host receiving the subscriptions',
      },
    },
    extensions: { cost: { weight: CostTier.Query } },
    async resolve(account: Collective, args, req: express.Request) {
      const host = await fetchAccountWithReference(args.host, { loaders: req.loaders, throwIfMissing: true });
      if (!checkScope(req, 'host') || !req.remoteUser?.isAdminOfCollective(host)) {
        return null;
      }

      return account.isIncognito ? 0 : (await findPaypalSubscriptions(host.id, [account])).length;
    },
  },
  activeVirtualCardsCount: {
    type: GraphQLInt,
    description:
      'Virtual cards of the given fiscal host held by this account, that blocking it can freeze. Only visible to the host admins.',
    args: {
      host: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'The fiscal host that issued the cards',
      },
    },
    extensions: { cost: { weight: CostTier.Query } },
    async resolve(account: Collective, args, req: express.Request) {
      const host = await fetchAccountWithReference(args.host, { loaders: req.loaders, throwIfMissing: true });
      if (!checkScope(req, 'host') || !req.remoteUser?.isAdminOfCollective(host)) {
        return null;
      }

      return (await findFreezableVirtualCards(host.id, [account])).length;
    },
  },
  hostBlocks: {
    type: new GraphQLList(new GraphQLNonNull(GraphQLHostBlock)),
    description: 'The blocks of the given fiscal host that apply to this account, only visible to its admins',
    args: {
      host: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'The fiscal host that set the blocks',
      },
    },
    extensions: { cost: { weight: CostTier.Query, listSize: 5 } },
    async resolve(account: Collective, args, req: express.Request) {
      const host = await fetchAccountWithReference(args.host, { loaders: req.loaders, throwIfMissing: true });
      if (!checkScope(req, 'host') || !req.remoteUser?.isAdminOfCollective(host)) {
        return null;
      }

      // Incognito profiles are transparent to host admins: they report the blocks of the person behind them
      let blockedAccount = account;
      if (account.isIncognito) {
        if (!checkScope(req, 'incognito')) {
          return null;
        }
        blockedAccount = await req.loaders.Collective.mainProfileFromIncognito.load(account.id);
        if (!blockedAccount) {
          return [];
        }
      }

      return req.loaders.HostBlock.byHostAndAccount.load({
        hostId: host.id,
        accountId: blockedAccount.id,
        parentId: blockedAccount.ParentCollectiveId,
      });
    },
  },
  fiscalHostNote: {
    type: GraphQLFiscalHostNote,
    description: 'A host-private note about this account, only visible to admins of the given fiscal host',
    args: {
      host: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'The fiscal host the note belongs to',
      },
    },
    async resolve(account: Collective, args: { host: AccountReferenceInput }, req: express.Request) {
      const host = await fetchAccountWithReference(args.host, { loaders: req.loaders, throwIfMissing: true });
      if (!checkScope(req, 'host') || !req.remoteUser?.isAdminOfCollective(host)) {
        return null;
      }

      // Incognito contributions belong to a separate profile; surface the note from the main profile
      // when the caller is authorized to see that profile in this context.
      let noteAccount = account;
      if (account.isIncognito) {
        if (!checkScope(req, 'account') || !checkScope(req, 'incognito')) {
          return null;
        } else if (
          !canSeeIncognitoProfile(req, account) &&
          !getContextPermission(req, PERMISSION_TYPE.SEE_ACCOUNT_PRIVATE_PROFILE_INFO, account.id)
        ) {
          return null;
        }

        noteAccount = await req.loaders.Collective.mainProfileFromIncognito.load(account.id);
        if (!noteAccount) {
          return null;
        }
      }

      return req.loaders.FiscalHostNote.byHostAndAccount.load({
        hostId: host.id,
        accountId: noteAccount.id,
      });
    },
  },
  communityStats: {
    // Batched by a loader
    extensions: { cost: { weight: CostTier.Query } },
    type: GraphQLCommunityStats,
    description: 'Various stats about how this account is connected to the rest of the community',
    args: {
      host: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
      },
    },
    async resolve(account: Collective, args: { host: AccountReferenceInput }, req: express.Request) {
      if (args.host) {
        const host = await fetchAccountWithReference(args.host, { throwIfMissing: true });
        if (!req.remoteUser?.isAdminOfCollective(host)) {
          throw new BadRequest('Only host admins can fetch community stats');
        }

        // Assumption: the relationship we track in CommunityActivitySummary are enough to
        // concede the host-admin access to this information.
        return req.loaders.Collective.communityStats.onHostContext.load({
          HostCollectiveId: host.id,
          FromCollectiveId: account.id,
        });
      }
    },
  },
  kycVerificationRequests: {
    type: new GraphQLNonNull(GraphQLKYCVerificationCollection),
    description: 'KYC Verification requests made by this account',
    args: {
      ...CollectionArgs,
      status: {
        type: new GraphQLList(new GraphQLNonNull(GraphQLKYCVerificationStatus)),
        description: 'If set, returns only verification requests with this status',
      },
      accounts: {
        type: new GraphQLList(new GraphQLNonNull(GraphQLAccountReferenceInput)),
        description: 'If set, returns only verification requests made to these accounts',
      },
    },
    async resolve(
      account: Collective,
      args: {
        limit: number;
        offset: number;
        status?: KYCVerificationStatus[];
        accounts?: AccountReferenceInput[];
      },
      req: express.Request,
    ) {
      checkRemoteUserCanUseKYC(req);

      const isAccountAdmin = req.remoteUser.isAdminOfCollective(account);

      if (!isAccountAdmin) {
        throw new Forbidden();
      }

      const accountIds = args.accounts
        ? (await fetchAccountsIdsWithReference(args.accounts, { throwIfMissing: true })) || []
        : [];

      const where: WhereOptions<KYCVerification> = {
        ...(accountIds.length > 0 ? { CollectiveId: accountIds } : {}),
        RequestedByCollectiveId: account.id,
      };

      if ((args.status?.length as number) > 0) {
        where['status'] = { [Op.in]: args.status };
      }

      return {
        limit: args.limit,
        offset: args.offset,
        async totalCount() {
          return await KYCVerification.count({
            where,
          });
        },
        async nodes() {
          return await KYCVerification.findAll({
            where,
            limit: args.limit,
            offset: args.offset,
            order: [['id', 'DESC']],
          });
        },
      };
    },
  },
});

export const GraphQLAccount: GraphQLInterfaceType = new GraphQLInterfaceType({
  name: 'Account',
  description: 'Account interface shared by all kind of accounts (Bot, Collective, Event, User, Organization)',
  fields: accountFieldsDefinition,
});

const accountTransactions = {
  type: new GraphQLNonNull(GraphQLTransactionCollection),
  args: {
    ...omit(TransactionsCollectionArgs, ['account']),
  },
  extensions: TRANSACTIONS_COLLECTION_COST_EXTENSIONS,
  async resolve(
    collective: Collective,
    args: Parameters<typeof TransactionsCollectionResolver>[0],
    req: express.Request,
  ) {
    return TransactionsCollectionResolver({ ...args, account: { legacyId: collective.id } }, req);
  },
};

const accountOrders = {
  type: new GraphQLNonNull(GraphQLOrderCollection),
  args: {
    ...omit(OrdersCollectionArgs, ['account']),
  },
  async resolve(collective: Collective, args: Parameters<typeof OrdersCollectionResolver>[0], req: express.Request) {
    return OrdersCollectionResolver({ ...args, account: { legacyId: collective.id } }, req);
  },
};

const accountWebhooks = {
  type: new GraphQLNonNull(GraphQLWebhookCollection),
  args: {
    ...omit(WebhookCollectionArgs, ['account']),
  },
  async resolve(collective: Collective, args: Parameters<typeof WebhookCollectionResolver>[0], req: express.Request) {
    return WebhookCollectionResolver({ ...args, account: { legacyId: collective.id } }, req);
  },
};

const accountPaymentReceipts = {
  get type() {
    return new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLPaymentReceipt)));
  },
  description:
    'Monthly payment receipts (consolidated contributions per host). Only for admins and accountants of the account. Scope: "transactions" (+ "incognito" to include incognito contributions).',
  extensions: { cost: { weight: CostTier.Aggregate, listSize: 50 } },
  async resolve(collective: Collective, _: unknown, req: express.Request) {
    await assertCanSeeAccount(req, collective);
    if (
      !checkScope(req, 'transactions') ||
      !req.remoteUser ||
      (!req.remoteUser.isAdminOfCollective(collective) &&
        !req.remoteUser.hasRole(MemberRoles.ACCOUNTANT, collective.id))
    ) {
      throw new Unauthorized("You don't have permission to access payment receipts for this account");
    }
    // Like in the orders query, accountants do not see the incognito contributions
    const includeIncognito = req.remoteUser.isAdminOfCollective(collective) && checkScope(req, 'incognito');
    if (collective.isIncognito && !includeIncognito) {
      return [];
    }
    return getConsolidatedInvoicesData(collective, { includeIncognito });
  },
};

export const AccountFields = {
  ...accountFieldsDefinition(),
  id: {
    type: new GraphQLNonNull(GraphQLString),
    resolve(collective: Collective) {
      if (isEntityMigratedToPublicId(EntityShortIdPrefix.Collective, collective.createdAt)) {
        return collective.publicId;
      } else {
        return idEncode(collective.id, IDENTIFIER_TYPES.ACCOUNT);
      }
    },
  },
  legacyId: {
    type: new GraphQLNonNull(GraphQLInt),
    resolve(collective: Collective) {
      return collective.id;
    },
  },
  type: {
    type: new GraphQLNonNull(GraphQLAccountType),
    resolve(collective: Collective) {
      return invert(AccountTypeToModelMapping)[collective.type];
    },
  },
  imageUrl: {
    type: GraphQLString,
    args: {
      height: { type: GraphQLInt },
      format: {
        type: GraphQLImageFormat,
      },
    },
    resolve(collective: Collective, args: { height?: number; format?: string }) {
      return collective.getImageUrl(args);
    },
  },
  backgroundImageUrl: {
    type: GraphQLString,
    args: {
      height: { type: GraphQLInt },
      format: {
        type: GraphQLImageFormat,
      },
    },
    resolve(collective: Collective, args: { height?: number; format?: string }) {
      return collective.getBackgroundImageUrl(args);
    },
  },
  rawImageUrl: {
    type: GraphQLString,
    description: 'The stored image URL. Only for the Open Collective images service.',
    resolve(collective: Collective, _args: unknown, req: express.Request) {
      assertImagesService(req);
      return collective.image;
    },
  },
  rawBackgroundImageUrl: {
    type: GraphQLString,
    description: 'The stored background image URL. Only for the Open Collective images service.',
    resolve(collective: Collective, _args: unknown, req: express.Request) {
      assertImagesService(req);
      return collective.backgroundImage;
    },
  },
  updatedAt: {
    type: GraphQLDateTime,
    resolve(collective: Collective) {
      return collective.updatedAt || collective.createdAt;
    },
  },
  isArchived: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description: 'Returns whether this account is archived',
    resolve(collective: Collective) {
      return Boolean(collective.deactivatedAt && !collective.isActive);
    },
  },
  isFrozen: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description: 'Whether this account is frozen',
    resolve(collective: Collective) {
      return get(collective, `data.features.${FEATURE.ALL}`) === false;
    },
  },
  isSuspended: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description: 'Whether this account is suspended',
    resolve(collective: Collective) {
      return get(collective, `data.isSuspended`) === true;
    },
  },
  hasPublicProfile: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description: 'Whether this account has a public profile that can be linked to',
    async resolve(collective: Collective, _: unknown, req: express.Request) {
      const status = await getFeatureStatusResolver(FEATURE.PUBLIC_PROFILE)(collective, _, req);
      return status === FEATURE_STATUS.ACTIVE;
    },
  },
  isHost: {
    type: new GraphQLNonNull(GraphQLBoolean),
    deprecationReason: '2025-11-21: use hasMoneyManagement or hasHosting on the Organization object instead.',
    description: 'Returns whether the account has money management activated.',
    resolve(collective: Collective) {
      return Boolean(collective.hasMoneyManagement);
    },
  },
  isAdmin: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description: 'Returns true if the remote user is an admin of this account',
    resolve(collective: Collective, _: unknown, req: express.Request) {
      return Boolean(req.remoteUser?.isAdminOfCollective(collective));
    },
  },
  ...HasMembersFields,
  ...IsMemberOfFields,
  emails: {
    type: new GraphQLList(new GraphQLNonNull(GraphQLEmailAddress)),
    description:
      'Returns the emails of the account. Individuals only have one, but organizations can have multiple emails. Scope: "email".',
    async resolve(collective: Collective, _: unknown, req: express.Request) {
      if (!checkScope(req, 'email') || !(await req.loaders.Collective.canSeePrivateProfileInfo.load(collective.id))) {
        return null;
      }

      return req.loaders.Member.adminUserEmailsForCollective.load(collective);
    },
  },

  transactions: accountTransactions,
  orders: accountOrders,
  expenses: {
    type: new GraphQLNonNull(GraphQLExpenseCollection),
    args: {
      direction: {
        type: GraphQLExpenseDirection,
      },
      ...ExpensesCollectionQueryArgs,
    },
    resolve(
      collective: Collective,
      args: Parameters<typeof ExpensesCollectionQueryResolver>[1] & { direction?: string },
      req: express.Request,
    ) {
      const accountConditions: {
        fromAccount?: { legacyId: number };
        account?: { legacyId: number };
        includeSubmittedByAccount?: boolean;
      } = {};
      if (args.direction === 'SUBMITTED') {
        accountConditions['fromAccount'] = { legacyId: collective.id };
      } else if (args.direction === 'RECEIVED') {
        accountConditions['account'] = { legacyId: collective.id };
      } else {
        // No direction: expenses submitted by OR received by the account
        accountConditions['account'] = { legacyId: collective.id };
        accountConditions['includeSubmittedByAccount'] = true;
      }

      args = omit({ ...args, ...accountConditions }, ['direction']);
      return ExpensesCollectionQueryResolver(undefined, args, req);
    },
  },
  conversations: {
    type: new GraphQLNonNull(GraphQLConversationCollection),
    args: {
      limit: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 15 },
      offset: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 0 },
      tag: {
        type: GraphQLString,
        description: 'Only return conversations matching this tag',
      },
    },
    async resolve(
      collective: Collective,
      { limit, offset, tag }: { limit: number; offset: number; tag?: string },
      req: express.Request,
    ) {
      if (!(await canSeePrivateAccount(req, collective))) {
        return { nodes: [], totalCount: 0, limit, offset };
      }

      const query: {
        where: { CollectiveId: number; tags?: { [Op.contains]: string[] } };
        order: Order;
        limit?: number;
        offset?: number;
      } = { where: { CollectiveId: collective.id }, order: [['createdAt', 'DESC']] as Order };
      if (limit) {
        query['limit'] = limit;
      }
      if (offset) {
        query['offset'] = offset;
      }
      if (tag) {
        query.where['tags'] = { [Op.contains]: [tag] };
      }
      const result = await models.Conversation.findAndCountAll(query);
      return { nodes: result.rows, totalCount: result.count, limit, offset };
    },
  },
  conversationsTags: {
    type: new GraphQLList(GraphQLTagStats),
    description: "Returns conversation's tags for collective sorted by popularity",
    args: {
      limit: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 30 },
    },
    async resolve(collective: Collective, { limit }: { limit: number }, req: express.Request) {
      if (!(await canSeePrivateAccount(req, collective))) {
        return [];
      }

      return models.Conversation.getMostPopularTagsForCollective(collective.id, limit);
    },
  },
  expensesTags: {
    extensions: { cost: { weight: CostTier.Aggregate } },
    type: new GraphQLList(GraphQLTagStats),
    description: 'Returns expense tags for collective sorted by popularity',
    args: {
      limit: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 30 },
    },
    async resolve(collective: Collective, { limit }: { limit: number }, req: express.Request) {
      if (!(await canSeePrivateAccount(req, collective))) {
        return [];
      }

      return models.Expense.getMostPopularExpenseTagsForCollective(collective.id, limit);
    },
  },
  payoutMethods: {
    type: new GraphQLList(new GraphQLNonNull(GraphQLPayoutMethod)),
    extensions: { cost: { listSize: 20 } },
    description:
      'The list of payout methods that this collective can use to get paid. In most cases, admin only and scope: "expenses".',
    args: {
      includeArchived: {
        type: GraphQLBoolean,
        defaultValue: false,
        description: 'Whether to include archived payout methods',
      },
    },
    async resolve(collective: Collective, args: { includeArchived?: boolean }, req: express.Request) {
      if (!req.remoteUser?.isAdminOfCollective(collective) || !checkScope(req, 'expenses')) {
        return null;
      }

      const loader = args.includeArchived
        ? req.loaders.PayoutMethod.allByCollectiveId
        : req.loaders.PayoutMethod.byCollectiveId;

      const payoutMethods: PayoutMethod[] = await loader.load(collective.id);

      const filteredPayoutMethods = payoutMethods.filter(pm => {
        if (pm.type === PayoutMethodTypes.STRIPE && collective.id !== PlatformConstants.OfitechCollectiveId) {
          return false;
        }

        return true;
      });

      return orderBy(filteredPayoutMethods, 'id', 'asc');
    },
  },
  paymentMethods: {
    type: new GraphQLList(GraphQLPaymentMethod),
    extensions: { cost: { listSize: 100 } },
    args: {
      type: {
        type: new GraphQLList(GraphQLPaymentMethodType),
      },
      enumType: {
        type: new GraphQLList(GraphQLPaymentMethodType),
        deprecationReason: '2021-08-20: use type instead from now',
      },
      service: { type: new GraphQLList(GraphQLPaymentMethodService) },
      includeExpired: {
        type: GraphQLBoolean,
        description:
          'Whether to include expired payment methods. Payment methods expired since more than 6 months will never be returned.',
      },
    },
    description:
      'The list of payment methods that this collective can use to pay for Orders. Admin or Host only. Scope: "orders".',
    async resolve(
      collective: Collective,
      args: { type?: string[]; enumType?: string[]; service?: string[]; includeExpired?: boolean },
      req: express.Request,
    ) {
      if (!req.remoteUser?.isAdminOfCollectiveOrHost(collective) || !checkScope(req, 'orders')) {
        return null;
      }

      const now = new Date();
      const paymentMethods = await req.loaders.PaymentMethod.findByCollectiveId.load(collective.id);

      return paymentMethods.filter(pm => {
        if (args.enumType && !args.enumType.map(t => t.toLowerCase()).includes(pm.type)) {
          return false;
        } else if (args.type && !args.type.map(t => t.toLowerCase()).includes(pm.type)) {
          return false;
        } else if (args.service && !args.service.map(s => s.toLowerCase()).includes(pm.service)) {
          return false;
        } else if (pm.data?.hidden) {
          return false;
        } else if (pm.service === 'stripe' && !pm.saved) {
          return false;
        } else if (!args.includeExpired && pm.expiryDate && pm.expiryDate <= now) {
          return false;
          // Exclude unclaimed Gift Cards
        } else if (pm.type === 'giftcard' && !pm.confirmedAt) {
          return false;
        }

        return true;
      });
    },
  },
  paymentMethodsWithPendingConfirmation: {
    type: new GraphQLList(GraphQLPaymentMethod),
    extensions: { cost: { listSize: 10 } },
    description:
      'The list of payment methods for this account that are pending a client confirmation (3D Secure / SCA)',
    async resolve(collective: Collective, _: unknown, req: express.Request) {
      if (!req.remoteUser?.isAdminOfCollective(collective)) {
        return null;
      }

      return models.PaymentMethod.findAll({
        where: { CollectiveId: collective.id },
        group: ['PaymentMethod.id'],
        include: [
          {
            model: models.Order,
            required: true,
            attributes: [],
            include: [{ model: models.Subscription, required: true, attributes: [], where: { isActive: true } }],
            where: {
              data: { needsConfirmation: true },
              status: {
                [Op.in]: ['REQUIRE_CLIENT_CONFIRMATION', 'ERROR', 'PENDING'],
              },
            },
          },
        ],
      });
    },
  },
  connectedAccounts: {
    type: new GraphQLList(GraphQLConnectedAccount),
    extensions: { cost: { listSize: 20 } },
    description: 'The list of connected accounts (Stripe, PayPal, etc ...). Admin only. Scope: "connectedAccounts".',
    // Only for admins, no pagination
    args: {
      service: {
        type: GraphQLConnectedAccountService,
        description: 'Filter connected accounts by service',
      },
    },
    async resolve(collective: Collective, args: { service?: string }, req: express.Request) {
      if (!req.remoteUser?.isAdminOfCollective(collective) || !checkScope(req, 'connectedAccounts')) {
        return null;
      }

      const connectedAccounts = await req.loaders.Collective.connectedAccounts.load(collective.id);
      if (args.service) {
        return connectedAccounts.filter(ca => ca.service === args.service);
      }
      return connectedAccounts;
    },
  },
  categories: {
    type: new GraphQLNonNull(new GraphQLList(GraphQLString)),
    resolve(collective: Collective) {
      return get(collective.data, 'categories', []);
    },
  },
  webhooks: accountWebhooks,
  paymentReceipts: accountPaymentReceipts,
  permissions: {
    type: new GraphQLNonNull(GraphQLAccountPermissions),
    description: 'Logged-in user permissions on an account',
    resolve: (collective: Collective) => collective, // Individual resolvers in `AccountPermissions`
  },
  hostApplicationRequests: {
    type: new GraphQLNonNull(GraphQLHostApplicationCollection),
    description: 'Host application requests. Scope: "applications".',
    args: {
      ...CollectionArgs,
      orderBy: {
        type: new GraphQLNonNull(GraphQLChronologicalOrderInput),
        defaultValue: CHRONOLOGICAL_ORDER_INPUT_DEFAULT_VALUE,
        description: 'Order of the results',
      },
      status: {
        type: GraphQLHostApplicationStatus,
        description: 'Filter applications by status',
      },
    },
    async resolve(
      account: Collective,
      args: { limit: number; offset: number; orderBy: { field: string; direction: string }; status?: string },
      req: express.Request,
    ) {
      checkRemoteUserCanUseApplications(req);
      if (!req.remoteUser?.isAdmin(account.id)) {
        throw new Unauthorized(
          'You need to be logged in as an admin of the collective to see its host applications requests',
        );
      }

      const where = {
        CollectiveId: account.id,
        ...(args.status && { status: args.status }),
      };

      return {
        limit: args.limit,
        offset: args.offset,
        totalCount: () =>
          models.HostApplication.count({
            where,
          }),
        nodes: () =>
          models.HostApplication.findAll({
            order: [[args.orderBy.field, args.orderBy.direction]],
            where,
            limit: args.limit,
            offset: args.offset,
            include: [
              {
                model: models.Collective,
                as: 'collective',
              },
              {
                model: models.Collective,
                as: 'host',
              },
            ],
          }),
      };
    },
  },
};
