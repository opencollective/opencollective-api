import http from 'http';

import { expect } from 'chai';
import express from 'express';
import type { AddressInfo } from 'net';
import sinon from 'sinon';

import { HighHeapLogger } from '../../../server/lib/high-heap-log';
import logger from '../../../server/lib/logger';
import { waitForCondition } from '../../utils';

describe('server/lib/high-heap-log', () => {
  let sandbox: sinon.SinonSandbox, warn: sinon.SinonStub, heapInMB: number, highHeapLogger: HighHeapLogger;
  let server: http.Server, url: string, pendingResponses: express.Response[];

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    warn = sandbox.stub(logger, 'warn');
    heapInMB = 1000;
    highHeapLogger = new HighHeapLogger(1600, () => heapInMB);
    pendingResponses = [];

    const app = express();
    app.use(highHeapLogger.middleware);
    app.use(express.json());
    app.use((req, res) => {
      pendingResponses.push(res);
    });
    server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    sandbox.restore();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  const post = async (
    path: string,
    body: Record<string, unknown> = {},
    { signal, userAgent = 'test/1.0' }: { signal?: AbortSignal; userAgent?: string } = {},
  ) => {
    const count = pendingResponses.length;
    const response = fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': userAgent },
      body: JSON.stringify(body),
      signal,
    });
    response.catch(() => {}); // Aborted on purpose, or closed at the end of the test
    await waitForCondition(() => pendingResponses.length > count);
    return { response, res: pendingResponses[count] };
  };

  const getLog = () => {
    highHeapLogger.check();
    return warn.lastCall?.args[0] as string | undefined;
  };

  it('does not log below the threshold', async () => {
    await post('/webhooks/transferwise');
    expect(getLog()).to.be.undefined;
  });

  it('logs the running requests, without variables, query strings and API keys', async () => {
    await post('/graphql/v2/my-api-key?secret=1', { operationName: 'Expenses', variables: { email: 'a@b.com' } });
    await post('/webhooks/transferwise?secret=1');
    const answered = await post('/answered');
    answered.res.sendStatus(200);
    await answered.response;

    heapInMB = 1700;
    const lines = getLog()!.split('\n');
    expect(lines).to.have.length(3);
    expect(lines[0]).to.equal('High heap usage: 1700 MB, 2 running requests');
    expect(lines[1]).to.match(/^- GraphQL v2 Expenses \d+\.\ds agent:"test\/1\.0"$/);
    expect(lines[2]).to.match(/^- POST \/webhooks\/transferwise \d+\.\ds agent:"test\/1\.0"$/);
  });

  it('identifies an anonymous unnamed query by its user agent and a hash of the query', async () => {
    const userAgent = 'oss-data-collector/1.0';
    await post('/graphql/v2', { query: '{ me { id } }' }, { userAgent });

    heapInMB = 1700;
    expect(getLog()!.split('\n')[1]).to.match(
      /^- GraphQL v2 Unknown \d+\.\ds agent:"oss-data-collector\/1\.0" query:[0-9a-f]{8}$/,
    );
  });

  it('masks the email and token of unsubscribe links', async () => {
    await post('/services/email/unsubscribe/a%40b.com/collective/type/some-token');

    heapInMB = 1700;
    expect(getLog()!.split('\n')[1]).to.match(/^- POST \/services\/email\/unsubscribe\/\*\*\* \d+\.\ds agent:/);
  });

  it('keeps client-controlled values on their line', async () => {
    await post('/graphql/v2', { operationName: 'Forged\n- POST /fake' }, { userAgent: 'a "quoted"\tagent' });

    heapInMB = 1700;
    const lines = getLog()!.split('\n');
    expect(lines).to.have.length(2);
    expect(lines[1]).to.match(/^- GraphQL v2 Forged - POST \/fake \d+\.\ds agent:"a quoted agent"$/);
  });

  it('keeps the requests closed before the response until the work is done', async () => {
    const controller = new AbortController();
    const { res } = await post('/slow', {}, { signal: controller.signal });
    controller.abort();
    await waitForCondition(() => res.destroyed);

    heapInMB = 1700;
    expect(getLog()).to.match(/1 running requests\n- POST \/slow \d+\.\ds agent:"test\/1\.0" connection closed$/);

    res.sendStatus(200);
    heapInMB = 1900;
    expect(getLog()).to.equal('High heap usage: 1900 MB, 0 running requests');
  });

  it('logs again only if the heap keeps growing, after a minute, or after going back below the threshold', () => {
    const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    const checkWith = (value: number) => {
      heapInMB = value;
      highHeapLogger.check();
      return warn.callCount;
    };

    expect(checkWith(1600)).to.equal(1);
    expect(checkWith(1650)).to.equal(1);
    expect(checkWith(1700)).to.equal(2);
    clock.tick(60 * 1000);
    expect(checkWith(1650)).to.equal(3);
    expect(checkWith(1200)).to.equal(3);
    expect(checkWith(1600)).to.equal(4);
  });
});
