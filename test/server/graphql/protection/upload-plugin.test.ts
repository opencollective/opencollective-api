import { expect } from 'chai';
import { after, before, describe, it } from 'mocha';
import request from 'supertest';

import { fakeUser } from '../../../test-helpers/fake-data';
import { startTestServer, stopTestServer } from '../../../test-helpers/server';

const ERROR = 'Files can only be sent for `Upload` arguments';

describe('server/graphql/protection/upload-plugin', () => {
  let app: Awaited<ReturnType<typeof startTestServer>>;
  let authorization: string;

  before(async () => {
    app = await startTestServer();
    authorization = `Bearer ${(await fakeUser()).jwt({ scope: 'session' })}`;
  });

  after(async () => {
    await stopTestServer();
  });

  const send = (query: string, variables: unknown, path: string, version = 'v2') =>
    request(app)
      .post(`/graphql/${version}`)
      .set('Authorization', authorization)
      .field('operations', JSON.stringify({ query, variables }))
      .field('map', JSON.stringify({ file: [path] }))
      .attach('file', Buffer.from('test'), { filename: 'test.png', contentType: 'image/png' });

  const editSetting = `mutation ($key: AccountSettingsKey!, $value: JSON!) {
    editAccountSetting(account: { slug: "test" }, key: $key, value: $value) { id }
  }`;

  it('refuses files that do not go to an `Upload`', async () => {
    const upload = `mutation ($files: [UploadFileInput!]!) { uploadFile(files: $files) { file { id } } }`;
    const edit = `mutation ($collective: CollectiveInputType!) { editCollective(collective: $collective) { id } }`;
    for (const [query, variables, path, version] of [
      [editSetting, {}, 'variables'],
      [editSetting, { key: 'features.a', value: null }, 'variables.value'],
      [editSetting, { key: 'features.a', value: { a: [null] } }, 'variables.value.a.0'],
      [editSetting, { key: 'features.a', value: { a: [] } }, 'variables.value.a.name'],
      [editSetting, { key: null, value: 1 }, 'variables.key'],
      [upload, { files: [{ kind: 'EXPENSE_ITEM' }] }, 'variables.files.0.kind'],
      [upload, { files: [{ kind: 'EXPENSE_ITEM' }] }, 'variables.files.0.unknown'],
      [upload, { files: [] }, 'variables.files.name.file'],
      ['{ me { id } }', { notDeclared: null }, 'variables.notDeclared'],
      [edit, { collective: { id: 1, settings: { a: null } } }, 'variables.collective.settings.a', 'v1'],
    ] as [string, unknown, string, string?][]) {
      const response = await send(query, variables, path, version);
      expect(response.status, path).to.equal(400);
      expect(response.body.errors[0].message, path).to.equal(ERROR);
    }
  });

  it('accepts files that go to an `Upload`', async () => {
    for (const [type, args, variables, path] of [
      ['[UploadFileInput!]!', 'files: $var', { var: [{ kind: 'EXPENSE_ITEM', file: null }] }, 'variables.var.0.file'],
      ['[UploadFileInput!]!', 'files: $var', { var: { kind: 'EXPENSE_ITEM', file: null } }, 'variables.var.file'],
      ['Upload!', 'files: [{ kind: EXPENSE_ITEM, file: $var }]', { var: null }, 'variables.var'],
    ] as [string, string, unknown, string][]) {
      const query = `mutation ($var: ${type}) { uploadFile(${args}) { file { id } } }`;
      const response = await send(query, variables, path);
      expect(response.body.errors[0].message, path).to.equal('The image is corrupted'); // The file was read
    }
  });
});
