import assert from 'assert';

import { differenceBy, pick, uniqBy } from 'lodash';
import { v4 as uuid } from 'uuid';

import ActivityTypes from '../constants/activities';
import { CollectiveType } from '../constants/collectives';
import OrderStatuses from '../constants/order-status';
import MemberRoles from '../constants/roles';
import { Unauthorized, ValidationFailed } from '../graphql/errors';
import models, { Collective, Op, sequelize, User } from '../models';

/** Recurring contributions in these statuses can still charge, or be resumed */
export const ACTIVE_RECURRING_ORDER_STATUSES = [
  OrderStatuses.ACTIVE,
  OrderStatuses.PROCESSING,
  OrderStatuses.ERROR,
  OrderStatuses.PAUSED,
];

type ConversionContext = {
  /** The user requesting the conversion. Not set when run by support. */
  remoteUser?: User;
  /** Whether the request has root permissions, see `isRemoteUserRoot` (it checks the OAuth scope) */
  isRoot?: boolean;
  /** Support script only: converts organizations that have no admins */
  bySupport?: boolean;
};

/**
 * Direct ADMIN memberships of an account. Unlike `getAdminUsers`, this does not return the parent's admins and does not
 * skip admins that are not (or no longer) users.
 */
const getDirectAdmins = (collective: Collective) =>
  models.Member.findAll({ where: { CollectiveId: collective.id, role: MemberRoles.ADMIN } }).then(members =>
    uniqBy(members, 'MemberCollectiveId'),
  );

/**
 * Throws if `organization` cannot be converted to a vendor of `host`. Returns the organization admins.
 */
export const assertCanConvertOrganizationToVendor = async (
  organization: Collective,
  host: Collective,
  { remoteUser, isRoot, bySupport = false }: ConversionContext,
) => {
  assert(organization.type === CollectiveType.ORGANIZATION, new ValidationFailed('Account is not an Organization'));
  assert(!organization.HostCollectiveId, new ValidationFailed('Organization is hosted by another collective'));
  assert(
    bySupport || remoteUser?.isAdminOfCollective(host),
    new Unauthorized("You're not authorized to convert this organization"),
  );
  assert(
    host.type === CollectiveType.ORGANIZATION && host.hasMoneyManagement,
    new ValidationFailed('The host must be an organization with money management'),
  );
  assert(
    !organization.hasMoneyManagement && !organization.hasHosting,
    new ValidationFailed('Cannot convert an organization with money management or hosting activated'),
  );

  const transactions = await models.Transaction.findAll({
    attributes: ['HostCollectiveId'],
    where: { FromCollectiveId: organization.id },
  });
  assert(
    transactions.every(t => t.HostCollectiveId === host.id),
    new ValidationFailed('Cannot convert an organization with transactions to another fiscal-host'),
  );

  const organizationAdmins = await getDirectAdmins(organization);
  if (bySupport) {
    assert(
      organizationAdmins.length === 0,
      new ValidationFailed('This organization has admins, they must convert it themselves'),
    );
  } else {
    assert(
      organizationAdmins.length > 0,
      new ValidationFailed('Cannot convert an organization without admins. Please contact support@opencollective.com'),
    );
    const hostAdmins = await getDirectAdmins(host);
    assert(
      differenceBy(organizationAdmins, hostAdmins, 'MemberCollectiveId').length === 0,
      new ValidationFailed('Cannot convert an organization with admins that are not admins of the new host'),
    );
    assert(
      isRoot || remoteUser.isAdminOfCollective(organization),
      new Unauthorized("You're not authorized to convert this organization"),
    );
  }

  const savedPaymentMethods = await models.PaymentMethod.count({
    where: { CollectiveId: organization.id, saved: true },
  });
  assert(
    !savedPaymentMethods,
    new ValidationFailed('Cannot convert an organization with saved payment methods, remove them first'),
  );

  const connectedAccounts = await models.ConnectedAccount.count({ where: { CollectiveId: organization.id } });
  assert(
    !connectedAccounts,
    new ValidationFailed('Cannot convert an organization with connected accounts, disconnect them first'),
  );

  const recurringOrders = await models.Order.count({
    where: {
      FromCollectiveId: organization.id,
      interval: { [Op.ne]: null },
      status: ACTIVE_RECURRING_ORDER_STATUSES,
    },
  });
  assert(
    !recurringOrders,
    new ValidationFailed('Cannot convert an organization with active recurring contributions, cancel them first'),
  );

  return organizationAdmins;
};

export const convertOrganizationToVendor = async (
  organization: Collective,
  host: Collective,
  {
    remoteUser,
    isRoot,
    bySupport,
    userTokenId,
    dryRun,
  }: ConversionContext & { userTokenId?: number; dryRun?: boolean },
) => {
  const admins = await assertCanConvertOrganizationToVendor(organization, host, { remoteUser, isRoot, bySupport });
  if (dryRun) {
    return organization;
  }

  const previousOrganization = organization.activity;
  const originalOrganizationProps = {
    ...pick(organization.toJSON(), ['type', 'slug', 'CreatedByUserId', 'isActive', 'ParentCollectiveId']),
    adminMemberCollectiveIds: admins.map(admin => admin.MemberCollectiveId),
  };

  await sequelize.transaction(async transaction => {
    await organization.update(
      {
        type: CollectiveType.VENDOR,
        slug: `${host.id}-${organization.slug}-${uuid().substr(0, 8)}`,
        CreatedByUserId: remoteUser?.id ?? organization.CreatedByUserId,
        isActive: false,
        ParentCollectiveId: host.id,
        // New object: mutating the existing one would hide the change from Sequelize
        data: { ...organization.data, originalOrganizationProps },
      },
      { transaction },
    );
    await models.Member.destroy({ where: { CollectiveId: organization.id }, transaction });
    await models.MemberInvitation.destroy({ where: { CollectiveId: organization.id }, transaction });
    await models.Activity.create(
      {
        type: ActivityTypes.ORGANIZATION_CONVERTED_TO_VENDOR,
        UserId: remoteUser?.id,
        UserTokenId: userTokenId,
        CollectiveId: host.id,
        FromCollectiveId: organization.id,
        HostCollectiveId: host.id,
        data: { organization: previousOrganization, vendor: organization.activity, bySupport: Boolean(bySupport) },
      },
      { transaction },
    );
  });

  return organization;
};
