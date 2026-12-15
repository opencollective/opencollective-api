import config from 'config';
import { get, uniq } from 'lodash';
import moment from 'moment';
import {
  BelongsToGetAssociationMixin,
  CreationOptional,
  DataTypes,
  InferAttributes,
  InferCreationAttributes,
  literal,
  NonAttribute,
  Op,
} from 'sequelize';

import { activities } from '../constants';
import { CollectiveType } from '../constants/collectives';
import {
  TAX_FORM_IGNORED_EXPENSE_STATUSES,
  TAX_FORM_IGNORED_EXPENSE_TYPES,
  US_TAX_FORM_VALIDITY_IN_YEARS,
} from '../constants/tax-form';
import { ValidationFailed } from '../graphql/errors';
import { isUnambiguousS3Url, parseS3Url } from '../lib/awsS3';
import { crypto, secretbox } from '../lib/encryption';
import { trackActivityDispatch } from '../lib/notifications/activity-dispatch-tracker';
import { notify } from '../lib/notifications/email';
import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import SQLQueries from '../lib/queries';
import { reportErrorToSentry } from '../lib/sentry';
import sequelize from '../lib/sequelize';
import { getTaxFormS3KeyCollectiveId, getTaxFormsS3Bucket, isTaxFormS3Key } from '../lib/tax-forms';
import { isValidURL, prependHttp } from '../lib/url-utils';

import Activity from './Activity';
import Collective from './Collective';
import { ModelWithPublicId } from './ModelWithPublicId';
import User from './User';

export enum LEGAL_DOCUMENT_TYPE {
  US_TAX_FORM = 'US_TAX_FORM',
}

export enum LEGAL_DOCUMENT_REQUEST_STATUS {
  NOT_REQUESTED = 'NOT_REQUESTED',
  REQUESTED = 'REQUESTED',
  RECEIVED = 'RECEIVED',
  ERROR = 'ERROR',
  INVALID = 'INVALID',
  EXPIRED = 'EXPIRED',
}

export const US_TAX_FORM_TYPES = ['W9', 'W8_BEN', 'W8_BEN_E'] as const;
export type USTaxFormType = (typeof US_TAX_FORM_TYPES)[number];

export enum LEGAL_DOCUMENT_SERVICE {
  DROPBOX_FORMS = 'DROPBOX_FORMS',
  OPENCOLLECTIVE = 'OPENCOLLECTIVE',
}

const ENCRYPTION_KEY = get(config, 'taxForms.encryptionKey');

/**
 * Tax form S3 keys only include the account ID since 2025-01-09 (#10614). Older keys can't be bound to an account,
 * so we only trust them on documents created before that date (their links can't be changed to point to the
 * tax forms bucket anymore, see `assertManualDocumentLinkIsAllowed`).
 */
const TAX_FORM_KEYS_INCLUDE_ACCOUNT_ID_SINCE = new Date('2025-01-10T00:00:00Z');

/** Delays (from the tax form request) after which we email the payee if they haven't submitted their tax form yet */
const TAX_FORM_FIRST_REMINDER_DELAY_IN_HOURS = 3;
const TAX_FORM_SECOND_REMINDER_DELAY_IN_HOURS = 48;
/** Tax form requests older than this don't get reminders anymore */
const TAX_FORM_REMINDERS_MAX_AGE_IN_DAYS = 7;

/** Max length of a `mergedIntoCollectiveId` chain (A merged into B, B merged into C...) to follow */
const MAX_ACCOUNT_MERGE_HOPS = 10;

/** Per-instance cache for `isOwnerOrMergedIntoOwner` */
const mergeChainCache = new WeakMap<object, Map<string, Promise<boolean>>>();

/**
 * Whether `collectiveId` was merged into `targetCollectiveId`, directly or through other merged accounts.
 * Merging (`server/lib/merge-accounts.ts`, root only) soft-deletes the source account and sets `data.mergedIntoCollectiveId`.
 */
