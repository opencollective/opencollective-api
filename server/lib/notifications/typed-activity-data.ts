import type { CreationOptional } from 'sequelize';

import type ActivityTypes from '../../constants/activities';
import type { CollectiveType } from '../../constants/collectives';
import type { SupportedCurrency } from '../../constants/currencies';
import type OrderStatuses from '../../constants/order-status';
import type { PlatformSubscriptionPlan } from '../../constants/plans';
import type MemberRoles from '../../constants/roles';
import type Application from '../../models/Application';
import type Collective from '../../models/Collective';
import type Comment from '../../models/Comment';
import type ConnectedAccount from '../../models/ConnectedAccount';
import type Expense from '../../models/Expense';
import type ExpenseItem from '../../models/ExpenseItem';
import type { ExportRequestTypes } from '../../models/ExportRequest';
import type LegalDocument from '../../models/LegalDocument';
import type MemberInvitation from '../../models/MemberInvitation';
import type Order from '../../models/Order';
import type PaymentMethod from '../../models/PaymentMethod';
import type PayoutMethod from '../../models/PayoutMethod';
import type Subscription from '../../models/Subscription';
import type Tier from '../../models/Tier';
import type Transaction from '../../models/Transaction';
import type Update from '../../models/Update';
import type User from '../../models/User';
import type VirtualCard from '../../models/VirtualCard';
import type VirtualCardRequest from '../../models/VirtualCardRequest';

/**
 * The `data` of the activities, by type: the contract between where an activity is created and where it is read.
 * `Activity.create` gives a compile error when the `data` of a declared type does not match. A property is required
 * when its email template or its case in `email.ts` reads it; the others are optional. Other properties are allowed
 * (see `ExtraData`). A type that is not listed has no declared `data` yet.
 */
