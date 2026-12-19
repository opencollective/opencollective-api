/* eslint-disable custom-errors/no-unthrown-errors */ // Errors are built to be redacted, not thrown
import { expect } from 'chai';

import {
  REDACTED,
  redactSecrets,
  redactSecretsFromError,
  redactSecretsFromString,
} from '../../../server/lib/redact-secrets';

const JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzY29wZSI6ImxvZ2luIiwic3ViIjoiNDIifQ.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';

describe('server/lib/redact-secrets', () => {
  describe('redactSecretsFromString', () => {
    it('redacts JWTs embedded in sign-in and reset-password links', () => {
      expect(redactSecretsFromString(`https://opencollective.com/signin/${JWT}?next=/dashboard`)).to.equal(
        `https://opencollective.com/signin/${REDACTED}?next=/dashboard`,
      );
      expect(redactSecretsFromString(`<a href="https://opencollective.com/reset-password/${JWT}">Reset</a>`)).to.equal(
        `<a href="https://opencollective.com/reset-password/${REDACTED}">Reset</a>`,
      );
    });

    it('redacts bearer tokens', () => {
      expect(redactSecretsFromString('Authorization: Bearer abc.DEF-123_~+/=')).to.equal(
        `Authorization: Bearer ${REDACTED}`,
      );
    });

    it('redacts secret query parameters but keeps the other ones', () => {
      expect(redactSecretsFromString('https://example.com/cb?state=xyz&code=s3cr3t&access_token=t0k3n#frag')).to.equal(
        `https://example.com/cb?state=xyz&code=${REDACTED}&access_token=${REDACTED}#frag`,
      );
    });

    it('redacts the token of unsubscribe links', () => {
      expect(
        redactSecretsFromString(
          '<http://localhost:3000/email/unsubscribe/user1%40opencollective.com/enmarchebe/order.processed/fbb17fc67d353d6a>',
        ),
      ).to.equal(
        `<http://localhost:3000/email/unsubscribe/user1%40opencollective.com/enmarchebe/order.processed/${REDACTED}>`,
      );
    });

    it('leaves strings without secrets untouched', () => {
      const str = 'Invalid email template: user.new.token (https://opencollective.com/webpack?page=2)';
      expect(redactSecretsFromString(str)).to.equal(str);
    });
  });

  describe('redactSecrets', () => {
    it('redacts the values of sensitive keys entirely', () => {
      expect(
        redactSecrets({
          loginLink: 'https://opencollective.com/signin/opaque-value',
          resetPasswordLink: 'https://opencollective.com/reset-password/opaque-value',
          unsubscribeUrl: 'https://opencollective.com/email/unsubscribe/opaque-value',
          password: 'hunter2',
          accessToken: { value: 'nested' },
          apiKey: 12345,
          clientSecret: 'shh',
          otp: '123456',
          webhookSignature: 'sig',
        }),
      ).to.deep.equal({
        loginLink: REDACTED,
        resetPasswordLink: REDACTED,
        unsubscribeUrl: REDACTED,
        password: REDACTED,
        accessToken: REDACTED,
        apiKey: REDACTED,
        clientSecret: REDACTED,
        otp: REDACTED,
        webhookSignature: REDACTED,
      });
    });

    it('redacts secrets in nested strings and arrays, and keeps the rest of the data', () => {
      expect(
        redactSecrets({
          template: 'user.new.token',
          recipient: 'user@example.com',
          clientIP: '1.2.3.4',
          count: 3,
          enabled: false,
          nothing: null,
          options: { text: `Sign in: https://opencollective.com/signin/${JWT}`, tag: 'user.new.token' },
          headers: [`Bearer ${JWT}`],
        }),
      ).to.deep.equal({
        template: 'user.new.token',
        recipient: 'user@example.com',
        clientIP: '1.2.3.4',
        count: 3,
        enabled: false,
        nothing: null,
        options: { text: `Sign in: https://opencollective.com/signin/${REDACTED}`, tag: 'user.new.token' },
        headers: [`Bearer ${REDACTED}`],
      });
    });

    it('keeps empty sensitive values as they are', () => {
      expect(redactSecrets({ token: null, password: undefined, loginLink: '' })).to.deep.equal({
        token: null,
        password: undefined,
        loginLink: '',
      });
    });

    it('serializes objects through toJSON and handles circular references', () => {
      const user = { id: 1, toJSON: () => ({ id: 1, email: 'user@example.com', twoFactorAuthToken: 'abc' }) };
      const data: Record<string, unknown> = { user, date: new Date('2026-01-01T00:00:00.000Z') };
      data.self = data;

      expect(redactSecrets(data)).to.deep.equal({
        user: { id: 1, email: 'user@example.com', twoFactorAuthToken: REDACTED },
        date: '2026-01-01T00:00:00.000Z',
        self: '[Circular]',
      });
    });

    it('does not mutate its input', () => {
      const input = { loginLink: `https://opencollective.com/signin/${JWT}`, nested: { password: 'hunter2' } };
      redactSecrets(input);
      expect(input).to.deep.equal({
        loginLink: `https://opencollective.com/signin/${JWT}`,
        nested: { password: 'hunter2' },
      });
    });
  });

  describe('redactSecretsFromError', () => {
    class CustomError extends Error {
      code = 'EMESSAGE';
      config: Record<string, unknown> = {};
    }

    it('redacts secrets from the message, stack and own properties', () => {
      const error = new CustomError(`Message rejected: https://opencollective.com/signin/${JWT}`);
      error.config = { headers: { Authorization: `Bearer ${JWT}` }, url: `https://api.example.com/?token=t0k3n` };

      const redacted = redactSecretsFromError(error);

      expect(redacted.message).to.equal(`Message rejected: https://opencollective.com/signin/${REDACTED}`);
      expect(redacted.stack).to.contain(`Message rejected: https://opencollective.com/signin/${REDACTED}`);
      expect(redacted.stack).to.not.contain(JWT);
      expect(redacted.code).to.equal('EMESSAGE');
      expect(redacted.config).to.deep.equal({
        headers: { Authorization: REDACTED },
        url: `https://api.example.com/?token=${REDACTED}`,
      });
    });

    it('keeps the prototype and the error flags used by error reporters', () => {
      const error = Object.assign(new CustomError(`Request failed: ${JWT}`), { isAxiosError: true });

      const redacted = redactSecretsFromError(error);

      expect(redacted).to.be.instanceOf(CustomError);
      expect(redacted).to.be.instanceOf(Error);
      expect(redacted.name).to.equal('Error');
      expect(redacted.isAxiosError).to.be.true;
      expect(Object.keys(redacted)).to.not.include.members(['message', 'stack']);
    });

    it('redacts the cause recursively', () => {
      const error = new Error('Could not send email', { cause: new Error(`Invalid link ${JWT}`) });

      const redacted = redactSecretsFromError(error);

      expect((redacted.cause as Error).message).to.equal(`Invalid link ${REDACTED}`);
      expect((redacted.cause as Error).stack).to.not.contain(JWT);
    });

    it('does not mutate the original error', () => {
      const error = new CustomError(`Message rejected: ${JWT}`);
      error.config = { token: 't0k3n' };

      redactSecretsFromError(error);

      expect(error.message).to.equal(`Message rejected: ${JWT}`);
      expect(error.stack).to.contain(JWT);
      expect(error.config).to.deep.equal({ token: 't0k3n' });
    });

    it('returns non-error values as they are', () => {
      expect(redactSecretsFromError('just a string')).to.equal('just a string');
      expect(redactSecretsFromError(undefined)).to.equal(undefined);
    });
  });
});
