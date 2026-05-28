/**
 * lib/s3.js  —  S3 presigned URL helpers
 */

'use strict';

const { S3Client, GetObjectCommand, PutObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const s3 = new S3Client({ region: process.env.AWS_REGION || 'us-east-1' });

/**
 * Returns a presigned PUT URL the browser uses to upload directly to S3.
 * Content-Type is locked in at signing time so clients can't swap file types.
 */
async function getPresignedPutUrl({ bucket, key, mimeType, expiresIn = 300, metadata = {} }) {
  const command = new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    ContentType: mimeType,
    Metadata: metadata,
    ServerSideEncryption: 'AES256',
  });
  return getSignedUrl(s3, command, { expiresIn });
}

/**
 * Returns a presigned GET URL for viewing/downloading a stored document.
 * Content-Disposition is set so the browser prompts a download with the
 * original filename rather than rendering a raw S3 URL.
 */
async function getPresignedGetUrl({ bucket, key, expiresIn = 300, fileName }) {
  const disposition = fileName
    ? `attachment; filename="${encodeURIComponent(fileName)}"`
    : 'attachment';

  const command = new GetObjectCommand({
    Bucket: bucket,
    Key: key,
    ResponseContentDisposition: disposition,
    ResponseContentType: 'application/pdf',
  });
  return getSignedUrl(s3, command, { expiresIn });
}

module.exports = { getPresignedPutUrl, getPresignedGetUrl };