const isMergedInto = async (collectiveId: number, targetCollectiveId: number): Promise<boolean> => {
  const CollectiveModel = sequelize.models.Collective as unknown as {
    findByPk: (
      id: number,
      options: unknown,
    ) => Promise<{ deletedAt?: Date | null; data?: { mergedIntoCollectiveId?: number } } | null>;
  };

  let currentId = collectiveId;
  for (let hop = 0; hop < MAX_ACCOUNT_MERGE_HOPS; hop++) {
    // Not using the `Collective.byId` loader: it's paranoid, and can't see the (deleted) merged accounts
    const account = await CollectiveModel.findByPk(currentId, {
      paranoid: false,
      attributes: ['id', 'deletedAt', 'data'],
    });
    const mergedIntoId = account?.deletedAt ? Number(account.data?.mergedIntoCollectiveId) : null;
    if (!mergedIntoId) {
      return false;
    } else if (mergedIntoId === targetCollectiveId) {
      return true;
    }

    currentId = mergedIntoId;
  }

  return false;
};

export type LegalDocumentAttributes = InferAttributes<LegalDocument>;

class LegalDocument extends ModelWithPublicId<
  EntityShortIdPrefix.LegalDocument,
  LegalDocumentAttributes,
  InferCreationAttributes<LegalDocument>
