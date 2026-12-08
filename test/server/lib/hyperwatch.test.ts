import hyperwatch from '@hyperwatch/hyperwatch';
import { expect } from 'chai';
import config from 'config';
import type { Request } from 'express';
import sinon from 'sinon';

import { setCaller } from '../../../server/lib/hyperwatch';
import { identifyService } from '../../../server/middleware/authentication';

describe('server/lib/hyperwatch', () => {
  describe('setCaller', () => {
    let sandbox: sinon.SinonSandbox;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      sandbox.stub(config.keys.opencollective, 'serviceSecrets').value({ frontend: 'frontend-secret', images: null });
      sandbox.stub(config.keys.opencollective, 'workersSecret').value('workers-secret');
    });

    afterEach(() => {
      sandbox.restore();
    });

    // The `opencollective` key of the log of a request, once through identifyService
    const callerOf = async (headers: Record<string, string> = {}) => {
      const req = {
        method: 'POST',
        originalUrl: '/graphql/v2',
        headers,
        get: (name: string) => headers[name.toLowerCase()],
      } as unknown as Request;
      await identifyService(req, null, () => {});
      const log = setCaller(hyperwatch.util.createLog(req, { statusCode: 200 }), req);
      return log.toJS().opencollective;
    };

    it('logs the service verified by its secret', async () => {
      expect(await callerOf({ 'oc-secret': 'frontend-secret' })).to.deep.equal({
        service: { name: 'frontend', verified: true },
      });
    });

    it('logs as not verified the service named by its user agent only', async () => {
      const service = { name: 'frontend', verified: false };
      expect(await callerOf({ 'user-agent': 'opencollective-frontend/1.0' })).to.deep.equal({ service });
      expect(await callerOf({ 'user-agent': 'opencollective-frontend/1.0', 'oc-secret': 'unknown' })).to.deep.equal({
        service,
      });
    });

    it('flags the requests forwarded by the workers, which are not a service', async () => {
      expect(await callerOf({ 'oc-secret': 'workers-secret' })).to.deep.equal({ workers: { verified: true } });
      expect(
        await callerOf({ 'oc-secret': 'workers-secret', 'user-agent': 'opencollective-frontend/1.0' }),
      ).to.deep.equal({ service: { name: 'frontend', verified: false }, workers: { verified: true } });
    });

    it('logs nothing for any other request', async () => {
      expect(await callerOf()).to.be.undefined;
      expect(await callerOf({ 'oc-secret': 'unknown' })).to.be.undefined;
      expect(await callerOf({ 'oc-secret': 'null', 'user-agent': 'Mozilla/5.0' })).to.be.undefined;
    });
  });
});
