import { WiseId } from '../lib/wise-id';

export type Quote = {
  id?: WiseId;
  source: string;
  target: string;
  sourceAmount: number;
  targetAmount: number;
  type: string;
  rate: number;
  createdTime: string;
  createdByUserId: WiseId;
  profile: WiseId;
  rateType: string;
  deliveryEstimate: string;
  fee: number;
  allowedProfileTypes: Array<'PERSONAL' | 'BUSINESS'>;
  guaranteedTargetAmount: boolean;
  ofSourceAmount: boolean;
};

export type ExchangeRate = {
  source: string;
  target: string;
  rate: number;
  time: string;
};

export type QuoteV2PaymentOption = {
  disabled: boolean;
  disabledReason?: { message: string };
  estimatedDelivery: string;
  formattedEstimatedDelivery: string;
  estimatedDeliveryDelays: [];
  fee: {
    transferwise: number;
    payIn: number;
    discount: number;
    total: number;
  };
  sourceAmount: number;
  targetAmount: number;
  sourceCurrency: string;
  targetCurrency: string;
  payIn: 'BANK_TRANSFER' | 'BALANCE';
  payOut: 'BANK_TRANSFER';
  allowedProfileTypes: Array<'PERSONAL' | 'BUSINESS'>;
  payInProduct: 'CHEAP' | 'BALANCE';
  feePercentage: number;
};

export type QuoteV2 = {
  id: string;
  sourceCurrency: string;
  targetCurrency: string;
  sourceAmount: number;
  payOut: 'BANK_TRANSFER';
  rate: number;
  createdTime: string;
  user: WiseId;
  profile: WiseId;
  rateType: 'FIXED';
  rateExpirationTime: string;
  guaranteedTargetAmountAllowed: boolean;
  targetAmountAllowed: boolean;
  guaranteedTargetAmount: boolean;
  providedAmountType: 'SOURCE' | 'TARGET';
  paymentOptions: Array<QuoteV2PaymentOption>;
  status: 'PENDING' | 'ACCEPTED' | 'FUNDED' | 'EXPIRED';
  expirationTime: string;
  notices: Array<{
    text: string;
    link: string | null;
    type: 'WARNING' | 'INFO' | 'BLOCKED';
  }>;
};

export type QuoteV3PaymentOption = {
  disabled: boolean;
  estimatedDelivery: string;
  formattedEstimatedDelivery: string;
  estimatedDeliveryDelays: Array<{
    reason: string;
  }>;
  fee: {
    transferwise: number;
    payIn: number;
    discount: number;
    partner: number;
    total: number;
  };
  price: {
    priceDecisionReferenceId: string;
    priceSetId: WiseId;
    total: {
      type: 'TOTAL';
      label: string;
      value: {
        amount: number;
        currency: string;
        label: string;
      };
    };
    items: Array<{
      type: 'FEE' | 'DISCOUNT' | 'TRANSFERWISE';
      label: string;
      value: {
        amount: number;
        currency: string;
        label: string;
      };
      explanation?: {
        plainText: string;
      };
    }>;
  };
  sourceAmount: number;
  targetAmount: number;
  sourceCurrency: string;
  targetCurrency: string;
  payIn: 'BANK_TRANSFER' | 'BALANCE';
  payOut: 'BANK_TRANSFER' | 'BALANCE' | 'SWIFT' | 'SWIFT_OUR' | 'INTERAC';
  allowedProfileTypes: Array<'PERSONAL' | 'BUSINESS'>;
  payInProduct: 'CHEAP';
  feePercentage: number;
  disabledReason?: {
    code: string;
    message: string;
  };
};

export type QuoteV3 = {
  id: string;
  sourceCurrency: string;
  targetCurrency: string;
  sourceAmount: number;
  payOut: 'BANK_TRANSFER';
  preferredPayIn: 'BANK_TRANSFER' | 'BALANCE';
  rate: number;
  createdTime: number;
  user: WiseId;
  profile: WiseId;
  rateType: 'FIXED' | 'FLOATING';
  rateExpirationTime: string;
  guaranteedTargetAmountAllowed: boolean;
  targetAmountAllowed: boolean;
  guaranteedTargetAmount: boolean;
  providedAmountType: 'SOURCE' | 'TARGET';
  paymentOptions: QuoteV3PaymentOption[];
  status: 'PENDING' | 'ACCEPTED' | 'FUNDED' | 'EXPIRED';
  expirationTime: string;
  notices: Array<{
    text: string;
    link: string | null;
    type: 'WARNING' | 'INFO' | 'BLOCKED';
  }>;
  paymentMetadata?: {
    transferNature?: string;
  };
  targetAccount?: WiseId;
};

