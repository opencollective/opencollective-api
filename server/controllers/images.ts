import config from 'config';
import type { NextFunction, Request, Response } from 'express';

import { SUPPORTED_FILE_KINDS } from '../constants/file-kind';
import s3 from '../lib/awsS3';
import errors from '../lib/errors';
import logger from '../lib/logger';
import UploadedFile, { SUPPORTED_FILE_TYPES } from '../models/UploadedFile';
import { MulterFile } from '../types/Multer';

// Use a 2 minutes timeout for image upload requests as the default 25 seconds
// often leads to failing requests.
const IMAGE_UPLOAD_TIMEOUT = 2 * 60 * 1000;

export default async function uploadImage(req: Request & { file?: MulterFile }, res: Response, next: NextFunction) {
  if (!req.remoteUser) {
    return next(new errors.Unauthorized('You need to be logged in to upload a file'));
  }

  // We keep all the validations below even though `uploadFileToS3` already does some of them
  // because multiple tests (both E2E and unit tests) rely on it.
  const { kind, fileName } = req.body;
  if (!kind) {
    return next(
      new errors.ValidationFailed('missing_required', {
        kind: 'Kind field is required and missing',
      }),
    );
  }

  if (!SUPPORTED_FILE_KINDS.includes(kind)) {
    const message = `Kind should be one of: ${SUPPORTED_FILE_KINDS.join(', ')}`;
    return next(new errors.ValidationFailed('INVALID_FILE_KIND', { kind: message }, message));
  }

  // Required fields
  const file: MulterFile | undefined = req.file;
  if (!file) {
    return next(
      new errors.ValidationFailed('missing_required', {
        file: 'File field is required and missing',
      }),
    );
  }

  // Validate file
  if (!UploadedFile.isSupportedMimeType(file.mimetype)) {
    const message = `Mimetype of the file should be one of: ${SUPPORTED_FILE_TYPES.join(', ')}`;
    return next(new errors.ValidationFailed('INVALID_FILE_MIME_TYPE', { file: message }, message));
  }

  if (file.size > 1024 * 1024 * 10) {
    const message = 'Filesize cannot exceed 10MB';
    return next(
      new errors.ValidationFailed('INVALID_FILE_SIZE_TOO_BIG', { file: message }, message, {
        fileSize: file.size,
        max: '10MB',
      }),
    );
  }

  if (!s3) {
    if (config.env !== 'production') {
      logger.error(
        'S3 service object not initialized. In dev or test environments, use the local S3 server (see docs/s3.md).',
      );
    }

    return next(new errors.ServerError('File uploads are currently disabled'));
  }

  // Rate limit
  const rateLimit = UploadedFile.getUploadRateLimiter(req.remoteUser);
  if (!(await rateLimit.registerCall())) {
    throw new errors.TooManyRequests(
      'You have reached the limit for uploading files. Please try again in an hour or contact support.',
    );
  }

  // Trigger the upload
  req.setTimeout(IMAGE_UPLOAD_TIMEOUT);
  try {
    const uploadedFile = await UploadedFile.upload(file, kind, req.remoteUser, { fileName });
    res.send({ status: 200, url: uploadedFile.url });
  } catch (err) {
    next(new errors.ServerError(`Error: ${err}`));
  }
}
