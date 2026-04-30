'use strict';

/**
 * salesforce-forwarder.js
 *
 * Shared module for webhook Lambdas to forward validated payloads
 * to Salesforce Apex REST endpoints using Connected App OAuth.
 *
 * Reads credentials from Secrets Manager secret: salesforce/stage/outbound
 * Expected secret JSON: { base_url, token_url, client_id, client_secret }
 *
 * Usage:
 *   const { forwardToSalesforce } = require('./salesforce-forwarder');
 *   const result = await forwardToSalesforce('/uwm/conditions-sync', payload, correlationId);
 */

const {
  SecretsManagerClient,
  GetSecretValueCommand
} = require('@aws-sdk/client-secrets-manager');

const secretsClient = new SecretsManagerClient({});

// In-memory cache for SF credentials and access token
let cachedCreds = null;
let cachedCredsExpiresAt = 0;
let cachedToken = null;
let cachedTokenExpiresAt = 0;

const CREDS_CACHE_TTL_MS = 300000; // 5 minutes
const TOKEN_BUFFER_SECS = 60;

/**
 * Load Salesforce Connected App credentials from Secrets Manager.
 */
async function getSalesforceCredentials() {
  const now = Date.now();
  if (cachedCreds && now < cachedCredsExpiresAt) {
    return cachedCreds;
  }

  const secretName = process.env.SF_OUTBOUND_SECRET_NAME || 'salesforce/stage/outbound';

  const result = await secretsClient.send(
    new GetSecretValueCommand({ SecretId: secretName })
  );

  if (!result.SecretString) {
    throw new Error('Salesforce outbound secret is empty');
  }

  const parsed = JSON.parse(result.SecretString);

  cachedCreds = {
    baseUrl: parsed.base_url?.replace(/\/+$/, ''),
    tokenUrl: parsed.token_url,
    clientId: parsed.client_id,
    clientSecret: parsed.client_secret
  };

  if (!cachedCreds.baseUrl || !cachedCreds.tokenUrl || !cachedCreds.clientId || !cachedCreds.clientSecret) {
    throw new Error('Salesforce outbound secret missing required fields (base_url, token_url, client_id, client_secret)');
  }

  cachedCredsExpiresAt = now + CREDS_CACHE_TTL_MS;
  return cachedCreds;
}

/**
 * Get a Salesforce access token using client_credentials flow.
 */
async function getAccessToken(creds) {
  const now = Date.now();
  if (cachedToken && now < cachedTokenExpiresAt) {
    return cachedToken;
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

  cachedToken = json.access_token;
  // Cache for slightly less than the token lifetime
  const expiresIn = json.expires_in || 7200;
  cachedTokenExpiresAt = now + (Math.max(expiresIn - TOKEN_BUFFER_SECS, 30) * 1000);

  return cachedToken;
}

/**
 * Forward a payload to a Salesforce Apex REST endpoint.
 *
 * @param {string} restPath - The Apex REST URL path (e.g., '/uwm/conditions-sync')
 * @param {object} payload  - The JSON payload to POST
 * @param {string} correlationId - For logging
 * @returns {object} { success, statusCode, body }
 */
async function forwardToSalesforce(restPath, payload, correlationId) {
  const enabled = process.env.SF_FORWARDING_ENABLED !== 'false';
  if (!enabled) {
    return { success: true, statusCode: 0, body: 'SF forwarding disabled', skipped: true };
  }

  const creds = await getSalesforceCredentials();
  let accessToken = await getAccessToken(creds);
  const url = `${creds.baseUrl}/services/apexrest${restPath}`;

  console.log(`[${correlationId}] Forwarding to Salesforce`, {
    url,
    payloadKeys: Object.keys(payload)
  });

  let result = await callSalesforce(url, accessToken, payload, correlationId);

  // Retry once on 401 with a fresh token
  if (result.statusCode === 401) {
    console.warn(`[${correlationId}] SF 401 — clearing token cache and retrying`);
    cachedToken = null;
    cachedTokenExpiresAt = 0;
    accessToken = await getAccessToken(creds);
    result = await callSalesforce(url, accessToken, payload, `${correlationId}-retry`);
  }

  return result;
}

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

module.exports = { forwardToSalesforce };
