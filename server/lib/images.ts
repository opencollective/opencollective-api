import config from 'config';
import { isEmpty } from 'lodash';

import { getHostname } from './url-utils';
import { parseToBoolean } from './utils';

const TRUSTED_IMAGE_PROVIDERS = [
  'gravatar.com',
  'logo.clearbit.com',
  'avatars.githubusercontent.com',
  'pbs.twimg.com',
  'abs.twimg.com',
  'secure.meetupstatic.com',
];

/** Origin of our bucket on AWS (virtual-hosted style), where production files live */
const getAWSBucketOrigin = (bucket: string): string => `https://${bucket}.s3.us-west-1.amazonaws.com`;

/**
 * The start of every URL of a file in our bucket, as `UploadedFile` stores them (see `getS3URL`): path-style
 * (`<endpoint>/<bucket>/`) with a local S3 server, virtual-hosted otherwise. `null` when no bucket is configured.
 */
export const getOpenCollectiveS3BucketURLPrefix = (): string | null => {
  const { bucket, endpoint, forcePathStyle } = config.aws.s3;
  if (!bucket) {
    return null;
  } else if (endpoint && parseToBoolean(forcePathStyle)) {
    return `${endpoint}/${bucket}/`;
  } else {
    return `${getAWSBucketOrigin(bucket)}/`;
  }
};

export const isOpenCollectiveS3BucketURL = (url: string): boolean => {
  if (isOpenCollectiveProtectedS3BucketURL(url)) {
    return true;
  }

  if (!url) {
    return false;
  }

  let parsedURL: URL;
  try {
    parsedURL = new URL(url);
  } catch {
    return false;
  }

  // Without a configured bucket, no S3 URL can be ours
  if (!config.aws.s3.endpoint && !config.aws.s3.bucket) {
    return false;
  }

  const endpoint = config.aws.s3.endpoint || getAWSBucketOrigin(config.aws.s3.bucket);
  const searchParams = parsedURL.searchParams;
  searchParams.delete('draftKey');
  searchParams.delete('expenseId');
  return (
    parsedURL.origin === endpoint &&
    /\/\w+/.test(parsedURL.pathname) &&
    searchParams.size === 0 &&
    isEmpty(parsedURL.hash) &&
    isEmpty(parsedURL.username) &&
    isEmpty(parsedURL.password)
  );
};

export const isOpenCollectiveProtectedS3BucketURL = (url: string): boolean => {
  if (!url) {
    return false;
  }

  let parsedURL: URL;
  try {
    parsedURL = new URL(url);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
  } catch (e) {
    return false;
  }

  return parsedURL.origin === config.host.website && /^\/api\/files\/[^\/]+\/?$/.test(parsedURL.pathname);
};

/**
 * Returns true if image is a valid image uploaded in our S3 bucket.
 * Allow any image on non-production environments
 */
export const isValidUploadedImage = (
  url: string,
  { ignoreInNonProductionEnv = true, allowTrustedThirdPartyImages = false } = {},
): boolean => {
  if (config.env !== 'production' && ignoreInNonProductionEnv) {
    return true;
  } else if (isOpenCollectiveS3BucketURL(url)) {
    return true;
  } else if (allowTrustedThirdPartyImages && TRUSTED_IMAGE_PROVIDERS.includes(getHostname(url))) {
    return true;
  }

  return false;
};