type DeclaredActivityData = {
  [ActivityTypes.CONNECTED_ACCOUNT_REMOVED]: {
    connectedAccount?: ConnectedAccount['activity'];
    message: string;
    collective: Collective['minimal'];
  };
  [ActivityTypes.COLLECTIVE_APPLY]: {
    host: Pick<Collective, 'id' | 'name' | 'slug' | 'hostFeePercent'>;
    collective: Pick<
      Collective,
      | 'id'
      | 'name'
      | 'twitterHandle'
      | 'githubHandle'
      | 'website'
      | 'description'
      | 'currency'
      | 'tags'
      | 'slug'
      | 'hostFeePercent'
      | 'settings'
    >;
    user: { email: string; collective: Partial<Collective> };
    application: { message: string | undefined; customData: object | undefined };
  };
  [ActivityTypes.COLLECTIVE_REJECTED]: {
    collective: Collective['info'];
    host: Collective['info'];
    user?: { email: string };
    rejectionReason: string | null;
  };
  [ActivityTypes.COLLECTIVE_FROZEN]: {
    collective: Collective['info'];
    host: Collective['info'];
    message: string;
    pauseExistingRecurringContributions: boolean;
    messageForContributors?: string;
  };
  [ActivityTypes.COLLECTIVE_UNFROZEN]: {
    collective: Collective['info'];
    host: Collective['info'];
    message: string;
    messageForContributors?: string;
  };
  [ActivityTypes.COLLECTIVE_CONVERSATION_CREATED]: {
    conversation: {
      id: number;
      publicId: `conv_${string}`;
      hashId: string;
      slug: string;
      title: string;
      summary: string;
      tags: string[] | null;
      FromCollectiveId: number;
      CollectiveId: number;
      RootCommentId: number | null;
      CreatedByUserId: number;
    };
  };
  [ActivityTypes.TAXFORM_INVALIDATED]: {
    document?: Partial<LegalDocument>;
    collective: Collective['info'];
    host: Collective['info'];
    message: string;
  };
  [ActivityTypes.COLLECTIVE_VIRTUAL_CARD_SUSPENDED_DUE_TO_INACTIVITY]: {
    virtualCard: VirtualCard['info'];
    host: Collective['info'];
    collective: Collective['info'];
  };
  [ActivityTypes.COLLECTIVE_VIRTUAL_CARD_DELETED]: {
    virtualCard: VirtualCard['info'];
    collective: Collective['info'];
    host: Collective['info'];
    deletedBy: Collective['info'];
  };
  [ActivityTypes.COLLECTIVE_VIRTUAL_CARD_REQUEST_APPROVED]: {
    host?: Collective['activity'];
    collective: Collective['activity'];
    userCollective: Collective['activity'];
    user?: User['minimal'];
    virtualCardRequest: VirtualCardRequest['info'];
  };
  [ActivityTypes.COLLECTIVE_VIRTUAL_CARD_REQUEST_REJECTED]: {
    host?: Collective['activity'];
    collective: Collective['activity'];
    userCollective: Collective['activity'];
    user?: User['minimal'];
    virtualCardRequest: VirtualCardRequest['info'];
  };
  [ActivityTypes.VIRTUAL_CARD_REQUESTED]: {
    host: Collective['activity'];
    collective: {
      path: string;
      id: number;
      publicId: `acc_${string}`;
      type: CreationOptional<CollectiveType | null>;
      slug: string;
      name: string;
      legalName: string | null;
      company: string | null;
      website: string | null;
      isIncognito: CreationOptional<boolean | null>;
      isGuest: boolean;
      twitterHandle: string | null;
      githubHandle: string | null;
      repositoryUrl: string | null;
      description: string | null;
      previewImage: string | null;
      hasHosting: CreationOptional<boolean>;
      isPrivate: CreationOptional<boolean>;
    };
    userCollective: Collective['activity'];
    user: User['minimal'];
    notes?: string;
    budget?: number;
    purpose?: string;
    virtualCardRequest: VirtualCardRequest['info'];
  };
  [ActivityTypes.VIRTUAL_CARD_CHARGE_DECLINED]: {
    reason: string;
    cardName: string | null;
    isSystem?: boolean;
  };
  [ActivityTypes.VIRTUAL_CARD_PURCHASE]: {
    VirtualCardId?: string;
    collective: Collective['activity'];
    expense: Expense['info'];
    amount: number;
    currency: SupportedCurrency;
  };
  [ActivityTypes.COLLECTIVE_MEMBER_INVITED]: {
    role: string;
    invitation: Pick<MemberInvitation, 'id' | 'description' | 'role' | 'since'>;
    collective: Collective['activity'];
    memberCollective: Collective['activity'];
    invitedByUser: { collective: Collective['activity'] | undefined } | null;
    skipDefaultAdmin: boolean;
    privateNote: string | null;
    isNewUser: boolean;
  };
  [ActivityTypes.EXPORT_REQUEST_COMPLETED]: {
    exportRequest: { id: number; publicId: `er_${string}`; name: string; type: ExportRequestTypes };
    collective: Collective['info'];
  };
  [ActivityTypes.EXPORT_REQUEST_FAILED]: {
    exportRequest: { id: number; publicId: `er_${string}`; name: string; type: ExportRequestTypes; error: string };
    collective: Collective['info'];
  };
  [ActivityTypes.COLLECTIVE_UPDATE_PUBLISHED]: {
    // Replaced by their `info` when the activity is sent by email
    fromCollective: Collective['activity'] | Collective['info'] | undefined;
    collective: Collective['activity'] | Collective['info'];
    update: Partial<Update>;
    url: string;
  };
  [ActivityTypes.COLLECTIVE_CONTACT]: {
    fromCollective: Collective;
    collective: Collective;
    user: User;
    subject: string | null;
    message: string;
  };
  [ActivityTypes.CONTRIBUTION_REFUNDED]: {
    collective: Collective['minimal'];
    host?: Collective['minimal'];
    user?: User['minimal'];
    fromCollective: Collective['minimal'];
    order?: Partial<Order>;
    refundCount?: number;
    refundedTransactionIds?: number[];
    messageForContributors: string | null;
    messageSource?: string;
    hostAction: { cancel: boolean; refund: boolean; removeAsContributor: boolean };
  };
  [ActivityTypes.SUBSCRIPTION_READY_TO_BE_RESUMED]: {
    order?: Partial<Order>;
    subscription?: Subscription;
    fromCollective: Collective['minimal'];
    collective: Collective['minimal'];
    messageForContributors: unknown;
    messageSource: string;
    reminder: number;
    nbRemindersLeft: number;
  };
  [ActivityTypes.ORDER_CANCELED_ARCHIVED_COLLECTIVE]: {
    order?: Partial<Order>;
    collective: Collective['info'];
    fromCollective: Collective['minimal'];
  };
  [ActivityTypes.ORDER_PENDING]: {
    account?: string;
    order?: Partial<Order>;
    user?: Partial<User>;
    collective: Collective['info'];
    host?: Collective['info'];
    fromCollective: Collective['activity'];
    subscriptionsLink?: string;
    instructions: string | null;
    paymentMethodName: string | null;
  };
  [ActivityTypes.ORDER_PENDING_CONTRIBUTION_NEW]: {
    order?: Partial<Order>;
    collective: Collective['info'];
    host: Collective['info'];
    fromCollective: Collective['activity'];
    pendingOrderLink: string;
    replyTo: string;
    isSystem?: boolean;
  };
  [ActivityTypes.ORDER_PENDING_CONTRIBUTION_REMINDER]: {
    order?: Partial<Order>;
    collective: Collective['info'];
    host: Collective['info'];
    fromCollective: Collective['activity'];
    viewDetailsLink: string;
    isSystem?: boolean;
  };
  [ActivityTypes.ORDER_PROCESSING]: {
    order?: Partial<Order>;
    user?: Partial<User>;
    collective: Collective['info'];
    host?: Collective['info'];
    fromCollective: Collective['activity'];
    paymentProcessorUrl?: string | null;
  };
  [ActivityTypes.ORDER_PAYMENT_FAILED]: {
    order?: Partial<Order>;
    user?: Partial<User>;
    collective: Collective['info'];
    host?: Collective['info'];
    fromCollective: Collective['activity'];
    reason: string;
    paymentProcessorUrl?: string | null;
  };
  [ActivityTypes.PAYMENT_FAILED]: {
    lastAttempt: boolean;
    order?: Partial<Order>;
    collective: Collective['info'];
    fromCollective: Collective['minimal'];
    subscriptionsLink: string;
    errorMessage: undefined;
    isSystem?: boolean;
    reason?: undefined;
    paymentProcessorUrl?: string | null;
  };
  [ActivityTypes.PAYMENT_CREDITCARD_CONFIRMATION]: {
    order?: Partial<Order>;
    collective: Collective['info'];
    fromCollective: Collective['minimal'];
    confirmOrderLink: string;
    paymentMethod?: Partial<PaymentMethod>;
    paymentProcessorUrl?: string | null;
  };
  [ActivityTypes.PAYMENT_CREDITCARD_EXPIRING]: {
    id?: number;
    CollectiveId?: number;
    collectiveName: string;
    brand: string;
    name: string;
    updateDetailsLink: string;
    reminder: boolean;
    isSystem?: boolean;
  };
  [ActivityTypes.OAUTH_APPLICATION_AUTHORIZED]: {
    application: Partial<Application>;
    collective: Collective['minimal'];
    scope: string[];
  };
  [ActivityTypes.ACTIVATED_MONEY_MANAGEMENT]: {
    collective: Collective['info'];
  };
  [ActivityTypes.DEACTIVATED_MONEY_MANAGEMENT]: {
    collective: Collective['info'];
  };
  [ActivityTypes.ACTIVATED_HOSTING]: {
    collective: Collective['info'];
  };
  [ActivityTypes.DEACTIVATED_HOSTING]: {
    collective: Collective['info'];
  };
  [ActivityTypes.PLATFORM_SUBSCRIPTION_UPDATED]: {
    account: Collective['info'];
    user?: Partial<User>;
    previousPlan: Partial<PlatformSubscriptionPlan> | null;
    newPlan: Partial<PlatformSubscriptionPlan>;
    nextBillingDate: Date;
    notify?: boolean;
    startDate: Date;
    isAutomaticMigration: boolean;
    isSystem?: boolean;
  };
  [ActivityTypes.TICKET_CONFIRMED]: {
    EventCollectiveId: number;
    UserId?: number;
    recipient: { name: string };
    order?: Partial<Order>;
    tier?: Partial<Tier>;
    host?: Collective['info'] | Record<string, never>;
    customMessage?: string;
  };
  [ActivityTypes.COLLECTIVE_APPROVED]: {
    collective: Collective['info'];
    host: Collective['info'];
    user?: { email: string } | { email: string | undefined };
  };
  [ActivityTypes.COLLECTIVE_MEMBER_CREATED]: {
    collective: {
      urlPath: string;
      id: number;
      publicId: `acc_${string}`;
      type: CreationOptional<CollectiveType | null>;
      name: string;
      image: string | null;
      slug: string;
      isIncognito: CreationOptional<boolean | null>;
      twitterHandle: string | null;
      githubHandle: string | null;
      repositoryUrl: string | null;
      publicUrl: string;
      hasHosting: CreationOptional<boolean>;
      isPrivate: CreationOptional<boolean>;
    };
    member: {
      memberCollective: Collective['activity'];
      memberCollectiveUser: Partial<User> | undefined;
      publicId: `mem_${string}`;
      role: MemberRoles;
      description: string | null;
      publicMessage: string | null;
      CreatedByUserId: number;
      CollectiveId: number;
      MemberCollectiveId: number;
      createdAt: Date;
      updatedAt: Date;
      deletedAt: Date | undefined;
      since: Date;
    };
    order?:
      | (Omit<Partial<Order>, 'tier' | 'subscription'> & {
          tier?: Tier['minimal'];
          subscription: { interval: Subscription['interval'] | undefined };
        })
      | null;
  };
  [ActivityTypes.COLLECTIVE_CREATED]: {
    collective: Collective['info'];
  };
  [ActivityTypes.ORGANIZATION_COLLECTIVE_CREATED]: {
    collective: Collective['info'];
  };
  [ActivityTypes.SUBSCRIPTION_CANCELED]: {
    subscription?: Subscription;
    collective: Collective['minimal'];
    host?: Collective['minimal'];
    user?: User['minimal'];
    fromCollective: Collective['minimal'];
    order?: Partial<Order>;
    previousStatus?: CreationOptional<OrderStatuses> | string;
    messageForContributors?: (string | null) | string;
    messageSource?: string | ('HOST' | 'PLATFORM' | 'COLLECTIVE');
    hostAction?: { cancel: boolean; refund: boolean; removeAsContributor: boolean };
    reason?: string;
    reasonCode?:
      | string
      | (
          | 'PAUSED'
          | 'DELETED_TIER'
          | 'ARCHIVED_ACCOUNT'
          | 'ARCHIVED_CONTRIBUTOR'
          | 'UNHOSTED_COLLECTIVE'
          | 'CHANGED_HOST'
          | 'CANCELLED_ORDER'
        );
    tier?: Partial<Tier>;
    notify?: false;
    paypalStatus?: 'APPROVED' | 'EXPIRED' | 'ACTIVE' | 'APPROVAL_PENDING' | 'SUSPENDED' | 'CANCELLED';
    paypalStatusUpdateTime?: Date | null;
  };
  [ActivityTypes.COLLECTIVE_UNHOSTED]: {
    collective: Collective['info'];
    host: Collective['info'];
    message?: string;
    messageForContributors?: string;
    pauseContributions?: boolean;
    isHostAdmin: boolean;
    isAccountAdmin?: boolean;
  };
  [ActivityTypes.ORDER_PENDING_RECEIVED]: {
    order: Partial<Order> & { expectedAt?: Date; memo?: string };
    fromAccountInfo?: { name?: string; email?: string };
    fromCollective: Collective['info'];
    host: Collective['info'];
    toCollective: Collective['info'];
    tierName?: string;
    isPendingContribution?: boolean;
  };
  [ActivityTypes.ORDER_PENDING_CREATED]: {
    order: Partial<Order> & { expectedAt?: Date; memo?: string };
    fromAccountInfo?: { name?: string; email?: string };
    fromCollective: Collective['info'];
    host: Collective['info'];
    toCollective: Collective['info'];
    tierName?: string;
  };
  [ActivityTypes.CONTRIBUTION_REJECTED]: {
    rejectionReason: string;
    reason?: string;
    collective: Collective['info'];
    fromCollective: Collective['info'];
  };
  [ActivityTypes.COLLECTIVE_VIRTUAL_CARD_ADDED]: {
    assignee?: Collective['activity'];
    collective: Collective['activity'];
    host: Collective['activity'];
    virtualCardRequest?: VirtualCardRequest['info'];
  };
  [ActivityTypes.COLLECTIVE_VIRTUAL_CARD_SUSPENDED]: {
    virtualCard: VirtualCard['info'];
    host: Collective['info'];
    collective: Collective['info'];
    expenses?: Array<Expense['info'] & { url: string }>;
    daysLeft?: number;
    isSystem?: boolean;
  };
  [ActivityTypes.SUBSCRIPTION_PAUSED]: {
    subscription?: Subscription;
    collective: Collective['minimal'];
    fromCollective?: Collective['minimal'];
    reasonCode?:
      | 'PAUSED'
      | 'DELETED_TIER'
      | 'ARCHIVED_ACCOUNT'
      | 'ARCHIVED_CONTRIBUTOR'
      | 'UNHOSTED_COLLECTIVE'
      | 'CHANGED_HOST'
      | 'CANCELLED_ORDER';
    reason?: string;
    messageForContributors?: string;
    messageSource?: 'HOST' | 'PLATFORM' | 'COLLECTIVE';
    order?: Partial<Order>;
    tier?: Partial<Tier>;
  };
  [ActivityTypes.COLLECTIVE_VIRTUAL_CARD_MISSING_RECEIPTS]: {
    expenses: Array<Expense['info'] & { url: string }>;
    virtualCard: VirtualCard['info'];
    host?: Collective['info'];
    collective: Collective['info'];
    daysLeft: number;
    isSystem?: boolean;
  };
};

