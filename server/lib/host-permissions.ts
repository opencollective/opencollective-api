/**
 * Host-only data (private notes, contributor private info, bank import rows, tax forms, host-only
 * policies...) must only be readable by the host that actually manages it. Using the account's
 * current `HostCollectiveId` alone is not enough:
 * - `applyToHost` writes `HostCollectiveId` before the host approves the application, so a host the
 *   account only applied to would get access;
 * - an account can leave its host and join another one (possibly one its admins run, which
 *   auto-approves them), and the new host must not inherit the previous host's data.
 *
 * `isApprovedHostAdmin` is the single check for this. Use it instead of
 * `remoteUser.isAdmin(collective.HostCollectiveId)` / `hasRole(..., collective.HostCollectiveId)`
 * wherever host-only data is read.
 */

import MemberRoles from '../constants/roles';
import type { Loaders } from '../graphql/loaders';
import { Collective, User } from '../models';

type HostedAccount = Pick<Collective, 'id' | 'HostCollectiveId' | 'approvedAt' | 'ParentCollectiveId'>;

type ApprovedHost = {
  hostId: number;
  /** When the host approved the account. `null` for host accounts (they host themselves). */
  approvedAt: Date | null;
};

const isSelfHosted = (account: HostedAccount): boolean => Boolean(account.id === account.HostCollectiveId);

/**
 * Returns the host that approved the account, or `null` when the account has no host or its host
 * application is still pending. Events, projects and other child accounts that are not approved
 * themselves fall back on their parent's approved host.
 */
export const getApprovedHost = async (
  account: HostedAccount | null | undefined,
  { loaders }: { loaders?: Loaders } = {},
): Promise<ApprovedHost | null> => {
  if (!account) {
    return null;
  } else if (account.HostCollectiveId && isSelfHosted(account)) {
    return { hostId: account.HostCollectiveId, approvedAt: null };
  } else if (account.HostCollectiveId && account.approvedAt) {
    return { hostId: account.HostCollectiveId, approvedAt: account.approvedAt };
  } else if (!account.ParentCollectiveId) {
    return null;
  }

  // Only one level: a parent never defers to its own parent
  const parent: HostedAccount | null = loaders
    ? await loaders.Collective.byId.load(account.ParentCollectiveId)
    : await Collective.findByPk(account.ParentCollectiveId);
  if (!parent?.HostCollectiveId) {
    return null;
  } else if (isSelfHosted(parent)) {
    return { hostId: parent.HostCollectiveId, approvedAt: null };
  } else if (parent.approvedAt) {
    return { hostId: parent.HostCollectiveId, approvedAt: parent.approvedAt };
  } else {
    return null;
  }
};

export type ApprovedHostAdminOptions = {
  /** Also accept the host's accountants. Defaults to admins only. */
  includeAccountants?: boolean;
  /**
   * The host recorded on the data itself, when known: the host that paid an expense, the host on a
   * contribution's transactions, the account that owns a bank import... It takes precedence over the
   * account's current host, so that the host that produced the data keeps access to it after the
   * account moves, and the new host does not get it.
   */
  dataHostId?: number | null;
  /**
   * When the data was created. Used only when `dataHostId` is unknown: data created before the
   * current host approved the account belongs to a previous host.
   */
  dataCreatedAt?: Date | null;
  loaders?: Loaders;
};

/**
 * Whether `user` is an admin (or accountant, with `includeAccountants`) of the host that manages
 * the host-only data of `account`. See the top of this file.
 */
export const isApprovedHostAdmin = async (
  user: User | null | undefined,
  account: HostedAccount | null | undefined,
  { includeAccountants = false, dataHostId, dataCreatedAt, loaders }: ApprovedHostAdminOptions = {},
): Promise<boolean> => {
  if (!user) {
    return false;
  }

  const hasHostRole = (hostId: number): boolean =>
    user.isAdmin(hostId) || (includeAccountants && user.hasRole(MemberRoles.ACCOUNTANT, hostId));

  if (dataHostId) {
    return hasHostRole(dataHostId);
  }

  const approvedHost = await getApprovedHost(account, { loaders });
  if (!approvedHost) {
    return false;
  } else if (dataCreatedAt && approvedHost.approvedAt && new Date(dataCreatedAt) < approvedHost.approvedAt) {
    return false;
  } else {
    return hasHostRole(approvedHost.hostId);
  }
};

/**
 * SQL counterpart of `getApprovedHost` for raw queries: the host id of the `Collectives` row aliased
 * as `alias` when the host approved it, `NULL` otherwise. Keep it in sync with `getApprovedHost`.
 * Child accounts get `approvedAt` set on creation when their parent is active.
 */
export const sqlApprovedHostId = (alias: string): string =>
  `(CASE WHEN ${alias}."approvedAt" IS NOT NULL OR ${alias}."id" = ${alias}."HostCollectiveId" THEN ${alias}."HostCollectiveId" END)`;
