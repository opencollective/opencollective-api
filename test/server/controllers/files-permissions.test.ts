import { expect } from 'chai';
import gql from 'fake-tag';
import httpMocks from 'node-mocks-http';
import { createSandbox } from 'sinon';

import OAuthScopes from '../../../server/constants/oauth-scopes';
import * as FilesController from '../../../server/controllers/files';
import { generateLoaders } from '../../../server/graphql/loaders';
import * as awsS3 from '../../../server/lib/awsS3';
import { PersonalToken, User } from '../../../server/models';
import {
  fakeActiveHost,
  fakeAgreement,
  fakeCollective,
  fakePersonalToken,
  fakeTransactionsImport,
  fakeUploadedFile,
  fakeUser,
} from '../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../utils';

const AGREEMENTS = gql`
  query Agreements($slug: String!) {
    host(slug: $slug) {
      hostedAccountAgreements {
        nodes {
          title
          attachment {
            url
          }
        }
      }
    }
  }
`;

const openFile = async (publicId: string, user: User | null, personalToken?: PersonalToken) => {
  const request = httpMocks.createRequest({
    method: 'GET',
    url: `/api/files/${publicId}`,
    params: { uploadedFileId: publicId },
  });
  request.remoteUser = user;
  request.personalToken = personalToken;
  request.loaders = generateLoaders({ remoteUser: user });
  const response = httpMocks.createResponse();
  await FilesController.getFile(request, response);
  return response;
};

describe('server/controllers/files - permissions for files not linked to an expense', () => {
  const sandbox = createSandbox();

  before(async () => {
    await resetTestDB();
    sandbox.stub(awsS3, 'getSignedGetURL').resolves('https://signed.example.com/file');
  });

  after(() => sandbox.restore());

  describe('AGREEMENT_ATTACHMENT', () => {
    let uploader: User, otherAdmin: User, accountant: User;
    let publicId: string;

    before(async () => {
      uploader = await fakeUser();
      otherAdmin = await fakeUser();
      accountant = await fakeUser();
      const host = await fakeActiveHost({ admin: uploader });
      await host.addUserWithRole(otherAdmin, 'ADMIN');
      await host.addUserWithRole(accountant, 'ACCOUNTANT');
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const file = await fakeUploadedFile({
        kind: 'AGREEMENT_ATTACHMENT',
        fileType: 'application/pdf',
        CreatedByUserId: uploader.id,
      });
      await fakeAgreement({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        UserId: uploader.id,
        UploadedFileId: file.id,
      });

      // The URL the dashboard gives to every host admin and accountant
      const result = await graphqlQueryV2(AGREEMENTS, { slug: host.slug }, otherAdmin);
      expect(result.errors, JSON.stringify(result.errors)).to.not.exist;
      const attachmentUrl = result.data.host.hostedAccountAgreements.nodes[0].attachment.url;
      expect(attachmentUrl).to.match(/\/api\/files\//);
      publicId = attachmentUrl.split('/api/files/')[1];
    });

    it('the admin who uploaded the file can open it', async () => {
      expect((await openFile(publicId, uploader)).statusCode).to.eq(307);
    });

    it('another admin of the same host can open the file', async () => {
      expect((await openFile(publicId, otherAdmin)).statusCode).to.eq(307);
    });

    it('an accountant of the same host can open the file', async () => {
      expect((await openFile(publicId, accountant)).statusCode).to.eq(307);
    });

    it('a personal token needs the `host` scope', async () => {
      const withoutScope = await fakePersonalToken({ user: otherAdmin, scope: [OAuthScopes.account] });
      expect((await openFile(publicId, otherAdmin, withoutScope)).statusCode).to.eq(403);
      const withScope = await fakePersonalToken({ user: otherAdmin, scope: [OAuthScopes.host] });
      expect((await openFile(publicId, otherAdmin, withScope)).statusCode).to.eq(307);
    });

    it('a user with no role on the host gets 403', async () => {
      expect((await openFile(publicId, await fakeUser())).statusCode).to.eq(403);
    });

    it('a logged out visitor gets 403', async () => {
      expect((await openFile(publicId, null)).statusCode).to.eq(403);
    });
  });

  describe('TRANSACTIONS_IMPORT', () => {
    let uploader: User, otherAdmin: User, accountant: User;
    let publicId: string, deletedImportFilePublicId: string;

    before(async () => {
      uploader = await fakeUser();
      otherAdmin = await fakeUser();
      accountant = await fakeUser();
      const host = await fakeActiveHost({ admin: uploader });
      await host.addUserWithRole(otherAdmin, 'ADMIN');
      await host.addUserWithRole(accountant, 'ACCOUNTANT');

      const file = await fakeUploadedFile({
        kind: 'TRANSACTIONS_IMPORT',
        fileType: 'text/csv',
        CreatedByUserId: uploader.id,
      });
      await fakeTransactionsImport({ type: 'CSV', CollectiveId: host.id, UploadedFileId: file.id });
      publicId = file.publicId;

      const deletedImportFile = await fakeUploadedFile({
        kind: 'TRANSACTIONS_IMPORT',
        fileType: 'text/csv',
        CreatedByUserId: uploader.id,
      });
      const deletedImport = await fakeTransactionsImport({
        type: 'CSV',
        CollectiveId: host.id,
        UploadedFileId: deletedImportFile.id,
      });
      await deletedImport.destroy();
      deletedImportFilePublicId = deletedImportFile.publicId;
    });

    it('the admin who uploaded the file can open it', async () => {
      expect((await openFile(publicId, uploader)).statusCode).to.eq(307);
    });

    it('another admin of the account can open the file', async () => {
      expect((await openFile(publicId, otherAdmin)).statusCode).to.eq(307);
    });

    it('an accountant of the account gets 403 (same as the transactionsImport query)', async () => {
      expect((await openFile(publicId, accountant)).statusCode).to.eq(403);
    });

    it('a personal token needs the `transactions` scope', async () => {
      const withoutScope = await fakePersonalToken({ user: otherAdmin, scope: [OAuthScopes.account] });
      expect((await openFile(publicId, otherAdmin, withoutScope)).statusCode).to.eq(403);
      const withScope = await fakePersonalToken({ user: otherAdmin, scope: [OAuthScopes.transactions] });
      expect((await openFile(publicId, otherAdmin, withScope)).statusCode).to.eq(307);
    });

    it('a user with no role on the account gets 403', async () => {
      expect((await openFile(publicId, await fakeUser())).statusCode).to.eq(403);
    });

    it('a logged out visitor gets 403', async () => {
      expect((await openFile(publicId, null)).statusCode).to.eq(403);
    });

    it('other admins cannot open the file of a deleted import', async () => {
      expect((await openFile(deletedImportFilePublicId, otherAdmin)).statusCode).to.eq(403);
    });
  });
});