/** The activities created by `Expense#createActivity`, they all have the same `data` */
export type ExpenseActivityType =
  | ActivityTypes.COLLECTIVE_EXPENSE_CREATED
  | ActivityTypes.COLLECTIVE_EXPENSE_DELETED
  | ActivityTypes.COLLECTIVE_EXPENSE_UPDATED
  | ActivityTypes.COLLECTIVE_EXPENSE_REJECTED
  | ActivityTypes.COLLECTIVE_EXPENSE_APPROVED
  | ActivityTypes.COLLECTIVE_EXPENSE_RE_APPROVAL_REQUESTED
  | ActivityTypes.COLLECTIVE_EXPENSE_UNAPPROVED
  | ActivityTypes.COLLECTIVE_EXPENSE_MOVED
  | ActivityTypes.COLLECTIVE_EXPENSE_PAID
  | ActivityTypes.COLLECTIVE_EXPENSE_MARKED_AS_UNPAID
  | ActivityTypes.COLLECTIVE_EXPENSE_MARKED_AS_SPAM
  | ActivityTypes.COLLECTIVE_EXPENSE_MARKED_AS_INCOMPLETE
  | ActivityTypes.COLLECTIVE_EXPENSE_PROCESSING
  | ActivityTypes.COLLECTIVE_EXPENSE_PUT_ON_HOLD
  | ActivityTypes.COLLECTIVE_EXPENSE_RELEASED_FROM_HOLD
  | ActivityTypes.COLLECTIVE_EXPENSE_SCHEDULED_FOR_PAYMENT
  | ActivityTypes.COLLECTIVE_EXPENSE_UNSCHEDULED_FOR_PAYMENT
  | ActivityTypes.COLLECTIVE_EXPENSE_ERROR
  | ActivityTypes.COLLECTIVE_EXPENSE_PAYMENT_ERROR
  | ActivityTypes.COLLECTIVE_EXPENSE_INVITE_DRAFTED
  | ActivityTypes.COLLECTIVE_EXPENSE_INVITE_DECLINED
  | ActivityTypes.COLLECTIVE_EXPENSE_RECURRING_DRAFTED
  | ActivityTypes.COLLECTIVE_EXPENSE_MISSING_RECEIPT
  | ActivityTypes.COLLECTIVE_EXPENSE_KYC_PAYOUT_METHOD_CHANGED
  | ActivityTypes.COLLECTIVE_EXPENSE_KYC_REQUESTED
  | ActivityTypes.COLLECTIVE_EXPENSE_KYC_VERIFIED
  | ActivityTypes.COLLECTIVE_EXPENSE_KYC_REVOKED;

