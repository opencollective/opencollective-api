import bcrypt from 'bcrypt';
import config from 'config';
import type DataLoader from 'dataloader';
import debugLib from 'debug';
import slugify from 'limax';
import { defaults, get, intersection, isEmpty, pick, uniq } from 'lodash';
import {
  CreationOptional,
  FindOptions,
  InferAttributes,
  InferCreationAttributes,
  NonAttribute,
  Transaction,
} from 'sequelize';

import activities from '../constants/activities';
import { CollectiveType, PLACEHOLDER_USER_NAME } from '../constants/collectives';
import { Service } from '../constants/connected-account';
import FEATURE from '../constants/feature';
import OrderStatuses from '../constants/order-status';
import PlatformConstants from '../constants/platform';
import MemberRoles from '../constants/roles';
import { ValidationFailed } from '../graphql/errors';
import * as auth from '../lib/auth';
import emailLib from '../lib/email';
import logger from '../lib/logger';
import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import sequelize, { DataTypes, Op } from '../lib/sequelize';
import Temporal from '../lib/sequelize-temporal';
import twoFactorAuthLib from '../lib/two-factor-authentication';
import { isValidEmail, parseToBoolean } from '../lib/utils';

import Activity from './Activity';
import Collective from './Collective';
import ConnectedAccount from './ConnectedAccount';
import Member from './Member';
import { ModelWithPublicId } from './ModelWithPublicId';
import Order from './Order';

const debug = debugLib('models:User');

type UserData = {
  creationRequest?: { ip: string; userAgent: string; createdByUserId?: number };
  lastSignInRequest?: { ip?: string; userAgent?: string };
  features?: Record<FEATURE, boolean>;
  limits?: {
    draftExpenses?: 'bypass';
  };
  requiresVerification?: boolean;
};

class User extends ModelWithPublicId<EntityShortIdPrefix.User, InferAttributes<User>, InferCreationAttributes<User>> {
  public static readonly nanoIdPrefix = EntityShortIdPrefix.User;
  public static readonly tableName = 'Users' as const;

  declare public readonly id: CreationOptional<number>;
  declare public email: string;
  declare public emailWaitingForValidation: CreationOptional<string>;
  declare public emailConfirmationToken: CreationOptional<string>;
  /**
   * @deprecated use `UserTwoFactorAuthMethod`
   */
  declare public twoFactorAuthToken: CreationOptional<string>;
  /**
   * @deprecated use `UserTwoFactorAuthMethod`
   */
  declare public yubikeyDeviceId: CreationOptional<string>;
  declare public twoFactorAuthRecoveryCodes: CreationOptional<string[]>;
  declare public CollectiveId: number;
  declare public newsletterOptIn: boolean;
  declare public data: CreationOptional<Record<string, unknown> & UserData>;
  declare public createdAt: CreationOptional<Date>;
  declare public changelogViewDate: CreationOptional<Date>;
  declare public updatedAt: CreationOptional<Date>;
  declare public deletedAt: CreationOptional<Date>;
  declare public confirmedAt: CreationOptional<Date>;
  declare public lastLoginAt: CreationOptional<Date>;
  declare public passwordHash: CreationOptional<string>;
  declare public passwordUpdatedAt: CreationOptional<Date>;

  // TODO: We should ideally rely on this.changed(...)
  public _emailChanged?: NonAttribute<boolean>;
  public _emailWaitingForValidationChanged?: NonAttribute<boolean>;

  // Associations
  declare public collective?: Collective;

  // Non-model attributes
  public rolesByCollectiveId?: NonAttribute<Record<string, MemberRoles[]>>;

  /** Instance Methods */

  /**
   * Generate a JWT for user.
   *
   * @param {object} `payload` - data to attach to the token
   * @param {Number} `expiration` - expiration period in seconds
   */
  jwt = function (
    this: User,
    payload?: Record<string, unknown> & { scope?: string; sessionId?: string },
    expiration?: number,
  ) {
    expiration = expiration || auth.TOKEN_EXPIRATION_LOGIN;
    payload = payload || {};
    payload.email = this.email; // Include email to easily invalidate all token types when email change
    return auth.createJwt(this.id, payload, expiration);
  };

