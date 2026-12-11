import DataLoader from 'dataloader';
import express from 'express';
import { first, groupBy, uniq, uniqBy } from 'lodash';
import { QueryTypes } from 'sequelize';

import { roles } from '../../constants';
import { CollectiveType } from '../../constants/collectives';
import ExpenseStatuses from '../../constants/expense-status';
import OrderStatuses from '../../constants/order-status';
import { MemberRolesForPrivateAccounts } from '../../constants/roles';
import { getExpenseHost } from '../../lib/expenses';
import { ifStr } from '../../lib/utils';
import models, { Collective, Expense, Op, sequelize } from '../../models';
import { isRemoteUserRoot } from '../common/scope-check';

import { sortResultsSimple } from './helpers';

type AdminCommunityActivitySummaryRow = {
  HostCollectiveId: number;
  CollectiveId: number;
  FromCollectiveId: number;
  activities: string[];
  relations: string[];
};

type PrivateInfoMembershipOptions = {
  hostAdminsOnly?: boolean;
  /** Pre-computed value of `remoteUser.getAdministratedCollectiveIds()`, to avoid recomputing it. */
  adminOfCollectiveIds?: number[];
};

/** Fetch memberships that grant access to private info, excluding unapproved host links. */
async function getAdministratedMemberRowsForPrivateInfo(
  req: Pick<express.Request, 'remoteUser'>,
  targetIds: number[],
  { hostAdminsOnly = false, adminOfCollectiveIds: providedAdminOfCollectiveIds }: PrivateInfoMembershipOptions = {},
): Promise<{ MemberCollectiveId: number }[]> {
  const remoteUser = req.remoteUser;
  const otherAccountIds = uniq(targetIds.filter(id => id && id !== remoteUser.CollectiveId));
  if (!otherAccountIds.length) {
    return [];
  }

  await remoteUser.populateRoles();
  const adminOfCollectiveIds = providedAdminOfCollectiveIds ?? remoteUser.getAdministratedCollectiveIds();
  return models.Member.findAll({
    attributes: ['MemberCollectiveId'],
    group: ['MemberCollectiveId'],
    raw: true,
    mapToModel: false,
    where: {
      MemberCollectiveId: otherAccountIds,
      [Op.or]: [
        // These memberships always grant direct access
        {
          role: [
            roles.ADMIN,
            roles.MEMBER,
            roles.COMMUNITY_MANAGER,
            roles.CONTRIBUTOR,
            roles.BACKER,
            roles.ATTENDEE,
            roles.ACCOUNTANT,
          ],
        },
        // Pending applications create HOST memberships before approval.
        { role: roles.HOST, '$collective.approvedAt$': { [Op.ne]: null } },
      ],
      // Through the host: contributions made before it approved the collective were made under a previous host.
      // When collective admins have access too, it doesn't apply to the admins of the collective (or its parent).
      ...(adminOfCollectiveIds.length
        ? {
            [Op.and]: [
              sequelize.literal(`NOT COALESCE(
                "Member"."role" IN ('${roles.BACKER}', '${roles.ATTENDEE}', '${roles.CONTRIBUTOR}')
                AND "Member"."createdAt" < "collective"."approvedAt"
                AND "collective"."HostCollectiveId" IN (${adminOfCollectiveIds.map(Number).join(',')})
                ${ifStr(
                  !hostAdminsOnly,
                  `AND "collective"."id" NOT IN (${adminOfCollectiveIds.map(Number).join(',')})
                  AND COALESCE("collective"."ParentCollectiveId" NOT IN (${adminOfCollectiveIds.map(Number).join(',')}), TRUE)`,
                )},
                FALSE
              )`),
            ],
          }
        : {}),
    },
    include: {
      association: 'collective',
      required: true,
      attributes: [],
      // Host links only count once the host approved the collective
      where: hostAdminsOnly
        ? { HostCollectiveId: adminOfCollectiveIds, approvedAt: { [Op.ne]: null } }
        : {
            [Op.or]: [
              { id: adminOfCollectiveIds },
              { ParentCollectiveId: adminOfCollectiveIds },
              { HostCollectiveId: adminOfCollectiveIds, approvedAt: { [Op.ne]: null } },
            ],
          },
    },
  });
}

