import fs from 'fs';
import path from 'path';

import {
  CopyObjectCommand,
  CopyObjectRequest,
  CORSRule,
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  DeleteObjectOutput,
  GetBucketCorsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  HeadObjectOutput,
  ListObjectsV2Command,
  ListObjectsV2Output,
  ObjectCannedACL,
  PutBucketCorsCommand,
  PutBucketPolicyCommand,
  PutObjectCommand,
  PutObjectCommandOutput,
  S3Client,
} from '@aws-sdk/client-s3';
import { type Options, Progress, Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import config from 'config';

import logger from '../lib/logger';

import { reportErrorToSentry } from './sentry';
import { parseToBoolean } from './utils';

export const S3_TRASH_PREFIX = 'trash/';

const FORCE_PATH_STYLE = parseToBoolean(config.aws.s3.forcePathStyle) ?? false;

// Create S3 service object & set credentials and region
let s3: S3Client;
if (config.aws.s3.key) {
  s3 = new S3Client({
    forcePathStyle: FORCE_PATH_STYLE,
    endpoint: config.aws.s3.endpoint,
    tls: config.aws.s3.sslEnabled,
    apiVersion: config.aws.s3.apiVersion,
    region: config.aws.s3.region,
    credentials: {
      accessKeyId: config.aws.s3.key,
      secretAccessKey: config.aws.s3.secret,
    },
  });
}

/**
 * Returns a signed GET url to an S3 resource.
 * By default the URL expires in 10 minutes.
 */
export function getSignedGetURL(params: GetObjectCommand['input'], options?: { expiresIn: number }) {
  const command = new GetObjectCommand(params);
  return getSignedUrl(s3, command, { expiresIn: options?.expiresIn || 10 * 60 });
}

export const uploadToS3 = async (
  params: PutObjectCommand['input'],
): Promise<{
  s3Data?: PutObjectCommandOutput;
  url: string;
}> => {
  if (s3) {
    try {
      const command = new PutObjectCommand(params);
      const result = (await s3.send(command)) as PutObjectCommandOutput;
      return { s3Data: result, url: getS3URL(params.Bucket!, params.Key!) };
    } catch (err) {
      if (err) {
        logger.error('Error uploading file to S3: ', err);
        reportErrorToSentry(err as Error);
        throw err;
      }
    }
  } else if (config.env === 'development') {
    const filePath = path.resolve('/tmp', params.Key!);
    if (!filePath.startsWith('/tmp')) {
      throw new Error('Invalid file path');
    }
    logger.warn(`S3 is not set, saving file to ${filePath}. This should only be done in development.`);
    const isBuffer = params.Body instanceof Buffer;
    fs.writeFile(
      filePath,
      isBuffer ? new Uint8Array(params.Body as Buffer) : params.Body!.toString('utf8'),
      logger.info,
    );
    return { url: `file://${filePath}` };
  }

  throw new Error('S3 is not configured');
};

export const streamToS3 = (
  params: Options['params'],
  {
    onProgress,
    abortController,
  }: { onProgress?: (progress: Progress) => void; abortController?: AbortController } = {},
) => {
  if (s3) {
    const upload = new Upload({
      client: s3,
      params: { ...params, ChecksumAlgorithm: 'SHA256' },
      abortController,
    });

    if (onProgress) {
      upload.on('httpUploadProgress', onProgress);
    }

    return upload;
  }
};

/**
 * Parse S3 URL to get bucket and key. Throws if the URL is not a valid S3 URL.
 */
export const parseS3Url = (s3Url: string): { bucket: string; key: string } => {
  const parsedUrl = new URL(s3Url);

  if (config.aws.s3.endpoint && FORCE_PATH_STYLE) {
    const pathParts = parsedUrl.pathname.split('/');
    if (pathParts.length < 2) {
      throw new Error(`Invalid S3 URL: ${s3Url}`);
    }

    return {
      bucket: pathParts[1],
      key: decodeURIComponent(pathParts.slice(2).join('/')), // Remove leading slash
    };
  }

  if (!parsedUrl.hostname.endsWith('.amazonaws.com')) {
    throw new Error(`Invalid S3 URL: ${s3Url}`);
  }

  return {
    bucket: parsedUrl.hostname.replace(/\.s3\.[^.]+\.amazonaws\.com$/, ''), // Bucket name is the hostname minus the region, the s3 prefix and aws domain
    key: decodeURIComponent(parsedUrl.pathname.slice(1)), // Remove leading slash
  };
};

/**
 * Whether `parseS3Url` reads back the path exactly as it is written in `s3Url`: no query string or fragment,
 * no dot segments, no encoded or alternative path separators and no control characters. Links built from
 * user-controlled values (e.g. account names in keys) could otherwise resolve to a different key.
 */
export const isUnambiguousS3Url = (s3Url: string): boolean => {
  if (typeof s3Url !== 'string' || /[?#\\]/.test(s3Url)) {
    return false;
  } else if ([...s3Url].some(char => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)) {
    return false; // Control characters (e.g. tabs and newlines are silently removed by `new URL`)
  }

  try {
    parseS3Url(s3Url);
  } catch {
    return false;
  }

  const rawPath = s3Url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '');
  const segments = rawPath.split('/');
  if (/%2f/i.test(rawPath)) {
    return false;
  } else if (segments.slice(0, -1).some(segment => /%5c/i.test(segment))) {
    // `getS3URL` only encodes the last segment, where `%5C` reads back to a literal backslash in the key
    return false;
  }

  return segments.every(segment => !/^(?:\.|%2e){1,2}$/i.test(segment));
};

/**
 * Generate an S3 URL from a bucket and key.
 */
export const getS3URL = (bucket: string, key: string): string => {
  // Only the last part of the key should be encoded
  const keyParts = key.split('/');
  const encodedKeyLastPart = encodeURIComponent(keyParts.pop() || '');
  const fullKey = [...keyParts, encodedKeyLastPart].join('/');

  if (config.aws.s3.endpoint && FORCE_PATH_STYLE) {
    return `${config.aws.s3.endpoint}/${bucket}/${fullKey}`;
  }

  return `https://${bucket}.s3.${config.aws.s3.region}.amazonaws.com/${fullKey}`;
};

export const getFileInfoFromS3 = async (s3Url: string): Promise<HeadObjectOutput> => {
  if (!s3) {
    throw new Error('S3 is not set');
  }

  const { bucket, key } = parseS3Url(s3Url);
  const command = new HeadObjectCommand({ Bucket: bucket, Key: key });
  return s3.send(command) as Promise<HeadObjectOutput>;
};

/**
 * Same as `getFileFromS3`, but also returns the object's user-defined metadata (keys are lowercased by S3).
 */
export const getFileWithMetadataFromS3 = async (
  s3Url: string,
): Promise<{ body: Buffer; metadata: Record<string, string> }> => {
  if (!s3) {
    throw new Error('S3 is not set');
  }

  const { bucket, key } = parseS3Url(s3Url);
  const command = new GetObjectCommand({ Bucket: bucket, Key: key });
  const data = await s3.send(command);
  const body = await data.Body?.transformToByteArray();
  if (!body) {
    throw new Error('Failed to get file from S3');
  }

  return { body: Buffer.from(body), metadata: data.Metadata || {} };
};

export const getFileFromS3 = async (s3Url: string): Promise<Buffer> => {
  const { body } = await getFileWithMetadataFromS3(s3Url);
  return body;
};

/**
 * A wrapper around S3.listObjectsV2 that handles pagination to get more than 1000 files.
 */
export const listFilesInS3 = async (
  bucket: string,
  keyPrefix = undefined,
): Promise<ListObjectsV2Output['Contents']> => {
  if (!s3) {
    throw new Error('S3 is not set');
  }

  const allObjects: ListObjectsV2Output['Contents'] = [];
  let continuationToken: string | undefined;
  do {
    logger.debug(
      `Fetching S3 objects for bucket ${bucket} ${
        continuationToken ? `with continuation token ${continuationToken}` : ''
      }`,
    );

    const command = new ListObjectsV2Command({
      Bucket: bucket,
      ContinuationToken: continuationToken,
      Prefix: keyPrefix,
    });
    const data = (await s3.send(command)) as ListObjectsV2Output;
    allObjects.push(...(data.Contents || []));
    continuationToken = data.NextContinuationToken;
  } while (continuationToken);

  return allObjects;
};

export const copyFileInS3 = async (
  s3Url: string,
  newKey: string,
  params: Omit<CopyObjectRequest, 'Bucket' | 'CopySource' | 'Key'> = {},
) => {
  if (!s3) {
    throw new Error('S3 is not set');
  }

  const { bucket, key } = parseS3Url(s3Url);
  logger.debug(`Copying S3 file ${s3Url} (${key}) to ${newKey}`);

  try {
    return s3.send(
      new CopyObjectCommand({
        MetadataDirective: 'COPY',
        Bucket: bucket,
        CopySource: `${bucket}/${encodeURIComponent(key)}`,
        Key: newKey,
        ...params,
      }),
    );
  } catch (e) {
    logger.error(`Error copying S3 file ${s3Url} (${key}) to ${newKey}:`, e);
    throw e;
  }
};

/**
 * Move S3 file to a new key, within the same bucket.
 */
export const moveFileInS3 = async (
  s3Url: string,
  newKey: string,
  params: Omit<CopyObjectRequest, 'Bucket' | 'CopySource' | 'Key'> = {},
): Promise<void> => {
  if (!s3) {
    throw new Error('S3 is not set');
  }

  const { bucket, key } = parseS3Url(s3Url);
  logger.debug(`Moving S3 file ${s3Url} (${key}) to ${newKey}`);

  // Unfortunately, s3 has no `moveObject` method, so we have to copy and delete. See https://docs.aws.amazon.com/sdk-for-java/v1/developer-guide/examples-s3-objects.html#copy-object
  try {
    // Copy
    await s3.send(
      new CopyObjectCommand({
        MetadataDirective: 'COPY',
        Bucket: bucket,
        CopySource: `${bucket}/${encodeURIComponent(key)}`,
        Key: newKey,
        ...params,
      }),
    );

    // Delete old file
    await s3.send(
      new DeleteObjectCommand({
        Bucket: bucket,
        Key: key,
      }),
    );
  } catch (e) {
    logger.error(`Error moving S3 file ${s3Url} (${key}) to ${newKey}:`, e);
    throw e;
  }
};

// To differentiate between files that were deleted and files that were never recorded in the DB
type TrashType = 'deleted' | 'neverRecorded';

/**
 * Until we're confident permanently deleting files from S3, we'll just move them to a trash folder.
 */
export const trashFileFromS3 = async (s3Url: string, trashType: TrashType): Promise<void> => {
  const { key } = parseS3Url(s3Url);
  const trashKey = `${S3_TRASH_PREFIX}${trashType}/${key}`;
  return moveFileInS3(s3Url, trashKey, { StorageClass: 'GLACIER' });
};

/**
 * Restore the file from the trash folder to its original location.
 * Remember to specify the `ACL` to `public-read` if you want the file to be public.
 */
export const restoreFileFromS3Trash = (s3Url: string, trashType: TrashType, acl?: ObjectCannedACL): Promise<void> => {
  const { key } = parseS3Url(s3Url);
  const originalKey = key.replace(new RegExp(`^${S3_TRASH_PREFIX}${trashType}/`), '');
  return moveFileInS3(s3Url, originalKey, { StorageClass: 'STANDARD', ACL: acl });
};

/**
 * WARNING: This will permanently delete the file from S3. Use `trashFileFromS3` instead if
 * you want to move the file to a trash folder.
 */
export const permanentlyDeleteFileFromS3 = async (bucket: string, key: string): Promise<DeleteObjectOutput> => {
  if (!s3) {
    throw new Error('S3 is not set');
  }

  try {
    return s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  } catch (e) {
    logger.error(`Error deleting S3 file ${key}:`, e);
    throw e;
  }
};

export const checkBucketExists = async (bucket: string): Promise<boolean> => {
  if (!s3) {
    throw new Error('S3 is not set');
  }
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
    return true;
  } catch {
    return false;
  }
};

