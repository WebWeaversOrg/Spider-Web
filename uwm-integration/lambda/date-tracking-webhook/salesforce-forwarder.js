'use strict';

/**
 * salesforce-forwarder.js
 *
 * Shared module for webhook Lambdas to forward validated payloads
 * to Salesforce Apex REST endpoints using Connected App OAuth.
 *
 * Multi-org aware: looks up the originating SF org from DynamoDB
 * (uwm_prod_loan_metadata table, loanNumber-index GSI), then reads
 * per-org credentials from Secrets Manager (salesforce/{orgId}/outbound).
 * Falls back to the legacy single-org secret (SF_OUTBOUND_SECRET_NAME)
 * when DDB lookup returns nothing or env vars aren't configured.
 *
 * Usage:
 *   const { forwardToSalesforce } = require('./salesforce-forwarder');
 *   const result = await forwardToSalesforce('/uwm/conditions-sync', payload, correlationId);
 *   // payload.loanNumber is used for multi-org routing when present
 */

const {
  SecretsManagerClient,
  GetSecretValueCommand
} = require('@aws-sdk/client-secrets-manager');

const {
  DynamoDBClient,
  QueryCommand
} = require('@aws-sdk/client-dynamodb');

const secretsClient = new SecretsManagerClient({});
const ddbClient = new DynamoDBClient({});

// In-memory cache for SF credentials and access token
const orgCredsCache = new Map();
let cachedToken = null;
let cachedTokenExpiresAt = 0;

const CREDS_CACHE_TTL_MS = 300000; // 5 minutes
const TOKEN_BUFFER_SECS = 60;

/* ─── Multi-org DDB Lookup ──────────────────────────────────── */

/**
 * Look up the originating Salesforce org for a given loan number
 * from the uwm_prod_loan_metadata DynamoDB table.
 *
 * @returns {{ orgId: string, instanceUrl: string } | null}
 */
async function lookupOriginatingSfOrg(loanNumber) {
  const tableName = process.env.LOAN_METADATA_TABLE_NAME || 'uwm_prod_loan_metadata';
  const indexName = process.env.LOAN_METADATA_LOAN_INDEX || 'loanNumber-index';

  if (!loanNumber || !tableName || !indexName) return null;

  try {
    const result = await ddbClient.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: indexName,
        KeyConditionExpression: 'loanNumber = :ln',
        ExpressionAttributeValues: { ':ln': { S: String(loanNumber) } },
        Limit: 1
      })
    );
    const item = result?.Items?.[0];
    if (!item) return null;
    return {
      orgId: item.salesforceOrgId?.S || null,
      instanceUrl: item.salesforceInstanceUrl?.S || null
    };
  } catch (err) {
    console.error('lookupOriginatingSfOrg failed', { loanNumber, error: err?.message });
    return null;
  }
}

/* ─── Per-Org Credentials from Secrets Manager ──────────────── */

/**
 * Load per-org SF credentials from Secrets Manager.
 * Template: salesforce/{orgId}/outbound → { base_url, token_url, client_id, client_secret }
 */
async function getOrgSalesforceCreds(orgId) {
  if (!orgId) return null;
  if (orgCredsCache.has(orgId)) return orgCredsCache.get(orgId);

  const template = process.env.ORG_CREDS_SECRET_TEMPLATE || 'salesforce/{orgId}/outbound';
  const secretId = template.replace('{orgId}', orgId);

  try {
    const res = await secretsClient.send(new GetSecretValueCommand({ SecretId: secretId }));
    const parsed = JSON.parse(res.SecretString || '{}');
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
    if (err?.name === 'ResourceNotFoundException') {
      orgCredsCache.set(orgId, null);
      return null;
    }
    console.error('getOrgSalesforceCreds failed', { orgId, secretId, error: err?.message });
    return null;
  }
}

/* ─── Legacy Single-Org Credentials ─────────────────────────── */

/**
 * Load legacy SF credentials from the single shared secret.
 */
async function getLegacySalesforceCreds() {
  const now = Date.now();
  if (orgCredsCache.has('legacy') && now < (orgCredsCache.get('legacy-expiry') || 0)) {
    return orgCredsCache.get('legacy');
  }

  const secretName = process.env.SF_OUTBOUND_SECRET_NAME || 'salesforce/stage/outbound';

  const result = await secretsClient.send(
    new GetSecretValueCommand({ SecretId: secretName })
  );

  if (!result.SecretString) {
    throw new Error('Salesforce outbound secret is empty');
  }

  const parsed = JSON.parse(result.SecretString);

  const creds = {
    baseUrl: parsed.base_url?.replace(/\/+$/, ''),
    tokenUrl: parsed.token_url,
    clientId: parsed.client_id,
    clientSecret: parsed.client_secret,
    source: 'legacy'
  };

  if (!creds.baseUrl || !creds.tokenUrl || !creds.clientId || !creds.clientSecret) {
    throw new Error('Salesforce outbound secret missing required fields (base_url, token_url, client_id, client_secret)');
  }

  orgCredsCache.set('legacy', creds);
  orgCredsCache.set('legacy-expiry', now + CREDS_CACHE_TTL_MS);
  return creds;
}