type ProcessingOrderCounterpartyRow = {
  matchedId: number;
};

/**
 * Returns the account ids (from `targetIds`) of users who have an order in `PROCESSING` for a collective
 * hosted by a collective the remote user administers.
 *
 * Matches on `Order.CreatedByUserId` only: `FromCollectiveId` can be an organization, or another account
 * the user contributed for, while the person we want to identify is the user who started the order.
 */
async function getProcessingOrderCounterpartyIds(
  targetIds: number[],
  adminOfCollectiveIds: number[],
): Promise<Set<number>> {
  const ids = uniq(targetIds.filter(Boolean));
  if (!ids.length || !adminOfCollectiveIds.length) {
    return new Set();
  }

  const rows = (await models.Order.findAll({
    attributes: [[sequelize.col('createdByUser.CollectiveId'), 'matchedId']],
    include: [
      {
        association: 'collective',
        attributes: [],
        required: true,
        where: { HostCollectiveId: adminOfCollectiveIds, approvedAt: { [Op.ne]: null } },
      },
      {
        association: 'createdByUser',
        attributes: [],
        required: true,
        where: { CollectiveId: ids },
      },
    ],
    where: { status: OrderStatuses.PROCESSING },
    group: [sequelize.col('createdByUser.CollectiveId')],
    raw: true,
  })) as unknown as ProcessingOrderCounterpartyRow[];

  return new Set(rows.map(row => row.matchedId));
}

type IncognitoProfileLink = {
  MainCollectiveId: number;
  IncognitoCollectiveId: number;
};

/**
 * Returns the links between primary profiles and their incognito profiles.
 * The link is stored as an ADMIN membership on the incognito profile.
 */
async function getIncognitoProfileLinksForMainProfiles(mainProfileIds: number[]): Promise<IncognitoProfileLink[]> {
  const ids = uniq(mainProfileIds.filter(Boolean));
  if (!ids.length) {
    return [];
  }

  const members = (await models.Member.findAll({
    attributes: ['CollectiveId', 'MemberCollectiveId'],
    where: {
      MemberCollectiveId: ids,
      role: roles.ADMIN,
    },
    include: [
      {
        association: 'collective',
        attributes: [],
        required: true,
        where: { type: CollectiveType.USER, isIncognito: true },
      },
    ],
    raw: true,
  })) as unknown as Array<{ CollectiveId: number; MemberCollectiveId: number }>;

  return members.map(member => ({
    MainCollectiveId: member.MemberCollectiveId,
    IncognitoCollectiveId: member.CollectiveId,
  }));
}

/** Returns the subset of `collectiveIds` that are incognito profiles. */
async function getIncognitoProfileIds(collectiveIds: number[]): Promise<Set<number>> {
  const ids = uniq(collectiveIds.filter(Boolean));
  if (!ids.length) {
    return new Set();
  }

  const incognitoProfiles = (await models.Collective.findAll({
    attributes: ['id'],
    where: {
      id: ids,
      type: CollectiveType.USER,
      isIncognito: true,
    },
    raw: true,
  })) as unknown as Array<{ id: number }>;

  return new Set(incognitoProfiles.map(profile => profile.id));
}

type ExpensePayeeRow = Pick<Expense, 'CollectiveId' | 'HostCollectiveId' | 'status'> & {
  matchedId: number;
};

/**
 * Returns the account ids (from `targetIds`) of users who received an expense from a host the remote
 * user administers, either paid or in-flight.
 *
 * Paid expenses use the historical paying host, preserving access after unhosting/rehosting.
 * In-flight expenses use the same effective-host policy as expense authorization.
 * Only individual payees qualify; paying an organization must not reveal all of its admins' emails.
 */
