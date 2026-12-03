/**
 * Support script: converts an organization that has no admins to a vendor of the given host.
 * Organizations with admins must be converted by them, from the host dashboard.
 *
 * Usage (dry run by default, set DRY_RUN=false to write):
 *   npm run script scripts/vendors/convert-organization-to-vendor.ts <organization-slug> <host-slug>
 */

import '../../server/env';

import { convertOrganizationToVendor } from '../../server/lib/vendors';
import models, { sequelize } from '../../server/models';

const main = async () => {
  const [organizationSlug, hostSlug] = process.argv.slice(2);
  if (!organizationSlug || !hostSlug) {
    throw new Error('Usage: convert-organization-to-vendor.ts <organization-slug> <host-slug>');
  }

  const dryRun = process.env.DRY_RUN !== 'false';
  const organization = await models.Collective.findOne({ where: { slug: organizationSlug } });
  const host = await models.Collective.findOne({ where: { slug: hostSlug } });
  if (!organization || !host) {
    throw new Error(`Account not found: ${!organization ? organizationSlug : hostSlug}`);
  }

  console.log(`Converting #${organization.id} (${organizationSlug}) to a vendor of #${host.id} (${hostSlug})`);
  await convertOrganizationToVendor(organization, host, { bySupport: true, dryRun });
  console.log(dryRun ? 'Dry run: all checks passed, nothing changed. Set DRY_RUN=false to convert.' : 'Done.');
};

main()
  .then(() => sequelize.close())
  .catch(e => {
    console.error(e.message);
    process.exit(1);
  });