  generateSessionToken = async function (
    this: User,
    {
      sessionId = null,
      createActivity = true,
      updateLastLoginAt = false,
      expiration = null,
      req = null,
      isPasswordLogin = false,
    }: {
      sessionId?: string | null;
      createActivity?: boolean;
      updateLastLoginAt?: boolean;
      expiration?: number | null;
      req?: { ip?: string; header(name: string): string | undefined } | null;
      isPasswordLogin?: boolean;
    } = {},
  ) {
    if (createActivity && !parseToBoolean(config.database.readOnly)) {
      await Activity.create({
        type: activities.USER_SIGNIN,
        UserId: this.id,
        FromCollectiveId: this.CollectiveId,
        CollectiveId: this.CollectiveId,
        data: { notify: false },
      });
    }

    if (updateLastLoginAt && req && !parseToBoolean(config.database.readOnly)) {
      const currentIp = req.ip;
      const currentUserAgent = req.header('user-agent');
      const previousSignInRequest = this.data?.lastSignInRequest;

      // Check if this is a new device/location (different IP or user agent)
      const isNewDeviceOrLocation =
        !previousSignInRequest ||
        previousSignInRequest.ip !== currentIp ||
        previousSignInRequest.userAgent !== currentUserAgent;

      await this.update({
        // The login was accepted, we can update lastLoginAt. This will invalidate all older login tokens.
        lastLoginAt: new Date(),
        data: { ...this.data, lastSignInRequest: { ip: currentIp, userAgent: currentUserAgent } },
      });

      // Send new sign-in email only for password logins from new device/location
      if (isPasswordLogin && isNewDeviceOrLocation && previousSignInRequest) {
        try {
          const collective = await this.getCollective();
          const signInTime = new Date().toISOString();

          await emailLib.send(activities.USER_NEW_PASSWORD_SIGNIN, this.email, {
            clientIP: currentIp,
            userAgent: currentUserAgent,
            signInTime,
            collective: collective.info,
          });
        } catch (e) {
          logger.error('Error sending new sign-in email', { error: e, userId: this.id });
          // Don't fail the login if email sending fails
        }
      }
    }

    return this.jwt({ scope: 'session', sessionId }, expiration || auth.TOKEN_EXPIRATION_SESSION);
  };

  generateLoginLink = function (this: User, redirect: unknown = '/', websiteUrl?: string | null) {
    const lastLoginAt = this.lastLoginAt ? this.lastLoginAt.getTime() : null;
    const token = this.jwt({ scope: 'login', lastLoginAt }, auth.TOKEN_EXPIRATION_LOGIN);
    // The redirect is carried as a single encoded `next` parameter. Clients usually send it already
    // encoded (`encodeURIComponent(path)`), so we decode it once first to keep the same link for them.
    let next = typeof redirect === 'string' && redirect ? redirect : '/';
    try {
      next = decodeURIComponent(next);
    } catch {
      // Not a valid encoded string, encode the raw value as is
    }
    let nextParam = encodeURIComponent('/');
    try {
      nextParam = encodeURIComponent(next);
    } catch {
      // Cannot be encoded (e.g. a lone surrogate), fall back to the home page
    }
    // if a different websiteUrl is passed
    // we don't accept that in production or staging to avoid fishing related issues
    if (websiteUrl && !(['production', 'staging'] as Array<string | undefined>).includes(config.env)) {
      return `${websiteUrl}/signin/${token}?next=${nextParam}`;
    } else {
      return `${config.host.website}/signin/${token}?next=${nextParam}`;
    }
  };