async function getExpensePayeeIds(targetIds: number[], adminOfCollectiveIds: number[]): Promise<Set<number>> {
  const ids = uniq(targetIds.filter(Boolean));
  if (!ids.length || !adminOfCollectiveIds.length) {
    return new Set();
  }

  const rows = (await models.Expense.findAll({
    attributes: ['CollectiveId', 'HostCollectiveId', 'status', [sequelize.col('FromCollectiveId'), 'matchedId']],
    where: {
      FromCollectiveId: ids,
      [Op.or]: [
        { status: ExpenseStatuses.PAID, HostCollectiveId: adminOfCollectiveIds },
        { status: [ExpenseStatuses.PROCESSING, ExpenseStatuses.SCHEDULED_FOR_PAYMENT] },
      ],
    },
    include: [{ association: 'fromCollective', attributes: [], required: true, where: { type: CollectiveType.USER } }],
    group: [
      sequelize.col('Expense.FromCollectiveId'),
      sequelize.col('Expense.CollectiveId'),
      sequelize.col('Expense.HostCollectiveId'),
      sequelize.col('Expense.status'),
    ],
    raw: true,
  })) as unknown as ExpensePayeeRow[];

  const byId = new DataLoader<number, Collective>(async collectiveIds =>
    sortResultsSimple(collectiveIds, await models.Collective.findAll({ where: { id: collectiveIds } })),
  );
  const isApproved = collectiveLoaders.isApproved();
  const payeeIds = await Promise.all(
    rows.map(async row => {
      const expenseHost =
        row.status === ExpenseStatuses.PAID
          ? null
          : await getExpenseHost(row, {
              getCollectiveById: id => byId.load(id),
              isApproved: id => isApproved.load(id),
            });
      const hostId = row.status === ExpenseStatuses.PAID ? row.HostCollectiveId : expenseHost?.id;
      return adminOfCollectiveIds.includes(hostId) ? row.matchedId : null;
    }),
  );
  return new Set(payeeIds.filter(Boolean));
}

type PrivateInfoAccessOptions = {
  /** Only consider memberships/relationships through a host administered by the remote user. */
  hostAdminsOnly?: boolean;
};

/**
 * Returns the account ids (from `collectiveIds`) the remote user can see private info for.
 *
 * Access is granted when the remote user:
 * - is the account itself;
 * - is an admin of the account;
 * - is an admin of a collective where the account (or one of its profiles) is a member;
 * - is an admin of the host of a collective where the account has a processing order;
 * - is an admin of the host that paid an expense to the account.
 *
 * Incognito profiles are only visible to their owner and host admins: their memberships are not
 * considered for collective admins. Incognito memberships of primary profiles also only grant host
 * admins access to the primary profile, which is the account surfaced in the host dashboard.
 */
