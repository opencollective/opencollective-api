import { expect } from 'chai';
import sinon from 'sinon';

import { fetchWithTimeout } from '../../../server/lib/fetch';

describe('server/lib/fetch', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('fetchWithTimeout', () => {
    it('does not include the query string in the timeout error', async () => {
      sinon.stub(global, 'fetch').callsFake((_url, options) => {
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(options.signal.reason));
        });
      });

      await expect(
        fetchWithTimeout('https://ml.example.com/models/expense-category?description=private+content', {
          timeoutInMs: 10,
        }),
      ).to.be.rejectedWith(/^Fetch request to https:\/\/ml\.example\.com\/models\/expense-category timed out$/);
    });
  });
});