  generateResetPasswordLink = function (this: User, { websiteUrl = null }: { websiteUrl?: string | null } = {}) {
    const passwordUpdatedAt = this.passwordUpdatedAt ? this.passwordUpdatedAt.getTime() : null;
    const token = this.jwt(
      { scope: 'reset-password', passwordUpdatedAt, email: this.email },
      auth.TOKEN_EXPIRATION_RESET_PASSWORD,
    );

    // if a different websiteUrl is passed
    // we don't accept that in production to avoid fishing related issues
    if (websiteUrl && !(['production', 'staging'] as Array<string | undefined>).includes(config.env)) {
      return `${websiteUrl}/reset-password/${token}`;
    } else {
      return `${config.host.website}/reset-password/${token}`;
    }
  };

  setPassword = async function (this: User, password: string) {
    const passwordBuffer = Buffer.from(password);
    if (passwordBuffer.length > 72) {
      throw new ValidationFailed('Password is too long, should not be more than 72 bytes.');
    } else if (passwordBuffer.length < 6) {
      throw new ValidationFailed('Password must be at least 6 characters long.');
    }

    const passwordHash = await bcrypt.hash(password, /* saltRounds */ 10);

    await this.update({ passwordHash, passwordUpdatedAt: new Date() });

    await Activity.create({
      type: activities.USER_PASSWORD_SET,
      UserId: this.id,
      FromCollectiveId: this.CollectiveId,
      CollectiveId: this.CollectiveId,
    });

    return this;
  };

  generateConnectedAccountVerifiedToken = function (this: User, connectedAccountId: number, username: string) {
    const payload = {
      scope: 'connected-account',
      connectedAccountId,
      username,
    };
    return this.jwt(payload, auth.TOKEN_EXPIRATION_CONNECTED_ACCOUNT);
  };

  getMemberships = function (this: User, options = {}) {
    const query = {
      where: {
        MemberCollectiveId: this.CollectiveId,
      },
      ...options,
    };
    return Member.findAll(query);
  };

  getIncognitoProfile = async function (this: User) {
    const collective = this.collective || (await this.getCollective());
    return collective.getIncognitoProfile();
  };

  populateRoles = async function (this: User, { force = false } = {}) {
    if (this.rolesByCollectiveId && !force) {
      debug('roles already populated');
      return Promise.resolve(this);
    }
    const rolesByCollectiveId: Record<string, MemberRoles[]> = {};
    const adminOf: number[] = [];
    const where: { MemberCollectiveId: number | Record<symbol, number[]> } = { MemberCollectiveId: this.CollectiveId };
    const incognitoProfile = await this.getIncognitoProfile();
    if (incognitoProfile) {
      where.MemberCollectiveId = { [Op.in]: [this.CollectiveId, incognitoProfile.id] };
    }
    const memberships = await Member.findAll({ attributes: ['CollectiveId', 'role'], where });
    memberships.map(m => {
      rolesByCollectiveId[m.CollectiveId] = rolesByCollectiveId[m.CollectiveId] || [];
      rolesByCollectiveId[m.CollectiveId].push(m.role);
      if (m.role === MemberRoles.ADMIN) {
        adminOf.push(m.CollectiveId);
      }
    });
    this.rolesByCollectiveId = rolesByCollectiveId;
    debug('populateRoles', this.rolesByCollectiveId);
    return this;
  };

  hasRole = function (
    this: User,
    roles: MemberRoles | ReadonlySet<MemberRoles> | readonly MemberRoles[],
    CollectiveId: number,
  ) {
    if (!CollectiveId) {
      return false;
    }
    if (this.CollectiveId === Number(CollectiveId)) {
      return true;
    }
    if (!this.rolesByCollectiveId) {
      logger.info("User.rolesByCollectiveId hasn't been populated.");
      logger.debug(new Error().stack);
      return false;
    }

    let rolesArray: MemberRoles[];
    if (typeof roles === 'string') {
      rolesArray = [roles];
    } else if (roles instanceof Set) {
      rolesArray = Array.from(roles);
    } else if (Array.isArray(roles)) {
      rolesArray = roles;
    } else {
      rolesArray = [];
    }

    const result = intersection(this.rolesByCollectiveId[Number(CollectiveId)], rolesArray).length > 0;
    debug('hasRole', 'userid:', this.id, 'has role', rolesArray, ' in CollectiveId', CollectiveId, '?', result);
    return result;
  };