async function getAccountIdsWithPrivateInfoAccess(
  req: Pick<express.Request, 'remoteUser'>,
  collectiveIds: readonly number[],
  { hostAdminsOnly = false }: PrivateInfoAccessOptions = {},
): Promise<Set<number>> {
  const remoteUser = req.remoteUser;
  if (!remoteUser) {
    return new Set();
  }

  await remoteUser.populateRoles();
  const adminOfCollectiveIds = remoteUser.getAdministratedCollectiveIds();
  const otherAccountIds = uniq(collectiveIds.filter(id => id && id !== remoteUser.CollectiveId));

  // Incognito profiles are only visible to their owner and the fiscal host. Direct memberships in a
  // collective must not let its admins resolve an incognito profile's primary account.
  const incognitoTargetIds = hostAdminsOnly ? [] : [...(await getIncognitoProfileIds(otherAccountIds))];
  const regularTargetIds = hostAdminsOnly
    ? otherAccountIds
    : otherAccountIds.filter(id => !incognitoTargetIds.includes(id));

  const incognitoProfileLinks = await getIncognitoProfileLinksForMainProfiles(regularTargetIds);
  const incognitoProfileIds = incognitoProfileLinks.map(link => link.IncognitoCollectiveId);
  const mainIdByIncognitoId = new Map(
    incognitoProfileLinks.map(link => [link.IncognitoCollectiveId, link.MainCollectiveId]),
  );
  const accountIdsWithIncognito = uniq([...otherAccountIds, ...incognitoProfileIds]);

  const [
    administratedMembers,
    administratedIncognitoTargetMembers,
    administratedIncognitoMembers,
    processingOrderCounterpartyIds,
    expensePayeeIds,
  ] = await Promise.all([
    getAdministratedMemberRowsForPrivateInfo(req, regularTargetIds, { hostAdminsOnly, adminOfCollectiveIds }),
    getAdministratedMemberRowsForPrivateInfo(req, incognitoTargetIds, {
      hostAdminsOnly: true,
      adminOfCollectiveIds,
    }),
    getAdministratedMemberRowsForPrivateInfo(req, incognitoProfileIds, {
      hostAdminsOnly: true,
      adminOfCollectiveIds,
    }),
    getProcessingOrderCounterpartyIds(otherAccountIds, adminOfCollectiveIds),
    getExpensePayeeIds(accountIdsWithIncognito, adminOfCollectiveIds),
  ]);

  const accessibleIds = new Set<number>();

  for (const collectiveId of collectiveIds) {
    if (collectiveId === remoteUser.CollectiveId || remoteUser.isAdmin(collectiveId)) {
      accessibleIds.add(collectiveId);
    }
  }

  for (const member of administratedMembers) {
    accessibleIds.add(member.MemberCollectiveId);
  }

  for (const member of administratedIncognitoTargetMembers) {
    accessibleIds.add(member.MemberCollectiveId);
  }

  for (const member of administratedIncognitoMembers) {
    const mainProfileId = mainIdByIncognitoId.get(member.MemberCollectiveId);
    if (mainProfileId) {
      accessibleIds.add(mainProfileId);
    }
  }

  for (const expensePayeeId of expensePayeeIds) {
    accessibleIds.add(expensePayeeId);

    const mainProfileId = mainIdByIncognitoId.get(expensePayeeId);
    if (mainProfileId) {
      accessibleIds.add(mainProfileId);
    }
  }

  for (const orderCounterpartyId of processingOrderCounterpartyIds) {
    accessibleIds.add(orderCounterpartyId);
  }

  return accessibleIds;
}

/**
 * Returns the user profile ids (from `userProfileIds`) that are part of the team of an account the remote user can
 * see through one of its roles: the profile has an admin or accountant role on an account in
 * `privilegedCollectiveIds`, on an account hosted by one of them, on one of their projects/events or on the fiscal
 * host of one of them. People invited to one of these roles count too when the inviting account is private, except
 * for the team of the fiscal host.
 */
async function getTeammateProfileIds(
  userProfileIds: number[],
  privilegedCollectiveIds: ReadonlySet<number>,
): Promise<Set<number>> {
  const accountIds = [...privilegedCollectiveIds];
  const teamAccounts = {
    [Op.or]: [{ id: accountIds }, { HostCollectiveId: accountIds }, { ParentCollectiveId: accountIds }],
  };
  const getQuery = (collectiveWhere: Record<string | symbol, unknown>) => ({
    attributes: ['MemberCollectiveId'],
    group: ['MemberCollectiveId'],
    raw: true,
    where: { MemberCollectiveId: userProfileIds, role: Array.from(MemberRolesForPrivateAccounts) },
    include: { association: 'collective', required: true, attributes: [], where: collectiveWhere },
  });

  // The fiscal hosts of the accounts in `privilegedCollectiveIds`. Only their own team is added: the accounts they
  // host (siblings) are not.
  const hostedAccounts = await models.Collective.findAll({
    attributes: ['HostCollectiveId'],
    group: ['HostCollectiveId'],
    raw: true,
    where: { id: accountIds, HostCollectiveId: { [Op.ne]: null }, approvedAt: { [Op.ne]: null } },
  });
  const hostIds = hostedAccounts.map(account => account.HostCollectiveId);

  // Soft-deleted memberships and invitations are excluded by default
  const [members, invitations] = await Promise.all([
    models.Member.findAll(getQuery({ [Op.or]: [...teamAccounts[Op.or], { id: hostIds }] })),
    models.MemberInvitation.findAll(getQuery({ ...teamAccounts, isPrivate: true })),
  ]);
  return new Set([...members, ...invitations].map(row => row.MemberCollectiveId));
}

