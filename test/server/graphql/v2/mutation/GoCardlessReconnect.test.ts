/* eslint-disable camelcase */
import { expect } from 'chai';
import gql from 'fake-tag';
import { createSandbox } from 'sinon';

import * as GoCardlessClient from '../../../../../server/lib/gocardless/client';
import * as GoCardlessSync from '../../../../../server/lib/gocardless/sync';
import { GoCardlessRequisitionStatus } from '../../../../../server/lib/gocardless/types';
import { ConnectedAccount } from '../../../../../server/models';
import { fakeActiveHost, fakePlatformSubscription, fakeUser, randStr } from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

// Stubbed: the GoCardless client (requisitions, agreements, institutions, accounts; deleteRequisition records its
// calls) and syncGoCardlessAccount, as in test/server/graphql/v2/mutation/GoCardlessMutations.test.ts.
// The mutations, the reconnect and the disconnect run for real.

const GENERATE_LINK = gql`
  mutation GenerateGoCardlessLink($input: GoCardlessLinkInput!, $host: AccountReferenceInput!) {
    generateGoCardlessLink(input: $input, host: $host) {
      id
    }
  }
`;

const CONNECT = gql`
  mutation Connect(
    $requisitionId: String!
    $host: AccountReferenceInput!
    $transactionImport: TransactionsImportReferenceInput
  ) {
    connectGoCardlessAccount(requisitionId: $requisitionId, host: $host, transactionImport: $transactionImport) {
      connectedAccount {
        legacyId
      }
      transactionsImport {
        id
        publicId
      }
    }
  }
`;

const DELETE_CONNECTED_ACCOUNT = gql`
  mutation Delete($connectedAccount: ConnectedAccountReferenceInput!) {
    deleteConnectedAccount(connectedAccount: $connectedAccount) {
      id
    }
  }
`;

const institution = {
  id: 'BOURSORAMA_BOUSFRPP',
  max_access_valid_for_days: '180',
  transaction_total_days: '90',
  name: 'Boursorama',
};
const accountMetadata = {
  id: '28ccfcf2-xxxx-xxxx-xxxx-4a27xxxxxxxx',
  iban: 'FR76300010079412345678xxxxxxxx',
  name: 'Test Account',
  institution_id: institution.id,
};

describe('GoCardless: disconnecting a bank account that was reconnected', () => {
  const sandbox = createSandbox();
  let deleteRequisition;
  let admin, host;
  const session = () => ({ sessionId: randStr('session-') });

  const link = async () => {
    const result = await graphqlQueryV2(
      GENERATE_LINK,
      { host: { legacyId: host.id }, input: { institutionId: institution.id } },
      admin,
      session(),
    );
    expect(result.errors, JSON.stringify(result.errors)).to.not.exist;
    return result.data.generateGoCardlessLink.id as string;
  };

  const connect = async (requisitionId: string, transactionImport?: { id: string }) => {
    const result = await graphqlQueryV2(
      CONNECT,
      { requisitionId, host: { legacyId: host.id }, transactionImport },
      admin,
      session(),
    );
    expect(result.errors, JSON.stringify(result.errors)).to.not.exist;
    return result.data.connectGoCardlessAccount;
  };

  const disconnect = async (connectedAccountLegacyId: number) => {
    const result = await graphqlQueryV2(
      DELETE_CONNECTED_ACCOUNT,
      { connectedAccount: { legacyId: connectedAccountLegacyId } },
      admin,
      session(),
    );
    expect(result.errors, JSON.stringify(result.errors)).to.not.exist;
  };

  before(async () => {
    await resetTestDB();
    deleteRequisition = sandbox.stub().resolves({});
    sandbox.stub(GoCardlessClient, 'getGoCardlessClient').returns({
      agreement: { createAgreement: sandbox.stub().resolves({ id: 'agreement-id' }) },
      requisition: {
        createRequisition: sandbox.stub().callsFake(async () => ({
          id: randStr('requisition-'),
          status: GoCardlessRequisitionStatus.CR,
          institution_id: institution.id,
          created: '2026-05-01T10:00:00.000Z',
          link: 'https://ob.gocardless.example.com/psd2/start/test-id/test-institution',
          redirect: 'http://localhost:3000/services/gocardless/callback',
        })),
        // Once the end user comes back from their bank, the requisition is linked, with the same account
        getRequisitionById: sandbox.stub().callsFake(async (id: string) => ({
          id,
          status: GoCardlessRequisitionStatus.LN,
          institution_id: institution.id,
          created: '2026-05-01T10:00:00.000Z',
          accounts: [accountMetadata.id],
        })),
        deleteRequisition,
      },
      institution: { getInstitutionById: sandbox.stub().resolves(institution) },
      account: sandbox.stub().callsFake(() => ({ getMetadata: sandbox.stub().resolves(accountMetadata) })),
    } as never);
    sandbox.stub(GoCardlessClient, 'getOrRefreshGoCardlessToken').resolves();
    sandbox.stub(GoCardlessSync, 'syncGoCardlessAccount').resolves();

    admin = await fakeUser();
    host = await fakeActiveHost({ admin });
    await fakePlatformSubscription({
      CollectiveId: host.id,
      plan: { features: { OFF_PLATFORM_TRANSACTIONS: true } },
    });
  });

  after(() => sandbox.restore());

  it('control: disconnecting an account that was never reconnected revokes its requisition', async () => {
    const requisitionId = await link();
    const { connectedAccount } = await connect(requisitionId);

    deleteRequisition.resetHistory();
    await disconnect(connectedAccount.legacyId);

    expect(deleteRequisition.getCalls().map(call => call.args[0])).to.deep.eq([requisitionId]);
  });

  it('after a reconnect, disconnecting revokes the new requisition', async () => {
    const oldRequisitionId = await link();
    const { connectedAccount, transactionsImport } = await connect(oldRequisitionId);

    // The bank access expires: the user goes through the bank again and reconnects the same import
    const newRequisitionId = await link();
    const reconnected = await connect(newRequisitionId, { id: transactionsImport.publicId });
    expect(reconnected.connectedAccount.legacyId).to.eq(connectedAccount.legacyId);

    const row = await ConnectedAccount.findByPk(connectedAccount.legacyId);
    expect(row!.data.gocardless.requisition.id).to.eq(newRequisitionId); // the live connection is the new one
    expect(row!.clientId).to.eq(newRequisitionId);

    deleteRequisition.resetHistory();
    await disconnect(connectedAccount.legacyId);

    const deleted = deleteRequisition.getCalls().map(call => call.args[0]);
    expect(deleted).to.deep.eq([newRequisitionId]);
  });

  it('disconnecting an account reconnected before its clientId was updated revokes both requisitions', async () => {
    const requisitionId = await link();
    const { connectedAccount } = await connect(requisitionId);
    const row = await ConnectedAccount.findByPk(connectedAccount.legacyId);
    await row!.update({ clientId: 'previous-requisition' });

    deleteRequisition.resetHistory();
    deleteRequisition.onFirstCall().rejects({ response: { status: 404 } }); // One already deleted does not stop the other
    await disconnect(connectedAccount.legacyId);

    const deleted = deleteRequisition.getCalls().map(call => call.args[0]);
    expect(deleted).to.deep.eq([requisitionId, 'previous-requisition']);
  });
});