  hasRoleInCollectiveOrHost = function (this: User, roles, collective: Collective | null | undefined) {
    if (!collective) {
      return false;
    } else {
      const collectiveIds = [collective.id];
      if (collective.HostCollectiveId) {
        collectiveIds.push(collective.HostCollectiveId);
      }
      if (collective.type === 'EVENT' || collective.type === 'PROJECT' || collective.type === 'VENDOR') {
        collectiveIds.push(collective.ParentCollectiveId);
      }

      return collectiveIds.some(collectiveId => this.hasRole(roles, collectiveId));
    }
  };

  getAdministratedCollectiveIds = function (this: User): Array<number> {
    if (!this.rolesByCollectiveId) {
      logger.info("User.rolesByCollectiveId hasn't been populated.");
      logger.debug(new Error().stack);
      return [];
    } else {
      return uniq([
        this.CollectiveId,
        ...Object.keys(this.rolesByCollectiveId)
          .filter(CollectiveId => this.rolesByCollectiveId![CollectiveId].includes(MemberRoles.ADMIN))
          .map(Number),
      ]);
    }
  };

  getCollectiveIdsForRoles(roles: ReadonlySet<MemberRoles> | readonly MemberRoles[]): Set<number> {
    const collectiveIds = new Set<number>();
    const rolesSet = roles instanceof Array ? new Set(roles) : roles;

    if (!this.rolesByCollectiveId) {
      logger.info("User.rolesByCollectiveId hasn't been populated.");
      logger.debug(new Error().stack);
      return collectiveIds;
    }

    Object.keys(this.rolesByCollectiveId).forEach(CollectiveId => {
      if (this.rolesByCollectiveId![CollectiveId].some(r => rolesSet.has(r))) {
        collectiveIds.add(Number(CollectiveId));
      }
    });

    // Users always administrate their own account
    if (rolesSet.has(MemberRoles.ADMIN)) {
      collectiveIds.add(this.CollectiveId);
    }

    return collectiveIds;
  }

  // Adding some sugars
  isAdmin = function (this: User, CollectiveId: number | string) {
    const result =
      this.CollectiveId === Number(CollectiveId) ||
      this.hasRole([MemberRoles.HOST, MemberRoles.ADMIN], CollectiveId as number);
    debug('isAdmin of CollectiveId', CollectiveId, '?', result);
    return result;
  };

  // Slightly better API than the former
  isAdminOfCollective = function (this: User, collective) {
    if (!collective) {
      return false;
    } else if (collective.type === 'EVENT' || collective.type === 'PROJECT' || collective.type === 'VENDOR') {
      return this.isAdmin(collective.id) || this.isAdmin(collective.ParentCollectiveId);
    } else {
      return this.isAdmin(collective.id);
    }
  };

  /**
   * Check if the user is an admin of the collective or its fiscal host
   */
  isAdminOfCollectiveOrHost = function (this: User, collective) {
    if (!collective) {
      return false;
    } else if (this.isAdminOfCollective(collective)) {
      return true;
    } else if (collective.HostCollectiveId) {
      return this.isAdmin(collective.HostCollectiveId);
    } else {
      return false;
    }
  };

  isCommunityManager = function (this: User, collective: Collective) {
    if (!collective) {
      return false;
    } else if (collective.type === 'EVENT' || collective.type === 'PROJECT') {
      return (
        this.hasRole(MemberRoles.COMMUNITY_MANAGER, collective.id) ||
        this.hasRole([MemberRoles.COMMUNITY_MANAGER], collective.ParentCollectiveId)
      );
    } else {
      return this.hasRole(MemberRoles.COMMUNITY_MANAGER, collective.id);
    }
  };