/** What `Expense#createActivity` accepts to add to the `data` of its activity */
export type ExpenseActivityExtraData = {
  isManualPayout?: boolean;
  // A message or the error returned by the payment provider
  error?: unknown;
  errorRetrievalFailed?: boolean;
  payee?: { id?: number; slug?: string; name?: string; email?: string };
  draftKey?: string;
  inviteUrl?: string;
  recipientNote?: string;
  message?: string;
  event?: unknown;
  isSystem?: boolean;
  notify?: boolean;
  notifyCollective?: boolean;
  reference?: string;
  estimatedDelivery?: string;
  previousData?: unknown;
  newData?: unknown;
  taxForm?: unknown;
  payoutResponse?: unknown;
  payoutItem?: unknown;
};

/** An item of an expense, as added to the `data` of its activities. Items still being edited are partial */
export type ExpenseActivityItem = Partial<
  Pick<
    ExpenseItem,
    | 'id'
    | 'incurredAt'
    | 'description'
    | 'amount'
    | 'currency'
    | 'expenseCurrencyFxRate'
    | 'expenseCurrencyFxRateSource'
  >
> & { url?: string };

/** The `data` of the activities created by `Expense#createActivity` */
export type ExpenseActivityData = ExpenseActivityExtraData & {
  collective: Collective['minimal'] & { isActive: boolean | null };
  user: Collective['minimal'];
  fromCollective: Collective['minimal'];
  // `payoutMethodLabel` is added when the activity is sent
  expense: Expense['info'] & { payoutMethodLabel?: string };
  host?: Collective['minimal'];
  transaction?: Transaction['info'];
  amountInHostCurrency?: number;
  payoutMethod?: Pick<PayoutMethod, 'id' | 'type' | 'data'> | null;
  items?: false | Array<ExpenseActivityItem>;
  payee?: unknown;
  bill?: unknown;
  billPart?: unknown;
};