/** When saving the quote in expense data */
export type ExpenseDataQuoteV2 = Omit<QuoteV2, 'paymentOptions'> & { paymentOption: QuoteV2PaymentOption };
export type ExpenseDataQuoteV3 = Omit<QuoteV3, 'paymentOptions'> & {
  paymentOption: QuoteV3PaymentOption;
  /** Amount and currency of the expense at the time of the quote */
  expenseAmount?: number;
  expenseCurrency?: string;
};

export type RecipientAccount = {
  id?: WiseId;
  currency: string;
  type: string;
  accountHolderName: string;
  legalType: 'PRIVATE' | 'BUSINESS';
  details: {
    address?: {
      country: string;
      countryCode: string;
      firstLine: string;
      postCode: string;
      city: string;
      state: string;
    };
    email?: string;
    accountNumber?: string;
    sortCode?: string;
    abartn?: string;
    accountType?: string;
    bankgiroNumber?: string;
    ifscCode?: string;
    bsbCode?: string;
    institutionNumber?: string;
    transitNumber?: string;
    phoneNumber?: string;
    bankCode?: string;
    russiaRegion?: string;
    routingNumber?: string;
    branchCode?: string;
    cpf?: string;
    cardNumber?: string;
    idType?: string;
    idNumber?: string;
    idCountryIso3?: string;
    idValidFrom?: string;
    idValidTo?: string;
    clabe?: string;
    swiftCode?: string;
    dateOfBirth?: string;
    clearingNumber?: string;
    bankName?: string;
    branchName?: string;
    businessNumber?: string;
    province?: string;
    city?: string;
    rut?: string;
    token?: string;
    cnpj?: string;
    payinReference?: string;
    pspReference?: string;
    orderId?: string;
    idDocumentType?: string;
    idDocumentNumber?: string;
    targetProfile?: string;
    targetUserId?: string;
    taxId?: string;
    job?: string;
    nationality?: string;
    interacAccount?: string;
    bban?: string;
    iban?: string;
    bic?: string;
    IBAN?: string;
    BIC?: string;
  };
};

export type PersonalProfileV2 = {
  type: 'PERSONAL';
  id: WiseId;
  publicId: string;
  userId: WiseId;
  address: {
    addressFirstLine?: string;
    city?: string;
    countryIso2Code?: string;
    countryIso3Code?: string;
    postCode?: string;
    stateCode?: string;
  };
  contactDetails: {
    email: string;
    phoneNumber: string;
  };
  currentState: 'VISIBLE' | 'HIDDEN' | 'DEACTIVATED';
  email: string;
  obfuscated: boolean;
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  phoneNumber: string;
  fullName: string;
  dataObfuscated: boolean;
};

export type BusinessProfileV2 = {
  type: 'BUSINESS';
  id: WiseId;
  publicId: string;
  userId: WiseId;
  address: {
    addressFirstLine?: string;
    city?: string;
    countryIso2Code?: string;
    countryIso3Code?: string;
    postCode?: string;
    stateCode?: string;
  };
  contactDetails: {
    email: string;
    phoneNumber: string;
  };
  currentState: 'VISIBLE' | 'HIDDEN' | 'DEACTIVATED';
  email: string;
  createdAt: string;
  updatedAt: string;
  obfuscated: boolean;
  businessName: string;
  registrationNumber: string;
  descriptionOfBusiness: string;
  companyType: string;
  companyRole: 'OWNER' | string;
  fullName: string;
  dataObfuscated: boolean;
};

export type ProfileV2 = PersonalProfileV2 | BusinessProfileV2;

export type TransferStatus =
  | 'incoming_payment_waiting'
  | 'waiting_recipient_input_to_proceed'
  | 'processing'
  | 'funds_converted'
  | 'outgoing_payment_sent'
  | 'cancelled'
  | 'funds_refunded'
  | 'bounced_back';

export interface WebhookEvent {
  data: Record<string, unknown>;
  subscription_id: string;
  event_type: 'transfers#refund' | 'transfers#state-change';
  schema_version: '2.0.0';
  sent_at: string;
}

