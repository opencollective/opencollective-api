import { expect } from 'chai';
import config from 'config';
import { createSandbox } from 'sinon';

import {
  getOpenCollectiveS3BucketURLPrefix,
  isOpenCollectiveS3BucketURL,
  isValidUploadedImage,
} from '../../../server/lib/images';

const sandbox = createSandbox();

describe('server/lib/images', () => {
  describe('getOpenCollectiveS3BucketURLPrefix', () => {
    afterEach(() => {
      sandbox.restore();
    });

    it('returns the virtual-hosted prefix of the bucket', () => {
      sandbox.stub(config, 'aws').value({ s3: { bucket: 'my-bucket' } });
      expect(getOpenCollectiveS3BucketURLPrefix()).to.eq('https://my-bucket.s3.us-west-1.amazonaws.com/');
      expect(isOpenCollectiveS3BucketURL(`${getOpenCollectiveS3BucketURLPrefix()}a/b.png`)).to.be.true;
    });

    it('returns the path-style prefix with a local S3 server', () => {
      sandbox
        .stub(config, 'aws')
        .value({ s3: { bucket: 'my-bucket', endpoint: 'http://localhost:9000', forcePathStyle: true } });
      expect(getOpenCollectiveS3BucketURLPrefix()).to.eq('http://localhost:9000/my-bucket/');
      expect(isOpenCollectiveS3BucketURL(`${getOpenCollectiveS3BucketURLPrefix()}a/b.png`)).to.be.true;

      // Set from an environment variable
      sandbox
        .stub(config, 'aws')
        .value({ s3: { bucket: 'my-bucket', endpoint: 'http://localhost:9000', forcePathStyle: 'true' } });
      expect(getOpenCollectiveS3BucketURLPrefix()).to.eq('http://localhost:9000/my-bucket/');
    });

    it('returns the virtual-hosted prefix when the endpoint does not force the path style', () => {
      sandbox.stub(config, 'aws').value({ s3: { bucket: 'my-bucket', endpoint: 'http://localhost:9000' } });
      expect(getOpenCollectiveS3BucketURLPrefix()).to.eq('https://my-bucket.s3.us-west-1.amazonaws.com/');
    });

    it('returns null when no bucket is configured', () => {
      sandbox.stub(config, 'aws').value({ s3: { bucket: null } });
      expect(getOpenCollectiveS3BucketURLPrefix()).to.be.null;

      sandbox
        .stub(config, 'aws')
        .value({ s3: { bucket: null, endpoint: 'http://localhost:9000', forcePathStyle: true } });
      expect(getOpenCollectiveS3BucketURLPrefix()).to.be.null;
    });
  });

  describe('isValidUploadedImage', () => {
    describe('In non-prod environment', () => {
      it('always returns  true', () => {
        expect(isValidUploadedImage('test')).to.be.true;
      });
    });

    describe('In prod environment', () => {
      beforeEach(() => {
        // Simulate a production environment during the test
        sandbox.stub(config, 'env').value('production');
        sandbox.stub(config, 'aws').value({ s3: { bucket: 'valid-bucket' } });
      });

      afterEach(() => {
        sandbox.restore();
      });

      it('returns true for valid images based on S3 bucket', () => {
        expect(isValidUploadedImage('https://valid-bucket.s3.us-west-1.amazonaws.com/image.jpg')).to.be.true;
      });

      it('returns false for invalid images', () => {
        expect(isValidUploadedImage('test')).to.be.false;
        expect(isValidUploadedImage('https://malicious-bucket.s3-us-west-1.amazonaws.com/image.jpg')).to.be.false;
        expect(isValidUploadedImage('https://valid-bucket.not-realy.s3.us-west-1.amazonaws.com/image.jpg')).to.be.false;
        expect(isValidUploadedImage('https://valid-bucket.s3.us-west-1.amazonaws.com.fake.com/img.jpg')).to.be.false;
        expect(isValidUploadedImage('https://valid-bucket.s3xus-west-1.amazonaws.com/image.jpg')).to.be.false;
        expect(isValidUploadedImage('https://valid-bucketxs3.us-west-1.amazonaws.com/image.jpg')).to.be.false;
        expect(isValidUploadedImage('https://valid-bucket.s3-us-west-1.amazonaws.com/image.jpg')).to.be.false; // Legacy pattern, not supported anymore
        expect(isValidUploadedImage('https://valid-bucket.s3.us-west-1.amazonaws.com@maliciousdomain.com/image.jpg')).to
          .be.false;
      });

      it('returns false for every S3 URL when no bucket is configured', () => {
        sandbox.stub(config, 'aws').value({ s3: { bucket: null } });
        expect(isValidUploadedImage('https://null.s3.us-west-1.amazonaws.com/image.jpg')).to.be.false;
        expect(isValidUploadedImage('https://undefined.s3.us-west-1.amazonaws.com/image.jpg')).to.be.false;
      });
    });
  });
});
