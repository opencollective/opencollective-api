import { expect } from 'chai';
import moment from 'moment';

import { OSCValidator } from '../../../server/lib/osc-validator';

describe('server/lib/osc-validator', () => {
  const validRepository = {
    lastCommitDate: moment().subtract(1, 'month').toISOString(),
    collaboratorsCount: 3,
    starsCount: 150,
    isFork: false,
    isOwnedByOrg: true,
    isAdmin: true,
    licenseSpdxId: 'MIT',
  };

  it('passes all validations for a valid repository', () => {
    const result = OSCValidator(validRepository);
    expect(result.allValidationsPassed).to.be.true;
    Object.values(result.fields).forEach(field => expect(field.isValid).to.be.true);
  });

  it('returns booleans for falsy commit dates and collaborator counts', () => {
    const result = OSCValidator({ ...validRepository, lastCommitDate: '', collaboratorsCount: 0 });
    expect(result.allValidationsPassed).to.be.false;
    expect(result.fields.lastCommitDate.isValid).to.equal(false);
    expect(result.fields.collaboratorsCount.isValid).to.equal(false);
  });
});