> {
  public static readonly nanoIdPrefix = EntityShortIdPrefix.LegalDocument;
  public static readonly tableName = 'LegalDocuments' as const;

  declare public id: CreationOptional<number>;
  declare public year: number;
  declare public documentType: CreationOptional<string>;
  declare public documentLink: string | null;
  declare public requestStatus: CreationOptional<LEGAL_DOCUMENT_REQUEST_STATUS | `${LEGAL_DOCUMENT_REQUEST_STATUS}`>;
  declare public service: CreationOptional<LEGAL_DOCUMENT_SERVICE | `${LEGAL_DOCUMENT_SERVICE}`>;

  declare public CollectiveId: number;
  declare public collective?: Collective;
  declare public getCollective: BelongsToGetAssociationMixin<Collective>;

  declare public createdAt: CreationOptional<Date>;
  declare public updatedAt: CreationOptional<Date>;
  declare public deletedAt?: Date;

  // LegalDocument.data holds varying tax-form payloads (reminder flags, encrypted form blobs) that are
  // deep-read in tests and scripts; narrowing it would cascade errors without a versioned payload schema.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare public data: any | null;

  static findByTypeYearCollective = ({
    documentType,
    year,
    collective,
  }: {
    documentType: LEGAL_DOCUMENT_TYPE;
    year: number;
    collective: Collective;
  }) => {
    return LegalDocument.findOne({
      where: {
        year,
        CollectiveId: collective.id,
        documentType,
      },
    });
  };

  static encrypt = (content: Buffer): Buffer => {
    return secretbox.encrypt(content, ENCRYPTION_KEY);
  };

  static decrypt = (content: Buffer): Buffer => {
    return secretbox.decryptRaw(content, ENCRYPTION_KEY);
  };

  static hash = (formValues: Record<string, unknown>): string => {
    return crypto.hash(JSON.stringify(formValues));
  };

  /**
   * Fan-out a `COLLECTIVE_EXPENSE_UPDATED` activity to all expenses of the payee that
   * match the tax-form criteria, so tax-form changes are surfaced in expense threads.
   * Best-effort: never throws, reports to Sentry. See https://github.com/opencollective/opencollective/issues/8702
   */
  static createExpenseActivitiesForTaxFormChange = async (
    payee: Collective | { id: number },
    legalDocument: LegalDocument,
    {
      previousStatus,
      newStatus,
      user,
    }: {
      previousStatus: LEGAL_DOCUMENT_REQUEST_STATUS | string | null;
      newStatus: LEGAL_DOCUMENT_REQUEST_STATUS | string;
      user: User | { id: number } | null;
    },
  ): Promise<void> => {
    try {
      // Accessed through `sequelize.models` to avoid a circular import with the Expense model
      const ExpenseModel = sequelize.models.Expense as unknown as {
        findAll: (
          options: unknown,
        ) => Promise<Array<{ id: number; CollectiveId: number; HostCollectiveId?: number | null }>>;
        createSystemUpdatedActivities: (
          expenses: Array<{ id: number }>,
          user: User | { id: number } | null,
          getData: () => Record<string, unknown>,
        ) => Promise<void>;
      };
      const CollectiveModel = sequelize.models.Collective as unknown as {
        findAll: (options: unknown) => Promise<Array<{ id: number; HostCollectiveId?: number | null }>>;
      };
      const RequiredLegalDocumentModel = sequelize.models.RequiredLegalDocument as unknown as {
        findAll: (options: unknown) => Promise<Array<{ HostCollectiveId: number }>>;
      };
      if (!ExpenseModel || !payee?.id || !legalDocument) {
        return;
      }

      const targetYear = legalDocument.year || new Date().getFullYear();
      const taxFormInfo = {
        id: legalDocument.id,
        publicId: (legalDocument as unknown as { publicId?: string }).publicId,
        year: legalDocument.year,
        documentType: legalDocument.documentType,
        requestStatus: newStatus,
        service: legalDocument.service,
      };

      // Paginate through all matching expenses (no overall cap), oldest first for stable paging.
      const BATCH_SIZE = 100;
      let lastId = 0;
      for (;;) {
        const expenses = await ExpenseModel.findAll({
          where: {
            id: { [Op.gt]: lastId },
            FromCollectiveId: payee.id,
            type: { [Op.notIn]: [...TAX_FORM_IGNORED_EXPENSE_TYPES] },
            status: { [Op.notIn]: [...TAX_FORM_IGNORED_EXPENSE_STATUSES] },
            // Same year rule as the tax-form requirement (`getTaxFormsRequiredForExpenses`):
            // paid expenses count for the year they were paid, unpaid ones for the current year
            [Op.and]: [
              sequelize.where(
                sequelize.fn(
                  'date_part',
                  'year',
                  sequelize.fn('COALESCE', sequelize.col('paidAt'), sequelize.fn('NOW')),
                ),
                targetYear,
              ),
            ],
          },
          order: [['id', 'ASC']],
          limit: BATCH_SIZE,
        });

        if (!expenses.length) {
          return;
        }
        lastId = expenses[expenses.length - 1].id;

        // Tax-form applicability is host-specific: only fan out to expenses under a host
        // that requires US tax forms, preserving the document year for the check.
        const collectiveIds = uniq(expenses.map(expense => expense.CollectiveId));
        const collectives = await CollectiveModel.findAll({
          where: { id: collectiveIds },
          attributes: ['id', 'HostCollectiveId'],
        });
        const hostIdByCollectiveId = new Map(collectives.map(c => [c.id, c.HostCollectiveId]));
        const hostIds = uniq(
          expenses
            .map(expense => expense.HostCollectiveId ?? hostIdByCollectiveId.get(expense.CollectiveId))
            .filter((hostId): hostId is number => Boolean(hostId)),
        );

        if (hostIds.length) {
          const requiredDocs = await RequiredLegalDocumentModel.findAll({
            where: { HostCollectiveId: hostIds, documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM },
            attributes: ['HostCollectiveId'],
          });
          const taxFormHostIds = new Set<number | null | undefined>(requiredDocs.map(doc => doc.HostCollectiveId));
          const applicableExpenses = expenses.filter(expense =>
            taxFormHostIds.has(expense.HostCollectiveId ?? hostIdByCollectiveId.get(expense.CollectiveId)),
          );

          await ExpenseModel.createSystemUpdatedActivities(applicableExpenses, user, () => ({
            previousData: { taxFormStatus: previousStatus },
            newData: { taxFormStatus: newStatus },
            taxForm: taxFormInfo,
          }));
        }

        if (expenses.length < BATCH_SIZE) {
          return;
        }
      }
    } catch (e) {
      reportErrorToSentry(e as Error, {
        extra: { payeeId: (payee as { id: number })?.id, legalDocumentId: legalDocument?.id },
      });
    }
  };

  /**
   * Send a tax form request to the collective using the new internal system.
   */
  static createTaxFormRequestToCollectiveIfNone = async (
    payee: Collective,
    user: User | null,
    {
      UserTokenId,
      ExpenseId,
      HostCollectiveId,
    }: {
      UserTokenId?: number;
      ExpenseId?: number;
      HostCollectiveId?: number;
    } = {},
  ): Promise<LegalDocument> => {
    let legalDocument!: LegalDocument;
    let isNew = false;
    await sequelize.transaction(async transaction => {
      const [foundDocument, created] = await LegalDocument.findOrCreate({
        transaction,
        where: {
          documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
          CollectiveId: payee.id,
          requestStatus: LEGAL_DOCUMENT_REQUEST_STATUS.REQUESTED,
        },
        defaults: {
          CollectiveId: payee.id,
          documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
          year: new Date().getFullYear(),
          requestStatus: LEGAL_DOCUMENT_REQUEST_STATUS.REQUESTED,
          service: LEGAL_DOCUMENT_SERVICE.OPENCOLLECTIVE,
        },
      });
      legalDocument = foundDocument;
      isNew = created;

      if (isNew) {
        // This will not trigger any email directly: reminders are sent by `cron/hourly/45-send-tax-form-reminders.ts`
        await Activity.create(
          {
            type: activities.TAXFORM_REQUEST,
            UserId: user?.id,
            CollectiveId: payee.id,
            HostCollectiveId: HostCollectiveId,
            UserTokenId,
            ExpenseId,
            data: {
              service: LEGAL_DOCUMENT_SERVICE.OPENCOLLECTIVE,
              isSystem: true,
              legalDocument: legalDocument.info,
              collective: payee.activity,
              accountName: payee.name || payee.legalName || payee.slug,
            },
          },
          {
            transaction,
          },
        );
      }
    });

    if (isNew) {
      // Surface the request in related expense threads (best-effort, no email, after the response)
      trackActivityDispatch(
        LegalDocument.createExpenseActivitiesForTaxFormChange(payee, legalDocument, {
          previousStatus: LEGAL_DOCUMENT_REQUEST_STATUS.NOT_REQUESTED,
          newStatus: LEGAL_DOCUMENT_REQUEST_STATUS.REQUESTED,
          user,
        }),
      );
    }

    return legalDocument;
  };

  /**
   * Manually set links can point to external services (e.g. Google Drive), but never to the tax forms bucket:
   * files there are downloaded & decrypted by the platform, and only the platform itself should link to them.
   */
  static assertManualDocumentLinkIsAllowed = (documentLink: string): void => {
    const trimmedLink = documentLink?.trim();
    if (!trimmedLink) {
      return;
    }

    let bucket: string;
    try {
      ({ bucket } = parseS3Url(prependHttp(trimmedLink, { https: true })));
    } catch {
      return; // Not an S3 link
    }

    const taxFormsBucket = getTaxFormsS3Bucket();
    if (taxFormsBucket && bucket === taxFormsBucket) {
      throw new ValidationFailed('Links to tax forms stored on the platform cannot be set manually');
    }
  };

  /**
   * To use when a host admin manually provides an external link to a tax form.
   */
  static manuallyMarkTaxFormAsReceived = async (
    payee: Collective,
    user: User,
    documentLink: string,
    {
      UserTokenId,
      year,
    }: {
      UserTokenId?: number;
      year?: number;
    } = {},
  ) => {
    LegalDocument.assertManualDocumentLinkIsAllowed(documentLink);
    let legalDocument: LegalDocument;
    let previousStatus: LEGAL_DOCUMENT_REQUEST_STATUS | string | null;
    return sequelize
      .transaction(async sqlTransaction => {
        const existingDocument = await LegalDocument.findOne({
          where: { CollectiveId: payee.id, requestStatus: LEGAL_DOCUMENT_REQUEST_STATUS.REQUESTED },
          lock: true,
          transaction: sqlTransaction,
        });

        previousStatus = existingDocument
          ? existingDocument.requestStatus
          : LEGAL_DOCUMENT_REQUEST_STATUS.NOT_REQUESTED;

        const attributes = {
          service: LEGAL_DOCUMENT_SERVICE.OPENCOLLECTIVE,
          requestStatus: LEGAL_DOCUMENT_REQUEST_STATUS.RECEIVED,
          documentLink,
          year: year || new Date().getFullYear(),
        };

        if (existingDocument) {
          await existingDocument.update(attributes, { transaction: sqlTransaction });
          legalDocument = existingDocument;
        } else {
          legalDocument = await LegalDocument.create(
            { ...attributes, CollectiveId: payee.id },
            { transaction: sqlTransaction },
          );
        }

        // This won't trigger any email
        await Activity.create(
          {
            type: activities.TAXFORM_RECEIVED,
            UserId: user.id,
            CollectiveId: payee.id,
            FromCollectiveId: user.CollectiveId,
            UserTokenId: UserTokenId,
            data: {
              service: legalDocument.service,
              document: legalDocument.info,
              account: payee.info,
              isManual: true,
            },
          },
          { transaction: sqlTransaction },
        );
      })
      .then(() => {
        trackActivityDispatch(
          LegalDocument.createExpenseActivitiesForTaxFormChange(payee, legalDocument, {
            previousStatus,
            newStatus: LEGAL_DOCUMENT_REQUEST_STATUS.RECEIVED,
            user,
          }),
        );
      });
  };

  /**
   * With the internal tax form system, the request is shown directly in the expense flow, so we don't send any email
   * when it's created. Instead, if the form hasn't been submitted yet, we send:
   * - A first reminder ~3 hours after the request, for anyone who missed the in-app message (`data.firstReminderSentAt`)
   * - A second reminder after 48 hours (`data.reminderSentAt`)
   *
   * Meant to run hourly.
   */
  static sendRemindersForTaxForms = async () => {
    const now = moment();
    // First reminder: requested between 3h and 48h ago. Not sent if the second reminder window has already started.
    await LegalDocument.sendTaxFormReminders('firstReminderSentAt', {
      createdBefore: now.clone().subtract(TAX_FORM_FIRST_REMINDER_DELAY_IN_HOURS, 'hours').toDate(),
      createdAfter: now.clone().subtract(TAX_FORM_SECOND_REMINDER_DELAY_IN_HOURS, 'hours').toDate(),
    });

    // Second reminder: requested between 48h and 7 days ago
    await LegalDocument.sendTaxFormReminders('reminderSentAt', {
      createdBefore: now.clone().subtract(TAX_FORM_SECOND_REMINDER_DELAY_IN_HOURS, 'hours').toDate(),
      createdAfter: now.clone().subtract(TAX_FORM_REMINDERS_MAX_AGE_IN_DAYS, 'days').toDate(),
    });
  };

  private static sendTaxFormReminders = async (
    sentAtKey: 'firstReminderSentAt' | 'reminderSentAt',
    { createdBefore, createdAfter }: { createdBefore: Date; createdAfter: Date },
  ) => {
    const requestedLegalDocuments = await LegalDocument.findAll({
      where: {
        documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
        requestStatus: LEGAL_DOCUMENT_REQUEST_STATUS.REQUESTED,
        service: LEGAL_DOCUMENT_SERVICE.OPENCOLLECTIVE,
        data: { [sentAtKey]: null },
        createdAt: { [Op.lt]: createdBefore, [Op.gt]: createdAfter },
      },
      include: [
        {
          association: 'collective',
          required: true,
          where: { type: { [Op.not]: CollectiveType.VENDOR } },
        },
      ],
    });

    if (!requestedLegalDocuments.length) {
      return;
    }

    // Filter out all the legal docs where a tax form is not needed anymore (e.g. because the expense amount was updated)
    const allAccountIds = uniq(requestedLegalDocuments.map(d => d.CollectiveId));
    const accountIdsWithPendingTaxForm = await SQLQueries.getTaxFormsRequiredForAccounts({
      CollectiveId: allAccountIds,
      ignoreReceived: true,
      year: moment().year(),
    });
    const filteredDocuments = requestedLegalDocuments.filter(d => accountIdsWithPendingTaxForm.has(d.CollectiveId));
    for (const legalDocument of filteredDocuments) {
      const correspondingActivity = await Activity.findOne({
        where: {
          type: activities.TAXFORM_REQUEST,
          CollectiveId: legalDocument.CollectiveId,
          data: { service: LEGAL_DOCUMENT_SERVICE.OPENCOLLECTIVE, legalDocument: { id: legalDocument.id } },
        },
      });

      if (correspondingActivity) {
        await notify.user(correspondingActivity);
        // Atomic update of the reminder key only: the payee may submit their tax form while we're sending the
        // email, and rewriting the whole `data` from our snapshot would drop `encryptedFormData` & `valuesHash`.
        await sequelize.query(
          `UPDATE "LegalDocuments"
           SET "data" = jsonb_set(COALESCE("data", '{}'::jsonb), ARRAY[:sentAtKey], to_jsonb(:sentAt::text), true),
               "updatedAt" = NOW()
           WHERE id = :id`,
          { replacements: { sentAtKey, sentAt: new Date().toISOString(), id: legalDocument.id } },
        );
      }
    }
  };

  /**
   * Update the status for expired tax forms.
   *
   * TODO: Updates the status of legal documents should be based on expiry rules:
   * - W9s don't expire unless a new PDF is released by the IRS
   * - W8* expire after 3 years, or before that if a new PDF is released by the IRS
   *
   * Since we don't store this type in clear data (it's encrypted), we use a simplified approach
   * that just considers US_TAX_FORM_VALIDITY_IN_YEARS for now.
   *
   * @returns The number of updated documents
   */
  static expireOldDocuments = async (): Promise<number> => {
    const currentYear = new Date().getFullYear();

    const [nbUpdated] = await LegalDocument.update(
      {
        requestStatus: LEGAL_DOCUMENT_REQUEST_STATUS.EXPIRED,
      },
      {
        where: {
          documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
          requestStatus: [LEGAL_DOCUMENT_REQUEST_STATUS.RECEIVED, LEGAL_DOCUMENT_REQUEST_STATUS.REQUESTED],
          year: {
            [Op.lte]: currentYear - US_TAX_FORM_VALIDITY_IN_YEARS,
          },
        },
      },
    );

    return nbUpdated;
  };

  shouldBeRequested = function (this: LegalDocument) {
    return (
      this.requestStatus === LEGAL_DOCUMENT_REQUEST_STATUS.NOT_REQUESTED ||
      this.requestStatus === LEGAL_DOCUMENT_REQUEST_STATUS.ERROR
    );
  };

  /**
   * Returns true if the tax form is accessible by the host.
   */
  isAccessibleByHost = async function (this: LegalDocument, host: Collective): Promise<boolean> {
    if (this.documentType !== LEGAL_DOCUMENT_TYPE.US_TAX_FORM) {
      return false;
    }

    const hostLegalDocumentsCount = await host.countRequiredLegalDocuments({
      where: { HostCollectiveId: host.id, documentType: this.documentType },
    });

    if (hostLegalDocumentsCount === 0) {
      return false;
    }

    const taxFormAccounts = await SQLQueries.getTaxFormsRequiredForAccounts({
      HostCollectiveId: host.id,
      CollectiveId: this.CollectiveId,
      year: this.year,
    });

    return taxFormAccounts.has(this.CollectiveId);
  };

  /**
   * Whether the document can be downloaded.
   *
   * Some links have been manually set to arbitrary values (e.g. Google Drive) by the support team in the past. Only "Official" S3 links can be downloaded.
   * The S3 key must belong to the document owner, otherwise anyone able to set `documentLink` could point it at another account's tax form.
   */
  canDownload = async function (this: LegalDocument): Promise<boolean> {
    if (!this.documentLink) {
      return false;
    }

    let parsed: { bucket: string; key: string };
    try {
      parsed = parseS3Url(this.documentLink);
    } catch {
      return false;
    }

    if (!isUnambiguousS3Url(this.documentLink)) {
      return false; // e.g. an account name in the key that changes how the link is parsed (`/`, `?`, `#`, `..`)
    } else if (parsed.bucket !== getTaxFormsS3Bucket() || !isTaxFormS3Key(parsed.key)) {
      return false;
    } else if (this.createdAt && new Date(this.createdAt) < TAX_FORM_KEYS_INCLUDE_ACCOUNT_ID_SINCE) {
      // Keys of older documents may not include the account ID. The S3 metadata check in the download controller
      // still applies to files that have a `collectiveId`.
      return true;
    }

    const keyCollectiveId = getTaxFormS3KeyCollectiveId(parsed.key);
    return Boolean(keyCollectiveId) && this.isOwnerOrMergedIntoOwner(keyCollectiveId);
  };

  /**
   * Whether `collectiveId` is the document owner, or an account that was merged into it. Merging accounts
   * (`server/lib/merge-accounts.ts`) moves legal documents to the target account without renaming their files,
   * and marks the source account as deleted with `data.mergedIntoCollectiveId`.
   */
  isOwnerOrMergedIntoOwner = async function (this: LegalDocument, collectiveId: number): Promise<boolean> {
    if (!collectiveId || !this.CollectiveId) {
      return false;
    } else if (collectiveId === this.CollectiveId) {
      return true;
    }

    // Memoized per instance: the download controller checks both the key and the S3 metadata
    let cache = mergeChainCache.get(this);
    if (!cache) {
      cache = new Map();
      mergeChainCache.set(this, cache);
    }

    const cacheKey = `${this.CollectiveId}:${collectiveId}`;
    if (!cache.has(cacheKey)) {
      cache.set(cacheKey, isMergedInto(collectiveId, this.CollectiveId));
    }

    return cache.get(cacheKey);
  };

  markAsInvalid = async (
    user: User,
    host: Collective,
    message: string,
    {
      UserTokenId,
    }: {
      UserTokenId?: number;
    } = {},
  ): Promise<LegalDocument> => {
    // Preload associations
    this.collective = this.collective || (await this.getCollective());
    const payee = this.collective;
    const previousStatus = this.requestStatus;

    await sequelize.transaction(async transaction => {
      // Mark current tax form as invalid
      await this.update({ requestStatus: LEGAL_DOCUMENT_REQUEST_STATUS.INVALID }, { transaction });

      // Clear the taxable country on the account's data, since the previous
      // form is no longer valid and the user will have to submit a new one.
      // The value is a SQL expression evaluated against the *current* row rather
      // than a snapshot, so concurrent writers of other keys in `collective.data`
      // (e.g. privateInstructions, isUSEntity) are not clobbered. See the
      // "concurrent writer" regression test in LegalDocumentsMutations.test.ts.
      // `literal` only ever carries this constant expression, never user input.
      // `hooks: false` is required because a SQL-expression value would make
      // instance hooks read the expression object instead of the JSON value.
      if (this.collective!.data?.taxableCountry) {
        await this.collective!.update({ data: literal(`"data" - 'taxableCountry'`) }, { transaction, hooks: false });
        await this.collective!.reload({ transaction });
      }

      // Create a new tax form request
      await LegalDocument.create(
        {
          CollectiveId: this.CollectiveId,
          documentType: this.documentType,
          year: this.year,
          requestStatus: LEGAL_DOCUMENT_REQUEST_STATUS.REQUESTED,
          service: LEGAL_DOCUMENT_SERVICE.OPENCOLLECTIVE,
        },
        {
          transaction,
        },
      );

      // Create activity (sends the email)
      await Activity.create(
        {
          type: activities.TAXFORM_INVALIDATED,
          UserId: user.id,
          CollectiveId: this.CollectiveId,
          FromCollectiveId: user.CollectiveId,
          HostCollectiveId: host.id,
          UserTokenId,
          data: {
            document: this.info,
            collective: this.collective!.info,
            host: host.info,
            message,
          },
        },
        { transaction },
      );
    });

    // Surface the invalidation in related expense threads (best-effort, no email, after the response)
    trackActivityDispatch(
      LegalDocument.createExpenseActivitiesForTaxFormChange(payee, this, {
        previousStatus,
        newStatus: LEGAL_DOCUMENT_REQUEST_STATUS.INVALID,
        user,
      }),
    );

    return this;
  };

  get info(): NonAttribute<Partial<LegalDocument>> {
    return {
      id: this.id,
      publicId: this.publicId,
      year: this.year,
      documentType: this.documentType,
      requestStatus: this.requestStatus,
      service: this.service,
      documentLink: this.documentLink,
    };
  }
}

