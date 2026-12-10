import { expect } from 'chai';

import { getProgram } from '../../../scripts/uploaded-files/trash-legacy-files-in-db';

describe('scripts/uploaded-files/trash-legacy-files-in-db', () => {
  const parse = (...args: string[]) => getProgram().exitOverride().parse(args, { from: 'user' }).opts();

  it('defaults to 60 days', () => {
    expect(parse().olderThan).to.eq(60);
  });

  it('reads the number of days passed to --olderThan', () => {
    expect(parse('--olderThan', '30').olderThan).to.eq(30);
  });

  it('refuses --olderThan without a valid number of days', () => {
    expect(() => parse('--olderThan')).to.throw();
    expect(() => parse('--olderThan', 'abc')).to.throw();
  });
});
