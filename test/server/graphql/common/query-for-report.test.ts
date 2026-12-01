import { expect } from 'chai';

import { getQueryForReport } from '../../../../server/graphql/common/query-for-report';

describe('server/graphql/common/query-for-report', () => {
  it('blanks string and number literals, and keeps the shape of the query', () => {
    const query = `mutation SetPassword($id: String!) {
      setPassword(password: "hunter2", currentPassword: """old secret""") { individual { id } }
      expenses(limit: 42, amount: 12.5, status: PAID, account: { slug: $id }, flag: true) { totalCount }
    }`;
    const result = getQueryForReport(query);
    for (const secret of ['hunter2', 'old secret', '42', '12.5']) {
      expect(result).to.not.include(secret);
    }
    expect(result).to.eq(
      [
        'mutation SetPassword($id: String!) {',
        'setPassword(password: "", currentPassword: "") { individual { id } }',
        'expenses(limit: 0, amount: 0, status: PAID, account: { slug: $id }, flag: true) { totalCount }',
        '}',
      ].join('\n'),
    );
  });

  it('drops comments', () => {
    expect(getQueryForReport('query A { # token: secret\n  me { id } }')).to.eq('query A {\nme { id } }');
  });

  it('cuts long queries', () => {
    const result = getQueryForReport(`{ ${'id '.repeat(1000)}}`, 100);
    expect(result).to.have.length(101);
    expect(result.endsWith('…')).to.be.true;
  });

  it('returns what it read before an invalid character, without throwing', () => {
    expect(getQueryForReport('{ me(token: "secret") { id } } ~ "after"')).to.eq('{ me(token: "") { id } }…');
    expect(getQueryForReport('{ me(token: "unterminated')).to.eq('{ me(token:…');
  });

  it('ignores values that are not strings', () => {
    expect(getQueryForReport(undefined)).to.be.undefined;
    expect(getQueryForReport({ query: 'x' })).to.be.undefined;
  });
});