/* ─── Credential Resolution (multi-org → legacy fallback) ───── */

/**
 * Resolve SF credentials: try per-org first, then legacy.
 */
async function getSalesforceCredentials(orgId) {
  if (orgId) {
    const orgCreds = await getOrgSalesforceCreds(orgId);
    if (orgCreds) return orgCreds;
  }
  return getLegacySalesforceCreds();
}

/* ─── OAuth Token ───────────────────────────────────────────── */

/**
 * Get a Salesforce access token using client_credentials flow.
 * Token is cached per creds source to avoid cross-org token reuse.
 */
async function getAccessToken(creds) {
  // Use creds source as cache key to support multi-org
  const cacheKey = `token:${creds.source || 'legacy'}`;
  const cached = orgCredsCache.get(cacheKey);
  const now = Date.now();

  if (cached && now < (orgCredsCache.get(`${cacheKey}:expiry`) || 0)) {
    return cached;
  }

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: creds.clientId,
    client_secret: creds.clientSecret
  });

  const response = await fetch(creds.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });

  const text = await response.text();

  if (!response.ok) {
    throw new Error(`SF OAuth failed (${response.status}): ${text.slice(0, 500)}`);
  }

  const json = JSON.parse(text);

  if (!json.access_token) {
    throw new Error('SF OAuth response missing access_token');
  }

  const expiresIn = json.expires_in || 7200;
  orgCredsCache.set(cacheKey, json.access_token);
  orgCredsCache.set(`${cacheKey}:expiry`, now + (Math.max(expiresIn - TOKEN_BUFFER_SECS, 30) * 1000));

  return json.access_token;
}

/**
 * Invalidate a cached token for the given creds source.
 */
function invalidateToken(creds) {
  const cacheKey = `token:${creds.source || 'legacy'}`;
  orgCredsCache.delete(cacheKey);
  orgCredsCache.delete(`${cacheKey}:expiry`);
}

/* ─── HTTP Call to Salesforce ───────────────────────────────── */

async function callSalesforce(url, accessToken, payload, correlationId) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${accessToken}`
    },
    body: JSON.stringify(payload)
  });

  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }

  const success = response.ok;

  if (success) {
    console.log(`[${correlationId}] Salesforce forwarding succeeded`, {
      statusCode: response.status,
      recordId: body?.recordId || null
    });
  } else {
    console.error(`[${correlationId}] Salesforce forwarding failed`, {
      statusCode: response.status,
      body: typeof body === 'string' ? body.slice(0, 500) : body
    });
  }

  return { success, statusCode: response.status, body, skipped: false };
}

/* ─── Main Export ───────────────────────────────────────────── */

/**
 * Forward a payload to a Salesforce Apex REST endpoint.
 * Multi-org aware: extracts loanNumber from payload to resolve org.
 *
 * @param {string} restPath - The Apex REST URL path (e.g., '/uwm/conditions-sync')
 * @param {object} payload  - The JSON payload to POST (must include loanNumber for multi-org routing)
 * @param {string} correlationId - For logging
 * @returns {object} { success, statusCode, body }
 */
async function forwardToSalesforce(restPath, payload, correlationId) {
  const enabled = process.env.SF_FORWARDING_ENABLED !== 'false';
  if (!enabled) {
    return { success: true, statusCode: 0, body: 'SF forwarding disabled', skipped: true };
  }

  // Multi-org routing: look up originating org from DDB using loan number
  let orgId = null;
  const loanNumber = payload?.loanNumber;
  if (loanNumber) {
    const originating = await lookupOriginatingSfOrg(loanNumber);
    if (originating?.orgId) {
      orgId = originating.orgId;
      console.log(`[${correlationId}] Multi-org routing resolved`, {
        orgId,
        instanceUrl: originating.instanceUrl
      });
    }
  }

  const creds = await getSalesforceCredentials(orgId);
  let accessToken = await getAccessToken(creds);
  const url = `${creds.baseUrl}/services/apexrest${restPath}`;

  console.log(`[${correlationId}] Forwarding to Salesforce`, {
    url,
    payloadKeys: Object.keys(payload),
    orgId: orgId || 'fallback',
    credsSource: creds.source || 'legacy'
  });

  let result = await callSalesforce(url, accessToken, payload, correlationId);

  // Retry once on 401 with a fresh token
  if (result.statusCode === 401) {
    console.warn(`[${correlationId}] SF 401 — clearing token cache and retrying`);
    invalidateToken(creds);
    accessToken = await getAccessToken(creds);
    result = await callSalesforce(url, accessToken, payload, `${correlationId}-retry`);
  }

  return result;
}

module.exports = { forwardToSalesforce };
