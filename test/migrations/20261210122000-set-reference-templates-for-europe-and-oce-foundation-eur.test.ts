import { expect } from 'chai';

// @ts-expect-error - migration uses module.exports interop
import migration from '../../migrations/20261210122000-set-reference-templates-for-europe-and-oce-foundation-eur'; // eslint-disable-line import/default
import { ManualPaymentProvider, sequelize } from '../../server/models';
import { fakeActiveHost, fakeManualPaymentProvider } from '../test-helpers/fake-data';
import { resetTestDB } from '../utils';

const EUROPE_INSTRUCTIONS =
  '<p>Please transfer {amount} with the reference "{collective} donation {reference}"</p><p>{account}</p>';
const OCE_INSTRUCTIONS = '<p>Amount: {amount}<br />Detail: {collective}<br />Reference: {reference}</p>';

const createProviderWithId = async (id: number, CollectiveId: number, instructions: string) => {
  const provider = await fakeManualPaymentProvider({ CollectiveId, instructions });
  await sequelize.query(`UPDATE "ManualPaymentProviders" SET id = :id WHERE id = :currentId`, {
    replacements: { id, currentId: provider.id },
  });
  return ManualPaymentProvider.findByPk(id);
};

describe('migrations/20261210122000-set-reference-templates-for-europe-and-oce-foundation-eur', () => {
  beforeEach(() => resetTestDB());

  it('moves the hand-written references into the reference template', async () => {
    const europe = await fakeActiveHost({ slug: 'europe' });
    const oce = await fakeActiveHost({ slug: 'oce-foundation-eur' });
    const europeProvider = await createProviderWithId(1682, europe.id, EUROPE_INSTRUCTIONS);
    const oceProvider = await createProviderWithId(2288, oce.id, OCE_INSTRUCTIONS);
    // Same instructions on another provider of the same host: untouched
    const otherProvider = await fakeManualPaymentProvider({
      CollectiveId: europe.id,
      instructions: EUROPE_INSTRUCTIONS,
    });

    await migration.up(sequelize.getQueryInterface());

    await Promise.all([europeProvider, oceProvider, otherProvider].map(provider => provider.reload()));
    expect(europeProvider.referenceTemplate).to.equal('{collective} donation {contributionId}');
    expect(europeProvider.instructions).to.equal(
      '<p>Please transfer {amount} with the reference "{reference}"</p><p>{account}</p>',
    );
    expect(oceProvider.referenceTemplate).to.equal('{collective} {contributionId}');
    expect(oceProvider.instructions).to.equal('<p>Amount: {amount}<br />Reference: {reference}</p>');
    expect(otherProvider.referenceTemplate).to.be.null;
    expect(otherProvider.instructions).to.equal(EUROPE_INSTRUCTIONS);
  });

  it('is a no-op when the slug or the instructions do not match', async () => {
    const host = await fakeActiveHost({ slug: 'not-europe' });
    const wrongSlug = await createProviderWithId(1682, host.id, EUROPE_INSTRUCTIONS);
    const oce = await fakeActiveHost({ slug: 'oce-foundation-eur' });
    const editedInstructions = await createProviderWithId(2288, oce.id, '<p>Reference: {reference}</p>');

    await migration.up(sequelize.getQueryInterface());

    await Promise.all([wrongSlug, editedInstructions].map(provider => provider.reload()));
    expect(wrongSlug.referenceTemplate).to.be.null;
    expect(wrongSlug.instructions).to.equal(EUROPE_INSTRUCTIONS);
    expect(editedInstructions.referenceTemplate).to.be.null;
    expect(editedInstructions.instructions).to.equal('<p>Reference: {reference}</p>');
  });
});
