import { expect } from 'chai';
import config from 'config';
import nodemailer, { SMTPTransportOptions } from 'nodemailer';
import sinon, { stub } from 'sinon';

import emailLib, { getTemplateAttributes } from '../../../server/lib/email';
import { REDACTED } from '../../../server/lib/redact-secrets';
import * as SentryLib from '../../../server/lib/sentry';
import models from '../../../server/models';
import * as utils from '../../utils';

const emailData = utils.data('emailData');

type SendMailTransport = {
  sendMail: (options: object, callback: (err: Error | null, info?: object) => void) => void;
};

describe('server/lib/email', () => {
  describe('Sending emails', () => {
    let nm;
    let createTransportStub: sinon.SinonStub;

    // create a fake nodemailer transport
    beforeEach(done => {
      config.mailgun.user = 'xxxxx';
      config.mailgun.password = 'password';

      nm = nodemailer.createTransport({
        name: 'testsend',
        service: 'Mailgun',
        logger: false,
      } satisfies SMTPTransportOptions);
      createTransportStub = stub(nodemailer, 'createTransport').callsFake(() => {
        return nm;
      });
      done();
    });

    // stub the transport
    beforeEach(done => {
      stub<SendMailTransport, 'sendMail'>(nm, 'sendMail').callsFake((object, cb) => {
        cb(null, object);
      });
      done();
    });

    afterEach(done => {
      nm.sendMail.restore();
      done();
    });

    afterEach(() => {
      config.mailgun.user = '';
      config.mailgun.password = '';
      createTransportStub.restore();
    });

    it('sends the order.processed.fr email template', async () => {
      const template = 'order.processed';
      const collective = { name: 'En Marche', slug: 'enmarchebe' };
      const data = {
        order: { totalAmount: 5000, currency: 'EUR' },
        transaction: { uuid: '17811b3e-0ac4-4101-81d4-86e9e0aefd7b' },
        config: { host: config.host },
        interval: 'month',
        firstPayment: false,
        user: emailData.user,
        fromCollective: { id: 1, slug: 'xdamman', name: 'Xavier' },
        collective,
      };
      const options = {
        from: `"${collective.name}" <hello@opencollective.com>`,
      };
      await emailLib.send(template, data.user.email, data, options);
      let amountStr: string | number = 50;
      amountStr = amountStr.toLocaleString('fr-FR', {
        style: 'currency',
        currency: 'EUR',
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
      expect(nm.sendMail.lastCall.args[0].from).to.equal(options.from);
      expect(nm.sendMail.lastCall.args[0].to).to.equal('emailbcc+user1-at-opencollective.com@opencollective.com');
      expect(nm.sendMail.lastCall.args[0].subject).to.contain(
        `Merci pour votre contribution de ${amountStr}/mois à En Marche`,
      );
      expect(nm.sendMail.lastCall.args[0].html).to.contain('Merci de continuer à nous soutenir');
      expect(nm.sendMail.lastCall.args[0].headers['X-Mailgun-Tag']).to.equal('internal');

      expect(nm.sendMail.lastCall.args[0].html).to.matchSnapshot();
      expect(nm.sendMail.lastCall.args[0].text).to.matchSnapshot();

      expect(nm.sendMail.lastCall.args[0].headers).to.containSubset({
        'X-OpenCollective-Account': 'enmarchebe',
        'List-ID': 'enmarchebe::order.processed',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        'List-Unsubscribe':
          '<http://localhost:3000/email/unsubscribe/user1%40opencollective.com/enmarchebe/order.processed/fbb17fc67d353d6a23b83d40deeac07c08a546361faa19b0c8d72fdc71ead9cf7c323d4dfd1a5b969c3de973fea142be177455cf70291faa7bc53676e782a55d>',
      });
    });

    describe('notification active check', () => {
      let isActiveStub: sinon.SinonStub;
      const data = { loginLink: 'http://localhost:3000/signin/xxx', user: { id: 42 }, collective: { id: 43 } };

      beforeEach(() => {
        isActiveStub = stub(models.Notification, 'isActive').resolves(false);
      });

      afterEach(() => {
        isActiveStub.restore();
      });

      it('does not send the email when the notification is not active for data.user', async () => {
        await emailLib.send('user.new.token', 'user@example.com', data, { sendEvenIfNotProduction: true });
        expect(isActiveStub.calledOnce).to.be.true;
        expect(isActiveStub.firstCall.args[0]).to.equal('user.new.token');
        expect(isActiveStub.firstCall.args[1]).to.deep.equal({ id: 42 });
        expect(nm.sendMail.called).to.be.false;
      });

      it('skips the check with skipNotificationActiveCheck', async () => {
        await emailLib.send('user.new.token', 'user@example.com', data, {
          sendEvenIfNotProduction: true,
          skipNotificationActiveCheck: true,
        });
        expect(isActiveStub.called).to.be.false;
        expect(nm.sendMail.calledOnce).to.be.true;
      });
    });

    describe('error reports', () => {
      const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzY29wZSI6ImxvZ2luIn0.c2lnbmF0dXJl';
      const loginLink = `http://localhost:3000/signin/${jwt}?next=/`;
      let reportErrorToSentryStub: sinon.SinonStub;

      beforeEach(() => {
        reportErrorToSentryStub = stub(SentryLib, 'reportErrorToSentry');
      });

      afterEach(() => {
        reportErrorToSentryStub.restore();
      });

      it('redacts secrets from the rendered email and the error when the mailer fails', async () => {
        const mailerError = new Error(`Message rejected: ${loginLink}`);
        nm.sendMail.restore();
        stub<SendMailTransport, 'sendMail'>(nm, 'sendMail').callsFake((object, cb) => cb(mailerError));

        const sendPromise = emailLib.send(
          'user.new.token',
          'user@example.com',
          { loginLink },
          { sendEvenIfNotProduction: true },
        );

        // Callers still get the original error
        await expect(sendPromise).to.be.rejectedWith(mailerError);
        expect(reportErrorToSentryStub.calledOnce).to.be.true;
        const [reportedError, { extra }] = reportErrorToSentryStub.firstCall.args;
        expect(reportedError).to.be.instanceOf(Error);
        expect(reportedError.message).to.equal(`Message rejected: http://localhost:3000/signin/${REDACTED}?next=/`);
        expect(reportedError.stack).to.not.contain(jwt);
        expect(extra.html).to.contain(`/signin/${REDACTED}`);
        expect(JSON.stringify(extra)).to.not.contain(jwt);
      });

      it('redacts secrets from the template data when the email cannot be generated', async () => {
        await emailLib.send('not.a.template', 'user@example.com', { loginLink, clientIP: '1.2.3.4' });

        expect(reportErrorToSentryStub.calledOnce).to.be.true;
        const { extra } = reportErrorToSentryStub.firstCall.args[1];
        expect(extra.template).to.equal('not.a.template');
        expect(extra.data.loginLink).to.equal(REDACTED);
        expect(extra.data.clientIP).to.equal('1.2.3.4');
        expect(JSON.stringify(extra)).to.not.contain(jwt);
      });
    });
  });

  describe('Unsubscribe', () => {
    const EMAIL_ADDRESS = 'user@opencollective.com';
    const COLLECTIVE_SLUG = 'collective_slug';
    const EMAIL_TYPE = 'test-notification';

    describe('generateUnsubscribeToken', () => {
      it('generates new tokens as SHA512', () => {
        const { generateUnsubscribeToken } = emailLib;
        const token = generateUnsubscribeToken(EMAIL_ADDRESS, COLLECTIVE_SLUG, EMAIL_TYPE);
        expect(token).to.eq(
          'c8b476c8ac6f5347fc059628947a61fb354125157ca9060de38cd1189b3257710c034e7d4d559787174c678a78de831737c8b6a631ec8a5a0a5edbd68a8a7e67',
        );
      });
    });

    describe('isValidUnsubscribeToken', () => {
      it('detects invalid tokens', () => {
        const { isValidUnsubscribeToken } = emailLib;
        expect(isValidUnsubscribeToken('', EMAIL_ADDRESS, COLLECTIVE_SLUG, EMAIL_TYPE)).to.be.false;
        expect(isValidUnsubscribeToken('test', EMAIL_ADDRESS, COLLECTIVE_SLUG, EMAIL_TYPE)).to.be.false;
      });

      it('works with new tokens', () => {
        const { generateUnsubscribeToken, isValidUnsubscribeToken } = emailLib;
        const token = generateUnsubscribeToken(EMAIL_ADDRESS, COLLECTIVE_SLUG, EMAIL_TYPE);
        expect(isValidUnsubscribeToken(token, EMAIL_ADDRESS, COLLECTIVE_SLUG, EMAIL_TYPE)).to.be.true;
      });

      it('rejects tokens for another email, collective or type', () => {
        const { generateUnsubscribeToken, isValidUnsubscribeToken } = emailLib;
        const token = generateUnsubscribeToken(EMAIL_ADDRESS, COLLECTIVE_SLUG, EMAIL_TYPE);
        expect(isValidUnsubscribeToken(token, 'other@opencollective.com', COLLECTIVE_SLUG, EMAIL_TYPE)).to.be.false;
        expect(isValidUnsubscribeToken(token, EMAIL_ADDRESS, 'other_slug', EMAIL_TYPE)).to.be.false;
        expect(isValidUnsubscribeToken(token, EMAIL_ADDRESS, COLLECTIVE_SLUG, 'other-type')).to.be.false;
      });

      it('rejects legacy MD5 tokens', () => {
        const { isValidUnsubscribeToken } = emailLib;
        // Legacy token for (EMAIL_ADDRESS, COLLECTIVE_SLUG, EMAIL_TYPE), as generated before June 2020
        const legacyToken = '0227ed95b740e41d8359667e3e3baa9c';
        expect(isValidUnsubscribeToken(legacyToken, EMAIL_ADDRESS, COLLECTIVE_SLUG, EMAIL_TYPE)).to.be.false;
      });

      it('rejects non-string tokens', () => {
        const { isValidUnsubscribeToken } = emailLib;
        expect(isValidUnsubscribeToken(undefined, EMAIL_ADDRESS, COLLECTIVE_SLUG, EMAIL_TYPE)).to.be.false;
        expect(isValidUnsubscribeToken(null, EMAIL_ADDRESS, COLLECTIVE_SLUG, EMAIL_TYPE)).to.be.false;
      });
    });
  });

  describe('render', () => {
    it('Automatically generates text version', () => {
      const result = emailLib.render('user.new.token', { loginLink: 'https://opencollective/USER_LOGIN_LINK' });
      expect(result.html).to.matchSnapshot();
      expect(result.text).to.matchSnapshot();
      expect(result.html).to.match(/class="btn blue"[^>]*style="/);
    });

    it('names the paying collective first in the expense invitation subject for a payee without host', () => {
      const result = emailLib.render('collective.expense.invite.drafted', {
        collective: { name: 'Paying Collective', type: 'COLLECTIVE' },
        fromCollective: { name: 'Paying Collective', type: 'COLLECTIVE' },
        payee: { name: 'Payee Org', type: 'ORGANIZATION' },
      });
      expect(getTemplateAttributes(result.html).subject).to.eq(
        'Paying Collective wants to send funds to Payee Org on Open Collective',
      );
    });

    it('rejects unknown templates and inherited object properties', () => {
      for (const template of ['not.a.template', 'constructor', '__proto__', 'toString', 'hasOwnProperty']) {
        expect(() => emailLib.render(template as Parameters<typeof emailLib.render>[0], {})).to.throw(
          `Invalid email template: ${template}`,
        );
        expect(() => emailLib.generateEmailFromTemplate(template, 'test@opencollective.com', {})).to.throw(
          `Invalid email template: ${template}`,
        );
      }
    });
  });

  describe('generateFromEmailHeader', () => {
    it('sanitizes invalid characters', () => {
      expect(emailLib.generateFromEmailHeader('Hello World')).to.equal('"Hello World" <no-reply@opencollective.com>');
      expect(emailLib.generateFromEmailHeader('Acme \\ Lab')).to.equal('"Acme \\\\ Lab" <no-reply@opencollective.com>');
      expect(emailLib.generateFromEmailHeader('Hello World <NOPE>')).to.equal(
        '"Hello World <NOPE>" <no-reply@opencollective.com>',
      );
      expect(emailLib.generateFromEmailHeader('Hello "World" <NOPE>')).to.equal(
        '"Hello “World“ <NOPE>" <no-reply@opencollective.com>',
      );
      expect(
        emailLib.generateFromEmailHeader(
          `Hello
      
          “World“     <NOPE>`,
        ),
      ).to.equal('"Hello “World“ <NOPE>" <no-reply@opencollective.com>');
    });

    it('keeps the envelope sender when the account name ends in a backslash', async () => {
      const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
      const info = await transport.sendMail({
        from: emailLib.generateFromEmailHeader('Acme \\'),
        to: 'recipient@example.com',
        subject: 'Receipt',
        text: 'Thank you!',
      });

      expect(info.envelope.from).to.equal('no-reply@opencollective.com');
    });

    it('can customize the email address', () => {
      expect(emailLib.generateFromEmailHeader('Hello World', 'test@opencollective.com')).to.equal(
        '"Hello World" <test@opencollective.com>',
      );
    });
  });
});