  isAdminOfPlatform = function (this: User): boolean {
    if (config.env === 'production') {
      return this.hasRole([MemberRoles.ADMIN], PlatformConstants.PlatformCollectiveId);
    } else {
      // In other envs (especially tests), we may still rely on the legacy OC Inc account set with ID 1
      return (
        this.hasRole([MemberRoles.ADMIN], 1) ||
        this.hasRole([MemberRoles.ADMIN], PlatformConstants.PlatformCollectiveId)
      );
    }
  };

  isAdminOfAnyPlatformAccount = function (this: User): boolean {
    return PlatformConstants.AllPlatformCollectiveIds.some(id => this.hasRole([MemberRoles.ADMIN], id));
  };

  isRoot = function (this: User): boolean {
    return Boolean(this.isAdminOfPlatform() && this.data?.isRoot);
  };

  isMember = function (this: User, CollectiveId: number) {
    const result =
      this.CollectiveId === CollectiveId ||
      this.hasRole([MemberRoles.HOST, MemberRoles.ADMIN, MemberRoles.MEMBER], CollectiveId);
    debug('isMember of CollectiveId', CollectiveId, '?', result);
    return result;
  };

  // Slightly better API than the former
  isMemberOfCollective = function (this: User, collective: Collective) {
    if (collective.type === 'EVENT' || collective.type === 'PROJECT') {
      return this.isMember(collective.id) || this.isMember(collective.ParentCollectiveId);
    } else {
      return this.isMember(collective.id);
    }
  };

  isLimited = function (this: User): boolean {
    return get(this.data, 'features')?.ALL === false;
  };

  /**
   * Limit the user account, preventing most actions on the platform
   * @param spamReport: an optional spam report to attach to the account limitation. See `server/lib/spam.ts`.
   */
  limitAccount = async function (this: User, spamReport = null) {
    const newData: Record<string, unknown> = { ...this.data, features: { ...get(this.data, 'features'), ALL: false } };
    if (spamReport) {
      newData.spamReports = [...(get(this.data, 'spamReports', []) as unknown[]), spamReport];
    }

    logger.info(`Limiting user account for ${this.id}`);
    return this.update({ data: newData });
  };

  /**
   * Limit the user account, preventing a specific feature
   * @param feature:the feature to limit. See `server/constants/feature.ts`.
   */
  limitFeature = async function (this: User, feature: FEATURE, reason: string) {
    const features = get(this.data, 'features', {}) as NonNullable<UserData['features']>;
    const limitReasons = (get(this.data, 'limitReasons') || []) as Array<Record<string, unknown>>;

    features[feature] = false;
    limitReasons.push({ date: new Date().toISOString(), feature, reason });

    logger.info(`Limiting feature ${feature} for user account ${this.id}`);

    this.changed('data', true);
    this.data = { ...this.data, features, limitReasons };
    return this.save();
  };

  /**
   * Remove limit from the user account, allowing a specific feature
   * @param feature:the feature to unlimit. See `server/constants/feature.ts`.
   */
  unlimitFeature = async function (this: User, feature: FEATURE) {
    const features = get(this.data, 'features', {}) as NonNullable<UserData['features']>;
    features[feature] = true;

    logger.info(`Unlimiting feature ${feature} for user account ${this.id}`);

    this.changed('data', true);
    this.data = { ...this.data, features };
    return this.save();
  };

  /**
   * Returns whether the User has any Orders with status of DISPUTED
   */
  hasDisputedOrders = async function (this: User) {
    const count = await Order.count({
      where: { CreatedByUserId: this.id, status: OrderStatuses.DISPUTED },
    });
    return count > 0;
  };

  getLastKnownIp = function (this: User): string | undefined {
    return this.data?.lastSignInRequest?.ip || this.data?.creationRequest?.ip;
  };

