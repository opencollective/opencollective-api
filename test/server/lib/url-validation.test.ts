import { expect } from 'chai';
import config from 'config';
import sinon from 'sinon';

import { ValidationFailed } from '../../../server/graphql/errors';
import { assertOAuthRedirectUri, parseNavigableHttpUrl } from '../../../server/lib/url-validation';

describe('server/lib/url-validation', () => {
  describe('parseNavigableHttpUrl', () => {
    it('accepts http and https URLs', () => {
      expect(parseNavigableHttpUrl('https://example.com/callback').toString()).to.equal('https://example.com/callback');
      expect(parseNavigableHttpUrl('http://localhost:3000/callback').toString()).to.equal(
        'http://localhost:3000/callback',
      );
    });

    it('rejects javascript:, data:, blob:, and other non-http(s) schemes', () => {
      const invalid = [
        'javascript:alert(1)',
        'data:text/html,hello',
        'blob:https://example.com/uuid',
        'ftp://files.example.com/file',
        'file:///etc/passwd',
      ];

      for (const value of invalid) {
        expect(() => parseNavigableHttpUrl(value))
          .to.throw(ValidationFailed)
          .with.property('message', `URL must use HTTP or HTTPS: ${value}`);
      }
    });

    it('rejects invalid URLs and non-strings', () => {
      expect(() => parseNavigableHttpUrl('not-a-url'))
        .to.throw(ValidationFailed)
        .with.property('message', 'Not a valid URL: not-a-url');
      expect(() => parseNavigableHttpUrl(123))
        .to.throw(ValidationFailed)
        .with.property('message', 'Not a valid URL: 123');
    });

    it('rejects http when allowHttp is false', () => {
      expect(() => parseNavigableHttpUrl('http://localhost/callback', { allowHttp: false }))
        .to.throw(ValidationFailed)
        .with.property('message', 'URL must use HTTPS: http://localhost/callback');
      expect(parseNavigableHttpUrl('https://example.com/callback', { allowHttp: false }).protocol).to.equal('https:');
    });
  });

  describe('assertOAuthRedirectUri', () => {
    it('allows https redirect URIs', () => {
      expect(assertOAuthRedirectUri('https://example.com/callback')).to.equal('https://example.com/callback');
    });

    it('rejects javascript: and data: redirect URIs', () => {
      expect(() => assertOAuthRedirectUri('javascript:alert(document.domain)')).to.throw(ValidationFailed);
      expect(() => assertOAuthRedirectUri('data:text/html,<script>alert(1)</script>')).to.throw(ValidationFailed);
      expect(() => assertOAuthRedirectUri('javascript://example.com/%0aalert(1)')).to.throw(ValidationFailed);
    });

    it('rejects http redirect URIs for non-loopback hosts', () => {
      expect(() => assertOAuthRedirectUri('http://example.com/callback'))
        .to.throw(ValidationFailed)
        .with.property('message', 'URL must use HTTPS: http://example.com/callback');
    });

    it('allows http loopback redirect URIs', () => {
      expect(assertOAuthRedirectUri('http://localhost:5173/auth/callback')).to.equal(
        'http://localhost:5173/auth/callback',
      );
      expect(assertOAuthRedirectUri('http://127.0.0.1:8080/callback')).to.equal('http://127.0.0.1:8080/callback');
      expect(assertOAuthRedirectUri('http://[::1]:8080/callback')).to.equal('http://[::1]:8080/callback');
    });

    it('rejects http hosts that only look like loopback', () => {
      const invalid = [
        'http://localhost.example.com/callback',
        'http://127.0.0.1.example.com/callback',
        'http://localhost@example.com/callback',
        'http://example.com/localhost',
      ];
      for (const value of invalid) {
        expect(() => assertOAuthRedirectUri(value))
          .to.throw(ValidationFailed)
          .with.property('message', `URL must use HTTPS: ${value}`);
      }
    });

    describe('platform hosts', () => {
      let sandbox: sinon.SinonSandbox;

      const expectRefused = (value: string) => {
        expect(() => assertOAuthRedirectUri(value))
          .to.throw(ValidationFailed)
          .with.property('message', `OAuth redirect URIs cannot point to the platform's own hosts: ${value}`);
      };

      describe('with production hosts', () => {
        beforeEach(() => {
          sandbox = sinon.createSandbox();
          sandbox.stub(config, 'host').value({
            ...config.host,
            website: 'https://opencollective.com',
            frontend: 'https://frontend.opencollective.com',
            api: 'https://api.opencollective.com',
          });
        });

        afterEach(() => {
          sandbox.restore();
        });

        it('refuses redirect URIs on the website host', () => {
          expectRefused('https://opencollective.com/some-page?x=1');
          expectRefused('https://opencollective.com:8443/callback');
        });

        it('refuses redirect URIs on the www variant of the website host', () => {
          expectRefused('https://www.opencollective.com/callback');
        });

        it('refuses redirect URIs on the frontend and API hosts', () => {
          expectRefused('https://frontend.opencollective.com/callback');
          expectRefused('https://api.opencollective.com/oauth/callback');
        });

        it('compares hosts case-insensitively and ignores a trailing dot', () => {
          expectRefused('https://OpenCollective.COM/callback');
          expectRefused('https://API.opencollective.com/callback');
          expectRefused('https://opencollective.com./callback');
          expectRefused('https://opencollective.com../callback');
        });

        it('refuses redirect URIs on whitelabel domains', () => {
          expectRefused('https://oficollective.com/callback');
          expectRefused('https://www.oficollective.com/callback');
        });

        it('accepts redirect URIs on other hosts', () => {
          expect(assertOAuthRedirectUri('https://example.com/callback')).to.equal('https://example.com/callback');
          expect(assertOAuthRedirectUri('https://opencollective.com.example.com/callback')).to.equal(
            'https://opencollective.com.example.com/callback',
          );
          expect(assertOAuthRedirectUri('https://example.com/opencollective.com')).to.equal(
            'https://example.com/opencollective.com',
          );
          expect(assertOAuthRedirectUri('http://localhost:8080/cb')).to.equal('http://localhost:8080/cb');
          expect(assertOAuthRedirectUri('http://127.0.0.1/cb')).to.equal('http://127.0.0.1/cb');
        });
      });

      describe('with local development hosts', () => {
        beforeEach(() => {
          sandbox = sinon.createSandbox();
          sandbox.stub(config, 'host').value({
            ...config.host,
            website: 'http://localhost:3000',
            frontend: undefined,
            api: 'http://localhost:3060',
          });
        });

        afterEach(() => {
          sandbox.restore();
        });

        it('accepts loopback redirect URIs, including on the website and API ports', () => {
          expect(assertOAuthRedirectUri('http://localhost:3000/callback')).to.equal('http://localhost:3000/callback');
          expect(assertOAuthRedirectUri('http://[::1]:3060/callback')).to.equal('http://[::1]:3060/callback');
          expect(assertOAuthRedirectUri('http://localhost:8080/cb')).to.equal('http://localhost:8080/cb');
          expect(assertOAuthRedirectUri('http://127.0.0.1/cb')).to.equal('http://127.0.0.1/cb');
          expect(assertOAuthRedirectUri('http://localhost:5173/auth/callback')).to.equal(
            'http://localhost:5173/auth/callback',
          );
        });
      });
    });
  });
});