LegalDocument.init(
  {
    id: {
      type: DataTypes.INTEGER,
      primaryKey: true,
      autoIncrement: true,
    },
    publicId: {
      type: DataTypes.STRING,
      unique: true,
    },
    year: {
      type: DataTypes.INTEGER,
      validate: {
        min: 2015,
        notNull: true,
      },
      allowNull: false,
      unique: 'yearTypeCollective',
    },
    documentType: {
      type: DataTypes.ENUM,
      values: [LEGAL_DOCUMENT_TYPE.US_TAX_FORM],
      allowNull: false,
      defaultValue: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
      unique: 'yearTypeCollective',
    },
    documentLink: {
      type: DataTypes.STRING,
      validate: {
        isValidURL(url: string): void {
          if (!url) {
            return;
          }

          if (!isValidURL(url)) {
            throw new Error('The document link is invalid');
          }
        },
      },
      set(url: string) {
        const trimmedUrl = url?.trim();
        if (trimmedUrl) {
          this.setDataValue('documentLink', prependHttp(trimmedUrl, { https: true }));
        } else {
          this.setDataValue('documentLink', null);
        }
      },
    },
    requestStatus: {
      type: DataTypes.ENUM,
      values: Object.values(LEGAL_DOCUMENT_REQUEST_STATUS),
      allowNull: false,
      defaultValue: LEGAL_DOCUMENT_REQUEST_STATUS.NOT_REQUESTED,
    },
    createdAt: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    },
    updatedAt: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    },
    deletedAt: {
      type: DataTypes.DATE,
    },
    CollectiveId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Collectives',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: false,
      unique: 'yearTypeCollective',
    },
    service: {
      type: DataTypes.ENUM(...Object.values(LEGAL_DOCUMENT_SERVICE)),
      allowNull: false,
      defaultValue: LEGAL_DOCUMENT_SERVICE.DROPBOX_FORMS,
    },
    data: {
      type: DataTypes.JSONB,
      allowNull: true,
    },
  },
  {
    sequelize,
    paranoid: true,
  },
);

export default LegalDocument;