export const createBucket = async (bucket: string): Promise<void> => {
  if (!s3) {
    throw new Error('S3 is not set');
  }
  try {
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));
  } catch (e) {
    logger.error(`Error creating bucket ${bucket}:`, e);
    throw e;
  }
};

/** The CORS rules of a bucket; none when it has no CORS configuration. */
const getBucketCorsRules = async (bucket: string): Promise<CORSRule[]> => {
  try {
    const { CORSRules } = await s3.send(new GetBucketCorsCommand({ Bucket: bucket }));
    return CORSRules || [];
  } catch (e) {
    if (
      (e as Error)?.name === 'NoSuchCORSConfiguration' ||
      (e as { Code?: string })?.Code === 'NoSuchCORSConfiguration'
    ) {
      return [];
    }
    throw e;
  }
};

/** True when a rule already lets `origin` read objects (GET and HEAD). */
const corsRuleAllowsRead = (rule: CORSRule, origin: string): boolean =>
  (rule.AllowedOrigins || []).some(allowed => allowed === '*' || allowed === origin) &&
  ['GET', 'HEAD'].every(method => (rule.AllowedMethods || []).includes(method));

/**
 * Like the production uploads bucket, let the website read stored files from the browser (the PDF
 * viewer fetches attachments). Adds the rule only when no existing rule already allows it, and keeps
 * every other rule a developer may have set on the bucket.
 */