  findRelatedUsersByIp = async function (
    this: User,
    {
      include = undefined,
      where = null,
    }: { include?: FindOptions<User>['include']; where?: Record<string, unknown> | null } = {},
  ) {
    const ip = this.getLastKnownIp();
    return User.findAll({
      where: {
        ...where,
        id: { [Op.ne]: this.id },
        [Op.or]: [{ data: { creationRequest: { ip } } }, { data: { lastSignInRequest: { ip } } }],
      },
      include,
    });
  };

  findRelatedUsersByConnectedAccounts = async function (this: User) {
    const connectedAccounts = await ConnectedAccount.findAll({
      where: {
        CollectiveId: this.CollectiveId,
        service: { [Op.in]: [Service.GITHUB, Service.PAYPAL] },
        username: { [Op.ne]: null },
      },
    });

    if (isEmpty(connectedAccounts)) {
      return [];
    }

    return User.findAll({
      where: {
        id: { [Op.ne]: this.id },
      },
      include: [
        {
          model: Collective,
          as: 'collective',
          required: true,
          include: [
            {
              model: ConnectedAccount,
              where: { [Op.or]: connectedAccounts.map(ca => pick(ca, ['service', 'username'])) },
              required: true,
            },
          ],
        },
      ],
    });
  };

  getCollective = async function (
    this: User,
    {
      loaders = null,
      transaction = undefined,
    }: { loaders?: { Collective: { byId: DataLoader<number, Collective> } } | null; transaction?: Transaction } = {},
  ): Promise<Collective> {
    if (this.CollectiveId) {
      const collective =
        loaders && !transaction
          ? await loaders.Collective.byId.load(this.CollectiveId)
          : await Collective.findByPk(this.CollectiveId, { transaction });
      if (collective) {
        return collective;
      }
    }
  };

  /**
   *  Safely destroy a user account to avoid email conflicts in the future
   *  Updates the user email before soft-deleting the account
   */
  async safeDestroy({ transaction }: { transaction?: Transaction } = {}) {
    // Update user email in order to free up for future reuse
    // Split the email, username from host domain
    const [localPart, domain] = this.email.split('@');
    // Add the current timestamp to email username. Truncate the local part so the new address still
    // passes the email validators (64 characters max for the local part, 128 for the whole address).
    const suffix = `-${Date.now()}`;
    const maxLocalPartLength = Math.min(64, 128 - domain.length - 1) - suffix.length;
    const newEmail = `${localPart.slice(0, Math.max(0, maxLocalPartLength))}${suffix}@${domain}`;

    const destroyInTransaction = async (transaction: Transaction) => {
      await this.update({ email: newEmail }, { transaction });
      const collective = await Collective.findByPk(this.CollectiveId, { transaction });
      // Only the individual profile belongs to the user: never delete another account (e.g. an organization)
      if (collective?.type === CollectiveType.USER) {
        await collective.destroy({ transaction });
      } else if (collective) {
        logger.warn(`User #${this.id} is linked to a non-USER account (#${collective.id}), not deleting it`);
      }
      return this.destroy({ transaction });
    };

    return transaction ? destroyInTransaction(transaction) : sequelize.transaction(destroyInTransaction);
  }

  /**
   * Static Methods
   */
  static createMany = (users, defaultValues = {}) => {
    return Promise.all(users.map(u => User.create(defaults({}, u, defaultValues))));
  };

  static findOrCreateByEmail = (email: string, otherAttributes?: Record<string, unknown>) => {
    if (!isValidEmail(email)) {
      return Promise.reject(new Error('Please provide a valid email address'));
    }
    debug('findOrCreateByEmail', email, 'other attributes: ', otherAttributes);
    return User.findByEmail(email).then(
      user => user || User.createUserWithCollective(Object.assign({}, { email }, otherAttributes)),
    );
  };

  static findByEmail = (email: string, transaction: Transaction | undefined = undefined) => {
    return User.findOne({ where: { email: email.toLowerCase() }, transaction });
  };

