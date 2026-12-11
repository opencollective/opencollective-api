import { expect } from 'chai';
import gql from 'fake-tag';

import { graphqlQueryV2 } from '../../../../utils';

describe('server/graphql/v2/query/HostApplicationQuery', () => {
  it('asks for a reference when none is given', async () => {
    const query = gql`
      query HostApplicationWithoutReference {
        hostApplication {
          id
        }
      }
    `;

    const result = await graphqlQueryV2(query, {});
    expect(result.errors![0].message).to.equal('Please provide a hostApplication reference');
  });
});
