import { expect } from 'chai';
import gql from 'fake-tag';

import { fakeUser } from '../../../../test-helpers/fake-data';
import { graphqlQueryV2 } from '../../../../utils';

const virtualCardRequestQuery = gql`
  query VirtualCardRequest($virtualCardRequest: VirtualCardRequestReferenceInput!) {
    virtualCardRequest(virtualCardRequest: $virtualCardRequest, throwIfMissing: false) {
      id
    }
  }
`;

describe('server/graphql/v2/query/VirtualCardRequestQuery', () => {
  it('returns null for a missing request when throwIfMissing is false', async () => {
    const result = await graphqlQueryV2(
      virtualCardRequestQuery,
      { virtualCardRequest: { legacyId: 999999999 } },
      await fakeUser(),
    );

    expect(result.errors).to.not.exist;
    expect(result.data.virtualCardRequest).to.be.null;
  });
});