  createCollective = async function (this: User, userData, transaction?: Transaction) {
    if (this.CollectiveId) {
      return Promise.reject(new Error('User already has a collective'));
    }
    const sequelizeParams = transaction ? { transaction } : undefined;
    let collectiveName = userData.name;
    let slug: string | undefined;
    if (!collectiveName || collectiveName.trim().length === 0 || slugify(collectiveName).length === 0) {
      // No usable name: a neutral placeholder with a `user-…` slug. `editAccount` derives the slug from the name once set
      collectiveName = PLACEHOLDER_USER_NAME;
      slug = await Collective.generateSlug(null);
    }

    const userCollectiveData = {
      type: CollectiveType.USER,
      name: collectiveName,
      slug,
      legalName: userData.legalName,
      image: userData.image,
      description: userData.description,
      longDescription: userData.longDescription,
      website: userData.website,
      twitterHandle: userData.twitterHandle,
      githubHandle: userData.githubHandle,
      repositoryUrl: userData.repositoryUrl,
      currency: userData.currency,
      hostFeePercent: userData.hostFeePercent,
      isActive: false,
      isPrivate: userData.isPrivate ?? false,
      hasMoneyManagement: Boolean(userData.hasMoneyManagement),
      hasHosting: userData.hasHosting,
      CreatedByUserId: userData.CreatedByUserId || this.id,
      data: { requiresProfileCompletion: true, ...(userData.data || {}), UserId: this.id },
      settings: userData.settings,
    };
    return await Collective.create(userCollectiveData, sequelizeParams);
  };

  static createUserWithCollective = async (userData, transaction?: Transaction) => {
    if (!userData) {
      return Promise.reject(new Error('Cannot create a user: no user data provided'));
    }

    const sequelizeParams = transaction ? { transaction } : undefined;
    debug('createUserWithCollective', userData);
    const cleanUserData = pick(userData, ['email', 'newsletterOptIn']);
    const user = await User.create(cleanUserData, sequelizeParams);

    user.collective = await user.createCollective(userData, transaction);

    if (userData.location) {
      await user.collective.setLocation(userData.location, transaction);
    }

    // It's difficult to predict when the image will be updated by findImageForUser
    // So we skip that in test environment to make it more predictable
    if (!(['ci', 'test'] as Array<string | undefined>).includes(config.env)) {
      // The image update runs outside of the transaction, so wait for the profile to be committed
      if (transaction) {
        transaction.afterCommit(() => void user.collective!.findImageForUser(user));
      } else {
        user.collective!.findImageForUser(user);
      }
    }
    user.CollectiveId = user.collective.id;
    await user.save(sequelizeParams);
    return user;
  };

  static splitName = (name: string | null | undefined) => {
    let firstName: string | null = null,
      lastName: string | null = null;
    if (name) {
      const tokens = name.split(' ');
      firstName = tokens[0];
      lastName = tokens.length > 1 ? tokens.slice(1).join(' ') : null;
    }
    return { firstName, lastName };
  };

  // Getters

  hasTwoFactorAuthentication(): NonAttribute<Promise<boolean>> {
    return twoFactorAuthLib.userHasTwoFactorAuthEnabled(this);
  }

  // @deprecated
  get name(): NonAttribute<Promise<string>> {
    return this.getCollective().then(c => c.name);
  }

  // @deprecated
  get twitterHandle(): NonAttribute<Promise<string>> {
    return this.getCollective().then(c => c.twitterHandle);
  }

  // @deprecated
  get githubHandle(): NonAttribute<Promise<string>> {
    return this.getCollective().then(c => c.githubHandle);
  }

  // @deprecated
  get repositoryUrl(): NonAttribute<Promise<string>> {
    return this.getCollective().then(c => c.repositoryUrl);
  }

  // @deprecated
  get website(): NonAttribute<Promise<string>> {
    return this.getCollective().then(c => c.website);
  }

  // @deprecated
  get description(): NonAttribute<Promise<string>> {
    return this.getCollective().then(c => c.description);
  }

  // @deprecated
  get longDescription(): NonAttribute<Promise<string>> {
    return this.getCollective().then(c => c.longDescription);
  }

