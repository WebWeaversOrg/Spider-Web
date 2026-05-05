/**
 * UWM Loan Export Webhook Receiver
 *
 * Receives ULAD XML pushes from UWM on every loan status change.
 * Validates X-API-KEY, extracts MISMO 3.4 metadata, stores XML in S3,
 * and syncs metadata to Salesforce.
 *
 * MISMO 3.4 elements extracted (per V1 doc):
 *   - LoanIdentifier
 *   - LoanStatusIdentifier
 *   - ProductName
 *   - LockStatusType
 *   - LockDurationDaysCount
 *
 * S3 key pattern: exports/{loanNumber}/ulad_{loanNumber}_{timestamp}.xml
 * Latest pointer: exports/{loanNumber}/latest.xml
 */

import crypto from 'node:crypto';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { DynamoDBClient, QueryCommand } from '@aws-sdk/client-dynamodb';
import {
  SecretsManagerClient,
  GetSecretValueCommand
} from '@aws-sdk/client-secrets-manager';

const s3 = new S3Client({});
const secretsClient = new SecretsManagerClient({});
const ddbClient = new DynamoDBClient({});

/* ─── Salesforce OAuth cache ────────────────────────────────── */
const orgCredsCache = new Map();
let cachedSfToken = null;
let cachedSfTokenExpiry = 0;

/* ─── Helpers ───────────────────────────────────────────────── */

function toBool(v, d = false) {
  if (v == null || v === '') return d;
  return ['true', '1', 'yes'].includes(String(v).trim().toLowerCase());
}

function secureEquals(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function jsonResponse(statusCode, payload) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': process.env.ALLOWED_ORIGIN || '*',
      'Access-Control-Allow-Methods': 'POST,OPTIONS',
      'Cache-Control': 'no-store'
    },
    body: JSON.stringify(payload)
  };
}

function getRawBody(event) {
  if (!event?.body) return '';
  if (event.isBase64Encoded) return Buffer.from(event.body, 'base64').toString('utf8');
  return typeof event.body === 'string' ? event.body : JSON.stringify(event.body);
}

function normalizeHeaders(headers = {}) {
  return Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
  );
}

/**
 * Extract a simple XML element value via regex.
 * Works for flat elements like <LoanIdentifier>12345</LoanIdentifier>.
 */
function xmlVal(xml, tag) {
  const re = new RegExp(`<${tag}[^>]*>([^<]+)</${tag}>`, 'i');
  const m = xml.match(re);
  return m ? m[1].trim() : null;
}

/**
 * Extract all MISMO 3.4 metadata from the ULAD XML per V1 doc.
 */
function extractMismoMetadata(xml) {
  return {
    loanNumber:         xmlVal(xml, 'LoanIdentifier'),
    loanStatus:         xmlVal(xml, 'LoanStatusIdentifier'),
    productName:        xmlVal(xml, 'ProductName'),
    lockStatusType:     xmlVal(xml, 'LockStatusType'),
    lockDurationDays:   xmlVal(xml, 'LockDurationDaysCount')
  };
}

/* ─── Salesforce Forwarder (multi-org ESM version) ─────────────── */

async function lookupOriginatingSfOrg(loanNumber, tableName, indexName) {
  if (!loanNumber || !tableName || !indexName) return null;
  try {
    const result = await ddbClient.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: indexName,
        KeyConditionExpression: "loanNumber = :ln",
        ExpressionAttributeValues: { ":ln": { S: String(loanNumber) }
        },
        Limit: 1
      })
    );
    const item = result?.Items?.[0];
    if (!item) return null;
    return {
      instanceUrl: item.salesforceInstanceUrl?.S || null,
      orgId: item.salesforceOrgId?.S || null,
      correlationId: item.correlationId?.S || null
    };
  } catch (err) {
    console.error("lookupOriginatingSfOrg failed", { loanNumber, error: err?.message });
    return null;
  }
}

