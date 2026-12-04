import '../../../../../server/graphql/v2/schema'; // Load the full schema first to resolve circular imports

import { expect } from 'chai';
import config from 'config';
import { graphql, GraphQLObjectType, GraphQLSchema } from 'graphql';

import { GraphQLLegalDocument } from '../../../../../server/graphql/v2/object/LegalDocument';
import models from '../../../../../server/models';
import { LEGAL_DOCUMENT_REQUEST_STATUS } from '../../../../../server/models/LegalDocument';
import { fakeCollective, fakeLegalDocument, fakeOpenCollectiveS3URL } from '../../../../test-helpers/fake-data';

const queryLegalDocument = async (requestStatus: LEGAL_DOCUMENT_REQUEST_STATUS) => {
  const document = models.LegalDocument.build({ year: 2020, documentType: 'US_TAX_FORM', requestStatus });
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'Query',
      fields: { legalDocument: { type: GraphQLLegalDocument, resolve: () => document } },
    }),
  });

  const result = await graphql({ schema, source: '{ legalDocument { status isExpired } }' });
  expect(result.errors).to.not.exist;
  return result.data.legalDocument as { status: string; isExpired: boolean };
};

const queryDocumentLink = async document => {
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'Query',
      fields: { legalDocument: { type: GraphQLLegalDocument, resolve: () => document } },
    }),
  });

  const result = await graphql({ schema, source: '{ legalDocument { documentLink } }' });
  expect(result.errors).to.not.exist;
  return (result.data.legalDocument as { documentLink: string | null }).documentLink;
};

describe('server/graphql/v2/object/LegalDocument', () => {
  describe('documentLink', () => {
    it('is only returned for files that belong to the document owner', async () => {
      const owner = await fakeCollective();
      const other = await fakeCollective();
      const year = new Date().getFullYear();
      const taxFormUrl = (key: string) => fakeOpenCollectiveS3URL({ bucket: config.taxForms.aws.s3.bucket, key });

      const ownDocument = await fakeLegalDocument({
        CollectiveId: owner.id,
        year,
        documentLink: taxFormUrl(`US_TAX_FORM/${year}/Name-${owner.id}.pdf`),
      });
      expect(await queryDocumentLink(ownDocument)).to.match(/\/legal-documents\/[^/]+\/download$/);

      const foreignDocument = await fakeLegalDocument({
        CollectiveId: owner.id,
        year: year - 1,
        documentLink: taxFormUrl(`US_TAX_FORM/${year}/Name-${other.id}.pdf`),
      });
      expect(await queryDocumentLink(foreignDocument)).to.be.null;
    });
  });

  describe('isExpired', () => {
    it('is true when the request status is EXPIRED', async () => {
      const result = await queryLegalDocument(LEGAL_DOCUMENT_REQUEST_STATUS.EXPIRED);
      expect(result.status).to.eq('EXPIRED');
      expect(result.isExpired).to.be.true;
    });

    it('is false for other request statuses', async () => {
      for (const status of [LEGAL_DOCUMENT_REQUEST_STATUS.RECEIVED, LEGAL_DOCUMENT_REQUEST_STATUS.REQUESTED]) {
        const result = await queryLegalDocument(status);
        expect(result.status).to.eq(status);
        expect(result.isExpired).to.be.false;
      }
    });
  });
});