  // @deprecated
  get image(): NonAttribute<Promise<string>> {
    return this.getCollective().then(c => c.image);
  }

  // Info (private).
  public get info(): NonAttribute<Partial<User>> {
    return {
      id: this.id,
      publicId: this.publicId,
      email: this.email,
      emailWaitingForValidation: this.emailWaitingForValidation,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }

  // Show (to any other user).
  public get show(): NonAttribute<Partial<User>> {
    return {
      id: this.id,
      publicId: this.publicId,
      CollectiveId: this.CollectiveId,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }

  public get minimal(): NonAttribute<{ id: number; publicId: string; email: string }> {
    return {
      id: this.id,
      publicId: this.publicId,
      email: this.email,
    };
  }

  // Used for the public collective
  public get public(): NonAttribute<{ id: number; publicId: string }> {
    return {
      id: this.id,
      publicId: this.publicId,
    };
  }
}

User.init(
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

    CollectiveId: {
      type: DataTypes.INTEGER,
      references: { model: 'Collectives', key: 'id' },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
    },

    email: {
      type: DataTypes.STRING,
      allowNull: false,
      unique: true,
      set(val: string) {
        if (val && val.toLowerCase) {
          this._emailChanged = true;
          this.setDataValue('email', val.toLowerCase().trim());
        }
      },
      validate: {
        len: {
          args: [6, 128],
          msg: 'Email must be between 6 and 128 characters in length',
        },
        isEmail: {
          msg: 'Email must be valid',
        },
      },
    },

    emailWaitingForValidation: {
      type: DataTypes.STRING,
      unique: true,
      set(val: string) {
        if (val && val.toLowerCase) {
          this._emailWaitingForValidationChanged = true;
          this.setDataValue('emailWaitingForValidation', val.toLowerCase());
        } else if (val === null) {
          this.setDataValue('emailWaitingForValidation', null);
        }
      },
      validate: {
        isEmail: {
          msg: 'Email must be valid',
        },
      },
    },

    emailConfirmationToken: {
      type: DataTypes.STRING,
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
      allowNull: true,
    },

    confirmedAt: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
      allowNull: true,
    },

    lastLoginAt: {
      type: DataTypes.DATE,
    },

    newsletterOptIn: {
      allowNull: false,
      defaultValue: false,
      type: DataTypes.BOOLEAN,
    },

    data: {
      type: DataTypes.JSONB,
      allowNull: true,
    },

    twoFactorAuthToken: {
      type: DataTypes.STRING,
      allowNull: true,
    },

    yubikeyDeviceId: {
      type: DataTypes.STRING,
      allowNull: true,
    },

    twoFactorAuthRecoveryCodes: {
      type: DataTypes.ARRAY(DataTypes.STRING),
      allowNull: true,
    },

    changelogViewDate: {
      type: DataTypes.DATE,
      allowNull: true,
    },

    passwordHash: {
      type: DataTypes.STRING,
      allowNull: true,
    },

    passwordUpdatedAt: {
      type: DataTypes.DATE,
    },
  },
  {
    sequelize,
    paranoid: true,
    hooks: {
      beforeSave: async (user, options) => {
        // A user must be linked to their individual profile: `hasRole`, `isAdmin`, `isMember` give admin access to
        // `CollectiveId` and `safeDestroy` deletes it, so it can't be another type of account (e.g. an organization)
        if (user.CollectiveId && user.changed('CollectiveId')) {
          const collective = await Collective.findByPk(user.CollectiveId, {
            attributes: ['id', 'type'],
            paranoid: false,
            transaction: options.transaction,
          });
          if (collective && collective.type !== CollectiveType.USER) {
            throw new ValidationFailed('A user can only be linked to an individual profile');
          }
        }
      },
      beforeBulkUpdate: options => {
        // Run `beforeSave` for each updated user when the link to the profile changes
        if (options.fields?.includes('CollectiveId')) {
          options.individualHooks = true;
        }
      },
    },
  },
);

Temporal(User, sequelize);

export default User;
