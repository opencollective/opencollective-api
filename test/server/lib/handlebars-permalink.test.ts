import { expect } from 'chai';
import config from 'config';

import handlebars from '../../../server/lib/handlebars';

describe('server/lib/handlebars permalink', () => {
  it('builds a permalink URL when publicId is set', () => {
    const template = handlebars.compile('{{permalink expense}}');
    const expense = { publicId: 'exp_abc123' };
    expect(template({ expense })).to.equal(`${config.host.website}/permalink/exp_abc123`);
  });

  it('returns fallbackURL when publicId is missing', () => {
    const template = handlebars.compile('{{permalink update url}}');
    const update = { title: 'Monthly update' };
    const url = `${config.host.website}/updates/monthly-update`;
    expect(template({ update, url })).to.equal(url);
  });

  it('prefers publicId over fallbackURL', () => {
    const template = handlebars.compile('{{permalink update url}}');
    const update = { publicId: 'upd_abc123', title: 'Monthly update' };
    const url = `${config.host.website}/updates/monthly-update`;
    expect(template({ update, url })).to.equal(`${config.host.website}/permalink/upd_abc123`);
  });

  it('throws when publicId and fallbackURL are missing', () => {
    const template = handlebars.compile('{{permalink expense}}');
    const expense = { description: 'Receipt' };
    expect(() => template({ expense })).to.throw('no publicId set, fallbackURL is required');
  });

  describe('commentPermalink', () => {
    it('links to the first parent with a publicId, targeting the comment', () => {
      const template = handlebars.compile('{{commentPermalink comment expense update}}');
      const comment = { publicId: 'cmt_abc123' };
      const update = { publicId: 'upd_abc123' };
      expect(template({ comment, update })).to.equal(
        `${config.host.website}/permalink/upd_abc123?commentId=cmt_abc123`,
      );
    });

    it('links to the parent when the comment has no publicId', () => {
      const template = handlebars.compile('{{commentPermalink comment update}}');
      expect(template({ comment: {}, update: { publicId: 'upd_abc123' } })).to.equal(
        `${config.host.website}/permalink/upd_abc123`,
      );
    });

    it('falls back to the comment permalink when the parent has no publicId', () => {
      const template = handlebars.compile('{{commentPermalink comment hostApplication}}');
      expect(template({ comment: { publicId: 'cmt_abc123' } })).to.equal(`${config.host.website}/permalink/cmt_abc123`);
    });

    it('throws when neither the comment nor its parent have a publicId', () => {
      const template = handlebars.compile('{{commentPermalink comment update}}');
      expect(() => template({ comment: {}, update: {} })).to.throw('no publicId set');
    });
  });
});
