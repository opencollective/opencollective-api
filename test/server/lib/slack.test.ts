import axios, { AxiosError, AxiosHeaders } from 'axios';
import { expect } from 'chai';
import config from 'config';
import _ from 'lodash';
import { createSandbox, SinonSandbox, SinonStub, stub } from 'sinon';

import activitiesLib from '../../../server/lib/activities';
import logger from '../../../server/lib/logger';
import * as SentryLib from '../../../server/lib/sentry';
import slackLib, { OPEN_COLLECTIVE_SLACK_CHANNEL } from '../../../server/lib/slack';

describe('server/lib/slack', () => {
  describe('calling postMessage', () => {
    const message = 'lorem ipsum';
    const webhookUrl = 'hookurl';
    const basePayload = {
      text: message,
      username: 'OpenCollective Activity Bot',
      icon_url: 'https://opencollective.com/favicon.ico', // eslint-disable-line camelcase
      attachments: [],
    };

    let sandbox: SinonSandbox;
    beforeEach(async () => {
      sandbox = createSandbox();
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('with message succeeds', done => {
      expectPayload(sandbox, basePayload);

      callSlackLib(done, message, webhookUrl, undefined);
    });

    it('with attachment succeeds', done => {
      const attachments = ['att1', 'att2'];

      expectPayload(sandbox, _.extend({}, basePayload, { attachments }));

      callSlackLib(done, message, webhookUrl, { attachments });
    });

    it('with channel succeeds', done => {
      const channel = 'kewl channel';

      expectPayload(sandbox, _.extend({}, basePayload, { channel }));

      callSlackLib(done, message, webhookUrl, { channel });
    });
  });

  describe('calling postActivity', () => {
    let formatMessageStub: SinonStub, postMessageStub: SinonStub;
    const activity = 'my activity';
    const formattedMessage = 'my formatted activity';
    const webhookUrl = 'hookurl';

    beforeEach(() => {
      formatMessageStub = stub(activitiesLib, 'formatMessageForPublicChannel');
      postMessageStub = stub(slackLib, 'postMessage');
    });

    afterEach(() => {
      formatMessageStub.restore();
      postMessageStub.restore();
    });

    it('with activity succeeds', done => {
      formatMessageStub.withArgs(activity, 'slack').returns({ message: formattedMessage });

      const expected = postMessageStub.withArgs(formattedMessage, webhookUrl);

      slackLib.postActivityOnPublicChannel(activity, webhookUrl);

      expect(expected.called).to.be.ok;
      done();
    });
  });

  describe('isSlackWebhookUrl', () => {
    it('recognizes Slack webhook URLs', () => {
      expect(slackLib.isSlackWebhookUrl('https://hooks.slack.com/services/T000/B000/XXXX')).to.be.true;
    });

    it('recognizes Discord webhook URLs', () => {
      expect(slackLib.isSlackWebhookUrl('https://discord.com/api/webhooks/123/abc')).to.be.true;
      expect(slackLib.isSlackWebhookUrl('https://discordapp.com/api/webhooks/123/abc')).to.be.true;
    });

    it('recognizes known Mattermost webhook URLs', () => {
      expect(slackLib.isSlackWebhookUrl('https://chat.diglife.coop/hooks/xxxxxxxxxxxxxxx')).to.be.true;
    });

    it('rejects non-provider webhook URLs', () => {
      expect(slackLib.isSlackWebhookUrl('https://example.com/webhook')).to.be.false;
      expect(slackLib.isSlackWebhookUrl('not-a-url')).to.be.false;
    });

    it('rejects lookalike URLs that do not parse to trusted hosts', () => {
      expect(slackLib.isSlackWebhookUrl('http://hooks.slack.com/services/xxx')).to.be.false;
      expect(slackLib.isSlackWebhookUrl('https://evil.com/hooks.slack.com/services/xxx')).to.be.false;
      expect(slackLib.isSlackWebhookUrl('https://discord.com/not-webhooks/123')).to.be.false;
      expect(slackLib.isSlackWebhookUrl('https://discord.com/api/webhooks/')).to.be.false;
    });
  });

  describe('postMessageToOpenCollectiveSlack', () => {
    let sandbox: SinonSandbox, originalTestSlack: string | undefined;

    beforeEach(() => {
      sandbox = createSandbox();
      originalTestSlack = process.env.TEST_SLACK;
      process.env.TEST_SLACK = '1';
    });

    afterEach(() => {
      sandbox.restore();
      if (originalTestSlack === undefined) {
        delete process.env.TEST_SLACK;
      } else {
        process.env.TEST_SLACK = originalTestSlack;
      }
    });

    it('silently skips channels whose webhook is not configured', async () => {
      // Load the config without the SLACK_WEBHOOK_ENGINEERING_ALERTS override so the test checks the default value
      const envOverride = process.env.SLACK_WEBHOOK_ENGINEERING_ALERTS;
      delete process.env.SLACK_WEBHOOK_ENGINEERING_ALERTS;
      let defaultConfig;
      try {
        // `loadFileConfigs` is an instance method of `config.util` at runtime, but its type is only declared as static
        defaultConfig = (config.util as unknown as { loadFileConfigs: () => typeof config }).loadFileConfigs();
      } finally {
        if (envOverride !== undefined) {
          process.env.SLACK_WEBHOOK_ENGINEERING_ALERTS = envOverride;
        }
      }

      expect(defaultConfig.slack.webhooks.engineeringAlerts).to.be.null;
      sandbox.stub(config.slack, 'webhooks').value(defaultConfig.slack.webhooks);
      const axiosPost = sandbox.stub(axios, 'post').resolves({ status: 200 });
      const loggerWarn = sandbox.stub(logger, 'warn');

      await slackLib.postMessageToOpenCollectiveSlack('hello', OPEN_COLLECTIVE_SLACK_CHANNEL.ENGINEERING_ALERTS);

      expect(axiosPost.called).to.be.false;
      expect(loggerWarn.called).to.be.false;
    });
  });

  describe('postMessage Discord URL handling', () => {
    const message = 'hello';
    let sandbox: SinonSandbox, originalTestSlack: string | undefined;

    beforeEach(() => {
      sandbox = createSandbox();
      originalTestSlack = process.env.TEST_SLACK;
      process.env.TEST_SLACK = '1';
    });

    afterEach(() => {
      sandbox.restore();
      if (originalTestSlack === undefined) {
        delete process.env.TEST_SLACK;
      } else {
        process.env.TEST_SLACK = originalTestSlack;
      }
    });

    it('appends /slack to Discord webhooks that are missing it', async () => {
      const axiosPost = sandbox.stub(axios, 'post').resolves({ status: 200 });
      const webhookUrl = 'https://discord.com/api/webhooks/123/abc';

      await slackLib.postMessage(message, webhookUrl, undefined);

      expect(axiosPost.calledOnce).to.be.true;
      expect(axiosPost.firstCall.args[0]).to.equal('https://discord.com/api/webhooks/123/abc/slack');
    });

    it('does not modify Discord webhooks that already end with /slack', async () => {
      const axiosPost = sandbox.stub(axios, 'post').resolves({ status: 200 });
      const webhookUrl = 'https://discord.com/api/webhooks/123/abc/slack';

      await slackLib.postMessage(message, webhookUrl, undefined);

      expect(axiosPost.calledOnce).to.be.true;
      expect(axiosPost.firstCall.args[0]).to.equal(webhookUrl);
    });

    describe('when the webhook returns an error', () => {
      const webhookUrl = 'https://discord.com/api/webhooks/123/secret-token';
      const axiosErrorWithStatus = (status: number) =>
        new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', undefined, undefined, {
          status,
          statusText: '',
          data: {},
          headers: {},
          config: { headers: new AxiosHeaders() },
        });

      for (const status of [404, 410]) {
        it(`only logs a warning when the webhook no longer exists (${status})`, async () => {
          sandbox.stub(axios, 'post').rejects(axiosErrorWithStatus(status));
          const reportStub = sandbox.stub(SentryLib, 'reportErrorToSentry');
          const warnStub = sandbox.stub(logger, 'warn');

          await expect(slackLib.postMessage(message, webhookUrl, undefined)).to.be.rejectedWith(AxiosError);

          expect(reportStub.called).to.be.false;
          expect(warnStub.calledOnce).to.be.true;
          expect(warnStub.firstCall.args[0]).to.not.include('secret-token');
        });
      }

      it('reports other errors to Sentry without the webhook URL', async () => {
        sandbox.stub(axios, 'post').rejects(axiosErrorWithStatus(500));
        const reportStub = sandbox.stub(SentryLib, 'reportErrorToSentry');

        await expect(slackLib.postMessage(message, webhookUrl, undefined)).to.be.rejectedWith(AxiosError);

        expect(reportStub.calledOnce).to.be.true;
        const params = reportStub.firstCall.args[1];
        expect(params.requestPath).to.eq('discord.com/[REDACTED]');
        expect(params.extra).to.deep.eq({ hostname: 'discord.com', attachmentsCount: 0 });
        expect(JSON.stringify(params)).to.not.include('secret-token');
        expect(JSON.stringify(params)).to.not.include(message);
      });
    });

    it('does not modify non-Discord webhook URLs', async () => {
      const axiosPost = sandbox.stub(axios, 'post').resolves({ status: 200 });
      const webhookUrl = 'https://hooks.slack.com/services/T000/B000/XXXX';

      await slackLib.postMessage(message, webhookUrl, undefined);

      expect(axiosPost.calledOnce).to.be.true;
      expect(axiosPost.firstCall.args[0]).to.equal(webhookUrl);
    });
  });
});

function expectPayload(sandbox, expectedPayload) {
  sandbox.stub(axios, 'post').callsFake((url, actualPayload) => {
    expect(actualPayload).to.deep.equal(expectedPayload);
    return;
  });
}

function callSlackLib(done, msg, webhookUrl, options) {
  slackLib.postMessage(msg, webhookUrl, options).then(done).catch(done);
}
