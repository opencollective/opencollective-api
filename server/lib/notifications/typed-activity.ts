import type ActivityTypes from '../../constants/activities';
import type Activity from '../../models/Activity';

import type { ActivityDataByType } from './typed-activity-data';

/**
 * For each activity type, the columns that all its creation sites set to a value that is never null (checked with the
 * compiler on every `Activity.create`, `Activity.bulkCreate` and `Expense#createActivity` call, see
 * `typed-activity.test.ts`). A column that is not listed may be null. A type that is not listed has no creation site.
 */
type KnownColumns = {
  [ActivityTypes.ACCOUNTING_CATEGORIES_EDITED]: 'data' | 'CollectiveId' | 'UserId';
  [ActivityTypes.CONNECTED_ACCOUNT_ERROR]: 'data';
  [ActivityTypes.CONNECTED_ACCOUNT_REMOVED]: 'data';
  [ActivityTypes.COLLECTIVE_APPLY]: 'data' | 'CollectiveId' | 'HostCollectiveId' | 'UserId';
  [ActivityTypes.COLLECTIVE_APPROVED]: 'data' | 'CollectiveId' | 'HostCollectiveId';
  [ActivityTypes.COLLECTIVE_REJECTED]: 'data' | 'CollectiveId' | 'HostCollectiveId' | 'UserId';
  [ActivityTypes.COLLECTIVE_CREATED]: 'data' | 'CollectiveId' | 'UserId';
  [ActivityTypes.COLLECTIVE_EDITED]: 'data' | 'CollectiveId' | 'FromCollectiveId';
  [ActivityTypes.COLLECTIVE_DELETED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'UserId';
  [ActivityTypes.COLLECTIVE_ARCHIVED]: 'data';
  [ActivityTypes.COLLECTIVE_UNHOSTED]: 'data' | 'CollectiveId' | 'HostCollectiveId' | 'UserId';
  [ActivityTypes.COLLECTIVE_BALANCE_TRANSFERRED]:
    'data' | 'CollectiveId' | 'FromCollectiveId' | 'HostCollectiveId' | 'UserId' | 'OrderId';
  [ActivityTypes.COLLECTIVE_CONVERTED_TO_ORGANIZATION]: 'data' | 'CollectiveId' | 'FromCollectiveId';
  [ActivityTypes.ORGANIZATION_COLLECTIVE_CREATED]: 'data' | 'CollectiveId' | 'UserId';
  [ActivityTypes.ORGANIZATION_CONVERTED_TO_COLLECTIVE]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'UserId';
  [ActivityTypes.ORGANIZATION_CONVERTED_TO_VENDOR]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'HostCollectiveId';
  [ActivityTypes.COLLECTIVE_FROZEN]: 'data' | 'CollectiveId' | 'HostCollectiveId';
  [ActivityTypes.COLLECTIVE_UNFROZEN]: 'data' | 'CollectiveId' | 'HostCollectiveId';
  [ActivityTypes.COLLECTIVE_CONVERSATION_CREATED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'UserId';
  [ActivityTypes.UPDATE_COMMENT_CREATED]: 'data' | 'CollectiveId' | 'FromCollectiveId';
  [ActivityTypes.EXPENSE_COMMENT_CREATED]: 'data' | 'CollectiveId' | 'FromCollectiveId';
  [ActivityTypes.CONVERSATION_COMMENT_CREATED]: 'data' | 'CollectiveId' | 'FromCollectiveId';
  [ActivityTypes.ORDER_COMMENT_CREATED]: 'data' | 'CollectiveId' | 'FromCollectiveId';
  [ActivityTypes.HOST_APPLICATION_COMMENT_CREATED]: 'data' | 'CollectiveId' | 'FromCollectiveId';
  [ActivityTypes.COLLECTIVE_EXPENSE_CREATED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_DELETED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_UPDATED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_REJECTED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_APPROVED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_RE_APPROVAL_REQUESTED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_UNAPPROVED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_MOVED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'UserId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_PAID]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_MARKED_AS_UNPAID]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_MARKED_AS_SPAM]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_MARKED_AS_INCOMPLETE]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_PROCESSING]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_PUT_ON_HOLD]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_RELEASED_FROM_HOLD]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_SCHEDULED_FOR_PAYMENT]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_UNSCHEDULED_FOR_PAYMENT]:
    'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_ERROR]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_PAYMENT_ERROR]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_INVITE_DRAFTED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_INVITE_DECLINED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_RECURRING_DRAFTED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_MISSING_RECEIPT]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_KYC_PAYOUT_METHOD_CHANGED]:
    'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_KYC_REQUESTED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_KYC_VERIFIED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_EXPENSE_KYC_REVOKED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'ExpenseId';
  [ActivityTypes.TAXFORM_REQUEST]: 'data' | 'CollectiveId';
  [ActivityTypes.TAXFORM_RECEIVED]: 'data' | 'CollectiveId' | 'UserId';
  [ActivityTypes.TAXFORM_INVALIDATED]: 'data' | 'CollectiveId' | 'HostCollectiveId' | 'UserId';
  [ActivityTypes.COLLECTIVE_VIRTUAL_CARD_ADDED]: 'data' | 'CollectiveId' | 'HostCollectiveId' | 'UserId';
  [ActivityTypes.COLLECTIVE_VIRTUAL_CARD_MISSING_RECEIPTS]: 'data' | 'CollectiveId';
  [ActivityTypes.COLLECTIVE_VIRTUAL_CARD_RESUMED]: 'data' | 'CollectiveId' | 'HostCollectiveId' | 'UserId';
  [ActivityTypes.COLLECTIVE_VIRTUAL_CARD_SUSPENDED]: 'data' | 'CollectiveId';
  [ActivityTypes.COLLECTIVE_VIRTUAL_CARD_SUSPENDED_DUE_TO_INACTIVITY]: 'data' | 'CollectiveId' | 'HostCollectiveId';
  [ActivityTypes.COLLECTIVE_VIRTUAL_CARD_DELETED]: 'data' | 'CollectiveId' | 'HostCollectiveId' | 'UserId';
  [ActivityTypes.COLLECTIVE_VIRTUAL_CARD_REQUEST_APPROVED]: 'data' | 'UserId';
  [ActivityTypes.COLLECTIVE_VIRTUAL_CARD_REQUEST_REJECTED]: 'data' | 'UserId';
  [ActivityTypes.VIRTUAL_CARD_REQUESTED]: 'data' | 'CollectiveId' | 'HostCollectiveId' | 'UserId';
  [ActivityTypes.VIRTUAL_CARD_CHARGE_DECLINED]: 'data' | 'CollectiveId' | 'HostCollectiveId';
  [ActivityTypes.VIRTUAL_CARD_PURCHASE]: 'data' | 'CollectiveId' | 'UserId' | 'ExpenseId';
  [ActivityTypes.COLLECTIVE_MEMBER_INVITED]: 'data' | 'CollectiveId' | 'FromCollectiveId';
  [ActivityTypes.COLLECTIVE_MEMBER_CREATED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'UserId';
  [ActivityTypes.COLLECTIVE_CORE_MEMBER_ADDED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'UserId';
  [ActivityTypes.COLLECTIVE_CORE_MEMBER_INVITED]: 'data' | 'CollectiveId';
  [ActivityTypes.COLLECTIVE_CORE_MEMBER_INVITATION_DECLINED]: 'data' | 'CollectiveId' | 'FromCollectiveId';
  [ActivityTypes.COLLECTIVE_CORE_MEMBER_REMOVED]: 'data' | 'UserId';
  [ActivityTypes.COLLECTIVE_CORE_MEMBER_EDITED]: 'data' | 'UserId';
  [ActivityTypes.COLLECTIVE_TRANSACTION_CREATED]: 'data' | 'CollectiveId' | 'TransactionId';
  [ActivityTypes.TRANSACTIONS_IMPORT_CREATED]: 'data' | 'CollectiveId' | 'UserId';
  [ActivityTypes.TRANSACTIONS_IMPORT_ROW_UPDATED]: 'data' | 'CollectiveId';
  [ActivityTypes.EXPORT_REQUEST_COMPLETED]: 'data' | 'CollectiveId';
  [ActivityTypes.EXPORT_REQUEST_FAILED]: 'data' | 'CollectiveId';
  [ActivityTypes.COLLECTIVE_UPDATE_CREATED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'UserId';
  [ActivityTypes.COLLECTIVE_UPDATE_PUBLISHED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'UserId';
  [ActivityTypes.COLLECTIVE_CONTACT]: 'data' | 'CollectiveId' | 'UserId';
  [ActivityTypes.CONTRIBUTION_REJECTED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'OrderId';
  [ActivityTypes.CONTRIBUTION_REFUNDED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'UserId' | 'OrderId';
  [ActivityTypes.CONTRIBUTOR_REMOVED_BY_HOST]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'UserId' | 'OrderId';
  [ActivityTypes.CONTRIBUTOR_INFO_REQUESTED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'UserId';
  [ActivityTypes.SUBSCRIPTION_ACTIVATED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'OrderId';
  [ActivityTypes.SUBSCRIPTION_CANCELED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'OrderId';
  [ActivityTypes.SUBSCRIPTION_PAUSED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'OrderId';
  [ActivityTypes.SUBSCRIPTION_RESUMED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'UserId' | 'OrderId';
  [ActivityTypes.SUBSCRIPTION_READY_TO_BE_RESUMED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'OrderId';
  [ActivityTypes.TICKET_CONFIRMED]: 'data';
  [ActivityTypes.ORDER_CANCELED_ARCHIVED_COLLECTIVE]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'OrderId';
  [ActivityTypes.ORDER_PENDING]:
    'data' | 'CollectiveId' | 'FromCollectiveId' | 'HostCollectiveId' | 'UserId' | 'OrderId';
  [ActivityTypes.ORDER_PENDING_CONTRIBUTION_NEW]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'OrderId';
  [ActivityTypes.ORDER_PENDING_CONTRIBUTION_REMINDER]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'OrderId';
  [ActivityTypes.ORDER_PROCESSING]:
    'data' | 'CollectiveId' | 'FromCollectiveId' | 'HostCollectiveId' | 'UserId' | 'OrderId';
  [ActivityTypes.ORDER_PROCESSED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'OrderId';
  [ActivityTypes.ORDER_PAYMENT_FAILED]:
    'data' | 'CollectiveId' | 'FromCollectiveId' | 'HostCollectiveId' | 'UserId' | 'OrderId';
  [ActivityTypes.ORDER_REVIEW_OPENED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'OrderId';
  [ActivityTypes.ORDER_REVIEW_CLOSED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'OrderId';
  [ActivityTypes.ORDER_DISPUTE_CREATED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'OrderId';
  [ActivityTypes.ORDER_DISPUTE_CLOSED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'OrderId';
  [ActivityTypes.ORDER_UPDATED]: 'data' | 'CollectiveId' | 'OrderId';
  [ActivityTypes.ADDED_FUNDS_EDITED]:
    'data' | 'CollectiveId' | 'FromCollectiveId' | 'HostCollectiveId' | 'UserId' | 'OrderId';
  [ActivityTypes.VENDOR_CREATED]: 'data' | 'CollectiveId' | 'UserId';
  [ActivityTypes.VENDOR_EDITED]: 'data' | 'CollectiveId' | 'UserId';
  [ActivityTypes.VENDOR_DELETED]: 'data' | 'CollectiveId' | 'UserId';
  [ActivityTypes.MANUAL_PAYMENT_PROVIDER_CREATED]: 'data' | 'CollectiveId' | 'HostCollectiveId' | 'UserId';
  [ActivityTypes.MANUAL_PAYMENT_PROVIDER_UPDATED]: 'data' | 'CollectiveId' | 'HostCollectiveId' | 'UserId';
  [ActivityTypes.MANUAL_PAYMENT_PROVIDER_DELETED]: 'data' | 'CollectiveId' | 'HostCollectiveId' | 'UserId';
  [ActivityTypes.MANUAL_PAYMENT_PROVIDER_ARCHIVED]: 'data' | 'CollectiveId' | 'HostCollectiveId' | 'UserId';
  [ActivityTypes.ORDER_PENDING_CREATED]:
    'data' | 'CollectiveId' | 'FromCollectiveId' | 'HostCollectiveId' | 'UserId' | 'OrderId';
  [ActivityTypes.ORDER_PENDING_RECEIVED]:
    'data' | 'CollectiveId' | 'FromCollectiveId' | 'HostCollectiveId' | 'UserId' | 'OrderId';
  [ActivityTypes.ORDER_PENDING_EXPIRED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'UserId' | 'OrderId';
  [ActivityTypes.PAYMENT_FAILED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'OrderId';
  [ActivityTypes.PAYMENT_CREDITCARD_CONFIRMATION]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'OrderId';
  [ActivityTypes.PAYMENT_CREDITCARD_EXPIRING]: 'data';
  [ActivityTypes.USER_NEW_TOKEN]: 'data' | 'UserId';
  [ActivityTypes.USER_SIGNIN]: 'data' | 'UserId';
  [ActivityTypes.OAUTH_APPLICATION_AUTHORIZED]: 'data' | 'UserId';
  [ActivityTypes.TWO_FACTOR_METHOD_ADDED]: 'UserId';
  [ActivityTypes.TWO_FACTOR_METHOD_DELETED]: 'data' | 'UserId';
  [ActivityTypes.TWO_FACTOR_CODE_REQUESTED]: 'data' | 'UserId';
  [ActivityTypes.USER_CHANGE_EMAIL]: 'data' | 'UserId';
  [ActivityTypes.USER_PASSWORD_SET]: 'UserId';
  [ActivityTypes.ACTIVATED_MONEY_MANAGEMENT]: 'data' | 'CollectiveId' | 'FromCollectiveId';
  [ActivityTypes.DEACTIVATED_MONEY_MANAGEMENT]: 'data' | 'CollectiveId' | 'FromCollectiveId';
  [ActivityTypes.ACTIVATED_HOSTING]: 'data' | 'CollectiveId' | 'FromCollectiveId';
  [ActivityTypes.DEACTIVATED_HOSTING]: 'data' | 'CollectiveId' | 'FromCollectiveId';
  [ActivityTypes.FISCAL_HOST_NOTE_SET]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'HostCollectiveId' | 'UserId';
  [ActivityTypes.FISCAL_HOST_NOTE_REMOVED]:
    'data' | 'CollectiveId' | 'FromCollectiveId' | 'HostCollectiveId' | 'UserId';
  [ActivityTypes.AGREEMENT_CREATED]: 'data' | 'CollectiveId' | 'HostCollectiveId' | 'UserId';
  [ActivityTypes.AGREEMENT_EDITED]: 'data' | 'HostCollectiveId' | 'UserId';
  [ActivityTypes.AGREEMENT_DELETED]: 'data' | 'HostCollectiveId' | 'UserId';
  [ActivityTypes.PLATFORM_SUBSCRIPTION_UPDATED]: 'data' | 'CollectiveId';
  [ActivityTypes.PLATFORM_BILLING_OVERDUE_REMINDER]: 'data' | 'CollectiveId';
  [ActivityTypes.PLATFORM_BILLING_ADDITIONAL_CHARGES_NOTIFICATION]: 'data' | 'CollectiveId';
  [ActivityTypes.PLATFORM_SUBSCRIPTION_MISSING_ADDRESS_REMINDER]: 'data' | 'CollectiveId';
  [ActivityTypes.COLLECTIVE_COMMENT_CREATED]: 'data' | 'CollectiveId' | 'FromCollectiveId';
  [ActivityTypes.KYC_REQUESTED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'HostCollectiveId' | 'UserTokenId';
  [ActivityTypes.KYC_REVOKED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'HostCollectiveId' | 'UserId';
  [ActivityTypes.KYC_VERIFIED]: 'data' | 'CollectiveId' | 'FromCollectiveId' | 'HostCollectiveId' | 'UserId';
};

/**
 * What `data` can hold besides the properties of its type: readers add properties to it before sending the activity
 * (\`notify\` is read when it is created)
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the properties readers add are not declared yet
type ExtraData = Record<string, any> & { notify?: boolean };

/** The \`data\` of the activities that have it declared in \`ActivityDataByType\` */
type TypedData<T extends ActivityTypes> = T extends keyof ActivityDataByType
  ? { data: ActivityDataByType[T] & ExtraData }
  : unknown;

type ActivityOfType<T extends ActivityTypes> = Activity & { type: T } & TypedData<T> & {
    [Column in T extends keyof KnownColumns ? KnownColumns[T] : never]-?: NonNullable<Activity[Column]>;
  };

type DistributeActivityTypes<T extends ActivityTypes> = T extends ActivityTypes ? ActivityOfType<T> : never;

/**
 * An activity with what its creation sites guarantee for its type: narrowing on `type` tells which columns are set.
 * `Activity` itself can't say that, as every column of its table is nullable.
 */
export type TypedActivity<T extends ActivityTypes = ActivityTypes> = DistributeActivityTypes<T>;

/**
 * The types without a declared `data`. Also what creation sites that cannot tell their type to the compiler (helpers
 * that get it from their caller) cast it to, to opt out of the check.
 */
export type UncheckedActivityType = Exclude<ActivityTypes, keyof ActivityDataByType>;

/**
 * What `Activity.create` accepts on top of the attributes of the model: the `data` declared for the `type`.
 * The types that don't declare their `data` yet are not constrained.
 */
export type ActivityCreationCheck =
  | { [T in keyof ActivityDataByType]: { type: T; data: ActivityDataByType[T] & ExtraData } }[keyof ActivityDataByType]
  | { type?: UncheckedActivityType | null };