async function getOrgSalesforceCreds(orgId, env) {
  if (!orgId) return null;
  if (orgCredsCache.has(orgId)) return orgCredsCache.get(orgId);
  const template = env.ORG_CREDS_SECRET_TEMPLATE || "salesforce/{orgId}/outbound";
  const secretId = template.replace("{orgId}", orgId);
  try {
    const res = await secretsClient.send(new GetSecretValueCommand({ SecretId: secretId }));
    const parsed = JSON.parse(res.SecretString || "{}");
    const creds = {
      baseUrl: parsed.base_url?.replace(/\/+$/, ''),
      tokenUrl: parsed.token_url,
      clientId: parsed.client_id,
      clientSecret: parsed.client_secret,
      source: secretId
    };
    if (!creds.clientId || !creds.clientSecret) return null;
    orgCredsCache.set(orgId, creds);
    return creds;
  } catch (err) {
    if (err?.name === "ResourceNotFoundException") {
      orgCredsCache.set(orgId, null);
      return null;
    }
    console.error("getOrgSalesforceCreds failed", { orgId, secretId, error: err?.message });
    return null;
  }
}

async function getSfCredentials(orgId, env) {
  if (orgId) {
    const orgCreds = await getOrgSalesforceCreds(orgId, env);
    if (orgCreds) return orgCreds;
  }
  // Fallback to legacy secret
  const now = Date.now();
  if (orgCredsCache.has('legacy') && now < (orgCredsCache.get('legacy-expiry') || 0)) {
    return orgCredsCache.get('legacy');
  }
  const secretName = process.env.SF_OUTBOUND_SECRET_NAME || 'salesforce/stage/outbound';
  const result = await secretsClient.send(new GetSecretValueCommand({ SecretId: secretName }));
  if (!result.SecretString) throw new Error('SF outbound secret is empty');
  const p = JSON.parse(result.SecretString);
  const creds = {
    baseUrl: p.base_url?.replace(/\/+$/, ''),
    tokenUrl: p.token_url,
    clientId: p.client_id,
    clientSecret: p.client_secret
  };
  orgCredsCache.set('legacy', creds);
  orgCredsCache.set('legacy-expiry', now + 300000);
  return creds;
}

async function getSfToken(creds) {
  const now = Date.now();
  if (cachedSfToken && now < cachedSfTokenExpiry) return cachedSfToken;

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: creds.clientId,
    client_secret: creds.clientSecret
  });

  const res = await fetch(creds.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(15000)
  });

  const text = await res.text();
  if (!res.ok) throw new Error(`SF OAuth failed (${res.status}): ${text.slice(0, 500)}`);
  const json = JSON.parse(text);
  if (!json.access_token) throw new Error('SF OAuth missing access_token');

  cachedSfToken = json.access_token;
  cachedSfTokenExpiry = now + (Math.max((json.expires_in || 7200) - 60, 30) * 1000);
  return cachedSfToken;
}

async function forwardToSalesforce(restPath, payload, correlationId, orgId, env) {
  if (process.env.SF_FORWARDING_ENABLED === 'false') {
    return { success: true, skipped: true };
  }

  const creds = await getSfCredentials(orgId, env);
  let token = await getSfToken(creds);
  const url = `${creds.baseUrl}/services/apexrest${restPath}`;

  console.log(`[${correlationId}] Forwarding to Salesforce`, { 
    url, 
    payloadKeys: Object.keys(payload),
    orgId: orgId || 'fallback',
    credsSource: creds.source || 'legacy'
  });

  let res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000)
  });

  // Retry once on 401
  if (res.status === 401) {
    console.warn(`[${correlationId}] SF 401 — retrying with fresh token`);
    cachedSfToken = null;
    cachedSfTokenExpiry = 0;
    token = await getSfToken(creds);
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });
  }

  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }

  if (res.ok) {
    console.log(`[${correlationId}] SF sync succeeded`, { statusCode: res.status, recordId: body?.recordId });
  } else {
    console.error(`[${correlationId}] SF sync failed`, { statusCode: res.status, body: typeof body === 'string' ? body.slice(0, 500) : body });
  }

  return { success: res.ok, statusCode: res.status, body, skipped: false };
}

/* ─── Main Handler ──────────────────────────────────────────── */