export interface TransferStateChangeEvent extends WebhookEvent {
  data: {
    resource: {
      id: WiseId;
      profile_id: WiseId;
      account_id: WiseId;
      type: 'transfer';
    };
    current_state: TransferStatus;
    previous_state: TransferStatus;
    occurred_at: string;
  };
  event_type: 'transfers#state-change';
}

export interface TransferRefundEvent extends WebhookEvent {
  data: {
    resource: {
      type: 'transfer';
      id: WiseId;
      profile_id: WiseId;
      account_id: WiseId;
      refund_amount: number;
      refund_currency: string;
    };
    occurred_at: string;
  };
  event_type: 'transfers#refund';
}

export type Transfer = {
  id: WiseId;
  user: WiseId;
  targetAccount: WiseId;
  sourceAccount: null | WiseId;
  quote: WiseId;
  quoteUuid: string;
  status: string;
  reference?: string;
  rate: number;
  created: string;
  business: WiseId;
  transferRequest: null | WiseId;
  details: {
    reference?: string;
  };
  hasActiveIssues: boolean;
  sourceCurrency: string;
  sourceValue: number;
  targetCurrency: string;
  targetValue: number;
  customerTransactionId: string;
};

export type CurrencyPair = {
  currencyCode: string;
  maxInvoiceAmount: number;
  targetCurrencies: {
    currencyCode: string;
    minInvoiceAmount: number;
    fixedTargetPaymentAllowed: boolean;
  }[];
};

export type Balance = {
  balanceType: string;
  currency: string;
  amount: {
    value: number;
    currency: string;
  };
  reservedAmount: {
    value: number;
    currency: string;
  };
  bankDetails: null | {
    id: WiseId;
    currency: string;
    bankCode: string | null;
    accountNumber: string | null;
    swift: string | null;
    iban: string | null;
    bankName: string | null;
    accountHolderName: string | null;
    bankAddress: {
      addressFirstLine: string | null;
      postCode: string | null;
      city: string | null;
      country: string | null;
      stateCode: string | null;
    };
  };
};

export type BalanceV4 = {
  id: WiseId;
  currency: string;
  type: 'STANDARD' | 'SAVINGS';
  amount: {
    value: number;
    currency: string;
  };
  reservedAmount: {
    value: number;
    currency: string;
  };
  cashAmount: {
    value: number;
    currency: string;
  };
  totalWorth: {
    value: number;
    currency: string;
  };
  creationTime: string;
  modificationTime: string;
  visible: boolean;
};

export type AccessToken = {
  access_token: string;
  token_type: 'bearer';
  refresh_token: string;
  expires_in: number;
  scope: string;
};

export type Webhook = {
  id: string;
  name: string;
  delivery: {
    version: string;
    url: string;
  };
  trigger_on:
    | 'transfers#state-change' // Profile and Application
    | 'transfers#active-cases' // Profile
    | 'transfers#refund'
    | 'balances#credit' // Profile
    | 'profiles#verification-state-change'; // Application
  scope: {
    domain: 'application' | 'profile';
    id: string;
  };
  created_by: {
    type: 'application' | 'user';
    id: string;
  };
  created_at: string;
};

export type WebhookCreateInput = Pick<Webhook, 'name' | 'delivery' | 'trigger_on'>;

export type BatchGroup = {
  id: string;
  /** Operational Int64, not an opaque identifier: kept able to round-trip unsafe values as strings. */
  version: number | WiseId;
  name: string;
  sourceCurrency: string;
  status: 'NEW' | 'COMPLETED' | 'MARKED_FOR_CANCELLATION' | 'PROCESSING_CANCEL' | 'CANCELLED';
  transferIds: Array<WiseId>;
  payInDetails?: Array<Record<string, unknown>>;
  alreadyPaid?: boolean;
};

export type TransactionRequiredFieldsGroup = {
  key: string;
  name: string;
  type: string;
  required: boolean;
  example: string;
  minLength: number;
  maxLength: number;
  validationRegexp: null | string;
  refreshRequirementsOnChange: boolean;
  valuesAllowed?: Array<{
    key: string;
    name: string;
  }>;
};

export type TransactionRequiredFields = {
  name: string;
  group: Array<TransactionRequiredFieldsGroup>;
};

export type TransactionRequirementsType = {
  type: string;
  title: string;
  fields: Array<TransactionRequiredFields>;
};

export type TransferwiseErrorObject = {
  message: string;
  extensions: {
    tracing: {
      'x-trace-id': string;
      'cf-ray': string;
    };
    id: string;
    code: string;
  };
};
