import hyperwatch from '@hyperwatch/hyperwatch';
import { expect } from 'chai';
import config from 'config';
import type { Request } from 'express';
import sinon from 'sinon';

import { setService } from '../../../server/lib/hyperwatch';
import { identifyService } from '../../../server/middleware/authentication';

describe('server/lib/hyperwatch', () => {
  describe('setService', () => {
    let sandbox: sinon.SinonSandbox;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      sandbox
        .stub(config.keys.opencollective, 'serviceSecrets')
        .value({ frontend: 'frontend-secret', images: null, workers: 'workers-secret' });
    });

    afterEach(() => {
      sandbox.restore();
    });

    // The `opencollective` key of the log of a request, once through identifyService
    const logged = async (headers: Record<string, string> = {}) => {
      const req = {
        method: 'POST',
        originalUrl: '/graphql/v2',
        headers,
        get: (name: string) => headers[name.toLowerCase()],
      } as unknown as Request;
      await identifyService(req, null, () => {});
      const log = setService(hyperwatch.util.createLog(req, { statusCode: 200 }), req);
      return log.toJS().opencollective;
    };

    it('logs the service verified by its secret', async () => {
      expect(await logged({ 'oc-secret': 'frontend-secret' })).to.deep.equal({
        service: { name: 'frontend', verified: true },
      });
      expect(await logged({ 'oc-secret': 'workers-secret', 'user-agent': 'Mozilla/5.0' })).to.deep.equal({
        service: { name: 'workers', verified: true },
      });
    });

    it('logs as not verified the service named by its user agent only', async () => {
      const service = { name: 'frontend', verified: false };
      expect(await logged({ 'user-agent': 'opencollective-frontend/1.0' })).to.deep.equal({ service });
      expect(await logged({ 'user-agent': 'opencollective-frontend/1.0', 'oc-secret': 'unknown' })).to.deep.equal({
        service,
      });
    });

    it('logs nothing for any other request', async () => {
      expect(await logged()).to.be.undefined;
      expect(await logged({ 'oc-secret': 'unknown' })).to.be.undefined;
      expect(await logged({ 'oc-secret': 'null', 'user-agent': 'Mozilla/5.0' })).to.be.undefined;
    });
  });
});
