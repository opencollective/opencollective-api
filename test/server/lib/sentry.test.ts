import { BaseContext, GraphQLRequestContext } from '@apollo/server';
import type { Metric } from '@sentry/node';
import { expect } from 'chai';
import config from 'config';
import { OperationDefinitionNode, parse } from 'graphql';
import sinon from 'sinon';

import logger from '../../../server/lib/logger';
import * as SentryLib from '../../../server/lib/sentry';
import { beforeSendMetric } from '../../../server/lib/sentry/init';
import { makeRequest } from '../../utils';

describe('server/lib/sentry', () => {
  let sandbox;

  before(() => {
    sandbox = sinon.createSandbox();
    sandbox.stub(config, 'sentry').value({ dsn: 'https://sentry.io/123' });
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('SentryGraphQLPlugin', () => {
    it('should report errors', async () => {
      const req = makeRequest(null, 'query { test }');
      req['variables'] = { test: 'test' };

      const captureExceptionSpy = sandbox.spy(SentryLib.Sentry, 'captureException');
      const context = await SentryLib.SentryGraphQLPlugin.requestDidStart({
        request: req,
      } as unknown as GraphQLRequestContext<BaseContext>);
      context['didEncounterErrors']({
        operation: {},
        errors: [{ message: 'Test error 1' }, { message: 'Test error 2' }],
        contextValue: {},
        request: req,
      });
      expect(captureExceptionSpy).to.have.been.calledTwice;
      expect(captureExceptionSpy.firstCall.args[0]).to.deep.equal({ message: 'Test error 1' });
      expect(captureExceptionSpy.secondCall.args[0]).to.deep.equal({ message: 'Test error 2' });
    });

    it('should attach the redacted variables to the reported errors', async () => {
      const req = makeRequest(null, 'mutation { test }');
      const variables = {
        account: { slug: 'test', legalName: 'Test Inc', password: 'hunter2' },
        payoutMethod: { type: 'BANK_ACCOUNT', data: { accountNumber: '123456' } },
        twoFactorAuthenticatorCode: '123456',
      };

      sandbox.stub(config, 'sentry').value({ dsn: 'https://sentry.io/123' });
      const setExtraSpy = sandbox.spy(SentryLib.Sentry.Scope.prototype, 'setExtra');
      sandbox.stub(SentryLib.Sentry, 'captureException');
      const context = await SentryLib.SentryGraphQLPlugin.requestDidStart({
        request: { ...req, variables },
      } as unknown as GraphQLRequestContext<BaseContext>);
      await context['didEncounterErrors']({
        operation: { operation: 'mutation' },
        errors: [{ message: 'Test error' }],
        contextValue: {},
        request: { variables },
      });

      const variablesCall = setExtraSpy.getCalls().find(call => call.args[0] === 'variables');
      expect(variablesCall).to.exist;
      expect(JSON.parse(variablesCall.args[1])).to.deep.equal({
        account: { slug: 'test', legalName: '[REDACTED]', password: '[REDACTED]' },
        payoutMethod: { type: 'BANK_ACCOUNT', data: '[REDACTED]' },
        twoFactorAuthenticatorCode: '[REDACTED]',
      });
    });

    it('should not report errors that are ignored', async () => {
      const req = makeRequest(null, 'query { test }');
      req['variables'] = { test: 'test' };

      const context = await SentryLib.SentryGraphQLPlugin.requestDidStart({
        request: req,
      } as unknown as GraphQLRequestContext<BaseContext>);
      const captureExceptionSpy = sandbox.spy(SentryLib.Sentry, 'captureException');
      context['didEncounterErrors']({
        operation: {},
        errors: [{ extensions: { code: 'IGNORED' } }, { path: ['account'], message: 'No collective found' }],
        contextValue: {},
        request: req,
      });
      expect(captureExceptionSpy).to.not.have.been.called;
    });
  });

  describe('formatGraphQLVariablesForSentry', () => {
    it('returns undefined when there are no variables', () => {
      expect(SentryLib.formatGraphQLVariablesForSentry(undefined)).to.be.undefined;
      expect(SentryLib.formatGraphQLVariablesForSentry({})).to.be.undefined;
    });

    it('redacts sensitive keys at any depth, and only those', () => {
      const result = SentryLib.formatGraphQLVariablesForSentry({
        businessName: 'Acme',
        currency: { code: 'USD' },
        items: [{ apiKey: 'xxx', description: 'Test' }],
        input: { nested: { newPassword: 'x', personalToken: 'y', taxIdNumber: 'z' } },
      });
      expect(JSON.parse(result)).to.deep.equal({
        businessName: 'Acme',
        currency: { code: '[REDACTED]' },
        items: [{ apiKey: '[REDACTED]', description: 'Test' }],
        input: { nested: { newPassword: '[REDACTED]', personalToken: '[REDACTED]', taxIdNumber: '[REDACTED]' } },
      });
    });

    it('redacts personal data: emails, names of individuals, addresses and phone numbers', () => {
      const result = SentryLib.formatGraphQLVariablesForSentry({
        order: {
          quantity: 1,
          guestInfo: {
            email: 'guest@example.com',
            name: 'Guest Name',
            legalName: 'Guest Legal Name',
            location: { country: 'FR', address: '1 Main St' },
          },
          toAccount: { slug: 'test', name: 'Test collective' },
        },
        memberInfo: { name: 'Invited', email: 'invited@example.com' },
        newEmail: 'new@example.com',
        phoneNumber: '+33 6 00 00 00 00',
        searchTerm: 'payments from someone@example.com',
      });
      expect(JSON.parse(result)).to.deep.equal({
        order: {
          quantity: 1,
          guestInfo: {
            email: '[REDACTED]',
            name: '[REDACTED]',
            legalName: '[REDACTED]',
            location: '[REDACTED]',
          },
          toAccount: { slug: 'test', name: 'Test collective' },
        },
        memberInfo: { name: '[REDACTED]', email: '[REDACTED]' },
        newEmail: '[REDACTED]',
        phoneNumber: '[REDACTED]',
        searchTerm: 'payments from [REDACTED EMAIL]',
      });
    });

    it('redacts emails in long strings in linear time', () => {
      const longText = 'a'.repeat(200_000);
      const start = Date.now();
      const result = SentryLib.redactGraphQLVariables({ searchTerm: `test@example.com ${longText}` }) as {
        searchTerm: string;
      };
      // With an unbounded local part, the email regex takes several seconds on such a string
      expect(Date.now() - start).to.be.below(1000);
      expect(result.searchTerm).to.match(/^\[REDACTED EMAIL\] a+… \[TRUNCATED\]$/);
      expect(result.searchTerm.length).to.be.below(10_100);
    });

    it('redacts variables declared with a sensitive input type, whatever their name', () => {
      const operation = parse(
        'mutation ($input: PayoutMethodInput!, $account: AccountReferenceInput!) { createPayoutMethod(payoutMethod: $input, account: $account) { id } }',
      ).definitions[0] as OperationDefinitionNode;
      const result = SentryLib.formatGraphQLVariablesForSentry(
        { input: { type: 'BANK_ACCOUNT', data: { bankAddress: '1 Main St' } }, account: { slug: 'test' } },
        operation,
      );
      expect(JSON.parse(result)).to.deep.equal({ input: '[REDACTED]', account: { slug: 'test' } });
    });

    it('redacts tax forms, whatever the variable name', () => {
      const operation = parse(
        'mutation ($form: JSON!, $account: AccountReferenceInput!) { submitLegalDocument(account: $account, type: US_TAX_FORM, formData: $form) { id } }',
      ).definitions[0] as OperationDefinitionNode;
      const result = SentryLib.formatGraphQLVariablesForSentry(
        { form: { taxpayerIdentificationNumberUS: '123-45-6789' }, account: { slug: 'test' } },
        operation,
      );
      expect(JSON.parse(result)).to.deep.equal({ form: '[REDACTED]', account: { slug: 'test' } });

      // Without the operation, the `formData` key is still redacted
      expect(JSON.parse(SentryLib.formatGraphQLVariablesForSentry({ formData: { giin: 'x' } }))).to.deep.equal({
        formData: '[REDACTED]',
      });
    });

    it('redacts variables used within sensitive inputs, whatever their declared type', () => {
      const operation = parse(
        'mutation ($details: JSON, $account: AccountReferenceInput!) { createPayoutMethod(payoutMethod: { type: BANK_ACCOUNT, data: $details }, account: $account) { id } }',
      ).definitions[0] as OperationDefinitionNode;
      const result = SentryLib.formatGraphQLVariablesForSentry(
        { details: { bankAddress: '1 Main St' }, account: { slug: 'test' } },
        operation,
      );
      expect(JSON.parse(result)).to.deep.equal({ details: '[REDACTED]', account: { slug: 'test' } });
    });

    it('redacts variables used within sensitive inputs in fragments', () => {
      const document = parse(`
        mutation ($details: JSON) { ...CreatePayoutMethod }
        fragment CreatePayoutMethod on Mutation { createPayoutMethod(payoutMethod: { data: $details }) { id } }
      `);
      const operation = document.definitions[0] as OperationDefinitionNode;
      const result = SentryLib.formatGraphQLVariablesForSentry(
        { details: { bankAddress: '1 Main St' } },
        operation,
        document,
      );
      expect(JSON.parse(result)).to.deep.equal({ details: '[REDACTED]' });
    });

    it("redacts manual payment providers' bank details", () => {
      const operation = parse(
        'mutation ($ref: ManualPaymentProviderReferenceInput!, $input: ManualPaymentProviderUpdateInput!, $details: JSON) { a: updateManualPaymentProvider(manualPaymentProvider: $ref, input: $input) { id } b: createManualPaymentProvider(host: { slug: "x" }, manualPaymentProvider: { name: "Bank", accountDetails: $details }) { id } }',
      ).definitions[0] as OperationDefinitionNode;
      const result = SentryLib.formatGraphQLVariablesForSentry(
        {
          ref: { id: 'abc' },
          input: { name: 'Bank', accountDetails: { bankName: 'ACME Bank', accountHolderName: 'John' } },
          details: { bankName: 'ACME Bank' },
        },
        operation,
      );
      expect(JSON.parse(result)).to.deep.equal({
        ref: { id: 'abc' },
        input: { name: 'Bank', accountDetails: '[REDACTED]' },
        details: '[REDACTED]',
      });
    });

    it('truncates large variables', () => {
      const result = SentryLib.formatGraphQLVariablesForSentry({ description: 'x'.repeat(20_000) });
      expect(result).to.have.length.below(10_100);
      expect(result).to.match(/\[TRUNCATED\]$/);
    });
  });

  describe('reportMessageToSentry', () => {
    it('applies a custom fingerprint to the scope', () => {
      sandbox.stub(config, 'sentry').value({ dsn: 'https://sentry.io/123' });
      const scope = new SentryLib.Sentry.Scope();
      const setFingerprintSpy = sandbox.spy(scope, 'setFingerprint');
      sandbox.stub(SentryLib.Sentry, 'withScope').callsFake(callback => callback(scope));
      const captureMessageStub = sandbox.stub(scope, 'captureMessage');

      SentryLib.reportMessageToSentry('Test message', { fingerprint: ['my-custom-group'] });

      expect(setFingerprintSpy).to.have.been.calledOnceWith(['my-custom-group']);
      expect(captureMessageStub).to.have.been.calledOnceWith('Test message');
    });

    it('keeps the default grouping without a fingerprint', () => {
      sandbox.stub(config, 'sentry').value({ dsn: 'https://sentry.io/123' });
      const scope = new SentryLib.Sentry.Scope();
      const setFingerprintSpy = sandbox.spy(scope, 'setFingerprint');
      sandbox.stub(SentryLib.Sentry, 'withScope').callsFake(callback => callback(scope));
      sandbox.stub(scope, 'captureMessage');

      SentryLib.reportMessageToSentry('Test message');

      expect(setFingerprintSpy).to.not.have.been.called;
    });

    it('captures the stack from the caller, so messages from different call sites are not grouped together', () => {
      sandbox.stub(config, 'sentry').value({ dsn: 'https://sentry.io/123' });
      const scope = new SentryLib.Sentry.Scope();
      sandbox.stub(SentryLib.Sentry, 'withScope').callsFake(callback => callback(scope));
      const captureMessageStub = sandbox.stub(scope, 'captureMessage');

      const myCallSiteForSentryTest = () => SentryLib.reportMessageToSentry('Test message', { severity: 'warning' });
      myCallSiteForSentryTest();

      expect(captureMessageStub).to.have.been.calledOnce;
      const [message, level, hint] = captureMessageStub.firstCall.args;
      expect(message).to.equal('Test message');
      expect(level).to.equal('warning');
      expect(hint.syntheticException).to.be.an.instanceOf(Error);
      // The stack must start at our helper, not inside Sentry's scope plumbing, so the caller is not truncated
      const stackFrames = hint.syntheticException.stack.split('\n').slice(1);
      expect(stackFrames[0]).to.include('reportMessageToSentry');
      expect(hint.syntheticException.stack).to.include('myCallSiteForSentryTest');
    });
  });

  describe('beforeSendMetric', () => {
    it('keeps metrics whose name matches the grammar', () => {
      const metric: Metric = { name: 'thirdparty.stripe.payment.succeeded', value: 1, type: 'counter' };
      expect(beforeSendMetric(metric)).to.equal(metric);
    });

    it('drops metrics whose name violates the grammar', () => {
      expect(beforeSendMetric({ name: 'totally-invalid', value: 1, type: 'counter' })).to.be.null;
      expect(beforeSendMetric({ name: 'thirdparty.stripe.payment', value: 1, type: 'counter' })).to.be.null;
      expect(beforeSendMetric({ name: 'thirdparty.stripe.payment.succeeded.extra', value: 1, type: 'counter' })).to.be
        .null;
      expect(beforeSendMetric({ name: 'other.stripe.payment.succeeded', value: 1, type: 'counter' })).to.be.null;
    });

    it('logs a warning when dropping a metric', () => {
      const warnSpy = sandbox.spy(logger, 'warn');
      beforeSendMetric({ name: 'invalid-metric-name', value: 1, type: 'counter' });
      expect(warnSpy.called).to.be.true;
      expect(warnSpy.firstCall.args[0]).to.include('invalid-metric-name');
    });
  });

  describe('reportMessageToSentry', () => {
    it('does not log the raw request when Sentry is not configured', () => {
      sandbox.stub(config, 'sentry').value({});
      const warnStub = sandbox.stub(logger, 'warn');
      const req = { ip: '1.2.3.4', headers: { authorization: 'Bearer secret-token' }, remoteUser: { id: 42 } };
      SentryLib.reportMessageToSentry('Test message', { severity: 'warning', req: req as unknown as Express.Request });

      expect(warnStub).to.have.been.calledOnce;
      const logged = warnStub.firstCall.args[0];
      expect(logged).to.include('[Sentry fallback] Test message');
      expect(logged).to.include('1.2.3.4');
      expect(logged).to.not.include('secret-token');
    });

    it('logs only the shape of the request when Sentry is not configured', () => {
      sandbox.stub(config, 'sentry').value({});
      const warnStub = sandbox.stub(logger, 'warn');
      const req = {
        ip: '1.2.3.4',
        method: 'GET',
        url: '/graphql/v2/path-api-key?access_token=url-secret',
        path: '/graphql/v2/path-api-key',
        route: { path: '/graphql/:version?/:apiKey?' },
        params: { version: 'v2', apiKey: 'path-api-key' },
        query: {
          access_token: 'query-secret', // eslint-disable-line camelcase
          filter: { token: 'nested-secret' },
          query: 'mutation { setPassword(password: "literal-secret") { id } }',
          variables: JSON.stringify({ v: { holder: 'bank-holder-secret' } }),
        },
        session: { token: 'session-secret' },
        jwtPayload: { sub: 'jwt-secret' },
        rawBody: '{"password":"body-secret"}',
        remoteUser: { id: 42 },
      };
      SentryLib.reportMessageToSentry('Test message', { severity: 'warning', req: req as unknown as Express.Request });

      const logged = warnStub.firstCall.args[0];
      for (const kept of ['1.2.3.4', 'GET', '/graphql/:version?/:apiKey?', '"apiKey"', '"variables"', '42']) {
        expect(logged).to.include(kept);
      }
      const secrets = ['path-api-key', 'url-secret', 'query-secret', 'nested-secret', 'literal-secret'];
      for (const secret of [...secrets, 'bank-holder-secret', 'session-secret', 'jwt-secret', 'body-secret']) {
        expect(logged).to.not.include(secret);
      }
    });
  });
});