const ensureBucketReadableFromWebsite = async (bucket: string): Promise<void> => {
  const origin = config.host.website;
  const rules = await getBucketCorsRules(bucket);
  if (rules.some(rule => corsRuleAllowsRead(rule, origin))) {
    return;
  }

  logger.info(`Letting ${origin} read files from bucket ${bucket} (CORS)...`);
  const websiteRule = {
    AllowedOrigins: [origin],
    AllowedMethods: ['GET', 'HEAD'],
    AllowedHeaders: ['*'],
    MaxAgeSeconds: 3600,
  };
  await s3.send(
    new PutBucketCorsCommand({ Bucket: bucket, CORSConfiguration: { CORSRules: [...rules, websiteRule] } }),
  );
};

/**
 * This function initializes the S3 buckets for non-production environments.
 */
export const dangerouslyInitNonProductionBuckets = async ({
  dropExisting = false,
}: { dropExisting?: boolean } = {}) => {
  const buckets = [
    { name: config.aws.s3.bucket, policy: s3BucketNonProductionPolicy, readableFromWebsite: true },
    { name: config.taxForms.aws.s3.bucket, policy: s3TaxFormsBucketNonProductionPolicy, readableFromWebsite: false },
  ];

  for (const bucket of buckets) {
    const bucketExists = await checkBucketExists(bucket.name);
    if (dropExisting && bucketExists) {
      logger.info(`Bucket ${bucket.name} already exists, dropping...`);
      await s3.send(new DeleteBucketCommand({ Bucket: bucket.name }));
    }

    if (bucketExists && !dropExisting) {
      logger.info(`Bucket ${bucket.name} already exists`);
    } else {
      logger.info(`Creating bucket ${bucket.name}...`);
      await createBucket(bucket.name);
      await s3.send(new PutBucketPolicyCommand({ Bucket: bucket.name, Policy: bucket.policy }));
    }

    // Existing buckets too, so the rule reaches buckets created before it existed.
    if (bucket.readableFromWebsite) {
      await ensureBucketReadableFromWebsite(bucket.name);
    }
  }
};