export const handler = async (event) => {
  const correlationId = `cid-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const method = event?.requestContext?.http?.method || event?.httpMethod || 'UNKNOWN';
  const headers = normalizeHeaders(event?.headers || {});

  if (method === 'OPTIONS') return jsonResponse(204, {});
  if (method !== 'POST') return jsonResponse(405, { success: false, correlationId, message: 'Method not allowed' });

  // Validate API key
  const apiKey = process.env.WEBHOOK_API_KEY || '';
  const headerName = (process.env.API_KEY_HEADER_NAME || 'x-api-key').toLowerCase();
  const provided = headers[headerName] || '';

  if (toBool(process.env.REQUIRE_API_KEY, true)) {
    if (!apiKey || !secureEquals(provided, apiKey)) {
      console.warn(`[${correlationId}] Unauthorized webhook`);
      return jsonResponse(401, { success: false, correlationId, message: 'Unauthorized' });
    }
  }

  const rawBody = getRawBody(event);
  const rawBodyBytes = Buffer.byteLength(rawBody, 'utf8');

  const MAX_BODY_BYTES = parseInt(process.env.MAX_BODY_BYTES || (10 * 1024 * 1024), 10);
  if (rawBodyBytes > MAX_BODY_BYTES) {
    console.warn(`[${correlationId}] Body too large`, { rawBodyBytes, MAX_BODY_BYTES });
    return jsonResponse(413, { success: false, correlationId, message: `Body exceeds ${MAX_BODY_BYTES} bytes`, rawBodyBytes });
  }

  // Parse body — supports three shapes:
  //   1. CloudEvents envelope (UWM production shape):
  //      { specversion, source, type: "com.uwm.LoanExported",
  //        data: "{\"LoanNumber\":\"...\",\"LoanFileUrl\":\"https://...blob.core.windows.net/...?sv=...&sig=...\"}" }
  //      → `data` is a JSON STRING; parse it, extract LoanNumber + LoanFileUrl,
  //        then fetch the pre-signed Azure blob URL for the real XML.
  //   2. Flat JSON with inline XML (legacy/test):
  //      { LoanNumber, XmlContent: "<?xml..." }
  //   3. Raw XML body (legacy test path).
  let xmlContent = null;
  let jsonMetadata = {};
  let loanFileUrl = null;

  try {
    const parsed = JSON.parse(rawBody);

    const looksLikeCloudEvent =
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.specversion === 'string' &&
      typeof parsed.type === 'string' &&
      'data' in parsed;

    if (looksLikeCloudEvent) {
      let ceData = parsed.data;
      if (typeof ceData === 'string') {
        try { ceData = JSON.parse(ceData); } catch { /* not JSON */ }
      }
      if (ceData && typeof ceData === 'object') {
        jsonMetadata.loanNumber =
          ceData.LoanNumber || ceData.loanNumber || ceData.LoanId || null;
        loanFileUrl = ceData.LoanFileUrl || ceData.loanFileUrl || null;
        if (typeof ceData.XmlContent === 'string') xmlContent = ceData.XmlContent;
      }
      console.log(`[${correlationId}] CloudEvents envelope detected`, {
        id: parsed.id,
        type: parsed.type,
        source: parsed.source,
        loanNumber: jsonMetadata.loanNumber,
        hasLoanFileUrl: !!loanFileUrl
      });
    } else {
      xmlContent = parsed.XmlContent || parsed.xmlContent || parsed.UladXml || parsed.uladXml || null;
      if (!xmlContent && typeof parsed.data === 'string' && parsed.data.trimStart().startsWith('<?xml')) {
        xmlContent = parsed.data;
      }
      jsonMetadata = {
        loanNumber: parsed.LoanNumber || parsed.loanNumber || parsed.LoanId || null,
        loanStatus: parsed.LoanStatus || parsed.loanStatus || null,
        message: parsed.Message || parsed.message || null
      };
      if (!xmlContent) {
        for (const [, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v.trimStart().startsWith('<?xml')) { xmlContent = v; break; }
        }
      }
    }
  } catch {
    if (rawBody.trimStart().startsWith('<?xml') || rawBody.trimStart().startsWith('<MESSAGE')) {
      xmlContent = rawBody;
    }
  }

  // ── Best-effort XML fetch. Only reached when UWM sent a CloudEvents
  //    envelope with a LoanFileUrl (legacy / pre-release shape). The V1
  //    production spec (Dec 2025) sends raw XML in the body, so most real
  //    webhooks skip this block entirely.
  let xmlFetchStatus = xmlContent ? 'inline' : (loanFileUrl ? null : 'absent');
  let xmlFetchError = null;
  if (!xmlContent && loanFileUrl) {
    try {
      console.log(`[${correlationId}] Fetching ULAD XML`, {
        host: new URL(loanFileUrl).host
      });
      const fetchStart = Date.now();
      const xmlRes = await fetch(loanFileUrl, { method: 'GET' });
      const fetchMs = Date.now() - fetchStart;
      if (!xmlRes.ok) {
        const errText = (await xmlRes.text()).slice(0, 500);
        console.error(`[${correlationId}] LoanFileUrl fetch failed (non-fatal)`, {
          status: xmlRes.status, fetchMs, error: errText
        });
        xmlFetchStatus = `fetch_http_${xmlRes.status}`;
        xmlFetchError = `Azure returned ${xmlRes.status}: ${errText.slice(0, 200)}`;
      } else {
        xmlContent = await xmlRes.text();
        xmlFetchStatus = 'fetched';
        console.log(`[${correlationId}] ULAD XML fetched`, {
          fetchMs, sizeBytes: Buffer.byteLength(xmlContent, 'utf8')
        });
      }
    } catch (fetchErr) {
      console.error(`[${correlationId}] LoanFileUrl fetch exception (non-fatal)`, {
        error: fetchErr.message
      });
      xmlFetchStatus = 'fetch_exception';
      xmlFetchError = fetchErr.message;
    }
  }

  // Extract MISMO 3.4 metadata from the XML body (per V1 spec Dec 2025).
  // This is the primary loan-number source — `<LoanIdentifier>` in the ULAD.
  const mismo = xmlContent ? extractMismoMetadata(xmlContent) : {};

  // Resolve loan number from ALL possible sources, in priority order:
  //   1. MISMO `<LoanIdentifier>` (V1 spec — raw XML body)
  //   2. CloudEvents envelope `data.LoanNumber` (pre-release / dev shape)
  //   3. Path or query string fallback (ad-hoc integrations)
  const loanNumber = mismo.loanNumber
    || jsonMetadata.loanNumber
    || event?.pathParameters?.loanNumber
    || event?.queryStringParameters?.loanNumber
    || null;

  if (!loanNumber) {
    console.warn(`[${correlationId}] No loan number found in any source`, {
      hasXml: !!xmlContent,
      hasJsonEnvelope: !!jsonMetadata.loanNumber,
      hasLoanFileUrl: !!loanFileUrl,
      xmlFetchStatus
    });
    return jsonResponse(400, {
      success: false, correlationId,
      message: 'Could not determine loan number from ULAD XML or envelope'
    });
  }

  if (!/^\d{6,}$/.test(loanNumber)) {
    return jsonResponse(400, {
      success: false, correlationId,
      message: 'loanNumber must be numeric, 6+ digits',
      loanNumber
    });
  }

  const loanStatus    = mismo.loanStatus    || jsonMetadata.loanStatus || null;
  const productName   = mismo.productName   || null;
  const lockStatus    = mismo.lockStatusType || null;
  const lockDuration  = mismo.lockDurationDays || null;

  console.log(`[${correlationId}] Loan export webhook received`, {
    loanNumber,
    loanStatus,
    productName,
    lockStatus,
    lockDuration,
    hasXml: !!xmlContent,
    rawBodyBytes
  });

  // ── S3 store (best-effort). Writes whatever we have — ULAD XML when
  //    fetch succeeded, or the original CloudEvents envelope as an audit
  //    record when it didn't. UWM still gets 200 either way.
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const bucket = process.env.S3_BUCKET || 'nexa-uwm-loan-exports';
  const contentToStore = xmlContent || rawBody;
  const ext = xmlContent ? 'xml' : 'json';
  const versionedKey = `exports/${loanNumber}/ulad_${loanNumber}_${timestamp}.${ext}`;
  const latestKey = `exports/${loanNumber}/latest.${ext}`;

  let s3Stored = false;
  let s3Error = null;
  try {
    const metadata = {
      'loan-number': loanNumber,
      'correlation-id': correlationId,
      'received-at': new Date().toISOString(),
      'xml-status': xmlFetchStatus || 'unknown',
      ...(loanStatus ? { 'loan-status': loanStatus } : {}),
      ...(productName ? { 'product-name': productName } : {}),
      ...(lockStatus ? { 'lock-status': lockStatus } : {})
    };

    await Promise.all([
      s3.send(new PutObjectCommand({
        Bucket: bucket, Key: versionedKey, Body: contentToStore,
        ContentType: xmlContent ? 'application/xml' : 'application/json',
        Metadata: metadata
      })),
      s3.send(new PutObjectCommand({
        Bucket: bucket, Key: latestKey, Body: contentToStore,
        ContentType: xmlContent ? 'application/xml' : 'application/json',
        Metadata: metadata
      }))
    ]);

    s3Stored = true;
    console.log(`[${correlationId}] Stored in S3`, { bucket, versionedKey, sizeBytes: Buffer.byteLength(contentToStore, 'utf8'), xmlFetchStatus });
  } catch (err) {
    s3Error = err.message;
    console.error(`[${correlationId}] S3 write failed (non-fatal)`, { error: err.message });
  }

  // ── Multi-org lookup: find the originating Salesforce org for this loan
  const env = {
    LOAN_METADATA_TABLE_NAME: process.env.LOAN_METADATA_TABLE_NAME || 'uwm_prod_loan_metadata',
    LOAN_METADATA_LOAN_INDEX: process.env.LOAN_METADATA_LOAN_INDEX || 'loanNumber-index',
    ORG_CREDS_SECRET_TEMPLATE: process.env.ORG_CREDS_SECRET_TEMPLATE || 'salesforce/{orgId}/outbound'
  };
  const originating = await lookupOriginatingSfOrg(loanNumber, env.LOAN_METADATA_TABLE_NAME, env.LOAN_METADATA_LOAN_INDEX);
  if (originating?.orgId) {
    console.log(`[${correlationId}] Multi-org routing resolved`, { orgId: originating.orgId, instanceUrl: originating.instanceUrl });
  }

  // ── Salesforce forwarding (best-effort). Only forward if we have real
  //    XML with MISMO metadata OR at minimum the envelope loan number.
  let sfResult = { skipped: true };
  try {
    sfResult = await forwardToSalesforce('/uwm/loan-export-sync', {
      loanNumber,
      loanStatus,
      productName,
      lockStatusType: lockStatus,
      lockDurationDaysCount: lockDuration ? parseInt(lockDuration, 10) : null,
      s3Key: s3Stored ? versionedKey : null,
      xmlStatus: xmlFetchStatus,
      xmlFetchError: xmlFetchError,
      receivedAt: new Date().toISOString()
    }, correlationId, originating?.orgId || null, env);
  } catch (sfErr) {
    console.error(`[${correlationId}] SF forwarding error (non-fatal)`, { message: sfErr?.message });
    sfResult = { success: false, skipped: false, error: sfErr?.message };
  }

  // ── Always 200 when envelope was valid. Body reports what actually
  //    happened downstream so UWM gets visibility into partial states
  //    without failing the webhook contract.
  return jsonResponse(200, {
    success: true,
    correlationId,
    message: 'Loan export webhook acknowledged',
    loanNumber,
    loanStatus,
    productName,
    lockStatus,
    lockDuration,
    xmlStatus: xmlFetchStatus,
    xmlFetchError,
    s3: { stored: s3Stored, key: s3Stored ? versionedKey : null, error: s3Error },
    salesforceSync: {
      forwarded: !sfResult.skipped,
      success: sfResult.success || false,
      recordId: sfResult.body?.recordId || null
    }
  });
};
