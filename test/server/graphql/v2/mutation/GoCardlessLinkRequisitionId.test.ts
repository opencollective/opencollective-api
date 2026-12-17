/* eslint-disable camelcase */
import { expect } from 'chai';
import gql from 'fake-tag';
import { createSandbox } from 'sinon';

import * as GoCardlessClient from '../../../../../server/lib/gocardless/client';
import { GoCardlessRequisitionStatus } from '../../../../../server/lib/gocardless/types';
import { fakeActiveHost, fakePlatformSubscription, fakeUser, randStr } from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

// Stubbed: the GoCardless client (getGoCardlessClient, getOrRefreshGoCardlessToken), as in
// test/server/graphql/v2/mutation/GoCardlessMutations.test.ts. The mutation and its resolver run for real.

const GENERATE_LINK = gql`
  mutation GenerateGoCardlessLink($input: GoCardlessLinkInput!, $host: AccountReferenceInput!) {
    generateGoCardlessLink(input: $input, host: $host) {
      id
      reference
      institutionId
      link
    }
  }
`;

const GENERATE_LINK_WITH_REQUISITION_ID = gql`
  mutation GenerateGoCardlessLink($input: GoCardlessLinkInput!, $host: AccountReferenceInput!) {
    generateGoCardlessLink(input: $input, host: $host) {
      id
      requisitionId
    }
  }
`;

describe('generateGoCardlessLink', () => {
  const sandbox = createSandbox();
  const institutionId = 'BOURSORAMA_BOUSFRPP';
  let createRequisition;
  let admin, host;

  before(async () => {
    await resetTestDB();
    createRequisition = sandbox.stub().callsFake(async () => ({
      id: randStr('requisition-'),
      status: GoCardlessRequisitionStatus.CR,
      institution_id: institutionId,
      created: '2025-07-10T14:11:27.521655Z',
      reference: randStr('reference-'),
      link: 'https://ob.gocardless.example.com/psd2/start/test-id/test-institution',
      redirect: 'http://localhost:3000/services/gocardless/callback',
    }));
    sandbox.stub(GoCardlessClient, 'getGoCardlessClient').returns({
      agreement: { createAgreement: sandbox.stub().resolves({ id: 'agreement-id' }) },
      requisition: { createRequisition },
      institution: {
        getInstitutionById: sandbox.stub().resolves({
          id: institutionId,
          max_access_valid_for_days: '180',
          transaction_total_days: '90',
          name: 'Boursorama',
        }),
      },
    } as never);
    sandbox.stub(GoCardlessClient, 'getOrRefreshGoCardlessToken').resolves();

    admin = await fakeUser();
    host = await fakeActiveHost({ admin });
    await fakePlatformSubscription({
      CollectiveId: host.id,
      plan: { features: { OFF_PLATFORM_TRANSACTIONS: true } },
    });
  });

  after(() => sandbox.restore());

  const run = (query: string) =>
    graphqlQueryV2(query, { host: { legacyId: host.id }, input: { institutionId } }, admin, {
      sessionId: randStr('session-'),
    });

  it('control: without requisitionId in the selection, the link is returned', async () => {
    const result = await run(GENERATE_LINK);
    expect(result.errors, JSON.stringify(result.errors)).to.not.exist;
    expect(result.data.generateGoCardlessLink.id).to.match(/^requisition-/);
    expect(result.data.generateGoCardlessLink.link).to.contain('ob.gocardless.example.com');
  });

  it('returns the requisition id when it is selected', async () => {
    const result = await run(GENERATE_LINK_WITH_REQUISITION_ID);
    expect(result.errors, JSON.stringify(result.errors)).to.not.exist;
    expect(result.data.generateGoCardlessLink.requisitionId).to.eq(result.data.generateGoCardlessLink.id);
  });
});