/** The activities created when a comment is created */
export type CommentActivityType =
  | ActivityTypes.COLLECTIVE_COMMENT_CREATED
  | ActivityTypes.CONVERSATION_COMMENT_CREATED
  | ActivityTypes.UPDATE_COMMENT_CREATED
  | ActivityTypes.EXPENSE_COMMENT_CREATED
  | ActivityTypes.ORDER_COMMENT_CREATED
  | ActivityTypes.HOST_APPLICATION_COMMENT_CREATED;

/** What the entity of a comment adds to the `data` of its activity. Readers add the accounts of the others */
export type CommentActivityExtraData = {
  fromCollective?: Collective['activity'] | Collective['info'];
  collective?: Collective['activity'] | Collective['info'];
  expense?: Expense['info'];
  host?: Collective['info'];
};

/** The `data` of the activities created when a comment is created */
type CommentActivityData = CommentActivityExtraData & {
  CommentId: number;
  comment: Pick<Comment, 'id' | 'html' | 'type' | 'publicId' | 'mainCommenterRole'>;
  FromCollectiveId: number;
  ExpenseId?: number | null;
  UpdateId?: number | null;
  OrderId?: number | null;
  ConversationId?: number | null;
  HostApplicationId?: number | null;
};

export type ActivityDataByType = DeclaredActivityData & { [T in ExpenseActivityType]: ExpenseActivityData } & {
  [T in CommentActivityType]: CommentActivityData;
};
