import { expect } from 'chai';
import sinon from 'sinon';

import { run } from '../../../cron/monthly/user-report';
import emailLib from '../../../server/lib/email';
import * as pdfLib from '../../../server/lib/pdf';
import { fakeCollective, fakeOrder, fakeTransaction, fakeUser } from '../../test-helpers/fake-data';
import { resetTestDB } from '../../utils';

describe('cron/monthly/user-report', () => {
  const sandbox = sinon.createSandbox();

  before(resetTestDB);

  afterEach(() => sandbox.restore());

  it('sends the report to the other backers when one of them fails', async () => {
    // Same computation as the script, which reports on the previous month
    const lastMonth = new Date();
    lastMonth.setMonth(lastMonth.getMonth() - 1);
    const createdAt = new Date(lastMonth.getFullYear(), lastMonth.getMonth(), 2);

    const collective = await fakeCollective();
    for (const backer of [await fakeUser(), await fakeUser()]) {
      const order = await fakeOrder({ FromCollectiveId: backer.CollectiveId, CollectiveId: collective.id });
      await fakeTransaction({
        type: 'CREDIT',
        FromCollectiveId: backer.CollectiveId,
        CollectiveId: collective.id,
        OrderId: order.id,
        createdAt,
      });
    }

    sandbox
      .stub(pdfLib, 'getConsolidatedInvoicePdfs')
      .resolves([])
      .onFirstCall()
      .rejects(new Error('PDF service is down'));
    const sendStub = sandbox.stub(emailLib, 'send').resolves();

    await run();

    expect(sendStub.callCount).to.equal(1);
  });
});