export const checkS3Configured = (): boolean => Boolean(s3);

const s3TaxFormsBucketNonProductionPolicy = `
{
    "ID": "Policy1445855025726",
    "Version": "2012-10-17",
    "Statement": [
        {
            "Effect": "Deny",
            "Principal": {
                "AWS": [
                    "*"
                ]
            },
            "Action": [
              "s3:GetObject",
              "s3:ListBucket",
              "s3:PutObject"
            ],
            "Resource": [
                "arn:aws:s3:::*"
            ],
            "Condition": {
                "StringNotEquals": {
                    "aws:username": [
                        "user"
                    ]
                }
            }
        }
    ]
}
`;

const s3BucketNonProductionPolicy = `
{
    "ID": "Policy1445855025726",
    "Version": "2012-10-17",
    "Statement": [
        {
            "Effect": "Deny",
            "Principal": {
                "AWS": [
                    "*"
                ]
            },
            "Action": [
                "s3:GetObject"
            ],
            "Resource": [
                "arn:aws:s3:::*/expense-attached-file/*",
                "arn:aws:s3:::*/expense-invoice/*",
                "arn:aws:s3:::*/expense-item/*"
            ],
            "Condition": {
                "StringNotEquals": {
                    "aws:username": [
                        "user"
                    ]
                }
            }
        },
        {
            "Effect": "Allow",
            "Principal": {
                "AWS": [
                    "*"
                ]
            },
            "Action": [
                "s3:GetBucketLocation",
                "s3:ListBucket",
                "s3:ListBucketMultipartUploads"
            ],
            "Resource": [
                "arn:aws:s3:::*"
            ]
        },
        {
            "Effect": "Allow",
            "Principal": {
                "AWS": [
                    "*"
                ]
            },
            "Action": [
                "s3:AbortMultipartUpload",
                "s3:DeleteObject",
                "s3:GetObject",
                "s3:ListMultipartUploadParts",
                "s3:PutObject"
            ],
            "Resource": [
                "arn:aws:s3:::*/*"
            ]
        }
    ]
}
`;

export default s3;
