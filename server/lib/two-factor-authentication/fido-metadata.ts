import crypto from 'crypto';

import { Mutex } from 'async-mutex';
import jwt from 'jsonwebtoken';
import { keyBy } from 'lodash';
import moment from 'moment';

import logger from '../logger';
import { reportErrorToSentry } from '../sentry';

import sourceCachedMetadata from './cached-metadata.json';

type Metadata = {
  nextUpdate: string;
  entries: MetadataEntry[];
};

export type MetadataEntry = {
  aaguid?: string;
  metadataStatement?: MetadataStatement;
  statusReports: {
    status: string;
  }[];
};

type MetadataStatement = {
  description?: string;
  icon?: string;
};

const mutex = new Mutex();
let cachedMetadata: Metadata = sourceCachedMetadata;
let nextUpdate = cachedMetadata.nextUpdate;

/** After a failed download, wait this long before trying again (the cached metadata keeps being used meanwhile) */
const DOWNLOAD_RETRY_DELAY_MS = 60 * 60 * 1000;
let nextDownloadAttemptAt = 0;

/** The MDS server could not be reached or refused the request (e.g. `429 Too Many Requests`): transient, not a bug */
class FidoMetadataDownloadError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'FidoMetadataDownloadError';
  }
}
let cachedEntriesByAaguid: Record<string, MetadataEntry> = cachedMetadata.entries.reduce(
  (acc, current) => {
    if (!current.aaguid) {
      return acc;
    }

    return {
      ...acc,
      [current.aaguid]: {
        ...current,
      },
    };
  },
  {} as Record<string, MetadataEntry>,
);

/**
 * Returns the FIDO metadata from the FIDO Alliance Metadata Service (MDS)
 * by downloading the MDS JWT and verifying the payload with the attached certificate signed by FIDO.
 *
 * https://fidoalliance.org/metadata/
 * @returns An updated fido authenticator metadata.
 */
export async function downloadFidoMetadata(): Promise<Metadata> {
  const fidoAlianceMetadataUrl = 'https://mds3.fidoalliance.org';

  let text: string;
  try {
    // The timeout signal also covers reading the body, so `response.text()` must stay inside this try
    const response = await fetch(fidoAlianceMetadataUrl, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) {
      throw new FidoMetadataDownloadError(
        `Failed to download FIDO metadata: ${response.status} ${response.statusText}`,
      );
    }
    text = await response.text();
  } catch (e) {
    if (e instanceof FidoMetadataDownloadError) {
      throw e;
    }
    throw new FidoMetadataDownloadError(`Failed to download FIDO metadata: ${(e as Error).message}`, { cause: e });
  }

  // Throws below if the metadata is not a valid JWT, as before
  const decodedMetadataJwt = jwt.decode(text, { complete: true })!;
  const certs = (
    typeof decodedMetadataJwt.header.x5c === 'string' ? [decodedMetadataJwt.header.x5c] : decodedMetadataJwt.header.x5c
  )!
    .map(base64Pem => new crypto.X509Certificate(new Uint8Array(Buffer.from(base64Pem, 'base64'))))
    .join('\n');

  return jwt.verify(text, certs) as Metadata;
}

export async function updateCachedFidoMetadata() {
  try {
    return await mutex.runExclusive(async () => {
      if (moment().format('YYYY-MM-DD') <= nextUpdate || Date.now() < nextDownloadAttemptAt) {
        return cachedMetadata;
      }

      // Set before downloading so that a failure does not trigger a new download on every call
      nextDownloadAttemptAt = Date.now() + DOWNLOAD_RETRY_DELAY_MS;
      const newMetadata = await downloadFidoMetadata();
      nextUpdate = newMetadata.nextUpdate;
      cachedEntriesByAaguid = keyBy(
        newMetadata.entries.filter(e => e.aaguid),
        'aaguid',
      );

      cachedMetadata = newMetadata;
    });
  } catch (e) {
    if (e instanceof FidoMetadataDownloadError) {
      // The cached metadata stays in use and the download is retried later: nothing actionable (OC-API-6GN)
      logger.warn(e.message);
    } else {
      reportErrorToSentry(e as Error);
    }
  }
}

export async function getFidoMetadata(aaguid: string) {
  await updateCachedFidoMetadata();
  return cachedEntriesByAaguid[aaguid];
}