const collectiveLoaders = {
  /**
   * Returns the (non-deleted) collective for this slug. Keys must be lowercase, as slugs are stored lowercase.
   */
  bySlug: (): DataLoader<string, Collective | null> => {
    return new DataLoader(async (slugs: readonly string[]) => {
      const collectives = await models.Collective.findAll({ where: { slug: { [Op.in]: slugs } } });
      return sortResultsSimple(slugs, collectives, result => result.slug).map(result => result ?? null);
    });
  },
  /**
   * Returns the collective (account) for this user ID, including incognito profiles
   */
  byUserId: (): DataLoader<number, Collective> => {
    return new DataLoader(async userIds => {
      const collectives: Array<Collective> = await sequelize.query(
        ` SELECT      c.*, u.id AS __user_id__
          FROM        "Collectives" c
          INNER JOIN  "Users" u ON u."CollectiveId" = c.id
          WHERE       u.id in (:userIds)
          AND         c."deletedAt" IS NULL
          GROUP BY    u."id", c.id`,
        {
          type: QueryTypes.SELECT,
          model: models.Collective,
          mapToModel: true,
          replacements: { userIds },
        },
      );

      return sortResultsSimple(userIds, collectives, result => result.dataValues['__user_id__']);
    });
  },
  /**
   * Receives a list of incognito profiles, return their associated "main" profiles.
   * Be careful: the link between an account and the incognito profile is a private information and this helper
   * does not check permissions
   */
  mainProfileFromIncognito: (): DataLoader<number, Collective> => {
    return new DataLoader(async incognitoProfilesIds => {
      // Get all the admins for the incognito profiles
      const members = await models.Member.findAll({
        where: {
          CollectiveId: incognitoProfilesIds,
          role: roles.ADMIN,
        },
        include: [
          // Get the administrator of the incognito profile
          {
            association: 'memberCollective',
            required: true,
            where: { type: CollectiveType.USER, isIncognito: false },
          },
          // Ensures that the requested profile is an incognito profile
          {
            association: 'collective',
            attributes: [],
            required: true,
            where: { type: CollectiveType.USER, isIncognito: true },
          },
        ],
      });

      const groupedMembers = groupBy(members, 'CollectiveId');
      return incognitoProfilesIds.map(incognitoProfileId => {
        const admin = first(groupedMembers[incognitoProfileId]);
        return admin?.memberCollective || null;
      });
    });
  },
  /**
   * Whether an account is approved by its fiscal host. Events, projects and any other account with a parent
   * inherit their host from it, so we always defer to the parent when there is one.
   */
  isApproved: (): DataLoader<number, boolean> => {
    return new DataLoader(async (collectiveIds: readonly number[]): Promise<boolean[]> => {
      // Load the accounts, then their direct parents since children inherit their host from their parent
      const uniqueIds = uniq(collectiveIds.filter(Boolean));
      const accounts: Collective[] = uniqueIds.length
        ? await Collective.findAll({ where: { id: { [Op.in]: uniqueIds } } })
        : [];
      const accountsById = new Map<number, Collective>(accounts.map(account => [account.id, account]));
      const parentIds = uniq(
        accounts.map(account => account.ParentCollectiveId).filter(id => id && !accountsById.has(id)),
      );
      if (parentIds.length) {
        const parents: Collective[] = await Collective.findAll({ where: { id: { [Op.in]: parentIds } } });
        parents.forEach(parent => accountsById.set(parent.id, parent));
      }

      // Only one level between child and parent: a child always defers to its direct parent,
      // which is evaluated on its own. This also avoids any loop on corrupted parent links.
      const isAccountApproved = (account: Collective | undefined): boolean => {
        if (!account) {
          return false;
        } else if (account.approvedAt || account.id === account.HostCollectiveId) {
          // Approved, or host account
          return true;
        } else if (account.ParentCollectiveId) {
          // Fallsback to the parent
          const parent = accountsById.get(account.ParentCollectiveId);
          return Boolean(parent && (parent.id === parent.HostCollectiveId || parent.approvedAt));
        }

        return false;
      };

      return collectiveIds.map(id => isAccountApproved(accountsById.get(id)));
    });
  },
  /**
   * To check if remoteUser has access to user's private info (email, legal name, etc). `remoteUser` must either:
   * - be the user himself
   * - be an admin of a collective where user is a member (incognito memberships excluded)
   * - be an admin of the host of a collective where user is a member (even as incognito)
   * - be an admin of the host of a collective where user has an order in `PROCESSING`
   * - be an admin of the host that paid an expense to the user
   * Only explicitly permitted membership roles grant access; HOST memberships require host approval.
   */
  canSeePrivateProfileInfo: (req): DataLoader<number, boolean> => {
    return new DataLoader(async (collectiveIds: readonly number[]) => {
      if (!req.remoteUser) {
        return collectiveIds.map(() => false);
      }

      const accessibleIds = await getAccountIdsWithPrivateInfoAccess(req, collectiveIds);
      return collectiveIds.map(collectiveId => accessibleIds.has(collectiveId));
    });
  },
  /**
   * To check if remoteUser has access to user's private location. `remoteUser` must either:
   * - be the user himself
   * - be an admin of the host of a collective where user is a member (even as incognito)
   * - be an admin of the host of a collective where user has an order in `PROCESSING`
   * - be an admin of the host that paid an expense to the user
   * Only explicitly permitted membership roles grant access; HOST memberships require host approval.
   */
  canSeePrivateLocation: (req): DataLoader<number, boolean> => {
    return new DataLoader(async (collectiveIds: readonly number[]) => {
      if (!req.remoteUser) {
        return collectiveIds.map(() => false);
      }

      const accessibleIds = await getAccountIdsWithPrivateInfoAccess(req, collectiveIds, { hostAdminsOnly: true });
      return collectiveIds.map(collectiveId => accessibleIds.has(collectiveId));
    });
  },
  /**
   * Returns true if the remote user is allowed to see a private account.
   * An account is considered visible if:
   * - it is not private (isPrivate = false)
   * - the remote user is a root admin of the platform
   * - the remote user has ADMIN or ACCOUNTANT role on the account itself
   * - the remote user has ADMIN or ACCOUNTANT role on the account's fiscal host
   * - the account is a fiscal host and the remote user has ADMIN or ACCOUNTANT role on any of its hosted accounts
   * - the remote user has been invited as ADMIN or ACCOUNTANT to the account
   * - the account IS the remote user itself (i.e. the user is trying to access their own private account)
   * - the account is a user profile with an ADMIN or ACCOUNTANT role (or a pending invitation for one, on a private
   *   account) on an account where the remote user has ADMIN or ACCOUNTANT role: on the account itself, its fiscal
   *   host or its parent
   */
  canSeePrivateAccount: (req: express.Request): DataLoader<number, boolean> => {
    return new DataLoader(async (collectiveIds: readonly number[]) => {
      const remoteUser = req.remoteUser;

      // Load the accounts to check if they are private
      const accounts = await req.loaders.Collective.byId.loadMany(collectiveIds);
      const accountMap = new Map(accounts.filter(a => a instanceof Collective).map(a => [a.id, a]));
      const privateAccountIds = collectiveIds.filter(id => accountMap.get(id)?.isPrivate);

      if (privateAccountIds.length === 0) {
        // For non-private accounts, always return true
        return collectiveIds.map(() => true);
      } else if (!remoteUser) {
        // Unauthenticated users can never see non-private accounts
        return collectiveIds.map(id => !accountMap.get(id)?.isPrivate);
      }

      if (isRemoteUserRoot(req)) {
        return collectiveIds.map(() => true);
      }

      // Build a set of collective IDs where remoteUser has ADMIN or ACCOUNTANT role
      const privilegedCollectiveIds = remoteUser.getCollectiveIdsForRoles(MemberRolesForPrivateAccounts);

      // Check invitations to the private accounts
      const canSeeAsInvitedMember = new Set<number>();
      const invitedMembers = await models.MemberInvitation.findAll({
        attributes: ['CollectiveId'],
        where: {
          CollectiveId: privateAccountIds,
          role: Array.from(MemberRolesForPrivateAccounts),
          MemberCollectiveId: remoteUser.CollectiveId,
        },
        raw: true,
        group: ['CollectiveId'],
      });

      for (const row of invitedMembers) {
        canSeeAsInvitedMember.add(row.CollectiveId);
      }

      // No admin/accountant roles => can only see non-private accounts. privilegedCollectiveIds normally contains the user's own collective ID.
      if (privilegedCollectiveIds.size <= 1) {
        return collectiveIds.map(
          id => !accountMap.get(id)?.isPrivate || canSeeAsInvitedMember.has(id) || id === remoteUser.CollectiveId,
        );
      }

      // For each private account, check if the user has ADMIN or ACCOUNTANT on the account itself,
      // its fiscal host, or its parent collective (for events/projects)
      const canSeeByDirectOrHostRole = new Set<number>(
        privateAccountIds.filter(id => {
          const account = accountMap.get(id);
          return (
            privilegedCollectiveIds.has(id) ||
            (account?.HostCollectiveId && privilegedCollectiveIds.has(account.HostCollectiveId)) ||
            (account?.ParentCollectiveId && privilegedCollectiveIds.has(account.ParentCollectiveId)) ||
            canSeeAsInvitedMember.has(id)
          );
        }),
      );

      // User can still see the parent organization if it has a privileged role on one of its hosted collectives.
      // This does not gives user the right to see other accounts hosted by the same parent organization.
      const isHostOrg = account => account && account.type === CollectiveType.ORGANIZATION && account.hasHosting;
      const remainingPrivateHostIds = privateAccountIds.filter(
        id => !canSeeByDirectOrHostRole.has(id) && isHostOrg(accountMap.get(id)),
      );

      const canSeeAsHostedCollectiveAdmin = new Set<number>();
      if (remainingPrivateHostIds.length > 0 && privilegedCollectiveIds.size > 0) {
        const hostedCollectives = await models.Collective.findAll({
          attributes: ['HostCollectiveId'],
          where: {
            HostCollectiveId: remainingPrivateHostIds,
            approvedAt: { [Op.ne]: null },
            id: { [Op.in]: [...privilegedCollectiveIds] },
          },
          raw: true,
          group: ['HostCollectiveId'],
        });

        for (const row of hostedCollectives) {
          canSeeAsHostedCollectiveAdmin.add(row.HostCollectiveId);
        }
      }

      // Private user profiles are visible to their teammates: the admins and accountants of the accounts where they
      // have (or are invited to) one of these roles, of the fiscal host of these accounts, of their parent, or of the
      // accounts they host.
      const remainingPrivateUserIds = privateAccountIds.filter(id => {
        const account = accountMap.get(id);
        return account?.type === CollectiveType.USER && !account.isIncognito && !canSeeByDirectOrHostRole.has(id);
      });

      const canSeeAsTeammate =
        remainingPrivateUserIds.length > 0
          ? await getTeammateProfileIds(remainingPrivateUserIds, privilegedCollectiveIds)
          : new Set<number>();

      return collectiveIds.map(id => {
        if (!accountMap.get(id)?.isPrivate) {
          return true;
        } else {
          return canSeeByDirectOrHostRole.has(id) || canSeeAsHostedCollectiveAdmin.has(id) || canSeeAsTeammate.has(id);
        }
      });
    });
  },
  communityStats: {
    onHostContext: (): DataLoader<{ HostCollectiveId: number; FromCollectiveId: number }, Collective> =>
      new DataLoader(
        async HostCollectivePairs => {
          const conditionals: Record<number, Set<number>> = {};
          const keys = HostCollectivePairs.map(pair => `${pair.HostCollectiveId}-${pair.FromCollectiveId}`);
          HostCollectivePairs.forEach(({ FromCollectiveId, HostCollectiveId }) => {
            conditionals[HostCollectiveId] = conditionals[HostCollectiveId] || new Set();
            conditionals[HostCollectiveId].add(FromCollectiveId);
          });

          const conditionalQuery = Object.entries(conditionals)
            .map(([HostCollectiveId, FromCollectiveIds]) => {
              return `(cas."HostCollectiveId" = ${HostCollectiveId} AND cas."FromCollectiveId" IN (${Array.from(
                FromCollectiveIds,
              ).join(',')}))`;
            })
            .join(' OR ');

          const results: Collective[] = await sequelize.query(
            `
            SELECT
              fc.*,
              JSONB_OBJECT_AGG(cas."CollectiveId", cas."relations") FILTER (WHERE c."type" IN ('COLLECTIVE', 'FUND', 'PROJECT', 'EVENT')) AS "associatedCollectives",
              JSONB_OBJECT_AGG(cas."CollectiveId", cas."relations") FILTER (WHERE c."type" = 'ORGANIZATION') AS "associatedOrganizations",
              cas."HostCollectiveId" AS "contextualHostCollectiveId"
            FROM
              "AdminCommunityActivitySummary" cas
              INNER JOIN "Collectives" fc ON fc.id = cas."FromCollectiveId"
              LEFT JOIN "Collectives" c ON c.id = cas."CollectiveId"
            WHERE
              fc."deletedAt" IS NULL
              AND c."deletedAt" IS NULL
              AND (${conditionalQuery})
            GROUP BY fc.id, cas."HostCollectiveId"`,
            {
              model: Collective,
              mapToModel: true,
            },
          );

          return sortResultsSimple(
            keys,
            results,
            result => `${result.dataValues['contextualHostCollectiveId']}-${result.id}`,
          );
        },
        { cacheKeyFn: arg => `${arg.HostCollectiveId}-${arg.FromCollectiveId}` },
      ),
    forSpecificHostedCollective: (): DataLoader<
      { CollectiveId: number; HostCollectiveId: number; FromCollectiveId: number },
      AdminCommunityActivitySummaryRow
    > => {
      const makeKey = pair => `${pair.HostCollectiveId}-${pair.CollectiveId}-${pair.FromCollectiveId}`;
      return new DataLoader(
        async hostedCollectivePairs => {
          const keys = hostedCollectivePairs.map(makeKey);

          const uniqCombinations = uniqBy(hostedCollectivePairs, makeKey);
          const conditionals = uniqCombinations
            .map(
              ({ HostCollectiveId, CollectiveId, FromCollectiveId }) =>
                `("HostCollectiveId" = ${HostCollectiveId} AND "CollectiveId" = ${CollectiveId} AND "FromCollectiveId" = ${FromCollectiveId})`,
            )
            .join(' OR ');

          const results: AdminCommunityActivitySummaryRow[] = await sequelize.query(
            `
            SELECT
              *
            FROM
              "AdminCommunityActivitySummary"
            WHERE
              (${conditionals})
            `,
            {
              raw: true,
              type: QueryTypes.SELECT,
            },
          );

          return sortResultsSimple(keys, results, makeKey);
        },
        { cacheKeyFn: makeKey },
      );
    },
  },
};

export default collectiveLoaders;
