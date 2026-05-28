/**
 * Loan Export Download Lambda
 *
 * GET /loans/{loanNumber}/export-download
 *
 * Returns a short-lived presigned S3 URL the LWC can hand to the browser
 * to trigger a direct download — bypassing the Apex 6 MB heap limit
 * and avoiding double-hop latency for multi-MB ULAD files.
 *
 * The presigned URL embeds Content-Disposition so S3 returns the file
 * with a proper filename and the browser shows a Save dialog.
 */

import { S3Client, GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const s3 = new S3Client({});
const PRESIGN_TTL_SECONDS = parseInt(process.env.PRESIGN_TTL_SECONDS || '300', 10); // 5 min default

function jsonResponse(statusCode, payload) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': process.env.ALLOWED_ORIGIN || '*',
      'Access-Control-Allow-Methods': 'GET,OPTIONS',
      'Cache-Control': 'no-store'
    },
    body: JSON.stringify(payload)
  };
}

async function tryHead(bucket, key) {
  try {
    const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return head;
  } catch {
    return null;
  }
}

export const handler = async (event) => {
  const method = event?.requestContext?.http?.method || event?.httpMethod || 'GET';

  if (method === 'OPTIONS') {
    return jsonResponse(204, {});
  }

  const loanNumber = event?.pathParameters?.loanNumber
    || event?.queryStringParameters?.loanNumber
    || null;

  if (!loanNumber) {
    return jsonResponse(400, { success: false, message: 'loanNumber is required' });
  }

  const bucket = process.env.S3_BUCKET || 'nexa-uwm-loan-exports';
  const xmlKey  = `exports/${loanNumber}/latest.xml`;
  const jsonKey = `exports/${loanNumber}/latest.json`;

  try {
    // Probe XML first, fall back to JSON
    let head = await tryHead(bucket, xmlKey);
    let key = xmlKey;
    let format = 'xml';
    let contentType = 'application/xml';

    if (!head) {
      head = await tryHead(bucket, jsonKey);
      if (head) {
        key = jsonKey;
        format = 'json';
        contentType = 'application/json';
      }
    }

    if (!head) {
      return jsonResponse(404, {
        success: false,
        message: `No export found for loan ${loanNumber}. UWM has not pushed an export yet.`,
        loanNumber
      });
    }

    const filename = `ulad_${loanNumber}.${format}`;

    // Build the GET command with response-header overrides — these get
    // baked into the presigned URL and S3 honors them at fetch time.
    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      ResponseContentDisposition: `attachment; filename="${filename}"`,
      ResponseContentType: contentType
    });

    const downloadUrl = await getSignedUrl(s3, command, { expiresIn: PRESIGN_TTL_SECONDS });

    return jsonResponse(200, {
      success: true,
      loanNumber,
      format,
      filename,
      sizeBytes: head.ContentLength || null,
      contentType,
      downloadUrl,
      expiresInSeconds: PRESIGN_TTL_SECONDS,
      metadata: head.Metadata || {}
    });
  } catch (err) {
    return jsonResponse(500, {
      success: false,
      message: 'Failed to generate download link: ' + err.message,
      loanNumber
    });
  }
};
